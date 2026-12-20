import { BusNameSchema, WireNamespaceSchema } from "@oa/bus-protocol";
import { z } from "zod";
import { canConnect } from "../auth/agents.js";
import type { Env } from "../env.js";
import { mintHostedAiJobCaller } from "../page-reads/index.js";
import { busOn } from "../services/bus.js";
import { isHostedAiEnabled } from "./identity.js";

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

export async function busCaller(env: Env, userId: string) {
  if (!env.ASSISTANT_AGENT || !busOn(env) || !env.AI?.run) return null;
  const auth = await mintHostedAiJobCaller(env, userId);
  return auth &&
    canConnect(auth.user) &&
    (await isHostedAiEnabled(env, auth.user))
    ? auth
    : null;
}
