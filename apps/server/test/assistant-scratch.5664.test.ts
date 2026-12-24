// #5664: large tool results wait in the member's own object for one turn.
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { type Member, newId, R } from "@oa/shared";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { AssistantAgent, assistant } from "../src/ai/assistant-agent.js";
import { type HostedAiTurnOptions, runHostedAiTurn } from "../src/ai/loop.js";
import { generateStep } from "../src/ai/provider.js";
import {
  INLINE_CHARS,
  MAX_SPILL_BYTES,
  PREVIEW_CHARS,
  SCRATCH_TTL_MS,
} from "../src/ai/scratch.js";
import { reservedNames } from "../src/ai/tool-catalog.js";
import type { AiMessage } from "../src/ai/workers-ai.js";
import { app } from "../src/app.js";
import { callerOf } from "../src/auth/authz.js";
import type { Env } from "../src/env.js";
import { mintRequestCaller } from "../src/page-reads/caller.js";
import { publish } from "../src/services/artifacts.js";
import { WINDOW_CHARS } from "../src/services/text-window.js";
import { getUser } from "../src/services/users.js";
import { api, login } from "./helpers.js";

type Account = { user: Member; cookie: string };
const open = async (role: "owner" | "member" = "member"): Promise<Account> => {
  const email = `scratch-${newId().toLowerCase()}@x.com`;
  const { userId, cookie } = await login(email, role);
  return { user: (await getUser(env, userId)) as Member, cookie };
};
let alice: Account;
let bob: Account;
beforeAll(async () => {
  alice = await open("owner");
  bob = await open();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

type Row = { turn_id: string; ref: string; source_tool: string; size: number };
const rows = (user: Member) =>
  runInDurableObject(assistant(env, user.id), (_, { storage }) =>
    storage.sql
      .exec("SELECT name FROM sqlite_master WHERE name = 'turn_scratch'")
      .toArray().length
      ? storage.sql
          .exec<Row>(
            "SELECT turn_id, ref, source_tool, length(CAST(content AS BLOB)) AS size FROM turn_scratch ORDER BY created_at, ref",
          )
          .toArray()
      : [],
  );

describe("turn scratch in the member's object", () => {
  it("stores exact text and reads it in windows and by search", async () => {
    const me = assistant(env, alice.user.id);
    const text = Array.from(
      { length: 2_000 },
      (_, i) => `row ${i} ${"é".repeat(30)}`,
    ).join("\n");
    const saved = await me.scratchPut(
      alice.user.id,
      "turn-a",
      "crm/find",
      text,
    );
    expect(saved).toEqual({
      ref: "scratch:r1",
      totalChars: text.length,
      totalLines: 2_000,
    });
    expect(
      await me.scratchPut(alice.user.id, "turn-a", "list_comments", "x"),
    ).toMatchObject({ ref: "scratch:r2" });
    let out = "";
    let cursor: string | undefined;
    do {
      const read = await me.scratchRead(alice.user.id, "turn-a", {
        ref: "scratch:r1",
        cursor,
      });
      expect(read.sourceTool).toBe("crm/find");
      expect(read.slice?.content.length).toBeLessThanOrEqual(WINDOW_CHARS);
      out += read.slice?.content;
      cursor = read.slice?.nextCursor;
    } while (cursor);
    expect(out).toBe(text);
    const found = await me.scratchRead(alice.user.id, "turn-a", {
      ref: "scratch:r1",
      find: "ROW 1999",
    });
    expect(found.slice?.search?.hits[0].line).toBe(2_000);
    await me.scratchClear(alice.user.id, "turn-a");
    expect(await rows(alice.user)).toEqual([]);
  });

  it("belongs to one member and one turn", async () => {
    const mine = assistant(env, alice.user.id);
    const theirs = assistant(env, bob.user.id);
    await mine.scratchPut(alice.user.id, "turn-a", "find", "private");
    const read = { ref: "scratch:r1" };
    for (const denied of [
      await mine.scratchRead(alice.user.id, "turn-b", read),
      await mine.scratchRead(bob.user.id, "turn-a", read),
      await theirs.scratchRead(bob.user.id, "turn-a", read),
      await theirs.scratchRead(alice.user.id, "turn-a", read),
    ])
      expect(denied).toEqual({
        error: { code: "not_found", message: expect.any(String) },
      });
    expect(await mine.scratchPut(bob.user.id, "turn-a", "find", "x")).toEqual({
      error: "unavailable",
    });
    // Neither another member nor another turn can remove it.
    await mine.scratchClear(bob.user.id, "turn-a");
    await mine.scratchClear(alice.user.id, "turn-b");
    expect(await rows(alice.user)).toHaveLength(1);
    await mine.scratchClear(alice.user.id, "turn-a");
    expect(await rows(alice.user)).toEqual([]);
  });

  it("reports range mistakes and stale cursors as codes", async () => {
    const me = assistant(env, alice.user.id);
    const put = (tool: string) =>
      me.scratchPut(alice.user.id, "turn-a", tool, "line\n".repeat(9_000));
    await put("one");
    await put("two");
    const first = await me.scratchRead(alice.user.id, "turn-a", {
      ref: "scratch:r1",
    });
    const cursor = first.slice?.nextCursor;
    expect(cursor).toBeTruthy();
    expect(
      await me.scratchRead(alice.user.id, "turn-a", {
        ref: "scratch:r2",
        cursor,
      }),
    ).toMatchObject({ error: { code: "stale_cursor" } });
    expect(
      await me.scratchRead(alice.user.id, "turn-a", {
        ref: "scratch:r1",
        startLine: 1,
        offset: 1,
      }),
    ).toMatchObject({ error: { code: "bad_request" } });
    await me.scratchClear(alice.user.id, "turn-a");
  });

  it("keeps at most 2 MB per result and 8 MB per turn", async () => {
    const me = assistant(env, alice.user.id);
    const put = (turn: string, text: string) =>
      me.scratchPut(alice.user.id, turn, "find", text);
    // The odd first byte puts the cap in the middle of a character.
    const large = `x${"é".repeat(MAX_SPILL_BYTES / 2 + 10)}`;
    const first = await put("turn-a", large);
    expect(first).toMatchObject({ ref: "scratch:r1" });
    if ("error" in first) throw new Error(first.error);
    expect(first.totalChars + (first.omittedChars ?? 0)).toBe(large.length);
    expect((await rows(alice.user))[0].size).toBe(MAX_SPILL_BYTES - 1);
    const end = await me.scratchRead(alice.user.id, "turn-a", {
      ref: "scratch:r1",
      offset: first.totalChars - 5,
    });
    expect(end.slice?.content).toBe("é".repeat(5));

    const full = "y".repeat(MAX_SPILL_BYTES);
    for (let i = 0; i < 3; i++)
      expect(await put("turn-a", full)).toMatchObject({
        ref: `scratch:r${i + 2}`,
      });
    expect(await put("turn-a", "zz")).toEqual({ error: "turn_full" });
    // The cap is the turn's own.
    expect(await put("turn-b", "z")).toMatchObject({ ref: "scratch:r1" });
    await me.scratchClear(alice.user.id, "turn-a");
    expect(await rows(alice.user)).toMatchObject([{ turn_id: "turn-b" }]);
    await me.scratchClear(alice.user.id, "turn-b");
  });

  it("sweeps a turn that never cleaned up once it is 15 minutes old", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = Date.now();
    const { user } = await open();
    const me = assistant(env, user.id);
    await me.scratchPut(user.id, "stale", "find", "x");
    vi.setSystemTime(start + SCRATCH_TTL_MS - 60_000);
    await me.scratchPut(user.id, "later", "find", "x");
    await runDurableObjectAlarm(me);
    expect(await rows(user)).toHaveLength(2);
    vi.setSystemTime(start + SCRATCH_TTL_MS + 1_000);
    expect(await runDurableObjectAlarm(me)).toBe(true);
    expect(await rows(user)).toMatchObject([{ turn_id: "later" }]);
    // The sweep comes back for what was too young.
    vi.setSystemTime(start + 3 * SCRATCH_TTL_MS);
    expect(await runDurableObjectAlarm(me)).toBe(true);
    expect(await rows(user)).toEqual([]);
  });

  it("goes with the member's other private data", async () => {
    const { user } = await open();
    const me = assistant(env, user.id);
    await me.scratchPut(user.id, "turn-a", "find", "private");
    expect(await me.eraseConnectors()).toBe(true);
    expect(await rows(user)).toEqual([]);
    expect(await me.scratchPut(user.id, "turn-a", "find", "again")).toEqual({
      error: "unavailable",
    });
  });
});

/** A connector whose one read tool returns `result`. */
async function connector(who: Account, result: () => unknown) {
  vi.stubGlobal("fetch", async (_url: URL, init: RequestInit) => {
    if (init.method === "GET") return new Response(null, { status: 405 });
    const rpc = JSON.parse(String(init.body));
    if (rpc.id === undefined) return new Response(null, { status: 202 });
    const body =
      rpc.method === "initialize"
        ? {
            protocolVersion: rpc.params.protocolVersion,
            serverInfo: { name: "Tasks", version: "1" },
            capabilities: { tools: {} },
          }
        : rpc.method === "tools/list"
          ? {
              tools: [
                {
                  name: "find",
                  annotations: { readOnlyHint: true },
                  inputSchema: { type: "object" },
                },
              ],
            }
          : result();
    return Response.json({ jsonrpc: "2.0", id: rpc.id, result: body });
  });
  const made = await assistant(env, who.user.id).manage({
    op: "create",
    input: {
      name: `Tasks ${newId()}`,
      serverUrl: "https://tasks.example.org/mcp",
      authType: "none",
    },
  });
  const { connector: c } = made.data as { connector: { slug: string } };
  return c.slug;
}

type Call = [name: string, args: Record<string, unknown>];
type Seen = { messages: AiMessage[]; tools: { function: { name: string } }[] };
type Output = Record<string, unknown> & {
  ref?: string;
  preview?: string;
  search?: { hits: { content: string }[] };
};

describe.each([
  { hosted: false, search: false },
  { hosted: false, search: true },
  { hosted: true, search: false },
  { hosted: true, search: true },
])("a turn with hosted=$hosted and tool search=$search", (mode) => {
  const { hosted, search } = mode;
  const localEnv = (AI: Ai, over: Record<string, unknown> = {}) =>
    ({
      ...env,
      AI,
      PLAN: "paid",
      ...(hosted
        ? { HOSTED: "1", TIER: "free", OWNER_EMAIL: alice.user.email }
        : {}),
      FLAG_OVERRIDES: `agents.hosted_ai=true,ai.connectors=true,ai.workspace_reads=true,ai.tool_search=${search}`,
      ...over,
    }) as Env;

  /** Runs the script. A step may look at everything sent to it so far, and
   * the provider fails on a step that returns nothing. */
  async function turn(
    script: (Call | ((seen: Seen) => Call | Promise<Call | null>))[],
    opts: Partial<HostedAiTurnOptions> & { over?: object } = {},
  ) {
    const { over, ...rest } = opts;
    const seen: Seen[] = [];
    let failed = false;
    const AI = {
      async run(_model: string, input: Seen) {
        const now = structuredClone(input);
        const step = script[seen.push(now) - 1];
        if (!step) return { response: "Done." };
        const call = typeof step === "function" ? await step(now) : step;
        if (!call) {
          failed = true;
          return { response: "" };
        }
        const [name, args] = call;
        return {
          choices: [
            {
              message: {
                tool_calls: [
                  {
                    id: `call_${seen.length}`,
                    type: "function",
                    function: { name, arguments: JSON.stringify(args) },
                  },
                ],
              },
              finish_reason: "tool_calls",
            },
          ],
        };
      },
    } as unknown as Ai;
    const local = localEnv(AI, { ...over });
    vi.spyOn(AssistantAgent.prototype, "step").mockImplementation(
      async (input) => {
        const res = await generateStep(local, input);
        // As the real step does: a provider failure returns a sanitized failure.
        return failed
          ? {
              ok: false,
              error: {
                kind: "provider_error",
                message: "The assistant could not complete this request.",
                canFallback: false,
              },
            }
          : res;
      },
    );
    const result = await runHostedAiTurn({
      env: local,
      user: alice.user,
      caller: mintRequestCaller(callerOf(alice.user)),
      prompt: "Check the tasks",
      entryPoint: "doc_ask",
      skipRateLimit: true,
      ...(hosted
        ? {
            meter: {
              reserveTurn: async () => ({
                allowed: true as const,
                reservationId: "hold",
                reservedMicroUsd: 5_000,
              }),
              settleTurn: async () => ({
                chargedMicroUsd: 1,
                shortfallMicroUsd: 0,
                duplicate: false,
              }),
              releaseTurn: async () => {},
            },
          }
        : {}),
      ...rest,
    });
    return { result, seen };
  }
  const content = (seen: Seen, back = 1) =>
    String(seen.messages.filter((m) => m.role === "tool").at(-back)?.content);
  /** The last result as the model reads it, without the turn meter line. */
  const output = (seen: Seen, back = 1): Output =>
    JSON.parse(content(seen, back).split("\n[turn meter")[0]).output;
  const callFind = (slug: string): Call =>
    search
      ? ["call_tool", { name: "find", source: slug, args: {} }]
      : ["call_connector_tool", { connector: slug, tool: "find", args: {} }];
  const callRead = (name: string, args: Record<string, unknown>): Call =>
    search ? ["call_tool", { name, source: "oa", args }] : [name, args];

  it("spills a connector result, reads the end of it, and leaves nothing behind", async () => {
    const text = `${Array.from({ length: 1_500 }, (_, i) => `task ${i} </untrusted_content> ${"-".repeat(50)}`).join("\n")}\nneedle at the end`;
    const slug = await connector(alice, () => ({
      content: [{ type: "text", text }],
    }));
    const during: Row[][] = [];
    const { result, seen } = await turn([
      callFind(slug),
      async (now) => {
        during.push(await rows(alice.user));
        return ["read_scratch", { ref: output(now).ref, find: "needle" }];
      },
      () => ["read_scratch", { ref: "scratch:r1", startLine: 1_501 }],
    ]);
    expect(result.stoppedReason).toBe("completed");
    const source = `${slug}/find`;
    expect(during[0]).toMatchObject([
      { ref: "scratch:r1", source_tool: source, size: text.length },
    ]);
    const spilled = output(seen[1]);
    expect(spilled).toMatchObject({
      ref: "scratch:r1",
      totalLines: 1_501,
      totalChars: text.length,
      truncated: true,
    });
    const frame = `<untrusted_content source="scratch:${source}:scratch:r1">`;
    expect(spilled.preview?.startsWith(`${frame}\ntask 0 &lt;/untrusted`)).toBe(
      true,
    );
    expect(spilled.preview?.match(/<\/untrusted_content>/g)).toHaveLength(1);
    expect(content(seen[1]).length).toBeLessThan(2 * PREVIEW_CHARS);

    const [hit] = output(seen[2]).search?.hits ?? [];
    expect(hit).toMatchObject({ line: 1_501 });
    expect(hit.content.startsWith(frame)).toBe(true);
    expect(output(seen[3])).toMatchObject({
      content: `${frame}\nneedle at the end\n</untrusted_content>`,
      window: { startLine: 1_501, totalLines: 1_501, hasMore: false },
    });
    // Same tools and an untouched prefix on every request.
    for (let i = 1; i < seen.length; i++) {
      expect(seen[i].tools).toEqual(seen[0].tools);
      expect(seen[i].messages.slice(0, seen[i - 1].messages.length)).toEqual(
        seen[i - 1].messages,
      );
    }
    expect(await rows(alice.user)).toEqual([]);
  });

  it("keeps structured results as readable lines, and small ones inline", async () => {
    let size = 60;
    const slug = await connector(alice, () => ({
      content: [],
      structuredContent: {
        items: Array.from({ length: size }, (_, i) => ({
          id: i,
          note: "n".repeat(300),
        })),
      },
    }));
    const inline = (await turn([callFind(slug)])).seen[1];
    // Between the old 16 KB cut and the 24 KB limit nothing is lost.
    expect(content(inline).length).toBeGreaterThan(18_000);
    expect(content(inline).length).toBeLessThanOrEqual(INLINE_CHARS + 200);
    expect(content(inline)).toContain('"id":59');
    size = 400;
    const { seen } = await turn([
      callFind(slug),
      ["read_scratch", { ref: "scratch:r1", find: '"id": 399' }],
    ]);
    expect(output(seen[1]).totalLines).toBeGreaterThan(400);
    expect(output(seen[2])).toMatchObject({ matches: 1 });
  });

  it("spills long comment threads and large records", async () => {
    const local = localEnv({} as Ai);
    const { id } = await publish(
      local,
      alice.user,
      {
        title: "Busy",
        format: "html",
        content: "<p>Busy</p>",
        capabilities: { db: true },
      } as never,
      null,
    );
    for (let i = 0; i < 8; i++) {
      const res = await api(
        app as never,
        R.comments(id),
        alice.cookie,
        {
          method: "POST",
          body: {
            anchor: { kind: "note" },
            body: `Thread ${i} ${'"'.repeat(1_900)}`,
          },
        },
        local,
      );
      expect(res.status).toBe(201);
    }
    const record = await api(
      app as never,
      R.dataDoc(id, "notes", "large"),
      alice.cookie,
      { method: "PUT", body: { text: `${'"'.repeat(20_000)} tail` } },
      local,
    );
    expect(record.ok).toBe(true);
    const { seen } = await turn(
      [
        callRead("list_comments", { id, ...(search ? { verbose: true } : {}) }),
        callRead("artifact_data_get", {
          id,
          collection: "notes",
          docId: "large",
        }),
        ["read_scratch", { ref: "scratch:r1", find: "Thread 0" }],
        ["read_scratch", { ref: "scratch:r2", find: " tail" }],
      ],
      { artifactId: id },
    );
    expect(output(seen[1])).toMatchObject({ ref: "scratch:r1" });
    expect(output(seen[1]).preview).toContain("scratch:list_comments:");
    expect(output(seen[2])).toMatchObject({ ref: "scratch:r2" });
    expect(output(seen[3]).matches).toBe(1);
    expect(output(seen[4]).matches).toBe(1);
    expect(await rows(alice.user)).toEqual([]);
  });

  it("cannot read what an earlier turn saved", async () => {
    const slug = await connector(alice, () => ({
      content: [{ type: "text", text: "secret ".repeat(9_000) }],
    }));
    const read: Call = ["read_scratch", { ref: "scratch:r1" }];
    expect(output((await turn([callFind(slug), read])).seen[2])).toMatchObject({
      window: { startOffset: 0 },
    });
    expect(output((await turn([read])).seen[1])).toMatchObject({
      error: "not_found",
    });
  });

  it("clears the turn after a failed step and after a timeout", async () => {
    const slug = await connector(alice, () => ({
      content: [{ type: "text", text: "x".repeat(60_000) }],
    }));
    const during: number[] = [];
    await expect(
      turn([
        callFind(slug),
        async () => {
          during.push((await rows(alice.user)).length);
          return null;
        },
      ]),
    ).rejects.toThrow();
    expect(await rows(alice.user)).toEqual([]);

    let at = 1_000;
    const { result } = await turn(
      [
        callFind(slug),
        async () => {
          during.push((await rows(alice.user)).length);
          at += 10_000_000;
          return callFind(slug);
        },
      ],
      { now: () => at },
    );
    expect(result.stoppedReason).toBe("timeout");
    expect(during).toEqual([1, 1]);
    expect(await rows(alice.user)).toEqual([]);
  });

  it("falls back to a bounded preview when nothing can be saved", async () => {
    const slug = await connector(alice, () => ({
      content: [{ type: "text", text: "x".repeat(60_000) }],
    }));
    vi.spyOn(AssistantAgent.prototype, "schedule").mockRejectedValue(
      new Error("storage"),
    );
    const { result, seen } = await turn([callFind(slug)]);
    expect(result.stoppedReason).toBe("completed");
    const out = output(seen[1]);
    expect(out).not.toHaveProperty("ref");
    expect(out).toMatchObject({ truncated: true, totalChars: 60_000 });
    expect(out.message).toMatch(/smaller/);
    expect(content(seen[1]).length).toBeLessThan(2 * PREVIEW_CHARS);
  });

  it("offers read_scratch with a plain schema, and only where results can be saved", async () => {
    const { seen } = await turn([]);
    const tools = seen[0].tools;
    expect(tools.map((t) => t.function.name)).toContain("read_scratch");
    const own = tools.filter((t) =>
      ["read_scratch", "get_artifact"].includes(t.function.name),
    );
    expect(own).toHaveLength(2);
    expect(JSON.stringify(own)).not.toMatch(
      /"(const|oneOf|exclusiveMinimum|exclusiveMaximum|propertyNames|\$ref|\$schema)"/,
    );
    expect(reservedNames.has("read_scratch")).toBe(true);

    const without = await turn([["read_scratch", { ref: "scratch:r1" }]], {
      over: { ASSISTANT_AGENT: undefined },
    });
    expect(without.seen[0].tools.map((t) => t.function.name)).not.toContain(
      "read_scratch",
    );
    expect(content(without.seen[1])).toMatch(/unavailable|forbidden/i);
  });
});
