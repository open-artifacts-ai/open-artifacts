import { randomUUID } from "node:crypto";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  type JSONRPCMessage,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import {
  ADAPTER_CAPS,
  BRIEF_RULES,
  BUS_CMD,
  CLIENT_VERSION,
  connectDaemon,
  type DaemonClient,
  DaemonSilentError,
  deliveredText,
  HelloRefused,
  habitsOff,
  stripTerminalControls,
} from "@oa/bus-ipc";
import { procStartOf } from "@oa/bus-ipc/process-start";
import { daemonFailure } from "./connect.ts";
import { kimiPickupPath, type MailBatch, servePickup } from "./kimi-code.ts";
import { busHome } from "./session.ts";
import { daemonSocketPath, socketDirProblem } from "./socket-path.ts";
import { callTool, TOOLS } from "./tools.ts";

type Kind = "kimi-work" | "kimi-code" | "gemini-cli";
type MailClient = Pick<
  DaemonClient,
  "ack" | "welcome" | "onDeliver" | "onNotice" | "onClose"
>;

/**
 * These clients don't offer a chat injection API. Include mail on the next
 * successful tool response. A discovery request, cancellation or failed write
 * must never acknowledge a message. The daemon accepts late acks on this link.
 */
export class MailTransport extends StdioServerTransport {
  private pending = new Map<string, string>();
  private shown = new Set<string>();
  private notices: string[] = [];
  private writing = false;
  private client?: MailClient;

  listen(client: MailClient) {
    this.client = client;
    client.onNotice((text) => {
      if (this.notices.length < 50)
        this.notices.push(`[oa-bus] ${stripTerminalControls(text)}`);
    });
    client.onDeliver((frame) => {
      const id = frame.msg_id;
      if (this.shown.has(id)) return client.ack(id);
      // Leave overflow at the hub, unacknowledged.
      if (this.pending.size >= 200 || this.pending.has(id)) return;
      this.pending.set(
        id,
        deliveredText({
          from: frame.from_name,
          to: client.welcome.bus_name,
          namespace: frame.namespace,
          toNamespace: client.welcome.namespace,
          global: client.welcome.global,
          ...(frame.sent_at ? { sentAt: Date.parse(frame.sent_at) } : {}),
          body: frame.body ?? "",
          notice: frame.notice,
          meta: frame.meta,
        }),
      );
    });
    client.onClose(() => {
      if (this.client !== client) return;
      // The daemon drops outstanding deliveries when this link closes.
      // Only a new push on the replacement link may be acknowledged there.
      this.client = undefined;
      this.pending.clear();
      this.notices = [];
    });
  }

  /**
   * The next batch of queued mail, for one reader at a time: a tool response,
   * or a hook. Only `commit`, on the same link, acknowledges it.
   */
  take(): MailBatch | undefined {
    const client = this.client;
    if (!client || this.writing || (!this.pending.size && !this.notices.length))
      return undefined;
    // Keep each batch bounded even if the client has been idle for hours.
    const batch = [...this.pending].slice(0, 5);
    const notes = this.notices.slice(0, 5);
    const more =
      this.pending.size > batch.length || this.notices.length > notes.length;
    this.writing = true;
    let open = true;
    const release = () => {
      if (!open) return;
      open = false;
      this.writing = false;
    };
    return {
      texts: [
        ...batch.map(([, text]) => text),
        ...notes,
        ...(more ? ["More bus messages are waiting. Call self again."] : []),
      ],
      release,
      commit: () => {
        if (!open) return;
        release();
        if (client !== this.client) return;
        this.notices.splice(0, notes.length);
        for (const [id] of batch) {
          this.pending.delete(id);
          this.shown.add(id);
          if (this.shown.size > 1000)
            this.shown.delete(this.shown.values().next().value as string);
          client.ack(id);
        }
      },
    };
  }

