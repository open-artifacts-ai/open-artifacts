import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const script = join(root, "scripts/ci/docs-only.ts");

const gitIn = (dir: string, ...args: string[]) => {
  const r = spawnSync("git", args, { cwd: dir, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};

let template: { dir: string; base: string } | undefined;
function seeded() {
  if (template) return template;
  const dir = mkdtempSync(join(tmpdir(), "do-template-"));
  const git = (...args: string[]) => gitIn(dir, ...args);
  const write = (path: string, data: string) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), data);
  };
  git("init", "-q", "-b", "main");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  git("config", "commit.gpgsign", "false");
  write("AGENTS.md", "# Agents\n");
  write("README.md", "# README\n");
  write("docs/ops/runbook.md", "# Runbook\n");
  write("apps/landing/src/content/docs/setup.md", "# Setup\n");
  write("src/index.ts", "export {};\n");
  git("add", "-A");
  git("commit", "-q", "-m", "base");
  template = { dir, base: git("rev-parse", "HEAD") };
  return template;
}

function repo() {
  const t = seeded();
  const dir = mkdtempSync(join(tmpdir(), "do-"));
  cpSync(t.dir, dir, { recursive: true });
  const git = (...args: string[]) => gitIn(dir, ...args);
  const write = (path: string, data: string) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), data);
  };
  const del = (path: string) => rmSync(join(dir, path), { force: true });
  const commit = (msg = "c") => {
    git("add", "-A");
    git("commit", "-q", "--allow-empty", "-m", msg);
    return git("rev-parse", "HEAD");
  };
  const check = (head: string, base = t.base) => {
    const r = spawnSync(
      process.execPath,
      ["--experimental-strip-types", "--no-warnings", script, base, head],
      { cwd: dir, encoding: "utf8" },
    );
    return { code: r.status, out: r.stdout.trim(), err: r.stderr.trim() };
  };
  return { dir, base: t.base, git, write, del, commit, check };
}

describe("docs-only.ts", () => {
  it("passes for README.md and top-level docs/**/*.md edits", () => {
    const r = repo();
    r.write("README.md", "# README\nUpdated\n");
    r.write("docs/ops/runbook.md", "# Runbook\nStep 1\n");
    r.write("docs/design/new-note.md", "# Note\n");
    const head = r.commit("docs: update readme and runbook");
    expect(r.check(head)).toEqual({ code: 0, out: "docs-only", err: "" });
  });

  it("rejects AGENTS.md (tested by apps/server/test/node/agents.doc.test.ts)", () => {
    const r = repo();
    r.write("AGENTS.md", "# Agents\nUpdated\n");
    const head = r.commit("docs: edit AGENTS.md");
    const out = r.check(head);
    expect(out.code).toBe(1);
    expect(out.out).toContain("AGENTS.md");
  });

  it("rejects renaming a root doc into docs/", () => {
    const r = repo();
    r.git("mv", "README.md", "docs/readme.md");
    const head = r.commit("docs: move README");
    const out = r.check(head);
    expect(out.code).toBe(1);
    expect(out.out).toContain("README.md");
  });

  it("rejects landing site content docs (they build and test in CI)", () => {
    const r = repo();
    r.write("apps/landing/src/content/docs/setup.md", "# Setup v2\n");
    const head = r.commit("docs: edit landing docs");
    const out = r.check(head);
    expect(out.code).toBe(1);
    expect(out.out).toContain("apps/landing/src/content/docs/setup.md");
  });

  it("rejects any code or workflow file mixed with a doc change", () => {
    const r = repo();
    r.write("README.md", "# README\nUpdated\n");
    r.write("src/index.ts", "export const x = 1;\n");
    const head = r.commit("mixed");
    const out = r.check(head);
    expect(out.code).toBe(1);
    expect(out.out).toContain("src/index.ts");
  });

  it("rejects non-markdown files inside docs/", () => {
    const r = repo();
    r.write("docs/ops/script.sh", "#!/bin/sh\n");
    const head = r.commit("script in docs");
    const out = r.check(head);
    expect(out.code).toBe(1);
    expect(out.out).toContain("docs/ops/script.sh");
  });

  it("rejects deleting a root doc or an empty diff", () => {
    const r = repo();
    expect(r.check(r.base).code).toBe(1);
    r.del("README.md");
    const head = r.commit("rm README.md");
    expect(r.check(head).code).toBe(1);
  });

  it("allows deleting a file inside docs/**/*.md", () => {
    const r = repo();
    r.del("docs/ops/runbook.md");
    const head = r.commit("docs: remove obsolete runbook");
    expect(r.check(head)).toEqual({ code: 0, out: "docs-only", err: "" });
  });
});
