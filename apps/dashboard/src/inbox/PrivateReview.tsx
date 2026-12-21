import type { SystemAsk, WatchChoice } from "@oa/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { ApiClientError } from "../api/client";
import { inboxSearchKeys } from "../api/inbox-search";
import { qk } from "../api/queries";
import {
  fetchSystemAsk,
  obtainSystemAskPasskeyAssertion,
  type SystemAskAssertion,
  submitSystemAskAnswer,
} from "../api/systemAsks";
import { useFlag, useMePassiveQuery } from "../api/useFlag";
import { inboxKey, useDropItem } from "../foryou/api";
import { relativeTime } from "../library/time";
import { trackWatch, useWatchRecovery, WatchRecovery } from "./WatchRecovery";
import {
  sameWatch,
  type WatchDraft,
  WatchSummary,
  watchMessage,
  watchSelection,
} from "./WatchSummary";
import "../connectors/connectorReview.css";
import "./memoryReview.css";

const results = {
  expired: [
    "Expired",
    "Time expired",
    "No action ran. A new request is required.",
  ],
  changed: [
    "Changed",
    "Review out of date",
    "The memory was edited. The original request cannot run.",
  ],
  cancelled: ["Cancelled", "Request cancelled", "No action ran."],
  failed: [
    "Failed",
    "Action failed",
    "The server confirmed no change. Ask for a new proposal to try again.",
  ],
  completed: [
    "Completed",
    "Action completed",
    "The selected memory was removed.",
  ],
  verify: [
    "Passkey prompt",
    "Waiting for your passkey",
    "Continue in the system prompt.",
  ],
  dismissed: [
    "Prompt dismissed",
    "Verification cancelled",
    "You can try again before this request expires.",
  ],
  retry: [
    "Verification unavailable",
    "Couldn’t start verification",
    "No approval was sent. Try again in a moment.",
  ],
  blocked: [
    "Passkey unavailable",
    "Passkey required",
    "Use a device with your registered passkey.",
  ],
  applying: [
    "Applying",
    "Applying once…",
    "Waiting for the server to confirm the result.",
  ],
  cancelling: ["Cancelling", "Cancelling…", "Waiting for confirmation."],
  checking: [
    "Checking status",
    "Checking status…",
    "Reading the original request.",
  ],
  unknown: [
    "Status unknown",
    "Result unavailable",
    "Check the original request. Do not send it again.",
  ],
} as const;
type State = keyof typeof results | "proposal" | "denied";
const timestamp = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
  hour: "2-digit",
  minute: "2-digit",
  timeZone: "UTC",
  timeZoneName: "short",
});

type Memory = NonNullable<SystemAsk["memoryReview"]>;
type Restore = NonNullable<SystemAsk["restoreReview"]>;
type Undo = NonNullable<SystemAsk["undoReview"]>;
type Removal = NonNullable<SystemAsk["recordReview"]>;
type Access = NonNullable<SystemAsk["accessReview"]>;
const directRole = (role: "viewer" | "commenter" | "editor" | null) =>
  role === "viewer"
    ? "Viewer"
    : role === "commenter"
      ? "Commenter"
      : role === "editor"
        ? "Editor"
        : "No direct access";
const audiences = {
  private: "Only people with access",
  team: "Everyone in this workspace",
  public: "Anyone with the link, without signing in",
};
function accessText(c: Access["change"]) {
  if (c.kind === "member") {
    const role = c.after;
    const meaning =
      role === "viewer"
        ? "This member can read the page."
        : role === "commenter"
          ? "This member can read and comment on the page."
          : "This member can read, comment and publish new versions.";
    return {
      title: !role
        ? "Remove direct access?"
        : !c.before
          ? "Give this member access?"
          : "Change this member’s role?",
      detail: role
        ? meaning + " Page visibility stays the same."
        : "Remove this member’s direct role on this page. They may still have access through a folder, group or link.",
      receipt: role
        ? `Direct role set to ${directRole(role)}. Page visibility is unchanged.`
        : "Direct access removed. Other access paths are unchanged.",
      changed:
        "The page or member access changed. The original request cannot run.",
    };
  }
  return {
    title:
      c.after === "public"
        ? "Make this page public?"
        : c.after === "team"
          ? "Set visibility to team?"
          : "Restrict this page?",
    detail:
      c.after === "public"
        ? "Anyone with the link can read this page without signing in. People can forward the link outside your workspace."
        : c.before === "private"
          ? "Everyone in this workspace can read this page, including members you have not added."
          : c.after === "team"
            ? "The public link will stop working for people without access. Workspace members keep access. Existing grants and saved copies remain."
            : "Only people with existing access will be able to open the page. Existing grants and saved copies remain.",
    receipt: `Visibility set to ${c.after}. ${audiences[c.after]} can read this page.`,
    changed: "The page or audience changed. The original request cannot run.",
  };
}
function AccessSummary({ review, open }: { review: Access; open: boolean }) {
  const { page, change: c } = review;
  const info = accessText(c);
  return (
    <>
      <h2>
        {open
          ? info.title
          : c.kind === "member"
            ? "Member access"
            : "Page visibility"}
      </h2>
      <p className="label">{review.workspace} · Owner only</p>
      <div className="summary">
        <div>
          <span>Page · v{page.version}</span>
          <b>{page.title}</b>
          <br />
          ID · {page.id}
        </div>
        {c.kind === "member" ? (
          <>
            <div className="record">
              <span>Active member</span>
              <code>{c.email}</code>
            </div>
            <div>
              <span>Current direct role</span>
              <b>{directRole(c.before)}</b>
            </div>
            <div>
              <span>Proposed direct role</span>
              <b>{directRole(c.after)}</b>
            </div>
          </>
        ) : (
          <>
            <div>
              <span>Current audience</span>
              <b>{c.before}</b>
              <br />
              {audiences[c.before]}
            </div>
            <div>
              <span>Proposed audience</span>
              <b>{c.after}</b>
              <br />
              {audiences[c.after]}
            </div>
          </>
        )}
      </div>
      {open && <p>{info.detail}</p>}
    </>
  );
}
type Trash = NonNullable<SystemAsk["trashReview"]>;
const deadline = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  timeZone: "UTC",
  timeZoneName: "short",
});
const restoring = (r: Trash) =>
  r.operation === "restore_folder" || r.operation === "undelete_artifact";
