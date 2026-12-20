import { type Env, LOGICAL_NAME, WORKSPACE_NAME_KEY } from "../env.js";
import app, * as single from "../index.js";
import { type SharedEnv, type TenantConfig, withTenantEnv } from "./env.js";
import { validInstall } from "./namespace.js";

export {
  purgeTenantRecall,
  reconcileTenantRecall,
} from "../page-reads/index.js";
export { WorkspaceDbDO } from "./database.js";
export { type DoSnapshotPayload, handleDoMigration } from "./do-snapshot.js";

// Only this entry is bound in a shared deployment. Dispatch passes TENANT
// beside its invocation-only broker, billing and login gates, never in HTTP.
export default {
  async fetch(req, base, ctx) {
    let env: Env;
    try {
      const config = (ctx.props as { TENANT?: TenantConfig })?.TENANT;
      if (!config || config.serving === false)
        return new Response("Not found", { status: 404 });
      env = withTenantEnv(base, config);
    } catch {
      return new Response("Not found", { status: 404 });
    }
    return app.fetch(req, env, ctx);
  },
} satisfies ExportedHandler<SharedEnv>;

// Only alarm work needs a serving lease. Paused workspaces must still
// accept trusted teardown RPCs (including stop and migration snapshots).
const leases = new WeakMap<DurableObjectState, () => Promise<boolean>>();

async function serving(ctx: DurableObjectState) {
  const check = leases.get(ctx);
  if (!check) throw new Error("Missing workspace lease");
  return check();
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
    const next = withTenantEnv(base, config);
    // Keep references held by engines and retry wrappers live, including
    // when an optional variable disappears. Legacy responses have no version.
    for (const key of Object.keys(env)) {
      if (!Object.hasOwn(next, key)) Reflect.deleteProperty(env, key);
    }
    Object.assign(env, next);
    active = config.serving === undefined || config.serving === true;
    expires = now + 60_000;
    return active;
  };
  leases.set(ctx, async () =>
    Date.now() < expires ? active : ctx.blockConcurrencyWhile(refresh),
  );
  void ctx.blockConcurrencyWhile(refresh);
  return [ctx, env];
}
export class ArtifactRuntime extends single.ArtifactRuntime {
  constructor(ctx: DurableObjectState, env: SharedEnv) {
    super(...tenantEnv(ctx, env));
  }

  override async alarm(): Promise<void> {
    if (await serving(this.ctx)) await super.alarm();
  }
}
export class UserPresence extends single.UserPresence {
  constructor(ctx: DurableObjectState, env: SharedEnv) {
    super(...tenantEnv(ctx, env));
  }

  override async alarm(): Promise<void> {
    if (await serving(this.ctx)) await super.alarm();
  }
}
export class DirectorySync extends single.DirectorySync {
  constructor(ctx: DurableObjectState, env: SharedEnv) {
    super(...tenantEnv(ctx, env));
  }

  override async alarm(): Promise<void> {
    if (await serving(this.ctx)) await super.alarm();
    else await this.stop();
  }
}
export class AssistantAgent extends single.AssistantAgent {
  constructor(ctx: DurableObjectState, env: SharedEnv) {
    super(...tenantEnv(ctx, env));
  }

  override async alarm(): Promise<void> {
    if (await serving(this.ctx)) await super.alarm();
  }
}
export class BusHub extends single.BusHub {
  constructor(ctx: DurableObjectState, env: SharedEnv) {
    super(...tenantEnv(ctx, env));
  }

  override async alarm(): Promise<void> {
    if (await serving(this.ctx)) await super.alarm();
  }
}
export class DocRoom extends single.DocRoom {
  constructor(ctx: DurableObjectState, env: SharedEnv) {
    super(...tenantEnv(ctx, env));
  }

  override async alarm(): Promise<void> {
    if (await serving(this.ctx)) await super.alarm();
  }
}
export class StreamHub extends single.StreamHub {
  constructor(ctx: DurableObjectState, env: SharedEnv) {
    super(...tenantEnv(ctx, env));
  }

  override async alarm(): Promise<void> {
    if (await serving(this.ctx)) await super.alarm();
  }
}
