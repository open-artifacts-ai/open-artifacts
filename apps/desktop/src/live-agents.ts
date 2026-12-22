export type LiveAgentState = "working" | "idle";

export interface LiveAgentSummary {
  readonly id: string;
  readonly name: string;
  readonly product: string;
  readonly namespace?: string;
  readonly state: LiveAgentState;
}

export interface LiveAgentsSnapshot {
  readonly count: number;
  readonly agents: readonly LiveAgentSummary[];
}

export const MAX_POPOVER_AGENTS = 5;
export const EMPTY_LIVE_AGENTS: LiveAgentsSnapshot = { count: 0, agents: [] };

const MAX_ID_LEN = 128;
const MAX_LABEL_LEN = 80;
const CONTROL_CHARS_RE = /\p{Cc}+/gu;

const PRODUCT_BY_KIND: Record<string, string> = {
  "claude-code": "Claude Code",
  claude: "Claude Code",
  codex: "Codex",
  opencode: "OpenCode",
  cyberstrike: "CyberStrike",
  pi: "pi",
  omp: "oh-my-pi",
  hermes: "Hermes",
  openclaw: "OpenClaw",
  antigravity: "Antigravity",
  freehand: "FreeHand",
  t3code: "T3 Code",
  "kimi-work": "Kimi Work",
  "kimi-code": "Kimi Code",
  "gemini-cli": "Gemini CLI",
};

function cleanText(value: unknown, maxLen: number): string {
  if (typeof value !== "string") return "";
  return value.replace(CONTROL_CHARS_RE, " ").trim().slice(0, maxLen);
}

function fnv1aHex(input: string, seed: number): string {
  let h = seed >>> 0;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

/**
 * Produces a printable, control-character-free, bounded fallback ID so synthetic
 * IDs round-trip cleanly through `parseLiveAgentSummaries` with zero mutation.
 */
function fallbackAgentId(
  namespace: string,
  name: string,
  kind: string,
): string {
  const encoded = `fb:${encodeURIComponent(namespace)}:${encodeURIComponent(name)}:${encodeURIComponent(kind)}`;
  if (encoded.length <= MAX_ID_LEN) return encoded;
  const raw = JSON.stringify([namespace, name, kind]);
  const digest = `${fnv1aHex(raw, 0x811c9dc5)}${fnv1aHex(raw, 0x9e3779b9)}`;
  const prefixLen = MAX_ID_LEN - digest.length - 4;
  return `fb:${encoded.slice(3, 3 + prefixLen)}:${digest}`;
}

function productLabel(rawProduct: unknown, rawKind: unknown): string {
  const product = cleanText(rawProduct, MAX_LABEL_LEN);
  if (product) return product;
  const kind = cleanText(rawKind, MAX_LABEL_LEN);
  if (!kind) return "";
  return Object.hasOwn(PRODUCT_BY_KIND, kind) ? PRODUCT_BY_KIND[kind] : kind;
}

export function sortLiveAgents(
  agents: readonly LiveAgentSummary[],
): LiveAgentSummary[] {
  return [...agents].sort((a, b) => {
    if (a.state !== b.state) return a.state === "working" ? -1 : 1;
    const byName = a.name.localeCompare(b.name, undefined, {
      sensitivity: "base",
    });
    if (byName !== 0) return byName;
    const byNs = (a.namespace ?? "").localeCompare(
      b.namespace ?? "",
      undefined,
      {
        sensitivity: "base",
      },
    );
    if (byNs !== 0) return byNs;
    return a.id.localeCompare(b.id);
  });
}

/**
 * Parses a GET `/api/v1/bus/agents` roster response into a single deduplicated
 * snapshot so the titlebar count and popover rows always agree (#5235 / #5236).
 */
export function parseLiveAgentsRoster(raw: unknown): LiveAgentsSnapshot {
  if (!raw || typeof raw !== "object") return EMPTY_LIVE_AGENTS;
  const roster = raw as { live?: unknown; agents?: unknown };
  if (roster.live !== true || !Array.isArray(roster.agents)) {
    return EMPTY_LIVE_AGENTS;
  }

  const seen = new Set<string>();
  const deduped: LiveAgentSummary[] = [];
  for (const entry of roster.agents) {
    if (!entry || typeof entry !== "object") continue;
    const agent = entry as Record<string, unknown>;
    if (agent.state !== "live") continue;

    const rawId = cleanText(agent.id, MAX_ID_LEN);
    const namespace = cleanText(agent.namespace, MAX_LABEL_LEN);
    const kind = cleanText(agent.kind, MAX_LABEL_LEN);
    const name =
      cleanText(agent.name, MAX_LABEL_LEN) ||
      cleanText(agent.role, MAX_LABEL_LEN) ||
      kind ||
      "Agent";
    const key = rawId || fallbackAgentId(namespace, name, kind);
    if (seen.has(key)) continue;
    seen.add(key);

    const product = productLabel(agent.product, agent.kind);
    const state: LiveAgentState =
      agent.status === "working" ? "working" : "idle";

    deduped.push({
      id: key,
      name,
      product,
      ...(namespace ? { namespace } : {}),
      state,
    });
  }

  const sorted = sortLiveAgents(deduped);
  return {
    count: sorted.length,
    agents: sorted.slice(0, MAX_POPOVER_AGENTS),
  };
}

/**
 * Sanitizes a `liveAgents` array crossing the IPC bridge into the renderer.
 */
export function parseLiveAgentSummaries(raw: unknown): LiveAgentSummary[] {
  if (!Array.isArray(raw)) return [];
  const out: LiveAgentSummary[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const agent = entry as Record<string, unknown>;
    const name = cleanText(agent.name, MAX_LABEL_LEN);
    if (!name) continue;
    const product = cleanText(agent.product, MAX_LABEL_LEN);
    const namespace = cleanText(agent.namespace, MAX_LABEL_LEN);
    const id =
      cleanText(agent.id, MAX_ID_LEN) ||
      fallbackAgentId(namespace, name, product || String(out.length));
    if (seen.has(id)) continue;
    seen.add(id);
    const state: LiveAgentState =
      agent.state === "working" ? "working" : "idle";
    out.push({
      id,
      name,
      product,
      ...(namespace ? { namespace } : {}),
      state,
    });
  }
  return sortLiveAgents(out).slice(0, MAX_POPOVER_AGENTS);
}

export function sameLiveAgentsSnapshot(
  a: LiveAgentsSnapshot,
  b: LiveAgentsSnapshot,
): boolean {
  if (a.count !== b.count || a.agents.length !== b.agents.length) return false;
  for (let i = 0; i < a.agents.length; i++) {
    const left = a.agents[i];
    const right = b.agents[i];
    if (
      left.id !== right.id ||
      left.name !== right.name ||
      left.product !== right.product ||
      left.namespace !== right.namespace ||
      left.state !== right.state
    ) {
      return false;
    }
  }
  return true;
}
