// #3520: the oa_bus server of a second agy process on a held conversation says
// split brain instead of speaking for it.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ProcStartUnknownError } from "@oa/bus-ipc/process-start";
import { describe, expect, it } from "vitest";
import {
  AGY_META_CONVERSATION,
  agySplitBrain,
  antigravityServer,
  writeAgyConversation,
} from "../src/antigravity.ts";

const REF = "0b7e6a9c-1f2d-4c3b-9a8e-7d6c5b4a3f21";

async function call(pid: number, ownerAlive: boolean) {
  const home = mkdtempSync(join(tmpdir(), "ob-agsbs-"));
  writeFileSync(
    join(home, "antigravity-agents.json"),
    JSON.stringify({
      v: 1,
      agents: [{ ref: REF, pid: 4242, procStart: "t0" }],
    }),
    { mode: 0o600 },
  );
  writeAgyConversation(
    home,
    { pid: 4242, procStart: "t0", conversationId: REF, cwd: "/w" },
    () => true,
  );
  const dialled: number[] = [];
  const server = antigravityServer({
    busHome: () => home,
    ppid: pid,
    proc: () => ({ ppid: 1, name: "agy" }),
    procStart: (p) => (p !== 4242 ? "t5" : ownerAlive ? "t0" : null),
    connect: async (hello) => {
      dialled.push(hello.pid);
      throw new Error("no daemon in this test");
    },
    env: () => ({}),
  });
  const client = new Client({ name: "t", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  await client.connect(a);
  const r = (await client.callTool({
    name: "send_message",
    arguments: { to: "x", message: "y" },
    _meta: { [AGY_META_CONVERSATION]: REF },
  })) as { content: { text: string }[] };
  return { text: r.content[0]?.text ?? "", dialled };
}

describe("agy split brain, oa_bus server (#3520)", () => {
  it("refuses the copy, naming both processes, without dialling the daemon", async () => {
    const r = await call(5555, true);
    expect(r.text).toContain("Split-brain");
    expect(r.text).toContain("agy process 5555");
    expect(r.text).toContain("agy process 4242");
    expect(r.text).toContain(REF);
    expect(r.dialled).toEqual([]);
  });

  it("lets the owner through", async () => {
    expect((await call(4242, true)).dialled).toEqual([4242]);
  });

  it("stops naming a split once the owner is gone", async () => {
    expect((await call(5555, false)).text).not.toContain("Split-brain");
  });

  it("keeps blocking while the owner's start time cannot be read, and skips bad pids", async () => {
    const home = mkdtempSync(join(tmpdir(), "ob-agsbu-"));
    const row = (pid: number) => ({ ref: REF, pid, procStart: "t0" });
    writeFileSync(
      join(home, "antigravity-agents.json"),
      JSON.stringify({ v: 1, agents: [row(0), row(-1), row(4242)] }),
      { mode: 0o600 },
    );
    const asked: number[] = [];
    const split = await agySplitBrain(home, 5555, [REF], (pid) => {
      asked.push(pid);
      throw new ProcStartUnknownError(pid);
    });
    expect(split).toMatchObject({ caller: 5555, owner: 4242 });
    expect(asked).toEqual([4242]);
  });
});
