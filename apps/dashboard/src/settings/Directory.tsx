// `/settings/directory` (hosted P4 Tasks 17 and 18), Design D12 B: status
// first. The header names the sync state in a word, says what it means for
// access and offers the one fix; below it, held sweeps, restricted groups,
// then the connection with Disconnect last. Copy: build spec t6cjQuskQ6zrZaJd
// v5. Losing sync never cuts access, so `staleAt` is never shown.

import { HELD_SNOOZE_REASON_MAX, R, SETTINGS_DIRECTORY_FLAG } from "@oa/shared";
import { displayName } from "@oa/ui";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Button,
  DialogFooter,
  Input,
  Label,
} from "@oa/ui/shadcn";
import { useMutationState, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { TriangleAlertIcon } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { useAuthProviders } from "../api/auth";
import { ApiClientError } from "../api/client";
import {
  DirectoryConnectErrorSchema,
  type HeldSweep,
  type RestrictedGroup,
  type SyncStatus,
} from "../api/contract";
import { errorCopy } from "../api/errorCopy";
import {
  qk,
  useCancelDirectory,
  useConfirmDirectory,
  useConfirmHeld,
  useDeleteRestrictedGroup,
  useDirectory,
  useDirectorySync,
  useDisconnectDirectory,
  useMembers,
  usePutRestrictedGroup,
  useRestrictedGroups,
  useSnoozeHeld,
  useUnsnoozeHeld,
} from "../api/queries";
import { useFlagState } from "../api/useFlag";
import { useMe } from "../auth/useMe";
import { LoadError } from "../layout/LoadError";
import { Modal } from "../layout/Modal";
import { Notice } from "../layout/Notice";
import { shownDirectoryMode } from "../layout/SyncBanner";
import { useDocumentTitle, useInstanceName } from "../layout/useDocumentTitle";
import { AppLink } from "../library/AppLink";
import { relativeTime } from "../library/time";
import { businessContactHref } from "./businessContact";
import { GroupPicker } from "./GroupPicker";
import {
  errorText,
  muted,
  ReadOnlyNote,
  SettingsCard,
  STACK,
  WriteLock,
} from "./ui";

const PAGE = "/settings/directory";
const REAUTH = `/auth/login/google?next=${encodeURIComponent(PAGE)}`;
/** After Sync now: poll R.directory until the status moves, for up to 2 minutes. */
const SYNC_POLL_MS = 5_000;
const SYNC_WINDOW_MS = 120_000;

export const people = (n: number) => `${n} ${n === 1 ? "person" : "people"}`;

// -- times: relative on screen, exact on hover and for screen readers

const exactFmt = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  year: "numeric",
  hour: "numeric",
  minute: "2-digit",
});
const timeFmt = new Intl.DateTimeFormat("en-US", {
  hour: "numeric",
  minute: "2-digit",
});
const dayFmt = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
});
const dayYearFmt = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  year: "numeric",
});

const sameDay = (a: Date, b: Date) => a.toDateString() === b.toDateString();
const isToday = (iso: string) => sameDay(new Date(iso), new Date());
/**
 * Every time on this page carries its day (Design, #1189): "today at 2:04
 * PM", "Oct 20 at 3:12 PM", and "Oct 20, 2025 at 3:12 PM" in another year.
 */
const when = (iso: string) => {
  const d = new Date(iso);
  const time = timeFmt.format(d);
  if (isToday(iso)) return `today at ${time}`;
  const day =
    d.getFullYear() === new Date().getFullYear()
      ? dayFmt.format(d)
      : dayYearFmt.format(d);
  return `${day} at ${time}`;
};
/** "3 h", "25 min", "2 days". */
const span = (iso: string) => {
  const min = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60_000));
  if (min < 60) return `${min} min`;
  const h = Math.round(min / 60);
  return h < 48 ? `${h} h` : `${Math.round(h / 24)} days`;
};

/** A time as the page shows it (`text`), with the exact time on hover and for screen readers. */
function When({ iso, text }: { iso: string; text: string }) {
  const exact = exactFmt.format(new Date(iso));
  return (
    <time dateTime={iso} title={exact}>
      <span aria-hidden="true">{text}</span>
      <span className="sr-only">{exact}</span>
    </time>
  );
}
const Rel = ({ iso }: { iso: string }) => (
  <When iso={iso} text={relativeTime(iso)} />
);
/** `on`: "on Oct 20 at 3:12 PM", but "today at 11:55 AM" (no "on") today. */
const At = ({ iso, on }: { iso: string; on?: boolean }) => (
  <When iso={iso} text={on && !isToday(iso) ? `on ${when(iso)}` : when(iso)} />
);

// -- connect errors (`?error=` after Google)

