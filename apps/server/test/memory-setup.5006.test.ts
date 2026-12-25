import { env } from "cloudflare:workers";
import { newId } from "@oa/shared";
import { describe, expect, it } from "vitest";
import { createPat } from "../src/auth/pat.js";
import { renderLlms } from "../src/mcp/llms.js";
import { SKILL_DOC_URI } from "../src/mcp/skill.js";
import { skillOrigin } from "../src/mcp/skill-common.js";
import { SKILL_PARTS } from "../src/mcp/skill-template.js";
import { login } from "./helpers.js";
import {
  APP,
  callWorker,
  connect,
  E,
  MEMORY_URL,
  textOf,
  tool,
} from "./mcp-helpers.js";

const host = new URL(APP).host;
const origin = skillOrigin(host);
const memoryWords =
  /\/memory\/mcp|open-artifacts-memory|mcp-memory|memory_search|load_memory|save_memory|Private Memory/;

function expectRecall(text: string) {
  expect(text).toContain("load_memory once for the active project");
  expect(text).toContain(
    "Before asking the user, starting work or creating resources",
  );
  expect(text).toContain(
    "memory_search a natural-language question (meaning + keywords)",
  );
  expect(text).toContain(
    "/mcp alone covers readable pages, threads, decisions and private notes",
  );
  expect(text).toContain("/memory/mcp covers only private sealed notes");
  expect(text).toMatch(
    /save_memory.*decision, preference or convention.*Update on similar_exists/,
  );
  expect(text).toContain(
    "Verify live state before acting (list_user_decisions, list_comments, git/GitHub)",
  );
}

/** #5661: instructions describe the tools; /skill.md keeps the recall habit. */
function expectSummary(text: string) {
  expect(text).toContain("notes for the active project");
  expect(text).toContain("/memory/mcp covers only private sealed notes");
  expect(text).not.toContain("At session start");
  expect(text).not.toContain("Before asking the user");
}

describe.each(["", "1"])("Private Memory setup (HOSTED=%s)", (HOSTED) => {
  const instance = () =>
    E({
      HOSTED,
      FEATURES: "bus,spaces",
    });
  const get = (path: string, headers: Record<string, string> = {}) =>
    callWorker(new Request(`${APP}${path}`, { headers }), instance());

  it.each(["/llms.txt", "/skill.md", "/skill.md?harness=pi"])(
    "%s always advertises Private Memory with ETag / 304 support",
    async (path) => {
      const on = await get(path);
      expect(on.status).toBe(200);
      const etag = on.headers.get("etag") ?? "";
      expect(etag).toBeTruthy();
      const text = await on.text();
      expect(text).not.toMatch(/<!--\/?if:|\{\{|oa_(?:pat|machine)_/);
      expect(text).toContain(`${origin}/memory/mcp`);
      expect(text).toContain("open-artifacts-memory");
      expect(text).toContain("load_memory");
      expect(text).toContain("save_memory");
      if (path === "/llms.txt") {
        expect(text).toBe(renderLlms(host, { bus: true }));
        const section = text.split("## Private Memory\n")[1]?.split("\n## ")[0];
        expect(section).toContain("OAuth");
        expect(section).toContain("PAT");
        expect(section).toContain(`${origin}/settings/connections`);
        expect(section).toContain(`oa-bus mcp-memory --instance ${origin}`);
        expect(text.split("## For coding agents")[0]).toContain(
          `${origin}/memory/mcp`,
        );
      } else {
        expect(text).toContain("save or recall preferences");
        expect(text).toContain(
          "Only confirm a save after `save_memory` succeeds.",
        );
        for (const part of SKILL_PARTS)
          expect(text).toContain(`/skill/${part}.md`);
      }
      const cached = await get(path, { "If-None-Match": etag });
      expect(cached.status).toBe(304);
    },
  );

  it("advertises Memory on a CLI probe and exposes its OAuth resource metadata", async () => {
    const plain = await get("/healthz");
    const baseline = await plain.json<Record<string, unknown>>();
    expect(baseline).not.toHaveProperty("memory");
    const cli = await get("/healthz", {
      "X-OA-Bus-Capabilities": "memory",
    });
    expect(cli.headers.get("vary")).toContain("X-OA-Bus-Capabilities");
    expect(cli.headers.get("cache-control")).toBe("no-store");
    expect(await cli.json()).toEqual({ ...baseline, memory: true });
    const discovery = await get(
      "/.well-known/oauth-protected-resource/memory/mcp",
    );
    expect(discovery.status).toBe(200);
  });

  it("guides a main MCP client without moving private tools onto /mcp", async () => {
    const u = await login(`hints-${newId().slice(0, 6).toLowerCase()}@x.com`);
    const { token } = await createPat(env, u.userId, "hints");
    const main = await connect(token, { env: instance() });
    try {
      const instructions = main.getInstructions() ?? "";
      const doc = await main.readResource({ uri: SKILL_DOC_URI });
      const skill = (doc.contents[0] as { text: string }).text;
      expect(skill).toBe(await (await get("/skill.md")).text());
      expectSummary(instructions);
      expectRecall(skill);
      expect(skill).toContain(`${origin}/memory/mcp`);
      const { tools } = await main.listTools();
      const search = tools.find((t) => t.name === "memory_search");
      expect(search?.description).toContain(
        "accessible pages, threads, past decisions and your private notes by meaning and keywords even without /memory/mcp",
      );
      const names = tools.map((t) => t.name);
      expect(names).not.toContain("load_memory");
      expect(names).not.toContain("save_memory");
    } finally {
      await main.close();
    }
    const memory = await connect(token, {
      env: instance(),
      url: MEMORY_URL,
    });
    try {
      expect(memory.getServerVersion()?.name).toBe("open-artifacts-memory");
      expectSummary(memory.getInstructions() ?? "");
      const descriptions = new Map(
        (await memory.listTools()).tools.map((t) => [t.name, t.description]),
      );
      expect(descriptions.get("memory_search")).toContain(
        "searches only your owner's private sealed",
      );
      expect(descriptions.get("load_memory")).toContain("for a project");
      expect(descriptions.get("save_memory")).toContain(
        "similar_exists (a close match to update)",
      );
      const loaded = await tool(memory, "load_memory", {});
      expect(loaded.isError).not.toBe(true);
      const [summary, json] = textOf(loaded).split("\n");
      expect(summary).toContain(
        "memory_search a natural-language question for older notes (/memory/mcp) or pages and past decisions (/mcp)",
      );
      expect(JSON.parse(json ?? "")).toEqual(loaded.structuredContent);
    } finally {
      await memory.close();
    }
  });
});

it("uses the actual HTTPS origin with the bus and skill disabled", async () => {
  const host = "example.open-artifacts.app";
  const guide = await callWorker(
    new Request(`https://${host}/llms.txt`),
    E({
      APP_HOST: host,
      BUS_HUB: undefined,
      SKILL_MD: "off",
    }),
  );
  const body = await guide.text();
  expect(body).toContain(`https://${host}/memory/mcp`);
  expect(body).not.toContain("mcp-memory");
  expect(body).not.toContain("/skill.md");
});
