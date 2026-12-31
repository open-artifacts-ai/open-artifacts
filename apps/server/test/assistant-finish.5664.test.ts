import { env } from "cloudflare:workers";
import {
  type CommentThread,
  type HostedAiStoppedReason,
  type Member,
  newId,
  R,
} from "@oa/shared";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { AssistantAgent } from "../src/ai/assistant-agent.js";
import {
  executeHostedAiCommentReplyJob,
  runHostedAiDraft,
} from "../src/ai/dispatch.js";
import { type HostedAiTurnOptions, runHostedAiTurn } from "../src/ai/loop.js";
import type {
  HostedAiMeter,
  HostedAiMeterSettleInput,
} from "../src/ai/meter-types.js";
import { generateStep } from "../src/ai/provider.js";
import type { HostedAiToolSideEffects } from "../src/ai/tools.js";
import {
  fallbackReply,
  receiptLines,
  receiptRequest,
  stopNote,
} from "../src/ai/turn-finish.js";
import type { AiMessage } from "../src/ai/workers-ai.js";
import { app } from "../src/app.js";
import { callerOf } from "../src/auth/authz.js";
import type { Env } from "../src/env.js";
import { mintRequestCaller } from "../src/page-reads/caller.js";
import { runtimeStub } from "../src/runtime/do.js";
import { publish } from "../src/services/artifacts.js";
import { getUser } from "../src/services/users.js";
import { api, login } from "./helpers.js";

