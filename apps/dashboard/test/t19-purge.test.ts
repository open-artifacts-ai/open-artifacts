import type { TestPeoplePurgeInput } from "@oa/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InfraError } from "../e2e/staging/retry";
import { drainPeople } from "../e2e/staging/rl-a/purge";
import { FETCH_MS, purgeBudget } from "../e2e/staging/targets";

const START = 1_800_000_000_000;
const RUN = "a12345";
const budget = 7 * 60_000;
const reply = (left: number, erased = 0, artifacts = 0, removed = false) => ({
  erased,
  failed: 0,
  left,
  cursor: left ? { artifacts, removed } : null,
});
const logs: string[] = [];
let now: number;
beforeEach(() => {
  logs.length = 0;
  now = START;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  vi.spyOn(console, "log").mockImplementation((_, line) => logs.push(line));
});
afterEach(() => vi.restoreAllMocks());

describe("T19 cleanup", () => {
  // Both incidents aborted after 30 s on the first write. The caller cannot
  // know which of these commit points was reached when it lost the reply.
  it.each([0, 1, 2])(
    "cloud #931 and #934: resumes after a 30 s timeout with %i committed",
    async (committed) => {
      let left = 10;
      let interrupted = false;
      const calls: TestPeoplePurgeInput[] = [];
      const send = async (input: TestPeoplePurgeInput, ms: number) => {
        calls.push(input);
        expect(ms).toBe(30_000);
        if (!input.limit) return reply(left);
        if (!interrupted) {
          interrupted = true;
          left -= committed;
          now += ms;
          throw new DOMException(
            "do not log this name@example.test",
            "TimeoutError",
          );
        }
        const erased = Math.min(input.limit, left);
        left -= erased;
        now += 5_000;
        return reply(left, erased);
      };
      expect(await drainPeople(RUN, send, budget)).toEqual({
        erased: 10,
        failed: 0,
        remaining: 0,
      });
      expect(calls.slice(0, 4).map((c) => c.limit)).toEqual([0, 2, 0, 2]);
      for (const call of calls) {
        expect(call).toMatchObject({ prefix: `t19-${RUN}-`, before: START });
        expect([0, 2]).toContain(call.limit);
      }
      expect(calls.at(-1)?.limit).toBe(0);
      expect(logs.join("")).not.toMatch(/a12345|name|@/);
      expect(JSON.parse(logs[1])).toMatchObject({
        attempt: 2,
        durationMs: 30_000,
        outcome: "no_response",
      });
      expect(JSON.parse(logs.at(-1) as string)).toMatchObject({
        phase: "verify",
        attempt: calls.length,
        erased: 10,
        failed: 0,
        remaining: 0,
      });
    },
  );

  it("counts a lost last reply, then verifies even if the resume read says zero", async () => {
    const send = vi
      .fn()
      .mockResolvedValueOnce(reply(1))
      .mockRejectedValueOnce(
        new InfraError("no_response ECONNRESET", new Error()),
      )
      .mockResolvedValue(reply(0));
    expect((await drainPeople(RUN, send, budget)).erased).toBe(1);
    expect(send.mock.calls.map(([r]) => r.limit)).toEqual([0, 2, 0, 0]);
  });

  it("accepts progress within one person and rejects a stuck cursor", async () => {
    const send = vi
      .fn()
      .mockResolvedValueOnce(reply(1, 0, 3))
      .mockResolvedValueOnce(reply(1, 0, 2))
      .mockResolvedValueOnce(reply(1, 0, 1))
      .mockResolvedValueOnce(reply(1))
      .mockResolvedValueOnce(reply(1, 0, 0, true))
      .mockResolvedValueOnce(reply(0, 1))
      .mockResolvedValue(reply(0));
    expect((await drainPeople(RUN, send, budget)).erased).toBe(1);
    const stuck = vi.fn().mockResolvedValue(reply(1, 0, 3));
    await expect(drainPeople(RUN, stuck, budget)).rejects.toThrow(
      "no progress",
    );
    expect(stuck.mock.calls.map(([r]) => r.limit)).toEqual([0, 2, 2, 2, 0]);
    const loop = vi
      .fn()
      .mockResolvedValueOnce(reply(1, 0, 1))
      .mockResolvedValueOnce(reply(1, 0, 2))
      .mockResolvedValueOnce(reply(1, 0, 1))
      .mockResolvedValueOnce(reply(1, 0, 2))
      .mockResolvedValue(reply(0));
    await expect(drainPeople(RUN, loop, budget)).rejects.toThrow("no progress");
  });

  it("never skips a reported failure, even if the final count is zero", async () => {
    const send = vi
      .fn()
      .mockResolvedValueOnce(reply(2))
      .mockResolvedValueOnce({ ...reply(1, 1), failed: 1 })
      .mockResolvedValue(reply(0));
    await expect(drainPeople(RUN, send, budget)).rejects.toThrow("failed 1");
    expect(send.mock.calls.map(([r]) => r.limit)).toEqual([0, 2, 0]);
  });

  it("fails closed on a refusal, invalid progress or a contradicted zero", async () => {
    const refused = vi
      .fn()
      .mockResolvedValueOnce(reply(2))
      .mockRejectedValue(new Error("rl-a hook /__test/people-purge: 404"));
    await expect(drainPeople(RUN, refused, budget)).rejects.toThrow("404");
    expect(refused).toHaveBeenCalledTimes(2);
    await expect(
      drainPeople(RUN, async () => ({ ...reply(1), cursor: null }), budget),
    ).rejects.toThrow("invalid progress");
    const badBody = vi
      .fn()
      .mockRejectedValue(new SyntaxError("private@example.test"));
    await expect(drainPeople(RUN, badBody, budget)).rejects.toThrow(
      /^T19 purge returned invalid JSON$/,
    );
    const changed = vi
      .fn()
      .mockResolvedValueOnce(reply(1))
      .mockResolvedValueOnce(reply(0, 1))
      .mockResolvedValue(reply(1));
    await expect(drainPeople(RUN, changed, budget)).rejects.toThrow(
      "remaining 1",
    );
  });

  it("reserves verification and its retry inside seven minutes and fails with leftovers", async () => {
    expect(purgeBudget({})).toBe(budget);
    expect(purgeBudget({ T19_PURGE_BUDGET_MS: String(budget * 2) })).toBe(
      budget,
    );
    let left = 20;
    const send = vi.fn(async ({ limit }: TestPeoplePurgeInput, ms: number) => {
      if (limit) {
        now += ms;
        return reply(--left, 1);
      }
      if (now === START + budget - 2 * FETCH_MS) {
        now += ms;
        throw new DOMException("lost verification", "TimeoutError");
      }
      return reply(left);
    });
    await expect(drainPeople(RUN, send, budget)).rejects.toThrow("remaining 8");
    expect(send.mock.calls.slice(-2).map(([r]) => r.limit)).toEqual([0, 0]);
    expect(now).toBe(START + budget - FETCH_MS);
  });

  it("never accepts a lost verification or retries an unbounded number of times", async () => {
    const send = vi
      .fn()
      .mockResolvedValueOnce(reply(1))
      .mockResolvedValueOnce(reply(0, 1))
      .mockRejectedValue(new TypeError("terminated"));
    await expect(drainPeople(RUN, send, budget)).rejects.toThrow(
      "could not verify",
    );
    expect(send).toHaveBeenCalledTimes(5);
  });

  it("only the separate sweep uses a broad prefix with a fixed two-hour cutoff", async () => {
    const send = vi
      .fn()
      .mockResolvedValueOnce(reply(2))
      .mockResolvedValueOnce(reply(0, 2))
      .mockResolvedValue(reply(0));
    await drainPeople(null, send, budget);
    expect(send.mock.calls.map(([r]) => r)).toEqual(
      [0, 2, 0].map((limit) => ({
        prefix: "t19-",
        before: START - 2 * 60 * 60_000,
        limit,
      })),
    );
  });
});
