import { env } from "cloudflare:workers";
import { newId } from "@oa/shared";
import { expect, it, vi } from "vitest";
import { OAuthEffects, settleOAuthBranches } from "../src/mcp/oauth-effects.js";
import {
  captureOAuthWriterOutcome,
  drainOAuthEffects,
  finishOAuthWriterOutcome,
  oauthEffectsFailure,
  oauthEnv,
  resetOAuthStoreMarkers,
} from "../src/mcp/oauth-store.js";

it("keeps authoritative outcomes separate for ordinary disjoint parallel puts", async () => {
  resetOAuthStoreMarkers();
  const e = oauthEnv({ ...env, OAUTH_STORE: "d1", OAUTH_KV: undefined });
  const owner = newId(),
    userId = newId(),
    a = newId(),
    b = newId();
  const first = captureOAuthWriterOutcome(
    e,
    owner,
    `oauth:writer-effect:${owner}:1`,
    { kind: "grant-put", userId, grantId: a },
  );
  const second = captureOAuthWriterOutcome(
    e,
    owner,
    `oauth:writer-effect:${owner}:2`,
    { kind: "grant-put", userId, grantId: b },
  );
  await Promise.all([
    e.OAUTH_KV.put(
      `grant:${userId}:${a}`,
      JSON.stringify({ id: a, userId, clientId: "a" }),
    ),
    e.OAUTH_KV.put(
      `grant:${userId}:${b}`,
      JSON.stringify({ id: b, userId, clientId: "b" }),
    ),
  ]);
  expect(finishOAuthWriterOutcome(e, first)).toMatchObject({
    owner,
    method: "settled",
    authoritative: "applied",
  });
  expect(finishOAuthWriterOutcome(e, second)).toMatchObject({
    owner,
    method: "settled",
    authoritative: "applied",
  });
  expect(await drainOAuthEffects(e)).toEqual({
    uncertain: false,
    initiated: 2,
  });
});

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
  expect(effects.failure()).toEqual({ failed: true, error });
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
  expect(oauthEffectsFailure(e)).toEqual({ failed: true, error });
});
