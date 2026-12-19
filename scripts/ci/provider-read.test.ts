import { describe, expect, it } from "vitest";
import { ghReads } from "./gh-read.ts";
import { httpError, PendingRead, readWithRetry } from "./provider-read.ts";

function clock() {
  let time = 0;
  const waits: number[] = [];
  return {
    waits,
    now: () => time,
    random: () => 0.5,
    advance: (ms: number) => {
      time += ms;
    },
    sleep: async (ms: number) => {
      waits.push(ms);
      time += ms;
    },
  };
}

describe("bounded provider reads", () => {
  it.each([500, 502, 503, 504, 522])(
    "retries HTTP %i with jitter and stops after four attempts",
    async (status) => {
      const c = clock();
      let tries = 0;
      await expect(
        readWithRetry(
          async () => {
            tries++;
            throw httpError(new Response(null, { status }));
          },
          { ...c, random: () => 0.25 },
        ),
      ).rejects.toThrow(`HTTP ${status}`);
      expect(c.waits).toEqual([950, 1900, 3800]);
      expect(tries).toBe(4);
    },
  );

  it("counts request time and caps the last attempt at the remaining budget", async () => {
    const c = clock();
    const timeouts: number[] = [];
    await expect(
      readWithRetry(async (_, ms) => {
        timeouts.push(ms);
        c.advance(ms);
        throw new DOMException("timeout", "TimeoutError");
      }, c),
    ).rejects.toThrow("timeout");
    expect(timeouts).toEqual([10000, 10000, 7000]);
    expect(c.now()).toBe(30000);
  });

  it("honors a known reset, defers without one or beyond the deadline", async () => {
    for (const [status, headers, wait] of [
      [429, { "retry-after": "9" }, 9000],
      [403, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "17" }, 17000],
      [429, { "retry-after": "31" }, 0],
      [429, {}, 0],
      [403, { "x-ratelimit-reset": "15" }, 0],
    ] as const) {
      const c = clock();
      let n = 0;
      const read = readWithRetry(async () => {
        if (n++ === 0) throw httpError(new Response(null, { status, headers }));
        return "ok";
      }, c);
      if (wait) await expect(read).resolves.toBe("ok");
      else await expect(read).rejects.toThrow();
      expect(c.waits).toEqual(wait ? [wait] : []);
    }
  });

  it("retries a reset, never validation or permission errors", async () => {
    const c = clock();
    let n = 0;
    await expect(
      readWithRetry(async () => {
        if (!n++)
          throw new TypeError("fetch failed", {
            cause: { code: "ECONNRESET" },
          });
        return "read";
      }, c),
    ).resolves.toBe("read");
    for (const status of [400, 401, 403, 404, 409, 422, 501]) {
      await expect(
        readWithRetry(async () => {
          throw httpError(new Response(null, { status }));
        }, c),
      ).rejects.toThrow();
    }
    expect(c.waits).toEqual([1000]);
  });

  it("does not use a partial gh snapshot when GraphQL reported an error on stderr", () => {
    let calls = 0;
    const { read } = ghReads(
      () =>
        ++calls === 1
          ? {
              code: 0,
              stdout: "[]",
              stderr:
                "gh: GraphQL: something went wrong while executing your query",
            }
          : { code: 0, stdout: '[{"number":1}]', stderr: "" },
      () => {},
    );
    expect(JSON.parse(read(["issue", "list"]))).toEqual([{ number: 1 }]);
    expect(calls).toBe(2);
  });

  it("discards partial GraphQL data and retries only a transient execution failure", () => {
    for (const type of [
      "INTERNAL",
      "FORBIDDEN",
      "GRAPHQL_VALIDATION_FAILED",
      "RATE_LIMITED",
    ]) {
      let calls = 0;
      const { read } = ghReads(
        () => ({
          code: 0,
          stderr: "",
          stdout:
            ++calls === 1
              ? JSON.stringify({ data: { ok: true }, errors: [{ type }] })
              : JSON.stringify({ data: { ok: false } }),
        }),
        () => {},
      );
      const request = () => read(["api", "graphql"]);
      if (type === "INTERNAL")
        expect(JSON.parse(request())).toEqual({ data: { ok: false } });
      else expect(request).toThrow(/incomplete GraphQL/);
      expect(calls).toBe(type === "INTERNAL" ? 2 : 1);
    }
  });

  it.each([
    "HTTP 403",
    "HTTP 422",
    "HTTP 429",
    "bad credentials",
    "validation error",
    "unknown",
  ])("does not retry gh %s", (stderr) => {
    const waits: number[] = [];
    const { read } = ghReads(
      () => ({ code: 1, stdout: "", stderr }),
      (ms) => waits.push(ms),
    );
    expect(() => read(["issue", "list"])).toThrow(/after 1 tries/);
    expect(waits).toEqual([]);
  });

  it("applies an extended retry policy only to matching errors and keeps default bounds for others", async () => {
    const c = clock();
    let tries = 0;
    const policy = {
      retryMs: [1000, 2000, 4000, 8000, 10000],
      totalWaitCapMs: 40_000,
      match: (e: unknown) => e instanceof PendingRead,
    };
    await expect(
      readWithRetry(
        async () => {
          tries++;
          if (tries < 6) throw new PendingRead("propagating");
          return "ready";
        },
        c,
        policy,
      ),
    ).resolves.toBe("ready");
    expect(c.waits).toEqual([1000, 2000, 4000, 8000, 10000]);

    const c503 = clock();
    let tries503 = 0;
    await expect(
      readWithRetry(
        async () => {
          tries503++;
          throw httpError(new Response(null, { status: 503 }));
        },
        c503,
        policy,
      ),
    ).rejects.toThrow("HTTP 503");
    expect(tries503).toBe(4);
    expect(c503.waits).toEqual([1000, 2000, 4000]);
  });
});
