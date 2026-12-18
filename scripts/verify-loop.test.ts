import { execFileSync, spawn } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

const hook = ".claude/hooks/on-stop.sh";
const skill = ".claude/skills/verify/SKILL.md";
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8" });

it("points both agent entry points to the shared verification guide", () => {
  const guide = readFileSync("docs/verify.md", "utf8");
  expect(guide).toContain("scripts/check.sh");
  expect(guide).toContain("HOSTED=1");
  expect(readFileSync("AGENTS.md", "utf8")).toContain("](docs/verify.md)");
  expect(readFileSync(skill, "utf8")).toContain("](../../../docs/verify.md)");
});

it("only exposes the project settings, Stop hook and verify skill", () => {
  const ignored = [
    ".claude/settings.local.json",
    ".claude/worktrees/foo",
    ".claude/hooks/other.sh",
    ".claude/skills/other/SKILL.md",
    ".claude/skills/verify/extra.md",
  ];
  expect(
    git(
      ".",
      "-c",
      "core.excludesFile=/dev/null",
      "check-ignore",
      "--no-index",
      hook,
      skill,
      ".claude/settings.json",
      ...ignored,
    )
      .trim()
      .split("\n"),
  ).toEqual(ignored);
});

// Root Vitest setup owns and removes the entire temporary directory.
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "verify-"));
  const cwd = join(root, "repo");
  const state = join(root, "state");
  const calls = join(root, "calls");
  git(root, "init", "-q", cwd);
  mkdirSync(join(cwd, ".claude/hooks"), { recursive: true });
  copyFileSync(hook, join(cwd, hook));
  mkdirSync(join(cwd, "scripts"));
  writeFileSync(
    join(cwd, "scripts/check.sh"),
    `#!/usr/bin/env bash
echo called >> "$CALLS"
echo 'Authorization: Bearer secret-value TOKEN=secret-value ghp_secret-value' >&2
exit "$RESULT"
`,
    { mode: 0o755 },
  );
  git(cwd, "add", ".");
  git(
    cwd,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-qm",
    "fixture",
  );
  function run({
    dir = cwd,
    session = "one",
    remote = "true",
    active = false,
    result = 1,
    input = JSON.stringify({ session_id: session, stop_hook_active: active }),
  } = {}) {
    return new Promise<{ code: number | null; out: string; err: string }>(
      (resolve, reject) => {
        const child = spawn(join(dir, hook), [], {
          cwd: dir,
          env: {
            ...process.env,
            CLAUDE_CODE_REMOTE: remote,
            XDG_STATE_HOME: state,
            CALLS: calls,
            RESULT: String(result),
          },
        });
        let out = "",
          err = "";
        child.stdout.on("data", (chunk) => {
          out += chunk;
        });
        child.stderr.on("data", (chunk) => {
          err += chunk;
        });
        child.on("error", reject);
        child.on("close", (code) => resolve({ code, out, err }));
        child.stdin.on("error", () => {}); // Local guard may close stdin before the write.
        child.stdin.end(input);
      },
    );
  }
  return {
    cwd,
    root,
    state,
    calls,
    run,
    edit: (value = "dirty", dir = cwd) =>
      writeFileSync(join(dir, "new file"), value),
  };
}

const quiet = { code: 0, out: "", err: "" };
it("skips clean trees, local sessions, malformed input and reentry", async () => {
  const { run, edit, calls } = fixture();
  expect(await run()).toEqual(quiet);
  edit();
  expect(await run({ remote: "false" })).toEqual(quiet);
  expect(await run({ input: "{" })).toEqual(quiet);
  expect(await run({ active: true })).toEqual(quiet);
  expect(await run({ result: 0 })).toEqual(quiet);
  expect(readFileSync(calls, "utf8")).toBe("called\n");
});

it("redacts diagnostics, resets on success and caps unchanged failures", async () => {
  const { run, edit, calls, state } = fixture();
  edit();
  const failure = await run();
  expect(failure.code).toBe(2);
  expect(failure.out.trim()).toBeTruthy();
  expect(failure.err).toMatch(/failed.*1\/3/);
  expect(failure.err.length).toBeLessThan(200);
  expect(failure.err + failure.out).not.toContain("secret-value");
  expect(statSync(join(state, "oa-verify")).mode & 0o777).toBe(0o700);
  expect(await run({ result: 0 })).toEqual(quiet);
  expect((await run()).code).toBe(2);
  expect((await run()).code).toBe(2);
  for (let i = 0; i < 2; i++) {
    const exhausted = await run();
    expect(exhausted.code).toBe(0);
    expect(JSON.parse(exhausted.out).systemMessage).toMatch(
      /failed after 3 attempts.*unverified/i,
    );
  }
  expect(readFileSync(calls, "utf8")).toBe("called\n".repeat(5));
  edit("another edit");
  expect((await run()).err).toContain("1/3");
});

it("isolates concurrent sessions and worktrees with identical changes", async () => {
  const { cwd, root, edit, run } = fixture();
  const dir = join(root, "second worktree");
  git(cwd, "worktree", "add", "-q", "--detach", dir);
  try {
    edit();
    edit("dirty", dir);
    for (const attempt of [1, 2]) {
      const results = await Promise.all([
        run(),
        run({ session: "two" }),
        run({ dir }),
      ]);
      for (const r of results) {
        expect(r.code).toBe(2);
        expect(r.err).toContain(`${attempt}/3`);
      }
    }
  } finally {
    git(cwd, "worktree", "remove", "--force", dir);
  }
});

it("wires Stop and protects its executable inputs", () => {
  const { hooks, permissions } = JSON.parse(
    readFileSync(".claude/settings.json", "utf8"),
  );
  expect(hooks.Stop[0].hooks[0].command).toBe(`"$CLAUDE_PROJECT_DIR/${hook}"`);
  for (const tool of ["Edit", "Write"]) {
    for (const path of [
      ".claude/hooks/**",
      ".claude/settings*.json",
      "scripts/check.sh",
    ]) {
      expect(permissions.deny).toContain(`${tool}(/${path})`);
    }
  }
});
