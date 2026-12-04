import type { StoredActor, StoredComment } from "../runtime/comments-store.js";
import { type AgentAttr, viaKey } from "./agent-usage.js";

const escRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * A body with each "@<stored name>" of a mention swapped for the
 * name shown (one pass), whatever the case. An "@" inside a word, an email or
 * a URL is not a mention, and a longer name wins over its prefix. A name
 * with more letters after it is masked too, so no bus name stays visible.
 */
export const maskBody = (body: string, pairs: [string, string][]): string => {
  const changed = pairs.filter(([from, to]) => from !== to);
  if (changed.length === 0) return body;
  const re = new RegExp(
    `(?<![\\p{L}\\p{N}_.+\\-/])(?:${changed
      .map(([f]) => `@${escRe(f)}`)
      .sort((x, y) => y.length - x.length)
      .join("|")})`,
    "giu",
  );
  const exact = new Map(changed.map(([f, t]) => [`@${f}`.toLowerCase(), t]));
  return body.replace(re, (m) => {
    const t =
      exact.get(m.toLowerCase()) ??
      changed.find(([f]) => new RegExp(`^@${escRe(f)}$`, "iu").test(m))?.[1];
    return t === undefined ? m : `@${t}`;
  });
};

/** A stored actor a person typed in the web app (#1797); an agent row or an old row is not. */
export const isTyped = (a: StoredActor): boolean =>
  a.kind === "user" && a.typed === true && a.origin !== "copy" && !a.agent;
export function matchesAsker(
  mine: StoredActor["agent"],
  agent: AgentAttr | null,
): boolean {
  if (!mine || !agent) return false;
  if (mine.identity)
    return mine.identity.identityId === agent.identity?.identityId;
  return (
    !agent.identity &&
    mine.name === agent.name &&
    mine.via === (agent.via ? viaKey(agent.via) : null)
  );
}

/** Whether this card records a typed option pick by its asker's own user. */
export function personalPick(c: StoredComment, userId: string | null): boolean {
  const ask = c.ask;
  const answer = ask?.answer;
  return !!(
    answer &&
    !ask.shape &&
    answer.ownWords === undefined &&
    !ask.replacedBy &&
    !ask.withdrawn &&
    isTyped(answer.by) &&
    answer.by.ref === userId &&
    c.author.kind === "user" &&
    c.author.ref === userId
  );
}
