import { createRemoteJWKSet } from "jose";
import type { Env } from "../env.js";
import { installCache } from "../install-cache.js";

const cacheFor = installCache(
  () => new Map<string, ReturnType<typeof createRemoteJWKSet>>(),
);
export function providerKeys(env: Env, url: string) {
  const cache = cacheFor(env);
  let keys = cache.get(url);
  if (!keys) {
    keys = createRemoteJWKSet(new URL(url));
    cache.set(url, keys);
  }
  return keys;
}
