import { env } from "cloudflare:workers";
import type { Client } from "@modelcontextprotocol/client";
import { newId, R } from "@oa/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createPat } from "../src/auth/pat.js";
import { SKILL_PART_TEMPLATES } from "../src/mcp/skill.generated.js";
import { DOC_SWITCH } from "../src/services/doc-switch.js";
import { docsAvailable, docsState } from "../src/services/docs-available.js";
import { api, errOf, login } from "./helpers.js";
import { close, connect, E, textOf, tool } from "./mcp-helpers.js";

// #1100, #4839: DOC_SWITCH.creation is GA (true) by default; paid and hosted
// installs have docs, free self-host reports needs_paid. When toggled off,
// creation and MCP advertisement close cleanly.
const app = createApp();
let client: Client;
let cookie: string;
let pat: string;

beforeAll(async () => {
  const owner = await login(`ds-${newId().slice(0, 6).toLowerCase()}@x.com`);
  cookie = owner.cookie;
  pat = (await createPat(env, owner.userId, "ds")).token;
  client = await connect(pat);
});
afterAll(async () => {
  await close(client);
});

describe("doc creation switch (GA default: on)", () => {
  it("DOC_SWITCH.creation is on by default; paid and hosted deployments have docs", () => {
    expect(DOC_SWITCH.creation).toBe(true);
    expect(docsAvailable({})).toBe(false);
    expect(docsAvailable({ PLAN: "free" })).toBe(false);
    expect(docsAvailable({ PLAN: "paid" })).toBe(true);
    expect(docsAvailable({ HOSTED: "1" })).toBe(true);
  });

  it("docsState: on for paid and hosted, needs_paid for free", () => {
    expect(docsState({ PLAN: "paid" })).toBe("on");
    expect(docsState({ HOSTED: "1" })).toBe("on");
    expect(docsState({})).toBe("needs_paid");
    expect(docsState({ PLAN: "free" })).toBe("needs_paid");
  });

  it("/me reports needs_paid on free and on for hosted/paid", async () => {
    const freeRes = await api(app, R.me, cookie);
    expect(
      ((await freeRes.json()) as { instance: { docs?: string } }).instance.docs,
    ).toBe("needs_paid");

    const hostedApp = {
      fetch: (r: Request, _e: unknown, c: never) =>
        app.fetch(r, E({ HOSTED: "1" }), c),
    };
    const hostedRes = await api(hostedApp as never, R.me, cookie);
    expect(
      ((await hostedRes.json()) as { instance: { docs?: string } }).instance
        .docs,
    ).toBe("on");
  });

  it("MCP: hosted/paid advertises format doc and edit_doc; free hides edit_doc", async () => {
    const freeTools = await client.listTools();
    expect(freeTools.tools.map((t) => t.name)).not.toContain("edit_doc");

    const hostedClient = await connect(pat, { env: E({ HOSTED: "1" }) });
    try {
      const hostedTools = await hostedClient.listTools();
      expect(hostedTools.tools.map((t) => t.name)).toContain("edit_doc");
      const pub = hostedTools.tools.find((t) => t.name === "publish_artifact");
      expect(JSON.stringify(pub?.inputSchema)).toMatch(/"doc"/);
      const list = hostedTools.tools.find((t) => t.name === "list_artifacts");
      expect(JSON.stringify(list?.inputSchema)).toMatch(/"doc"/);
    } finally {
      await close(hostedClient);
    }
  });
});

describe("doc creation switch (when toggled off)", () => {
  let prevSwitch: boolean;
  let offClient: Client;

  beforeAll(async () => {
    prevSwitch = DOC_SWITCH.creation;
    DOC_SWITCH.creation = false;
    offClient = await connect(pat);
  });
  afterAll(async () => {
    DOC_SWITCH.creation = prevSwitch;
    await close(offClient);
  });

  it("when DOC_SWITCH.creation is off, no deployment has docs", () => {
    expect(DOC_SWITCH.creation).toBe(false);
    for (const e of [{}, { PLAN: "paid" }, { HOSTED: "1" }])
      expect(docsAvailable(e)).toBe(false);
  });

  it("/me reports no docs state while the switch is off", async () => {
    expect(docsState({ HOSTED: "1" })).toBeUndefined();
    const r = await api(app, R.me, cookie);
    expect(
      ((await r.json()) as { instance: object }).instance,
    ).not.toHaveProperty("docs");
  });

  it("REST: format doc is refused with the next step, nothing created", async () => {
    const r = await api(app, R.artifacts, cookie, {
      method: "POST",
      body: { title: "d", format: "doc" },
    });
    expect(r.status).toBe(400);
    const e = await errOf(r);
    expect(e.code).toBe("docs_unavailable");
    expect(e.message).toMatch(/Docs aren't available yet/);
  });

  it("MCP: format doc is refused and not advertised", async () => {
    const tools = await offClient.listTools();
    const pub = tools.tools.find((t) => t.name === "publish_artifact");
    expect(JSON.stringify(pub?.inputSchema)).not.toMatch(/"doc"/);
    const r = await tool(offClient, "publish_artifact", {
      title: "d",
      format: "doc",
    });
    expect(textOf(r)).toMatch(/Docs aren't available yet/);
    expect(r.isError).toBe(true);
  });

  it("MCP: list_artifacts does not advertise the doc format filter", async () => {
    const tools = await offClient.listTools();
    const list = tools.tools.find((t) => t.name === "list_artifacts");
    expect(JSON.stringify(list?.inputSchema)).not.toMatch(/"doc"/);
    expect(JSON.stringify(list?.inputSchema)).toMatch(/"markdown"/);
  });

  it("the skill's publish_artifact lists no doc format", () => {
    // #3169: the per-tool reference lives in the tools part.
    const line = SKILL_PART_TEMPLATES.tools
      .split("\n")
      .find((l) => l.includes("`content?`") && l.includes("`format?`"));
    expect(line).toBeDefined();
    expect(line).not.toMatch(/"doc"/);
  });
});