  override async send(message: JSONRPCMessage) {
    if (
      !("result" in message) ||
      message.result.isError ||
      !Array.isArray(message.result.content)
    )
      return super.send(message);
    const batch = this.take();
    if (!batch) return super.send(message);
    const content = [
      ...message.result.content,
      ...batch.texts.map((text) => ({ type: "text", text })),
    ];
    try {
      await super.send({ ...message, result: { ...message.result, content } });
      batch.commit();
    } finally {
      batch.release();
    }
  }
}

export function formatStdioToolError(error: unknown, home = busHome()): string {
  if (
    error instanceof HelloRefused ||
    error instanceof DaemonSilentError ||
    ["ENOENT", "ECONNREFUSED", "ETIMEDOUT"].includes(
      String((error as NodeJS.ErrnoException | undefined)?.code ?? ""),
    )
  ) {
    return daemonFailure(error, home);
  }
  return `oa-bus: ${error instanceof Error ? error.message : String(error)}. Run ${BUS_CMD} doctor.`;
}

/**
 * One identity per MCP process. In particular Kimi Work can pool the process
 * across chats in a project and supplies no per-chat id on tools/call. Never
 * borrow another CLI's session from the environment or the process tree.
 */
export async function start(
  kind: Kind,
  transport = new MailTransport(),
  home = busHome(),
) {
  const agentRef = `${kind}:${randomUUID()}`;
  const cwd = process.cwd();
  const server = new Server(
    { name: "oa_bus", version: CLIENT_VERSION },
    {
      capabilities: { tools: {} },
      ...(habitsOff(home) ? {} : { instructions: BRIEF_RULES }),
    },
  );

  let opening: Promise<DaemonClient> | undefined;
  let token: string | undefined;
  async function connect() {
    const problem = socketDirProblem(home);
    if (problem) throw new Error(problem);
    const start = procStartOf(process.pid);
    if (!start) throw new Error("Cannot verify the MCP process start time");
    const client = await connectDaemon({
      path: daemonSocketPath(home),
      unref: true,
      hello: {
        v: 1,
        id: "hello",
        type: "hello",
        client_version: CLIENT_VERSION,
        kind,
        agent_ref: agentRef,
        proposed_name: kind,
        pid: process.pid,
        cwd,
        attest: { proc_start: start },
        caps: [
          ADAPTER_CAPS.mailbox,
          ADAPTER_CAPS.pending,
          ADAPTER_CAPS.follow,
          ADAPTER_CAPS.reach,
        ],
        ...(token ? { bind_token: token } : {}),
      },
    });
    token = client.welcome.bind_token;
    transport.listen(client);
    client.onClose(() => {
      opening = undefined;
    });
    return client;
  }

  const open = () => {
    // Lazy and single-flight: probing the tool list doesn't register an agent.
    opening ??= connect().catch((error) => {
      opening = undefined;
      throw error;
    });
    return opening;
  };

  // Kimi Code's hooks fetch mail from here (kimi-code.ts); ppid is kimi.
  let stopPickup: (() => void) | undefined;
  if (kind === "kimi-code") {
    const path = kimiPickupPath(home, process.ppid);
    if (path)
      stopPickup = await servePickup(home, path, async () => {
        await open();
        return transport.take();
      });
  }

  server.onclose = () => {
    stopPickup?.();
    void opening?.then(
      (client) => client.close(),
      () => {},
    );
  };
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: TOOLS.map((t) =>
      t.name !== "self"
        ? t
        : {
            ...t,
            description: `${t.description} ${
              kind === "kimi-code"
                ? "Queued bus messages also arrive with your next prompt or when a turn ends."
                : "Call at the start of each turn to receive queued bus messages."
            } Idle chats cannot wake.${kind === "kimi-work" ? " Chats sharing this project's MCP server share this address." : ""}`,
          },
    ),
  }));
  server.setRequestHandler(CallToolRequestSchema, async (req, extra) => {
    try {
      const client = await open();
      if (extra.signal.aborted) throw new Error("Tool call cancelled");
      // A cancellation must not close the socket used by other calls.
      return await callTool(
        req.params.name,
        req.params.arguments ?? {},
        client,
      );
    } catch (error) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: formatStdioToolError(error, home),
          },
        ],
      };
    }
  });
  await server.connect(transport);
  return server;
}
