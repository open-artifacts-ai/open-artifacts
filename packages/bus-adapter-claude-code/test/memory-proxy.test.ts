import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createMemoryMcpProxy } from "../src/artifacts-proxy-main.ts";
import {
  ArtifactsMcpProxy,
  buildMemoryAuthorizeUrl,
  createMemoryTokenStore,
  createPkcePair,
  discoverMemoryOAuth,
  exchangeMemoryOAuthCode,
  MemoryAuthRequiredError,
  mcpEndpointUrl,
  memoryCredentialPath,
  memoryMcpUrl,
  probeMemoryEndpoint,
  readSafeMemoryCredential,
  SingleFlightTokenStore,
  writeSafeMemoryCredential,
} from "../src/index.ts";

const tempDirs: string[] = [];
function makeHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "oa-mem-proxy-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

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

  it("ArtifactsMcpProxy forwards to /memory/mcp with a memory-scoped token and unconditionally refuses oa_machine_ tokens", async () => {
    const seen: { url: string; auth: string | null; method: string }[] = [];
    const proxy = new ArtifactsMcpProxy({
      instance: "https://artifacts.example.com",
      endpoint: "/memory/mcp",
      tokens: new SingleFlightTokenStore({
        getToken: () => "u1:grant1:mem_oauth_access_token",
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
        auth: "Bearer u1:grant1:mem_oauth_access_token",
        method: "initialize",
      },
      {
        url: "https://artifacts.example.com/memory/mcp",
        auth: "Bearer u1:grant1:mem_oauth_access_token",
        method: "tools/list",
      },
    ]);

    // #3847 / Codex v2 Finding 10: ArtifactsMcpProxy MUST refuse sending oa_machine_ to /memory/mcp.
    let calledFetch = false;
    const machineBlocked = new ArtifactsMcpProxy({
      instance: "https://artifacts.example.com",
      endpoint: "/memory/mcp",
      tokens: new SingleFlightTokenStore({
        getToken: () => `oa_machine_${"a".repeat(32)}`,
      }),
      fetch: async () => {
        calledFetch = true;
        return new Response("unexpected", { status: 500 });
      },
    });
    await expect(machineBlocked.hello()).rejects.toBeInstanceOf(
      MemoryAuthRequiredError,
    );
    expect(calledFetch).toBe(false);
  });

  it("createMemoryMcpProxy NEVER sends machine.json credentials and runs its own memory-scoped OAuth 2.1 flow + 401 refresh", async () => {
    const home = makeHome();
    const origin = "https://artifacts.example.com";
    const resource = `${origin}/memory/mcp`;
    const machineToken = `oa_machine_${"b".repeat(40)}`;

    // Seed machine.json with a valid /mcp machine credential (0600).
    const machineFile = join(home, "machine.json");
    writeFileSync(
      machineFile,
      JSON.stringify({
        hub: "wss://artifacts.example.com/bus",
        label: "macbook",
        machine_token: machineToken,
      }),
      { mode: 0o600 },
    );

    // Without a memory-scoped credential, createMemoryMcpProxy MUST fail rather than falling back to machine.json!
    expect(() =>
      createMemoryMcpProxy({
        home,
        instance: origin,
        env: {},
      }),
    ).toThrow(/memory-scoped credential/i);

    // OAuth 2.1 discovery + PKCE + code exchange persists a 0600 memory credential.
    const meta = await discoverMemoryOAuth(origin, async (input) => {
      const u = String(input);
      if (u === `${origin}/.well-known/oauth-protected-resource/memory/mcp`) {
        return Response.json({
          resource,
          authorization_servers: [origin],
        });
      }
      if (u === `${origin}/.well-known/oauth-authorization-server`) {
        return Response.json({
          authorization_endpoint: `${origin}/oauth/authorize`,
          token_endpoint: `${origin}/oauth/token`,
          registration_endpoint: `${origin}/oauth/register`,
        });
      }
      return new Response("not found", { status: 404 });
    });
    expect(meta.resource).toBe(resource);
    expect(meta.tokenEndpoint).toBe(`${origin}/oauth/token`);

    const pkce = createPkcePair();
    const authUrl = buildMemoryAuthorizeUrl({
      metadata: meta,
      clientId: "mem-client-1",
      redirectUri: "http://127.0.0.1:4321/cb",
      codeChallenge: pkce.challenge,
      state: "state-1",
    });
    expect(authUrl.searchParams.get("resource")).toBe(resource);
    expect(authUrl.searchParams.get("code_challenge_method")).toBe("S256");

    const exchanged = await exchangeMemoryOAuthCode({
      home,
      metadata: meta,
      clientId: "mem-client-1",
      code: "auth-code-123",
      redirectUri: "http://127.0.0.1:4321/cb",
      codeVerifier: pkce.verifier,
      fetch: async (input, init) => {
        expect(String(input)).toBe(`${origin}/oauth/token`);
        const params = new URLSearchParams(String(init?.body ?? ""));
        expect(params.get("grant_type")).toBe("authorization_code");
        expect(params.get("resource")).toBe(resource);
        return Response.json({
          access_token: "u1:g1:mem_tok_v1",
          refresh_token: "u1:g1:mem_ref_v1",
          expires_in: 3600,
        });
      },
    });
    expect(exchanged.access_token).toBe("u1:g1:mem_tok_v1");

    // Refuses storing or reading oa_machine_ tokens and insecure 0644 files.
    expect(() =>
      writeSafeMemoryCredential(home, {
        origin,
        resource,
        access_token: machineToken,
      }),
    ).toThrow(/machine token/i);

    const seenAuth: string[] = [];
    const proxy = createMemoryMcpProxy({
      home,
      instance: origin,
      env: {},
      fetch: async (input, init) => {
        const u = String(input);
        if (u === `${origin}/oauth/token`) {
          const params = new URLSearchParams(String(init?.body ?? ""));
          expect(params.get("grant_type")).toBe("refresh_token");
          expect(params.get("refresh_token")).toBe("u1:g1:mem_ref_v1");
          expect(params.get("resource")).toBe(resource);
          return Response.json({
            access_token: "u1:g1:mem_tok_v2",
            refresh_token: "u1:g1:mem_ref_v2",
            expires_in: 3600,
          });
        }
        const auth = new Headers(init?.headers).get("authorization") ?? "";
        seenAuth.push(auth);
        if (auth === "Bearer u1:g1:mem_tok_v1") {
          return new Response("unauthorized", { status: 401 });
        }
        return Response.json({
          jsonrpc: "2.0",
          id: 1,
          result: { instructions: "refreshed memory ok" },
        });
      },
    });

    const hello = await proxy.hello();
    expect(hello.instructions).toBe("refreshed memory ok");
    expect(seenAuth).toEqual([
      "Bearer u1:g1:mem_tok_v1",
      "Bearer u1:g1:mem_tok_v2",
    ]);
    expect(seenAuth.every((a) => !a.includes("oa_machine_"))).toBe(true);
    // Persisted rotated token on disk!
    expect(readSafeMemoryCredential(home, origin)?.access_token).toBe(
      "u1:g1:mem_tok_v2",
    );

    // Permissions check: 0644 credential file is refused.
    chmodSync(memoryCredentialPath(home, origin), 0o644);
    expect(readSafeMemoryCredential(home, origin)).toBeUndefined();
    const store = createMemoryTokenStore({
      home,
      origin,
      env: { OA_MEMORY_TOKEN: machineToken },
    });
    expect(store.get()).toBeUndefined();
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
