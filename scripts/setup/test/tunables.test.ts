import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { HELP, run } from "../src/index.ts";
import { applyTunables, renderConfig } from "../src/steps/resources.ts";
import {
  normalizeVar,
  parseVarFlags,
  resolveVars,
  TUNABLES,
} from "../src/tunables.ts";
import { ROOT, STATE } from "./fakes.ts";
import { app, HOSTS, POLICY, world } from "./world.ts";

const CONFIG = join(ROOT, "apps/server/wrangler.jsonc");
const TEMPLATE = readFileSync(
  join(import.meta.dirname, "../../../apps/server/wrangler.template.jsonc"),
  "utf8",
);
const ID = "3mQ7vK2xN8pRtYw5";
type W = ReturnType<typeof world>;
const cfgVars = (w: W) => JSON.parse(w.files.get(CONFIG) ?? "").vars;
const line = (w: W, s: string) =>
  w.lines.map((l) => JSON.parse(l)).find((j) => j.step === s);
const err = (name: string, value: string) => {
  try {
    parseVarFlags([`${name}=${value}`]);
  } catch (e) {
    return (e as Error).message;
  }
};

describe("validators", () => {
  it("the allowlist matches the shared tunables", () => {
    expect(Object.keys(TUNABLES).sort()).toEqual([
      "AI_GATEWAY_ID",
      "ANON_WRITES_PER_MIN",
      "AUDIT_TEAM_WINDOW_DAYS",
      "DATA_DAILY_WRITES",
      "DATA_DOC_BYTES",
      "EMBED_ALLOW_SAME_SITE",
      "EMBED_ORIGINS",
      "FLAG_OVERRIDES",
      "FREE_DATA_DAILY_WRITES",
      "FREE_DATA_DAILY_WRITES_TOTAL",
      "FREE_DATA_DOCS",
      "FREE_STORAGE_BYTES",
      "OAUTH_STORE",
      "PUBLIC_HOME",
      "SITE_HOSTS",
    ]);
  });

  it("AUDIT_TEAM_WINDOW_DAYS: integer 0..400, or empty to clear", () => {
    expect(err("AUDIT_TEAM_WINDOW_DAYS", "0")).toBeUndefined();
    expect(err("AUDIT_TEAM_WINDOW_DAYS", "30")).toBeUndefined();
    expect(err("AUDIT_TEAM_WINDOW_DAYS", "400")).toBeUndefined();
    expect(err("AUDIT_TEAM_WINDOW_DAYS", "")).toBeUndefined();
    for (const bad of ["-1", "401", "01", "abc"])
      expect(err("AUDIT_TEAM_WINDOW_DAYS", bad), bad).toMatch(
        /AUDIT_TEAM_WINDOW_DAYS/,
      );
  });

  it("OAUTH_STORE: kv, dual, d1, or empty to clear", () => {
    for (const ok of ["kv", "dual", "d1", ""])
      expect(err("OAUTH_STORE", ok), ok).toBeUndefined();
    for (const bad of [
      "invalid",
      "D1",
      "DUAL",
      "KV",
      "d2",
      "sqlite",
      " 1",
      "kv,d1",
    ])
      expect(err("OAUTH_STORE", bad), bad).toMatch(/OAUTH_STORE/);
  });

  it("PUBLIC_HOME: an artifact id, or empty to clear", () => {
    expect(err("PUBLIC_HOME", ID)).toBeUndefined();
    expect(err("PUBLIC_HOME", "")).toBeUndefined();
    expect(err("PUBLIC_HOME", "short")).toMatch(/PUBLIC_HOME/);
    expect(err("PUBLIC_HOME", `${ID}0`)).toMatch(/PUBLIC_HOME/);
  });

  it("SITE_HOSTS: bare lowercase hostnames, no scheme or port", () => {
    expect(err("SITE_HOSTS", "blog.open-artifacts.com")).toBeUndefined();
    expect(
      err("SITE_HOSTS", "blog.example.com,docs.example.com"),
    ).toBeUndefined();
    expect(err("SITE_HOSTS", "")).toBeUndefined();
    for (const bad of [
      "https://blog.example.com",
      "blog.example.com/blog",
      "blog.example.com:8443",
      "Blog.Example.com",
      "blog example.com",
      ",blog.example.com",
    ])
      expect(err("SITE_HOSTS", bad), bad).toMatch(/SITE_HOSTS/);
  });

  it("EMBED_ORIGINS: https origins only, no paths or wildcards", () => {
    expect(err("EMBED_ORIGINS", "https://a.example.com")).toBeUndefined();
    expect(
      err("EMBED_ORIGINS", "https://a.example.com,https://b.test:8443"),
    ).toBeUndefined();
    expect(err("EMBED_ORIGINS", "")).toBeUndefined();
    for (const bad of [
      "http://a.example.com",
      "https://a.example.com/",
      "https://a.example.com/x",
      "https://*.example.com",
      "a.example.com",
      "https://a.example.com,",
      "https://a.example.com, https://b.test",
      "https://a.example.com?x=1",
      "https://user@a.example.com",
    ])
      expect(err("EMBED_ORIGINS", bad), bad).toMatch(/EMBED_ORIGINS/);
  });

  it("EMBED_ALLOW_SAME_SITE: exactly 1, or empty to clear", () => {
    expect(err("EMBED_ALLOW_SAME_SITE", "1")).toBeUndefined();
    expect(err("EMBED_ALLOW_SAME_SITE", "")).toBeUndefined();
    for (const bad of ["0", "true", "on", "11", " 1", "yes"])
      expect(err("EMBED_ALLOW_SAME_SITE", bad), bad).toMatch(
        /EMBED_ALLOW_SAME_SITE/,
      );
  });

  it("EMBED_ALLOW_SAME_SITE renders as a string var", () => {
    const text = applyTunables('{\n  "vars": {\n    "PLAN": "free"\n  }\n}', {
      EMBED_ALLOW_SAME_SITE: "1",
    });
    expect(JSON.parse(text).vars.EMBED_ALLOW_SAME_SITE).toBe("1");
  });

  it("ANON_WRITES_PER_MIN: an integer 1 to 600", () => {
    for (const ok of ["1", "120", "600"])
      expect(err("ANON_WRITES_PER_MIN", ok)).toBeUndefined();
    for (const bad of ["0", "601", "-1", "1.5", "abc", " 5", "1e2"])
      expect(err("ANON_WRITES_PER_MIN", bad), bad).toMatch(
        /ANON_WRITES_PER_MIN/,
      );
  });

  it("DATA_DOC_BYTES and DATA_DAILY_WRITES: positive integers", () => {
    for (const n of ["DATA_DOC_BYTES", "DATA_DAILY_WRITES"]) {
      expect(err(n, "262144")).toBeUndefined();
      for (const bad of ["0", "-3", "1.5", "x", "01x"])
        expect(err(n, bad), `${n}=${bad}`).toMatch(new RegExp(n));
    }
  });

  it("the free-plan caps: positive integers up to 2^53-1", () => {
    for (const n of [
      "FREE_STORAGE_BYTES",
      "FREE_DATA_DOCS",
      "FREE_DATA_DAILY_WRITES",
      "FREE_DATA_DAILY_WRITES_TOTAL",
    ]) {
      for (const ok of ["1", String(2 ** 53 - 1)])
        expect(err(n, ok), `${n}=${ok}`).toBeUndefined();
      for (const bad of ["0", "-1", "1.5", String(2 ** 53)])
        expect(err(n, bad), `${n}=${bad}`).toMatch(new RegExp(n));
    }
  });

  it("every var can be cleared with an empty value", () => {
    for (const n of Object.keys(TUNABLES))
      expect(err(n, ""), n).toBeUndefined();
  });

  it("an unknown name or a missing = is rejected, naming the allowed vars", () => {
    expect(err("PLAN", "paid")).toMatch(/unknown.*PLAN.*PUBLIC_HOME/s);
    expect(() => parseVarFlags(["PUBLIC_HOME"])).toThrow(/NAME=value/);
    expect(() => parseVarFlags(["=x"])).toThrow();
  });

  it("parses repeated flags; the last one for a name wins; values may hold =", () => {
    expect(
      parseVarFlags(["ANON_WRITES_PER_MIN=5", "ANON_WRITES_PER_MIN=7"]),
    ).toEqual({ ANON_WRITES_PER_MIN: "7" });
    expect(parseVarFlags(undefined)).toEqual({});
  });
});

