import {
  MCP_UNIFIED_MEMORY_FLAG,
  R,
  SCOPED_PATS_FLAG,
  SETTINGS_REDESIGN_FLAG,
  STREAM_NAME_RE,
  STREAMS_FLAG,
  type TokenCreated,
  TokenCreatedSchema,
  TokenCreateInputSchema,
  type TokenScope,
} from "@oa/shared";
import {
  Button,
  Input,
  Kbd,
  ToggleGroup,
  ToggleGroupItem,
} from "@oa/ui/shadcn";
import { useQueryClient } from "@tanstack/react-query";
import { useRouterState } from "@tanstack/react-router";
import { useRef, useState } from "react";
import { ApiClientError, api } from "../api/client";
import {
  qk,
  useBusAgents,
  useOAuthClients,
  useRevokeToken,
  useToggleOAuthClientEnabled,
  useToggleTokenGithubReads,
  useTokens,
} from "../api/queries";
import { useFlag } from "../api/useFlag";
import { useFrozen } from "../auth/permissions";
import { useMe } from "../auth/useMe";
import { useMachinesAccess } from "../bus/access";
import { Machines } from "../bus/Machines";
import { Modal } from "../layout/Modal";
import { toast } from "../layout/toast";
import { useDocumentTitle } from "../layout/useDocumentTitle";
import { relativeTime } from "../library/time";
import { AgentRequests } from "./AgentRequests";
import { AgentRow, type ConnectedAppRow, groupConnectedApps } from "./AgentRow";
import {
  AgentSetupCard,
  useCanSetUpAgent,
  useRevokeOnly,
} from "./AgentSetupCard";
import { BrowserClipCard } from "./BrowserClipCard";
import { ConfirmDialog } from "./ConfirmDialog";
import { EmailCaptureCard } from "./EmailCaptureCard";
import { GoogleWorkspaceRow } from "./GoogleWorkspaceRow";
import { LegacyOAuthClients } from "./LegacyOAuthClients";
import { McpSetup, MEMORY_MCP_ANCHOR, SnippetTabs } from "./McpSetup";
import { MemoryHint } from "./MemoryHint";
import { ScopedTokensCard } from "./ScopedTokens";
import { StreamsCard } from "./Streams";
import { saveTokenCommand } from "./snippets";
import { Switch } from "./spaces/Switch";
import {
  Code,
  CodeBlock,
  errorText,
  muted,
  ReadOnlyNote,
  SettingsCard,
  SettingsPageHead,
  STACK,
  WriteLock,
} from "./ui";

const when = (iso: string) => relativeTime(iso) || "Unknown";

/** Name, meta and actions on one line; at <= 600px the name takes its own
    ellipsized line and the meta and actions share the next. */
const ROWS = "grid p-0";
const ROW =
  "flex min-h-[34px] flex-wrap items-center gap-x-[var(--oa-space-3)] gap-y-[var(--oa-space-2)] border-0 border-t border-border py-[var(--oa-space-3)] first:border-t-0 first:pt-0 last:pb-0 max-[600px]:min-h-0";
const NAME =
  "min-w-0 flex-1 font-medium [overflow-wrap:anywhere] max-[600px]:basis-full max-[600px]:truncate";
const ACTION = "flex-none text-[length:var(--oa-text-sm)] max-[600px]:ml-auto";

function Confirm({
  title,
  action,
  onClose,
  onConfirm,
}: {
  title: string;
  action: string;
  onClose: () => void;
  onConfirm: () => void;
}) {
  return (
    <ConfirmDialog
      open
      onClose={onClose}
      title={title}
      body={<p>Anything using it stops working immediately.</p>}
      confirm={action}
      danger
      onConfirm={onConfirm}
    />
  );
}

/**
 * After a revoke: the last row of a revoke-only caller takes the page away, so
 * nothing would show it worked. Failures toast in the mutation.
 */
