import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { type Member, newId } from "@oa/shared";
import { beforeAll, describe, expect, it } from "vitest";
import type { Env } from "../src/env.js";
import type { ArtifactRuntime } from "../src/runtime/do.js";
import { runtimeStub } from "../src/runtime/do.js";
import { patch, publish, softDelete } from "../src/services/artifacts.js";
import type { Site } from "../src/services/sites.js";
import { getUser } from "../src/services/users.js";
import { ftsHits, serveHub } from "../src/site/hub.js";
import { parsePage } from "../src/site/hub-data.js";
import { embedSrc, renderMarkdown } from "../src/site/hub-markdown.js";
import { fill, snippetHtml } from "../src/site/hub-render.js";
import { login, runIndex } from "./helpers.js";
import { callWorker, E } from "./mcp-helpers.js";

// #3313 Slice 2: hub mode. serveHub is what site/app.ts calls for a live
// hub row; these tests call it with that row, against real D1, R2 and the
// Hub's runtime DO.

const tag = newId().slice(0, 6).toLowerCase().replace(/\d/g, "q");
const HOST = `blog-${tag}.example.com`;
const ORIGIN = `https://${HOST}`;
let owner: Member;

type PubInput = Record<string, unknown>;
const pub = async (input: PubInput, index = true) => {
  const r = await publish(env, owner, input as never, null);
  if (index) await runIndex(r.id);
  return r.id;
};

const inDo = <T>(id: string, cb: (i: ArtifactRuntime) => T) =>
  runInDurableObject(
    runtimeStub(env, id) as unknown as DurableObjectStub<ArtifactRuntime>,
    cb,
  );

const setDoc = (hub: string, coll: string, id: string, data: unknown) =>
  inDo(hub, (i) => i.set(coll, id, data, `u:${owner.id}`));

const get = async (
  hubId: string,
  path: string,
  init: RequestInit = {},
  robotsIndex = true,
) => {
  const site: Site = {
    host: HOST,
    artifactId: hubId,
    mode: "hub",
    robotsIndex,
    createdAt: 0,
    updatedAt: 0,
  };
  return serveHub(
    new Request(`${ORIGIN}${path}`, init),
    env as Env,
    {} as ExecutionContext,
    site,
  );
};

const LAYOUT =
  "<html><head><title>{{page.title}} · {{site.title}}</title></head><body><nav>{{{site.navHtml}}}</nav><main>{{{page.contentHtml}}}</main><a href='{{page.markdownUrl}}'>md</a>{{unknown.token}}</body></html>";
const INDEX =
  "<html><body><h1>{{site.title}}</h1>{{{site.indexHtml}}}</body></html>";

const mkHub = (theme = true) =>
  pub(
    {
      title: `Hub ${tag}`,
      format: "html",
      entry: "index.html",
      files: {
        "index.html": "<p>CMS</p>",
        ...(theme
          ? {
              "theme/layout.html": LAYOUT,
              "theme/index.html": INDEX,
              "theme/styles.css": "body{color:red}",
              "theme/favicon.svg":
                '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
            }
          : {}),
      },
      visibility: "public",
      capabilities: { db: true, viewer: true },
      dataWriters: "editors",
    },
    false,
  );

const mdPage = (title: string, content: string, extra: PubInput = {}) =>
  pub({
    title,
    format: "markdown",
    entry: "post.md",
    files: { "post.md": content, "images/a.png": "PNGDATA" },
    visibility: "public",
    ...extra,
  });

let hub: string;
let hello: string;
let draftArt: string;
let privArt: string;
let htmlArt: string;
let pinned: string;

