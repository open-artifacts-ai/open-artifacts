import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse, stringify } from "yaml";
import {
  INTERACTIVE_ROUTES,
  ROUTE_POLICY,
} from "../../apps/server/src/auth/route-policy-table.ts";
import { parseTemplate } from "../../packages/bundle/src/template.ts";
import {
  DEFAULT_RUNTIME_FLAGS,
  RUNTIME_FLAGS,
  runtimeFlagTier,
} from "../../packages/shared/dist/flags.js";
import {
  HOSTED_CONTRACT_MAX_BYTES,
  type HostedContract,
  parseHostedContract,
} from "../../packages/shared/dist/hosted-contract.js";
import { RATE_PREFIX } from "../../packages/shared/dist/rate-keys.js";
import {
  changes,
  checkHostedContract,
  generateHostedContract,
  migrationIds,
  render,
  routePolicies,
} from "./hosted-contract.ts";
import {
  provenInvariants,
  verifyHostedInvariants,
} from "./hosted-invariants.ts";
import { rateKeyUses } from "./hosted-rate-keys.ts";
import { checkOptionalBindings, hostedTemplate } from "./hosted-template.ts";

const read = (path: string) =>
  readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
const json = read("contracts/hosted.v1.json");
const current = parseHostedContract(json);
const template = read("apps/server/wrangler.template.jsonc");
const note = {
  compatibility: "additive",
  tests: "Exercise the new fixture with a signed-in and anonymous caller",
};
function unreviewed(
  before: HostedContract,
  after: HostedContract,
  change: string,
) {
  // Both ways of missing a change must fail: forgot to generate, or
  // regenerated without a new compatibility and test disposition.
  expect(changes(before, after)).toEqual([change]);
  expect(() => checkHostedContract(after, render(before), before, [])).toThrow(
    change,
  );
  expect(() => checkHostedContract(after, render(after), before, [])).toThrow(
    change,
  );
}

