import { deliveredText } from "@oa/bus-ipc";
import type { AgentRecord } from "../agents.ts";
import type { Mail } from "../deliver.ts";

type Recipient = Pick<AgentRecord, "busName" | "global"> & {
  namespace?: string;
};

/** The native and prompt transports bind their retry IDs outside the text. */
export function inboundMessageText(
  agent: Recipient,
  mail: Mail,
  now?: number,
  envelope: "id" | "native" | "prompt" = "id",
): string {
  return deliveredText({
    from: mail.from_name,
    to: agent.busName,
    namespace: mail.namespace,
    toNamespace: agent.namespace,
    global: agent.global,
    sentAt: mail.sentAt,
    now,
    body: mail.body,
    meta: mail.meta,
    notice: mail.notice,
    msgId: envelope === "id" ? mail.msg_id : undefined,
    native: envelope === "native",
  });
}