describe("resolveVars precedence", () => {
  const live = {
    PUBLIC_HOME: ID,
    ANON_WRITES_PER_MIN: "50",
    DATA_DOC_BYTES: "1000",
  };
  it("flag, then state, then live, then nothing", () => {
    const r = resolveVars({
      flags: { PUBLIC_HOME: "" },
      state: { ANON_WRITES_PER_MIN: "120" },
      live,
    });
    expect(r.values).toEqual({
      PUBLIC_HOME: "",
      ANON_WRITES_PER_MIN: "120",
      DATA_DOC_BYTES: "1000",
    });
  });

  it("notes only the values kept from the live Worker", () => {
    const r = resolveVars({
      flags: { PUBLIC_HOME: "" },
      state: { ANON_WRITES_PER_MIN: "120" },
      live,
    });
    expect(r.kept).toEqual(["DATA_DOC_BYTES=1000"]);
  });

  it("an empty flag clears even a live and a saved value", () => {
    const r = resolveVars({
      flags: { PUBLIC_HOME: "" },
      state: { PUBLIC_HOME: "abc" },
      live,
    });
    expect(r.values.PUBLIC_HOME).toBe("");
    expect(r.kept).not.toContain(`PUBLIC_HOME=${ID}`);
  });

  it("a saved empty value beats live; names outside the allowlist are ignored", () => {
    const r = resolveVars({
      flags: {},
      state: { PUBLIC_HOME: "" },
      live: { ...live, PLAN: "paid" },
    });
    expect(r.values.PUBLIC_HOME).toBe("");
    expect(r.values).not.toHaveProperty("PLAN");
  });
});

describe("SITE_HOSTS normalization", () => {
  it("lowercases, trims and de-duplicates", () => {
    expect(
      normalizeVar(
        "SITE_HOSTS",
        " Blog.Example.com , docs.example.com,blog.example.com ",
      ),
    ).toBe("blog.example.com,docs.example.com");
    expect(normalizeVar("SITE_HOSTS", "")).toBe("");
  });
});

describe("EMBED_ORIGINS normalization", () => {
  it("lowercases hosts, drops :443, dedupes, keeps order", () => {
    expect(
      parseVarFlags([
        "EMBED_ORIGINS=https://A.Example.com:443,https://b.test:8443,https://a.example.com",
      ]).EMBED_ORIGINS,
    ).toBe("https://a.example.com,https://b.test:8443");
    expect(normalizeVar("EMBED_ORIGINS", "https://x.test:0443")).toBe(
      "https://x.test",
    );
    expect(normalizeVar("PUBLIC_HOME", "AbC")).toBe("AbC");
  });

  it("ports must be 1 to 65535", () => {
    for (const bad of ["0", "65536", "99999"])
      expect(err("EMBED_ORIGINS", `https://a.test:${bad}`), bad).toMatch(
        /EMBED_ORIGINS/,
      );
    expect(err("EMBED_ORIGINS", "https://a.test:65535")).toBeUndefined();
    expect(err("EMBED_ORIGINS", "https://a.test:1")).toBeUndefined();
  });

  it("saved and live values render normalized too", () => {
    const r = resolveVars({
      flags: {},
      state: { EMBED_ORIGINS: "https://A.test:443,https://a.test" },
      live: {},
    });
    expect(r.values.EMBED_ORIGINS).toBe("https://a.test");
  });
});

describe("saved values are re-validated", () => {
  it("drops an invalid saved value and falls back to live, then nothing", () => {
    const r = resolveVars({
      flags: {},
      state: { ANON_WRITES_PER_MIN: "9999", DATA_DOC_BYTES: "x" },
      live: { ANON_WRITES_PER_MIN: "60" },
    });
    expect(r.values).toEqual({ ANON_WRITES_PER_MIN: "60" });
    expect(r.ignoredSaved.sort()).toEqual([
      "ANON_WRITES_PER_MIN",
      "DATA_DOC_BYTES",
    ]);
    expect(r.kept).toEqual(["ANON_WRITES_PER_MIN=60"]);
  });

  it("setup notes 'ignored invalid saved NAME'", async () => {
    const w = world();
    await run(HOSTS, w.deps, ROOT);
    const st = w.state();
    st.vars = { ANON_WRITES_PER_MIN: "0" };
    w.files.set(STATE, JSON.stringify(st));
    w.lines.length = 0;
    expect(await run([...HOSTS, "--upgrade"], w.deps, ROOT)).toBe(0);
    expect(line(w, "deploy").message).toContain(
      "ignored invalid saved ANON_WRITES_PER_MIN",
    );
    expect(cfgVars(w).ANON_WRITES_PER_MIN ?? "").toBe("");
  });
});

describe("unreadable live vars", () => {
  it("warns naming the allowlisted vars not in state or flags", async () => {
    const w2 = world({ settingsFail: true });
    const code = await run(
      [...HOSTS, "--plan", "free", "--var", "ANON_WRITES_PER_MIN=5"],
      w2.deps,
      ROOT,
    );
    const msg = (line(w2, "deploy") ?? {}).message ?? w2.lines.join("\n");
    expect(msg).toContain("could not read live vars; dashboard-set");
    expect(msg).toContain("PUBLIC_HOME");
    expect(msg).not.toMatch(/dashboard-set[^;]*ANON_WRITES_PER_MIN/);
    expect(code).toBeDefined();
  });
});

