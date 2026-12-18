import { env } from "cloudflare:workers";
import { Buffer } from "node:buffer";
import type { Client } from "@modelcontextprotocol/client";
import {
  COMMENT_PICTURE_MAX_BYTES,
  COMMENT_PICTURES_MAX,
  CommentPictureReservedSchema,
  type CommentThread,
  type Member,
  newId,
  R,
} from "@oa/shared";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createPat } from "../src/auth/pat.js";
import { publish } from "../src/services/artifacts.js";
import { putShare } from "../src/services/shares.js";
import { getUser } from "../src/services/users.js";
import { login } from "./helpers.js";
import {
  callWorker,
  close,
  connect,
  E,
  MCP_URL,
  oauthToken,
  textOf,
  tool,
} from "./mcp-helpers.js";
import { png } from "./picture-fixtures.js";

const tag = newId().toLowerCase();
const peerEmail = `peer-${tag}@example.com`;
const bytes = png(6, 4, false);
const input = { type: "image/png", bytes: bytes.length };
const reserve = "create_comment_picture";
let owner: Member;
let oauth: Client;
let pat: Client;
let peer: Client;
let token: string;

beforeAll(async () => {
  const grant = await oauthToken(`owner-${tag}@example.com`);
  owner = (await getUser(env, grant.member.userId)) as Member;
  oauth = await connect(grant.accessToken);
  token = (await createPat(env, owner.id, "owner")).token;
  pat = await connect(token);
  const other = await login(peerEmail);
  peer = await connect((await createPat(env, other.userId, "peer")).token);
});

afterAll(async () => {
  await Promise.all([oauth, pat, peer].map(close));
});

async function page() {
  const result = await publish(
    env,
    owner,
    {
      title: "Layouts",
      format: "html",
      content: "<p>Choose</p>",
      visibility: "private",
      comments: "everyone",
    },
    null,
    undefined,
    "create",
  );
  return result.id;
}

async function reservation(client: Client, id: string, sha256?: string) {
  const result = await tool(client, reserve, { id, ...input, sha256 });
  expect(result.isError, textOf(result)).toBeFalsy();
  const picture = CommentPictureReservedSchema.parse(result.structuredContent);
  const url = new URL(picture.url);
  expect(url.pathname).toBe(R.commentPicture(id, picture.pictureId));
  expect(url.searchParams.get("sig")).toBeTruthy();
  expect(Date.parse(picture.expiresAt)).toBe(
    Number(url.searchParams.get("exp")) * 1000,
  );
  expect(textOf(result)).toContain(picture.url);
  return picture;
}

// Use the returned URL as-is with no bearer token or session cookie.
const put = (url: string, body = bytes) =>
  callWorker(
    new Request(url, {
      method: "PUT",
      headers: { "content-length": String(body.length) },
      body: body as BodyInit,
    }),
  );

const ask = (pictureId: string) => ({
  question: "Which layout?",
  options: [
    {
      id: "split",
      label: "Split",
      detail: "Headline on the left",
      picture: { pictureId },
    },
    { id: "keep", label: "Keep it" },
  ],
  to: [{ key: "me" }],
});

it("OAuth reserves a PNG, uploads it and receives the pictured work ask option", async () => {
  const id = await page();
  const hash = Buffer.from(
    await crypto.subtle.digest("SHA-256", bytes as BufferSource),
  ).toString("hex");
  const { url, pictureId } = await reservation(oauth, id, hash.toUpperCase());
  expect((await put(url)).status).toBe(200);
  const question = ask(pictureId);
  const result = await tool(oauth, "add_comment", {
    id,
    body: "Compare layouts",
    ask: question,
    verbose: true,
  });
  expect(result.isError, textOf(result)).toBeFalsy();
  const { thread } = result.structuredContent as { thread: CommentThread };
  expect(thread.comments[0]?.ask?.options[0]).toEqual(question.options[0]);
  expect(thread.comments[0]?.pictures ?? []).toEqual([]);
  const read = await tool(oauth, "get_comment_picture", { id, pictureId });
  expect(read.content).toContainEqual(
    expect.objectContaining({ type: "image", mimeType: "image/png" }),
  );
});

it("a commenter PAT posts a picture-only thread and a reply with alt text", async () => {
  const id = await page();
  await putShare(env, owner, id, { email: peerEmail, role: "commenter" });
  const first = await reservation(peer, id);
  const second = await reservation(peer, id);
  expect((await put(first.url)).status).toBe(200);
  expect((await put(second.url)).status).toBe(200);
  const root = await tool(peer, "add_comment", {
    id,
    body: "",
    pictures: [{ pictureId: first.pictureId }],
    verbose: true,
  });
  expect(root.isError, textOf(root)).toBeFalsy();
  const { thread } = root.structuredContent as { thread: CommentThread };
  expect(thread.comments[0]?.pictures).toMatchObject([
    { id: first.pictureId, w: 6, h: 4 },
  ]);
  const reply = await tool(peer, "add_comment", {
    id,
    threadId: thread.id,
    body: "Revised",
    pictures: [{ pictureId: second.pictureId, alt: "New layout" }],
    verbose: true,
  });
  expect(reply.isError, textOf(reply)).toBeFalsy();
  expect(reply.structuredContent).toMatchObject({
    comment: { pictures: [{ id: second.pictureId, alt: "New layout" }] },
  });
});

