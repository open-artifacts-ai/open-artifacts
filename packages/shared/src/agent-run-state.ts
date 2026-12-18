import type { AgentRun } from "./agent-actions.js";

// Keep the synchronous iframe entry free of the lazily loaded validators.
export const AGENT_RUN_LIMIT = 50;
export const AGENT_UNAVAILABLE = {
  available: false,
  state: "unavailable",
} as const;

export const agentRunDone = (run: AgentRun): boolean =>
  run.state === "completed" ||
  run.state === "failed" ||
  run.state === "cancelled" ||
  run.state === "gone";
