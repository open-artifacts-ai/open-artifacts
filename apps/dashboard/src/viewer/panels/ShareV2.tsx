import {
  type ArtifactPatch,
  type ArtifactSummary,
  type Capabilities,
  type DataWriters,
  type ShareRole,
  ShareRoleSchema,
  type Share as ShareRow,
  shareRoleLabel,
  slugPath,
  type Visibility,
  viewerPath,
} from "@oa/shared";
import {
  Button,
  Input,
  Select,
  SelectContent,
  SelectItem,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from "@oa/ui/shadcn";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { Check, ChevronDown, ChevronRight, Lock } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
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
import { firstName } from "../../foryou/held";
import { ConflictNote, isConflict } from "../../layout/ConflictNote";
import { CopyLink } from "../../layout/CopyLink";
import { LabelledCheckbox } from "../../layout/LabelledCheckbox";
import { LoadError } from "../../layout/LoadError";
import { Notice } from "../../layout/Notice";
import { isReleased, personName } from "../../layout/person";
import { toast } from "../../layout/toast";
import { UserAvatar } from "../../layout/UserAvatar";
import { AppLink } from "../../library/AppLink";
import { isOrgAdmin } from "../../settings/spaces/access";
import { Delivery, OutsideOff, sharingGuidance } from "../../sharing/Delivery";
import {
  focusPermission,
  type PermissionRequestsUi,
  usePermissionSave,
} from "../permissionRequests";
import { ReadableLink } from "./ReadableLink";
import { ACCESS, useInviteRecipient } from "./Share";
import {
  type NotEmailed,
  notEmailedLine,
  outsideAddress,
  outsideLine,
  shareRoles,
  WORKSPACE_ONLY_ADMIN,
  workspaceOnlyNote,
} from "./shareRoles";

const MEMBERS_PAGE = "/settings/members";

function RecipientLine({
  email,
  reason,
  status,
  admin,
  domains,
}: {
  email: string;
  reason: ShareRecipient["reason"];
  status?: ShareRecipient["status"];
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

const TEXT = "text-[length:var(--oa-text-sm)]";
const CONTROL = `h-[30px] ${TEXT}`;
const LABEL = "text-[12px] font-semibold text-muted-foreground";

const fail = (e: unknown, fallback: string) =>
  toast({
    title: e instanceof ApiClientError ? e.message : fallback,
    tone: "danger",
  });
const failVisibility = (e: unknown) =>
  e instanceof ApiClientError && e.code === "public_links_off"
    ? toast({
        title: "Couldn't save",
        description: errorCopy(e, ""),
        tone: "danger",
      })
    : fail(e, "Couldn't save");

function CompactRoleSelect({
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
        className="h-[27px] w-auto flex-none border-[var(--oa-divider)] bg-[var(--oa-surface-2)] px-[8px] text-[12px] font-medium"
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

function GuestTooltip() {
  const [open, setOpen] = useState(false);
  return (
    <span className="relative inline-flex flex-none items-center">
      <button
        type="button"
        className="inline-grid size-[16px] cursor-pointer place-items-center rounded-full border border-[var(--oa-border)] bg-[var(--oa-surface-2)] p-0 text-[10px] font-bold text-muted-foreground hover:border-[var(--oa-accent)] hover:bg-[var(--oa-accent-soft)] hover:text-[var(--oa-accent-fg)] focus-visible:border-[var(--oa-accent)] focus-visible:text-[var(--oa-accent-fg)] focus-visible:outline-none"
        aria-label="Why guests are view-only until they join"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        onBlur={() => setOpen(false)}
      >
        ?
      </button>
      {open && (
        <span
          role="tooltip"
          className="absolute left-[-110px] top-[22px] z-40 w-[244px] rounded-[8px] bg-[var(--oa-surface)] p-[9px_11px] text-[11.5px] leading-[1.45] text-[var(--oa-text)] shadow-[var(--oa-shadow-tip)]"
        >
          <strong className="mb-[2px] block text-[12px]">
            View-only until they join the team
          </strong>
          Outside guests can only view this artifact for now. If they become a
          team member later, their saved Editor access applies automatically.
        </span>
      )}
    </span>
  );
}

function PersonRow({
  avatar,
  name,
  handle,
  email,
  line2,
  delivery,
  note,
  isYou,
  right,
  showGuestTooltip,
}: {
  avatar: React.ReactNode;
  name: string | null;
  handle?: string | null;
  email: string;
  line2?: string | null;
  delivery?: React.ReactNode;
  note?: string | null;
  isYou?: boolean;
  right: React.ReactNode;
  showGuestTooltip?: boolean;
}) {
  const displayName = name ?? email;
  return (
    <div className="flex flex-col gap-[4px]">
      <div className="flex items-start gap-[10px]">
        <div className="mt-[1px] flex-none">{avatar}</div>
        <div className="flex min-w-0 flex-1 flex-col gap-[1px]">
          <div className="flex min-w-0 items-baseline gap-[5px]">
            <span
              className="truncate text-[13px] font-semibold"
              title={displayName}
            >
              {displayName}
            </span>
            {handle && (
              <span className="flex-none text-[12px] text-muted-foreground">
                @{handle}
              </span>
            )}
            {isYou && (
              <span className="flex-none text-[11px] text-muted-foreground">
                (You)
              </span>
            )}
          </div>
          {delivery ??
            (line2 && (
              <div className="flex min-w-0 items-center gap-[4px] text-[11.5px] text-muted-foreground">
                <span className="min-w-0 truncate">{line2}</span>
                {showGuestTooltip && <GuestTooltip />}
              </div>
            ))}
        </div>
        <div className="mt-[1px] flex flex-none items-center gap-[4px] whitespace-nowrap text-[12px] text-muted-foreground">
          {right}
        </div>
      </div>
      {note && (
        <p
          role="status"
          className="m-0 pl-[42px] text-[11.5px] text-muted-foreground"
        >
          {note}
        </p>
      )}
    </div>
  );
}

const CAPS_V2 = [
  {
    key: "db" as const,
    name: "Shared page data",
    scope: "Shared",
    scopeHint: "Everyone sees the same updates",
    desc: "Lets everyone who opens this page save and see the same updates, like poll votes, signup lists, or a shared tracker.",
    hasWriters: true,
  },
  {
    key: "storage" as const,
    name: "Personal saved state",
    scope: "Private",
    scopeHint: "Only that person sees it",
    desc: "Remembers each signed-in person's own inputs across visits, like checklist progress or filters. Private to each person; nobody else sees it.",
    hasWriters: false,
  },
  {
    key: "viewer" as const,
    name: "See who is viewing",
    scope: "Identity",
    scopeHint: "Signed-in name & email",
    desc: "Shares each signed-in person's name and email with this page to pre-fill a form or record who submitted an entry.",
    hasWriters: false,
  },
] as const;

export const AGENT_PERMISSION = {
  key: "agent",
  name: "Agent actions",
  desc: "Lets this page suggest requests to an agent. You review each request before you send it.",
  hasWriters: false,
} as const;

const WRITERS: { value: DataWriters; label: string }[] = [
  { value: "viewers", label: "Everyone who can open it" },
  { value: "editors", label: "Only editors" },
];

function InteractivePermissions({
  artifact,
  owner,
  usedCaps,
  disabled,
  onSave,
  onSaveAsync,
  permissions: ui,
}: {
  artifact: ArtifactSummary;
  owner: boolean;
  usedCaps?: ReadonlySet<keyof Capabilities>;
  disabled: boolean;
  onSave: (p: ArtifactPatch) => void;
  onSaveAsync: (p: ArtifactPatch) => Promise<unknown>;
  /** #5710: the request prompt is on. Absent, this is the plain list. */
  permissions?: PermissionRequestsUi;
}) {
  const onPage = artifact.format === "html";
  // #5710: while a save is out the switches, tags and summary stay on what the
  // server has, never on the optimistic edit.
  const confirmed = useConfirmedData<ArtifactSummary>(qk.artifact(artifact.id));
  const caps = ui
    ? (confirmed?.capabilities ?? artifact.capabilities)
    : artifact.capabilities;
  const permissions =
    useFlag("artifacts.agent_actions") && owner
      ? [...CAPS_V2, AGENT_PERMISSION]
      : CAPS_V2;
  const activeCount = permissions.filter(({ key }) => caps[key]).length;
  const reqCount = permissions.filter(
    ({ key }) => !caps[key] && usedCaps?.has(key),
  ).length;
  const shouldAutoExpand = activeCount > 0 || reqCount > 0;
  const review = ui?.review ?? 0;
  const [expanded, setExpanded] = useState(shouldAutoExpand || review > 0);
  const { saving, toggle } = usePermissionSave(ui, onSaveAsync);

  // A request that arrives while Share is open opens the list in place. It
  // never moves focus. A collapse the person chose stays until the next
  // new request or an explicit Review.
  const seenRequests = useRef(reqCount);
  useEffect(() => {
    if (ui && reqCount > seenRequests.current) setExpanded(true);
    seenRequests.current = reqCount;
  }, [ui, reqCount]);

  // Review lands on the first requested switch.
  const reviewed = useRef(0);
  useEffect(() => {
    if (!review) return;
    setExpanded(true);
  }, [review]);
  useEffect(() => {
    if (!review || !expanded || reviewed.current === review) return;
    reviewed.current = review;
    focusPermission(ui?.requested[0]);
  }, [review, expanded, ui?.requested]);

  if (!onPage) return null;

  const summary = activeCount
    ? `${activeCount} active${reqCount ? ` · ${reqCount} requested` : ""}`
    : reqCount
      ? `${reqCount} requested`
      : "None active";

  return (
    <div className="rounded-[var(--oa-radius-lg)] border border-[var(--oa-divider)] bg-[var(--oa-surface-2)] overflow-hidden">
      <button
        type="button"
        className={`flex w-full items-center justify-between gap-[8px] border-0 bg-transparent px-[12px] py-[10px] text-left hover:bg-[var(--oa-sunken)]${ui ? " flex-wrap gap-y-[3px]" : ""}`}
        aria-expanded={expanded}
        data-permission-section=""
        onClick={() => setExpanded(!expanded)}
      >
        <span className="text-[12px] font-semibold whitespace-nowrap">
          Interactive page permissions
        </span>
        <span className="inline-flex flex-none items-center gap-[4px] text-[11px] text-muted-foreground whitespace-nowrap">
          <span>{summary}</span>
          {expanded ? (
            <ChevronDown className="size-3" />
          ) : (
            <ChevronRight className="size-3" />
          )}
        </span>
      </button>
      {expanded && (
        <div className="flex flex-col gap-[8px] px-[10px] pb-[10px]">
          <p className="m-0 px-[2px] pb-[2px] text-[11.5px] text-muted-foreground">
            Choose what this interactive page is allowed to save or see.
          </p>
          {permissions.map((cap) => {
            const isOn = caps[cap.key] === true;
            const isActive =
              isOn &&
              cap.key !== "agent" &&
              (cap.key !== "db" || usedCaps?.has("db"));
            const isRequested = !isOn && usedCaps?.has(cap.key);
            const status = ui?.status?.key === cap.key ? ui.status : null;
            const trust = `perm-${cap.key}-trust`;
            const warn = ui
              ? cap.key === "viewer" && !isOn
              : isRequested && cap.key === "viewer";
            return (
              <div
                key={cap.key}
                data-permission-card={cap.key}
                className={`flex scroll-mt-[12px] flex-col gap-[6px] rounded-[7px] border bg-[var(--oa-surface)] p-[10px_11px] ${isRequested ? (ui ? "border-[#bd901f]" : "border-[color-mix(in_srgb,var(--oa-warning)_55%,var(--oa-divider))]") : "border-[var(--oa-divider)]"}`}
              >
                {ui && isRequested && (
                  <b className="w-fit rounded-[4px] bg-[var(--oa-perm-gold)] px-[5px] py-px text-[10px] font-semibold text-[var(--oa-perm-gold-ink)]">
                    Requested
                  </b>
                )}
                <div className="flex items-start justify-between gap-[8px]">
                  <div className="flex min-w-0 flex-col gap-[3px]">
                    <div className="flex flex-wrap items-center gap-[6px]">
                      <span className="text-[12.5px] font-semibold">
                        {cap.name}
                      </span>
                      {isActive && (
                        <span className="rounded-full bg-[var(--oa-success-soft)] px-[6px] py-[1px] text-[10.5px] font-semibold text-[var(--oa-success-fg)]">
                          Active
                        </span>
                      )}
                      {!ui && isRequested && (
                        <span className="rounded-full bg-[var(--oa-warning-soft)] px-[6px] py-[1px] text-[10.5px] font-semibold text-[var(--oa-warning)]">
                          Requested
                        </span>
                      )}
                    </div>
                    {"scope" in cap && (
                      <span className="inline-flex w-fit items-center gap-[4px] rounded-[4px] border border-[var(--oa-divider)] bg-[var(--oa-surface-2)] px-[6px] py-[1px] text-[10.5px] font-semibold text-[var(--oa-text-2)]">
                        {cap.scope} &middot; {cap.scopeHint}
                      </span>
                    )}
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={isOn}
                    aria-label={cap.name}
                    aria-describedby={warn ? trust : undefined}
                    data-permission-switch={cap.key}
                    disabled={disabled || saving}
                    className={`relative h-[18px] w-[32px] flex-none cursor-pointer rounded-full border-0 p-0 ${isOn ? "bg-[var(--oa-accent)]" : "bg-[var(--oa-border)]"}`}
                    onClick={() =>
                      ui
                        ? toggle(cap.key, !isOn)
                        : onSave({ capabilities: { [cap.key]: !isOn } })
                    }
                  >
                    <span
                      className={`absolute left-[2px] top-[2px] size-[14px] rounded-full bg-white shadow-[0_1px_2px_rgba(0,0,0,0.25)] transition-transform duration-100 ${isOn ? "translate-x-[14px]" : ""}`}
                    />
                  </button>
                </div>
                <p className="m-0 text-[11.5px] leading-[1.42] text-[var(--oa-text-2)]">
                  {cap.desc}
                </p>
                {cap.hasWriters && isOn && (
                  <div className="mt-[2px] flex flex-col gap-[5px] border-t border-[var(--oa-divider)] pt-[8px]">
                    <label
                      className="text-[11.5px] font-semibold text-[var(--oa-text-2)]"
                      htmlFor="perm-db-writers"
                    >
                      Who can update shared data?
                    </label>
                    <div className="relative">
                      <select
                        id="perm-db-writers"
                        className="h-[28px] w-full cursor-pointer appearance-none rounded-[var(--oa-radius-md)] border border-[var(--oa-border)] bg-[var(--oa-surface)] pl-[9px] pr-[26px] text-[12px] font-medium"
                        value={artifact.dataWriters}
                        disabled={disabled || saving}
                        onChange={(e) =>
                          onSave({ dataWriters: e.target.value as DataWriters })
                        }
                      >
                        {WRITERS.map((o) => (
                          <option key={o.value} value={o.value}>
                            {o.label}
                          </option>
                        ))}
                      </select>
                      <ChevronDown
                        className="pointer-events-none absolute right-[8px] top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground"
                        aria-hidden="true"
                      />
                    </div>
                  </div>
                )}
                {warn && (
                  <div
                    id={trust}
                    className={`rounded-[6px] p-[6px_8px] text-[11px] leading-[1.4] ${ui ? "bg-[var(--oa-perm-warm)] text-[var(--oa-perm-brown)]" : "bg-[var(--oa-warning-soft)] text-[var(--oa-warning)]"}`}
                  >
                    {isRequested ? "This page asked for viewer identity. " : ""}
                    {ui
                      ? "Turn on only if you trust this page with people’s names and emails."
                      : "Turn on only if you trust this page with people's names and emails."}
                  </div>
                )}
                {status && (
                  <div
                    role="status"
                    className={`text-[12px] [overflow-wrap:anywhere] ${status.tone === "error" ? "text-[var(--oa-danger)]" : "text-[var(--oa-accent-fg)]"}`}
                  >
                    {status.text}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function ShareV2({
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
  const can = useCan(artifact);
  const viewOnly = artifact.capabilities.db && !can.dataWrite;
  const vis = can.setVisibility;
  const people = can.share;
  const space = artifact.space;
  const publicOff =
    space?.publicLinks === false && artifact.visibility !== "public";
  const memoryEnabled = useFlag("memory.enabled");
  const slugEnabled = useFlag("artifacts.slug_urls");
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
  const [conflict, setConflict] = useState(false);
  const [email, setEmail] = useState("");
  const [pick, setRole] = useState<ShareRole>("editor");
  const [invalid, setInvalid] = useState(false);
  const [shared, setShared] = useState<{
    email: string;
    emailed: boolean;
    recipient?: ShareRecipient;
    notEmailed?: NotEmailed;
    limit?: number;
    pausedUntil?: string;
    ways: number | null;
    with: string | null;
    role: ShareRole;
  } | null>(null);
  const state = useMe();
  const me = state.status === "authed" ? state.me : null;
  const crossInstance = useFlag("sharing.cross_instance");
  const outsideOff = crossInstance && me?.instance.outsideSharing === false;
  const navigate = useNavigate();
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
  const guestsReadOnly = hasFeature(me, "guests_read_only");
  const domains = useSignInDomains();
  const domainList = useSignInDomainList();
  const providers = useAuthProviders().data?.providers ?? [];
  const methods = {
    google: providers.some((p) => p.id === "google"),
    codes: sends && providers.some((p) => p.id === "email"),
  };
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
  const addListens = useAddListens();
  const [askTick, setAskTick] = useState(false);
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

  const save = (p: ArtifactPatch) =>
    void patch.mutateAsync(p).catch((e) => fail(e, "Couldn't save"));
  const inviteOnce = useSingleFlight();
  const removeOnce = useSingleFlight();
  const commitVisibility = (visibility: Visibility) => {
    void patch.mutateAsync({ visibility }).then(
      () => setConflict(false),
      (e) => {
        if (isConflict(e)) return setConflict(true);
        failVisibility(e);
      },
    );
  };

  const invite = () => {
    if (checkingHandle) return;
    const e = typed;
    setInvalid(!e);
    if (!e) return;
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
            void qc.invalidateQueries({ queryKey: qk.shares(id) });
            setShared({
              email: e,
              emailed: r.emailed,
              recipient: r.recipient,
              ...(r.notEmailed ? { notEmailed: r.notEmailed } : {}),
              ...(r.limit !== undefined ? { limit: r.limit } : {}),
              ...(r.pausedUntil ? { pausedUntil: r.pausedUntil } : {}),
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

  const isOwner = me?.user.id === artifact.owner.id;
  const ownerHandle =
    artifact.owner.handle ?? (isOwner ? me?.user.handle : null) ?? null;
  const useSlugLink = Boolean(slugEnabled && artifact.slug && ownerHandle);
  const link = useSlugLink
    ? location.origin + slugPath(ownerHandle as string, artifact.slug as string)
    : location.origin + viewerPath(id);

  const [linkCopied, setLinkCopied] = useState(false);
  const copyTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const copyLink = useCallback(() => {
    const failed = () =>
      toast({
        title: "Couldn't copy",
        description: <span className="select-all">{link}</span>,
        tone: "danger",
      });
    if (!navigator.clipboard) return failed();
    navigator.clipboard.writeText(link).then(() => {
      setLinkCopied(true);
      clearTimeout(copyTimer.current);
      copyTimer.current = setTimeout(() => setLinkCopied(false), 1400);
    }, failed);
  }, [link]);

  const cantSignIn =
    shared?.recipient?.reason ??
    (shared && shared.ways === 0 && !shared.with ? "no_sign_in_method" : null);

  const shareCount = 1 + (shares.data?.length ?? 0) + inheritedRows.length;
  const accessLabel =
    artifact.visibility === "public"
      ? "Public link"
      : artifact.visibility === "team"
        ? "Team access"
        : "Restricted";
  const footMeta = useSlugLink
    ? `${accessLabel} · /@${ownerHandle}/${artifact.slug}`
    : `${accessLabel} · ${shareCount} ${shareCount === 1 ? "person" : "people"}`;

  if (memoryLocked) {
    return (
      <div className="oa-share flex flex-col gap-[var(--oa-space-4)]">
        <MemoryLockedShare flat variant="page" />
      </div>
    );
  }

  const isPublic = artifact.visibility === "public";
  type CommentsMode = "everyone" | "signed-in" | "off";
  const commentMode: CommentsMode = !artifact.comments
    ? "off"
    : isPublic && artifact.commenters === "signed-in"
      ? "signed-in"
      : "everyone";
  const commentOptions = isPublic
    ? [
        {
          value: "anyone" as const,
          label: "Anyone with the link",
          patch: { comments: "everyone" } as ArtifactPatch,
        },
        {
          value: "signed_in" as const,
          label: "Signed-in people only",
          patch: { comments: "signed-in" } as ArtifactPatch,
        },
        {
          value: "nobody" as const,
          label: "Nobody",
          patch: { comments: "off" } as ArtifactPatch,
        },
      ]
    : [
        {
          value: "comment_edit" as const,
          label: "People with comment or edit access",
          patch: { comments: true } as ArtifactPatch,
        },
        {
          value: "nobody" as const,
          label: "Nobody",
          patch: { comments: false } as ArtifactPatch,
        },
      ];
  const commentCurrent = isPublic
    ? commentMode === "off"
      ? "nobody"
      : commentMode === "signed-in"
        ? "signed_in"
        : "anyone"
    : commentMode === "off"
      ? "nobody"
      : "comment_edit";

  return (
    <div className="oa-share flex h-full flex-col">
      <div className="flex min-h-0 flex-1 flex-col gap-[16px] overflow-y-auto px-[16px] pb-[20px] pt-[14px]">
        {viewOnly && (
          <p className="m-0 text-[11.5px] text-muted-foreground">
            You can view this, but you can't change its data.
          </p>
        )}
        {people && outsideOff && me && (
          <OutsideOff workspace={me.instance.name} />
        )}
        {/* Add People */}
        {people && (
          <section className="flex flex-col gap-[8px]">
            {!compact && <span className={LABEL}>Add people</span>}
            <div className="flex items-center gap-[6px]">
              <Input
                type={handles ? "text" : "email"}
                aria-label={handles ? "Email or @handle" : "Email"}
                placeholder={
                  handles
                    ? "Invite by email or @handle…"
                    : compact
                      ? "Invite by email…"
                      : "name@company.com"
                }
                value={email}
                aria-invalid={invalid}
                className={`min-w-0 flex-1 ${CONTROL}`}
                onChange={(e) => {
                  setEmail(e.target.value);
                  setInvalid(false);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    invite();
                  }
                }}
              />
              {(!compact || email) && (
                <CompactRoleSelect
                  label="Invite role"
                  value={pick}
                  onChange={setRole}
                />
              )}
              <Button
                type="button"
                size="sm"
                className={compact ? `${CONTROL} compact-invite` : CONTROL}
                disabled={put.isPending || checkingHandle}
                aria-busy={put.isPending || undefined}
                onClick={invite}
              >
                {compact ? "Invite" : "Add"}
              </Button>
            </div>
            {invalid && (
              <p role="alert" className="m-0 text-destructive text-[11.5px]">
                {handles
                  ? "Enter a valid email or an active member’s exact @handle."
                  : "Enter a valid email address."}
              </p>
            )}
            {showTick && (
              <div className="flex flex-col gap-[var(--oa-space-1)]">
                <LabelledCheckbox
                  id="oa-ask-tick-v2"
                  label={`${tickWho} can ask my agents about this page`}
                  checked={askTick}
                  onCheckedChange={setAskTick}
                />
              </div>
            )}
            {!crossInstance && outsideNote && (
              <p className="m-0 text-[11.5px] text-muted-foreground">
                {outsideNote}
              </p>
            )}
            <p
              hidden={compact && !email}
              className="m-0 text-[11.5px] text-muted-foreground"
            >
              {crossInstance
                ? sharingGuidance(outsideOff)
                : sends
                  ? "We'll email them a link. You can also copy it and send it yourself."
                  : "We won't email them about this share. Copy the link and send it yourself."}
            </p>
          </section>
        )}

        <div className="h-px flex-none bg-[var(--oa-divider)]" />

        {/* Shared notice */}
        {shared && cantSignIn === "workspace_only" ? (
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
        ) : shared && cantSignIn ? (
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
        ) : shared ? (
          <Notice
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
            <CopyLink link={link} label="Artifact link" />
          </Notice>
        ) : null}

        <div className={compact ? "hidden" : "contents"}>
          {/* People with access */}
          <section className="flex flex-col gap-[8px]">
            <div className="flex items-center justify-between gap-[8px]">
              <span className={LABEL}>People with access</span>
              <span className="text-[11.5px] text-muted-foreground">
                {shareCount} {shareCount === 1 ? "person" : "people"}
              </span>
            </div>
            <div className="flex flex-col gap-[10px]">
              {/* Owner */}
              <PersonRow
                avatar={
                  <UserAvatar
                    name={artifact.owner.name}
                    email={artifact.owner.email}
                    size={32}
                  />
                }
                name={personName(artifact.owner)}
                handle={artifact.owner.handle ?? null}
                email={
                  isReleased(artifact.owner) ? "" : (artifact.owner.email ?? "")
                }
                line2={isReleased(artifact.owner) ? null : artifact.owner.email}
                isYou={me?.user.id === artifact.owner.id}
                right={<span>Owner</span>}
              />

              {/* Direct shares */}
              {(people ? (shares.data ?? []) : []).map((s) => {
                const isGuest = s.guest === true;
                const storedEditor = s.role === "editor";
                const guestReadOnly = isGuest && guestsReadOnly;
                const guestLine = guestReadOnly
                  ? storedEditor
                    ? "Guest · views until they join"
                    : "Guest · view-only"
                  : s.viewOnly && storedEditor
                    ? "Can only view for now"
                    : isGuest
                      ? "Guest"
                      : s.name
                        ? s.email
                        : null;
                const justShared =
                  shared?.email === s.email && shared.role === "editor";
                const guestNote =
                  justShared && guestReadOnly
                    ? "Guests can only view. If they become a member, they'll be able to edit."
                    : null;

                return (
                  <PersonRow
                    key={s.email}
                    avatar={
                      <UserAvatar
                        name={s.name ?? null}
                        email={s.email}
                        size={32}
                      />
                    }
                    name={s.name ?? null}
                    handle={s.handle ?? null}
                    email={s.email}
                    line2={guestLine}
                    note={guestNote}
                    delivery={
                      crossInstance && !outsideOff && s.delivery ? (
                        <Delivery row={s} />
                      ) : undefined
                    }
                    showGuestTooltip={guestReadOnly && storedEditor}
                    right={
                      people ? (
                        <CompactRoleSelect
                          label={`Role for ${s.name ?? s.email}`}
                          value={s.role}
                          onChange={(r) =>
                            void roleChange
                              .mutateAsync({ email: s.email, role: r })
                              .catch((x) =>
                                failShare(x, "Couldn't change role"),
                              )
                          }
                          onRemove={() =>
                            removeOnce((done) =>
                              del.mutate(s.email, {
                                onSettled: done,
                                onSuccess: () =>
                                  setShared((x) =>
                                    x?.email === s.email ? null : x,
                                  ),
                                onError: (x) => fail(x, "Couldn't remove"),
                              }),
                            )
                          }
                        />
                      ) : (
                        <span>{shareRoleLabel(s.role)}</span>
                      )
                    }
                  />
                );
              })}

              {/* Inherited folder shares */}
              {inheritedRows.map((s) => (
                <PersonRow
                  key={`inh:${s.email}:${s.from?.id ?? "hidden"}:${s.role}:${s.createdAt}`}
                  avatar={
                    <UserAvatar
                      name={s.name ?? null}
                      email={s.email}
                      size={32}
                    />
                  }
                  name={s.name ?? null}
                  handle={s.handle ?? null}
                  email={s.email}
                  line2={s.from ? `via ${s.from.name}` : "Inherited access"}
                  right={
                    <span
                      className="inline-flex items-center gap-[4px]"
                      title={
                        s.from
                          ? `Inherited from ${s.from.name} folder`
                          : "Inherited access"
                      }
                    >
                      <Lock className="size-3.5" aria-hidden="true" />
                      <span>{shareRoleLabel(s.role)}</span>
                    </span>
                  }
                />
              ))}
            </div>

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
              <p className="text-[11.5px] text-muted-foreground">
                Only people who can share this artifact see who else has access.
              </p>
            )}
          </section>

          <div className="h-px flex-none bg-[var(--oa-divider)]" />

          {/* General access + Who can comment */}
          <section className="flex flex-col gap-[8px]">
            <span className={LABEL}>General access</span>
            {vis ? (
              <div className="relative">
                <select
                  className="h-[32px] w-full cursor-pointer appearance-none rounded-[var(--oa-radius-md)] border border-[var(--oa-border)] bg-[var(--oa-surface)] pl-[9px] pr-[26px] text-[12.5px] font-medium outline-none"
                  aria-label="General access"
                  value={artifact.visibility}
                  onChange={(e) =>
                    commitVisibility(e.target.value as Visibility)
                  }
                >
                  <option value="private" disabled={false}>
                    Restricted (only people added)
                  </option>
                  <option value="team">Team (anyone in {install})</option>
                  <option value="public" disabled={publicOff}>
                    Anyone with the link (Public)
                  </option>
                </select>
                <ChevronDown
                  className="pointer-events-none absolute right-[8px] top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground"
                  aria-hidden="true"
                />
              </div>
            ) : (
              <p className="m-0 text-[12.5px]">
                {artifact.visibility === "private"
                  ? "Restricted"
                  : artifact.visibility === "team"
                    ? `Team (anyone in ${install})`
                    : "Anyone with the link"}
              </p>
            )}
            {artifact.visibility === "private" && space && (
              <p className="m-0 text-[11.5px] text-muted-foreground">
                {ACCESS("private", install, space)[1]}
              </p>
            )}
            {conflict && <ConflictNote />}
            {space?.publicLinks === false && (
              <p className="m-0 text-[11.5px] text-muted-foreground">
                Sharing by link is off for {space.name}. A folder manager can
                turn it on.
              </p>
            )}

            {/* Who can comment (compact dropdown) */}
            {artifact.comments !== undefined && (
              <>
                <span className={`${LABEL} mt-[6px]`}>Who can comment</span>
                <div className="relative">
                  <select
                    className="h-[32px] w-full cursor-pointer appearance-none rounded-[var(--oa-radius-md)] border border-[var(--oa-border)] bg-[var(--oa-surface)] pl-[9px] pr-[26px] text-[12.5px] font-medium outline-none"
                    aria-label="Who can comment"
                    value={commentCurrent}
                    disabled={!vis}
                    onChange={(e) => {
                      const opt = commentOptions.find(
                        (o) => o.value === e.target.value,
                      );
                      if (opt) save(opt.patch);
                    }}
                  >
                    {commentOptions.map((o) => (
                      <option key={o.value} value={o.value}>
                        {o.label}
                      </option>
                    ))}
                  </select>
                  <ChevronDown
                    className="pointer-events-none absolute right-[8px] top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground"
                    aria-hidden="true"
                  />
                </div>
              </>
            )}
          </section>

          {/* Readable Link (#4296) */}
          {slugEnabled && <ReadableLink artifact={artifact} />}

          {/* Interactive Page Permissions (HTML only) */}
          <InteractivePermissions
            artifact={artifact}
            owner={me?.user.id === artifact.owner.id}
            usedCaps={usedCaps}
            disabled={!vis}
            onSave={save}
            onSaveAsync={(p) => patch.mutateAsync(p)}
            permissions={permissions}
          />
        </div>
      </div>

      {/* Sticky bottom footer */}
      <footer className="flex flex-none items-center justify-between gap-[10px] border-t border-[var(--oa-divider)] bg-[var(--oa-surface)] px-[16px] py-[11px]">
        <span className="min-w-0 truncate text-[11.5px] text-muted-foreground">
          {footMeta}
        </span>
        <Button
          variant="outline"
          size="sm"
          className={
            compact
              ? "order-first h-7 flex-none text-xs"
              : "flex-none gap-[6px] text-[12.5px]"
          }
          onClick={copyLink}
        >
          {linkCopied ? (
            <Check className="size-[13px]" />
          ) : (
            <svg
              width="13"
              height="13"
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.6"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M6.5 9.5 9.5 6.5M5.5 7.5 4 9a2.1 2.1 0 0 0 3 3l1.5-1.5M10.5 8.5 12 7a2.1 2.1 0 0 0-3-3L7.5 5.5" />
            </svg>
          )}
          {linkCopied ? "Copied!" : "Copy link"}
        </Button>
      </footer>
    </div>
  );
}
