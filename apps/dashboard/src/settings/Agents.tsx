import {
  isMemoryResource,
  type OAuthClient,
  R,
  SCOPED_PATS_FLAG,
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
import { useEffect, useRef, useState } from "react";
import { ApiClientError, api } from "../api/client";
import {
  qk,
  useBusAgents,
  useOAuthClients,
  useRevokeOAuthClient,
  useRevokeToken,
  useToggleTokenGithubReads,
  useTokens,
} from "../api/queries";
import { useFlag } from "../api/useFlag";
import { useFrozen } from "../auth/permissions";
import { useMe } from "../auth/useMe";
import { Modal } from "../layout/Modal";
import { toast } from "../layout/toast";
import { useDocumentTitle } from "../layout/useDocumentTitle";
import { AppLink } from "../library/AppLink";
import { relativeTime } from "../library/time";
import { AgentRequests } from "./AgentRequests";
import {
  AgentRow,
  gatewayDisplayName,
  grantProduct,
  isGatewayGrant,
} from "./AgentRow";
import {
  AgentSetupCard,
  useCanSetUpAgent,
  useRevokeOnly,
} from "./AgentSetupCard";
import { BrowserClipCard } from "./BrowserClipCard";
import { ConfirmDialog } from "./ConfirmDialog";
import { EmailCaptureCard } from "./EmailCaptureCard";
import { GoogleWorkspaceRow } from "./GoogleWorkspaceRow";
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

function hostOfUrl(raw: string | undefined): string {
  if (!raw) return "";
  try {
    return new URL(raw).host;
  } catch {
    return "";
  }
}

function OAuthClients() {
  const state = useMe();
  const hosted = state.status === "authed" && Boolean(state.me.instance.hosted);
  const workspaceName =
    state.status === "authed" ? state.me.instance.name : "this workspace";
  const workspaceHost =
    state.status === "authed"
      ? hostOfUrl(state.me.instance.appUrl) || window.location.host
      : "";
  const q = useOAuthClients();
  const revoke = useRevokeOAuthClient();
  const confirmLast = useConfirmLastRevoke();
  // Capped (guest, restricted): renaming answers 404, so no label controls.
  const revokeOnly = useRevokeOnly();
  const bus = useBusAgents(!revokeOnly);
  const [scopeFilter, setScopeFilter] = useState<"all" | "main" | "memory">(
    "all",
  );
  const [target, setTarget] = useState<OAuthClient | null>(null);
  const [revokeError, setRevokeError] = useState<string | null>(null);
  useEffect(() => {
    if (!target || isGatewayGrant(target)) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      setTarget(null);
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [target]);
  const allGrants = q.data ?? [];
  if (
    revokeOnly &&
    !q.isError &&
    !revokeError &&
    !revoke.isPending &&
    !allGrants.length
  )
    return null;
  const mainCount = allGrants.filter(
    (g) => !isMemoryResource(g.resource),
  ).length;
  const memoryCount = allGrants.length - mainCount;
  const shownGrants =
    revokeOnly || scopeFilter === "all"
      ? allGrants
      : allGrants.filter((g) =>
          scopeFilter === "memory"
            ? isMemoryResource(g.resource)
            : !isMemoryResource(g.resource),
        );
  const liveByProduct = (product: string) =>
    (bus.data?.agents ?? [])
      .filter((a) => a.state === "live" && a.product === product)
      .sort(
        (x, y) =>
          (Date.parse(y.startedAt ?? y.updatedAt) || 0) -
          (Date.parse(x.startedAt ?? x.updatedAt) || 0),
      );
  const runRevoke = (grant: OAuthClient) => {
    setRevokeError(null);
    const pending = revoke
      .mutateAsync({ grantId: grant.grantId, source: grant.source })
      .catch((e) => {
        setRevokeError(
          e instanceof ApiClientError
            ? e.message
            : "Couldn't revoke the app. Try again.",
        );
        throw e;
      });
    confirmLast(pending);
  };
  const gatewayTarget = target && isGatewayGrant(target) ? target : null;
  const directTarget = target && !isGatewayGrant(target) ? target : null;
  return (
    <SettingsCard
      id="oa-oauth-h"
      title="Connected apps"
      subtitle={
        revokeOnly
          ? AGENTS_LINE
          : "Apps you approved can act as you. Main and memory sign-ins are separate grants."
      }
    >
      {!revokeOnly && allGrants.length > 0 && (
        <fieldset
          className="oa-mem-seg m-0 w-fit"
          aria-label="Filter connections by endpoint"
          data-conn-filter-group=""
        >
          {(
            [
              ["all", `All (${allGrants.length})`],
              ["main", `Main (${mainCount})`],
              ["memory", `Memory (${memoryCount})`],
            ] as const
          ).map(([val, lbl]) => (
            <button
              key={val}
              type="button"
              className={scopeFilter === val ? "active" : undefined}
              aria-pressed={scopeFilter === val}
              data-conn-filter={val}
              onClick={() => setScopeFilter(val)}
            >
              {lbl}
            </button>
          ))}
        </fieldset>
      )}
      {revokeError && (
        <p role="alert" className={`m-0 ${errorText}`}>
          {revokeError}
        </p>
      )}
      {q.isError ? (
        <p role="alert" className={errorText}>
          Couldn't load connected apps.
        </p>
      ) : q.data && allGrants.length === 0 ? (
        revokeOnly ? null : (
          <div className="grid gap-[var(--oa-space-1)]">
            <p className="m-0">No apps connected yet.</p>
            <p className={`m-0 ${muted}`}>
              Connect any AI agent with the MCP server above. It shows here once
              you approve it.
            </p>
          </div>
        )
      ) : (
        <>
          {directTarget && (
            <div
              className="oa-mem-confirm-banner"
              role="alert"
              data-conn-revoke-banner=""
            >
              <div>
                <b>
                  Revoke {directTarget.clientName} (
                  {isMemoryResource(directTarget.resource) ? "Memory" : "Main"}
                  )?
                </b>
                <small>
                  {isMemoryResource(directTarget.resource)
                    ? `${directTarget.clientName} will stop reading or saving your memory. Your Main workspace connection stays active.`
                    : `${directTarget.clientName} will lose workspace access. Any Memory connection stays separate.`}
                </small>
              </div>
              <div className="oa-mem-confirm-actions">
                <button
                  type="button"
                  className="oa-mem-btn"
                  disabled={revoke.isPending}
                  onClick={() => setTarget(null)}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="oa-mem-btn oa-mem-btn-danger"
                  disabled={revoke.isPending}
                  onClick={() => {
                    const grant = directTarget;
                    setTarget(null);
                    runRevoke(grant);
                  }}
                >
                  Revoke
                </button>
              </div>
            </div>
          )}
          <ul className="grid p-0">
            {shownGrants.map((c) => {
              const product = isGatewayGrant(c)
                ? undefined
                : grantProduct(c.clientName);
              return (
                <AgentRow
                  key={`${c.source ?? "oauth"}:${c.grantId}`}
                  c={c}
                  canLabel={!revokeOnly}
                  canToggleGithubReads={!revokeOnly && !hosted}
                  onRevoke={() => {
                    setRevokeError(null);
                    setTarget(c);
                  }}
                  liveAgents={
                    !revokeOnly && bus.data && product
                      ? liveByProduct(product)
                      : undefined
                  }
                />
              );
            })}
          </ul>
          {!revokeOnly && memoryCount > 0 && (
            <p className={`m-0 ${muted}`} data-memory-revoke-note="">
              Revoking a <strong>Memory</strong> grant stops that app from
              reading or saving memory without disconnecting its{" "}
              <strong>Main</strong> workspace grant.
            </p>
          )}
          {!revokeOnly && (
            <p className={`m-0 ${muted}`}>
              Talk to any of them with @ on any page.{" "}
              <AppLink
                href="/agents"
                className="text-[var(--oa-accent-fg)] hover:underline"
              >
                View all agents
              </AppLink>
            </p>
          )}
        </>
      )}
      {gatewayTarget && (
        <ConfirmDialog
          open
          onClose={() => setTarget(null)}
          title={`Revoke "${gatewayDisplayName(gatewayTarget)}" for this workspace?`}
          body={
            <>
              <p className="m-0">
                {gatewayDisplayName(gatewayTarget)} loses access to{" "}
                <strong className="font-semibold text-foreground">
                  {workspaceName}
                </strong>
                {workspaceHost && (
                  <>
                    {" "}
                    (
                    <code className="font-mono text-[12px] whitespace-nowrap">
                      {workspaceHost}
                    </code>
                    )
                  </>
                )}{" "}
                immediately.
              </p>
              <p className="m-0 text-[12.5px] leading-[1.45] text-muted-foreground">
                Other workspaces connected to this app won't be affected.
              </p>
            </>
          }
          confirm="Revoke access"
          danger
          onConfirm={() => runRevoke(gatewayTarget)}
        />
      )}
    </SettingsCard>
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

/** Settings › AI Apps & Tokens (#6106, formerly Connections): setup, connected apps, tokens. */
export function Connections() {
  useDocumentTitle("AI Apps & Tokens");
  const state = useMe();
  const mcpUrl = state.status === "authed" ? state.me.instance.mcpUrl : null;
  const canConnect = useCanSetUpAgent();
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
  return (
    <div className={STACK}>
      <ReadOnlyNote />
      <p className="m-0 text-[length:var(--oa-text-sm)] text-muted-foreground">
        {CONNECTIONS_INTRO}
      </p>
      {canConnect && <MemoryHint onSetup={showMemory} />}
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
      <OAuthClients />
      <TokensAndStreams />
      {/* A rare leftover: last, after what people come here for (Design). */}
      <GoogleWorkspaceRow />
    </div>
  );
}
