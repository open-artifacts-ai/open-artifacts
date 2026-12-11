import { env } from "cloudflare:workers";
import {
  newId,
  R,
  SLIDES_LIMITS,
  type SlidesManifest,
  UploadCreatedSchema,
} from "@oa/shared";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { createPat } from "../src/auth/pat.js";
import { publicPrefix, signContent } from "../src/content/signing.js";
import { REINDEX_MIN_AGE_MS, reindexStale } from "../src/services/artifacts.js";
import { indexVersionOrThrow } from "../src/services/search.js";
import { contentCall, ctx, RUNTIME_TAG } from "./assets-stub.js";
import { api, errOf, login, runIndex } from "./helpers.js";

const app = createApp();
const entry = "deck/audience.html";
const asset = "deck/assets/photo.svg";
const manifestPath = "slides.json";
const tag = newId().slice(0, 6).toLowerCase();
let owner: string;
let outsider: string;
let editor: string;
const editorEmail = `slides-editor-${tag}@x.com`;

const originalFlags = env.FLAG_OVERRIDES;
afterAll(() => {
  env.FLAG_OVERRIDES = originalFlags;
});
beforeAll(async () => {
  env.FLAG_OVERRIDES = [originalFlags, "slides.enabled=true"]
    .filter(Boolean)
    .join(",");
  owner = (await login(`slides-${tag}@x.com`, "member")).cookie;
  outsider = (await login(`outsider-${tag}@x.com`, "member")).cookie;
  editor = (await login(editorEmail, "member")).cookie;
});

function bundle(last: string) {
  const deck: SlidesManifest = {
    schemaVersion: 1,
    assets: [asset],
    slides: ["cover", "steps", "duplicate", "closing"].map((id) => ({
      id,
      title: id,
      text: id === "closing" ? last : "",
      alt: id === "cover" ? ["coverphotograph"] : [],
    })),
  };
  const html = `<!doctype html><html><head></head><body><img src="assets/photo.svg"><!--${"a".repeat(67_000)}--><section>${last}</section></body></html>`;
  return {
    title: "Deck for reviewers",
    format: "slides",
    entry,
    files: {
      [entry]: html,
      [asset]: '<svg xmlns="http://www.w3.org/2000/svg"/>',
      [manifestPath]: JSON.stringify(deck),
    },
  };
}

const post = (path: string, body?: unknown) =>
  api(app, path, owner, { method: "POST", body });

const publish = async (path: string, body?: unknown) => {
  const r = await post(path, body);
  expect(r.status, await r.clone().text()).toBe(201);
  return (await r.json()) as { id: string; version: number };
};

const hits = async (word: string, cookie: string | null) => {
  const r = await api(app, `${R.search}?q=${word}`, cookie);
  expect(r.status).toBe(200);
  return ((await r.json()) as { items: { id: string }[] }).items.map(
    (a) => a.id,
  );
};

