import {
  callTool,
  detectT3CodeThread,
  TOOLS,
  type ToolResult,
  t3codeHello,
} from "@oa/bus-adapter-claude-code";
import {
  ADAPTER_CAPS,
  CLIENT_VERSION,
  type DaemonClient,
  Hello,
} from "@oa/bus-ipc";
import { LIMITS } from "@oa/bus-protocol";
import {
  type OpenCodeSession,
  opencodeApi,
  type RootDeps,
  rootSession,
} from "./session.ts";

export { TOOLS, type ToolResult };

/** OpenCode sets this on every tools/call; the model does not control it. */
export const SESSION_META = "ai.opencode/sessionID";

/** OpenCode's placeholder until it titles a session: no name at all. */
const UNTITLED = /^New session - /;

/**
 * The session title as typed, like Pi's and OpenClaw's (#1703, #1704): control
 * characters stripped, trimmed, cut to the 64-character cap without splitting a
 * surrogate pair; `opencode` when the title is a placeholder or nothing is
 * left. Not lowercased and not slugged: the hub's own rules shape a name
 * (`candidateName`), and only the identity key is case-folded.
 */
export function nameOf(title: string | null): string {
  if (!title || UNTITLED.test(title)) return "opencode";
  // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping them is the point
  let cut = title.replace(/[\u0000-\u001f\u007f-\u009f]/g, "").trim();
  cut = cut.slice(0, LIMITS.maxBusNameChars);
  const last = cut.charCodeAt(cut.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
  cut = (cut as string & { toWellFormed(): string }).toWellFormed().trim();
  return cut || "opencode";
}

const text = (t: string): ToolResult => ({
  content: [{ type: "text", text: t }],
  isError: true,
});

/**
 * The hello for one call's session. `agent_ref` is the root conversation; the
 * attestation names the calling session. `session.directory` must be set.
 */
export function helloFor(
  sessionId: string,
  session: OpenCodeSession,
  caps: string[],
): Hello {
  return Hello.parse({
    v: 1,
    id: "hello",
    type: "hello",
    kind: "opencode",
    client_version: CLIENT_VERSION,
    agent_ref: session.root,
    pid: process.pid,
    cwd: session.directory,
    proposed_name: nameOf(session.title),
    caps,
    attest: { session_id: sessionId },
  });
}

/** Resolve each stdio MCP call independently because an OpenCode service hosts many TUIs. */
export async function openCodeLinkHello(
  id: string,
  deps: RootDeps = { api: opencodeApi },
): Promise<Hello | undefined> {
  const session = await rootSession(id, deps);
  return session?.directory
    ? helloFor(id, session, [ADAPTER_CAPS.link, ADAPTER_CAPS.linkOrigin])
    : undefined;
}

/**
 * One OpenCode service hosts every session's MCP calls, so identity is per
 * call: `_meta`'s session id, mapped to its root. Tool arguments never name
 * the sender. One daemon connection per call, closed after it.
 */
export async function handleToolCall(input: {
  name: string;
  args: Record<string, unknown>;
  meta: Record<string, unknown> | undefined;
  connect: (hello: Hello) => Promise<DaemonClient>;
  resolve: (sessionId: string) => Promise<OpenCodeSession | null>;
  /** Aborted when OpenCode cancels the call. */
  signal?: AbortSignal;
  env?: Record<string, string | undefined>;
  cwd?: string;
}): Promise<ToolResult> {
  try {
    const t3 = detectT3CodeThread(input.env ?? process.env);
    let hello: Hello;
    if (t3) {
      const t3h = t3codeHello({
        threadId: t3.threadId,
        pid: process.pid,
        cwd: input.cwd ?? process.cwd(),
        provider: "opencode",
      });
      if (!t3h)
        return text("oa-bus: invalid T3CODE_THREAD_ID for T3 Code identity.");
      hello = t3h;
    } else {
      const sessionId = input.meta?.[SESSION_META];
      if (typeof sessionId !== "string" || !sessionId)
        return text("oa-bus: this OpenCode version did not send a session id.");
      const session = await input.resolve(sessionId);
      if (!session)
        return text(`oa-bus: OpenCode could not find session ${sessionId}.`);
      if (!session.directory)
        return text(
          `oa-bus: OpenCode did not say which directory session ${session.root} is in.`,
        );
      hello = helloFor(sessionId, session, [
        ADAPTER_CAPS.mailbox,
        ADAPTER_CAPS.pending,
        ADAPTER_CAPS.follow,
        ADAPTER_CAPS.reach,
      ]);
    }
    let client: DaemonClient;
    try {
      client = await input.connect(hello);
    } catch (e) {
      return text(
        `oa-bus: the daemon did not accept this session (${e instanceof Error ? e.message : String(e)}).`,
      );
    }
    try {
      return await callTool(input.name, input.args, client, input.signal);
    } finally {
      client.close();
    }
  } catch (e) {
    // The service is shared by every session: a throw here would take them all.
    return text(`oa-bus: ${e instanceof Error ? e.message : String(e)}`);
  }
}
