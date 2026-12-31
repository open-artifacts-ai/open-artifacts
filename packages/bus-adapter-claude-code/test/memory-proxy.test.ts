import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createMemoryMcpProxy,
  ensureMemoryMcpProxy,
  resolveMemoryProxyOrigin,
} from "../src/artifacts-proxy-main.ts";
import {
  ArtifactsMcpProxy,
  buildMemoryAuthorizeUrl,
  createMemoryTokenStore,
  createPkcePair,
  desktopMemoryHome,
  discoverMemoryOAuth,
  exchangeMemoryOAuthCode,
  MemoryAuthRequiredError,
  mcpEndpointUrl,
  memoryAuthLock,
  memoryCredentialPath,
  memoryMcpUrl,
  probeMemoryEndpoint,
  readSafeMemoryCredential,
  refreshMemoryOAuthToken,
  resolveMemoryClientName,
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

describe("shared Memory OAuth credential (#3904)", () => {
  const origin = "https://team.example";
  const initial = {
    origin,
    resource: `${origin}/memory/mcp`,
    access_token: "AAAAAAAAAAAAAAAA:grant:old",
    refresh_token: "AAAAAAAAAAAAAAAA:grant:original",
    client_id: "client",
    token_endpoint: `${origin}/oauth/token`,
  };
  const rotated = {
    ...initial,
    access_token: "AAAAAAAAAAAAAAAA:grant:new",
    refresh_token: "AAAAAAAAAAAAAAAA:grant:rotated",
  };

  it.each([200, 503])(
    "15 stores share one file rotation past the stale age, first response %i",
    async (status) => {
      const home = makeHome();
      const file = writeSafeMemoryCredential(home, initial);
      let finish!: () => void;
      const held = new Promise<void>((resolve) => {
        finish = resolve;
      });
      let requests = 0;
      const waiters: (() => void)[] = [];
      const stores = Array.from({ length: 15 }, () =>
        createMemoryTokenStore({
          home,
          origin,
          now: () => Date.now() + 60_000,
          wait: () => new Promise<void>((resolve) => waiters.push(resolve)),
          fetch: async (_url, init) => {
            expect(
              new URLSearchParams(String(init?.body)).get("refresh_token"),
            ).toBe(initial.refresh_token);
            requests++;
            await held;
            if (requests === 1 && status === 503)
              return Response.json(
                { error: "temporarily_unavailable" },
                { status },
              );
            return Response.json(rotated);
          },
        }),
      );
      const results = stores.map((store) =>
        store.refresh(initial.access_token),
      );
      expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(initial);
      finish();
      if (status === 503) {
        await expect(results[0]).rejects.toThrow(/retry the request/i);
        expect(readSafeMemoryCredential(home, origin)).toEqual(initial);
      } else expect(await results[0]).toBe(rotated.access_token);
      expect(waiters).toHaveLength(14);
      for (const [i, wake] of waiters.entries()) {
        wake();
        expect(await results[i + 1]).toBe(rotated.access_token);
      }
      expect(requests).toBe(status === 200 ? 1 : 2);
      expect(readSafeMemoryCredential(home, origin)).toEqual(rotated);
      expect(existsSync(memoryAuthLock(home, origin))).toBe(false);
    },
  );

  it.each([400, 429, 503, 200])(
    "HTTP %i without tokens leaves the file intact and never starts consent",
    async (status) => {
      const home = makeHome();
      const file = writeSafeMemoryCredential(home, initial);
      const before = readFileSync(file, "utf8");
      let requests = 0;
      const store = createMemoryTokenStore({
        home,
        origin,
        interactiveAuth: true,
        fetch: async (url) => {
          expect(String(url)).toBe(initial.token_endpoint);
          if (++requests === 1)
            return Response.json(
              { error: "temporarily_unavailable" },
              { status },
            );
          return Response.json(rotated);
        },
      });
      await expect(store.refresh(initial.access_token)).rejects.toThrow(
        /retry the request/i,
      );
      expect(readFileSync(file, "utf8")).toBe(before);
      expect(await store.refresh(initial.access_token)).toBe(
        rotated.access_token,
      );
      expect(requests).toBe(2);
    },
  );

  it("reports a retryable refresh failure to MCP without reporting revocation", async () => {
    const home = makeHome();
    writeSafeMemoryCredential(home, initial);
    let revoked = false;
    const proxy = new ArtifactsMcpProxy({
      instance: origin,
      endpoint: "/memory/mcp",
      tokens: createMemoryTokenStore({
        home,
        origin,
        interactiveAuth: true,
        fetch: async () =>
          Response.json({ error: "temporarily_unavailable" }, { status: 503 }),
      }),
      fetch: async () => new Response(null, { status: 401 }),
      onRevoked: () => {
        revoked = true;
      },
    });
    await expect(proxy.list({})).rejects.toThrow(/retry the request/i);
    expect(revoked).toBe(false);
    expect(readSafeMemoryCredential(home, origin)).toEqual(initial);
  });

  it("a network failure releases the lock and the next caller reuses the saved grant", async () => {
    const home = makeHome();
    const file = writeSafeMemoryCredential(home, initial);
    const before = readFileSync(file, "utf8");
    const args = { home, origin, failedToken: initial.access_token };
    await expect(
      refreshMemoryOAuthToken({
        ...args,
        fetch: async () => {
          expect(existsSync(memoryAuthLock(home, origin))).toBe(true);
          throw new TypeError("connection reset");
        },
      }),
    ).rejects.toThrow("connection reset");
    expect(readFileSync(file, "utf8")).toBe(before);
    expect(existsSync(memoryAuthLock(home, origin))).toBe(false);
    expect(
      await refreshMemoryOAuthToken({
        ...args,
        fetch: async () => Response.json(rotated),
      }),
    ).toBe(rotated.access_token);
    expect(readSafeMemoryCredential(home, origin)).toEqual(rotated);
  });

  it("leaves a usable pair intact on a malformed rotation or failed rename", async () => {
    const home = makeHome();
    writeSafeMemoryCredential(home, initial);
    const store = createMemoryTokenStore({
      home,
      origin,
      interactiveAuth: true,
      fetch: async () => Response.json({ ...rotated, refresh_token: "" }),
    });
    await expect(store.refresh(initial.access_token)).rejects.toThrow(
      /retry the request/i,
    );
    expect(readSafeMemoryCredential(home, origin)).toEqual(initial);
    // An unexpected directory at the destination forces rename to fail.
    const other = makeHome();
    const target = memoryCredentialPath(other, origin);
    mkdirSync(dirname(target), { mode: 0o700 });
    mkdirSync(target);
    const before = readdirSync(dirname(target));
    expect(() => writeSafeMemoryCredential(other, rotated)).toThrow();
    expect(readdirSync(dirname(target))).toEqual(before);
  });

  it.each([200, 400, 503, "reset"] as const)(
    "a late %s adopts a replacement without overwriting or deleting it",
    async (status) => {
      const home = makeHome();
      writeSafeMemoryCredential(home, initial);
      const store = createMemoryTokenStore({
        home,
        origin,
        desktop: true,
        fetch: async () => {
          writeSafeMemoryCredential(home, rotated);
          if (status === "reset") throw new TypeError("connection reset");
          return status === 200
            ? Response.json({ access_token: "AAAAAAAAAAAAAAAA:grant:late" })
            : Response.json({ error: "invalid_grant" }, { status });
        },
      });
      expect(await store.refresh(initial.access_token)).toBe(
        rotated.access_token,
      );
      expect(readSafeMemoryCredential(home, origin)).toEqual(rotated);
    },
  );

  it("a late success cannot restore a signed-out grant", async () => {
    const home = makeHome();
    const file = writeSafeMemoryCredential(home, initial);
    const store = createMemoryTokenStore({
      home,
      origin,
      desktop: true,
      fetch: async () => {
        unlinkSync(file);
        return Response.json(rotated);
      },
    });
    expect(await store.refresh(initial.access_token)).toBeUndefined();
    expect(existsSync(file)).toBe(false);
  });
});

describe("Desktop Memory proxy (#4889)", () => {
  const origin = "https://team.example";
  const profile = "f".repeat(64);
  const prefix = "AAAAAAAAAAAAAAAA:grant:";
  const record = {
    origin,
    resource: `${origin}/memory/mcp`,
    access_token: `${prefix}access`,
    refresh_token: `${prefix}refresh`,
    client_id: "desktop",
    token_endpoint: `${origin}/oauth/token`,
  };
  it("requires an origin and private profile, ignoring CLI, PAT, environment and machine credentials", async () => {
    const home = makeHome();
    const env = {
      OA_DESKTOP_MEMORY: profile,
      OA_MEMORY_TOKEN: "oa_pat_env",
      OA_MEMORY_ORIGIN: origin,
    };
    const opts = { home, instance: origin, env, interactiveAuth: true };
    writeSafeMemoryCredential(home, record);
    const file = memoryCredentialPath(home, origin);
    writeFileSync(
      join(home, "machine.json"),
      JSON.stringify({ hub: origin, machine_token: "oa_machine_ignored" }),
    );
    await expect(
      ensureMemoryMcpProxy({ ...opts, instance: undefined }),
    ).rejects.toThrow(/explicit workspace/);
    expect(() => desktopMemoryHome(home, "../other")).toThrow();
    await expect(
      ensureMemoryMcpProxy({ ...opts, tokenFile: file }),
    ).rejects.toThrow(/No memory-scoped/);
    const store = desktopMemoryHome(home, profile);
    for (const extra of [
      { access_token: "oa_pat_not_oauth" },
      { token_endpoint: "https://other.example/oauth/token" },
      { refresh_token: "oa_machine_invalid" },
      { refresh_token: "BBBBBBBBBBBBBBBB:grant:other" },
      { client_secret: "private" },
    ]) {
      writeSafeMemoryCredential(store, { ...record, ...extra });
      expect(() => createMemoryMcpProxy(opts)).toThrow(/No memory-scoped/);
    }
    writeSafeMemoryCredential(store, record);
    expect(createMemoryMcpProxy(opts)).toBeInstanceOf(ArtifactsMcpProxy);
    expect(() =>
      createMemoryMcpProxy({ ...opts, instance: "https://other.example" }),
    ).toThrow(/No memory-scoped/);
  });
  it("shares refresh, retains the grant through a transient error and allows consent after invalid_grant", async () => {
    const home = makeHome();
    writeSafeMemoryCredential(home, record);
    let requests = 0;
    const store = createMemoryTokenStore({
      home,
      origin,
      desktop: true,
      interactiveAuth: true,
      fetch: async (url, init) => {
        expect(String(url)).toBe(record.token_endpoint);
        expect(new URLSearchParams(String(init?.body)).get("resource")).toBe(
          record.resource,
        );
        requests++;
        if (requests === 1)
          return Response.json({
            access_token: `${prefix}rotated`,
            refresh_token: `${prefix}new`,
          });
        if (requests === 2)
          return Response.json(
            { error: "temporarily_unavailable" },
            { status: 503 },
          );
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      },
    });
    const initial = store.get();
    const rotated = `${prefix}rotated`;
    expect(
      await Promise.all([store.refresh(initial), store.refresh(initial)]),
    ).toEqual([rotated, rotated]);
    expect(requests).toBe(1);
    await expect(store.refresh(rotated)).rejects.toThrow(/retry the request/i);
    expect(store.get()).toBe(rotated);
    expect(await store.refresh(rotated)).toBeUndefined();
    expect(store.get()).toBeUndefined();
    expect(requests).toBe(3);
  });
});

describe("oa-bus /memory/mcp proxy support (#1218)", () => {
  it("resolveMemoryClientName never defaults to generic Open Artifacts Memory (#6135)", () => {
    expect(resolveMemoryClientName("Open Artifacts Desktop")).toBe(
      "Open Artifacts Desktop",
    );
    const fallback = resolveMemoryClientName();
    expect(fallback).toMatch(/^Open Artifacts CLI \(.+\)$/);
    expect(fallback).not.toBe("Open Artifacts Memory");
  });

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

    // With interactiveAuth disabled and no memory credential, createMemoryMcpProxy MUST fail rather than falling back to machine.json!
    expect(() =>
      createMemoryMcpProxy({
        home,
        instance: origin,
        env: {},
        interactiveAuth: false,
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

  it("Codex v3 Finding 10: oa-bus mcp-memory starts the interactive /memory/mcp OAuth flow cleanly on first use instead of exiting without auth", async () => {
    const home = makeHome();
    const origin = "https://artifacts.example.com";
    const resource = `${origin}/memory/mcp`;
    const machineToken = `oa_machine_${"c".repeat(40)}`;

    // Seed machine.json to prove interactive auth NEVER reads or sends it.
    writeFileSync(
      join(home, "machine.json"),
      JSON.stringify({
        hub: "wss://artifacts.example.com/bus",
        label: "macbook",
        machine_token: machineToken,
      }),
      { mode: 0o600 },
    );

    const seenUrls: string[] = [];
    const openedUrls: string[] = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const u = input instanceof URL ? input.href : String(input);
      seenUrls.push(u);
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
      if (u === `${origin}/oauth/register`) {
        const regBody = JSON.parse(String(init?.body ?? "{}")) as {
          redirect_uris?: string[];
        };
        expect(regBody.redirect_uris?.[0]).toMatch(
          /^http:\/\/127\.0\.0\.1:\d+\/callback$/,
        );
        return Response.json({ client_id: "mem-dcr-client" }, { status: 201 });
      }
      if (u === `${origin}/oauth/token`) {
        const params = new URLSearchParams(String(init?.body ?? ""));
        expect(params.get("grant_type")).toBe("authorization_code");
        expect(params.get("client_id")).toBe("mem-dcr-client");
        expect(params.get("code")).toBe("interactive-code-xyz");
        expect(params.get("resource")).toBe(resource);
        expect(params.get("code_verifier")).toBeTruthy();
        return Response.json({
          access_token: "u1:g-live:mem_interactive_tok",
          refresh_token: "u1:g-live:mem_interactive_ref",
          expires_in: 3600,
        });
      }
      if (u === resource) {
        const auth = new Headers(init?.headers).get("authorization");
        expect(auth).toBe("Bearer u1:g-live:mem_interactive_tok");
        expect(auth).not.toContain("oa_machine_");
        return Response.json({
          jsonrpc: "2.0",
          id: 1,
          result: { instructions: "interactive first-use ok" },
        });
      }
      return new Response("not found", { status: 404 });
    };

    const proxy = await ensureMemoryMcpProxy({
      home,
      instance: origin,
      env: {},
      fetch: mockFetch,
      interactiveAuth: {
        onAuthUrl: (u) => openedUrls.push(u),
        openBrowser: async (authUrlStr) => {
          const authUrl = new URL(authUrlStr);
          expect(authUrl.searchParams.get("resource")).toBe(resource);
          expect(authUrl.searchParams.get("code_challenge_method")).toBe(
            "S256",
          );
          const cb = new URL(
            authUrl.searchParams.get("redirect_uri") as string,
          );
          cb.searchParams.set("code", "interactive-code-xyz");
          cb.searchParams.set(
            "state",
            authUrl.searchParams.get("state") as string,
          );
          // Hit the real local loopback callback server synchronously!
          const cbRes = await fetch(cb);
          expect(cbRes.status).toBe(200);
          return true;
        },
      },
    });

    expect(openedUrls.length).toBe(1);
    const hello = await proxy.hello();
    expect(hello.instructions).toBe("interactive first-use ok");
    expect(readSafeMemoryCredential(home, origin)?.access_token).toBe(
      "u1:g-live:mem_interactive_tok",
    );
    expect(seenUrls).toContain(`${origin}/oauth/register`);
    expect(seenUrls).toContain(`${origin}/oauth/token`);
  });

  it("Codex v3 Finding 11: trims whitespace before checking oa_machine_ prefix so whitespace-prefixed machine credentials can NEVER reach /memory/mcp", async () => {
    const home = makeHome();
    const origin = "https://artifacts.example.com";
    const resource = `${origin}/memory/mcp`;
    const baseMachine = `oa_machine_${"d".repeat(36)}`;

    for (const prefixed of [
      ` ${baseMachine}`,
      `   \t${baseMachine}  `,
      `\n${baseMachine}`,
    ]) {
      let calledFetch = false;
      const proxy = new ArtifactsMcpProxy({
        instance: origin,
        endpoint: "/memory/mcp",
        tokens: new SingleFlightTokenStore({
          getToken: () => prefixed,
        }),
        fetch: async () => {
          calledFetch = true;
          return new Response("unexpected", { status: 500 });
        },
      });
      await expect(proxy.hello()).rejects.toBeInstanceOf(
        MemoryAuthRequiredError,
      );
      expect(calledFetch).toBe(false);

      expect(() =>
        writeSafeMemoryCredential(home, {
          origin,
          resource,
          access_token: prefixed,
        }),
      ).toThrow(/machine token/i);
    }
  });

  it("Codex v3 Finding 12: binds OA_MEMORY_TOKEN strictly to an explicit matching OA_MEMORY_ORIGIN so multi-instance clients never leak tokens across origins", () => {
    const home = makeHome();
    const originA = "https://instance-a.example.com";
    const originB = "https://instance-b.example.com";
    const patA = "oa_pat_instance_a_secret_token";

    // 1. OA_MEMORY_TOKEN without OA_MEMORY_ORIGIN -> ignored!
    const warningsNoOrigin: string[] = [];
    const storeNoOrigin = createMemoryTokenStore({
      home,
      origin: originA,
      env: { OA_MEMORY_TOKEN: patA },
      onWarn: (m) => warningsNoOrigin.push(m),
    });
    expect(storeNoOrigin.get()).toBeUndefined();
    expect(warningsNoOrigin.some((w) => w.includes("OA_MEMORY_ORIGIN"))).toBe(
      true,
    );

    // 2. OA_MEMORY_TOKEN bound to originA while targeting originB -> ignored!
    const warningsMismatch: string[] = [];
    const storeMismatch = createMemoryTokenStore({
      home,
      origin: originB,
      env: { OA_MEMORY_TOKEN: patA, OA_MEMORY_ORIGIN: originA },
      onWarn: (m) => warningsMismatch.push(m),
    });
    expect(storeMismatch.get()).toBeUndefined();
    expect(warningsMismatch.some((w) => w.includes(originA))).toBe(true);

    // 3. OA_MEMORY_TOKEN bound to invalid OA_MEMORY_ORIGIN -> ignored!
    const storeBadOrigin = createMemoryTokenStore({
      home,
      origin: originA,
      env: {
        OA_MEMORY_TOKEN: patA,
        OA_MEMORY_ORIGIN: "http://insecure.example.com",
      },
    });
    expect(storeBadOrigin.get()).toBeUndefined();

    // 4. OA_MEMORY_TOKEN with matching OA_MEMORY_ORIGIN -> accepted!
    const storeMatch = createMemoryTokenStore({
      home,
      origin: originA,
      env: { OA_MEMORY_TOKEN: patA, OA_MEMORY_ORIGIN: originA },
    });
    expect(storeMatch.get()).toBe(patA);

    // 5. Even with matching OA_MEMORY_ORIGIN, a machine token is STILL refused!
    const storeMachine = createMemoryTokenStore({
      home,
      origin: originA,
      env: {
        OA_MEMORY_TOKEN: `  oa_machine_${"e".repeat(36)}`,
        OA_MEMORY_ORIGIN: originA,
      },
    });
    expect(storeMachine.get()).toBeUndefined();
  });

  it("Codex v4 Finding 9: oa-bus mcp-memory startup NEVER reads enrolled machine-token files (machine.json or instances/*.json)", () => {
    const home = makeHome();
    const origin = "https://artifacts.example.com";
    const machineFile = join(home, "machine.json");
    const instancesDir = join(home, "instances");
    const peerFile = join(instancesDir, "peer.json");
    mkdirSync(instancesDir, { recursive: true, mode: 0o700 });
    writeFileSync(
      machineFile,
      JSON.stringify({
        hub: "wss://machine-only.example.com/bus",
        label: "macbook",
        machine_token: `oa_machine_${"f".repeat(40)}`,
      }),
      { mode: 0o600 },
    );
    writeFileSync(
      peerFile,
      JSON.stringify({
        name: "peer",
        hub: "wss://peer.example.com/bus",
        machine_token: `oa_machine_${"1".repeat(40)}`,
      }),
      { mode: 0o600 },
    );

    // 1. With ONLY machine.json & instances/peer.json present, resolveMemoryProxyOrigin
    //    MUST NOT fall back to enrolled machine-token files.
    expect(() => resolveMemoryProxyOrigin(home, undefined, {})).toThrow(
      /No Open Artifacts instance origin found/i,
    );

    // 2. Make machine-token files completely unreadable (0o000) to guarantee
    //    they are NEVER opened or read during explicit --instance, OA_MEMORY_ORIGIN,
    //    stored memory credential, or non-secret config.json resolution.
    chmodSync(machineFile, 0o000);
    chmodSync(peerFile, 0o000);
    chmodSync(instancesDir, 0o000);
    try {
      expect(resolveMemoryProxyOrigin(home, origin)).toEqual({ origin });
      expect(
        resolveMemoryProxyOrigin(home, undefined, {
          OA_MEMORY_ORIGIN: origin,
        }),
      ).toEqual({ origin });

      // Non-secret config.json resolves cleanly without touching machine-token files.
      writeFileSync(
        join(home, "config.json"),
        JSON.stringify({ instance: "https://configured.example.com" }),
        { mode: 0o600 },
      );
      expect(resolveMemoryProxyOrigin(home)).toEqual({
        origin: "https://configured.example.com",
      });

      // Stored memory credential takes priority over config.json without touching machine-token files.
      writeSafeMemoryCredential(home, {
        origin,
        resource: `${origin}/memory/mcp`,
        access_token: "u1:g1:mem_only_token",
      });
      expect(resolveMemoryProxyOrigin(home)).toEqual({ origin });
      const proxy = createMemoryMcpProxy({
        home,
        instance: origin,
        env: {},
        interactiveAuth: false,
      });
      expect(proxy).toBeInstanceOf(ArtifactsMcpProxy);
    } finally {
      chmodSync(instancesDir, 0o700);
      chmodSync(peerFile, 0o600);
      chmodSync(machineFile, 0o600);
    }
  });

  it("Codex v5 Finding 3: tokenFile rejects JSON and enrolled machine-credential files (only accepts raw non-machine tokens)", () => {
    const home = makeHome();
    const origin = "https://mem-v5-f3.example.com";
    const warnings: string[] = [];

    // 1. Enrolled machine.json passed as tokenFile MUST be rejected!
    const machineJson = join(home, "machine.json");
    writeFileSync(
      machineJson,
      JSON.stringify({
        hub: "wss://mem-v5-f3.example.com/bus",
        machine_token: `oa_machine_${"a".repeat(32)}`,
      }),
      { mode: 0o600 },
    );
    const storeMachineJson = createMemoryTokenStore({
      home,
      origin,
      tokenFile: machineJson,
      env: {},
      onWarn: (m) => warnings.push(m),
    });
    expect(storeMachineJson.get()).toBeUndefined();

    // 2. Any arbitrary JSON object file (even without oa_machine_) MUST be rejected!
    const arbitraryJson = join(home, "creds.json");
    writeFileSync(
      arbitraryJson,
      JSON.stringify({ access_token: "oa_pat_inside_json" }),
      { mode: 0o600 },
    );
    const storeJson = createMemoryTokenStore({
      home,
      origin,
      tokenFile: arbitraryJson,
      env: {},
      onWarn: (m) => warnings.push(m),
    });
    expect(storeJson.get()).toBeUndefined();

    // 3. Raw oa_machine_ token file MUST be rejected!
    const rawMachine = join(home, "raw-machine.tok");
    writeFileSync(rawMachine, `oa_machine_${"b".repeat(32)}\n`, {
      mode: 0o600,
    });
    const storeRawMachine = createMemoryTokenStore({
      home,
      origin,
      tokenFile: rawMachine,
      env: {},
      onWarn: (m) => warnings.push(m),
    });
    expect(storeRawMachine.get()).toBeUndefined();

    // 4. Valid raw non-machine PAT / OAuth access token in 0600 file IS accepted!
    const validPat = join(home, "memory-pat.tok");
    writeFileSync(validPat, "oa_pat_valid_memory_token_123\n", { mode: 0o600 });
    const storeValid = createMemoryTokenStore({
      home,
      origin,
      tokenFile: validPat,
      env: {},
    });
    expect(storeValid.get()).toBe("oa_pat_valid_memory_token_123");
    expect(warnings.length).toBeGreaterThanOrEqual(3);
  });

  it("Codex v5 Finding 4: fresh install with only process.env OA_MEMORY_ORIGIN & OA_MEMORY_TOKEN works cleanly without --instance or opts.env", async () => {
    const home = makeHome();
    const origin = "https://fresh-env.example.com";
    const token = "oa_pat_fresh_install_token_456";
    const prevOrigin = process.env.OA_MEMORY_ORIGIN;
    const prevToken = process.env.OA_MEMORY_TOKEN;
    process.env.OA_MEMORY_ORIGIN = origin;
    process.env.OA_MEMORY_TOKEN = token;
    try {
      expect(resolveMemoryProxyOrigin(home)).toEqual({ origin });

      const seenAuth: string[] = [];
      const seenUrls: string[] = [];
      const mockFetch: typeof fetch = async (input, init) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        seenUrls.push(url);
        const h = new Headers(init?.headers);
        seenAuth.push(h.get("authorization") ?? "");
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            result: {
              protocolVersion: "2025-06-18",
              capabilities: { tools: {} },
              serverInfo: { name: "open-artifacts-memory", version: "0.1.0" },
              instructions: "fresh memory instructions",
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      };

      const proxy = await ensureMemoryMcpProxy({
        home,
        interactiveAuth: false,
        fetch: mockFetch,
      });
      const hello = await proxy.hello();
      expect(hello.instructions).toBe("fresh memory instructions");
      expect(seenUrls).toEqual([`${origin}/memory/mcp`]);
      expect(seenAuth).toEqual([`Bearer ${token}`]);
    } finally {
      if (prevOrigin === undefined) delete process.env.OA_MEMORY_ORIGIN;
      else process.env.OA_MEMORY_ORIGIN = prevOrigin;
      if (prevToken === undefined) delete process.env.OA_MEMORY_TOKEN;
      else process.env.OA_MEMORY_TOKEN = prevToken;
    }
  });

  it("Codex v6 Finding 2: tokenFile rejects ALL valid JSON payloads (null, booleans, numbers, strings, arrays, objects)", async () => {
    const home = makeHome();
    const origin = "https://artifacts.example.com";
    const jsonPayloads = [
      "null",
      "  null\n",
      "true",
      "false",
      "12345",
      "0",
      "-1.5",
      '"oa_pat_quoted_json_string"',
      "{}",
      '{"access_token":"oa_pat_from_json"}',
      "[]",
      '["oa_pat_from_array"]',
    ];
    for (let i = 0; i < jsonPayloads.length; i++) {
      const payload = jsonPayloads[i] as string;
      const tokenFile = join(home, `tok-json-${i}.txt`);
      writeFileSync(tokenFile, payload, { mode: 0o600 });
      chmodSync(tokenFile, 0o600);
      const warnings: string[] = [];
      const store = createMemoryTokenStore({
        home,
        origin,
        tokenFile,
        env: {},
        interactiveAuth: false,
        onWarn: (m) => warnings.push(m),
      });
      expect(
        store.get(),
        `must reject JSON payload ${payload}`,
      ).toBeUndefined();
      expect(
        warnings.some((w) => w.includes("tokenFile must contain a raw")),
        `expected warning for JSON payload ${payload}`,
      ).toBe(true);
    }

    // Control: a genuine raw PAT / bearer token IS accepted.
    const validFile = join(home, "tok-valid.txt");
    writeFileSync(validFile, "oa_pat_valid_raw_memory_token_123\n", {
      mode: 0o600,
    });
    chmodSync(validFile, 0o600);
    const validStore = createMemoryTokenStore({
      home,
      origin,
      tokenFile: validFile,
      env: {},
      interactiveAuth: false,
    });
    expect(validStore.get()).toBe("oa_pat_valid_raw_memory_token_123");
  });
});
