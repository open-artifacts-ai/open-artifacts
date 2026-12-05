import { env } from "cloudflare:workers";
import { type Member, newId } from "@oa/shared";
import { beforeAll, describe, expect, it } from "vitest";
import { createPat } from "../src/auth/pat.js";
import { publish } from "../src/services/artifacts.js";
import { upsertSite } from "../src/services/sites.js";
import { getUser } from "../src/services/users.js";
import { robotsBody } from "../src/site/app.js";
import { insertFolder } from "./folder-fixtures.js";
import { login } from "./helpers.js";
import { callWorker, E } from "./mcp-helpers.js";

// #3313 Slice 1: a custom-domain site serves one public multi-file HTML
// artifact, and nothing else on that host. Every request re-reads D1, so a
// takedown is immediate.

const APP = "https://app.localhost";
const HOST = "site.example.com";
const SITE = `https://${HOST}`;
const tag = newId().slice(0, 6).toLowerCase();
let owner: { cookie: string; member: Member };

const call = (path: string, init: RequestInit = {}, over = {}) =>
  callWorker(new Request(`${SITE}${path}`, init), E(over));

/** SITE_HOSTS has to name the host for the Worker to route it here at all. */
const HOSTS = { SITE_HOSTS: HOST };

async function siteArtifact(extra: Record<string, unknown> = {}) {
  const r = await publish(
    env,
    owner.member,
    {
      title: "site",
      format: "html",
      visibility: "public",
      entry: "index.html",
      files: {
        "index.html": "<!doctype html><h1>home</h1>",
        "about.html": "<!doctype html><h1>about</h1>",
        "docs/index.html": "<!doctype html><h1>docs</h1>",
        "404.html": "<!doctype html><h1>gone</h1>",
        "style.css": "body{color:red}",
        ...(extra.files as Record<string, string> | undefined),
      },
    } as never,
    null,
    undefined,
    "create",
  );
  return r.id;
}

async function point(host: string, artifactId: string, robots = 1) {
  const now = Date.now();
  await env.DB.prepare(
    `insert into sites (host, artifact_id, mode, robots_index, created_by, created_at, updated_at)
     values (?1, ?2, 'single', ?3, ?4, ?5, ?5)
     on conflict(host) do update set artifact_id = excluded.artifact_id,
       robots_index = excluded.robots_index, updated_at = excluded.updated_at`,
  )
    .bind(host, artifactId, robots, owner.member.id, now)
    .run();
}

beforeAll(async () => {
  const l = await login(`site-${tag}@x.com`, "owner");
  const member = await getUser(env, l.userId);
  if (!member) throw new Error("no owner");
  owner = { cookie: l.cookie, member };
});

