import {
  AgentActionPostSchema,
  type AgentActionRequest,
  type AgentReceipt,
  AgentReceiptSchema,
  type AgentStatus,
  type AnimalId,
  type ArtifactSummary,
  cleanAgentDraft,
  HOSTED_AI_AGENT_KEY,
  newId,
  type PageAgent,
  R,
  type VersionInfo,
} from "@oa/shared";
import {
  Bot,
  Check,
  ChevronDown,
  Copy,
  Send,
  ShieldCheck,
  TriangleAlert,
  X,
} from "lucide-react";
import {
  type MouseEvent,
  type ReactNode,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { ApiClientError, api } from "../../api/client";
import { useAskAgentDraft } from "../AskAgentComposer";
import { AnimalIcon } from "../presence/animals";
import "./agentActions.css";

/** Native modality keeps focus in the host, including when the page initiated
 * the request from inside a cross-origin sandbox. The footer stays above IMEs. */
export function AgentDialog({
  title,
  children,
  footer,
  onClose,
  pending = false,
}: {
  title: string;
  children: ReactNode;
  footer: ReactNode;
  onClose: () => void;
  pending?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const heading = useId();
  useLayoutEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    const previous = document.activeElement;
    // Start at the dialog's title. Tab moves to Close, never straight to Send.
    dialog.showModal();
    dialog.focus({ preventScroll: true });
    const viewport = window.visualViewport;
    const align = () => {
      if (viewport && window.innerWidth <= 600) {
        dialog.style.bottom = `${Math.max(0, window.innerHeight - viewport.offsetTop - viewport.height)}px`;
        dialog.style.maxHeight = `${Math.floor(viewport.height * 0.92)}px`;
      } else {
        dialog.style.bottom = "";
        dialog.style.maxHeight = "";
      }
    };
    align();
    viewport?.addEventListener("resize", align);
    viewport?.addEventListener("scroll", align);
    return () => {
      viewport?.removeEventListener("resize", align);
      viewport?.removeEventListener("scroll", align);
      dialog.close();
      if (previous instanceof HTMLElement && previous.isConnected)
        previous.focus({ preventScroll: true });
    };
  }, []);
  return (
    <dialog
      className="oa-action-sheet"
      aria-labelledby={heading}
      ref={ref}
      onCancel={(event) => {
        event.preventDefault();
        if (!pending) onClose();
      }}
    >
      <header>
        <ShieldCheck aria-hidden />
        <h2 id={heading}>{title}</h2>
        <button
          type="button"
          aria-label="Close"
          disabled={pending}
          onClick={onClose}
        >
          <X aria-hidden />
        </button>
      </header>
      <div className="oa-action-content">{children}</div>
      <footer>{footer}</footer>
    </dialog>
  );
}

export function linkedRecipient(artifact: ArtifactSummary) {
  // null means the owner deliberately unlinked the publisher.
  const target =
    artifact.linkedAgent === undefined
      ? artifact.pageAgent
      : (artifact.linkedAgent ?? undefined);
  // #5424: hosted @Assistant is never a bus target for HTML agent actions.
  if (!target || target.hosted === true || target.key === HOSTED_AI_AGENT_KEY)
    return undefined;
  return target;
}

function Warning({
  author,
  viewerId,
}: {
  author?: VersionInfo["createdBy"];
  viewerId: string;
}) {
  // For a verified agent publish, createdBy is the person it acts for.
  if (author?.id === viewerId) return null;
  const name =
    author?.name &&
    !author.name.includes("@") &&
    cleanAgentDraft(author.name).trim();
  return (
    <div className="oa-action-warning">
      <TriangleAlert aria-hidden />
      <div>
        <b>
          {name ? (
            <>
              <bdi>{name}</bdi> published this version.
            </>
          ) : author ? (
            "You didn’t publish this version."
          ) : (
            "The publisher of this version is unknown."
          )}
        </b>
        <br />
        Check the instructions and data before sending them to your agent.
      </div>
    </div>
  );
}

const counts = [
  "zero",
  "one",
  "two",
  "three",
  "four",
  "five",
  "six",
  "seven",
  "eight",
  "nine",
  "ten",
];

function resizePrompt(field: HTMLTextAreaElement) {
  field.style.height = "auto";
  field.style.height = `${field.scrollHeight + 3}px`;
}

