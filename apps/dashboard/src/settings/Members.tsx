import {
  type Me,
  type Member,
  MemberInviteSchema,
  MemberRemovedDetailsSchema,
  type Role,
} from "@oa/shared";
import {
  Badge,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Input,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@oa/ui/shadcn";
import { useRouterState } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { ApiClientError } from "../api/client";
import { hasFeature } from "../api/contract";
import { billingContext, errorCopy } from "../api/errorCopy";
import { useLoginSettings } from "../api/loginSettings";
import { SETUP, shortDate } from "../api/memberSetup";
import {
  useInviteMember,
  useMembers,
  usePatchMember,
  useRemoveMember,
  useResetIdentity,
  useRestoreMember,
  useSetRestricted,
} from "../api/queries";
import { trialEndsOn, trialWouldStart } from "../api/trial";
import { emailEnabled } from "../auth/emailEnabled";
import { useFrozen } from "../auth/permissions";
import { signInWith, useSignInDomains } from "../auth/reach";
import { useMe } from "../auth/useMe";
import { LoadError } from "../layout/LoadError";
import { Modal } from "../layout/Modal";
import { Notice } from "../layout/Notice";
import {
  isReleased,
  personFirst,
  personFirstAtStart,
  personName,
} from "../layout/person";
import { toast } from "../layout/toast";
import { UserAvatar } from "../layout/UserAvatar";
import { useDocumentTitle } from "../layout/useDocumentTitle";
import { relativeTime } from "../library/time";
import { setupPrompt } from "./AgentSetupCard";
import { ConfirmDialog } from "./ConfirmDialog";
import { clearDenied, denyMember, useDenied } from "./denied";
import {
  type Departed,
  ownerOnlySource,
  seesDeparted,
  useDeparted,
} from "./departed";
import { domainMarkWaiting } from "./domainJoin";
import { EraseDialog } from "./EraseDialog";
import {
  InvitePeople,
  inviteFailure,
  inviteSent,
  withPlanLink,
} from "./InviteDialog";
import { INVITE } from "./loginCopy";
import { restrictionReason } from "./restriction";
import { ThawBanner } from "./ThawBanner";
import { TransferDialog } from "./Transfer";
import { errorText, muted, ReadOnlyNote, SettingsCard, STACK } from "./ui";

type Assignable = "admin" | "member";
/** Roles available for an invite or ordinary role change. */
const ROLES: { value: Assignable; label: string }[] = [
  { value: "admin", label: "Admin" },
  { value: "member", label: "Member" },
];

const ROLE_LABEL: Record<Role, string> = {
  owner: "Owner",
  admin: "Admin",
  member: "Member",
  guest: "Guest",
};

/** Trimmed, lowercased, ASCII-only email, or null. */
export const parseInviteEmail = (raw: string) => {
  const v = raw.trim().toLowerCase();
  // biome-ignore lint/suspicious/noControlCharactersInRegex: ASCII check
  if (!/^[\x00-\x7f]+$/.test(v)) return null;
  const r = MemberInviteSchema.shape.email.safeParse(v);
  return r.success ? r.data : null;
};

function RoleSelect({
  label,
  value,
  placeholder,
  onMakeOwner,
  onChange,
  disabled,
}: {
  disabled?: boolean;
  label: string;
  value: Assignable | undefined;
  placeholder?: string;
  onMakeOwner?: () => void;
  onChange: (role: Assignable) => void;
}) {
  return (
    <Select
      value={value ?? ""}
      disabled={disabled}
      onValueChange={(v) => {
        if (v === "owner") onMakeOwner?.();
        else if (v === "member" || v === "admin") onChange(v);
      }}
    >
      <SelectTrigger
        aria-label={label}
        size="sm"
        className="w-full text-[length:var(--oa-text-sm)]"
      >
        <SelectValue placeholder={placeholder} />
      </SelectTrigger>
      <SelectContent position="popper">
        {ROLES.map((r) => (
          <SelectItem
            key={r.value}
            value={r.value}
            className="text-[length:var(--oa-text-sm)]"
          >
            {r.label}
          </SelectItem>
        ))}
        {onMakeOwner && <SelectItem value="owner">Make owner</SelectItem>}
      </SelectContent>
    </Select>
  );
}

/** Design's notice where a person is added or restored and the trial starts (#1836). */
function TrialNotice({ endsOn }: { endsOn: string }) {
  return (
    <Notice tone="info" title="This starts your 30-day Team trial.">
      Trial ends {endsOn}.
    </Notice>
  );
}

function InviteDialog({ onClose }: { onClose: () => void }) {
  const state = useMe();
  const me = state.status === "authed" ? state.me : null;
  // #2520: a server with login settings gets the list of addresses.
  const login = useLoginSettings();
  if (login.data)
    return (
      <InvitePeople
        settings={login.data}
        parse={parseInviteEmail}
        restoreCopy={(e, email) => restoreRefusal(e, email, undefined, me)}
        onClose={onClose}
      />
    );
  // Until the server says whether it has them: never one dialog, then the other.
  if (login.isPending) return null;
  return <OneInviteDialog onClose={onClose} />;
}

/** One address, on a server without #2520's login settings. */
function OneInviteDialog({ onClose }: { onClose: () => void }) {
  const state = useMe();
  const me = state.status === "authed" ? state.me : null;
  const sends = emailEnabled(me);
  const spaces = hasFeature(me, "spaces");
  const invite = useInviteMember();
  const domains = useSignInDomains();
  // #1836: the first invite starts the Team trial; the dialog says so.
  // Decided when the dialog opens, so the date doesn't move under the owner.
  const [trial] = useState(() =>
    trialWouldStart(me) ? { endsOn: trialEndsOn() } : null,
  );
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [role, setRole] = useState<Assignable>("member");
  const [error, setError] = useState<string | null>(null);
  // The address belongs to a removed member: offer Restore (parity 1).
  const [removed, setRemoved] = useState<{
    userId: string;
    email: string;
  } | null>(null);
  const restore = useRestoreMember();
  const busy = invite.isPending || restore.isPending;
  const [added, setAdded] = useState<{
    email: string;
    emailed: boolean;
    /** signIn "uncertain": they may not be able to sign in (warned inline). */
    uncertain: boolean;
    /** How they sign in, from the server (older servers omit it). */
    with: string | null;
  } | null>(null);
  // Set synchronously: `isPending` only turns true on the next render, so two
  // submits in one tick (a fast double Enter) would both pass that check.
  const sending = useRef(false);
  const submit = () => {
    if (sending.current || invite.isPending) return;
    const parsed = parseInviteEmail(email);
    if (!parsed)
      return setError(
        "Enter a valid email address. Use plain letters and numbers, without accents.",
      );
    setError(null);
    setRemoved(null);
    sending.current = true;
    invite.mutate(
      { email: parsed, role, ...(name.trim() ? { name: name.trim() } : {}) },
      {
        onSettled: () => {
          sending.current = false;
        },
        onSuccess: (r) => {
          setAdded({
            email: parsed,
            emailed: r.emailed,
            uncertain: r.signIn?.status === "uncertain",
            with: signInWith(r.signInMethods),
          });
        },
        onError: (e) => {
          const gone =
            e instanceof ApiClientError && e.code === "member_removed"
              ? MemberRemovedDetailsSchema.safeParse(e.details)
              : null;
          if (gone?.success) return setRemoved({ ...gone.data, email: parsed });
          setError(inviteFailure(e, parsed, domains, me));
        },
      },
    );
  };
  if (added) return inviteSent(added, sends, onClose);
  return (
    <Modal
      // Closing mid-request would drop a refusal nobody sees (the invite's,
      // or the Restore inside this dialog's).
      onClose={busy ? () => {} : onClose}
      title="Add a member"
      description={
        sends
          ? `We'll email them a link to ${me?.instance.name}. They'll log in with a one-time code.`
          : "Open Artifacts doesn't send invitations. Add their email here, then send them the login link yourself."
      }
      footer={
        <>
          <Button variant="ghost" disabled={busy} onClick={onClose}>
            Cancel
          </Button>
          <Button disabled={invite.isPending} onClick={submit}>
            {trial ? "Add member and start trial" : "Add member"}
          </Button>
        </>
      }
    >
      <form
        id="oa-invite-form"
        className="grid gap-[var(--oa-space-3)]"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <Input
          type="text"
          inputMode="email"
          autoComplete="off"
          aria-label="Email"
          placeholder="name@example.com"
          className="text-[length:var(--oa-text-sm)]"
          value={email}
          aria-invalid={Boolean(error)}
          aria-describedby={error ? "oa-invite-error" : undefined}
          onChange={(e) => setEmail(e.target.value)}
        />
        <label htmlFor="oa-invite-name" className={muted}>
          Name (optional)
          <Input
            id="oa-invite-name"
            value={name}
            maxLength={80}
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        {removed && (
          <div
            role="alert"
            className="grid gap-[var(--oa-space-2)] text-[length:var(--oa-text-sm)]"
          >
            <p className="m-0">
              {removed.email} was removed. Restore them to bring back their
              account and the {spaces && "personal "}artifacts you haven't
              transferred. They come back with the access they had (no admin
              role) and log in again.
            </p>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="justify-self-start"
              disabled={restore.isPending}
              onClick={() =>
                restore.mutate(removed.userId, {
                  onSuccess: () => {
                    toast({
                      title: `${removed.email} is restored. They can log in again.`,
                      tone: "success",
                    });
                    onClose();
                  },
                  onError: (e) => {
                    setRemoved(null);
                    setError(restoreRefusal(e, removed.email, undefined, me));
                  },
                })
              }
            >
              Restore {removed.email}
            </Button>
          </div>
        )}
        {error && (
          <p id="oa-invite-error" role="alert" className={errorText}>
            {withPlanLink(error)}
          </p>
        )}
        <RoleSelect label="Role" value={role} onChange={setRole} />
        {trial && (
          <Notice tone="info" title="This starts your 30-day Team trial.">
            Trial ends {trial.endsOn}.
          </Notice>
        )}
      </form>
    </Modal>
  );
}

const lastSeen = (iso: string | null) => {
  if (!iso) return "Never logged in";
  const when = relativeTime(iso);
  return when ? `Active ${when}` : "Last active unknown";
};

/** The design's 28px action column stays beside Role on a phone. */
const ROW =
  "grid min-h-[52px] items-center gap-[10px] border-0 border-t border-border py-[var(--oa-space-2)] max-[720px]:grid-cols-[minmax(0,1fr)_112px_28px] max-[720px]:gap-y-[6px] max-[720px]:[&>:first-child]:col-span-full max-[720px]:[&>:nth-child(2)]:col-start-2 max-[720px]:[&>:nth-child(2)]:row-start-2";
const ROW_BASIC = "min-[721px]:grid-cols-[minmax(0,1fr)_112px_136px_28px]";
const ROW_SETUP =
  "min-[721px]:grid-cols-[minmax(0,1fr)_112px_156px_136px_28px]";

/**
 * #2632: one person's setup (MemberSchema `setup`). Green "Set up"
 * for five of five, else the count and the step holding it up, "Invited"
 * before a first login, a dash for guests (no line on a phone).
 */
function SetupCell({ m }: { m: Member }) {
  const label = <span className="sr-only">{SETUP.heading}: </span>;
  if (m.role === "guest")
    return (
      <span
        data-setup="guest"
        className="text-[length:var(--oa-text-sm)] text-muted-foreground max-[600px]:hidden"
      >
        {label}
        {SETUP.guest}
      </span>
    );
  const s = m.setup;
  if (!s) return <span className="max-[600px]:hidden" />;
  const reminded = s.remindedAt ? shortDate(s.remindedAt) : null;
  return (
    <span
      data-setup={s.state}
      className="flex min-w-0 flex-col text-[length:var(--oa-text-sm)] max-[720px]:col-span-full max-[720px]:row-start-3"
    >
      {label}
      {s.state === "set" ? (
        <span className="font-medium text-[var(--oa-success)]">
          {SETUP.set}
        </span>
      ) : s.state === "invited" ? (
        <span className="text-muted-foreground">{SETUP.invited}</span>
      ) : (
        <>
          <span className="font-medium">{SETUP.of(s.done, s.total)}</span>
          {s.stalled && (
            <small className="text-[length:var(--oa-text-xs)] text-[var(--oa-warning)]">
              {SETUP.stalled[s.stalled]}
            </small>
          )}
        </>
      )}
      {reminded && <small className={muted}>{SETUP.reminded(reminded)}</small>}
    </span>
  );
}

/** The Restricted badge: warning-soft, unlike the neutral role badges. */
const RESTRICTED_BADGE =
  "border-transparent bg-[var(--oa-warning-soft)] text-[var(--oa-warning)]";

/**
 * Who may reset `m`'s Google link: linked to Google, never the owner, never
 * yourself. Only the owner resets another admin (the server enforces it too:
 * 403); that last rule is the one line to drop if it moves server-side only.
 */
const mayResetGoogle = (m: Member, you: boolean, owner: boolean) =>
  (m.identities ?? []).includes("google") &&
  m.role !== "owner" &&
  !you &&
  (m.role !== "admin" || owner);

/** #1146, Design's copy: in the Remove confirm when directory sync can re-add the person. */
export const READMIT_WARNING =
  "Google Workspace can add them back. Their address is in your Workspace domain, so if they're still active in Google, the next directory sync creates a new, empty account for it. To keep them out, suspend or remove them in Google Workspace too.";

/** Design's copy: role change and Remove on another admin's row. */
const ADMIN_ONLY = "Only the owner can change another admin's access.";
const RESET_ONLY = "Only the owner can reset another admin's Google link.";

/**
 * The email under the name, only when it adds something: the server's name
 * falls back to the email (effectiveName), and a released address never shows.
 */
const secondLine = (m: Member) =>
  m.name && m.name !== m.email && !isReleased(m) ? m.email : null;

function Row({
  m,
  you,
  spaces,
  owner,
  otherOwners,
  frozen,
  staff = false,
}: {
  /** #2632: the viewer is an owner or admin: the Setup column shows. */
  staff?: boolean;
  otherOwners: Member[];
  /** The plan locked the instance (cap "plan"): reads stay, every write control is off. */
  frozen: boolean;
  m: Member;
  you: boolean;
  /** The spaces feature: only the copy names spaces (parity 1 ungates the rest). */
  spaces: boolean;
  /** Show owner controls. A frozen row disables its write controls. */
  owner: boolean;
}) {
  const denyAdmin = (id: string) => denyMember(id, ADMIN_ONLY);
  const patch = usePatchMember(denyAdmin, denyMember);
  const [confirm, setConfirm] = useState(false);
  const [promoting, setPromoting] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const [moving, setMoving] = useState(false);
  const [restricting, setRestricting] = useState(false);
  const [lifting, setLifting] = useState(false);
  const remove = useRemoveMember(denyAdmin);
  const denied = useDenied(m.id);
  const setRestricted = useSetRestricted();
  const resetGoogle = useResetIdentity();
  const [resetting, setResetting] = useState(false);
  const canResetGoogle = mayResetGoogle(m, you, owner);
  const label = personName(m);
  // Another admin's (or the owner's) row, seen by anyone but the owner: read-only.
  const readOnly = !owner && (m.role === "admin" || m.role === "owner");
  const canLeave = owner && you && (m.billingContact || otherOwners.length > 0);
  const canDemote =
    owner &&
    !you &&
    m.role === "owner" &&
    !m.billingContact &&
    otherOwners.length > 0;
  const locked = m.role === "owner" || you || readOnly;
  const why = restrictionReason(m.restriction);
  const manual = m.restriction?.manual === true;
  const groups = m.restriction?.groups ?? [];
  // The manual flag only: active members, never owners, admins or guests.
  const canRestrict =
    m.role === "member" && (m.status ?? "active") === "active";
  const address = secondLine(m);
  const first = personFirst(m);
  // #2632: for someone not set up, the line to pass on yourself.
  const copyLine =
    staff && (m.setup?.state === "partial" || m.setup?.state === "invited");
  const copySetup = () => {
    const failed = () =>
      toast({
        title: "Couldn't copy",
        description: "Select it and copy it yourself.",
        tone: "danger",
      });
    if (!navigator.clipboard) return failed();
    navigator.clipboard
      .writeText(setupPrompt())
      .then(() => toast({ title: SETUP.copied(first) }), failed);
  };
  return (
    <li className={`${ROW} ${staff ? ROW_SETUP : ROW_BASIC}`}>
      <div className="flex min-w-0 items-center gap-[10px]">
        <UserAvatar name={m.name} email={m.email} />
        <div className="min-w-0">
          <b className="flex min-w-0 items-center gap-x-[6px] font-medium max-[600px]:flex-wrap">
            <span className="truncate">{label}</span>
            {m.handle && (
              <span
                className={`truncate font-normal ${muted} max-[600px]:order-last max-[600px]:basis-full`}
              >
                @{m.handle}
              </span>
            )}
            {m.billingContact && <span className={muted}>Billing contact</span>}
            {you && <span className="text-muted-foreground"> (you)</span>}
            {why && (
              <Badge
                variant="outline"
                data-tone="warning"
                className={`flex-none max-[600px]:hidden ${RESTRICTED_BADGE}`}
              >
                Restricted
              </Badge>
            )}
          </b>
          {(address || why) && (
            <small className={`block truncate ${muted}`}>
              {address}
              {/* At <= 600px the badge and reason move to the control line. */}
              <span className="max-[600px]:hidden">
                {address && why ? " · " : null}
                {why}
              </span>
            </small>
          )}
        </div>
      </div>
      {m.role === "owner" ? (
        <span className="relative inline-flex w-full items-center">
          <select
            disabled
            aria-label={`Role for ${label}`}
            className="h-6 w-full appearance-none rounded-[var(--oa-radius-sm)] border border-border bg-[var(--oa-surface)] pl-[6px] pr-[22px] text-[length:var(--oa-text-xs)] opacity-55"
          >
            <option>Owner</option>
          </select>
          <svg
            aria-hidden="true"
            viewBox="0 0 16 16"
            className="pointer-events-none absolute right-[6px] size-3 fill-none stroke-muted-foreground"
            strokeWidth="1.6"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="m4.5 6.5 3.5 3.5 3.5-3.5" />
          </svg>
        </span>
      ) : locked ? (
        <Badge variant="outline" className="justify-self-start">
          {ROLE_LABEL[m.role]}
        </Badge>
      ) : (
        <RoleSelect
          label={`Role for ${label}`}
          value={m.role === "admin" || m.role === "member" ? m.role : undefined}
          placeholder={ROLE_LABEL[m.role]}
          onMakeOwner={
            owner &&
            (m.role === "member" || m.role === "admin") &&
            (m.status ?? "active") === "active"
              ? () => setPromoting(true)
              : undefined
          }
          disabled={frozen}
          onChange={(role) => {
            clearDenied(m.id);
            patch.mutate({ id: m.id, role });
          }}
        />
      )}
      {staff && <SetupCell m={m} />}
      {/* Labelled inline: there is no column header at any width. */}
      <span
        className={`${muted} max-[720px]:col-start-1 max-[720px]:row-start-2 max-[720px]:pl-[38px]`}
      >
        {why && (
          <span className="mb-[4px] hidden flex-wrap items-center gap-x-[6px] max-[600px]:flex">
            <Badge
              variant="outline"
              data-tone="warning"
              className={RESTRICTED_BADGE}
            >
              Restricted
            </Badge>{" "}
            {why}
          </span>
        )}
        {lastSeen(m.lastSeenAt)}
      </span>
      {locked && !canLeave && !canDemote ? (
        <span className="max-[720px]:col-start-3 max-[720px]:row-start-2" />
      ) : (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              size="sm"
              className="size-7 justify-self-end p-0 text-muted-foreground max-[720px]:col-start-3 max-[720px]:row-start-2"
              disabled={frozen}
              aria-label={`More for ${label}`}
            >
              <svg
                aria-hidden="true"
                viewBox="0 0 16 16"
                width="16"
                height="16"
                fill="currentColor"
              >
                <circle cx="3" cy="8" r="1.5" />
                <circle cx="8" cy="8" r="1.5" />
                <circle cx="13" cy="8" r="1.5" />
              </svg>
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="end"
            className="text-[length:var(--oa-text-sm)]"
          >
            {canLeave ? (
              <DropdownMenuItem onSelect={() => setLeaving(true)}>
                Leave instance
              </DropdownMenuItem>
            ) : canDemote ? (
              ROLES.map(({ value, label }) => (
                <DropdownMenuItem
                  key={value}
                  onSelect={() => {
                    clearDenied(m.id);
                    patch.mutate({ id: m.id, role: value });
                  }}
                >
                  Make {label.toLowerCase()}
                </DropdownMenuItem>
              ))
            ) : (
              <>
                {copyLine && (
                  <DropdownMenuItem onSelect={copySetup}>
                    {SETUP.copyLine}
                  </DropdownMenuItem>
                )}
                {m.personalArtifacts && (
                  <DropdownMenuItem onSelect={() => setMoving(true)}>
                    Transfer their artifacts
                  </DropdownMenuItem>
                )}
                {canRestrict && (
                  <DropdownMenuItem
                    onSelect={() =>
                      manual ? setLifting(true) : setRestricting(true)
                    }
                  >
                    {manual ? "Lift manual restriction…" : "Restrict manually…"}
                  </DropdownMenuItem>
                )}
                {groups.length > 0 && (
                  // The group cause is cleared on Directory, never here.
                  <DropdownMenuItem
                    disabled
                    className="flex-col items-start gap-0"
                  >
                    <span>
                      Restricted {restrictionReason({ manual: false, groups })}
                    </span>
                    <small className={muted}>
                      Lift it in Directory, Restricted groups
                    </small>
                  </DropdownMenuItem>
                )}
                {(canRestrict || groups.length > 0) && (
                  <DropdownMenuSeparator />
                )}
                {canResetGoogle && (
                  <DropdownMenuItem onSelect={() => setResetting(true)}>
                    Reset Google link…
                  </DropdownMenuItem>
                )}
                <DropdownMenuItem onSelect={() => setConfirm(true)}>
                  Remove…
                </DropdownMenuItem>
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      {denied && (
        <p
          role="status"
          className="col-span-full m-0 text-[length:var(--oa-text-sm)] text-[var(--oa-warning)]"
        >
          {denied}
        </p>
      )}
      <ConfirmDialog
        open={leaving}
        onClose={() => setLeaving(false)}
        title="Leave this instance?"
        body={
          <p>
            {m.billingContact
              ? "You hold billing, so you can't leave yet."
              : "You will lose access. The other owners will keep managing the instance."}
          </p>
        }
        confirm="Leave instance"
        disabled={m.billingContact}
        pending="Leaving…"
        busy={remove.isPending}
        onConfirm={() => {
          if (m.billingContact) return;
          void remove.mutateAsync(m.id).then(
            () => window.location.assign("/"),
            () => {},
          );
        }}
      />
      <ConfirmDialog
        open={promoting}
        onClose={() => setPromoting(false)}
        title={`Make ${label} an owner?`}
        body={
          <p>
            Owners can give others ownership, change admins’ roles, and manage
            sign-in settings.
          </p>
        }
        confirm="Make owner"
        onConfirm={() => {
          clearDenied(m.id);
          patch.mutate({ id: m.id, role: "owner" });
        }}
      />
      {moving && <TransferDialog member={m} onClose={() => setMoving(false)} />}
      <ConfirmDialog
        open={resetting}
        onClose={() => setResetting(false)}
        title={`Reset Google link for ${label}?`}
        body={
          <p>
            {label} stays a member with the same roles but is logged out
            everywhere. Their next Google login links their account again. Use
            this if they changed Google accounts or the link points to the wrong
            one.
          </p>
        }
        confirm="Reset link"
        onConfirm={() => {
          clearDenied(m.id);
          resetGoogle.mutate(m.id, {
            onSuccess: () =>
              toast({
                title: `Google link reset for ${label}. They're logged out and link again at their next Google login.`,
                tone: "success",
              }),
            onError: (e) => {
              const code = e instanceof ApiClientError ? e.code : "";
              const status = e instanceof ApiClientError ? e.status : 0;
              if (status === 404)
                toast({
                  title: `No Google login is linked to ${label}, so there's nothing to reset.`,
                  tone: "danger",
                });
              else if (code === "owner_only") denyMember(m.id, RESET_ONLY);
              else if (status === 403)
                toast({ title: RESET_ONLY, tone: "danger" });
            },
          });
        }}
      />
      <ConfirmDialog
        open={restricting}
        onClose={() => setRestricting(false)}
        title={`Restrict ${label}?`}
        body={
          <p>
            {spaces
              ? `${first} will only be able to view, in every space and in their personal space.`
              : `${first} will only be able to view.`}{" "}
            They can't publish, edit, share or write live data, from the app or
            any AI agent. Their artifacts stay where they are.
          </p>
        }
        confirm="Restrict"
        onConfirm={() =>
          setRestricted.mutate({ memberId: m.id, restricted: true })
        }
      />
      <ConfirmDialog
        open={lifting}
        onClose={() => setLifting(false)}
        title={`Lift ${first}'s manual restriction?`}
        body={
          <p>
            {groups.length
              ? `${first} stays restricted ${restrictionReason({ manual: false, groups })}. To lift that, remove ${groups.map((g) => g.name ?? g.email).join(", ")} from Restricted groups in Directory.`
              : spaces
                ? `${first} gets back the roles their spaces and groups give them.`
                : `${first} gets back what their role allows.`}
          </p>
        }
        confirm="Lift manual restriction"
        onConfirm={() =>
          setRestricted.mutate({ memberId: m.id, restricted: false })
        }
      />
      <Modal
        open={confirm}
        onClose={() => setConfirm(false)}
        title={`Remove ${label}?`}
        description={
          // Parity 1, every install: artifacts stay, and shares stay on the removed
          // row, which refuses every sign-in, so they stay removed.
          "They lose access, including to anything shared with them. Their artifacts stay where they are. You can transfer them later under Departed, or restore this person."
        }
        footer={
          <>
            <Button variant="ghost" onClick={() => setConfirm(false)}>
              Cancel
            </Button>
            <Button
              onClick={() => {
                setConfirm(false);
                clearDenied(m.id);
                remove.mutate(m.id);
              }}
            >
              Remove member
            </Button>
          </>
        }
      >
        {/* #1146: sync can re-add this address; Remove still works. */}
        {m.directoryManaged && (
          <p className={`m-0 ${muted}`}>{READMIT_WARNING}</p>
        )}
      </Modal>
    </li>
  );
}

export function Members() {
  useDocumentTitle("Members");
  const state = useMe();
  const q = useMembers();
  // #2520: Get started's "Invite people" (?invite=1), or back from the login
  // the first-invite step asked for, opens the dialog.
  const loginSettings = useLoginSettings();
  const search = useRouterState({ select: (s) => s.location.searchStr });
  const [inviting, setInviting] = useState(
    () =>
      new URLSearchParams(search).get("invite") === "1" || domainMarkWaiting(),
  );
  const me = state.status === "authed" ? state.me.user : null;
  // A capped owner (restricted) acts like an admin here, as the server does.
  const owner =
    state.status === "authed" &&
    state.me.user.role === "owner" &&
    state.me.auth?.cap == null;
  // The plan locked the instance: this page still lists, nothing here writes.
  const frozen = useFrozen();
  // Spaces only change copy here: restriction and the More menu are on every install (parity 1).
  const spaces = state.status === "authed" && hasFeature(state.me, "spaces");
  const departed = useDeparted(state.status === "authed" ? state.me : null);
  // Every removed person, artifacts or not, each with Restore (parity 1).
  const admin = seesDeparted(state.status === "authed" ? state.me : null);
  const activeOwners = (q.data ?? []).filter(
    (person) =>
      person.role === "owner" && (person.status ?? "active") === "active",
  );
  const removedQ = useMembers("removed", admin);
  const removed = (removedQ.data ?? []).filter((m) => m.status === "removed");
  const [showRemoved, setShowRemoved] = useState(false);
  // A Retry that worked took its button away: on to the card, or Members if
  // nobody's left. Failed, focus stays on Retry; moved elsewhere, it stays there.
  const retrying = useRef(false);
  const nobodyLeft = departed.people.length === 0;
  useEffect(() => {
    const done = retrying.current && !departed.retrying;
    retrying.current = departed.retrying;
    if (!done || departed.failed || document.activeElement !== document.body)
      return;
    document
      .getElementById(nobodyLeft ? "oa-members-h" : "oa-departed-h")
      ?.focus();
  }, [departed.retrying, departed.failed, nobodyLeft]);
  return (
    <div className={STACK}>
      <ReadOnlyNote />
      <ThawBanner me={state.status === "authed" ? state.me : null} />
      {(departed.people.length > 0 || departed.failed) && (
        <DepartedCard
          people={departed.people}
          failed={departed.failed}
          error={departed.error}
          onRetry={departed.retry}
          retrying={departed.retrying}
          meId={me?.id ?? null}
          spaces={spaces}
          capped={
            state.status === "authed" &&
            state.me.auth?.cap != null &&
            state.me.auth.cap !== "plan"
          }
        />
      )}
      <SettingsCard
        id="oa-members-h"
        title="Members"
        focusable
        action={
          <div className="flex flex-wrap items-center gap-[var(--oa-space-2)]">
            {admin && (showRemoved || removed.length > 0) && (
              <Button
                size="sm"
                variant={showRemoved ? "secondary" : "ghost"}
                aria-pressed={showRemoved}
                className="text-[length:var(--oa-text-sm)]"
                onClick={() => setShowRemoved((v) => !v)}
              >
                Removed ({removed.length})
              </Button>
            )}
            {/* Only once the login settings have answered: the label (and the
                dialog it opens) never changes under a reader or a click. */}
            {!loginSettings.isPending && (
              <Button
                size="sm"
                className="text-[length:var(--oa-text-sm)]"
                disabled={frozen}
                onClick={() => setInviting(true)}
              >
                {/* #2520: a server with login settings gets Product's name. */}
                {loginSettings.data ? INVITE.button : "Add member"}
              </Button>
            )}
          </div>
        }
      >
        {showRemoved ? (
          removedQ.isError ? (
            <p role="alert" className={errorText}>
              Couldn't load removed people.
            </p>
          ) : removed.length === 0 ? (
            <p className={`m-0 ${muted}`}>Nobody is removed.</p>
          ) : (
            <ul className="grid p-0" aria-label="Removed people">
              {removed.map((m) => (
                <RemovedRow key={m.id} m={m} owner={owner} />
              ))}
            </ul>
          )
        ) : (
          <>
            {/* Design: why some rows are read-only, for anyone but the owner. */}
            {!owner &&
              q.data?.some(
                (m) =>
                  m.id !== me?.id && (m.role === "admin" || m.role === "owner"),
              ) && <p className={`m-0 ${muted}`}>{ADMIN_ONLY}</p>}
            {q.isError ? (
              <p role="alert" className={errorText}>
                Couldn't load members.
              </p>
            ) : (
              <ul className="grid p-0">
                {q.data?.map((m) => (
                  <Row
                    key={m.id}
                    m={m}
                    you={m.id === me?.id}
                    spaces={spaces}
                    owner={owner || (frozen && me?.role === "owner")}
                    otherOwners={activeOwners.filter(
                      (other) => other.id !== m.id,
                    )}
                    frozen={frozen}
                    staff={admin}
                  />
                ))}
              </ul>
            )}
          </>
        )}
        {inviting && !frozen && (
          <InviteDialog onClose={() => setInviting(false)} />
        )}
      </SettingsCard>
    </div>
  );
}

const STATUS = { suspended: "Suspended", removed: "Removed" } as const;

const RESTORE_ONLY = "Only the owner can restore an admin.";
/** A deleted Workspace account: the row's muted line and restore's 409 conflict. */
const ADDRESS_RELEASED =
  "This person's Google Workspace account was deleted, so they can't be restored. Invite them instead.";

/** One removed person under the Removed filter: Restore, refusals inline. */
function RemovedRow({
  m,
  owner,
}: {
  m: Member;
  /** The viewer is the owner, uncapped: only they restore an admin. */
  owner: boolean;
}) {
  const refusal = isReleased(m)
    ? ADDRESS_RELEASED
    : ownerOnlySource(m, owner)
      ? RESTORE_ONLY
      : null;
  const [restoring, setRestoring] = useState(false);
  const [erasing, setErasing] = useState(false);
  const [moving, setMoving] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const label = personName(m);
  return (
    <li className="flex flex-wrap items-center gap-[10px] border-0 border-t border-border py-[var(--oa-space-2)] first:border-t-0">
      <UserAvatar name={m.name} email={m.email} />
      <div className="min-w-0 flex-1">
        <b className="flex min-w-0 flex-wrap items-center gap-x-[6px] font-medium">
          <span className="min-w-0 break-words">{label}</span>
          {m.handle && (
            <span
              className={`truncate font-normal ${muted} max-[600px]:order-last max-[600px]:basis-full`}
            >
              @{m.handle}
            </span>
          )}
          <Badge variant="outline" className="flex-none">
            Removed
          </Badge>
        </b>
        {secondLine(m) && (
          <small className={`block ${muted}`}>{secondLine(m)}</small>
        )}
      </div>
      {!refusal && (
        <Button
          size="sm"
          variant="outline"
          className="text-[length:var(--oa-text-sm)]"
          aria-label={`Restore ${label}`}
          onClick={() => {
            setProblem(null);
            setRestoring(true);
          }}
        >
          Restore…
        </Button>
      )}
      {!ownerOnlySource(m, owner) && (
        // Only the admin-row rule (owner only): a deleted account's row can
        // be erased too, though it can't be restored.
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="sm" aria-label={`More for ${label}`}>
              <svg
                aria-hidden="true"
                viewBox="0 0 16 16"
                width="16"
                height="16"
                fill="currentColor"
              >
                <circle cx="3" cy="8" r="1.5" />
                <circle cx="8" cy="8" r="1.5" />
                <circle cx="13" cy="8" r="1.5" />
              </svg>
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="end"
            className="text-[length:var(--oa-text-sm)]"
          >
            <DropdownMenuItem
              onSelect={() => {
                setProblem(null);
                setErasing(true);
              }}
            >
              Erase…
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      {refusal && <p className={`m-0 basis-full ${muted}`}>{refusal}</p>}
      {problem && (
        <p role="alert" className={`m-0 basis-full ${errorText}`}>
          {withPlanLink(problem)}
        </p>
      )}
      {!refusal && (
        <RestoreDialog
          member={m}
          open={restoring}
          onClose={() => setRestoring(false)}
          onRefused={setProblem}
        />
      )}
      {erasing && (
        <EraseDialog
          member={m}
          onClose={() => setErasing(false)}
          onTransfer={() => {
            setErasing(false);
            setMoving(true);
          }}
        />
      )}
      {moving && <TransferDialog member={m} onClose={() => setMoving(false)} />}
    </li>
  );
}

/**
 * Inline copy for a refused restore (parity 1). `atStart` is `first` where it
 * starts the sentence ("A former member's account…"); default `first`.
 */
export const restoreRefusal = (
  e: unknown,
  first: string,
  atStart: string = first,
  me?: Me | null,
) => {
  const code = e instanceof ApiClientError ? e.code : "";
  if (code === "directory_managed")
    return `Removed by your Google Workspace. They come back if their Workspace account is restored.`;
  if (code === "guest_lapsed")
    return `${first} was a guest whose shares ended. Share something with them to bring them back.`;
  if (code === "member_active") return `${first} is already active.`;
  if (code === "owner_only") return RESTORE_ONLY;
  if (code === "conflict") return ADDRESS_RELEASED;
  if (code === "member_erased")
    return `${atStart}'s account was erased, so it can't be restored. If they need access again, invite them.`;
  // A plan refusal of a restore is the same as of an invite: it adds a person.
  return errorCopy(e, `Couldn't restore ${first}. Try again.`, {
    ...billingContext(me),
    refused: "invite",
  });
};

/** Departed people who still have personal artifacts (counts only, never titles). */
function DepartedCard({
  people,
  failed,
  error,
  onRetry,
  retrying,
  meId,
  spaces,
  capped,
}: {
  people: Departed[];
  /** The list or someone's counts never loaded: `people` may be short. */
  failed: boolean;
  error: unknown;
  onRetry: () => void;
  retrying: boolean;
  /** Who "Transfer all to me" moves them to. */
  meId: string | null;
  spaces: boolean;
  /**
   * A restricted (capped) caller can't receive artifacts: no "to me". The
   * plan cap isn't one (a billing state): its Transfer shows, locked.
   */
  capped: boolean;
}) {
  return (
    <SettingsCard id="oa-departed-h" title="Departed" focusable>
      {people.length > 0 && (
        <>
          <p className={muted}>
            {people.length === 1
              ? `1 person left with ${spaces ? "personal " : ""}artifacts to transfer.`
              : `${people.length} people left with ${spaces ? "personal " : ""}artifacts to transfer.`}
          </p>
          <ul className="grid p-0">
            {people.map((d) => (
              <DepartedRow
                key={d.member.id}
                d={d}
                toMe={capped ? null : meId}
                spaces={spaces}
              />
            ))}
          </ul>
        </>
      )}
      {failed && (
        <LoadError
          title={
            people.length > 0
              ? "Some departed people didn't load."
              : "Couldn't load departed people."
          }
          error={error}
          onRetry={onRetry}
          busy={retrying}
        />
      )}
    </SettingsCard>
  );
}

/** Who, count, actions; at <= 600px (as Members): who, the count full width, then the actions. */
const DEPARTED_ROW =
  "grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-[10px] gap-y-[2px] border-0 border-t border-border py-[var(--oa-space-2)] first:border-t-0 max-[600px]:gap-y-[var(--oa-space-1)]";

function DepartedRow({
  d: { member: m, summary },
  toMe,
  spaces,
}: {
  d: Departed;
  toMe: string | null;
  spaces: boolean;
}) {
  /** The dialog, opened from the row (with the viewer chosen) or the menu. */
  const [open, setOpen] = useState<{ pick: string | null } | null>(null);
  const [restoring, setRestoring] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  // The plan locked the instance: transfers are refused (a team route), so
  // every entry point is off. Restore stays.
  const frozen = useFrozen();
  const label = personName(m);
  const n = summary.live;
  return (
    <li className={DEPARTED_ROW}>
      <div className="col-start-1 row-span-2 row-start-1 max-[600px]:row-span-1">
        <UserAvatar name={m.name} email={m.email} />
      </div>
      <b className="col-start-2 row-start-1 flex min-w-0 flex-wrap items-center gap-x-[6px] gap-y-[2px] self-end font-medium max-[600px]:self-center">
        <span className="min-w-0 break-words">{label}</span>
        {m.handle && (
          <span
            className={`truncate font-normal ${muted} max-[600px]:order-last max-[600px]:basis-full`}
          >
            @{m.handle}
          </span>
        )}
        <Badge variant="outline" className="flex-none">
          {STATUS[m.status]}
        </Badge>
      </b>
      <small
        className={`col-start-2 row-start-2 block self-start ${muted} max-[600px]:col-span-full max-[600px]:col-start-1`}
      >
        {n} {spaces && "personal "}
        {n === 1 ? "artifact" : "artifacts"}
        {summary.deleted > 0 && ` (plus ${summary.deleted} in trash)`}
        {spaces && " · their space artifacts stay put"}
      </small>
      <div
        data-testid="departed-actions"
        className="col-start-3 row-span-2 row-start-1 flex items-center justify-end gap-[10px] max-[600px]:col-span-full max-[600px]:col-start-1 max-[600px]:row-span-1 max-[600px]:row-start-3 max-[600px]:justify-between"
      >
        {toMe ? (
          <Button
            size="sm"
            variant="outline"
            className="text-[length:var(--oa-text-sm)]"
            disabled={frozen}
            onClick={() => setOpen({ pick: toMe })}
          >
            Transfer all to me…
          </Button>
        ) : (
          <Button
            size="sm"
            variant="outline"
            className="text-[length:var(--oa-text-sm)]"
            aria-label={`Transfer ${label}'s artifacts`}
            disabled={frozen}
            onClick={() => setOpen({ pick: null })}
          >
            Transfer
          </Button>
        )}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="sm" aria-label={`More for ${label}`}>
              <svg
                aria-hidden="true"
                viewBox="0 0 16 16"
                width="16"
                height="16"
                fill="currentColor"
              >
                <circle cx="3" cy="8" r="1.5" />
                <circle cx="8" cy="8" r="1.5" />
                <circle cx="13" cy="8" r="1.5" />
              </svg>
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="end"
            className="text-[length:var(--oa-text-sm)]"
          >
            <DropdownMenuItem
              disabled={frozen}
              onSelect={() => setOpen({ pick: null })}
            >
              Transfer to someone else…
            </DropdownMenuItem>
            {m.status === "removed" && !isReleased(m) && (
              <DropdownMenuItem onSelect={() => setRestoring(true)}>
                Restore…
              </DropdownMenuItem>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      {problem && (
        <p role="alert" className={`col-span-full m-0 ${errorText}`}>
          {withPlanLink(problem)}
        </p>
      )}
      {open && (
        <TransferDialog
          member={m}
          pick={open.pick}
          onClose={() => setOpen(null)}
        />
      )}
      <RestoreDialog
        member={m}
        open={restoring}
        onClose={() => setRestoring(false)}
        onRefused={setProblem}
      />
    </li>
  );
}

/** Restore a removed member (parity 1): back as a plain member, restriction kept. */
function RestoreDialog({
  member: m,
  open,
  onClose,
  onRefused,
}: {
  member: Member;
  open: boolean;
  onClose: () => void;
  onRefused: (why: string) => void;
}) {
  const restore = useRestoreMember();
  const state = useMe();
  const spaces = state.status === "authed" && hasFeature(state.me, "spaces");
  const label = personName(m);
  const first = personFirst(m);
  // Restoring adds a person, so on a Solo whose trial never ran it starts it.
  const trial =
    open && trialWouldStart(state.status === "authed" ? state.me : null);
  return (
    <ConfirmDialog
      open={open}
      onClose={onClose}
      title={`Restore ${label}?`}
      body={
        <>
          <p>
            {/* Manager's ruling: a guest stays a guest; anyone else comes back a member. */}
            {first} comes back{" "}
            {m.role === "guest" ? "as a guest" : "as a member (no admin role)"},
            with any manual restriction kept, and gets back the{" "}
            {spaces && "personal "}artifacts you haven't transferred. Their old
            tokens and agent connections stay off, so they log in again.
          </p>
          {trial && <TrialNotice endsOn={trialEndsOn()} />}
        </>
      }
      confirm={trial ? "Restore and start trial" : "Restore"}
      onConfirm={() =>
        restore.mutate(m.id, {
          onSuccess: () =>
            toast({
              title: `${label} is restored. They can log in again.`,
              tone: "success",
            }),
          onError: (e) =>
            onRefused(
              restoreRefusal(
                e,
                first,
                personFirstAtStart(m),
                state.status === "authed" ? state.me : null,
              ),
            ),
        })
      }
    />
  );
}
