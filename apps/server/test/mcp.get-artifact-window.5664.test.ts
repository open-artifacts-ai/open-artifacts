// #5664: get_artifact windows, raw find and cursors over the live /mcp.
import { env } from "cloudflare:workers";
import type { Client } from "@modelcontextprotocol/client";
import { type GetArtifactResult, newId } from "@oa/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPat } from "../src/auth/pat.js";
import { DOC_SWITCH } from "../src/services/doc-switch.js";
import { WINDOW_CHARS } from "../src/services/text-window.js";
import { login } from "./helpers.js";
import { APP, callWorker, connect, E, textOf, tool } from "./mcp-helpers.js";

const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
/** About 44 KB, with the part worth editing at the very end. */
const rows = Array.from(
  { length: 560 },
  (_, i) => `  <li class="row-${i}">${"pad ".repeat(14)}</li>`,
).join("\n");
const html = `<!doctype html>
<style>.tab-panel[hidden] { display: none }</style>
<ul>
${rows}
</ul>
<section class="tab-panel" data-tab="billing">Old total</section>
<script>const tabPanel = document.querySelector("[data-tab]");</script>
`;

describe.each([
  ["self-hosted", undefined],
  ["hosted", "1"],
])("get_artifact windows, %s (#5664)", (_, HOSTED) => {
  let client: Client;
  let stranger: Client;
  const installEnv = E({ HOSTED, PLAN: "paid" });
  const savedDocs = DOC_SWITCH.creation;
  beforeAll(async () => {
    DOC_SWITCH.creation = true;
    const open = async (name: string) => {
      const u = await login(`${name}-${newId().toLowerCase()}@x.com`);
      const { token } = await createPat(env, u.userId, name);
      return connect(token, { env: installEnv });
    };
    client = await open("window");
    stranger = await open("stranger");
  });
  afterAll(async () => {
    DOC_SWITCH.creation = savedDocs;
    await client?.close();
    await stranger?.close();
  });

  /** Text over the inline limit has to arrive as an upload. */
  const uploadBig = async () => {
    const body = "x".repeat(1024 * 1024 + 1);
    const up = (
      await tool(client, "create_upload", { path: "a.txt", size: body.length })
    ).structuredContent as {
      uploadId: string;
      artifactId: string;
      url: string;
    };
    const put = await callWorker(
      new Request(up.url.replace(/^https?:\/\/[^/]+/, APP), {
        method: "PUT",
        body,
        headers: { "content-length": String(body.length) },
      }),
      installEnv,
    );
    expect(put.status).toBe(204);
    const { id } = await publish({
      id: up.artifactId,
      files: { "a.txt": { uploadId: up.uploadId } },
    });
    return id;
  };
  const publish = async (input: Record<string, unknown>) => {
    const r = await tool(client, "publish_artifact", {
      title: "Window",
      ...input,
    });
    expect(r.isError, textOf(r)).toBeFalsy();
    return r.structuredContent as { id: string; version: number };
  };
  const get = async (args: Record<string, unknown>) => {
    const r = await tool(client, "get_artifact", args);
    expect(r.isError, textOf(r)).toBeFalsy();
    return r.structuredContent as GetArtifactResult;
  };
  const refused = async (args: Record<string, unknown>, code: string) => {
    const r = await tool(client, "get_artifact", args);
    expect(r.isError, JSON.stringify(args)).toBe(true);
    expect(textOf(r)).toContain(`${code}: `);
  };

  it("edits the bottom of a 44 KB page from a raw find, without a full read", async () => {
    const { id } = await publish({ format: "html", content: html });
    const found = await get({ id, find: 'data-tab="billing"' });
    expect(found.matches).toBe(1);
    expect(found.search?.view).toBe("raw");
    const hit = found.search?.hits[0];
    expect(hit?.startOffset).toBeGreaterThan(WINDOW_CHARS);
    const lines = await get({
      id,
      version: found.version.version,
      startLine: hit?.line,
      maxLines: 1,
    });
    const old = String(lines.content);
    expect(old).toBe(
      '<section class="tab-panel" data-tab="billing">Old total</section>\n',
    );
    await publish({
      title: undefined,
      id,
      expectedVersion: found.version.version,
      edits: [{ old, new: old.replace("Old", "New") }],
    });
    expect((await get({ id, find: "New total" })).matches).toBe(1);
    expect(
      JSON.stringify(found).length + JSON.stringify(lines).length,
    ).toBeLessThan(12_000);
  });

  it("returns a large page in exact windows, and goes stale with a new version", async () => {
    const { id } = await publish({ format: "html", content: html });
    const first = await get({ id });
    expect(first.window).toMatchObject({ mode: "lines", hasMore: true });
    const rest = await get({ id, cursor: first.nextCursor });
    expect(`${first.content}${rest.content}`).toBe(html);
    expect(rest).not.toHaveProperty("nextCursor");
    await refused(
      { id, cursor: first.nextCursor, view: "text" },
      "stale_cursor",
    );
    await refused(
      { id, cursor: first.nextCursor, find: "row" },
      "stale_cursor",
    );

    await publish({
      title: undefined,
      id,
      format: "html",
      content: `${html} `,
    });
    await refused({ id, cursor: first.nextCursor }, "stale_cursor");
    // The version it was issued for is still there to continue.
    expect(
      (await get({ id, version: 1, cursor: first.nextCursor })).content,
    ).toBe(rest.content);
  });

  it("searches HTML raw by default and prose only when asked", async () => {
    const { id } = await publish({ format: "html", content: html });
    expect((await get({ id, find: "tab-panel" })).matches).toBe(2);
    expect((await get({ id, view: "raw", find: "tabPanel" })).matches).toBe(1);
    expect((await get({ id, view: "text", find: "tab-panel" })).matches).toBe(
      0,
    );
    const prose = await get({ id, view: "text", find: "Old total" });
    expect(prose.search).toMatchObject({ view: "text" });
    expect(prose.content).not.toContain("<section");
  });

  it("pages through many matches", async () => {
    const { id } = await publish({ format: "html", content: html });
    let seen = 0;
    let cursor: string | undefined;
    do {
      const page = await get({ id, find: "<li class=", cursor });
      expect(page.matches).toBe(560);
      seen += page.returnedMatches ?? 0;
      cursor = page.nextCursor;
    } while (cursor);
    expect(seen).toBe(560);
  });

  it("refuses a slice of something with no text to slice", async () => {
    const { id } = await publish({
      entry: "index.html",
      files: {
        "index.html": "<p>Hi</p>",
        "blob.bin": { base64: "AAECAw==" },
      },
    });
    const big = await uploadBig();
    for (const slice of [
      { find: "x" },
      { startLine: 1 },
      { maxLines: 1 },
      { offset: 0 },
      { cursor: "e30" },
    ]) {
      await refused({ id, includeContent: false, ...slice }, "bad_request");
      await refused({ id, path: "blob.bin", ...slice }, "bad_request");
      await refused({ id: big, ...slice }, "bad_request");
      await refused(
        { id, version: 2, sinceVersion: 1, ...slice },
        "bad_request",
      );
    }
    // Without a slice, both still offer the file itself.
    for (const args of [{ id, path: "blob.bin" }, { id: big }])
      expect((await get(args)).downloadUrl).toBeTruthy();
    // Nor is an image, which only the Assistant reads whole.
    const image = await publish({
      format: "image",
      entry: "p.png",
      files: { "p.png": { base64: PNG } },
    });
    await refused({ id: image.id, find: "x" }, "bad_request");
    expect((await get({ id: image.id })).downloadUrl).toBeTruthy();
    await refused({ id, startLine: 1, offset: 0 }, "bad_request");
    await refused({ id, startLine: 2 }, "bad_request");
  });

  it("checks access on every page of a read", async () => {
    const { id } = await publish({ format: "html", content: html });
    const { nextCursor: cursor } = await get({ id });
    const r = await tool(stranger, "get_artifact", { id, cursor });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain("not_found: ");
  });

  it("goes stale when a live Doc changes under the same version", async () => {
    const body = Array.from(
      { length: 700 },
      (_, i) => `Paragraph ${i} ${"word ".repeat(10)}`,
    ).join("\n\n");
    const { id } = await publish({ format: "doc", content: body });
    const first = await get({ id });
    expect(first.window?.hasMore).toBe(true);
    const found = await get({ id, find: "paragraph" });
    expect((await get({ id, cursor: first.nextCursor })).content).toBeTruthy();
    const edit = await tool(client, "edit_doc", {
      id,
      ops: [{ op: "insert", at: "end", markdown: "Typed later." }],
    });
    expect(edit.isError, textOf(edit)).toBeFalsy();
    expect((await get({ id })).version.version).toBe(first.version.version);
    await refused({ id, cursor: first.nextCursor }, "stale_cursor");
    await refused(
      { id, find: "paragraph", cursor: found.nextCursor },
      "stale_cursor",
    );
  });
});
