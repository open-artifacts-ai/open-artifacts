import { AsyncLocalStorage } from "node:async_hooks";
import type { Env } from "../env.js";

// How this install reaches its brokers (the auth broker for the sign-in
// redeem, the directory broker for directory tokens and revokes). Every
// broker request goes through brokerFetch; nothing else in src fetches a
// broker origin (test/node/broker-transport-lint.test.ts).
//
// Precedence, per broker:
// - Self-hosted (HOSTED !== "1"):
//   1. binding: a service binding (env.BROKER, env.DIRECTORY_BROKER), a
//      self-hosted install on the broker's account.
//   2. props: the invocation's capability from the platform.
//   3. https: public HTTPS to AUTH_BROKER_URL / DIRECTORY_BROKER_URL.
// - Hosted (HOSTED === "1"):
//   1. props: the invocation's capability from the platform. Dispatch and the
//      scheduler pass ctx.props.AUTH_BROKER / DIRECTORY_BROKER, a stub whose
//      fetch(req) forwards only the broker's install routes to its fixed origin.
//      It is valid only during the invocation that received it, so it is kept in
//      that invocation's async context (withBrokerProps), never in module state,
//      storage or a Durable Object.
//   2. binding: a per-tenant wrapped service binding (env.BROKER) for Durable
//      Object alarms (e.g. AssistantAgent) where ctx.props do not exist (#6219).
//   3. Never https: a hosted Worker reaching a Route on its own zone gets 522,
//      so without props or a binding a hosted install fails closed
//      (BrokerUnavailableError: OIDC stage broker_unavailable, directory
//      TransportError broker_unavailable).

export type BrokerName = "auth" | "directory";
export type BrokerTransportKind = "binding" | "props" | "https";

/** The platform's capability for one broker: forwards to its fixed origin. */
export interface BrokerGate {
  fetch(req: Request): Promise<Response>;
}

/** The ctx.props key carrying each broker's capability. */
export const BROKER_PROPS = {
  auth: "AUTH_BROKER",
  directory: "DIRECTORY_BROKER",
} as const satisfies Record<BrokerName, string>;

/** The ctx.props key carrying the billing gate (platform BillingGate, #849). */
export const BILLING_PROPS = "BILLING";
/** The ctx.props key that says this install may change its own login domains (#2802): the gate alone doesn't (opt-outs ride it too). */
export const LOGIN_EDITABLE_PROPS = "LOGIN_EDITABLE";

/** The ctx.props key carrying the login gate (platform LoginGate: login-domain changes and the opt-out list, #2652). */
export const LOGIN_PROPS = "LOGIN";

/** The ctx.props key carrying the narrow opt-out gate (only /optouts/check and /optouts/mint; cloud #869). */
export const OPTOUT_PROPS = "OPTOUT";

/** The ctx.props key carrying the MCP gateway's verified identity (cloud #849 Slice 3). */
export const MCP_GATEWAY_PROPS = "mcpGateway";

/** The ctx.props key authorizing internal platform observability & support-access redeem calls (cloud #1132). */
export const ADMIN_OBSERVABILITY_PROPS = "ADMIN_OBSERVABILITY";

type Gates = Partial<
  Record<BrokerName | "billing" | "login" | "optout" | "sharing", BrokerGate>
> & {
  loginEditable?: boolean;
  sharingProof?: unknown;
  sharingHomeUrl?: string;
  /** The raw mcpGateway prop, unparsed: only mcp/gateway-entry.ts reads it, and parses it strictly. */
  mcpGateway?: unknown;
  /** True when a LOGIN prop of any shape is present (the gateway never sends one). */
  loginPresent?: boolean;
  /** True only when the platform sets ctx.props.ADMIN_OBSERVABILITY === true (cloud #1132). */
  adminObservability?: boolean;
};

const invocation = new AsyncLocalStorage<Gates>();

const isGate = (v: unknown): v is BrokerGate => {
  if (!v || (typeof v !== "object" && typeof v !== "function")) return false;
  try {
    return typeof (v as { fetch?: unknown }).fetch === "function";
  } catch {
    return false;
  }
};

function safeGate(
  props: Record<string, unknown>,
  key: string,
): BrokerGate | null {
  try {
    const raw = props[key];
    return isGate(raw) ? raw : null;
  } catch {
    return null;
  }
}

