import { env } from "cloudflare:workers";
import { newId } from "@oa/shared";
import { describe, expect, it } from "vitest";
import { createPat } from "../src/auth/pat.js";
import { INSTRUCTIONS, RUNTIME_DOC } from "../src/mcp/instructions.js";
import { BANG_RULE } from "../src/mcp/skill-common.js";
import { SKILL_PARTS } from "../src/mcp/skill-template.js";
import { TOOL_DEFS } from "../src/mcp/tool-defs.js";
import { login } from "./helpers.js";
import {
  APP,
  BUS_TOOLS,
  callWorker,
  connect,
  E,
  GITHUB_TOOLS,
  SPACES_TOOLS,
  TOOLS,
} from "./mcp-helpers.js";

const VENDOR = /claude|anthropic|openai|chatgpt/i;

describe("MCP surface is vendor-neutral", () => {
  it("every ?harness= variant of the skill is vendor-neutral", async () => {
    // The note names tool names, never a harness path or a vendor: an install
    // renders for one harness, and the served text stays neutral for all.
    for (const h of ["claude", "codex", "opencode", "pi", "omp"] as const) {
      const r = await callWorker(
        new Request(`${APP}/skill.md?harness=${h}`),
        E(),
      );
      expect(r.status, h).toBe(200);
      // The caller's own query value is echoed back in the refetch URL it was
      // fetched from; that is our parameter, not a vendor naming the text.
      const text = (await r.text())
        .replaceAll(`/skill.md?harness=${h}`, "/skill.md")
        .replace(BANG_RULE, "");
      expect(text, h).not.toMatch(VENDOR);
    }
    // #3169: every on-demand part except setup (which lists per-client configs)
    // and import (which names the vendor chats it imports from, #4263) stays
    // vendor-neutral.
    for (const p of SKILL_PARTS) {
      if (p === "setup" || p === "import") continue;
      const r = await callWorker(new Request(`${APP}/skill/${p}.md`), E());
      expect(r.status, p).toBe(200);
      expect(await r.text(), p).not.toMatch(VENDOR);
    }
  });

  it("tool defs, instructions and runtime doc", () => {
    for (const t of TOOL_DEFS) {
      expect(t.name).not.toMatch(VENDOR);
      expect(t.annotations.title).not.toMatch(VENDOR);
      expect(t.description).not.toMatch(VENDOR);
    }
    for (const plan of ["free", "paid"] as const) {
      expect(INSTRUCTIONS(plan, "https://x/skill.md")).not.toMatch(VENDOR);
      expect(RUNTIME_DOC(plan, "https://x/skill.md")).not.toMatch(VENDOR);
      // C4: subscribers are told to refetch after a reconnect.
      expect(RUNTIME_DOC(plan)).toContain(
        "refetch your data when resync is true",
      );
    }
  });

  it.each([
    ["spaces off", "", TOOLS],
    ["spaces on", "spaces", SPACES_TOOLS],
  ] as const)(
    "everything the server sends (%s): tools, schemas, instructions, resources",
    async (_, features, names) => {
      const u = await login(
        `neutral-${newId().slice(0, 6).toLowerCase()}@x.com`,
      );
      const c = await connect((await createPat(env, u.userId, "n")).token, {
        env: E({ FEATURES: features }),
      });
      const { tools } = await c.listTools();
      expect(tools.map(({ name }) => name).sort()).toEqual(
        [...names, ...BUS_TOOLS, ...GITHUB_TOOLS].sort(),
      );
      for (const t of tools) expect(JSON.stringify(t)).not.toMatch(VENDOR);
      const instructions = c.getInstructions() ?? "";
      expect(instructions.length).toBeGreaterThan(0);
      expect(new TextEncoder().encode(instructions).byteLength).toBeLessThan(
        2048,
      );
      expect(instructions).not.toMatch(VENDOR);
      const { resources } = await c.listResources();
      expect(resources.length).toBeGreaterThan(0);
      for (const r of resources) {
        expect(JSON.stringify(r)).not.toMatch(VENDOR);
        // The import part names the vendor chats it imports from (#4263).
        if (r.uri.endsWith("/import")) continue;
        const read = await c.readResource({ uri: r.uri });
        // The skill names clients in two places, by user decision: the secrets
        // rule (the client whose `!` prefix runs the hidden-input line) and the
        // per-client "Client setup" section. Nothing else may.
        const text = JSON.stringify(read)
          .replace(BANG_RULE, "")
          .replace(/\\n## Client setup\\n[\s\S]*?(?=\\n## )/, "");
        expect(text).not.toMatch(VENDOR);
      }
      await c.close();
    },
  );
});
