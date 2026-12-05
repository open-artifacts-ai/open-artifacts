import { env } from "cloudflare:workers";
import { newId } from "@oa/shared";
import { expect, it, vi } from "vitest";
import { OAuthEffects, settleOAuthBranches } from "../src/mcp/oauth-effects.js";
import {
  drainOAuthEffects,
  oauthEnv,
  resetOAuthStoreMarkers,
} from "../src/mcp/oauth-store.js";

it("drains the sibling and preserves the exact first rejection", async () => {
  const error = new Error("first storage rejection");
  let rejectFirst = (_: unknown) => {};
  let finishSecond = () => {};
  const first = new Promise<void>((_, reject) => {
    rejectFirst = reject;
  });
  const second = new Promise<void>((resolve) => {
    finishSecond = resolve;
  });
  let finished = false;
  const result = settleOAuthBranches([first, second]).finally(() => {
    finished = true;
  });
  const assertion = expect(result).rejects.toBe(error);
  rejectFirst(error);
  await first.catch(() => {});
  expect(finished).toBe(false);
  finishSecond();
  await assertion;
  expect(finished).toBe(true);
});

it("includes nested registered writes and retains uncertainty after rejection", async () => {
  const effects = new OAuthEffects();
  const error = new Error("unknown write result");
  let finishNested = () => {};
  const nested = new Promise<void>((resolve) => {
    finishNested = resolve;
  });
  const first = effects.watch(
    Promise.resolve().then(() => {
      effects.watch(nested);
      throw error;
    }),
  );
  const rejected = expect(first).rejects.toBe(error);
  let drained = false;
  const done = effects.drain().then((r) => {
    drained = true;
    return r;
  });
  await rejected;
  expect(drained).toBe(false);
  finishNested();
  expect(await done).toEqual({ uncertain: true, initiated: 2 });
  expect(await effects.drain()).toEqual({ uncertain: true, initiated: 2 });
});

it("observes the canonical dual store partial write without erasing the original error", async () => {
  resetOAuthStoreMarkers();
  const error = new Error("KV write returned an unknown result");
  const e = oauthEnv({
    ...env,
    OAUTH_STORE: "dual",
    OAUTH_KV: {
      put: vi.fn(async () => {
        throw error;
      }),
    } as unknown as KVNamespace,
  });
  const key = `grant:${newId()}:tracked`;
  await expect(e.OAUTH_KV.put(key, "value")).rejects.toBe(error);
  // The D1 branch did finish even though the KV branch rejected. Neither
  // the error nor negative reads are treated as a no-effect abort.
  expect(
    await env.DB.prepare("select value from oauth_kv where key=?")
      .bind(key)
      .first("value"),
  ).toBe("value");
  expect(await drainOAuthEffects(e)).toEqual({ uncertain: true, initiated: 1 });
});