beforeAll(async () => {
  const l = await login(`hub-${tag}@x.com`, "member");
  const m = await getUser(env, l.userId);
  if (!m) throw new Error("no user");
  owner = m;
  hub = await mkHub();
  hello = await mdPage(
    "Hello",
    `Intro zebra${tag} text with <script>alert(1)</script> and [rel](images/a.png) ![img](./images/a.png) [bad](javascript:alert(1))\n\n::oa-embed[http://app.localhost/a/AAAAAAAAAAAAAAAA/full]\n\n::oa-embed[https://evil.example/a/AAAAAAAAAAAAAAAA/full]\n`,
  );
  draftArt = await mdPage("Draft", `draft quokka${tag}`);
  privArt = await mdPage("Private", `private quokka${tag}`, {
    visibility: "private",
  });
  htmlArt = await pub({
    title: "Bespoke",
    format: "html",
    entry: "index.html",
    files: {
      "index.html": "<p>bespoke</p><script>1</script>",
      "app.css": "p{}",
    },
    visibility: "public",
  });
  // v1 says "old", v2 says "newer draft": the page pins v1.
  pinned = await mdPage("Pinned", `old pelican${tag}`);
  await publish(
    env,
    owner,
    {
      id: pinned,
      format: "markdown",
      entry: "post.md",
      files: { "post.md": `newer draft pelican${tag} secret` },
    } as never,
    null,
  );
  await runIndex(pinned);

  await setDoc(hub, "config", "site", {
    title: "OA Blog",
    tagline: "News",
    kind: "docs",
    nav: [
      {
        section: "Start",
        items: [
          { slug: "hello", title: "Hello" },
          { slug: "draft", title: "Draft" },
          { slug: "pinned", title: "Pinned" },
        ],
      },
    ],
  });
  const pg = (artifactId: string, extra: Record<string, unknown> = {}) => ({
    artifactId,
    title: "T",
    summary: "S",
    status: "published",
    ...extra,
  });
  await setDoc(hub, "pages", "hello", pg(hello, { title: "Hello" }));
  await setDoc(hub, "pages", "draft", pg(draftArt, { status: "draft" }));
  await setDoc(hub, "pages", "priv", pg(privArt));
  await setDoc(hub, "pages", "bespoke", pg(htmlArt, { title: "Bespoke" }));
  await setDoc(
    hub,
    "pages",
    "secret-later",
    pg(hello, {
      publishedAt: "2999-01-01T00:00:00Z",
    }),
  );
  await setDoc(hub, "pages", "hidden", pg(hello, { status: "unlisted" }));
  await setDoc(
    hub,
    "pages",
    "pinned",
    pg(pinned, { title: "Pinned", pinnedVersion: 1 }),
  );
  await setDoc(hub, "pages", "api", pg(hello));
});

const expectDocCsp = (r: Response) => {
  const csp = r.headers.get("content-security-policy") ?? "";
  expect(csp).toContain("script-src 'none'");
  expect(csp).toContain("object-src 'none'");
  expect(csp).toContain("base-uri 'none'");
  expect(csp).toContain("frame-src http://app.localhost");
  expect(csp).not.toContain("sandbox");
  expect(r.headers.get("set-cookie")).toBeNull();
  expect(r.headers.get("x-content-type-options")).toBe("nosniff");
};