function useConfirmLastRevoke() {
  const qc = useQueryClient();
  const revokeOnly = useRevokeOnly();
  const none = (key: readonly unknown[]) =>
    qc.getQueryData<unknown[]>(key)?.length === 0;
  return (revoked: Promise<unknown>) =>
    void revoked.then(
      () => {
        if (revokeOnly && none(qk.tokens) && none(qk.oauthClients))
          toast({ title: "Revoked." });
      },
      () => {},
    );
}

/** The one line under each card's title for a revoke-only caller. */
const AGENTS_LINE = "You can't connect new agents. You can revoke these.";
const TOKENS_LINE = "You can't create new tokens. You can revoke these.";
const CardLine = ({ children }: { children: string }) => (
  <p className={`m-0 ${muted}`}>{children}</p>
);

type ToggleToastState = {
  id: number;
  text: string;
  tone: "off" | "on";
  row: ConnectedAppRow;
  prevEnabled: boolean;
};

function OAuthClients() {
  const state = useMe();
  const hosted = state.status === "authed" && Boolean(state.me.instance.hosted);
  const q = useOAuthClients();
  const toggleEnabled = useToggleOAuthClientEnabled();
  const revokeOnly = useRevokeOnly();
  const frozen = useFrozen();
  const bus = useBusAgents(!revokeOnly);
  const [toggleToast, setToggleToast] = useState<ToggleToastState | null>(null);
  const [toggleError, setToggleError] = useState<string | null>(null);
  const toastSeq = useRef(0);

  const allGrants = q.data ?? [];
  const apps = groupConnectedApps(allGrants);
  if (
    revokeOnly &&
    !q.isError &&
    !toggleError &&
    !toggleEnabled.isPending &&
    apps.length === 0
  )
    return null;

  const liveByProduct = (product: string) =>
    (bus.data?.agents ?? [])
      .filter((a) => a.state === "live" && a.product === product)
      .sort(
        (x, y) =>
          (Date.parse(y.startedAt ?? y.updatedAt) || 0) -
          (Date.parse(x.startedAt ?? x.updatedAt) || 0),
      );

  const runToggle = (
    row: ConnectedAppRow,
    nextEnabled: boolean,
    opts?: { showToast?: boolean },
  ) => {
    setToggleError(null);
    const seq = ++toastSeq.current;
    if (opts?.showToast !== false) {
      setToggleToast({
        id: seq,
        text: nextEnabled
          ? `${row.shortName} connected (artifacts + memory).`
          : `${row.shortName} disconnected (artifacts + memory).`,
        tone: nextEnabled ? "on" : "off",
        row,
        prevEnabled: !nextEnabled,
      });
    } else {
      setToggleToast(null);
    }
    toggleEnabled.mutate(
      {
        appKey: row.id,
        canonicalApp: row.canonicalApp,
        grants: row.grants.map((g) => ({
          grantId: g.grantId,
          source: g.source,
        })),
        enabled: nextEnabled,
      },
      {
        onError: (e) => {
          setToggleToast((cur) => (cur?.id === seq ? null : cur));
          setToggleError(
            e instanceof ApiClientError
              ? e.message
              : `Couldn't ${nextEnabled ? "connect" : "disconnect"} ${row.shortName}. Try again.`,
          );
        },
      },
    );
  };

  const handleUndo = () => {
    if (!toggleToast) return;
    const { row, prevEnabled } = toggleToast;
    runToggle(row, prevEnabled, { showToast: false });
  };

  return (
    <div className="min-w-0 max-[600px]:-mx-px">
      <SettingsCard
        id="oa-oauth-h"
        title="Connected apps"
        subtitle={
          revokeOnly
            ? AGENTS_LINE
            : "Apps you approved can act as you in this workspace."
        }
      >
        {toggleToast && (
          <div
            role="status"
            aria-live="polite"
            data-app-toggle-toast=""
            className="flex items-center justify-between gap-[10px] rounded-[var(--oa-radius-md)] border border-[var(--oa-border)] bg-[var(--oa-surface-2)] px-3 py-2 text-[12.5px] text-foreground"
          >
            <div className="flex min-w-0 items-center gap-2">
              <span
                aria-hidden="true"
                className={`size-[7px] flex-none rounded-full ${
                  toggleToast.tone === "on"
                    ? "bg-[var(--oa-success-fg)]"
                    : "bg-muted-foreground"
                }`}
              />
              <span>{toggleToast.text}</span>
            </div>
            {!revokeOnly && !frozen && (
              <button
                type="button"
                className="cursor-pointer rounded-[4px] border-0 bg-transparent px-[6px] py-[2px] text-[12px] font-medium whitespace-nowrap text-[var(--oa-accent-fg)] hover:bg-[var(--oa-accent-soft)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                onClick={handleUndo}
              >
                Undo
              </button>
            )}
          </div>
        )}
        {toggleError && (
          <p role="alert" className={`m-0 ${errorText}`}>
            {toggleError}
          </p>
        )}
        {q.isError ? (
          <p role="alert" className={errorText}>
            Couldn't load connected apps.
          </p>
        ) : q.data && apps.length === 0 ? (
          revokeOnly ? null : (
            <div className="grid gap-[var(--oa-space-1)]">
              <p className="m-0">No apps connected yet.</p>
              <p className={`m-0 ${muted}`}>
                Connect any AI agent with the MCP server above. It shows here
                once you approve it.
              </p>
            </div>
          )
        ) : (
          <>
            <ul className="m-0 grid min-w-0 list-none p-0">
              {apps.map((row) => (
                <AgentRow
                  key={row.id}
                  row={row}
                  canToggleGithubReads={!revokeOnly && !hosted}
                  revokeOnly={revokeOnly}
                  togglePending={toggleEnabled.isPending}
                  onToggleEnabled={(next) => runToggle(row, next)}
                  liveAgents={
                    !revokeOnly && bus.data && row.product
                      ? liveByProduct(row.product)
                      : undefined
                  }
                />
              ))}
            </ul>
            {!revokeOnly && (
              <p className="m-0 border-t border-[var(--oa-divider)] pt-[var(--oa-space-3)] text-[length:var(--oa-text-xs)] leading-[1.45] text-muted-foreground">
                Each switch controls both artifacts and memory access for that
                app.
              </p>
            )}
          </>
        )}
      </SettingsCard>
    </div>
  );
}

