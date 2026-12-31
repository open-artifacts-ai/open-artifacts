import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { NO_INSTANCE, saveInstance, writeFolders } from "@oa/bus-daemon";
import {
  BRIEF_RULES,
  BRIEF_RULES_MAX_BYTES,
  MEMORY_REMINDER,
  MEMORY_RULES,
} from "@oa/bus-protocol";
import { expect, it } from "vitest";
import { agyHello } from "../src/commands/agy-hello.ts";
import { doctor } from "../src/commands/doctor.ts";
import { rules } from "../src/commands/rules.ts";
import { paths } from "../src/steps/adapters.ts";
import { memoryHarnesses, sessionRules } from "../src/steps/memory.ts";
import { fakeCtx, HUB, LABEL, status, TOKEN } from "./fake.ts";

const secret = "DO_NOT_PRINT_5165";
function write(file: string, data: unknown) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, typeof data === "string" ? data : JSON.stringify(data), {
    mode: 0o600,
  });
}
function fixture() {
  const ctx = fakeCtx({
    fetch: async () => Response.json({ ok: true, memory: true }),
    status: async () => status(),
    which: (name) => name === "pi",
  });
  write(join(ctx.home, "machine.json"), {
    hub: HUB,
    label: LABEL,
    machine_id: "m",
    machine_token: TOKEN,
  });
  ctx.env.CODEX_HOME = join(ctx.userHome, "custom codex");
  ctx.env.CLAUDE_CONFIG_DIR = join(ctx.userHome, "custom claude");
  ctx.env.XDG_CONFIG_HOME = join(ctx.userHome, "xdg");
  ctx.env.PI_CODING_AGENT_DIR = "~/custom-pi";
  const p = paths({ home: ctx.userHome, env: ctx.env, busHome: ctx.home });
  return { ctx, p };
}
const url = `${HUB}/memory/mcp`;
const pages = { url: `${HUB}/mcp` };
const memory = { url, headers: { Authorization: `Bearer ${secret}` } };
const codex = (extra: string) => `[mcp_servers.pages]
url="${pages.url}"
[mcp_servers.memory]
${extra}
[mcp_servers.memory.http_headers]
Authorization="Bearer ${secret}"`;

it("reports live Memory coverage for all five formats without printing config values", async () => {
  const { ctx, p } = fixture();
  write(p.claude, { mcpServers: { pages, memory } });
  write(p.codex, codex(`url="${url}"`));
  write(p.agyMcp, {
    mcpServers: { pages: { serverUrl: pages.url }, memory: { serverUrl: url } },
  });
  write(
    p.opencodeConfigs[1] as string,
    `// jsonc\n${JSON.stringify({ mcp: { servers: { pages, memory } } })}`,
  );
  write(p.piMcp, {
    mcpServers: {
      pages,
      memory: { command: "oa-bus", args: ["mcp-memory", "--instance", HUB] },
    },
  });
  await doctor(ctx);
  const out = ctx.all().join("\n");
  for (const h of memoryHarnesses) {
    expect(out).toContain(`${h}: /mcp wired, memory wired.`);
    expect(sessionRules(ctx, h, BRIEF_RULES)).toBe(MEMORY_RULES);
  }
  expect(out).not.toContain(secret);
  expect(out).not.toContain(TOKEN);
});

it("warns for wrong hosts, disabled servers, missing files and malformed configs with redacted commands", async () => {
  const { ctx, p } = fixture();
  write(p.claude, {
    mcpServers: {
      pages: { url: `${HUB}.evil/mcp?token=${secret}` },
      memory: { url: `${HUB}.evil/memory/mcp?token=${secret}` },
    },
  });
  write(
    p.codex,
    `[mcp_servers.pages]
url="${pages.url}"
enabled=false
[mcp_servers.memory]
url="${url}"
enabled=false
[mcp_servers.memory.http_headers]
Authorization="Bearer ${secret}"`,
  );
  write(p.agyMcp, {
    mcpServers: {
      pages: { serverUrl: pages.url, disabled: true },
      memory: { serverUrl: url, disabled: true },
    },
  });
  write(p.opencodeConfigs[0] as string, `{"mcp":{${secret}`);
  await doctor(ctx);
  const out = ctx.all().join("\n");
  for (const h of ["claude", "codex", "antigravity"])
    expect(out).toContain(`${h}: /mcp missing, memory missing.`);
  expect(out).toContain("pi: missing config.");
  expect(out).toContain("opencode: unreadable config.");
  for (const cmd of [
    "claude mcp add --transport http -s user open-artifacts",
    "codex mcp add open-artifacts --url",
    "agy mcp add --type http open-artifacts",
    "opencode mcp add --global open-artifacts --url",
    "pi mcp add open-artifacts --url",
  ])
    expect(out).toContain(`${cmd} ${pages.url}`);
  expect(out).not.toContain("open-artifacts-memory");
  expect(out).not.toContain(secret);
  expect(out).not.toContain(TOKEN);
});