it("refuses unknown, pending, wrong-page, wrong-uploader and reused IDs without consuming a good upload", async () => {
  const id = await page();
  const other = await page();
  await putShare(env, owner, id, { email: peerEmail, role: "commenter" });
  const { pictureId, url } = await reservation(pat, id);
  const post = (client: Client, pageId: string, ids: string[]) =>
    tool(client, "add_comment", {
      id: pageId,
      body: "Gallery",
      pictures: ids.map((pictureId) => ({ pictureId })),
    });
  const option = (pageId: string) =>
    tool(pat, "add_comment", {
      id: pageId,
      body: "Layout",
      ask: ask(pictureId),
    });
  expect(textOf(await option(id))).toMatch(/^bad_request:/);
  expect((await put(url)).status).toBe(200);
  expect(textOf(await option(other))).toMatch(/^bad_request:/);
  expect(textOf(await post(peer, id, [pictureId]))).toMatch(/^bad_request:/);
  expect(textOf(await post(pat, id, [pictureId, newId()]))).toMatch(
    /^bad_request:/,
  );
  expect((await post(pat, id, [pictureId])).isError).toBeFalsy();
  expect(textOf(await option(id))).toMatch(/^bad_request:/);
});

const count = (id: string) =>
  env.DB.prepare(
    "select count(*) as n from comment_pictures where artifact_id = ?",
  )
    .bind(id)
    .first<number>("n");

it("rejects unsupported MIME types, invalid metadata and oversize reservations, and keeps the gallery cap", async () => {
  const id = await page();
  for (const type of ["image/svg+xml", "image/heic", "text/plain"]) {
    expect(textOf(await tool(pat, reserve, { id, ...input, type }))).toMatch(
      /^unsupported_format:/,
    );
  }
  expect(
    textOf(
      await tool(pat, reserve, {
        id,
        ...input,
        bytes: COMMENT_PICTURE_MAX_BYTES + 1,
      }),
    ),
  ).toMatch(/^too_large:/);
  for (const invalid of [
    { bytes: 0 },
    { bytes: 1.5 },
    { sha256: "abc" },
    { extra: true },
  ]) {
    expect(
      (await tool(pat, reserve, { id, ...input, ...invalid })).isError,
    ).toBe(true);
  }
  expect(await count(id)).toBe(0);
  expect(
    (
      await tool(pat, reserve, {
        id,
        ...input,
        bytes: COMMENT_PICTURE_MAX_BYTES,
      })
    ).isError,
  ).toBeFalsy();
  const pictures = Array.from({ length: COMMENT_PICTURES_MAX + 1 }, () => ({
    pictureId: newId(),
  }));
  const result = await tool(pat, "add_comment", {
    id,
    body: "Too many",
    pictures,
  });
  expect(result.isError).toBe(true);
  expect(textOf(result)).toContain("pictures");
});

it("fails closed for guests and when the signing key is missing", async () => {
  const id = await page();
  const guest = await login(`guest-${tag}@example.com`, "guest");
  const guestPat = await createPat(env, guest.userId, "guest");
  const res = await callWorker(
    new Request(MCP_URL, {
      method: "POST",
      headers: {
        authorization: `Bearer ${guestPat.token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: reserve, arguments: { id, ...input } },
      }),
    }),
  );
  expect(res.status).toBe(401);
  const broken = await connect(token, { env: E({ CONTENT_SIGNING_KEY: "" }) });
  try {
    const result = await tool(broken, reserve, { id, ...input });
    expect(result.isError).toBe(true);
    expect(textOf(result)).not.toContain("sig=");
    expect(result.structuredContent?.url).toBeUndefined();
  } finally {
    await close(broken);
  }
  expect(await count(id)).toBe(0);
});

it("rejects a tampered URL and mismatching digest without allowing attachment", async () => {
  const id = await page();
  const { pictureId, url } = await reservation(pat, id, "0".repeat(64));
  const invalid = new URL(url);
  invalid.searchParams.set("sig", "invalid");
  expect((await put(invalid.href)).status).toBe(404);
  expect((await put(url)).status).toBe(400);
  const result = await tool(pat, "add_comment", {
    id,
    body: "Layout",
    pictures: [{ pictureId }],
  });
  expect(textOf(result)).toMatch(/^bad_request:/);
});
