// #5643: what agents see: the staging tool and the skill section, flag on and off.
import { env } from "cloudflare:workers";
import {
  CONTEXT_BOOTSTRAP_FLAG,
  DEFAULT_RUNTIME_FLAGS,
  MEMORY_FLAG,
  newId,
  type RuntimeFlags,
} from "@oa/shared";
import { describe, expect, it } from "vitest";
import { oaInventory } from "../src/ai/tool-catalog.js";
import { createPat } from "../src/auth/pat.js";
import type { Env } from "../src/env.js";
import { MEMORY_TOOL_NAMES } from "../src/mcp/memory-server.js";
import {
  renderSkill,
  renderSkillPart,
  skillEtag,
  skillPartEtag,
} from "../src/mcp/skill.js";
import { login } from "./helpers.js";
import { close, connect, MEMORY_ENV, MEMORY_URL } from "./mcp-helpers.js";

const tag = newId().slice(0, 6).toLowerCase();
const TOOL = "stage_memory_proposals";
const base = MEMORY_ENV({ PLAN: "paid", FEATURES: "spaces" }) as Env;
const ON = {
  ...base,
  FLAG_OVERRIDES: `${base.FLAG_OVERRIDES},${CONTEXT_BOOTSTRAP_FLAG}=true`,
} as Env;
const proposal = {
  title: "Prefers pnpm",
  summary: "Use pnpm, never npm",
  body: "Always use pnpm.",
  scope: "global",
  cadence: "alwaysOn",
};

describe("stage_memory_proposals on /memory/mcp", () => {
  const names = async (token: string, e: Env) => {
    const c = await connect(token, { url: MEMORY_URL, env: e });
    const { tools } = await c.listTools();
    await close(c);
    return tools;
  };

  it("is offered only with the flag on, and never to a read-only key", async () => {
    const u = await login(`tool-${tag}@x.com`);
    const { token } = await createPat(env, u.userId, "full");
    const off = (await names(token, base)).map((t) => t.name).sort();
    expect(off).toEqual([...MEMORY_TOOL_NAMES].sort());
    const on = await names(token, ON);
    expect(on.map((t) => t.name).sort()).toEqual(
      [...MEMORY_TOOL_NAMES, TOOL].sort(),
    );
    // Check the actual server, including registrations outside MEMORY_TOOL_NAMES.
    const all = new Set(
      oaInventory({ docs: true, spaces: true }).map((t) => t.name),
    );
    for (const t of on) expect(all.has(t.name), t.name).toBe(true);
    const schema = JSON.stringify(on.find((t) => t.name === TOOL)?.inputSchema);
    for (const k of [
      "const",
      "exclusiveMinimum",
      "oneOf",
      "$ref",
      "propertyNames",
    ])
      expect(schema, k).not.toContain(`"${k}"`);
    const { token: ro } = await createPat(env, u.userId, "ro", "read");
    expect((await names(ro, ON)).map((t) => t.name)).not.toContain(TOOL);
  });

  it("stages for the token's owner and saves nothing", async () => {
    const u = await login(`stage-${tag}@x.com`);
    const { token } = await createPat(env, u.userId, "full");
    const c = await connect(token, { url: MEMORY_URL, env: ON });
    const r = (await c.callTool({
      name: TOOL,
      arguments: { proposals: [proposal] },
    })) as { isError?: boolean; structuredContent?: { pending: number } };
    await close(c);
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent?.pending).toBe(1);
    const rows = await env.DB.prepare(
      "select owner_id as o, source, status, cadence from memory_proposals where owner_id = ?",
    )
      .bind(u.userId)
      .all();
    expect(rows.results).toEqual([
      { o: u.userId, source: "agent", status: "pending", cadence: "alwaysOn" },
    ]);
    const saved = await env.DB.prepare(
      "select count(*) as n from artifacts where space_id = ?",
    )
      .bind(u.userId)
      .first();
    expect(saved).toEqual({ n: 0 });
  });
});

describe.each([false, true])("served skill (hosted=%s)", (hosted) => {
  const e = {
    ...(env as object),
    FEATURES: "spaces",
    ...(hosted ? { HOSTED: "1" } : {}),
  } as unknown as Env;
  const flags = (over: Partial<RuntimeFlags>): RuntimeFlags => ({
    ...DEFAULT_RUNTIME_FLAGS,
    ...over,
  });
  const off = flags({ [MEMORY_FLAG]: true });
  const on = flags({ [MEMORY_FLAG]: true, [CONTEXT_BOOTSTRAP_FLAG]: true });
  const both = (f: RuntimeFlags) =>
    Promise.all([
      renderSkill(e, undefined, f),
      renderSkillPart("import", e, f),
    ]);

  it("adds both tracks only with the flag on, under a new ETag", async () => {
    const [core0, part0] = await both(off);
    const [core1, part1] = await both(on);
    for (const md of [core0, part0]) {
      expect(md).not.toMatch(/bootstrap|oa-bus scan|contextBootstrap/i);
    }
    expect(core1).toContain("Bootstrap from this computer");
    for (const s of [
      "## Bootstrap from this computer",
      "oa-bus scan --artifacts",
      "oa-bus scan --memories --since 90d --json",
      "`importKey`",
      "local:<project key>",
      "import_key_trashed",
      TOOL,
      "Never send raw transcripts",
    ])
      expect(part1).toContain(s);
    expect(part1.startsWith(part0)).toBe(true);
    expect(part1.slice(part0.length)).not.toMatch(/—|cloudflare|<!--/i);
    expect(skillEtag(e, undefined, on)).not.toBe(skillEtag(e, undefined, off));
    expect(skillPartEtag("import", e, on)).not.toBe(
      skillPartEtag("import", e, off),
    );
    expect(skillPartEtag("files", e, on)).toBe(skillPartEtag("files", e, off));
  });

  it("needs private memory too", async () => {
    const alone = flags({ [CONTEXT_BOOTSTRAP_FLAG]: true });
    expect(await both(alone)).toEqual(await both(flags({})));
    expect(skillEtag(e, undefined, alone)).toBe(
      skillEtag(e, undefined, flags({})),
    );
  });
});
