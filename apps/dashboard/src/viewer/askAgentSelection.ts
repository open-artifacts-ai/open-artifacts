import type { ArtifactAgent } from "@oa/shared";
import { useState } from "react";
import { isHostedAiAgent } from "../api/ai";
import { useMePassiveQuery } from "../api/useFlag";

type Choice =
  | { kind: "default" }
  | { kind: "agent"; key: string; name: string }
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

export function pickDefaultAgent(
  live: readonly ArtifactAgent[],
  pageKey?: string | null,
  lastKey?: string | null,
) {
  // pageAgentFor resolves role holders and explicit link overrides. Display
  // names (including lastAgent) are not unique across owners.
  return (
    live.find((a) => a.key === pageKey) ??
    live.find((a) => a.key === lastKey) ??
    live.find(isHostedAiAgent) ??
    live[0] ??
    null
  );
}

function readLast(key: string | null) {
  try {
    return key ? window.localStorage.getItem(key) : null;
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
    last: string | null;
  }>(() => ({
    artifactId,
    key,
    choice: { kind: "default" },
    last: readLast(key),
  }));
  if (
    state.artifactId !== artifactId ||
    state.key !== key ||
    (!allowed && state.choice.kind !== "default")
  ) {
    setState({
      artifactId,
      key,
      choice: { kind: "default" },
      last: readLast(key),
    });
  }
  function setChoice(choice: Choice) {
    setState({ ...state, choice });
    if (key && choice.kind === "agent") {
      try {
        window.localStorage.setItem(key, choice.key);
      } catch {
        /* Private browsing can disable storage. */
      }
    }
  }
  return { choice: state.choice, setChoice, last: state.last };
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
    const targetAgent = live.find((a) => a.key === choice.key) ?? null;
    return { targetAgent, pickedOffline: settled && !targetAgent };
  }
  return {
    targetAgent: pickDefaultAgent(live, pageKey, last),
    pickedOffline: false,
  };
}
