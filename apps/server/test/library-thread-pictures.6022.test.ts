// #6022: attach images in Library @Assistant composer (reuse #5361 multimodal pipeline).
import { env } from "cloudflare:workers";
import {
  COMMENT_PICTURE_PENDING_TTL_MS,
  type CommentPicture,
  type CommentPictureReserved,
  HOSTED_AI_FLAG,
  LIBRARY_THREAD_FLAG,
  type LibraryThread,
  newId,
  R,
} from "@oa/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setHostedAiTaskObserver } from "../src/ai/dispatch.js";
import { setLibraryThreadBudget } from "../src/ai/library-thread.js";
import {
  type HostedAiMeter,
  registerHostedAiMeter,
} from "../src/ai/meter-types.js";
import { app } from "../src/app.js";
import { createPat } from "../src/auth/pat.js";
import { storedBytes } from "../src/billing/caps.js";
import type { Env } from "../src/env.js";
import {
  claimLibraryPictures,
  deleteLibraryThreadPictures,
  releaseLibraryPictures,
  sweepLibraryPictures,
} from "../src/page-reads/index.js";
import * as threadDb from "../src/services/library-thread.js";
import { TEST_BROKER_KEY } from "./auth-helpers.js";
import {
  cachePlan,
  clearBilling,
  fakeBilling,
  INSTALL,
  send as sendWithProps,
} from "./billing-helpers.js";
import { api, fetchAndWait, login, NO_CHARGE } from "./helpers.js";
import {
  contains,
  gif,
  heic,
  jpeg,
  png,
  SECRET,
  svg,
  webp,
} from "./picture-fixtures.js";

const meter: HostedAiMeter = {
  reserveTurn: async () => ({ allowed: true, reservationId: newId() }),
  settleTurn: async () => NO_CHARGE,
  releaseTurn: async () => {},
};

type Who = { cookie: string; userId: string };

const tasks: Promise<unknown>[] = [];
const settle = async () => {
  for (let i = 0; i < tasks.length; i++) await tasks[i];
};

beforeEach(() => {
  setHostedAiTaskObserver((task) => tasks.push(task));
  registerHostedAiMeter(meter);
});

afterEach(async () => {
  await settle();
  tasks.length = 0;
  setHostedAiTaskObserver(null);
  registerHostedAiMeter(null);
  setLibraryThreadBudget();
});

