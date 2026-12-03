import type { BusAgent, BusRole } from "@oa/shared";
import { appName } from "./AgentApp";

/**
 * The short machine name: a host label loses its domain, so
 * "leonardos-macbook-pro.tailb6503e.ts.net" reads as "leonardos-macbook-pro"
 * (#3533 option C). One helper, used everywhere a machine host is shown: the
 * bus keeps the full label, and the details panel shows it under the short one.
 */
export function shortMachine(label: string, fallback = "machine"): string {
  return label.split(".")[0]?.trim() || fallback;
}

/** Label the session by its app and machine when its routing name is private. */
export function sessionLabel(agent: BusAgent, withMachine = false): string {
  const machine = shortMachine(agent.machineLabel);
  if (agent.privateSessionName || agent.pendingRole || agent.handedOver)
    return `${appName(agent)} on ${machine}`;
  return withMachine ? `${agent.name} on ${machine}` : agent.name;
}

export function roleHolderLabel(role: BusRole, agent?: BusAgent): string {
  if (role.privateSessionName && !agent?.privateSessionName) return "Session";
  return agent ? sessionLabel(agent) : (role.holderName ?? "Session");
}

const time = (d: Date) =>
  d.toLocaleTimeString("en", { hour: "numeric", minute: "2-digit" });

const sameDay = (a: Date, b: Date) =>
  a.getFullYear() === b.getFullYear() &&
  a.getMonth() === b.getMonth() &&
  a.getDate() === b.getDate();

/** "Oct 21" (", 2025" when not this year). */
export function shortDate(iso: string, now = Date.now()): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const thisYear = d.getFullYear() === new Date(now).getFullYear();
  return d.toLocaleDateString("en", {
    month: "short",
    day: "numeric",
    ...(thisYear ? {} : { year: "numeric" }),
  });
}

/** "today at 9:41 AM", else "Nov 2 at 6:10 PM". */
export function dayTime(iso: string, now = Date.now()): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const day = sameDay(d, new Date(now)) ? "today" : shortDate(iso, now);
  return `${day} at ${time(d)}`;
}
