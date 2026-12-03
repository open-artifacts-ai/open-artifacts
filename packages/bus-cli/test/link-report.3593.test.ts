// #3593: doctor asks the server which connections linked and fails on the
// proof-less writes that followed. Stubs only: a fake daemon status and a
// fake server answer through ctx.fetch; the clock is injected.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BUS_ROUTES } from "@oa/bus-protocol";
import { describe, expect, it, vi } from "vitest";
import { doctor } from "../src/commands/doctor.ts";
import { type Fake, fakeCtx, status, TOKEN } from "./fake.ts";

const HUB = "https://bus.example.com";
const NOW = 1_800_000_000_000;

function ctxWith(report: Response | Error): Fake {
  const fetched: { url: string; auth: string | null }[] = [];
  const ctx = fakeCtx({
    nodeVersion: "v22.11.0",
    now: () => NOW,
    which: (c) => c === "claude",
    exec: vi.fn(async () => ({ code: 0, stdout: "2.1.318", stderr: "" })),
    status: vi.fn(async () =>
      status({
        claude_sessions: [{ name: "a-1", cwd: "/work/app", state: "linked" }],
      }),
    ),
    fetch: vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      fetched.push({
        url: String(url),
        auth: new Headers(init?.headers).get("authorization"),
      });
      if (String(url).endsWith(BUS_ROUTES.linkReport)) {
        if (report instanceof Error) throw report;
        return report.clone();
      }
      throw new Error("no network in tests");
    }) as unknown as typeof fetch,
  });
  mkdirSync(ctx.home, { recursive: true });
  writeFileSync(
    join(ctx.userHome, ".claude.json"),
    JSON.stringify({ mcpServers: { oa: { type: "http", url: `${HUB}/mcp` } } }),
  );
  writeFileSync(
    join(ctx.home, "machine.json"),
    JSON.stringify({
      hub: HUB,
      machine_id: "m",
      label: "l",
      machine_token: TOKEN,
    }),
  );
  (ctx as Fake & { fetched: typeof fetched }).fetched = fetched;
  return ctx;
}

const json = (b: unknown) =>
  new Response(JSON.stringify(b), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
const cred = (last: number) => ({
  cred: "token:t1",
  first_linked_at: NOW - 3_600_000,
  last_linked_at: last,
  last_ref: "id1",
});

describe("doctor, server link report (#3593)", () => {
  it("fails when a linked credential sent writes with no proof since it last linked", async () => {
    const ctx = ctxWith(
      json({
        creds: [cred(NOW - 600_000)],
        misses: [
          { at: NOW - 120_000, cred: "token:t1", why: "no_proof" },
          { at: NOW - 300_000, cred: "token:t1", why: "no_proof" },
        ],
      }),
    );
    expect(await doctor(ctx)).toBe(1);
    const all = ctx.all().join("\n");
    expect(all).toContain(
      "the server saw 2 writes from a linked connection with no link proof (last 2 min ago, no_proof)",
    );
    expect(all).toContain("/mcp");
    expect(all).toContain("Reconnect");
    const f = (
      ctx as Fake & { fetched: { url: string; auth: string | null }[] }
    ).fetched;
    const req = f.find((x) => x.url.endsWith(BUS_ROUTES.linkReport));
    expect(req?.url).toBe(`${HUB}${BUS_ROUTES.linkReport}`);
    expect(req?.auth).toBe(`Bearer ${TOKEN}`);
  });

  it("passes when the credential linked after its misses, or the misses are over a day old, or are another credential's", async () => {
    const ctx = ctxWith(
      json({
        creds: [cred(NOW - 10_000)],
        misses: [
          { at: NOW - 120_000, cred: "token:t1", why: "no_proof" },
          { at: NOW - 90_000_000, cred: "token:t1", why: "no_proof" },
          { at: NOW - 1_000, cred: "grant:never", why: "no_proof" },
        ],
      }),
    );
    await doctor(ctx);
    const all = ctx.all().join("\n");
    expect(all).not.toContain("the server saw");
    expect(all).toContain("the live session is linked");
  });

  it("an unreachable or bad report is one warning, never a crash", async () => {
    for (const r of [
      new Error("boom"),
      new Response("nope", { status: 500 }),
      new Response("{", { status: 200 }),
    ]) {
      const ctx = ctxWith(r);
      await doctor(ctx);
      expect(ctx.all().join("\n")).toContain(
        "could not ask the server which connections linked",
      );
    }
  });
});
