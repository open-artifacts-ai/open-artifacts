import {
  mkdirSync,
  mkdtempSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { daemonRegisterLaunch, daemonRestoreState } from "@oa/bus-ipc";
import { BUS_CAPS } from "@oa/bus-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  checkSavedSessionAvailable,
  mergeRestoreSessions,
  PendingLaunches,
  RESTORE_MAX_AGE_MS,
  RESTORE_SESSIONS_FILE,
  readRestoreSessions,
  type SavedSession,
  writeRestoreSessions,
} from "../src/restore-sessions.ts";
import { daemonHarness, stopAll } from "./helpers.ts";

afterEach(async () => {
  await stopAll();
});

const sample = (over: Partial<SavedSession> = {}): SavedSession => ({
  ref: "ses-1",
  kind: "claude-code",
  name: "Builder",
  cwd: "/repo",
  namespace: "github.com/org/repo",
  global: false,
  nameChosen: true,
  savedAt: 1_700_000_000_000,
  ...over,
});

describe("restore-sessions persistence and availability (#3530)", () => {
  it("writes mode 0600 atomically and refuses symlinks on read", () => {
    const dir = mkdtempSync(join(tmpdir(), "ob-restore-store-"));
    const file = join(dir, RESTORE_SESSIONS_FILE);
    const rows = [
      sample(),
      sample({ ref: "codex-1", kind: "codex", name: "Reviewer" }),
    ];
    writeRestoreSessions(file, rows);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readRestoreSessions(file)).toEqual(rows);

    const link = join(dir, "link.json");
    symlinkSync(file, link);
    expect(readRestoreSessions(link)).toEqual([]);
  });

  it("deduplicates one line per role, drops expired entries and replaced refs", () => {
    const now = 1_700_000_000_000;
    const merged = mergeRestoreSessions(
      [
        sample({ ref: "old-builder", name: "Builder", savedAt: now - 5_000 }),
        sample({
          ref: "ancient",
          name: "Old",
          savedAt: now - RESTORE_MAX_AGE_MS - 1,
        }),
        sample({
          ref: "replaced-ref",
          name: "Docs",
          kind: "pi",
          savedAt: now - 1_000,
        }),
      ],
      [
        {
          ref: "new-builder",
          kind: "claude-code",
          busName: "Builder",
          cwd: "/repo",
          namespace: "github.com/org/repo",
          global: false,
          nameChosen: true,
          live: true,
        },
      ],
      { now, removedRefs: new Set(["replaced-ref"]) },
    );
    expect(merged.map((m) => m.ref)).toEqual(["new-builder"]);
    expect(merged[0]?.name).toBe("Builder");
  });

  it("stores the live session's current name provenance after a clear", () => {
    const saved = sample();
    const [row] = mergeRestoreSessions(
      [saved],
      [
        {
          ref: saved.ref,
          kind: saved.kind,
          cwd: saved.cwd,
          namespace: saved.namespace,
          global: false,
          live: true,
          busName: "claude-code-ab12",
        },
      ],
      { now: saved.savedAt },
    );
    expect(row?.nameChosen).toBeUndefined();
  });

  it("checks saved session availability on disk for Claude Code, Codex, and Pi", () => {
    const root = mkdtempSync(join(tmpdir(), "ob-avail-"));
    const repo = join(root, "my-repo");
    mkdirSync(repo, { recursive: true });

    const claudeDir = join(root, ".claude");
    const claudeProj = join(
      claudeDir,
      "projects",
      repo.replace(/[^A-Za-z0-9-]/g, "-"),
    );
    mkdirSync(claudeProj, { recursive: true });
    writeFileSync(join(claudeProj, "cl-ok.jsonl"), "{}\n");

    const codexDir = join(root, ".codex");
    const codexDay = join(codexDir, "sessions", "2026", "11", "30");
    mkdirSync(codexDay, { recursive: true });
    writeFileSync(
      join(codexDay, "rollout-2026-11-30T01-00-00-cx-ok.jsonl"),
      "{}\n",
    );

    const piDir = join(root, ".pi", "agent");
    const piProj = join(
      piDir,
      "sessions",
      `--${repo.replace(/^[/\\]+/, "").replace(/[/\\:]/g, "-")}--`,
    );
    mkdirSync(piProj, { recursive: true });
    writeFileSync(join(piProj, "2026-11-30T01-00-00-000Z_pi-ok.jsonl"), "{}\n");

    const opts = {
      claudeConfigDir: claudeDir,
      codexHome: codexDir,
      piAgentDir: piDir,
    };

    expect(
      checkSavedSessionAvailable(
        sample({ kind: "claude-code", ref: "cl-ok", cwd: repo }),
        opts,
      ),
    ).toBe(true);
    expect(
      checkSavedSessionAvailable(
        sample({ kind: "claude-code", ref: "cl-deleted", cwd: repo }),
        opts,
      ),
    ).toBe(false);

    expect(
      checkSavedSessionAvailable(
        sample({ kind: "codex", ref: "cx-ok", cwd: repo }),
        opts,
      ),
    ).toBe(true);
    expect(
      checkSavedSessionAvailable(
        sample({ kind: "codex", ref: "cx-deleted", cwd: repo }),
        opts,
      ),
    ).toBe(false);

    expect(
      checkSavedSessionAvailable(
        sample({ kind: "pi", ref: "pi-ok", cwd: repo }),
        opts,
      ),
    ).toBe(true);
    expect(
      checkSavedSessionAvailable(
        sample({ kind: "pi", ref: "pi-deleted", cwd: repo }),
        opts,
      ),
    ).toBe(false);

    // Path traversal refs are always unavailable.
    expect(
      checkSavedSessionAvailable(
        sample({ kind: "claude-code", ref: "../cl-ok", cwd: repo }),
        opts,
      ),
    ).toBe(false);
  });

  it("matches pending launches strictly by kind/cwd/role and expires stale ones", () => {
    const launches = new PendingLaunches({ ttlMs: 10_000 });
    const repo = mkdtempSync(join(tmpdir(), "ob-launch-"));
    launches.add(
      {
        mode: "replace",
        kind: "claude-code",
        roleName: "Builder",
        cwd: repo,
        namespace: "ns",
        global: false,
        replacesRef: "old-1",
      },
      1_000,
    );
    // An unrelated explicitly named Claude session does not steal Builder's handover.
    expect(launches.claim("claude-code", repo, "OtherRole", 2_000)).toBe(
      undefined,
    );
    // Exact role match claims it once.
    expect(launches.claim("claude-code", repo, "builder", 2_000)).toMatchObject(
      {
        mode: "replace",
        roleName: "Builder",
        replacesRef: "old-1",
      },
    );
    expect(launches.claim("claude-code", repo, "builder", 2_000)).toBe(
      undefined,
    );

    // Codex has no --name flag, so a new thread in the same cwd claims FIFO.
    launches.add(
      {
        mode: "start",
        kind: "codex",
        roleName: "QA",
        cwd: repo,
        namespace: "ns",
        global: false,
      },
      1_000,
    );
    expect(launches.claim("codex", repo, "thread-uuid-1", 12_000)).toBe(
      undefined,
    ); // expired
    launches.add(
      {
        mode: "start",
        kind: "codex",
        roleName: "QA",
        cwd: repo,
        namespace: "ns",
        global: false,
      },
      20_000,
    );
    expect(
      launches.claim("codex", repo, "thread-uuid-1", 21_000),
    ).toMatchObject({
      mode: "start",
      roleName: "QA",
    });
  });
});

