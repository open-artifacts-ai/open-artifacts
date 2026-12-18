import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

const { permissions } = JSON.parse(
  readFileSync(new URL("../.claude/settings.json", import.meta.url), "utf8"),
) as { permissions: { deny: string[] } };

it("denies secrets while keeping only the example readable at any depth", () => {
  // Claude applies relative Read patterns in gitignore order, including !.
  const patterns = permissions.deny
    .filter((rule) => rule.startsWith("Read("))
    .map((rule) => rule.slice(5, -1));
  const cwd = mkdtempSync(join(tmpdir(), "oa-read-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd });
    writeFileSync(join(cwd, ".gitignore"), patterns.join("\n"));
    const secrets = [
      ".env",
      ".env.local",
      ".env.example.bak",
      ".dev.vars",
      ".dev.vars.test",
    ];
    for (const prefix of ["", "apps/server/"]) {
      const denied = secrets.map((name) => prefix + name);
      const result = execFileSync(
        "git",
        [
          "-c",
          "core.excludesFile=/dev/null",
          "check-ignore",
          "--no-index",
          ...denied,
          `${prefix}.env.example`,
        ],
        { cwd, encoding: "utf8" },
      );
      expect(result.trim().split("\n")).toEqual(denied);
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
