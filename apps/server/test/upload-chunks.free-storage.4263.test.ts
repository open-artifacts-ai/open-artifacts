import { env } from "cloudflare:workers";
import { newId, R, type UploadCreated } from "@oa/shared";
import { beforeAll, describe, expect, it } from "vitest";
import { withBrokerProps } from "../src/auth/broker-transport.js";
import { storedBytes } from "../src/billing/caps.js";
import { planNow, withPlanScope } from "../src/billing/features.js";
import type { Env } from "../src/env.js";
import { appendUploadChunk } from "../src/services/upload-chunks.js";
import { getUser } from "../src/services/users.js";
import {
  cachePlan,
  clearBilling,
  fakeBilling,
  H,
  send,
} from "./billing-helpers.js";
import { login } from "./helpers.js";

// #4263 review: an unsized chunked upload is held to the free storage cap on
// its running total, chunk by chunk, as the unsized PUT is.

const tag = newId().slice(0, 6).toLowerCase();
const b = fakeBilling();
const { props } = b;
const FREE = {
  tier: "solo",
  status: "active",
  trialEndsAt: 1,
  graceUntil: null,
  version: 1,
} as const;

let owner: { cookie: string; userId: string };
beforeAll(async () => {
  owner = await login(`t-chunk-${tag}@a.com`, "owner");
});

describe("append_upload_chunk free storage cap", () => {
  it("refuses the chunk that takes an unsized upload past the cap, and stores nothing for it", async () => {
    await clearBilling();
    await cachePlan(FREE);
    const used = await storedBytes(H);
    const e = {
      ...H,
      FEATURES: undefined,
      QUONFIG_SDK_KEY: undefined,
      QUONFIG_ENV: undefined,
      FLAG_OVERRIDES: "artifacts.react_runtime=true",
      FREE_STORAGE_BYTES: String(used + 10),
    } as unknown as Env;
    const made = await send(props, R.uploads, owner.cookie, {
      method: "POST",
      e,
      body: { path: "u.bin" },
    });
    expect(made.status).toBe(201);
    const up = (await made.json()) as UploadCreated;
    const user = await getUser(env as Env, owner.userId);
    if (!user) throw new Error("no user");
    const chunk = (index: number, data: string) =>
      withBrokerProps({ props }, () =>
        withPlanScope(e, async () => {
          await planNow(e);
          return appendUploadChunk(e, user, {
            uploadId: up.uploadId,
            index,
            data,
            encoding: "utf8",
          });
        }),
      );
    expect(await chunk(0, "aaaaaa")).toMatchObject({ receivedBytes: 6 });
    // 6 + 6 passes the 10 free bytes: refused on the running total.
    await expect(chunk(1, "bbbbbb")).rejects.toMatchObject({
      code: "plan_limit",
    });
    const n = await env.DB.prepare(
      "select count(*) n from upload_chunks where upload_id = ?",
    )
      .bind(up.uploadId)
      .first<{ n: number }>();
    expect(n?.n).toBe(1);
    await clearBilling();
  });
});