/** The reason Google gave, or null when there is none to show. */
export const connectCopy = (
  raw: string,
  domain: string | null,
): string | null => {
  const parsed = DirectoryConnectErrorSchema.safeParse(raw);
  switch (parsed.success ? parsed.data : "failed") {
    case "not_super_admin":
      return "Connect with a Google super admin account. Other accounts can't see every group.";
    case "domain_mismatch":
      return domain
        ? `That Google Workspace isn't ${domain}. Log in with a ${domain} super admin.`
        : "That Google Workspace isn't your organization's. Log in with your organization's super admin.";
    case "customer_mismatch":
      return "That Google Workspace belongs to a different organization. Reconnect the one you connected before.";
    case "scopes":
      return "Allow every requested permission, then try again. It's read-only: we never change anything in Google.";
    case "denied":
      return "Google access was declined. Nothing was connected.";
    case "expired":
      return "The connection took too long. Try again.";
    default:
      return null;
  }
};

// -- the status header

type Tone = "neutral" | "info" | "success" | "warning" | "danger";
const TONE: Record<Tone, string> = {
  neutral: "var(--oa-border-strong, var(--color-border))",
  info: "var(--oa-accent)",
  success: "var(--oa-success)",
  warning: "var(--oa-warning)",
  danger: "var(--oa-danger)",
};

/** The connect link: a full-page navigation to Google consent. */
function ConnectLink({ label }: { label: string }) {
  const [opening, setOpening] = useState(false);
  // Back from Google's consent page restores this page from the bfcache: reset.
  useEffect(() => {
    const reset = () => setOpening(false);
    window.addEventListener("pageshow", reset);
    return () => window.removeEventListener("pageshow", reset);
  }, []);
  return (
    <Button asChild size="sm" className="text-[length:var(--oa-text-sm)]">
      <a href={R.directoryConnect} onClick={() => setOpening(true)}>
        {opening ? "Opening Google…" : label}
      </a>
    </Button>
  );
}

// -- the connect confirm step (#564)

/** After a pending connection ends without Confirm. */
type Outcome = "cancelled" | "expired" | null;

const listFmt = new Intl.ListFormat("en", { type: "conjunction" });
/** The viewer's zone, as Design asks; no year when it's this year (the row date rule). */
export const expiry = (iso: string) => {
  const d = new Date(iso);
  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    ...(d.getFullYear() === new Date().getFullYear()
      ? {}
      : { year: "numeric" }),
    hour: "numeric",
    minute: "2-digit",
  }).format(d);
};

/** The Google domains: the binding's once consented, else the sign-in config's. */
function useGoogleDomains(sync: SyncStatus): string {
  const google = useAuthProviders().data?.providers.find(
    (p) => p.id === "google",
  ) as { domains?: string[] } | undefined;
  const list = sync.binding?.domain
    ? [sync.binding.domain]
    : (google?.domains ?? []);
  return list.length ? listFmt.format(list) : "";
}

/** Connect: first says what connecting does (no count yet), then Google. */
function ConnectButton({ domains }: { domains: string }) {
  const name = useInstanceName();
  const [open, setOpen] = useState(false);
  const [opening, setOpening] = useState(false);
  // Back from Google's consent page restores this page from the bfcache: reset.
  useEffect(() => {
    const reset = () => setOpening(false);
    window.addEventListener("pageshow", reset);
    return () => window.removeEventListener("pageshow", reset);
  }, []);
  return (
    <>
      <Button
        size="sm"
        className="text-[length:var(--oa-text-sm)]"
        onClick={() => setOpen(true)}
      >
        Connect Google Workspace
      </Button>
      <Modal
        open={open}
        onClose={() => setOpen(false)}
        title="Connect Google Workspace"
        footer={
          <>
            <Button variant="outline" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button asChild>
              <a href={R.directoryConnect} onClick={() => setOpening(true)}>
                {opening ? "Opening Google…" : "Continue to Google"}
              </a>
            </Button>
          </>
        }
      >
        <div className="grid gap-[var(--oa-space-2)] text-[length:var(--oa-text-sm)]">
          <p className="m-0">
            Connecting adds everyone active in your Google directory
            {domains ? ` in ${domains}` : ""} as a member of {name}.
          </p>
          <p className={`m-0 ${muted}`}>
            You'll see how many people before anything changes.
          </p>
        </div>
      </Modal>
    </>
  );
}