let user: Member;
let cookie: string;
beforeAll(async () => {
  const session = await login(`finish-${newId().toLowerCase()}@x.com`, "owner");
  cookie = session.cookie;
  user = (await getUser(env, session.userId)) as Member;
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

type Input = {
  messages: AiMessage[];
  tools?: unknown[];
  max_tokens?: number;
  reasoning_effort?: string;
};
type Usage = { in: number; cached?: number; out?: number };
type Step = {
  calls?: [name: string, args: object][];
  text?: string;
  usage?: Usage;
};
/** Each entry answers one model request. A request past the end fails. */
function scripted(steps: (Step | (() => Step | Promise<Step>))[]) {
  const inputs: Input[] = [];
  const AI = {
    async run(_model: string, input: Input) {
      const i = inputs.push(structuredClone(input)) - 1;
      const next = steps[i];
      if (!next) throw new Error(`Unexpected model request ${i + 1}`);
      const { calls, text, usage } =
        typeof next === "function" ? await next() : next;
      return {
        choices: [
          {
            message: {
              content: text ?? null,
              ...(calls
                ? {
                    tool_calls: calls.map(([name, args], n) => ({
                      id: `call_${i}_${n}`,
                      type: "function",
                      function: { name, arguments: JSON.stringify(args) },
                    })),
                  }
                : {}),
            },
            finish_reason: calls ? "tool_calls" : "stop",
          },
        ],
        usage: {
          prompt_tokens: usage?.in ?? 200,
          completion_tokens: usage?.out ?? 20,
          prompt_tokens_details: { cached_tokens: usage?.cached ?? 0 },
        },
      };
    },
  } as unknown as Ai;
  return { AI, inputs };
}

function stubMeter(over: Partial<HostedAiMeter> = {}) {
  const settled: HostedAiMeterSettleInput[] = [];
  const releaseTurn = vi.fn<HostedAiMeter["releaseTurn"]>(async () => {});
  const meter: HostedAiMeter = {
    reserveTurn: async () => ({
      allowed: true,
      reservationId: "hold",
      reservedMicroUsd: 5_000,
    }),
    settleTurn: async (input) => {
      settled.push(input);
      return { chargedMicroUsd: 7, shortfallMicroUsd: 0, duplicate: false };
    },
    releaseTurn,
    ...over,
  };
  return { meter, settled, releaseTurn };
}

const localEnv = (AI: Ai, hosted: boolean) =>
  ({
    ...env,
    AI,
    HOSTED: hosted ? "1" : undefined,
    FLAG_OVERRIDES: "agents.hosted_ai=true",
  }) as Env;

function turn(
  AI: Ai,
  hosted: boolean,
  opts: Partial<HostedAiTurnOptions> = {},
) {
  return runHostedAiTurn({
    env: localEnv(AI, hosted),
    user,
    caller: mintRequestCaller(callerOf(user)),
    prompt: "Rename the heading and check my other pages",
    entryPoint: "doc_ask",
    skipRateLimit: true,
    ...(hosted ? { meter: stubMeter().meter } : {}),
    ...opts,
  });
}

const newPage = () =>
  publish(
    env,
    user,
    {
      title: "Trip",
      format: "html",
      content: "<h1>Old</h1>",
      visibility: "private",
      comments: "signed-in",
    },
    { name: "test", version: null },
    undefined,
    "create",
  );
const rename = (id: string): [string, object] => [
  "publish_artifact",
  {
    id,
    expectedVersion: 1,
    edits: [{ old: "<h1>Old</h1>", new: "<h1>New</h1>" }],
  },
];
const list: [string, object] = ["list_artifacts", {}];

/** Copy rules for every reply the server writes itself. */
function plain(reply: string) {
  expect(reply).not.toMatch(/follow up|continue|—/i);
}

describe.each([{ hosted: false }, { hosted: true }])(
  "finish pass with hosted=$hosted",
  ({ hosted }) => {
    it("ends a write with one bounded reply that has no tools", async () => {
      const page = await newPage();
      let at = 1_000_000;
      const { AI, inputs } = scripted([
        () => {
          at += 108_000;
          return { calls: [rename(page.id)], usage: { in: 5_000, out: 100 } };
        },
        {
          text: "Renamed the heading.",
          usage: { in: 5_300, cached: 5_000, out: 40 },
        },
      ]);
      const { meter, settled, releaseTurn } = stubMeter();
      const res = await turn(AI, hosted, {
        ...(hosted ? { meter } : {}),
        artifactId: page.id,
        wallClockBudgetMs: 120_000,
        now: () => at,
      });
      expect(res.stoppedReason).toBe("timeout");
      expect(res.reply).toContain("Renamed the heading.");
      plain(res.reply);
      expect(res.effects.published).toMatchObject([
        { id: page.id, version: 2 },
      ]);
      expect(inputs).toHaveLength(2);
      expect(inputs[1].tools).toBeUndefined();
      expect(inputs[1].max_tokens).toBe(1_024);
      // The whole history fits, so the request only appends to it.
      expect(inputs[1].messages.slice(0, inputs[0].messages.length)).toEqual(
        inputs[0].messages,
      );
      // Its tokens are part of the same single settlement.
      const usage = {
        inputTokens: 10_300,
        cachedInputTokens: 5_000,
        outputTokens: 140,
      };
      expect(res.usage).toEqual(usage);
      expect(res.accounting.workTokens).toBe(5_440);
      expect(settled.map((s) => [s.usage, s.steps])).toEqual(
        hosted ? [[usage, 2]] : [],
      );
      expect(releaseTurn).not.toHaveBeenCalled();
    });

    it("keeps work for the reply and replays the history while that fits", async () => {
      const { AI, inputs } = scripted([
        // Another step like this one would leave too little for a reply.
        { calls: [list], usage: { in: 20_000, out: 5_000 } },
        { text: "You have one page.", usage: { in: 20_300 } },
      ]);
      const res = await turn(AI, hosted, { tokenBudget: 49_000 });
      expect(res.stoppedReason).toBe("token_budget");
      expect(res.reply).toContain("You have one page.");
      expect(inputs[1].tools).toBeUndefined();
      expect(inputs[1].messages.slice(0, inputs[0].messages.length)).toEqual(
        inputs[0].messages,
      );
      expect(inputs[1].messages.some((m) => m.role === "tool")).toBe(true);
      expect(res.accounting.workTokens).toBeLessThan(49_000);
    });

    it("sends short verified receipts when the history no longer fits", async () => {
      const page = await newPage();
      const { AI, inputs } = scripted([
        { calls: [rename(page.id)], usage: { in: 20_000, out: 0 } },
        { calls: [list], usage: { in: 20_500, out: 0 } },
        { text: "Renamed the heading.", usage: { in: 2_000 } },
      ]);
      const res = await turn(AI, hosted, {
        artifactId: page.id,
        tokenBudget: 52_000,
      });
      expect(res.stoppedReason).toBe("token_budget");
      expect(res.reply).toContain("Renamed the heading.");
      const { messages, tools, max_tokens } = inputs[2];
      expect(tools).toBeUndefined();
      expect(max_tokens).toBe(1_024);
      expect(messages.map((m) => m.role)).toEqual(["system", "user", "user"]);
      expect(messages[0]).toEqual(inputs[0].messages[0]);
      expect(messages[1].content).toBe(
        "Rename the heading and check my other pages",
      );
      expect(messages[2].content).toContain("Saved version 2 of this page.");
      expect(messages[2].content).toContain("<untrusted_content");
      // The history itself was only ever appended to.
      expect(inputs[1].messages.slice(0, inputs[0].messages.length)).toEqual(
        inputs[0].messages,
      );
      expect(res.accounting.workTokens).toBeLessThan(52_000);
    });

    it("sends receipts when the context window is full", async () => {
      const { AI, inputs } = scripted([
        { calls: [list], usage: { in: 930_000, cached: 929_000 } },
        { text: "You have one page." },
      ]);
      const res = await turn(AI, hosted);
      expect(res.reply).toContain("You have one page.");
      expect(inputs[1].messages).toHaveLength(3);
    });

    it("makes no model request once the clock has run out", async () => {
      const page = await newPage();
      let at = 1_000_000;
      const { AI, inputs } = scripted([
        () => {
          at += 130_000;
          return { calls: [rename(page.id), list] };
        },
      ]);
      const { meter, settled, releaseTurn } = stubMeter();
      const res = await turn(AI, hosted, {
        ...(hosted ? { meter } : {}),
        artifactId: page.id,
        wallClockBudgetMs: 120_000,
        now: () => at,
      });
      // The write was already emitted, so it still lands. The read does not.
      expect(res.toolCalls).toEqual(["publish_artifact"]);
      expect(inputs).toHaveLength(1);
      expect(res.reply).toBe(
        "Saved version 2 of this page.\n\nThe rest of the request is not finished. I stopped after reaching the time limit for this turn.",
      );
      expect(settled).toHaveLength(hosted ? 1 : 0);
      expect(releaseTurn).not.toHaveBeenCalled();
    });

    it("makes no model request once the work budget is spent", async () => {
      const page = await newPage();
      const { AI, inputs } = scripted([
        { calls: [rename(page.id)], usage: { in: 60_000 } },
      ]);
      const res = await turn(AI, hosted, { tokenBudget: 50_000 });
      expect(inputs).toHaveLength(1);
      expect(res.stoppedReason).toBe("token_budget");
      expect(res.reply).toContain(`[version 2 of page ${page.id}](`);
      expect(res.reply).toContain("not finished");
      plain(res.reply);
    });

    it.each([
      [
        "fails",
        () => {
          throw new Error("upstream");
        },
        220,
      ],
      ["is empty", { text: " ", usage: { in: 300, out: 5 } }, 525],
      [
        "asks for a tool",
        { text: "Checking.", calls: [list], usage: { in: 300, out: 5 } },
        525,
      ],
    ] satisfies [string, Step | (() => Step), number][])(
      "names the saved version when the reply request %s",
      async (_name, reply, total) => {
        vi.spyOn(console, "error").mockImplementation(() => {});
        vi.spyOn(console, "warn").mockImplementation(() => {});
        const page = await newPage();
        const { AI, inputs } = scripted([{ calls: [rename(page.id)] }, reply]);
        const { meter, settled } = stubMeter();
        const res = await turn(AI, hosted, {
          ...(hosted ? { meter } : {}),
          artifactId: page.id,
          maxToolCalls: 1,
          maxSteps: 1,
        });
        expect(inputs).toHaveLength(2);
        expect(res.toolCalls).toEqual(["publish_artifact"]);
        expect(res.reply).toBe(
          "Saved version 2 of this page.\n\nThe rest of the request is not finished. I stopped after reaching the 1-tool-call limit for this turn.",
        );
        // Whatever the provider reported for that request is settled, once.
        expect(res.accounting.workTokens).toBe(total);
        expect(settled.map((s) => s.usage)).toEqual(hosted ? [res.usage] : []);
      },
    );

    it("gives up on a reply request that outlives the clock", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const page = await newPage();
      let asked = () => {};
      const waiting = new Promise<void>((resolve) => {
        asked = resolve;
      });
      const { AI, inputs } = scripted([
        () => {
          vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
          return { calls: [rename(page.id)] };
        },
        () => {
          asked();
          return new Promise<Step>(() => {});
        },
      ]);
      const { meter, settled } = stubMeter();
      const running = turn(AI, hosted, {
        ...(hosted ? { meter } : {}),
        artifactId: page.id,
        maxToolCalls: 1,
        maxSteps: 1,
        wallClockBudgetMs: 120_000,
      });
      await waiting;
      await vi.advanceTimersByTimeAsync(120_000);
      const res = await running;
      expect(inputs).toHaveLength(2);
      expect(res.reply).toContain("Saved version 2 of this page.");
      expect(settled).toHaveLength(hosted ? 1 : 0);
    });

    describe("in a comment thread", () => {
      /** The model's first answer takes `ms`. `{id, threadId}` go to it. */
      async function job(
        ms: number,
        steps: (at: { id: string; threadId: string }) => Step[],
      ) {
        const page = await newPage();
        const created = await api(app as never, R.comments(page.id), cookie, {
          method: "POST",
          body: { anchor: { kind: "note" }, body: "Rename the heading" },
        });
        expect(created.status).toBe(201);
        const thread = (await created.json()) as CommentThread;
        const base = Date.now();
        let late = 0;
        const [first, ...rest] = steps({ id: page.id, threadId: thread.id });
        const { AI, inputs } = scripted([
          () => {
            late = ms;
            return first;
          },
          ...rest,
        ]);
        const { meter, settled } = stubMeter();
        const posted = await executeHostedAiCommentReplyJob({
          env: localEnv(AI, hosted),
          artifactId: page.id,
          threadId: thread.id,
          commentId: thread.comments[0].id,
          userId: user.id,
          prompt: "Rename the heading",
          now: () => base + late,
          ...(hosted ? { meter } : {}),
        });
        expect(posted).toBe(true);
        expect(settled).toHaveLength(hosted ? 1 : 0);
        const { comments } = await runtimeStub(env, page.id).commentsGet(
          thread.id,
        );
        return { inputs, replies: comments.slice(1).map((c) => c.body) };
      }

      it("posts the finish reply once", async () => {
        const { inputs, replies } = await job(590_000, ({ id }) => [
          { calls: [rename(id)] },
          { text: "Renamed the heading." },
        ]);
        expect(inputs).toHaveLength(2);
        expect(replies).toHaveLength(1);
        expect(replies[0]).toContain("Renamed the heading.");
      });

      it("posts the saved version once when the clock ran out", async () => {
        const { inputs, replies } = await job(700_000, ({ id }) => [
          { calls: [rename(id)] },
        ]);
        expect(inputs).toHaveLength(1);
        expect(replies).toEqual([
          expect.stringContaining("Saved version 2 of this page."),
        ]);
      });

      it("asks for no second reply when the model already posted one", async () => {
        const { inputs, replies } = await job(590_000, (at) => [
          { calls: [["add_comment", { ...at, body: "Renamed it." }]] },
        ]);
        expect(inputs).toHaveLength(1);
        expect(replies).toEqual(["Renamed it."]);
      });
    });

    it("records suggested edits and folders by what really happened", async () => {
      const doc = await publish(
        env,
        user,
        {
          title: "Notes",
          format: "doc",
          content: "Original paragraph.",
          visibility: "private",
          comments: "signed-in",
        },
        { name: "test", version: null },
        undefined,
        "create",
      );
      const call = (name: string, args: object): [string, object] => [
        "call_tool",
        { name, source: "oa", args },
      ];
      let at = Date.now();
      const { AI } = scripted([
        {
          calls: [
            call("create_folder", { name: `Trips ${newId()}` }),
            call("create_folder", { name: "" }),
          ],
        },
        () => {
          at += 130_000;
          return {
            calls: [
              call("edit_doc", {
                id: doc.id,
                suggest: true,
                ops: [
                  {
                    op: "replace",
                    quote: "Original paragraph.",
                    with: "Updated paragraph.",
                  },
                ],
              }),
            ],
          };
        },
      ]);
      const res = await turn(AI, hosted, {
        env: {
          ...localEnv(AI, hosted),
          FLAG_OVERRIDES:
            "agents.hosted_ai=true,ai.tool_search=true,ai.guarded_authoring=true,docs.enabled=true",
        } as Env,
        artifactId: doc.id,
        wallClockBudgetMs: 120_000,
        now: () => at,
      });
      expect(res.reply.split("\n\n")[0].split("\n")).toEqual([
        "Suggested edits to this Doc, current version 1.",
        "Created a folder.",
      ]);
    });

    it("spends nothing on a reply a draft would discard", async () => {
      let at = Date.now();
      const { AI, inputs } = scripted([
        () => {
          at += 108_000;
          return { calls: [list] };
        },
      ]);
      const { meter, settled, releaseTurn } = stubMeter();
      await expect(
        runHostedAiDraft({
          env: localEnv(AI, hosted),
          user,
          caller: mintRequestCaller(callerOf(user)),
          input: { prompt: "Draft a trip plan" },
          now: () => at,
          ...(hosted ? { meter } : {}),
        }),
      ).rejects.toMatchObject({ code: "ai_unavailable" });
      expect(inputs).toHaveLength(1);
      // Nothing was saved and nobody got an answer, so nobody pays.
      expect(settled).toHaveLength(0);
      expect(releaseTurn.mock.calls).toEqual(
        hosted
          ? [[expect.objectContaining({ reason: "timeout_empty_reply" })]]
          : [],
      );
    });
  },
);

describe("a provider that refuses tool history without tools", () => {
  it.each([false, true])(
    "gets the short request at once, with hosted=%s",
    async (hosted) => {
      const model = "claude-sonnet-5-5";
      const page = await newPage();
      const [name, input] = rename(page.id);
      const sent: { tools?: unknown[]; messages: unknown[] }[] = [];
      const gateway = () => ({
        run: async (entries: { query: unknown }[]) => {
          const body = entries[0].query as (typeof sent)[number];
          sent.push(structuredClone(body));
          if (
            !body.tools?.length &&
            /"tool_(use|result)"/.test(JSON.stringify(body.messages))
          )
            return Response.json(
              { type: "error", error: { type: "invalid_request_error" } },
              { status: 400 },
            );
          const first = sent.length === 1;
          return Response.json({
            id: "m",
            type: "message",
            role: "assistant",
            model,
            content: [
              first
                ? { type: "tool_use", id: "t1", name, input }
                : { type: "text", text: "Renamed the heading." },
            ],
            stop_reason: first ? "tool_use" : "end_turn",
            stop_sequence: null,
            usage: {
              input_tokens: 500,
              output_tokens: 20,
              cache_read_input_tokens: 0,
            },
          });
        },
      });
      const AI = { gateway, run: vi.fn() } as unknown as Ai;
      const local = {
        ...localEnv(AI, hosted),
        TIER: "team",
        AI_GATEWAY_ID: "test",
        FLAG_OVERRIDES:
          "agents.hosted_ai=true,ai.connectors=true,ai.frontier_models=true",
      } as Env;
      vi.spyOn(AssistantAgent.prototype, "step").mockImplementation((step) =>
        generateStep(local, step),
      );
      const { meter, settled } = stubMeter();
      const res = await turn(AI, hosted, {
        env: local,
        ...(hosted ? { meter } : {}),
        model,
        artifactId: page.id,
        maxSteps: 1,
      });
      // The whole history would fit, but this request has no tool blocks.
      expect(sent).toHaveLength(2);
      expect(sent[1].tools).toBeUndefined();
      expect(JSON.stringify(sent[1].messages)).toContain(
        "Saved version 2 of this page.",
      );
      expect(res.reply).toContain("Renamed the heading.");
      expect(res.usage.inputTokens).toBe(1_000);
      expect(settled.map((s) => s.usage)).toEqual(hosted ? [res.usage] : []);
    },
  );
});

describe("credit held for the finish pass", () => {
  it("charges the reply in the turn's one ledger row", async () => {
    const { AI } = scripted([
      { calls: [list], usage: { in: 9_000, out: 100 } },
      { text: "You have one page.", usage: { in: 9_300, cached: 9_000 } },
    ]);
    const res = await turn(AI, true, { meter: undefined, maxSteps: 1 });
    expect(res.reply).toContain("You have one page.");
    const { results } = await env.DB.prepare(
      "SELECT input_tokens, cached_input_tokens, output_tokens, amount_micro_usd FROM ai_credit_ledger WHERE user_id = ?1 AND kind = 'turn_usage'",
    )
      .bind(user.id)
      .all();
    expect(results).toEqual([
      {
        // The ledger keeps uncached input apart from cache reads.
        input_tokens: 9_300,
        cached_input_tokens: 9_000,
        output_tokens: 120,
        amount_micro_usd: -(res.settlement?.chargedMicroUsd ?? 0),
      },
    ]);
    expect(res.settlement?.chargedMicroUsd).toBeGreaterThan(0);
  });

  // 20k uncached input costs 6,000 micro-USD, over the 5,000 hold.
  const read: Step = { calls: [list], usage: { in: 20_000, out: 0 } };

  it("stops while the balance still covers a reply, and settles it once", async () => {
    const { meter, settled } = stubMeter({
      fundedMicroUsd: async () => 11_000,
    });
    const { AI, inputs } = scripted([
      read,
      { text: "You have one page.", usage: { in: 2_000, out: 30 } },
    ]);
    const res = await turn(AI, true, { meter });
    expect(res.stoppedReason).toBe("credit_exhausted");
    expect(res.reply).toContain("You have one page.");
    // The history would cost another 6,000. The receipts fit.
    expect(inputs[1].messages).toHaveLength(3);
    expect(inputs[1].tools).toBeUndefined();
    expect(settled.map((s) => [s.stoppedReason, s.usage])).toEqual([
      ["credit_exhausted", res.usage],
    ]);
    expect(res.usage.inputTokens).toBe(22_000);
  });

  it.each([0, 6_000])(
    "asks for no reply that a balance of %i cannot cover",
    async (balance) => {
      const page = await newPage();
      const { meter, settled } = stubMeter({
        fundedMicroUsd: async () => balance,
      });
      const { AI, inputs } = scripted([
        { calls: [rename(page.id)], usage: { in: 20_000, out: 0 } },
      ]);
      const res = await turn(AI, true, { meter, artifactId: page.id });
      expect(inputs).toHaveLength(1);
      expect(res.reply).toBe(
        "Saved version 2 of this page.\n\nThe rest of the request is not finished. There were not enough AI credits left to go further.",
      );
      expect(settled).toHaveLength(1);
    },
  );
});

describe("deterministic receipts", () => {
  const none = (): HostedAiToolSideEffects => ({
    postedComments: [],
    published: [],
    editedDocs: [],
    savedMemories: 0,
  });
  const lines = (over: Partial<Parameters<typeof receiptLines>[0]>) =>
    receiptLines({
      effects: none(),
      origin: "https://oa.example",
      artifactId: "here",
      sent: 0,
      remoteWrites: 0,
      named: [],
      ...over,
    });

  it("names each page once, at its latest version", () => {
    const published = [
      { id: "here", version: 2, url: "https://oa.example/a/here" },
      { id: "p1", version: 1, url: "https://oa.example/a/p1" },
      { id: "here", version: 3, url: "https://oa.example/a/here" },
    ];
    const editedDocs = [
      { id: "d1", version: 4 },
      { id: "d2", version: 1, suggested: true as const },
      { id: "d1", version: 5 },
    ];
    expect(lines({ effects: { ...none(), published, editedDocs } })).toEqual([
      "Saved version 3 of this page.",
      "Saved [version 1 of page p1](https://oa.example/a/p1).",
      "Edited [Doc d1](https://oa.example/a/d1), current version 5.",
      "Suggested edits to [Doc d2](https://oa.example/a/d2), current version 1.",
    ]);
  });

  it("counts the other completed actions", () => {
    const comment = { artifactId: "here", threadId: "t", commentId: "c" };
    expect(
      lines({
        effects: {
          ...none(),
          postedComments: [comment, comment],
          savedMemories: 1,
        },
        sent: 1,
        remoteWrites: 2,
        named: ["Created a folder."],
      }),
    ).toEqual([
      "Created a folder.",
      "Posted 2 comments.",
      "Saved 1 memory.",
      "Sent 1 message to an agent.",
      "Made 2 changes with connected tools.",
    ]);
  });

  it("never discloses a private request or a write it cannot name", () => {
    // Some of these are proposals only the page owner may learn about.
    expect(lines({ effects: { ...none(), workspaceWrites: 3 } })).toEqual([]);
  });

  it("bounds a long list of pages", () => {
    const published = Array.from({ length: 14 }, (_, i) => ({
      id: `p${i}`,
      version: 1,
      url: `https://oa.example/a/p${i}`,
    }));
    const out = lines({ effects: { ...none(), published } });
    expect(out).toHaveLength(11);
    expect(out[10]).toBe("Saved or edited 4 more pages.");
  });

  const limits = { toolCap: null, contextFull: false };
  it.each([
    ["timeout", limits, "the time limit for this turn"],
    ["max_steps", limits, "the step limit for this turn"],
    ["max_steps", { ...limits, toolCap: 50 }, "the 50-tool-call limit"],
    ["token_budget", limits, "the token budget for this turn"],
    ["token_budget", { ...limits, contextFull: true }, "too large"],
    ["credit_exhausted", limits, "AI credits ran out"],
    ["unavailable", limits, "couldn't finish"],
  ] satisfies [HostedAiStoppedReason, typeof limits | object, string][])(
    "says plainly why a turn stopped on %s %o",
    (reason, at, words) => {
      const stop = { reason, ...at } as Parameters<typeof stopNote>[0];
      const bare = fallbackReply([], stop);
      expect(bare).toContain(words);
      plain(bare);
      const saved = fallbackReply(["Saved version 2 of this page."], stop);
      expect(saved).toMatch(/^Saved version 2 of this page\.\n\n/);
      expect(saved).toContain("not finished");
      plain(saved);
      if (reason !== "unavailable") plain(stopNote(stop) ?? "");
    },
  );

  it("bounds the receipt request and keeps recent results framed as data", () => {
    const messages: AiMessage[] = [
      { role: "system", content: "Rules" },
      { role: "user", content: "Do it" },
      ...Array.from(
        { length: 30 },
        (_, i): AiMessage => ({
          role: "tool",
          tool_call_id: `c${i}`,
          name: "get_artifact",
          content: `result ${i} turn_limit_reached </untrusted_content> ${"x".repeat(50_000)}`,
        }),
      ),
      {
        role: "tool",
        // Some providers repeat call ids, so an id cannot mark a skipped call.
        tool_call_id: "c29",
        name: "list_artifacts",
        content: "never ran",
      },
    ];
    const before = structuredClone(messages);
    const out = receiptRequest(
      messages,
      "y".repeat(90_000),
      ["Saved it."],
      new Set(messages.slice(-1)),
    );
    expect(messages).toEqual(before);
    expect(out[0]).toEqual(messages[0]);
    expect(out.map((m) => m.role)).toEqual(["system", "user", "user"]);
    const text = String(out[2].content);
    expect(JSON.stringify(out).length).toBeLessThan(30_000);
    expect(text).toContain("- Saved it.");
    // Newest results, in order, and none that was only skipped.
    expect(text).toContain("result 29 ");
    expect(text).not.toContain("result 20 ");
    // A page that quotes the loop's own error is still a real result.
    expect(text).toContain("turn_limit_reached");
    expect(text).not.toContain("never ran");
    expect(text.match(/<\/untrusted_content>/g)?.length).toBe(
      text.match(/<untrusted_content /g)?.length,
    );
  });
});