describe("live values are validated", () => {
  it("drops an invalid live value, reports it, and falls back", () => {
    const r = resolveVars({
      flags: {},
      state: {},
      live: {
        ANON_WRITES_PER_MIN: "9999",
        PUBLIC_HOME: "nope",
        DATA_DOC_BYTES: "5",
      },
    });
    expect(r.values).toEqual({ DATA_DOC_BYTES: "5" });
    expect(r.ignored.sort()).toEqual(["ANON_WRITES_PER_MIN", "PUBLIC_HOME"]);
    expect(r.kept).toEqual(["DATA_DOC_BYTES=5"]);
  });

  it("a saved value still beats an invalid live one, with no note needed for it", () => {
    const r = resolveVars({
      flags: {},
      state: { ANON_WRITES_PER_MIN: "5" },
      live: { ANON_WRITES_PER_MIN: "x" },
    });
    expect(r.values.ANON_WRITES_PER_MIN).toBe("5");
  });

  it("setup notes 'ignored invalid live NAME' and does not render it", async () => {
    const w = world({
      workerBindings: [
        { type: "plain_text", name: "ANON_WRITES_PER_MIN", text: "9999" },
      ],
    });
    expect(await run(HOSTS, w.deps, ROOT)).toBe(0);
    expect(line(w, "deploy").message).toContain(
      "ignored invalid live ANON_WRITES_PER_MIN",
    );
    expect(cfgVars(w).ANON_WRITES_PER_MIN ?? "").toBe("");
  });
});

describe("renderConfig tunables", () => {
  const lastVar = `{
  "name": "x",
  "vars": {
    "ENVIRONMENT": "production",
    "PLAN": "free",
    "PUBLIC_HOME": ""
  }
}`;
  it("keeps strict JSON when a tunable is the last var: set, then cleared", () => {
    const set = applyTunables(lastVar, { PUBLIC_HOME: ID });
    expect(JSON.parse(set).vars.PUBLIC_HOME).toBe(ID);
    const set2 = applyTunables(set, { PUBLIC_HOME: "" });
    expect(JSON.parse(set2).vars).toEqual({
      ENVIRONMENT: "production",
      PLAN: "free",
    });
    const added = applyTunables(lastVar, { EMBED_ORIGINS: "https://a.test" });
    expect(JSON.parse(added).vars.EMBED_ORIGINS).toBe("https://a.test");
    expect(JSON.parse(added).vars.PUBLIC_HOME).toBe("");
  });

  it("leaves the text alone with nothing to set", () => {
    expect(applyTunables(lastVar, {})).toBe(lastVar);
  });

  const vars = {
    WORKER_NAME: "w",
    APP_HOST: "a.example.com",
    CONTENT_HOST: "c.example.com",
    OWNER_EMAIL: "o@example.com",
    D1_NAME: "d",
    D1_ID: "d1",
    R2_BUCKET: "r",
    KV_ID: "k",
    CF_ACCOUNT_ID: "acc",
    ACCESS_TEAM_DOMAIN: "t",
    ACCESS_CLIENT_ID: "c",
  };
  it("renders set values into vars as strings, as strict JSON", () => {
    const text = renderConfig(TEMPLATE, vars, true, false, "free", {
      PUBLIC_HOME: ID,
      ANON_WRITES_PER_MIN: "120",
    });
    const v = JSON.parse(text).vars;
    expect(v.PUBLIC_HOME).toBe(ID);
    expect(v.ANON_WRITES_PER_MIN).toBe("120");
    expect(v.ENVIRONMENT).toBe("production");
  });

  it("an empty value is not rendered, and no tunables leaves the template as is", () => {
    const empty = JSON.parse(
      renderConfig(TEMPLATE, vars, true, false, "free", { PUBLIC_HOME: "" }),
    ).vars;
    expect(empty.PUBLIC_HOME ?? "").toBe("");
    expect(renderConfig(TEMPLATE, vars)).toBe(
      renderConfig(TEMPLATE, vars, true, false, "free", {}),
    );
  });

  it("replaces a template default instead of duplicating the key", () => {
    const t = TEMPLATE.replace(
      '"SERVER_THUMBNAILS": "on",',
      '"SERVER_THUMBNAILS": "on",\n    "PUBLIC_HOME": "",',
    );
    const text = renderConfig(t, vars, true, false, "free", {
      PUBLIC_HOME: ID,
    });
    expect(text.match(/"PUBLIC_HOME"/g)).toHaveLength(1);
    expect(JSON.parse(text).vars.PUBLIC_HOME).toBe(ID);
  });
});

describe("setup --var", () => {
  it("--help documents --var", () => {
    expect(HELP).toContain("--var");
  });

  it("renders the flag into the config, saves it in state.vars and reports it", async () => {
    const w = world();
    const code = await run(
      [
        ...HOSTS,
        "--var",
        `PUBLIC_HOME=${ID}`,
        "--var",
        "ANON_WRITES_PER_MIN=120",
      ],
      w.deps,
      ROOT,
    );
    expect(code).toBe(0);
    expect(cfgVars(w)).toMatchObject({
      PUBLIC_HOME: ID,
      ANON_WRITES_PER_MIN: "120",
    });
    expect(w.state().vars).toEqual({
      PUBLIC_HOME: ID,
      ANON_WRITES_PER_MIN: "120",
    });
    expect(line(w, "deploy").data.vars).toEqual({
      PUBLIC_HOME: ID,
      ANON_WRITES_PER_MIN: "120",
    });
  });

  it("a later run without the flag keeps the saved value", async () => {
    const w = world();
    await run([...HOSTS, "--var", "ANON_WRITES_PER_MIN=120"], w.deps, ROOT);
    expect(await run([...HOSTS, "--upgrade"], w.deps, ROOT)).toBe(0);
    expect(cfgVars(w).ANON_WRITES_PER_MIN).toBe("120");
  });

  it("keeps a live (dashboard-set) value missing from state, with a note", async () => {
    const w = world({
      workerBindings: [{ type: "plain_text", name: "PUBLIC_HOME", text: ID }],
    });
    expect(await run(HOSTS, w.deps, ROOT)).toBe(0);
    expect(cfgVars(w).PUBLIC_HOME).toBe(ID);
    expect(line(w, "deploy").message).toContain(`kept live PUBLIC_HOME=${ID}`);
    expect(w.state().vars).toEqual({ PUBLIC_HOME: ID });
  });

  it("the flag beats the live value, with no kept note", async () => {
    const w = world({
      workerBindings: [
        { type: "plain_text", name: "ANON_WRITES_PER_MIN", text: "50" },
      ],
    });
    await run([...HOSTS, "--var", "ANON_WRITES_PER_MIN=120"], w.deps, ROOT);
    expect(cfgVars(w).ANON_WRITES_PER_MIN).toBe("120");
    expect(line(w, "deploy").message).not.toContain("kept live");
  });

  it("--var NAME= clears a live value", async () => {
    const w = world({
      workerBindings: [{ type: "plain_text", name: "PUBLIC_HOME", text: ID }],
    });
    const code = await run([...HOSTS, "--var", "PUBLIC_HOME="], w.deps, ROOT);
    expect(code).toBe(0);
    expect(cfgVars(w).PUBLIC_HOME ?? "").toBe("");
    expect(line(w, "deploy").data.vars).toBeUndefined();
    expect(w.state().vars).toBeUndefined();
  });

  it("--var NAME= clears a saved value, and it stays cleared", async () => {
    const w = world();
    await run([...HOSTS, "--var", "ANON_WRITES_PER_MIN=120"], w.deps, ROOT);
    const code = await run(
      [...HOSTS, "--var", "ANON_WRITES_PER_MIN="],
      w.deps,
      ROOT,
    );
    expect(code).toBe(0);
    expect(cfgVars(w).ANON_WRITES_PER_MIN ?? "").toBe("");
    expect(w.state().vars).toBeUndefined();
    expect(await run([...HOSTS, "--upgrade"], w.deps, ROOT)).toBe(0);
    expect(cfgVars(w).ANON_WRITES_PER_MIN ?? "").toBe("");
  });

  it("an unknown name or invalid value exits 1 before anything runs", async () => {
    for (const bad of [
      "PLAN=paid",
      "PUBLIC_HOME=nope",
      "ANON_WRITES_PER_MIN=0",
    ]) {
      const w = world();
      expect(await run([...HOSTS, "--var", bad], w.deps, ROOT)).toBe(1);
      expect(w.lines.join("\n")).toContain(bad.split("=")[0]);
      expect(w.ops).toEqual([]);
      expect(w.files.has(STATE)).toBe(false);
    }
  });

  it("--check reports the effective vars on the deploy line", async () => {
    const w = world();
    await run([...HOSTS, "--var", "ANON_WRITES_PER_MIN=120"], w.deps, ROOT);
    w.lines.length = 0;
    await run([...HOSTS, "--check", "--json"], w.deps, ROOT);
    expect(line(w, "deploy").data.vars).toEqual({ ANON_WRITES_PER_MIN: "120" });
  });
});

