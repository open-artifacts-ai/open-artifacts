import { normalizeHost } from "@oa/shared";
import {
  type BrokerBinding,
  rawBrokerBinding,
  tenantBrokerBinding,
} from "../auth/broker-transport.js";
import { isolateRetries } from "../db/retry.js";
import type { Env } from "../env.js";
import { INSTALL_SCOPE } from "../install-cache.js";
import { type PageStores, tenantStores } from "../page-reads/index.js";
import { workspaceDatabase } from "./d1.js";
import type { WorkspaceDbDO } from "./database.js";
import { namespace, validInstall } from "./namespace.js";
import { tenantIndex } from "./vector.js";

// The iOS app's APNs credentials belong to the shared Worker.
const apnsBindings = [
  "APNS_KEY_P8",
  "APNS_KEY_ID",
  "APNS_TEAM_ID",
  "APNS_BUNDLE_ID",
] as const;

type Variables = {
  [K in keyof Env as Env[K] extends string | undefined ? K : never]: Env[K];
};
export type TenantConfig = {
  serving?: boolean;
  configVersion?: string | number;
  installId: string;
  vars: Omit<
    Variables,
    | "INSTALL_ID"
    | "HOSTED"
    | "ENVIRONMENT"
    | "OAUTH_STORE"
    | "ANALYTICS_TOKEN"
    | "GITHUB_MCP_CLIENT_ID"
    | "GITHUB_MCP_CLIENT_SECRET"
    | "SLACK_MCP_CLIENT_ID"
    | "SLACK_MCP_CLIENT_SECRET"
    | "GOOGLE_MCP_CLIENT_ID"
    | "GOOGLE_MCP_CLIENT_SECRET"
    | (typeof apnsBindings)[number]
  >;
};

const limiters = [
  "RL_ANON",
  "RL_ANON_WRITES",
  "RL_HOOKS",
  "RL_AUTH",
  "RL_DIRECTORY",
  "RL_GITHUB_WEBHOOK",
  "RL_GITHUB_READ",
] as const;
export type SharedEnv = Pick<
  Env,
  | (typeof apnsBindings)[number]
  | (typeof limiters)[number]
  | "ASSETS"
  | "RECALL_INDEX"
  | "LIBRARY_BENCH_INDEX"
  | "AI"
  | "AI_GATEWAY_ID"
  | "BROWSER"
  | "IMAGES"
  | "EMAIL"
  | "USER_PRESENCE"
  | "DIRECTORY_SYNC"
  | "ASSISTANT_AGENT"
  | "BUS_HUB"
  | "STREAM_HUB"
> &
  BrokerBinding &
  PageStores & {
    WORKSPACE_DB: DurableObjectNamespace<WorkspaceDbDO>;
    TENANT_CONFIG: Fetcher;
  };

const memo = new WeakMap<
  SharedEnv,
  Map<string, { key: string; env: Env; broker: Fetcher | undefined }>
>();
const MAX_WORKSPACES = 64;

export function withTenantEnv(
  base: SharedEnv,
  { installId, vars: input, configVersion }: TenantConfig,
): Env {
  // Dispatch may leave optional variables explicitly undefined. Omit them
  // from both the runtime env and the cache key.
  const vars = Object.fromEntries(
    Object.entries(input ?? {}).filter(([, value]) => value !== undefined),
  ) as TenantConfig["vars"];
  if (
    Object.entries(vars).some(
      ([key, v]) => !/^[_A-Z0-9]+$/.test(key) || typeof v !== "string",
    )
  )
    throw new Error("Invalid workspace variable");
  vars.APP_HOST = normalizeHost(vars.APP_HOST ?? "");
  vars.CONTENT_HOST = normalizeHost(vars.CONTENT_HOST ?? "");
  if (
    !validInstall(installId) ||
    !vars.APP_HOST ||
    !vars.CONTENT_HOST ||
    vars.APP_HOST === vars.CONTENT_HOST ||
    !vars.SESSION_SECRET ||
    !vars.CONTENT_SIGNING_KEY ||
    !vars.OWNER_EMAIL
  )
    throw new Error("Invalid workspace configuration");
  const entries = Object.entries(vars);
  const key = JSON.stringify([
    configVersion,
    entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  ]);
  let cache = memo.get(base);
  if (!cache) {
    cache = new Map();
    memo.set(base, cache);
  }
  const prior = cache.get(installId);
  cache.delete(installId);
  const broker = rawBrokerBinding(base);
  // Detect a rotated or withdrawn binding without serializing it into the key.
  if (
    prior?.key === key &&
    prior.broker === broker &&
    prior.env.AI_GATEWAY_ID === (vars.AI_GATEWAY_ID ?? base.AI_GATEWAY_ID) &&
    apnsBindings.every((name) => prior.env[name] === base[name])
  ) {
    cache.set(installId, prior);
    return prior.env;
  }
  const env: Env & { [INSTALL_SCOPE]: object } = {
    ...vars,
    [INSTALL_SCOPE]: {},
    INSTALL_ID: installId,
    HOSTED: "1",
    ENVIRONMENT: "production",
    OAUTH_STORE: "d1",
    OAUTH_KV: undefined,
    ANALYTICS_TOKEN: undefined,
    GITHUB_MCP_CLIENT_ID: undefined,
    GITHUB_MCP_CLIENT_SECRET: undefined,
    SLACK_MCP_CLIENT_ID: undefined,
    SLACK_MCP_CLIENT_SECRET: undefined,
    GOOGLE_MCP_CLIENT_ID: undefined,
    GOOGLE_MCP_CLIENT_SECRET: undefined,
    ASSETS: base.ASSETS,
    ...tenantBrokerBinding(base, installId),
    AI: base.AI,
    ...((vars.AI_GATEWAY_ID ?? base.AI_GATEWAY_ID)
      ? { AI_GATEWAY_ID: vars.AI_GATEWAY_ID ?? base.AI_GATEWAY_ID }
      : {}),
    BROWSER: base.BROWSER,
    IMAGES: base.IMAGES,
    EMAIL: base.EMAIL,
    DB: workspaceDatabase(base.WORKSPACE_DB, installId),
    ...tenantStores(base, installId, vars.SESSION_SECRET),
    ASSISTANT_AGENT:
      base.ASSISTANT_AGENT && namespace(base.ASSISTANT_AGENT, installId),
    BUS_HUB: base.BUS_HUB && namespace(base.BUS_HUB, installId),
    STREAM_HUB: base.STREAM_HUB && namespace(base.STREAM_HUB, installId),
    USER_PRESENCE:
      base.USER_PRESENCE && namespace(base.USER_PRESENCE, installId),
    DIRECTORY_SYNC:
      base.DIRECTORY_SYNC && namespace(base.DIRECTORY_SYNC, installId),
    RECALL_INDEX:
      base.RECALL_INDEX && tenantIndex(base.RECALL_INDEX, installId),
    LIBRARY_BENCH_INDEX:
      base.LIBRARY_BENCH_INDEX &&
      tenantIndex(base.LIBRARY_BENCH_INDEX, installId),
  };
  for (const name of apnsBindings) env[name] = base[name];
  for (const name of limiters) {
    const limiter = base[name];
    env[name] = limiter && {
      limit: ({ key }) => limiter.limit({ key: `${installId}:${key}` }),
    };
  }
  isolateRetries(env.DB);
  cache.set(installId, { key, env, broker });
  if (cache.size > MAX_WORKSPACES)
    cache.delete(cache.keys().next().value as string);
  return env;
}
