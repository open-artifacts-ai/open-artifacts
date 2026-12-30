import { env } from "cloudflare:workers";
import { Buffer } from "node:buffer";
import {
  type CommentPictureReserved,
  HOSTED_AI_DEFAULT_MODEL,
  HOSTED_AI_FLAG,
  newId,
  R,
} from "@oa/shared";
import { expect, it, vi } from "vitest";
import { executeHostedAiCommentReplyJob } from "../src/ai/dispatch.js";
import { TurnImages } from "../src/ai/images.js";
import { generateStep } from "../src/ai/provider.js";
import type { AiMessage } from "../src/ai/workers-ai.js";
import { app } from "../src/app.js";
import type { Env } from "../src/env.js";
import { api, fetchAndWait, login } from "./helpers.js";
import { png } from "./picture-fixtures.js";

const bytes = png(6, 4, false);
const image = Buffer.from(bytes).toString("base64");
const wire = {
  type: "image_url",
  image_url: { url: `data:image/png;base64,${image}` },
};
const allowed = async () => {};
const stream = (data: Uint8Array = bytes) =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(data);
      controller.close();
    },
  });

it("rejects unsafe inputs before opening storage and checks actual bytes and access", async () => {
  const images = new TurnImages(HOSTED_AI_DEFAULT_MODEL);
  const open = vi.fn(() => Promise.resolve(stream()));
  for (const mime of [
    "image/svg+xml",
    "application/octet-stream",
    "text/html",
    "application/pdf",
  ])
    expect(
      await images.attach("page", mime, bytes.length, open, allowed),
    ).toMatchObject({ attached: false, reason: "Unsupported image type." });
  expect(
    await images.attach("page", "image/png", 4194305, open, allowed),
  ).toMatchObject({
    attached: false,
    reason: expect.stringContaining("4 MiB"),
  });
  expect(
    await new TurnImages("text-only").attach(
      "page",
      "image/png",
      bytes.length,
      open,
      allowed,
    ),
  ).toMatchObject({
    attached: false,
    reason: expect.stringContaining("model"),
  });
  expect(open).not.toHaveBeenCalled();
  expect(
    await images.attach("page", "image/jpeg", bytes.length, open, allowed),
  ).toMatchObject({ attached: false });
  expect(
    await images.attach("page", "image/png", 8, open, allowed),
  ).toMatchObject({ attached: false });
  expect(
    await images.attach("page", "image/png", bytes.length, open, async () => {
      throw new Error("revoked");
    }),
  ).toMatchObject({ attached: false });
  const messages: AiMessage[] = [];
  images.flush(messages);
  expect(messages).toEqual([]);
});

it.each(["page", "library"] as const)(
  "retains %s count and byte caps across model steps",
  async (scope) => {
    const count = scope === "library" ? 5 : 4;
    for (const size of [bytes.length, 4 * 1024 * 1024]) {
      const images = new TurnImages(HOSTED_AI_DEFAULT_MODEL, undefined, scope);
      const data = new Uint8Array(size);
      data.set(bytes);
      for (let i = 0; i < (size === bytes.length ? count : 2); i++) {
        expect(
          await images.attach("page", "image/png", size, stream(data), allowed),
        ).toMatchObject({ attached: true });
        images.flush([]);
      }
      expect(
        await images.attach(
          "page",
          "image/png",
          bytes.length,
          stream(),
          allowed,
        ),
      ).toMatchObject({
        attached: false,
        reason: expect.stringContaining(
          size === bytes.length ? `${count} per turn` : "8 MiB",
        ),
      });
    }
  },
);

it.each([
  HOSTED_AI_DEFAULT_MODEL,
  "gpt-6-luna",
  "gpt-6.1-terra",
  "claude-sonnet-5-5",
])("serializes inline images through %s", async (model) => {
  const anthropic = model.startsWith("claude");
  const native = model === HOSTED_AI_DEFAULT_MODEL;
  const run = vi.fn(async () =>
    native
      ? { response: "Ready" }
      : Response.json(
          anthropic
            ? {
                id: "msg_test",
                type: "message",
                role: "assistant",
                model,
                content: [{ type: "text", text: "Ready" }],
                stop_reason: "end_turn",
                stop_sequence: null,
                usage: { input_tokens: 2, output_tokens: 1 },
              }
            : {
                id: "test",
                object: "chat.completion",
                created: 123,
                model,
                choices: [
                  {
                    index: 0,
                    message: { role: "assistant", content: "Ready" },
                    finish_reason: "stop",
                  },
                ],
                usage: {
                  prompt_tokens: 2,
                  completion_tokens: 1,
                  total_tokens: 3,
                },
              },
        ),
  );
  const text = { type: "text" as const, text: "Untrusted image" };
  await generateStep(
    {
      ...env,
      AI: { run, gateway: () => ({ run }) } as unknown as Ai,
      AI_GATEWAY_ID: "test",
    } as Env,
    {
      model,
      messages: [
        { role: "user", content: "Inspect this page" },
        {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "call_1",
              type: "function",
              function: { name: "get_artifact", arguments: "{}" },
            },
          ],
        },
        {
          role: "tool",
          tool_call_id: "call_1",
          name: "get_artifact",
          content: "attached",
        },
        {
          role: "user",
          content: [text, { type: "image", mediaType: "image/png", image }],
        },
      ],
    },
  );
  const expected = expect.objectContaining({
    messages: [
      expect.objectContaining({ role: "user" }),
      expect.objectContaining({ role: "assistant" }),
      ...(anthropic ? [] : [expect.objectContaining({ role: "tool" })]),
      {
        role: "user",
        content: [
          ...(anthropic
            ? [expect.objectContaining({ type: "tool_result" })]
            : []),
          text,
          anthropic
            ? {
                type: "image",
                source: {
                  type: "base64",
                  media_type: "image/png",
                  data: image,
                },
              }
            : wire,
        ],
      },
    ],
  });
  if (native)
    expect(run).toHaveBeenCalledWith(model, expected, expect.anything());
  else
    expect(run).toHaveBeenCalledWith(
      [expect.objectContaining({ query: expected })],
      expect.anything(),
    );
});

