import { env as baseEnv } from "cloudflare:workers";
import { DESIGN_CREATE_PATH, DesignCommitSchema } from "@oa/shared";
import { expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { callerOf } from "../src/auth/authz.js";
import type { Env } from "../src/env.js";
import {
  authorizePage,
  commitNativeVersion,
  nativeCommandState,
  nativeSnapshot,
} from "../src/page-reads/index.js";
import { getUser } from "../src/services/users.js";
import { api as baseApi, login, requestCallerFor } from "./helpers.js";

const env = { ...baseEnv, FLAG_OVERRIDES: "design.enabled=true" } as Env;
const api: typeof baseApi = (a, path, auth, init = {}, e = env) =>
  baseApi(a, path, auth, init, e);
const app = createApp();

it("native APIs keep the minted page/action and refuse copied proofs or absent commit authority", async () => {
  const owner = await login(
    `native-boundary-${crypto.randomUUID()}@example.test`,
  );
  const create = async () => {
    const response = await api(app, DESIGN_CREATE_PATH, owner.cookie, {
      method: "POST",
      body: {
        title: "Boundary",
        requestId: crypto.randomUUID(),
        template: "blank",
      },
    });
    expect(response.status, await response.clone().text()).toBe(201);
    return DesignCommitSchema.parse(await response.json());
  };
  const [a, b] = [await create(), await create()];
  const member = await getUser(env, owner.userId);
  if (!member) throw new Error("missing owner");
  const who = requestCallerFor(callerOf(member));
  const read = await authorizePage(env, who, a.id, "version.file");
  const write = await authorizePage(env, who, a.id, "publish");
  expect((await nativeSnapshot(env, read)).version).toBe(1);
  // A proof's page is the only page input. Copying its fields does not mint
  // authority for the other target (or even for the original target).
  await expect(nativeSnapshot(env, { ...read, page: b.id })).rejects.toThrow(
    'no proof of "version.file"',
  );
  // @ts-expect-error the runtime action check must also reject a wrong-action proof
  await expect(nativeSnapshot(env, write)).rejects.toThrow(
    'no proof of "version.file"',
  );
  await expect(
    // @ts-expect-error read authority cannot enter the native writer state
    nativeCommandState(env, read, null, {
      requestId: crypto.randomUUID(),
      version: 1,
    }),
  ).rejects.toThrow('no proof of "publish"');
  const source = await nativeSnapshot(env, read);
  const { version: _version, ...values } = source;
  await expect(
    // @ts-expect-error a caller cannot manufacture the private native authority
    commitNativeVersion(env, {}, { source: values, inverse: "[]" }),
  ).rejects.toThrow("no native authority");
});

it("native snapshot checks current live-user status rather than a frozen request member", async () => {
  const owner = await login(
    `native-status-${crypto.randomUUID()}@example.test`,
  );
  const response = await api(app, DESIGN_CREATE_PATH, owner.cookie, {
    method: "POST",
    body: { title: "Live user", requestId: crypto.randomUUID() },
  });
  expect(response.status).toBe(201);
  const { id } = DesignCommitSchema.parse(await response.json());
  const member = await getUser(env, owner.userId);
  if (!member) throw new Error("missing owner");
  const proof = await authorizePage(
    env,
    requestCallerFor(callerOf(member)),
    id,
    "version.file",
  );
  await env.DB.prepare("update users set status='suspended' where id=?")
    .bind(owner.userId)
    .run();
  await expect(nativeSnapshot(env, proof)).rejects.toMatchObject({
    code: "not_found",
  });
});