describe("OAUTH_STORE preservation (#1008)", () => {
  const SECRETS = [
    "ACCESS_CLIENT_SECRET",
    "SESSION_SECRET",
    "CONTENT_SIGNING_KEY",
  ];
  const LIVE_VARS = {
    ENVIRONMENT: "production",
    APP_HOST: "app.example.com",
    CONTENT_HOST: "a.b.usercontent.example.com",
    OWNER_EMAIL: "owner@example.com",
    ACCESS_TEAM_DOMAIN: "team.cloudflareaccess.com",
    ACCESS_CLIENT_ID: "cid-open-artifacts",
  };
  const liveInstall = (oauthStore: string) => {
    const w = world({
      d1: [{ uuid: "d1-live", name: "open-artifacts" }],
      r2: [{ name: "open-artifacts" }],
      kv: [{ id: "kv-live", title: "open-artifacts-oauth" }],
      policies: [POLICY],
      apps: [app("open-artifacts")],
      secrets: SECRETS,
      worker: { ...LIVE_VARS, OAUTH_STORE: oauthStore },
      seed: {
        users: [{ id: "u-owner", email: "owner@example.com", role: "owner" }],
      },
    });
    w.deps.env.OA_ACCESS_TOKEN = "oa-ci";
    return w;
  };

  it("resolveVars never lets stale saved state downgrade or drop live dual or d1", () => {
    expect(
      resolveVars({
        flags: {},
        state: { OAUTH_STORE: "kv" },
        live: { OAUTH_STORE: "dual" },
      }),
    ).toMatchObject({
      values: { OAUTH_STORE: "dual" },
      kept: ["OAUTH_STORE=dual"],
    });
    expect(
      resolveVars({
        flags: {},
        state: { OAUTH_STORE: "" },
        live: { OAUTH_STORE: "dual" },
      }),
    ).toMatchObject({
      values: { OAUTH_STORE: "dual" },
      kept: ["OAUTH_STORE=dual"],
    });
    expect(
      resolveVars({
        flags: {},
        state: { OAUTH_STORE: "dual" },
        live: { OAUTH_STORE: "d1" },
      }),
    ).toMatchObject({
      values: { OAUTH_STORE: "d1" },
      kept: ["OAUTH_STORE=d1"],
    });
    expect(
      resolveVars({
        flags: {},
        state: {},
        live: { OAUTH_STORE: " D1 " },
      }),
    ).toMatchObject({
      values: { OAUTH_STORE: "d1" },
      kept: ["OAUTH_STORE=d1"],
    });
    // Explicit flag still wins when the operator asks to change or clear it.
    expect(
      resolveVars({
        flags: { OAUTH_STORE: "" },
        state: { OAUTH_STORE: "d1" },
        live: { OAUTH_STORE: "d1" },
      }),
    ).toMatchObject({
      values: { OAUTH_STORE: "" },
      kept: [],
    });
    // Live secret_text OAUTH_STORE is preserved (omitted from plain-text vars) despite saved kv state.
    expect(
      resolveVars({
        flags: {},
        state: { OAUTH_STORE: "kv" },
        live: {},
        liveSecrets: new Set(["OAUTH_STORE"]),
      }),
    ).toMatchObject({
      values: { OAUTH_STORE: "" },
      kept: [],
      keptSecrets: ["OAUTH_STORE"],
    });
    // Explicit --var OAUTH_STORE=... still overrides a live secret_text OAUTH_STORE.
    expect(
      resolveVars({
        flags: { OAUTH_STORE: "d1" },
        state: { OAUTH_STORE: "kv" },
        live: {},
        liveSecrets: new Set(["OAUTH_STORE"]),
      }),
    ).toMatchObject({
      values: { OAUTH_STORE: "d1" },
      kept: [],
      keptSecrets: [],
    });
  });

  for (const mode of ["dual", "d1"] as const) {
    it(`stateless --ci --upgrade preserves live OAUTH_STORE=${mode} with no state file and no flag`, async () => {
      const w = liveInstall(mode);
      const argv = [...HOSTS.filter((a) => a !== "--yes"), "--ci", "--upgrade"];
      expect(await run(argv, w.deps, ROOT)).toBe(0);
      expect(w.files.has(STATE)).toBe(false);
      expect(cfgVars(w).OAUTH_STORE).toBe(mode);
      expect(JSON.parse(w.deployed() ?? "").vars.OAUTH_STORE).toBe(mode);
      expect(line(w, "deploy").message).toContain(
        `kept live OAUTH_STORE=${mode}`,
      );
      expect(line(w, "deploy").data.vars).toEqual({ OAUTH_STORE: mode });
    });

    it(`by-name --upgrade preserves live OAUTH_STORE=${mode} with no state file and no flag`, async () => {
      const w = liveInstall(mode);
      const argv = ["--name", "open-artifacts", "--yes", "--json", "--upgrade"];
      expect(await run(argv, w.deps, ROOT)).toBe(0);
      expect(cfgVars(w).OAUTH_STORE).toBe(mode);
      expect(JSON.parse(w.deployed() ?? "").vars.OAUTH_STORE).toBe(mode);
      expect(w.state().vars).toEqual({ OAUTH_STORE: mode });
      expect(line(w, "deploy").message).toContain(
        `kept live OAUTH_STORE=${mode}`,
      );
    });
  }

  it("--check --strict --upgrade (preflight) reports live OAUTH_STORE=d1 with no state file", async () => {
    const w = liveInstall("d1");
    const argv = [
      ...HOSTS.filter((a) => a !== "--yes"),
      "--check",
      "--strict",
      "--upgrade",
    ];
    expect(await run(argv, w.deps, ROOT)).toBe(0);
    expect(w.files.has(STATE)).toBe(false);
    expect(line(w, "deploy").data.vars).toEqual({ OAUTH_STORE: "d1" });
    expect(line(w, "deploy").message).toContain("kept live OAUTH_STORE=d1");
  });

  it("local --upgrade never downgrades live OAUTH_STORE=d1 when saved state still has dual or kv", async () => {
    for (const stale of ["kv", "dual"] as const) {
      const w = liveInstall("d1");
      w.files.set(
        STATE,
        JSON.stringify({
          name: "open-artifacts",
          accountId: "acc1",
          appHost: "app.example.com",
          contentHost: "a.b.usercontent.example.com",
          ownerEmail: "owner@example.com",
          team: false,
          vars: { OAUTH_STORE: stale },
        }),
      );
      expect(await run([...HOSTS, "--upgrade"], w.deps, ROOT)).toBe(0);
      expect(cfgVars(w).OAUTH_STORE).toBe("d1");
      expect(JSON.parse(w.deployed() ?? "").vars.OAUTH_STORE).toBe("d1");
      expect(w.state().vars).toEqual({ OAUTH_STORE: "d1" });
      expect(line(w, "deploy").message).toContain("kept live OAUTH_STORE=d1");
    }
  });

  it("explicit --var OAUTH_STORE=dual and --var OAUTH_STORE=d1 sets it in config and state", async () => {
    const w = world();
    expect(
      await run([...HOSTS, "--var", "OAUTH_STORE=dual"], w.deps, ROOT),
    ).toBe(0);
    expect(cfgVars(w).OAUTH_STORE).toBe("dual");
    expect(JSON.parse(w.deployed() ?? "").vars.OAUTH_STORE).toBe("dual");
    expect(w.state().vars).toEqual({ OAUTH_STORE: "dual" });
    expect(line(w, "deploy").data.vars).toEqual({ OAUTH_STORE: "dual" });

    w.lines.length = 0;
    expect(
      await run(
        [...HOSTS, "--upgrade", "--var", "OAUTH_STORE=d1"],
        w.deps,
        ROOT,
      ),
    ).toBe(0);
    expect(cfgVars(w).OAUTH_STORE).toBe("d1");
    expect(JSON.parse(w.deployed() ?? "").vars.OAUTH_STORE).toBe("d1");
    expect(w.state().vars).toEqual({ OAUTH_STORE: "d1" });
    expect(line(w, "deploy").data.vars).toEqual({ OAUTH_STORE: "d1" });
  });

  it("rejects an invalid --var OAUTH_STORE value cleanly before anything runs", async () => {
    for (const bad of ["bogus", "D1", "sqlite", "kv,d1"]) {
      const w = world();
      expect(
        await run([...HOSTS, "--var", `OAUTH_STORE=${bad}`], w.deps, ROOT),
      ).toBe(1);
      expect(line(w, "args")).toMatchObject({ status: "error" });
      expect(line(w, "args").message).toContain("OAUTH_STORE");
      expect(w.ops).toEqual([]);
      expect(w.files.has(STATE)).toBe(false);
    }
  });

  it("never overwrites or deletes a live secret_text OAUTH_STORE from saved kv state", async () => {
    const w = world({
      d1: [{ uuid: "d1-live", name: "open-artifacts" }],
      r2: [{ name: "open-artifacts" }],
      kv: [{ id: "kv-live", title: "open-artifacts-oauth" }],
      policies: [POLICY],
      apps: [app("open-artifacts")],
      secrets: [...SECRETS, "OAUTH_STORE"],
      worker: { ...LIVE_VARS },
      seed: {
        users: [{ id: "u-owner", email: "owner@example.com", role: "owner" }],
      },
    });
    w.deps.env.OA_ACCESS_TOKEN = "oa-ci";
    w.files.set(
      STATE,
      JSON.stringify({
        name: "open-artifacts",
        accountId: "acc1",
        appHost: "app.example.com",
        contentHost: "a.b.usercontent.example.com",
        ownerEmail: "owner@example.com",
        team: false,
        vars: { OAUTH_STORE: "kv", PUBLIC_HOME: ID },
      }),
    );
    expect(await run([...HOSTS, "--upgrade"], w.deps, ROOT)).toBe(0);
    expect(cfgVars(w).OAUTH_STORE).toBeUndefined();
    expect(cfgVars(w).PUBLIC_HOME).toBe(ID);
    expect(JSON.parse(w.deployed() ?? "").vars.OAUTH_STORE).toBeUndefined();
    expect(w.ops).not.toContain("delete secret OAUTH_STORE");
    expect(w.ops).toContain("deploy");
    expect(line(w, "deploy").message).toContain("kept live OAUTH_STORE secret");
    expect(w.state().vars).toEqual({ PUBLIC_HOME: ID });
  });

  it("refuses to deploy when live OAUTH_STORE cuts over dual->d1 during build", async () => {
    const liveWorker: Record<string, string> = {
      ...LIVE_VARS,
      OAUTH_STORE: "dual",
    };
    const w = world({
      d1: [{ uuid: "d1-live", name: "open-artifacts" }],
      r2: [{ name: "open-artifacts" }],
      kv: [{ id: "kv-live", title: "open-artifacts-oauth" }],
      policies: [POLICY],
      apps: [app("open-artifacts")],
      secrets: SECRETS,
      worker: liveWorker,
      seed: {
        users: [{ id: "u-owner", email: "owner@example.com", role: "owner" }],
      },
    });
    w.deps.env.OA_ACCESS_TOKEN = "oa-ci";
    const origExec = w.deps.exec;
    w.deps.exec = async (cmd, args, opts) => {
      const r = await origExec(cmd, args, opts);
      if (cmd === "pnpm" && args.includes("build")) {
        liveWorker.OAUTH_STORE = "d1";
      }
      return r;
    };
    expect(await run([...HOSTS, "--upgrade"], w.deps, ROOT)).toBe(1);
    expect(line(w, "deploy")).toMatchObject({ status: "error" });
    expect(line(w, "deploy").message).toMatch(
      /refusing to deploy.*live OAUTH_STORE advanced to d1.*OAUTH_STORE=dual.*rerun/s,
    );
    expect(w.ops).not.toContain("deploy");
    expect(w.deployed()).toBeUndefined();
  });

  it("refuses to deploy when live OAUTH_STORE advances kv->dual or becomes secret_text during build", async () => {
    for (const kind of ["dual", "secret"] as const) {
      const liveWorker: Record<string, string> = {
        ...LIVE_VARS,
        OAUTH_STORE: "kv",
      };
      const extraBindings: { type: string; name: string; text?: string }[] = [];
      const w = world({
        d1: [{ uuid: "d1-live", name: "open-artifacts" }],
        r2: [{ name: "open-artifacts" }],
        kv: [{ id: "kv-live", title: "open-artifacts-oauth" }],
        policies: [POLICY],
        apps: [app("open-artifacts")],
        secrets: SECRETS,
        worker: liveWorker,
        workerBindings: extraBindings,
        seed: {
          users: [{ id: "u-owner", email: "owner@example.com", role: "owner" }],
        },
      });
      w.deps.env.OA_ACCESS_TOKEN = "oa-ci";
      const origExec = w.deps.exec;
      w.deps.exec = async (cmd, args, opts) => {
        const r = await origExec(cmd, args, opts);
        if (cmd === "pnpm" && args.includes("build")) {
          if (kind === "dual") {
            liveWorker.OAUTH_STORE = "dual";
          } else {
            delete liveWorker.OAUTH_STORE;
            extraBindings.push({ type: "secret_text", name: "OAUTH_STORE" });
          }
        }
        return r;
      };
      expect(await run([...HOSTS, "--upgrade"], w.deps, ROOT)).toBe(1);
      expect(line(w, "deploy")).toMatchObject({ status: "error" });
      expect(line(w, "deploy").message).toMatch(
        kind === "dual"
          ? /refusing to deploy.*live OAUTH_STORE advanced to dual.*rerun/s
          : /refusing to deploy.*live OAUTH_STORE changed to a Worker secret.*rerun/s,
      );
      expect(w.ops).not.toContain("deploy");
      expect(w.deployed()).toBeUndefined();
    }
  });

  it("does not pre-write saved OAUTH_STORE into wrangler.jsonc on an early exit before deploy, unless --var OAUTH_STORE is passed", async () => {
    for (const explicitFlag of [undefined, "d1"] as const) {
      const w = world({
        d1: [{ uuid: "d1-live", name: "open-artifacts" }],
        r2: [{ name: "open-artifacts" }],
        kv: [{ id: "kv-live", title: "open-artifacts-oauth" }],
        policies: [POLICY],
        // Missing Access app causes --upgrade to exit at `access`, after
        // `resources` writes wrangler.jsonc and before `deploy` settles vars.
        apps: [],
        secrets: [...SECRETS, "OAUTH_STORE"],
        worker: { ...LIVE_VARS },
      });
      w.files.set(
        STATE,
        JSON.stringify({
          name: "open-artifacts",
          accountId: "acc1",
          appHost: "app.example.com",
          contentHost: "a.b.usercontent.example.com",
          ownerEmail: "owner@example.com",
          team: false,
          vars: { OAUTH_STORE: "kv", PUBLIC_HOME: ID },
        }),
      );
      const argv = [
        ...HOSTS,
        "--upgrade",
        ...(explicitFlag ? ["--var", `OAUTH_STORE=${explicitFlag}`] : []),
      ];
      expect(await run(argv, w.deps, ROOT)).toBe(2);
      expect(line(w, "access")).toMatchObject({ status: "action_required" });
      expect(line(w, "deploy")).toBeUndefined();
      expect(cfgVars(w).PUBLIC_HOME).toBe(ID);
      expect(cfgVars(w).OAUTH_STORE).toBe(explicitFlag);
    }
  });

  it("refuses to deploy when live OAUTH_STORE changes kv->dual during build even if saved state had d1", async () => {
    const liveWorker: Record<string, string> = {
      ...LIVE_VARS,
      OAUTH_STORE: "kv",
    };
    const w = world({
      d1: [{ uuid: "d1-live", name: "open-artifacts" }],
      r2: [{ name: "open-artifacts" }],
      kv: [{ id: "kv-live", title: "open-artifacts-oauth" }],
      policies: [POLICY],
      apps: [app("open-artifacts")],
      secrets: SECRETS,
      worker: liveWorker,
      seed: {
        users: [{ id: "u-owner", email: "owner@example.com", role: "owner" }],
      },
    });
    w.deps.env.OA_ACCESS_TOKEN = "oa-ci";
    w.files.set(
      STATE,
      JSON.stringify({
        name: "open-artifacts",
        accountId: "acc1",
        appHost: "app.example.com",
        contentHost: "a.b.usercontent.example.com",
        ownerEmail: "owner@example.com",
        team: false,
        vars: { OAUTH_STORE: "d1" },
      }),
    );
    const origExec = w.deps.exec;
    w.deps.exec = async (cmd, args, opts) => {
      const r = await origExec(cmd, args, opts);
      if (cmd === "pnpm" && args.includes("build")) {
        liveWorker.OAUTH_STORE = "dual";
      }
      return r;
    };
    expect(await run([...HOSTS, "--upgrade"], w.deps, ROOT)).toBe(1);
    expect(line(w, "deploy")).toMatchObject({ status: "error" });
    expect(line(w, "deploy").message).toMatch(
      /refusing to deploy.*live OAUTH_STORE changed from kv to dual.*OAUTH_STORE=d1.*rerun/s,
    );
    expect(w.ops).not.toContain("deploy");
    expect(w.deployed()).toBeUndefined();
  });

  it("refuses to deploy on any other concurrent live OAUTH_STORE change (rollback, clear, or secret->plain)", async () => {
    for (const scenario of ["rollback", "clear", "secret-to-plain"] as const) {
      const liveWorker: Record<string, string> = {
        ...LIVE_VARS,
        ...(scenario === "secret-to-plain" ? {} : { OAUTH_STORE: "d1" }),
      };
      const extraBindings: { type: string; name: string; text?: string }[] =
        scenario === "secret-to-plain"
          ? [{ type: "secret_text", name: "OAUTH_STORE" }]
          : [];
      const w = world({
        d1: [{ uuid: "d1-live", name: "open-artifacts" }],
        r2: [{ name: "open-artifacts" }],
        kv: [{ id: "kv-live", title: "open-artifacts-oauth" }],
        policies: [POLICY],
        apps: [app("open-artifacts")],
        secrets: SECRETS,
        worker: liveWorker,
        workerBindings: extraBindings,
        seed: {
          users: [{ id: "u-owner", email: "owner@example.com", role: "owner" }],
        },
      });
      w.deps.env.OA_ACCESS_TOKEN = "oa-ci";
      const origExec = w.deps.exec;
      w.deps.exec = async (cmd, args, opts) => {
        const r = await origExec(cmd, args, opts);
        if (cmd === "pnpm" && args.includes("build")) {
          if (scenario === "rollback") {
            liveWorker.OAUTH_STORE = "dual";
          } else if (scenario === "clear") {
            delete liveWorker.OAUTH_STORE;
          } else {
            extraBindings.length = 0;
            liveWorker.OAUTH_STORE = "kv";
          }
        }
        return r;
      };
      expect(await run([...HOSTS, "--upgrade"], w.deps, ROOT)).toBe(1);
      expect(line(w, "deploy")).toMatchObject({ status: "error" });
      expect(line(w, "deploy").message).toMatch(
        scenario === "rollback"
          ? /refusing to deploy.*live OAUTH_STORE changed from d1 to dual.*rerun/s
          : scenario === "clear"
            ? /refusing to deploy.*live OAUTH_STORE changed from d1 to \(unset\).*rerun/s
            : /refusing to deploy.*live OAUTH_STORE changed from a Worker secret to kv.*rerun/s,
      );
      expect(w.ops).not.toContain("deploy");
      expect(w.deployed()).toBeUndefined();
    }
  });

  it("refuses to deploy when live OAUTH_STORE changes from absent to empty string during build while saved d1 is planned", async () => {
    const liveWorker: Record<string, string> = { ...LIVE_VARS };
    const w = world({
      d1: [{ uuid: "d1-live", name: "open-artifacts" }],
      r2: [{ name: "open-artifacts" }],
      kv: [{ id: "kv-live", title: "open-artifacts-oauth" }],
      policies: [POLICY],
      apps: [app("open-artifacts")],
      secrets: SECRETS,
      worker: liveWorker,
      seed: {
        users: [{ id: "u-owner", email: "owner@example.com", role: "owner" }],
      },
    });
    w.deps.env.OA_ACCESS_TOKEN = "oa-ci";
    w.files.set(
      STATE,
      JSON.stringify({
        name: "open-artifacts",
        accountId: "acc1",
        appHost: "app.example.com",
        contentHost: "a.b.usercontent.example.com",
        ownerEmail: "owner@example.com",
        team: false,
        vars: { OAUTH_STORE: "d1" },
      }),
    );
    const origExec = w.deps.exec;
    w.deps.exec = async (cmd, args, opts) => {
      const r = await origExec(cmd, args, opts);
      if (cmd === "pnpm" && args.includes("build")) {
        liveWorker.OAUTH_STORE = "";
      }
      return r;
    };
    expect(await run([...HOSTS, "--upgrade"], w.deps, ROOT)).toBe(1);
    expect(line(w, "deploy")).toMatchObject({ status: "error" });
    expect(line(w, "deploy").message).toMatch(
      /refusing to deploy.*live OAUTH_STORE changed from \(unset\) to "".*OAUTH_STORE=d1.*rerun/s,
    );
    expect(w.ops).not.toContain("deploy");
    expect(w.deployed()).toBeUndefined();
  });
});

