import { isMemoryResource, type OAuthClient } from "@oa/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { ApiClientError } from "../api/client";
import {
  qk,
  useBusAgents,
  useOAuthClients,
  useRevokeOAuthClient,
} from "../api/queries";
import { useMe } from "../auth/useMe";
import { toast } from "../layout/toast";
import { AppLink } from "../library/AppLink";
import { useRevokeOnly } from "./AgentSetupCard";
import { ConfirmDialog } from "./ConfirmDialog";
import {
  gatewayDisplayName,
  grantProduct,
  isGatewayGrant,
  AgentRow as LegacyAgentRow,
} from "./LegacyAgentRow";
import { errorText, muted, SettingsCard } from "./ui";

const AGENTS_LINE = "You can't connect new agents. You can revoke these.";

function hostOfUrl(raw: string | undefined): string {
  if (!raw) return "";
  try {
    return new URL(raw).host;
  } catch {
    return "";
  }
}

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

/** Pre-#6135 Connected apps card, kept while `mcp.unified_memory` is off. */
export function LegacyOAuthClients() {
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
                <LegacyAgentRow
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