it("keeps versioned presenter notes editor-only and out of bundle, metadata and search", async () => {
  const secret1 = `privatepresenterone${tag}`;
  const secret2 = `privatepresentertwo${tag}`;
  const first = await publish(R.artifacts, {
    ...bundle("public slide text"),
    presenterNotes: { cover: secret1, closing: "Pause for questions." },
  });
  const path = R.presenterNotes(first.id, 1);
  const ownerNotes = await api(app, path, owner);
  expect(ownerNotes.headers.get("cache-control")).toBe("private, no-store");
  expect(await ownerNotes.json()).toEqual({
    notes: { cover: secret1, closing: "Pause for questions." },
  });
  for (const caller of [outsider, null])
    expect((await api(app, path, caller)).status).toBe(404);
  const sharedViewer = await api(app, R.shares(first.id), owner, {
    method: "PUT",
    body: { email: editorEmail, role: "viewer" },
  });
  expect(sharedViewer.status).toBe(200);
  expect((await api(app, path, editor)).status).toBe(404);
  const sharedEditor = await api(app, R.shares(first.id), owner, {
    method: "PUT",
    body: { email: editorEmail, role: "editor" },
  });
  expect(sharedEditor.status).toBe(200);
  expect(await (await api(app, path, editor)).json()).toMatchObject({
    notes: { cover: secret1 },
  });

  for (const p of [R.artifact(first.id), R.versions(first.id)]) {
    const body = await (await api(app, p, editor)).text();
    expect(body).not.toContain(secret1);
    expect(body).not.toContain("presenter_notes");
  }
  expect(
    await (
      await api(app, R.versionFile(first.id, 1, "presenter_notes.json"), owner)
    ).status,
  ).toBe(404);
  await runIndex(first.id);
  expect(await hits(secret1, owner)).not.toContain(first.id);
  expect(await hits(secret1, editor)).not.toContain(first.id);

  await publish(R.versions(first.id), {
    ...bundle("new public slide text"),
    presenterNotes: { cover: secret2 },
  });
  expect(
    await (await api(app, R.presenterNotes(first.id, 1), editor)).json(),
  ).toMatchObject({ notes: { cover: secret1 } });
  expect(
    await (await api(app, R.presenterNotes(first.id, 2), editor)).json(),
  ).toMatchObject({ notes: { cover: secret2 } });
  await publish(R.restoreVersion(first.id, 1));
  expect(
    await (await api(app, R.presenterNotes(first.id, 3), editor)).json(),
  ).toMatchObject({ notes: { cover: secret1 } });
  expect((await api(app, R.presenterNotes(first.id, 99), editor)).status).toBe(
    404,
  );
  expect(
    (
      await api(app, R.artifact(first.id), owner, {
        method: "PATCH",
        body: { visibility: "public" },
      })
    ).status,
  ).toBe(200);
  for (const version of [1, 2, 3]) {
    expect(
      (await api(app, R.presenterNotes(first.id, version), null)).status,
    ).toBe(404);
  }
});

it("rejects speaker notes outside the Slides manifest without publishing", async () => {
  const valid = bundle("visible");
  const invalid = await post(R.artifacts, {
    ...valid,
    presenterNotes: { nonexistent: "private" },
  });
  expect(await errOf(invalid)).toMatchObject({
    code: "bad_request",
    details: { path: "presenterNotes", reason: "unknown_slide" },
  });
  const wrongFormat = await post(R.artifacts, {
    title: "Not slides",
    format: "html",
    content: "<html></html>",
    presenterNotes: { cover: "private" },
  });
  expect(wrongFormat.status).toBe(400);
});

it("audits a Slides visibility change while clearing stale searchable text", async () => {
  const oldText = `stalevisibility${tag}`;
  const { id } = await publish(R.artifacts, bundle(oldText));
  await runIndex(id);
  expect(await hits(oldText, owner)).toContain(id);
  const user = await env.DB.prepare("select id from users where email = ?")
    .bind(`slides-${tag}@x.com`)
    .first<{ id: string }>();
  if (!user) throw new Error("Missing owner fixture");
  const pat = await createPat(env, user.id, "Slides agent");
  const changed = await api(app, R.versions(id), pat.token, {
    method: "POST",
    body: {
      ...bundle(`newvisibility${tag}`),
      visibility: "team",
    },
  });
  expect(changed.status).toBe(201);
  expect(await hits(oldText, owner)).not.toContain(id);
  expect(
    await env.DB.prepare(
      "select action from audit_events where target_id = ? and action = 'artifact.visibility'",
    )
      .bind(id)
      .first(),
  ).toEqual({ action: "artifact.visibility" });
  expect(
    await env.DB.prepare("select versions_published from tokens where id = ?")
      .bind(pat.id)
      .first(),
  ).toEqual({ versions_published: 1 });
});

