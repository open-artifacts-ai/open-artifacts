// #3520 / #3519: a second live agy process that opens a conversation another
// one holds (google-antigravity/antigravity-cli#1792) is told so, writes
// nothing, and takes over only once the first process is gone. A real daemon
// writes the record; the real proxy and bus server read it. No real agy runs.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AGY_META_CONVERSATION,
  AGY_META_ROOT_CONVERSATION,
  ArtifactsMcpProxy,
  readAgyConversation,
  SingleFlightTokenStore,
} from "@oa/bus-adapter-claude-code";
import { connectDaemon } from "@oa/bus-ipc";
import { BUS_CAPS } from "@oa/bus-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { attest } from "../../bus-daemon/src/attest.ts";
import { daemonHarness, stopAll } from "../../bus-daemon/test/helpers.ts";
import { agyHello } from "../src/commands/agy-hello.ts";
import type { Ctx } from "../src/context.ts";

afterEach(stopAll);

const REF = "0b7e6a9c-1f2d-4c3b-9a8e-7d6c5b4a3f21";
const OTHER = "5d1c9e2a-3b4f-4a6d-8e7f-0a1b2c3d4e5f";
const OWNER = 4242;
const COPY = 5555;

async function setup() {
  const home = mkdtempSync(join(tmpdir(), "ob-agsb-"));
  const os = {
    alive: new Set([OWNER, COPY]),
    start: new Map([
      [OWNER, "t0"],
      [COPY, "t5"],
    ]),
  };
  const procStart = (pid: number) =>
    os.alive.has(pid) ? (os.start.get(pid) ?? null) : null;
  const comm = () => "/usr/local/bin/agy";
  const h = await daemonHarness({
    homeLookup: () => ({ instance: "main" as const }),
    attest: (hello) => attest(hello, { comm, procStart }),
    antigravity: {
      isRunning: (pid) => os.alive.has(pid),
      procStart,
      comm,
      procStartTtlMs: 0,
      agentsFile: join(home, "antigravity-agents.json"),
    },
    // No sweep during the test: only a hello may move or close a record.
    claude: { syncMs: 3_600_000 },
  });
  h.toDaemon({
    id: "w",
    type: "hello_ok",
    machine_id: "1".repeat(16),
    machine_label: "laptop",
    server_version: "1",
    caps: [BUS_CAPS.ids, BUS_CAPS.mailbox],
  });

  /** `oa-bus agy-hello` as agy `pid` runs it; returns what the hook printed. */
  const hook = async (pid: number, conversationId = REF) => {
    const out: string[] = [];
    const ctx = {
      env: {},
      home,
      userHome: home,
      cwd: "/w/app",
      platform: "linux",
      stdout: { write: (s: string) => out.push(s) > 0 },
      stderr: { write: () => true },
    } as unknown as Ctx;
    await agyHello(ctx, {
      stdin: async () =>
        JSON.stringify({
          hookEventName: "PreInvocation",
          conversationId,
          cwd: "/w/app",
        }),
      ppid: pid,
      proc: () => ({ ppid: 1, name: "agy" }),
      procStart,
      title: async () => undefined,
      renamed: () => undefined,
      conversationState: () => undefined,
      hello: async (hello) => {
        const client = await connectDaemon({ path: h.socketPath, hello });
        client.close();
        return { name: client.welcome.bus_name };
      },
      watcherLive: () => true,
    });
    return out.join("");
  };
  const joined = (pid: number) =>
    readAgyConversation(home, pid, REF) !== undefined;

  /** The open-artifacts proxy agy `pid` started; `sent` is what went upstream. */
  const proxy = (pid: number) => {
    const sent: string[] = [];
    const p = new ArtifactsMcpProxy({
      instance: "https://artifacts.example.com",
      tokens: new SingleFlightTokenStore({
        getToken: () => "oa_machine_11111111111111111111111111111111",
      }),
      agyGuard: {
        home,
        ppid: pid,
        proc: () => ({ ppid: 1, name: "/usr/local/bin/agy" }),
        procStart,
      },
      fetch: async (_i, init) => {
        const body = JSON.parse(String(init?.body)) as {
          params: { name: string };
        };
        sent.push(body.params.name);
        return new Response(
          JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [] } }),
          { headers: { "content-type": "application/json" } },
        );
      },
    });
    const call = async (name: string, meta: Record<string, unknown>) =>
      (await p.call({ name, arguments: {}, _meta: meta })) as {
        content: { text: string }[];
        isError?: boolean;
      };
    return { sent, call };
  };

  /** The daemon saves its record on the hello; wait for it on disk. */
  const owned = async (pid: number) => {
    await vi.waitFor(async () => {
      const { readFileSync } = await import("node:fs");
      const doc = JSON.parse(
        readFileSync(join(home, "antigravity-agents.json"), "utf8"),
      ) as { agents: { ref: string; pid: number }[] };
      expect(doc.agents.find((a) => a.ref === REF)?.pid).toBe(pid);
    });
  };

  return { h, os, hook, joined, proxy, owned };
}

