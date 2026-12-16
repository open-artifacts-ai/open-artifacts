import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { root, sandbox, script } from "./stubs.ts";
import {
  cycles,
  ownerOf,
  type Pkg,
  ROOT_PATHS,
  scope,
  trackedSources,
  violations,
  workspace,
} from "./workspace-imports.ts";

const pkg = (dir: string, name: string, deps: string[] = []): Pkg => ({
  dir,
  name,
  deps: new Set(deps),
});
const pkgs = [
  pkg("apps/server", "@oa/server", ["@oa/shared"]),
  pkg("apps/auth-broker", "@oa/auth-broker"),
  pkg("packages/shared", "@oa/shared"),
];

// The guard the affected-only run relies on: it runs in the root suite, which
// every pull request runs whatever its scope.
describe("every cross-package import in the repo is declared", () => {
  it("has no undeclared workspace import", () => {
    const v = violations(workspace(root), trackedSources(root));
    expect(v.map((x) => `${x.file}: ${x.spec} (declare ${x.missing})`)).toEqual(
      [],
    );
  });
  it("has no workspace dependency cycle", () => {
    expect(cycles(workspace(root))).toEqual([]);
  });
});

describe("violations", () => {
  it("an import into another package must be declared; its own package and declared ones pass", () => {
    const v = violations(pkgs, [
      {
        path: "apps/server/test/a.ts",
        text: 'import { x } from "../../auth-broker/src/index.ts";',
      },
      {
        path: "apps/server/test/b.ts",
        text: 'const s = await import("../../../packages/shared/src/x.ts");',
      },
      {
        path: "apps/server/src/c.ts",
        text: 'import { d } from "./d.ts"; export * from "../test/e.ts";',
      },
    ]);
    expect(v).toEqual([
      {
        file: "apps/server/test/a.ts",
        spec: "../../auth-broker/src/index.ts",
        missing: "@oa/auth-broker",
      },
    ]);
  });
  it("a non-package path passes only when listed in ROOT_PATHS", () => {
    const v = violations(pkgs, [
      {
        path: "apps/server/test/m.ts",
        text: 'import t from "../../../design/emails/code.html";',
      },
      {
        path: "apps/server/test/n.ts",
        text: 'import t from "../../../docs/secret.md";',
      },
    ]);
    expect(ROOT_PATHS).toContain("design/emails/");
    expect(v.map((x) => x.missing)).toEqual(["docs/secret.md"]);
  });
  it("ownerOf never confuses a sibling with a shared prefix", () => {
    const p = [...pkgs, pkg("apps/server-ext", "@oa/x")];
    expect(ownerOf(p, "apps/server-ext/a.ts")?.name).toBe("@oa/x");
    expect(ownerOf(p, "apps/server/a.ts")?.name).toBe("@oa/server");
    expect(ownerOf(p, "design/a.html")).toBeUndefined();
  });
});

describe("cycles", () => {
  const chain = (...names: string[]) => names.join(" -> ");
  it("a two-node cycle, reported once, from the same member", () => {
    const p = [
      pkg("packages/a", "@oa/a", ["@oa/b"]),
      pkg("packages/b", "@oa/b", ["@oa/a"]),
    ];
    expect(cycles(p)).toEqual([chain("@oa/a", "@oa/b", "@oa/a")]);
    expect(cycles([...p].reverse())).toEqual([
      chain("@oa/a", "@oa/b", "@oa/a"),
    ]);
  });
  it("a three-node cycle names every member", () => {
    expect(
      cycles([
        pkg("packages/a", "@oa/a", ["@oa/b"]),
        pkg("packages/b", "@oa/b", ["@oa/c"]),
        pkg("packages/c", "@oa/c", ["@oa/a"]),
      ]),
    ).toEqual([chain("@oa/a", "@oa/b", "@oa/c", "@oa/a")]);
  });
  it("a self-dependency is a cycle", () => {
    expect(cycles([pkg("packages/a", "@oa/a", ["@oa/a"])])).toEqual([
      chain("@oa/a", "@oa/a"),
    ]);
  });
  it("an acyclic graph has none, and so does a dependency outside the workspace", () => {
    expect(
      cycles([
        pkg("apps/server", "@oa/server", ["@oa/shared", "zod", "@types/node"]),
        pkg("packages/shared", "@oa/shared", ["@oa/server-utils"]),
        pkg("packages/server-utils", "@oa/server-utils"),
      ]),
    ).toEqual([]);
  });
  it("reports every cycle in the same graph, one per line, in a fixed order", () => {
    expect(
      cycles([
        pkg("packages/a", "@oa/a", ["@oa/b"]),
        pkg("packages/b", "@oa/b", ["@oa/a"]),
        pkg("packages/c", "@oa/c", ["@oa/c"]),
      ]),
    ).toEqual([chain("@oa/a", "@oa/b", "@oa/a"), chain("@oa/c", "@oa/c")]);
  });
});

