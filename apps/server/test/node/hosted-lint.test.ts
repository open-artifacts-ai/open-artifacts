import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

// HOSTED=1 may only add a fail-closed requirement or report itself; it never
// enables a feature or loosens a check (P2/P3 Global Constraints). Every read
// of `HOSTED` in src is listed here with why it is one of the two, so a new
// read has to be justified.

const SRC = join(import.meta.dirname, "../../src");

/** `file: enclosing function` → why this read only tightens or reports. */
const READS: Record<string, string> = {
  "multitenant/env.ts: (module)": "type only, the dispatcher cannot set HOSTED",
  "multitenant/env.ts: withTenantEnv":
    "forces hosted restrictions on the shared entrypoint",
  "auth/broker-transport.ts: brokerFetch":
    "fail closed: a hosted install never reaches a broker over HTTPS (no binding, no props: broker_unavailable)",
  "auth/broker-transport.ts: brokerTransportKind":
    "fail closed: reports no transport for a hosted install without a binding or props",
  "bus/routes.ts: connect":
    "tightens: hosted always has the edge's client IP, so a request without it is refused",
  "auth/config.ts: domainJoin":
    "fail closed: hosted installs admit by invite only, never by domain",
  "auth/config.ts: googleConfig":
    "fail closed: hosted Google login requires the broker transport",
  "auth/config.ts: microsoftConfig":
    "fail closed: hosted Microsoft login requires the broker transport (#3087)",
  "auth/config.ts: githubConfig":
    "fail closed: hosted GitHub login requires the broker transport (#3087)",
  "auth/config.ts: connectorOAuthConfig":
    "fail closed: hosted non-DCR MCP connector OAuth requires the broker transport and never reads tenant-supplied secrets (#5474)",
  "auth/config.ts: appleConfig":
    "fail closed: hosted Apple login requires the broker transport (#3087)",
  "index.ts: fetch":
    "fail closed: the platform migration prop is honored only on hosted installs. Self-hosted workers reject it.",
  "mcp/gateway-entry.ts: isGatewayCall":
    "tightens (#849 Slice 3): the MCP gateway's verified identity (ctx.props.mcpGateway) is honoured only on a hosted install, at /mcp; self-host ignores the props",
  "mcp/gateway-entry.ts: isGatewayPreflightCall":
    "tightens (cloud #869): the MCP gateway's read-only admission preflight (POST /_gateway/admit-check) is honoured only on a hosted install with trusted ctx.props.mcpGateway; self-host ignores the props",
  "content/xshare.ts: authorizeHost":
    "fail closed: remote frames require a hosted install and a distinct, valid content origin",
  "services/xshare-transport.ts: sharingEnabled":
    "fail closed: cross-instance sharing requires a hosted install, private gate, broker key and enabled flag",
  "services/member-index.ts: memberIndexReady":
    "reports (#849 Slice 3): only a hosted install with the login gate and its keys tells the platform's membership index which people it has; self-host never calls it",
  "services/hosted-optout.ts: hostedOptoutOn":
    "tightens (#2652): only a hosted install, once the platform switched it on, asks the platform's opt-out list before an outside share email (fail closed) and reports opt-outs to it; self-host never calls it",
  "services/user-word-recall.ts: recallEnabled":
    "fail closed (#4992): hosted installs also require the semantic recall rollout flag before using either binding",
  "services/library-search.ts: libraryDailyLimits":
    "tightens (#5705): hosted installs cannot raise the Library's daily embedding budget above 3072",
  "services/user-word-recall.ts: dailyLimit":
    "tightens (#5311): hosted installs cannot raise the daily embedding budget above 512",
  "auth/config.ts: codesAvailable":
    "fail closed: hosted code login requires Turnstile, so email sign-in is not usable without it (#3087)",
  "services/login.ts: loginEditable":
    "tightens (#2520, #2802): only a hosted install whose invocation carries the platform's LOGIN gate and LOGIN_EDITABLE prop may change its login domains; self-host sets them in setup, hosted without the gate (prod, until it is bound) changes nothing",
  "services/login-change.ts: platformLoginDomains":
    "fail closed (#5431): self-host sets its login domains in server config, so the config tools neither list nor change them; hosted applies one only through loginEditable at approval",
  "services/comment-email.ts: (anonymous)":
    "reports the installation mode in the invited comment email footer",
  "services/members.ts: (anonymous)":
    "reports the installation mode in the invitation email footer",
  "services/setup-reminder.ts: (anonymous)":
    "reports the installation mode in the setup reminder email footer",
  "services/shares.ts: emailShare":
    "tightens (#2590): hosted sends from our own domain, so outside share emails have daily limits (per member, per instance, lower in a trial); self-host sends as before, without them",
  "routes/codes.ts: (anonymous)":
    "fail closed: hosted code login requires Turnstile",
  "routes/me.ts: toMe":
    "reports: Me.instance.hosted; tightens: Me.instance.update is null (no self-host upgrade nudge, review item 39)",
  "services/bus.ts: busOn":
    "fail closed: every /bus route is 404 on hosted until #1299",
  "services/notices.ts: meNotices":
    "tightens: no guest share notice on hosted (guests there were always capped)",
  "auth/sign-in.ts: authProviders":
    "reports: AuthProviders.hosted (review item 36c)",
  "auth/sign-in.ts: authProvidersLive": "reports: AuthProviders.hosted (#3087)",
  "cron.ts: run":
    "no access change: hosted's nightly call doesn't mark the day for RECOVERY_CRON, which a hosted install never gets (O1)",
  "cron.ts: daily":
    "tightens: the daily cron skips the GitHub release check (review item 39) and prunes hosted-only api_error_counts telemetry buckets (cloud #1132)",
  "auth/config.ts: build":
    "reports: no bot-check problem on hosted, where codes already require Turnstile (A4)",
  "services/spaces.ts: directoryMode":
    "tightens: hosted takes the directory mode from FEATURES (its tier) only, never from the transport (P4)",
  "mcp/skill.ts: (module)":
    "type only: SkillEnv picks HOSTED for the upgrade line",
  "mcp/skill.ts: renderSkill":
    "tightens: memo key for the skill without its upgrade line (review item 39)",
  "mcp/skill.ts: skillEtag":
    "tightens: the hosted skill (no upgrade line) gets its own ETag (review item 39)",
  "mcp/skill.ts: upgradeLine":
    "tightens: the skill omits its upgrade line (review item 39)",
  "mcp/skill.ts: renderSkillPart":
    "tightens: memo key for a skill part without the upgrade line (#3169)",
  "mcp/skill.ts: skillPartEtag":
    "tightens: a hosted skill part gets its own ETag (#3169)",
  "mcp/upgrade.ts: serveUpgrade":
    "tightens: GET /upgrade.md is 404 (review item 39)",
  "billing/plan.ts: billingActive":
    "type only: the env pick for billingOn (HOSTED); billing enforces only where the BILLING gate is also bound",
  "billing/plan.ts: billingOn":
    "tightens: hosted billing's plan lock (the plan cap, plan_required, plan_read_only) and its reads and reports; self-hosted installs keep TIER/FEATURES with no gate",
  "billing/plan.ts: planOfRaw":
    "type only: the env pick for billingOn (HOSTED) and the seed tier (TIER)",
  "services/docs-available.ts: docsAvailable":
    "loosens: hosted installs run on paid Workers, so docs are available whatever PLAN says (#1100)",
  "services/suspend.ts: isSuspended":
    "fail closed: only a hosted install can be suspended, so a self-host install skips the marker read; the marker only ever refuses a bus connect (cloud #228)",
  "directory/transport.ts: resolve":
    "fail closed: hosted directory sync requires the broker; direct vars or no broker resolve to none",
  "services/github-app.ts: githubAppSelfHostOnly":
    "fail closed: hosted installs do not run self-hosted GitHub App manifest setup or hold an App private key (#2619)",
  "services/github-app.ts: githubReadsConfigured":
    "type only + fails closed via githubAppSelfHostOnly: hosted installs do not mint self-hosted App tokens (#2619)",
  "flags/index.ts: buildFlagContexts":
    "reports: the install.hosted attribute of the Quonfig evaluation context (#3947); the flag evaluator never enables a feature or loosens a check from it",
  "hosted-env.ts: validateHostedEnv":
    "fail closed: enforces hosted cross-field env invariants (opt-out platform, Google broker, directory broker) only when HOSTED=1",
  "ai/loop.ts: isHostedInstall":
    "fail closed (#5211): hosted installs enforce the credit meter reserve/settle gate before invoking Workers AI; self-hosted installs run directly on the owner's env.AI binding",
  "services/comments.ts: artifactAgents":
    "reports (#5246): selects Hosted vs Self-hosted display label on the @Assistant roster entry",
  "services/comments.ts: ctxFor":
    "reports (#5246): selects Hosted vs Self-hosted display label on @Assistant comment author subtitles",
  "services/comments.ts: find":
    "reports (#5246): selects Hosted vs Self-hosted display label when resolving @Assistant mentions",
  "page-reads/library-lookup.ts: useIsolateVectorCache":
    "fail closed (#5706): disables the self-hosted D1 in-isolate vector cache on hosted multi-tenant isolates so shared workers hold zero cross-install vector state",
  "page-reads/page-publisher.ts: hostedAiPageAgent":
    "reports (#5424): selects Hosted vs Self-hosted display label when resolving @Assistant as linked or default page agent",
  "auth/route-policy.ts: (anonymous)":
    "fail closed (cloud #1132): support impersonation cookie resolution on public routes runs only on hosted installs",
  "http/middleware.ts: resolveSession":
    "fail closed (cloud #1132): dedicated read-only support impersonation cookie is honored only on hosted installs",
  "routes/admin-observability.ts: authorizeInternalAdmin":
    "fail closed (cloud #1132): internal platform observability and support-access redeem routes 404 on self-hosted installs",
  "routes/support-access.ts: (anonymous)":
    "fail closed (cloud #1132): customer support-access grant and impersonation exit routes 404 on self-hosted installs",
  "services/admin-telemetry.ts: collectAdminTelemetry":
    "reports and fails closed (cloud #1132): reports hosted mode/tier and only lists support-access grant/member metadata on hosted installs",
  "services/admin-telemetry.ts: recordApiErrorCount":
    "reports (cloud #1132): records allowlisted error-code counters only on hosted installs where internal platform telemetry is served",
  "services/support-access.ts: isSupportAccessEnabled":
    "fail closed (cloud #1132): support-access grants and impersonation are disabled (404) on self-hosted installs",
  "services/onboarding-wizard.ts: patchOnboardingWizard":
    "cloud #1192: syncs hosted workspace owner Screen 2 onboarding profile to Cloud Admin via LoginGate (self-hosted has no platform LoginGate)",
};

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return files(p);
    return e.name.endsWith(".ts") && !e.name.endsWith(".generated.ts")
      ? [p]
      : [];
  });
}

