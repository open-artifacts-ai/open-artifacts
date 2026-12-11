import type { Item as InboxItem } from "../foryou/contract";

/** Who asked: person or agent, and for whom when an agent acts for someone. */
export function askerLabel(actor: InboxItem["actor"]): string {
  if (!actor) return "Someone";
  if (actor.kind === "agent" && actor.for)
    return `${actor.name} for ${actor.for}`;
  return actor.name;
}