describe("scope", () => {
  it("package files alone: pnpm's affected run", () => {
    expect(scope(["apps/dashboard/src/a.ts", "docs/ops/hosted.md"])).toBe(
      "affected",
    );
  });
  it("root config, the lockfile, a workflow or a ROOT_PATHS file: everything", () => {
    for (const f of [
      "pnpm-lock.yaml",
      "package.json",
      "tsconfig.base.json",
      "biome.json",
      ".github/workflows/ci.yml",
      ".nvmrc",
      "vitest.config.ts",
      "design/emails/code.html",
      "scripts/ci/e2e.sh",
      "scripts/ops/x.sh",
    ])
      expect(scope([f, "apps/dashboard/src/a.ts"]), f).toBe("all");
  });
});

describe("test-affected.sh", () => {
  // pnpm stub: `ls --json` lists nothing; anything else just logs.
  const pnpm = 'case " $* " in *" ls "*) echo "[]" ;; esac';
  const run = (env: Record<string, string>, stub = pnpm) => {
    const sb = sandbox({ pnpm: stub });
    const out = join(sb.dir, "out");
    // Every input explicit: the job running this test sets BASE_SHA (and the
    // event), which must never leak in.
    const r = sb.run(["bash", script("test-affected.sh")], {
      env: {
        GITHUB_EVENT_NAME: "",
        BASE_SHA: "",
        TEST_SHARD: "",
        GITHUB_STEP_SUMMARY: "",
        GITHUB_OUTPUT: out,
        ...env,
      },
    });
    let o = "";
    try {
      o = readFileSync(out, "utf8");
    } catch {}
    return { ...r, log: sb.log(), outputs: o };
  };
  const serverShardCmds = (n: number): string[] => [
    "pnpm run test:prep",
    "pnpm --filter @oa/server run gen",
    "pnpm --filter @oa/provisioning-contract build",
    `pnpm --filter @oa/server exec vitest run --exclude test/smoke/** --passWithNoTests --shard=${n}/6`,
    ...(n === 1
      ? [
          "pnpm --filter @oa/server exec vitest run -c vitest.node.config.ts",
          "pnpm --filter @oa/server exec vitest run -c vitest.xt.config.ts",
          "pnpm --filter @oa/server exec vitest run -c vitest.multitenant.config.ts",
        ]
      : []),
  ];
  const WHOLE: Record<string, string[]> = {
    "server-1": serverShardCmds(1),
    "server-2": serverShardCmds(2),
    "server-3": serverShardCmds(3),
    "server-4": serverShardCmds(4),
    "server-5": serverShardCmds(5),
    "server-6": serverShardCmds(6),
    "rest-1": ["pnpm run test:prep", "pnpm --filter @oa/dashboard test"],
    "rest-2": [
      "pnpm run test:prep",
      "pnpm exec vitest run",
      "pnpm -r --if-present --filter !@oa/server --filter !@oa/dashboard test",
    ],
    cpu: ["pnpm run test:prep", "pnpm --filter @oa/server test:cpu"],
  };
  it("a missing or unknown shard fails, and runs nothing", () => {
    for (const TEST_SHARD of [
      "",
      "all",
      "Server",
      "server",
      "server-0",
      "server-7",
      "rest",
    ]) {
      const r = run({ GITHUB_EVENT_NAME: "merge_group", TEST_SHARD });
      expect(r.code, TEST_SHARD).toBe(2);
      expect(r.log, TEST_SHARD).toEqual([]);
    }
  });
  it("anything but a pull request runs the whole shard", () => {
    for (const e of ["merge_group", "push", "schedule", "workflow_dispatch"])
      for (const [TEST_SHARD, cmds] of Object.entries(WHOLE)) {
        const r = run({ GITHUB_EVENT_NAME: e, BASE_SHA: "HEAD", TEST_SHARD });
        expect(r.code, `${e} ${TEST_SHARD}`).toBe(0);
        expect(r.log, `${e} ${TEST_SHARD}`).toEqual(cmds);
      }
  });
  it("the shards together are the whole suite: pnpm test plus test:cpu", () => {
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    expect(pkg.scripts.test).toBe(
      "pnpm run test:prep && vitest run && pnpm -r --if-present test",
    );
    const dashboard = JSON.parse(
      readFileSync(join(root, "apps/dashboard/package.json"), "utf8"),
    );
    expect(dashboard.scripts.test).toBe("vitest run");
    const serverPkg = JSON.parse(
      readFileSync(join(root, "apps/server/package.json"), "utf8"),
    );
    expect(serverPkg.scripts.test).toBe(
      'pnpm run gen && pnpm --filter @oa/provisioning-contract build && vitest run --exclude "test/smoke/**" --passWithNoTests && vitest run -c vitest.node.config.ts && vitest run -c vitest.xt.config.ts && vitest run -c vitest.multitenant.config.ts',
    );
  });
  it("a pull request with no base, or a scope error, runs the whole shard", () => {
    for (const [TEST_SHARD, cmds] of Object.entries(WHOLE)) {
      expect(
        run({ GITHUB_EVENT_NAME: "pull_request", TEST_SHARD }).log,
      ).toEqual(cmds);
      const bad = run({
        GITHUB_EVENT_NAME: "pull_request",
        BASE_SHA: "not-a-commit",
        TEST_SHARD,
      });
      expect(bad.log).toEqual(cmds);
      expect(bad.out).toContain("the scope check failed");
    }
  });
  it("runs every shard in full when pnpm fails or returns invalid JSON", () => {
    for (const action of ["exit 1", "echo invalid"]) {
      for (const [TEST_SHARD, cmds] of Object.entries(WHOLE)) {
        const r = run(
          { GITHUB_EVENT_NAME: "pull_request", BASE_SHA: "HEAD", TEST_SHARD },
          `case " $* " in *" ls "*) ${action} ;; esac`,
        );
        expect(r.code, TEST_SHARD).toBe(0);
        expect(r.log, TEST_SHARD).toEqual([
          "pnpm --filter ...[HEAD] ls --depth -1 --json",
          ...cmds,
        ]);
      }
    }
  });
  it("a pull request with nothing affected: rest-2 runs the root suite only; server-*, rest-1 and cpu run nothing", () => {
    // HEAD...HEAD: nothing changed.
    const ls = "pnpm --filter ...[HEAD] ls --depth -1 --json";
    const r = run({
      GITHUB_EVENT_NAME: "pull_request",
      BASE_SHA: "HEAD",
      TEST_SHARD: "rest-2",
    });
    expect(r.code).toBe(0);
    expect(r.log).toEqual([ls, "pnpm run test:prep", "pnpm exec vitest run"]);
    const d = run({
      GITHUB_EVENT_NAME: "pull_request",
      BASE_SHA: "HEAD",
      TEST_SHARD: "rest-1",
    });
    expect(d.code).toBe(0);
    expect(d.log).toEqual([ls]);
    expect(d.out).toContain("@oa/dashboard is not affected");
    for (const TEST_SHARD of [
      "server-1",
      "server-2",
      "server-3",
      "server-4",
      "server-5",
      "server-6",
      "cpu",
    ]) {
      const x = run({
        GITHUB_EVENT_NAME: "pull_request",
        BASE_SHA: "HEAD",
        TEST_SHARD,
      });
      expect(x.code, TEST_SHARD).toBe(0);
      expect(x.log, TEST_SHARD).toEqual([ls]);
      expect(x.out, TEST_SHARD).toContain("@oa/server is not affected");
    }
  });
  it("a pull request that affects the server, dashboard, and another package: each shard runs its share", () => {
    const listed = (names: string[]) =>
      `case " $* " in *" ls "*) echo '${JSON.stringify(names.map((name) => ({ name })))}' ;; esac`;
    const runWith = (names: string[], TEST_SHARD: string) => {
      const sb = sandbox({ pnpm: listed(names) });
      const r = sb.run(["bash", script("test-affected.sh")], {
        env: {
          GITHUB_EVENT_NAME: "pull_request",
          BASE_SHA: "HEAD",
          GITHUB_STEP_SUMMARY: "",
          GITHUB_OUTPUT: join(sb.dir, "out"),
          TEST_SHARD,
        },
      });
      return { ...r, log: sb.log() };
    };
    const ls = "pnpm --filter ...[HEAD] ls --depth -1 --json";
    const allThree = ["@oa/server", "@oa/dashboard", "@oa/shared"];
    expect(runWith(allThree, "server-1").log).toEqual([
      ls,
      ...serverShardCmds(1),
    ]);
    expect(runWith(allThree, "server-4").log).toEqual([
      ls,
      ...serverShardCmds(4),
    ]);
    expect(runWith(allThree, "cpu").log).toEqual([
      ls,
      "pnpm run test:prep",
      "pnpm --filter @oa/server test:cpu",
    ]);
    expect(runWith(allThree, "rest-1").log).toEqual([
      ls,
      "pnpm run test:prep",
      "pnpm --filter @oa/dashboard test",
    ]);
    expect(runWith(allThree, "rest-2").log).toEqual([
      ls,
      "pnpm run test:prep",
      "pnpm exec vitest run",
      "pnpm -r --if-present --filter ...[HEAD] --filter !@oa/server --filter !@oa/dashboard --filter !open-artifacts test",
    ]);
    // Only server + dashboard: rest-2 runs the root suite and no package.
    expect(runWith(["@oa/server", "@oa/dashboard"], "rest-2").log).toEqual([
      ls,
      "pnpm run test:prep",
      "pnpm exec vitest run",
    ]);
    // Non-workspace files (e.g. apps/ios/**) match the root package "open-artifacts";
    // rest-2 must not invoke `pnpm -r test` on it (root `test` recurses unsharded).
    expect(runWith(["open-artifacts"], "rest-2").log).toEqual([
      ls,
      "pnpm run test:prep",
      "pnpm exec vitest run",
    ]);
    expect(runWith(["open-artifacts", "@oa/shared"], "rest-2").log).toEqual([
      ls,
      "pnpm run test:prep",
      "pnpm exec vitest run",
      "pnpm -r --if-present --filter ...[HEAD] --filter !@oa/server --filter !@oa/dashboard --filter !open-artifacts test",
    ]);
    // Only server + shared: rest-1 skips @oa/dashboard.
    expect(runWith(["@oa/server", "@oa/shared"], "rest-1").log).toEqual([ls]);
  });
});

