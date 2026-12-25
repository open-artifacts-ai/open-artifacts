import {
  ADMIN_SUPPORT_ACCESS_REDEEM_PATH,
  ADMIN_TELEMETRY_PATH,
  RATE_PREFIX,
  SupportAccessRedeemInputSchema,
} from "@oa/shared";
import type { Context } from "hono";
import { adminObservabilityProp } from "../auth/broker-transport.js";
import { authConfig } from "../auth/config.js";
import type { Env } from "../env.js";
import { ApiError, toErrorResponse } from "../http/errors.js";
import { type AppEnv, execCtx } from "../http/middleware.js";
import { collectAdminTelemetry } from "../services/admin-telemetry.js";
import {
  isSupportAccessEnabled,
  redeemSupportAccessGrant,
} from "../services/support-access.js";
import { sameKey } from "../util/crypto.js";
import type { AppType } from "./index.js";

const MIN_KEY = 32;
const BEARER = /^\s*Bearer\s+(\S+)\s*$/i;

const notFound = () => toErrorResponse(new ApiError("not_found", "Not found"));

function keyConfigured(env: Pick<Env, "ADMIN_TELEMETRY_KEY">): boolean {
  return (
    typeof env.ADMIN_TELEMETRY_KEY === "string" &&
    env.ADMIN_TELEMETRY_KEY.length >= MIN_KEY
  );
}

/**
 * Authorizes an internal platform call to `/__oa/admin/*` (cloud #1132).
 *
 * Strictly hosted-only (`HOSTED === "1"`). Accepts EITHER:
 * 1. Platform-injected `ctx.props.ADMIN_OBSERVABILITY === true` (WfP dispatch /
 *    service binding capability — impossible to spoof from public HTTP), OR
 * 2. Constant-time `Authorization: Bearer <ADMIN_TELEMETRY_KEY>` (>= 32 chars),
 *    rate-limited via `RL_ANON`.
 *
 * Public callers, normal sessions, PATs, machine tokens, and self-hosted
 * installs always receive a plain 404 (zero oracle).
 */
async function authorizeInternalAdmin(c: Context<AppEnv>): Promise<boolean> {
  const env = c.env;
  if (env.HOSTED !== "1") return false;
  if (adminObservabilityProp()) return true;
  if (!keyConfigured(env)) return false;
  const rl = env.RL_ANON;
  if (rl) {
    const ip = c.req.header("cf-connecting-ip") ?? "";
    const key =
      RATE_PREFIX.adminTelemetry + `${authConfig(env).installKey}:${ip}`;
    if (!(await rl.limit({ key })).success) return false;
  }
  const given = BEARER.exec(c.req.header("authorization") ?? "")?.[1] ?? "";
  if (!given) return false;
  return sameKey(given, env.ADMIN_TELEMETRY_KEY as string);
}

async function readJsonBody(req: Request): Promise<unknown> {
  const text = await req.text().catch(() => "");
  if (text.trim() === "") return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * Internal platform observability & support-access redeem routes (`/__oa/admin/*`).
 * Mounted before `session()` in `app.ts` (never accepts user cookies or PATs).
 */
export function mountAdminObservability(app: AppType): void {
  app.get(ADMIN_TELEMETRY_PATH, async (c) => {
    if (!(await authorizeInternalAdmin(c))) return notFound();
    const snapshot = await collectAdminTelemetry(c.env, execCtx(c));
    c.header("cache-control", "private, no-store");
    return c.json(snapshot);
  });

  app.post(ADMIN_SUPPORT_ACCESS_REDEEM_PATH, async (c) => {
    if (!(await authorizeInternalAdmin(c))) return notFound();
    if (
      !(await isSupportAccessEnabled(
        c.env,
        { id: "system", role: "owner", email: "" },
        execCtx(c),
      ))
    ) {
      return notFound();
    }
    const raw = await readJsonBody(c.req.raw);
    const parsed = SupportAccessRedeemInputSchema.safeParse(raw);
    if (!parsed.success) {
      throw new ApiError(
        "validation_error",
        "Invalid support access redeem input",
      );
    }
    const result = await redeemSupportAccessGrant(c.env, parsed.data);
    c.header("cache-control", "private, no-store");
    return c.json(result);
  });
}