describe("FLAG_OVERRIDES tunable (#4367)", () => {
  it("valid FLAG_OVERRIDES values: recognized runtime flags", () => {
    for (const ok of [
      "design.enabled",
      "design.enabled=true",
      "design.enabled=true,artifacts.streams=false",
      "design.enabled,artifacts.streams",
      "design.enabled=1,artifacts.streams=0",
      "design.enabled=on,artifacts.streams=off",
      "design.enabled=yes,artifacts.streams=no",
    ])
      expect(err("FLAG_OVERRIDES", ok), ok).toBeUndefined();
  });

  it("empty clears", () => {
    expect(err("FLAG_OVERRIDES", "")).toBeUndefined();
  });

  it("rejects values with invalid key format", () => {
    for (const bad of ["123bad", "=true", " =true", "foo bar=true"])
      expect(err("FLAG_OVERRIDES", bad), bad).toMatch(/FLAG_OVERRIDES/);
  });

  it("rejects values with no recognized runtime flag keys", () => {
    expect(err("FLAG_OVERRIDES", "not.a.real.flag=true")).toMatch(
      /unknown runtime flag key/,
    );
  });

  it("resolveVars precedence: flag > state > live", () => {
    const r = resolveVars({
      flags: { FLAG_OVERRIDES: "design.enabled=true" },
      state: { FLAG_OVERRIDES: "artifacts.streams=true" },
      live: { FLAG_OVERRIDES: "library.pins=true" },
    });
    expect(r.values.FLAG_OVERRIDES).toBe("design.enabled=true");
  });

  it("resolveVars: state wins when no flag", () => {
    const r = resolveVars({
      flags: {},
      state: { FLAG_OVERRIDES: "artifacts.streams=true" },
      live: { FLAG_OVERRIDES: "library.pins=true" },
    });
    expect(r.values.FLAG_OVERRIDES).toBe("artifacts.streams=true");
  });

  it("resolveVars: live value kept when no flag or state", () => {
    const r = resolveVars({
      flags: {},
      state: {},
      live: { FLAG_OVERRIDES: "design.enabled=true" },
    });
    expect(r.values.FLAG_OVERRIDES).toBe("design.enabled=true");
    expect(r.kept).toEqual(["FLAG_OVERRIDES=design.enabled=true"]);
  });

  it("resolveVars: empty flag clears live and state", () => {
    const r = resolveVars({
      flags: { FLAG_OVERRIDES: "" },
      state: { FLAG_OVERRIDES: "artifacts.streams" },
      live: { FLAG_OVERRIDES: "design.enabled" },
    });
    expect(r.values.FLAG_OVERRIDES).toBe("");
    expect(r.kept).toEqual([]);
  });

  it("resolveVars: unset produces no value", () => {
    const r = resolveVars({
      flags: {},
      state: {},
      live: {},
    });
    expect(r.values.FLAG_OVERRIDES).toBeUndefined();
  });

  it("--var FLAG_OVERRIDES=... renders into config, saves in state, reports it", async () => {
    const w = world();
    const code = await run(
      [...HOSTS, "--var", "FLAG_OVERRIDES=design.enabled=true"],
      w.deps,
      ROOT,
    );
    expect(code).toBe(0);
    expect(cfgVars(w).FLAG_OVERRIDES).toBe("design.enabled=true");
    expect(w.state().vars).toMatchObject({
      FLAG_OVERRIDES: "design.enabled=true",
    });
    expect(line(w, "deploy").data.vars).toMatchObject({
      FLAG_OVERRIDES: "design.enabled=true",
    });
  });

  it("a later --upgrade without the flag keeps the saved value", async () => {
    const w = world();
    await run(
      [...HOSTS, "--var", "FLAG_OVERRIDES=design.enabled=true"],
      w.deps,
      ROOT,
    );
    expect(await run([...HOSTS, "--upgrade"], w.deps, ROOT)).toBe(0);
    expect(cfgVars(w).FLAG_OVERRIDES).toBe("design.enabled=true");
  });

  it("keeps a live (dashboard-set) FLAG_OVERRIDES missing from state, with a note", async () => {
    const w = world({
      workerBindings: [
        {
          type: "plain_text",
          name: "FLAG_OVERRIDES",
          text: "design.enabled=true",
        },
      ],
    });
    expect(await run(HOSTS, w.deps, ROOT)).toBe(0);
    expect(cfgVars(w).FLAG_OVERRIDES).toBe("design.enabled=true");
    expect(line(w, "deploy").message).toContain(
      "kept live FLAG_OVERRIDES=design.enabled=true",
    );
    expect(w.state().vars).toMatchObject({
      FLAG_OVERRIDES: "design.enabled=true",
    });
  });

  it("--var FLAG_OVERRIDES= clears a saved value", async () => {
    const w = world();
    await run(
      [...HOSTS, "--var", "FLAG_OVERRIDES=design.enabled=true"],
      w.deps,
      ROOT,
    );
    expect(
      await run([...HOSTS, "--var", "FLAG_OVERRIDES="], w.deps, ROOT),
    ).toBe(0);
    expect(cfgVars(w).FLAG_OVERRIDES ?? "").toBe("");
  });

  it("an invalid value exits 1 before anything runs", async () => {
    const w = world();
    expect(
      await run(
        [...HOSTS, "--var", "FLAG_OVERRIDES=not.a.real.flag"],
        w.deps,
        ROOT,
      ),
    ).toBe(1);
    expect(w.ops).toEqual([]);
    expect(w.files.has(STATE)).toBe(false);
  });

  it("drops an invalid live FLAG_OVERRIDES and reports it", () => {
    const r = resolveVars({
      flags: {},
      state: {},
      live: { FLAG_OVERRIDES: "123bad" },
    });
    expect(r.values.FLAG_OVERRIDES).toBeUndefined();
    expect(r.ignored).toContain("FLAG_OVERRIDES");
  });

  it("drops an invalid saved FLAG_OVERRIDES and falls back to live", () => {
    const r = resolveVars({
      flags: {},
      state: { FLAG_OVERRIDES: "123bad" },
      live: { FLAG_OVERRIDES: "design.enabled=true" },
    });
    expect(r.values.FLAG_OVERRIDES).toBe("design.enabled=true");
    expect(r.ignoredSaved).toContain("FLAG_OVERRIDES");
    expect(r.kept).toEqual(["FLAG_OVERRIDES=design.enabled=true"]);
  });

  it("rejects comma-only, invalid boolean value, and partially unknown keys", () => {
    expect(() => parseVarFlags(["FLAG_OVERRIDES=,,,"])).toThrow(
      /expected comma-separated/,
    );
    expect(() =>
      parseVarFlags(["FLAG_OVERRIDES=design.enabled=maybe"]),
    ).toThrow(/expected true\/false/);
    expect(() =>
      parseVarFlags(["FLAG_OVERRIDES=design.enabled=true,typo.flag=true"]),
    ).toThrow(/unknown runtime flag key\(s\): typo\.flag/);
  });
});

