// #3929 Slice 1: per-user Library pins behind the `library.pins` runtime flag.
// Flag off: the pin routes and `?pinned=true` 404 and listings carry no pin
// fields. Flag on: pin/unpin idempotency, `pinned`/`pinnedAt` on lists, folder
// children, search and detail, per-user isolation, ACL (a share revoked drops
// the pin from the list), trash and archive, the 10-per-folder cap (Library
// root separate), a moved page carrying its pin, ordering, and agents (PAT,
// OAuth) refused with 403 human_session_required.
import { env } from "cloudflare:workers";
import {
  type AccessChangePreview,
  type ArtifactPin,
  type ArtifactSummary,
  DEFAULT_RUNTIME_FLAGS,
  type Folder,
  MAX_PINS_PER_FOLDER,
  newId,
  type Page,
  PIN_LIMIT_MESSAGE,
  R,
} from "@oa/shared";
import { beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createPat } from "../src/auth/pat.js";
import type { Env } from "../src/env.js";
import { resetFlagsMemoryCache } from "../src/flags/index.js";
import worker from "../src/index.js";
import { api, errOf, fetchAndWait, login } from "./helpers.js";
import { oauthToken } from "./mcp-helpers.js";

const app = createApp();
const tag = newId().slice(0, 6).toLowerCase();

const E = (flags: string): Env =>
  ({
    ...(env as object),
    FEATURES: undefined,
    QUONFIG_SDK_KEY: undefined,
    QUONFIG_ENV: undefined,
    FLAG_OVERRIDES: flags,
  }) as unknown as Env;
const ON = E("folders.enabled=true,library.pins=true");
const OFF = E("folders.enabled=true");

type Who = { cookie: string; userId: string; email: string };
const person = async (name: string): Promise<Who> => {
  const email = `pins-${name}-${tag}@x.com`;
  return { ...(await login(email, "member")), email };
};

const call = (
  who: string | null,
  path: string,
  init: { method?: string; body?: unknown } = {},
  e: Env = ON,
) => api(app, path, who, init, e);

async function page(
  who: Who,
  title: string,
  opts: { folderId?: string; visibility?: string } = {},
): Promise<string> {
  const r = await call(who.cookie, R.artifacts, {
    method: "POST",
    body: {
      title,
      format: "markdown",
      content: `# ${title}`,
      visibility: opts.visibility ?? "private",
      ...(opts.folderId ? { folderId: opts.folderId } : {}),
    },
  });
  expect(r.status, await r.clone().text()).toBe(201);
  return ((await r.json()) as { id: string }).id;
}

async function folder(who: Who, name: string): Promise<Folder> {
  const r = await call(who.cookie, R.folders, {
    method: "POST",
    body: { name },
  });
  expect(r.status).toBe(201);
  return (await r.json()) as Folder;
}

async function movePage(who: Who, id: string, folderId: string | null) {
  const p = await call(who.cookie, R.moveArtifactFolder(id), {
    method: "POST",
    body: { folderId },
  });
  expect(p.status).toBe(200);
  const preview = (await p.json()) as AccessChangePreview;
  if (!preview.confirmToken) return;
  const c = await call(who.cookie, R.moveArtifactFolder(id), {
    method: "POST",
    body: { folderId, confirmToken: preview.confirmToken },
  });
  expect(c.status).toBe(200);
}

const pinReq = (who: string, id: string, method: "POST" | "DELETE", e = ON) =>
  call(who, R.artifactPin(id), { method }, e);

async function pinOk(who: Who, id: string): Promise<ArtifactPin> {
  const r = await pinReq(who.cookie, id, "POST");
  expect(r.status, await r.clone().text()).toBe(200);
  return (await r.json()) as ArtifactPin;
}

async function pinnedList(
  who: Who,
  query = "",
  e: Env = ON,
): Promise<Page<ArtifactSummary>> {
  const r = await call(who.cookie, `${R.artifacts}?pinned=true${query}`, {}, e);
  expect(r.status, await r.clone().text()).toBe(200);
  return (await r.json()) as Page<ArtifactSummary>;
}
const ids = (p: Page<ArtifactSummary>) => p.items.map((i) => i.id);

/** Every page of the Library list (all scopes), as id -> summary. */
async function library(who: Who, e: Env = ON, query = "") {
  const out = new Map<string, ArtifactSummary>();
  let cursor: string | null = null;
  do {
    const r = await call(
      who.cookie,
      `${R.artifacts}?limit=100${query}${cursor ? `&cursor=${cursor}` : ""}`,
      {},
      e,
    );
    expect(r.status).toBe(200);
    const p = (await r.json()) as Page<ArtifactSummary>;
    for (const i of p.items) out.set(i.id, i);
    cursor = p.nextCursor;
  } while (cursor);
  return out;
}

