import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { doctor } from "../src/commands/doctor.ts";
import { installSteps } from "../src/commands/install.ts";
import {
  parseClaudeWaitingHook,
  waitingHook,
} from "../src/commands/waiting-hook.ts";
import {
  claudeWaitingHookCoverage,
  installClaudeWaitingHooks,
  uninstallClaudeWaitingHooks,
} from "../src/steps/claude-hooks.ts";
import { fakeCtx } from "./fake.ts";

function fixture() {
  const ctx = fakeCtx({ which: (name) => name === "claude" });
  const dir = join(ctx.userHome, "private-5152");
  mkdirSync(dir, { recursive: true });
  ctx.env.CLAUDE_CONFIG_DIR = dir;
  const opts = {
    home: ctx.userHome,
    busHome: ctx.home,
    env: ctx.env,
    busBin: ["oa-bus"],
  };
  const file = join(dir, "settings.json");
  const read = () => readFileSync(file, "utf8");
  const write = (value: unknown) => writeFileSync(file, JSON.stringify(value));
  return {
    ctx,
    file,
    opts,
    read,
    write,
    coverage: () => claudeWaitingHookCoverage(opts),
  };
}

it("checks exactly six owned registrations in the custom directory and leaves the project Stop command alone", async () => {
  const { ctx, opts, read, write, coverage } = fixture();
  expect(coverage()).toBe("incomplete");
  const foreign = {
    hooks: [{ type: "command", command: ".claude/hooks/on-stop.sh" }],
  };
  const initial = { hooks: { Stop: [foreign, { hooks: [] }] } };
  write(initial);
  expect(coverage()).toBe("incomplete");
  installClaudeWaitingHooks(opts);
  const good = read();
  const { hooks } = JSON.parse(good);
  expect(Object.keys(hooks).sort()).toEqual([
    "Notification",
    "PermissionRequest",
    "PostToolUse",
    "PostToolUseFailure",
    "Stop",
    "UserPromptSubmit",
  ]);
  expect(coverage()).toBe("registered");
  await doctor(ctx);
  expect(ctx.all().join("\n")).toContain("permission-wait hooks: registered.");
  expect(read()).toBe(good);
  for (const change of [
    { Stop: [foreign] },
    { Stop: [...hooks.Stop, hooks.Stop.at(-1)] },
    { Notification: [{ ...hooks.Notification[0], matcher: "idle_prompt" }] },
    { PermissionRequest: [{ ...hooks.PermissionRequest[0], disabled: true }] },
    {
      Stop: [
        {
          hooks: [
            { type: "command", command: "oa-bus waiting-hook", enabled: false },
          ],
        },
      ],
    },
    {
      Stop: [
        {
          hooks: [{ type: "command", command: "foreign oa-bus waiting-hook" }],
        },
      ],
    },
  ]) {
    write({ hooks: { ...hooks, ...change } });
    expect(coverage()).toBe("incomplete");
  }
  write({ hooks: { ...hooks, Stop: [...hooks.Stop, hooks.Stop.at(-1)] } });
  installClaudeWaitingHooks(opts);
  expect(read()).toBe(good);
  uninstallClaudeWaitingHooks(opts);
  expect(JSON.parse(read())).toEqual(initial);
});

it.each(["disableAllHooks", "allowManagedHooksOnly"])(
  "respects %s without rewriting settings",
  (key) => {
    const { opts, read, write, coverage } = fixture();
    installClaudeWaitingHooks(opts);
    write({ ...JSON.parse(read()), [key]: true });
    const before = read();
    expect(coverage()).toBe("incomplete");
    expect(installClaudeWaitingHooks(opts).skipped).toBe(true);
    expect(read()).toBe(before);
  },
);

it.each(["invalid", "link", "partial", "nested"])(
  "warns safely on %s settings and doctor stays read-only",
  async (kind) => {
    const { ctx, opts, file, read, write, coverage } = fixture();
    const bad = kind === "nested" ? [{ hooks: [null] }] : "SECRET5152";
    if (kind === "invalid") writeFileSync(file, '{"SECRET5152":');
    else if (kind === "link") {
      writeFileSync(`${file}.real`, '{"private":"SECRET5152"}');
      symlinkSync(`${file}.real`, file);
    } else write({ hooks: { Stop: bad } });
    const before = read();
    const step = installSteps({}).find((s) => s.name === "harnesses");
    expect(await step?.apply(ctx)).toBe(true);
    const after = read();
    if (kind === "partial" || kind === "nested") {
      expect(JSON.parse(after).hooks.Stop).toEqual(bad);
      expect(Object.keys(JSON.parse(after).hooks)).toHaveLength(6);
    } else expect(after).toBe(before);
    const state = kind === "invalid" ? "unknown" : "unsupported";
    expect(coverage()).toBe(state);
    await doctor(ctx);
    expect(read()).toBe(after);
    const lines = ctx
      .all()
      .join("\n")
      .split("\n")
      .filter((l) => l.includes("permission-wait hooks"))
      .join("\n");
    expect(lines).toContain("hooks skipped or incomplete.");
    expect(lines).toContain(`hooks: ${state}.`);
    expect(lines).not.toMatch(/SECRET5152|private-5152|waiting-hook/);
    uninstallClaudeWaitingHooks(opts);
    if (kind === "partial" || kind === "nested")
      expect(JSON.parse(read())).toEqual(JSON.parse(before));
  },
);

it.each(["PermissionDenied", "StopFailure"])(
  "ignores %s even with permission prompt fields",
  async (event) => {
    const ctx = fakeCtx();
    const send = vi.fn();
    const text = JSON.stringify({
      session_id: "sess-123",
      hook_event_name: event,
      notification_type: "permission_prompt",
      permission_mode: "auto",
      tool_name: "Bash",
      tool_input: { command: "secret" },
      reason: "secret",
    });
    expect(parseClaudeWaitingHook(text)).toBeUndefined();
    expect(await waitingHook(ctx, { stdin: async () => text, send })).toBe(0);
    expect(send).not.toHaveBeenCalled();
    expect(ctx.all()).toEqual([]);
  },
);

it("exits silently with no daemon socket", async () => {
  const ctx = fakeCtx();
  expect(
    await waitingHook(ctx, {
      stdin: async () =>
        JSON.stringify({
          session_id: "sess-123",
          hook_event_name: "PermissionRequest",
          tool_name: "Edit",
        }),
    }),
  ).toBe(0);
  expect(ctx.all()).toEqual([]);
});
