import { withReadBudget, withRetries } from "./db/retry.js";
import type { Env } from "./env.js";
import { createLazyModuleLoader } from "./lazy-do.js";
import { installDelivery } from "./services/bus-delivery.js";

export { AssistantAgent } from "./ai/assistant-agent-do.js";
export { BusHub } from "./bus/hub-do.js";
export { DirectorySync } from "./directory/sync-do.js";
export { DocRoom } from "./docs/room-do.js";
export type { Env } from "./env.js";
export { validateHostedEnv } from "./hosted-env.js";
export { ArtifactRuntime } from "./runtime/do-proxy.js";
export { UserPresence } from "./runtime/presence.js";
export { StreamHub } from "./streams/hub.js";

const loadBusService = createLazyModuleLoader(
  () => import("./services/bus.js"),
);
const loadServe = createLazyModuleLoader(() => import("./serve.js"));

// #1317: server notices go to the member's BusHub (a member without a bus drops them).
// Defers importing services/bus.ts until a notice is actually delivered so Worker
// startup stays well below Cloudflare's CPU limit (#5899).
installDelivery({
  async deliver(env, userId, notice, scope) {
    const { hubNoticeDelivery } = await loadBusService();
    return await hubNoticeDelivery.deliver(env, userId, notice, scope);
  },
});

// Keep in sync with normalizeHost in packages/shared/src/hosts.ts (avoids
// pulling the @oa/shared barrel into Worker module startup).
const normHost = (h: string): string =>
  h.trim().toLowerCase().replace(/:\d+$/, "").replace(/\.$/, "");

// URL.hostname keeps the brackets for IPv6: "[::1]", never "::1".
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * #3313: the site hosts this install answers, from SITE_HOSTS, as a set.
 * Lowercased and trimmed so a hostname compares equal; empty when unset.
 */
function siteHosts(env: Env): string[] {
  return (env.SITE_HOSTS ?? "")
    .split(",")
    .map((h) => normHost(h.trim()))
    .filter((h) => h !== "");
}

/**
 * #3313: is this hostname a custom-domain site host? Fails closed: never
 * without APP_HOST (a broken config answers no site), never for APP_HOST,
 * CONTENT_HOST or a loopback name, and `*.localhost` only under
 * ENVIRONMENT=dev. Reads the hostname the caller passed (URL.hostname only).
 */
export function isSiteHost(env: Env, hostname: string): boolean {
  const appHost = normHost(env.APP_HOST ?? "");
  if (!appHost) return false;
  const host = normHost(hostname);
  if (host === appHost) return false;
  if (host === normHost(env.CONTENT_HOST ?? "")) return false;
  if (LOCAL_HOSTS.has(host) || host.endsWith(".localhost"))
    return env.ENVIRONMENT === "dev" && !LOCAL_HOSTS.has(host)
      ? siteHosts(env).includes(host)
      : false;
  return siteHosts(env).includes(host);
}

// Every entry point reads D1 and KV through withRetries (db/retry.ts): one
// wrapper per env, never per request, with one waiting budget per
// invocation (withReadBudget).
export default {
  async fetch(req, env, ctx) {
    if ((ctx.props as { MIGRATION?: unknown })?.MIGRATION === true) {
      if (env.HOSTED !== "1") return new Response("Not found", { status: 404 });
      const { handleDoMigration } = await import(
        "./multitenant/do-snapshot.js"
      );
      return await handleDoMigration(req, env);
    }
    const { handleFetch } = await loadServe();
    return await handleFetch(req, env, ctx);
  },
  // #2650: Cloudflare Email Service events (bounces, complaints), when the
  // platform bound this Worker as the queue's consumer; otherwise ignored.
  async queue(batch, env) {
    const { emailEventsConsumer } = await import("./services/email-events.js");
    const e = withRetries(env);
    return await withReadBudget(() => emailEventsConsumer(batch, e));
  },
  async scheduled(event, env, ctx) {
    const { scheduled } = await import("./cron.js");
    const e = withRetries(env);
    return await withReadBudget(() => scheduled(event, e, ctx));
  },
  // #5725: Email-to-Artifact inbound capture (gated behind capture.email).
  async email(message, env, ctx) {
    const [{ withPlanScope }, { handleInboundCaptureEmail }] =
      await Promise.all([
        import("./billing/features.js"),
        import("./services/email-capture.js"),
      ]);
    const e = withRetries(env);
    return await withReadBudget(() =>
      withPlanScope(e, () =>
        handleInboundCaptureEmail(message, e, ctx).then(() => {}),
      ),
    );
  },
} satisfies ExportedHandler<Env>;
