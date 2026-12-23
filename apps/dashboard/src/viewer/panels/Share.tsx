import {
  type ArtifactPatch,
  type ArtifactSummary,
  type Capabilities,
  type DataWriters,
  type ShareRole,
  ShareRoleSchema,
  type Share as ShareRow,
  ShareSchema,
  shareRoleLabel,
  type Visibility,
  viewerPath,
} from "@oa/shared";
import { VisibilityBadge } from "@oa/ui";
import {
  Button,
  Input,
  Select,
  SelectContent,
  SelectItem,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
  ToggleGroup,
  ToggleGroupItem,
} from "@oa/ui/shadcn";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { Link, Lock } from "lucide-react";
import { useEffect, useId, useState } from "react";
import { useAddListens } from "../../api/agentAsks";
import { useAuthProviders } from "../../api/auth";
import { ApiClientError } from "../../api/client";
import { hasFeature, type ShareRecipient } from "../../api/contract";
import { errorCopy, outsideSharingOff } from "../../api/errorCopy";
import { useArtifactInheritedShares } from "../../api/folders";
import { useConfirmedData } from "../../api/optimistic";
import {
  qk,
  useDeleteShare,
  useMembers,
  usePatchArtifact,
  usePutShare,
  useShares,
} from "../../api/queries";
import { useMyTeammates } from "../../api/teammates";
import { useFlag } from "../../api/useFlag";
import { useSingleFlight } from "../../api/useSingleFlight";
import { emailEnabled } from "../../auth/emailEnabled";
import { useCan } from "../../auth/permissions";
import {
  signInWith,
  useSignInDomainList,
  useSignInDomains,
} from "../../auth/reach";
import { useMe } from "../../auth/useMe";
import { MemoryLockedShare } from "../../folders/MemoryLockedShare";
import { endDate, firstName } from "../../foryou/held";
import { ConflictNote, isConflict } from "../../layout/ConflictNote";
import { CopyLink } from "../../layout/CopyLink";
import { LabelledCheckbox } from "../../layout/LabelledCheckbox";
import { LoadError } from "../../layout/LoadError";
import { Notice } from "../../layout/Notice";
import { personName } from "../../layout/person";
import { toast } from "../../layout/toast";
import { UserAvatar } from "../../layout/UserAvatar";
import { AppLink } from "../../library/AppLink";
import { isOrgAdmin } from "../../settings/spaces/access";
import { Delivery, OutsideOff, sharingGuidance } from "../../sharing/Delivery";
import { ShareInheritanceNotice } from "../attachments/ShareInheritanceNotice";
import {
  type PermissionRequestsUi,
  revealAndFocus,
  usePermissionSave,
} from "../permissionRequests";
import { ReadableLink } from "./ReadableLink";
import { AGENT_PERMISSION, ShareV2 } from "./ShareV2";
import {
  type NotEmailed,
  notEmailedLine,
  outsideAddress,
  outsideLine,
  shareRoles,
  WORKSPACE_ONLY_ADMIN,
  workspaceOnlyNote,
} from "./shareRoles";

const VIS: Visibility[] = ["private", "team", "public"];
/**
 * #2509 General access: what each choice is called and the line under it
 * (OA Product's strings). People read these; the value stays private, team
 * or public. In a space, Restricted names who already has access.
 */
export const ACCESS = (
  v: Visibility,
  org: string,
  space: ArtifactSummary["space"],
): [string, string] =>
  v === "private"
    ? [
        "Restricted",
        space?.kind === "shared"
          ? `People with access to ${space.name}, and anyone you add.`
          : space
            ? "Only you and anyone you add can open it."
            : "Only people you add can open it.",
      ]
    : v === "team"
      ? [`Anyone at ${org}`, `Every member of ${org} can open it.`]
      : [
          "Anyone with the link",
          "No login needed. It won't appear in search engines.",
        ];
/** #681: who may change the page's live data. */
const WRITERS: { value: DataWriters; label: string }[] = [
  { value: "viewers", label: "Everyone who can see it" },
  { value: "editors", label: "Only editors" },
];
const writersHint = (w: DataWriters, v: Visibility) =>
  w === "editors"
    ? "Only you and people who can edit it."
    : v === "public"
      ? "Anyone with the link, logged in or not."
      : "Anyone who can view it.";

const CAPS = [
  [
    "db",
    "Database",
    "Lets the page store data that everyone who can open it sees. Anyone who can open it can change it, unless you limit changes to editors.",
  ],
  [
    "viewer",
    "Viewer identity",
    "Lets the page see who is viewing. The page can read the email and name of the logged-in viewer.",
  ],
  [
    "storage",
    "Viewer's own data",
    "Lets the page save data for each logged-in viewer, such as their own ticked boxes. Private to each viewer: others do not see it.",
  ],
] as const;

const fail = (e: unknown, fallback: string) =>
  toast({
    title: e instanceof ApiClientError ? e.message : fallback,
    tone: "danger",
  });
/** A refused visibility change: Design's copy for hosted codes (public_links_off), else the server's words. */
const failVisibility = (e: unknown) =>
  e instanceof ApiClientError && e.code === "public_links_off"
    ? toast({
        title: "Couldn't save",
        description: errorCopy(e, ""),
        tone: "danger",
      })
    : fail(e, "Couldn't save");