describe("the public hosted contract", () => {
  it("runs alongside both required migration checks on PRs and merge groups", () => {
    const ci = parse(read(".github/workflows/ci.yml"));
    expect(ci.on).toHaveProperty("pull_request");
    expect(ci.on).toHaveProperty("merge_group");
    expect(ci.jobs.test.needs).toEqual(
      expect.arrayContaining([
        "migrations-additive",
        "released-migrations-frozen",
      ]),
    );
    const steps = ci.jobs["migrations-additive"].steps;
    expect(steps).toContainEqual({ run: "pnpm check-migrations-additive" });
    expect(steps).toContainEqual(
      expect.objectContaining({
        run: "pnpm check-hosted-contract",
        env: {
          BASE_SHA: `\${{ github.event.pull_request.base.sha || github.event.merge_group.base_sha }}`,
        },
      }),
    );
  });

  it("reproduces the committed bytes from the real tables and accepts a first additive export", () => {
    const data = generateHostedContract();
    expect(render(data)).toBe(json);
    expect(render(Object.fromEntries(Object.entries(data).reverse()))).toBe(
      json,
    );
    expect(() => checkHostedContract(data, json, null, [])).toThrow(
      "add hosted.v1",
    );
    checkHostedContract(data, json, null, [
      JSON.parse(read("contracts/changes/hosted-v1.json")),
    ]);
    checkHostedContract(data, json, current, []);
    expect(data.routes["POST /api/v1/members/:id/erase"]).toMatchObject({
      auth: "org",
      interactive: true,
    });
    expect(data.routes["GET /api/v1/bus/agent-profile"]).toEqual({
      auth: "org",
      action: "mcp.connect",
      interactive: true,
      runtimeFlags: ["agents.consolidated_view"],
    });
    expect(data.routes["GET /api/v1/me"]).toMatchObject({
      auth: "user",
      readOnlyToken: true,
    });
    expect(data.routes["POST /oauth/register"]).toEqual({
      auth: "oauth-provider",
    });
    expect(data.contentRoutes["GET /*"].auth).toBe("signed");
    expect(data.tools.publish_artifact.auth).toBe("org");
    expect(data.hookRefusals).toContain("bad_input");
    expect(data.durableObjects.StreamHub).toEqual({
      tag: "v6",
      storage: "sqlite",
    });
    expect(data.bindings.STREAM_HUB).toEqual({
      type: "durable_object_namespace",
      className: "StreamHub",
    });
    expect(data.migrations["0088_design_native.sql"]).toBe("non-additive");
  });

  it("names the missing bus connect row even after regeneration", () => {
    const old = structuredClone(current);
    delete old.rateLimits.busConnect;
    const change = "add rateLimits busConnect";
    unreviewed(old, current, change);
    expect(current.rateLimits.busConnect).toEqual({
      prefix: "bus-conn:ip:",
      scope: "ip",
      routes: ["GET /bus/connect"],
      binding: "RL_ANON_WRITES",
      fallback: "RL_ANON",
    });
    const decision = { ...note, changes: [change] };
    checkHostedContract(current, json, old, [decision]);
    for (const bad of [
      { ...decision, compatibility: undefined },
      { ...decision, tests: " " },
      { ...decision, compatibility: "unknown" },
      { ...decision, changes: ["add rateLimits *"] },
    ])
      expect(() => checkHostedContract(current, json, old, [bad])).toThrow();
    expect(() =>
      checkHostedContract(current, json, old, [decision, decision]),
    ).toThrow("duplicate");
  });

  it("refuses an interpolated prefix, an undeclared bus key, and untyped limiter calls at the source", () => {
    const cases = [
      [
        'export const RL_KEYS = { connect: "bus-conn:ip:" } as const;',
        "bus-conn:ip:",
      ],
      [
        `const NEW_PREFIX = "fresh:ip:"; rl.limit({ key: \`\${NEW_PREFIX}\${ip}\` });`,
        "NEW_PREFIX",
      ],
      [`anonStreamLimit(c, \`fresh:ip:\${key}\`)`, "fresh:ip:"],
      [`c.env.RL_ANON.limit({ key: \`fresh:\${user.id}\` })`, "fresh:"],
      [`const key = \`private:\${id}\`; rl.limit({ key });`, "private:"],
      [`const opts = {key: \`private:\${id}\`}; rl.limit(opts);`, "private:"],
      [`rl["limit"]({key: \`hidden:\${id}\`});`, "hidden:"],
      ["rl.limit(getOptions());", "getOptions"],
      [`overLimit(env, [\`forgotten:\${id}\`]);`, "forgotten:"],
      [`limited(env, \`other:\${name}\`)`, "other:"],
    ];
    for (const [source, expected] of cases) {
      expect(() => rateKeyUses("bus/routes.ts", source)).toThrow(
        "unclassified rate key in bus/routes.ts:1",
      );
      expect(() => rateKeyUses("bus/routes.ts", source)).toThrow(expected);
    }
    expect(
      rateKeyUses(
        "test.ts",
        "db.select().limit(42); rl.limit({key: RATE_PREFIX.busConnect + ip});",
      ),
    ).toEqual(new Set(["busConnect"]));
    expect(current.rateLimits.code.prefix).toBe(RATE_PREFIX.code);
  });

  it("generates typed legacy literals from the registry without replacing suffixes", () => {
    const source = [
      'const REGISTER_KEY = "old:ip:" satisfies RatePrefix<"oauthRegister">;',
      "rl.limit({ key: REGISTER_KEY + ip });",
      `rl.limit({ key: \`old:other:\${ip}\` satisfies RateKey<"pdfIp"> });`,
    ].join("\n");
    expect(() => rateKeyUses("example.ts", source)).toThrow("old:ip:");
    let updated = "";
    rateKeyUses("example.ts", source, (text) => {
      updated = text;
    });
    expect(updated).toBe(
      source
        .replace("old:ip:", RATE_PREFIX.oauthRegister)
        .replace("old:other:", RATE_PREFIX.pdfIp),
    );
    expect(rateKeyUses("example.ts", updated)).toEqual(
      new Set(["oauthRegister", "pdfIp"]),
    );
    const dynamic = `rl.limit({ key: \`\${other}:\${ip}\` satisfies RateKey<"code"> });`;
    expect(() => rateKeyUses("example.ts", dynamic, () => {})).toThrow("other");
  });

  it("keeps literal anchors visible while old source readers transition", () => {
    const bus = read("apps/server/src/bus/routes.ts");
    const oauth = read("apps/server/src/mcp/oauth.ts");
    const runtime = read("apps/server/src/runtime/routes.ts");
    for (const id of [
      "busDevice",
      "busCodeIp",
      "busTokenIp",
      "busTokenCode",
      "busApprove",
      "busCode",
      "busConnect",
    ] as const)
      expect(bus).toContain(`: "${RATE_PREFIX[id]}"`);
    for (const id of ["oauthRegister", "oauthConsent", "oauthTokenIp"] as const)
      expect(oauth).toContain(`= "${RATE_PREFIX[id]}"`);
    for (const id of [
      "events",
      "anonId",
      "dataWrite",
      "subscribe",
      "doc",
    ] as const)
      expect(runtime).toContain(`\`${RATE_PREFIX[id]}\${key}\``);
    const desktop = read("apps/server/src/routes/desktop-auth.ts");
    for (const id of ["desktopConsent", "desktopToken"] as const)
      expect(desktop).toContain(`= "${RATE_PREFIX[id]}"`);
    expect(read("apps/server/src/mcp/oauth-api.ts")).toContain(
      `= "${RATE_PREFIX.oauthTokenClient}"`,
    );
    for (const [file, id] of [
      ["mcp/oauth-copy", "oauthCopy"],
      ["streams/routes", "stream"],
      ["routes/desktop-auth", "desktopEnroll"],
      ["routes/comments", "askSlots"],
      ["routes/artifacts", "pdfIp"],
      ["routes/artifacts", "pdfArtifact"],
      ["routes/directory", "directory"],
      ["routes/codes", "code"],
    ] as const)
      expect(read(`apps/server/src/${file}.ts`)).toContain(
        `\`${RATE_PREFIX[id]}\${`,
      );
  });

  it("names interactive POST additions and changes to an existing gate", () => {
    const key = "POST /api/v1/fixture";
    const routes = routePolicies(
      { ...ROUTE_POLICY, [key]: { user: "fixture" } },
      new Set([...INTERACTIVE_ROUTES, key]),
    );
    expect(routes[key]).toEqual({ auth: "user", interactive: true });
    unreviewed(current, { ...current, routes }, `add routes ${key}`);
    const changed = structuredClone(current);
    changed.routes["GET /api/v1/me"].interactive = true;
    unreviewed(current, changed, "change routes GET /api/v1/me");
    expect(() => routePolicies(ROUTE_POLICY, new Set([key]))).toThrow(key);
    const newAuth = { user: "fixture", newGate: "unknown" };
    expect(() => routePolicies({ ...ROUTE_POLICY, [key]: newAuth })).toThrow(
      `${key}: newGate`,
    );
  });

  it("only exposes binding names and types, and names new bindings", () => {
    const fixture = parseTemplate(template);
    fixture.vars.OWNER_EMAIL = "never-copy-this";
    fixture.kv_namespaces.push({ binding: "NEW_KV", id: "never-copy-this" });
    const altered = { ...current, ...hostedTemplate(JSON.stringify(fixture)) };
    unreviewed(current, altered, "add bindings NEW_KV");
    expect(render(altered)).not.toContain("never-copy-this");
    expect(render(altered)).not.toContain("{{");
    expect(
      hostedTemplate(
        '{ // comment\n "vars": {"PLAIN": "value", "OBJECT": {}}, }',
      ).bindings,
    ).toEqual({
      PLAIN: { type: "plain_text" },
      OBJECT: { type: "json" },
    });
    expect(() =>
      hostedTemplate('{"new_family":[{"binding":"FIRST"}]}'),
    ).toThrow("new_family");
    expect(() =>
      hostedTemplate('{"ai":{"binding":"DB"},"vars":{"DB":"value"}}'),
    ).toThrow("duplicate");
  });

  it("diffs proof IDs individually and compiled defaults by key against legacy bases", () => {
    const old = structuredClone(current);
    delete old.runtimeFlags;
    delete old.provenInvariants;
    expect(changes(parseHostedContract(render(old)), current)).toEqual(
      [
        ...RUNTIME_FLAGS.map((key) => `add runtimeFlags ${key}`),
        ...provenInvariants.map((id) => `add provenInvariants ${id}`),
      ].sort(),
    );
    expect(current.provenInvariants).toEqual(provenInvariants);
    for (const key of RUNTIME_FLAGS)
      expect(current.runtimeFlags?.[key]).toEqual({
        defaultEnabled: DEFAULT_RUNTIME_FLAGS[key],
        tier: runtimeFlagTier(key),
      });
    const changed = structuredClone(current);
    const key = RUNTIME_FLAGS[0];
    if (!changed.runtimeFlags) throw new Error("Missing runtime flags");
    changed.runtimeFlags[key].defaultEnabled = !DEFAULT_RUNTIME_FLAGS[key];
    unreviewed(current, changed, `change runtimeFlags ${key}`);
  });

  it("requires the CI jobs to block PRs and merge groups, including the hosted shard", () => {
    const path = ".github/workflows/ci.yml";
    const source = read(path);
    verifyHostedInvariants(read);
    const mutations: ((ci: ReturnType<typeof parse>) => void)[] = [
      (ci) => delete ci.on.pull_request,
      (ci) => delete ci.on.merge_group,
      (ci) => {
        ci.jobs["authz-matrix-shard"].strategy.matrix.suite = ["default"];
      },
      (ci) => {
        ci.jobs["authz-matrix-shard"]["continue-on-error"] = true;
      },
      (ci) => {
        ci.jobs["authz-matrix"].needs = [];
      },
      (ci) => {
        ci.jobs.test.needs = [];
      },
      (ci) => {
        ci.jobs.test.steps[0].run = "exit 0";
      },
      (ci) => {
        ci.jobs.test.steps[0].run = `exit 0\n${ci.jobs.test.steps[0].run}`;
      },
      (ci) => {
        ci.jobs.test.steps[0].run = `${ci.jobs.test.steps[0].run.trimEnd()} || true`;
      },
      (ci) => {
        ci.jobs.test.steps[0].run = `${ci.jobs.test.steps[0].run.trimEnd()} && exit 0`;
      },
      (ci) => {
        ci.jobs["authz-matrix-shard"].needs = ["setup"];
      },
      (ci) => {
        ci.jobs["migrations-additive"].needs = ["setup"];
      },
      (ci) => {
        ci.jobs["authz-matrix-shard"].steps.pop();
      },
      (ci) => {
        ci.jobs["authz-matrix-shard"].steps.at(-1).if = "false";
      },
      (ci) => {
        ci.jobs["migrations-additive"].steps.pop();
      },
      (ci) => {
        ci.jobs["migrations-additive"].steps.at(-1)["continue-on-error"] = true;
      },
      (ci) => {
        delete ci.jobs["migrations-additive"].steps.at(-1).env.BASE_SHA;
      },
    ];
    for (const mutation of mutations) {
      const ci = parse(source);
      mutation(ci);
      expect(() =>
        verifyHostedInvariants((p) => (p === path ? stringify(ci) : read(p))),
      ).toThrow(
        /CI must|authz.hosted_matrix_required|contract.pr_check_required/,
      );
    }
  });

  it.each([
    'for (const n of [1]) it.only("focused", () => n)',
    'it.only.each([1])("focused", () => {})',
    'function helper() { if (true) fit("focused", () => {}) }',
    'if (true) { fdescribe("focused", () => {}) }',
  ])("rejects nested focus: %s", (focus) => {
    expect(() =>
      verifyHostedInvariants(
        (path) =>
          read(path) + (path.endsWith("/skeleton.test.ts") ? `\n${focus}` : ""),
      ),
    ).toThrow("focused tests");
  });

  it.each([
    [
      "authz.surface-matrix",
      'it("every mounted app route',
      "authz.surface_matrix_coverage",
    ],
    [
      "authz.surface-matrix",
      'it("every content-host route',
      "authz.surface_matrix_coverage",
    ],
    [
      "authz.surface-matrix",
      'describe("coverage',
      "authz.surface_matrix_coverage",
    ],
    [
      "authz.surface-matrix",
      'it("each works at A',
      "authz.foreign_pat_refused",
    ],
    ["skeleton", 'it("robots.txt on the app', "robots.app_guides_only"],
    [
      "skeleton",
      'it("robots.txt on the content',
      "robots.content_disallow_all",
    ],
    ["llms", 'it("content host: 404', "llms.app_host_only"],
    ["llms", 'it("app host: 200', "llms.app_host_only"],
    ["fixes", 'it("API paths 404', "routes.api_404_json"],
  ])("rejects skipped evidence in %s (%s)", (name, start, id) => {
    expect(() =>
      verifyHostedInvariants((path) => {
        const source = read(path);
        return path.endsWith(`/${name}.test.ts`)
          ? source.replace(start, start.replace("(", ".skip("))
          : source;
      }),
    ).toThrow(id);
  });

  it("does not mistake the OAuth refusal for the foreign PAT refusal", () => {
    expect(() =>
      verifyHostedInvariants((path) =>
        read(path).replace("at B`).toBe(401)", "at B`).toBe(200)"),
      ),
    ).toThrow("authz.foreign_pat_refused");
  });

  it("blocks unclassified SQL and missing verification even with a disposition", () => {
    const dir = mkdtempSync(join(tmpdir(), "hosted-migrations-"));
    const file = "9999_fixture.sql";
    const run = (text: string, expected: string) => {
      writeFileSync(join(dir, file), text);
      const next = structuredClone(current);
      Object.assign(next.migrations, migrationIds(dir));
      expect(next.migrations[file]).toBe(expected);
      checkHostedContract(
        next,
        render(next),
        current,
        [{ ...note, changes: [`add migrations ${file}`] }],
        dir,
      );
    };
    try {
      run("CREATE TABLE example(x);", "additive-verified");
      run(
        "-- oa:additive-reviewed  \r\n-- oa:verify Check rows\nINSERT INTO example VALUES(1);",
        "additive-reviewed",
      );
      expect(() => run("DROP TABLE example;", "unmarked")).toThrow(
        /9999_fixture.sql: drop_table/,
      );
      expect(() =>
        run(
          "-- oa:non-additive\nUPDATE example SET x=0;\n-- oa:verify late",
          "non-additive",
        ),
      ).toThrow("-- oa:verify");
      run(
        "-- oa:non-additive  \r\n-- oa:verify Check count\nDELETE FROM example;",
        "non-additive",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("requires a fresh tag and a separate release before binding (#1315)", () => {
    const next = structuredClone(current);
    next.durableObjects.NextRoom = { tag: "v6", storage: "sqlite" };
    const run = (base: HostedContract) =>
      checkHostedContract(next, render(next), base, [
        { ...note, changes: changes(base, next) },
      ]);
    expect(() => run(current)).toThrow("cannot reuse shipped migration tag v6");
    for (const tag of ["v0", "v08", "v8-beta"]) {
      next.durableObjects.NextRoom.tag = tag;
      expect(() => run(current)).toThrow(
        "invalid Durable Object migration tag",
      );
      expect(() =>
        hostedTemplate(
          JSON.stringify({ migrations: [{ tag, new_classes: ["NextRoom"] }] }),
        ),
      ).toThrow("invalid Durable Object migration tag");
    }
    next.durableObjects.NextRoom.tag = "v1";
    const older = structuredClone(current);
    delete older.durableObjects.ArtifactRuntime;
    expect(() => run(older)).toThrow("must follow all shipped migration tags");
    next.durableObjects.NextRoom.tag = "v999";
    run(current);
    const unbound = structuredClone(next);
    next.bindings.NEXT_ROOM = {
      type: "durable_object_namespace",
      className: "NextRoom",
    };
    expect(() => run(current)).toThrow("#1315");
    run(unbound);
  });

  it("requires non-additive dispositions for changing or removing a shipped class", () => {
    const base = structuredClone(current);
    base.durableObjects.Example = { tag: "v123", storage: "sqlite" };
    for (const row of [
      undefined,
      { tag: "v124", storage: "sqlite" },
      { tag: "v123", storage: "kv" },
    ] as const) {
      const next = structuredClone(base);
      if (row) next.durableObjects.Example = row;
      else delete next.durableObjects.Example;
      const run = (compatibility: string) =>
        checkHostedContract(next, render(next), base, [
          { ...note, compatibility, changes: changes(base, next) },
        ]);
      expect(() => checkHostedContract(next, render(next), base, [])).toThrow(
        "durableObjects Example",
      );
      expect(() => run("additive")).toThrow("not additive");
      run("breaking");
    }
  });

  it.each([
    "deleted_classes",
    "renamed_classes",
    "transferred_classes",
    "deleted_sqlite_classes",
  ])("refuses %s", (op) => {
    expect(() =>
      hostedTemplate(
        JSON.stringify({ migrations: [{ tag: "v8", [op]: ["DocRoom"] }] }),
      ),
    ).toThrow(op);
  });
  it("refuses duplicate or decreasing migration tags", () => {
    for (const tag of ["v10", "v9"])
      expect(() =>
        hostedTemplate(
          JSON.stringify({
            migrations: [
              { tag: "v10", new_classes: ["A"] },
              { tag, new_sqlite_classes: ["B"] },
            ],
          }),
        ),
      ).toThrow("migration tag");
  });
  it("requires optional Durable Object bindings except ARTIFACT_RUNTIME", () => {
    checkOptionalBindings(read("apps/server/src/env.ts"));
    const source =
      "interface Env { ARTIFACT_RUNTIME: DurableObjectNamespace<A>; readonly NEXT?: DurableObjectNamespace<B> }";
    checkOptionalBindings(source);
    expect(() =>
      checkOptionalBindings(source.replace("NEXT?", "NEXT")),
    ).toThrow("NEXT must be optional");
  });

  it("names a new class before binding and a hook refusal", () => {
    const next = structuredClone(current);
    next.durableObjects.NextRoom = { tag: "v999", storage: "sqlite" };
    unreviewed(current, next, "add durableObjects NextRoom");
    const hook = structuredClone(current);
    hook.hookRefusals.push("another_refusal");
    unreviewed(current, hook, "add hookRefusals another_refusal");
  });

  it("blocks unreviewed removals and refuses to call them additive", () => {
    const reduced = structuredClone(current);
    delete reduced.tools.publish_artifact;
    const key = "remove tools publish_artifact";
    unreviewed(current, reduced, key);
    const classify = (compatibility: string) =>
      checkHostedContract(reduced, render(reduced), current, [
        { ...note, compatibility, changes: [key] },
      ]);
    expect(() => classify("additive")).toThrow("not additive");
    classify("breaking");
  });

  it("rejects unknown schemas, fields, scopes, duplicate keys, missing links and oversized data", () => {
    const bus = current.rateLimits.busDevice;
    for (const bad of [
      { schemaVersion: 2 },
      { script: "run-me" },
      { rateLimits: { bus: { ...bus, paced: true } } },
      { rateLimits: { bus: { ...bus, scope: "all" } } },
      { rateLimits: { bus: { ...bus, routes: ["GET /unknown"] } } },
      { rateLimits: { bus, another: bus } },
      { bindings: { DB: { type: "d1", value: "private" } } },
      { durableObjects: {} },
      {
        routes: {
          ...current.routes,
          "GET /test": { auth: "user", bypass: true },
        },
      },
    ])
      expect(() =>
        parseHostedContract(render({ ...current, ...bad })),
      ).toThrow();
    expect(() =>
      parseHostedContract("x".repeat(HOSTED_CONTRACT_MAX_BYTES + 1)),
    ).toThrow("size limit");
    expect(() => parseHostedContract("export default {}")).toThrow();
    expect(() =>
      checkHostedContract(current, JSON.stringify(current), current, []),
    ).toThrow("noncanonical JSON");
  });
});