describe("daemon restore_state and launch handovers across restart (#3530)", () => {
  const sendHelloOk = (h: Awaited<ReturnType<typeof daemonHarness>>) =>
    h.toDaemon({
      id: "w",
      type: "hello_ok",
      machine_id: "1".repeat(16),
      machine_label: "MacBook Pro",
      server_version: "1",
      caps: [BUS_CAPS.ids, BUS_CAPS.mailbox, BUS_CAPS.nameChosen],
    });

  it.each(["opencode", "pi"] as const)(
    "keeps a %s start name on the wire and after daemon restart",
    async (kind) => {
      const dir = mkdtempSync(join(tmpdir(), "ob-start-name-"));
      const opts = {
        restoreFile: join(dir, RESTORE_SESSIONS_FILE),
        attest: () => ({ ok: true as const, cwd: dir, pid: 1234 }),
      };
      const h = await daemonHarness(opts);
      sendHelloOk(h);
      const roleName = "OA Docs";
      const hello = {
        kind,
        pid: 1234,
        cwd: dir,
        proposed_name: kind === "pi" ? roleName : "First message title",
        ...(kind === "pi"
          ? { name_chosen: true as const }
          : { attest: { proc_start: "t0" }, caps: ["rename", "mailbox"] }),
      };
      expect(
        await daemonRegisterLaunch({
          path: h.socketPath,
          mode: "start",
          kind,
          roleName,
          cwd: dir,
        }),
      ).toEqual({ ok: true });
      await h.adapter("ses_docs", hello);
      expect(await h.next("agent_up")).toMatchObject({
        proposed_name: roleName,
        name_chosen: true,
      });
      if (kind === "opencode") {
        // v1 pushes later automatic titles on the socket's rename route.
        await h.adapter("ses_docs", {
          ...hello,
          proposed_name: "Updated title",
        });
        expect(h.daemon.agents.byRef("ses_docs")?.proposedName).toBe(roleName);
      }
      await h.quiet();
      expect(readRestoreSessions(opts.restoreFile)).toContainEqual(
        expect.objectContaining({ name: roleName, nameChosen: true }),
      );
      await h.daemon.stop();
      const restarted = await daemonHarness(opts);
      sendHelloOk(restarted);
      await restarted.adapter("ses_docs", hello);
      expect(await restarted.next("agent_up")).toMatchObject({
        proposed_name: roleName,
        name_chosen: true,
      });
    },
  );

  it.each(["claude-code-ab12", "Product"])(
    "restarts with the hub's %s despite the unchanged Claude title (#3755)",
    async (expected) => {
      const dir = mkdtempSync(join(tmpdir(), "ob-role-restart-"));
      const restoreFile = join(dir, RESTORE_SESSIONS_FILE);
      const sessionsDir = join(dir, "sessions");
      mkdirSync(sessionsDir);
      writeFileSync(
        join(sessionsDir, "1001.json"),
        JSON.stringify({
          pid: 1001,
          sessionId: "cl-1",
          procStart: "t0",
          cwd: dir,
          name: "OA Product L",
          nameSource: "user",
          messagingSocketPath: "",
        }),
      );
      const opts = {
        restoreFile,
        claude: {
          sessionsDir,
          socketsDir: join(dir, "r"),
          isRunning: () => true,
          procStart: () => "t0",
        },
        attest: () => ({ ok: true as const, cwd: dir, pid: 1001 }),
      };
      const hello = {
        kind: "claude-code" as const,
        cwd: dir,
        pid: 1001,
        proposed_name: "OA Product L",
        name_chosen: true,
      } as const;
      const h = await daemonHarness(opts);
      sendHelloOk(h);
      await h.adapter("cl-1", hello);
      await h.next("agent_up");
      for (const bus_name of new Set(["claude-code-ab12", expected])) {
        h.toDaemon({
          id: bus_name,
          type: "renamed",
          agent_ref: "cl-1",
          bus_name,
        });
        await vi.waitFor(() =>
          expect(readRestoreSessions(restoreFile)[0]?.name).toBe(bus_name),
        );
      }
      h.daemon.syncNow();
      expect(h.daemon.agents.byRef("cl-1")?.nameChosen).toBe(
        expected === "Product",
      );
      await h.daemon.stop();
      const restarted = await daemonHarness(opts);
      sendHelloOk(restarted);
      await restarted.adapter("cl-1", hello);
      const announcement = await restarted.next("agent_up");
      expect(announcement.proposed_name).toBe(expected);
      expect(restarted.daemon.agents.byRef("cl-1")?.nameChosen === true).toBe(
        expected === "Product",
      );
    },
  );

  it("persists Claude Code, Codex, and Pi across daemon restart and reports running vs to-restore", async () => {
    const home = mkdtempSync(join(tmpdir(), "ob-home-restore-"));
    const restoreFile = join(home, RESTORE_SESSIONS_FILE);
    const repo = mkdtempSync(join(tmpdir(), "ob-repo-restore-"));
    const h1 = await daemonHarness({
      restoreFile,
      statusRosterMs: 50,
      attest: (hello) => ({ ok: true, cwd: repo, pid: hello.pid }),
    });
    sendHelloOk(h1);

    await h1.adapter("cl-1", {
      kind: "claude-code",
      cwd: repo,
      pid: 1001,
      proposed_name: "Builder",
      name_chosen: true,
    });
    await h1.adapter("cx-1", {
      kind: "codex",
      cwd: repo,
      pid: 1002,
      proposed_name: "Reviewer",
      name_chosen: true,
    });
    await h1.adapter("pi-1", {
      kind: "pi",
      cwd: repo,
      pid: 1003,
      proposed_name: "Docs",
      name_chosen: true,
    });

    await vi.waitFor(() =>
      expect(
        h1
          .of("agent_up")
          .map((f) => f.agent_ref)
          .sort(),
      ).toEqual(["cl-1", "cx-1", "pi-1"]),
    );
    for (const f of h1.of("agent_up")) {
      h1.toDaemon({
        id: f.id,
        type: "agent_ok",
        agent_ref: f.agent_ref,
        bus_name:
          f.agent_ref === "cl-1"
            ? "Builder"
            : f.agent_ref === "cx-1"
              ? "Reviewer"
              : "Docs",
      });
    }
    await vi.waitFor(async () => {
      const st = await daemonRestoreState({ path: h1.socketPath, cwd: repo });
      expect(st.running).toBe(3);
      expect(st.saved).toHaveLength(0);
    });

    await h1.daemon.stop();

    // Restart daemon on the same restoreFile: all 3 are now waiting to restore.
    const h2 = await daemonHarness({
      restoreFile,
      statusRosterMs: 50,
      attest: (hello) => ({ ok: true, cwd: repo, pid: hello.pid }),
    });
    sendHelloOk(h2);

    const before = await daemonRestoreState({ path: h2.socketPath, cwd: repo });
    expect(before.running).toBe(0);
    expect(before.saved.map((s) => `${s.name}:${s.kind}`).sort()).toEqual([
      "Builder:claude-code",
      "Docs:pi",
      "Reviewer:codex",
    ]);

    // Reopening the saved refs restores all three holding their roles (same ref + name_chosen).
    await h2.adapter("cl-1", {
      kind: "claude-code",
      cwd: repo,
      pid: 2001,
      proposed_name: "Builder",
    });
    await h2.adapter("cx-1", {
      kind: "codex",
      cwd: repo,
      pid: 2002,
    });
    await h2.adapter("pi-1", {
      kind: "pi",
      cwd: repo,
      pid: 2003,
      proposed_name: "pi",
    });

    await vi.waitFor(() =>
      expect(
        h2
          .of("agent_up")
          .map((f) => f.agent_ref)
          .sort(),
      ).toEqual(["cl-1", "cx-1", "pi-1"]),
    );
    const ups = new Map(h2.of("agent_up").map((f) => [f.agent_ref, f]));
    expect(ups.get("cl-1")).toMatchObject({
      proposed_name: "Builder",
      name_chosen: true,
    });
    expect(ups.get("cx-1")).toMatchObject({
      proposed_name: "Reviewer",
      name_chosen: true,
    });
    expect(ups.get("pi-1")).toMatchObject({
      proposed_name: "Docs",
      name_chosen: true,
    });

    const after = await daemonRestoreState({ path: h2.socketPath, cwd: repo });
    expect(after.running).toBe(3);
    expect(after.saved).toHaveLength(0);
  });

  it("hands over role via replaces on Start replacement and refuses duplicate names on start", async () => {
    const home = mkdtempSync(join(tmpdir(), "ob-home-replace-"));
    const restoreFile = join(home, RESTORE_SESSIONS_FILE);
    const repo = mkdtempSync(join(tmpdir(), "ob-repo-replace-"));
    const codexHome = mkdtempSync(join(tmpdir(), "ob-codex-home-"));

    // Seed an unavailable saved Codex session ("Reviewer") from before restart.
    writeRestoreSessions(restoreFile, [
      {
        ref: "old-codex-ref",
        kind: "codex",
        name: "Reviewer",
        cwd: repo,
        namespace: "ns",
        global: false,
        nameChosen: true,
        savedAt: Date.now(),
      },
    ]);

    const h = await daemonHarness({
      restoreFile,
      statusRosterMs: 50,
      codex: { home: codexHome },
      attest: (hello) => ({ ok: true, cwd: repo, pid: hello.pid }),
    });
    sendHelloOk(h);

    // Duplicate role check refuses a saved (away) role name case-insensitively.
    const dupSaved = await daemonRegisterLaunch({
      path: h.socketPath,
      mode: "start",
      kind: "pi",
      roleName: "reviewer",
      cwd: repo,
    });
    expect(dupSaved).toEqual({ ok: false, reason: "role_exists" });

    // Start replacement registers handover for old-codex-ref.
    const rep = await daemonRegisterLaunch({
      path: h.socketPath,
      mode: "replace",
      kind: "codex",
      roleName: "Reviewer",
      cwd: repo,
      replacesRef: "old-codex-ref",
    });
    expect(rep).toEqual({ ok: true });

    // New Codex session connects with a fresh ref and takes over old-codex-ref without a move card.
    await h.adapter("new-codex-ref", {
      kind: "codex",
      cwd: repo,
      pid: 3001,
    });

    await vi.waitFor(() =>
      expect(
        h.of("agent_up").some((u) => u.agent_ref === "new-codex-ref"),
      ).toBe(true),
    );
    const up = h.of("agent_up").find((u) => u.agent_ref === "new-codex-ref");
    expect(up).toMatchObject({
      agent_ref: "new-codex-ref",
      kind: "codex",
      proposed_name: "Reviewer",
      name_chosen: true,
      replaces: "old-codex-ref",
    });

    // Old ref is gone from saved restore list; live Reviewer blocks duplicate start.
    const dupLive = await daemonRegisterLaunch({
      path: h.socketPath,
      mode: "start",
      kind: "claude-code",
      roleName: "Reviewer",
      cwd: repo,
    });
    expect(dupLive).toEqual({ ok: false, reason: "role_exists" });

    // Adding a fourth (distinct) role succeeds and sets proposed_name + name_chosen.
    const start4 = await daemonRegisterLaunch({
      path: h.socketPath,
      mode: "start",
      kind: "codex",
      roleName: "QA",
      cwd: repo,
    });
    expect(start4).toEqual({ ok: true });
    await h.adapter("codex-qa-ref", {
      kind: "codex",
      cwd: repo,
      pid: 3002,
    });
    await vi.waitFor(() =>
      expect(h.of("agent_up").some((u) => u.agent_ref === "codex-qa-ref")).toBe(
        true,
      ),
    );
    const upQa = h.of("agent_up").find((u) => u.agent_ref === "codex-qa-ref");
    expect(upQa).toMatchObject({
      agent_ref: "codex-qa-ref",
      kind: "codex",
      proposed_name: "QA",
      name_chosen: true,
    });
    expect(upQa?.replaces).toBeUndefined();

    // Codex writing an auto-title to session_index.jsonl must NOT overwrite QA.
    writeFileSync(
      join(codexHome, "session_index.jsonl"),
      `${JSON.stringify({ id: "codex-qa-ref", thread_name: "Auto title from first turn" })}\n`,
    );
    h.daemon.syncNow();
    expect(h.daemon.agents.byRef("codex-qa-ref")?.proposedName).toBe("QA");
    expect(h.of("rename")).toHaveLength(0);
  });

  it("applies Start replacement handover via syncClaude and refuses remote hub roster duplicates", async () => {
    const home = mkdtempSync(join(tmpdir(), "ob-home-synccl-"));
    const restoreFile = join(home, RESTORE_SESSIONS_FILE);
    const sessionsDir = mkdtempSync(join(tmpdir(), "ob-cl-sess-"));
    const repo = mkdtempSync(join(tmpdir(), "ob-repo-synccl-"));

    writeRestoreSessions(restoreFile, [
      {
        ref: "old-claude-ref",
        kind: "claude-code",
        name: "Builder",
        cwd: repo,
        namespace: "ns",
        global: false,
        nameChosen: true,
        savedAt: Date.now(),
      },
    ]);

    const h = await daemonHarness({
      restoreFile,
      claude: {
        sessionsDir,
        socketsDir: join(sessionsDir, "r"),
        syncMs: 20,
        procStart: () => "t0",
        isRunning: () => true,
      },
    });
    sendHelloOk(h);

    // Answer hub `list` frames with a remote agent "RemoteRole" on another machine.
    h.wss.on("connection", () => {});
    const origSock = h.hubSock();
    origSock?.on("message", (d) => {
      const f = JSON.parse(String(d)) as { type?: string; id?: string };
      if (f.type === "list" && f.id) {
        h.toDaemon({
          id: f.id,
          type: "roster",
          agents: [
            {
              bus_name: "RemoteRole",
              kind: "pi",
              namespace: "ns",
              global: false,
              state: "live",
              machine_label: "other-mac",
            },
          ],
        });
      }
    });

    expect(
      await daemonRegisterLaunch({
        path: h.socketPath,
        mode: "replace",
        kind: "claude-code",
        roleName: "Builder",
        cwd: repo,
        replacesRef: "old-claude-ref",
      }),
    ).toEqual({ ok: true });

    // New Claude session file appears (even with fallback name before rename settles).
    writeFileSync(
      join(sessionsDir, "4242.json"),
      JSON.stringify({
        pid: 4242,
        sessionId: "new-claude-ref",
        procStart: "t0",
        name: "claude-4242",
        messagingSocketPath: "",
        cwd: repo,
      }),
    );
    h.daemon.syncNow();

    await vi.waitFor(() =>
      expect(
        h.of("agent_up").some((u) => u.agent_ref === "new-claude-ref"),
      ).toBe(true),
    );
    expect(
      h.of("agent_up").find((u) => u.agent_ref === "new-claude-ref"),
    ).toMatchObject({
      agent_ref: "new-claude-ref",
      kind: "claude-code",
      proposed_name: "Builder",
      name_chosen: true,
      replaces: "old-claude-ref",
    });

    // Subsequent sync tick with the fallback session name must NOT downgrade nameChosen.
    h.daemon.syncNow();
    expect(h.daemon.agents.byRef("new-claude-ref")?.nameChosen).toBe(true);

    // Role on another machine (via hub roster) is refused on `oa-bus start`.
    expect(
      await daemonRegisterLaunch({
        path: h.socketPath,
        mode: "start",
        kind: "pi",
        roleName: "remoterole",
        cwd: repo,
      }),
    ).toEqual({ ok: false, reason: "role_exists" });
  });
});
