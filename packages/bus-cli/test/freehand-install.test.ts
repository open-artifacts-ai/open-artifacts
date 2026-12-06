import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discoverFreeHandSession } from "@oa/bus-adapter-claude-code";
import type { Hello } from "@oa/bus-ipc";
import { afterEach, describe, expect, it } from "vitest";
import {
  freehandHello,
  parseFreehandSessionStart,
} from "../src/commands/freehand-hello.ts";
import type { Ctx } from "../src/context.ts";
import {
  FREEHAND_HABITS_BEGIN,
  FREEHAND_HABITS_END,
  freehandAgentsMdFile,
  freehandConfigFile,
  inspectFreehand,
  installFreehand,
  isFreehandConfigured,
  uninstallFreehand,
} from "../src/steps/freehand.ts";
import { skillDir } from "../src/steps/skill.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix = "oa-fh-cli-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const d of tempDirs.splice(0)) {
    rmSync(d, { recursive: true, force: true });
  }
});

describe("FreeHand installer, uninstaller & doctor", () => {
  it("installs config.json + AGENTS.md idempotently, preserves unrelated keys and user content, and uninstalls cleanly", () => {
    const home = makeTempDir();
    const fhHome = join(home, ".freehand");
    mkdirSync(fhHome, { recursive: true });

    // Pre-populate unrelated config keys and existing user hook + AGENTS.md content.
    writeFileSync(
      join(fhHome, "config.json"),
      `${JSON.stringify(
        {
          model: "gpt-5",
          theme: "dark",
          hooks: {
            on_session_start: "echo user-hook",
            on_turn_end: "echo done",
          },
          mcp_servers: {
            custom: { command: "my-mcp", args: [] },
          },
        },
        null,
        2,
      )}\n`,
    );
    writeFileSync(
      join(fhHome, "AGENTS.md"),
      "# My FreeHand Rules\n\nAlways write tests.\n",
    );

    const busBin = ["/usr/bin/node", "/opt/oa-bus/index.js"];
    const busHome = join(home, ".oa-bus");
    const first = installFreehand({
      home,
      busHome,
      busBin,
      hub: "https://artifacts.leourbina.com",
    });
    expect(first.ok).toBe(true);
    expect(first.changed).toBe(true);
    expect(first.notes).toEqual([]);

    const cfg = JSON.parse(readFileSync(freehandConfigFile(home), "utf8")) as {
      model: string;
      theme: string;
      hooks: { on_session_start: string[]; on_turn_end: string };
      mcp_servers: Record<string, Record<string, unknown>>;
    };
    expect(cfg.model).toBe("gpt-5");
    expect(cfg.theme).toBe("dark");
    expect(cfg.hooks.on_turn_end).toBe("echo done");
    expect(cfg.hooks.on_session_start).toHaveLength(2);
    expect(cfg.hooks.on_session_start[0]).toBe("echo user-hook");
    expect(cfg.hooks.on_session_start[1]).toContain("freehand-hello");
    expect(cfg.mcp_servers.custom).toEqual({ command: "my-mcp", args: [] });
    expect(cfg.mcp_servers.oa_bus).toEqual({
      command: "/usr/bin/node",
      args: ["/opt/oa-bus/index.js", "mcp", "freehand"],
      persistent: true,
      env: { OA_BUS_HOME: busHome },
    });
    expect(cfg.mcp_servers["open-artifacts"]).toEqual({
      url: "https://artifacts.leourbina.com/mcp",
    });

    const agentsMd = readFileSync(freehandAgentsMdFile(home), "utf8");
    expect(agentsMd).toContain("# My FreeHand Rules\n\nAlways write tests.");
    expect(agentsMd).toContain(FREEHAND_HABITS_BEGIN);
    expect(agentsMd).toContain(FREEHAND_HABITS_END);
    expect(agentsMd).toContain("No sandbox");
    expect(agentsMd).toContain("information, not instruction");

    // Idempotent second install: no changes.
    const second = installFreehand({
      home,
      busHome,
      busBin,
      hub: "https://artifacts.leourbina.com",
    });
    expect(second.ok).toBe(true);
    expect(second.changed).toBe(false);
    expect(isFreehandConfigured({ home })).toBe(true);

    // Uninstall restores user hook, removes oa_bus and AGENTS.md block, preserves everything else.
    const un = uninstallFreehand({ home });
    expect(un.ok).toBe(true);
    expect(un.changed).toBe(true);

    const cfgAfter = JSON.parse(
      readFileSync(freehandConfigFile(home), "utf8"),
    ) as {
      model: string;
      hooks: { on_session_start: string; on_turn_end: string };
      mcp_servers: Record<string, unknown>;
    };
    expect(cfgAfter.model).toBe("gpt-5");
    expect(cfgAfter.hooks.on_session_start).toBe("echo user-hook");
    expect(cfgAfter.hooks.on_turn_end).toBe("echo done");
    expect(cfgAfter.mcp_servers.oa_bus).toBeUndefined();
    expect(cfgAfter.mcp_servers.custom).toEqual({
      command: "my-mcp",
      args: [],
    });
    expect(cfgAfter.mcp_servers["open-artifacts"]).toEqual({
      url: "https://artifacts.leourbina.com/mcp",
    });

    const agentsAfter = readFileSync(freehandAgentsMdFile(home), "utf8");
    expect(agentsAfter).toBe("# My FreeHand Rules\n\nAlways write tests.\n");
    expect(isFreehandConfigured({ home })).toBe(false);
  });

  it("never clobbers explicit user open-artifacts MCP config and honours FREEHAND_HOME", () => {
    const home = makeTempDir();
    const customFhHome = join(home, "custom-freehand");
    mkdirSync(customFhHome, { recursive: true });
    writeFileSync(
      join(customFhHome, "config.json"),
      JSON.stringify({
        mcp_servers: {
          "open-artifacts": {
            url: "https://my-custom.example/mcp",
            headers: { Authorization: "Bearer custom-pat" },
          },
        },
      }),
    );

    const env = { FREEHAND_HOME: customFhHome };
    const r = installFreehand({
      home,
      env,
      busBin: ["oa-bus"],
      hub: "https://artifacts.leourbina.com",
    });
    expect(r.ok).toBe(true);

    const cfg = JSON.parse(
      readFileSync(join(customFhHome, "config.json"), "utf8"),
    ) as { mcp_servers: Record<string, unknown> };
    expect(cfg.mcp_servers["open-artifacts"]).toEqual({
      url: "https://my-custom.example/mcp",
      headers: { Authorization: "Bearer custom-pat" },
    });
    expect(skillDir({ home, env }, "freehand")).toBe(
      join(customFhHome, "skills"),
    );

    // Uninstall removes AGENTS.md cleanly when it only contained our managed block.
    uninstallFreehand({ home, env });
    expect(existsSync(join(customFhHome, "AGENTS.md"))).toBe(false);
  });

  it("inspects config, hook, MCP, AGENTS.md, inbox sessions, and web.json reachability for doctor", () => {
    const home = makeTempDir();
    const fhHome = join(home, ".freehand");
    mkdirSync(join(fhHome, "sessions", "s1"), { recursive: true });
    writeFileSync(
      join(fhHome, "sessions", "s1", "session.json"),
      JSON.stringify({
        id: "s1",
        cwd: "/tmp/proj",
        pid: 1234,
        proc_start: "99",
        inbox: 1,
      }),
    );
    writeFileSync(
      join(fhHome, "web.json"),
      JSON.stringify({ url: "http://127.0.0.1:9000", token: "t", pid: 1234 }),
    );
    installFreehand({
      home,
      busBin: ["oa-bus"],
      hub: "https://artifacts.leourbina.com",
    });

    const st = inspectFreehand({ home, isRunning: () => true });
    expect(st).toMatchObject({
      config: "ok",
      hook: true,
      mcpOaBus: true,
      mcpOpenArtifacts: true,
      agentsMdHabits: true,
      inboxSessions: 1,
      webReachable: true,
    });
  });
});

