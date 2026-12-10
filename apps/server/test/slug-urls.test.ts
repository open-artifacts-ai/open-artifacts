// #3997 Slice 2: optional human-readable slugged artifact URLs (/@<handle>/<slug>),
// permanent 308 rename redirects, and strict private-slug non-enumeration behind
// Quonfig flag `artifacts.slug_urls`.
import { env } from "cloudflare:workers";
import {
  DESIGN_CREATE_PATH,
  DesignCommitSchema,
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
import { callerOf } from "../src/auth/authz.js";
import type { Env } from "../src/env.js";
import {
  makeFolder,
  restoreFolder,
  trashFolder,
} from "../src/page-reads/index.js";
import {
  patch,
  publish,
  softDelete,
  undelete,
} from "../src/services/artifacts.js";
import { copyArtifact } from "../src/services/copy.js";
import { putShare } from "../src/services/shares.js";
import { transferArtifact, transferPersonal } from "../src/services/spaces.js";
import { getUser } from "../src/services/users.js";
import { fakeAssets } from "./assets-stub.js";
import { api, fetchAndWait, login, requestCallerFor } from "./helpers.js";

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
  testEnv: Env = ON,
) =>
  publish(
    testEnv,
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
  it("skips slug assignment when flag is off and returns 404 for /@:handle/:slug and /api/v1/resolve-slug", async () => {
    const offPub = await createArtifact(
      alice,
      `No Slug When Off ${tag}`,
      "public",
      OFF,
    );
    const offRow = await env.DB.prepare(
      "select slug from artifacts where id = ?",
    )
      .bind(offPub.id)
      .first<{ slug: string | null }>();
    expect(offRow?.slug).toBeNull();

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
    await patch(ON, alice.user, doc.id, { title: newTitle });

    const rOld = await req(`/@${handleA}/${oldSlug}?tab=comments`, ON);
    expect(rOld.status).toBe(308);
    expect(rOld.headers.get("location")).toBe(
      `/@${handleA}/${newSlug}?tab=comments`,
    );
    expect(rOld.headers.get("cache-control")).toBe("no-store");

    const rNew = await req(`/@${handleA}/${newSlug}`, ON);
    expect(rNew.status).toBe(200);

    // Rename back to original title: must not create a redirect loop!
    await patch(ON, alice.user, doc.id, { title: oldTitle });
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
      ON,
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
    await patch(ON, alice.user, priv.id, { title: newSecret });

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
    await undelete(ON, alice.user, first.id);
    const rFirst = await req(`/api/v1/resolve-slug/${handleA}/${slug}-2`, ON);
    expect(rFirst.status).toBe(200);
    expect(((await rFirst.json()) as { id: string }).id).toBe(first.id);
  });
});