it("copies a Slides deck for a viewer without copying private presenter notes", async () => {
  const secret = `originalnotes${tag}`;
  const visible = `copiedslidetext${tag}`;
  const source = await publish(R.artifacts, {
    ...bundle(visible),
    presenterNotes: { cover: secret },
  });
  const shared = await api(app, R.shares(source.id), owner, {
    method: "PUT",
    body: { email: `outsider-${tag}@x.com`, role: "viewer" },
  });
  expect(shared.status).toBe(200);
  const response = await api(app, R.copyArtifact(source.id), outsider, {
    method: "POST",
    body: {},
  });
  expect(response.status, await response.clone().text()).toBe(201);
  const copy = (await response.json()) as { id: string; format: string };
  expect(copy.format).toBe("slides");
  expect(
    await (await api(app, R.presenterNotes(copy.id, 1), outsider)).json(),
  ).toEqual({ notes: {} });
  expect(
    (await api(app, R.presenterNotes(source.id, 1), outsider)).status,
  ).toBe(404);
  const manifest = await api(
    app,
    R.versionFile(copy.id, 1, manifestPath),
    outsider,
  );
  expect(manifest.status).toBe(200);
  expect(await manifest.text()).not.toContain(secret);
  expect(
    (await api(app, R.versionFile(copy.id, 1, entry), outsider)).status,
  ).toBe(200);
  await runIndex(copy.id);
  expect(await hits(visible, outsider)).toContain(copy.id);
  expect(await hits(secret, outsider)).not.toContain(copy.id);
});

it("preserves legacy historical formats and cached content across Slides switches and restore", async () => {
  const { id } = await publish(R.artifacts, {
    title: "Legacy PDF becoming Slides",
    format: "pdf",
    content: "%PDF-1.4\nlegacy",
  });
  await env.DB.prepare(
    "update versions set format = null where artifact_id = ? and version = 1",
  )
    .bind(id)
    .run();
  const { prefix } = await signContent(env, id, 1);
  const frame = { headers: { "sec-fetch-dest": "iframe" } };
  // Warm the same worker's immutable version cache before its legacy row is pinned.
  expect(await (await contentCall(`${prefix}__view`, frame)).text()).toContain(
    'name="oa-format" content="pdf"',
  );
  const word = `switchdeck${tag}`;
  await publish(R.versions(id), {
    ...bundle(word),
    presenterNotes: { cover: "Preserved on restore" },
  });
  expect(
    await env.DB.prepare("select format, slides from artifacts where id = ?")
      .bind(id)
      .first(),
  ).toEqual({ format: "html", slides: 1 });
  expect(await (await contentCall(`${prefix}__view`, frame)).text()).toContain(
    'name="oa-format" content="pdf"',
  );
  expect(await (await api(app, R.versions(id), owner)).json()).toMatchObject([
    { version: 2, format: "slides" },
    { version: 1, format: "pdf" },
  ]);
  const htmlList = await api(app, `${R.artifacts}?format=html`, owner);
  expect((await htmlList.json()) as { items: unknown[] }).not.toMatchObject({
    items: expect.arrayContaining([expect.objectContaining({ id })]),
  });
  const edit = await post(R.versions(id), {
    edits: [{ old: "cover", new: "changed" }],
  });
  expect(await errOf(edit)).toMatchObject({
    code: "bad_request",
    details: { path: "edits", reason: "unsupported_format" },
  });
  await runIndex(id);
  expect(await hits(word, owner)).toContain(id);
  await publish(R.versions(id), { format: "markdown", content: "Plain text" });
  expect(await hits(word, owner)).not.toContain(id);
  expect(await (await api(app, R.artifact(id), owner)).json()).toMatchObject({
    format: "markdown",
  });
  await publish(R.restoreVersion(id, 2));
  expect(await (await api(app, R.versions(id), owner)).json()).toMatchObject([
    { version: 4, format: "slides" },
    { version: 3, format: "markdown" },
    { version: 2, format: "slides" },
    { version: 1, format: "pdf" },
  ]);
  expect(await (await api(app, R.presenterNotes(id, 4), owner)).json()).toEqual(
    {
      notes: { cover: "Preserved on restore" },
    },
  );
});