function gatesOf(ctx: { props?: unknown } | null | undefined): Gates {
  let props: unknown;
  try {
    props = ctx?.props;
  } catch {
    props = undefined;
  }
  const out: Gates = {};
  if (!props || typeof props !== "object") return out;
  for (const which of ["auth", "directory"] as const) {
    const g = (props as Record<string, unknown>)[BROKER_PROPS[which]];
    if (isGate(g)) out[which] = g;
  }
  const b = (props as Record<string, unknown>)[BILLING_PROPS];
  if (isGate(b)) out.billing = b;
  const l = (props as Record<string, unknown>)[LOGIN_PROPS];
  if (isGate(l)) out.login = l;
  const o = safeGate(props as Record<string, unknown>, OPTOUT_PROPS);
  if (o) out.optout = o;
  const sharing = (props as Record<string, unknown>).SHARING;
  if (isGate(sharing)) {
    out.sharing = sharing;
    // Dispatch supplies this only while the signup site's /sharing route is
    // active for this install. The relay alone can exist before that rollout.
    const url = (props as Record<string, unknown>).SHARING_HOME_URL;
    if (
      url === "https://signup.open-artifacts-staging.app/sharing" ||
      url === "https://signup.open-artifacts.app/sharing"
    )
      out.sharingHomeUrl = url;
  }
  out.sharingProof = (props as Record<string, unknown>).SHARING_PROOF;
  const gw = (props as Record<string, unknown>)[MCP_GATEWAY_PROPS];
  if (gw !== undefined) out.mcpGateway = gw;
  if ((props as Record<string, unknown>)[LOGIN_PROPS] !== undefined)
    out.loginPresent = true;
  // Only the platform's own `true`: absent, false or anything else is no.
  if ((props as Record<string, unknown>)[LOGIN_EDITABLE_PROPS] === true)
    out.loginEditable = true;
  if ((props as Record<string, unknown>)[ADMIN_OBSERVABILITY_PROPS] === true)
    out.adminObservability = true;
  return out;
}

/** Runs `f` with this invocation's broker capabilities (ctx.props) in scope. */
export function withBrokerProps<T>(
  ctx: { props?: unknown } | null | undefined,
  f: () => T,
): T {
  return invocation.run(gatesOf(ctx), f);
}

/**
 * Runs `f` with no broker capability in scope: a Durable Object's own
 * invocations (alarms) never hold one, whatever context they were reached from.
 */
export function withoutBrokerProps<T>(f: () => T): T {
  return invocation.run({}, f);
}

/**
 * This invocation's billing gate (ctx.props.BILLING), or null. Billing has
 * no binding and no HTTPS fallback: only the platform's gate reaches it
 * (billing/transport.ts sends through it).
 */
export const billingGate = (): BrokerGate | null =>
  invocation.getStore()?.billing ?? null;

/**
 * This invocation's login gate (ctx.props.LOGIN), or null. Like billing, no
 * binding and no HTTPS fallback: only the platform's gate reaches it.
 */
export const loginGate = (): BrokerGate | null =>
  invocation.getStore()?.login ?? null;

/**
 * This invocation's narrow opt-out gate (ctx.props.OPTOUT), or null. Used
 * ONLY by services/hosted-optout.ts for /optouts/check and /optouts/mint
 * (e.g. MCP gateway calls that never carry LOGIN or LOGIN_EDITABLE).
 */
export const optoutGate = (): BrokerGate | null =>
  invocation.getStore()?.optout ?? null;

/**
 * This invocation's raw ctx.props.mcpGateway, or undefined. Honoured only by
 * mcp/gateway-entry.ts (HOSTED=1, /mcp and POST /_gateway/admit-check), after a strict parse.
 */
export const mcpGatewayProp = (): unknown => invocation.getStore()?.mcpGateway;

/** Whether ctx.props carries a LOGIN prop of any shape (gateway calls must not). */
export const loginPropPresent = (): boolean =>
  invocation.getStore()?.loginPresent === true;

/** Whether this invocation's ctx.props says login changes are allowed (LOGIN_EDITABLE === true). */
export const loginEditableProp = (): boolean =>
  invocation.getStore()?.loginEditable === true;

/** Whether this invocation carries the platform's internal observability capability (ADMIN_OBSERVABILITY === true). */
export const adminObservabilityProp = (): boolean =>
  invocation.getStore()?.adminObservability === true;

/** Install-scoped dispatch capability and binding-only delivery evidence. */
export const sharingGate = (): BrokerGate | null =>
  invocation.getStore()?.sharing ?? null;
export const sharingHomeUrlProp = () => invocation.getStore()?.sharingHomeUrl;
export const sharingProof = (): unknown => invocation.getStore()?.sharingProof;

/**
 * Set on service-binding calls (by BrokerGate or tenantBrokerBinding) so the
 * broker charges per-install rate limits instead of one shared "ip:unknown"
 * bucket (packages/broker-core/src/core.ts rateKeyOf).
 */
export const GATE_INSTALL_HEADER = "x-oa-gate-install";

/** Shared-Worker auth broker binding forwarded into per-tenant Env (#6219). */
export type BrokerBinding = Pick<Env, "BROKER">;

/** Reads the raw auth-broker binding for memo invalidation in multitenant/env.ts. */
export function rawBrokerBinding(env: BrokerBinding): Fetcher | undefined {
  return env.BROKER;
}

/**
 * Wraps a shared Worker's `BROKER` service binding for one tenant install so
 * every forwarded request carries `x-oa-gate-install: <installId>`. Without
 * that header, service-binding calls lack `cf-connecting-ip` and would all
 * collide on the broker's shared `"ip:unknown"` rate-limit bucket (#6219).
 */
