import { describe, expect, it } from "vitest";
import { agentClients } from "../src/agent-clients.js";

// Design v7 9A.11: `name` and `verifyTool` options. The defaults must keep
// the install output byte for byte; the admin MCP server renders its own.
describe("agentClients snapshots", () => {
  const URL_ = "https://oa.example.com/mcp";
  const FILE = "~/.open-artifacts/oa-example-com-pat-token";

  it("default output is unchanged (dashboard form)", () => {
    expect(agentClients(URL_)).toMatchSnapshot();
  });

  it("default output is unchanged (file form)", () => {
    expect(agentClients(URL_, { tokenFile: FILE })).toMatchSnapshot();
  });

  it("explicit defaults equal the defaults", () => {
    const opts = { name: "open-artifacts", verifyTool: "publish_artifact" };
    expect(agentClients(URL_, opts)).toEqual(agentClients(URL_));
    expect(agentClients(URL_, { ...opts, tokenFile: FILE })).toEqual(
      agentClients(URL_, { tokenFile: FILE }),
    );
  });

  it("admin snippets: oa-admin with get_world", () => {
    const admin = agentClients("https://api.open-artifacts.app/mcp", {
      name: "oa-admin",
      verifyTool: "get_world",
    });
    expect(admin).toMatchSnapshot();
    const text = JSON.stringify(admin);
    expect(text).not.toContain("open-artifacts ");
    expect(text).not.toContain("publish_artifact");
    expect(text).toContain("get_world");
    const claude = admin.filter((s) => s.agent === "Claude Code");
    expect(claude.map((s) => s.variant)).toEqual(["oauth", "token"]);
    expect(claude[0]?.code).toBe(
      "claude mcp add --transport http -s user oa-admin https://api.open-artifacts.app/mcp",
    );
    expect(claude[1]?.code).toContain(
      'claude mcp add --transport http -s user oa-admin https://api.open-artifacts.app/mcp --header "Authorization: Bearer $OA_TOKEN"',
    );
  });

  it("refuses a name that is not shell- and TOML-safe", () => {
    for (const name of ["a b", "x;rm -rf", "a.b", "-x", "", "A"])
      expect(() => agentClients(URL_, { name }), name).toThrow(
        /invalid MCP server name/,
      );
  });

  it("never mentions non-existent `claude mcp login` and uses in-session `/mcp` for Claude Code OAuth", () => {
    for (const list of [
      agentClients(URL_),
      agentClients(URL_, { tokenFile: FILE }),
    ]) {
      expect(JSON.stringify(list)).not.toContain("claude mcp login");
      const claudeOauth = list.find(
        (s) => s.agent === "Claude Code" && s.variant === "oauth",
      );
      expect(claudeOauth?.verify).toContain("`/mcp`");
    }
  });
});

describe("agentClients: pi, omp, Hermes, OpenClaw (#2103)", () => {
  const FILE = "~/.open-artifacts/oa-example-com-pat-token";
  const URL_ = "https://oa.example.com/mcp";
  const order = (s: { agent: string }[]) => [...new Set(s.map((x) => x.agent))];
  it("lists the agents in the fixed order", () => {
    const want = [
      "Claude Code",
      "Codex CLI",
      "Cursor",
      "OpenCode",
      "pi",
      "oh-my-pi (omp)",
      "Hermes",
      "OpenClaw",
      "Generic",
    ];
    expect(order(agentClients(URL_))).toEqual(want);
    expect(order(agentClients(URL_, { tokenFile: FILE }))).toEqual(want);
  });
  it("reads the pi token from the file; the other three are OAuth only", () => {
    const s = agentClients(URL_, { tokenFile: FILE });
    const pi = s.find((x) => x.agent === "pi" && x.variant === "token");
    expect(pi?.code).toContain(`cat ${FILE}`);
    for (const a of ["oh-my-pi (omp)", "Hermes", "OpenClaw"])
      expect(s.some((x) => x.agent === a && x.variant === "token")).toBe(false);
  });
});
