import { type ArtifactAgent, HOSTED_AI_AGENT_KEY } from "@oa/shared";
import { useState } from "react";
import { z } from "zod";
import { isHostedAiAgent } from "../api/ai";
import { useMePassiveQuery } from "../api/useFlag";

type Choice =
  | { kind: "default" }
  | { kind: "agent"; agent: ArtifactAgent }
  | { kind: "teammates" };

export function liveAgentsOf(
  agents: readonly ArtifactAgent[] | undefined,
  hostedAi = true,
) {
  return (agents ?? []).filter(
    (a) =>
      a.online &&
      a.state !== "away" &&
      !a.vacant &&
      a.askState !== "off" &&
      (hostedAi || !isHostedAiAgent(a)),
  );
}

const roleKey = /^role:([1-9A-HJ-NP-Za-km-z]{16}):[0-9a-f]{32}$/;
const sessionKey = /^agent:[0-9a-f]{32}$/;
const savedAgent = z.object({
  version: z.literal(1),
  key: z.union([
    z.literal(HOSTED_AI_AGENT_KEY),
    z.string().regex(roleKey),
    z.string().regex(sessionKey),
  ]),
  owner: z.string().nullable(),
  name: z.string(),
  folder: z.string().nullable(),
  machine: z.string().nullable(),
});
type SavedAgent = z.infer<typeof savedAgent>;

function describeAgent(agent: ArtifactAgent): SavedAgent {
  return {
    version: 1,
    key: isHostedAiAgent(agent) ? HOSTED_AI_AGENT_KEY : agent.key,
    owner: agent.owner ?? null,
    name: agent.name,
    folder: agent.folder ?? null,
    machine: agent.machine ?? null,
  };
}

function matchLast(live: readonly ArtifactAgent[], last?: SavedAgent | null) {
  if (!last) return;
  if (last.key === HOSTED_AI_AGENT_KEY) return live.find(isHostedAiAgent);
  const roleId = roleKey.exec(last.key)?.[1];
  if (roleId) {
    return live.find(
      (a) =>
        (a.owner ?? null) === last.owner && roleKey.exec(a.key)?.[1] === roleId,
    );
  }
  // Session keys are salted per artifact. Only reuse a description if unique.
  const exact = live.find((a) => a.key === last.key);
  if (exact) return exact;
  const matches = live.filter(
    (a) =>
      sessionKey.test(a.key) &&
      (a.owner ?? null) === last.owner &&
      a.name === last.name &&
      (a.folder ?? null) === last.folder &&
      (a.machine ?? null) === last.machine,
  );
  return matches.length === 1 ? matches[0] : undefined;
}

export function pickDefaultAgent(
  live: readonly ArtifactAgent[],
  pageKey?: string | null,
  last?: SavedAgent | null,
) {
  // pageAgentFor resolves role holders and explicit link overrides. Display
  // names (including lastAgent) are not unique across owners.
  return (
    live.find((a) => a.key === pageKey) ??
    matchLast(live, last) ??
    live.find(isHostedAiAgent) ??
    live.find((a) => a.askState === undefined || a.askState === "listening") ??
    live[0] ??
    null
  );
}

function readLast(key: string | null) {
  try {
    const raw = key && window.localStorage.getItem(key);
    return raw ? (savedAgent.safeParse(JSON.parse(raw)).data ?? null) : null;
  } catch {
    return null;
  }
}

// Owned by the page, above the composer that unmounts between prompts.
export function useAskAgentChoice(artifactId: string, allowed: boolean) {
  const me = useMePassiveQuery().data;
  const key =
    allowed && me?.user.id
      ? `oa:ask-agent:${me.instance.appUrl}:${me.user.id}`
      : null;
  const [state, setState] = useState<{
    artifactId: string;
    key: string | null;
    choice: Choice;
    last: SavedAgent | null;
    allowed: boolean;
  }>(() => ({
    artifactId,
    allowed,
    key,
    choice: { kind: "default" },
    last: readLast(key),
  }));
  let next = state;
  if (
    state.artifactId !== artifactId ||
    state.key !== key ||
    state.allowed !== allowed
  ) {
    const hydrating =
      state.artifactId === artifactId &&
      state.allowed &&
      allowed &&
      state.key === null &&
      key !== null;
    next = {
      artifactId,
      allowed,
      key,
      choice: hydrating ? state.choice : { kind: "default" },
      last: readLast(key),
    };
    setState(next);
  }
  function setChoice(choice: Choice) {
    setState((prev) => ({ ...prev, choice }));
    if (key && choice.kind === "agent") {
      try {
        window.localStorage.setItem(
          key,
          JSON.stringify(describeAgent(choice.agent)),
        );
      } catch {
        /* Private browsing can disable storage. */
      }
    }
  }
  return { choice: next.choice, setChoice, last: next.last };
}
export type AskSelection = ReturnType<typeof useAskAgentChoice>;

export function resolveAskTarget(
  { choice, last }: AskSelection,
  live: readonly ArtifactAgent[],
  pageKey: string | undefined,
  settled: boolean,
  unavailable: boolean,
) {
  if (unavailable || choice.kind === "teammates")
    return { targetAgent: null, pickedOffline: false };
  if (choice.kind === "agent") {
    const targetAgent = live.find((a) => a.key === choice.agent.key) ?? null;
    return { targetAgent, pickedOffline: settled && !targetAgent };
  }
  return {
    targetAgent: pickDefaultAgent(live, pageKey, last),
    pickedOffline: false,
  };
}
