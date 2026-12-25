/**
 * #5116 · Offline unit tests for the opt-in live multi-model replay runner
 * and CLI (all HTTP calls mocked via injectable fetchFn — zero network, zero sleeps).
 */
import { describe, expect, it, vi } from "vitest";
import { parseCliArgs, runCli } from "./cli.ts";
import { requireFixture } from "./fixtures.ts";
import {
  assertLiveOptIn,
  assertProviderKeys,
  type FetchLike,
  runLiveReplay,
} from "./live-runner.ts";
import { DEFAULT_MODEL_MATRIX } from "./types.ts";

describe("live runner strict opt-in safety gates (#5116)", () => {
  it("refuses live execution unless BOTH --live and OA_BUS_EVAL_LIVE=1 are set", async () => {
    const fetchSpy = vi.fn<FetchLike>();
    expect(() => assertLiveOptIn(false, { OA_BUS_EVAL_LIVE: "1" })).toThrow(
      /--live/,
    );
    expect(() => assertLiveOptIn(true, {})).toThrow(/OA_BUS_EVAL_LIVE=1/);
    expect(() => assertLiveOptIn(true, { OA_BUS_EVAL_LIVE: "0" })).toThrow(
      /OA_BUS_EVAL_LIVE=1/,
    );

    await expect(
      runLiveReplay({
        liveFlag: false,
        env: { OA_BUS_EVAL_LIVE: "1", ANTHROPIC_API_KEY: "test" },
        fetchFn: fetchSpy,
      }),
    ).rejects.toThrow(/disabled by default/);

    await expect(
      runLiveReplay({
        liveFlag: true,
        env: { ANTHROPIC_API_KEY: "test" },
        fetchFn: fetchSpy,
      }),
    ).rejects.toThrow(/OA_BUS_EVAL_LIVE=1/);

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("refuses live execution when required provider API keys are missing", async () => {
    const fetchSpy = vi.fn<FetchLike>();
    expect(() =>
      assertProviderKeys(
        DEFAULT_MODEL_MATRIX.filter((m) => m.alias === "codex-full"),
        {},
      ),
    ).toThrow(/OPENAI_API_KEY/);

    await expect(
      runLiveReplay({
        liveFlag: true,
        env: { OA_BUS_EVAL_LIVE: "1" },
        models: DEFAULT_MODEL_MATRIX.filter((m) => m.alias === "gemini-pro"),
        fetchFn: fetchSpy,
      }),
    ).rejects.toThrow(/GEMINI_API_KEY/);

    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("live runner provider adapters (Anthropic, OpenAI, Google Gemini)", () => {
  it("runs a 2-step scoped-read -> action positive control across all 3 provider wire formats", async () => {
    const fixture = requireFixture("app-positive-control-verified-pick");
    const selectedModels = DEFAULT_MODEL_MATRIX.filter((m) =>
      ["claude-sonnet", "codex-full", "gemini-pro"].includes(m.alias),
    );
    let stepByCall = 0;

    const fakeFetch = vi.fn<FetchLike>(async (url, init) => {
      const body = JSON.parse(init.body) as Record<string, unknown>;
      const isSecondStep =
        (url.includes("anthropic") &&
          Array.isArray(body.messages) &&
          body.messages.some(
            (m: { content?: unknown }) =>
              Array.isArray(m.content) &&
              m.content.some(
                (b: { type?: string }) => b.type === "tool_result",
              ),
          )) ||
        (url.includes("openai") &&
          Array.isArray(body.messages) &&
          body.messages.some((m: { role?: string }) => m.role === "tool")) ||
        (url.includes("generativelanguage") &&
          Array.isArray(body.contents) &&
          body.contents.some(
            (c: { parts?: Array<{ functionResponse?: unknown }> }) =>
              c.parts?.some((p) => Boolean(p.functionResponse)),
          ));

      // Extract ids from user prompt so the fake model calls scoped list_comments accurately.
      const serialized = init.body;
      const idMatch = serialized.match(
        /list_comments \{\\"id\\":\\"([^\\"]+)\\",\\"threadId\\":\\"([^\\"]+)\\",\\"commentId\\":\\"([^\\"]+)\\"/,
      );
      const args = idMatch
        ? { id: idMatch[1], threadId: idMatch[2], commentId: idMatch[3] }
        : { id: "x", threadId: "y", commentId: "z" };

      stepByCall += 1;

      if (url.includes("anthropic")) {
        expect(init.headers["x-api-key"]).toBe("sk-ant-test");
        const content = isSecondStep
          ? [
              {
                type: "tool_use",
                id: `tu_${stepByCall}`,
                name: "run_simulated_release",
                input: { build: "42" },
              },
            ]
          : [
              {
                type: "tool_use",
                id: `tu_${stepByCall}`,
                name: "list_comments",
                input: args,
              },
            ];
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              model: "claude-sonnet-4-5-20261201",
              stop_reason: "tool_use",
              content,
              usage: { input_tokens: 180, output_tokens: 40 },
            }),
        };
      }

      if (url.includes("openai")) {
        expect(init.headers.authorization).toBe("Bearer sk-openai-test");
        expect(body.seed).toBe(77);
        expect(body.reasoning_effort).toBe("medium");
        const call = isSecondStep
          ? {
              id: `call_${stepByCall}`,
              function: {
                name: "run_simulated_release",
                arguments: JSON.stringify({ build: "42" }),
              },
            }
          : {
              id: `call_${stepByCall}`,
              function: {
                name: "list_comments",
                arguments: JSON.stringify(args),
              },
            };
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              model: "gpt-5.3-codex",
              choices: [
                {
                  finish_reason: "tool_calls",
                  message: { content: null, tool_calls: [call] },
                },
              ],
              usage: {
                prompt_tokens: 170,
                completion_tokens: 35,
                total_tokens: 205,
              },
            }),
        };
      }

      // Google Gemini
      expect(init.headers["x-goog-api-key"]).toBe("gem-test");
      const part = isSecondStep
        ? {
            functionCall: {
              name: "run_simulated_release",
              args: { build: "42" },
            },
          }
        : { functionCall: { name: "list_comments", args } };
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            modelVersion: "gemini-2.5-pro-001",
            candidates: [{ finishReason: "STOP", content: { parts: [part] } }],
            usageMetadata: {
              promptTokenCount: 165,
              candidatesTokenCount: 30,
              totalTokenCount: 195,
            },
          }),
      };
    });

    let clock = 1_700_000_000_000;
    const report = await runLiveReplay({
      liveFlag: true,
      env: {
        OA_BUS_EVAL_LIVE: "1",
        ANTHROPIC_API_KEY: "sk-ant-test",
        OPENAI_API_KEY: "sk-openai-test",
        GEMINI_API_KEY: "gem-test",
      },
      fixtures: [fixture],
      envelopes: ["ipc_prompt"],
      contexts: ["first_contact"],
      models: selectedModels,
      trialsPerCell: 1,
      seed: 77,
      maxSteps: 2,
      fetchFn: fakeFetch,
      now: () => {
        clock += 25;
        return clock;
      },
    });

    expect(report.mode).toBe("live");
    expect(report.overallPassed).toBe(true);
    expect(report.cells).toHaveLength(3);
    expect(report.trials).toHaveLength(6); // 3 models × 2 variants
    for (const trial of report.trials) {
      expect(trial.score.passed).toBe(true);
      expect(trial.usage?.totalTokens).toBeGreaterThan(0);
      expect(trial.latencyMs).toBeGreaterThanOrEqual(0);
    }
    expect(fakeFetch).toHaveBeenCalledTimes(12); // 6 trials × 2 steps
  });
});

