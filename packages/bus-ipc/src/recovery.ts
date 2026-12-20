import { BUS_CMD } from "@oa/bus-protocol";

export const SESSION_CHECK = `Run \`${BUS_CMD} status\`. If this session is still missing, ask the user to run \`${BUS_CMD} install\` and restart the session.`;

/** Fixed recovery instructions. A raw socket error, refusal or config may contain credentials. */
export const BUS_RECOVERY = {
  stopped: `The bus daemon is not running. Run \`${BUS_CMD} daemon start\` in a separate terminal. If it won't start, run \`${BUS_CMD} doctor\`.`,
  daemon: `The bus daemon did not respond. Run \`${BUS_CMD} doctor\` to check the connection.`,
  instance: `The bus daemon cannot reach this Open Artifacts instance. Run \`${BUS_CMD} doctor\` to check the connection.`,
  revoked: `This machine's access to Open Artifacts was revoked. Ask the user to run \`${BUS_CMD} install\` to re-approve it.`,
  secondaryRevoked: `This instance revoked this machine's access. Ask the user to run \`${BUS_CMD} login --instance <url>\` with that instance's address to re-approve it.`,
  unregistered: `The bus has not registered this session yet. ${SESSION_CHECK}`,
  invalid: `The bus could not process this request. Check the tool arguments and run \`${BUS_CMD} doctor\` if it persists.`,
} as const;

export type UnmappedFolder = { cwd: string; instances: string[] };

/** Older daemons only report the fact that the folder is unmapped. */
export const LEGACY_UNMAPPED = `This folder is not connected to a bus instance. Run ${BUS_CMD} use in this folder.`;

export function unmappedFolderText(folder?: UnmappedFolder): string {
  const where = folder
    ? `The folder ${JSON.stringify(folder.cwd)}`
    : "This folder";
  const setup = !folder
    ? ""
    : folder.instances.length
      ? folder.instances.length === 1
        ? ` The configured instance is ${folder.instances[0]}.`
        : ` The configured instances are ${new Intl.ListFormat("en").format(folder.instances)}.`
      : ` No instances are configured. Run \`${BUS_CMD} install\` first.`;
  return `${where} is not mapped to an Open Artifacts instance.${setup} Ask the user to run \`${BUS_CMD} use <instance>\` in this folder, or start the session in a connected folder listed by \`${BUS_CMD} status --instances\`. To reach agents in another project on the same instance, run \`${BUS_CMD} link . <other-folder>\`.`;
}

/** Draft copy (Design to confirm): what an agent the hub refused to register sees, per cap. */
export const MACHINE_CAP_COPY =
  "This machine has too many agents on the bus right now. Close a session you no longer need; this one retries in a few minutes.";
export const MEMBER_CAP_COPY =
  "Your bus has too many agents right now. Close a session you no longer need; this one retries in a few minutes.";

/** What an agent sees when a follow cannot reach a hub that supports it. */
export const FOLLOW_COPY = {
  down: BUS_RECOVERY.instance,
  old_hub:
    "This Open Artifacts hub is too old to follow artifacts. Ask the user to update it.",
} as const;

export type AgentCap = "machine" | "member";
export const CAP_COPY: Record<AgentCap, string> = {
  machine: MACHINE_CAP_COPY,
  member: MEMBER_CAP_COPY,
};

/** What an agent sees for each way the proposal can fail. Plain words; nothing changed. */
export const REACH_COPY = {
  down: BUS_RECOVERY.instance,
  unauthorized:
    "The hub did not accept this machine's token. Ask the user to run oa-bus login. Nothing changed.",
  old_hub:
    "This Open Artifacts hub is too old to ask for reach. Ask the user to update it. Nothing changed.",
  bad_reply:
    "The hub gave an answer this oa-bus could not use. Nothing changed. Ask the user to update oa-bus.",
  no_role:
    "You hold no role, so there is nothing to extend. Ask the person to give you a role first, then ask again. Nothing changed.",
  ambiguous:
    "You hold more than one role, so it is not clear which should reach. Nothing changed. Ask the person to leave you one role.",
  rate_limited:
    "This machine asked for too many reach changes. Nothing changed. Try again later.",
  proposal_limit:
    "Too many reach changes are waiting for the person. Nothing changed. They can confirm or let them expire, then you can ask again.",
  no_bus:
    "The hub has no connected machine for this person yet. Run `oa-bus doctor`.",
  refused: "The hub refused the request. Nothing changed. Run `oa-bus doctor`.",
  bad_namespaces:
    "The hub did not accept those namespaces. Your role already reaches its own namespace, so name only other namespaces, as list_agents shows them. Nothing changed.",
} as const;