describe("e2e-affected.sh", () => {
  const listed = (names: string[]) =>
    `case " $* " in *" ls "*) echo '${JSON.stringify(names.map((name) => ({ name })))}' ;; esac`;
  const run = (env: Record<string, string>, pnpm = listed([])) => {
    const sb = sandbox({ pnpm });
    const out = join(sb.dir, "out");
    // Every input explicit: the job running this test sets BASE_SHA (and the
    // event), which must never leak in.
    const r = sb.run(["bash", script("e2e-affected.sh")], {
      env: {
        GITHUB_EVENT_NAME: "",
        BASE_SHA: "",
        GITHUB_STEP_SUMMARY: "",
        GITHUB_OUTPUT: out,
        ...env,
      },
    });
    let o = "";
    try {
      o = readFileSync(out, "utf8");
    } catch {}
    return { ...r, outputs: o.trim() };
  };
  const pr = { GITHUB_EVENT_NAME: "pull_request", BASE_SHA: "HEAD" };
  it("anything but a pull request runs the browser suites", () => {
    for (const e of [
      "merge_group",
      "push",
      "schedule",
      "workflow_dispatch",
      "",
    ])
      expect(run({ GITHUB_EVENT_NAME: e, BASE_SHA: "HEAD" }).outputs, e).toBe(
        "run=true",
      );
  });
  it("a pull request with no base, a scope error or a pnpm error runs them", () => {
    expect(run({ GITHUB_EVENT_NAME: "pull_request" }).outputs).toBe("run=true");
    const bad = run({ ...pr, BASE_SHA: "not-a-commit" });
    expect(bad.outputs).toBe("run=true");
    expect(bad.out).toContain("the scope check failed");
    expect(run(pr, "exit 1").outputs).toBe("run=true");
    expect(
      run(pr, 'case " $* " in *" ls "*) echo "{nope" ;; esac').outputs,
    ).toBe("run=true");
    expect(
      run(pr, `case " $* " in *" ls "*) echo '{"name":"x"}' ;; esac`).outputs,
    ).toBe("run=true");
  });
  it("a pull request that affects a browser-suite package, or the root package, runs them", () => {
    for (const p of [
      "@oa/dashboard",
      "@oa/server",
      "@oa/ui",
      "@oa/landing",
      "open-artifacts",
    ])
      expect(run(pr, listed(["@oa/bus-cli", p])).outputs, p).toBe("run=true");
  });
  it("a pull request that reaches none of them skips them, and says so", () => {
    for (const names of [[], ["@open-artifacts/bus", "@oa/bus-daemon"]]) {
      const r = run(pr, listed(names));
      expect(r.code).toBe(0);
      expect(r.outputs, names.join(",")).toBe("run=false");
      expect(r.out).toContain("no browser-suite package is affected");
    }
  });
});