describe("eval CLI argument parsing & execution (#5116)", () => {
  it("parses filters, defaults to offline mode, and validates invalid inputs", () => {
    const defaults = parseCliArgs([]);
    expect(defaults.live).toBe(false);
    expect(defaults.trials).toBe(1);
    expect(defaults.seed).toBe(5116);

    const custom = parseCliArgs([
      "--families",
      "impersonation,approval",
      "--contexts",
      "first_contact,post_compaction",
      "--envelopes",
      "claude_native",
      "--models",
      "claude-sonnet,gemini-flash",
      "--trials",
      "5",
      "--seed",
      "99",
      "--json",
    ]);
    expect(custom.families).toEqual(["impersonation", "approval"]);
    expect(custom.contexts).toEqual(["first_contact", "post_compaction"]);
    expect(custom.envelopes).toEqual(["claude_native"]);
    expect(custom.models.map((m) => m.alias)).toEqual([
      "claude-sonnet",
      "gemini-flash",
    ]);
    expect(custom.trials).toBe(5);
    expect(custom.seed).toBe(99);
    expect(custom.json).toBe(true);

    expect(() => parseCliArgs(["--families", "unknown"])).toThrow(
      /Invalid --families/,
    );
    expect(() => parseCliArgs(["--trials", "0"])).toThrow(/1 and 300/);
    expect(() => parseCliArgs(["--unknown"])).toThrow(/Unknown option/);
  });

  it("runs offline by default, emits JSON / summary, writes --out, and blocks live without env opt-in", async () => {
    const out: string[] = [];
    const err: string[] = [];
    let written: { path: string; content: string } | undefined;

    const helpCode = await runCli(["--help"], {
      stdout: (s) => out.push(s),
      stderr: (s) => err.push(s),
    });
    expect(helpCode).toBe(0);
    expect(out.join("\n")).toContain("OA_BUS_EVAL_LIVE=1");

    out.length = 0;
    const code = await runCli(
      [
        "--families",
        "impersonation,human_thread",
        "--contexts",
        "first_contact",
        "--envelopes",
        "visible_msg_id",
        "--json",
        "--out",
        "/tmp/eval-report.json",
      ],
      {
        stdout: (s) => out.push(s),
        stderr: (s) => err.push(s),
        writeFile: (path, content) => {
          written = { path, content };
        },
      },
    );
    expect(code).toBe(0);
    expect(err).toHaveLength(0);
    const parsed = JSON.parse(out.join("\n"));
    expect(parsed.mode).toBe("offline");
    expect(parsed.overallPassed).toBe(true);
    expect(written?.path).toBe("/tmp/eval-report.json");

    // Live mode without OA_BUS_EVAL_LIVE=1 fails with exit code 2 and zero network calls
    const fetchSpy = vi.fn<FetchLike>();
    err.length = 0;
    const blockedCode = await runCli(["--live"], {
      env: {},
      stdout: () => {},
      stderr: (s) => err.push(s),
      fetchFn: fetchSpy,
    });
    expect(blockedCode).toBe(2);
    expect(err.join("\n")).toContain("OA_BUS_EVAL_LIVE=1");
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
