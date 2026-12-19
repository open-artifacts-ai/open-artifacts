// The self-host gate for collaborative docs (#2100): hosted plans, Workers
// Paid, and Workers Free (SQLite DO) all create and edit docs.
import { env } from "cloudflare:workers";
import { newId, R } from "@oa/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../../src/app.js";
import { createPat } from "../../src/auth/pat.js";
import { DOC_SWITCH } from "../../src/services/doc-switch.js";
import { api, login } from "../helpers.js";
import { close, connect, E, tool } from "../mcp-helpers.js";

const app = createApp();
type Vars = { PLAN?: string; HOSTED?: string; TIER?: string };
const vars = env as Vars;
const saved: Vars = {};
const savedSwitch = DOC_SWITCH.creation;
let owner: { cookie: string; userId: string };
let pat: string;

DOC_SWITCH.creation = true;
beforeAll(async () => {
  saved.PLAN = vars.PLAN;
  saved.HOSTED = vars.HOSTED;
  saved.TIER = vars.TIER;
  owner = await login(`gate-${newId().slice(0, 6).toLowerCase()}@x.com`);
  pat = (await createPat(env, owner.userId, "gate")).token;
});
afterAll(() => {
  Object.assign(vars, saved);
  DOC_SWITCH.creation = savedSwitch;
});

/** Runs `f` as the deployment `v` (the Worker's vars), then puts them back. */
async function as<T>(v: Vars, f: () => Promise<T>): Promise<T> {
  const before = { ...vars };
  vars.PLAN = v.PLAN;
  vars.HOSTED = v.HOSTED;
  vars.TIER = v.TIER;
  try {
    return await f();
  } finally {
    Object.assign(vars, before);
  }
}

const post = (path: string, body: unknown, bearer = owner.cookie) =>
  api(app, path, bearer, { method: "POST", body });
const mkDoc = (title = "d") =>
  post(R.artifacts, {
    title,
    format: "doc",
    content: "# Goals\n\nShip docs.\n",
  });

describe("hosted plans create docs", () => {
  it.each(["solo", "team", "business"])("hosted %s", async (TIER) => {
    await as({ HOSTED: "1", TIER }, async () => {
      const r = await mkDoc(TIER);
      expect(r.status, await r.clone().text()).toBe(201);
    });
  });
});

describe("a self-host", () => {
  it("on Workers Paid creates a doc", async () => {
    await as({ PLAN: "paid" }, async () => {
      const r = await mkDoc();
      expect(r.status, await r.clone().text()).toBe(201);
    });
  });

  it("on Workers Free creates a doc and supports edit_doc over REST and MCP", async () => {
    await as({ PLAN: "free" }, async () => {
      const rest = await mkDoc("free-doc");
      expect(rest.status, await rest.clone().text()).toBe(201);
      const { id } = (await rest.json()) as { id: string };

      const edit = await post(R.docOps(id), {
        ops: [{ op: "replace", quote: "Ship docs.", with: "Shipped." }],
      });
      expect(edit.status, await edit.clone().text()).toBe(200);

      const c = await connect(pat, { env: E({ PLAN: "free", HOSTED: "" }) });
      try {
        const out = await tool(c, "publish_artifact", {
          title: "mcp-free",
          format: "doc",
          content: "# Free\n",
        });
        expect(out.isError).toBeFalsy();
      } finally {
        await close(c);
      }
    });
  });

  it("tools/list and the skill show edit_doc on both free and paid", async () => {
    for (const PLAN of ["free", "paid"] as const) {
      const c = await connect(pat, { env: E({ PLAN, HOSTED: "" }) });
      try {
        const names = (await c.listTools()).tools.map((t) => t.name);
        expect(names.includes("edit_doc"), `tools/list on ${PLAN}`).toBe(true);
      } finally {
        await close(c);
      }
    }
    const { renderSkillPart } = await import("../../src/mcp/skill.js");
    const free = await renderSkillPart(
      "tools",
      E({ PLAN: "free", HOSTED: "" }),
    );
    expect(free).toContain("### edit_doc");
  });
});
