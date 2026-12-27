import {
  type AgentStatus,
  BUS_TOOL_DEFS,
  BusNameSchema,
  ReplaceKeySchema,
  WireNamespaceSchema,
} from "@oa/bus-protocol";
import { AI_TOOL_SEARCH_FLAG, HOSTED_AI_FLAG } from "@oa/shared";
import { z } from "zod";
import { canConnect } from "../auth/agents.js";
import type { Env } from "../env.js";
import { runtimeFlags } from "../flags/index.js";
import { ApiError } from "../http/errors.js";
import { mintHostedAiJobCaller } from "../page-reads/index.js";
import { busOn } from "../services/bus.js";
import { resolveByokRoute } from "./byok.js";

export const MAX_BUS_SENDS = 3;
export const MAX_BUS_HOPS = 2;
export const BUS_TEXT_LIMIT = 8000;
export const BUS_ROUTE_TTL = 60 * 60_000;
export const MAX_BUS_ROUTES = 64;
export const MAX_PEER_TURNS = 2;
export const MAX_TOTAL_PEER_TURNS = 6;
export const BUS_ACK =
  /^(?:ack|acknowledged|thanks|thank you|received|got it|ok|okay)[.! ]*$/i;

const sendTool = BUS_TOOL_DEFS.find((tool) => tool.name === "send_message");
if (!sendTool) throw new Error("Missing bus send definition");
const sendSchema = sendTool.inputSchema;
const { replace_key, ...ordinary } = sendSchema.properties;
export function sendParameters(replace: boolean) {
  return {
    ...sendSchema,
    properties: {
      ...ordinary,
      text: { ...ordinary.text, maxLength: BUS_TEXT_LIMIT },
      ...(replace
        ? {
            replace_key: {
              ...replace_key,
              description:
                "Use only for progress updates. A key (1-64 letters, digits or . _ : / -) replaces pending mail with the same key to this peer in this thread. It cannot recall a message already seen.",
            },
          }
        : {}),
    },
  };
}

export const BusSend = z.strictObject({
  replace_key: ReplaceKeySchema.optional(),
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
  agents: {
    name: string;
    namespace: string;
    state: string;
    status?: AgentStatus["state"];
    status_label?: string;
    status_at?: string;
  }[];
  roles: { name: string; namespace: string }[];
};
export type BusReceipt =
  | { ok: false; error: string; uncertain?: true; chainId?: string }
  | {
      ok: true;
      msg_id: string;
      to: string;
      namespace: string;
      state: string;
      settled?: false;
      chainId?: string;
    };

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
  if (!env.ASSISTANT_AGENT || !busOn(env)) return null;
  const auth = await mintHostedAiJobCaller(env, userId);
  if (!auth || !canConnect(auth.user)) return null;
  const flags = await runtimeFlags(env, auth.user, undefined, {
    allowStale: false,
  });
  if (!flags[HOSTED_AI_FLAG] || (extended && !flags[AI_TOOL_SEARCH_FLAG]))
    return null;
  let byokRoute: Awaited<ReturnType<typeof resolveByokRoute>>;
  try {
    byokRoute = await resolveByokRoute(env, flags);
  } catch (err) {
    if (err instanceof ApiError && err.code === "plan_read_only") return null;
    throw err;
  }
  if (!env.AI?.run && !byokRoute) return null;
  return auth;
}