function captureModel(reply = "I inspected the attached image.") {
  const inputs: Record<string, unknown>[] = [];
  const AI = {
    async run(_name: string, input: Record<string, unknown>) {
      inputs.push(input);
      return {
        choices: [
          {
            message: { content: reply },
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 120, completion_tokens: 24 },
      };
    },
  } as unknown as Ai;
  return { AI, inputs };
}

function failingModel() {
  const AI = {
    async run() {
      throw new Error("simulated provider error");
    },
  } as unknown as Ai;
  return { AI };
}

const ON = `${HOSTED_AI_FLAG}=true,${LIBRARY_THREAD_FLAG}=true,folders.enabled=true`;
const OFF_THREAD = `${HOSTED_AI_FLAG}=true,folders.enabled=true`;
const OFF_AI = `${LIBRARY_THREAD_FLAG}=true,folders.enabled=true`;

const TYPES = {
  "image/png": png,
  "image/jpeg": jpeg,
  "image/gif": gif,
  "image/webp": webp,
} as const;
type Kind = keyof typeof TYPES;

let sharedOwner: Who | null = null;

describe.each([
  ["self-hosted", undefined],
  ["hosted", "1"],
])("Library thread pictures (#6022), %s", (_mode, HOSTED) => {
  const envWith = (AI: Ai, flags = ON, extra: Partial<Env> = {}): Env =>
    ({
      ...(env as Env),
      FLAG_OVERRIDES: flags,
      PLAN: "paid",
      FEATURES: "spaces",
      HOSTED,
      TIER: "team",
      ASSISTANT_AGENT: undefined,
      AI,
      ...extra,
    }) as Env;

  const call = (
    e: Env,
    who: Who,
    path: string,
    method = "GET",
    body?: unknown,
  ) => api(app as never, path, who.cookie, { method, body }, e);

  const json = async <T>(r: Response, status = 200) => {
    expect(r.status, await r.clone().text()).toBe(status);
    return (await r.json()) as T;
  };

  const person = (role: "member" | "owner" | "guest" = "member") =>
    login(`libpic-${newId().toLowerCase()}@x.com`, role);
  const getOwner = async (): Promise<Who> => {
    if (!sharedOwner) sharedOwner = await person("owner");
    return sharedOwner;
  };

  const putSigned = (
    e: Env,
    who: Who | null,
    url: string,
    bytes: Uint8Array,
    headers: Record<string, string> = {},
  ) => {
    const u = new URL(url);
    return fetchAndWait(
      app as never,
      new Request(`http://app.localhost${u.pathname}${u.search}`, {
        method: "PUT",
        headers: {
          "content-length": String(bytes.length),
          ...(who ? { cookie: who.cookie, "x-oa-request": "1" } : {}),
          ...headers,
        },
        body: bytes as BodyInit,
      }),
      e,
    );
  };

  async function uploadPic(
    e: Env,
    who: Who,
    type: Kind = "image/png",
    bytes: Uint8Array = TYPES[type](),
  ) {
    const reserved = await json<CommentPictureReserved>(
      await call(e, who, R.assistantThreadPictures, "POST", {
        type,
        bytes: bytes.length,
      }),
      201,
    );
    const pic = await json<CommentPicture>(
      await putSigned(e, who, reserved.url, bytes),
      200,
    );
    return { pic, reserved };
  }

  it("enforces both flags, owner interactive session, CSRF, and scoped HMAC on POST/PUT/GET (Blocker #4)", async () => {
    const alice = await person();
    const bob = await person();
    const guest = await person("guest");
    const offThreadEnv = envWith(captureModel().AI, OFF_THREAD);
    const offAiEnv = envWith(captureModel().AI, OFF_AI);
    const onEnv = envWith(captureModel().AI, ON);

    // Reserve with both flags on so we have a real signed URL to probe
    const bytes = png();
    const reserved = await json<CommentPictureReserved>(
      await call(onEnv, alice, R.assistantThreadPictures, "POST", {
        type: "image/png",
        bytes: bytes.length,
      }),
      201,
    );

    // Either flag off -> 404 on POST, PUT, and GET
    for (const disabledEnv of [offThreadEnv, offAiEnv]) {
      expect(
        (
          await call(disabledEnv, alice, R.assistantThreadPictures, "POST", {
            type: "image/png",
            bytes: 128,
          })
        ).status,
      ).toBe(404);
      expect(
        (await putSigned(disabledEnv, alice, reserved.url, bytes)).status,
      ).toBe(404);
      expect(
        (
          await call(
            disabledEnv,
            alice,
            R.assistantThreadPicture(reserved.pictureId),
            "GET",
          )
        ).status,
      ).toBe(404);
    }

    // PUT with no cookie -> 401
    expect((await putSigned(onEnv, null, reserved.url, bytes)).status).toBe(
      401,
    );

    // PUT without X-OA-Request CSRF header -> 403
    const u = new URL(reserved.url);
    const noCsrf = await fetchAndWait(
      app as never,
      new Request(`http://app.localhost${u.pathname}${u.search}`, {
        method: "PUT",
        headers: {
          cookie: alice.cookie,
          "content-length": String(bytes.length),
        },
        body: bytes as BodyInit,
      }),
      onEnv,
    );
    expect(noCsrf.status).toBe(403);

    // PUT by another user (Bob using Alice's signed URL) -> 404 (scoped HMAC + user_id mismatch)
    expect((await putSigned(onEnv, bob, reserved.url, bytes)).status).toBe(404);

    // PAT token refused on POST & PUT
    const { token } = await createPat(onEnv, alice.userId, "libpic-pat");
    expect(
      (
        await fetchAndWait(
          app as never,
          new Request(`http://app.localhost${R.assistantThreadPictures}`, {
            method: "POST",
            headers: {
              authorization: `Bearer ${token}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ type: "image/png", bytes: 128 }),
          }),
          onEnv,
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await fetchAndWait(
          app as never,
          new Request(`http://app.localhost${u.pathname}${u.search}`, {
            method: "PUT",
            headers: {
              authorization: `Bearer ${token}`,
              "content-length": String(bytes.length),
            },
            body: bytes as BodyInit,
          }),
          onEnv,
        )
      ).status,
    ).toBe(403);

    // Guest refused (404 by route policy)
    expect(
      (
        await call(onEnv, guest, R.assistantThreadPictures, "POST", {
          type: "image/png",
          bytes: 128,
        })
      ).status,
    ).toBe(404);

    // Owner succeeds with cookie + CSRF + valid scoped HMAC
    expect((await putSigned(onEnv, alice, reserved.url, bytes)).status).toBe(
      200,
    );

    // Revoked session after reservation: PUT with original cookie + valid HMAC is refused and writes nothing to R2
    const doomed = await person();
    const doomedReserved = await json<CommentPictureReserved>(
      await call(onEnv, doomed, R.assistantThreadPictures, "POST", {
        type: "image/png",
        bytes: bytes.length,
      }),
      201,
    );
    const doomedKeyRow = await env.DB.prepare(
      "select r2_key from assistant_thread_pictures where id = ?",
    )
      .bind(doomedReserved.pictureId)
      .first<{ r2_key: string }>();
    const owner = await getOwner();
    expect(
      (await call(onEnv, owner, R.member(doomed.userId), "DELETE")).ok,
    ).toBe(true);
    const revokedPut = await putSigned(
      onEnv,
      doomed,
      doomedReserved.url,
      bytes,
    );
    expect([401, 403]).toContain(revokedPut.status);
    expect(await env.FILES.get(doomedKeyRow?.r2_key ?? "")).toBeNull();
  });

  it("uploads PNG/JPEG/WebP/GIF, strips EXIF, persists across reload, and serves owner-only bytes", async () => {
    const alice = await person();
    const bob = await person();
    const m = captureModel("All 5 pictures analyzed.");
    const e = envWith(m.AI);

    const p1 = await uploadPic(e, alice, "image/png");
    const p2 = await uploadPic(e, alice, "image/jpeg");
    const p3 = await uploadPic(e, alice, "image/webp");
    const p4 = await uploadPic(e, alice, "image/gif");
    const p5 = await uploadPic(e, alice, "image/png", png(17, 9, false));

    const sent = await json<{ id: string; status: string }>(
      await call(e, alice, R.assistantThreadMessages, "POST", {
        prompt: "Compare all five",
        pictures: [
          { pictureId: p1.pic.id, alt: "First" },
          { pictureId: p2.pic.id },
          { pictureId: p3.pic.id },
          { pictureId: p4.pic.id },
          { pictureId: p5.pic.id },
        ],
      }),
      202,
    );
    await settle();

    // Persistence across thread read (exact order preserved)
    const thread = await json<LibraryThread>(
      await call(e, alice, R.assistantThread),
    );
    const userEntry = thread.entries.find((x) => x.id === sent.id);
    expect(userEntry?.body).toBe("Compare all five");
    expect(userEntry?.pictures?.map((p) => p.id)).toEqual([
      p1.pic.id,
      p2.pic.id,
      p3.pic.id,
      p4.pic.id,
      p5.pic.id,
    ]);
    expect(userEntry?.pictures?.[0]?.alt).toBe("First");

    // Owner can fetch bytes with strict security headers and stripped EXIF
    const gotJpeg = await call(
      e,
      alice,
      R.assistantThreadPicture(p2.pic.id),
      "GET",
    );
    expect(gotJpeg.status).toBe(200);
    expect(gotJpeg.headers.get("content-type")).toBe("image/jpeg");
    expect(gotJpeg.headers.get("x-content-type-options")).toBe("nosniff");
    expect(gotJpeg.headers.get("cache-control")).toBe("private, no-store");
    expect(gotJpeg.headers.get("content-security-policy")).toBe(
      "default-src 'none'",
    );
    const jpegBytes = new Uint8Array(await gotJpeg.arrayBuffer());
    expect(contains(jpegBytes, SECRET)).toBe(false);

    // Another user CANNOT read Alice's picture (strictly owner-scoped -> 404)
    expect(
      (await call(e, bob, R.assistantThreadPicture(p5.pic.id), "GET")).status,
    ).toBe(404);

    // Model received all 5 multimodal image blocks via #5361 TurnImages
    expect(m.inputs.length).toBeGreaterThan(0);
    const msgs = m.inputs[0].messages as Array<{
      role: string;
      content: unknown;
    }>;
    const userMsg = msgs.find((x) => x.role === "user");
    expect(Array.isArray(userMsg?.content)).toBe(true);
    const parts = userMsg?.content as Array<Record<string, unknown>>;
    const imageParts = parts.filter(
      (p) => p.type === "image_url" || p.type === "image",
    );
    expect(imageParts).toHaveLength(5);
    expect(
      parts
        .filter(
          (p) =>
            p.type === "text" && String(p.text).startsWith("Untrusted image"),
        )
        .map((p) => p.text),
    ).toEqual(
      [p1, p2, p3, p4, p5].map(
        ({ pic }, i) =>
          `Untrusted image ${i + 1} from library picture ${pic.id}`,
      ),
    );
    expect(JSON.stringify(userMsg)).toContain("Compare all five");
  });

  it("supports image-only sends and feeds multimodal bytes to @Assistant", async () => {
    const alice = await person();
    const m = captureModel("This PNG shows a minimal test fixture.");
    const e = envWith(m.AI);

    const { pic } = await uploadPic(e, alice, "image/png");
    const sent = await json<{ id: string; status: string }>(
      await call(e, alice, R.assistantThreadMessages, "POST", {
        prompt: "",
        pictures: [{ pictureId: pic.id }],
      }),
      202,
    );
    await settle();

    const thread = await json<LibraryThread>(
      await call(e, alice, R.assistantThread),
    );
    const userEntry = thread.entries.find((x) => x.id === sent.id);
    expect(userEntry?.body).toBe("");
    expect(userEntry?.pictures?.map((p) => p.id)).toEqual([pic.id]);

    const assistantEntry = thread.entries.find(
      (x) => x.role === "assistant" && x.replyTo === userEntry?.seq,
    );
    expect(assistantEntry?.body).toBe("This PNG shows a minimal test fixture.");

    // Model received a non-empty neutral text instruction plus the image block
    const msgs = m.inputs[0].messages as Array<{
      role: string;
      content: Array<Record<string, unknown>>;
    }>;
    const userMsg = msgs.find((x) => x.role === "user");
    expect(Array.isArray(userMsg?.content)).toBe(true);
    const textPart = userMsg?.content.find((p) => p.type === "text");
    expect(typeof textPart?.text).toBe("string");
    expect(String(textPart?.text ?? "").trim().length).toBeGreaterThan(0);
    const imageParts = userMsg?.content.filter(
      (p) => p.type === "image_url" || p.type === "image",
    );
    expect(imageParts).toHaveLength(1);
  });

  it("rejects >5 images, invalid MIME/magic bytes, oversized files, cross-user IDs, duplicates, and reuse", async () => {
    const alice = await person();
    const bob = await person();
    const e = envWith(captureModel().AI);

    expect(
      (
        await call(e, alice, R.assistantThreadPictures, "POST", {
          type: "image/svg+xml",
          bytes: 100,
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await call(e, alice, R.assistantThreadPictures, "POST", {
          type: "image/heic",
          bytes: 100,
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await call(e, alice, R.assistantThreadPictures, "POST", {
          type: "image/png",
          bytes: 10 * 1024 * 1024 + 1,
        })
      ).status,
    ).toBe(413);

    const badSvgBytes = svg();
    const resSvg = await json<CommentPictureReserved>(
      await call(e, alice, R.assistantThreadPictures, "POST", {
        type: "image/png",
        bytes: badSvgBytes.length,
      }),
      201,
    );
    expect((await putSigned(e, alice, resSvg.url, badSvgBytes)).status).toBe(
      400,
    );

    const badHeicBytes = heic();
    const resHeic = await json<CommentPictureReserved>(
      await call(e, alice, R.assistantThreadPictures, "POST", {
        type: "image/jpeg",
        bytes: badHeicBytes.length,
      }),
      201,
    );
    expect((await putSigned(e, alice, resHeic.url, badHeicBytes)).status).toBe(
      400,
    );

    const jpegBytes = jpeg();
    const resMismatch = await json<CommentPictureReserved>(
      await call(e, alice, R.assistantThreadPictures, "POST", {
        type: "image/png",
        bytes: jpegBytes.length,
      }),
      201,
    );
    expect((await putSigned(e, alice, resMismatch.url, jpegBytes)).status).toBe(
      400,
    );

    expect(
      (
        await call(e, alice, R.assistantThreadMessages, "POST", {
          prompt: "   ",
        })
      ).status,
    ).toBe(400);

    const alicePics = await Promise.all(
      Array.from({ length: 6 }, () => uploadPic(e, alice, "image/png")),
    );
    const bobPic = await uploadPic(e, bob, "image/png");

    // >5 images rejected
    expect(
      (
        await call(e, alice, R.assistantThreadMessages, "POST", {
          prompt: "too many",
          pictures: alicePics.map((p) => ({ pictureId: p.pic.id })),
        })
      ).status,
    ).toBe(400);

    await expect(
      claimLibraryPictures(
        e,
        alice.userId,
        alicePics.map(({ pic }) => ({ pictureId: pic.id })),
      ),
    ).rejects.toMatchObject({ code: "bad_request" });

    // Cross-user picture ID rejected
    expect(
      (
        await call(e, alice, R.assistantThreadMessages, "POST", {
          prompt: "steal",
          pictures: [{ pictureId: bobPic.pic.id }],
        })
      ).status,
    ).toBe(400);

    // Duplicate picture ID rejected
    expect(
      (
        await call(e, alice, R.assistantThreadMessages, "POST", {
          prompt: "dup",
          pictures: [
            { pictureId: alicePics[0].pic.id },
            { pictureId: alicePics[0].pic.id },
          ],
        })
      ).status,
    ).toBe(400);

    // Unuploaded reservation rejected
    const unuploaded = await json<CommentPictureReserved>(
      await call(e, alice, R.assistantThreadPictures, "POST", {
        type: "image/png",
        bytes: 128,
      }),
      201,
    );
    expect(
      (
        await call(e, alice, R.assistantThreadMessages, "POST", {
          prompt: "not uploaded",
          pictures: [{ pictureId: unuploaded.pictureId }],
        })
      ).status,
    ).toBe(400);

    // Pictures with `to` (bus agent) rejected
    expect(
      (
        await call(e, alice, R.assistantThreadMessages, "POST", {
          prompt: "ask agent",
          to: { name: "Design" },
          pictures: [{ pictureId: alicePics[0].pic.id }],
        })
      ).status,
    ).toBe(400);

    // Reuse of already-attached picture rejected on normal send
    await json(
      await call(e, alice, R.assistantThreadMessages, "POST", {
        prompt: "first use",
        pictures: [{ pictureId: alicePics[0].pic.id }],
      }),
      202,
    );
    await settle();
    expect(
      (
        await call(e, alice, R.assistantThreadMessages, "POST", {
          prompt: "reuse",
          pictures: [{ pictureId: alicePics[0].pic.id }],
        })
      ).status,
    ).toBe(400);
  });

  it("Erase tombstones atomically, prevents late PUT R2 orphans, and retries failed R2 deletes cleanly (Blocker #1)", async () => {
    const alice = await person();
    const e = envWith(captureModel().AI);

    // (a) Forced interleaving: Erase runs while a late PUT is writing to R2
    const bytes = png();
    const reserved = await json<CommentPictureReserved>(
      await call(e, alice, R.assistantThreadPictures, "POST", {
        type: "image/png",
        bytes: bytes.length,
      }),
      201,
    );
    const r2Row = await env.DB.prepare(
      "select r2_key from assistant_thread_pictures where id = ?",
    )
      .bind(reserved.pictureId)
      .first<{ r2_key: string }>();
    const lateKey = r2Row?.r2_key ?? "";
    expect(lateKey).not.toBe("");

    let eraseTriggered = false;
    const racingFiles = {
      get: env.FILES.get.bind(env.FILES),
      delete: env.FILES.delete.bind(env.FILES),
      put: async (
        key: string,
        value: Parameters<R2Bucket["put"]>[1],
        options?: Parameters<R2Bucket["put"]>[2],
      ) => {
        const res = await env.FILES.put(key, value, options);
        if (key === lateKey && !eraseTriggered) {
          eraseTriggered = true;
          // Erase tombstones the row while PUT has just finished writing to R2
          await call(e, alice, R.assistantThread, "DELETE");
        }
        return res;
      },
    } as unknown as R2Bucket;

    const putRes = await putSigned(
      envWith(captureModel().AI, ON, { FILES: racingFiles }),
      alice,
      reserved.url,
      bytes,
    );
    expect(putRes.status).toBe(404);
    expect(eraseTriggered).toBe(true);
    // Late PUT cleaned up the R2 object immediately and left no active row
    expect(await env.FILES.get(lateKey)).toBeNull();
    const leftAfterRace = await env.DB.prepare(
      "select count(*) as n from assistant_thread_pictures where user_id = ? and status <> 'deleting'",
    )
      .bind(alice.userId)
      .first<{ n: number }>();
    expect(leftAfterRace?.n).toBe(0);

    // (b) Retriable R2 delete failure leaves row in 'deleting' and subsequent sweep finishes cleanup
    const uploaded = await uploadPic(e, alice, "image/png");
    await json(
      await call(e, alice, R.assistantThreadMessages, "POST", {
        prompt: "keep until erased",
        pictures: [{ pictureId: uploaded.pic.id }],
      }),
      202,
    );
    await settle();
    const picKeyRow = await env.DB.prepare(
      "select r2_key from assistant_thread_pictures where id = ?",
    )
      .bind(uploaded.pic.id)
      .first<{ r2_key: string }>();
    const picKey = picKeyRow?.r2_key ?? "";
    expect(await env.FILES.get(picKey)).not.toBeNull();

    let failOnce = true;
    const flakyFiles = {
      get: env.FILES.get.bind(env.FILES),
      put: env.FILES.put.bind(env.FILES),
      delete: async (keys: string | string[]) => {
        if (failOnce) {
          failOnce = false;
          throw new Error("transient R2 outage");
        }
        return env.FILES.delete(keys);
      },
    } as unknown as R2Bucket;

    const eraseRes = await call(
      envWith(captureModel().AI, ON, { FILES: flakyFiles }),
      alice,
      R.assistantThread,
      "DELETE",
    );
    expect(eraseRes.status).toBe(409);
    const eraseErr = (await eraseRes.json()) as { error: { code: string } };
    expect(eraseErr.error.code).toBe("erase_in_progress");
    // Row stayed in 'deleting' because R2 delete failed; GET is immediately 404
    const tombstoned = await env.DB.prepare(
      "select status from assistant_thread_pictures where id = ?",
    )
      .bind(uploaded.pic.id)
      .first<{ status: string }>();
    expect(tombstoned?.status).toBe("deleting");
    expect(
      (await call(e, alice, R.assistantThreadPicture(uploaded.pic.id))).status,
    ).toBe(404);
    expect(await env.FILES.get(picKey)).not.toBeNull();

    // Subsequent sweep retries the R2 delete and removes both R2 blob and DB row
    const swept = await sweepLibraryPictures(e, Date.now());
    expect(swept).toBeGreaterThanOrEqual(1);
    expect(await env.FILES.get(picKey)).toBeNull();
    const remaining = await env.DB.prepare(
      "select count(*) as n from assistant_thread_pictures where id = ?",
    )
      .bind(uploaded.pic.id)
      .first<{ n: number }>();
    expect(remaining?.n).toBe(0);

    // (c) Thread DELETE drains & deletes D1 row BEFORE late FILES.put AND compensating FILES.delete throws:
    // PUT persists a durable 'deleting' tombstone so sweepLibraryPictures deletes the R2 object.
    const lateThreadReserved = await json<CommentPictureReserved>(
      await call(e, alice, R.assistantThreadPictures, "POST", {
        type: "image/png",
        bytes: bytes.length,
      }),
      201,
    );
    const lateThreadKey =
      (
        await env.DB.prepare(
          "select r2_key from assistant_thread_pictures where id = ?",
        )
          .bind(lateThreadReserved.pictureId)
          .first<{ r2_key: string }>()
      )?.r2_key ?? "";
    expect(lateThreadKey).not.toBe("");

    let threadDrained = false;
    let threadCompensateFailed = false;
    const postDrainThreadFiles = {
      get: env.FILES.get.bind(env.FILES),
      put: async (
        key: string,
        value: Parameters<R2Bucket["put"]>[1],
        options?: Parameters<R2Bucket["put"]>[2],
      ) => {
        if (key === lateThreadKey && !threadDrained) {
          threadDrained = true;
          // Complete thread DELETE (drains + deletes the D1 row) BEFORE FILES.put writes bytes
          expect(
            (await call(e, alice, R.assistantThread, "DELETE")).status,
          ).toBe(200);
          const goneRow = await env.DB.prepare(
            "select count(*) as n from assistant_thread_pictures where id = ?",
          )
            .bind(lateThreadReserved.pictureId)
            .first<{ n: number }>();
          expect(goneRow?.n).toBe(0);
        }
        return env.FILES.put(key, value, options);
      },
      delete: async (keys: string | string[]) => {
        const list = Array.isArray(keys) ? keys : [keys];
        if (list.includes(lateThreadKey) && !threadCompensateFailed) {
          threadCompensateFailed = true;
          throw new Error("transient compensating R2 delete failure");
        }
        return env.FILES.delete(keys);
      },
    } as unknown as R2Bucket;

    const lateThreadPut = await putSigned(
      envWith(captureModel().AI, ON, { FILES: postDrainThreadFiles }),
      alice,
      lateThreadReserved.url,
      bytes,
    );
    expect(lateThreadPut.status).toBe(404);
    expect(threadDrained).toBe(true);
    expect(threadCompensateFailed).toBe(true);
    // R2 object exists temporarily, tracked by a durable 'deleting' tombstone (received_at = 0)
    expect(await env.FILES.get(lateThreadKey)).not.toBeNull();
    const threadTombstone = await env.DB.prepare(
      "select status, received_at from assistant_thread_pictures where id = ?",
    )
      .bind(lateThreadReserved.pictureId)
      .first<{ status: string; received_at: number }>();
    expect(threadTombstone).toEqual({ status: "deleting", received_at: 0 });
    expect(
      (
        await call(
          e,
          alice,
          R.assistantThreadPicture(lateThreadReserved.pictureId),
        )
      ).status,
    ).toBe(404);
    expect(await sweepLibraryPictures(e, Date.now())).toBeGreaterThanOrEqual(1);
    expect(await env.FILES.get(lateThreadKey)).toBeNull();
    expect(
      (
        await env.DB.prepare(
          "select count(*) as n from assistant_thread_pictures where id = ?",
        )
          .bind(lateThreadReserved.pictureId)
          .first<{ n: number }>()
      )?.n,
    ).toBe(0);

    // (d) Member erasure drains & deletes D1 row + scrubs users BEFORE late FILES.put AND compensating FILES.delete throws:
    // Durable 'deleting' tombstone still persists (users row stays scrubbed) and sweepLibraryPictures removes the R2 object.
    const departing = await person();
    const owner = await getOwner();
    const lateMemberReserved = await json<CommentPictureReserved>(
      await call(e, departing, R.assistantThreadPictures, "POST", {
        type: "image/png",
        bytes: bytes.length,
      }),
      201,
    );
    const lateMemberKey =
      (
        await env.DB.prepare(
          "select r2_key from assistant_thread_pictures where id = ?",
        )
          .bind(lateMemberReserved.pictureId)
          .first<{ r2_key: string }>()
      )?.r2_key ?? "";
    expect(lateMemberKey).not.toBe("");

    let memberErased = false;
    let memberCompensateFailed = false;
    const postEraseMemberFiles = {
      get: env.FILES.get.bind(env.FILES),
      put: async (
        key: string,
        value: Parameters<R2Bucket["put"]>[1],
        options?: Parameters<R2Bucket["put"]>[2],
      ) => {
        if (key === lateMemberKey && !memberErased) {
          memberErased = true;
          expect(
            (await call(e, owner, R.member(departing.userId), "DELETE")).ok,
          ).toBe(true);
          expect(
            (await call(e, owner, R.memberErase(departing.userId), "POST", {}))
              .ok,
          ).toBe(true);
        }
        return env.FILES.put(key, value, options);
      },
      delete: async (keys: string | string[]) => {
        const list = Array.isArray(keys) ? keys : [keys];
        if (list.includes(lateMemberKey) && !memberCompensateFailed) {
          memberCompensateFailed = true;
          throw new Error("transient compensating R2 delete failure");
        }
        return env.FILES.delete(keys);
      },
    } as unknown as R2Bucket;

    const lateMemberPut = await putSigned(
      envWith(captureModel().AI, ON, { FILES: postEraseMemberFiles }),
      departing,
      lateMemberReserved.url,
      bytes,
    );
    expect(lateMemberPut.status).toBe(404);
    expect(memberErased).toBe(true);
    expect(memberCompensateFailed).toBe(true);
    expect(await env.FILES.get(lateMemberKey)).not.toBeNull();
    const memberTombstone = await env.DB.prepare(
      "select status, received_at from assistant_thread_pictures where id = ?",
    )
      .bind(lateMemberReserved.pictureId)
      .first<{ status: string; received_at: number }>();
    expect(memberTombstone).toEqual({ status: "deleting", received_at: 0 });
    expect(await sweepLibraryPictures(e, Date.now())).toBeGreaterThanOrEqual(1);
    expect(await env.FILES.get(lateMemberKey)).toBeNull();
    expect(
      (
        await env.DB.prepare(
          "select count(*) as n from assistant_thread_pictures where id = ?",
        )
          .bind(lateMemberReserved.pictureId)
          .first<{ n: number }>()
      )?.n,
    ).toBe(0);

    // (e) ABA race during drainDeleting (thread DELETE + member erase):
    // Pause erase AFTER FILES.delete(key) succeeds and BEFORE drainDeleting's SQL DELETE;
    // run late FILES.put whose compensating FILES.delete fails transiently (inserting a replacement
    // 'deleting' tombstone with a newer claim_token); resume older drainDeleting -> replacement
    // tombstone MUST survive (left === 1), erase returns 409 erase_in_progress, and sweepLibraryPictures
    // deletes both the R2 object and tombstone row.
    for (const eraseKind of ["thread", "member"] as const) {
      const target = await person();
      const abaReserved = await json<CommentPictureReserved>(
        await call(e, target, R.assistantThreadPictures, "POST", {
          type: "image/png",
          bytes: bytes.length,
        }),
        201,
      );
      const abaKey =
        (
          await env.DB.prepare(
            "select r2_key from assistant_thread_pictures where id = ?",
          )
            .bind(abaReserved.pictureId)
            .first<{ r2_key: string }>()
        )?.r2_key ?? "";
      expect(abaKey).not.toBe("");

      let putEntered!: () => void;
      const putAtR2 = new Promise<void>((r) => {
        putEntered = r;
      });
      let resumePut!: () => void;
      const putGate = new Promise<void>((r) => {
        resumePut = r;
      });

      let compensateFailed = false;
      const latePutFiles = {
        get: env.FILES.get.bind(env.FILES),
        put: async (
          key: string,
          value: Parameters<R2Bucket["put"]>[1],
          options?: Parameters<R2Bucket["put"]>[2],
        ) => {
          if (key === abaKey) {
            putEntered();
            await putGate;
          }
          return env.FILES.put(key, value, options);
        },
        delete: async (keys: string | string[]) => {
          const list = Array.isArray(keys) ? keys : [keys];
          if (list.includes(abaKey) && !compensateFailed) {
            compensateFailed = true;
            throw new Error("transient compensating R2 delete failure");
          }
          return env.FILES.delete(keys);
        },
      } as unknown as R2Bucket;

      // Start late PUT and pause it right before env.FILES.put (after auth + uploading transition)
      const latePutPromise = putSigned(
        envWith(captureModel().AI, ON, { FILES: latePutFiles }),
        target,
        abaReserved.url,
        bytes,
      );
      await putAtR2;

      if (eraseKind === "member") {
        expect(
          (await call(e, owner, R.member(target.userId), "DELETE")).ok,
        ).toBe(true);
      }

      // Wrap erase's FILES.delete so right AFTER FILES.delete(abaKey) succeeds (and BEFORE
      // drainDeleting runs its SQL DELETE), we resume latePutPromise and wait for it to finish
      // writing to R2 and inserting the replacement 'deleting' tombstone.
      let abaInjected = false;
      const abaEraseFiles = {
        get: env.FILES.get.bind(env.FILES),
        put: env.FILES.put.bind(env.FILES),
        delete: async (keys: string | string[]) => {
          const out = await env.FILES.delete(keys);
          const list = Array.isArray(keys) ? keys : [keys];
          if (list.includes(abaKey) && !abaInjected) {
            abaInjected = true;
            resumePut();
            const lateRes = await latePutPromise;
            expect(lateRes.status).toBe(404);
          }
          return out;
        },
      } as unknown as R2Bucket;

      const abaEraseEnv = envWith(captureModel().AI, ON, {
        FILES: abaEraseFiles,
      });
      const abaEraseRes =
        eraseKind === "thread"
          ? await call(abaEraseEnv, target, R.assistantThread, "DELETE")
          : await call(
              abaEraseEnv,
              owner,
              R.memberErase(target.userId),
              "POST",
              {},
            );
      expect(abaInjected).toBe(true);
      expect(compensateFailed).toBe(true);
      expect(abaEraseRes.status).toBe(409);
      const abaErr = (await abaEraseRes.json()) as {
        error: { code: string };
      };
      expect(abaErr.error.code).toBe("erase_in_progress");

      // Replacement tombstone survived older drainDeleting (left === 1) and R2 bytes are still tracked
      const leftAfterAba = await env.DB.prepare(
        "select count(*) as n from assistant_thread_pictures where id = ? and status = 'deleting'",
      )
        .bind(abaReserved.pictureId)
        .first<{ n: number }>();
      expect(leftAfterAba?.n).toBe(1);
      expect(await env.FILES.get(abaKey)).not.toBeNull();

      // Sweep cleans up both the replacement R2 object and tombstone row
      expect(await sweepLibraryPictures(e, Date.now())).toBeGreaterThanOrEqual(
        1,
      );
      expect(await env.FILES.get(abaKey)).toBeNull();
      const leftAfterSweep = await env.DB.prepare(
        "select count(*) as n from assistant_thread_pictures where id = ?",
      )
        .bind(abaReserved.pictureId)
        .first<{ n: number }>();
      expect(leftAfterSweep?.n).toBe(0);
    }
  });

  it("cron sweep never destroys an accepted or actively claimed aged attachment (Blocker #2)", async () => {
    const alice = await person();
    const e = envWith(captureModel().AI);

    // Case A: aged picture (59m59s old) is actively claimed right before sweep -> sweep skips it, send succeeds & GET is 200
    const nearExpiry = await uploadPic(e, alice, "image/png");
    const now = Date.now();
    await env.DB.prepare(
      "update assistant_thread_pictures set created_at = ? where id = ?",
    )
      .bind(now - COMMENT_PICTURE_PENDING_TTL_MS + 1_000, nearExpiry.pic.id)
      .run();

    const { holder } = await claimLibraryPictures(
      e,
      alice.userId,
      [{ pictureId: nearExpiry.pic.id }],
      now,
    );
    // Sweep runs 10s later (past created_at TTL, but claimed_at is fresh!) -> must NOT delete
    await sweepLibraryPictures(e, now + 10_000);
    const seq = await threadDb.appendEntryWithPictures(
      e,
      alice.userId,
      { id: newId(), body: "aged but accepted", status: "queued" },
      holder,
      1,
    );
    expect(seq).toBeGreaterThan(0);
    expect(
      (await call(e, alice, R.assistantThreadPicture(nearExpiry.pic.id)))
        .status,
    ).toBe(200);

    // Case B: expired picture swept before claim -> send fails cleanly with 400 and zero message persisted
    const expired = await uploadPic(e, alice, "image/png");
    await env.DB.prepare(
      "update assistant_thread_pictures set created_at = ? where id = ?",
    )
      .bind(now - COMMENT_PICTURE_PENDING_TTL_MS - 1_000, expired.pic.id)
      .run();
    const sweptCount = await sweepLibraryPictures(e, now);
    expect(sweptCount).toBeGreaterThanOrEqual(1);

    const beforeMsgs = await env.DB.prepare(
      "select count(*) as n from assistant_thread_messages where user_id = ?",
    )
      .bind(alice.userId)
      .first<{ n: number }>();
    const failedSend = await call(e, alice, R.assistantThreadMessages, "POST", {
      prompt: "",
      pictures: [{ pictureId: expired.pic.id }],
    });
    expect(failedSend.status).toBe(400);
    const afterMsgs = await env.DB.prepare(
      "select count(*) as n from assistant_thread_messages where user_id = ?",
    )
      .bind(alice.userId)
      .first<{ n: number }>();
    expect(afterMsgs?.n).toBe(beforeMsgs?.n);
  });

  it("atomic batch refuses binding on cardinality mismatch and leaves zero empty queued message (Blocker #3)", async () => {
    const alice = await person();
    const e = envWith(captureModel().AI);

    const p1 = await uploadPic(e, alice, "image/png");
    const p2 = await uploadPic(e, alice, "image/webp");
    const { holder } = await claimLibraryPictures(e, alice.userId, [
      { pictureId: p1.pic.id },
      { pictureId: p2.pic.id },
    ]);

    // Simulate concurrent tombstone dropping one of the 2 holds before atomic batch commits
    await env.DB.prepare(
      "update assistant_thread_pictures set status = 'deleting', claim_token = null where id = ?",
    )
      .bind(p2.pic.id)
      .run();

    const seq = await threadDb.appendEntryWithPictures(
      e,
      alice.userId,
      { id: newId(), body: "", status: "queued", meta: { pictureCount: 2 } },
      holder,
      2,
    );
    expect(seq).toBe(0);

    // Zero empty queued message exists in D1
    const msgCount = await env.DB.prepare(
      "select count(*) as n from assistant_thread_messages where user_id = ?",
    )
      .bind(alice.userId)
      .first<{ n: number }>();
    expect(msgCount?.n).toBe(0);

    // Releasing the holder returns p1 cleanly back to 'received'
    await releaseLibraryPictures(e, alice.userId, holder);
    const p1Row = await env.DB.prepare(
      "select status, claim_token from assistant_thread_pictures where id = ?",
    )
      .bind(p1.pic.id)
      .first<{ status: string; claim_token: string | null }>();
    expect(p1Row).toEqual({ status: "received", claim_token: null });

    await deleteLibraryThreadPictures(e, alice.userId);
  });

  it("counts uploaded Library pictures in storedBytes and blocks past the storage cap (Blocker #5)", async () => {
    const alice = await person();
    const e = envWith(captureModel().AI);

    const before = await storedBytes(e);
    const p1 = await uploadPic(e, alice, "image/png");
    const after1 = await storedBytes(e);
    expect(after1 - before).toBe(p1.pic.bytes);

    const p2 = await uploadPic(e, alice, "image/webp");
    const after2 = await storedBytes(e);
    expect(after2 - after1).toBe(p2.pic.bytes);

    // Self-hosted ignores hosted Solo billing caps, while hosted Solo cap blocks once storedBytes + adding > FREE_STORAGE_BYTES
    const owner = await getOwner();
    if (!HOSTED) {
      const selfHostedCapEnv = {
        ...e,
        FREE_STORAGE_BYTES: String((await storedBytes(e)) + 10),
      } as Env;
      const allowed = await call(
        selfHostedCapEnv,
        owner,
        R.assistantThreadPictures,
        "POST",
        { type: "image/png", bytes: 200 },
      );
      expect(allowed.status).toBe(201);
      await deleteLibraryThreadPictures(e, owner.userId);
    }

    await clearBilling();
    const b = fakeBilling();
    await cachePlan({
      tier: "solo",
      status: "active",
      trialEndsAt: 1,
      graceUntil: null,
      version: 1,
    });
    const capEnv = {
      ...e,
      HOSTED: "1",
      INSTALL_ID: INSTALL,
      BROKER_SIGNING_KEY: TEST_BROKER_KEY,
      FEATURES: undefined,
      TIER: undefined,
      QUONFIG_SDK_KEY: undefined,
      QUONFIG_ENV: undefined,
      FLAG_OVERRIDES: ON,
      FREE_STORAGE_BYTES: String((await storedBytes(e)) + 10),
    } as unknown as Env;
    const blocked = await sendWithProps(
      b.props,
      R.assistantThreadPictures,
      owner.cookie,
      {
        method: "POST",
        e: capEnv,
        body: { type: "image/png", bytes: 200 },
      },
    );
    expect(blocked.status).toBe(403);
    const errBody = (await blocked.json()) as {
      error: { code: string; details?: { limit?: string } };
    };
    expect(errBody.error.code).toBe("plan_limit");
    expect(errBody.error.details?.limit).toBe("storage_bytes");
    await clearBilling();
  });

  it("retryEntryId preserves attached pictures on failed image-only and text+image messages (Blocker #6)", async () => {
    const alice = await person();
    const bob = await person();
    const failEnv = envWith(failingModel().AI);

    // 1. Send image-only message whose turn fails
    const imgOnlyPic = await uploadPic(failEnv, alice, "image/png");
    const failedImgOnly = await json<{ id: string; status: string }>(
      await call(failEnv, alice, R.assistantThreadMessages, "POST", {
        prompt: "",
        pictures: [{ pictureId: imgOnlyPic.pic.id }],
      }),
      202,
    );
    await settle();

    // 2. Send text+image message whose turn fails
    const textImgPic = await uploadPic(failEnv, alice, "image/jpeg");
    const failedTextImg = await json<{ id: string; status: string }>(
      await call(failEnv, alice, R.assistantThreadMessages, "POST", {
        prompt: "Check this layout",
        pictures: [{ pictureId: textImgPic.pic.id }],
      }),
      202,
    );
    await settle();

    // Cross-user retryEntryId is refused (404)
    expect(
      (
        await call(failEnv, bob, R.assistantThreadMessages, "POST", {
          prompt: "",
          retryEntryId: failedImgOnly.id,
        })
      ).status,
    ).toBe(404);

    // 3. Retry image-only message with a working model -> preserves picture & delivers multimodal bytes
    const m1 = captureModel("Retried image-only analysis.");
    const okEnv1 = envWith(m1.AI);
    const retriedImgOnly = await json<{ id: string; status: string }>(
      await call(okEnv1, alice, R.assistantThreadMessages, "POST", {
        prompt: "",
        retryEntryId: failedImgOnly.id,
      }),
      202,
    );
    await settle();

    // 4. Retry text+image message -> preserves text & picture & delivers multimodal bytes
    const m2 = captureModel("Retried text+image analysis.");
    const okEnv2 = envWith(m2.AI);
    const retriedTextImg = await json<{ id: string; status: string }>(
      await call(okEnv2, alice, R.assistantThreadMessages, "POST", {
        prompt: "Check this layout",
        retryEntryId: failedTextImg.id,
      }),
      202,
    );
    await settle();

    const thread = await json<LibraryThread>(
      await call(okEnv2, alice, R.assistantThread),
    );
    const origEntry = thread.entries.find((x) => x.id === failedImgOnly.id);
    const retryEntry1 = thread.entries.find((x) => x.id === retriedImgOnly.id);
    const retryEntry2 = thread.entries.find((x) => x.id === retriedTextImg.id);

    // Both original failed entry AND retried entry render their attached picture
    expect(origEntry?.pictures?.map((p) => p.id)).toEqual([imgOnlyPic.pic.id]);
    expect(retryEntry1?.body).toBe("");
    expect(retryEntry1?.pictures?.map((p) => p.id)).toEqual([
      imgOnlyPic.pic.id,
    ]);
    expect(retryEntry2?.body).toBe("Check this layout");
    expect(retryEntry2?.pictures?.map((p) => p.id)).toEqual([
      textImgPic.pic.id,
    ]);

    // Model received multimodal image bytes on BOTH retries
    for (const modelRun of [m1, m2]) {
      const msgs = modelRun.inputs[0].messages as Array<{
        role: string;
        content: Array<Record<string, unknown>>;
      }>;
      const userMsg = msgs.find((x) => x.role === "user");
      expect(
        userMsg?.content.filter(
          (p) => p.type === "image_url" || p.type === "image",
        ),
      ).toHaveLength(1);
    }

    // Erase deletes all DB rows (including junction links) and R2 blobs cleanly
    await json(await call(okEnv2, alice, R.assistantThread, "DELETE"));
    const leftPics = await env.DB.prepare(
      "select count(*) as n from assistant_thread_pictures where user_id = ?",
    )
      .bind(alice.userId)
      .first<{ n: number }>();
    const leftLinks = await env.DB.prepare(
      "select count(*) as n from assistant_thread_message_pictures where user_id = ?",
    )
      .bind(alice.userId)
      .first<{ n: number }>();
    expect(leftPics?.n).toBe(0);
    expect(leftLinks?.n).toBe(0);
  });
});
