// #2619 Way B Slice 3: Settings > Integrations (self-hosted owner/admin).
// Connect a private, read-only GitHub App via GitHub's manifest flow, verify
// its read-only permissions, manage connected repositories, private-repo member
// access (active non-guest members only), and trusted insider GitHub logins.

import {
  type GithubAppView,
  type GithubManifestStartView,
  type GithubRepoView,
  type GithubRepoVisibility,
  type Member,
  parseGithubLogin,
  parseGithubRepoFullName,
} from "@oa/shared";
import { Button, Input, ToggleGroup, ToggleGroupItem } from "@oa/ui/shadcn";
import { useNavigate } from "@tanstack/react-router";
import { XIcon } from "lucide-react";
import { type FormEvent, useState } from "react";
import { ApiClientError } from "../api/client";
import {
  useDeleteGithubRepo,
  useDisconnectGithubApp,
  useGithubApp,
  useGithubRepos,
  useMembers,
  usePatchGithubRepo,
  useSaveGithubRepo,
  useSetGithubRepoAccess,
  useStartGithubManifest,
  useVerifyGithubApp,
} from "../api/queries";
import { useFrozen } from "../auth/permissions";
import { useMe } from "../auth/useMe";
import { LoadError } from "../layout/LoadError";
import { Modal } from "../layout/Modal";
import { Notice } from "../layout/Notice";
import { toast } from "../layout/toast";
import { useDocumentTitle } from "../layout/useDocumentTitle";
import { relativeTime } from "../library/time";
import { ConfirmDialog } from "./ConfirmDialog";
import { DomainChip, Pill } from "./Login";
import {
  Code,
  errorText,
  muted,
  ReadOnlyNote,
  SettingsCard,
  STACK,
  WriteLock,
} from "./ui";