describe("AI_GATEWAY_ID tunable (#5463)", () => {
  it("accepts valid gateway ids and empty clear", () => {
    for (const ok of ["a", "prod", "my-gateway", "oa_prod_01", "MyGateway-1"])
      expect(err("AI_GATEWAY_ID", ok), ok).toBeUndefined();
    expect(err("AI_GATEWAY_ID", "")).toBeUndefined();
    expect(err("AI_GATEWAY_ID", "a".repeat(64))).toBeUndefined();
  });

  it("rejects malformed gateway ids", () => {
    for (const bad of [
      "-bad",
      "bad-",
      "_bad",
      "bad_",
      "bad id",
      "bad/id",
      "bad.id",
      "a".repeat(65),
    ])
      expect(err("AI_GATEWAY_ID", bad), bad).toMatch(/AI_GATEWAY_ID/);
  });

  it("resolveVars precedence: flag > state > live, and empty flag clears", () => {
    expect(
      resolveVars({
        flags: { AI_GATEWAY_ID: "gw-flag" },
        state: { AI_GATEWAY_ID: "gw-state" },
        live: { AI_GATEWAY_ID: "gw-live" },
      }).values.AI_GATEWAY_ID,
    ).toBe("gw-flag");
    expect(
      resolveVars({
        flags: {},
        state: { AI_GATEWAY_ID: "gw-state" },
        live: { AI_GATEWAY_ID: "gw-live" },
      }).values.AI_GATEWAY_ID,
    ).toBe("gw-state");
    const kept = resolveVars({
      flags: {},
      state: {},
      live: { AI_GATEWAY_ID: "gw-live" },
    });
    expect(kept.values.AI_GATEWAY_ID).toBe("gw-live");
    expect(kept.kept).toEqual(["AI_GATEWAY_ID=gw-live"]);
    expect(
      resolveVars({
        flags: { AI_GATEWAY_ID: "" },
        state: { AI_GATEWAY_ID: "gw-state" },
        live: { AI_GATEWAY_ID: "gw-live" },
      }).values.AI_GATEWAY_ID,
    ).toBe("");
  });

  it("persists --var AI_GATEWAY_ID across --upgrade and keeps live dashboard values", async () => {
    const w = world();
    expect(
      await run([...HOSTS, "--var", "AI_GATEWAY_ID=oa-prod-gw"], w.deps, ROOT),
    ).toBe(0);
    expect(cfgVars(w).AI_GATEWAY_ID).toBe("oa-prod-gw");
    expect(w.state().vars).toMatchObject({ AI_GATEWAY_ID: "oa-prod-gw" });
    expect(await run([...HOSTS, "--upgrade"], w.deps, ROOT)).toBe(0);
    expect(cfgVars(w).AI_GATEWAY_ID).toBe("oa-prod-gw");

    const wLive = world({
      workerBindings: [
        { type: "plain_text", name: "AI_GATEWAY_ID", text: "dash-gw" },
      ],
    });
    expect(await run(HOSTS, wLive.deps, ROOT)).toBe(0);
    expect(cfgVars(wLive).AI_GATEWAY_ID).toBe("dash-gw");
    expect(line(wLive, "deploy").message).toContain(
      "kept live AI_GATEWAY_ID=dash-gw",
    );
  });

  it("drops invalid live or saved AI_GATEWAY_ID and clears with empty flag", async () => {
    const r = resolveVars({
      flags: {},
      state: { AI_GATEWAY_ID: "bad/id" },
      live: { AI_GATEWAY_ID: "valid-gw" },
    });
    expect(r.values.AI_GATEWAY_ID).toBe("valid-gw");
    expect(r.ignoredSaved).toContain("AI_GATEWAY_ID");
    expect(r.kept).toEqual(["AI_GATEWAY_ID=valid-gw"]);

    const rLive = resolveVars({
      flags: {},
      state: {},
      live: { AI_GATEWAY_ID: "bad id" },
    });
    expect(rLive.values.AI_GATEWAY_ID).toBeUndefined();
    expect(rLive.ignored).toContain("AI_GATEWAY_ID");

    const w = world();
    await run([...HOSTS, "--var", "AI_GATEWAY_ID=oa-prod-gw"], w.deps, ROOT);
    expect(await run([...HOSTS, "--var", "AI_GATEWAY_ID="], w.deps, ROOT)).toBe(
      0,
    );
    expect(cfgVars(w).AI_GATEWAY_ID ?? "").toBe("");
  });
});
