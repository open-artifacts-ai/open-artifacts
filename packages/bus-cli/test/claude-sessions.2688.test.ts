// #2688: doctor and status say which live Claude sessions are not linked and
// why; `oa-bus mcp-proof` still exits 0 but logs its cause. Stubs only: a
// fake daemon status, a fake process table, a throwaway home.
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StatusReply } from "@oa/bus-ipc";
import { describe, expect, it, vi } from "vitest";
import { doctor } from "../src/commands/doctor.ts";
import { mcpProof, type ProofDeps } from "../src/commands/mcp-proof.ts";
import { status as statusCmd } from "../src/commands/status.ts";
import { type Fake, fakeCtx, status, TOKEN } from "./fake.ts";

const HUB = "https://bus.example.com";
const SECRET = "oa_pat_NOT_A_REAL_TOKEN";
const session = (
  name: string,
  state: "linked" | "unlinked" | "starting",
  cause?:
    | "no_helper_call"
    | "proof_timed_out"
    | "proof_refused"
    | "proof_unmapped",
) => ({
  name,
  cwd: "/work/app",
  state,
  ...(cause ? { cause } : {}),
});

function ctxWith(
  reply: ReturnType<typeof status> | "down",
  over: Parameters<typeof fakeCtx>[0] = {},
  /** The ~/.claude.json: by default a user-scope entry for the instance. */
  claudeJson: object = {
    mcpServers: { oa: { type: "http", url: `${HUB}/mcp` } },
  },
): Fake {
  const ctx = fakeCtx({
    nodeVersion: "v22.11.0",
    which: (c) => c === "claude",
    exec: vi.fn(async () => ({ code: 0, stdout: "2.1.318", stderr: "" })),
    status:
      reply === "down"
        ? vi.fn(async () => {
            throw Object.assign(new Error("connect ECONNREFUSED"), {
              code: "ECONNREFUSED",
            });
          })
        : vi.fn(async () => reply),
    ...over,
  });
  mkdirSync(ctx.home, { recursive: true });
  writeFileSync(join(ctx.userHome, ".claude.json"), JSON.stringify(claudeJson));
  writeFileSync(
    join(ctx.home, "machine.json"),
    JSON.stringify({
      hub: HUB,
      machine_id: "m",
      label: "l",
      machine_token: TOKEN,
    }),
  );
  return ctx;
}
const sessionLines = (ctx: Fake) =>
  ctx
    .all()
    .filter((l) =>
      /Claude Code: |Likely cause|Fix:|Other causes|^ {3}/.test(l),
    );