const APP_ID_RE = /^\d{1,12}$/;
const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
const ORG_MANIFEST_PATH_RE =
  /^\/organizations\/[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?\/settings\/apps\/new$/i;

/** Strictly allowlisted messages for `?github_error=` callback redirects. Map avoids prototype lookups (`__proto__`, `constructor`); raw query strings are never echoed. */
const CALLBACK_ERRORS = new Map<string, string>([
  [
    "unauthorized",
    "Only an owner or admin in a browser session can finish connecting GitHub.",
  ],
  [
    "not_available",
    "GitHub App setup is only available on self-hosted instances.",
  ],
  [
    "invalid_state",
    "This GitHub setup link expired or wasn't started from this browser. Start Connect GitHub again.",
  ],
  [
    "github_unreachable",
    "Couldn't reach GitHub to finish creating the App. Try again in a moment.",
  ],
  [
    "conversion_failed",
    "GitHub couldn't finish creating the App. Start Connect GitHub again.",
  ],
  [
    "writable_permissions",
    "The GitHub App has write permissions, which Open Artifacts refuses. Change every permission to Read-only in GitHub, then click Verify permissions.",
  ],
]);

const GENERIC_CALLBACK_ERROR =
  "Couldn't finish connecting GitHub. Start Connect GitHub again.";

export type IntegrationsSearch = {
  github?: string;
  app_id?: string;
  slug?: string;
  github_error?: string;
};

/**
 * Validates that the manifest form action is strictly pinned to GitHub's own
 * App manifest creation endpoint and attaches the server-issued `state`.
 */
export function buildPinnedGithubManifestAction(
  actionUrl: string,
  state: string,
): string | null {
  if (!state.trim()) return null;
  let u: URL;
  try {
    u = new URL(actionUrl);
  } catch {
    return null;
  }
  if (u.origin !== "https://github.com") return null;
  if (u.username || u.password || u.hash) return null;
  if (
    u.pathname !== "/settings/apps/new" &&
    !ORG_MANIFEST_PATH_RE.test(u.pathname)
  ) {
    return null;
  }
  u.searchParams.set("state", state);
  return u.toString();
}

export type ManifestSubmitter = (form: HTMLFormElement) => void;

const defaultSubmitForm: ManifestSubmitter = (form) => {
  form.submit();
};

let manifestSubmitter: ManifestSubmitter = defaultSubmitForm;

/** Test seam: lets unit tests inspect the constructed POST `<form>` without triggering jsdom navigation. */
export function setGithubManifestSubmitterForTest(
  fn: ManifestSubmitter | null,
): void {
  manifestSubmitter = fn ?? defaultSubmitForm;
}

function submitGithubManifest(view: GithubManifestStartView): boolean {
  const action = buildPinnedGithubManifestAction(view.actionUrl, view.state);
  if (!action) return false;
  const form = document.createElement("form");
  form.method = "POST";
  form.action = action;
  form.style.display = "none";
  const input = document.createElement("input");
  input.type = "hidden";
  input.name = "manifest";
  input.value = view.manifest;
  form.appendChild(input);
  document.body.appendChild(form);
  try {
    manifestSubmitter(form);
  } finally {
    form.remove();
  }
  return true;
}

const safeSlug = (raw: string | null | undefined): string | null => {
  const s = raw?.trim().toLowerCase() ?? "";
  return SLUG_RE.test(s) ? s : null;
};

const safeAppId = (raw: string | null | undefined): string | null => {
  const s = raw?.trim() ?? "";
  return APP_ID_RE.test(s) ? s : null;
};

const appStatusPill = (
  app: GithubAppView,
): { tone: "ok" | "warn" | "plain"; label: string } => {
  if (!app.configured) return { tone: "plain", label: "Not connected" };
  if (app.permissionsError === "writable_permissions")
    return { tone: "warn", label: "Write permissions refused" };
  if (app.readReady) return { tone: "ok", label: "Ready" };
  if (!app.hasPrivateKey || !app.appId)
    return { tone: "warn", label: "Secrets needed" };
  return { tone: "warn", label: "Needs verification" };
};

const permissionsSummary = (app: GithubAppView): string => {
  if (app.permissionsOk) return "Read-only permissions confirmed";
  if (app.permissionsError === "writable_permissions")
    return "Refused: App or an installation has write permissions";
  if (app.permissionsError === "verification_failed")
    return "Couldn't confirm permissions with GitHub";
  return "Not checked yet";
};

function WorkerSecretsGuide({
  app,
  expandedByDefault,
}: {
  app: GithubAppView;
  expandedByDefault: boolean;
}) {
  const frozen = useFrozen();
  const origin =
    typeof window !== "undefined"
      ? window.location.origin
      : "https://your-instance";
  const slug = safeSlug(app.slug);
  const appId = safeAppId(app.appId);
  const appSettingsUrl = slug
    ? `https://github.com/settings/apps/${slug}`
    : "https://github.com/settings/apps";
  const secretsCmd = [
    ...(appId ? [`# App ID: ${appId}`] : []),
    "wrangler secret put GITHUB_APP_ID",
    "wrangler secret put GITHUB_APP_PRIVATE_KEY < path/to/private-key.pem",
    "wrangler secret put GITHUB_WEBHOOK_SECRET",
  ].join("\n");

  const body = (
    <div className="grid gap-[var(--oa-space-3)] text-[length:var(--oa-text-sm)]">
      <p className={`m-0 ${muted}`}>
        Open Artifacts discards GitHub&apos;s generated private key and webhook
        secret right away, without storing or logging them. Set these secrets
        yourself in your own terminal. Never paste them into chat or hand them
        to an agent.
      </p>
      <ol className="m-0 grid list-decimal gap-[var(--oa-space-2)] pl-5 text-[length:var(--oa-text-sm)]">
        <li>
          Open your App in GitHub (
          <a
            href={appSettingsUrl}
            target="_blank"
            rel="noreferrer"
            className="text-[var(--oa-accent-fg)] underline underline-offset-3"
          >
            {slug ? `github.com/settings/apps/${slug}` : "GitHub App settings"}
          </a>
          ), click <strong>Generate a private key</strong> to download a{" "}
          <code className="font-mono text-[length:var(--oa-text-xs)]">
            .pem
          </code>{" "}
          file, and set a strong random <strong>Webhook secret</strong> for{" "}
          <code className="font-mono text-[length:var(--oa-text-xs)] [overflow-wrap:anywhere]">
            {origin}/webhooks/github
          </code>
          .
        </li>
        <li>
          Save the App ID, private key, and webhook secret as deployment secrets
          on your instance:
        </li>
      </ol>
      <Code
        code={secretsCmd}
        label="Copy secret commands"
        disabled={frozen}
        wrap
      />
      <ol
        start={3}
        className="m-0 grid list-decimal gap-[var(--oa-space-2)] pl-5 text-[length:var(--oa-text-sm)]"
      >
        <li>
          Install the App on the repositories you want to connect, add them
          below, then click <strong>Verify permissions</strong>.
        </li>
      </ol>
      <p className={`m-0 ${muted}`}>
        Rotating credentials without downtime: set{" "}
        <code className="font-mono">GITHUB_APP_PRIVATE_KEY_NEXT</code> or{" "}
        <code className="font-mono">GITHUB_WEBHOOK_SECRET_NEXT</code> first,
        switch GitHub over, then promote to the primary secret.
      </p>
    </div>
  );

  if (expandedByDefault) {
    return (
      <div className="grid gap-[var(--oa-space-2)] rounded-md border border-border bg-secondary/35 p-[var(--oa-space-4)]">
        <h3 className="m-0 text-[length:var(--oa-text-sm)] font-semibold">
          Finish owner-only server secrets setup
        </h3>
        {body}
      </div>
    );
  }

  return (
    <details className="rounded-md border border-border px-[var(--oa-space-3)] py-[var(--oa-space-2)]">
      <summary className="cursor-pointer text-[length:var(--oa-text-sm)] font-medium">
        Server secrets &amp; key rotation
      </summary>
      <div className="pt-[var(--oa-space-3)]">{body}</div>
    </details>
  );
}

function GithubAppCard({
  app,
  justConnected,
}: {
  app: GithubAppView;
  justConnected: boolean;
}) {
  const frozen = useFrozen();
  const startManifest = useStartGithubManifest();
  const verify = useVerifyGithubApp();
  const disconnect = useDisconnectGithubApp();

  const [org, setOrg] = useState("");
  const [appName, setAppName] = useState("");
  const [formError, setFormError] = useState<string | null>(null);
  const [verifyFeedback, setVerifyFeedback] = useState<{
    tone: "success" | "danger";
    text: string;
  } | null>(null);
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);

  const pill = appStatusPill(app);
  const slug = safeSlug(app.slug);
  const appId = safeAppId(app.appId);

  const onStartManifest = async (e: FormEvent) => {
    e.preventDefault();
    setFormError(null);
    const trimmedOrg = org.trim();
    const trimmedName = appName.trim();
    if (trimmedOrg) {
      const parsed = parseGithubLogin(trimmedOrg);
      if (!parsed || parsed.includes("[")) {
        setFormError(
          "Enter a valid GitHub organization name (letters, numbers, and hyphens).",
        );
        return;
      }
    }
    if (trimmedName.length > 34) {
      setFormError("App name must be 34 characters or fewer.");
      return;
    }
    try {
      const started = await startManifest.mutateAsync({
        ...(trimmedOrg ? { organization: trimmedOrg } : {}),
        ...(trimmedName ? { name: trimmedName } : {}),
      });
      if (!submitGithubManifest(started)) {
        setFormError(
          "Refused an unexpected GitHub setup redirect URL. Check your instance configuration.",
        );
      }
    } catch (err) {
      setFormError(
        err instanceof ApiClientError
          ? err.message
          : "Couldn't start GitHub App setup. Try again.",
      );
    }
  };

  const onVerify = async () => {
    setVerifyFeedback(null);
    try {
      const next = await verify.mutateAsync();
      if (next.permissionsOk) {
        setVerifyFeedback({
          tone: "success",
          text: "Read-only permissions confirmed with GitHub.",
        });
      } else {
        setVerifyFeedback({
          tone: "danger",
          text:
            next.permissionsError === "writable_permissions"
              ? "Refused: the GitHub App or one of its installations has write permissions. Set every permission to Read-only in GitHub and try again."
              : "Couldn't confirm permissions with GitHub. Try again.",
        });
      }
    } catch (err) {
      setVerifyFeedback({
        tone: "danger",
        text:
          err instanceof ApiClientError
            ? err.message
            : "Couldn't verify permissions with GitHub.",
      });
    }
  };

  return (
    <SettingsCard
      id="oa-github-app-h"
      title="GitHub App"
      subtitle="Read-only App for pull request and release events, and repository reads by apps members allow."
      action={<Pill tone={pill.tone}>{pill.label}</Pill>}
    >
      {!app.configured ? (
        <form
          className="grid gap-[var(--oa-space-3)]"
          data-reload-guard={org || appName ? "draft" : undefined}
          onSubmit={(e) => void onStartManifest(e)}
        >
          <p className="m-0 text-[length:var(--oa-text-sm)]">
            Create a private, read-only GitHub App owned by you or your
            organization. Open Artifacts requests read-only permissions only
            (metadata, contents, pull requests, checks, statuses, and Actions)
            and refuses any write permission.
          </p>
          <WriteLock>
            <div className="grid grid-cols-1 gap-[var(--oa-space-3)] sm:grid-cols-2">
              <div className="grid gap-[var(--oa-space-1)]">
                <label
                  htmlFor="oa-gh-org"
                  className="text-[length:var(--oa-text-sm)] font-medium"
                >
                  GitHub organization <span className={muted}>(optional)</span>
                </label>
                <Input
                  id="oa-gh-org"
                  value={org}
                  autoComplete="off"
                  placeholder="e.g. acme-inc"
                  onChange={(e) => {
                    setFormError(null);
                    setOrg(e.target.value);
                  }}
                />
                <small className={muted}>
                  Leave blank to create the App under your personal account.
                </small>
              </div>
              <div className="grid gap-[var(--oa-space-1)]">
                <label
                  htmlFor="oa-gh-name"
                  className="text-[length:var(--oa-text-sm)] font-medium"
                >
                  App name <span className={muted}>(optional)</span>
                </label>
                <Input
                  id="oa-gh-name"
                  value={appName}
                  maxLength={34}
                  autoComplete="off"
                  placeholder="Open Artifacts Reader"
                  onChange={(e) => {
                    setFormError(null);
                    setAppName(e.target.value);
                  }}
                />
                <small className={muted}>Up to 34 characters.</small>
              </div>
            </div>
            {formError && (
              <p role="alert" className={`m-0 ${errorText}`}>
                {formError}
              </p>
            )}
            <div className="flex flex-wrap items-center gap-[var(--oa-space-3)]">
              <Button
                type="submit"
                disabled={startManifest.isPending}
                aria-busy={startManifest.isPending || undefined}
              >
                {startManifest.isPending ? "Starting…" : "Connect GitHub"}
              </Button>
              <span className={muted}>
                You&apos;ll save the private key and webhook secret as
                deployment secrets yourself after GitHub creates the App.
              </span>
            </div>
          </WriteLock>
        </form>
      ) : (
        <div className="grid gap-[var(--oa-space-3)]">
          {app.permissionsError === "writable_permissions" && (
            <Notice tone="danger" title="Shared GitHub reads paused">
              The GitHub App or one of its installations has a write permission.
              Change every permission back to Read-only in GitHub, then click
              Verify permissions.
            </Notice>
          )}
          <dl className="m-0 grid grid-cols-1 gap-[var(--oa-space-3)] rounded-md border border-border p-[var(--oa-space-3)] text-[length:var(--oa-text-sm)] sm:grid-cols-2">
            <div className="grid gap-[2px]">
              <dt className={muted}>App</dt>
              <dd className="m-0 flex flex-wrap items-center gap-[var(--oa-space-2)] font-medium">
                {slug ? (
                  <a
                    href={`https://github.com/settings/apps/${slug}`}
                    target="_blank"
                    rel="noreferrer"
                    className="text-[var(--oa-accent-fg)] hover:underline"
                  >
                    {slug}
                  </a>
                ) : (
                  <span>Connected App</span>
                )}
                {appId && (
                  <span className={`font-mono ${muted}`}>ID {appId}</span>
                )}
              </dd>
            </div>
            <div className="grid gap-[2px]">
              <dt className={muted}>Server secrets</dt>
              <dd className="m-0 font-medium">
                {app.hasPrivateKey && appId
                  ? "App ID and private key configured"
                  : "Waiting for server secrets"}
              </dd>
            </div>
            <div className="grid gap-[2px]">
              <dt className={muted}>Permissions</dt>
              <dd className="m-0">
                <span className="font-medium">{permissionsSummary(app)}</span>
                {app.permissionsCheckedAt && (
                  <span className={`block ${muted}`}>
                    Last checked {relativeTime(app.permissionsCheckedAt)}
                  </span>
                )}
              </dd>
            </div>
            <div className="grid gap-[2px]">
              <dt className={muted}>Connected repositories</dt>
              <dd className="m-0 font-medium">{app.connectedRepoCount}</dd>
            </div>
          </dl>

          {verifyFeedback && (
            <Notice
              tone={verifyFeedback.tone}
              compact
              onDismiss={() => setVerifyFeedback(null)}
            >
              {verifyFeedback.text}
            </Notice>
          )}

          <div className="flex flex-wrap items-center gap-[var(--oa-space-2)]">
            <Button
              variant="outline"
              size="sm"
              disabled={
                frozen || verify.isPending || !app.hasPrivateKey || !appId
              }
              aria-busy={verify.isPending || undefined}
              onClick={() => void onVerify()}
            >
              {verify.isPending ? "Checking…" : "Verify permissions"}
            </Button>
            <Button
              variant="outline"
              size="sm"
              disabled={frozen || disconnect.isPending}
              onClick={() => setConfirmDisconnect(true)}
            >
              Disconnect GitHub App
            </Button>
            {(!app.hasPrivateKey || !appId) && (
              <span className={muted}>
                Set server secrets below before checking permissions.
              </span>
            )}
          </div>

          <WorkerSecretsGuide
            app={app}
            expandedByDefault={!app.hasPrivateKey || !appId || justConnected}
          />
        </div>
      )}

      <ConfirmDialog
        open={confirmDisconnect}
        onClose={() => setConfirmDisconnect(false)}
        title="Disconnect GitHub App?"
        body={
          <>
            <p className="m-0">
              Removes the saved GitHub App record and clears cached GitHub reads
              on this instance.
            </p>
            <p className={`m-0 ${muted}`}>
              Connected repositories stay listed until you remove them, and your
              deployment secrets stay until you delete them from your hosting
              environment.
            </p>
          </>
        }
        confirm="Disconnect"
        pending="Disconnecting…"
        busy={disconnect.isPending}
        danger
        onConfirm={() => {
          void disconnect.mutateAsync().then(
            () => {
              setConfirmDisconnect(false);
              toast({ title: "GitHub App disconnected" });
            },
            () => {},
          );
        }}
      />
    </SettingsCard>
  );
}

