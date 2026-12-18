import { describe, expect, it } from "vitest";
import { needsTextPayload } from "../../src/mcp/text-payload.js";

const protocolVersion = "2025-11-25";
const grant = (name: string) => ({
  name,
  version: null,
  via: { kind: "grant" as const, id: "fixture" },
});

describe("MCP text payload selection (#4985)", () => {
  it.each([
    "Claude",
    "claude.ai",
    "claude-ai",
    "ClaudeAI",
    "Anthropic/ClaudeAI",
  ])("recognizes %s in an OAuth grant or per-call clientInfo", (name) => {
    expect(needsTextPayload({ protocolVersion, agent: grant(name) })).toBe(
      true,
    );
    expect(needsTextPayload({ protocolVersion, clientInfoName: name })).toBe(
      true,
    );
  });

  it.each([
    ["ClaudeAI", true],
    ["Cowork", true],
    ["ClaudeCode", false],
  ] as const)("distinguishes %s behind the same relay", (product, expected) => {
    const headers = new Headers({ "x-anthropic-client": product });
    expect(needsTextPayload({ headers, protocolVersion })).toBe(expected);
    headers.set("user-agent", "Claude-User");
    expect(
      needsTextPayload({ headers, protocolVersion, agent: grant("Claude") }),
    ).toBe(expected);
  });

  it.each([
    "Claude Code",
    "claude-code",
    "Codex",
    "codex-mcp-client",
    "Cursor",
    "OpenCode",
    "not-claude.ai",
  ])("keeps %s lean on modern protocols", (name) => {
    const headers = new Headers({ "user-agent": `${name}/1.0` });
    expect(
      needsTextPayload({
        protocolVersion,
        headers,
        agent: grant(name),
        clientInfoName: name,
      }),
    ).toBe(false);
  });

  it.each(["token", "machine"] as const)(
    "ignores %s labels even if they look like a connector",
    (kind) => {
      const agent = { ...grant("Claude"), via: { kind, id: "fixture" } };
      expect(
        needsTextPayload({ protocolVersion, agent, clientVersion: true }),
      ).toBe(false);
    },
  );

  it("only uses a name without a grant ID for OAuth calls", () => {
    const agent = { name: "Claude", version: null };
    expect(needsTextPayload({ protocolVersion, agent })).toBe(false);
    expect(
      needsTextPayload({ protocolVersion, agent, clientVersion: true }),
    ).toBe(true);
  });

  it("preserves old protocol and Antigravity fallbacks behind the relay", () => {
    const headers = new Headers({ "x-anthropic-client": "ClaudeCode" });
    expect(needsTextPayload({ headers, protocolVersion: "2025-03-26" })).toBe(
      true,
    );
    expect(
      needsTextPayload({
        headers,
        protocolVersion,
        meta: { "antigravity.google/conversation_id": "id" },
      }),
    ).toBe(true);
  });

  it("uses the HTTP version, then the negotiated version, then the March default", () => {
    const headers = new Headers();
    expect(needsTextPayload({ headers })).toBe(true);
    expect(needsTextPayload({ headers, protocolVersion })).toBe(false);
    headers.set("MCP-Protocol-Version", "2025-03-26");
    expect(needsTextPayload({ headers, protocolVersion })).toBe(true);
    headers.set("MCP-Protocol-Version", "2025-06-18");
    expect(needsTextPayload({ headers, protocolVersion: "2025-03-26" })).toBe(
      false,
    );
  });
});