describe("regression tests: 64-char slugs, restoreFolder, transferPersonal/transferArtifact, copyArtifact", () => {
  it("uniquifies 3+ artifacts with identical 64-char titles and handles restore collision cleanly", async () => {
    const longTitle = `${tag}-${"a".repeat(70)}`;
    const base = slugify(longTitle);
    expect(base.length).toBe(64);
    const first = await createArtifact(alice, longTitle, "public");
    const second = await createArtifact(alice, longTitle, "public");
    const third = await createArtifact(alice, longTitle, "public");

    const s1 = base;
    const s2 = withSlugSuffix(base, "2");
    const s3 = withSlugSuffix(base, "3");
    expect(s2.length).toBe(64);
    expect(s3.length).toBe(64);

    const [r1, r2, r3] = await Promise.all([
      req(`/api/v1/resolve-slug/${handleA}/${s1}`, ON),
      req(`/api/v1/resolve-slug/${handleA}/${s2}`, ON),
      req(`/api/v1/resolve-slug/${handleA}/${s3}`, ON),
    ]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(r3.status).toBe(200);
    expect(((await r1.json()) as { id: string }).id).toBe(first.id);
    expect(((await r2.json()) as { id: string }).id).toBe(second.id);
    expect(((await r3.json()) as { id: string }).id).toBe(third.id);

    // Trash `first`, create a 4th with the same 64-char title (claims `base`),
    // then restore `first` -> succeeds with `-4` without UNIQUE failure.
    await softDelete(env, alice.user, first.id);
    const fourth = await createArtifact(alice, longTitle, "public");
    const rFourth = await req(`/api/v1/resolve-slug/${handleA}/${s1}`, ON);
    expect(rFourth.status).toBe(200);
    expect(((await rFourth.json()) as { id: string }).id).toBe(fourth.id);

    await undelete(ON, alice.user, first.id);
    const s4 = withSlugSuffix(base, "4");
    const rRestored = await req(`/api/v1/resolve-slug/${handleA}/${s4}`, ON);
    expect(rRestored.status).toBe(200);
    expect(((await rRestored.json()) as { id: string }).id).toBe(first.id);
  });

  it("expired undelete mutates neither artifacts.slug nor artifact_slug_redirects", async () => {
    const title = `Expired Restore ${tag}`;
    const slug = slugify(title);
    const doc = await createArtifact(alice, title, "public");
    await softDelete(env, alice.user, doc.id);
    // Backdate deleted_at beyond the 30-day soft-delete window.
    await env.DB.prepare("update artifacts set deleted_at = ? where id = ?")
      .bind(Date.now() - 40 * 86_400_000, doc.id)
      .run();
    // Claim the same slug with a new live page, and add a redirect row.
    const live = await createArtifact(alice, title, "public");
    await env.DB.prepare(
      `insert or replace into artifact_slug_redirects (owner_id, old_slug, artifact_id, created_at)
       values (?, ?, ?, ?)`,
    )
      .bind(alice.userId, `${slug}-2`, live.id, Date.now())
      .run();

    await expect(undelete(ON, alice.user, doc.id)).rejects.toThrow();

    const row = await env.DB.prepare(
      "select slug, deleted_at from artifacts where id = ?",
    )
      .bind(doc.id)
      .first<{ slug: string | null; deleted_at: number | null }>();
    expect(row?.slug).toBe(slug);
    expect(row?.deleted_at).not.toBeNull();
    const redir = await env.DB.prepare(
      "select artifact_id from artifact_slug_redirects where owner_id = ? and old_slug = ?",
    )
      .bind(alice.userId, `${slug}-2`)
      .first<{ artifact_id: string }>();
    expect(redir?.artifact_id).toBe(live.id);
  });

  it("restoreFolder succeeds when a trashed folder page collides with a live slug", async () => {
    const folder = await makeFolder(env, alice.user, {
      name: `Slug Folder ${tag}`,
    });
    const planTitle = `Folder Plan ${tag}`;
    const planSlug = slugify(planTitle);
    const inFolder = await createArtifact(alice, planTitle, "public");
    await env.DB.prepare("update artifacts set folder_id = ? where id = ?")
      .bind(folder.id, inFolder.id)
      .run();

    await trashFolder(env, alice.user, folder.id);

    // Create a new live artifact with the same title/slug while folder is in Trash.
    const livePlan = await createArtifact(alice, planTitle, "public");
    const rLive = await req(`/api/v1/resolve-slug/${handleA}/${planSlug}`, ON);
    expect(rLive.status).toBe(200);
    expect(((await rLive.json()) as { id: string }).id).toBe(livePlan.id);

    // Restoring the folder must NOT crash with UNIQUE constraint failed.
    const restoredFolder = await restoreFolder(env, alice.user, folder.id);
    expect(restoredFolder.deletedAt).toBeNull();

    const restoredRow = await env.DB.prepare(
      "select deleted_at, slug from artifacts where id = ?",
    )
      .bind(inFolder.id)
      .first<{ deleted_at: number | null; slug: string | null }>();
    expect(restoredRow?.deleted_at).toBeNull();
    expect(restoredRow?.slug).toBeNull();

    // Live plan still owns the slug.
    const rLiveAfter = await req(
      `/api/v1/resolve-slug/${handleA}/${planSlug}`,
      ON,
    );
    expect(rLiveAfter.status).toBe(200);
    expect(((await rLiveAfter.json()) as { id: string }).id).toBe(livePlan.id);
  });

  it("transferPersonal clears colliding slugs and deletes stale redirects; transferArtifact also deletes stale redirects", async () => {
    const adminLogin = await login(`slug-admin-${tag}@x.com`, "owner");
    const departedLogin = await login(`slug-dep-${tag}@x.com`, "member");
    const [adminUser, departedUser] = await Promise.all([
      getUser(env, adminLogin.userId),
      getUser(env, departedLogin.userId),
    ]);
    if (!adminUser || !departedUser) throw new Error("missing users");
    const departed: Actor = { ...departedLogin, user: departedUser };

    // Both departed user and successor (bob) have an artifact with the same title/slug.
    const sharedTitle = `Handoff Notes ${tag}`;
    const renamedTitle = `Handoff Notes Renamed ${tag}`;
    const bobDoc = await createArtifact(bob, renamedTitle, "public");
    const depDoc = await createArtifact(departed, sharedTitle, "public");
    // Rename departed's doc so it has a redirect row (sharedTitle -> depDoc)
    // AND its live slug collides with bobDoc's slug!
    await patch(ON, departed.user, depDoc.id, { title: renamedTitle });

    const beforeRedir = await env.DB.prepare(
      "select count(*) as n from artifact_slug_redirects where owner_id = ? and artifact_id = ?",
    )
      .bind(departed.userId, depDoc.id)
      .first<{ n: number }>();
    expect(beforeRedir?.n).toBe(1);

    // Mark departed user suspended so transferPersonal is allowed.
    await env.DB.prepare("update users set status = 'suspended' where id = ?")
      .bind(departed.userId)
      .run();

    const res = await transferPersonal(env, adminUser, departed.userId, {
      to: { kind: "user", userId: bob.userId },
    });
    expect(res.moved).toBeGreaterThanOrEqual(1);

    const movedRow = await env.DB.prepare(
      "select owner_id, slug from artifacts where id = ?",
    )
      .bind(depDoc.id)
      .first<{ owner_id: string; slug: string | null }>();
    expect(movedRow?.owner_id).toBe(bob.userId);
    expect(movedRow?.slug).toBeNull();

    // Bob's original doc still holds the colliding slug.
    const bobRow = await env.DB.prepare(
      "select slug from artifacts where id = ?",
    )
      .bind(bobDoc.id)
      .first<{ slug: string | null }>();
    expect(bobRow?.slug).toBe(slugify(renamedTitle));

    // Stale redirect for departed's transferred artifact was deleted.
    const afterRedir = await env.DB.prepare(
      "select count(*) as n from artifact_slug_redirects where owner_id = ? and artifact_id = ?",
    )
      .bind(departed.userId, depDoc.id)
      .first<{ n: number }>();
    expect(afterRedir?.n).toBe(0);

    // Also verify transferArtifact deletes stale redirects for the transferred artifact.
    const xferOld = `Xfer Old ${tag}`;
    const xferNew = `Xfer New ${tag}`;
    const xferDoc = await createArtifact(alice, xferOld, "public");
    await patch(ON, alice.user, xferDoc.id, { title: xferNew });
    await transferArtifact(env, alice.user, xferDoc.id, bob.userId);

    const xferRedir = await env.DB.prepare(
      "select count(*) as n from artifact_slug_redirects where owner_id = ? and artifact_id = ?",
    )
      .bind(alice.userId, xferDoc.id)
      .first<{ n: number }>();
    expect(xferRedir?.n).toBe(0);
  });

  it("copyArtifact assigns a unique slug to the duplicated artifact", async () => {
    const title = `Template Doc ${tag}`;
    const orig = await createArtifact(alice, title, "public");
    const copy = await copyArtifact(
      ON,
      requestCallerFor(callerOf(alice.user)),
      orig.id,
      { title },
      null,
    );

    const origSlug = slugify(title);
    const rCopy = await req(
      `/api/v1/resolve-slug/${handleA}/${origSlug}-2`,
      ON,
      alice.cookie,
    );
    expect(rCopy.status).toBe(200);
    expect(((await rCopy.json()) as { id: string }).id).toBe(copy.id);
  });

  it("assigns independent slugs through native Design creation and copy", async () => {
    const enabled = {
      ...ON,
      FLAG_OVERRIDES: "artifacts.slug_urls=true,design.enabled=true",
    };
    const title = `Native Card ${tag}`;
    const created = await api(
      app,
      DESIGN_CREATE_PATH,
      alice.cookie,
      { method: "POST", body: { title, requestId: crypto.randomUUID() } },
      enabled,
    );
    expect(created.status).toBe(201);
    const { id } = DesignCommitSchema.parse(await created.json());
    const copied = await api(
      app,
      R.copyArtifact(id),
      alice.cookie,
      { method: "POST", body: { title } },
      enabled,
    );
    expect(copied.status).toBe(201);
    const copy = (await copied.json()) as { id: string; format: string };
    expect(copy.format).toBe("design");
    for (const [artifactId, slug] of [
      [id, slugify(title)],
      [copy.id, `${slugify(title)}-2`],
    ]) {
      expect(
        await env.DB.prepare(
          "select native_design, slug from artifacts where id = ?",
        )
          .bind(artifactId)
          .first(),
      ).toEqual({ native_design: 1, slug });
      const resolved = await req(
        `/api/v1/resolve-slug/${handleA}/${slug}`,
        enabled,
        alice.cookie,
      );
      expect(resolved.status).toBe(200);
      expect(((await resolved.json()) as { id: string }).id).toBe(artifactId);
    }
  });
});
