// #6022: attach images in Library @Assistant composer (reuse #5361 multimodal pipeline).
import { env } from "cloudflare:workers";
import {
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
import type { Env } from "../src/env.js";
import { sweepLibraryPictures } from "../src/page-reads/index.js";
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

const ON = `${HOSTED_AI_FLAG}=true,${LIBRARY_THREAD_FLAG}=true,folders.enabled=true`;
const OFF = `${HOSTED_AI_FLAG}=true,folders.enabled=true`;

const TYPES = {
  "image/png": png,
  "image/jpeg": jpeg,
  "image/gif": gif,
  "image/webp": webp,
} as const;
type Kind = keyof typeof TYPES;

describe.each([
  ["self-hosted", undefined],
  ["hosted", "1"],
])("Library thread pictures (#6022), %s", (_mode, HOSTED) => {
  const envWith = (AI: Ai, flags = ON): Env =>
    ({
      ...(env as Env),
      FLAG_OVERRIDES: flags,
      PLAN: "paid",
      FEATURES: "spaces",
      HOSTED,
      TIER: "team",
      ASSISTANT_AGENT: undefined,
      AI,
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

  const putSigned = (
    e: Env,
    url: string,
    bytes: Uint8Array,
    headers: Record<string, string> = {},
  ) => {
    const u = new URL(url);
    return fetchAndWait(
      app as never,
      new Request(`http://app.localhost${u.pathname}${u.search}`, {
        method: "PUT",
        headers: { "content-length": String(bytes.length), ...headers },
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
      await putSigned(e, reserved.url, bytes),
      200,
    );
    return { pic, reserved };
  }

  it("fails closed with 404 when ai.library_thread is off and refuses tokens/guests", async () => {
    const who = await person();
    const guest = await person("guest");
    const offEnv = envWith(captureModel().AI, OFF);

    expect(
      (
        await call(offEnv, who, R.assistantThreadPictures, "POST", {
          type: "image/png",
          bytes: 128,
        })
      ).status,
    ).toBe(404);
    expect(
      (await call(offEnv, who, R.assistantThreadPicture(newId()), "GET"))
        .status,
    ).toBe(404);

    const onEnv = envWith(captureModel().AI, ON);
    const { token } = await createPat(onEnv, who.userId, "libpic-pat");
    const patRes = await fetchAndWait(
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
    );
    expect(patRes.status).toBe(403);

    const guestRes = await call(
      onEnv,
      guest,
      R.assistantThreadPictures,
      "POST",
      { type: "image/png", bytes: 128 },
    );
    expect(guestRes.status).toBe(404);
  });

  it("uploads PNG/JPEG/WebP/GIF, strips EXIF, persists across reload, and serves owner-only bytes", async () => {
    const alice = await person();
    const bob = await person();
    const m = captureModel("All 4 pictures analyzed.");
    const e = envWith(m.AI);

    const p1 = await uploadPic(e, alice, "image/png");
    const p2 = await uploadPic(e, alice, "image/jpeg");
    const p3 = await uploadPic(e, alice, "image/webp");
    const p4 = await uploadPic(e, alice, "image/gif");

    const sent = await json<{ id: string; status: string }>(
      await call(e, alice, R.assistantThreadMessages, "POST", {
        prompt: "Compare all four",
        pictures: [
          { pictureId: p1.pic.id, alt: "First" },
          { pictureId: p2.pic.id },
          { pictureId: p3.pic.id },
          { pictureId: p4.pic.id },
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
    expect(userEntry?.body).toBe("Compare all four");
    expect(userEntry?.pictures?.map((p) => p.id)).toEqual([
      p1.pic.id,
      p2.pic.id,
      p3.pic.id,
      p4.pic.id,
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
    const crossRead = await call(
      e,
      bob,
      R.assistantThreadPicture(p1.pic.id),
      "GET",
    );
    expect(crossRead.status).toBe(404);

    // Model received all 4 multimodal image blocks via #5361 TurnImages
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
    expect(imageParts).toHaveLength(4);
    expect(JSON.stringify(userMsg)).toContain("Compare all four");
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

  it("rejects >4 images, invalid MIME/magic bytes, oversized files, cross-user IDs, duplicates, and reuse", async () => {
    const alice = await person();
    const bob = await person();
    const e = envWith(captureModel().AI);

    // Invalid MIME & HEIC & oversized on reserve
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

    // Magic-byte mismatch / SVG / HEIC disguised as PNG on PUT
    const badSvgBytes = svg();
    const resSvg = await json<CommentPictureReserved>(
      await call(e, alice, R.assistantThreadPictures, "POST", {
        type: "image/png",
        bytes: badSvgBytes.length,
      }),
      201,
    );
    expect((await putSigned(e, resSvg.url, badSvgBytes)).status).toBe(400);

    const badHeicBytes = heic();
    const resHeic = await json<CommentPictureReserved>(
      await call(e, alice, R.assistantThreadPictures, "POST", {
        type: "image/jpeg",
        bytes: badHeicBytes.length,
      }),
      201,
    );
    expect((await putSigned(e, resHeic.url, badHeicBytes)).status).toBe(400);

    const jpegBytes = jpeg();
    const resMismatch = await json<CommentPictureReserved>(
      await call(e, alice, R.assistantThreadPictures, "POST", {
        type: "image/png",
        bytes: jpegBytes.length,
      }),
      201,
    );
    expect((await putSigned(e, resMismatch.url, jpegBytes)).status).toBe(400);

    // Empty prompt with no pictures rejected
    expect(
      (
        await call(e, alice, R.assistantThreadMessages, "POST", {
          prompt: "   ",
        })
      ).status,
    ).toBe(400);

    // Upload 5 valid pictures for Alice + 1 for Bob
    const alicePics = await Promise.all(
      Array.from({ length: 5 }, () => uploadPic(e, alice, "image/png")),
    );
    const bobPic = await uploadPic(e, bob, "image/png");

    // >4 images rejected
    expect(
      (
        await call(e, alice, R.assistantThreadMessages, "POST", {
          prompt: "too many",
          pictures: alicePics.map((p) => ({ pictureId: p.pic.id })),
        })
      ).status,
    ).toBe(400);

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

    // Reuse of already-attached picture rejected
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

  it("Erase history removes DB rows AND R2 blobs with zero orphans, and sweep cleans stale pending uploads", async () => {
    const alice = await person();
    const bob = await person();
    const e = envWith(captureModel().AI);

    const attached = await uploadPic(e, alice, "image/png");
    const pending = await uploadPic(e, alice, "image/webp");
    const bobAttached = await uploadPic(e, bob, "image/png");

    await json(
      await call(e, alice, R.assistantThreadMessages, "POST", {
        prompt: "remember this",
        pictures: [{ pictureId: attached.pic.id }],
      }),
      202,
    );
    await json(
      await call(e, bob, R.assistantThreadMessages, "POST", {
        prompt: "bob's message",
        pictures: [{ pictureId: bobAttached.pic.id }],
      }),
      202,
    );
    await settle();

    const aliceKeys = (
      await env.DB.prepare(
        "select r2_key from assistant_thread_pictures where user_id = ?",
      )
        .bind(alice.userId)
        .all<{ r2_key: string }>()
    ).results.map((r) => r.r2_key);
    expect(aliceKeys).toHaveLength(2);
    for (const k of aliceKeys) {
      expect(await env.FILES.get(k)).not.toBeNull();
    }

    // Erase Alice's history
    await json(await call(e, alice, R.assistantThread, "DELETE"));

    // All Alice's DB rows and R2 blobs are gone
    const remaining = await env.DB.prepare(
      "select count(*) as n from assistant_thread_pictures where user_id = ?",
    )
      .bind(alice.userId)
      .first<{ n: number }>();
    expect(remaining?.n).toBe(0);
    for (const k of aliceKeys) {
      expect(await env.FILES.get(k)).toBeNull();
    }
    expect(
      (await call(e, alice, R.assistantThreadPicture(attached.pic.id))).status,
    ).toBe(404);
    expect(
      (await call(e, alice, R.assistantThreadPicture(pending.pic.id))).status,
    ).toBe(404);

    // Bob's picture is completely untouched
    expect(
      (await call(e, bob, R.assistantThreadPicture(bobAttached.pic.id))).status,
    ).toBe(200);

    // Sweep removes stale unattached uploads for Bob but keeps Bob's attached picture
    const bobPending = await uploadPic(e, bob, "image/png");
    const pendingRow = await env.DB.prepare(
      "select r2_key from assistant_thread_pictures where id = ?",
    )
      .bind(bobPending.pic.id)
      .first<{ r2_key: string }>();
    expect(pendingRow).not.toBeNull();
    const pendingKey = pendingRow?.r2_key ?? "";
    expect(pendingKey).not.toBe("");
    expect(await env.FILES.get(pendingKey)).not.toBeNull();

    const swept = await sweepLibraryPictures(e, Date.now() + 2 * 60 * 60_000);
    expect(swept).toBeGreaterThanOrEqual(1);
    expect(await env.FILES.get(pendingKey)).toBeNull();
    expect(
      (await call(e, bob, R.assistantThreadPicture(bobAttached.pic.id))).status,
    ).toBe(200);
  });
});
