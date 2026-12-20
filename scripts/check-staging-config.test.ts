import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const raw = readFileSync(
  join(root, "apps/server/wrangler.staging.jsonc"),
  "utf8",
);
// Strip // and /* */ comments outside strings.
const strip = (s: string) =>
  s.replace(
    /("(?:\\.|[^"\\])*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g,
    (_m, str) => str ?? "",
  );
// biome-ignore lint/suspicious/noExplicitAny: untyped wrangler config
const cfg: any = JSON.parse(strip(raw));
const env = cfg.env.staging;

/*
 * Invariants instead of pinned values (what changed and why):
 * - D1 database_id / KV id / CF_ACCOUNT_ID / OWNER_EMAIL / team domain /
 *   ACCESS_CLIENT_ID: concrete ids change when resources are recreated ->
 *   matched by shape (uuid / 32 hex / email / hostname).
 * - Bindings (d1, r2, kv, durable objects, ratelimits, migrations): found by
 *   binding name instead of array index / exact list, so new bindings can be
 *   added. Binding names stay pinned.
 * - assets: toMatchObject; binding + run_worker_first:true pinned, directory
 *   and not_found_handling free to change.
 * - ratelimit namespace_id: shape only (digits).
 * - vars: exact object -> required keys + pinned ENVIRONMENT/hosts, plus an
 *   explicit "no secret-looking var names" check so the former
 *   exact-equality no-secrets guarantee is not weakened.
 * Kept as contracts: name, routes/hosts, workers_dev/preview_urls off,
 * nodejs_compat, binding names, ENVIRONMENT=production, run_worker_first,
 * the cron, RL_ANON limit 30 / period 60 (spec: 30 writes/min/anon IP).
 */
const by = <T>(xs: T[], key: string, v: string): T | undefined =>
  // biome-ignore lint/suspicious/noExplicitAny: untyped
  xs.find((x: any) => x[key] === v);