/** pending_confirm, for the owner who connected: nobody is added until Confirm. */
function PendingConfirm({
  sync,
  domains,
  confirm,
  cancel,
}: {
  sync: SyncStatus;
  domains: string;
  confirm: ReturnType<typeof useConfirmDirectory>;
  cancel: ReturnType<typeof useCancelDirectory>;
}) {
  const busy = confirm.isPending || cancel.isPending;
  const capped = sync.pendingCountCapped;
  const n = sync.pendingCount ?? 0;
  const change = sync.pendingCustomerChange;
  return (
    <Header
      tone="info"
      label={capped ? "Add 500+ people?" : `Add ${people(n)}?`}
    >
      {/* Consent for a different Google customer (#616): who won't carry over. */}
      {change && (
        <Notice
          tone="warning"
          title="This is a different Google Workspace than before."
          icon={<TriangleAlertIcon aria-hidden="true" />}
        >
          People who logged in through{" "}
          {change.previous.domain ?? "the previous Workspace"} won't carry over
          and stay logged out. People in {change.next.domain} are linked when
          you confirm.
        </Notice>
      )}
      <p>
        This adds {capped ? "more than 500 people" : people(n)}
        {domains ? ` from ${domains}` : ""} as{" "}
        {!capped && n === 1 ? "a member" : "members"}. They can log in with
        Google right away.
      </p>
      {sync.pendingExpiresAt && (
        <p className={muted}>
          Confirm by {expiry(sync.pendingExpiresAt)}, or connect again.
        </p>
      )}
      <DialogFooter className="mt-[var(--oa-space-2)]">
        <Button
          variant="outline"
          disabled={busy}
          onClick={() => cancel.mutate()}
        >
          Cancel
        </Button>
        <Button
          disabled={busy}
          aria-busy={confirm.isPending || undefined}
          onClick={() => confirm.mutate()}
        >
          {capped ? "Add people" : `Add ${people(n)}`}
        </Button>
      </DialogFooter>
    </Header>
  );
}

function Header({
  tone,
  label,
  action,
  children,
}: {
  tone: Tone;
  label: string;
  action?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <section
      role="status"
      aria-label="Sync status"
      className="min-w-0 rounded-lg border border-border bg-card p-[var(--oa-space-5)] max-[600px]:p-[var(--oa-space-4)]"
      style={{ borderLeft: `4px solid ${TONE[tone]}` }}
    >
      <div className="flex flex-wrap items-start justify-between gap-[var(--oa-space-3)]">
        <h2 className="text-[length:var(--oa-text-lg)] font-semibold">
          {label}
        </h2>
        {action}
      </div>
      <div className="mt-[var(--oa-space-2)] grid gap-[var(--oa-space-2)] text-[length:var(--oa-text-sm)]">
        {children}
      </div>
    </section>
  );
}

/** #2009: frozen is Team after Business; the way back to group sync is Business. */
function UpgradeLine() {
  const state = useMe();
  const me = state.status === "authed" ? state.me : null;
  const plan =
    !!me?.instance.billing &&
    (me.user.role === "owner" || me.user.role === "admin");
  return (
    <p className={muted}>
      Google group sync is part of Business.{" "}
      {plan ? (
        <>
          <a
            href={businessContactHref(me)}
            className="underline underline-offset-2"
          >
            Contact us about Business
          </a>{" "}
          to sync again.
        </>
      ) : (
        "Contact us about Business to sync again."
      )}
    </p>
  );
}

