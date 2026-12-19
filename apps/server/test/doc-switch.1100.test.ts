import { env } from "cloudflare:workers";
import type { Client } from "@modelcontextprotocol/client";
import { DEFAULT_RUNTIME_FLAGS, newId, R } from "@oa/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createPat } from "../src/auth/pat.js";
import { DOC_SWITCH } from "../src/services/doc-switch.js";
import { docsAvailable, docsState } from "../src/services/docs-available.js";
import { api, errOf, login } from "./helpers.js";
import { close, connect, textOf, tool } from "./mcp-helpers.js";

// #1100, #4839, #4843: the legacy switch is open on every plan. Hosted and
// Workers Paid keep GA creation regardless of docs.enabled; Workers Free
// requires docs.enabled for new creation while keeping existing-doc access.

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

describe("doc creation switch", () => {
  it("DOC_SWITCH.creation is on by default across free, paid, and hosted deployments", () => {
    expect(DOC_SWITCH.creation).toBe(true);
    for (const e of [{}, { PLAN: "free" }, { PLAN: "paid" }, { HOSTED: "1" }]) {
      expect(docsAvailable(e, { "docs.enabled": true })).toBe(true);
      expect(
        docsState(e, { ...DEFAULT_RUNTIME_FLAGS, "docs.enabled": true }),
      ).toBe("on");
    }
    for (const e of [{ PLAN: "paid" }, { HOSTED: "1" }]) {
      expect(
        docsState(e, { ...DEFAULT_RUNTIME_FLAGS, "docs.enabled": false }),
      ).toBe("on");
    }
    for (const e of [{}, { PLAN: "free" }]) {
      expect(
        docsState(e, { ...DEFAULT_RUNTIME_FLAGS, "docs.enabled": false }),
      ).toBeUndefined();
    }
  });

  it("/me reports docs: on while the switch is on, and omits it when off", async () => {
    const rOn = await api(app, R.me, cookie);
    expect(
      ((await rOn.json()) as { instance: { docs?: string } }).instance.docs,
    ).toBe("on");

    DOC_SWITCH.creation = false;
    try {
      expect(
        docsState(
          { HOSTED: "1" },
          { ...DEFAULT_RUNTIME_FLAGS, "docs.enabled": true },
        ),
      ).toBeUndefined();
      const rOff = await api(app, R.me, cookie);
      expect(
        ((await rOff.json()) as { instance: object }).instance,
      ).not.toHaveProperty("docs");
    } finally {
      DOC_SWITCH.creation = true;
    }
  });

  it("REST: format doc is refused with the next step when the switch is off", async () => {
    DOC_SWITCH.creation = false;
    try {
      const r = await api(app, R.artifacts, cookie, {
        method: "POST",
        body: { title: "d", format: "doc" },
      });
      expect(r.status).toBe(400);
      const e = await errOf(r);
      expect(e.code).toBe("docs_unavailable");
      expect(e.message).toMatch(/Docs aren't available yet/);
    } finally {
      DOC_SWITCH.creation = true;
    }
  });

  it("MCP: format doc is advertised when on, and refused when the switch is off", async () => {
    const toolsOn = await client.listTools();
    const pubOn = toolsOn.tools.find((t) => t.name === "publish_artifact");
    expect(JSON.stringify(pubOn?.inputSchema)).toMatch(/"doc"/);

    DOC_SWITCH.creation = false;
    const offClient = await connect(pat);
    try {
      const tools = await offClient.listTools();
      const pub = tools.tools.find((t) => t.name === "publish_artifact");
      expect(JSON.stringify(pub?.inputSchema)).not.toMatch(/"doc"/);
      const r = await tool(offClient, "publish_artifact", {
        title: "d",
        format: "doc",
      });
      expect(textOf(r)).toMatch(/Docs aren't available yet/);
      expect(r.isError).toBe(true);
    } finally {
      await close(offClient);
      DOC_SWITCH.creation = true;
    }
  });

  it("MCP: list_artifacts advertises doc when on, and hides it when off", async () => {
    const toolsOn = await client.listTools();
    const listOn = toolsOn.tools.find((t) => t.name === "list_artifacts");
    expect(JSON.stringify(listOn?.inputSchema)).toMatch(/"doc"/);

    DOC_SWITCH.creation = false;
    const offClient = await connect(pat);
    try {
      const tools = await offClient.listTools();
      const list = tools.tools.find((t) => t.name === "list_artifacts");
      expect(JSON.stringify(list?.inputSchema)).not.toMatch(/"doc"/);
      expect(JSON.stringify(list?.inputSchema)).toMatch(/"markdown"/);
    } finally {
      await close(offClient);
      DOC_SWITCH.creation = true;
    }
  });

  it("the rendered skill's publish_artifact lists the doc format when on", async () => {
    const { renderSkillPart } = await import("../src/mcp/skill.js");
    const tools = await renderSkillPart("tools", env);
    const line = tools
      .split("\n")
      .find((l) => l.includes("`content?`") && l.includes("`format?`"));
    expect(line).toBeDefined();
    expect(line).toMatch(/"doc"/);
  });
});
