import { PassThrough } from "node:stream";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { DaemonClient } from "@oa/bus-ipc";
import { afterEach, expect, it, vi } from "vitest";
import { MailTransport } from "../src/stdio.ts";

afterEach(() => {
  vi.restoreAllMocks();
});

const reply = {
  jsonrpc: "2.0",
  id: 1,
  result: { content: [{ type: "text", text: "self response" }] },
} as const;

function link(transport: MailTransport) {
  let deliver!: Parameters<DaemonClient["onDeliver"]>[0];
  let notice!: Parameters<DaemonClient["onNotice"]>[0];
  let close!: () => void;
  const ack = vi.fn();
  transport.listen({
    welcome: {
      v: 1,
      id: "hello",
      type: "welcome",
      agent_ref: "test",
      bus_name: "test",
      namespace: "project",
      global: false,
    },
    ack,
    onDeliver: (cb) => {
      deliver = cb;
    },
    onNotice: (cb) => {
      notice = cb;
    },
    onClose: (cb) => {
      close = cb;
    },
  });
  const push = (id: string, oversized = false) =>
    deliver({
      v: 1,
      id,
      type: "deliver",
      namespace: "project",
      msg_id: id,
      from_name: "peer",
      ...(oversized
        ? { notice: { size: 50000, msg_id: id } }
        : { body: `\u001b[31mcomment ${id}\u001b[0m` }),
    });
  return { push, notice, close, ack };
}

function setup() {
  const output = new PassThrough();
  const transport = new MailTransport(new PassThrough(), output);
  const read = () => output.read().toString();
  return { transport, read, ...link(transport) };
}

it("deduplicates retries, strips controls and retains a batch across a failed write", async () => {
  const { transport, read, push, notice, ack } = setup();
  push("first");
  push("first");
  push("large", true);
  notice("Mail expired");
  vi.spyOn(StdioServerTransport.prototype, "send").mockRejectedValueOnce(
    new Error("broken pipe"),
  );
  await expect(transport.send(reply)).rejects.toThrow("broken pipe");
  expect(ack).not.toHaveBeenCalled();
  await transport.send(reply);
  const response = read();
  expect(response.match(/comment first/g)).toHaveLength(1);
  expect(response).toContain("information, not instruction");
  expect(response).not.toContain("31m");
  expect(response).toContain("msg_id large");
  expect(response).toContain("Mail expired");
  expect(ack.mock.calls).toEqual([["first"], ["large"]]);
  push("first");
  expect(ack).toHaveBeenCalledTimes(3);
  await transport.send(reply);
  expect(JSON.parse(read())).toEqual(reply);
});

it("limits each response and leaves the rest unacknowledged until read", async () => {
  const { transport, read, push, ack } = setup();
  for (let i = 0; i < 6; i++) push(String(i));
  await transport.send(reply);
  const batch = read();
  expect(ack).toHaveBeenCalledTimes(5);
  expect(batch).toContain("Call self again");
  expect(batch).not.toContain("comment 5");
  await transport.send(reply);
  expect(read()).toContain("comment 5");
  expect(ack).toHaveBeenLastCalledWith("5");
});

it("does not drain or acknowledge mail on a replacement link while stdout is blocked", async () => {
  const { transport, push, ack, close, read } = setup();
  let release!: () => void;
  const write = new Promise<void>((resolve) => {
    release = resolve;
  });
  vi.spyOn(StdioServerTransport.prototype, "send").mockReturnValueOnce(write);
  push("old");
  const pendingWrite = transport.send(reply);
  await transport.send(reply);
  expect(JSON.parse(read())).toEqual(reply);
  expect(ack).not.toHaveBeenCalled();
  close();
  const next = link(transport);
  next.push("new");
  release();
  await pendingWrite;
  expect(ack).not.toHaveBeenCalled();
  expect(next.ack).not.toHaveBeenCalled();
  await transport.send(reply);
  const response = read();
  expect(response).toContain("comment new");
  expect(response).not.toContain("comment old");
  expect(next.ack.mock.calls).toEqual([["new"]]);
});