function TrashSummary({
  review: r,
  open,
  completed,
}: {
  review: Trash;
  open: boolean;
  completed: boolean;
}) {
  const folder = r.operation.endsWith("folder"),
    target = folder ? "folder" : "page",
    item = folder ? "empty folder" : "unfiled page",
    restore = restoring(r);
  return (
    <>
      <h2>
        {restore
          ? open
            ? `Restore this ${target}?`
            : `Restore ${target}`
          : open
            ? `Move this ${target} to Trash?`
            : `Move ${target} to Trash`}
      </h2>
      <p className="label">{r.workspace} · Owner only</p>
      <div className="summary">
        <div>
          <span>{folder ? "Folder" : `Page · v${r.version}`}</span>
          <b>{r.title}</b>
          <br />
          ID · {r.id}
        </div>
        <div>
          <span>At review</span>
          {restore ? "Trash" : "Library"} ·{" "}
          {folder ? "Empty folder" : "Unfiled page"} · Private
        </div>
        {(restore || completed) && r.purgeAt && (
          <div>
            <span>
              {restore && completed
                ? "Original restore deadline"
                : "Restore deadline"}
            </span>
            <b>{deadline.format(Date.parse(r.purgeAt))}</b>
          </div>
        )}
      </div>
      {open && (
        <p>
          {restore
            ? `Return this ${item} to your Library. Only you will have access.`
            : `Move only this ${item} to Trash. It stays private. You can restore it for ${r.retentionDays} days after the move.`}
        </p>
      )}
    </>
  );
}
type Signature = NonNullable<SystemAsk["signatureReview"]>;
function SignatureSummary({
  review,
  open,
}: {
  review: Signature;
  open: boolean;
}) {
  const { page, requestId, title, message, parties } = review;
  function field(label: string, text: string | null) {
    return (
      <div className="record">
        <span>{label}</span>
        {text === null ? <i>Not supplied</i> : <code>{text}</code>}
      </div>
    );
  }
  return (
    <>
      <h2>
        {requestId
          ? open
            ? "Withdraw this pending request?"
            : "Withdraw signature request"
          : open
            ? "Create this signature request?"
            : "Request signatures"}
      </h2>
      <p className="label">{review.workspace} · Owner only</p>
      <div className="summary">
        <div>
          <span>Page · v{page.version}</span>
          <b>{page.title}</b>
          <br />
          ID · {page.id}
        </div>
        {requestId && field("Pending signature request ID", requestId)}
        {field("Request title", title)}
        {field("Message", message)}
        {parties.map(({ name, email, role, org }, i) => (
          <div className="signer" key={email}>
            <span>
              Signer {i + 1} of {parties.length}
            </span>
            {field("Name", name)}
            {field("Email", email)}
            {field("Role", role)}
            {field("Organization", org)}
          </div>
        ))}
      </div>
      {open && (
        <p>
          {requestId
            ? "This stops further signing. Emails already sent cannot be recalled. Page readers can still see signer details."
            : `This freezes v${page.version} and posts signer emails on the page. Page readers can see signer details. Sending invitations requires a separate confirmation.`}
        </p>
      )}
    </>
  );
}
type Attachment = NonNullable<SystemAsk["attachmentReview"]>;
function LinkSummary({ review, open }: { review: Attachment; open: boolean }) {
  const { before, after, parent, child } = review;
  function page(role: string, p: Attachment["parent"]) {
    return (
      <div>
        <span>
          {role} · v{p.version}
        </span>
        <b>{p.title}</b>
        <br />
        ID · {p.id}
      </div>
    );
  }
  function label(name: string, value: Attachment["before"]) {
    return (
      <div className="linkValue">
        <span>{name}</span>
        {value?.label == null ? (
          <em>{value ? "No label" : "No link"}</em>
        ) : (
          <b>“{value.label}”</b>
        )}
      </div>
    );
  }
  return (
    <>
      <h2>
        {!before
          ? open
            ? "Link this existing page?"
            : "Link page"
          : after
            ? open
              ? after.label === null
                ? "Clear this link’s label?"
                : "Change this link’s label?"
              : "Relabel link"
            : open
              ? "Remove this link?"
              : "Remove link"}
      </h2>
      <p className="label">{review.workspace} · Owner only</p>
      <div className="summary">
        {page("Current page", parent)}
        {page(!before ? "Page to link" : "Linked page", child)}
        {label("Old label", before)}
        {label("New label", after)}
      </div>
      {open && (
        <p>
          {!before
            ? "Add one link on the current page. Both pages stay private. No file is uploaded."
            : after
              ? after.label === null
                ? "Keep the link without a label. Both page titles and permissions stay the same."
                : "Only the label changes. Both page titles and permissions stay the same."
              : "Remove only this link. Both pages stay in your Library and remain private."}
        </p>
      )}
    </>
  );
}
type Review =
  | NonNullable<SystemAsk["watchReview"]>
  | Access
  | Trash
  | Signature
  | Attachment
  | Memory
  | Restore
  | Undo
  | Removal
  | NonNullable<SystemAsk["askReview"]>;