/** Trimmed, lowercased, ASCII-only email, or null. */
export const parseEmail = (raw: string) => {
  const v = raw.trim().toLowerCase();
  // biome-ignore lint/suspicious/noControlCharactersInRegex: ASCII check
  if (!/^[\x00-\x7f]+$/.test(v)) return null;
  const r = ShareSchema.shape.email.safeParse(v);
  return r.success ? r.data : null;
};

// Shares accept only email. Only admins can resolve a member's exact
// handle, and only from the active directory, never a display name.
export function useInviteRecipient(
  value: string,
  compact: boolean,
  people: boolean,
  admin: boolean,
  domains: readonly string[],
) {
  const email = parseEmail(value);
  const lookup = compact && people && admin;
  const members = useMembers(
    undefined,
    admin && (domains.length === 0 || (people && !!email) || lookup),
  );
  const active =
    lookup && members.isSuccess
      ? members.data.filter(
          (m) =>
            m.handle &&
            m.role !== "guest" &&
            (m.status ?? "active") === "active",
        )
      : [];
  const handles = active.length > 0;
  const handle = value.trim().toLowerCase();
  const byHandle = handle.startsWith("@")
    ? active.find((m) => `@${m.handle?.toLowerCase()}` === handle)
    : undefined;
  return {
    memberList: members.data,
    handles,
    checkingHandle: lookup && handle.startsWith("@") && members.isFetching,
    typed: byHandle ? parseEmail(byHandle.email) : email,
  };
}

const TEXT = "text-[length:var(--oa-text-sm)]";
const CONTROL = `h-[30px] ${TEXT}`;
const H3 = "mb-[6px] text-[length:var(--oa-text-sm)] font-semibold";
const MUTED = "text-muted-foreground";
const PERSON = "flex items-center gap-[var(--oa-space-2)]";
const NAME = "min-w-0 flex-1 truncate";

const MEMBERS_PAGE = "/settings/members";

/**
 * ShareResult.recipient (review item 37): the share applies, but the person
 * can't sign in to open it yet. The line under "Shared with <email>." in the
 * share box, which turns warning (Design, #800).
 */
function RecipientLine({
  email,
  reason,
  status,
  admin,
  domains,
}: {
  email: string;
  reason: ShareRecipient["reason"];
  /** A removed or suspended person (#3633): an admin restores them. */
  status?: ShareRecipient["status"];
  /** The caller is an org owner or admin, so may invite members. */
  admin: boolean;
  domains: string;
}) {
  if (status === "removed")
    return `${email} was removed from this team, so they can't open this. An admin can restore them in Settings › Members.`;
  if (status === "suspended")
    return `${email}'s account is suspended, so they can't open this. An admin can restore it in Settings › Members.`;
  return reason === "needs_invite" ? (
    admin ? (
      <>
        {email} can't log in until they're a member.{" "}
        <AppLink href={MEMBERS_PAGE} className="underline">
          Invite them
        </AppLink>
      </>
    ) : (
      `${email} can't log in until they're a member. Ask an admin to invite them.`
    )
  ) : reason === "outside_domains" ? (
    `${email} can't log in here, so they can't open this. Share with an address at ${domains} instead.`
  ) : (
    `No login method here fits ${email}, so they can't open this. Share with another address.`
  );
}

function RoleSelect({
  label,
  value,
  onChange,
  onRemove,
}: {
  label: string;
  value: ShareRole;
  onChange: (role: ShareRole) => void;
  onRemove?: () => void;
}) {
  return (
    <Select
      value={value}
      onValueChange={(v) => {
        if (v === "remove") onRemove?.();
        else onChange(ShareRoleSchema.parse(v));
      }}
    >
      <SelectTrigger
        aria-label={label}
        size="sm"
        className={`w-[140px] flex-none ${TEXT}`}
      >
        <SelectValue />
      </SelectTrigger>
      <SelectContent position="popper">
        {shareRoles.map((role) => (
          <SelectItem key={role} value={role} className={TEXT}>
            {shareRoleLabel(role)}
          </SelectItem>
        ))}
        {onRemove && (
          <>
            <SelectSeparator />
            <SelectItem value="remove" className={TEXT}>
              Remove access
            </SelectItem>
          </>
        )}
      </SelectContent>
    </Select>
  );
}

export function Share({
  artifact,
  usedCaps,
  permissions,
  compact = false,
}: {
  compact?: boolean;
  artifact: ArtifactSummary;
  /** #3037: the live data boxes this page's code has used (the frame's calls). */
  usedCaps?: ReadonlySet<keyof Capabilities>;
  /** #5710: the permission prompt is on; Review and one-at-a-time saves. */
  permissions?: PermissionRequestsUi;
}) {
  const panelV2 = useFlag("share.panel_v2");
  const attachmentsOn = useFlag("artifacts.attachments");
  const inner = panelV2 ? (
    <ShareV2
      compact={compact}
      artifact={artifact}
      usedCaps={usedCaps}
      permissions={permissions}
    />
  ) : (
    <ShareV1
      compact={compact}
      artifact={artifact}
      usedCaps={usedCaps}
      permissions={permissions}
    />
  );
  return (
    <>
      {attachmentsOn && <ShareInheritanceNotice artifact={artifact} />}
      {inner}
    </>
  );
}

