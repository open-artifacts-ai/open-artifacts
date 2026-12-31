import { createHash } from "node:crypto";
import { lstatSync, unlinkSync } from "node:fs";
import {
  authenticateMemoryOAuth,
  desktopMemoryHome,
  exchangeMemoryOAuthCode,
  isDesktopMemoryGrant,
  type MemoryCredentialRecord,
  memoryAuthLock,
  memoryCredentialPath,
  memoryCredentialsDir,
  readSafeMemoryCredential,
  withCrossProcessLock,
} from "@oa/bus-adapter-claude-code";
import { checkedFile, privateDirectory } from "./bus-profile.ts";

export interface DesktopMemoryAccess {
  userId: string;
  profile: string;
}

export function memoryAccess(
  reply: unknown,
  origin: string,
): DesktopMemoryAccess | null {
  const result = reply as {
    origin?: unknown;
    memory?: Partial<DesktopMemoryAccess>;
  } | null;
  const access = result?.memory;
  return result?.origin === origin &&
    typeof access?.profile === "string" &&
    /^[a-f0-9]{64}$/.test(access.profile) &&
    typeof access.userId === "string" &&
    /^[1-9A-HJ-NP-Za-km-z]{16}$/.test(access.userId)
    ? { profile: access.profile, userId: access.userId }
    : null;
}

const profileOf = (tokenId: string) =>
  createHash("sha256").update(tokenId).digest("hex");

/** Main process only. Neither OAuth codes nor tokens enter IPC, app configs,
 * the shared machine profile, the CLI's Memory store, or diagnostic text. */
export function createDesktopMemory(
  busHome: string,
  openExternal: (url: string) => Promise<void>,
  fetchFn: typeof fetch = fetch,
) {
  const pending = new Map<
    string,
    { flight: Promise<void>; controller: AbortController }
  >();
  const needsRetry = new Set<string>();
  function prepare(profile: string) {
    const home = desktopMemoryHome(busHome, profile);
    privateDirectory(busHome);
    privateDirectory(home);
    privateDirectory(memoryCredentialsDir(home));
    return home;
  }

  async function seed(
    origin: string,
    tokenId: string,
    value: unknown,
    codeVerifier: string,
  ) {
    const profile = profileOf(tokenId);
    // The person just approved Memory. If redemption fails, surface the
    // partial result first, without automatically opening a second browser.
    needsRetry.add(profile);
    if (!value) throw new Error("Missing Memory authorization");
    const { client_id, code } = value as {
      client_id?: unknown;
      code?: unknown;
    };
    if (
      typeof client_id !== "string" ||
      !/^[\w-]+$/.test(client_id) ||
      typeof code !== "string" ||
      !/^[1-9A-HJ-NP-Za-km-z]{16}:[\w-]+:[\w-]+$/.test(code)
    )
      throw new Error("Invalid Memory authorization");
    const home = prepare(profile);
    await withCrossProcessLock(memoryAuthLock(home, origin), () =>
      exchangeMemoryOAuthCode({
        home,
        code,
        clientId: client_id,
        codeVerifier,
        metadata: {
          origin,
          resource: `${origin}/memory/mcp`,
          tokenEndpoint: `${origin}/oauth/token`,
        },
        redirectUri: `${origin}/auth/desktop/token`,
        fetch: fetchFn,
        beforeSave(record) {
          if (
            !isDesktopMemoryGrant(record, code.split(":")[0]) ||
            record.access_token.split(":")[1] !== code.split(":")[1]
          )
            throw new Error("Memory grant did not match the sign-in");
        },
      }),
    );
    needsRetry.delete(profile);
  }

  // Sign-ins from before combined consent (or before Memory was enabled)
  // need the normal Memory consent once, on an explicit app action only.
  async function ensure(
    origin: string,
    access: DesktopMemoryAccess,
    interactive: boolean,
    active: () => boolean,
    retry = false,
  ) {
    const { profile, userId } = access;
    const home = prepare(profile);
    const key = `${origin}:${profile}`;
    const check = () => {
      const current = readSafeMemoryCredential(home, origin);
      return current && isDesktopMemoryGrant(current, userId);
    };
    if (check()) return;
    if (!interactive || !active() || (!retry && needsRetry.has(profile)))
      throw new Error("Memory needs consent");
    let task = pending.get(key);
    if (!task) {
      const controller = new AbortController();
      const { signal } = controller;
      const flight = withCrossProcessLock(
        memoryAuthLock(home, origin),
        async () => {
          if (check()) return;
          const sameWorkspace = (url: URL) => {
            signal.throwIfAborted();
            if (url.origin !== origin || !active())
              throw new Error("Workspace changed");
          };
          await authenticateMemoryOAuth({
            home,
            origin,
            clientName: "Open Artifacts Desktop",
            browserSignal: signal,
            fetch: (input, init) => {
              sameWorkspace(
                new URL(input instanceof Request ? input.url : input),
              );
              return fetchFn(input, {
                ...init,
                signal: init?.signal
                  ? AbortSignal.any([signal, init.signal])
                  : signal,
              });
            },
            onAuthUrl() {}, // Never print the authorization URL.
            openBrowser: async (url) => {
              const target = new URL(url);
              sameWorkspace(target);
              if (target.pathname !== "/oauth/authorize") return false;
              await openExternal(url);
              return true;
            },
            beforeSave(record: MemoryCredentialRecord) {
              if (
                signal.aborted ||
                !active() ||
                !isDesktopMemoryGrant(record, userId)
              )
                throw new Error("Memory grant did not match the sign-in");
            },
          });
        },
      )
        .catch((error) => {
          if (!signal.aborted) needsRetry.add(profile);
          throw error;
        })
        .finally(() => pending.delete(key));
      task = { flight, controller };
      pending.set(key, task);
    }
    await task.flight;
    if (!active() || !check()) throw new Error("Memory authorization failed");
    needsRetry.delete(profile);
  }

  async function forget(origin: string, tokenId: string) {
    const profile = profileOf(tokenId);
    pending.get(`${origin}:${profile}`)?.controller.abort();
    needsRetry.delete(profile);
    const home = desktopMemoryHome(busHome, profile);
    if (!lstatSync(home, { throwIfNoEntry: false })) return;
    prepare(profile);
    const record = await withCrossProcessLock(
      memoryAuthLock(home, origin),
      async () => {
        const file = memoryCredentialPath(home, origin);
        const current = readSafeMemoryCredential(home, origin);
        if (checkedFile(file)) unlinkSync(file);
        return current;
      },
    );
    // Revoke the grant too. The server independently checks the Desktop
    // token's revocation even when this best-effort network call is offline.
    if (
      !record ||
      !isDesktopMemoryGrant(record) ||
      !record.refresh_token ||
      !record.client_id
    )
      return;
    await fetchFn(`${origin}/oauth/token`, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(5000),
      body: new URLSearchParams({
        token: record.refresh_token,
        token_type_hint: "refresh_token",
        client_id: record.client_id,
      }),
    });
  }
  return { seed, ensure, forget };
}
