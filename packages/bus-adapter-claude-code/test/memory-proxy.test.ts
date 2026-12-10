import { describe, expect, it } from "vitest";
import {
  ArtifactsMcpProxy,
  mcpEndpointUrl,
  memoryMcpUrl,
  probeMemoryEndpoint,
  SingleFlightTokenStore,
} from "../src/index.ts";

describe("oa-bus /memory/mcp proxy support (#1218)", () => {
  it("memoryMcpUrl builds <origin>/memory/mcp and rejects unsafe origins or paths", () => {
    expect(memoryMcpUrl("https://artifacts.example.com").href).toBe(
      "https://artifacts.example.com/memory/mcp",
    );
    expect(memoryMcpUrl("http://127.0.0.1:8787").href).toBe(
      "http://127.0.0.1:8787/memory/mcp",
    );
    expect(() => memoryMcpUrl("http://artifacts.example.com")).toThrow(/https/);
    expect(() =>
      memoryMcpUrl("https://user:pass@artifacts.example.com"),
    ).toThrow(/credentials/);
    expect(() => memoryMcpUrl("https://artifacts.example.com/sub")).toThrow(
      /origin/,
    );
    expect(() =>
      mcpEndpointUrl("https://artifacts.example.com", "/other" as never),
    ).toThrow(/unsupported MCP endpoint/);
  });

  it("ArtifactsMcpProxy forwards to /memory/mcp when endpoint is '/memory/mcp'", async () => {
    const seen: { url: string; auth: string | null; method: string }[] = [];
    const proxy = new ArtifactsMcpProxy({
      instance: "https://artifacts.example.com",
      endpoint: "/memory/mcp",
      tokens: new SingleFlightTokenStore({
        getToken: () => "oa_machine_test_token",
      }),
      fetch: async (input, init) => {
        const url = input instanceof URL ? input.href : String(input);
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          method: string;
        };
        const headers = new Headers(init?.headers);
        seen.push({
          url,
          auth: headers.get("authorization"),
          method: body.method,
        });
        if (body.method === "initialize") {
          return Response.json({
            jsonrpc: "2.0",
            id: 1,
            result: { instructions: "owner memory rules" },
          });
        }
        return Response.json({
          jsonrpc: "2.0",
          id: 1,
          result: { tools: [{ name: "load_memory" }] },
        });
      },
    });

    const hello = await proxy.hello();
    expect(hello.instructions).toBe("owner memory rules");
    const list = (await proxy.list({})) as { tools: { name: string }[] };
    expect(list.tools[0]?.name).toBe("load_memory");
    expect(seen).toEqual([
      {
        url: "https://artifacts.example.com/memory/mcp",
        auth: "Bearer oa_machine_test_token",
        method: "initialize",
      },
      {
        url: "https://artifacts.example.com/memory/mcp",
        auth: "Bearer oa_machine_test_token",
        method: "tools/list",
      },
    ]);
  });

  it("probeMemoryEndpoint returns true only when metadata confirms /memory/mcp, and fails closed on 404/errors", async () => {
    const enabled = await probeMemoryEndpoint(
      "https://artifacts.example.com",
      async (input) => {
        expect(String(input)).toBe(
          "https://artifacts.example.com/.well-known/oauth-protected-resource/memory/mcp",
        );
        return Response.json({
          resource: "https://artifacts.example.com/memory/mcp",
          resource_name: "Open Artifacts memory",
        });
      },
    );
    expect(enabled).toBe(true);

    // 404 (memory.enabled=false) -> false
    expect(
      await probeMemoryEndpoint(
        "https://artifacts.example.com",
        async () => new Response("Not found", { status: 404 }),
      ),
    ).toBe(false);

    // Mismatched resource -> false
    expect(
      await probeMemoryEndpoint("https://artifacts.example.com", async () =>
        Response.json({ resource: "https://evil.example/memory/mcp" }),
      ),
    ).toBe(false);

    // Network error -> false
    expect(
      await probeMemoryEndpoint("https://artifacts.example.com", async () => {
        throw new Error("network down");
      }),
    ).toBe(false);
  });
});