it.each(["enabled", "disabled", "missing", "other host", "opted out"])(
  "Codex SessionStart with Memory %s",
  async (mode) => {
    const { ctx, p } = fixture();
    if (mode !== "missing")
      write(
        p.codex,
        `[mcp_servers.memory]
url="${mode === "other host" ? "https://elsewhere.test/memory/mcp" : url}"
enabled=${mode !== "disabled"}
[mcp_servers.memory.http_headers]
Authorization="Bearer ${secret}"`,
      );
    await rules({ sub: "codex-hook" }, ctx, {
      stdin: async () => "",
      habits: async () => (mode === "opted out" ? null : BRIEF_RULES),
    });
    if (mode === "opted out") {
      expect(ctx.raw()).toBe("");
      return;
    }
    const text = JSON.parse(ctx.raw()).hookSpecificOutput.additionalContext;
    expect(text).toBe(mode === "enabled" ? MEMORY_RULES : BRIEF_RULES);
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(BRIEF_RULES_MAX_BYTES);
    expect(text).not.toContain(secret);
    if (mode === "enabled") {
      expect(text.match(/load_memory/g)).toHaveLength(1);
      expect(text).toContain(
        "memory_search by meaning before asking about past decisions or conventions",
      );
      expect(MEMORY_REMINDER.split("\n")).toHaveLength(1);
      expect(MEMORY_REMINDER.length).toBeLessThan(140);
    }
  },
);

it.each(["SessionStart", "BeforeModel"])(
  "Antigravity fallback at %s",
  async (hookEventName) => {
    const { ctx, p } = fixture();
    write(p.agyMcp, { mcpServers: { memory: { serverUrl: url } } });
    await agyHello(ctx, {
      stdin: async () => JSON.stringify({ hookEventName }),
      proc: () => null,
    });
    expect(ctx.raw().includes("load_memory")).toBe(
      hookEventName === "SessionStart",
    );
  },
);

it("defaults unmapped folders to main, respects --none opt-out, and uses the mapped instance", async () => {
  const { ctx, p } = fixture();
  const work = "https://work.example.com";
  saveInstance(
    {
      name: "work",
      hub: work,
      machine_id: "",
      label: "l",
      machine_token: TOKEN,
    },
    ctx.home,
  );
  write(p.claude, { mcpServers: { memory } });
  // Unmapped folder defaults to main (#5288), so main's memory endpoint applies.
  expect(sessionRules(ctx, "claude", BRIEF_RULES)).toBe(MEMORY_RULES);
  // Opting out with --none keeps it unmapped so no instance's memory applies.
  writeFolders({ map: { [ctx.cwd]: NO_INSTANCE }, no: {}, seen: {} }, ctx.home);
  expect(sessionRules(ctx, "claude", BRIEF_RULES)).toBe(BRIEF_RULES);
  writeFolders({ map: { [ctx.cwd]: "work" }, no: {}, seen: {} }, ctx.home);
  expect(sessionRules(ctx, "claude", BRIEF_RULES)).toBe(BRIEF_RULES);
  write(p.claude, { mcpServers: { memory: { url: `${work}/memory/mcp` } } });
  expect(sessionRules(ctx, "claude", BRIEF_RULES)).toBe(MEMORY_RULES);
  write(p.codex, codex(`url="${work}/memory/mcp"`));
  await rules(
    { sub: "codex-hook" },
    { ...ctx, cwd: ctx.userHome },
    {
      stdin: async () => JSON.stringify({ cwd: ctx.cwd }),
      habits: async () => BRIEF_RULES,
    },
  );
  expect(ctx.raw()).toContain("load_memory");
  await doctor(ctx);
  expect(ctx.raw()).toContain("claude: /mcp missing, memory wired.");
  expect(ctx.raw()).toContain("open-artifacts https://work.example.com/mcp");
});

it("treats the active /mcp Pages proxy as full Private Memory coverage without suggesting open-artifacts-memory (#6135)", async () => {
  const { ctx, p } = fixture();
  write(p.opencodeConfigs[0] as string, {
    mcp: {
      pages: {
        type: "local",
        command: ["oa-bus", "mcp-artifacts", "--instance", HUB],
      },
    },
  });
  await doctor(ctx);
  expect(ctx.raw()).toContain("opencode: /mcp wired, memory wired.");
  expect(ctx.raw()).not.toContain("open-artifacts-memory");
});
