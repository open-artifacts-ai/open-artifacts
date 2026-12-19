import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import {
  INTERACTIVE_ROUTES,
  ROUTE_POLICY,
} from "../../apps/server/src/auth/route-policy-table.ts";
import { parseTemplate } from "../../packages/bundle/src/template.ts";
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
import { rateKeyUses } from "./hosted-rate-keys.ts";
import { hostedTemplate } from "./hosted-template.ts";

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

  it("names the missing bus send row even after regeneration", () => {
    const old = structuredClone(current);
    delete old.rateLimits.busSend;
    const change = "add rateLimits busSend";
    unreviewed(old, current, change);
    expect(current.rateLimits.busSend).toEqual({
      prefix: "bus-send:ip:",
      scope: "ip",
      routes: ["POST /bus/send"],
      binding: "RL_ANON",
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
        'export const RL_KEYS = { send: "bus-send:ip:" } as const;',
        "bus-send:ip:",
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
        "db.select().limit(42); rl.limit({key: RATE_PREFIX.busSend + ip});",
      ),
    ).toEqual(new Set(["busSend"]));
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
      "busSend",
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

  it("names an unclassified migration, a new class before binding, and a hook refusal", () => {
    const sql = structuredClone(current);
    const dir = mkdtempSync(join(tmpdir(), "hosted-migrations-"));
    try {
      writeFileSync(join(dir, "9999_unclassified.sql"), "DROP TABLE example;");
      Object.assign(sql.migrations, migrationIds(dir));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    expect(sql.migrations["9999_unclassified.sql"]).toBe("unmarked");
    unreviewed(current, sql, "add migrations 9999_unclassified.sql");
    const next = structuredClone(current);
    next.durableObjects.NextRoom = { tag: "v7", storage: "sqlite" };
    unreviewed(current, next, "add durableObjects NextRoom");
    const hook = structuredClone(current);
    hook.hookRefusals.push("another_refusal");
    unreviewed(current, hook, "add hookRefusals another_refusal");
    expect(() =>
      hostedTemplate(
        '{"migrations":[{"tag":"v7","deleted_classes":["DocRoom"]}]}',
      ),
    ).toThrow("unclassified Durable Object migration");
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
    const bus = current.rateLimits.busSend;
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