export function tenantBrokerBinding(
  base: BrokerBinding,
  installId: string,
): BrokerBinding {
  const broker = base.BROKER;
  if (!broker) return {};
  return {
    BROKER: {
      fetch(input: RequestInfo | URL, init?: RequestInit) {
        const req =
          input instanceof Request && init === undefined
            ? input
            : new Request(input, init);
        const headers = new Headers(req.headers);
        headers.delete("cf-connecting-ip");
        headers.set(GATE_INSTALL_HEADER, installId);
        return broker.fetch(new Request(req, { headers }));
      },
    } as Fetcher,
  };
}

const bindingOf = (env: Env, which: BrokerName): Fetcher | undefined =>
  which === "auth" ? env.BROKER : env.DIRECTORY_BROKER;

/**
 * The transport brokerFetch would use for `which` right now, or null when
 * none may be used (hosted, no binding, no props: fail closed).
 */
export function brokerTransportKind(
  env: Env,
  which: BrokerName,
): BrokerTransportKind | null {
  const gate = invocation.getStore()?.[which];
  const binding = bindingOf(env, which);
  if (env.HOSTED === "1") {
    if (gate) return "props";
    if (binding) return "binding";
    return null;
  }
  if (binding) return "binding";
  if (gate) return "props";
  return "https";
}

/** No way to reach the broker: hosted, without a binding or props. */
export class BrokerUnavailableError extends Error {
  constructor(public broker: BrokerName) {
    super(`${broker} broker unavailable`);
    this.name = "BrokerUnavailableError";
  }
}

/**
 * The platform's gate refused the request before the broker saw it: marked
 * `x-oa-gate: 1`, with its own JSON `error` (404, 415, 413, 400, 403, or 500
 * when props are misconfigured). Never a 401: that is always the broker's.
 */
export class BrokerGateRefusedError extends Error {
  constructor(
    public broker: BrokerName,
    public status: number,
    public error: string,
  ) {
    super(`${broker} broker gate refused: ${status} ${error}`);
    this.name = "BrokerGateRefusedError";
  }
}

/** The header the gate sets on its own refusals (never on a broker answer). */
export const GATE_HEADER = "x-oa-gate";

/** The gate's refusal codes (platform BrokerGate, #720), read only under GATE_HEADER. */
export const GATE_ERRORS: ReadonlySet<string> = new Set([
  "gate_misconfigured",
  "not_found",
  "install_mismatch",
  "json_only",
  "bad_json",
  "bad_body",
  "too_large",
]);

/**
 * A props-transport answer that is the gate's refusal, not the broker's:
 * keyed on GATE_HEADER only, so a broker's own error (its 404 not_found
 * included) always passes through. The code names the refusal ("gate" when
 * it isn't one of GATE_ERRORS).
 */
async function gateRefusal(res: Response): Promise<string | null> {
  if (res.ok || res.headers.get(GATE_HEADER) !== "1") return null;
  try {
    const out = (await res.clone().json()) as { error?: unknown } | null;
    const e = out?.error;
    return typeof e === "string" && GATE_ERRORS.has(e) ? e : "gate";
  } catch {
    return "gate";
  }
}

/**
 * The runtime refused the capability itself: a stub used outside the
 * invocation that received it (cross-request I/O) or disconnected. Nothing
 * reached the broker; the next invocation brings a fresh one.
 */
export class BrokerGateStaleError extends Error {
  constructor(public broker: BrokerName) {
    super(`${broker} broker capability is stale`);
    this.name = "BrokerGateStaleError";
  }
}

/** workerd's errors for an I/O object or RPC stub used past its request. */
const STALE_STUB =
  /different request|after (it has been|being) disposed|stub (was |has been )?(disposed|disconnected)|RPC (stub|receiver) .*disconnected|disconnected .*RPC|Network connection lost/i;

export const isStaleStubError = (e: unknown): boolean =>
  e instanceof Error && STALE_STUB.test(e.message);

/**
 * Sends `req` (already addressed to the broker's configured URL and signed)
 * by the first available transport. Throws BrokerUnavailableError when none
 * is (HOSTED=1 never falls back to HTTPS), BrokerGateRefusedError when the
 * platform's gate (props) refused it, and BrokerGateStaleError when the
 * runtime refused a capability used past its invocation.
 */
export async function brokerFetch(
  env: Env,
  which: BrokerName,
  req: Request,
): Promise<Response> {
  const kind = brokerTransportKind(env, which);
  if (kind === "binding") {
    const binding = bindingOf(env, which);
    if (binding) return await binding.fetch(req);
  }
  if (kind === "props") {
    const gate = invocation.getStore()?.[which];
    if (gate) {
      let res: Response;
      try {
        res = await gate.fetch(req);
      } catch (e) {
        if (isStaleStubError(e)) throw new BrokerGateStaleError(which);
        throw e;
      }
      const refused = await gateRefusal(res);
      if (refused === null) return res;
      await res.body?.cancel();
      throw new BrokerGateRefusedError(which, res.status, refused);
    }
  }
  if (env.HOSTED === "1") throw new BrokerUnavailableError(which);
  // Self-host only (unreachable on HOSTED=1, above): public HTTPS.
  return fetch(req);
}