function StatusHeader({
  sync,
  owner,
  ownerName,
  tokensUnverified,
  syncing,
  onSync,
  refusal,
  outcome,
  confirm,
  cancel,
}: {
  outcome: Outcome;
  confirm: ReturnType<typeof useConfirmDirectory>;
  cancel: ReturnType<typeof useCancelDirectory>;
  sync: SyncStatus;
  owner: boolean;
  ownerName: string | null;
  tokensUnverified: boolean;
  syncing: boolean;
  onSync: () => void;
  refusal: string | null;
}) {
  const domain = sync.binding?.domain ?? "";
  const domains = useGoogleDomains(sync);
  const only = (what: string) => (
    <p className={muted}>
      Only the owner{ownerName ? `, ${ownerName},` : ""} can {what}.
    </p>
  );
  // Where the owner's fix is Reconnect (or Disconnect), admins pass it on.
  const askOwner = !owner && (
    <p className={muted}>
      Ask the owner{ownerName ? `, ${ownerName},` : ""} to reconnect or
      disconnect.
    </p>
  );
  const syncNow = owner && (
    <Button
      size="sm"
      variant="outline"
      className="text-[length:var(--oa-text-sm)]"
      disabled={syncing}
      onClick={onSync}
    >
      Sync now
    </Button>
  );
  const reconnect = owner && <ConnectLink label="Reconnect" />;
  const frozenUntilReconnect = sync.lastSuccessAt && (
    <p>
      Access is frozen as of the last sync (<At iso={sync.lastSuccessAt} />
      ). Changes in Google, including people who left, won't apply here until
      you reconnect.
    </p>
  );
  const refused = refusal && (
    <p role="alert" className={errorText}>
      {refusal}
    </p>
  );
  const adminNote =
    !owner && only("run a sync, apply held changes or disconnect");

  if (sync.state === "pending_confirm")
    return owner ? (
      <PendingConfirm
        sync={sync}
        domains={domains}
        confirm={confirm}
        cancel={cancel}
      />
    ) : (
      <Header tone="info" label="Waiting for the owner to confirm">
        <p>
          {ownerName ?? "The owner"} needs to confirm who to add. Nobody is
          added until then.
        </p>
        {sync.pendingExpiresAt && (
          // Not "Confirm by": a non-owner can't act on it.
          <p className={muted}>Expires {expiry(sync.pendingExpiresAt)}.</p>
        )}
      </Header>
    );

  // Off, or a pending connection that was cancelled or expired (no binding).
  if (sync.mode === "off" || (sync.state === "never" && !sync.binding))
    return (
      <Header
        tone="neutral"
        label="Not connected"
        action={owner && <ConnectButton domains={domains} />}
      >
        {outcome === "cancelled" && <p>Not connected. Nobody was added.</p>}
        {outcome === "expired" && (
          <p className="text-[var(--oa-warning)]">
            This confirmation expired after 24 hours. Connect again to see the
            current count.
          </p>
        )}
        <p>
          Connect your Google Workspace so shared folder access follows your
          Google groups.
        </p>
        <p className={muted}>
          Read-only access to your users, groups, domains and admin activity
          log. We never change anything in Google.
        </p>
        <p className={muted}>
          The connecting account must be a Google super admin.
        </p>
        {!owner && only("connect Google Workspace")}
      </Header>
    );

  if (sync.mode === "frozen")
    return (
      <Header tone="neutral" label="Frozen">
        <p>
          {sync.lastSuccessAt ? (
            <>
              Shared folder memberships were kept as of{" "}
              <At iso={sync.lastSuccessAt} /> and are managed manually.
            </>
          ) : (
            "Shared folder memberships are managed manually."
          )}
        </p>
        <UpgradeLine />
      </Header>
    );

  if (syncing)
    return (
      <Header tone="success" label="Syncing…" action={syncNow}>
        <p className={muted}>{domain} · started just now</p>
      </Header>
    );

  switch (sync.state) {
    case "ok":
      return (
        <Header tone="success" label="Healthy" action={syncNow}>
          <p className={muted}>
            {domain}
            {sync.lastSuccessAt && (
              <>
                {" "}
                · last synced <Rel iso={sync.lastSuccessAt} />
              </>
            )}
            {sync.nextRunAt && (
              <>
                {" "}
                · next sync <Rel iso={sync.nextRunAt} />
              </>
            )}
          </p>
          {refused}
          {adminNote}
        </Header>
      );
    case "never":
      return (
        <Header tone="info" label="Not synced yet">
          <p className={muted}>
            {domain}
            {sync.binding && (
              <>
                {" "}
                · first sync started <Rel iso={sync.binding.connectedAt} />
              </>
            )}
          </p>
          {adminNote}
        </Header>
      );
    case "backoff":
      return (
        <Header tone="warning" label="Retrying" action={syncNow}>
          {sync.unhealthySince && (
            <p>
              Failing since <At iso={sync.unhealthySince} /> (
              {span(sync.unhealthySince)}).
              {sync.nextRunAt && (
                <>
                  {" "}
                  Next try <At iso={sync.nextRunAt} />.
                </>
              )}
            </p>
          )}
          {sync.lastSuccessAt && (
            <p>
              Access is frozen as of the last sync (
              <At iso={sync.lastSuccessAt} />
              ). Changes in Google, including people who left, won't apply here
              until sync recovers.
            </p>
          )}
          <p className={muted}>
            Nobody loses access while sync is down. While sync is down, people
            log in again every 24 hours.
          </p>
          {tokensUnverified && (
            <p className={muted}>
              Agent tokens aren't being re-checked. If someone left, remove them
              in Members.
            </p>
          )}
          {sync.lastError && (
            <p className={muted}>Last error: {sync.lastError.message}.</p>
          )}
          {refused}
          {adminNote}
        </Header>
      );
    case "auth_failed":
      return (
        <Header tone="danger" label="Google access lost" action={reconnect}>
          <p>
            Our connection to Google was revoked or expired
            {sync.unhealthySince ? (
              <>
                {" "}
                <At on iso={sync.unhealthySince} />
              </>
            ) : null}
            .
          </p>
          {owner && <p>Reconnect with a Google super admin account.</p>}
          {frozenUntilReconnect}
          {askOwner}
        </Header>
      );
    case "scope_missing":
      return (
        <Header tone="danger" label="Permission removed" action={reconnect}>
          <p>
            A permission we need was removed in Google
            {sync.unhealthySince ? (
              <>
                {" "}
                <At on iso={sync.unhealthySince} />
              </>
            ) : null}
            .
          </p>
          {owner && (
            <p>Reconnect and allow every permission Google asks for.</p>
          )}
          {frozenUntilReconnect}
          {askOwner}
        </Header>
      );
    case "customer_mismatch":
      return (
        <Header tone="danger" label="Wrong Google Workspace" action={reconnect}>
          <p>
            Sync stopped: the connection now points to a different organization.
          </p>
          {owner ? (
            <p>
              {sync.customerMismatch
                ? `Connected: customer ${sync.customerMismatch.expected}. Now: ${sync.customerMismatch.actual}. `
                : ""}
              Nothing was changed. Reconnect with the {domain} Google Workspace,
              as a super admin.
            </p>
          ) : (
            <p>Nothing was changed.</p>
          )}
          {frozenUntilReconnect}
          {askOwner}
        </Header>
      );
  }
}