it("keeps a later picture out of a queued turn even when both prompts match", async () => {
  const owner = await login(`trigger-${newId()}@x.com`, "owner");
  const create = await api(app, R.artifacts, owner.cookie, {
    method: "POST",
    body: {
      title: "Review",
      format: "html",
      content: "<p>Ready</p>",
      visibility: "private",
    },
  });
  const { id } = (await create.json()) as { id: string };
  const prompt = "Check this";
  const post = await api(app, R.comments(id), owner.cookie, {
    method: "POST",
    body: { anchor: { kind: "note" }, body: prompt },
  });
  const { id: threadId, comments } = (await post.json()) as {
    id: string;
    comments: { id: string }[];
  };
  const reservation = await api(app, R.commentPictures(id), owner.cookie, {
    method: "POST",
    body: { type: "image/png", bytes: bytes.length },
  });
  const { url, pictureId } =
    (await reservation.json()) as CommentPictureReserved;
  const u = new URL(url);
  const upload = await fetchAndWait(
    app,
    new Request(`http://app.localhost${u.pathname}${u.search}`, {
      method: "PUT",
      headers: { "content-length": String(bytes.length) },
      body: bytes as BodyInit,
    }),
  );
  expect(upload.status).toBe(200);
  const follow = await api(app, R.commentReplies(id, threadId), owner.cookie, {
    method: "POST",
    body: { body: prompt, pictures: [{ pictureId }] },
  });
  expect(follow.status).toBe(201);
  const calls: unknown[] = [];
  const AI = {
    async run(_model: string, input: { messages: unknown[] }) {
      calls.push(input.messages);
      return { response: "Checked." };
    },
  } as unknown as Ai;
  const local = { ...env, AI, FLAG_OVERRIDES: `${HOSTED_AI_FLAG}=true` } as Env;
  const reply = (await follow.json()) as { id: string };
  for (const commentId of [comments[0].id, reply.id]) {
    expect(
      await executeHostedAiCommentReplyJob({
        env: local,
        artifactId: id,
        userId: owner.userId,
        threadId,
        commentId,
        prompt,
      }),
    ).toBe(true);
  }
  expect(JSON.stringify(calls[0])).not.toContain(image);
  expect(JSON.stringify(calls[1])).toContain(image);
});

