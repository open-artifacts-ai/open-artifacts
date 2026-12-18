// Like version-api, load the implementation at call time. Both BusHub and
// ArtifactRuntime import the public page API during worker initialization.
export const agentProfile: typeof import("./agent-profile.js").agentProfile =
  async (...args) =>
    await (await import("./agent-profile.js")).agentProfile(...args);
export const pagePublisher: typeof import("./page-publisher.js").pagePublisher =
  async (...args) =>
    await (await import("./page-publisher.js")).pagePublisher(...args);
export const agentAction: typeof import("./agent-actions.js").agentAction =
  async (...args) =>
    await (await import("./agent-actions.js")).agentAction(...args);
export const canReplayAgentAction: typeof import("./agent-actions.js").canReplayAgentAction =
  async (...args) =>
    await (await import("./agent-actions.js")).canReplayAgentAction(...args);
export const settleQueuedAgentAction: typeof import("./agent-actions.js").settleQueuedAgentAction =
  async (...args) =>
    await (await import("./agent-actions.js")).settleQueuedAgentAction(...args);
export const ownedAgentProfile: typeof import("./agent-profile.js").ownedAgentProfile =
  async (...args) =>
    await (await import("./agent-profile.js")).ownedAgentProfile(...args);
