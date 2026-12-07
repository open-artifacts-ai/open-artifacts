import type { BusAgent, BusRole } from "@oa/shared";
import { appName } from "./AgentApp";
import { parseNamespace } from "./namespaces";

/**
 * The short machine name: a host label loses its domain, so
 * "leonardos-macbook-pro.tailb6503e.ts.net" reads as "leonardos-macbook-pro"
 * (#3533 option C). One helper, used everywhere a machine host is shown: the
 * bus keeps the full label, and the details panel shows it under the short one.
 */
export function shortMachine(label: string, fallback = "machine"): string {
  return label.split(".")[0]?.trim() || fallback;
}

/**
 * The short folder: a repository's path loses its host, so
 * "github.com/open-artifacts-ai/open-artifacts" reads as
 * "open-artifacts-ai/open-artifacts" (#3533 option C: "The folder is short.
 * ... with no github.com and no wrap"). Another host keeps its own name, as
 * `shortName` does, and a plain folder keeps its own.
 */
export function shortFolder(ns: string, fallback = "folder"): string {
  const p = parseNamespace(ns);
  if (p.kind === "folder") return p.ns.trim() || fallback;
  return `${p.owner}/${p.repo}`;
}

/** Older hubs may only know the routing address. Never use a role as its own holder. */
export function roleHolderLabel(role?: BusRole, agent?: BusAgent): string {
  const roleName = role?.name ?? agent?.role;
  const privateRoute =
    role?.privateSessionName || agent?.privateSessionName || agent?.pendingRole;
  const sessionName = privateRoute
    ? undefined
    : (agent?.sessionName ?? role?.sessionName);
  const name =
    sessionName ??
    (privateRoute || (agent?.handedOver && !agent.unnamed)
      ? undefined
      : (agent?.name ?? role?.holderName));
  if (name && name.toLowerCase() !== roleName?.toLowerCase()) return name;
  const kind = role?.kind ?? role?.awayKind;
  const app = agent ?? (kind ? { kind, product: role?.product } : undefined);
  const fallback = app && appName(app);
  return fallback && fallback.toLowerCase() !== roleName?.toLowerCase()
    ? fallback
    : "Session";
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
