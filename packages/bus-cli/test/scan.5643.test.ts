import {
  chmodSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Ctx } from "../src/context.ts";
import { copy } from "../src/copy.ts";
import { parse } from "../src/index.ts";
import { main } from "../src/main.ts";
import { TAGS } from "./fake.ts";

function tree(files: Record<string, string>): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "oa-bus-scan-")));
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return root;
}

const at = new Date().toISOString();
const session = `${JSON.stringify({
  type: "user",
  timestamp: at,
  message: { role: "user", content: "Never ship on a Friday." },
})}\n`;

/** `oa-bus scan …` in a folder and a home of its own. */
async function run(args: string[], cwd = tree({}), userHome = tree({})) {
  let out = "";
  let err = "";
  const ctx = {
    cwd,
    userHome,
    env: {},
    home: join(userHome, ".oa-bus"),
    stdout: { write: (s: string) => (out += s) },
    stderr: { write: (s: string) => (err += s) },
    style: TAGS,
    copy: copy(TAGS),
    version: "0.0.0",
    busCmd: "oa-bus",
    which: () => false,
  } as unknown as Ctx;
  const code = await main(["scan", ...args], () => ctx);
  return { code, out, err, cwd };
}

describe("oa-bus scan (#5643)", () => {
  it("parses its flags", () => {
    expect(parse(["scan", "--artifacts", "docs", "--json"])).toMatchObject({
      cmd: "scan",
      mode: "artifacts",
      dir: "docs",
      json: true,
    });
    expect(
      parse(["scan", "--memories", "--since", "30d", "--workspace", "w"]),
    ).toMatchObject({ mode: "memories", sinceDays: 30, workspace: "w" });
    expect(parse(["scan", "--help"])).toMatchObject({
      cmd: "scan",
      mode: "help",
    });
    expect(parse(["--help"]).cmd).toBe("help");
  });

  it("explains only its own command", () => {
    expect(parse(["help", "scan"])).toMatchObject({
      cmd: "scan",
      mode: "help",
    });
    expect(parse(["status", "scan", "--help"]).cmd).toBe("help");
  });

  it.each([
    [[]],
    [["--artifacts", "--memories"]],
    [["--memories", "--since", "soon"]],
    [["--memories", "--since", "0d"]],
    [["--memories", "--since", "900d"]],
    [["--memories", "somewhere"]],
    [["--artifacts", "--since", "30d"]],
    [["--artifacts", "--max-files", "many"]],
    [["--artifacts", "a", "b"]],
  ])("refuses %j", async (args) => {
    const { code, err } = await run(args);
    expect(code).toBe(2);
    expect(err).not.toBe("");
  });

  it("explains itself", async () => {
    const { code, out } = await run(["--help"]);
    expect(code).toBe(0);
    for (const flag of [
      "--artifacts",
      "--memories",
      "--since",
      "--workspace",
      "--json",
      "--out",
      "--max-files",
    ])
      expect(out).toContain(flag);
  });

  it("lists artifacts for a person", async () => {
    const cwd = tree({ "docs/plan.md": "# The plan" });
    const { code, out } = await run(["--artifacts"], cwd);
    expect(code).toBe(0);
    expect(out).toContain("docs/plan.md");
    expect(out).toContain("1 file");
  });

  it("prints artifacts as JSON, for the folder named", async () => {
    const cwd = tree({
      "docs/a.md": "# a",
      "docs/b.md": "# b",
      "c.md": "# c",
    });
    const { out } = await run(
      ["--artifacts", "docs", "--json", "--max-files", "1"],
      cwd,
    );
    const json = JSON.parse(out);
    expect(json.workspaceRoot).toBe(join(cwd, "docs"));
    expect(
      json.candidates.map((c: { relativePath: string }) => c.relativePath),
    ).toEqual(["a.md"]);
  });

  it("prints the memory packet as one JSON line", async () => {
    const userHome = tree({ ".claude/projects/p/a.jsonl": session });
    const { code, out } = await run(
      ["--memories", "--json"],
      tree({}),
      userHome,
    );
    expect(code).toBe(0);
    expect(out.trimEnd().split("\n")).toHaveLength(1);
    const packet = JSON.parse(out);
    expect(packet.version).toBe(1);
    expect(packet.signals[0].text).toBe("Never ship on a Friday.");
  });

  it("takes no rules from a folder that holds the home folder", async () => {
    const above = tree({
      "AGENTS.md": "- above-rule",
      "me/AGENTS.md": "- loose-rule",
      "me/.claude/CLAUDE.md": "- home-rule",
    });
    const userHome = join(above, "me");
    for (const cwd of [userHome, above]) {
      const { out } = await run(["--memories", "--json"], cwd, userHome);
      expect(out).toContain("home-rule");
      expect(out).not.toMatch(/above-rule|loose-rule/);
    }
    const named = await run(
      ["--memories", "--json", "--workspace", "."],
      userHome,
      userHome,
    );
    expect(named.out).toContain("loose-rule");
  });

  it("writes the packet to an owner-only file", async () => {
    const userHome = tree({ ".claude/projects/p/a.jsonl": session });
    const cwd = tree({ "packet.json": "old" });
    const { code, out } = await run(
      ["--memories", "--out", "packet.json"],
      cwd,
      userHome,
    );
    expect(code).toBe(0);
    expect(out).toContain("packet.json");
    expect(out).not.toContain("Friday");
    const file = join(cwd, "packet.json");
    expect(JSON.parse(readFileSync(file, "utf8")).version).toBe(1);
    if (process.platform !== "win32")
      expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it.skipIf(process.platform === "win32")(
    "never writes through a link",
    async () => {
      const target = join(tree({ rc: "keep me" }), "rc");
      chmodSync(target, 0o644);
      const cwd = tree({ other: "shared" });
      symlinkSync(target, join(cwd, "soft.json"));
      linkSync(join(cwd, "other"), join(cwd, "hard.json"));
      for (const name of ["soft.json", "hard.json"]) {
        const { code, err } = await run(["--memories", "--out", name], cwd);
        expect(code).toBe(1);
        expect(err).toContain(name);
      }
      expect(readFileSync(target, "utf8")).toBe("keep me");
      expect(statSync(target).mode & 0o777).toBe(0o644);
      expect(readFileSync(join(cwd, "other"), "utf8")).toBe("shared");
    },
  );

  it("sums up memories for a person without printing them", async () => {
    const userHome = tree({ ".claude/projects/p/a.jsonl": session });
    const { out } = await run(["--memories"], tree({}), userHome);
    expect(out).toContain("claude-code");
    expect(out).toContain("--json");
    expect(out).not.toContain("Friday");
  });

  it("says when the folder is not there", async () => {
    const { code, err } = await run(["--artifacts", "nowhere"]);
    expect(code).toBe(1);
    expect(err).toContain("nowhere");
  });

  it("supports --harnesses and --transcripts-only and rejects bad harness names", async () => {
    const userHome = tree({
      ".claude/CLAUDE.md": "- global-rule-hidden\n",
      ".claude/projects/p/a.jsonl": session,
      ".codex/sessions/2026/06/20/r.jsonl": `${JSON.stringify({
        type: "response_item",
        timestamp: at,
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "Always keep codex-only." }],
        },
      })}\n`,
    });
    const cwd = tree({ "AGENTS.md": "- ws-rule-hidden\n" });
    const ok = await run(
      ["--memories", "--harnesses", "codex", "--transcripts-only", "--json"],
      cwd,
      userHome,
    );
    expect(ok.code).toBe(0);
    expect(ok.out).toContain("codex-only");
    expect(ok.out).not.toContain("Friday");
    expect(ok.out).not.toContain("global-rule-hidden");
    expect(ok.out).not.toContain("ws-rule-hidden");

    const bad = await run(["--memories", "--harnesses", "nope"], cwd, userHome);
    expect(bad.code).toBe(2);
    expect(bad.err).toContain("nope");

    const wrongMode = await run(["--artifacts", "--transcripts-only"], cwd);
    expect(wrongMode.code).toBe(2);

    const help = await run(["--help"]);
    expect(help.out).toContain("--harnesses");
    expect(help.out).toContain("--transcripts-only");
    expect(help.out).not.toContain("--stage");
  });
});