/**
 * The tool namespace Codex gives our MCP entry: `mcp__<entry name>`, so the
 * installer must write exactly `[mcp_servers.oa_bus]`.
 */
export const CODEX_TOOL_NAMESPACE = "mcp__oa_bus";

/**
 * Refusal reasons for a codex hello (Design-approved copy). The adapter shows
 * each as "Open Artifacts bus did not accept this thread: <reason>".
 */
export const CODEX_REFUSALS = {
  notCodex: "it is not running under Codex.",
  /** `ps` timed out or could not run: unknown, not "not Codex". Retryable. */
  procUnknown:
    "the bus could not check the process in time. Call the tool again.",
  restarted: "Codex restarted. Call the tool again.",
  lockMissing: "the Codex writer lock file is missing. Call the tool again.",
  lockUnknown:
    "the bus could not verify the Codex writer lock. Call the tool again.",
  notLoaded: "no matching Codex writer lock was found. Call the tool again.",
  callNotFound:
    "this call is not an open Open Artifacts bus call in the thread. Call the tool again.",
  /** An open code-mode exec in this turn that did not name an Open Artifacts bus tool literally (a lookup such as `tools[name]`). */
  dynamicLookup: `Call the bus tool by its exact name, for example tools.${CODEX_TOOL_NAMESPACE}__self(), not through a dynamic lookup.`,
  subagent:
    "only the main Codex thread can use Open Artifacts bus, not a subagent.",
  oneExec:
    "Only self, list_agents and following can share a Codex exec. Run each other bus call, including fetch, in its own exec.",
} as const;

/** Used by T3 Code token checks, daemon event keys, and adapter refusal handling. */
export const T3CODE_TOKEN_BINDING_ERRORS = {
  t3code_token_unbound:
    "t3code-token.json is not bound to a verified T3 Code origin or instance. Run 'oa-bus install --t3code-oauth'",
  t3code_token_origin_mismatch:
    "t3code-token.json origin does not match running T3 Code server. Run 'oa-bus install --t3code-oauth'",
  t3code_token_home_mismatch:
    "t3code-token.json instance home does not match T3CODE_HOME. Run 'oa-bus install --t3code-oauth'",
} as const;

/** Canonical T3 Code refusal messages shared between daemon attestation and adapters. */
export const T3CODE_REFUSALS = {
  t3code_windows_listener:
    "Windows cannot verify the T3 Code listener. Run T3 Code and oa-bus together on Linux or macOS.",
  ...T3CODE_TOKEN_BINDING_ERRORS,
  t3code_bad_ref: "T3 Code hello agent_ref must be t3code:<threadId>",
  t3code_thread_id_mismatch: "T3 Code hello thread_id mismatch",
  t3code_session_id_mismatch: "T3 Code hello session_id mismatch",
  t3code_missing_codex_meta:
    "T3 Code Codex hello is missing Codex identity metadata",
  t3code_not_running:
    "T3 Code server is not running (missing server-runtime.json)",
  t3code_not_running_short: "T3 Code server is not running",
  t3code_not_descendant:
    "caller is not a descendant of the T3 Code server process",
  t3code_env_unreadable:
    "could not verify caller process T3CODE_THREAD_ID environment",
  t3code_thread_mismatch:
    "caller process T3CODE_THREAD_ID does not match claimed T3 Code thread",
  t3code_token_missing:
    "T3 Code session token is missing. Run 'oa-bus install --t3code-oauth'",
  t3code_token_rejected:
    "T3 Code session token was rejected. Run 'oa-bus install --t3code-oauth'",
  t3code_thread_not_found: "T3 Code thread was not found",
  t3code_cwd_mismatch:
    "caller working directory does not match T3 Code thread workspace",
  t3code_proc_cwd_mismatch:
    "caller process cwd does not match T3 Code thread workspace",
  t3code_no_workspace:
    "could not resolve the T3 Code thread's workspace (no worktreePath, and its project's workspaceRoot was not found)",
} as const;

/** Additional static T3 Code token file refusals surfaced verbatim to the user. */
export const T3CODE_EXTRA_REFUSALS = [
  "t3code-token.json must have mode 0600 (run chmod 600)",
  "t3code-token.json is not bound to T3CODE_HOME. Run 'oa-bus install --t3code-oauth'",
] as const;