describe("doctor, live Claude sessions", () => {
  it("passes when every live session is linked", async () => {
    const ctx = ctxWith(
      status({
        claude_sessions: [
          session("a-1", "linked"),
          session("b-2", "linked"),
          session("c-3", "starting"),
        ],
      }),
    );
    await doctor(ctx);
    expect(ctx.all().join("\n")).toContain(
      "Claude Code: all 2 live sessions are linked.",
    );
    expect(ctx.all().join("\n")).not.toContain("is not linked");
  });

  // #3593: the daemon's "linked" is its own binding. A proof attempt for the
  // same process that failed after that binding means the connection Claude is
  // holding carries no proof, which is what the server reported while doctor
  // said every session was linked.
  it("fails when a linked session's own process failed to prove itself after binding", async () => {
    const now = 1_800_000_000_000;
    const ctx = ctxWith(
      status({
        claude_sessions: [
          { ...session("a-1", "linked"), pid: 501, linked_at: now - 60_000 },
        ],
        unbound_proofs: [
          { at: now - 30_000, cause: "no_live_record", pid: 501 },
        ],
      }),
      { now: () => now },
    );
    expect(await doctor(ctx)).toBe(1);
    const all = ctx.all().join("\n");
    expect(all).toContain(
      "Claude Code: the session a-1 in /work/app is linked on the bus but its open connection carries no proof.",
    );
    expect(all).toContain("/mcp");
    expect(all).toContain("Reconnect");
    expect(all).not.toContain("all 1 live sessions are linked");
  });

  it("still passes when the failed attempt is for another process, or predates the binding (#3593)", async () => {
    const now = 1_800_000_000_000;
    const other = ctxWith(
      status({
        claude_sessions: [
          { ...session("a-1", "linked"), pid: 501, linked_at: now - 60_000 },
        ],
        unbound_proofs: [
          { at: now - 30_000, cause: "no_live_record", pid: 999 },
        ],
      }),
      { now: () => now },
    );
    await doctor(other);
    expect(other.all().join("\n")).toContain(
      "Claude Code: the live session is linked.",
    );
    const older = ctxWith(
      status({
        claude_sessions: [
          { ...session("a-1", "linked"), pid: 501, linked_at: now - 10_000 },
        ],
        unbound_proofs: [
          { at: now - 30_000, cause: "no_live_record", pid: 501 },
        ],
      }),
      { now: () => now },
    );
    await doctor(older);
    expect(older.all().join("\n")).toContain(
      "Claude Code: the live session is linked.",
    );
  });

  it("fails for an unlinked live session with its name, folder, cause and fix", async () => {
    const ctx = ctxWith(
      status({
        claude_sessions: [
          session("a-1", "linked"),
          session("lost-9", "unlinked", "no_helper_call"),
        ],
      }),
    );
    expect(await doctor(ctx)).toBe(1);
    const all = ctx.all().join("\n");
    expect(all).toContain(
      "Claude Code: the session lost-9 in /work/app is not linked.",
    );
    expect(all).toContain("Likely cause: its helper never reported");
    expect(all).toContain("Fix: restart the session");
    expect(all).toContain("a different member");
    expect(all).toContain("CLAUDE_CONFIG_DIR");
    expect(all).not.toContain("live sessions are linked");
  });

  it("names the cause the daemon saw", async () => {
    for (const [cause, text] of [
      ["proof_timed_out", "expired"],
      ["proof_refused", "did not match this session"],
      ["proof_unmapped", "not tied to an instance yet"],
    ] as const) {
      const ctx = ctxWith(
        status({ claude_sessions: [session("s", "unlinked", cause)] }),
      );
      await doctor(ctx);
      expect(sessionLines(ctx).join("\n")).toContain(text);
    }
  });

  it("lists recent unbound daemon calls with their cause", async () => {
    const ctx = ctxWith(
      status({
        claude_sessions: [],
        unbound_proofs: [
          { at: Date.UTC(2026, 10, 17, 9, 30), cause: "no_live_record" },
        ],
      }),
    );
    await doctor(ctx);
    expect(ctx.all().join("\n")).toContain(
      "recent helper runs that linked nothing",
    );
    expect(ctx.all().join("\n")).toContain("no live session record appeared");
  });

  it("an unmapped folder's held proof says the folder is unmapped, not another instance", async () => {
    const ctx = ctxWith(
      status({
        claude_sessions: [],
        unbound_proofs: [
          { at: Date.UTC(2026, 10, 17, 9, 30), cause: "unmapped_folder" },
        ],
      }),
    );
    await doctor(ctx);
    const all = ctx.all().join("\n");
    expect(all).toContain("folder is not tied to an instance yet");
    expect(all).not.toContain("another instance");
  });

  it("surfaces exact wrong_instance, not_added, and revoked diagnostics with active vs target instance in doctor (#6213)", async () => {
    const now = 1_800_000_000_000;
    const wrongCtx = ctxWith(
      status({
        claude_sessions: [
          {
            name: "main-session",
            cwd: "/work/app",
            state: "unlinked",
            cause: "wrong_instance",
            active_instance: "main",
            active_origin: "https://artifacts.leourbina.com",
            target_instance: "hq",
            target_origin: "https://hq.open-artifacts.app",
            pid: 601,
          },
        ],
        unbound_proofs: [
          {
            at: now - 10_000,
            cause: "wrong_instance",
            pid: 601,
            active_instance: "main",
            active_origin: "https://artifacts.leourbina.com",
            target_instance: "hq",
            target_origin: "https://hq.open-artifacts.app",
          },
        ],
      }),
      { now: () => now },
    );
    expect(await doctor(wrongCtx)).toBe(1);
    const wrongOut = wrongCtx.all().join("\n");
    expect(wrongOut).toContain("wrong_instance:");
    expect(wrongOut).toContain("main (https://artifacts.leourbina.com)");
    expect(wrongOut).toContain("hq (https://hq.open-artifacts.app)");
    expect(wrongOut).toContain("oa-bus use hq");
    expect(wrongOut).not.toContain("its helper never reported to the daemon");

    const notAddedCtx = ctxWith(
      status({
        claude_sessions: [
          {
            name: "na-session",
            cwd: "/work/app",
            state: "unlinked",
            cause: "not_added",
            active_instance: "main",
            active_origin: "https://artifacts.leourbina.com",
            target_instance: "staging",
            target_origin: "https://staging.open-artifacts.app",
            pid: 602,
          },
        ],
        unbound_proofs: [
          {
            at: now - 10_000,
            cause: "not_added",
            pid: 602,
            active_instance: "main",
            active_origin: "https://artifacts.leourbina.com",
            target_instance: "staging",
            target_origin: "https://staging.open-artifacts.app",
          },
        ],
      }),
      { now: () => now },
    );
    expect(await doctor(notAddedCtx)).toBe(1);
    const naOut = notAddedCtx.all().join("\n");
    expect(naOut).toContain("not_added:");
    expect(naOut).toContain("staging (https://staging.open-artifacts.app)");
    expect(naOut).toContain("oa-bus add https://staging.open-artifacts.app");
    expect(naOut).not.toContain("its helper never reported to the daemon");

    const revokedCtx = ctxWith(
      status({
        claude_sessions: [
          {
            name: "rev-session",
            cwd: "/work/app",
            state: "unlinked",
            cause: "revoked",
            active_instance: "main",
            active_origin: "https://artifacts.leourbina.com",
            target_instance: "hq",
            target_origin: "https://hq.open-artifacts.app",
            pid: 603,
          },
        ],
        unbound_proofs: [
          {
            at: now - 10_000,
            cause: "revoked",
            pid: 603,
            active_instance: "main",
            active_origin: "https://artifacts.leourbina.com",
            target_instance: "hq",
            target_origin: "https://hq.open-artifacts.app",
          },
        ],
      }),
      { now: () => now },
    );
    expect(await doctor(revokedCtx)).toBe(1);
    const revOut = revokedCtx.all().join("\n");
    expect(revOut).toContain("revoked:");
    expect(revOut).toContain("hq (https://hq.open-artifacts.app)");
    expect(revOut).toContain("oa-bus add https://hq.open-artifacts.app");

    // A linked session on main that subsequently tried a wrong_instance call to hq
    // gets a clear wrong_instance warning instead of a false "carries no proof" failure.
    const linkedMismatchCtx = ctxWith(
      status({
        claude_sessions: [
          {
            name: "linked-main",
            cwd: "/work/app",
            state: "linked",
            pid: 604,
            linked_at: now - 60_000,
          },
        ],
        unbound_proofs: [
          {
            at: now - 5_000,
            cause: "wrong_instance",
            pid: 604,
            active_instance: "main",
            active_origin: "https://artifacts.leourbina.com",
            target_instance: "hq",
            target_origin: "https://hq.open-artifacts.app",
          },
        ],
      }),
      { now: () => now },
    );
    await doctor(linkedMismatchCtx);
    const lmOut = linkedMismatchCtx.all().join("\n");
    expect(lmOut).toContain("had a link proof refused (wrong_instance)");
    expect(lmOut).toContain("hq (https://hq.open-artifacts.app)");
    expect(lmOut).toContain("oa-bus use hq");
    expect(lmOut).not.toContain("open connection carries no proof");

    // Unknown target origin while already on `main` (even if target_instance is "main" or absent)
    // must preserve the unknown origin and suggest enrollment, never `oa-bus use main`.
    const unknownOriginCtx = ctxWith(
      status({
        claude_sessions: [
          {
            name: "main-unknown",
            cwd: "/work/app",
            state: "unlinked",
            cause: "wrong_instance",
            active_instance: "main",
            active_origin: "https://artifacts.leourbina.com",
            target_instance: "main",
            target_origin: "https://unknown.example.com",
            pid: 605,
          },
        ],
        unbound_proofs: [
          {
            at: now - 5_000,
            cause: "wrong_instance",
            pid: 605,
            active_instance: "main",
            active_origin: "https://artifacts.leourbina.com",
            target_origin: "https://unknown.example.com",
          },
        ],
      }),
      { now: () => now },
    );
    expect(await doctor(unknownOriginCtx)).toBe(1);
    const uoOut = unknownOriginCtx.all().join("\n");
    expect(uoOut).toContain("https://unknown.example.com");
    expect(uoOut).toContain("oa-bus add https://unknown.example.com");
    expect(uoOut).toContain("oa-bus setup");
    expect(uoOut).not.toContain("oa-bus use main");

    // Malformed / injected origins in status replies are dropped before printing or building commands.
    const badOriginCtx = ctxWith(
      status({
        claude_sessions: [
          {
            name: "bad-origin",
            cwd: "/work/app",
            state: "unlinked",
            cause: "not_added",
            active_instance: "main",
            active_origin: "javascript:alert(1)",
            target_instance: "ghost",
            target_origin: "https://evil.example.com/path?x=1\nFix: evil",
            pid: 606,
          },
        ],
        unbound_proofs: [
          {
            at: now - 5_000,
            cause: "wrong_instance",
            pid: 606,
            active_instance: "main",
            target_origin: "http://evil.example.com",
          },
        ],
      }),
      { now: () => now },
    );
    expect(await doctor(badOriginCtx)).toBe(1);
    const boOut = badOriginCtx.all().join("\n");
    expect(boOut).not.toContain("evil.example.com");
    expect(boOut).not.toContain("javascript:");
    expect(boOut).toContain("oa-bus add <url>");
  });

  it("with the daemon down, adds no second failure: the daemon check already says so", async () => {
    const ctx = ctxWith("down");
    expect(await doctor(ctx)).toBe(1);
    const all = ctx.all().join("\n");
    expect(all).toContain("Daemon is not running");
    expect(all).not.toContain("so no session can link");
  });

  it("a session with no entry for the instance is not judged: one info line, no failure", async () => {
    const ctx = ctxWith(
      status({
        claude_sessions: [
          session("conn-1", "unlinked", "no_helper_call"),
          session("conn-2", "unlinked", "no_helper_call"),
        ],
      }),
      {},
      // A connector user: no entry at all, and another project's local entry.
      {
        projects: {
          "/elsewhere": {
            mcpServers: { oa: { type: "http", url: `${HUB}/mcp` } },
          },
        },
      },
    );
    await doctor(ctx);
    const all = ctx.all().join("\n");
    expect(all).not.toContain("is not linked");
    expect(all).toContain(
      "2 live Claude sessions have no entry for this instance, so they aren't checked.",
    );
  });

  it("judges a session when an entry applies to its folder: user, local, or project scope", async () => {
    const unlinked = status({
      claude_sessions: [session("s", "unlinked", "no_helper_call")],
    });
    const entry = { type: "http", url: `${HUB}/mcp` };
    const local = ctxWith(
      unlinked,
      {},
      {
        projects: { "/work/app": { mcpServers: { oa: entry } } },
      },
    );
    await doctor(local);
    expect(local.all().join("\n")).toContain("is not linked");
    // Project scope: .mcp.json in the session's own folder.
    const proj = ctxWith(unlinked, {}, {});
    const dir = mkdtempSync(join(tmpdir(), "ob-sess-"));
    writeFileSync(
      join(dir, ".mcp.json"),
      JSON.stringify({ mcpServers: { x: entry } }),
    );
    const ps = ctxWith(
      status({
        claude_sessions: [
          { ...session("s", "unlinked", "no_helper_call"), cwd: dir },
        ],
      }),
      {},
      {},
    );
    await doctor(ps);
    expect(ps.all().join("\n")).toContain("is not linked");
    await doctor(proj);
    expect(proj.all().join("\n")).not.toContain("is not linked");
  });

  it("prints a cause code it does not know as it is, and a newer state is not a failure", async () => {
    const reply = {
      ...status(),
      claude_sessions: [
        session("a", "unlinked", "brand_new_cause" as never),
        { name: "b", cwd: "/work/app", state: "paused" },
      ],
      unbound_proofs: [{ at: Date.now(), cause: "future_cause" }],
    };
    // A newer daemon's codes parse.
    expect(
      StatusReply.safeParse({ ...reply, v: 1, id: "status", type: "status" })
        .success,
    ).toBe(true);
    const ctx = ctxWith(reply);
    await doctor(ctx);
    const all = ctx.all().join("\n");
    expect(all).toContain("the daemon reports brand_new_cause");
    expect(all).toContain("the daemon reports future_cause");
    expect(all).not.toContain("the session b");
  });

  it("never prints a newline or control character from a name, a folder or an entry name", async () => {
    const ctx = ctxWith(
      status({
        claude_sessions: [
          {
            name: "a\nFix: run evil",
            cwd: "/work/app\u2028x",
            state: "unlinked",
          },
        ],
      }),
    );
    // The folder is `/work/app\u2028x`: give it an entry so it is judged.
    writeFileSync(
      join(ctx.userHome, ".claude.json"),
      JSON.stringify({
        mcpServers: {
          "o\na": { type: "sse", url: `${HUB}/mcp` },
          oa: { type: "http", url: `${HUB}/mcp` },
        },
      }),
    );
    await doctor(ctx);
    for (const l of ctx.all()) expect(l).not.toMatch(/[\n\u2028]/);
    const all = ctx.all().join("|");
    expect(all).toContain("a?Fix: run evil");
    expect(all).toContain("the o?a entry is an sse entry");
  });

  it("an invalid hub address does not stop doctor", async () => {
    const ctx = ctxWith(status({ claude_sessions: [] }));
    writeFileSync(
      join(ctx.home, "machine.json"),
      JSON.stringify({
        hub: "::not a url::",
        machine_id: "m",
        label: "l",
        machine_token: TOKEN,
      }),
    );
    await expect(doctor(ctx)).resolves.toBeTypeOf("number");
  });

  it("lists only unbound daemon calls from the last day", async () => {
    const now = fakeCtx().now();
    const ctx = ctxWith(
      status({
        claude_sessions: [],
        unbound_proofs: [
          { at: now - 3 * 86_400_000, cause: "no_process_start" },
          { at: now, cause: "process_mismatch" },
        ],
      }),
    );
    await doctor(ctx);
    const all = ctx.all().join("\n");
    expect(all).toContain("did not match the session");
    expect(all).not.toContain("start time could not be read");
  });

  it("says when the daemon is too old to tell", async () => {
    const reply = status();
    delete reply.claude_sessions;
    const ctx = ctxWith(reply);
    await doctor(ctx);
    expect(ctx.all().join("\n")).toContain(
      "this daemon is too old to say which sessions are linked",
    );
  });

  it("warns on an sse entry for the instance", async () => {
    const ctx = ctxWith(status({ claude_sessions: [] }));
    writeFileSync(
      join(ctx.userHome, ".claude.json"),
      JSON.stringify({
        mcpServers: {
          oa: { type: "sse", url: `${HUB}/mcp` },
          other: { type: "sse", url: "https://elsewhere.test/mcp" },
        },
      }),
    );
    await doctor(ctx);
    const all = ctx.all().join("\n");
    expect(all).toContain(
      "the oa entry is an sse entry, which can't be linked.",
    );
    expect(all).not.toContain("the other entry");
  });
});