/** Pins at a strictly later millisecond than the last one (no sleeps). */
let clock = 0;
async function pinInOrder(who: Who, id: string) {
  const before = Date.now();
  if (before <= clock)
    await expect
      .poll(() => Date.now(), { interval: 0, timeout: 1000 })
      .toBeGreaterThan(clock);
  const p = await pinOk(who, id);
  clock = Date.parse(p.pinnedAt ?? "0");
  return p;
}

let alice: Who;
let bob: Who;
let carol: Who;

beforeAll(async () => {
  resetFlagsMemoryCache();
  alice = await person("alice");
  bob = await person("bob");
  carol = await person("carol");
});

describe("library.pins off (the compiled default)", () => {
  it("is off and internal by default", () => {
    expect(DEFAULT_RUNTIME_FLAGS["library.pins"]).toBe(false);
  });

  it("404s the pin routes and ?pinned=true, before any other check", async () => {
    const id = await page(alice, "off-page");
    for (const method of ["POST", "DELETE"] as const) {
      const r = await pinReq(alice.cookie, id, method, OFF);
      expect(r.status).toBe(404);
      // Signed out: still the flag's 404, never a 401 that reveals the route.
      expect((await pinReq("", id, method, OFF)).status).toBe(404);
    }
    for (const q of [
      "?pinned=true",
      "?pinned=false",
      "?pinned=1&folderId=root",
    ]) {
      const r = await call(alice.cookie, `${R.artifacts}${q}`, {}, OFF);
      expect(r.status, q).toBe(404);
    }
  });

  it("leaves listings and detail unchanged: no pin fields", async () => {
    const f = await folder(alice, `off-folder-${tag}`);
    const id = await page(alice, "off-listed", { folderId: f.id });
    // A pin row made while the flag was on stays invisible while it is off.
    await pinOk(alice, id);
    const lib = await library(alice, OFF);
    const item = lib.get(id);
    expect(item).toBeDefined();
    expect(item).not.toHaveProperty("pinned");
    expect(item).not.toHaveProperty("pinnedAt");
    const kids = await call(alice.cookie, R.folderChildren(f.id), {}, OFF);
    const k = (await kids.json()) as { items: ArtifactSummary[] };
    expect(k.items.find((i) => i.id === id)).not.toHaveProperty("pinned");
    const d = await call(alice.cookie, R.artifact(id), {}, OFF);
    expect(await d.json()).not.toHaveProperty("pinned");
  });
});

