// #6175: Settings > Workspace AI (`/settings/workspace-ai`, DoR widakdCKUc6oJrxy v8).
// Owner & Admin only. Holds Workspace BYOK provider key & fallback toggle,
// per-member AI credit allowances (in credits, never dollars), self-hosted
// Workspace Integrations (#integrations), and a compact pointer to /agents.

import {
  AI_BYOK_FLAG,
  AI_MEMBER_CREDITS_FLAG,
  HOSTED_AI_FLAG,
} from "@oa/shared";
import { Button, Skeleton } from "@oa/ui/shadcn";
import { ExternalLink, Info } from "lucide-react";
import { ByokSettings } from "../ai/ByokSettings";
import { CreditAssignments } from "../ai/CreditAssignments";
import { useAiCredits } from "../api/ai";
import { useFlag } from "../api/useFlag";
import { useMe } from "../auth/useMe";
import { useCanUseBus } from "../bus/access";
import { useDocumentTitle } from "../layout/useDocumentTitle";
import { AppLink } from "../library/AppLink";
import { Integrations, type IntegrationsSearch } from "./Integrations";
import { SettingsCard, SettingsPageHead, STACK } from "./ui";

function nextResetDateLabel(periodKey: string): string {
  const m = /^(\d{4})-(\d{2})$/.exec(periodKey);
  if (!m) return "next month";
  const year = Number(m[1]);
  const monthIdx = Number(m[2]);
  const d = new Date(Date.UTC(year, monthIdx, 1));
  return d.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  });
}

function WorkspaceCreditAllowances({
  userId,
  tier,
  readOnly,
  isOwner,
}: {
  userId: string;
  tier: string | undefined;
  readOnly: boolean;
  isOwner: boolean;
}) {
  const memberCreditsOn = useFlag(AI_MEMBER_CREDITS_FLAG);
  const creditsQ = useAiCredits(true);
  const data = creditsQ.data;
  const scoped =
    memberCreditsOn &&
    (tier === "team" || tier === "business") &&
    tier === data?.planTier;
  const canAssign = scoped && !readOnly && isOwner;

  return (
    <SettingsCard
      id="oa-ws-ai-allowances"
      title="Per-member AI credit allowances"
      subtitle="Workspace credit pool and monthly allowances in credits."
      action={
        <Button asChild variant="outline" size="sm">
          <AppLink href="/settings/plan">Billing &amp; Usage</AppLink>
        </Button>
      }
    >
      {creditsQ.isPending ? (
        <Skeleton className="h-[112px] rounded-lg" aria-busy="true" />
      ) : creditsQ.isError || !data ? (
        <div className="flex flex-wrap items-center justify-between gap-2 text-[length:var(--oa-text-xs)] text-muted-foreground">
          <span>Couldn&apos;t load workspace AI credit allowances.</span>
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => void creditsQ.refetch()}
          >
            Retry
          </Button>
        </div>
      ) : canAssign ? (
        <CreditAssignments
          key={userId}
          owner={userId}
          view={data}
          reset={nextResetDateLabel(data.periodKey)}
        />
      ) : (
        <div className="oa-ai-meters">
          <div className="oa-ai-meter-box">
            <div className="oa-ai-meter-top">
              <span className="oa-ai-meter-lbl">Monthly included</span>
              <span className="oa-ai-meter-val">
                {data.includedRemainingCredits.toLocaleString("en-US")} /{" "}
                {data.includedCredits.toLocaleString("en-US")} credits
              </span>
            </div>
            <div className="oa-ai-meter-sub">
              Resets {nextResetDateLabel(data.periodKey)}
            </div>
          </div>
          <div className="oa-ai-meter-box">
            <div className="oa-ai-meter-top">
              <span className="oa-ai-meter-lbl">Prepaid credit pool</span>
              <span className="oa-ai-meter-val">
                {data.prepaidCredits.toLocaleString("en-US")} credits
              </span>
            </div>
            <div className="oa-ai-meter-sub">
              Never expires · Manage top-ups in Billing &amp; Usage
            </div>
          </div>
        </div>
      )}
    </SettingsCard>
  );
}

export function WorkspaceAiPage({
  search = {},
}: {
  search?: IntegrationsSearch;
}) {
  const state = useMe();
  const me = state.status === "authed" ? state.me : null;
  const hosted = Boolean(me?.instance.hosted);
  const byokFlagOn = useFlag(AI_BYOK_FLAG);
  const hostedAiOn = useFlag(HOSTED_AI_FLAG);
  const canUseBus = useCanUseBus();

  useDocumentTitle(hosted ? "Workspace AI" : "Integrations & AI");

  if (!me) return null;

  return (
    <div className={STACK} data-workspace-ai-page="">
      <SettingsPageHead
        title={hosted ? "Workspace AI" : "Integrations & AI"}
        subtitle={
          hosted
            ? "Configure bring-your-own API keys, model routing, and per-member credit allowances."
            : "Configure bring-your-own API keys, model routing, and source integrations."
        }
      />

      <SettingsCard
        id="oa-ws-ai-byok"
        title="Workspace API key (BYOK)"
        subtitle="Route supported workspace requests through your organization's provider key."
        action={
          !byokFlagOn ? (
            <span className="oa-sr-pill muted">Off</span>
          ) : undefined
        }
      >
        {byokFlagOn ? (
          <ByokSettings
            hosted={hosted}
            role={me.user.role}
            userId={me.user.id}
          />
        ) : (
          <div className="oa-sr-notice" data-byok-off-state="">
            <Info aria-hidden="true" />
            <div>
              Bring-your-own model provider key is not enabled on this workspace
              yet.
            </div>
          </div>
        )}
      </SettingsCard>

      {hosted && hostedAiOn && (
        <WorkspaceCreditAllowances
          userId={me.user.id}
          tier={me.instance.billing?.tier}
          readOnly={Boolean(me.instance.billing?.readOnly)}
          isOwner={me.user.role === "owner" && me.auth?.cap == null}
        />
      )}

      {!hosted && (
        <div id="integrations" className="min-w-0 scroll-mt-5">
          <Integrations search={search} embedded />
        </div>
      )}

      {canUseBus && (
        <div className="oa-sr-pointer-row" data-agents-pointer="">
          <div className="grid gap-0.5">
            <span className="text-[length:var(--oa-text-sm)] font-semibold text-foreground">
              Agent bus Roles, Projects &amp; Sessions
            </span>
            <span className="text-[length:var(--oa-text-xs)] text-muted-foreground">
              Live agent presence, bus roles, and active runs live on the
              top-level Agents page.
            </span>
          </div>
          <Button asChild variant="outline" size="sm">
            <AppLink href="/agents">
              Open /agents
              <ExternalLink className="size-3.5" aria-hidden="true" />
            </AppLink>
          </Button>
        </div>
      )}
    </div>
  );
}
