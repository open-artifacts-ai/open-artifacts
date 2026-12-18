import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { root, sandbox, script, write } from "./stubs.ts";

const pnpm = 'echo "PW_DIR=$PLAYWRIGHT_HTML_OUTPUT_DIR" >> "$STUB_LOG"';
const EVENT = { GITHUB_EVENT_NAME: "workflow_dispatch" };
const run = (arg: string, env: Record<string, string> = {}) => {
  const sb = sandbox({ pnpm, sudo: '"$@"' });
  // The event is always set here, never inherited: a pull request's CI job
  // has GITHUB_EVENT_NAME=pull_request, which would put e2e.sh in smoke mode.
  // These tests are the whole-suite behaviour; the smoke is in check-ci.test.ts.
  return {
    ...sb.run(["bash", script("e2e.sh"), arg], {
      env: { ...EVENT, ...env },
    }),
    sb,
  };
};

describe("e2e.sh", () => {
  it("version writes the dashboard's Playwright version", () => {
    const sb = sandbox({});
    const out = join(sb.dir, "out");
    write(out, "");
    const r = sb.run(["bash", script("e2e.sh"), "version"], {
      env: { ...EVENT, GITHUB_OUTPUT: out },
    });
    expect(r.code).toBe(0);
    const pkg = JSON.parse(
      readFileSync(
        join(root, "apps/dashboard/node_modules/@playwright/test/package.json"),
        "utf8",
      ),
    );
    expect(readFileSync(out, "utf8")).toBe(`playwright=${pkg.version}\n`);
  });
  it("install takes chromium and webkit from the image, with no OS deps step", () => {
    const pkg = JSON.parse(
      readFileSync(
        join(root, "apps/dashboard/node_modules/@playwright/test/package.json"),
        "utf8",
      ),
    );
    const r = run("install", { PLAYWRIGHT_IMAGE_VERSION: pkg.version });
    expect(r.code).toBe(0);
    expect(r.sb.log()).toContain(
      "pnpm --filter @oa/dashboard exec playwright install chromium webkit",
    );
    expect(r.sb.log().join("\n")).not.toContain("--with-deps");
  });
  it("install fails fast when the image is not the pinned Playwright version", () => {
    const r = run("install", { PLAYWRIGHT_IMAGE_VERSION: "0.0.1" });
    expect(r.code).toBe(1);
    expect(r.sb.log().join("\n")).not.toContain("playwright install");
  });
  it("hosts adds the line once", () => {
    const sb = sandbox({ sudo: '"$@"' });
    const hosts = join(sb.dir, "hosts");
    write(hosts, "127.0.0.1 localhost\n");
    for (let i = 0; i < 2; i++)
      expect(
        sb.run(["bash", script("e2e.sh"), "hosts"], {
          env: { ...EVENT, HOSTS_FILE: hosts },
        }).code,
      ).toBe(0);
    expect(readFileSync(hosts, "utf8")).toBe(
      "127.0.0.1 localhost\n127.0.0.1 app.localhost content.localhost\n",
    );
  });
  it("mock and real run their suites into separate reports", () => {
    const mock = run("mock");
    expect(mock.code).toBe(0);
    expect(mock.sb.log()).toEqual([
      // #2019: the mock suite serves the built runtime in a stand-in frame.
      "pnpm --filter @oa/shared --filter @oa/runtime build",
      "PW_DIR=",
      "pnpm --filter @oa/dashboard exec playwright test --reporter=list,html",
      "PW_DIR=playwright-report/mock",
    ]);
    const real = run("real");
    expect(real.code).toBe(0);
    expect(real.sb.log()).toEqual([
      "pnpm --filter @oa/shared build",
      "PW_DIR=",
      "pnpm --filter @oa/dashboard exec playwright test -c playwright.real.config.ts",
      "PW_DIR=playwright-report/real",
    ]);
  });
  it("with E2E_SHARD, mock and real run only that shard, as one blob per suite and shard", () => {
    const blob =
      'echo "BLOB=$PLAYWRIGHT_BLOB_OUTPUT_FILE PW_DIR=$PLAYWRIGHT_HTML_OUTPUT_DIR" >> "$STUB_LOG"';
    for (const suite of ["mock", "real"]) {
      const sb = sandbox({ pnpm: blob });
      const r = sb.run(["bash", script("e2e.sh"), suite], {
        env: {
          ...EVENT,
          E2E_SHARD: "3/4",
          E2E_BLOB_DIR: join(sb.dir, "blobs"),
        },
      });
      expect(r.code).toBe(0);
      const config = suite === "real" ? " -c playwright.real.config.ts" : "";
      expect(sb.log()).toEqual([
        suite === "mock"
          ? "pnpm --filter @oa/shared --filter @oa/runtime build"
          : "pnpm --filter @oa/shared build",
        "BLOB= PW_DIR=",
        `pnpm --filter @oa/dashboard exec playwright test${config} --shard=3/4 --reporter=list,blob`,
        `BLOB=${join(sb.dir, "blobs", suite, "shard-3.zip")} PW_DIR=`,
      ]);
    }
  });
  it("merge builds one html report per suite that has intact blobs, and nothing without any", () => {
    const none = run("merge", { E2E_BLOB_DIR: "/nonexistent/blobs" });
    expect(none.code).toBe(0);
    expect(none.sb.log()).toEqual([]);

    const mergePnpm =
      'echo "PW_DIR=$PLAYWRIGHT_HTML_OUTPUT_DIR FILES=$(ls -1 "${!#}" | tr \'\\n\' \',\')" >> "$STUB_LOG"';
    const sb = sandbox({ pnpm: mergePnpm });
    const blobs = join(sb.dir, "blobs");
    const payload = join(sb.dir, "report.jsonl");
    write(payload, '{"ok":true}\n');
    for (const suite of ["real", "hosted"]) {
      mkdirSync(join(blobs, suite), { recursive: true });
      expect(
        spawnSync("zip", ["-q", join(blobs, suite, "shard-1.zip"), payload])
          .status,
      ).toBe(0);
    }
    // Truncated / empty ZIPs are skipped before playwright merge-reports (#3414).
    write(join(blobs, "real", "shard-2.zip"), "");
    write(join(blobs, "mock", "shard-1.zip"), "");

    const r = sb.run(["bash", script("e2e.sh"), "merge"], {
      env: { ...EVENT, E2E_BLOB_DIR: blobs },
    });
    expect(r.code).toBe(0);
    const log = sb.log();
    expect(log).toHaveLength(4);
    expect(log[0]).toMatch(
      /^pnpm --filter @oa\/dashboard exec playwright merge-reports --reporter=html .+$/,
    );
    expect(log[1]).toBe("PW_DIR=playwright-report/real FILES=shard-1.zip,");
    expect(log[3]).toBe("PW_DIR=playwright-report/hosted FILES=shard-1.zip,");
  });
  it("stage-blobs preserves valid archives in place and refuses overlapping trees (#3414)", () => {
    const sb = sandbox({});
    const blobs = join(sb.dir, "blobs");
    const payload = join(sb.dir, "report.jsonl");
    write(payload, '{"ok":true}\n');
    mkdirSync(join(blobs, "real"), { recursive: true });
    const valid = join(blobs, "real", "shard-1.zip");
    const corrupt = join(blobs, "real", "shard-2.zip");
    expect(spawnSync("zip", ["-q", valid, payload]).status).toBe(0);
    const originalBytes = readFileSync(valid);
    write(corrupt, "PK\x03\x04truncated");

    // In-place: valid shard survives unchanged; corrupt shard is removed.
    const inPlace = sb.run(["bash", script("e2e.sh"), "stage-blobs", blobs], {
      env: { ...EVENT, E2E_BLOB_DIR: blobs },
    });
    expect(inPlace.code).toBe(0);
    expect(existsSync(valid)).toBe(true);
    expect(readFileSync(valid)).toEqual(originalBytes);
    expect(existsSync(corrupt)).toBe(false);

    // Destination nested inside source: refused without deleting valid shard.
    const nestedDest = sb.run(
      ["bash", script("e2e.sh"), "stage-blobs", sb.dir],
      { env: { ...EVENT, E2E_BLOB_DIR: blobs } },
    );
    expect(nestedDest.code).toBe(2);
    expect(existsSync(valid)).toBe(true);
    expect(readFileSync(valid)).toEqual(originalBytes);

    // Source nested inside destination: refused without deleting valid shard.
    const nestedSrc = sb.run(
      ["bash", script("e2e.sh"), "stage-blobs", join(blobs, "real")],
      { env: { ...EVENT, E2E_BLOB_DIR: blobs } },
    );
    expect(nestedSrc.code).toBe(2);
    expect(existsSync(valid)).toBe(true);
    expect(readFileSync(valid)).toEqual(originalBytes);

    // Symlink source: refused before resolving, leaving target directory intact.
    const target = join(sb.dir, "archive");
    mkdirSync(join(target, "real"), { recursive: true });
    const targetZip = join(target, "real", "shard-3.zip");
    expect(spawnSync("zip", ["-q", targetZip, payload]).status).toBe(0);
    const targetBytes = readFileSync(targetZip);
    const link = join(sb.dir, "stage-link");
    symlinkSync(target, link);
    const sym = sb.run(["bash", script("e2e.sh"), "stage-blobs", link], {
      env: { ...EVENT, E2E_BLOB_DIR: blobs },
    });
    expect(sym.code).toBe(2);
    expect(existsSync(targetZip)).toBe(true);
    expect(readFileSync(targetZip)).toEqual(targetBytes);
  });
  it("spaces runs its whole suite: an html report locally, a blob in a CI shard", () => {
    const local = run("spaces");
    expect(local.code).toBe(0);
    expect(local.sb.log()).toEqual([
      "pnpm --filter @oa/dashboard test:e2e:spaces",
      "PW_DIR=playwright-report/spaces",
    ]);
    const blob = 'echo "BLOB=$PLAYWRIGHT_BLOB_OUTPUT_FILE" >> "$STUB_LOG"';
    const sb = sandbox({ pnpm: blob });
    const r = sb.run(["bash", script("e2e.sh"), "spaces"], {
      env: { ...EVENT, E2E_SHARD: "3/4", E2E_BLOB_DIR: join(sb.dir, "blobs") },
    });
    expect(r.code).toBe(0);
    expect(sb.log()).toEqual([
      "pnpm --filter @oa/dashboard test:e2e:spaces --reporter=list,blob",
      `BLOB=${join(sb.dir, "blobs", "spaces", "shard-3.zip")}`,
    ]);
  });
  it("ui runs the @oa/ui real-browser checks (axe contrast, focus)", () => {
    const r = run("ui");
    expect(r.code).toBe(0);
    expect(r.sb.log()).toEqual([
      "pnpm --filter @oa/ui test:browser",
      "PW_DIR=",
    ]);
  });
  it("rejects an unknown step", () => {
    expect(run("deploy").code).toBe(2);
  });
});