function matches(review: Review, next: SystemAsk, manual?: WatchChoice) {
  if (
    [
      next.watchReview,
      next.accessReview,
      next.trashReview,
      next.signatureReview,
      next.attachmentReview,
      next.memoryReview,
      next.restoreReview,
      next.undoReview,
      next.askReview,
      next.recordReview,
    ].filter(Boolean).length !== 1
  )
    return;
  if ("destination" in review) {
    const r = next.watchReview;
    if (r && sameWatch(review, r, manual)) return r;
    return;
  }
  if ("change" in review) {
    const r = next.accessReview;
    if (
      !r ||
      r.workspace !== review.workspace ||
      r.page.id !== review.page.id ||
      r.page.title !== review.page.title ||
      r.page.version !== review.page.version ||
      r.change.kind !== review.change.kind ||
      r.change.before === r.change.after ||
      r.change.before !== review.change.before ||
      r.change.after !== review.change.after ||
      (r.change.kind === "member" &&
        (review.change.kind !== "member" ||
          !r.change.email ||
          r.change.email !== review.change.email))
    )
      return;
    return r;
  }
  if ("purgeAt" in review) {
    const r = next.trashReview;
    if (
      !r ||
      r.workspace !== review.workspace ||
      r.operation !== review.operation ||
      r.id !== review.id ||
      r.title !== review.title ||
      r.version !== review.version ||
      r.retentionDays !== review.retentionDays ||
      r.operation.endsWith("folder") !== (r.version === null) ||
      (r.purgeAt !== null && !Number.isFinite(Date.parse(r.purgeAt)))
    )
      return;
    if (restoring(r)) {
      if (
        !r.purgeAt ||
        r.purgeAt !== review.purgeAt ||
        Date.parse(next.ask.expiresAt) > Date.parse(r.purgeAt)
      )
        return;
    } else if (r.state !== "completed" && r.purgeAt !== null) return;
    return r;
  }
  if ("parties" in review) {
    const r = next.signatureReview;
    if (
      !r ||
      r.workspace !== review.workspace ||
      r.title !== review.title ||
      r.message !== review.message ||
      r.requestId !== review.requestId ||
      r.page.id !== review.page.id ||
      r.page.title !== review.page.title ||
      r.page.version !== review.page.version ||
      !r.parties.length ||
      r.parties.length > 25 ||
      r.parties.length !== review.parties.length ||
      new Set(r.parties.map((p) => p.email)).size !== r.parties.length ||
      !r.parties.every((p, i) => {
        const item = review.parties[i];
        return (
          item &&
          p.name === item.name &&
          p.email === item.email &&
          p.role === item.role &&
          p.org === item.org
        );
      })
    )
      return;
    return r;
  }
  if ("parent" in review) {
    const r = next.attachmentReview;
    if (
      !r ||
      r.workspace !== review.workspace ||
      r.parent.id === r.child.id ||
      (!r.before && !r.after) ||
      (r.before && r.after && r.before.label === r.after.label)
    )
      return;
    for (const key of ["parent", "child"] as const) {
      if (
        r[key].title !== review[key].title ||
        r[key].id !== review[key].id ||
        r[key].version !== review[key].version
      )
        return;
    }
    return r.before?.label === review.before?.label &&
      r.after?.label === review.after?.label
      ? r
      : undefined;
  }
  if ("pageId" in review) {
    const r =
      next.restoreReview ??
      next.undoReview ??
      next.recordReview ??
      next.askReview;
    if (
      !r ||
      r.pageId !== review.pageId ||
      r.currentVersion !== review.currentVersion ||
      r.title !== review.title ||
      r.workspace !== review.workspace
    )
      return;
    if ("operation" in review)
      return "operation" in r &&
        r.threadId === review.threadId &&
        r.commentId === review.commentId &&
        r.question === review.question &&
        (review.operation.name === "withdraw_ask"
          ? r.operation.name === "withdraw_ask"
          : r.operation.name === "remove_ask_slot" &&
            r.operation.key === review.operation.key)
        ? r
        : undefined;
    if ("docId" in review)
      return "docId" in r &&
        r.collection === review.collection &&
        r.docId === review.docId &&
        r.updatedAt === review.updatedAt &&
        JSON.stringify(r.data) === JSON.stringify(review.data)
        ? r
        : undefined;
    if ("fields" in review) {
      if (
        !("fields" in r) ||
        r.changeVersion !== review.changeVersion ||
        r.fields.length !== review.fields.length
      )
        return;
      return r.fields.every((label, i) => {
        const expected = review.fields[i];
        return (
          expected &&
          expected.boardId === label.boardId &&
          expected.boardName === label.boardName &&
          expected.layerId === label.layerId &&
          expected.kind === label.kind &&
          expected.before === label.before &&
          expected.after === label.after
        );
      })
        ? r
        : undefined;
    }
    return "sourceVersion" in r &&
      r.sourceVersion === review.sourceVersion &&
      r.sourceAt === review.sourceAt
      ? r
      : undefined;
  }
  if (next.undoReview) return;
  const r = next.memoryReview;
  return r &&
    !next.restoreReview &&
    r.noteId === review.noteId &&
    r.version === review.version &&
    r.title === review.title &&
    r.scope === review.scope
    ? r
    : undefined;
}
export function PrivateReview({ systemAsk: card }: { systemAsk: SystemAsk }) {
  const user = useMePassiveQuery().data?.user?.id;
  const recover = useWatchRecovery().find((m) => m.id === card.id);
  const host = useFlag("agents.hosted_ai");
  const search = useFlag("ai.tool_search");
  const author = useFlag("ai.guarded_authoring");
  const system = useFlag("asks.system");
  const memory = useFlag("memory.enabled");
  const reads = useFlag("ai.workspace_reads");
  const { ask } = card;
  const design = useFlag("design.enabled");
  const folders = useFlag("folders.enabled");
  const signing = useFlag("artifacts.esigning");
  const attachments = useFlag("artifacts.attachments");
  const watches = useFlag("ai.assistant_watches");
  const review =
    card.kind === "assistant_watch" && reads && watches
      ? card.watchReview
      : card.kind === "assistant_access" && reads
        ? card.accessReview
        : card.kind === "assistant_trash" &&
            reads &&
            (folders || !card.trashReview?.operation.endsWith("folder"))
          ? card.trashReview
          : card.kind === "assistant_signature" && reads && signing
            ? card.signatureReview
            : card.kind === "assistant_attachment" && reads && attachments
              ? card.attachmentReview
              : card.kind === "assistant_ask_change" && reads
                ? card.askReview
                : card.kind === "assistant_record_delete" && reads
                  ? card.recordReview
                  : card.kind === "assistant_design_undo" && reads && design
                    ? card.undoReview
                    : card.kind === "assistant_version_restore" && reads
                      ? card.restoreReview
                      : card.kind === "assistant_memory_forget" && memory
                        ? card.memoryReview
                        : undefined;
  if (
    !host ||
    !search ||
    !author ||
    !system ||
    !review ||
    !matches(review, card) ||
    ("fields" in review &&
      (review.fields.length < 1 ||
        review.fields.length > 8 ||
        review.changeVersion > review.currentVersion ||
        new Set(review.fields.map((field) => field.layerId)).size !==
          review.fields.length)) ||
    !user ||
    ask.decider.kind !== "user" ||
    ask.decider.id !== user ||
    !ask.decider.me ||
    ask.options.length !== 2 ||
    !ask.options.some(
      (o) =>
        o.id === "approve_once" &&
        o.action ===
          ("change" in review
            ? "share"
            : "destination" in review ||
                ("purgeAt" in review && restoring(review)) ||
                ("parties" in review && review.requestId === null) ||
                ("parent" in review && review.after) ||
                ("pageId" in review &&
                  !("docId" in review) &&
                  !("operation" in review))
              ? "command"
              : "delete"),
    ) ||
    !ask.options.some((o) => o.id === "cancel" && !o.action)
  )
    return null;
  if (recover && card.watchReview && card.watchReview.state === "proposal")
    return (
      <WatchRecovery
        key={card.id}
        marker={recover}
        terminal={(c) => <PrivateReview systemAsk={c} />}
      />
    );
  return <Decision key={card.id} card={card} review={review} />;
}

