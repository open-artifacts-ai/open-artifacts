import { symlinkSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { scanMemories, scanMemoriesWithReport } from "../src/index.ts";
import { tree, write } from "./tree.ts";

const NOW = new Date("2026-06-30T00:00:00Z");
const at = "2026-06-20T10:00:00.000Z";
const jsonl = (...rows: unknown[]) =>
  `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`;
const j = (...parts: string[]) => parts.join("");

const claude = (text: unknown, extra: Record<string, unknown> = {}) => ({
  type: "user",
  timestamp: at,
  sessionId: "s",
  message: { role: "user", content: text },
  ...extra,
});

/** One session file per harness, each saying one thing only it says. */
function home(): string {
  return tree({
    ".claude/projects/p/a.jsonl": jsonl(
      claude("Always use pnpm in claudeland."),
    ),
    ".codex/sessions/2026/06/20/r.jsonl": jsonl({
      type: "response_item",
      timestamp: at,
      payload: {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "Never push from codexland." }],
      },
    }),
    ".gemini/antigravity-cli/brain/x/.system_generated/logs/transcript.jsonl":
      jsonl({
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        created_at: at,
        content:
          "<USER_REQUEST>\nPlease stop adding banners in agyland.\n</USER_REQUEST>\n<ADDITIONAL_METADATA>never mind me</ADDITIONAL_METADATA>",
      }),
    ".pi/agent/sessions/d/s.jsonl": jsonl({
      type: "message",
      timestamp: at,
      message: {
        role: "user",
        content: [{ type: "text", text: "I prefer tabs in piland." }],
      },
    }),
    ".kimi-code/sessions/w/session_1/agents/main/wire.jsonl": jsonl({
      type: "turn.prompt",
      time: Date.parse(at),
      origin: { kind: "user" },
      input: [{ type: "text", text: "Don't mock the db in kimiland." }],
    }),
    ".cursor/projects/p/agent-transcripts/t.jsonl": jsonl({
      role: "user",
      message: {
        content: [
          {
            type: "text",
            text: "<user_query>\nNever force push in cursorland.\n</user_query>",
          },
        ],
      },
    }),
    ".gemini/tmp/h/chats/session-1.json": JSON.stringify({
      messages: [
        { type: "user", timestamp: at, content: "Always ask in geminiland." },
      ],
    }),
    ".opentraces/traces/t.jsonl": jsonl({
      timestamp_start: at,
      steps: [{ role: "user", content: "Remember to lint in traceland." }],
    }),
  });
}

const scan = (h: string, more: Record<string, unknown> = {}) =>
  scanMemories({ home: h, workspace: tree(), now: NOW, env: {}, ...more });
const texts = async (h: string, more?: Record<string, unknown>) =>
  (await scan(h, more)).signals.map((s) => s.text).join("\n");