// -- confirm dialogs

function Confirm({
  open,
  onClose,
  title,
  body,
  confirm,
  danger,
  onConfirm,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  body: ReactNode;
  confirm: string;
  /** The action can't be undone from here: the danger button. */
  danger?: boolean;
  onConfirm: () => void;
}) {
  const opener = useRef<HTMLElement | null>(null);
  return (
    <AlertDialog open={open} onOpenChange={(o) => !o && onClose()}>
      <AlertDialogContent
        className="gap-[var(--oa-space-4)] sm:max-w-[440px]"
        // Controlled, with no Radix Trigger: put focus back on whatever opened it.
        onOpenAutoFocus={() => {
          opener.current = document.activeElement as HTMLElement | null;
        }}
        onCloseAutoFocus={(e) => {
          e.preventDefault();
          opener.current?.focus();
        }}
      >
        <AlertDialogHeader>
          <AlertDialogTitle className="text-[length:var(--oa-text-lg)]">
            {title}
          </AlertDialogTitle>
          <AlertDialogDescription asChild>
            <div className="grid gap-[var(--oa-space-2)] text-[length:var(--oa-text-sm)] text-foreground">
              {body}
            </div>
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <Button
            variant={danger ? "destructive" : "default"}
            onClick={() => {
              onClose();
              onConfirm();
            }}
          >
            {confirm}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

// -- held sweeps (Task 18)

function HeldRow({
  h,
  owner,
  restricted,
}: {
  h: HeldSweep;
  owner: boolean;
  restricted: boolean;
}) {
  const [asking, setAsking] = useState(false);
  const [snoozing, setSnoozing] = useState(false);
  const [reason, setReason] = useState("");
  const confirm = useConfirmHeld();
  const snooze = useSnoozeHeld();
  const unsnooze = useUnsnoozeHeld();
  const empty = h.wouldRemove >= h.members;
  return (
    // Layout per the directory spec's held row: text left, actions right; one
    // column under 520px. A held row is tinted until it's snoozed.
    <li
      className={`grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2 border-0 border-t border-border px-3 py-2.5 first:border-t-0 max-[520px]:grid-cols-1 ${h.snoozedUntil ? "" : "bg-[var(--oa-warning-soft)]"}`}
    >
      <div className="min-w-0">
        <b className="block font-medium">
          {h.name} ({h.email})
        </b>
        <small className={`block ${muted}`}>
          {h.wouldRemove} of {h.members} members would lose access ·{" "}
          {empty
            ? "Google lists the group as empty"
            : "more than half the group"}{" "}
          · since <At iso={h.since} />
        </small>
        {h.snoozedUntil && (
          <small className={`block ${muted}`}>
            Snoozed until{" "}
            <When
              iso={h.snoozedUntil}
              text={dayFmt.format(new Date(h.snoozedUntil))}
            />{" "}
            or the group changes
          </small>
        )}
        {h.snoozedUntil && h.snoozeReason && (
          <small className={`block ${muted}`}>
            {"\u201c"}
            {h.snoozeReason}
            {"\u201d"}
          </small>
        )}
      </div>
      {owner && (
        <div className="flex flex-wrap items-center justify-end gap-1.5 max-[520px]:justify-start">
          {h.snoozedUntil ? (
            <Button
              size="sm"
              variant="outline"
              className="text-[length:var(--oa-text-sm)]"
              disabled={unsnooze.isPending}
              aria-label={`Unsnooze ${h.name}`}
              onClick={() => unsnooze.mutate(h.groupId)}
            >
              Unsnooze
            </Button>
          ) : (
            <Button
              size="sm"
              variant="outline"
              className="text-[length:var(--oa-text-sm)]"
              aria-label={`Snooze ${h.name}`}
              onClick={() => setSnoozing(true)}
            >
              Snooze
            </Button>
          )}
          <Button
            size="sm"
            // Primary while held; a snoozed row's Apply is quiet (Design).
            variant={h.snoozedUntil ? "outline" : "default"}
            className="text-[length:var(--oa-text-sm)]"
            aria-label={`Apply ${h.name}`}
            onClick={() => setAsking(true)}
          >
            Apply
          </Button>
        </div>
      )}
      <Confirm
        open={snoozing}
        onClose={() => {
          setSnoozing(false);
          setReason("");
        }}
        title={`Snooze changes to ${h.name}?`}
        body={
          <>
            <p>
              Nobody loses access while it's snoozed. It comes back when
              Google's list for this group changes, or in 30 days.
            </p>
            <div className="grid gap-1.5 text-left">
              <Label htmlFor={`oa-held-reason-${h.groupId}`}>
                Reason (optional)
              </Label>
              <Input
                id={`oa-held-reason-${h.groupId}`}
                aria-describedby={`oa-held-reason-help-${h.groupId}`}
                autoComplete="off"
                maxLength={HELD_SNOOZE_REASON_MAX}
                value={reason}
                onChange={(e) => setReason(e.target.value)}
              />
              <p id={`oa-held-reason-help-${h.groupId}`} className={muted}>
                Admins see this on the row.
              </p>
            </div>
          </>
        }
        confirm="Snooze"
        onConfirm={() => {
          const r = reason.trim();
          snooze.mutate({ groupId: h.groupId, ...(r ? { reason: r } : {}) });
          setReason("");
        }}
      />
      <Confirm
        open={asking}
        onClose={() => setAsking(false)}
        title={`Remove ${people(h.wouldRemove)} from ${h.name}?`}
        body={
          <>
            <p>
              {empty
                ? `Google lists ${h.email} as empty.`
                : `Google no longer lists ${h.wouldRemove} of the ${h.members} people in ${h.email}.`}{" "}
              {restricted
                ? `Applying this lifts the restriction for ${people(h.wouldRemove)}.`
                : `Applying this takes away what ${h.name} gives them in shared folders, within a minute. Their artifacts stay where they are.`}
            </p>
            <p>
              If this looks wrong, fix the group in Google Admin and leave it
              waiting.
            </p>
          </>
        }
        confirm={`Remove ${people(h.wouldRemove)}`}
        onConfirm={() => confirm.mutate(h.groupId)}
      />
    </li>
  );
}

function HeldSweeps({
  held,
  owner,
  restricted,
}: {
  held: HeldSweep[];
  owner: boolean;
  restricted: RestrictedGroup[];
}) {
  return (
    <SettingsCard id="oa-dir-held" title="Waiting for your confirmation">
      <p className={muted}>
        These changes from Google would remove a lot of people at once, so we
        held them. Nobody loses access until you apply one.
      </p>
      {held.every((h) => h.snoozedUntil) && (
        <p className={muted}>
          Everything here is snoozed, so Settings shows no dot.
        </p>
      )}
      <ul className="overflow-hidden rounded-lg border border-border">
        {held.map((h) => (
          <HeldRow
            key={h.groupId}
            h={h}
            owner={owner}
            restricted={restricted.some((g) => g.groupId === h.groupId)}
          />
        ))}
      </ul>
    </SettingsCard>
  );
}

// -- restricted groups (Task 18)

function RestrictedRow({ g }: { g: RestrictedGroup }) {
  const [asking, setAsking] = useState(false);
  const lift = useDeleteRestrictedGroup();
  return (
    <tr className="border-0 border-t border-border first:border-t-0">
      <td className="min-w-0 py-[var(--oa-space-3)]">
        <b className="block font-medium">{g.name}</b>
        <small className={`block ${muted}`}>
          {g.email}
          {g.memberCount !== null && ` · ${people(g.memberCount)}`}
        </small>
      </td>
      <td className="py-[var(--oa-space-3)] text-right">
        <WriteLock>
          <Button
            size="sm"
            variant="outline"
            className="text-[length:var(--oa-text-sm)]"
            aria-label={`Lift restriction on ${g.name ?? g.email}`}
            onClick={() => setAsking(true)}
          >
            Lift
          </Button>
        </WriteLock>
        <Confirm
          open={asking}
          onClose={() => setAsking(false)}
          title={`Lift the ${g.name} restriction?`}
          body={
            <p>
              {g.memberCount === null
                ? "Its members get"
                : `${people(g.memberCount)} ${g.memberCount === 1 ? "gets" : "get"}`}{" "}
              back the roles their shared folders and groups give them. Anyone
              restricted manually stays restricted.
            </p>
          }
          confirm="Lift restriction"
          onConfirm={() => lift.mutate(g.groupId)}
        />
      </td>
    </tr>
  );
}

function RestrictedGroups({
  groups,
  mode,
  error,
  onRetry,
}: {
  groups: RestrictedGroup[];
  mode: SyncStatus["mode"];
  /** The list failed to load: said instead of the rows. */
  error: unknown;
  onRetry: () => void;
}) {
  const add = usePutRestrictedGroup();
  const refusal =
    add.error instanceof ApiClientError &&
    add.error.code === "directory_sync_off"
      ? errorCopy(add.error, "", { onDirectoryPage: true })
      : null;
  return (
    <SettingsCard id="oa-dir-restricted" title="Restricted groups">
      <p className={muted}>
        People in these groups can only view, everywhere: no publishing, editing
        or live-data writes.
      </p>
      {!!error && (
        <LoadError
          title="Couldn't load restricted groups."
          error={error}
          onRetry={onRetry}
        />
      )}
      {groups.length > 0 && (
        <table className="w-full border-collapse">
          <tbody>
            {groups.map((g) => (
              <RestrictedRow key={g.groupId} g={g} />
            ))}
          </tbody>
        </table>
      )}
      {mode === "google" && (
        <WriteLock>
          <GroupPicker
            label="Add a restricted group"
            placeholder="Add a restricted group…"
            exclude={groups.map((g) => g.groupId)}
            disabled={add.isPending}
            onPick={(g) => add.mutate(g.groupId)}
          />
        </WriteLock>
      )}
      {mode === "frozen" && (
        <p className={muted}>
          Adding restricted groups needs group sync (Business). To restrict one
          person, use Members.
        </p>
      )}
      {refusal && (
        <p role="alert" className={errorText}>
          {refusal}
        </p>
      )}
    </SettingsCard>
  );
}

// -- connection

/**
 * The Disconnect confirm (#939): option A, with Design's sentence on leavers
 * and restricted groups. A mismatched directory drops both of A's access
 * lines for `mismatch`.
 */
export const DISCONNECT_COPY = {
  title: "Disconnect Google Workspace?",
  stops: "Open Artifacts stops syncing with Google and deletes its connection.",
  access:
    "Everyone keeps the access they have now, and you manage members here from now on.",
  mismatch:
    "Your directory reports a different Google organization, so people who log in through it stay logged out until you connect again.",
  again: "You can connect again later.",
  leaving:
    "People who leave in Google keep their access until you remove them in Members, and restricted groups stay in force until you lift them.",
} as const;
const D = DISCONNECT_COPY;

function Connection({ sync, owner }: { sync: SyncStatus; owner: boolean }) {
  const [asking, setAsking] = useState(false);
  const disconnect = useDisconnectDirectory();
  const b = sync.binding;
  if (!b) return null;
  return (
    <SettingsCard id="oa-dir-connection" title="Connection">
      <dl className="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-[var(--oa-space-4)] gap-y-[var(--oa-space-2)] text-[length:var(--oa-text-sm)]">
        <dt className="text-muted-foreground">Workspace</dt>
        <dd className="min-w-0 truncate">{b.domain}</dd>
        <dt className="text-muted-foreground">Connected by</dt>
        <dd className="min-w-0 truncate">
          {b.connectedBy} on{" "}
          <When
            iso={b.connectedAt}
            text={dayFmt.format(new Date(b.connectedAt))}
          />
        </dd>
      </dl>
      {owner && sync.mode === "google" && (
        <div>
          <Button
            size="sm"
            variant="outline"
            className="text-[length:var(--oa-text-sm)] text-destructive"
            onClick={() => setAsking(true)}
          >
            Disconnect
          </Button>
        </div>
      )}
      <Confirm
        open={asking}
        onClose={() => setAsking(false)}
        title={D.title}
        body={
          <>
            <p>
              {D.stops}{" "}
              {sync.state === "customer_mismatch" ? D.mismatch : D.access}
            </p>
            {sync.state !== "customer_mismatch" && <p>{D.leaving}</p>}
            <p className={muted}>{D.again}</p>
          </>
        }
        confirm="Disconnect"
        danger
        onConfirm={() => disconnect.mutate()}
      />
    </SettingsCard>
  );
}

// -- the page

function Reauth() {
  return (
    <SettingsCard id="oa-dir-reauth" title="Log in again to continue">
      <p>
        For your security, log in with Google again to manage the directory.
      </p>
      <div>
        <Button asChild size="sm" className="text-[length:var(--oa-text-sm)]">
          <a href={REAUTH}>Sign in with Google again</a>
        </Button>
      </div>
      <p className={muted}>
        You'll come straight back here. It's needed while sync is down.
      </p>
    </SettingsCard>
  );
}

const isReauth = (e: unknown) =>
  e instanceof ApiClientError && e.code === "reauth_required";

/** #2009, #4838: flag off lands on Profile; sync off lands on Connections. */
export function Directory() {
  const state = useMe();
  const directoryEnabled = useFlagState(SETTINGS_DIRECTORY_FLAG);
  const off =
    state.status === "authed" && shownDirectoryMode(state.me) === "off";
  const navigate = useNavigate();
  useEffect(() => {
    if (directoryEnabled === false) {
      void navigate({ to: "/settings/profile", replace: true });
    } else if (directoryEnabled === true && off) {
      void navigate({ to: "/settings/connections", replace: true });
    }
  }, [directoryEnabled, off, navigate]);
  if (state.status !== "authed" || directoryEnabled !== true || off)
    return null;
  return <DirectorySection />;
}

export function DirectorySection({
  embedded = false,
}: {
  /** #6175: embedded inline inside Settings > Sign-in & Directory (#directory). */
  embedded?: boolean;
} = {}) {
  useDocumentTitle(embedded ? null : "Directory");
  const state = useMe();
  const me = state.status === "authed" ? state.me : null;
  // The server's rule (directory.manage, directory.disconnect): the owner, uncapped.
  const owner = me?.user.role === "owner" && me.auth?.cap == null;
  const search = useSearch({ strict: false }) as {
    connected?: string;
    error?: string;
  };
  const navigate = useNavigate();
  const qc = useQueryClient();
  const status = useDirectory();
  const restricted = useRestrictedGroups();
  const members = useMembers();
  const sync = useDirectorySync();
  // Any directory call may answer reauth_required, including the rows' own mutations.
  const failed = useMutationState({
    filters: { status: "error" },
    select: (m) => m.state.error,
  });

  // Sync now answers 202 with no running state: poll until the status moves.
  const [syncing, setSyncing] = useState<{
    success: string | null;
    error: string | null;
    until: number;
  } | null>(null);
  const data = status.data;
  // Here, not on the confirm screen: the outcome must outlive it (the status
  // can move to "off" and unmount that screen before the 409 lands).
  const [outcome, setOutcome] = useState<Outcome>(null);
  const confirmDir = useConfirmDirectory({
    expired: () => setOutcome("expired"),
  });
  const cancelDir = useCancelDirectory({
    done: () => setOutcome("cancelled"),
    expired: () => setOutcome("expired"),
  });
  useEffect(() => {
    if (!syncing || !data) return;
    if (
      data.lastSuccessAt !== syncing.success ||
      (data.lastError?.at ?? null) !== syncing.error ||
      Date.now() > syncing.until
    ) {
      setSyncing(null);
      return;
    }
    const t = setInterval(() => {
      if (Date.now() > syncing.until) setSyncing(null);
      else void qc.invalidateQueries({ queryKey: qk.directory });
    }, SYNC_POLL_MS);
    return () => clearInterval(t);
  }, [syncing, data, qc]);

  const clearQuery = () =>
    void navigate({
      to: (embedded ? "/settings/login" : PAGE) as string,
      search: {},
      hash: embedded ? "directory" : undefined,
      replace: true,
    });

  if ([status.error, restricted.error, ...failed].some(isReauth))
    return <Reauth />;

  const owners = members.data?.filter((m) => m.role === "owner") ?? [];
  const ownerName = owners[0] ? displayName(owners[0]) : null;
  const domain = data?.binding?.domain ?? null;
  const refusal =
    sync.error instanceof ApiClientError &&
    sync.error.code === "directory_sync_off"
      ? errorCopy(sync.error, "", { onDirectoryPage: true })
      : null;

  return (
    <div className={STACK}>
      <ReadOnlyNote />
      {/* After the status loads: the copy names the bound domain. */}
      {search.error !== undefined && !status.isPending && (
        <Notice
          tone="danger"
          title="Couldn't connect Google Workspace."
          action={
            owner ? (
              <Button asChild size="sm" variant="outline">
                <a href={R.directoryConnect}>Try again</a>
              </Button>
            ) : undefined
          }
          onDismiss={clearQuery}
        >
          {connectCopy(String(search.error), domain)}
        </Notice>
      )}
      {search.connected === "1" && (
        <Notice
          tone="success"
          title="Google Workspace connected."
          onDismiss={clearQuery}
        >
          The first sync is running. It usually takes a few minutes.
        </Notice>
      )}
      {status.isError && !data && (
        <p role="alert" className={errorText}>
          Couldn't load the directory status. Try again.
        </p>
      )}
      {data && (
        <>
          <StatusHeader
            sync={data}
            owner={owner}
            ownerName={ownerName}
            tokensUnverified={me?.instance.directory?.tokensUnverified === true}
            syncing={syncing !== null}
            refusal={refusal}
            outcome={outcome}
            confirm={confirmDir}
            cancel={cancelDir}
            onSync={() =>
              sync.mutate(undefined, {
                onSuccess: () =>
                  setSyncing({
                    success: data.lastSuccessAt,
                    error: data.lastError?.at ?? null,
                    until: Date.now() + SYNC_WINDOW_MS,
                  }),
              })
            }
          />
          {data.held.length > 0 && (
            <HeldSweeps
              held={data.held}
              owner={owner}
              restricted={restricted.data ?? []}
            />
          )}
          {(data.mode !== "off" ||
            restricted.isError ||
            (restricted.data?.length ?? 0) > 0) && (
            <RestrictedGroups
              groups={restricted.data ?? []}
              mode={data.mode}
              error={restricted.isError ? restricted.error : null}
              onRetry={() => void restricted.refetch()}
            />
          )}
          {/* Pending, Cancel is the way out: no Disconnect yet. */}
          {data.state !== "pending_confirm" && (
            <Connection sync={data} owner={owner} />
          )}
        </>
      )}
    </div>
  );
}