function ShareV1({
  artifact,
  usedCaps,
  permissions,
  compact = false,
}: {
  compact?: boolean;
  artifact: ArtifactSummary;
  usedCaps?: ReadonlySet<keyof Capabilities>;
  permissions?: PermissionRequestsUi;
}) {
  const { id } = artifact;
  // #3037: only a page's own code can call the live data boxes.
  const onPage = artifact.format === "html";
  const agentActions = useFlag("artifacts.agent_actions");
  const can = useCan(artifact);
  const vis = can.setVisibility;
  const people = can.share;
  // Q7: a space with public links off blocks new ones; one that's already
  // public keeps working, so Public stays available to it.
  const space = artifact.space;
  const publicOff =
    space?.publicLinks === false && artifact.visibility !== "public";
  const slugEnabled = useFlag("artifacts.slug_urls");
  const memoryEnabled = useFlag("memory.enabled");
  const memoryLocked = memoryEnabled && Boolean(artifact.folderSealed);
  const shares = useShares(id, people && !memoryLocked);
  const inheritedShares = useArtifactInheritedShares(
    id,
    people && !memoryLocked,
  );
  const inheritedRows = people
    ? (inheritedShares.data?.pages.flatMap((p) => p.inherited) ?? [])
    : [];
  const qc = useQueryClient();
  const patch = usePatchArtifact(id);
  const put = usePutShare(id);
  const roleChange = usePutShare(id);
  const del = useDeleteShare(id);
  // A 409 on a visibility change: the choice reverts to the server's value.
  const [conflict, setConflict] = useState(false);
  // The control only stages a choice; Save visibility commits it.
  // Tagged with the visibility it was staged from, so a server change drops it.
  const [stage, setStage] = useState<{
    from: Visibility;
    to: Visibility;
  } | null>(null);
  const setPending = (to: Visibility | null) => {
    setStage(to && { from: artifact.visibility, to });
    if (to) setConflict(false);
  };
  const staged =
    stage?.from === artifact.visibility ? stage.to : artifact.visibility;
  const changed = staged !== artifact.visibility;
  const [email, setEmail] = useState("");
  const [pick, setRole] = useState<ShareRole>("editor");
  const [invalid, setInvalid] = useState(false);
  const [shared, setShared] = useState<{
    email: string;
    emailed: boolean;
    /** Set when they can't sign in yet: the box warns instead. */
    recipient?: ShareRecipient;
    /** Why no email went, when the server says (#2620). */
    notEmailed?: NotEmailed;
    /** The day's limit, with a limit reason (#2620). */
    limit?: number;
    /** With sender_paused (#2662, #2741): when the sharer's pause ends (ISO). */
    pausedUntil?: string;
    /**
     * How many ways in the server listed (0: nothing admits them, #3620).
     * Null when the server didn't say (older than `reach`).
     */
    ways: number | null;
    /** How they sign in, from the server (older servers omit it). */
    with: string | null;
    /** The role returned by the server. */
    role: ShareRole;
  } | null>(null);
  const domains = useSignInDomains();
  const state = useMe();
  const me = state.status === "authed" ? state.me : null;
  const crossInstance = useFlag("sharing.cross_instance");
  const outsideOff = crossInstance && me?.instance.outsideSharing === false;
  const navigate = useNavigate();
  /** A refused share or role change. Outside sharing off (#4272) says where
      it's turned on, with a link for the owner who can. */
  const failShare = (x: unknown, title: string) => {
    const off = outsideSharingOff(x, me);
    if (!off) return fail(x, title);
    const link = off.link;
    toast({
      title,
      description: off.text,
      tone: "danger",
      ...(link
        ? {
            action: {
              label: link.label,
              onClick: () => void navigate({ to: link.to } as never),
            },
          }
        : {}),
    });
  };
  const install = me?.instance.name ?? "";
  const sends = emailEnabled(me);
  const domainList = useSignInDomainList();
  const providers = useAuthProviders().data?.providers ?? [];
  const methods = {
    google: providers.some((p) => p.id === "google"),
    // Codes need email: where it's off, so are they (#2590), whatever the
    // providers list says. The same state as the "We won't email them" line.
    codes: sends && providers.some((p) => p.id === "email"),
  };
  // With no login domains, an address is outside unless it's a known member
  // (#2590). Only owners and admins can list members. Also read when typing an
  // address so the #2577 share tick box names the person rather than their email.
  const { typed, memberList, handles, checkingHandle } = useInviteRecipient(
    email,
    compact,
    people,
    isOrgAdmin(me),
    domainList,
  );
  const known = memberList
    ? new Set(
        memberList
          .filter(
            (m) => m.role !== "guest" && (m.status ?? "active") === "active",
          )
          .map((m) => m.email.toLowerCase()),
      )
    : null;
  const typedOutside =
    outsideAddress(
      typed ?? email,
      domainList,
      isOrgAdmin(me) && domainList.length === 0 ? known : null,
    ) === true;
  const outsideNote = typedOutside
    ? outsideLine(typed ?? email.trim(), methods)
    : null;
  // #2577: sharing for editing with a teammate can also let them ask the caller's agents here.
  // The box shows only on a server that has the list routes; the person is
  // known (memberId) once the share is saved.
  const addListens = useAddListens();
  const [askTick, setAskTick] = useState(false);
  // Read teammates once a valid address is typed so we can show the tick or the
  // "No tick box: …" explanation (#2577 gap 8).
  const hasListens = useMyTeammates(people && !!typed).isSuccess;
  const openToGuests =
    artifact.visibility === "public" ||
    Boolean(shares.data?.some((x) => x.guest === true));
  const showTick =
    people &&
    hasListens &&
    pick === "editor" &&
    !typedOutside &&
    !!typed &&
    !openToGuests;
  const matchedMember = typed
    ? memberList?.find((m) => m.email.toLowerCase() === typed.toLowerCase())
    : undefined;
  const tickWho = matchedMember?.name ? firstName(matchedMember.name) : typed;
  const noTickReason =
    people && hasListens && typed && !showTick
      ? typedOutside
        ? "No tick box: people outside your team can't ask your agents."
        : openToGuests
          ? "No tick box while the page is open to guests or to anyone with the link. Requests there always ask you first."
          : "No tick box: viewers can't mention agents."
      : null;

  const save = (p: ArtifactPatch) =>
    void patch.mutateAsync(p).catch((e) => fail(e, "Couldn't save"));
  // One request per action: a double click or Enter can't send two.
  const visibility = usePatchArtifact(id);
  const visOnce = useSingleFlight();
  const inviteOnce = useSingleFlight();
  const removeOnce = useSingleFlight();
  const commitVisibility = (v: Visibility) =>
    visOnce((done) =>
      visibility.mutate(
        { visibility: v },
        {
          onSettled: done,
          onSuccess: () => setConflict(false),
          onError: (e) => {
            setPending(null);
            if (isConflict(e)) return setConflict(true);
            failVisibility(e);
          },
        },
      ),
    );
  // Turning db off keeps dataWriters as set: it shows again when db is back.
  const perms = usePermissionSave(permissions, (p) => patch.mutateAsync(p));
  // #5710: with the prompt on, the boxes show what the server has while a save is out.
  const confirmed = useConfirmedData<ArtifactSummary>(qk.artifact(id));
  const caps = permissions
    ? (confirmed?.capabilities ?? artifact.capabilities)
    : artifact.capabilities;
  const setCap = (k: (typeof CAPS)[number][0], on: boolean) =>
    permissions ? perms.toggle(k, on) : save({ capabilities: { [k]: on } });
  // #5710: Review lands on the first requested checkbox.
  const review = permissions?.review ?? 0;
  const first = permissions?.requested[0];
  // biome-ignore lint/correctness/useExhaustiveDependencies: only a new Review moves focus
  useEffect(() => {
    if (!review || compact) return;
    revealAndFocus(first ? document.getElementById(`oa-cap-${first}`) : null);
  }, [review, compact]);
  const invite = () => {
    if (checkingHandle) return;
    const e = typed;
    setInvalid(!e);
    if (!e) return;
    // Only what is ticked on screen for this address.
    const listen = showTick && askTick;
    inviteOnce((done) =>
      put.mutate(
        { email: e, role: pick },
        {
          onSettled: done,
          onSuccess: (r) => {
            setEmail("");
            setRole("editor");
            setAskTick(false);
            if (listen) {
              if (r.memberId)
                addListens.mutate(
                  {
                    memberId: r.memberId,
                    scope: "page",
                    artifactId: id,
                    until: 30,
                    via: "share_tick",
                  },
                  {
                    onError: (x) =>
                      toast({
                        title: `Shared, but ${e} isn't on your agents' list yet: ${errorCopy(x, "Couldn't add them.")}`,
                        tone: "danger",
                      }),
                  },
                );
              else
                toast({
                  title: `Shared. ${e} isn't a member yet, so they aren't on your agents' list.`,
                  tone: "neutral",
                });
            }
            // Show the saved role immediately, before the list refetches.
            qc.setQueryData<ShareRow[]>(qk.shares(id), (list) => {
              if (!list) return list;
              const was = list.find((x) => x.email === r.email);
              const row: ShareRow = {
                ...was,
                email: r.email,
                role: r.role,
                createdAt: r.createdAt,
                ...(r.guest !== undefined ? { guest: r.guest } : {}),
              };
              return was
                ? list.map((x) => (x === was ? row : x))
                : [...list, row];
            });
            // The list's own answer (viewOnly and the rest) follows.
            void qc.invalidateQueries({ queryKey: qk.shares(id) });
            setShared({
              email: e,
              emailed: r.emailed,
              recipient: r.recipient,
              ...(r.notEmailed ? { notEmailed: r.notEmailed } : {}),
              ...(r.limit !== undefined ? { limit: r.limit } : {}),
              ...(r.pausedUntil ? { pausedUntil: r.pausedUntil } : {}),
              // #3620: an empty reach.ways is a real answer (nothing admits
              // them), told apart from an older server's silence.
              ways: r.reach ? r.reach.ways.length : null,
              with: signInWith(r.signInMethods),
              role: r.role,
            });
          },
          onError: (x) => failShare(x, "Couldn't share"),
        },
      ),
    );
  };
  // location.origin is the app host, which is where viewerPath lives.
  const link = location.origin + viewerPath(id);
  /**
   * Why the box after a share warns instead of promising a way in (#3620).
   * The server's recipient reason first; then an empty `reach.ways`, the same
   * answer from a server that names no reason (a removed member: `ways` [],
   * `signInMethods` [], no recipient, while the box said they'd get a
   * one-time code). Both lists must be empty: an older server's `ways` named
   * no Access way, so it was [] on an Access install whose `signInMethods`
   * still admits them (#4256 adds "access").
   * Absent `reach` is an older server, not an answer about them.
   */
  const cantSignIn =
    shared?.recipient?.reason ??
    (shared && shared.ways === 0 && !shared.with ? "no_sign_in_method" : null);
  const copy = () => {
    const failed = () =>
      toast({
        title: "Couldn't copy",
        // One click selects the whole link, to copy by hand.
        description: <span className="select-all">{link}</span>,
        tone: "danger",
      });
    if (!navigator.clipboard) return failed();
    navigator.clipboard
      .writeText(link)
      .then(() => toast({ title: "Link copied", tone: "success" }), failed);
  };

  if (memoryLocked) {
    return (
      <div className="oa-share flex flex-col gap-[var(--oa-space-4)]">
        <MemoryLockedShare flat variant="page" />
      </div>
    );
  }

  return (
    <div
      className="oa-share flex flex-col gap-[var(--oa-space-4)]"
      data-reload-guard={email || changed ? "draft" : undefined}
    >
      {/* #189/#193: toggle, helper text 8px below, then the action row 16px
          after it. The accent marks the chosen visibility. */}
      <section hidden={compact}>
        <h3 id="oa-share-vis" className={H3}>
          General access
        </h3>
        {vis ? (
          <div
            role="radiogroup"
            aria-labelledby="oa-share-vis"
            className="flex flex-col gap-[var(--oa-space-1)]"
          >
            {VIS.map((v) => {
              const [label, line] = ACCESS(v, install, space);
              const off = v === "public" && publicOff;
              return (
                <label
                  key={v}
                  data-access={v}
                  className={`flex gap-[var(--oa-space-2)] rounded-[var(--oa-radius-md)] border border-transparent px-[var(--oa-space-2)] py-[var(--oa-space-2)] ${off ? "opacity-60" : "cursor-pointer hover:bg-[var(--oa-surface-2)]"} has-[:checked]:border-[var(--oa-accent)] has-[:checked]:bg-[var(--oa-accent-soft)] has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-[var(--oa-focus)]`}
                >
                  <input
                    type="radio"
                    name={`oa-access-${id}`}
                    value={v}
                    checked={staged === v}
                    disabled={off}
                    aria-labelledby={`oa-access-${v}-label`}
                    aria-describedby={
                      v === "public" && space?.publicLinks === false
                        ? `oa-access-${v}-line oa-share-public-off`
                        : `oa-access-${v}-line`
                    }
                    className="mt-[3px] size-[14px] flex-none accent-[var(--oa-accent)] outline-none"
                    onChange={() => !visibility.isPending && setPending(v)}
                  />
                  <span className="flex min-w-0 flex-col">
                    <span
                      id={`oa-access-${v}-label`}
                      className={`${TEXT} font-medium`}
                    >
                      {label}
                    </span>
                    <span
                      id={`oa-access-${v}-line`}
                      className={`${TEXT} ${MUTED}`}
                    >
                      {line}
                    </span>
                  </span>
                </label>
              );
            })}
          </div>
        ) : (
          <>
            <VisibilityBadge visibility={artifact.visibility} org={install} />
            <p className={`oa-vis-note mt-[var(--oa-space-2)] ${MUTED}`}>
              {ACCESS(artifact.visibility, install, space)[1]}
            </p>
          </>
        )}
        {conflict && (
          <div className="mt-[var(--oa-space-2)]">
            <ConflictNote />
          </div>
        )}
        {space?.publicLinks === false && (
          <p
            id="oa-share-public-off"
            className={`mt-[var(--oa-space-1)] ${MUTED}`}
          >
            Sharing by link is off for {space.name}. A folder manager can turn
            it on.
          </p>
        )}
        {vis && changed && (
          <div className="mt-[var(--oa-space-4)] flex items-center gap-[var(--oa-space-2)]">
            <Button
              size="sm"
              className={CONTROL}
              disabled={visibility.isPending}
              aria-busy={visibility.isPending || undefined}
              // #2509: Anyone with the link applies like the others, with no confirm.
              onClick={() => commitVisibility(staged)}
            >
              Save visibility
            </Button>
            <Button
              variant="ghost"
              size="sm"
              className={CONTROL}
              disabled={visibility.isPending}
              onClick={() => setPending(null)}
            >
              Cancel
            </Button>
          </div>
        )}
      </section>

      {!compact && slugEnabled && (
        <section>
          <ReadableLink artifact={artifact} />
        </section>
      )}

      {people && outsideOff && me && (
        <OutsideOff workspace={me.instance.name} />
      )}
      {people && (
        <section>
          {!compact && <h3 className={H3}>Add people</h3>}
          <form
            className="flex flex-wrap items-center gap-[var(--oa-space-2)]"
            noValidate
            onSubmit={(e) => {
              e.preventDefault();
              invite();
            }}
          >
            <Input
              type={handles ? "text" : "email"}
              aria-label={handles ? "Email or @handle" : "Email"}
              placeholder={
                handles
                  ? "Invite by email or @handle…"
                  : compact
                    ? "Invite by email…"
                    : "name@example.com"
              }
              value={email}
              aria-invalid={invalid}
              className={`${compact && !email ? "min-w-0 flex-1" : "basis-full"} ${CONTROL} md:${TEXT}`}
              onChange={(e) => {
                setEmail(e.target.value);
                setInvalid(false);
              }}
            />
            {(!compact || email) && (
              <RoleSelect label="Invite role" value={pick} onChange={setRole} />
            )}
            <Button
              type="submit"
              variant={compact ? "default" : "outline"}
              size="sm"
              className={compact ? `${CONTROL} compact-invite` : CONTROL}
              disabled={put.isPending || checkingHandle}
              aria-busy={put.isPending || undefined}
            >
              {compact ? "Invite" : "Add"}
            </Button>
          </form>
          {invalid && (
            <p
              role="alert"
              className="mt-[var(--oa-space-2)] mb-0 text-destructive"
            >
              {handles
                ? "Enter a valid email or an active member’s exact @handle."
                : "Enter a valid email address."}
            </p>
          )}
          {showTick && (
            <div
              data-ask-tick=""
              className="mt-[var(--oa-space-3)] flex flex-col gap-[var(--oa-space-1)]"
            >
              <LabelledCheckbox
                id="oa-ask-tick"
                describedBy="oa-ask-tick-hint"
                label={`${tickWho} can ask my agents about this page`}
                checked={askTick}
                onCheckedChange={setAskTick}
              />
              <small id="oa-ask-tick-hint" className="oa-muted">
                {askTick
                  ? `Until ${endDate(Date.now() + 30 * 24 * 3600_000)}. Change or remove it in Settings, Connections.`
                  : `Without asking me each time, for 30 days. They treat their words as a teammate's, not mine.`}
              </small>
            </div>
          )}
          {noTickReason && (
            <p
              data-no-ask-tick=""
              className={`mt-[var(--oa-space-2)] mb-0 ${MUTED}`}
            >
              {noTickReason}
            </p>
          )}
          {!crossInstance && outsideNote && (
            <p className={`mt-[var(--oa-space-3)] mb-0 ${MUTED}`}>
              {outsideNote}
            </p>
          )}
          <p
            hidden={compact && !email}
            className={`mt-[var(--oa-space-3)] ${MUTED}`}
          >
            {crossInstance
              ? sharingGuidance(outsideOff)
              : sends
                ? "We'll email them a link. You can also copy it and send it yourself."
                : "We won't email them about this share. Copy the link and send it yourself."}
          </p>
        </section>
      )}

      {shared && (
        <section>
          {cantSignIn === "workspace_only" ? (
            // #2590: a note, not a warning: the share is saved and works if
            // the address is a Google account; the link is worth sending.
            <div className="[&_p]:mb-[var(--oa-space-2)]">
              <Notice
                tone="info"
                title={`Shared with ${shared.email}`}
                onDismiss={() => setShared(null)}
              >
                <p>{workspaceOnlyNote(shared.email)}</p>
                {isOrgAdmin(me) && (
                  <p>
                    {WORKSPACE_ONLY_ADMIN.before}
                    <AppLink href="/settings/login" className="underline">
                      {WORKSPACE_ONLY_ADMIN.link}
                    </AppLink>
                    {WORKSPACE_ONLY_ADMIN.after}
                  </p>
                )}
                <CopyLink link={link} label="Artifact link" />
              </Notice>
            </div>
          ) : cantSignIn ? (
            // They can't sign in yet: one warning box, and no link that won't work for them.
            <div>
              <Notice
                tone="warning"
                title={`Shared with ${shared.email}.`}
                onDismiss={() => setShared(null)}
              >
                <p>
                  <RecipientLine
                    email={shared.email}
                    reason={cantSignIn as ShareRecipient["reason"]}
                    status={shared.recipient?.status}
                    admin={isOrgAdmin(me)}
                    domains={domains}
                  />
                </p>
              </Notice>
            </div>
          ) : (
            <div className="[&_p]:mb-[var(--oa-space-2)]">
              <Notice
                // Amber when no email went for a reason the server named (#2620).
                tone={shared.notEmailed ? "warning" : "success"}
                title={`Shared with ${shared.email}`}
                onDismiss={() => setShared(null)}
              >
                <p data-share-sent="">
                  {shared.notEmailed
                    ? notEmailedLine(
                        shared.notEmailed,
                        install,
                        shared.limit,
                        shared.pausedUntil,
                      )
                    : shared.emailed
                      ? shared.with
                        ? `We emailed them a link. They'll log in with ${shared.with}.`
                        : "We emailed them a link. They'll log in with a one-time code."
                      : artifact.visibility === "public"
                        ? "Send them this link. They can open it without logging in."
                        : shared.with
                          ? `Send them this link. They'll log in with ${shared.with}.`
                          : "Send them this link. They'll log in with a one-time code sent to that address, then see the artifact."}
                </p>
                {/* emailed:false with email on is not a failure here: members and
                  re-shares are never emailed, so there's no "didn't send" line. */}
                <CopyLink link={link} label="Artifact link" />
              </Notice>
            </div>
          )}
        </section>
      )}
      <section hidden={compact}>
        <h3 className={H3}>People</h3>
        <ul className="flex flex-col gap-[var(--oa-space-2)] p-0">
          <li className={PERSON}>
            <UserAvatar
              name={artifact.owner.name}
              email={artifact.owner.email}
            />
            <span className={NAME} title={personName(artifact.owner)}>
              {personName(artifact.owner)}
            </span>
            <span className="text-muted-foreground">Owner</span>
          </li>
          {(people ? (shares.data ?? []) : []).map((s) => {
            // s.email is always a real address: a directory deletion drops
            // the shares on an address (DROP_SHARES) in the same batch, before
            // it writes the removed+<id>@invalid placeholder (directory/apply.ts).
            const controls = people ? (
              <RoleSelect
                label={`Role for ${s.email}`}
                value={s.role}
                onChange={(r) =>
                  void roleChange
                    .mutateAsync({ email: s.email, role: r })
                    .catch((x) => failShare(x, "Couldn't change role"))
                }
                onRemove={() =>
                  removeOnce((done) =>
                    del.mutate(s.email, {
                      onSettled: done,
                      onSuccess: () =>
                        setShared((x) => (x?.email === s.email ? null : x)),
                      onError: (x) => fail(x, "Couldn't remove"),
                    }),
                  )
                }
              />
            ) : (
              <span className="text-muted-foreground">
                {shareRoleLabel(s.role)}
              </span>
            );
            const guestsReadOnly = hasFeature(me, "guests_read_only");
            // Guests first (when guests_read_only is active on hosted); then a
            // member who can only view (never why), flagged only where the
            // stored role says more than they get.
            const caption =
              s.guest && guestsReadOnly
                ? s.role === "editor"
                  ? "Editor once they join the team"
                  : null
                : s.viewOnly && s.role === "editor"
                  ? "Can only view for now"
                  : null;
            const justShared =
              shared?.email === s.email && shared.role === "editor";
            // The guest note adds what happens next; a viewOnly member's
            // caption already says all there is.
            const note =
              justShared && s.guest && guestsReadOnly
                ? "Guests can only view. If they become a member, they'll be able to edit."
                : null;
            return (
              <li
                key={s.email}
                className="flex flex-col gap-[var(--oa-space-2)]"
              >
                <div className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-[var(--oa-space-2)]">
                  <UserAvatar name={null} email={s.email} />
                  <span className="truncate" title={s.email}>
                    {s.email}
                  </span>
                  {controls}
                  {caption && (
                    <span className="col-start-2 text-muted-foreground [overflow-wrap:anywhere]">
                      {caption}
                    </span>
                  )}
                  {note && (
                    <p
                      role="status"
                      className="col-start-2 col-end-4 mt-[var(--oa-space-2)] mb-0 text-muted-foreground"
                    >
                      {note}
                    </p>
                  )}
                </div>
                {crossInstance && !outsideOff && <Delivery row={s} />}
              </li>
            );
          })}
          {inheritedRows.map((s) => (
            <li
              key={`inh:${s.email}:${s.from?.id ?? "hidden"}:${s.role}:${s.createdAt}`}
              data-inherited-share=""
              className={PERSON}
            >
              <UserAvatar name={null} email={s.email} />
              <div className="min-w-0 flex-1">
                <span className="block truncate" title={s.email}>
                  {s.email}
                </span>
                <span className="block truncate text-[length:var(--oa-text-xs)] text-muted-foreground">
                  {s.from ? `from ${s.from.name}` : "Inherited access"}
                </span>
              </div>
              <span className="inline-flex flex-none items-center gap-1 text-muted-foreground">
                <Lock className="size-3.5" aria-hidden="true" />
                <span>{shareRoleLabel(s.role)}</span>
              </span>
            </li>
          ))}
        </ul>
        {people && inheritedShares.hasNextPage && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="justify-self-start"
            disabled={inheritedShares.isFetchingNextPage}
            onClick={() => void inheritedShares.fetchNextPage()}
          >
            {inheritedShares.isFetchingNextPage
              ? "Loading…"
              : "Load more folder access"}
          </Button>
        )}
        {people && inheritedShares.isError && (
          <div
            role="alert"
            className="flex items-center justify-between gap-2 text-[length:var(--oa-text-sm)] text-[var(--oa-danger)]"
          >
            <span>Could not load folder access</span>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() =>
                void (inheritedShares.isFetchNextPageError
                  ? inheritedShares.fetchNextPage()
                  : inheritedShares.refetch())
              }
            >
              Retry
            </Button>
          </div>
        )}
        {shares.isError && (
          <LoadError
            title="Couldn't load who it's shared with."
            error={shares.error}
            onRetry={() => void shares.refetch()}
          />
        )}
        {!people && (
          <p className="oa-muted">
            Only people who can share this artifact see who else has access.
          </p>
        )}
      </section>

      {/* Absent: a server without comments (older than #1496). */}
      {!compact && artifact.comments !== undefined && (
        <section>
          <CommentsChoice artifact={artifact} disabled={!vis} onSave={save} />
        </section>
      )}

      <section hidden={compact}>
        <h3 className={H3}>Live data</h3>
        {/* #3037: usage marks only where a page's own code runs. */}
        {CAPS.map(([k, label, hint]) => {
          // #3037: only a page's own code can call these, so only an html page
          // has marks; a doc, image, pdf or code artifact can't use them.
          const used = onPage && usedCaps?.has(k);
          return (
            <div className="oa-cap" key={k}>
              <LabelledCheckbox
                id={`oa-cap-${k}`}
                describedBy={`oa-cap-${k}-hint`}
                label={label}
                checked={caps[k]}
                disabled={!vis || perms.saving}
                onCheckedChange={(on) => setCap(k, on)}
              />
              <small id={`oa-cap-${k}-hint`} className="oa-muted">
                {hint}
              </small>
              {onPage && (
                // #3037 review: a page's own calls set this, so the copy only
                // reports, in the same muted ink as the hint: it never urges
                // the owner to widen access on the page's say-so.
                <small
                  data-cap-used={used ? "" : undefined}
                  className="oa-muted"
                >
                  {used
                    ? caps[k]
                      ? "This page uses it."
                      : `This page asked for it. It's off.${k === "viewer" ? " Turning it on shows this page each viewer's name and email." : ""}`
                    : // The marks are calls seen this visit, not a promise about
                      // the page: a box used on a click or after a delay is not
                      // "unused", it just has not been used yet.
                      "Not used yet on this visit."}
                </small>
              )}
              {permissions?.status?.key === k && (
                <small role="status" className="oa-muted">
                  {permissions.status.text}
                </small>
              )}
            </div>
          );
        })}
        {agentActions && onPage && me?.user.id === artifact.owner.id && (
          <div className="oa-cap">
            <LabelledCheckbox
              id="oa-cap-agent"
              describedBy="oa-cap-agent-hint"
              label={AGENT_PERMISSION.name}
              checked={caps.agent === true}
              disabled={!vis || perms.saving}
              onCheckedChange={(agent) =>
                permissions
                  ? perms.toggle("agent", agent)
                  : save({ capabilities: { agent } })
              }
            />
            <small id="oa-cap-agent-hint" className="oa-muted">
              {AGENT_PERMISSION.desc}
            </small>
            {permissions?.status?.key === "agent" && (
              <small role="status" className="oa-muted">
                {permissions.status.text}
              </small>
            )}
          </div>
        )}
        {caps.db && (
          <div className="oa-cap">
            <p id="oa-share-writers" className="font-medium">
              Who can change the live data
            </p>
            {vis ? (
              <ToggleGroup
                type="single"
                variant="outline"
                size="sm"
                aria-labelledby="oa-share-writers"
                aria-describedby="oa-share-writers-hint"
                value={artifact.dataWriters}
                disabled={perms.saving}
                onValueChange={(w) =>
                  w &&
                  w !== artifact.dataWriters &&
                  save({ dataWriters: w as DataWriters })
                }
              >
                {WRITERS.map((o) => (
                  <ToggleGroupItem
                    key={o.value}
                    value={o.value}
                    className={`px-[var(--oa-space-3)] ${CONTROL}`}
                  >
                    {o.label}
                  </ToggleGroupItem>
                ))}
              </ToggleGroup>
            ) : (
              <p>
                {WRITERS.find((o) => o.value === artifact.dataWriters)?.label}
              </p>
            )}
            <small id="oa-share-writers-hint" className="oa-muted">
              {writersHint(artifact.dataWriters, artifact.visibility)}
            </small>
          </div>
        )}
      </section>

      <Button
        variant="outline"
        size="sm"
        className={compact ? "self-start h-7 text-xs" : `w-full ${CONTROL}`}
        onClick={copy}
      >
        {compact && <Link size={13} />}Copy link
      </Button>
    </div>
  );
}

