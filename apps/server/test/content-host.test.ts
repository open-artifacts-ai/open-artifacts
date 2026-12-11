import { env } from "cloudflare:workers";
import {
  ContentUrlSchema,
  DESIGN_CREATE_PATH,
  DESIGN_PREVIEW,
  DESIGN_SOURCE,
  DesignCommitSchema,
  type Member,
  newId,
  R,
} from "@oa/shared";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { sessionCookieName, signSession } from "../src/auth/session.js";
import {
  CAPTURE_HEADER,
  contentViewer,
  publicPrefix,
  signCapture,
  signContent,
  signContentPrefix,
  signDownload,
  verifyContentPrefix,
} from "../src/content/signing.js";
import { appOrigin } from "../src/http/errors.js";
import { patch, publish, softDelete } from "../src/services/artifacts.js";
import { SYSTEM_ACTOR } from "../src/services/members.js";
import { getUser, getUserWithEpoch } from "../src/services/users.js";
import {
  CHUNK_JS,
  contentCall as call,
  DEFAULT_FILES,
  fakeAssets,
  LAZY_JS,
  ORPHAN_JS,
  RENDER_CSS,
  RENDER_JS,
  RUNTIME_JS,
  RUNTIME_TAG,
  WORKER_MJS,
} from "./assets-stub.js";
import { insertFolder, insertShareRow } from "./folder-fixtures.js";
import { api, login } from "./helpers.js";

const app = createApp();
const CONTENT = "http://content.localhost";
const tag = newId().slice(0, 6).toLowerCase();
let owner: { cookie: string; member: Member };
let other: { cookie: string; member: Member };

async function mk(prefix: string) {
  const l = await login(`${prefix}-${tag}@x.com`, "member");
  const m = await getUser(env, l.userId);
  if (!m) throw new Error("no user");
  return { cookie: l.cookie, member: m };
}

const pubSite = async (extra: Record<string, unknown> = {}) =>
  (
    await publish(
      env,
      owner.member,
      {
        title: "site",
        format: "html",
        entry: "index.html",
        files: {
          "index.html":
            '<!doctype html><html><head><link rel="stylesheet" href="style.css"></head><body>hi</body></html>',
          "style.css": "body{color:red}",
          "sub/a b.txt": "spaced",
        },
        ...extra,
      } as never,
      null,
      undefined,
      "create",
    )
  ).id;

beforeAll(async () => {
  owner = await mk("ch-owner");
  other = await mk("ch-other");
});

describe("signing", () => {
  it("signs {exp}.{sig} and verifies only for the same id, v and window", async () => {
    const now = 1_800_000_000_000;
    const p = await signContentPrefix(env, "A".repeat(16), 1, now);
    const m = /^\/c\/(\d+)\.([A-Za-z0-9_-]+)\/A{16}\/v1\/$/.exec(p);
    expect(m).not.toBeNull();
    const token = p.split("/")[2] ?? "";
    expect(Number(m?.[1])).toBe(now / 1000 + 600);
    expect(await verifyContentPrefix(env, token, "A".repeat(16), 1, now)).toBe(
      true,
    );
    expect(await verifyContentPrefix(env, token, "A".repeat(16), 2, now)).toBe(
      false,
    );
    expect(await verifyContentPrefix(env, token, "B".repeat(16), 1, now)).toBe(
      false,
    );
    expect(
      await verifyContentPrefix(env, token, "A".repeat(16), 1, now + 601_000),
    ).toBe(false);
    for (const bad of ["", "x", `${m?.[1]}.`, `.${m?.[2]}`, `${token}=`])
      expect(await verifyContentPrefix(env, bad, "A".repeat(16), 1, now)).toBe(
        false,
      );
    expect(publicPrefix("abc", 3)).toBe("/p/abc/v3/");
  });

  it("rejects far-future exp even with a valid signature", async () => {
    const now = 1_800_000_000_000;
    const later = await signContentPrefix(env, "A".repeat(16), 1, now + 3600e3);
    const token = later.split("/")[2] ?? "";
    expect(await verifyContentPrefix(env, token, "A".repeat(16), 1, now)).toBe(
      false,
    );
  });
});

describe("content url route", () => {
  it("names the version it serves: current by default, ?v= when given", async () => {
    const id = await pubSite();
    await publish(
      env,
      owner.member,
      { id, format: "html", content: "<p>v2</p>" } as never,
      null,
      undefined,
      "version",
    );
    const at = async (v?: number) =>
      ContentUrlSchema.parse(
        await (await api(app, R.contentUrl(id, v), owner.cookie)).json(),
      );
    const cur = await at();
    expect(cur.version).toBe(2);
    expect(cur.url).toContain(`/${id}/v2/`);
    const v1 = await at(1);
    expect(v1.version).toBe(1);
    expect(v1.url).toContain(`/${id}/v1/`);
    const pub = await pubSite({ visibility: "public" });
    const p = ContentUrlSchema.parse(
      await (await api(app, R.contentUrl(pub), null)).json(),
    );
    expect(p).toMatchObject({ expiresAt: null, version: 1 });
  });

  it("returns a signed __view URL for viewers, 404 for others and bad v", async () => {
    const id = await pubSite();
    const r = await api(app, R.contentUrl(id), owner.cookie);
    expect(r.status).toBe(200);
    const cu = ContentUrlSchema.parse(await r.json());
    expect(cu.url).toMatch(
      new RegExp(`^${CONTENT}/c/\\d+\\.[A-Za-z0-9_.-]+/${id}/v1/__view$`),
    );
    expect(cu.expiresAt).not.toBeNull();
    const exp = Date.parse(cu.expiresAt ?? "");
    expect(exp - Date.now()).toBeGreaterThan(590_000);
    expect(exp - Date.now()).toBeLessThanOrEqual(600_000);
    expect((await api(app, R.contentUrl(id), other.cookie)).status).toBe(404);
    expect((await api(app, R.contentUrl(id), null)).status).toBe(404);
    expect((await api(app, R.contentUrl(id, 1), owner.cookie)).status).toBe(
      200,
    );
    expect((await api(app, R.contentUrl(id, 2), owner.cookie)).status).toBe(
      404,
    );
    expect(
      (await api(app, `${R.contentUrl(id)}?v=abc`, owner.cookie)).status,
    ).toBe(404);
  });

  it("public artifacts get an unsigned /p/ URL with expiresAt null", async () => {
    const id = await pubSite({ visibility: "public" });
    const r = await api(app, R.contentUrl(id), null);
    expect(r.status).toBe(200);
    expect(ContentUrlSchema.parse(await r.json())).toEqual({
      url: `${CONTENT}/p/${id}/v1/__view`,
      expiresAt: null,
      version: 1,
    });
  });
});

