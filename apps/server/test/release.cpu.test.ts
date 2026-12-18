// B3: the cron's release check is one subrequest, one JSON.parse of the
// release list and one D1 write. Wall clock in local workerd (I/O included,
// fetch stubbed) is reported against the 10 ms Free CPU budget for a full
// page, and asserted only in strict mode. Runs serially via vitest.cpu.config.ts.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { checkLatestRelease } from "../src/services/release.js";
import { budget, medianMs, REPEATS } from "./cpu-time.js";

// A full page: 100 releases, ~3 KB of notes and 10 assets each (~500 KB).
const page = JSON.stringify(
  Array.from({ length: 100 }, (_, i) => ({
    tag_name: `v0.${100 - i}.0`,
    published_at: "2026-10-19T12:00:00Z",
    draft: false,
    prerelease: false,
    body:
      "* fix something important in the server (#123) (abcdef0)\n".repeat(50) +
      (i % 10 === 0 ? "### BREAKING CHANGES\n* x\n" : ""),
    assets: Array.from({ length: 10 }, (_, j) => ({
      id: j,
      name: `asset-${j}.tgz`,
      browser_download_url: `https://github.com/x/y/releases/download/v0.${i}.0/asset-${j}.tgz`,
    })),
  })),
);

describe("release check CPU", () => {
  // #2635: a wall-clock bound on a shared runner flakes (18 ms vs 8 on a busy
  // one). The work is what's asserted: one subrequest, and a parsed answer
  // that needs no second fetch and no stored-row read. The time is a report
  // (budget(): asserted only under CPU_STRICT=1, docs/ops/cpu-budget.md).
  it("one check of a full page (stubbed fetch, real D1) is one subrequest; its time is reported", async ({
    annotate,
  }) => {
    let fetches = 0;
    const f = (async () => {
      fetches++;
      return new Response(page);
    }) as unknown as typeof fetch;
    const one = await checkLatestRelease(env, Date.now(), f);
    expect(fetches).toBe(1);
    expect(one?.version).toBe("0.100.0");
    expect(one?.checkError).toBeNull();
    // The breaking list came from this page, so no stored-row fallback ran.
    expect(Array.isArray(one?.breakingVersions)).toBe(true);
    fetches = 0;
    const ms = await medianMs(() => checkLatestRelease(env, Date.now(), f));
    // medianMs: one warm-up and REPEATS runs, each exactly one subrequest.
    expect(fetches).toBe(1 + REPEATS);
    await budget(annotate, `release check (${page.length} B)`, ms, 8);
  });
});
