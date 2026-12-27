// #6043: parse and resolve explicit outbound @mentions from the Library composer
// against the member's own bus roster (roles first, role-wins-on-collision,
// explicitly named live agents second, never auto-named handles).
import { isFallbackName } from "@oa/bus-protocol";
import { type BusAgent, type BusRole, HOSTED_AI_AGENT_NAME } from "@oa/shared";
import { isDefaultAgentName } from "../bus/default-names.js";
import { ApiError } from "../http/errors.js";
import type { BusView } from "../services/bus.js";

/** Maximum distinct peer agent targets a single Library message may route to. */
export const MAX_LIBRARY_MENTION_TARGETS = 5;

const ASSISTANT_LNAME = HOSTED_AI_AGENT_NAME.toLowerCase();
const BEFORE_MENTION_RE = /[\s([{"'“‘]/;
const AFTER_MENTION_RE = /^(?:\.+)?(?=$|[\s,;:!?)\]}"”’])/;
const QUOTED_DOUBLE_RE = /^"([^"\r\n]{1,64})"(?=$|[\s,;:!?.)\]}'"”’])/;
const QUOTED_SINGLE_RE = /^'([^'\r\n]{1,64})'(?=$|[\s,;:!?.)\]}'"”’])/;
const UNQUOTED_TOKEN_RE = /^([A-Za-z0-9][A-Za-z0-9._-]*)(?=$|[\s,;:!?)\]}"”’])/;

export type MentionSite =
  | { kind: "quoted"; name: string }
  | { kind: "unquoted"; token: string; rest: string };

export type ResolvedLibraryTarget = {
  kind: "role" | "agent";
  name: string;
  namespace: string;
  agentId?: string;
};