function RepoModal({
  mode,
  members,
  membersError,
  onClose,
}: {
  mode: { kind: "add" } | { kind: "edit"; repo: GithubRepoView };
  members: readonly Member[];
  membersError: boolean;
  onClose: () => void;
}) {
  const saveRepo = useSaveGithubRepo();
  const patchRepo = usePatchGithubRepo();
  const setAccess = useSetGithubRepoAccess();

  const initial = mode.kind === "edit" ? mode.repo : null;
  const [repoName, setRepoName] = useState(initial?.repo ?? "");
  const [visibility, setVisibility] = useState<GithubRepoVisibility>(
    initial?.visibility ?? "private",
  );
  const [installationIdRaw, setInstallationIdRaw] = useState(
    initial?.installationId != null ? String(initial.installationId) : "",
  );
  const [insiders, setInsiders] = useState<string[]>(
    initial?.insiderLogins ?? [],
  );
  const [insiderDraft, setInsiderDraft] = useState("");
  const [insiderError, setInsiderError] = useState<string | null>(null);
  const [allowedUserIds, setAllowedUserIds] = useState<string[]>(
    initial?.allowedUserIds ?? [],
  );
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Guests can never follow or read connected repositories (#2619).
  const eligibleMembers = members.filter((m) => m.role !== "guest");

  const addInsiders = (raw: string): boolean => {
    const tokens = raw
      .split(/[\s,]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (tokens.length === 0) return true;
    const next = [...insiders];
    for (const token of tokens) {
      const parsed = parseGithubLogin(token);
      if (!parsed) {
        setInsiderError(
          `"${token}" isn't a valid GitHub login (use letters, numbers, hyphens, or a [bot] suffix).`,
        );
        return false;
      }
      if (!next.includes(parsed)) next.push(parsed);
    }
    if (next.length > 100) {
      setInsiderError("At most 100 GitHub accounts per repository.");
      return false;
    }
    setInsiders(next);
    setInsiderDraft("");
    setInsiderError(null);
    return true;
  };

  const toggleMember = (userId: string) => {
    setAllowedUserIds((prev) =>
      prev.includes(userId)
        ? prev.filter((id) => id !== userId)
        : [...prev, userId],
    );
  };

  const submit = async () => {
    if (busy) return;
    setError(null);

    // Commit any typed insider login before saving so a user doesn't lose it.
    let finalInsiders = insiders;
    if (insiderDraft.trim()) {
      const tokens = insiderDraft
        .split(/[\s,]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const merged = [...insiders];
      for (const token of tokens) {
        const parsed = parseGithubLogin(token);
        if (!parsed) {
          setInsiderError(
            `"${token}" isn't a valid GitHub login (use letters, numbers, hyphens, or a [bot] suffix).`,
          );
          return;
        }
        if (!merged.includes(parsed)) merged.push(parsed);
      }
      if (merged.length > 100) {
        setInsiderError("At most 100 GitHub accounts per repository.");
        return;
      }
      finalInsiders = merged;
      setInsiders(merged);
      setInsiderDraft("");
      setInsiderError(null);
    }

    let installationId: number | null = null;
    const trimmedInst = installationIdRaw.trim();
    if (trimmedInst !== "") {
      if (!/^[1-9]\d{0,15}$/.test(trimmedInst)) {
        setError("Installation ID must be a positive whole number.");
        return;
      }
      const n = Number(trimmedInst);
      if (!Number.isSafeInteger(n) || n <= 0) {
        setError("Installation ID must be a valid positive number.");
        return;
      }
      installationId = n;
    }

    const activeIds = new Set(eligibleMembers.map((m) => m.id));
    const cleanAllowed = allowedUserIds.filter((id) => activeIds.has(id));

    setBusy(true);
    try {
      if (mode.kind === "add") {
        const parsedRepo = parseGithubRepoFullName(repoName);
        if (!parsedRepo) {
          setError(
            'Enter a repository as "owner/name" (for example acme/web).',
          );
          setBusy(false);
          return;
        }
        await saveRepo.mutateAsync({
          repo: parsedRepo,
          visibility,
          installationId,
          insiderLogins: finalInsiders,
          allowedUserIds: visibility === "private" ? cleanAllowed : [],
        });
        toast({ title: `Connected ${parsedRepo}`, tone: "success" });
      } else {
        await patchRepo.mutateAsync({
          repo: mode.repo.repo,
          patch: {
            visibility,
            installationId,
            insiderLogins: finalInsiders,
          },
        });
        if (visibility === "private" || mode.repo.allowedUserIds.length > 0) {
          await setAccess.mutateAsync({
            repo: mode.repo.repo,
            userIds: visibility === "private" ? cleanAllowed : [],
          });
        }
        toast({ title: `Updated ${mode.repo.repo}`, tone: "success" });
      }
      onClose();
    } catch (err) {
      setError(
        err instanceof ApiClientError
          ? err.message
          : "Couldn't save the repository. Try again.",
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      onClose={() => !busy && onClose()}
      stickyFooter
      sheetOnPhone
      wide
      title={
        mode.kind === "add"
          ? "Add GitHub repository"
          : `Manage ${mode.repo.repo}`
      }
      description={
        mode.kind === "add"
          ? "Send pull request and release events to the bus and let allowed apps read this repository."
          : "Update visibility, installation ID, GitHub accounts that can wake agents, and private-repository member access."
      }
      footer={
        <>
          <Button variant="outline" disabled={busy} onClick={onClose}>
            Cancel
          </Button>
          <Button
            disabled={busy}
            aria-busy={busy || undefined}
            onClick={() => void submit()}
          >
            {busy
              ? "Saving…"
              : mode.kind === "add"
                ? "Add repository"
                : "Save changes"}
          </Button>
        </>
      }
    >
      <div className="grid gap-[var(--oa-space-4)]">
        {mode.kind === "add" && (
          <div className="grid gap-[var(--oa-space-1)]">
            <label
              htmlFor="oa-gh-repo-name"
              className="text-[length:var(--oa-text-sm)] font-medium"
            >
              Repository
            </label>
            <Input
              id="oa-gh-repo-name"
              autoFocus
              autoComplete="off"
              placeholder="owner/name"
              value={repoName}
              onChange={(e) => {
                setError(null);
                setRepoName(e.target.value);
              }}
            />
            <small className={muted}>
              Canonical GitHub name, such as{" "}
              <code className="font-mono">acme/web</code>.
            </small>
          </div>
        )}

        <div className="grid gap-[var(--oa-space-1)]">
          <span
            id="oa-gh-vis-label"
            className="text-[length:var(--oa-text-sm)] font-medium"
          >
            Visibility
          </span>
          <ToggleGroup
            type="single"
            variant="outline"
            size="sm"
            aria-labelledby="oa-gh-vis-label"
            value={visibility}
            onValueChange={(v) => {
              if (v === "public" || v === "private") setVisibility(v);
            }}
          >
            <ToggleGroupItem
              value="public"
              className="h-[30px] px-[var(--oa-space-3)] text-[length:var(--oa-text-sm)]"
            >
              Public
            </ToggleGroupItem>
            <ToggleGroupItem
              value="private"
              className="h-[30px] px-[var(--oa-space-3)] text-[length:var(--oa-text-sm)]"
            >
              Private
            </ToggleGroupItem>
          </ToggleGroup>
          <small className={muted}>
            Public repositories can be read by all active team members. Private
            repositories are restricted to the active members you allow below.
          </small>
        </div>

        <div className="grid gap-[var(--oa-space-1)]">
          <label
            htmlFor="oa-gh-inst-id"
            className="text-[length:var(--oa-text-sm)] font-medium"
          >
            Installation ID <span className={muted}>(optional)</span>
          </label>
          <Input
            id="oa-gh-inst-id"
            inputMode="numeric"
            autoComplete="off"
            placeholder="e.g. 12345678"
            value={installationIdRaw}
            onChange={(e) => {
              setError(null);
              setInstallationIdRaw(e.target.value);
            }}
          />
          <small className={muted}>
            Filled automatically when GitHub sends an installation webhook, or
            enter the numeric ID from your GitHub App installation URL.
          </small>
        </div>

        <div className="grid gap-[var(--oa-space-2)]">
          <label
            htmlFor="oa-gh-insider-input"
            className="text-[length:var(--oa-text-sm)] font-medium"
          >
            GitHub accounts that can wake agents{" "}
            <span className={muted}>(optional)</span>
          </label>
          <div className="flex items-center gap-[var(--oa-space-2)]">
            <Input
              id="oa-gh-insider-input"
              autoComplete="off"
              placeholder="e.g. octocat, dependabot[bot]"
              value={insiderDraft}
              onChange={(e) => {
                setInsiderError(null);
                setInsiderDraft(e.target.value);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  addInsiders(insiderDraft);
                }
              }}
            />
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => addInsiders(insiderDraft)}
            >
              Add
            </Button>
          </div>
          {insiderError && (
            <p role="alert" className={`m-0 ${errorText}`}>
              {insiderError}
            </p>
          )}
          {insiders.length > 0 && (
            <ul className="m-0 flex list-none flex-wrap gap-[var(--oa-space-1)] p-0">
              {insiders.map((login) => (
                <li
                  key={login}
                  className="inline-flex items-center gap-1 rounded-sm border border-border bg-secondary px-[6px] py-[2px] font-mono text-[length:var(--oa-text-xs)]"
                >
                  <span>{login}</span>
                  <button
                    type="button"
                    aria-label={`Remove account ${login}`}
                    onClick={() =>
                      setInsiders((prev) => prev.filter((x) => x !== login))
                    }
                    className="inline-flex cursor-pointer items-center border-0 bg-transparent p-0 text-muted-foreground hover:text-foreground"
                  >
                    <XIcon className="size-3" aria-hidden="true" />
                  </button>
                </li>
              ))}
            </ul>
          )}
          <small className={muted}>
            Pull requests, reviews and comments from these accounts notify
            following agents (including <code className="font-mono">[bot]</code>{" "}
            accounts). Activity from anyone else is listed but wakes no one.
          </small>
        </div>

        {visibility === "private" && (
          <fieldset className="m-0 grid gap-[var(--oa-space-2)] border-0 p-0">
            <legend className="text-[length:var(--oa-text-sm)] font-medium">
              Members allowed to read this private repository
            </legend>
            <p className={`m-0 ${muted}`}>
              Only active non-guest members can follow or read private
              repositories. Guests can never access repositories.
            </p>
            {membersError ? (
              <p role="alert" className={`m-0 ${errorText}`}>
                Couldn&apos;t load active members.
              </p>
            ) : eligibleMembers.length === 0 ? (
              <p className={`m-0 ${muted}`}>No active team members found.</p>
            ) : (
              <ul className="m-0 grid max-h-[220px] list-none gap-[var(--oa-space-1)] overflow-y-auto rounded-md border border-border p-[var(--oa-space-2)]">
                {eligibleMembers.map((m) => {
                  const checked = allowedUserIds.includes(m.id);
                  const label = m.name ? `${m.name} (${m.email})` : m.email;
                  return (
                    <li key={m.id}>
                      <label className="flex cursor-pointer items-center gap-[var(--oa-space-2)] rounded-sm px-[var(--oa-space-2)] py-[6px] text-[length:var(--oa-text-sm)] hover:bg-secondary/60">
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => toggleMember(m.id)}
                          className="size-4 flex-none accent-primary"
                        />
                        <span className="min-w-0 flex-1 truncate">{label}</span>
                        <span className={`flex-none capitalize ${muted}`}>
                          {m.role}
                        </span>
                      </label>
                    </li>
                  );
                })}
              </ul>
            )}
          </fieldset>
        )}

        {error && (
          <p role="alert" className={`m-0 ${errorText}`}>
            {error}
          </p>
        )}
      </div>
    </Modal>
  );
}

function ConnectedReposCard({
  repos,
  members,
  membersError,
}: {
  repos: readonly GithubRepoView[];
  members: readonly Member[];
  membersError: boolean;
}) {
  const deleteRepo = useDeleteGithubRepo();
  const [modal, setModal] = useState<
    { kind: "add" } | { kind: "edit"; repo: GithubRepoView } | null
  >(null);
  const [removing, setRemoving] = useState<GithubRepoView | null>(null);

  const memberName = (id: string) => {
    const m = members.find((x) => x.id === id);
    return m?.name || m?.email || id;
  };

  return (
    <SettingsCard
      id="oa-github-repos-h"
      title="Connected repositories"
      subtitle="Repositories that send pull request and release events to the bus, and that allowed apps can read."
      action={
        <WriteLock>
          <Button
            variant="outline"
            size="sm"
            className="flex-none text-[length:var(--oa-text-sm)]"
            onClick={() => setModal({ kind: "add" })}
          >
            Add repository
          </Button>
        </WriteLock>
      }
    >
      {repos.length === 0 ? (
        <div className="grid gap-[var(--oa-space-1)]">
          <p className="m-0 text-[length:var(--oa-text-sm)]">
            No repositories connected yet.
          </p>
          <p className={`m-0 ${muted}`}>
            Add a repository after installing your GitHub App on it. Public
            repositories are readable by all active team members; private
            repositories require selecting allowed members.
          </p>
        </div>
      ) : (
        <ul className="m-0 grid list-none p-0">
          {repos.map((r) => {
            const accessSummary =
              r.visibility === "public"
                ? "All active team members"
                : r.allowedUserIds.length === 0
                  ? "No members allowed yet"
                  : r.allowedUserIds.length === 1
                    ? `1 member allowed (${memberName(r.allowedUserIds[0] ?? "")})`
                    : `${r.allowedUserIds.length} members allowed`;
            return (
              <li
                key={r.repo}
                className="flex min-w-0 flex-wrap items-start justify-between gap-[var(--oa-space-3)] border-0 border-t border-border py-[var(--oa-space-3)] first:border-t-0 first:pt-0 last:pb-0"
              >
                <div className="grid min-w-0 flex-1 gap-[4px]">
                  <div className="flex min-w-0 flex-wrap items-center gap-[var(--oa-space-2)]">
                    <a
                      href={`https://github.com/${r.repo}`}
                      target="_blank"
                      rel="noreferrer"
                      className="font-medium text-[length:var(--oa-text-sm)] text-foreground [overflow-wrap:anywhere] hover:underline"
                    >
                      {r.repo}
                    </a>
                    <Pill tone="plain">
                      {r.visibility === "private" ? "Private" : "Public"}
                    </Pill>
                    {r.suspendedAt ? (
                      <Pill tone="warn">Suspended</Pill>
                    ) : (
                      <Pill tone="ok">Active</Pill>
                    )}
                  </div>
                  <div
                    className={`flex flex-wrap items-center gap-x-[var(--oa-space-2)] gap-y-[2px] ${muted}`}
                  >
                    <span>
                      {r.installationId != null
                        ? `Installation #${r.installationId}`
                        : "No installation ID yet"}
                    </span>
                    <span aria-hidden="true">{"\u00b7"}</span>
                    <span
                      className={
                        r.visibility === "private" &&
                        r.allowedUserIds.length === 0
                          ? "text-[var(--oa-warning)]"
                          : undefined
                      }
                    >
                      {accessSummary}
                    </span>
                  </div>
                  {r.insiderLogins.length > 0 && (
                    <div className="flex flex-wrap items-center gap-[var(--oa-space-1)] pt-[2px]">
                      <span className={muted}>Wakes agents:</span>
                      {r.insiderLogins.map((login) => (
                        <DomainChip key={login} name={login} />
                      ))}
                    </div>
                  )}
                </div>
                <div className="flex flex-none items-center gap-[var(--oa-space-1)] max-[600px]:basis-full max-[600px]:justify-end">
                  <WriteLock>
                    <Button
                      variant="outline"
                      size="sm"
                      aria-label={`Manage ${r.repo}`}
                      onClick={() => setModal({ kind: "edit", repo: r })}
                    >
                      Manage
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      aria-label={`Remove ${r.repo}`}
                      disabled={
                        deleteRepo.isPending && deleteRepo.variables === r.repo
                      }
                      onClick={() => setRemoving(r)}
                    >
                      Remove
                    </Button>
                  </WriteLock>
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {modal && (
        <RepoModal
          mode={modal}
          members={members}
          membersError={membersError}
          onClose={() => setModal(null)}
        />
      )}

      <ConfirmDialog
        open={removing !== null}
        onClose={() => setRemoving(null)}
        title={removing ? `Remove "${removing.repo}"?` : "Remove repository?"}
        body={
          <p className="m-0">
            Stops GitHub events and shared reads for this repository and clears
            its active pull request and release follows.
          </p>
        }
        confirm="Remove"
        pending="Removing…"
        busy={deleteRepo.isPending}
        danger
        onConfirm={() => {
          if (!removing) return;
          const target = removing.repo;
          void deleteRepo.mutateAsync(target).then(
            () => {
              setRemoving(null);
              toast({ title: `Removed ${target}` });
            },
            () => {},
          );
        }}
      />
    </SettingsCard>
  );
}

/** Settings > Integrations (self-hosted owner/admin). */
export function Integrations({
  search = {},
  embedded = false,
}: {
  search?: IntegrationsSearch;
  /** #6175: embedded inline inside Settings > Workspace AI (#integrations). */
  embedded?: boolean;
}) {
  useDocumentTitle(embedded ? null : "Integrations");
  const state = useMe();
  const navigate = useNavigate();
  const hosted = state.status === "authed" && Boolean(state.me.instance.hosted);
  const canLoad = state.status === "authed" && !hosted;

  const appQuery = useGithubApp(canLoad);
  const reposQuery = useGithubRepos(canLoad);
  const membersQuery = useMembers("active", canLoad);

  const [dismissedBanner, setDismissedBanner] = useState(false);

  const connectedBanner = !dismissedBanner && search.github === "connected";
  const callbackErrorKey = !dismissedBanner ? search.github_error : undefined;
  const callbackErrorText = callbackErrorKey
    ? (CALLBACK_ERRORS.get(callbackErrorKey) ?? GENERIC_CALLBACK_ERROR)
    : null;

  const dismissBanner = () => {
    setDismissedBanner(true);
    void navigate({
      to: (embedded
        ? "/settings/workspace-ai"
        : "/settings/integrations") as string,
      search: {} as never,
      hash: embedded ? "integrations" : undefined,
      replace: true,
    });
  };

  if (hosted) {
    return (
      <div className={STACK}>
        <SettingsCard id="oa-github-hosted-h" title="GitHub">
          <p className="m-0 text-[length:var(--oa-text-sm)]">
            GitHub integration is available on self-hosted instances. Hosted
            workspaces don&apos;t store customer GitHub App secrets.
          </p>
        </SettingsCard>
      </div>
    );
  }

  const appSlugFromQuery = safeSlug(search.slug);
  const appIdFromQuery = safeAppId(search.app_id);

  return (
    <div className={STACK}>
      <ReadOnlyNote />
      {!embedded && (
        <p className="m-0 text-[length:var(--oa-text-sm)] text-muted-foreground">
          Connect a read-only GitHub App so agents can follow pull requests and
          releases on the bus and read connected repositories when members allow
          them.
        </p>
      )}

      {connectedBanner && (
        <Notice
          tone="success"
          title="GitHub App created"
          onDismiss={dismissBanner}
        >
          Open Artifacts recorded
          {appSlugFromQuery ? ` ${appSlugFromQuery}` : " your GitHub App"}
          {appIdFromQuery ? ` (App ID ${appIdFromQuery})` : ""} and discarded
          GitHub&apos;s generated private key and webhook secret right away,
          without storing or logging them. Finish the owner-only server secrets
          steps below, then click Verify permissions.
        </Notice>
      )}

      {callbackErrorText && (
        <Notice
          tone="danger"
          title="GitHub setup didn't finish"
          onDismiss={dismissBanner}
        >
          {callbackErrorText}
        </Notice>
      )}

      {appQuery.isError ? (
        <LoadError
          title="Couldn't load GitHub App settings"
          error={appQuery.error}
          onRetry={() => void appQuery.refetch()}
        />
      ) : appQuery.data ? (
        <GithubAppCard app={appQuery.data} justConnected={connectedBanner} />
      ) : null}

      {reposQuery.isError ? (
        <LoadError
          title="Couldn't load connected repositories"
          error={reposQuery.error}
          onRetry={() => void reposQuery.refetch()}
        />
      ) : reposQuery.data ? (
        <ConnectedReposCard
          repos={reposQuery.data}
          members={membersQuery.data ?? []}
          membersError={membersQuery.isError}
        />
      ) : null}
    </div>
  );
}
