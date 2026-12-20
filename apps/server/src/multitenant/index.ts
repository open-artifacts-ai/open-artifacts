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
      if (!config) return new Response("Not found", { status: 404 });
      env = withTenantEnv(base, config);
    } catch {
      return new Response("Not found", { status: 404 });
    }
    return app.fetch(req, env, ctx);
  },
} satisfies ExportedHandler<SharedEnv>;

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
  void ctx.blockConcurrencyWhile(async () => {
    const response = await base.TENANT_CONFIG.fetch(
      `https://config.internal/workspaces/${installId}`,
      { redirect: "manual" },
    );
    if (!response.ok) throw new Error("Workspace unavailable");
    const config = await response.json<TenantConfig>();
    if (config.installId !== installId) throw new Error("Workspace mismatch");
    Object.assign(env, withTenantEnv(base, config));
  });
  return [ctx, env];
}
export class ArtifactRuntime extends single.ArtifactRuntime {
  constructor(ctx: DurableObjectState, env: SharedEnv) {
    super(...tenantEnv(ctx, env));
  }
}
export class UserPresence extends single.UserPresence {
  constructor(ctx: DurableObjectState, env: SharedEnv) {
    super(...tenantEnv(ctx, env));
  }
}
export class DirectorySync extends single.DirectorySync {
  constructor(ctx: DurableObjectState, env: SharedEnv) {
    super(...tenantEnv(ctx, env));
  }
}
export class AssistantAgent extends single.AssistantAgent {
  constructor(ctx: DurableObjectState, env: SharedEnv) {
    super(...tenantEnv(ctx, env));
  }
}
export class BusHub extends single.BusHub {
  constructor(ctx: DurableObjectState, env: SharedEnv) {
    super(...tenantEnv(ctx, env));
  }
}
export class DocRoom extends single.DocRoom {
  constructor(ctx: DurableObjectState, env: SharedEnv) {
    super(...tenantEnv(ctx, env));
  }
}
export class StreamHub extends single.StreamHub {
  constructor(ctx: DurableObjectState, env: SharedEnv) {
    super(...tenantEnv(ctx, env));
  }
}
