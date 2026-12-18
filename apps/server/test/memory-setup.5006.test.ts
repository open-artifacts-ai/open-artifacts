import { env } from "cloudflare:workers";
import { newId } from "@oa/shared";
import { describe, expect, it } from "vitest";
import { createPat } from "../src/auth/pat.js";
import { renderLlms } from "../src/mcp/llms.js";
import { SKILL_DOC_URI } from "../src/mcp/skill.js";
import { skillOrigin } from "../src/mcp/skill-common.js";
import { SKILL_PARTS } from "../src/mcp/skill-template.js";
import { login } from "./helpers.js";
import { APP, callWorker, connect, E, MEMORY_URL } from "./mcp-helpers.js";

const host = new URL(APP).host;
const origin = skillOrigin(host);
const memoryWords =
  /\/memory\/mcp|open-artifacts-memory|mcp-memory|load_memory|save_memory|Private Memory/;

describe.each(["", "1"])("Private Memory setup (HOSTED=%s)", (HOSTED) => {
  const instance = (enabled: boolean) =>
    E({
      HOSTED,
      FEATURES: "bus,spaces",
      FLAG_OVERRIDES: `memory.enabled=${enabled}`,
    });
  const get = (
    path: string,
    enabled: boolean,
    headers: Record<string, string> = {},
  ) => callWorker(new Request(`${APP}${path}`, { headers }), instance(enabled));

  it.each(["/llms.txt", "/skill.md", "/skill.md?harness=pi"])(
    "%s follows both flag transitions on a warm host, including If-None-Match",
    async (path) => {
      const off = await get(path, false);
      expect(off.status).toBe(200);
      const original = await off.text();
      expect(original).not.toMatch(memoryWords);
      if (path === "/llms.txt")
        expect(original).toBe(renderLlms(host, { bus: true }));

      const on = await get(path, true, {
        "If-None-Match": off.headers.get("etag") ?? "",
      });
      expect(on.status).toBe(200);
      expect(on.headers.get("cache-control")).toContain("must-revalidate");
      const etag = on.headers.get("etag") ?? "";
      expect(etag).toBeTruthy();
      expect(etag).not.toBe(off.headers.get("etag"));
      const text = await on.text();
      expect(text).not.toMatch(/<!--\/?if:|\{\{|oa_(?:pat|machine)_/);
      expect(text).toContain(`${origin}/memory/mcp`);
      expect(text).toContain("open-artifacts-memory");
      expect(text).toContain("load_memory");
      expect(text).toContain("save_memory");
      if (path === "/llms.txt") {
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
      const cached = await get(path, true, { "If-None-Match": etag });
      expect(cached.status).toBe(304);
      const disabled = await get(path, false, { "If-None-Match": etag });
      expect(disabled.status).toBe(200);
      expect(disabled.headers.get("etag")).toBe(off.headers.get("etag"));
      expect(await disabled.text()).toBe(original);
    },
  );

  it("only advertises Memory on a CLI probe when the OAuth resource is available", async () => {
    for (const enabled of [false, true]) {
      const plain = await get("/healthz", enabled);
      const baseline = await plain.json<Record<string, unknown>>();
      expect(baseline).not.toHaveProperty("memory");
      const cli = await get("/healthz", enabled, {
        "X-OA-Bus-Capabilities": "memory",
      });
      expect(cli.headers.get("vary")).toContain("X-OA-Bus-Capabilities");
      expect(cli.headers.get("cache-control")).toBe("no-store");
      expect(await cli.json()).toEqual(
        enabled ? { ...baseline, memory: true } : baseline,
      );
      const discovery = await get(
        "/.well-known/oauth-protected-resource/memory/mcp",
        enabled,
      );
      expect(discovery.status).toBe(enabled ? 200 : 404);
    }
  });

  it("guides a main MCP client without moving private tools onto /mcp", async () => {
    const u = await login(`hints-${newId().slice(0, 6).toLowerCase()}@x.com`);
    const { token } = await createPat(env, u.userId, "hints");
    for (const enabled of [false, true, false]) {
      const main = await connect(token, { env: instance(enabled) });
      try {
        const instructions = main.getInstructions() ?? "";
        const doc = await main.readResource({ uri: SKILL_DOC_URI });
        const skill = (doc.contents[0] as { text: string }).text;
        expect(skill).toBe(await (await get("/skill.md", enabled)).text());
        if (enabled) {
          expect(instructions).toContain("/memory/mcp");
          expect(instructions).toContain(
            "Only confirm a save after it succeeds.",
          );
          expect(skill).toContain(`${origin}/memory/mcp`);
        } else {
          expect(instructions).not.toMatch(memoryWords);
          expect(skill).not.toMatch(memoryWords);
        }
        const names = (await main.listTools()).tools.map((tool) => tool.name);
        expect(names).not.toContain("load_memory");
        expect(names).not.toContain("save_memory");
      } finally {
        await main.close();
      }
    }
    const memory = await connect(token, {
      env: instance(true),
      url: MEMORY_URL,
    });
    try {
      expect(memory.getServerVersion()?.name).toBe("open-artifacts-memory");
      const names = (await memory.listTools()).tools.map((tool) => tool.name);
      expect(names).toEqual(
        expect.arrayContaining(["load_memory", "save_memory"]),
      );
      expect(
        (await memory.callTool({ name: "load_memory", arguments: {} })).isError,
      ).not.toBe(true);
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
      FLAG_OVERRIDES: "memory.enabled",
    }),
  );
  const body = await guide.text();
  expect(body).toContain(`https://${host}/memory/mcp`);
  expect(body).not.toContain("mcp-memory");
  expect(body).not.toContain("/skill.md");
});
