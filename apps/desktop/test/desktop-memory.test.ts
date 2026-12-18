import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  desktopMemoryHome,
  memoryCredentialPath,
  readSafeMemoryCredential,
  writeSafeMemoryCredential,
} from "@oa/bus-adapter-claude-code";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createDesktopMemory,
  memoryAccess,
} from "../src/main/desktop-memory.ts";
import { exchangeDesktopAuthCode } from "../src/main/oauth-loopback.ts";

const origin = "https://team.example";
const userId = "A".repeat(16);
const tokenId = "B".repeat(16);
const profile = createHash("sha256").update(tokenId).digest("hex");
const access = { userId, profile };
const authorization = {
  client_id: "desktop-client",
  code: `${userId}:grant:one-use`,
};
const tokens = {
  access_token: `${userId}:grant:access`,
  refresh_token: `${userId}:grant:refresh`,
  expires_in: 3600,
};
const active = () => true;
const roots: string[] = [];
function setup() {
  const root = mkdtempSync(join(tmpdir(), "oa-desktop-memory-"));
  roots.push(root);
  return { root, store: desktopMemoryHome(root, profile) };
}
afterEach(() => {
  for (const path of roots.splice(0))
    rmSync(path, { recursive: true, force: true });
});

describe("Desktop Memory sign-in (#4889)", () => {
  it("only accepts this workspace’s capability and an opaque sign-in profile", () => {
    expect(memoryAccess({ origin, memory: access }, origin)).toEqual(access);
    for (const result of [
      { origin },
      { origin, memory: null },
      { origin: "https://another.example", memory: access },
      { origin, memory: { userId, profile: "../old" } },
      { origin, memory: { userId: "bad", profile } },
    ])
      expect(memoryAccess(result, origin)).toBeNull();
  });
  it("exchanges the second code with the same verifier, reuses it without prompts, and signs out without touching CLI or other grants", async () => {
    const { root, store } = setup();
    const cli = {
      origin,
      resource: `${origin}/memory/mcp`,
      access_token: "oa_pat_cli",
    };
    writeSafeMemoryCredential(root, cli);
    const open = vi.fn();
    const requests: URLSearchParams[] = [];
    const post: typeof fetch = async (url, init) => {
      expect(String(url)).toBe(`${origin}/oauth/token`);
      requests.push(new URLSearchParams(String(init?.body)));
      return Response.json(tokens);
    };
    const memory = createDesktopMemory(root, open, post);
    const result = await exchangeDesktopAuthCode({
      instanceOrigin: origin,
      code: "desktop-code",
      codeVerifier: "desktop-verifier",
      redirectUri: "open-artifacts://auth/callback",
      seedMemory: memory.seed,
      fetchFn: async (url, init) => {
        expect(url).toBe(`${origin}/auth/desktop/token`);
        expect(new URLSearchParams(String(init?.body)).get("memory")).toBe("1");
        return Response.json(
          {
            session_token: "oa_pat_original",
            token_id: tokenId,
            memory_oauth: authorization,
          },
          {
            headers: {
              "set-cookie":
                "__Host-oa_session=abc.sig123; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=2592000",
            },
          },
        );
      },
    });
    expect(result).toMatchObject({
      instanceOrigin: origin,
      tokenId,
      sessionToken: "oa_pat_original",
    });
    expect(JSON.stringify(result)).not.toMatch(/one-use|grant:|memory_oauth/);
    expect(Object.fromEntries(requests[0] ?? [])).toEqual({
      ...authorization,
      resource: `${origin}/memory/mcp`,
      code_verifier: "desktop-verifier",
      grant_type: "authorization_code",
      redirect_uri: `${origin}/auth/desktop/token`,
    });
    const record = readSafeMemoryCredential(store, origin);
    expect(record?.access_token).toBe(tokens.access_token);
    await Promise.all(
      [true, true, false].map((interactive) =>
        memory.ensure(origin, access, interactive, active),
      ),
    );
    expect(open).not.toHaveBeenCalled();
    expect(requests).toHaveLength(1);
    await expect(
      memory.ensure(
        origin,
        { ...access, userId: "C".repeat(16) },
        false,
        active,
      ),
    ).rejects.toThrow();
    await expect(
      memory.ensure("https://other.example", access, false, active),
    ).rejects.toThrow();
    await memory.forget(origin, "D".repeat(16));
    expect(readSafeMemoryCredential(store, origin)).toEqual(record);
    await memory.forget(origin, tokenId);
    expect(requests[1]?.get("token")).toBe(tokens.refresh_token);
    expect(existsSync(memoryCredentialPath(store, origin))).toBe(false);
    expect(readSafeMemoryCredential(root, origin)?.access_token).toBe(
      cli.access_token,
    );
  });
  it.each([
    "oa_machine_never",
    "oa_pat_never",
    `${userId}:other:token`,
    `${"C".repeat(16)}:grant:token`,
  ])("rejects a mismatched credential (%s)", async (access_token) => {
    const { root, store } = setup();
    const memory = createDesktopMemory(root, vi.fn(), async () =>
      Response.json({ ...tokens, access_token }),
    );
    await expect(
      memory.seed(origin, tokenId, authorization, "verifier"),
    ).rejects.toThrow();
    expect(readSafeMemoryCredential(store, origin)).toBeUndefined();
  });
  it.skipIf(process.platform === "win32")(
    "refuses a redirected profile before contacting the token endpoint",
    async () => {
      const { root, store } = setup();
      symlinkSync(root, store, "dir");
      const post = vi.fn();
      await expect(
        createDesktopMemory(root, vi.fn(), post).seed(
          origin,
          tokenId,
          authorization,
          "verifier",
        ),
      ).rejects.toThrow();
      expect(post).not.toHaveBeenCalled();
    },
  );

  function consent(owner = userId) {
    const { root, store } = setup();
    const open = vi.fn(async (raw: string) => {
      const url = new URL(raw);
      expect(url.origin + url.pathname).toBe(`${origin}/oauth/authorize`);
      expect(url.searchParams.get("resource")).toBe(`${origin}/memory/mcp`);
      expect(url.searchParams.get("code_challenge_method")).toBe("S256");
      const redirect = new URL(url.searchParams.get("redirect_uri") ?? "");
      expect(redirect.hostname).toBe("127.0.0.1");
      redirect.searchParams.set("code", "legacy-code");
      redirect.searchParams.set("state", url.searchParams.get("state") ?? "");
      const response = await fetch(redirect);
      expect(response.status).toBe(200);
    });
    const endpoints: Record<string, object> = {
      "/.well-known/oauth-protected-resource/memory/mcp": {
        resource: `${origin}/memory/mcp`,
        authorization_servers: [origin],
      },
      "/.well-known/oauth-authorization-server": {
        authorization_endpoint: `${origin}/oauth/authorize`,
        registration_endpoint: `${origin}/oauth/register`,
        token_endpoint: `${origin}/oauth/token`,
      },
      "/oauth/register": { client_id: "legacy-client" },
      "/oauth/token": {
        access_token: `${owner}:grant:access`,
        refresh_token: `${owner}:grant:refresh`,
      },
    };
    const memory = createDesktopMemory(root, open, async (input) => {
      const url = new URL(String(input));
      expect(url.origin).toBe(origin);
      return Response.json(endpoints[url.pathname]);
    });
    return { memory, store, open, endpoints };
  }
  it("uses the browser once across concurrent first toggles for a legacy session, never on a background check", async () => {
    const { memory, store, open } = consent();
    await expect(
      memory.ensure(origin, access, false, active),
    ).rejects.toThrow();
    await expect(
      memory.ensure(origin, access, true, () => false),
    ).rejects.toThrow();
    expect(open).not.toHaveBeenCalled();
    await Promise.all(
      [1, 2, 3].map(() => memory.ensure(origin, access, true, active)),
    );
    await memory.ensure(origin, access, true, active);
    expect(open).toHaveBeenCalledTimes(1);
    expect(readSafeMemoryCredential(store, origin)?.access_token).toBe(
      tokens.access_token,
    );
  });
  it("waits for explicit Retry if sign-in could not redeem the grant", async () => {
    const { memory, open } = consent();
    await expect(
      memory.seed(origin, tokenId, null, "verifier"),
    ).rejects.toThrow();
    await expect(memory.ensure(origin, access, true, active)).rejects.toThrow();
    expect(open).not.toHaveBeenCalled();
    await memory.ensure(origin, access, true, active, true);
    expect(open).toHaveBeenCalledTimes(1);
  });
  it("cancels the loopback listener on sign-out before any legacy authorization can be saved", async () => {
    const { memory, open, store } = consent();
    const opened = new Promise<void>((resolve) => {
      open.mockImplementationOnce(async () => resolve());
    });
    const attempt = expect(
      memory.ensure(origin, access, true, active),
    ).rejects.toThrow();
    await opened;
    await memory.forget(origin, tokenId);
    await attempt;
    expect(readSafeMemoryCredential(store, origin)).toBeUndefined();
  });
  it("refuses an external authorization server and a browser signed into a different account", async () => {
    const { memory, store, open, endpoints } = consent("D".repeat(16));
    endpoints["/.well-known/oauth-protected-resource/memory/mcp"] = {
      resource: `${origin}/memory/mcp`,
      authorization_servers: ["https://elsewhere.example"],
    };
    await expect(memory.ensure(origin, access, true, active)).rejects.toThrow();
    expect(open).not.toHaveBeenCalled();
    endpoints["/.well-known/oauth-protected-resource/memory/mcp"] = {
      resource: `${origin}/memory/mcp`,
      authorization_servers: [origin],
    };
    await expect(
      memory.ensure(origin, access, true, active, true),
    ).rejects.toThrow();
    expect(open).toHaveBeenCalledTimes(1);
    expect(readSafeMemoryCredential(store, origin)).toBeUndefined();
  });
});
