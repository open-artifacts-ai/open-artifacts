import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { daemonSocketPath } from "@oa/bus-adapter-claude-code";
import {
  kimiPickupPath,
  takePickup,
} from "@oa/bus-adapter-claude-code/kimi-code";
import { MailTransport, start } from "@oa/bus-adapter-claude-code/stdio";
import { connectDaemon, type DaemonClient } from "@oa/bus-ipc";
import { procStartOf } from "@oa/bus-ipc/process-start";
import { BUS_CAPS, INSTANCE_SENDER_NAME } from "@oa/bus-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { attest } from "../src/attest.ts";
import { REF_BOUND } from "../src/index.ts";
import { daemonHarness, deliverFrame, hello, stopAll } from "./helpers.ts";

afterEach(stopAll);

const url = "https://oa.example/a/ABC1234567890123";
const id = "mmmmmmmmmmmmmmm1";
const comment = `Open Artifacts: an artifact you follow has a new comment (version 1).\n${url}`;
type Kind = "kimi-work" | "kimi-code" | "gemini-cli";

/** The real MCP server, JSON-RPC over streams, daemon and IPC. Only the hub is a stub. */
async function setup(kind: Kind) {
  const home = mkdtempSync(join(tmpdir(), "ob-mcp-"));
  const h = await daemonHarness({
    socketPath: daemonSocketPath(home),
    attest: undefined,
  });
  h.onFrame((f) => {
    if (f.type === "list") h.toDaemon({ id: f.id, type: "roster", agents: [] });
    if (f.type === "agent_up")
      h.toDaemon({
        id: f.id,
        type: "agent_ok",
        agent_ref: f.agent_ref,
        bus_name: kind,
      });
    if (f.type === "follow")
      h.toDaemon({
        id: f.id,
        type: "followed",
        artifact_id: "ABC1234567890123",
        url,
        followed_at: "2026-12-17T10:00:00.000Z",
      });
  });
  h.toDaemon({
    id: "w",
    type: "hello_ok",
    machine_id: "1".repeat(16),
    machine_label: "laptop",
    server_version: "1",
    caps: [BUS_CAPS.follow, BUS_CAPS.noticeMeta],
  });
  await h.barrier();
  const input = new PassThrough();
  const output = new PassThrough();
  const transport = new MailTransport(input, output);
  const listen = vi.spyOn(transport, "listen");
  const server = await start(kind, transport, home);
  const responses = createInterface({ input: output })[Symbol.asyncIterator]();
  let seq = 0;
  const request = async (method: string, params: object = {}) => {
    const requestId = ++seq;
    input.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: requestId, method, params })}\n`,
    );
    const response = JSON.parse((await responses.next()).value);
    expect(response.id).toBe(requestId);
    expect(response.error).toBeUndefined();
    return response.result;
  };
  await request("initialize", {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: kind, version: "1" },
  });
  input.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
  const call = (name: string, args: object = {}) =>
    request("tools/call", { name, arguments: args });
  return {
    h,
    request,
    call,
    server,
    listen,
    home,
    path: daemonSocketPath(home),
  };
}

describe.each(["kimi-work", "kimi-code", "gemini-cli"] as const)(
  "%s process identity",
  (kind) => {
    it("only accepts its own ref format and a live, matching process start", () => {
      const frame = hello({
        kind,
        agent_ref: `${kind}:${randomUUID()}`,
        attest: { proc_start: "now" },
      });
      expect(attest(frame, { procStart: () => "now" })).toEqual({ ok: true });
      for (const bad of [null, "another"])
        expect(attest(frame, { procStart: () => bad }).ok).toBe(false);
      expect(attest({ ...frame, attest: {} }).ok).toBe(false);
      expect(
        attest(
          { ...frame, agent_ref: "codex:other" },
          { procStart: () => "now" },
        ).ok,
      ).toBe(false);
    });

    it("keeps its identity across reconnects and refuses another socket without the token", async () => {
      const { h, call, server, listen, path } = await setup(kind);
      try {
        expect((await call("self")).isError).toBeFalsy();
        const { agent_ref } = await h.next("agent_up");
        const client = listen.mock.calls[0]?.[0] as DaemonClient;
        expect(client.welcome.bind_token).toBeTruthy();
        const sessions = h.of("sessions").length;
        const closed = new Promise<void>((done) => client.onClose(done));
        client.close();
        await closed;
        await h.next("sessions", sessions + 1);
        await expect(
          connectDaemon({
            path,
            hello: hello({
              kind,
              agent_ref,
              attest: { proc_start: procStartOf(process.pid) ?? undefined },
            }),
          }),
        ).rejects.toThrow(REF_BOUND);
        expect((await call("self")).isError).toBeFalsy();
        expect((await h.next("agent_up", 2)).agent_ref).toBe(agent_ref);
        expect(listen.mock.calls[1]?.[0].welcome.bind_token).toBe(
          client.welcome.bind_token,
        );
      } finally {
        await server.close();
      }
    });

    it("follows as itself, surfaces comments on the next tool response and acks only then", async () => {
      const { h, call, request, server } = await setup(kind);
      try {
        const tools = await request("tools/list");
        expect(tools.tools).toContainEqual(
          expect.objectContaining({ name: "follow" }),
        );
        expect(h.of("agent_up")).toEqual([]);
        expect(JSON.stringify(await call("self"))).toContain(kind);
        const up = await h.next("agent_up");
        expect(up.kind).toBe(kind);
        expect(up.agent_ref).toMatch(new RegExp(`^${kind}:`));
        expect(h.daemon.agents.byRef(up.agent_ref)).toMatchObject({
          live: true,
          cwd: process.cwd(),
        });
        expect(JSON.stringify(await call("follow", { target: url }))).toContain(
          url,
        );
        expect(h.of("follow")).toMatchObject([
          { from_ref: up.agent_ref, artifact: url },
        ]);
        h.toDaemon({
          ...deliverFrame(id, up.agent_ref),
          from_name: INSTANCE_SENDER_NAME,
          body: comment,
          meta: {
            kind: "commented",
            artifact_id: "ABC1234567890123",
          },
        });
        await h.barrier();
        expect(JSON.stringify(await request("tools/list"))).not.toContain(
          "a new comment",
        );
        expect((await call("follow")).isError).toBe(true);
        await h.barrier();
        expect(h.of("ack")).toEqual([]);
        const response = await call("self");
        expect(response.content).toContainEqual({
          type: "text",
          text: expect.stringContaining(comment),
        });
        expect(await h.next("ack")).toMatchObject({ msg_id: id });
        expect(JSON.stringify(await call("self"))).not.toContain(
          "a new comment",
        );
        expect(h.of("agent_up")).toHaveLength(1);
        expect(h.of("ack")).toHaveLength(1);
        const sessions = h.of("sessions").length;
        await server.close();
        expect(await h.next("sessions", sessions + 1)).toMatchObject({
          closed: [up.agent_ref],
        });
      } finally {
        await server.close();
      }
    });
  },
);

it("registers kimi-code on a hook's first pickup and acks what the hook wrote (#5636)", async () => {
  const { h, server, home } = await setup("kimi-code");
  const pickup = kimiPickupPath(home, process.ppid) as string;
  try {
    expect(h.of("agent_up")).toEqual([]);
    const none = vi.fn();
    await takePickup(pickup, none);
    expect(none).not.toHaveBeenCalled();
    const up = await h.next("agent_up");
    expect(up.kind).toBe("kimi-code");
    h.toDaemon({
      ...deliverFrame(id, up.agent_ref),
      from_name: INSTANCE_SENDER_NAME,
      body: comment,
      meta: { kind: "commented", artifact_id: "ABC1234567890123" },
    });
    await h.barrier();
    let seen = "";
    await vi.waitFor(async () => {
      await takePickup(pickup, async (texts) => {
        expect(h.of("ack")).toEqual([]);
        seen += texts.join();
      });
      expect(seen).toContain("a new comment");
    });
    expect(await h.next("ack")).toMatchObject({ msg_id: id });
  } finally {
    await server.close();
  }
  // A closed adapter answers no more hooks.
  const after = vi.fn();
  await expect(takePickup(pickup, after)).resolves.toBeUndefined();
  expect(after).not.toHaveBeenCalled();
});