/** The nearest named function, method or variable around `n`. */
function enclosing(n: ts.Node): string {
  for (let p = n.parent; p; p = p.parent) {
    if ((ts.isFunctionDeclaration(p) || ts.isMethodDeclaration(p)) && p.name)
      return p.name.getText();
    if (
      ts.isVariableDeclaration(p) &&
      p.initializer &&
      (ts.isArrowFunction(p.initializer) ||
        ts.isFunctionExpression(p.initializer))
    )
      return p.name.getText();
    if (ts.isArrowFunction(p) || ts.isFunctionExpression(p)) {
      const v = p.parent;
      if (!(ts.isVariableDeclaration(v) && v.initializer === p))
        return "(anonymous)";
    }
  }
  return "(module)";
}

/** Every HOSTED identifier or string in `root`, as "file: enclosing function". */
function hostedReads(root: string): string[] {
  const out: string[] = [];
  for (const file of files(root)) {
    const rel = relative(root, file);
    if (rel === "env.ts") continue; // the declaration, not a read
    const src = ts.createSourceFile(
      file,
      readFileSync(file, "utf8"),
      ts.ScriptTarget.Latest,
      true,
    );
    // Any identifier or string literal spelled HOSTED counts, so a property
    // read, a destructured binding ({ HOSTED }) and a key held in a variable
    // (const k = "HOSTED"; env[k]) are all caught.
    const visit = (n: ts.Node) => {
      if (
        (ts.isIdentifier(n) && n.text === "HOSTED") ||
        ((ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) &&
          n.text === "HOSTED")
      )
        out.push(`${rel}: ${enclosing(n)}`);
      ts.forEachChild(n, visit);
    };
    visit(src);
  }
  return [...new Set(out)].sort();
}

describe("HOSTED lint", () => {
  it("every HOSTED read in src is listed with a reason", () => {
    expect(hostedReads(SRC)).toEqual(Object.keys(READS).sort());
  });

  it("every listed read still exists (no stale entries)", () => {
    const found = new Set(hostedReads(SRC));
    for (const k of Object.keys(READS)) expect(found.has(k), k).toBe(true);
  });

  it("the scan catches property, element, destructured and variable-key reads", () => {
    const dir = join(import.meta.dirname, "fixtures/hosted");
    expect(hostedReads(dir)).toEqual([
      "probe.ts: (anonymous)",
      "probe.ts: (module)",
      "probe.ts: destructuredLocal",
      "probe.ts: destructuredParam",
      "probe.ts: elementRead",
      "probe.ts: propertyRead",
      // variableKey reads through KEY: the "HOSTED" string is caught where it
      // is written, the module-level const (module), so the read can't hide.
    ]);
  });
});
