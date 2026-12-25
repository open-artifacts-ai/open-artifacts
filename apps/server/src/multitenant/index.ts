import {
  type Env,
  LOGICAL_NAME,
  objectName,
  WORKSPACE_NAME_KEY,
} from "../env.js";
import app, * as single from "../index.js";
import { createLazyModuleLoader } from "../lazy-do.js";
import { REVOKE_DRAINER } from "../runtime/revoke-outbox-constants.js";
import type { DoSnapshotPayload } from "./do-snapshot.js";
import type { SharedEnv, TenantConfig } from "./env.js";
import { validInstall } from "./namespace.js";

export { WorkspaceDbDO } from "./database.js";
export type { DoSnapshotPayload };

const loadTenantEnv = createLazyModuleLoader(() => import("./env.js"));
const loadPageReads = createLazyModuleLoader(
  () => import("../page-reads/index.js"),
);
const loadDoSnapshot = createLazyModuleLoader(() => import("./do-snapshot.js"));

export async function purgeTenantRecall(
  ...args: Parameters<typeof import("../page-reads/index.js").purgeTenantRecall>
) {
  const { purgeTenantRecall: fn } = await loadPageReads();
  return await fn(...args);
}

export async function reconcileTenantRecall(
  ...args: Parameters<
    typeof import("../page-reads/index.js").reconcileTenantRecall
  >
) {
  const { reconcileTenantRecall: fn } = await loadPageReads();
  return await fn(...args);
}

export async function handleDoMigration(
  ...args: Parameters<typeof import("./do-snapshot.js").handleDoMigration>
) {
  const { handleDoMigration: fn } = await loadDoSnapshot();
  return await fn(...args);
}

// Older provisioners omit serving. Reject malformed values on both paths.
function isServing(config: TenantConfig) {
  return config.serving === undefined || config.serving === true;
}

// Only this entry is bound in a shared deployment. Dispatch passes TENANT
// beside its invocation-only broker, billing and login gates, never in HTTP.
export default {
  async fetch(req, base, ctx) {
    let env: Env;
    try {
      const config = (ctx.props as { TENANT?: TenantConfig })?.TENANT;
      if (!config || !isServing(config))
        return new Response("Not found", { status: 404 });
      const { withTenantEnv } = await loadTenantEnv();
      env = withTenantEnv(base, config);
    } catch {
      return new Response("Not found", { status: 404 });
    }
    return app.fetch(req, env, ctx);
  },
} satisfies ExportedHandler<SharedEnv>;

// Only alarm work needs a serving lease. Paused workspaces must still
// accept trusted teardown RPCs (including stop and migration snapshots).
const leases = new WeakMap<
  DurableObjectState,
  {
    check(): Promise<boolean>;
    invalidate(): void;
  }
>();

function leaseFor(ctx: DurableObjectState) {
  const lease = leases.get(ctx);
  if (!lease) throw new Error("Missing workspace lease");
  return lease;
}

// Namespace names may be absent on alarm/hibernation wake. Persist only the
// physical name and rehydrate from the trusted platform binding, never from
// an RPC argument. Existing classes see their original logical name.
function tenantEnv(
  ctx: DurableObjectState,
  base: SharedEnv,
): [DurableObjectState, Env] {
  const stored = ctx.storage.kv.get<string>(WORKSPACE_NAME_KEY);
  const name = ctx.id.name ?? stored;
  if (!name || (stored && stored !== name))
    throw new Error("Missing workspace identity");
  const split = name.indexOf(":");
  const installId = name.slice(0, split);
  if (split < 0 || !validInstall(installId))
    throw new Error("Invalid workspace identity");
  if (!stored) ctx.storage.kv.put(WORKSPACE_NAME_KEY, name);
  const env = { [LOGICAL_NAME]: name.slice(split + 1) } as Env & {
    [LOGICAL_NAME]: string;
  };
  let expires = 0;
  let active = false;
  const refresh = async () => {
    const now = Date.now();
    const response = await base.TENANT_CONFIG.fetch(
      `https://config.internal/workspaces/${installId}`,
      { redirect: "manual" },
    );
    if (!response.ok) {
      // The old provisioner returns 404 for both retired and unavailable
      // tenants. Never run on stale configuration. Let the runtime retry.
      throw new Error("Workspace unavailable");
    }
    const config = await response.json<TenantConfig>();
    if (config.installId !== installId) throw new Error("Workspace mismatch");
    const { withTenantEnv } = await loadTenantEnv();
    const next = withTenantEnv(base, config);
    // Keep references held by engines and retry wrappers live, including
    // when an optional variable disappears. Legacy responses have no version.
    for (const key of Object.keys(env)) {
      if (!Object.hasOwn(next, key)) Reflect.deleteProperty(env, key);
    }
    Object.assign(env, next);
    // A resumed workspace must run its very first alarm.
    active = isServing(config);
    expires = active ? now + 60_000 : 0;
    return active;
  };
  leases.set(ctx, {
    async check() {
      return active && Date.now() < expires
        ? true
        : ctx.blockConcurrencyWhile(refresh);
    },
    invalidate() {
      active = false;
      expires = 0;
    },
  });
  void ctx.blockConcurrencyWhile(refresh);
  return [ctx, env];
}
export class ArtifactRuntime extends single.ArtifactRuntime {
  constructor(ctx: DurableObjectState, env: SharedEnv) {
    super(...tenantEnv(ctx, env));
  }

  override async alarm(): Promise<void> {
    if (await leaseFor(this.ctx).check()) await super.alarm();
  }
}
export class UserPresence extends single.UserPresence {
  constructor(ctx: DurableObjectState, env: SharedEnv) {
    super(...tenantEnv(ctx, env));
  }

  override async alarm(): Promise<void> {
    // The install and user queues still need to close sockets while paused.
    // Only the outbox drainer writes to the workspace database.
    const active = await leaseFor(this.ctx).check();
    if (active || objectName(this.ctx, this.env) !== REVOKE_DRAINER)
      await super.alarm();
  }
}
export class DirectorySync extends single.DirectorySync {
  constructor(ctx: DurableObjectState, env: SharedEnv) {
    super(...tenantEnv(ctx, env));
  }

  override async stop(): Promise<void> {
    leaseFor(this.ctx).invalidate();
    await super.stop();
  }

  override async alarm(): Promise<void> {
    if (await leaseFor(this.ctx).check()) await super.alarm();
    else await this.stop();
  }
}
export class AssistantAgent extends single.AssistantAgent {
  constructor(ctx: DurableObjectState, env: SharedEnv) {
    super(...tenantEnv(ctx, env));
  }

  override async alarm(): Promise<void> {
    if (await leaseFor(this.ctx).check()) await super.alarm();
  }
}
export class BusHub extends single.BusHub {
  constructor(ctx: DurableObjectState, env: SharedEnv) {
    super(...tenantEnv(ctx, env));
  }

  override async alarm(): Promise<void> {
    if (await leaseFor(this.ctx).check()) await super.alarm();
  }
}
export class DocRoom extends single.DocRoom {
  constructor(ctx: DurableObjectState, env: SharedEnv) {
    super(...tenantEnv(ctx, env));
  }

  override async alarm(): Promise<void> {
    if (await leaseFor(this.ctx).check()) await super.alarm();
  }
}
export class StreamHub extends single.StreamHub {
  constructor(ctx: DurableObjectState, env: SharedEnv) {
    super(...tenantEnv(ctx, env));
  }

  override async alarm(): Promise<void> {
    if (await leaseFor(this.ctx).check()) await super.alarm();
    else this.closeAllSockets("suspended");
  }
}