describe("hub pages", () => {
  it("renders a markdown page into the theme with zero-JS CSP", async () => {
    const r = await get(hub, "/hello");
    expect(r.status).toBe(200);
    expectDocCsp(r);
    expect(r.headers.get("cache-control")).toBe(
      "public, max-age=0, must-revalidate",
    );
    const body = await r.text();
    expect(body).toContain("<title>Hello · OA Blog</title>");
    expect(body).toContain("<h1>Hello</h1>");
    // Raw HTML is text; javascript: links don't survive.
    expect(body).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(body).not.toContain("<script>");
    expect(body).not.toContain('href="javascript:');
    // Relative links and images resolve under /<slug>/.
    expect(body).toContain('href="/hello/images/a.png"');
    expect(body).toContain('src="/hello/images/a.png"');
    // Only the instance origin frames; a foreign origin stays text.
    expect(body).toContain(
      '<iframe class="oa-embed" src="http://app.localhost/a/AAAAAAAAAAAAAAAA/full"',
    );
    expect(body).not.toContain('src="https://evil.example');
    expect(body).toContain("::oa-embed[https://evil.example");
    // The nav lists listed pages only; unknown tokens render as nothing.
    expect(body).toContain(
      '<a href="/hello" aria-current="page" class="current">Hello</a>',
    );
    expect(body).not.toContain('href="/draft"');
    expect(body).not.toContain("unknown.token");
  });

  it("serves the Markdown mirror with a title header", async () => {
    const r = await get(hub, "/hello.md");
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
    const t = await r.text();
    expect(t).toMatch(/^# Hello\n\n> S\n\nIntro zebra/);
    expect(t).toContain(`zebra${tag}`);
  });

  it("serves a page's own files, images under IMAGE_CSP", async () => {
    const r = await get(hub, "/hello/images/a.png");
    expect(r.status).toBe(200);
    expect(r.headers.get("content-security-policy")).toContain("sandbox");
    expect(r.headers.get("content-security-policy")).toContain(
      "default-src 'none'",
    );
    expect(await r.text()).toBe("PNGDATA");
    expect((await get(hub, "/hello/missing.png")).status).toBe(404);
    expect((await get(hub, "/hello/..%2Fbespoke%2Fapp.css")).status).toBe(404);
  });

  it("redirects an html page with files to its slash URL, then sandboxes it", async () => {
    const r = await get(hub, "/bespoke?x=1");
    expect(r.status).toBe(308);
    expect(r.headers.get("location")).toBe(`${ORIGIN}/bespoke/?x=1`);
    expect(r.headers.get("x-robots-tag")).toBeNull();
    expect(
      (await get(hub, "/bespoke", {}, false)).headers.get("x-robots-tag"),
    ).toBe("noindex, nofollow");
    const s = await get(hub, "/bespoke/");
    expect(s.status).toBe(200);
    const csp = s.headers.get("content-security-policy") ?? "";
    expect(csp).toMatch(/sandbox allow-scripts/);
    expect(csp).not.toContain("allow-same-origin");
    expect(await s.text()).toContain("bespoke");
    expect((await get(hub, "/bespoke/app.css")).status).toBe(200);
    expect((await get(hub, "/bespoke.md")).status).toBe(404);
  });

  it("hides drafts, private targets and future-dated pages", async () => {
    for (const p of [
      "/draft",
      "/priv",
      "/secret-later",
      "/draft.md",
      "/priv.md",
    ]) {
      const r = await get(hub, p);
      expect(r.status, p).toBe(404);
      expect(r.headers.get("cache-control"), p).toBe("no-store");
    }
  });

  it("serves an unlisted page with noindex and no-store", async () => {
    const r = await get(hub, "/hidden");
    expect(r.status).toBe(200);
    expect(r.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect(r.headers.get("cache-control")).toBe("no-store");
  });

  it("serves a pinned page at its pinned version", async () => {
    const t = await (await get(hub, "/pinned")).text();
    expect(t).toContain(`old pelican${tag}`);
    expect(t).not.toContain("secret");
    expect(await (await get(hub, "/pinned.md")).text()).not.toContain("secret");
  });

  it("never answers reserved paths, even for a page slug", async () => {
    for (const p of [
      "/api",
      "/api/v1/me",
      "/auth/login",
      "/oauth/x",
      "/mcp",
      "/bus/x",
      "/_oa/x.js",
      "/a/x",
    ])
      expect((await get(hub, p)).status, p).toBe(404);
  });

  it("answers only GET and HEAD", async () => {
    const r = await get(hub, "/hello", { method: "POST" });
    expect(r.status).toBe(405);
    expect(r.headers.get("allow")).toBe("GET, HEAD");
    expect(r.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect((await get(hub, "/nope")).headers.get("x-robots-tag")).toBe(
      "noindex, nofollow",
    );
    expect((await get(hub, "/hello", { method: "HEAD" })).status).toBe(200);
  });
});

describe("hub index, theme and feeds", () => {
  it("renders the index from listed pages", async () => {
    const r = await get(hub, "/");
    expect(r.status).toBe(200);
    expectDocCsp(r);
    const t = await r.text();
    expect(t).toContain('<ul class="cards">');
    expect(t).toContain('href="/hello"');
    expect(t).toContain('href="/bespoke"');
    for (const s of ["/draft", "/priv", "/secret-later", "/hidden"])
      expect(t).not.toContain(`href="${s}"`);
  });

  it("serves /_theme files, SVG under IMAGE_CSP", async () => {
    const r = await get(hub, "/_theme/favicon.svg");
    expect(r.status).toBe(200);
    expect(r.headers.get("content-security-policy")).toBe(
      "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox",
    );
    expect((await get(hub, "/_theme/styles.css")).status).toBe(200);
    expect((await get(hub, "/_theme/nope.css")).status).toBe(404);
    expect((await get(hub, "/_theme/")).status).toBe(404);
  });

  it("falls back to the built-in theme", async () => {
    const bare = await mkHub(false);
    await setDoc(bare, "config", "site", { title: "Bare", kind: "blog" });
    await setDoc(bare, "pages", "hello", {
      artifactId: hello,
      title: "Hello",
      status: "published",
      publishedAt: "2026-11-30T00:00:00Z",
    });
    const home = await (await get(bare, "/")).text();
    expect(home).toContain('<ul class="posts">');
    expect(home).toContain("30 November 2026");
    const page = await get(bare, "/hello");
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("<title>Hello · Bare</title>");
  });

  it("frames only literal https origins from embedOrigins", async () => {
    const h = await mkHub();
    await setDoc(h, "config", "site", {
      title: "E",
      embedOrigins: [
        "https://*.evil.example",
        "https://ok.example.com",
        "https://ok.example.com/path",
        "http://plain.example.com",
        "https://u:p@creds.example.com",
        "https://ok.example.com",
      ],
    });
    const csp =
      (await get(h, "/")).headers.get("content-security-policy") ?? "";
    expect(/frame-src ([^;]*)/.exec(csp)?.[1]).toBe(
      "http://app.localhost https://ok.example.com",
    );
  });

  it("sends a multi-file html home page to its slash URL, where its files resolve", async () => {
    const h = await mkHub();
    const site = await pub({
      title: "Home app",
      format: "html",
      entry: "index.html",
      files: {
        "index.html": '<link rel="stylesheet" href="app.css"><p>home app</p>',
        "app.css": "p{color:green}",
      },
      visibility: "public",
    });
    await setDoc(h, "config", "site", { title: "H", homeSlug: "app" });
    await setDoc(h, "pages", "app", {
      artifactId: site,
      title: "App",
      status: "published",
    });
    const r = await get(h, "/");
    expect(r.status).toBe(302);
    expect(r.headers.get("location")).toBe(`${ORIGIN}/app/`);
    expect(r.headers.get("cache-control")).toBe("no-store");
    const page = await get(h, "/app/");
    expect(await page.text()).toContain('href="app.css"');
    // The stylesheet resolves against /app/ to the page's own file.
    const css = await get(h, new URL("app.css", `${ORIGIN}/app/`).pathname);
    expect(css.status).toBe(200);
    expect(css.headers.get("content-type")).toMatch(/^text\/css/);
    expect(await css.text()).toBe("p{color:green}");
  });

  it("renders homeSlug at /", async () => {
    const h = await mkHub();
    await setDoc(h, "config", "site", { title: "Home", homeSlug: "hello" });
    await setDoc(h, "pages", "hello", {
      artifactId: hello,
      title: "Hello",
      status: "published",
    });
    const t = await (await get(h, "/")).text();
    expect(t).toContain(`zebra${tag}`);
  });

  it("lists only listed pages in rss, sitemap and llms", async () => {
    for (const p of [
      "/rss.xml",
      "/sitemap.xml",
      "/llms.txt",
      "/llms-full.txt",
    ]) {
      const r = await get(hub, p);
      expect(r.status, p).toBe(200);
      const t = await r.text();
      expect(t, p).toContain(`${ORIGIN}/hello`);
      for (const s of ["/draft", "/priv", "/secret-later", "/hidden"])
        expect(t, p).not.toContain(`${ORIGIN}${s}`);
    }
    const llms = await (await get(hub, "/llms.txt")).text();
    expect(llms).toContain(`- [Hello](${ORIGIN}/hello.md): S`);
    expect(llms).not.toContain("/bespoke.md");
    const full = await (await get(hub, "/llms-full.txt")).text();
    expect(full).toContain(`zebra${tag}`);
    expect(full).not.toContain("quokka");
  });

  it("allows robots with a sitemap", async () => {
    const t = await (await get(hub, "/robots.txt")).text();
    expect(t).toBe(`User-agent: *\nAllow: /\nSitemap: ${ORIGIN}/sitemap.xml\n`);
  });

  it("disallows robots and marks every page noindex when robotsIndex is off", async () => {
    const r = await get(hub, "/robots.txt", {}, false);
    expect(await r.text()).toBe("User-agent: *\nDisallow: /\n");
    for (const p of ["/", "/hello", "/hello.md", "/sitemap.xml"])
      expect(
        (await get(hub, p, {}, false)).headers.get("x-robots-tag"),
        p,
      ).toBe("noindex, nofollow");
    expect((await get(hub, "/hello")).headers.get("x-robots-tag")).toBeNull();
  });
});

describe("hub search", () => {
  const search = async (q: string, h = hub) =>
    (await get(h, `/search?q=${encodeURIComponent(q)}`)).text();

  it("finds a listed page, marks the hit, never indexes", async () => {
    const r = await get(hub, `/search?q=zebra${tag}`);
    expect(r.status).toBe(200);
    expectDocCsp(r);
    expect(r.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    const t = await r.text();
    expect(t).toContain('<ol class="results">');
    expect(t).toContain('<a href="/hello">Hello</a>');
    expect(t).toContain("<mark>");
  });

  it("never matches drafts, private targets or a page pinned behind current", async () => {
    expect(await search(`quokka${tag}`)).toContain("No results");
    // The pinned page's FTS row is v2 ("newer draft"): it must not show.
    const t = await search(`pelican${tag}`);
    expect(t).toContain("No results");
    expect(t).not.toContain("secret");
  });

  it("matches a pinned page once the pin is current", async () => {
    const h = await mkHub();
    await setDoc(h, "pages", "pinned", {
      artifactId: pinned,
      title: "Pinned",
      status: "published",
      pinnedVersion: 2,
    });
    expect(await search(`pelican${tag}`, h)).toContain('<a href="/pinned">');
  });

  it("checks each pin against current_version in the FTS statement itself", async () => {
    // As if loadHub had read the page while v1 was current: the statement
    // still refuses it, and the unpinned page on the same artifact wins.
    const base = {
      artifactId: pinned,
      title: "P",
      summary: "",
      tags: [],
      status: "published" as const,
    };
    const m = `"pelican${tag}"*`;
    expect(
      await ftsHits(
        env as Env,
        [{ ...base, slug: "behind", pinnedVersion: 1 }],
        m,
      ),
    ).toEqual([]);
    const hits = await ftsHits(
      env as Env,
      [
        { ...base, slug: "behind", pinnedVersion: 1 },
        { ...base, slug: "latest" },
        { ...base, slug: "current", pinnedVersion: 2 },
      ],
      m,
    );
    expect(hits.map((h) => h.page.slug)).toEqual(["latest"]);
    expect(hits[0]?.snippet).toContain("secret");
  });

  it("keeps one row per artifact before the limit, whatever the aliases", async () => {
    const other = await mdPage("Other", `other zebra${tag} page`);
    const base = {
      title: "A",
      summary: "",
      tags: [],
      status: "published" as const,
    };
    const pages = [
      ...Array.from({ length: 85 }, (_, i) => ({
        ...base,
        slug: `alias-${i}`,
        artifactId: hello,
      })),
      { ...base, slug: "other", artifactId: other },
    ];
    const hits = await ftsHits(env as Env, pages, `"zebra${tag}"*`);
    expect(hits.map((h) => h.page.slug).sort()).toEqual(["alias-0", "other"]);
  });

  it("escapes the query and snippet text", async () => {
    const t = await search(`<img src=x onerror=1>`);
    expect(t).not.toContain("<img src=x");
    expect(snippetHtml("a <b>\u0002hit\u0003</b>")).toBe(
      "a &lt;b&gt;<mark>hit</mark>&lt;/b&gt;",
    );
  });

  it("binds any number of pages as one parameter", async () => {
    const h = await mkHub();
    // Straight into the DO's table: 120 set() calls would hit the per-minute
    // write cap, which is not what this test is about.
    await runInDurableObject(
      runtimeStub(env, h) as unknown as DurableObjectStub<ArtifactRuntime>,
      (_i, state) => {
        for (let i = 0; i < 120; i++) {
          const data = JSON.stringify({
            artifactId: i === 119 ? hello : draftArt,
            title: `P${i}`,
            status: "published",
          });
          state.storage.sql.exec(
            "insert into docs (collection, id, data, size, updated_at) values ('pages', ?, ?, ?, ?)",
            `p-${i}`,
            data,
            data.length,
            new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
          );
        }
      },
    );
    expect(await search(`zebra${tag}`, h)).toContain('<a href="/p-119">');
  });
});

describe("immediate takedown", () => {
  it("drops a page made private, and the whole site with its Hub", async () => {
    const h = await mkHub();
    const a = await mdPage("Gone", `gone${tag}`);
    await setDoc(h, "pages", "gone", {
      artifactId: a,
      title: "Gone",
      status: "published",
    });
    expect((await get(h, "/gone")).status).toBe(200);
    await patch(env, owner, a, { visibility: "private" } as never);
    expect((await get(h, "/gone")).status).toBe(404);
    expect(await (await get(h, "/sitemap.xml")).text()).not.toContain("/gone");
    expect((await get(h, "/")).status).toBe(200);
    await softDelete(env, owner, h);
    for (const p of ["/", "/robots.txt", "/_theme/styles.css", "/search?q=x"])
      expect((await get(h, p)).status, p).toBe(404);
  });
});

describe("hub eligibility", () => {
  it("stops serving when the Hub lets viewers write, or loses its viewer", async () => {
    const h = await mkHub();
    await setDoc(h, "pages", "hello", {
      artifactId: hello,
      title: "Hello",
      status: "published",
    });
    expect((await get(h, "/hello")).status).toBe(200);
    await patch(env, owner, h, { dataWriters: "viewers" } as never);
    for (const p of ["/", "/hello", "/search?q=x", "/robots.txt"])
      expect((await get(h, p)).status, p).toBe(404);
    await patch(env, owner, h, { dataWriters: "editors" } as never);
    expect((await get(h, "/hello")).status).toBe(200);
    await patch(env, owner, h, {
      capabilities: { db: true, viewer: false },
    } as never);
    expect((await get(h, "/hello")).status).toBe(404);
  });
});

describe("hub helpers", () => {
  it("validates embeds exactly", () => {
    const o = ["https://artifacts.example.com"];
    expect(
      embedSrc("https://artifacts.example.com/a/AAAAAAAAAAAAAAAA/full", o),
    ).toBe("https://artifacts.example.com/a/AAAAAAAAAAAAAAAA/full");
    for (const bad of [
      "https://artifacts.example.com/a/AAAAAAAAAAAAAAAA/full?x=1",
      "https://artifacts.example.com/a/AAAAAAAAAAAAAAAA/full#x",
      "https://artifacts.example.com/a/AAAAAAAAAAAAAAAA",
      "https://artifacts.example.com/a/short/full",
      "https://u:p@artifacts.example.com/a/AAAAAAAAAAAAAAAA/full",
      "https://artifacts.example.com.evil/a/AAAAAAAAAAAAAAAA/full",
      "javascript:alert(1)",
    ])
      expect(embedSrc(bad, o), bad).toBeNull();
    const html = renderMarkdown(
      "::oa-embed[https://artifacts.example.com/a/AAAAAAAAAAAAAAAA/full]",
      "s",
      o,
    );
    expect(html).toContain(
      '<iframe class="oa-embed" src="https://artifacts.example.com/a/AAAAAAAAAAAAAAAA/full"',
    );
  });

  it("fills tokens in one pass, escaping text", () => {
    expect(
      fill(
        "{{page.title}}|{{{page.contentHtml}}}|{{x}}",
        { "page.title": "{{{page.contentHtml}}}<b>" },
        { "page.contentHtml": "<i>ok</i>" },
      ),
    ).toBe("{{{page.contentHtml}}}&lt;b&gt;|<i>ok</i>|");
  });

  it("refuses malformed page docs", () => {
    expect(
      parsePage("Bad_Slug", {
        artifactId: "AAAAAAAAAAAAAAAA",
        status: "published",
      }),
    ).toBeNull();
    expect(
      parsePage("ok", { artifactId: "x", status: "published" }),
    ).toBeNull();
    expect(
      parsePage("ok", { artifactId: "AAAAAAAAAAAAAAAA", status: "live" }),
    ).toBeNull();
    expect(
      parsePage("ok", {
        artifactId: "AAAAAAAAAAAAAAAA",
        status: "published",
        pinnedVersion: 0,
      }),
    ).toBeNull();
    expect(
      parsePage("ok", {
        artifactId: "AAAAAAAAAAAAAAAA",
        status: "published",
        publishedAt: "soon",
      })?.publishedAt,
    ).toBe(Number.POSITIVE_INFINITY);
  });
});

describe("hub through the Worker entry (SITE_HOSTS + sites row)", () => {
  const WHOST = `hub-${tag}.example.com`;
  const call = (path: string, init: RequestInit = {}) =>
    callWorker(
      new Request(`https://${WHOST}${path}`, init),
      E({ SITE_HOSTS: WHOST }),
    );
  const bind = async (hubId: string) => {
    const now = Date.now();
    await env.DB.prepare(
      `insert into sites (host, artifact_id, mode, robots_index, created_by, created_at, updated_at)
       values (?1, ?2, 'hub', 1, ?3, ?4, ?4)
       on conflict(host) do update set artifact_id = excluded.artifact_id, updated_at = excluded.updated_at`,
    )
      .bind(WHOST, hubId, owner.id, now)
      .run();
  };

  it("serves hub pages with their CSP, and takes them down live", async () => {
    const h = await mkHub();
    const a = await mdPage("Live", `live${tag}`);
    await setDoc(h, "config", "site", { title: "W", kind: "docs" });
    await setDoc(h, "pages", "live", {
      artifactId: a,
      title: "Live",
      status: "published",
    });
    await bind(h);
    const page = await call("/live");
    expect(page.status).toBe(200);
    expectDocCsp(page);
    expect(await page.text()).toContain(`live${tag}`);
    const svg = await call("/_theme/favicon.svg");
    expect(svg.headers.get("content-security-policy")).toContain("sandbox");
    for (const p of ["/api/v1/me", "/auth/login", "/mcp", "/_oa/x.js"])
      expect((await call(p)).status, p).toBe(404);
    expect((await call("/live", { method: "POST" })).status).toBe(405);
    await patch(env, owner, a, { visibility: "private" } as never);
    expect((await call("/live")).status).toBe(404);
    await env.DB.prepare("delete from sites where host = ?1").bind(WHOST).run();
    expect((await call("/")).status).toBe(404);
  });
});