const meta = { [AGY_META_CONVERSATION]: REF };

describe("agy split brain (#3520)", () => {
  it("refuses the copy's hello and its writes, naming both processes; the owner is unaffected", async () => {
    const { hook, joined, proxy, owned } = await setup();
    expect(await hook(OWNER)).toBe("{}\n");
    await owned(OWNER);
    const warned = await hook(COPY);
    expect(warned).toContain("Split-brain");
    expect(warned).toContain(`agy process ${COPY}`);
    expect(warned).toContain(`agy process ${OWNER}`);
    expect(warned).toContain(REF);
    expect(joined(COPY)).toBe(false);
    expect(await hook(OWNER)).toBe("{}\n");

    const copy = proxy(COPY);
    for (const tool of [
      "publish_artifact",
      "add_comment",
      "withdraw_ask",
      "artifact_data_set",
      "a_tool_added_later",
    ]) {
      const r = await copy.call(tool, meta);
      expect(r.isError).toBe(true);
      expect(r.content[0]?.text).toContain("Split-brain");
      expect(r.content[0]?.text).toContain(`agy process ${COPY}`);
      expect(r.content[0]?.text).toContain(`agy process ${OWNER}`);
      expect(r.content[0]?.text).toContain(REF);
    }
    expect(copy.sent).toEqual([]);
    for (const tool of ["get_artifact", "list_comments", "memory_search"])
      expect((await copy.call(tool, meta)).isError).toBeUndefined();
    expect(copy.sent).toEqual([
      "get_artifact",
      "list_comments",
      "memory_search",
    ]);

    // The copy's subagent writes for the same conversation tree.
    const sub = await copy.call("publish_artifact", {
      [AGY_META_CONVERSATION]: OTHER,
      [AGY_META_ROOT_CONVERSATION]: REF,
    });
    expect(sub.content[0]?.text).toContain("Split-brain");

    const owner = proxy(OWNER);
    expect(
      (await owner.call("publish_artifact", meta)).isError,
    ).toBeUndefined();
    expect(owner.sent).toEqual(["publish_artifact"]);
  });

  it("hands the conversation to the copy on its next hello once the owner is gone", async () => {
    const { h, os, hook, joined, proxy, owned } = await setup();
    await hook(OWNER);
    await owned(OWNER);
    expect(await hook(COPY)).toContain("Split-brain");

    os.alive.delete(OWNER);
    // The copy's launch placeholder, as discovery would have listed it.
    const placeholder = `agy-starting-${COPY}`;
    h.daemon.agents.up({
      ...(h.daemon.agents.byRef(REF) as NonNullable<
        ReturnType<typeof h.daemon.agents.byRef>
      >),
      ref: placeholder,
      pid: COPY,
      busName: "agy-2",
      proposedName: "agy-2",
      starting: true,
    });
    // Not swept yet, and the record still names the dead owner.
    expect(h.daemon.agents.byRef(REF)?.pid).toBe(OWNER);
    expect(await hook(COPY)).toBe("{}\n");
    expect(joined(COPY)).toBe(true);
    await owned(COPY);
    expect(h.daemon.agents.byRef(REF)).toMatchObject({
      pid: COPY,
      procStart: "t5",
      live: true,
    });
    expect(h.daemon.agents.byRef(placeholder)?.live).toBe(false);
    const copy = proxy(COPY);
    expect((await copy.call("publish_artifact", meta)).isError).toBeUndefined();
  });

  it("lets the copy write once the owner is gone, and ignores a reused owner pid", async () => {
    const { os, hook, proxy, owned } = await setup();
    await hook(OWNER);
    await owned(OWNER);
    os.start.set(OWNER, "t9");
    const copy = proxy(COPY);
    expect((await copy.call("publish_artifact", meta)).isError).toBeUndefined();
  });

  it("one agy holding two conversations is not a split brain (#3593)", async () => {
    const { hook, proxy, owned } = await setup();
    await hook(OWNER);
    await owned(OWNER);
    await hook(OWNER, OTHER);
    const p = proxy(OWNER);
    for (const id of [REF, OTHER])
      expect(
        (await p.call("publish_artifact", { [AGY_META_CONVERSATION]: id }))
          .isError,
      ).toBeUndefined();
  });
});
