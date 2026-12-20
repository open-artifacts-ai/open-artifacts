import { BusNameSchema, WireNamespaceSchema } from "@oa/bus-protocol";
import { AI_TOOL_SEARCH_FLAG, HOSTED_AI_FLAG } from "@oa/shared";
import { z } from "zod";
import { canConnect } from "../auth/agents.js";
import type { Env } from "../env.js";
import { runtimeFlags } from "../flags/index.js";
import { mintHostedAiJobCaller } from "../page-reads/index.js";
import { busOn } from "../services/bus.js";

export const MAX_BUS_SENDS = 3;
export const MAX_BUS_HOPS = 2;
export const BUS_TEXT_LIMIT = 8000;
export const BUS_ROUTE_TTL = 60 * 60_000;
export const MAX_BUS_ROUTES = 64;
export const MAX_PEER_TURNS = 2;
export const MAX_TOTAL_PEER_TURNS = 6;
export const BUS_ACK =
  /^(?:ack|acknowledged|thanks|thank you|received|got it|ok|okay)[.! ]*$/i;

export const BusSend = z.strictObject({
  to: BusNameSchema,
  to_namespace: WireNamespaceSchema.optional(),
  text: z
    .string()
    .trim()
    .min(1)
    .max(BUS_TEXT_LIMIT)
    .refine((s) => !BUS_ACK.test(s))
    .refine((s) => !/[\uD800-\uDFFF]/u.test(s)),
});
export type BusSend = z.infer<typeof BusSend>;

export type BusRoster = {
  ok: true;
  agents: { name: string; namespace: string; state: string }[];
  roles: { name: string; namespace: string }[];
};
export type BusReceipt =
  | { ok: false; error: string }
  | { ok: true; msg_id: string; to: string; namespace: string; state: string };

export type BusPeerMessage = {
  from: string;
  senderId: string;
  namespace: string;
  text: string;
  hop: number;
  chainId: string;
};

export type BusAdmission =
  | "accepted"
  | "uncorrelated"
  | "unavailable"
  | "rate_limited"
  | "insufficient_credits"
  | "hop_limit";

export async function busCaller(env: Env, userId: string, extended = false) {
  if (!env.ASSISTANT_AGENT || !busOn(env) || !env.AI?.run) return null;
  const auth = await mintHostedAiJobCaller(env, userId);
  if (!auth || !canConnect(auth.user)) return null;
  const flags = await runtimeFlags(env, auth.user, undefined, {
    allowStale: false,
  });
  return flags[HOSTED_AI_FLAG] && (!extended || flags[AI_TOOL_SEARCH_FLAG])
    ? auth
    : null;
}