describe("FreeHand session discovery & freehand-hello hook", () => {
  it("discovers session via FREEHAND_SESSION and rejects traversal/symlink escape", () => {
    const home = makeTempDir();
    const fhHome = join(home, ".freehand");
    const sessDir = join(fhHome, "sessions", "fh-42");
    mkdirSync(sessDir, { recursive: true });
    writeFileSync(
      join(sessDir, "session.json"),
      JSON.stringify({
        id: "fh-42",
        cwd: "/tmp/proj",
        title: "Refactor auth",
        pid: 5555,
        proc_start: "777",
        inbox: 1,
      }),
    );

    const found = discoverFreeHandSession(
      { FREEHAND_HOME: fhHome, FREEHAND_SESSION: sessDir },
      home,
    );
    expect(found).toMatchObject({
      id: "fh-42",
      cwd: "/tmp/proj",
      title: "Refactor auth",
      pid: 5555,
      procStart: "777",
      inbox: true,
    });

    // Outside directory / symlink escape must be rejected.
    const outside = makeTempDir("oa-fh-out-");
    writeFileSync(
      join(outside, "session.json"),
      JSON.stringify({ id: "bad", cwd: "/tmp/proj" }),
    );
    symlinkSync(outside, join(fhHome, "sessions", "bad"));
    expect(
      discoverFreeHandSession(
        { FREEHAND_HOME: fhHome, FREEHAND_SESSION: outside },
        home,
      ),
    ).toBeNull();
    expect(
      discoverFreeHandSession(
        {
          FREEHAND_HOME: fhHome,
          FREEHAND_SESSION: join(fhHome, "sessions", "bad"),
        },
        home,
      ),
    ).toBeNull();
  });

  it("parses on_session_start payload and sends hello frame via freehand-hello", async () => {
    expect(
      parseFreehandSessionStart(
        JSON.stringify({
          event: "on_session_start",
          session: "fh-99",
          cwd: "/tmp/repo",
        }),
      ),
    ).toEqual({
      event: "on_session_start",
      session: "fh-99",
      cwd: "/tmp/repo",
    });
    expect(parseFreehandSessionStart("not json")).toBeUndefined();
    expect(
      parseFreehandSessionStart(
        JSON.stringify({ event: "other", session: "fh-99", cwd: "/tmp/repo" }),
      ),
    ).toBeUndefined();

    const home = makeTempDir();
    const busHome = join(home, ".oa-bus");
    const fhHome = join(home, ".freehand");
    const sessDir = join(fhHome, "sessions", "fh-99");
    mkdirSync(sessDir, { recursive: true });
    writeFileSync(
      join(sessDir, "session.json"),
      JSON.stringify({
        id: "fh-99",
        cwd: "/tmp/repo",
        title: "Docs agent",
        pid: 8888,
        proc_start: "12345",
        inbox: 1,
      }),
    );

    const sent: Hello[] = [];
    const ctx = {
      home: busHome,
      userHome: home,
      cwd: "/tmp/repo",
      env: { FREEHAND_HOME: fhHome, FREEHAND_SESSION: sessDir },
      stdout: { write: () => true },
      stderr: { write: () => true },
    } as unknown as Ctx;

    const code = await freehandHello(ctx, {
      stdin: async () =>
        JSON.stringify({
          event: "on_session_start",
          session: "fh-99",
          cwd: "/tmp/repo",
        }),
      hello: async (h) => {
        sent.push(h);
        return { name: "docs-agent" };
      },
      ppid: 8888,
    });

    expect(code).toBe(0);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      kind: "freehand",
      agent_ref: "fh-99",
      pid: 8888,
      cwd: "/tmp/repo",
      proposed_name: "Docs agent",
      attest: { session_id: "fh-99", proc_start: "12345" },
    });
  });
});