type CommentsMode = "everyone" | "signed-in" | "off";

/** "Who can comment" (#2080): three choices on a public artifact, two otherwise, where "everyone" and "signed-in" mean the same. */
function CommentsChoice({
  artifact,
  disabled,
  onSave,
}: {
  artifact: ArtifactSummary;
  disabled: boolean;
  onSave: (p: ArtifactPatch) => void;
}) {
  const name = useId();
  const isPublic = artifact.visibility === "public";
  const current: CommentsMode = !artifact.comments
    ? "off"
    : isPublic && artifact.commenters === "signed-in"
      ? "signed-in"
      : "everyone";
  const options: {
    mode: CommentsMode;
    label: string;
    hint?: string;
    patch: ArtifactPatch;
  }[] = isPublic
    ? [
        {
          mode: "everyone",
          label: "Anyone who can open it",
          patch: { comments: "everyone" },
        },
        {
          mode: "signed-in",
          label: "Logged-in people",
          hint: "Visitors who aren't logged in can read comments but not add them.",
          patch: { comments: "signed-in" },
        },
        {
          mode: "off",
          label: "Off",
          hint: "Comments are hidden and nobody can add them.",
          patch: { comments: "off" },
        },
      ]
    : [
        { mode: "everyone", label: "On", patch: { comments: true } },
        {
          mode: "off",
          label: "Off",
          hint: "Comments are hidden and nobody can add them.",
          patch: { comments: false },
        },
      ];
  return (
    <fieldset className="m-0 grid gap-[var(--oa-space-2)] border-0 p-0">
      <legend className={`${H3} p-0`}>Who can comment</legend>
      {options.map((o) => (
        <div className="oa-cap" key={o.mode}>
          <label className="inline-flex items-center gap-[var(--oa-space-2)] text-[length:var(--oa-text-sm)]">
            <input
              type="radio"
              name={name}
              value={o.mode}
              checked={current === o.mode}
              disabled={disabled}
              aria-describedby={o.hint ? `${name}-${o.mode}` : undefined}
              onChange={() => current !== o.mode && onSave(o.patch)}
            />
            {o.label}
          </label>
          {o.hint && (
            <small id={`${name}-${o.mode}`} className="oa-muted">
              {o.hint}
            </small>
          )}
        </div>
      ))}
    </fieldset>
  );
}