describe("wrangler.staging.jsonc env.staging", () => {
  it("keeps name and custom domains", () => {
    expect(env.name).toBe("open-artifacts-staging");
    expect(env.routes.map((r: { pattern: string }) => r.pattern)).toEqual(
      expect.arrayContaining([
        "staging.open-artifacts.com",
        "staging-content.open-artifacts.com",
      ]),
    );
  });
  it("serves every SITE_HOSTS entry on its own custom domain (#3313)", () => {
    const sites = String(env.vars.SITE_HOSTS ?? "")
      .split(",")
      .filter(Boolean);
    const domains = env.routes
      .filter((r: { custom_domain?: boolean }) => r.custom_domain)
      .map((r: { pattern: string }) => r.pattern);
    expect(sites).toEqual(["staging-blog.open-artifacts.com"]);
    for (const h of sites) expect(domains).toContain(h);
    expect(sites).not.toContain(env.vars.APP_HOST);
    expect(sites).not.toContain(env.vars.CONTENT_HOST);
  });
  it("keeps workers.dev and preview URLs off", () => {
    expect(env.workers_dev).toBe(false);
    expect(env.preview_urls).toBe(false);
  });
  it("enables nodejs_compat and global_fetch_strictly_public (required for OAuth CIMD)", () => {
    const flags = env.compatibility_flags ?? cfg.compatibility_flags;
    expect(flags).toContain("nodejs_compat");
    expect(flags).toContain("global_fetch_strictly_public");
    for (const file of [
      "apps/server/wrangler.template.jsonc",
      "apps/server/wrangler.test.jsonc",
    ]) {
      const parsed = JSON.parse(strip(readFileSync(join(root, file), "utf8")));
      expect(parsed.compatibility_flags, file).toContain("nodejs_compat");
      expect(parsed.compatibility_flags, file).toContain(
        "global_fetch_strictly_public",
      );
    }
  });
  it("binds D1 DB, R2 FILES, KV OAUTH_KV", () => {
    expect(by(env.d1_databases, "binding", "DB")).toMatchObject({
      database_id: expect.stringMatching(/^[0-9a-f-]{36}$/),
    });
    expect(by(env.r2_buckets, "binding", "FILES")).toMatchObject({
      bucket_name: "open-artifacts-staging",
    });
    expect(by(env.kv_namespaces, "binding", "OAUTH_KV")).toMatchObject({
      id: expect.stringMatching(/^[0-9a-f]{32}$/),
    });
  });
  it("binds the ArtifactRuntime durable object with sqlite migration", () => {
    expect(env.durable_objects.bindings).toEqual(
      expect.arrayContaining([
        { name: "ARTIFACT_RUNTIME", class_name: "ArtifactRuntime" },
      ]),
    );
    // biome-ignore lint/suspicious/noExplicitAny: untyped
    const sqlite = env.migrations.flatMap(
      (m: any) => m.new_sqlite_classes ?? [],
    );
    expect(sqlite).toContain("ArtifactRuntime");
  });
  it("binds ASSETS with run_worker_first true", () => {
    expect(env.assets).toMatchObject({
      binding: "ASSETS",
      run_worker_first: true,
    });
  });
  it("binds BROWSER (Browser Run) in staging and the setup template", () => {
    expect(env.browser).toEqual({ binding: "BROWSER" });
    const tpl = JSON.parse(
      strip(
        readFileSync(join(root, "apps/server/wrangler.template.jsonc"), "utf8"),
      ),
    );
    expect(tpl.browser).toEqual({ binding: "BROWSER" });
  });
  it("binds EMAIL (send_email) and sends from the onboarded staging domain", () => {
    expect(env.send_email).toEqual([{ name: "EMAIL" }]);
    expect(env.vars.EMAIL_FROM).toBe("noreply@mail.open-artifacts.com");
  });
  it("turns server-side thumbnails on (Paid only) with BROWSER", () => {
    expect(env.vars.SERVER_THUMBNAILS).toBe("on");
    expect(env.browser).toEqual({ binding: "BROWSER" });
    const tpl = JSON.parse(
      readFileSync(join(root, "apps/server/wrangler.template.jsonc"), "utf8"),
    );
    expect(tpl.vars.SERVER_THUMBNAILS).toBe("on");
  });
  it("keeps every app log line on staging, but no invocation logs (they record URLs: role confirm links, #1372); the template the same", () => {
    expect(env.observability).toEqual({
      enabled: true,
      head_sampling_rate: 1,
      logs: { enabled: true, invocation_logs: false },
    });
    const tpl = JSON.parse(
      readFileSync(join(root, "apps/server/wrangler.template.jsonc"), "utf8"),
    );
    // Self-hosts keep the app's own lines but no per-request invocation logs
    // (which would record every URL), as hosted installs do.
    expect(tpl.observability).toEqual({
      enabled: true,
      logs: { enabled: true, invocation_logs: false },
    });
  });
  it("runs staging with PLAN=paid (the account is on Workers Paid)", () => {
    expect(env.vars.PLAN).toBe("paid");
  });
  it("keeps the setup template strict JSON (e2e fixtures JSON.parse it)", () => {
    const raw = readFileSync(
      join(root, "apps/server/wrangler.template.jsonc"),
      "utf8",
    );
    expect(() => JSON.parse(raw)).not.toThrow();
  });
  it("binds RL_ANON ratelimit", () => {
    const rl = by(env.ratelimits, "name", "RL_ANON") as {
      namespace_id: string;
      simple: { limit: number; period: number };
    };
    expect(rl).toBeDefined();
    expect(rl.namespace_id).toMatch(/^\d+$/);
    // Spec: 30 writes per minute per anonymous IP.
    expect(rl.simple).toEqual({ limit: 30, period: 60 });
  });
  it("schedules recovery every two minutes in staging and self-hosted setup (#3885, #4452)", () => {
    expect(env.triggers.crons).toContain("*/2 * * * *");
    const tpl = JSON.parse(
      readFileSync(join(root, "apps/server/wrangler.template.jsonc"), "utf8"),
    );
    expect(tpl.triggers.crons).toEqual(["*/2 * * * *"]);
  });
  it("has the expected vars and no secrets", () => {
    const { ACCESS_CLIENT_ID, ...vars } = env.vars;
    expect(vars).toMatchObject({
      ENVIRONMENT: "production",
      APP_HOST: "staging.open-artifacts.com",
      CONTENT_HOST: "staging-content.open-artifacts.com",
      ACCESS_TEAM_DOMAIN: expect.stringMatching(/\.cloudflareaccess\.com$/),
      CF_ACCOUNT_ID: expect.stringMatching(/^[0-9a-f]{32}$/),
    });
    // #1084: OWNER_EMAIL is the owner's address, never committed: the
    // deploy passes it with --var from the OA_OWNER_EMAIL secret.
    expect(vars).not.toHaveProperty("OWNER_EMAIL");
    const wf = readFileSync(
      join(root, ".github/workflows/deploy-staging.yml"),
      "utf8",
    );
    expect(wf).toContain('--var "OWNER_EMAIL:$OA_OWNER_EMAIL"');
    expect(wf).toContain("OA_OWNER_EMAIL: ${{ secrets.OA_OWNER_EMAIL }}");
    // Only ACCESS_CLIENT_ID (a public id) may look credential-like.
    expect(
      Object.keys(vars).filter((k) =>
        /SECRET|TOKEN|PASSWORD|PRIVATE|SIGNING/.test(k),
      ),
    ).toEqual([]);
    expect(ACCESS_CLIENT_ID).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("staging Durable Objects", () => {
  // A class must exist one release before anything binds it (the P1 rule):
  // every bound class is migrated, and every migrated class is exported by the
  // server entry (a migration for a class the server doesn't export fails the
  // staging deploy, so this config can't land before the class does).
  const entry = readFileSync(join(root, "apps/server", cfg.main), "utf8");
  // biome-ignore lint/suspicious/noExplicitAny: untyped wrangler config
  const bound: string[] = env.durable_objects.bindings.map(
    (b: any) => b.class_name,
  );
  // biome-ignore lint/suspicious/noExplicitAny: untyped wrangler config
  const migrated: string[] = env.migrations.flatMap((m: any) => [
    ...(m.new_sqlite_classes ?? []),
    ...(m.new_classes ?? []),
  ]);
  it("every bound class is migrated", () => {
    for (const c of bound) expect(migrated, c).toContain(c);
  });
  for (const name of migrated)
    it(`the server entry exports ${name}`, () => {
      expect(entry).toMatch(
        new RegExp(
          `export\\s+(?:class\\s+${name}\\b|\\{[^}]*\\b${name}\\b[^}]*\\})`,
        ),
      );
    });
});

describe("staging DirectorySync (P3 T13a #571 tag v3, bound with T13 #575)", () => {
  it("adds DirectorySync in migration v3, after v2 (UserPresence)", () => {
    // biome-ignore lint/suspicious/noExplicitAny: untyped wrangler config
    const tags = env.migrations.map((m: any) => m.tag);
    expect(tags.slice(0, 3)).toEqual(["v1", "v2", "v3"]);
    expect(env.migrations[2]).toEqual({
      tag: "v3",
      new_sqlite_classes: ["DirectorySync"],
    });
  });
  it("binds DIRECTORY_SYNC to DirectorySync with its first user (#575), one release after v3 (0.46.0)", () => {
    expect(env.durable_objects.bindings).toContainEqual({
      name: "DIRECTORY_SYNC",
      class_name: "DirectorySync",
    });
  });
  it("binds RL_DIRECTORY (30/60 s) on its own namespace (#575)", () => {
    const rl = by(env.ratelimits, "name", "RL_DIRECTORY") as {
      namespace_id: string;
      simple: unknown;
    };
    expect(rl).toBeDefined();
    expect(rl.namespace_id).toBe("1003");
    expect(rl.simple).toEqual({ limit: 30, period: 60 });
    const ids = (env.ratelimits as { namespace_id: string }[]).map(
      (r) => r.namespace_id,
    );
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe("staging UserPresence (P3 T7a #502, T7b #503)", () => {
  it("adds UserPresence in migration v2, after v1 (ArtifactRuntime)", () => {
    // biome-ignore lint/suspicious/noExplicitAny: untyped wrangler config
    const tags = env.migrations.map((m: any) => m.tag);
    expect(tags.slice(0, 2)).toEqual(["v1", "v2"]);
    expect(env.migrations[1]).toEqual({
      tag: "v2",
      new_sqlite_classes: ["UserPresence"],
    });
  });
  it("binds USER_PRESENCE to UserPresence (T7b, #503), one release after v2", () => {
    expect(env.durable_objects.bindings).toContainEqual({
      name: "USER_PRESENCE",
      class_name: "UserPresence",
    });
  });
});

describe("BusHub (#1291 tag v4, shipped unbound in 0.109.0; bound by #1315)", () => {
  const read = (f: string) =>
    JSON.parse(strip(readFileSync(join(root, "apps/server", f), "utf8")));
  // Every server config: the install template (self-host setup and the
  // hosted release both render it), staging, and the test pool.
  for (const [name, c] of [
    ["staging", env],
    ["template", read("wrangler.template.jsonc")],
    ["test", read("wrangler.test.jsonc")],
  ] as const) {
    it(`${name}: tag v4 adds BusHub after v3, and BUS_HUB binds it`, () => {
      // biome-ignore lint/suspicious/noExplicitAny: untyped wrangler config
      const tags = c.migrations.map((m: any) => m.tag);
      expect(tags.slice(0, 4)).toEqual(["v1", "v2", "v3", "v4"]);
      expect(c.migrations[3]).toEqual({
        tag: "v4",
        new_sqlite_classes: ["BusHub"],
      });
      expect(c.durable_objects.bindings).toContainEqual({
        name: "BUS_HUB",
        class_name: "BusHub",
      });
    });
    it(`${name}: no migration deletes, renames or transfers BusHub`, () => {
      for (const m of c.migrations as Record<string, unknown>[])
        for (const k of [
          "deleted_classes",
          "renamed_classes",
          "transferred_classes",
        ])
          expect(JSON.stringify(m[k] ?? []), `${m.tag} ${k}`).not.toContain(
            "BusHub",
          );
    });
  }
});

describe("DocRoom (#1100 tag v5, ships unbound; the doc route binds DOC_ROOM later)", () => {
  const read = (f: string) =>
    JSON.parse(strip(readFileSync(join(root, "apps/server", f), "utf8")));
  for (const [name, c] of [
    ["staging", env],
    ["template", read("wrangler.template.jsonc")],
    ["test", read("wrangler.test.jsonc")],
  ] as const) {
    it(`${name}: tag v5 adds DocRoom after v4`, () => {
      // biome-ignore lint/suspicious/noExplicitAny: untyped wrangler config
      const tags = c.migrations.map((m: any) => m.tag);
      expect(tags.slice(0, 5)).toEqual(["v1", "v2", "v3", "v4", "v5"]);
      expect(c.migrations[4]).toEqual({
        tag: "v5",
        new_sqlite_classes: ["DocRoom"],
      });
    });
    it(`${name}: no migration deletes, renames or transfers DocRoom`, () => {
      for (const m of c.migrations as Record<string, unknown>[])
        for (const k of [
          "deleted_classes",
          "renamed_classes",
          "transferred_classes",
        ])
          expect(JSON.stringify(m[k] ?? []), `${m.tag} ${k}`).not.toContain(
            "DocRoom",
          );
    });
  }
});

describe("StreamHub (#1315 tag v6, shipped unbound in 0.372.3)", () => {
  const read = (f: string) =>
    JSON.parse(strip(readFileSync(join(root, "apps/server", f), "utf8")));
  for (const [name, c] of [
    ["staging", env],
    ["template", read("wrangler.template.jsonc")],
    ["test", read("wrangler.test.jsonc")],
  ] as const) {
    it(`${name}: tag v6 adds StreamHub after v5, and STREAM_HUB binds it`, () => {
      const tags = c.migrations.map((m: { tag: string }) => m.tag);
      expect(tags.slice(0, 6)).toEqual(["v1", "v2", "v3", "v4", "v5", "v6"]);
      expect(c.migrations[5]).toEqual({
        tag: "v6",
        new_sqlite_classes: ["StreamHub"],
      });
      expect(c.durable_objects.bindings).toContainEqual({
        name: "STREAM_HUB",
        class_name: "StreamHub",
      });
    });
    it(`${name}: no migration deletes, renames or transfers StreamHub`, () => {
      for (const m of c.migrations as Record<string, unknown>[])
        for (const k of [
          "deleted_classes",
          "renamed_classes",
          "transferred_classes",
        ])
          expect(JSON.stringify(m[k] ?? []), `${m.tag} ${k}`).not.toContain(
            "StreamHub",
          );
    });
  }
});

describe("AssistantAgent (#1315 tag v7, unbound bridge)", () => {
  const read = (f: string) =>
    JSON.parse(strip(readFileSync(join(root, "apps/server", f), "utf8")));
  for (const [name, c] of [
    ["staging", env],
    ["template", read("wrangler.template.jsonc")],
    ["test", read("wrangler.test.jsonc")],
  ] as const) {
    it(`${name}: migrates AssistantAgent after v6 and binds it only in tests`, () => {
      expect(c.migrations[5].tag).toBe("v6");
      expect(c.migrations[6]).toEqual({
        tag: "v7",
        new_sqlite_classes: ["AssistantAgent"],
      });
      const bindings = c.durable_objects.bindings;
      if (name === "test") {
        expect(bindings).toContainEqual({
          name: "ASSISTANT_AGENT",
          class_name: "AssistantAgent",
        });
      } else {
        expect(bindings).not.toContainEqual(
          expect.objectContaining({ name: "ASSISTANT_AGENT" }),
        );
        expect(bindings).not.toContainEqual(
          expect.objectContaining({ class_name: "AssistantAgent" }),
        );
      }
    });
    it(`${name}: no migration deletes, renames or transfers AssistantAgent`, () => {
      for (const m of c.migrations as Record<string, unknown>[])
        for (const k of [
          "deleted_classes",
          "renamed_classes",
          "transferred_classes",
        ])
          expect(JSON.stringify(m[k] ?? []), `${m.tag} ${k}`).not.toContain(
            "AssistantAgent",
          );
    });
  }
});

describe("DOCS_PREVIEW is an unsupported preview", () => {
  // A plain runtime var that opens doc creation (docCreationOpen), also in a
  // release bundle. This repo's public configs and setup steps must not set it
  // (the cloud deploy and provisioner refuse it on prod installs).
  const VAR = /(?<![A-Z_])DOCS_PREVIEW(?![A-Z_])/;
  const files = [
    "apps/server/wrangler.template.jsonc",
    "apps/server/wrangler.test.jsonc",
    "apps/auth-broker/wrangler.jsonc",
    "apps/directory-broker/wrangler.jsonc",
    "apps/landing/wrangler.jsonc",
    "apps/demo-ops/wrangler.jsonc",
  ];
  for (const f of files)
    it(`${f} does not set the DOCS_PREVIEW var`, () => {
      expect(readFileSync(join(root, f), "utf8")).not.toMatch(VAR);
    });
  it("the self-host setup writes no DOCS_PREVIEW", () => {
    const dir = join(root, "scripts/setup/src");
    const walk = (d: string): string[] =>
      readdirSync(d, { withFileTypes: true }).flatMap((e) =>
        e.isDirectory()
          ? walk(join(d, e.name))
          : e.name.endsWith(".ts")
            ? [join(d, e.name)]
            : [],
      );
    for (const f of walk(dir))
      expect(readFileSync(f, "utf8"), f).not.toMatch(VAR);
  });
  it("the staging config sets it only to 1, if at all", () => {
    const v = env.vars?.DOCS_PREVIEW;
    expect(v === undefined || v === "1").toBe(true);
  });
});