/** Live check of the stream name field, with the same pattern the server uses. */
function streamNameCheck(
  raw: string,
): { ok: true } | { ok: false; msg: string } {
  const t = raw.trim();
  if (!t)
    return { ok: false, msg: "Enter a stream name (e.g. ci-build-logs)." };
  if (!STREAM_NAME_RE.test(t))
    return {
      ok: false,
      msg: "Use 1 to 64 lowercase letters, digits, dots, hyphens, or underscores.",
    };
  return { ok: true };
}

/** The copied command: the key is never in it (the CLI reads OA_STREAM_KEY). */
const streamRunCommand = (name: string) =>
  `oa-bus stream ${name} --run "npm test -- --json"`;

/** The token lives only in this component's state; closing clears it. */
function CreateDialog({
  onClose,
  streamName: initialStream,
}: {
  onClose: () => void;
  /** Opens on "Stream write-only" with this name filled in ("" for none): the streams card. */
  streamName?: string;
}) {
  const state = useMe();
  const mcpUrl = state.status === "authed" ? state.me.instance.mcpUrl : null;
  const readonlyTokensOn = useFlag("auth.readonly_tokens");
  const streamsOn = useFlag(STREAMS_FLAG);
  const qc = useQueryClient();
  const [label, setLabel] = useState("");
  const [scope, setScope] = useState<TokenScope>(
    streamsOn && initialStream !== undefined ? "stream" : "full",
  );
  const [streamName, setStreamName] = useState(initialStream ?? "");
  const stream = streamsOn && scope === "stream";
  const streamCheck = streamNameCheck(streamName);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<TokenCreated | null>(null);
  const submit = async () => {
    if (busy) return;
    if (stream && !streamCheck.ok) return;
    const parsed = TokenCreateInputSchema.safeParse(
      stream
        ? { label, scope: "stream", streamName: streamName.trim() }
        : readonlyTokensOn
          ? { label, scope: scope === "stream" ? "full" : scope }
          : { label },
    );
    if (!parsed.success) return setError("Enter a label (1–80 characters).");
    setError(null);
    setBusy(true);
    try {
      // Not a react-query mutation: its result would sit in the mutation cache.
      setCreated(
        await api.send("POST", R.tokens, parsed.data, TokenCreatedSchema),
      );
      void qc.invalidateQueries({ queryKey: qk.tokens });
    } catch (e) {
      setError(
        e instanceof ApiClientError ? e.message : "Couldn't create the token.",
      );
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal
      // Mid-request it stays open; with the token on screen, Esc and the X
      // close it like Done (the parent unmounts this, dropping the token).
      onClose={() => !busy && onClose()}
      wide
      stickyFooter
      blockOutside={!!created}
      title={
        created
          ? created.scope === "stream"
            ? "Stream key created"
            : "Token created"
          : "Create token"
      }
      description={
        created ? (
          created.scope === "stream" ? (
            <>
              Write-only access scoped strictly to stream{" "}
              <code>{created.streamName}</code>.
            </>
          ) : undefined
        ) : streamsOn ? (
          "Give this key a label and choose the narrowest access scope it needs."
        ) : (
          "Tokens act as you. Give it a label so you can recognize it."
        )
      }
      footer={
        created ? (
          <Button onClick={onClose}>Done</Button>
        ) : (
          <>
            <Button variant="outline" disabled={busy} onClick={onClose}>
              Cancel
            </Button>
            <Button
              disabled={busy || (stream && !streamCheck.ok)}
              onClick={() => void submit()}
            >
              {busy ? "Creating…" : "Create"}
            </Button>
          </>
        )
      }
    >
      {created?.scope === "stream" && created.streamName ? (
        <div className="grid gap-[var(--oa-space-3)]">
          <p
            role="alert"
            className="m-0 rounded-lg bg-[var(--oa-warning-soft)] px-3 py-[10px] text-[length:var(--oa-text-sm)] text-[var(--oa-warning)]"
          >
            <strong>You will not see this key again.</strong> Store it securely;
            it cannot read artifacts, comments, or settings.
          </p>
          <CodeBlock copy={created.token} label="Copy key">
            <code className="oa-token block min-w-0 flex-1 p-[var(--oa-space-3)] font-mono text-[length:var(--oa-text-xs)] break-all">
              {created.token}
            </code>
          </CodeBlock>
          <div className="grid gap-[var(--oa-space-1)]">
            <span className="text-[length:var(--oa-text-xs)] font-semibold text-muted-foreground">
              Start streaming from your terminal
            </span>
            <Code
              code={streamRunCommand(created.streamName)}
              label="Copy command"
              wrap
            />
            <p className={`m-0 ${muted}`}>
              Set the key in <code>OA_STREAM_KEY</code> first; the command never
              takes it as an argument. Artifacts declaring{" "}
              <code>
                capabilities: {"{"} streams: ["{created.streamName}"] {"}"}
              </code>{" "}
              receive live frames automatically.
            </p>
          </div>
        </div>
      ) : created ? (
        <div className="grid gap-[var(--oa-space-3)]">
          <p role="alert">You won't see this again.</p>
          <CodeBlock copy={created.token} label="Copy token">
            <code className="oa-token block min-w-0 flex-1 p-[var(--oa-space-3)] font-mono text-[length:var(--oa-text-xs)] break-all">
              {created.token}
            </code>
          </CodeBlock>
          {mcpUrl && (
            <>
              <p className={muted}>
                Save this token to a file so your agent can use it without it
                ever appearing in chat. Copy the token above, run this line in a
                terminal, and paste the token when asked. The input stays
                hidden. In Claude Code, type <Kbd>!</Kbd> and a space, then
                paste the line.
              </p>
              <Code code={saveTokenCommand()} label="Copy save command" />
              <p className={muted}>
                Then set up your client below. Never paste the token into chat
                or into a config file.
              </p>
              <SnippetTabs mcpUrl={mcpUrl} variant="token" />
            </>
          )}
        </div>
      ) : (
        <form
          className="grid gap-[var(--oa-space-3)]"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <Input
            aria-label="Label"
            autoComplete="off"
            placeholder={
              streamsOn ? "e.g. MacBook Pro · ci-build-logs" : undefined
            }
            value={label}
            onChange={(e) => setLabel(e.target.value)}
          />
          {(readonlyTokensOn || streamsOn) && (
            <div className="grid gap-[var(--oa-space-1)]">
              <span className="text-[length:var(--oa-text-xs)] font-medium text-muted-foreground">
                Access
              </span>
              <ToggleGroup
                type="single"
                variant="outline"
                size="sm"
                aria-label="Token access"
                value={scope}
                onValueChange={(v) => v && setScope(v as TokenScope)}
              >
                <ToggleGroupItem
                  value="full"
                  className="h-[30px] px-[var(--oa-space-3)] text-[length:var(--oa-text-sm)]"
                >
                  Full access
                </ToggleGroupItem>
                {readonlyTokensOn && (
                  <ToggleGroupItem
                    value="read"
                    className="h-[30px] px-[var(--oa-space-3)] text-[length:var(--oa-text-sm)]"
                  >
                    Read only
                  </ToggleGroupItem>
                )}
                {streamsOn && (
                  <ToggleGroupItem
                    value="stream"
                    className="h-[30px] px-[var(--oa-space-3)] text-[length:var(--oa-text-sm)]"
                  >
                    Stream write-only
                  </ToggleGroupItem>
                )}
              </ToggleGroup>
              <p className={muted}>
                {stream
                  ? "Write-only push access to one named telemetry stream. Cannot read or write artifacts, comments, memory, or settings."
                  : scope === "read"
                    ? "Can only read artifacts, versions, comments, and live data. Cannot publish, edit, share, or delete."
                    : "Can read, publish, comment, share, and delete artifacts as you."}
              </p>
            </div>
          )}
          {stream && (
            <div className="grid gap-[var(--oa-space-1)]">
              <label
                htmlFor="oa-stream-name"
                className="text-[length:var(--oa-text-xs)] font-semibold text-muted-foreground"
              >
                Stream name
              </label>
              <Input
                id="oa-stream-name"
                autoComplete="off"
                spellCheck={false}
                placeholder="ci-build-logs"
                value={streamName}
                aria-invalid={!streamCheck.ok}
                aria-describedby="oa-stream-name-help"
                onChange={(e) => setStreamName(e.target.value)}
              />
              <span
                id="oa-stream-name-help"
                role={streamCheck.ok ? undefined : "alert"}
                className={
                  streamCheck.ok
                    ? muted
                    : "text-[length:var(--oa-text-xs)] font-medium text-[var(--oa-danger)]"
                }
              >
                {streamCheck.ok ? (
                  <>
                    Matches{" "}
                    <code>
                      capabilities: {"{"} streams: ["{streamName.trim()}"] {"}"}
                    </code>{" "}
                    in your artifact.
                  </>
                ) : (
                  streamCheck.msg
                )}
              </span>
            </div>
          )}
          {error && (
            <p role="alert" className={errorText}>
              {error}
            </p>
          )}
        </form>
      )}
    </Modal>
  );
}

function Tokens({ onCreate }: { onCreate: () => void }) {
  const state = useMe();
  const hosted = state.status === "authed" && Boolean(state.me.instance.hosted);
  const frozen = useFrozen();
  const q = useTokens();
  const revoke = useRevokeToken();
  const githubReads = useToggleTokenGithubReads();
  const confirmLast = useConfirmLastRevoke();
  const [target, setTarget] = useState<{ id: string; label: string } | null>(
    null,
  );
  const revokeOnly = useRevokeOnly();
  const canToggleGithubReads = !revokeOnly && !hosted;
  if (revokeOnly && !q.isError && !q.data?.length) return null;
  return (
    <SettingsCard
      id="oa-pat-h"
      title="Personal access tokens"
      action={
        !revokeOnly && (
          <WriteLock>
            <Button
              variant="outline"
              size="sm"
              className="text-[length:var(--oa-text-sm)]"
              onClick={onCreate}
            >
              Create token
            </Button>
          </WriteLock>
        )
      }
    >
      {revokeOnly && <CardLine>{TOKENS_LINE}</CardLine>}
      {q.isError ? (
        <p role="alert" className={errorText}>
          Couldn't load tokens.
        </p>
      ) : q.data?.length === 0 ? (
        <p className={muted}>
          No tokens. Create one for a script or an agent that can't use OAuth.
        </p>
      ) : (
        <ul className={ROWS}>
          {q.data?.map((t) => (
            <li key={t.id} className={ROW}>
              <b className={NAME}>{t.label}</b>
              {t.scope === "read" && (
                <span className="rounded-full border border-border px-2 py-0.5 text-[length:var(--oa-text-xs)] text-muted-foreground">
                  Read only
                </span>
              )}
              {t.scope === "stream" && (
                <>
                  <span className="rounded-full bg-[var(--oa-accent-soft)] px-2 py-0.5 text-[length:var(--oa-text-xs)] font-semibold text-[var(--oa-accent-fg)]">
                    Stream: {t.streamName}
                  </span>
                  <span className="rounded-full border border-border px-2 py-0.5 text-[length:var(--oa-text-xs)] text-muted-foreground">
                    Write-only
                  </span>
                </>
              )}
              <span className={muted}>Created {when(t.createdAt)}</span>
              <span className={muted}>
                Last used {t.lastUsedAt ? when(t.lastUsedAt) : "Never"}
              </span>
              {/* Never locked: a capped caller may revoke (CAPPED_ALLOWED). */}
              <Button
                className={ACTION}
                variant="ghost"
                size="sm"
                aria-label={`Revoke ${t.label}`}
                disabled={revoke.isPending && revoke.variables === t.id}
                onClick={() => setTarget(t)}
              >
                Revoke
              </Button>
              {canToggleGithubReads &&
                t.scope !== "read" &&
                t.scope !== "stream" && (
                  <div className="grid basis-full gap-[2px]">
                    <div className="flex flex-wrap items-center gap-[var(--oa-space-2)]">
                      <Switch
                        id={`${t.id}-gh-reads`}
                        label={`GitHub repo reads for ${t.label}`}
                        describedBy={`${t.id}-gh-reads-help`}
                        checked={Boolean(t.githubReads)}
                        disabled={
                          frozen ||
                          (githubReads.isPending &&
                            githubReads.variables?.id === t.id)
                        }
                        onChange={(next) =>
                          githubReads.mutate({ id: t.id, githubReads: next })
                        }
                      />
                      <label
                        htmlFor={`${t.id}-gh-reads`}
                        className="cursor-pointer text-[length:var(--oa-text-xs)] font-medium whitespace-nowrap text-foreground select-none"
                      >
                        GitHub repo reads
                      </label>
                    </div>
                    <span id={`${t.id}-gh-reads-help`} className={muted}>
                      Lets this token read pull requests, checks, files and
                      diffs in the connected GitHub repositories you can read.
                    </span>
                  </div>
                )}
            </li>
          ))}
        </ul>
      )}
      {target && (
        <Confirm
          title={`Revoke "${target.label}"?`}
          action="Revoke"
          onClose={() => setTarget(null)}
          onConfirm={() => confirmLast(revoke.mutateAsync(target.id))}
        />
      )}
    </SettingsCard>
  );
}

/** The tokens card and the streams card (#3998, #6107). When SCOPED_PATS_FLAG is on,
 * live stream keys and inline health live inside ScopedTokensCard with no standalone StreamsCard. */
function TokensAndStreams() {
  const scopedPatsOn = useFlag(SCOPED_PATS_FLAG);
  const [creating, setCreating] = useState(false);
  // A stream's "New key" opens the dialog on that stream's name (legacy mode).
  const [newStream, setNewStream] = useState<string | undefined>();
  const open = (streamName?: string) => {
    setNewStream(streamName);
    setCreating(true);
  };
  if (scopedPatsOn) {
    return <ScopedTokensCard />;
  }
  return (
    <>
      <Tokens onCreate={() => open()} />
      <StreamsCard onCreate={open} />
      {creating && (
        <CreateDialog
          streamName={newStream}
          onClose={() => setCreating(false)}
        />
      )}
    </>
  );
}

export const CONNECTIONS_INTRO =
  "Connect an agent, and see the apps and tokens that act as you. Revoke any you don't recognize.";

export const CONNECTIONS_INTRO_UNIFIED =
  "Connect an agent, and manage which apps can act as you in this workspace.";

/** Settings › AI Apps & Tokens (#6106, formerly Connections; AI Apps & Access under #6175): setup, connected apps, machines, tokens. */
export function Connections() {
  const redesign = useFlag(SETTINGS_REDESIGN_FLAG);
  useDocumentTitle(redesign ? "AI Apps & Access" : "AI Apps & Tokens");
  const state = useMe();
  const mcpUrl = state.status === "authed" ? state.me.instance.mcpUrl : null;
  const canConnect = useCanSetUpAgent();
  const unifiedMemory = useFlag(MCP_UNIFIED_MEMORY_FLAG);
  const machines = useMachinesAccess();
  const fromMemory = useRouterState({
    select: (state) => state.location.hash === MEMORY_MCP_ANCHOR,
  });
  const memoryToggle = useRef<HTMLButtonElement>(null);
  function showMemory() {
    const toggle = memoryToggle.current;
    if (!toggle) return;
    if (toggle.getAttribute("aria-checked") !== "true") toggle.click();
    toggle.focus({ preventScroll: true });
    toggle.closest("section")?.scrollIntoView?.({ block: "start" });
  }
  if (redesign) {
    return (
      <div className={STACK} data-ai-apps-access-page="">
        <SettingsPageHead
          title="AI Apps & Access"
          subtitle="Control which AI apps can access your artifacts and memory, manage connected machines, and issue API tokens."
        />
        <ReadOnlyNote />
        {canConnect && !unifiedMemory && <MemoryHint onSetup={showMemory} />}
        {unifiedMemory ? <OAuthClients /> : <LegacyOAuthClients />}
        <AgentSetupCard />
        {canConnect && mcpUrl && (
          <SettingsCard id="oa-mcp-h" title="MCP server">
            <McpSetup
              mcpUrl={mcpUrl}
              mode="choose"
              startOnMemory={fromMemory}
              memoryToggleRef={memoryToggle}
            />
          </SettingsCard>
        )}
        <AgentRequests />
        {(machines === "full" || machines === "revoke") && (
          <div
            id="machines"
            tabIndex={-1}
            className="min-w-0 scroll-mt-5 focus:outline-none"
          >
            <Machines revokeOnly={machines === "revoke"} embedded />
          </div>
        )}
        <TokensAndStreams />
      </div>
    );
  }
  return (
    <div className={STACK}>
      <ReadOnlyNote />
      <p className="m-0 text-[length:var(--oa-text-sm)] text-muted-foreground">
        {unifiedMemory ? CONNECTIONS_INTRO_UNIFIED : CONNECTIONS_INTRO}
      </p>
      {canConnect && !unifiedMemory && <MemoryHint onSetup={showMemory} />}
      <AgentSetupCard />
      <AgentRequests />
      <EmailCaptureCard />
      <BrowserClipCard />
      {canConnect && mcpUrl && (
        <SettingsCard id="oa-mcp-h" title="MCP server">
          <McpSetup
            mcpUrl={mcpUrl}
            mode="choose"
            startOnMemory={fromMemory}
            memoryToggleRef={memoryToggle}
          />
        </SettingsCard>
      )}
      {unifiedMemory ? <OAuthClients /> : <LegacyOAuthClients />}
      <TokensAndStreams />
      {/* A rare leftover: last, after what people come here for (Design). */}
      <GoogleWorkspaceRow />
    </div>
  );
}