function Decision({ card, review }: { card: SystemAsk; review: Review }) {
  const qc = useQueryClient();
  const drop = useDropItem();
  const remember = (pending: boolean) => {
    if (
      card.watchReview &&
      card.ask.decider.kind === "user" &&
      card.ask.decider.id
    )
      trackWatch(
        {
          id: card.id,
          owner: card.ask.decider.id,
          stop: card.watchReview.name === "unfollow",
        },
        pending,
      );
  };
  const deny = () => {
    remember(false);
    setPhase("denied");
    // Discard the cached item across the Inbox list, search and bell.
    drop(`system:${card.id}`);
  };
  const watch = "destination" in review;
  const [draft, setDraft] = useState<WatchDraft>({
    event: "",
    hours: "",
    cap: "",
  });
  const choiceValues = watch ? watchSelection(review, draft) : undefined;
  const [phase, setPhase] = useState<State>(review.state);
  const [receipt, setReceipt] = useState<SystemAsk>();
  const [checking, setChecking] = useState(false);
  const [now, setNow] = useState(Date.now);
  const controller = useRef<AbortController | null>(null);
  const root = useRef<HTMLElement>(null);
  const focus = useRef(false);
  const { ask } = card;
  const pass = ask.confirm === "passkey";
  const expires = Date.parse(ask.expiresAt);
  const phaseState: State = checking
    ? "checking"
    : phase === "denied"
      ? "denied"
      : !receipt && review.state !== "proposal"
        ? review.state
        : phase === "proposal" && (ask.closed || ask.answer)
          ? "unknown"
          : ["proposal", "dismissed", "retry", "blocked"].includes(phase) &&
              now >= expires
            ? "expired"
            : phase;
  const signing = "parties" in review;
  const attachment = "parent" in review;
  const access = "change" in review;
  const trash = "purgeAt" in review;
  const item = trash && review.operation.endsWith("folder") ? "folder" : "page";
  const restore = trash && restoring(review);
  const closed =
    restore && review.purgeAt !== null && now >= Date.parse(review.purgeAt);
  const askChange = "threadId" in review;
  const slot = askChange && review.operation.name === "remove_ask_slot";
  const removal = "docId" in review;
  const revision = "pageId" in review;
  const undo = "fields" in review;
  const confirmed = receipt ?? card;
  const resultVersion = (undo ? confirmed.undoReview : confirmed.restoreReview)
    ?.resultVersion;
  // A positive pick alone only confirms authorization.
  const state =
    phaseState === "completed" &&
    (attachment || revision || signing || trash || access || watch) &&
    ((trash && !confirmed.trashReview?.purgeAt) ||
      (revision &&
        !removal &&
        !askChange &&
        resultVersion !== review.currentVersion + 1) ||
      confirmed.ask.answer?.optionId !== "approve_once" ||
      !confirmed.ask.answer.yes)
      ? "unknown"
      : phaseState;
  const open = [
    "proposal",
    "dismissed",
    "retry",
    "blocked",
    "cancelling",
  ].includes(state);
  const busy =
    state === "cancelling" ||
    state === "verify" ||
    state === "applying" ||
    checking;
  useEffect(
    () => () => {
      controller.current?.abort();
    },
    [],
  );
  useEffect(() => {
    if (!open || now >= expires) return;
    const timer = setTimeout(
      () => setNow(Date.now()),
      Math.min(30000, expires - now),
    );
    return () => clearTimeout(timer);
  }, [now, open, expires]);
  useEffect(() => {
    if (busy || !focus.current) return;
    focus.current = false;
    if (document.activeElement === document.body)
      root.current?.focus({ preventScroll: true });
  }, [busy]);
  if (state === "denied") return null;
  const message =
    (watch
      ? watchMessage(confirmed.watchReview ?? review, state)
      : undefined) ??
    (state === "proposal"
      ? null
      : access && state === "completed"
        ? ["Completed", "Action completed", accessText(review.change).receipt]
        : access && state === "changed"
          ? ["Changed", "Review out of date", accessText(review.change).changed]
          : trash && state === "completed"
            ? [
                "Completed",
                "Action completed",
                restore
                  ? `Restored to your Library. The ${item} is private.`
                  : `Moved to Trash. Only you can restore this ${item}.`,
              ]
            : trash && state === "changed"
              ? [
                  "Changed",
                  "Review out of date",
                  restore
                    ? `The ${item} or its restore deadline changed. The original request cannot run.`
                    : `The ${item} changed. The original request cannot run.`,
                ]
              : closed && state === "expired"
                ? [
                    "Expired",
                    "Restore window closed",
                    "This item can no longer be restored.",
                  ]
                : signing && state === "completed"
                  ? [
                      "Completed",
                      "Action completed",
                      review.requestId
                        ? "Request withdrawn. No further signatures can be added."
                        : `Request created. Version ${review.page.version} is frozen. Signer emails are visible on the page. No invitations were sent.`,
                    ]
                  : signing && state === "changed"
                    ? [
                        "Changed",
                        "Review out of date",
                        review.requestId
                          ? "The page or signature request changed. The original request cannot run."
                          : "The page or signer details changed. The original request cannot run.",
                      ]
                    : attachment && state === "completed"
                      ? [
                          "Completed",
                          "Action completed",
                          !review.before
                            ? "Link added. Both pages remain private."
                            : review.after
                              ? review.after.label === null
                                ? "Label cleared. The link and both pages were kept."
                                : "Label updated. Both pages and their permissions are unchanged."
                              : "Link removed. Both pages were kept. Permissions are unchanged.",
                        ]
                      : attachment && state === "changed"
                        ? [
                            "Changed",
                            "Review out of date",
                            "A page or the link changed. The original request cannot run.",
                          ]
                        : revision && state === "completed"
                          ? [
                              "Completed",
                              "Action completed",
                              askChange
                                ? slot
                                  ? "Placement removed. The original Ask, its answers and other placements are unchanged."
                                  : "Ask withdrawn. It remains in the thread and can no longer be answered."
                                : removal
                                  ? "Deleted one record. Other records were unchanged."
                                  : undo
                                    ? `Reversed ${review.fields.length} label change${review.fields.length === 1 ? "" : "s"} from v${review.changeVersion} in v${resultVersion}. Other edits were preserved.`
                                    : `Published v${review.sourceVersion} as v${resultVersion}. Version ${review.currentVersion} remains in history.`,
                            ]
                          : revision && state === "changed"
                            ? [
                                "Changed",
                                "Review out of date",
                                askChange
                                  ? slot
                                    ? "The page, placement or Ask changed. The original request cannot run."
                                    : "The page or Ask changed. The original request cannot run."
                                  : removal
                                    ? "The page or record changed. The original request cannot run."
                                    : "The page changed. The original request cannot run.",
                              ]
                            : results[state]);
  const style =
    state === "completed"
      ? "success"
      : state === "failed" || state === "changed" || state === "retry"
        ? "error"
        : "";
  const stamp =
    closed && state === "expired" && review.purgeAt
      ? deadline.format(Date.parse(review.purgeAt))
      : timestamp.format(expires);
  const decided = receipt?.ask.answer?.at ?? ask.answer?.at;
  const trace =
    open || state === "verify"
      ? `${watch ? "Decide by" : "Expires"} ${stamp} · ${Math.max(0, Math.ceil((expires - now) / 60000))} min left`
      : state === "expired"
        ? `Expired ${stamp}`
        : timestamp.format(Date.parse(decided ?? card.createdAt)) +
          (revision || attachment || signing || trash || access || watch
            ? ""
            : ` · Request ${card.id.slice(-4)}`);
  const accept = (next: SystemAsk) => {
    const r = matches(review, next, choiceValues);
    if (
      next.id !== card.id ||
      next.kind !== card.kind ||
      next.ask.decider.kind !== "user" ||
      !next.ask.decider.me ||
      next.ask.decider.id !== ask.decider.id ||
      !r
    ) {
      deny();
      return;
    }
    setReceipt(next);
    if (
      r.state === "proposal" ||
      r.state === "applying" ||
      (r.state === "completed" &&
        (!next.ask.answer?.yes ||
          (watch && next.ask.answer.optionId !== "approve_once")))
    ) {
      setPhase("unknown");
      return;
    }
    if (r.state !== "unknown") remember(false);
    setPhase(r.state);
    if (watch)
      void qc.invalidateQueries({
        queryKey: ["ai", "watches", ask.decider.id],
      });
    void qc.invalidateQueries({ queryKey: qk.me, exact: true });
    // Keep the receipt on screen. Refresh the Inbox when it next opens.
    for (const queryKey of [
      inboxKey,
      inboxSearchKeys.lists(),
      inboxSearchKeys.allFacets(),
    ])
      void qc.invalidateQueries({ queryKey, refetchType: "none" });
  };
  async function act(choice: "check" | "approve_once" | "cancel") {
    if (controller.current || busy) return;
    const limits =
      choice === "approve_once" && watch && review.name === "follow"
        ? choiceValues
        : undefined;
    if (
      choice === "approve_once" &&
      watch &&
      review.name === "follow" &&
      !limits
    )
      return;
    if (choice !== "check" && (!open || Date.now() >= expires)) {
      setNow(Date.now());
      return;
    }
    const ac = new AbortController();
    controller.current = ac;
    focus.current = true;
    // A failed challenge can be requested again. After submission only a
    // status read is safe, even if the answer response never arrives.
    let challenging = false;
    try {
      if (choice === "check") {
        setChecking(true);
        const fresh = await fetchSystemAsk(card.id, ac.signal);
        if (!ac.signal.aborted) accept(fresh);
        return;
      }
      let assertion: SystemAskAssertion | undefined;
      if (choice === "approve_once" && pass) {
        challenging = true;
        setPhase("verify");
        const result = await obtainSystemAskPasskeyAssertion(
          card.id,
          choice,
          ac.signal,
          undefined,
          limits,
        );
        if (ac.signal.aborted) return;
        if (!result.ok) {
          if (
            result.status === 401 ||
            result.status === 403 ||
            result.status === 404
          )
            return deny();
          setPhase(
            result.code === "preview_stale"
              ? "expired"
              : result.reason === "cancelled"
                ? "dismissed"
                : result.reason === "error"
                  ? "retry"
                  : "blocked",
          );
          return;
        }
        challenging = false;
        assertion = result.assertion;
      }
      if (ac.signal.aborted) return;
      if (Date.now() >= expires) {
        setPhase("expired");
        return;
      }
      setPhase(choice === "cancel" ? "cancelling" : "applying");
      remember(true);
      const response = await submitSystemAskAnswer(card.id, {
        optionId: choice,
        assertion,
        ...(limits ? { watch: limits } : {}),
      });
      if (!ac.signal.aborted) accept(response.systemAsk);
    } catch (error) {
      if (ac.signal.aborted) return;
      if (
        error instanceof ApiClientError &&
        [401, 403, 404].includes(error.status)
      )
        return deny();
      setPhase(challenging ? "retry" : "unknown");
    } finally {
      controller.current = null;
      if (!ac.signal.aborted) {
        setNow(Date.now());
        setChecking(false);
      }
    }
  }
  return (
    <article
      ref={root}
      tabIndex={-1}
      aria-busy={busy}
      className="oa-connector-review oa-memory-review"
      data-ask=""
    >
      <header>
        <span className={open ? "ask-badge" : `state ${style}`}>
          {open ? "Ask" : message?.[0]}
        </span>
        <small>Assistant · {relativeTime(card.createdAt, now)}</small>
      </header>
      {watch ? (
        <WatchSummary
          review={confirmed.watchReview ?? review}
          open={open}
          state={state}
          draft={draft}
          change={setDraft}
        />
      ) : access ? (
        <AccessSummary review={review} open={open} />
      ) : trash ? (
        <TrashSummary
          review={confirmed.trashReview ?? review}
          open={open}
          completed={state === "completed"}
        />
      ) : signing ? (
        <SignatureSummary review={review} open={open} />
      ) : attachment ? (
        <LinkSummary review={review} open={open} />
      ) : askChange ? (
        <>
          <h2>
            {slot
              ? open
                ? "Remove this placement?"
                : "Remove placement"
              : open
                ? "Withdraw this Ask?"
                : "Withdraw Ask"}
          </h2>
          <p className="label">{review.workspace} · Owner only</p>
          <div className="summary">
            <div>
              <span>
                {slot ? "Placement page" : "Current page"} · v
                {review.currentVersion}
              </span>
              <b>{review.title}</b>
              <br />
              ID · {review.pageId}
            </div>
            {review.operation.name === "remove_ask_slot" && (
              <>
                <div className="record">
                  <span>Slot key</span>
                  <code>{review.operation.key}</code>
                </div>
                <div className="record">
                  <span>Original Ask</span>
                  <b>On this page</b>
                </div>
              </>
            )}
            <div className="record">
              <span>Thread ID</span>
              <code>{review.threadId}</code>
            </div>
            <div className="record">
              <span>Comment ID</span>
              <code>{review.commentId}</code>
            </div>
            <div className="record">
              <span>
                {slot
                  ? "Original question"
                  : "Assistant · Unanswered at review"}
              </span>
              <b>{review.question}</b>
            </div>
          </div>
          {open && (
            <p>
              {slot
                ? "Remove the Ask from this slot only. The original Ask stays in its thread. Its answers and other placements stay intact."
                : "The Ask will stay in the thread marked Withdrawn. It will leave the Inbox and Asks list and stop accepting answers. Nobody will be notified."}
            </p>
          )}
        </>
      ) : removal ? (
        <>
          <h2>{open ? "Delete this record?" : "Delete record"}</h2>
          <p className="label">{review.workspace} · Owner only</p>
          <div className="summary">
            <div>
              <span>Current page · v{review.currentVersion}</span>
              <b>{review.title}</b>
              <br />
              ID · {review.pageId}
            </div>
            <div className="record">
              <span>Collection</span>
              <code>{review.collection}</code>
            </div>
            <div className="record">
              <span>Key</span>
              <code>{review.docId}</code>
            </div>
            <div className="record">
              <span>Record revision · updatedAt</span>
              <code>{review.updatedAt}</code>
            </div>
            <div className="record">
              <span>Exact value · JSON</span>
              <pre>
                <code>{JSON.stringify(review.data, null, 2)}</code>
              </pre>
            </div>
          </div>
          {open && (
            <p>
              Delete only this record from the current page. Other records and
              the page stay in place.
            </p>
          )}
        </>
      ) : revision ? (
        <>
          <h2>
            {undo
              ? open
                ? `Undo ${review.fields.length === 1 ? "the label change" : review.fields.length + " label changes"} from v${review.changeVersion}?`
                : "Undo Design change"
              : open
                ? `Restore version ${review.sourceVersion}?`
                : "Restore version"}
          </h2>
          <p className="label">{review.workspace} · Owner only</p>
          <div className="summary">
            <div>
              <span>Page</span>
              <b>{review.title}</b>
              <br />
              ID · {review.pageId}
            </div>
            <div>
              <span>Current at review</span>v{review.currentVersion}
            </div>
            {undo ? (
              <>
                <div>
                  <span>Design change · v{review.changeVersion}</span>
                  {review.fields.length}{" "}
                  {review.fields.length === 1 ? "label" : "labels"}
                </div>
                {review.fields.map((field, i) => (
                  <div className="change" key={field.layerId}>
                    <span>
                      Label {i + 1} of {review.fields.length}
                    </span>
                    <b>{field.boardName}</b>
                    <small>Board ID</small>
                    <code>{field.boardId}</code>
                    <small>Element · {field.kind}</small>
                    <code>{field.layerId}</code>
                    <small>Now</small>
                    <div className="word">{field.after}</div>
                    <small>After undo</small>
                    <b className="word">{field.before}</b>
                  </div>
                ))}
              </>
            ) : (
              <div>
                <span>Source version</span>v{review.sourceVersion} ·{" "}
                {timestamp.format(Date.parse(review.sourceAt))}
              </div>
            )}
          </div>
          {open &&
            (undo ? (
              <p>
                {review.fields.length === 1
                  ? "Restore this label."
                  : `Restore all ${review.fields.length} labels together.`}{" "}
                Other edits stay in place.
              </p>
            ) : (
              <p>
                Publish a copy of v{review.sourceVersion} as the latest version.
                Edits made after v{review.sourceVersion} will remain in history.
              </p>
            ))}
        </>
      ) : (
        <>
          <h2>Forget this memory?</h2>
          <p className="label">Private Memory</p>
          <div className="summary">
            <div className="target">
              <span>{open ? "Target" : "Original target"}</span>
              <b>
                {review.title} · rev {review.version} · {review.noteId}
              </b>
            </div>
            <div>
              <span>Scope</span>
              {review.scope} · One record
            </div>
          </div>
          {open && <p>Assistant will stop using this saved memory.</p>}
        </>
      )}
      {message && (
        <div role="status" className={`result ${style}`}>
          <strong>{message[1]}</strong>
          <p>{message[2]}</p>
        </div>
      )}
      <div className="expiry">
        {trace}
        {(revision || attachment || signing || trash || access || watch) && (
          <>
            <br />
            Request{" "}
            {card.id.replace(
              /^(?:restore|undo|record|ask_change|attachment|signature|trash|access|watch)_/,
              "",
            )}
          </>
        )}
      </div>
      <div className="only label">
        <svg aria-hidden="true" viewBox="0 0 20 20">
          <rect x="4" y="8" width="12" height="10" rx="2" />
          <path d="M6 8V6a4 4 0 018 0v2M10 12v2" />
        </svg>
        Only you can review{pass && open ? " · Passkey required" : ""}
      </div>
      {open && (
        <footer>
          <button
            type="button"
            disabled={busy}
            onClick={() => void act("cancel")}
          >
            Cancel
          </button>
          {state !== "blocked" && (
            <button
              type="button"
              disabled={
                busy || (watch && review.name === "follow" && !choiceValues)
              }
              className="verify"
              onClick={() => void act("approve_once")}
            >
              {watch
                ? review.name === "follow"
                  ? "Start watch"
                  : "Stop watch"
                : "Approve once"}
            </button>
          )}
        </footer>
      )}
      {(state === "unknown" || state === "checking") && (
        <footer>
          <button
            type="button"
            disabled={checking}
            onClick={() => void act("check")}
          >
            Check status
          </button>
        </footer>
      )}
    </article>
  );
}
