import { randomUUID } from "node:crypto";
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { normalizeInstanceOrigin } from "@oa/desktop-core";
import type { ElectronModuleLike } from "./electron-main.ts";

interface Revocation {
  purpose: "revoke";
  origin: string;
  id: string;
  token: string;
}

// Sign-out must clear the active token even while offline. Keep failed
// revocations separately, sealed with their destination by the OS keychain.
export function sessionRevocations(
  dir: string,
  storage: ElectronModuleLike["safeStorage"],
  request: typeof fetch,
  allowDevHttp: boolean,
) {
  async function send({ purpose, origin, id, token }: Revocation) {
    if (
      purpose !== "revoke" ||
      !/^[1-9A-HJ-NP-Za-km-z]{16}$/.test(id) ||
      !token ||
      normalizeInstanceOrigin(origin, { allowDevHttp }) !== origin
    )
      return false;
    const response = await request(`${origin}/api/v1/tokens/${id}`, {
      method: "DELETE",
      redirect: "error",
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(3000),
    });
    return response.ok || response.status === 401 || response.status === 404;
  }
  return {
    async revoke(origin: string, id: string, token: string) {
      const job: Revocation = { purpose: "revoke", origin, id, token };
      if (await send(job).catch(() => false)) return;
      if (!(await storage.isAsyncEncryptionAvailable())) return;
      const cipher = await storage.encryptStringAsync(JSON.stringify(job));
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileSync(join(dir, `${randomUUID()}.bin`), cipher, {
        flag: "wx",
        mode: 0o600,
      });
    },
    async retry() {
      const names = readdirSync(dir, { withFileTypes: true });
      for (const entry of names) {
        if (!entry.isFile() || !/^[a-f0-9-]{36}\.bin$/.test(entry.name))
          continue;
        const path = join(dir, entry.name);
        try {
          const { result } = await storage.decryptStringAsync(
            readFileSync(path),
          );
          if (await send(JSON.parse(result))) unlinkSync(path);
        } catch {
          // A locked keychain or offline workspace can recover next launch.
        }
      }
    },
  };
}
