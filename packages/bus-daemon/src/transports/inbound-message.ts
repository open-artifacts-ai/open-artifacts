import {
  messageHeader,
  neutralizeBody,
  stripTerminalControls,
} from "@oa/bus-ipc";
import type { AgentRecord } from "../agents.ts";
import type { Mail } from "../deliver.ts";

/** Preserve bus-generated fetch notices and neutralize ordinary peer text. */
export function inboundMessageText(
  agent: Pick<AgentRecord, "busName" | "global">,
  mail: Mail,
  now?: number,
): string {
  const header = `${messageHeader({
    from: mail.from_name,
    to: agent.busName,
    namespace: mail.namespace,
    global: agent.global,
    ...(mail.sentAt !== undefined ? { sentAt: mail.sentAt } : {}),
    ...(now !== undefined ? { now } : {}),
  })} (msg_id ${mail.msg_id})`;
  return mail.notice
    ? `${header}\n\n${mail.body}`
    : `${header}\n\n${neutralizeBody(stripTerminalControls(mail.body))}`;
}