it("serves Slides through the HTML sandbox, indexes only current text and restores the original bundle", async () => {
  const first = bundle(`closingfirst${tag}`);
  const second = bundle(`closingsecond${tag}`);
  const { id } = await publish(R.artifacts, first);
  const list = await api(app, `${R.artifacts}?format=slides`, owner);
  expect(((await list.json()) as { items: unknown[] }).items).toEqual(
    expect.arrayContaining([expect.objectContaining({ id, format: "slides" })]),
  );
  for (const caller of [outsider, null]) {
    expect(
      (await api(app, R.versionFile(id, 1, manifestPath), caller)).status,
    ).toBe(404);
    expect((await api(app, R.contentUrl(id, 1), caller)).status).toBe(404);
  }
  expect(
    await (await api(app, R.versionFile(id, 1, manifestPath), owner)).text(),
  ).toBe(first.files[manifestPath]);

  const { prefix } = await signContent(env, id, 1);
  const frame = { headers: { "sec-fetch-dest": "iframe" } };
  const redirect = await contentCall(`${prefix}__view`, frame);
  expect(redirect.status).toBe(302);
  expect(redirect.headers.get("location")).toBe(entry);
  const html = await contentCall(prefix + entry, frame);
  expect(html.headers.get("content-security-policy")).toContain("sandbox");
  expect(await html.text()).toContain(RUNTIME_TAG);
  expect(await (await contentCall(prefix + asset, frame)).text()).toBe(
    first.files[asset],
  );
  expect((await contentCall(publicPrefix(id, 1) + asset, frame)).status).toBe(
    404,
  );

  await runIndex(id);
  expect(await hits(`closingfirst${tag}`, owner)).toContain(id);
  const filteredSearch = await api(
    app,
    `${R.search}?q=${encodeURIComponent(`closingfirst${tag}`)}&format=slides`,
    owner,
  );
  expect(filteredSearch.status).toBe(200);
  expect(
    ((await filteredSearch.json()) as { items: { id: string }[] }).items.map(
      (item) => item.id,
    ),
  ).toContain(id);
  expect(await hits(`closingfirst${tag}`, outsider)).not.toContain(id);
  expect(await hits("coverphotograph", owner)).toContain(id);
  await publish(R.versions(id), second);
  expect(await hits(`closingfirst${tag}`, owner)).not.toContain(id);
  await runIndex(id);
  expect(await hits(`closingsecond${tag}`, owner)).toContain(id);
  expect(
    await (await api(app, R.versionFile(id, 1, manifestPath), owner)).text(),
  ).toBe(first.files[manifestPath]);
  expect(await publish(R.restoreVersion(id, 1))).toMatchObject({
    id,
    version: 3,
  });
  await runIndex(id);
  expect(await hits(`closingfirst${tag}`, owner)).toContain(id);
  expect(await hits(`closingsecond${tag}`, owner)).not.toContain(id);
  const versions = await api(app, R.versions(id), owner);
  expect(await versions.json()).toMatchObject(
    [3, 2, 1].map((version) => ({ version, format: "slides", entry })),
  );
  expect(
    (
      await post(R.comments(id), {
        body: "Whole deck",
        anchor: { kind: "note" },
      })
    ).status,
  ).toBe(201);

  await publish(R.versions(id), {
    format: "html",
    content: "<html>plain</html>",
  });
  expect(await hits(`closingfirst${tag}`, owner)).not.toContain(id);
  expect(
    (await post(R.comments(id), { body: "A note", anchor: { kind: "note" } }))
      .status,
  ).toBe(201);
  for (const anchor of [
    { kind: "pin", version: 1, contentHash: "a".repeat(64), x: 0.5, y: 0.5 },
    { kind: "text", version: 3, exact: "cover", prefix: "", suffix: "" },
  ]) {
    const refusal = await post(R.comments(id), { body: "A note", anchor });
    expect(await errOf(refusal)).toMatchObject({
      code: "invalid_anchor",
      message: "Slides support whole-deck notes only.",
    });
  }
  const publicDeck = await api(app, R.artifact(id), owner, {
    method: "PATCH",
    body: { visibility: "public" },
  });
  expect(publicDeck.status).toBe(200);
  expect((await contentCall(publicPrefix(id, 1) + asset, frame)).status).toBe(
    200,
  );
});