/** Replace fenced code blocks and inline code spans with same-length spaces. */
function maskCode(prompt: string): string {
  return prompt
    .replace(/```[\s\S]*?```/g, (m) => " ".repeat(m.length))
    .replace(/`[^`\r\n]+`/g, (m) => " ".repeat(m.length));
}

/**
 * Extracts explicit non-@Assistant @mention sites from a user prompt.
 * Ignores email addresses, npm-style @scope/pkg tokens, code spans/blocks,
 * and @Assistant (case-insensitive).
 */
export function extractLibraryMentionSites(prompt: string): MentionSite[] {
  if (!prompt.includes("@")) return [];
  const masked = maskCode(prompt);
  const sites: MentionSite[] = [];
  for (let i = 0; i < masked.length; i++) {
    if (masked[i] !== "@") continue;
    if (i > 0 && !BEFORE_MENTION_RE.test(masked[i - 1] ?? "")) continue;
    const rest = masked.slice(i + 1);
    const quoted = QUOTED_DOUBLE_RE.exec(rest) ?? QUOTED_SINGLE_RE.exec(rest);
    if (quoted) {
      const name = (quoted[1] ?? "").trim();
      i += quoted[0].length;
      if (name && name.toLowerCase() !== ASSISTANT_LNAME) {
        sites.push({ kind: "quoted", name });
      }
      continue;
    }
    const tokenMatch = UNQUOTED_TOKEN_RE.exec(rest);
    if (!tokenMatch) continue;
    const rawToken = tokenMatch[1] ?? "";
    const token = rawToken.replace(/\.+$/, "");
    i += rawToken.length;
    if (token && token.toLowerCase() !== ASSISTANT_LNAME) {
      sites.push({ kind: "unquoted", token, rest });
    }
  }
  return sites;
}

/** True when an agent only carries an unnamed or harness-default handle. */
export function isAutoNamedBusAgent(
  a: Pick<BusAgent, "name" | "kind" | "unnamed">,
): boolean {
  return (
    a.unnamed === true ||
    isFallbackName(a.name, a.kind) ||
    isDefaultAgentName(a.name, a.kind, false)
  );
}

/** True when a non-role bus agent is explicitly named, live, and addressable. */
export function isEligibleNamedLiveAgent(a: BusAgent): boolean {
  return (
    a.state === "live" &&
    !isAutoNamedBusAgent(a) &&
    a.handedOver !== true &&
    a.pendingRole === undefined &&
    a.privateSessionName !== true
  );
}

function matchMultiWordName(
  rest: string,
  candidates: readonly string[],
): string | null {
  const restLower = rest.toLowerCase();
  for (const cand of candidates) {
    if (rest.length < cand.length) continue;
    if (!restLower.startsWith(cand.toLowerCase())) continue;
    if (AFTER_MENTION_RE.test(rest.slice(cand.length))) return cand;
  }
  return null;
}

/**
 * Resolves explicit Library @mention sites against the member's bus snapshot.
 *
 * Precedence & invariants:
 * 1. Explicit roles (`!role.autoName`) always win on name collision over any agent.
 * 2. Explicitly named live agents match second; auto-named/unnamed handles are rejected.
 * 3. Offline, vacant, ambiguous, auto-named, or unknown targets fail closed with a
 *    clear 409 ApiError (never silently dropped or sent to @Assistant).
 * 4. Duplicate mentions pointing to the same target/agent are deduplicated cleanly.
 */
export function resolveLibraryMentions(
  sites: readonly MentionSite[],
  view: Pick<BusView, "agents" | "roles" | "live">,
): ResolvedLibraryTarget[] {
  if (sites.length === 0) return [];
  if (!view.live) {
    throw new ApiError(
      "conflict",
      "Couldn't reach your agents right now. Try again in a moment.",
    );
  }

  const explicitRoles: BusRole[] = (view.roles ?? []).filter(
    (r) => !r.autoName,
  );
  const eligibleLiveAgents = view.agents.filter(isEligibleNamedLiveAgent);
  const offlineNamedAgents = view.agents.filter(
    (a) =>
      a.state !== "live" &&
      !isAutoNamedBusAgent(a) &&
      a.handedOver !== true &&
      a.pendingRole === undefined &&
      a.privateSessionName !== true,
  );
  const autoNamedAgents = view.agents.filter(
    (a) => isAutoNamedBusAgent(a) && a.privateSessionName !== true,
  );

  // Longest-first multi-word candidate names so unquoted "@OA Design ..." works.
  const multiWordCandidates = [
    ...new Set([
      ...explicitRoles.map((r) => r.name),
      ...eligibleLiveAgents.map((a) => a.name),
      ...offlineNamedAgents.map((a) => a.name),
    ]),
  ]
    .filter((name) => name.includes(" "))
    .sort((a, b) => b.length - a.length);

  const targets: ResolvedLibraryTarget[] = [];
  const seen = new Set<string>();

  for (const site of sites) {
    const queryName =
      site.kind === "quoted"
        ? site.name
        : (matchMultiWordName(site.rest, multiWordCandidates) ?? site.token);
    const lname = queryName.toLowerCase();

    // 1. Explicit roles first: Role ALWAYS wins on name collision.
    const roleMatches = explicitRoles.filter(
      (r) => r.name.toLowerCase() === lname,
    );
    if (roleMatches.length > 1) {
      throw new ApiError(
        "conflict",
        `Multiple roles are named @${roleMatches[0]?.name ?? queryName} across your projects.`,
      );
    }
    if (roleMatches.length === 1) {
      const role = roleMatches[0];
      if (role.awayHolder) {
        throw new ApiError(
          "conflict",
          `@${role.name} is offline right now and can't receive messages.`,
        );
      }
      if (role.vacant) {
        throw new ApiError(
          "conflict",
          `@${role.name} has no active agent assigned right now.`,
        );
      }
      const dedupeKey = role.agentId
        ? `id:${role.agentId}`
        : `addr:${role.namespace}\0${role.name.toLowerCase()}`;
      if (!seen.has(dedupeKey)) {
        seen.add(dedupeKey);
        targets.push({
          kind: "role",
          name: role.name,
          namespace: role.namespace,
          ...(role.agentId ? { agentId: role.agentId } : {}),
        });
      }
      continue;
    }

    // 2. Explicitly named live agents second (never auto-named/unnamed handles).
    const liveMatches = eligibleLiveAgents.filter(
      (a) => a.name.toLowerCase() === lname,
    );
    if (liveMatches.length > 1) {
      throw new ApiError(
        "conflict",
        `Multiple live agents are named @${liveMatches[0]?.name ?? queryName} across your projects.`,
      );
    }
    if (liveMatches.length === 1) {
      const agent = liveMatches[0];
      const dedupeKey = `id:${agent.id}`;
      if (!seen.has(dedupeKey)) {
        seen.add(dedupeKey);
        targets.push({
          kind: "agent",
          name: agent.name,
          namespace: agent.namespace,
          agentId: agent.id,
        });
      }
      continue;
    }

    // 3. Truthful non-silent errors for offline, auto-named, or unknown mentions.
    const offline = offlineNamedAgents.find(
      (a) => a.name.toLowerCase() === lname,
    );
    if (offline) {
      throw new ApiError(
        "conflict",
        `@${offline.name} is offline right now and can't receive messages.`,
      );
    }
    const autoNamed = autoNamedAgents.find(
      (a) => a.name.toLowerCase() === lname,
    );
    if (autoNamed) {
      throw new ApiError(
        "conflict",
        `@${queryName} isn't a named agent or role. Only roles and explicitly named live agents can be messaged here.`,
      );
    }
    throw new ApiError(
      "conflict",
      `No agent or role named @${queryName} was found. Check the name or see your connected agents.`,
    );
  }

  if (targets.length > MAX_LIBRARY_MENTION_TARGETS) {
    throw new ApiError(
      "bad_request",
      `You can message up to ${MAX_LIBRARY_MENTION_TARGETS} agents at once.`,
    );
  }
  return targets;
}

/**
 * If an explicit `to` recipient omits `namespace` (e.g. "Reply to Runtime"),
 * resolve a unique reachable explicit role so Role still wins on collision.
 */
export function resolveRoleNamespaceForDirectTarget(
  to: { name: string; namespace?: string },
  view: Pick<BusView, "roles" | "live">,
): { name: string; namespace?: string } {
  if (to.namespace || !view.live) return to;
  const lname = to.name.toLowerCase();
  const roles = (view.roles ?? []).filter(
    (r) => !r.autoName && r.name.toLowerCase() === lname,
  );
  if (roles.length === 1 && !roles[0].vacant && !roles[0].awayHolder) {
    return { name: roles[0].name, namespace: roles[0].namespace };
  }
  return to;
}
