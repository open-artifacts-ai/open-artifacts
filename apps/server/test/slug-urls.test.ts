// #3997 Slice 2: optional human-readable slugged artifact URLs (/@<handle>/<slug>),
// permanent 308 rename redirects, and strict private-slug non-enumeration behind
// Quonfig flag `artifacts.slug_urls`.
import { env } from "cloudflare:workers";
import {
  isValidSlug,
  type Member,
  newId,
  R,
  slugify,
  viewerPath,
  withSlugSuffix,
} from "@oa/shared";
import { beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import type { Env } from "../src/env.js";
import {
  patch,
  publish,
  softDelete,
  undelete,
} from "../src/services/artifacts.js";
import { putShare } from "../src/services/shares.js";
import { getUser } from "../src/services/users.js";
import { fakeAssets } from "./assets-stub.js";
import { api, fetchAndWait, login } from "./helpers.js";

const app = createApp();
const INDEX =
  '<!doctype html><html><head><title>Old</title></head><body><div id="root"></div></body></html>';
const assets = fakeAssets({
  "/index.html": { body: INDEX, type: "text/html" },
}).fetcher;

const OFF = {
  ...(env as object),
  ASSETS: assets,
  FLAG_OVERRIDES: undefined,
} as Env;

const ON = {
  ...(env as object),
  ASSETS: assets,
  FLAG_OVERRIDES: "artifacts.slug_urls=true",
} as Env;

const tag = newId()
  .replace(/[^a-z0-9]/gi, "")
  .toLowerCase()
  .slice(0, 6);

const handleA = `alice-${tag}`;
const handleB = `bob-${tag}`;

type Actor = { cookie: string; userId: string; user: Member };
let alice: Actor;
let bob: Actor;
let charlie: Actor;

const req = (path: string, testEnv: Env, cookie?: string) => {
  const headers = new Headers();
  if (cookie) headers.set("Cookie", cookie);
  return fetchAndWait(
    app,
    new Request(`http://app.localhost${path}`, { headers }),
    testEnv,
  );
};

const createArtifact = (
  actor: Actor,
  title: string,
  visibility: "private" | "team" | "public" = "private",
) =>
  publish(
    env,
    actor.user,
    {
      title,
      visibility,
      format: "markdown",
      content: `# ${title}`,
    } as never,
    null,
    undefined,
    "create",
  );

beforeAll(async () => {
  const la = await login(`slug-a-${tag}@x.com`, "member");
  const lb = await login(`slug-b-${tag}@x.com`, "member");
  const lc = await login(`slug-c-${tag}@x.com`, "member");
  const [ua, ub, uc] = await Promise.all([
    getUser(env, la.userId),
    getUser(env, lb.userId),
    getUser(env, lc.userId),
  ]);
  if (!ua || !ub || !uc) throw new Error("missing test users");
  alice = { ...la, user: ua };
  bob = { ...lb, user: ub };
  charlie = { ...lc, user: uc };

  await env.DB.batch([
    env.DB.prepare("update users set handle = ? where id = ?").bind(
      handleA,
      alice.userId,
    ),
    env.DB.prepare("update users set handle = ? where id = ?").bind(
      handleB,
      bob.userId,
    ),
  ]);
});

describe("slugify & slug helpers (#3997 Slice 2)", () => {
  it("normalizes diacritics, symbols, whitespace, max length, and empty fallback", () => {
    expect(slugify("Café & Crème Brûlée!!")).toBe("cafe-creme-brulee");
    expect(slugify("   ---Hello___World---  ")).toBe("hello-world");
    expect(slugify("!!!")).toBe("untitled");
    expect(slugify("")).toBe("untitled");
    const long = slugify("a".repeat(100));
    expect(long.length).toBe(64);
    expect(isValidSlug(long)).toBe(true);
    const suffixed = withSlugSuffix("a".repeat(64), "2");
    expect(suffixed.length).toBe(64);
    expect(suffixed.endsWith("-2")).toBe(true);
    expect(isValidSlug(suffixed)).toBe(true);
  });
});

describe("flag gating (artifacts.slug_urls off vs on)", () => {
  it("returns 404 for /@:handle/:slug and /api/v1/resolve-slug when flag is off", async () => {
    const pub = await createArtifact(alice, `Flag Off Page ${tag}`, "public");
    const slug = slugify(`Flag Off Page ${tag}`);

    const rPage = await req(`/@${handleA}/${slug}`, OFF);
    expect(rPage.status).toBe(404);
    const rPageAuthed = await req(`/@${handleA}/${slug}`, OFF, alice.cookie);
    expect(rPageAuthed.status).toBe(404);
    const rApi = await req(
      `/api/v1/resolve-slug/${handleA}/${slug}`,
      OFF,
      alice.cookie,
    );
    expect(rApi.status).toBe(404);

    // /a/:id continues working when flag is off.
    const canonical = await req(viewerPath(pub.id), OFF);
    expect(canonical.status).toBe(200);

    // Artifact summary omits slug/slugUrl when flag is off, includes them when on.
    const metaOff = await api(app, R.artifact(pub.id), alice.cookie, {}, OFF);
    expect(metaOff.status).toBe(200);
    const jsonOff = (await metaOff.json()) as Record<string, unknown>;
    expect(jsonOff.slug).toBeUndefined();
    expect(jsonOff.slugUrl).toBeUndefined();

    const metaOn = await api(app, R.artifact(pub.id), alice.cookie, {}, ON);
    expect(metaOn.status).toBe(200);
    const jsonOn = (await metaOn.json()) as Record<string, unknown>;
    expect(jsonOn.slug).toBe(slug);
    expect(jsonOn.slugUrl).toBe(`/@${handleA}/${slug}`);
  });
});

describe("auto-slug derivation, per-owner uniquification & cross-user isolation", () => {
  it("uniquifies duplicate titles per owner (report, report-2, report-3)", async () => {
    const title = `Quarterly Report ${tag}`;
    const base = slugify(title);
    const first = await createArtifact(alice, title, "public");
    const second = await createArtifact(alice, title, "public");
    const third = await createArtifact(alice, title, "public");

    const r1 = await req(`/api/v1/resolve-slug/${handleA}/${base}`, ON);
    const r2 = await req(`/api/v1/resolve-slug/${handleA}/${base}-2`, ON);
    const r3 = await req(`/api/v1/resolve-slug/${handleA}/${base}-3`, ON);

    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(r3.status).toBe(200);
    expect(((await r1.json()) as { id: string }).id).toBe(first.id);
    expect(((await r2.json()) as { id: string }).id).toBe(second.id);
    expect(((await r3.json()) as { id: string }).id).toBe(third.id);
  });

  it("isolates slugs across different users", async () => {
    const title = `Shared Name ${tag}`;
    const slug = slugify(title);
    const aliceDoc = await createArtifact(alice, title, "public");
    const bobDoc = await createArtifact(bob, title, "public");

    const ra = await req(`/api/v1/resolve-slug/${handleA}/${slug}`, ON);
    const rb = await req(`/api/v1/resolve-slug/${handleB}/${slug}`, ON);
    expect(ra.status).toBe(200);
    expect(rb.status).toBe(200);
    expect(((await ra.json()) as { id: string }).id).toBe(aliceDoc.id);
    expect(((await rb.json()) as { id: string }).id).toBe(bobDoc.id);
  });
});

describe("serving & canonical headers at /@:handle/:slug", () => {
  it("serves public, shared, and owned artifacts with canonical link and matching access control", async () => {
    const pubDoc = await createArtifact(
      alice,
      `Public Showcase ${tag}`,
      "public",
    );
    const pubSlug = slugify(`Public Showcase ${tag}`);

    const rPub = await req(`/@${handleA}/${pubSlug}`, ON);
    expect(rPub.status).toBe(200);
    expect(rPub.headers.get("content-type")).toContain("text/html");
    expect(rPub.headers.get("cache-control")).toBe("no-store");
    expect(rPub.headers.get("x-frame-options")).toBe("DENY");
    const html = await rPub.text();
    expect(html).toContain(
      `<link rel="canonical" href="http://app.localhost/a/${pubDoc.id}">`,
    );
    expect(html).toContain(
      `<meta name="oa-artifact-id" content="${pubDoc.id}">`,
    );
    expect(html).toContain('property="og:title"');

    // Private artifact shared with Bob: owner and Bob can open it; Charlie and anon get 404.
    const privDoc = await createArtifact(
      alice,
      `Shared Secret ${tag}`,
      "private",
    );
    const privSlug = slugify(`Shared Secret ${tag}`);
    await putShare(env, alice.user, privDoc.id, {
      email: bob.user.email,
      role: "viewer",
    });

    const rOwner = await req(`/@${handleA}/${privSlug}`, ON, alice.cookie);
    expect(rOwner.status).toBe(200);
    const ownerHtml = await rOwner.text();
    expect(ownerHtml).toContain(
      `<link rel="canonical" href="http://app.localhost/a/${privDoc.id}">`,
    );
    // Private artifact still emits no OG title leak.
    expect(ownerHtml).not.toContain('property="og:title"');

    const rBob = await req(`/@${handleA}/${privSlug}`, ON, bob.cookie);
    expect(rBob.status).toBe(200);

    const rCharlie = await req(`/@${handleA}/${privSlug}`, ON, charlie.cookie);
    expect(rCharlie.status).toBe(404);

    const rAnon = await req(`/@${handleA}/${privSlug}`, ON);
    expect(rAnon.status).toBe(404);
  });
});

describe("rename redirects (308) and loop prevention", () => {
  it("updates slug on rename via patch and issues 308 from old slug to new slug", async () => {
    const oldTitle = `Draft Plan ${tag}`;
    const newTitle = `Final Plan ${tag}`;
    const oldSlug = slugify(oldTitle);
    const newSlug = slugify(newTitle);

    const doc = await createArtifact(alice, oldTitle, "public");
    await patch(env, alice.user, doc.id, { title: newTitle });

    const rOld = await req(`/@${handleA}/${oldSlug}?tab=comments`, ON);
    expect(rOld.status).toBe(308);
    expect(rOld.headers.get("location")).toBe(
      `/@${handleA}/${newSlug}?tab=comments`,
    );
    expect(rOld.headers.get("cache-control")).toBe("no-store");

    const rNew = await req(`/@${handleA}/${newSlug}`, ON);
    expect(rNew.status).toBe(200);

    // Rename back to original title: must not create a redirect loop!
    await patch(env, alice.user, doc.id, { title: oldTitle });
    const rBack = await req(`/@${handleA}/${oldSlug}`, ON);
    expect(rBack.status).toBe(200);
    const rSecondOld = await req(`/@${handleA}/${newSlug}`, ON);
    expect(rSecondOld.status).toBe(308);
    expect(rSecondOld.headers.get("location")).toBe(`/@${handleA}/${oldSlug}`);
  });

  it("also records redirect when renamed via publish() new version", async () => {
    const v1Title = `Version One ${tag}`;
    const v2Title = `Version Two ${tag}`;
    const doc = await createArtifact(alice, v1Title, "public");

    await publish(
      env,
      alice.user,
      {
        id: doc.id,
        title: v2Title,
        format: "markdown",
        content: "# v2",
      } as never,
      null,
      undefined,
      "version",
    );

    const rOld = await req(`/@${handleA}/${slugify(v1Title)}`, ON);
    expect(rOld.status).toBe(308);
    expect(rOld.headers.get("location")).toBe(
      `/@${handleA}/${slugify(v2Title)}`,
    );
  });
});

describe("SECURITY: strict private-slug non-enumeration", () => {
  it("returns byte-identical 404 for nonexistent, private current, and private renamed slugs when unauthorized", async () => {
    const oldSecret = `Secret M&A Acquisition ${tag}`;
    const newSecret = `Project Phoenix Layoffs ${tag}`;
    const oldSlug = slugify(oldSecret);
    const newSlug = slugify(newSecret);

    const priv = await createArtifact(alice, oldSecret, "private");
    await patch(env, alice.user, priv.id, { title: newSecret });

    // Authorized owner gets 308 -> new slug, and 200 on new slug.
    const rOwnerOld = await req(`/@${handleA}/${oldSlug}`, ON, alice.cookie);
    expect(rOwnerOld.status).toBe(308);
    expect(rOwnerOld.headers.get("location")).toBe(`/@${handleA}/${newSlug}`);
    const rOwnerNew = await req(`/@${handleA}/${newSlug}`, ON, alice.cookie);
    expect(rOwnerNew.status).toBe(200);

    // Anonymous caller: nonexistent, private current, and private OLD redirect
    // must ALL be byte-identical 404 with NO Location header!
    const rAnonMissing = await req(`/@${handleA}/does-not-exist-${tag}`, ON);
    const rAnonCurrent = await req(`/@${handleA}/${newSlug}`, ON);
    const rAnonOld = await req(`/@${handleA}/${oldSlug}`, ON);

    expect(rAnonMissing.status).toBe(404);
    expect(rAnonCurrent.status).toBe(404);
    expect(rAnonOld.status).toBe(404);
    expect(rAnonOld.headers.get("location")).toBeNull();
    expect(rAnonCurrent.headers.get("location")).toBeNull();

    const [bMissing, bCurrent, bOld] = await Promise.all([
      rAnonMissing.text(),
      rAnonCurrent.text(),
      rAnonOld.text(),
    ]);
    expect(bCurrent).toBe(bMissing);
    expect(bOld).toBe(bMissing);
    expect(bOld).not.toContain(newSlug);

    // Unauthorized signed-in user (Charlie): identical 404, no 308 leak!
    const rCharlieMissing = await req(
      `/@${handleA}/does-not-exist-${tag}`,
      ON,
      charlie.cookie,
    );
    const rCharlieCurrent = await req(
      `/@${handleA}/${newSlug}`,
      ON,
      charlie.cookie,
    );
    const rCharlieOld = await req(
      `/@${handleA}/${oldSlug}`,
      ON,
      charlie.cookie,
    );

    expect(rCharlieMissing.status).toBe(404);
    expect(rCharlieCurrent.status).toBe(404);
    expect(rCharlieOld.status).toBe(404);
    expect(rCharlieOld.headers.get("location")).toBeNull();

    const [cbMissing, cbCurrent, cbOld] = await Promise.all([
      rCharlieMissing.text(),
      rCharlieCurrent.text(),
      rCharlieOld.text(),
    ]);
    expect(cbCurrent).toBe(cbMissing);
    expect(cbOld).toBe(cbMissing);

    // Same non-enumeration guarantee on /api/v1/resolve-slug/:handle/:slug.
    const rApiOld = await req(
      `/api/v1/resolve-slug/${handleA}/${oldSlug}`,
      ON,
      charlie.cookie,
    );
    expect(rApiOld.status).toBe(404);
    expect(await rApiOld.text()).toBe(cbMissing);
  });

  it("does not leak trashed/deleted slugs and safely re-uniquifies on restore", async () => {
    const title = `Trashable Note ${tag}`;
    const slug = slugify(title);
    const first = await createArtifact(alice, title, "public");

    await softDelete(env, alice.user, first.id);
    expect((await req(`/@${handleA}/${slug}`, ON, alice.cookie)).status).toBe(
      404,
    );
    expect((await req(`/@${handleA}/${slug}`, ON)).status).toBe(404);

    // Claim the same slug while the first is in Trash.
    const second = await createArtifact(alice, title, "public");
    const rSecond = await req(`/api/v1/resolve-slug/${handleA}/${slug}`, ON);
    expect(rSecond.status).toBe(200);
    expect(((await rSecond.json()) as { id: string }).id).toBe(second.id);

    // Restoring the first succeeds without UNIQUE collision and gets slug-2.
    await undelete(env, alice.user, first.id);
    const rFirst = await req(`/api/v1/resolve-slug/${handleA}/${slug}-2`, ON);
    expect(rFirst.status).toBe(200);
    expect(((await rFirst.json()) as { id: string }).id).toBe(first.id);
  });
});