it("rejects missing assets, invalid entry bytes and malformed or oversized manifests", async () => {
  const valid = bundle("ending");
  valid.files[entry] = "<html></html>";
  const { [manifestPath]: manifest } = valid.files;
  const htmlOnly = { [entry]: valid.files[entry] };
  const deck = JSON.parse(manifest) as SlidesManifest;
  for (const [files, reason] of [
    [htmlOnly, "missing_slides_manifest"],
    [{ ...htmlOnly, [manifestPath]: manifest }, "missing_slides_asset"],
    [{ ...valid.files, [entry]: "plain text" }, "not_html"],
    [{ ...valid.files, [entry]: { base64: "UEsDBAoAAAA=" } }, "binary"],
    [
      {
        ...valid.files,
        [manifestPath]: " ".repeat(SLIDES_LIMITS.manifestBytes + 1),
      },
      "too_large",
    ],
    [{ ...valid.files, [manifestPath]: "{" }, "invalid_slides_manifest"],
    [
      {
        ...valid.files,
        [manifestPath]: JSON.stringify({ ...deck, notes: [] }),
      },
      "invalid_slides_manifest",
    ],
    [
      {
        ...valid.files,
        [manifestPath]: JSON.stringify({
          ...deck,
          slides: [deck.slides[0], deck.slides[0]],
        }),
      },
      "invalid_slides_manifest",
    ],
    [
      {
        ...valid.files,
        [manifestPath]: JSON.stringify({
          ...deck,
          slides: [
            { id: "long", title: "", text: "x".repeat(48_001), alt: [] },
          ],
        }),
      },
      "invalid_slides_manifest",
    ],
    [
      {
        ...valid.files,
        [manifestPath]: JSON.stringify({
          ...deck,
          slides: Array.from({ length: 251 }, (_, n) => ({
            id: `slide-${n}`,
            title: "",
            text: "",
            alt: [],
          })),
        }),
      },
      "invalid_slides_manifest",
    ],
  ] as const) {
    const r = await post(R.artifacts, { ...valid, files });
    expect(await errOf(r)).toMatchObject({ details: { reason } });
  }
});

it("keeps the current version and staged slots intact until every upload arrives", async () => {
  const valid = bundle("staged ending");
  const { id } = await publish(R.artifacts, valid);
  const client = async (path: keyof typeof valid.files) => {
    const bytes = new TextEncoder().encode(valid.files[path]);
    const r = await post(R.uploads, {
      artifactId: id,
      path,
      size: bytes.length,
    });
    expect(r.status, await r.clone().text()).toBe(201);
    const upload = UploadCreatedSchema.parse(await r.json());
    return {
      slot: { uploadId: upload.uploadId },
      put: async () => {
        const url = new URL(upload.url);
        const p = await app.fetch(
          new Request(`http://app.localhost${url.pathname}${url.search}`, {
            method: "PUT",
            body: bytes,
            headers: { "content-length": String(bytes.length) },
          }),
          env,
          ctx,
        );
        expect(p.status).toBe(204);
      },
    };
  };
  const image = await client(asset);
  const manifest = await client(manifestPath);
  const html = await client(entry);
  await html.put();
  await manifest.put();
  const staged = {
    ...valid,
    files: {
      [entry]: html.slot,
      [manifestPath]: manifest.slot,
      [asset]: image.slot,
    },
  };
  expect(await errOf(await post(R.versions(id), staged))).toMatchObject({
    details: { path: asset, reason: "upload_incomplete" },
  });
  expect((await api(app, R.versionFile(id, 2, entry), owner)).status).toBe(404);
  await image.put();
  expect(await publish(R.versions(id), staged)).toMatchObject({
    id,
    version: 2,
  });
  expect(
    await (await api(app, R.versionFile(id, 2, manifestPath), owner)).text(),
  ).toBe(valid.files[manifestPath]);
});