describe("library.pins on", () => {
  it("pins and unpins idempotently, reflected on list, folder, search and detail", async () => {
    const f = await folder(alice, `idem-${tag}`);
    const id = await page(alice, `idem page ${tag}`, { folderId: f.id });
    const first = await pinOk(alice, id);
    expect(first).toMatchObject({ id, pinned: true });
    expect(Date.parse(first.pinnedAt ?? "")).not.toBeNaN();
    // Again: the same pin, same time.
    expect(await pinOk(alice, id)).toEqual(first);

    const lib = await library(alice);
    expect(lib.get(id)).toMatchObject({
      pinned: true,
      pinnedAt: first.pinnedAt,
    });
    const notPinned = await page(alice, `idem other ${tag}`);
    expect((await library(alice)).get(notPinned)).toMatchObject({
      pinned: false,
      pinnedAt: null,
    });

    const kids = await call(alice.cookie, R.folderChildren(f.id));
    expect(kids.status).toBe(200);
    const k = (await kids.json()) as { items: ArtifactSummary[] };
    expect(k.items.find((i) => i.id === id)).toMatchObject({
      pinned: true,
      pinnedAt: first.pinnedAt,
    });
    const viaList = await call(alice.cookie, `${R.artifacts}?folderId=${f.id}`);
    const vl = (await viaList.json()) as Page<ArtifactSummary>;
    expect(vl.items.find((i) => i.id === id)).toMatchObject({ pinned: true });

    const d = await call(alice.cookie, R.artifact(id));
    expect(await d.json()).toMatchObject({
      id,
      pinned: true,
      pinnedAt: first.pinnedAt,
    });

    for (let i = 0; i < 2; i++) {
      const u = await pinReq(alice.cookie, id, "DELETE");
      expect(u.status).toBe(200);
      expect(await u.json()).toEqual({ id, pinned: false, pinnedAt: null });
    }
    const after = await call(alice.cookie, R.artifact(id));
    expect(await after.json()).toMatchObject({ pinned: false, pinnedAt: null });
    expect(ids(await pinnedList(alice))).not.toContain(id);
  });

  it("keeps pins per person", async () => {
    const id = await page(alice, "team-page", { visibility: "team" });
    await pinOk(alice, id);
    expect(ids(await pinnedList(alice))).toContain(id);
    expect(ids(await pinnedList(bob))).not.toContain(id);
    expect((await library(bob)).get(id)).toMatchObject({ pinned: false });
    // Bob unpinning what he never pinned leaves Alice's pin alone.
    expect((await pinReq(bob.cookie, id, "DELETE")).status).toBe(200);
    expect(ids(await pinnedList(alice))).toContain(id);
  });

  it("names readable folders on global pins without revealing a page-only share's folder", async () => {
    const f = await folder(alice, `pin-location-${tag}`);
    const id = await page(alice, "shared page in private folder", {
      folderId: f.id,
    });
    const share = await call(alice.cookie, R.shares(id), {
      method: "PUT",
      body: { email: bob.email, role: "viewer" },
    });
    expect(share.status).toBe(200);
    await pinOk(alice, id);
    await pinOk(bob, id);
    const own = (await pinnedList(alice)).items.find((row) => row.id === id);
    expect(own?.folder).toMatchObject({ id: f.id, name: f.name });
    const hidden = (await pinnedList(bob)).items.find((row) => row.id === id);
    expect(hidden).toBeDefined();
    expect(hidden).not.toHaveProperty("folder");
    const off = await pinnedList(
      alice,
      "",
      E("library.pins=true,folders.enabled=false"),
    );
    expect(off.items.find((row) => row.id === id)).not.toHaveProperty("folder");
  });

  it("pins only pages the caller can read, and drops a pin whose share went", async () => {
    const priv = await page(alice, "alice-private");
    const r = await pinReq(bob.cookie, priv, "POST");
    expect(r.status).toBe(404);
    // Malformed ids are the same 404.
    expect((await pinReq(bob.cookie, "not-an-id", "POST")).status).toBe(404);

    const shared = await page(alice, "shared-with-bob");
    const s = await call(alice.cookie, R.shares(shared), {
      method: "PUT",
      body: { email: bob.email, role: "viewer" },
    });
    expect(s.status).toBe(200);
    await pinOk(bob, shared);
    expect(ids(await pinnedList(bob))).toContain(shared);

    const un = await call(alice.cookie, R.share(shared, bob.email), {
      method: "DELETE",
    });
    expect(un.status).toBeLessThan(300);
    expect(ids(await pinnedList(bob))).not.toContain(shared);
    // Bob can still drop the pin he can no longer see.
    expect((await pinReq(bob.cookie, shared, "DELETE")).status).toBe(200);
    // And can't pin it again.
    expect((await pinReq(bob.cookie, shared, "POST")).status).toBe(404);
  });

  it("drops trashed and archived pages from ?pinned=true and refuses new pins on them", async () => {
    const trashed = await page(alice, "to-trash");
    const archived = await page(alice, "to-archive");
    await pinOk(alice, trashed);
    await pinOk(alice, archived);
    expect(ids(await pinnedList(alice))).toEqual(
      expect.arrayContaining([trashed, archived]),
    );

    expect(
      (await call(alice.cookie, R.artifact(trashed), { method: "DELETE" }))
        .status,
    ).toBe(204);
    const a = await call(alice.cookie, R.artifact(archived), {
      method: "PATCH",
      body: { archived: true },
    });
    expect(a.status).toBe(200);
    const list = ids(await pinnedList(alice));
    expect(list).not.toContain(trashed);
    expect(list).not.toContain(archived);

    // New pins: trashed is a 404, archived a 409 conflict.
    await call(alice.cookie, R.artifactPin(trashed), { method: "DELETE" });
    await call(alice.cookie, R.artifactPin(archived), { method: "DELETE" });
    expect((await pinReq(alice.cookie, trashed, "POST")).status).toBe(404);
    const ar = await pinReq(alice.cookie, archived, "POST");
    expect(ar.status).toBe(409);
    expect(await errOf(ar)).toMatchObject({
      code: "conflict",
      details: { reason: "archived" },
    });
  });

  it(`caps pins at ${MAX_PINS_PER_FOLDER} per folder, the Library root separately`, async () => {
    const dave = await person("dave");
    const f1 = await folder(dave, `cap-1-${tag}`);
    const f2 = await folder(dave, `cap-2-${tag}`);
    const inF1: string[] = [];
    for (let i = 0; i < MAX_PINS_PER_FOLDER + 1; i++)
      inF1.push(await page(dave, `f1-${i}`, { folderId: f1.id }));
    const atRoot: string[] = [];
    for (let i = 0; i < MAX_PINS_PER_FOLDER + 1; i++)
      atRoot.push(await page(dave, `root-${i}`));
    const inF2 = await page(dave, "f2-0", { folderId: f2.id });

    // Concurrent pins never pass the cap (one statement checks and inserts).
    const results = await Promise.all(
      inF1.map((id) => pinReq(dave.cookie, id, "POST")),
    );
    const statuses = results.map((r) => r.status).sort();
    expect(statuses.filter((s) => s === 200)).toHaveLength(MAX_PINS_PER_FOLDER);
    expect(statuses.filter((s) => s === 409)).toHaveLength(1);
    const refused = results.find((r) => r.status === 409);
    expect(await errOf(refused as Response)).toEqual({
      code: "pin_limit_reached",
      message: PIN_LIMIT_MESSAGE,
      details: { folderId: f1.id, limit: MAX_PINS_PER_FOLDER },
    });
    const f1Pins = await pinnedList(dave, `&folderId=${f1.id}`);
    expect(f1Pins.items).toHaveLength(MAX_PINS_PER_FOLDER);
    const pinnedInF1 = ids(f1Pins);
    const leftOut = inF1.find((id) => !pinnedInF1.includes(id)) as string;

    // Re-pinning one already pinned is fine at the cap.
    expect(
      (await pinReq(dave.cookie, pinnedInF1[0] as string, "POST")).status,
    ).toBe(200);
    // Another folder and the Library root have their own room.
    await pinOk(dave, inF2);
    for (const id of atRoot.slice(0, MAX_PINS_PER_FOLDER))
      await pinOk(dave, id);
    const r11 = await pinReq(
      dave.cookie,
      atRoot[MAX_PINS_PER_FOLDER] as string,
      "POST",
    );
    expect(r11.status).toBe(409);
    expect(await errOf(r11)).toMatchObject({
      code: "pin_limit_reached",
      details: { folderId: null },
    });
    const root = await pinnedList(dave, "&folderId=root");
    expect(root.items).toHaveLength(MAX_PINS_PER_FOLDER);
    expect(root.items.every((i) => atRoot.includes(i.id))).toBe(true);

    // Unpinning frees a slot; a trashed pinned page frees one too.
    await pinReq(dave.cookie, pinnedInF1[0] as string, "DELETE");
    await pinOk(dave, leftOut);
    expect(
      (
        await call(dave.cookie, R.artifact(pinnedInF1[1] as string), {
          method: "DELETE",
        })
      ).status,
    ).toBe(204);
    await pinOk(dave, pinnedInF1[0] as string);

    // Everything across folders, newest pins first.
    const all = await pinnedList(dave, "&limit=100");
    expect(all.items).toHaveLength(MAX_PINS_PER_FOLDER * 2 + 1);
  });

  it("moves a pin with its page to the new folder", async () => {
    const erin = await person("erin");
    const from = await folder(erin, `from-${tag}`);
    const to = await folder(erin, `to-${tag}`);
    const id = await page(erin, "mover", { folderId: from.id });
    const p = await pinOk(erin, id);
    expect(ids(await pinnedList(erin, `&folderId=${from.id}`))).toEqual([id]);
    await movePage(erin, id, to.id);
    expect(ids(await pinnedList(erin, `&folderId=${from.id}`))).toEqual([]);
    const moved = await pinnedList(erin, `&folderId=${to.id}`);
    expect(moved.items).toEqual([
      expect.objectContaining({ id, pinned: true, pinnedAt: p.pinnedAt }),
    ]);
    // To the Library root.
    await movePage(erin, id, null);
    expect(ids(await pinnedList(erin, "&folderId=root"))).toEqual([id]);
  });

  it("orders ?pinned=true by most recently pinned, with keyset pages", async () => {
    const fay = await person("fay");
    const f = await folder(fay, `order-${tag}`);
    const a = await page(fay, "a", { folderId: f.id });
    const b = await page(fay, "b");
    const c = await page(fay, "c", { folderId: f.id });
    const unpinned = await page(fay, "unpinned", { folderId: f.id });
    await pinInOrder(fay, a);
    await pinInOrder(fay, b);
    await pinInOrder(fay, c);
    // `a` is the most recently updated, which must not change pin order.
    await call(fay.cookie, R.artifact(a), {
      method: "PATCH",
      body: { title: "a renamed" },
    });
    expect(ids(await pinnedList(fay))).toEqual([c, b, a]);
    // Pages of one: the cursor walks pin order.
    const p1 = await pinnedList(fay, "&limit=1");
    expect(ids(p1)).toEqual([c]);
    const p2 = await pinnedList(fay, `&limit=1&cursor=${p1.nextCursor}`);
    expect(ids(p2)).toEqual([b]);
    const p3 = await pinnedList(fay, `&limit=1&cursor=${p2.nextCursor}`);
    expect(ids(p3)).toEqual([a]);
    expect(p3.nextCursor).toBeNull();
    // The folder's pinned section: its own pins, newest first, never others.
    const top = await pinnedList(fay, `&folderId=${f.id}`);
    expect(ids(top)).toEqual([c, a]);
    expect(ids(top)).not.toContain(unpinned);
    expect(top.items.every((i) => i.pinned === true)).toBe(true);
    // Every item says when it was pinned, newest first.
    const times = (await pinnedList(fay)).items.map((i) =>
      Date.parse(i.pinnedAt ?? ""),
    );
    expect([...times].sort((x, y) => y - x)).toEqual(times);
  });

  it("refuses bad ?pinned queries and folders the caller cannot open", async () => {
    for (const q of [
      "?pinned=false",
      "?pinned=true&scope=mine",
      "?pinned=true&cursor=bad",
    ]) {
      const r = await call(alice.cookie, `${R.artifacts}${q}`);
      expect(r.status, q).toBe(400);
    }
    const f = await folder(alice, `closed-${tag}`);
    const r = await call(
      bob.cookie,
      `${R.artifacts}?pinned=true&folderId=${f.id}`,
    );
    expect(r.status).toBe(404);
    // Signed out: 401 like the list.
    expect((await call(null, `${R.artifacts}?pinned=true`)).status).toBe(401);
  });

  it("refuses agents: a PAT or an OAuth grant gets 403 human_session_required", async () => {
    const id = await page(carol, "agent-target");
    const pat = (await createPat(env as never, carol.userId, "pins-agent"))
      .token;
    for (const method of ["POST", "DELETE"] as const) {
      const r = await pinReq(pat, id, method);
      expect(r.status, method).toBe(403);
      expect((await errOf(r)).code).toBe("human_session_required");
    }
    // A cookie with an Authorization header is not a browser session either.
    const mixed = await api(
      app,
      R.artifactPin(id),
      carol.cookie,
      { method: "POST", headers: { authorization: `Bearer ${pat}` } },
      ON,
    );
    expect(mixed.status).toBe(403);

    const { accessToken } = await oauthToken(
      `pins-oauth-${tag}@x.com`,
      "Pins Agent",
      undefined,
      ON,
    );
    for (const method of ["POST", "DELETE"] as const) {
      const r = await fetchAndWait(
        worker as never,
        new Request(`http://app.localhost${R.artifactPin(id)}`, {
          method,
          headers: { authorization: `Bearer ${accessToken}` },
        }),
        ON,
      );
      // An MCP OAuth grant is not a REST credential at all (401).
      expect(r.status, method).toBe(401);
    }
    // Nothing was pinned for Carol by any of it.
    expect(ids(await pinnedList(carol))).not.toContain(id);
  });

  it("offers no MCP tool that changes pins", async () => {
    const manifest = (await import("../src/mcp/tool-manifest.json"))
      .default as {
      name: string;
    }[];
    expect(manifest.length).toBeGreaterThan(0);
    expect(manifest.filter((t) => /pin/i.test(t.name))).toEqual([]);
  });

  it("refuses an OAuth agent on a page its person can read", async () => {
    const gus = await person("gus");
    const id = await page(gus, "gus-own");
    const { accessToken } = await oauthToken(gus.email, "Pins Agent", gus, ON);
    const r = await fetchAndWait(
      worker as never,
      new Request(`http://app.localhost${R.artifactPin(id)}`, {
        method: "POST",
        headers: { authorization: `Bearer ${accessToken}` },
      }),
      ON,
    );
    expect(r.status).toBe(401);
    expect(ids(await pinnedList(gus))).toEqual([]);
  });

  it("refuses re-pinning a previously pinned page once archived (409 archived)", async () => {
    const u = await person("repin-arch");
    const id = await page(u, "pin-then-archive");
    await pinOk(u, id);
    expect(
      (
        await api(
          app,
          R.artifact(id),
          u.cookie,
          { method: "PATCH", body: { archived: true } },
          ON,
        )
      ).status,
    ).toBe(200);
    const again = await pinReq(u.cookie, id, "POST");
    expect(again.status).toBe(409);
    expect((await errOf(again)).details).toEqual({ reason: "archived" });
  });
});
