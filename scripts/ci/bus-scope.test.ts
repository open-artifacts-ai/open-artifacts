import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { root, sandbox } from "./stubs.ts";

it("compares the whole release, including renames out, and refuses an unknown base", () => {
  const s = sandbox({});
  const git = (...args: string[]) => {
    const r = s.run([
      "git",
      "-c",
      "user.name=ci",
      "-c",
      "user.email=ci@example.org",
      ...args,
    ]);
    expect(r.code, r.err).toBe(0);
    return r.out.trim();
  };
  const commit = () => {
    git("add", ".");
    git("commit", "-qm", "test");
  };
  const scope = () =>
    s.run(["bash", join(root, "scripts/ci/bus-scope.sh")], {
      env: { GITHUB_SHA: git("rev-parse", "HEAD") },
    });
  const release = (n: number) => {
    writeFileSync(
      join(s.dir, ".release-please-manifest.json"),
      JSON.stringify({ ".": "1.0." + n }),
    );
    commit();
  };
  git("init", "-q");
  mkdirSync(join(s.dir, "packages/bus-cli/src"), { recursive: true });
  writeFileSync(join(s.dir, "packages/bus-cli/src/index.ts"), "x");
  release(0);
  git("tag", "v1.0.0");
  writeFileSync(join(s.dir, "notes"), "other");
  commit();
  release(1);
  expect(scope()).toMatchObject({ code: 0, out: "changed=false\n" });
  git("tag", "v1.0.1");
  git("mv", "packages/bus-cli/src/index.ts", "moved");
  commit();
  release(2);
  expect(scope()).toMatchObject({ code: 0, out: "changed=true\n" });
  const bundle = readFileSync(
    join(root, "packages/bus-cli/scripts/bundle.mjs"),
    "utf8",
  );
  const shared = [...bundle.matchAll(/["']\.\.\/(shared\/[^"']+)["']/g)].map(
    (m) => "packages/" + m[1],
  );
  expect(shared.length).toBeGreaterThanOrEqual(4);
  mkdirSync(join(s.dir, "packages/shared/src"), { recursive: true });
  let n = 2;
  for (const file of [...shared, "LICENSE"]) {
    git("tag", "v1.0." + n);
    writeFileSync(join(s.dir, file), "changed");
    commit();
    release(++n);
    expect(scope(), file).toMatchObject({ code: 0, out: "changed=true\n" });
  }
  release(++n);
  expect(scope().code).not.toBe(0);
});