it("fails closed with Slides off for REST and private notes", async () => {
  const slideOnlyToken = `slideonly${tag}`;
  const deck = await publish(R.artifacts, bundle(slideOnlyToken));
  await indexVersionOrThrow(env, deck.id, 1);
  const onSearch = (await (
    await api(app, `${R.search}?q=${slideOnlyToken}`, owner)
  ).json()) as { items: { id: string; format: string }[] };
  expect(onSearch.items).toContainEqual(
    expect.objectContaining({ id: deck.id, format: "slides" }),
  );
  const onList = (await (
    await api(app, `${R.artifacts}?q=${slideOnlyToken}`, owner)
  ).json()) as { items: { id: string; format: string }[] };
  expect(onList.items).toContainEqual(
    expect.objectContaining({ id: deck.id, format: "slides" }),
  );
  env.FLAG_OVERRIDES = "slides.enabled=false";
  try {
    expect((await post(R.artifacts, bundle("disabled"))).status).toBe(400);
    expect((await api(app, `${R.artifacts}?format=slides`, owner)).status).toBe(
      404,
    );
    expect(
      (await api(app, `${R.search}?q=deck&format=slides`, owner)).status,
    ).toBe(404);
    expect((await api(app, R.presenterNotes(deck.id, 1), owner)).status).toBe(
      404,
    );
    const offSearch = (await (
      await api(app, `${R.search}?q=${slideOnlyToken}`, owner)
    ).json()) as { items: { id: string; format: string }[] };
    expect(offSearch.items.some((item) => item.id === deck.id)).toBe(false);
    const offList = (await (await api(app, R.artifacts, owner)).json()) as {
      items: { id: string; format: string }[];
    };
    expect(offList.items.some((item) => item.id === deck.id)).toBe(false);
    const offListQ = (await (
      await api(app, `${R.artifacts}?q=${slideOnlyToken}`, owner)
    ).json()) as { items: { id: string; format: string }[] };
    expect(offListQ.items.some((item) => item.id === deck.id)).toBe(false);
  } finally {
    env.FLAG_OVERRIDES = [originalFlags, "slides.enabled=true"]
      .filter(Boolean)
      .join(",");
  }
});

it("marks a missing Slides manifest index_failed so the daily sweep does not requeue it", async () => {
  const { id } = await publish(R.artifacts, bundle("missing index object"));
  const version = await env.DB.prepare(
    "select manifest from versions where artifact_id = ? and version = 1",
  )
    .bind(id)
    .first<{ manifest: string }>();
  const file = (
    JSON.parse(version?.manifest ?? "[]") as { path: string; key: string }[]
  ).find((f) => f.path === manifestPath);
  expect(file).toBeDefined();
  await env.FILES.delete(file?.key as string);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    await expect(indexVersionOrThrow(env, id, 1)).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("slides_index_missing_manifest"),
    );
    expect(
      await env.DB.prepare(
        "select text_indexed, index_failed from versions where artifact_id = ? and version = 1",
      )
        .bind(id)
        .first(),
    ).toEqual({ text_indexed: 0, index_failed: 1 });
    // Put only this row in an isolated historical sweep window so the daily
    // sweep checks it directly and proves it is skipped.
    await env.DB.prepare("update artifacts set updated_at = 1 where id = ?")
      .bind(id)
      .run();
    expect(await reindexStale(env, REINDEX_MIN_AGE_MS + 10_000)).toBe(0);
  } finally {
    warn.mockRestore();
  }
});

it("leaves non-Slides legacy format switches unchanged and drops stray notes on restore", async () => {
  const { id } = await publish(R.artifacts, {
    title: "Legacy unrelated switch",
    format: "pdf",
    content: "%PDF-1.4\nlegacy",
  });
  await env.DB.prepare(
    "update versions set format = null where artifact_id = ? and version = 1",
  )
    .bind(id)
    .run();
  await publish(R.versions(id), { format: "markdown", content: "Plain text" });
  expect(
    await env.DB.prepare(
      "select format from versions where artifact_id = ? and version = 1",
    )
      .bind(id)
      .first(),
  ).toEqual({ format: null });
  await env.DB.prepare(
    "update versions set format = 'pdf', presenter_notes = ? where artifact_id = ? and version = 1",
  )
    .bind('{"cover":"stray private data"}', id)
    .run();
  await publish(R.restoreVersion(id, 1));
  expect(
    await env.DB.prepare(
      "select format, presenter_notes from versions where artifact_id = ? and version = 3",
    )
      .bind(id)
      .first(),
  ).toEqual({ format: "pdf", presenter_notes: null });
});
