import { symlinkSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { scanArtifacts } from "../src/index.ts";
import { tree, write } from "./tree.ts";

const paths = (r: ReturnType<typeof scanArtifacts>) =>
  r.candidates.map((c) => c.relativePath);

describe("scanArtifacts", () => {
  it("finds markdown, html and pdf with titles, formats and folders", () => {
    const root = tree({
      "docs/plans/alpha.md": "# Alpha plan\n\nbody",
      "proto/index.html": "<html><head><title>Proto</title></head></html>",
      "report.pdf": "%PDF-1.7\n",
      "src/index.ts": "export {};",
    });
    const r = scanArtifacts({ root });
    expect(r.workspaceRoot).toBe(root);
    expect(
      r.candidates.map((c) => [c.relativePath, c.format, c.title]),
    ).toEqual([
      ["docs/plans/alpha.md", "markdown", "Alpha plan"],
      ["proto/index.html", "html", "Proto"],
      ["report.pdf", "pdf", "report"],
    ]);
    const base = root.split("/").at(-1);
    expect(r.candidates.map((c) => c.proposedFolder)).toEqual([
      `${base}/docs/plans`,
      `${base}/proto`,
      base,
    ]);
    expect(r.candidates[0]?.path).toBe(join(root, "docs/plans/alpha.md"));
    expect(r.candidates[0]?.bytes).toBe(18);
    expect(r.candidates[0]?.mtimeMs).toBeGreaterThan(0);
  });

  it("respects root and nested .gitignore with negation", () => {
    const root = tree({
      ".gitignore": "ignored/\n*.tmp.md\n!keep.tmp.md\n/top.md\n",
      "ignored/a.md": "# a",
      "b.tmp.md": "# b",
      "keep.tmp.md": "# keep",
      "top.md": "# top",
      "sub/top.md": "# nested top",
      "sub/.gitignore": "private.md\n",
      "sub/private.md": "# p",
    });
    expect(paths(scanArtifacts({ root }))).toEqual([
      "keep.tmp.md",
      "sub/top.md",
    ]);
  });

  it("applies the repo's .gitignore when scanning a subfolder", () => {
    const root = tree({
      ".git/HEAD": "ref: refs/heads/main\n",
      ".gitignore": "docs/draft.md\n",
      "docs/draft.md": "# d",
      "docs/final.md": "# f",
    });
    expect(paths(scanArtifacts({ root: join(root, "docs") }))).toEqual([
      "final.md",
    ]);
  });

  // A backtracking matcher never finishes these.
  it("matches a hostile .gitignore in linear time", () => {
    const deep = "d/".repeat(10);
    const root = tree({
      ".gitignore": `${"*a".repeat(24)}*b\n${"**/".repeat(12)}zzz\n`,
      [`${"a".repeat(60)}c.md`]: "# a",
      [`${deep}x.md`]: "# x",
    });
    expect(scanArtifacts({ root }).candidates).toHaveLength(2);
  });

  it("matches globs the way git does", () => {
    const root = tree({
      ".gitignore": "a/**/z.md\nlogs/**\n**/cache\nv?.md\nf[0-9].md\n\\#x.md\n",
      "a/z.md": "# 1",
      "a/b/c/z.md": "# 2",
      "logs/deep/l.md": "# 3",
      "s/t/cache/c.md": "# 4",
      "v1.md": "# 5",
      "f7.md": "# 6",
      "#x.md": "# 7",
      "fx.md": "# keep",
      "v12.md": "# keep",
      "a/zz.md": "# keep",
    });
    expect(paths(scanArtifacts({ root }))).toEqual([
      "a/zz.md",
      "fx.md",
      "v12.md",
    ]);
  });

  it("does not count slide assets that point outside with a backslash", () => {
    const manifest = JSON.stringify({
      schemaVersion: 1,
      assets: ["..\\big.bin"],
      slides: [{ id: "one", title: "T" }],
    });
    const root = tree({
      "deck/slides.json": manifest,
      "deck/..\\big.bin": "x".repeat(50),
    });
    expect(scanArtifacts({ root }).candidates[0]?.bytes).toBe(manifest.length);
  });

  it("skips build output, hidden folders, secrets, rules and binaries", () => {
    const root = tree({
      "node_modules/x/README.md": "# n",
      "dist/a.html": "<p>",
      "build/a.html": "<p>",
      ".next/a.html": "<p>",
      ".turbo/a.md": "# t",
      ".env.md": "A=1",
      "credentials.json": "{}",
      id_rsa: "x",
      "server.pem": "x",
      "pnpm-lock.yaml": "x",
      "CLAUDE.md": "# rules",
      "AGENTS.md": "# rules",
      "blob.md": "a\u0000b",
      "fake.pdf": "not a pdf",
      "empty.md": "",
      "ok.md": "# ok",
    });
    const r = scanArtifacts({ root });
    expect(paths(r)).toEqual(["ok.md"]);
    expect(r.skipped.count).toBeGreaterThanOrEqual(8);
    expect(r.skipped.reasons.secret_file).toBeGreaterThanOrEqual(4);
    expect(r.skipped.reasons.agent_rules).toBe(2);
    expect(r.skipped.reasons.binary).toBe(2);
    expect(r.skipped.reasons.empty).toBe(1);
  });

  it("never follows a symlink, to a file or a folder", () => {
    const outside = tree({ "secret.md": "# outside" });
    const root = tree({ "ok.md": "# ok" });
    symlinkSync(join(outside, "secret.md"), join(root, "link.md"));
    symlinkSync(outside, join(root, "linked"));
    const r = scanArtifacts({ root });
    expect(paths(r)).toEqual(["ok.md"]);
    expect(r.skipped.reasons.symlink).toBe(2);
  });

  it("caps file size and candidate count", () => {
    const root = tree({
      "a.md": "# a",
      "b.md": "# b",
      "c.md": "# c",
      "big.md": `# big\n${"x".repeat(2000)}`,
    });
    const r = scanArtifacts({ root, maxFiles: 2, maxFileBytes: 1000 });
    expect(paths(r)).toEqual(["a.md", "b.md"]);
    expect(r.skipped.reasons.too_large).toBe(1);
    expect(r.skipped.reasons.over_file_cap).toBe(1);
  });

  it("groups a slides.json bundle into one candidate", () => {
    const manifest = JSON.stringify({
      schemaVersion: 1,
      assets: ["1.html"],
      slides: [{ id: "one", title: "Kickoff", file: "1.html" }],
    });
    const root = tree({
      "deck/slides.json": manifest,
      "deck/1.html": "<h1>1</h1>",
    });
    const r = scanArtifacts({ root });
    expect(r.candidates).toHaveLength(1);
    expect(r.candidates[0]).toMatchObject({
      relativePath: "deck",
      format: "slides",
      title: "Kickoff",
      bytes: manifest.length + "<h1>1</h1>".length,
    });
  });

  it("computes safe, stable, distinct import keys", () => {
    const long = `${"deep folder ünï with a long name/".repeat(10)}a plan.md`;
    const root = tree({ "a b.md": "# 1", "a-b.md": "# 2", [long]: "# 3" });
    const first = scanArtifacts({ root }).candidates.map((c) => c.importKey);
    write(root, { "a b.md": "# changed" });
    const second = scanArtifacts({ root }).candidates.map((c) => c.importKey);
    expect(second).toEqual(first);
    expect(new Set(first).size).toBe(3);
    for (const key of first) {
      expect(key).toMatch(/^[a-zA-Z0-9._:-]+$/);
      expect(key.length).toBeLessThanOrEqual(200);
    }
  });

  it("keys by git remote and repo path, not by where the clone lives", () => {
    const config =
      '[remote "origin"]\n\turl = https://user:tok@example.com/o/r.git\n';
    const files = {
      ".git/config": config,
      "docs/a.md": "# a",
    };
    const one = tree(files);
    const two = tree(files);
    const key = (root: string) =>
      scanArtifacts({ root }).candidates[0]?.importKey;
    expect(key(one)).toBe(key(two));
    expect(key(join(one, "docs"))).toBe(key(one));
    // Without a remote, two folders stay apart.
    expect(key(tree({ "a.md": "# a" }))).not.toBe(key(tree({ "a.md": "# a" })));
  });

  it("refuses a root that is not a folder", () => {
    const root = tree({ "a.md": "# a" });
    expect(() => scanArtifacts({ root: join(root, "a.md") })).toThrow(
      /not a folder/,
    );
  });
});