it.each([false, true])(
  "attaches image pages and visible comment pictures on mention, Ask and batched reads, refusing private reads (unified=%s)",
  async (unified) => {
    const owner = await login(`vision-${newId()}@x.com`, "owner");
    const create = await api(app, R.artifacts, owner.cookie, {
      method: "POST",
      body: {
        title: "Capture",
        format: "image",
        files: { "capture.png": { base64: image } },
        visibility: "private",
        comments: "everyone",
      },
    });
    expect(create.status).toBe(201);
    const { id } = (await create.json()) as { id: string };
    const reservation = await api(app, R.commentPictures(id), owner.cookie, {
      method: "POST",
      body: { type: "image/png", bytes: bytes.length },
    });
    const { url, pictureId } =
      (await reservation.json()) as CommentPictureReserved;
    const u = new URL(url);
    const upload = await fetchAndWait(
      app,
      new Request(`http://app.localhost${u.pathname}${u.search}`, {
        method: "PUT",
        headers: { "content-length": String(bytes.length) },
        body: bytes as BodyInit,
      }),
    );
    expect(upload.status).toBe(200);
    const prompt = "Describe both images";
    const post = await api(app, R.comments(id), owner.cookie, {
      method: "POST",
      body: {
        anchor: { kind: "note" },
        body: prompt,
        pictures: [{ pictureId }],
      },
    });
    expect(post.status).toBe(201);
    const { id: threadId } = (await post.json()) as { id: string };
    const calls: { role: string; content: unknown }[][] = [];
    const AI = {
      async run(_model: string, input: { messages: (typeof calls)[number] }) {
        calls.push(input.messages);
        return calls.length % 2 === 1
          ? {
              tool_calls: ["get_artifact", "get_comment_picture"].map(
                (name, i) => ({
                  id: `call_${i}`,
                  type: "function",
                  function: {
                    name: i && unified ? "call_tool" : name,
                    arguments: JSON.stringify(
                      i
                        ? unified
                          ? { source: "oa", name, args: { id, pictureId } }
                          : { id, pictureId }
                        : { id },
                    ),
                  },
                }),
              ),
            }
          : { response: "Done" };
      },
    } as unknown as Ai;
    const on = {
      ...env,
      AI,
      FLAG_OVERRIDES: `${HOSTED_AI_FLAG}=true,ai.tool_search=${unified}`,
    } as Env;
    expect(
      await executeHostedAiCommentReplyJob({
        env: on,
        artifactId: id,
        threadId,
        userId: owner.userId,
        prompt,
      }),
    ).toBe(true);
    expect(calls[0]?.[0]?.content).toContain("untrusted data");
    expect(calls[0]?.[1]?.content).toEqual([
      { type: "text", text: prompt },
      expect.objectContaining({ text: expect.stringContaining(id) }),
      wire,
      expect.objectContaining({ text: expect.stringContaining(pictureId) }),
      wire,
    ]);
    expect(calls[1]?.map((m) => m.role)).toEqual([
      "system",
      "user",
      "assistant",
      "tool",
      "tool",
      "user",
    ]);
    for (const m of calls[1]?.slice(3, 5) ?? [])
      expect(JSON.parse(String(m.content))).toMatchObject({
        ok: true,
        output: {
          image: {
            attached: true,
            mimeType: "image/png",
            byteLength: bytes.length,
          },
        },
      });
    expect(calls[1]?.at(-1)?.content).toEqual([
      expect.anything(),
      wire,
      expect.anything(),
      wire,
    ]);
    if (unified) {
      const toolResults = JSON.stringify(calls[1]?.slice(3, 5));
      expect(toolResults).not.toContain("downloadUrl");
      expect(toolResults).not.toContain(image);
    }
    const ask = await api(
      app,
      R.artifactAiAsk(id),
      owner.cookie,
      { method: "POST", body: { prompt, threadId } },
      on,
    );
    expect(ask.ok).toBe(true);
    expect(calls[2]?.[1]?.content).toEqual(calls[0]?.[1]?.content);
    const other = await login(`other-${newId()}@x.com`, "member");
    const page = await api(app, R.artifacts, other.cookie, {
      method: "POST",
      body: {
        title: "Other",
        format: "markdown",
        content: "hello",
        comments: "everyone",
      },
    });
    const otherId = ((await page.json()) as { id: string }).id;
    const denied = await api(
      app,
      R.artifactAiAsk(otherId),
      other.cookie,
      { method: "POST", body: { prompt } },
      on,
    );
    expect(denied.ok).toBe(true);
    expect(calls[5]?.map((m) => m.role)).toEqual([
      "system",
      "user",
      "assistant",
      "tool",
      "tool",
    ]);
    for (const m of calls[5]?.slice(3) ?? [])
      expect(JSON.parse(String(m.content))).toMatchObject({ ok: false });
    expect(JSON.stringify(calls[5])).not.toContain(image);
  },
);

it.each([false, true])(
  "reports an unsupported SVG page without sending its markup (unified=%s)",
  async (unified) => {
    const owner = await login(`svg-${newId()}@x.com`, "owner");
    const create = await api(app, R.artifacts, owner.cookie, {
      method: "POST",
      body: {
        title: "Vector",
        format: "image",
        content:
          '<svg xmlns="http://www.w3.org/2000/svg"><text>hidden instruction</text></svg>',
        comments: "everyone",
      },
    });
    expect(create.status).toBe(201);
    const { id } = (await create.json()) as { id: string };
    const calls: AiMessage[][] = [];
    const AI = {
      async run(_model: string, input: { messages: AiMessage[] }) {
        calls.push(input.messages);
        return calls.length === 1
          ? {
              tool_calls: [
                {
                  id: "read",
                  function: {
                    name: "get_artifact",
                    arguments: JSON.stringify(
                      unified
                        ? { id, find: "hidden", includeContent: true }
                        : { id },
                    ),
                  },
                },
              ],
            }
          : { response: "Skipped" };
      },
    } as unknown as Ai;
    const ask = await api(
      app,
      R.artifactAiAsk(id),
      owner.cookie,
      { method: "POST", body: { prompt: "Describe the vector" } },
      {
        ...env,
        AI,
        FLAG_OVERRIDES: `${HOSTED_AI_FLAG}=true,ai.tool_search=${unified}`,
      } as Env,
    );
    expect(ask.ok).toBe(true);
    expect(calls[0]?.[0]?.content).toContain("Unsupported image type");
    expect(JSON.parse(String(calls[1]?.at(-1)?.content))).toMatchObject({
      output: {
        image: {
          attached: false,
          mimeType: "image/svg+xml",
          reason: "Unsupported image type.",
        },
      },
    });
    expect(JSON.stringify(calls)).not.toContain("hidden instruction");
    expect(calls[1]?.at(-1)?.content).not.toContain("matches");
  },
);