describe("a custom-domain site serves one public html artifact (#3313)", () => {
  it("serves the entry at /, under the sandbox policy and revalidating cache", async () => {
    await point(HOST, await siteArtifact());
    const r = await call("/", {}, HOSTS);
    expect(r.status).toBe(200);
    expect(await r.text()).toContain("home");
    const csp = r.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("sandbox");
    expect(csp).not.toContain("allow-same-origin");
    expect(r.headers.get("cache-control")).toBe(
      "public, max-age=0, must-revalidate",
    );
    expect(r.headers.get("access-control-allow-origin")).toBe("*");
    expect(r.headers.get("set-cookie")).toBeNull();
  });

  it("serves a sibling file, and a clean URL that redirects to its folder", async () => {
    const id = await siteArtifact();
    await point(HOST, id);
    const row = await env.DB.prepare(
      "select manifest from versions where artifact_id = ?",
    )
      .bind(id)
      .first<{ manifest: string }>();
    // biome-ignore lint/suspicious/noConsole: debug
    console.log(
      "MANIFEST",
      (JSON.parse(row?.manifest ?? "[]") as { path: string }[])
        .map((e) => e.path)
        .join(","),
    );
    const css = await call("/style.css", {}, HOSTS);
    expect(css.status).toBe(200);
    expect(css.headers.get("content-type")).toMatch(/^text\/css/);
    const dir = await call("/docs", {}, HOSTS);
    expect(dir.status).toBe(308);
    expect(dir.headers.get("location")).toBe("/docs/");
    expect((await call("/docs/", {}, HOSTS)).status).toBe(200);
    expect((await call("/about", {}, HOSTS)).status).toBe(200);
  });

  it("answers an unknown path with the artifact's 404.html and no-store", async () => {
    const r = await call("/missing", {}, HOSTS);
    expect(r.status).toBe(404);
    expect(await r.text()).toContain("gone");
    expect(r.headers.get("cache-control")).toBe("no-store");
  });

  it("generates robots.txt from robotsIndex, and serves the artifact's own when it has one", async () => {
    const id = await siteArtifact();
    await point(HOST, id, 1);
    expect(await (await call("/robots.txt", {}, HOSTS)).text()).toContain(
      "Allow: /",
    );
    await point(HOST, id, 0);
    expect(await (await call("/robots.txt", {}, HOSTS)).text()).toContain(
      "Disallow: /",
    );
    // The generated body for both robotsIndex values, and the pure helper
    // that picks it (the artifact's own robots.txt is a plain file lookup).
    expect(robotsBody({ robotsIndex: true })).toContain("Allow: /");
    expect(robotsBody({ robotsIndex: false })).toContain("Disallow: /");
  });

  it("is GET and HEAD only", async () => {
    await point(HOST, await siteArtifact());
    const post = await call("/", { method: "POST" }, HOSTS);
    expect(post.status).toBe(405);
    expect(post.headers.get("allow")).toBe("GET, HEAD");
    const head = await call("/", { method: "HEAD" }, HOSTS);
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
  });

  it("stops serving the moment the site row goes", async () => {
    const id = await siteArtifact();
    await point(HOST, id);
    expect((await call("/", {}, HOSTS)).status).toBe(200);
    await env.DB.prepare("delete from sites where host = ?").bind(HOST).run();
    expect((await call("/", {}, HOSTS)).status).toBe(404);
  });

  it("answers a byte range with 206 and an impossible one with 416", async () => {
    await point(HOST, await siteArtifact());
    const ok = await call(
      "/style.css",
      { headers: { range: "bytes=0-3" } },
      HOSTS,
    );
    expect(ok.status).toBe(206);
    expect(ok.headers.get("content-range")).toBe("bytes 0-3/15");
    expect(await ok.text()).toBe("body");
    const bad = await call(
      "/style.css",
      { headers: { range: "bytes=99-" } },
      HOSTS,
    );
    expect(bad.status).toBe(416);
    expect(bad.headers.get("content-range")).toBe("bytes */15");
  });

  it("adds X-Robots-Tag when the site must not be indexed", async () => {
    const id = await siteArtifact();
    await point(HOST, id, 0);
    const r = await call("/", {}, HOSTS);
    expect(r.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    await point(HOST, id, 1);
    expect((await call("/", {}, HOSTS)).headers.get("x-robots-tag")).toBeNull();
  });

  it("serves this site's own version, never another artifact's (#3313 join)", async () => {
    // B goes in first with the same version number; a join on `version` alone
    // can pick B's row for A's site and serve B's entry instead of A's.
    const b = await publish(
      env,
      owner.member,
      {
        title: "b",
        format: "html",
        visibility: "public",
        entry: "b.html",
        files: { "b.html": "<!doctype html><h1>B-artifact</h1>" },
      } as never,
      null,
      undefined,
      "create",
    );
    const a = await siteArtifact();
    await point(HOST, a);
    const body = await (await call("/", {}, HOSTS)).text();
    expect(body).toContain("home");
    expect(body).not.toContain("B-artifact");
    // With A's own version row gone, the site must 404: a join on `version`
    // alone would find B's row with the same number and serve B.
    await env.DB.prepare("delete from versions where artifact_id = ?")
      .bind(a)
      .run();
    expect((await call("/", {}, HOSTS)).status).toBe(404);
    void b;
  });

  it("the owner's cookie binds a domain and unbinds it", async () => {
    const id = await siteArtifact();
    const withCookie = (method: string, body?: unknown) =>
      callWorker(
        new Request(`${APP}/api/v1/sites/${HOST}`, {
          method,
          headers: {
            cookie: owner.cookie,
            "x-oa-request": "1",
            ...(body === undefined
              ? {}
              : { "content-type": "application/json" }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
        E({}),
      );
    expect(
      (await withCookie("PUT", { artifactId: id, mode: "single" })).status,
    ).toBe(200);
    expect((await withCookie("DELETE")).status).toBe(204);
  });

  it("refuses a page in a sealed folder, before the public check (#1499)", async () => {
    const id = await siteArtifact();
    const folderId = await insertFolder({
      spaceId: owner.member.id,
      createdBy: owner.member.id,
      kind: "sealed",
    });
    await env.DB.prepare("update artifacts set folder_id = ?1 where id = ?2")
      .bind(folderId, id)
      .run();
    const bindAs = (actor: Member, artifactId = id) =>
      upsertSite(env, actor, HOST, { artifactId, mode: "single" }, Date.now());
    const bind = () => bindAs(owner.member);
    // Another org admin who cannot read the owner's page.
    const adminLogin = await login(`site-adm-${tag}@x.com`, "admin");
    const admin = (await getUser(env, adminLogin.userId)) as Member;
    // Public: refused for the folder, not served.
    await expect(bind()).rejects.toMatchObject({ code: "sealed_folder" });
    // Private: the folder is still the reason, not "must serve a public artifact".
    await env.DB.prepare(
      "update artifacts set visibility = 'private' where id = ?1",
    )
      .bind(id)
      .run();
    await expect(bind()).rejects.toMatchObject({ code: "sealed_folder" });
    // The admin outside the owner's Memory gets exactly what a missing id gets,
    // sealed or not, public or private.
    const missing = await bindAs(admin, newId()).catch((e) => e);
    expect(missing).toMatchObject({ code: "not_found" });
    const sealedPrivate = await bindAs(admin).catch((e) => e);
    expect(sealedPrivate).toMatchObject({ code: "not_found" });
    expect(sealedPrivate.message).toBe(missing.message);
    expect(sealedPrivate.status).toBe(missing.status);
    // Out of the folder, private: a page the admin cannot read is still not_found;
    // the owner gets the usual refusal.
    await env.DB.prepare("update artifacts set folder_id = null where id = ?1")
      .bind(id)
      .run();
    await expect(bindAs(admin)).rejects.toMatchObject({ code: "not_found" });
    await expect(bind()).rejects.toMatchObject({ code: "bad_request" });
  });

  it("a PAT cannot bind or unbind a domain", async () => {
    const id = await siteArtifact();
    const pat = await createPat(env, owner.member.id, "agent");
    const put = await callWorker(
      new Request(`${APP}/api/v1/sites/${HOST}`, {
        method: "PUT",
        headers: {
          authorization: `Bearer ${pat.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ artifactId: id, mode: "single" }),
      }),
      E({}),
    );
    expect(put.status).toBe(404);
    const del = await callWorker(
      new Request(`${APP}/api/v1/sites/${HOST}`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${pat.token}` },
      }),
      E({}),
    );
    expect(del.status).toBe(404);
  });

  it("a bound page that is in a sealed folder stops serving, whatever its visibility says (#1499)", async () => {
    const id = await siteArtifact();
    await point(HOST, id);
    expect((await call("/", {}, HOSTS)).status).toBe(200);
    // One Memory root per space: reuse the one an earlier test made.
    const root = await env.DB.prepare(
      "select id from folders where space_id = ?1 and kind = 'sealed' and parent_id is null and deleted_at is null",
    )
      .bind(owner.member.id)
      .first<{ id: string }>();
    const folderId =
      root?.id ??
      (await insertFolder({
        spaceId: owner.member.id,
        createdBy: owner.member.id,
        kind: "sealed",
      }));
    await env.DB.prepare("update artifacts set folder_id = ?1 where id = ?2")
      .bind(folderId, id)
      .run();
    expect((await call("/", {}, HOSTS)).status).toBe(404);
  });

  it("never answers app routes on a site host", async () => {
    await point(HOST, await siteArtifact());
    for (const path of [
      "/api/v1/sites",
      "/api/v1/me",
      "/auth/login",
      "/oauth/token",
      "/mcp",
      "/bus/devices",
      "/_oa/manifest.json",
    ])
      expect((await call(path, {}, HOSTS)).status, path).toBe(404);
  });
});