describe("scanMemories", () => {
  it("reads every harness store that is there", async () => {
    const r = await scan(home());
    const all = r.signals.map((s) => s.text).join("\n");
    for (const land of [
      "claudeland",
      "codexland",
      "agyland",
      "piland",
      "kimiland",
      "cursorland",
      "geminiland",
      "traceland",
    ])
      expect(all).toContain(land);
    expect(all).not.toContain("never mind me");
    expect(r.provenance.harnesses.map((h) => h.harness).sort()).toEqual([
      "antigravity",
      "claude-code",
      "codex",
      "cursor",
      "gemini-cli",
      "kimi-code",
      "opentraces",
      "pi",
    ]);
    expect(r.provenance.sessions).toBe(8);
    expect(r.provenance.files).toBe(8);
  });

  it("returns an empty packet on an empty machine", async () => {
    const r = await scan(tree());
    expect(r).toEqual({
      version: 1,
      generatedAt: NOW.toISOString(),
      since: "2026-04-01T00:00:00.000Z",
      until: NOW.toISOString(),
      redaction: { applied: true, count: 0 },
      provenance: { sessions: 0, files: 0, harnesses: [] },
      signals: [],
    });
  });

  it("keeps what the user typed, not what tools and agents said", async () => {
    const h = tree({
      ".claude/projects/p/a.jsonl": jsonl(
        claude([{ type: "tool_result", content: "never-tool" }]),
        claude("Never relay-peer", { origin: { kind: "peer" } }),
        claude("Never relay-meta", { isMeta: true }),
        claude("Never relay-side", { isSidechain: true }),
        claude("<system-reminder>Never relay-reminder</system-reminder>"),
        claude(
          [
            "Always keep-this one.",
            "```",
            "never do_code_block()",
            "```",
            "    at never (stack.js:1:1)",
            "+ never added-diff-line",
            "<pasted_content>never relay-paste</pasted_content>",
            "Error: never relay-error",
          ].join("\n"),
        ),
        {
          type: "assistant",
          timestamp: at,
          message: { role: "assistant", content: "Never relay-assistant" },
        },
      ),
    });
    const all = await texts(h);
    expect(all).toBe("Always keep-this one.");
  });

  it("skips sessions another program drove", async () => {
    const say = (text: string) => ({
      type: "response_item",
      timestamp: at,
      payload: {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text }],
      },
    });
    const meta = (payload: Record<string, unknown>) => ({
      type: "session_meta",
      payload,
    });
    const h = tree({
      ".codex/sessions/a.jsonl": jsonl(
        meta({ source: "exec" }),
        say("Never from-exec."),
      ),
      ".codex/sessions/b.jsonl": jsonl(
        meta({ source: { subagent: {} }, thread_source: "subagent" }),
        say("Never from-subagent."),
      ),
      ".codex/sessions/c.jsonl": jsonl(
        meta({ source: "cli" }),
        say("Never from-person."),
      ),
      ".claude/projects/p/a.jsonl": jsonl(
        claude("Never from-sdk.", { entrypoint: "sdk-cli" }),
        claude("Never from-summary.", { isCompactSummary: true }),
      ),
    });
    expect(await texts(h)).toBe("Never from-person.");
  });

  it("drops long blocks that repeat word for word, as templates do", async () => {
    const template = `Do NOT modify this template. ${"It never changes. ".repeat(14)}`;
    const h = tree({
      ".claude/projects/p/a.jsonl": jsonl(
        claude(`Never skip-one.\n\n${template}`),
        claude(`Never skip-two.\n\n${template}`),
        claude(`Never skip-three.\n\n${template}`),
      ),
    });
    const all = await texts(h);
    expect(all).toContain("skip-three");
    expect(all).not.toContain("template");
    expect(all).not.toContain("It never changes");
  });

  it("counts a rule repeated across sessions once, and ranks it first", async () => {
    const h = tree({
      ".claude/projects/p/a.jsonl": jsonl(
        claude("We decided to use sqlite."),
        claude("Never use em dashes."),
      ),
      ".claude/projects/p/b.jsonl": jsonl(claude("never use em dashes!")),
    });
    const [first, second] = (await scan(h)).signals;
    expect(first).toEqual({
      kind: "correction",
      text: "Never use em dashes.",
      harnesses: ["claude-code"],
      occurrences: 2,
      firstSeen: at,
      lastSeen: at,
    });
    expect(second?.kind).toBe("decision");
  });

  it("drops what is older than the window", async () => {
    const h = tree({
      ".claude/projects/p/a.jsonl": jsonl(
        claude("Never old-record.", { timestamp: "2026-01-01T00:00:00Z" }),
        claude("Never new-record."),
      ),
      ".claude/projects/p/stale.jsonl": jsonl(claude("Never stale-file.")),
    });
    const old = new Date("2026-01-01T00:00:00Z");
    utimesSync(join(h, ".claude/projects/p/stale.jsonl"), old, old);
    expect(await texts(h)).toBe("Never new-record.");
    expect(await texts(h, { sinceDays: 200 })).toContain("old-record");
  });

  it("reads static rules from the workspace and home folders", async () => {
    const h = tree({
      ".claude/CLAUDE.md": "# Global\n\n- Be brief home-rule.\n",
      ".claude/projects/p/memory/MEMORY.md": "- memory-rule\n",
    });
    const workspace = tree({
      "AGENTS.md": "# Project\n\n- Use pnpm ws-rule.\n",
      "pkg/.cursorrules": "cursor-file-rule\n",
      "node_modules/x/AGENTS.md": "dependency-rule\n",
    });
    const outside = tree({ "notes.md": "outside-rule" });
    symlinkSync(join(outside, "notes.md"), join(workspace, "CLAUDE.md"));
    const r = await scanMemories({
      home: h,
      workspace,
      now: NOW,
      env: {},
    });
    const all = r.signals.map((s) => s.text).join("\n");
    for (const rule of [
      "home-rule",
      "memory-rule",
      "ws-rule",
      "cursor-file-rule",
    ])
      expect(all).toContain(rule);
    expect(all).not.toContain("dependency-rule");
    expect(all).not.toContain("outside-rule");
    expect(r.signals.every((s) => s.kind === "rule")).toBe(true);
  });

  it("never follows a rule link out of the workspace or out of home", async () => {
    const h = tree({ "diary.md": "private-diary" });
    const workspace = tree({ "docs/shared.md": "- inside-rule" });
    symlinkSync(join(h, "diary.md"), join(workspace, "CLAUDE.md"));
    symlinkSync(
      join(workspace, "docs/shared.md"),
      join(workspace, "AGENTS.md"),
    );
    const elsewhere = tree({ "x.md": "elsewhere-rule" });
    write(h, { ".codex/.keep": "" });
    symlinkSync(join(elsewhere, "x.md"), join(h, ".codex/AGENTS.md"));
    const r = await scanMemories({ home: h, workspace, now: NOW, env: {} });
    expect(r.signals.map((s) => s.text)).toEqual(["- inside-rule"]);
  });

  it("still knows who drove a session too big to read whole", async () => {
    const filler = `${JSON.stringify({ type: "x", pad: "p".repeat(1000) })}\n`;
    const h = tree({
      ".codex/sessions/big.jsonl": [
        jsonl({ type: "session_meta", payload: { source: "exec" } }),
        filler.repeat(17_000),
        jsonl({
          type: "response_item",
          timestamp: at,
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "Never from-big-exec." }],
          },
        }),
      ].join(""),
    });
    expect(await texts(h)).toBe("");
  });

  it("shares one byte cap across harnesses, small stores first", async () => {
    const pad = "p".repeat(900);
    const row = (text: string) => jsonl(claude(text), { pad });
    const h = tree({
      ".claude/projects/p/new.jsonl": row("Never claude-new."),
      ".claude/projects/p/mid.jsonl": row("Never claude-mid."),
      ".claude/projects/p/old.jsonl": row("Never claude-old."),
      ".pi/agent/sessions/d/s.jsonl": jsonl({
        type: "message",
        timestamp: at,
        message: { role: "user", content: "Never pi-small." },
      }),
    });
    const older = (path: string, day: number) => {
      const when = new Date(Date.UTC(2026, 5, day));
      utimesSync(join(h, path), when, when);
    };
    older(".claude/projects/p/new.jsonl", 25);
    older(".claude/projects/p/mid.jsonl", 24);
    older(".claude/projects/p/old.jsonl", 23);
    const all = await texts(h, { maxTotalBytes: 2600 });
    expect(all).toContain("pi-small");
    expect(all).toContain("claude-new");
    expect(all).not.toContain("claude-old");
  });

  it("scans sessions and home rules when no folder is chosen", async () => {
    const h = tree({
      ".claude/CLAUDE.md": "- home-rule\n",
      ".claude/projects/p/a.jsonl": jsonl(
        claude("Never guess a password is hunterx9."),
      ),
      ".opentraces/t.jsonl": jsonl({
        timestamp_start: at,
        steps: [{ role: "user", content: "Always lint in traceland." }],
      }),
      "AGENTS.md": "folder-rule",
    });
    const r = await scanMemories({ home: h, now: NOW, env: {} });
    const all = r.signals.map((s) => s.text).join("\n");
    expect(all).toContain("home-rule");
    expect(all).toContain("traceland");
    expect(all).not.toContain("folder-rule");
    expect(r.redaction).toEqual({ applied: true, count: 1 });
    expect(r.since).toBe("2026-04-01T00:00:00.000Z");
    expect(r.until).toBe(NOW.toISOString());
  });

  it("leaves out a project key the server would refuse", async () => {
    const repo = tree({
      ".git/config":
        '[remote "origin"]\n\turl = https://git.example/a/b/c/d/e/f.git\n',
    });
    const h = tree({
      ".claude/projects/p/a.jsonl": jsonl(
        claude("Never go this deep.", { cwd: repo }),
      ),
    });
    const [signal] = (await scan(h)).signals;
    expect(signal?.text).toBe("Never go this deep.");
    expect(signal?.project).toBeUndefined();
  });

  it("names the project by its git remote", async () => {
    const repo = tree({
      ".git/config":
        '[remote "origin"]\n\turl = git@GitHub.com:Acme/Widget.git\n',
    });
    const h = tree({
      ".claude/projects/p/a.jsonl": jsonl(
        claude("Never squash widgets.", { cwd: repo }),
      ),
    });
    expect((await scan(h)).signals[0]?.project).toBe("github.com/acme/widget");
  });

  it("never lets a raw secret or home path into the packet", async () => {
    const secrets = [
      j("ghp_", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"),
      j("AKIA", "IOSFODNN7EXAMPLE"),
      j("sk_", "live_51H8abcdEFGHijklMNOPqrst"),
      j("eyJhbGciOiJIUzI1NiJ9", ".eyJzdWIiOiIxIn0", ".dBjftJeZ4CVPmB92K"),
      "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC",
      "hunter2!",
      "letmein99",
      j("q7Zr2Lm9Xv4T", "b8Nc1Kd6Hf3Wj5"),
      "jdoe",
    ];
    const pem = j(
      "-----BEGIN ",
      "PRIVATE KEY-----\n",
      secrets[4] ?? "",
      "\n-----END PRIVATE KEY-----",
    );
    const leak = [
      `Never commit ${secrets[0]} or ${secrets[1]} again.`,
      `Always rotate ${secrets[2]} first.`,
      `Never log Bearer ${secrets[3]} please.`,
      `Never paste this: ${pem}`,
      "Always connect with postgres://app:hunter2!@db/x instead.",
      "Never write API_TOKEN=letmein99 to disk.",
      `Never reuse ${secrets[7]} anywhere.`,
      "Always look in /home/jdoe/code/app first.",
    ].join("\n");
    const h = tree({
      ".claude/projects/p/a.jsonl": jsonl(claude(leak)),
      ".claude/CLAUDE.md": `- rules\n${leak}\n`,
    });
    const r = await scan(h);
    const out = JSON.stringify(r);
    for (const s of secrets) expect(out).not.toContain(s);
    expect(out).toContain("[REDACTED:");
    expect(out).toContain("~/code/app");
    expect(r.redaction.count).toBeGreaterThan(0);
  });

  it("never cuts a secret in two before redacting it", async () => {
    const secret = j("ghp_", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8");
    // The turn is cut at 16000 characters, ten into the secret.
    const lead = "Never leak this key: ";
    const pad = `${"so ".repeat(6000)}`.slice(0, 15_990 - lead.length - 1);
    const h = tree({
      ".claude/projects/p/a.jsonl": jsonl(
        claude(`${pad}\n${lead}${secret} ok`),
      ),
    });
    const out = JSON.stringify(await scan(h));
    expect(out).toContain("Never leak this key");
    expect(out).not.toContain("ghp_");
  });

  it("shrinks noisy transcripts by 95% or more", async () => {
    const noise = claude([
      { type: "tool_result", content: "never ".repeat(3000) },
    ]);
    const rows = Array.from({ length: 50 }, () => noise);
    const h = tree({
      ".claude/projects/p/a.jsonl": jsonl(...rows, claude("Never guess.")),
    });
    const size = jsonl(...rows).length;
    expect(JSON.stringify(await scan(h)).length).toBeLessThan(size * 0.05);
  });

  it("stays under the packet and signal ceilings", async () => {
    const rows = Array.from({ length: 900 }, (_, i) =>
      claude(`Never do thing number ${i} ${"ünï words ".repeat(20)}`),
    );
    const h = tree({ ".claude/projects/p/a.jsonl": jsonl(...rows) });
    const full = await scan(h);
    expect(full.signals.length).toBeLessThanOrEqual(200);
    expect(Buffer.byteLength(JSON.stringify(full))).toBeLessThanOrEqual(65536);
    expect(full.signals.every((s) => s.text.length <= 600)).toBe(true);
    const small = await scan(h, { maxBytes: 4096 });
    expect(Buffer.byteLength(JSON.stringify(small))).toBeLessThanOrEqual(4096);
    expect(small.signals.length).toBeGreaterThan(0);
  });

  it("bounds the files it reads, newest first, and skips symlinks", async () => {
    const h = tree({
      ".claude/projects/p/new.jsonl": jsonl(claude("Never newest.")),
      ".claude/projects/p/older.jsonl": jsonl(claude("Never older.")),
    });
    const older = new Date("2026-06-01T00:00:00Z");
    utimesSync(join(h, ".claude/projects/p/older.jsonl"), older, older);
    const outside = tree();
    write(outside, { "x.jsonl": jsonl(claude("Never linked.")) });
    symlinkSync(outside, join(h, ".claude/projects/linked"));
    expect(await texts(h, { maxFiles: 1 })).toBe("Never newest.");
    expect(await texts(h)).not.toContain("linked");
  });

  it("survives broken and unreadable input", async () => {
    const h = tree({
      ".claude/projects/p/a.jsonl": `{"type":"user" broken\nnull\n${jsonl(claude("Never crash."))}`,
      ".gemini/tmp/h/chats/session-1.json": "{not json",
      ".opentraces/bad.jsonl": '"user"\n',
      ".local/share/opencode/opencode.db": "not a database",
    });
    expect(await texts(h)).toBe("Never crash.");
  });

  it("reads OpenCode's database", async () => {
    const sqlite = await import("node:sqlite").catch(() => undefined);
    if (!sqlite) return;
    const h = tree({ ".local/share/opencode/.keep": "" });
    const db = new sqlite.DatabaseSync(
      join(h, ".local/share/opencode/opencode.db"),
    );
    db.exec(
      "create table session_message (session_id text, type text, time_created integer, data text)",
    );
    db.prepare("insert into session_message values (?, ?, ?, ?)").run(
      "s1",
      "user",
      Date.parse(at),
      JSON.stringify({ text: "Never rebase in opencodeland." }),
    );
    db.close();
    const r = await scan(h);
    expect(r.signals[0]?.text).toContain("opencodeland");
    expect(r.provenance.harnesses).toEqual([
      { harness: "opencode", sessions: 1, files: 1 },
    ]);
  });

  it("filters selected harnesses before reading disk and skips rule files with transcriptsOnly", async () => {
    const h = home();
    write(h, { ".claude/CLAUDE.md": "- global-home-rule\n" });
    const ws = tree({ "AGENTS.md": "- workspace-rule\n" });
    const r = await scanMemoriesWithReport({
      home: h,
      workspace: ws,
      now: NOW,
      env: {},
      harnesses: ["codex"],
      transcriptsOnly: true,
    });
    const all = r.packet.signals.map((s) => s.text).join("\n");
    expect(all).toContain("codexland");
    expect(all).not.toContain("claudeland");
    expect(all).not.toContain("global-home-rule");
    expect(all).not.toContain("workspace-rule");
    expect(r.stats.transcriptsOnly).toBe(true);
    expect(r.stats.ruleFilesRead).toBe(0);
    expect(r.sources.map((s) => s.harness)).toEqual(["codex"]);
  });

  it("filters home rule files by selected harnesses even when transcriptsOnly is false", async () => {
    const h = home();
    write(h, {
      ".codex/AGENTS.md": "- codex-home-rule\n",
      ".claude/CLAUDE.md": "- claude-home-rule\n",
      ".claude/projects/p/memory/MEMORY.md": "- claude-memory-rule\n",
      ".gemini/GEMINI.md": "- gemini-home-rule\n",
    });
    const r = await scanMemoriesWithReport({
      home: h,
      now: NOW,
      env: {},
      harnesses: ["codex"],
      transcriptsOnly: false,
    });
    const all = r.packet.signals.map((s) => s.text).join("\n");
    expect(all).toContain("codex-home-rule");
    expect(all).not.toContain("claude-home-rule");
    expect(all).not.toContain("claude-memory-rule");
    expect(all).not.toContain("gemini-home-rule");
    expect(r.stats.ruleFilesRead).toBe(1);
  });

  it("reports SQLITE_BUSY locked OpenCode database explicitly instead of silently empty", async () => {
    const sqlite = await import("node:sqlite").catch(() => undefined);
    if (!sqlite) return;
    const h = tree({ ".local/share/opencode/.keep": "" });
    const dbPath = join(h, ".local/share/opencode/opencode.db");
    const db = new sqlite.DatabaseSync(dbPath);
    db.exec(
      "create table session_message (session_id text, type text, time_created integer, data text)",
    );
    db.prepare("insert into session_message values (?, ?, ?, ?)").run(
      "s1",
      "user",
      Date.parse(at),
      JSON.stringify({ text: "Never rebase in lockedland." }),
    );
    // Hold an exclusive write transaction lock on a separate connection.
    db.exec("BEGIN EXCLUSIVE");
    try {
      const locked = await scanMemoriesWithReport({
        home: h,
        now: NOW,
        env: {},
        harnesses: ["opencode"],
        transcriptsOnly: true,
      });
      expect(locked.sources).toEqual([
        expect.objectContaining({
          harness: "opencode",
          status: "locked",
          reason: expect.stringMatching(/SQLITE_BUSY/i),
        }),
      ]);
      expect(locked.packet.signals).toEqual([]);
    } finally {
      db.exec("ROLLBACK");
      db.close();
    }
    const unlocked = await scanMemoriesWithReport({
      home: h,
      now: NOW,
      env: {},
      harnesses: ["opencode"],
      transcriptsOnly: true,
    });
    expect(unlocked.sources[0]?.status).toBe("read");
    expect(unlocked.packet.signals[0]?.text).toContain("lockedland");
  });

  it("clusters numeric case variants, preserves negation, detects Spanish preferences, and balances across apps", async () => {
    const noisyClaude = Array.from({ length: 40 }, (_, i) =>
      claude(`Always generate the monthly status report for case ${1000 + i}.`),
    );
    const h = tree({
      ".claude/projects/p/noisy.jsonl": jsonl(
        ...noisyClaude,
        claude("Always deploy on Friday."),
        claude("Never deploy on Friday."),
      ),
      ".codex/sessions/2026/06/20/es.jsonl": jsonl({
        type: "response_item",
        timestamp: at,
        payload: {
          type: "message",
          role: "user",
          content: [
            {
              type: "input_text",
              text: "Prefiero respuestas cortas en español.",
            },
          ],
        },
      }),
    });
    const r = await scanMemoriesWithReport({
      home: h,
      now: NOW,
      env: {},
      transcriptsOnly: true,
    });
    const textsList = r.packet.signals.map((s) => s.text);
    const caseMatches = textsList.filter((t) =>
      t.includes("monthly status report for case"),
    );
    // 40 numeric variants collapsed into 1 cluster.
    expect(caseMatches).toHaveLength(1);
    // Opposite/negated rules remain separate.
    expect(textsList).toContain("Always deploy on Friday.");
    expect(textsList).toContain("Never deploy on Friday.");
    // Spanish preference captured and balanced with Claude.
    expect(textsList).toContain("Prefiero respuestas cortas en español.");
    expect(r.packet.provenance.harnesses.map((x) => x.harness).sort()).toEqual([
      "claude-code",
      "codex",
    ]);
  });

  it("keeps identical sentences in distinct repos scoped rather than widening to global", async () => {
    const { execFileSync } = await import("node:child_process");
    const repoA = tree({ "f.txt": "a" });
    const repoB = tree({ "f.txt": "b" });
    for (const [repo, url] of [
      [repoA, "https://github.com/acme/repo-a.git"],
      [repoB, "https://github.com/acme/repo-b.git"],
    ] as const) {
      execFileSync("git", ["init", "-q"], { cwd: repo });
      execFileSync("git", ["remote", "add", "origin", url], { cwd: repo });
    }
    const h = tree({
      ".claude/projects/p/a.jsonl": jsonl(
        claude("Always run integration tests before push.", { cwd: repoA }),
      ),
      ".claude/projects/p/b.jsonl": jsonl(
        claude("Always run integration tests before push.", { cwd: repoB }),
      ),
    });
    const r = await scan(h);
    const projects = r.signals.map((s) => s.project).sort();
    expect(projects).toEqual([
      "github.com/acme/repo-a",
      "github.com/acme/repo-b",
    ]);
  });
});