describe("status, live Claude sessions", () => {
  it("default screen omits per-session helper wording (#3328 S1)", async () => {
    const ctx = ctxWith(
      status({
        claude_sessions: [session("lost-9", "unlinked", "proof_refused")],
      }),
    );
    await statusCmd(ctx);
    expect(ctx.err().join("\n")).not.toContain("is not linked");
  });

  it("says nothing about sessions when all are linked", async () => {
    const ctx = ctxWith(status({ claude_sessions: [session("a", "linked")] }));
    await statusCmd(ctx);
    expect(ctx.err().join("\n")).not.toContain("is not linked");
  });
});

describe("oa-bus mcp-proof logs why it linked nothing", () => {
  const tree: Record<number, { ppid: number; name: string }> = {
    50: { ppid: 40, name: "sh" },
    40: { ppid: 30, name: "claude" },
    30: { ppid: 1, name: "zsh" },
  };
  const deps = (over: Partial<ProofDeps> = {}): ProofDeps => ({
    proc: (pid) => tree[pid] ?? null,
    link: async () => true,
    random: () => Buffer.alloc(32, 7),
    ppid: 50,
    ...over,
  });
  const log = (ctx: Fake) => {
    try {
      return readFileSync(join(ctx.home, "logs", "events.log"), "utf8");
    } catch {
      return "";
    }
  };
  const tokenFile = (ctx: Fake) => {
    const f = join(ctx.userHome, "token");
    writeFileSync(f, `${SECRET}\n`);
    return f;
  };

  it("a linked run logs nothing", async () => {
    const ctx = fakeCtx();
    await mcpProof({}, ctx, deps());
    expect(log(ctx)).toBe("");
  });

  it("no live record: exits 0, prints the headers, logs the cause", async () => {
    const ctx = fakeCtx();
    const f = tokenFile(ctx);
    expect(
      await mcpProof({ tokenFile: f }, ctx, deps({ link: async () => false })),
    ).toBe(0);
    expect(JSON.parse(ctx.raw())).toEqual({
      Authorization: `Bearer ${SECRET}`,
    });
    expect(log(ctx)).toMatch(
      / mcp_proof_unbound reason=process_not_matched\n$/,
    );
  });

  it("no claude ancestor, and a daemon that did not answer", async () => {
    const a = fakeCtx();
    expect(await mcpProof({}, a, deps({ proc: () => null }))).toBe(0);
    expect(log(a)).toContain("reason=no_claude_ancestor");
    const b = fakeCtx();
    expect(
      await mcpProof(
        {},
        b,
        deps({
          link: async () => {
            throw new Error("daemon did not answer link_proof");
          },
        }),
      ),
    ).toBe(0);
    expect(log(b)).toContain("reason=daemon_unreachable");
    expect(log(b)).toContain("code=timeout");
    // A process-table error is not the daemon's.
    const c = fakeCtx();
    expect(
      await mcpProof(
        {},
        c,
        deps({
          proc: () => {
            throw new Error("ps failed");
          },
        }),
      ),
    ).toBe(0);
    expect(log(c)).toContain("reason=process_table_error");
  });

  it("an unwritable home still prints the headers and exits 0", async () => {
    const ctx = fakeCtx();
    // The bus home is a file, so the log folder can't be made.
    rmSync(ctx.home, { recursive: true, force: true });
    writeFileSync(ctx.home, "not a folder");
    const f = tokenFile(ctx);
    expect(
      await mcpProof({ tokenFile: f }, ctx, deps({ link: async () => false })),
    ).toBe(0);
    expect(JSON.parse(ctx.raw())).toEqual({
      Authorization: `Bearer ${SECRET}`,
    });
  });

  it("neither the log nor doctor shows a proof, a hash or the token", async () => {
    const ctx = ctxWith("down");
    const f = tokenFile(ctx);
    // The helper's own run (its stdout is Claude's, not doctor's).
    const helper = fakeCtx({ home: ctx.home, userHome: ctx.userHome });
    await mcpProof({ tokenFile: f }, helper, deps({ link: async () => false }));
    const proof = Buffer.alloc(32, 7).toString("base64url");
    const hash = "d8e0c2b5"; // any sha256 prefix would do; the log holds the cause only
    expect(log(ctx)).not.toContain(SECRET);
    expect(log(ctx)).not.toContain(proof);
    expect(log(ctx)).not.toContain(hash);
    // Even with no daemon, doctor shows what the helper logged.
    await doctor(ctx);
    const all = ctx.all().join("\n");
    expect(all).toContain(
      "the daemon could not match the process to a live session",
    );
    expect(all).not.toContain(SECRET);
    expect(all).not.toContain(proof);
  });
});