export function AgentActionSheet({
  artifact,
  version,
  viewerId,
  author,
  proposal,
  status,
  signal,
  onClose,
  onSent,
}: {
  artifact: ArtifactSummary;
  version: number;
  viewerId: string;
  author?: VersionInfo["createdBy"];
  proposal: AgentActionRequest;
  status: AgentStatus;
  signal: AbortSignal;
  onClose: () => void;
  onSent: (run: AgentReceipt, name: string) => void;
}) {
  const field = useRef<HTMLTextAreaElement>(null);
  const feedback = useRef<HTMLElement>(null);
  const promptId = useId();
  const sending = useRef(false);
  const [pending, setPending] = useState(false);
  const [clientKey] = useState(() => proposal.clientKey ?? newId());
  const owner = viewerId === artifact.owner.id;
  const { prompt, setPrompt, liveAgents, error, setError, notice, setNotice } =
    useAskAgentDraft(
      artifact.id,
      owner && artifact.comments !== false,
      proposal.prompt ?? proposal.label,
    );

  // Freeze the reviewed link and each manual choice. A disappearing agent
  // becomes Copy, never another recipient under the pointer.
  const [linked] = useState(() => linkedRecipient(artifact));
  const [picked, setPicked] = useState<(typeof liveAgents)[number]>();
  const others = liveAgents.filter(
    (a) => a.owner === null && a.linked && a.startedAt && a.key !== linked?.key,
  );
  const target: Pick<PageAgent, "key" | "name" | "animal"> | undefined =
    picked ?? linked;
  const name = target?.name;
  const changed =
    linked?.key !== linkedRecipient(artifact)?.key ||
    version !== artifact.currentVersion;
  const live =
    !changed &&
    status.state !== "unavailable" &&
    (picked
      ? others.some(
          (a) => a.key === picked.key && a.startedAt === picked.startedAt,
        )
      : !!linked?.linked && status.available);
  const offline = !live;
  const { data, label, action, expect } = proposal;
  const count =
    data === undefined
      ? 0
      : data && typeof data === "object"
        ? Object.keys(data).length
        : 1;
  const values = count === 1 ? "value" : "values";
  const displayed =
    data === undefined ? "" : ` and the ${counts[count] ?? count} ${values}`;
  // An artifact can put additional instructions in the label. Include it
  // in the disclosure unless it is already visible in the editable text.
  const extraLabel =
    proposal.prompt && !prompt.includes(label) ? label : undefined;
  const meta = { label: extraLabel, action, expect };
  const showMeta = extraLabel || action || expect;

  // Grow to the full prompt. Only the body of the sheet scrolls, so both a
  // long prompt and the full JSON remain readable without moving Send.
  useLayoutEffect(() => {
    const el = field.current;
    if (!el) return;
    const observer = new ResizeObserver(() => resizePrompt(el));
    if (el.parentElement) observer.observe(el.parentElement);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => {
    const el = field.current;
    if (el && el.value === prompt) resizePrompt(el);
  }, [prompt]);
  // With a long prompt the feedback can start several screens below Send.
  // Reveal it within the sheet without scrolling the viewer or moving focus.
  useLayoutEffect(() => {
    const body = feedback.current?.parentElement;
    if (body && (error || notice)) body.scrollTop = body.scrollHeight;
  }, [error, notice]);

  function clearFeedback() {
    setError(null);
    setNotice(null);
  }
  async function copy() {
    clearFeedback();
    try {
      await navigator.clipboard.writeText(prompt);
    } catch {
      // Some self-hosted origins lack the async clipboard API. Leave the
      // prompt selected for manual copy if the browser blocks both paths.
      if (field.current?.value !== prompt) return;
      field.current.focus();
      field.current.select();
      try {
        if (!document.execCommand?.("copy")) throw new Error();
      } catch {
        setError(
          "Clipboard blocked. Copy the selected prompt, then paste it into your AI app.",
        );
        return;
      }
    }
    if (field.current?.value === prompt)
      setNotice("Paste into your AI app and send it there.");
  }

  // This is the only Send path. No form submit, frame gesture, keyboard
  // shortcut, effect or retry can create an agent action.
  async function send(event: MouseEvent<HTMLButtonElement>) {
    if (
      !event.nativeEvent.isTrusted ||
      !event.currentTarget.closest("dialog[open]") ||
      document.hidden ||
      sending.current ||
      signal.aborted ||
      !target ||
      !live
    )
      return;
    const parsed = AgentActionPostSchema.safeParse({
      ...proposal,
      // Without a separate prompt the label is itself the editable draft.
      label: proposal.prompt
        ? label
        : prompt.split("\n")[0]?.trim().slice(0, 120) || "Request",
      prompt,
      clientKey,
      expectedVersion: version,
      agentKey: linked?.key,
      ...(picked && {
        selectedAgent: { key: picked.key, startedAt: picked.startedAt },
      }),
    });
    if (!parsed.success) {
      setError("Couldn’t send. Your edits are here. Try again.");
      return;
    }
    sending.current = true;
    setPending(true);
    clearFeedback();
    try {
      const run = await api.send(
        "POST",
        R.agentActions(artifact.id),
        parsed.data,
        AgentReceiptSchema,
        signal,
      );
      if (!signal.aborted) onSent(run, target.name);
    } catch (e) {
      if (signal.aborted) return;
      sending.current = false;
      setPending(false);
      setError(
        e instanceof ApiClientError && e.code === "conflict"
          ? "The page or agent changed. Review the request again."
          : "Couldn’t send. Your edits are here. Try again.",
      );
    }
  }

  return (
    <AgentDialog
      title="Review request"
      onClose={onClose}
      pending={pending}
      footer={
        <>
          <button type="button" disabled={pending} onClick={onClose}>
            Cancel
          </button>
          {offline ? (
            <button
              key="copy"
              type="button"
              className="primary"
              disabled={!prompt.trim() || pending}
              onClick={copy}
            >
              {notice ? (
                <>
                  <Check aria-hidden /> Copied
                </>
              ) : (
                <>
                  <Copy aria-hidden /> Copy prompt
                </>
              )}
            </button>
          ) : (
            <button
              key="send"
              type="button"
              className="primary"
              disabled={!prompt.trim() || pending}
              onClick={send}
            >
              <Send aria-hidden /> Send
            </button>
          )}
        </>
      }
    >
      <div className="oa-action-row">
        <small>To</small>
        <label className="oa-action-target" data-offline={offline}>
          {target?.animal ? (
            <AnimalIcon id={target.animal.id as AnimalId} strokeWidth={1.75} />
          ) : (
            <Bot aria-hidden />
          )}
          <bdi>
            {!name
              ? "Choose agent"
              : offline
                ? `${name} · Offline`
                : `@${name}`}
          </bdi>
          <ChevronDown aria-hidden />
          <select
            aria-label="Choose agent"
            value={target?.key ?? ""}
            disabled={pending}
            onChange={(event) => {
              setPicked(others.find((a) => a.key === event.target.value));
              clearFeedback();
            }}
          >
            <option value={linked?.key ?? ""}>
              {linked
                ? status.available
                  ? `@${linked.name}`
                  : `${linked.name} · Offline`
                : "Choose agent"}
            </option>
            {picked && !others.some((a) => a.key === picked.key) && (
              <option disabled value={picked.key}>
                {picked.name} · Offline
              </option>
            )}
            {others.map((a) => (
              <option key={a.key} value={a.key}>
                @{a.name}
              </option>
            ))}
          </select>
        </label>
        {live && (
          <small>
            <span className="oa-action-dot" /> Live
          </small>
        )}
      </div>
      <Warning author={author} viewerId={viewerId} />
      <div>
        <label className="oa-action-row" htmlFor={promptId}>
          Prompt<small>{prompt.length} / 4,000</small>
        </label>
        <textarea
          id={promptId}
          aria-label="Prompt"
          rows={2}
          maxLength={4000}
          ref={field}
          readOnly={pending}
          value={prompt}
          onChange={(e) => {
            setPrompt(cleanAgentDraft(e.target.value));
            clearFeedback();
          }}
        />
      </div>
      {(data !== undefined || showMeta) && (
        <details>
          <summary>
            Data from this page{" "}
            {data !== undefined && (
              <small>
                {count} {values}
              </small>
            )}
          </summary>
          {data !== undefined && <pre>{JSON.stringify(data, null, 2)}</pre>}
          {showMeta && <pre>{JSON.stringify(meta, null, 2)}</pre>}
        </details>
      )}
      <small
        ref={feedback}
        role="status"
        className={error ? "error" : undefined}
      >
        {error ??
          (offline ? (
            (notice ??
            "Paste the prompt into your AI app. Copy includes only the prompt.")
          ) : (
            <>
              Open Artifacts will send this prompt{displayed} to{" "}
              <bdi>{name}</bdi>.
            </>
          ))}
      </small>
    </AgentDialog>
  );
}