describe("content host serving", () => {
  it("serves the entry and siblings under a valid signed prefix", async () => {
    const id = await pubSite();
    const prefix = await signContentPrefix(env, id, 1);
    const v = await call(`${prefix}__view`);
    expect(v.status).toBe(200);
    expect(v.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(v.headers.get("cache-control")).toBe("private, no-cache");
    expect(await v.text()).toContain('href="style.css"');
    const css = await call(`${prefix}style.css`);
    expect(css.status).toBe(200);
    expect(css.headers.get("content-type")).toMatch(/^text\/css/);
    expect(css.headers.get("content-type")).toContain("charset=utf-8");
    expect(css.headers.get("x-content-type-options")).toBe("nosniff");
    expect(css.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect(css.headers.get("cross-origin-resource-policy")).toBe(
      "cross-origin",
    );
    expect(await css.text()).toBe("body{color:red}");
    // Every text/html response gets the runtime, not only __view.
    const raw = await call(`${prefix}index.html`);
    expect(await raw.text()).toContain(RUNTIME_TAG);
    // Percent-encoded path is decoded once.
    const sp = await call(`${prefix}sub/a%20b.txt`);
    expect(sp.status).toBe(200);
    expect(await sp.text()).toBe("spaced");
  });

  it("404s for missing, invalid or traversal paths and directory listings", async () => {
    const id = await pubSite();
    const prefix = await signContentPrefix(env, id, 1);
    for (const p of [
      "missing.css",
      "",
      "sub/",
      "sub",
      "%2e%2e/style.css",
      "sub%2f..%2fstyle.css",
      "%ZZ",
      "style.css%00",
      "STYLE.CSS",
      "a%2520b.txt",
    ]) {
      const r = await call(`${prefix}${p}`);
      expect(r.status, p).toBe(404);
    }
    expect((await call(prefix.slice(0, -1))).status).toBe(404);
    // %2e%2e segments are resolved by the URL parser; they can't climb out of
    // the prefix's id/version (that would drop the /v{n}/ segment → 404).
    expect((await call(`${prefix}%2e%2e/%2e%2e/x/v1/style.css`)).status).toBe(
      404,
    );
  });

  it("expired token → 404; v1 token on v2 → 404; tampered → 404", async () => {
    const id = await pubSite();
    await publish(
      env,
      owner.member,
      { id, format: "html", content: "<p>v2</p>" } as never,
      null,
      undefined,
      "version",
    );
    const old = await signContentPrefix(env, id, 1, Date.now() - 601_000);
    expect((await call(`${old}__view`)).status).toBe(404);
    const v1 = await signContentPrefix(env, id, 1);
    expect((await call(`${v1}__view`)).status).toBe(200);
    expect((await call(`${v1.replace("/v1/", "/v2/")}__view`)).status).toBe(
      404,
    );
    const v2 = await signContentPrefix(env, id, 2);
    expect((await call(`${v2}__view`)).status).toBe(200);
    const tampered = v1.replace(/\/c\/(\d+)\./, (_, e) => `/c/${+e + 1}.`);
    expect((await call(`${tampered}__view`)).status).toBe(404);
    // Version that doesn't exist, even with a valid signature.
    const v9 = await signContentPrefix(env, id, 9);
    expect((await call(`${v9}__view`)).status).toBe(404);
  });

  it("an expired but correctly signed token in a frame gets the expiry page (#2686)", async () => {
    const id = await pubSite();
    const old = await signContentPrefix(env, id, 1, Date.now() - 601_000);
    const r = await call(`${old}__view`, {
      headers: { "sec-fetch-dest": "iframe", "sec-fetch-mode": "navigate" },
    });
    expect(r.status).toBe(410);
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect(r.headers.get("content-type")).toContain("text/html");
    expect(r.headers.get("content-security-policy")).toContain(
      "frame-ancestors",
    );
    expect(r.headers.get("x-content-type-options")).toBe("nosniff");
    const body = await r.text();
    expect(body).toContain(
      "This view has expired. Reload the page to see it again.",
    );
    expect(body).not.toContain("hi</body>");
    // #2959: one inline script, ours, which tells the shell to load a fresh URL
    // (a restored tab needn't give the shell a load it can recognise).
    expect(body.match(/<script/g)).toHaveLength(1);
    expect(body).toContain('parent.postMessage({"oa":1,"type":"expired"},"*")');
  });

  it("expired tokens keep the plain 404 outside a frame, when forged or when a download", async () => {
    const id = await pubSite();
    const old = await signContentPrefix(env, id, 1, Date.now() - 601_000);
    const hdr = (d: string) => ({ headers: { "sec-fetch-dest": d } });
    expect((await call(`${old}__view`)).status).toBe(404);
    expect((await call(`${old}__view`, hdr("document"))).status).toBe(404);
    expect((await call(`${old}style.css`, hdr("style"))).status).toBe(404);
    expect((await call(`${old}style.css?dl=1`, hdr("iframe"))).status).toBe(
      404,
    );
    // Wrong signature (tampered expiry), wrong version, wrong artifact.
    const forged = old.replace(/\/c\/(\d+)\./, (_, e) => `/c/${+e - 1}.`);
    expect((await call(`${forged}__view`, hdr("iframe"))).status).toBe(404);
    expect(
      (await call(`${old.replace("/v1/", "/v2/")}__view`, hdr("iframe")))
        .status,
    ).toBe(404);
    // A malformed token is not an expired one.
    expect(
      (await call(`/c/1.AAAA/${id}/v1/__view`, hdr("iframe"))).status,
    ).toBe(404);
  });

  it("deleted artifacts 404 even with a valid token", async () => {
    const id = await pubSite();
    const prefix = await signContentPrefix(env, id, 1);
    expect((await call(`${prefix}__view`)).status).toBe(200);
    await softDelete(env, owner.member, id);
    expect((await call(`${prefix}__view`)).status).toBe(404);
  });

  it("a sealed page is never served unsigned, even with a stray public visibility (#1499)", async () => {
    const id = await pubSite({ visibility: "public" });
    const p = `${publicPrefix(id, 1)}__view`;
    expect((await call(p)).status).toBe(200);
    // Inconsistent data: no writer makes a sealed page public.
    const folder = await insertFolder({
      spaceId: owner.member.id,
      createdBy: owner.member.id,
      kind: "sealed",
    });
    await env.DB.prepare("update artifacts set folder_id = ?1 where id = ?2")
      .bind(folder, id)
      .run();
    expect((await call(p)).status).toBe(404);
    expect((await call(`${publicPrefix(id, 1)}style.css`)).status).toBe(404);
    // The owner's content URL is signed and expiring, never the public prefix.
    const r = ContentUrlSchema.parse(
      await (await api(app, R.contentUrl(id), owner.cookie)).json(),
    );
    expect(r.expiresAt).not.toBeNull();
    expect(r.url).not.toContain("/p/");
  });

  it("/p/ works only while public and not deleted", async () => {
    const id = await pubSite();
    const p = `${publicPrefix(id, 1)}__view`;
    expect((await call(p)).status).toBe(404);
    await patch(env, owner.member, id, { visibility: "public" });
    const ok = await call(p);
    expect(ok.status).toBe(200);
    expect(ok.headers.get("cache-control")).toBe(
      "public, max-age=0, must-revalidate",
    );
    expect((await call(`${publicPrefix(id, 1)}style.css`)).status).toBe(200);
    await patch(env, owner.member, id, { visibility: "team" });
    expect((await call(p)).status).toBe(404);
    await patch(env, owner.member, id, { visibility: "public" });
    expect((await call(p)).status).toBe(200);
    await softDelete(env, owner.member, id);
    expect((await call(p)).status).toBe(404);
  });

  it("supports single byte ranges", async () => {
    const id = await pubSite();
    const prefix = await signContentPrefix(env, id, 1);
    const r = await call(`${prefix}style.css`, {
      headers: { range: "bytes=0-3" },
    });
    expect(r.status).toBe(206);
    expect(r.headers.get("content-range")).toBe("bytes 0-3/15");
    expect(await r.text()).toBe("body");
    const s = await call(`${prefix}style.css`, {
      headers: { range: "bytes=-4" },
    });
    expect(s.status).toBe(206);
    expect(s.headers.get("content-range")).toBe("bytes 11-14/15");
    expect(await s.text()).toBe("red}");
    const o = await call(`${prefix}style.css`, {
      headers: { range: "bytes=10-" },
    });
    expect(o.status).toBe(206);
    expect(o.headers.get("content-range")).toBe("bytes 10-14/15");
    const bad = await call(`${prefix}style.css`, {
      headers: { range: "bytes=100-200" },
    });
    expect(bad.status).toBe(416);
    expect(bad.headers.get("content-range")).toBe("bytes */15");
    const multi = await call(`${prefix}style.css`, {
      headers: { range: "bytes=0-1,3-4" },
    });
    expect(multi.status).toBe(200);
    expect(await multi.text()).toBe("body{color:red}");
  });

  it("serves /_oa/* from ASSETS, immutable; nothing else from ASSETS", async () => {
    const a = fakeAssets();
    for (const f of [
      RENDER_JS,
      RENDER_CSS,
      RUNTIME_JS,
      CHUNK_JS,
      LAZY_JS,
      WORKER_MJS,
    ]) {
      const r = await call(`/_oa/${f}`, undefined, a.fetcher);
      expect(r.status, f).toBe(200);
      if (/\.m?js$/.test(f))
        expect(r.headers.get("content-type"), f).toBe(
          "text/javascript; charset=utf-8",
        );
      expect(r.headers.get("cache-control")).toBe(
        "public, max-age=31536000, immutable",
      );
      expect(r.headers.get("content-security-policy")).toContain("sandbox");
    }
    expect(
      (await call(`/_oa/${RENDER_JS}`, undefined, a.fetcher)).headers.get(
        "content-type",
      ),
    ).toMatch(/^text\/javascript/);
    expect(
      (await call(`/_oa/${RENDER_CSS}`, undefined, a.fetcher)).headers.get(
        "content-type",
      ),
    ).toMatch(/^text\/css/);
    // Missing files (ASSETS SPA-falls back to index.html) and manifests → 404.
    for (const p of [
      "/_oa/nope.js",
      `/_oa/${ORPHAN_JS}`,
      "/_oa/",
      "/_oa/manifest.json",
      "/_oa/runtime.manifest.json",
      "/_oa/../index.html",
      "/_oa/%2e%2e/index.html",
    ]) {
      const r = await call(p, undefined, a.fetcher);
      expect(r.status, p).toBe(404);
      expect(r.headers.get("cache-control"), p).toBe("no-store");
    }
    a.calls.length = 0;
    for (const p of ["/", "/index.html", "/assets/x.js", "/robots.txt"])
      await call(p, undefined, a.fetcher);
    expect(a.calls).toEqual([]);
  });

  it("html entry in a subdirectory: __view 302s to the encoded entry path", async () => {
    const id = await pubSite({
      entry: "my site/index.html",
      files: {
        "my site/index.html":
          '<html><head><link rel="stylesheet" href="style.css"></head></html>',
        "my site/style.css": "p{}",
      },
    });
    const prefix = await signContentPrefix(env, id, 1);
    const r = await call(`${prefix}__view`);
    expect(r.status).toBe(302);
    expect(r.headers.get("location")).toBe("my%20site/index.html");
    expect(r.headers.get("cache-control")).toBe("private, no-cache");
    const target = new URL(
      r.headers.get("location") ?? "",
      `http://content.localhost${prefix}__view`,
    );
    const page = await call(target.pathname);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain(RUNTIME_TAG);
    const css = new URL("style.css", target);
    expect((await call(css.pathname)).status).toBe(200);
    // Public: same redirect, public cache headers.
    await patch(env, owner.member, id, { visibility: "public" });
    const p = await call(`${publicPrefix(id, 1)}__view`);
    expect(p.status).toBe(302);
    expect(p.headers.get("cache-control")).toBe(
      "public, max-age=0, must-revalidate",
    );
  });

  it.each([true, false])(
    "legacy NULL versions keep cached format when warm and fall back when cold (warm cache: %s)",
    async (warm) => {
      const id = await pubSite({
        entry: "nested/index.html",
        files: { "nested/index.html": "<h1>Old HTML</h1>" },
      });
      await env.DB.prepare(
        "update versions set format = null where artifact_id = ? and version = 1",
      )
        .bind(id)
        .run();
      const path = `${await signContentPrefix(env, id, 1)}__view`;
      if (warm) {
        const html = await call(path);
        expect(html.status).toBe(302);
        expect(html.headers.get("location")).toBe("nested/index.html");
      }
      const updated = await api(app, R.versions(id), owner.cookie, {
        method: "POST",
        body: { format: "markdown", content: "# New Markdown" },
      });
      expect(updated.status, await updated.clone().text()).toBe(201);
      const rendered = await call(path);
      if (warm) {
        expect(rendered.status).toBe(302);
        expect(rendered.headers.get("location")).toBe("nested/index.html");
      } else {
        expect(rendered.status).toBe(200);
        expect(await rendered.text()).toContain(
          'name="oa-format" content="markdown"',
        );
      }
    },
  );

  it("the API and auth routes 404 on the content host", async () => {
    for (const p of ["/api/v1/me", "/auth/login", "/mcp", "/", "/c/", "/p/"])
      expect(
        (await call(p, { headers: { cookie: owner.cookie } })).status,
      ).toBe(404);
  });

  // Red-line port (credentials.test.ts "The content address ignores login
  // cookies, including another install's"): the content host reads no
  // cookies, so a valid app login never unlocks a private /p/ path.
  it("a valid app login cookie does not unlock a private /p/ path", async () => {
    const id = await pubSite({ visibility: "private" });
    const team = await pubSite({ visibility: "team" });
    // The owner's cookie, one under the other cookie name, and one signed
    // by another install's SESSION_SECRET for the same user.
    const value = owner.cookie.slice(owner.cookie.indexOf("=") + 1);
    const otherName =
      sessionCookieName(env) === "oa_session"
        ? "__Host-oa_session"
        : "oa_session";
    const foreign = `${sessionCookieName(env)}=${await signSession(
      { ...env, SESSION_SECRET: "f".repeat(43) },
      owner.member.id,
      Date.now(),
      { provider: "access", epoch: 0 },
    )}`;
    for (const a of [id, team]) {
      // Control: the owner reads it on the app host.
      expect((await api(app, R.artifact(a), owner.cookie)).status).toBe(200);
      const p = `${publicPrefix(a, 1)}__view`;
      const none = await call(p);
      expect(none.status).toBe(404);
      const body = await none.text();
      for (const cookie of [
        owner.cookie,
        `${otherName}=${value}`,
        foreign,
        `${owner.cookie}; ${foreign}`,
      ]) {
        const r = await call(p, { headers: { cookie } });
        expect(r.status, cookie).toBe(404);
        expect(await r.text()).toBe(body);
        expect(r.headers.get("set-cookie")).toBeNull();
      }
    }
  });

  it("never sets cookies on any route", async () => {
    const id = await pubSite({ visibility: "public" });
    const prefix = await signContentPrefix(env, id, 1);
    for (const p of [
      `${prefix}__view`,
      `${prefix}style.css`,
      `${publicPrefix(id, 1)}__view`,
      `/_oa/${RUNTIME_JS}`,
      "/robots.txt",
      "/api/v1/me",
      "/auth/callback",
      "/nope",
    ]) {
      const r = await call(p, { headers: { cookie: owner.cookie } });
      expect(r.headers.get("set-cookie"), p).toBeNull();
    }
  });
});

describe("no top-level rendering (#292)", () => {
  const dest = (d: string) => ({
    headers: { "sec-fetch-dest": d, "sec-fetch-mode": "navigate" },
  });
  const APP_URL = appOrigin(env);
  const twoVersions = async () => {
    const id = await pubSite();
    await publish(
      env,
      owner.member,
      { id, format: "html", content: "<p>v2</p>" } as never,
      null,
      undefined,
      "version",
    );
    return id;
  };

  it("a framed load (and in-frame navigation) is served", async () => {
    const id = await pubSite();
    const prefix = await signContentPrefix(env, id, 1);
    for (const p of ["__view", "index.html", "sub/a%20b.txt"]) {
      const r = await call(`${prefix}${p}`, dest("iframe"));
      expect(r.status, p).toBe(200);
      expect(r.headers.get("vary")).toBe(`Sec-Fetch-Dest, ${CAPTURE_HEADER}`);
      expect(r.headers.get("content-security-policy")).toContain(
        `frame-ancestors ${APP_URL}`,
      );
    }
  });

  it("a top-level visit redirects: current → /full, an older version → /v/<n>", async () => {
    const id = await twoVersions();
    for (const p of ["__view", "index.html", "style.css", "nope.txt"]) {
      const latest = await call(
        `${await signContentPrefix(env, id, 2)}${p}`,
        dest("document"),
      );
      expect(latest.status, p).toBe(303);
      expect(latest.headers.get("location")).toBe(`${APP_URL}/a/${id}/full`);
      expect(latest.headers.get("cache-control")).toBe("no-store");
      expect(latest.headers.get("content-disposition")).toBeNull();
      expect(await latest.text()).toBe("");
      const old = await call(
        `${await signContentPrefix(env, id, 1)}${p}`,
        dest("document"),
      );
      expect(old.status, p).toBe(303);
      expect(old.headers.get("location")).toBe(`${APP_URL}/a/${id}/v/1`);
      expect(await old.text()).toBe("");
    }
    // Public /p/ too; a private artifact still 404s (no existence leak).
    expect(
      (await call(`${publicPrefix(id, 2)}__view`, dest("document"))).status,
    ).toBe(404);
    await patch(env, owner.member, id, { visibility: "public" });
    const pub = await call(`${publicPrefix(id, 2)}__view`, dest("document"));
    expect(pub.status).toBe(303);
    expect(pub.headers.get("location")).toBe(`${APP_URL}/a/${id}/full`);
  });

  it("no redirect before the token and the artifact check out", async () => {
    const id = await pubSite();
    const prefix = await signContentPrefix(env, id, 1);
    const tampered = prefix.replace(/\/c\/(\d+)\./, (_, e) => `/c/${+e + 1}.`);
    for (const p of [
      `${tampered}__view`,
      `${prefix.replace(id, "A".repeat(16))}__view`,
      `/c/x/${id}/v1/__view`,
      "/c/1.x/..%2F..%2Fevil.com/v1/__view",
      "/p/%2F%2Fevil.com/v1/__view",
    ]) {
      const r = await call(p, dest("document"));
      expect(r.status, p).toBe(404);
      expect(r.headers.get("location"), p).toBeNull();
    }
  });

  it("sub-resources and fetches load", async () => {
    const id = await pubSite();
    const prefix = await signContentPrefix(env, id, 1);
    for (const d of ["script", "style", "image", "font", "empty", "worker"]) {
      const r = await call(`${prefix}style.css`, {
        headers: { "sec-fetch-dest": d, "sec-fetch-mode": "no-cors" },
      });
      expect(r.status, d).toBe(200);
      expect(await r.text()).toBe("body{color:red}");
    }
  });

  it("no Sec-Fetch headers (agents, curl) → 200", async () => {
    const id = await pubSite();
    const prefix = await signContentPrefix(env, id, 1);
    const r = await call(`${prefix}index.html`);
    expect(r.status).toBe(200);
    expect(await r.text()).toContain("hi");
  });

  it("a signed download (dl=1) is served top level as an attachment", async () => {
    const id = await pubSite();
    const { path } = await signDownload(env, id, 1, "index.html");
    expect(path).toMatch(/\?dl=1$/);
    const r = await call(path, dest("document"));
    expect(r.status).toBe(200);
    expect(r.headers.get("content-disposition")).toBe(
      `attachment; filename="index.html"; filename*=UTF-8''index.html`,
    );
    const body = await r.text();
    // The stored bytes: no runtime injected.
    expect(body).not.toContain(RUNTIME_TAG);
    expect(body).toContain('href="style.css"');
    const sp = await signDownload(env, id, 1, "sub/a b.txt");
    const s = await call(sp.path, dest("document"));
    expect(s.status).toBe(200);
    expect(s.headers.get("content-disposition")).toContain(
      "filename*=UTF-8''a%20b.txt",
    );
    expect(await s.text()).toBe("spaced");
  });

  it("a tampered dl param is rejected", async () => {
    const id = await pubSite({ visibility: "public" });
    const frame = await signContentPrefix(env, id, 1);
    const { path: dl } = await signDownload(env, id, 1, "index.html");
    const tampered = [
      `${frame}index.html?dl=1`, // dl added to a frame token
      dl.replace("?dl=1", "?dl=0"),
      dl.replace("?dl=1", "?dl=true"),
      `${dl}&dl=1`,
      dl.replace("/v1/", "/v2/"),
      `${dl.replace("index.html?dl=1", "__view")}?dl=1`,
      `${publicPrefix(id, 1)}index.html?dl=1`, // unsigned
    ];
    for (const p of tampered) {
      for (const init of [dest("document"), undefined]) {
        const r = await call(p, init);
        expect(r.status, p).toBe(404);
        expect(r.headers.get("content-disposition"), p).toBeNull();
      }
    }
    // dl dropped from a dl token: the signature no longer matches either way.
    const dropped = dl.replace("?dl=1", "");
    expect((await call(dropped)).status).toBe(404);
    expect((await call(dropped, dest("document"))).status).toBe(404);
  });

  it("only a valid capture header renders top level (thumbnails)", async () => {
    const id = await twoVersions();
    const prefix = await signContentPrefix(env, id, 1);
    const top = (h?: string) =>
      call(`${prefix}__view`, {
        headers: {
          "sec-fetch-dest": "document",
          ...(h === undefined ? {} : { [CAPTURE_HEADER]: h }),
        },
      });
    // The URL alone redirects.
    expect((await top()).status).toBe(303);
    const good = await signCapture(env, id, 1);
    const r = await top(good);
    expect(r.status).toBe(200);
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect(r.headers.get("vary")).toContain(CAPTURE_HEADER);
    expect(await r.text()).toContain(RUNTIME_TAG);
    const [exp, sig] = good.split(".") as [string, string];
    const flip = (s: string) => (s[0] === "A" ? "B" : "A") + s.slice(1);
    for (const bad of [
      `${exp}.${flip(sig)}`, // wrong MAC
      `${+exp + 1}.${sig}`, // exp altered
      await signCapture(env, id, 2), // wrong v
      await signCapture(env, "A".repeat(16), 1), // wrong id
      await signCapture(env, id, 1, Date.now() - 120_000), // expired
      await signCapture(env, id, 1, Date.now() + 600_000), // far future
      // A URL token isn't a capture header.
      (prefix.split("/")[2] ?? "") as string,
      "",
    ]) {
      const b = await top(bad);
      expect(b.status, bad).toBe(303);
      expect(await b.text()).toBe("");
    }
  });
});

describe("content host revocation in D1 (P3 T11)", () => {
  /** content_revocation on: content-url binds the viewer into the token. */
  const REV = {
    ...(env as object),
    FEATURES: "content_revocation",
  } as typeof env;
  const revApp = {
    fetch: (r: Request, _e: unknown, c: never) => app.fetch(r, REV, c),
  };
  const mint = async (id: string, cookie: string) => {
    const r = await api(revApp as never, R.contentUrl(id), cookie);
    expect(r.status).toBe(200);
    return new URL(ContentUrlSchema.parse(await r.json()).url).pathname;
  };
  const fresh = async (p: string) => {
    const l = await login(`${p}-${newId().slice(0, 6).toLowerCase()}@x.com`);
    const m = await getUser(env, l.userId);
    if (!m) throw new Error("no user");
    return { cookie: l.cookie, member: m };
  };
  const site = async (m: Member, visibility = "private") =>
    (
      await publish(
        env,
        m,
        {
          title: "rev",
          format: "html",
          entry: "index.html",
          files: { "index.html": "<p>hi</p>", "a.css": "x{}" },
          visibility,
        } as never,
        null,
        undefined,
        "create",
      )
    ).id;

  it("contentViewer fails closed: a user and no epoch throws, flag or not (parity 1)", () => {
    const uid = "Z".repeat(16);
    for (const e of [REV, env]) {
      expect(() => contentViewer(e, uid, null)).toThrow(/needs an epoch/);
      expect(() => contentViewer(e, uid, undefined)).toThrow(/needs an epoch/);
      expect(contentViewer(e, uid, 3)).toEqual({ uid, epoch: 3 });
      // Anonymous: the two-part token.
      expect(contentViewer(e, null, null)).toBeNull();
    }
  });

  it("content-url binds uid and epoch with the flag on and without it (parity 1)", async () => {
    const u = await fresh("rev-shape");
    const id = await site(u.member);
    expect(await mint(id, u.cookie)).toMatch(
      new RegExp(
        `^/c/\\d+\\.${u.member.id}\\.\\d+\\.[A-Za-z0-9_-]{43}/${id}/v1/__view$`,
      ),
    );
    // No content_revocation flag (a self-host default): bound all the same.
    const r = await api(app, R.contentUrl(id), u.cookie);
    expect(ContentUrlSchema.parse(await r.json()).url).toMatch(
      new RegExp(
        `/c/\\d+\\.${u.member.id}\\.\\d+\\.[A-Za-z0-9_-]{43}/${id}/v1/__view$`,
      ),
    );
  });

  it("revoking a page share fences its frame, sibling and download on the next fetch", async () => {
    const id = await site(owner.member);
    await env.DB.prepare(
      "insert into shares (artifact_id, email, role, created_by, created_at) values (?, ?, 'viewer', ?, 1)",
    )
      .bind(id, other.member.email, owner.member.id)
      .run();
    const frame = await mint(id, other.cookie);
    const { path: download } = await signDownload(
      env,
      id,
      1,
      "a.css",
      Date.now(),
      {
        uid: other.member.id,
        epoch: 0,
      },
    );
    const paths = [frame, frame.replace("__view", "a.css"), download];
    for (const path of paths) {
      const r = await call(path);
      expect(r.status).toBe(200);
      expect(r.headers.get("cache-control")).toBe("private, no-cache");
    }
    await env.DB.prepare(
      "delete from shares where artifact_id = ? and email = ?",
    )
      .bind(id, other.member.email)
      .run();
    for (const path of paths) expect((await call(path)).status).toBe(404);
    expect((await call(await mint(id, owner.cookie))).status).toBe(200);
  });

  it("rechecks every inherited grant after unsharing a folder or moving the page", async () => {
    const id = await site(owner.member);
    const f = { spaceId: owner.member.id, createdBy: owner.member.id };
    const parent = await insertFolder(f);
    const child = await insertFolder({ ...f, parentId: parent });
    await env.DB.prepare("update artifacts set folder_id = ? where id = ?")
      .bind(child, id)
      .run();
    const grant = {
      granteeId: other.member.email,
      role: "viewer" as const,
      createdBy: owner.member.id,
    };
    const first = await insertShareRow({ ...grant, resourceId: child });
    const ancestor = await insertShareRow({ ...grant, resourceId: parent });
    const frame = await mint(id, other.cookie);
    await env.DB.prepare("delete from share_rows where id = ?")
      .bind(first)
      .run();
    expect((await call(frame)).status).toBe(200);
    await env.DB.prepare("delete from share_rows where id = ?")
      .bind(ancestor)
      .run();
    expect((await call(frame)).status).toBe(404);
    await insertShareRow({ ...grant, resourceId: parent });
    expect((await call(frame)).status).toBe(200);
    await env.DB.prepare("update artifacts set folder_id = null where id = ?")
      .bind(id)
      .run();
    expect((await call(frame)).status).toBe(404);
  });

  it("refuses a first fetch after the viewer loses their shared-space role", async () => {
    const id = await site(owner.member);
    const space = newId();
    await env.DB.batch([
      env.DB.prepare(
        "insert into spaces (id, kind, name, created_at) values (?, 'shared', ?, 1)",
      ).bind(space, space),
      env.DB.prepare("update artifacts set space_id = ? where id = ?").bind(
        space,
        id,
      ),
      env.DB.prepare(
        "insert into space_members (space_id, user_id, role, source, created_at) values (?, ?, 'viewer', 'manual', 1)",
      ).bind(space, other.member.id),
    ]);
    const frame = await mint(id, other.cookie);
    await env.DB.prepare(
      "delete from space_members where space_id = ? and user_id = ?",
    )
      .bind(space, other.member.id)
      .run();
    expect((await call(frame)).status).toBe(404);
  });

  it("honors current team visibility, live restrictions and a read cap bound at mint", async () => {
    const u = await fresh("rev-team");
    const id = await site(owner.member, "team");
    const frame = await mint(id, u.cookie);
    expect((await call(frame)).status).toBe(200);
    await env.DB.prepare(
      "insert into shares (artifact_id, email, role, created_by, created_at) values (?, ?, 'viewer', ?, 1)",
    )
      .bind(id, u.member.email, owner.member.id)
      .run();
    const codeSession = await signSession(env, u.member.id, Date.now(), {
      provider: "code",
      epoch: 0,
    });
    const capped = await mint(id, `${sessionCookieName(env)}=${codeSession}`);
    expect((await call(capped)).status).toBe(200);
    await env.DB.prepare(
      "delete from shares where artifact_id = ? and email = ?",
    )
      .bind(id, u.member.email)
      .run();
    expect((await call(capped)).status).toBe(404);
    expect((await call(capped.replace(".0r.", ".0."))).status).toBe(404);
    await env.DB.prepare("update users set restricted_manual = 1 where id = ?")
      .bind(u.member.id)
      .run();
    expect((await call(frame)).status).toBe(404);
    await env.DB.prepare("update users set restricted_manual = 0 where id = ?")
      .bind(u.member.id)
      .run();
    expect((await call(frame)).status).toBe(200);
    await env.DB.prepare(
      "update artifacts set visibility = 'private' where id = ?",
    )
      .bind(id)
      .run();
    expect((await call(frame)).status).toBe(404);
  });

  it("signed token for a user suspended after minting → 404 on the next file", async () => {
    const u = await fresh("rev-susp");
    const id = await site(u.member);
    const view = await mint(id, u.cookie);
    expect((await call(view)).status).toBe(200);
    await setUserStatus(
      env,
      u.member.id,
      "suspended",
      "admin_suspend",
      SYSTEM_ACTOR,
    );
    // The very next request is refused: no cached access decision.
    expect((await call(view.replace("__view", "a.css"))).status).toBe(404);
    expect((await call(view)).status).toBe(404);
  });

  it("keeps warm Design redirects and source behind live visibility and token epochs", async () => {
    const u = await fresh("rev-design");
    const created = await api(
      app,
      DESIGN_CREATE_PATH,
      u.cookie,
      {
        method: "POST",
        body: {
          title: "Private Design preview",
          requestId: crypto.randomUUID(),
        },
      },
      { ...env, FLAG_OVERRIDES: "design.enabled=true" },
    );
    expect(created.status, await created.clone().text()).toBe(201);
    const { id } = DesignCommitSchema.parse(await created.json());
    const signed = await mint(id, u.cookie);
    const source = signed.replace("__view", DESIGN_SOURCE);
    const direct = signed.replace("__view", DESIGN_PREVIEW);
    const publicView = `${publicPrefix(id, 1)}__view`;
    const preview = await call(signed);
    expect(preview.status).toBe(302);
    expect(preview.headers.get("location")).toBe(DESIGN_PREVIEW);
    const data = await call(source);
    expect(data.headers.get("content-type")).toMatch(/^application\/json/);
    expect(await data.json()).toMatchObject({ renderer: "html-v1" });
    expect((await call(direct)).status).toBe(200);
    expect((await call(publicView)).status).toBe(404);

    await patch(env, u.member, id, { visibility: "public" });
    expect((await call(publicView)).headers.get("location")).toBe(
      DESIGN_PREVIEW,
    );
    await patch(env, u.member, id, { visibility: "private" });
    expect((await call(publicView)).status).toBe(404);
    expect((await call(signed)).status).toBe(302);

    await setUserStatus(
      env,
      u.member.id,
      "suspended",
      "admin_suspend",
      SYSTEM_ACTOR,
    );
    for (const path of [signed, source, direct]) {
      expect((await call(path)).status).toBe(404);
    }
  });

  it("a reactivated user's old URL stays refused (the epoch is bound); a new one serves", async () => {
    const u = await fresh("rev-react");
    const id = await site(u.member);
    const old = await mint(id, u.cookie);
    await setUserStatus(
      env,
      u.member.id,
      "suspended",
      "admin_suspend",
      SYSTEM_ACTOR,
    );
    await setUserStatus(
      env,
      u.member.id,
      "active",
      "admin_restore",
      SYSTEM_ACTOR,
    );
    expect((await call(old)).status).toBe(404);
    // A fresh sign-in at the new epoch mints a URL that serves.
    const row = await getUserWithEpoch(env, u.member.id);
    const cookie = `${sessionCookieName(env)}=${await signSession(
      env,
      u.member.id,
      Date.now(),
      { provider: "access", epoch: row?.sessionEpoch ?? -1 },
    )}`;
    expect((await call(await mint(id, cookie))).status).toBe(200);
  });

  it("a removed user's download URL is refused too", async () => {
    const u = await fresh("rev-dl");
    const id = await site(u.member);
    const row = await getUserWithEpoch(env, u.member.id);
    const { path } = await signDownload(env, id, 1, "a.css", Date.now(), {
      uid: u.member.id,
      epoch: row?.sessionEpoch ?? -1,
    });
    expect((await call(path)).status).toBe(200);
    await setUserStatus(
      env,
      u.member.id,
      "removed",
      "admin_remove",
      SYSTEM_ACTOR,
    );
    expect((await call(path)).status).toBe(404);
  });

  it("the uid and epoch are in the MAC; an unknown user is refused", async () => {
    const u = await fresh("rev-mac");
    const other = await fresh("rev-mac2");
    const id = await site(u.member);
    const view = await mint(id, u.cookie);
    expect((await call(view)).status).toBe(200);
    const token = view.split("/")[2] ?? "";
    const [exp, uid, epoch, sig] = token.split(".");
    for (const bad of [
      `${exp}.${other.member.id}.${epoch}.${sig}`, // another user
      `${exp}.${uid}.${Number(epoch) + 1}.${sig}`, // another epoch
      `${exp}.${sig}`, // stripped to the two-part form
    ])
      expect((await call(view.replace(token, bad))).status, bad).toBe(404);
    // A valid MAC for a user id with no row: refused.
    const { prefix } = await signContent(env, id, 1, Date.now(), 600, "frame", {
      uid: "Z".repeat(16),
      epoch: 0,
    });
    expect((await call(`${prefix}__view`)).status).toBe(404);
  });

  it("/p/ on a space with public links off still serves an existing public row (the toggle blocks new links only)", async () => {
    const u = await fresh("rev-pl");
    const id = await site(u.member, "public");
    const sid = newId();
    await env.DB.batch([
      env.DB.prepare(
        "insert into spaces (id, kind, name, public_links, created_at) values (?, 'shared', ?, 0, 1)",
      ).bind(sid, `pl-${sid}`),
      // Forced row: a public artifact in a links-off space.
      env.DB.prepare("update artifacts set space_id = ? where id = ?").bind(
        sid,
        id,
      ),
    ]);
    expect((await call(`${publicPrefix(id, 1)}__view`)).status).toBe(200);
  });

  it("anonymous /p/ is unaffected by the owner's removal", async () => {
    const u = await fresh("rev-pub");
    const id = await site(u.member, "public");
    const p = `${publicPrefix(id, 1)}a.css`;
    expect((await call(p)).status).toBe(200);
    await setUserStatus(
      env,
      u.member.id,
      "removed",
      "admin_remove",
      SYSTEM_ACTOR,
    );
    expect((await call(p)).status).toBe(200);
  });

  it("two-part tokens still verify for public and capture", async () => {
    const u = await fresh("rev-two");
    const id = await site(u.member);
    await setUserStatus(
      env,
      u.member.id,
      "suspended",
      "admin_suspend",
      SYSTEM_ACTOR,
    );
    // Unbound: tokens minted with the flag off, and thumbnails, carry no user.
    const prefix = await signContentPrefix(env, id, 1);
    expect((await call(`${prefix}a.css`)).status).toBe(200);
    const top = await call(`${prefix}__view`, {
      headers: {
        "sec-fetch-dest": "document",
        [CAPTURE_HEADER]: await signCapture(env, id, 1),
      },
    });
    expect(top.status).toBe(200);
  });

  it("only viewer-bound private files need the extra access read", async () => {
    const u = await fresh("rev-one");
    const id = await site(u.member);
    const pub = await site(u.member, "public");
    const view = await mint(id, u.cookie);
    let statements = 0;
    const DB = new Proxy(env.DB, {
      get(t, p) {
        if (p === "prepare")
          return (q: string) => {
            statements++;
            return t.prepare(q);
          };
        const v = Reflect.get(t, p);
        return typeof v === "function" ? v.bind(t) : v;
      },
    });
    for (const [path, expected] of [
      [view, 2], // version manifest not cached yet
      [view.replace("__view", "a.css"), 2], // cached manifest
      [`${publicPrefix(pub, 1)}__view`, 1],
      [`${publicPrefix(pub, 1)}a.css`, 1],
      [`${await signContentPrefix(env, id, 1)}a.css`, 1],
    ] as const) {
      statements = 0;
      const r = await call(path, undefined, fakeAssets().fetcher, { DB });
      expect(r.status, path).toBe(200);
      expect(statements, path).toBe(expected);
    }
  });
});

describe("oaCache cross-request resilience", () => {
  it("a hanging first ASSETS fetch does not poison oaCache for subsequent requests", async () => {
    const id = await pubSite();
    const prefix = await signContentPrefix(env, id, 1);
    const calls: string[] = [];
    let signalFirstStarted!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      signalFirstStarted = resolve;
    });
    const fetcher = {
      fetch(input: Request | string) {
        const u = new URL(typeof input === "string" ? input : input.url);
        calls.push(u.pathname);
        if (calls.length <= 2) {
          if (calls.length === 2) signalFirstStarted();
          return new Promise<Response>(() => {});
        }
        const f = DEFAULT_FILES[u.pathname] ?? DEFAULT_FILES["/index.html"];
        if (!f) return Promise.resolve(new Response("nf", { status: 404 }));
        return Promise.resolve(
          new Response(f.body, {
            headers: { "content-type": f.type, etag: '"e1"' },
          }),
        );
      },
    };

    // Request 1 starts loadOa() and never settles (simulates an aborted Request 0).
    void call(`${prefix}__view`, undefined, fetcher);
    await firstStarted;
    expect(calls).toHaveLength(2);

    // Request 2 with the same env.ASSETS must not share Request 1's dead promise.
    const res2 = await call(`${prefix}__view`, undefined, fetcher);
    expect(res2.status).toBe(200);
    expect(await res2.text()).toContain(RUNTIME_TAG);
    expect(calls).toHaveLength(4);

    // Request 3 hits the resolved oaCache entry with zero extra ASSETS fetches.
    const res3 = await call(`${prefix}__view`, undefined, fetcher);
    expect(res3.status).toBe(200);
    expect(await res3.text()).toContain(RUNTIME_TAG);
    expect(calls).toHaveLength(4);
  });

  it("a failed ASSETS fetch (500) does not poison oaCache", async () => {
    const id = await pubSite();
    const prefix = await signContentPrefix(env, id, 1);
    const calls: string[] = [];
    const fetcher = {
      fetch(input: Request | string) {
        const u = new URL(typeof input === "string" ? input : input.url);
        calls.push(u.pathname);
        if (calls.length <= 2) {
          return Promise.resolve(new Response("assets down", { status: 500 }));
        }
        const f = DEFAULT_FILES[u.pathname] ?? DEFAULT_FILES["/index.html"];
        if (!f) return Promise.resolve(new Response("nf", { status: 404 }));
        return Promise.resolve(
          new Response(f.body, {
            headers: { "content-type": f.type, etag: '"e1"' },
          }),
        );
      },
    };

    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const res1 = await call(`${prefix}__view`, undefined, fetcher);
    err.mockRestore();
    expect(res1.status).toBe(500);
    expect(calls).toHaveLength(2);

    const res2 = await call(`${prefix}__view`, undefined, fetcher);
    expect(res2.status).toBe(200);
    expect(await res2.text()).toContain(RUNTIME_TAG);
    expect(calls).toHaveLength(4);

    const res3 = await call(`${prefix}__view`, undefined, fetcher);
    expect(res3.status).toBe(200);
    expect(calls).toHaveLength(4);
  });
});

import { establishStatusCutoff as setUserStatus } from "./auth-helpers.js";
