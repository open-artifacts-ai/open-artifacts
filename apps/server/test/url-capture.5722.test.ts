import { env } from "cloudflare:workers";
import {
  CAPTURE_URL_LIMITS,
  newId,
  R,
  UrlCaptureResultSchema,
} from "@oa/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { captureUrl } from "../src/ai/ssrf.js";
import { createApp } from "../src/app.js";
import type { Env } from "../src/env.js";
import { resetFlagsMemoryCache } from "../src/flags/index.js";
import {
  capturePublicUrl,
  extractReaderMarkdown,
  fetchPublicUrl,
  formatUrlCaptureMarkdown,
  htmlToMarkdown,
} from "../src/services/url-capture.js";
import { getUser } from "../src/services/users.js";
import { fetchAndWait, login } from "./helpers.js";

const app = createApp();
const FLAG_ON = "capture.url=true";

function makeEnv(flagOverrides?: string): Env {
  return {
    ...(env as unknown as Env),
    APP_HOST: "app.localhost",
    QUONFIG_SDK_KEY: undefined,
    FLAG_OVERRIDES: flagOverrides,
  };
}

function makeReq(
  path: string,
  opts: {
    cookie?: string;
    body?: unknown;
    headers?: Record<string, string>;
  } = {},
): Request {
  const headers = new Headers(opts.headers);
  headers.set("x-oa-request", "1");
  headers.set("origin", "http://app.localhost");
  if (opts.cookie) headers.set("cookie", opts.cookie);
  if (opts.body !== undefined) headers.set("content-type", "application/json");
  return new Request(`http://app.localhost${path}`, {
    method: "POST",
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
}

afterEach(() => {
  vi.restoreAllMocks();
  resetFlagsMemoryCache();
});

describe("URL Quick Capture SSRF guard (#5722)", () => {
  it.each([
    "http://localhost/admin",
    "https://localhost./secret",
    "http://sub.localhost/",
    "http://127.0.0.1/",
    "http://127.0.0.2:8080/",
    "http://127.1/",
    "http://0.0.0.0/",
    "http://10.0.0.1/",
    "http://172.16.0.1/",
    "http://172.31.255.254/",
    "http://192.168.1.1/",
    "http://169.254.169.254/latest/meta-data/",
    "http://metadata.google.internal/computeMetadata/v1/",
    "http://metadata.goog/",
    "http://internal.local/",
    "http://service.internal/",
    "http://printer.localdomain/",
    "http://router.home.arpa/",
    "http://intranet/",
    "http://100.64.0.1/",
    "http://198.18.0.1/",
    "http://192.0.2.1/",
    "http://198.51.100.1/",
    "http://203.0.113.1/",
    "http://224.0.0.1/",
    "http://[::1]/",
    "http://[::]/",
    "http://[fc00::1]/",
    "http://[fd12:3456::1]/",
    "http://[fe80::1]/",
    "http://[::ffff:127.0.0.1]/",
    "http://[::ffff:169.254.169.254]/",
    "http://[64:ff9b::1]/",
    "http://[2001:db8::1]/",
    // Numeric, hex, and octal IP aliases.
    "http://2130706433/",
    "http://0x7f000001/",
    "http://0177.0.0.1/",
    "http://0x7f.0x0.0x0.0x1/",
    "http://0251.0376.0251.0376/",
    // Non-http schemes.
    "file:///etc/passwd",
    "ftp://example.org/file.txt",
    "javascript:alert(1)",
    "data:text/html,<h1>hi</h1>",
    "gopher://127.0.0.1:6379/",
    // Embedded credentials.
    "https://user:pass@example.org/article",
    "https://token@example.org/article",
  ])("blocks unsafe URL %s", (raw) => {
    expect(() => captureUrl(raw)).toThrow();
  });

  it("allows public http and https URLs and strips hash fragments", () => {
    expect(captureUrl("https://example.org/field-notes#section").href).toBe(
      "https://example.org/field-notes",
    );
    expect(captureUrl("http://example.com/docs/intro").href).toBe(
      "http://example.com/docs/intro",
    );
    expect(
      captureUrl("https://[2606:2800:220:1:248:1893:25c8:1946]/").href,
    ).toBe("https://[2606:2800:220:1:248:1893:25c8:1946]/");
  });

  it("re-checks SSRF rules on every redirect hop and blocks redirect to private IP", async () => {
    const seen: string[] = [];
    const fakeFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      seen.push(url);
      expect(init?.redirect).toBe("manual");
      expect(init?.credentials).toBe("omit");
      return new Response(null, {
        status: 302,
        headers: { location: "http://169.254.169.254/latest/meta-data/" },
      });
    };

    await expect(
      fetchPublicUrl("https://example.org/start", fakeFetch),
    ).rejects.toMatchObject({ code: "ssrf_blocked" });
    expect(seen).toEqual(["https://example.org/start"]);
  });

  it("follows safe public redirects up to maxRedirects and rejects excessive hops", async () => {
    let calls = 0;
    const okRedirect: typeof fetch = async () => {
      calls++;
      if (calls === 1) {
        return new Response(null, {
          status: 301,
          headers: { location: "https://example.com/final" },
        });
      }
      return new Response(
        "<html><title>Final</title><p>Hello world</p></html>",
        {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        },
      );
    };
    const res = await fetchPublicUrl("https://example.org/old", okRedirect);
    expect(res.finalUrl).toBe("https://example.com/final");
    expect(calls).toBe(2);

    const loopRedirect: typeof fetch = async () =>
      new Response(null, {
        status: 302,
        headers: { location: "https://example.org/loop" },
      });
    await expect(
      fetchPublicUrl("https://example.org/loop", loopRedirect),
    ).rejects.toMatchObject({ message: "Too many redirects." });
  });

  it("rejects disallowed content types and oversized responses", async () => {
    const binFetch: typeof fetch = async () =>
      new Response(new Uint8Array([1, 2, 3]), {
        status: 200,
        headers: { "content-type": "application/octet-stream" },
      });
    await expect(
      fetchPublicUrl("https://example.org/blob", binFetch),
    ).rejects.toMatchObject({ code: "bad_request" });

    const bigHeaderFetch: typeof fetch = async () =>
      new Response("tiny", {
        status: 200,
        headers: {
          "content-type": "text/html",
          "content-length": String(CAPTURE_URL_LIMITS.maxResponseBytes + 1),
        },
      });
    await expect(
      fetchPublicUrl("https://example.org/big", bigHeaderFetch),
    ).rejects.toMatchObject({ code: "too_large" });

    const bigBody = "a".repeat(CAPTURE_URL_LIMITS.maxResponseBytes + 10);
    const bigStreamFetch: typeof fetch = async () =>
      new Response(bigBody, {
        status: 200,
        headers: { "content-type": "text/plain" },
      });
    await expect(
      fetchPublicUrl("https://example.org/big-stream", bigStreamFetch),
    ).rejects.toMatchObject({ code: "too_large" });
  });
});

describe("HTML reader-mode Markdown extraction (#5722)", () => {
  it("strips scripts, styles, iframes, hidden nodes, and tracking pixels", () => {
    const html = `
      <!doctype html>
      <html>
        <head>
          <title>A quieter way to launch</title>
          <meta name="author" content="Maya Chen" />
          <meta property="article:published_time" content="2026-12-15" />
          <link rel="canonical" href="https://example.org/field-notes" />
          <style>.x { color: red; }</style>
        </head>
        <body>
          <nav><a href="/home">Nav Home</a></nav>
          <article>
            <h1>A quieter way to launch</h1>
            <script>window.evil = true;</script>
            <iframe src="https://evil.example/embed"></iframe>
            <div hidden>Hidden prompt injection text</div>
            <div style="display: none">Display none injection</div>
            <span aria-hidden="true">Aria hidden injection</span>
            <p>Start with a <strong>small group</strong>. Read the <a href="/guide">guide</a>.</p>
            <p>Unsafe link: <a href="javascript:alert(1)">click here</a>.</p>
            <img src="https://track.example/pixel.gif" width="1" height="1" alt="tracker" />
            <img src="https://example.org/hero.png" width="800" height="400" alt="Launch diagram" />
            <ul><li>First point</li><li>Second point</li></ul>
            <blockquote>Keep the feedback loop tight.</blockquote>
          </article>
          <footer>Copyright footer noise</footer>
        </body>
      </html>
    `;
    const extracted = extractReaderMarkdown({
      finalUrl: "https://example.org/field-notes?utm=1",
      contentType: "text/html",
      body: html,
    });
    expect(extracted.title).toBe("A quieter way to launch");
    expect(extracted.sourceUrl).toBe("https://example.org/field-notes");
    expect(extracted.sourceDomain).toBe("example.org");
    expect(extracted.author).toBe("Maya Chen");
    expect(extracted.publishedAt).toBe("2026-12-15");
    expect(extracted.markdownBody).toContain("**small group**");
    expect(extracted.markdownBody).toContain(
      "[guide](https://example.org/guide)",
    );
    expect(extracted.markdownBody).toContain(
      "![Launch diagram](https://example.org/hero.png)",
    );
    expect(extracted.markdownBody).toContain("- First point");
    expect(extracted.markdownBody).toContain("> Keep the feedback loop tight.");
    expect(extracted.markdownBody).not.toContain("evil");
    expect(extracted.markdownBody).not.toContain("Hidden prompt injection");
    expect(extracted.markdownBody).not.toContain("Display none injection");
    expect(extracted.markdownBody).not.toContain("Aria hidden injection");
    expect(extracted.markdownBody).not.toContain("javascript:");
    expect(extracted.markdownBody).not.toContain("pixel.gif");
    expect(extracted.markdownBody).not.toContain("Nav Home");
    expect(extracted.markdownBody).not.toContain("Copyright footer noise");

    const md = formatUrlCaptureMarkdown(extracted, "2026-12-25T05:00:00.000Z");
    expect(md).toContain('title: "A quieter way to launch"');
    expect(md).toContain('source_url: "https://example.org/field-notes"');
    expect(md).toContain('captured_at: "2026-12-25T05:00:00.000Z"');
    expect(md).toContain("visibility: private");
  });

  it("handles nested hidden elements cleanly", () => {
    const md = htmlToMarkdown(
      `<div style="display:none"><div>inner</div>still hidden</div><p>Visible text</p>`,
      "https://example.org/",
    );
    expect(md).toBe("Visible text");
  });
});

describe("POST /api/v1/capture/url (#5722)", () => {
  it("fails closed with 404 when capture.url flag is off", async () => {
    const offEnv = makeEnv();
    const resAnon = await fetchAndWait(
      app,
      makeReq(R.captureUrl, { body: { url: "https://example.org/a" } }),
      offEnv,
    );
    expect(resAnon.status).toBe(404);

    const { cookie } = await login(`url-off-${newId()}@x.com`, "member");
    const resAuthed = await fetchAndWait(
      app,
      makeReq(R.captureUrl, { cookie, body: { url: "https://example.org/a" } }),
      offEnv,
    );
    expect(resAuthed.status).toBe(404);
  });

  it("auto-creates Captures folder, saves private markdown artifact, and supports Library root (null)", async () => {
    const onEnv = makeEnv(FLAG_ON);
    const email = `url-cap-${newId()}@x.com`;
    const { userId } = await login(email, "member");
    const user = await getUser(onEnv, userId);
    expect(user).not.toBeNull();

    const fakeFetch: typeof fetch = async () =>
      new Response(
        `<html><head><title>Test Capture</title></head><body><article><h1>Test Capture</h1><p>This is clean captured article text with enough length to select the article region properly.</p></article></body></html>`,
        {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        },
      );

    // 1. Default omitted folderId -> auto-creates top-level Captures folder.
    const saved = await capturePublicUrl(
      onEnv,
      user!,
      { url: "https://example.org/post" },
      undefined,
      Date.UTC(2026, 11, 25, 5, 0, 0),
      fakeFetch,
    );
    expect(UrlCaptureResultSchema.parse(saved)).toMatchObject({
      title: "Test Capture",
      sourceDomain: "example.org",
      folderName: "Captures",
      visibility: "private",
    });
    expect(saved.folderId).toBeTruthy();

    const art = await env.DB.prepare(
      "select visibility, folder_id, format from artifacts where id = ?1",
    )
      .bind(saved.id)
      .first<{
        visibility: string;
        folder_id: string | null;
        format: string;
      }>();
    expect(art).toEqual({
      visibility: "private",
      folder_id: saved.folderId,
      format: "markdown",
    });

    // 2. Second save reuses the existing Captures folder (no duplicate).
    const saved2 = await capturePublicUrl(
      onEnv,
      user!,
      { url: "https://example.org/post-2" },
      undefined,
      Date.UTC(2026, 11, 25, 5, 1, 0),
      fakeFetch,
    );
    expect(saved2.folderId).toBe(saved.folderId);

    // 3. Explicit folderId: null -> Library root.
    const savedRoot = await capturePublicUrl(
      onEnv,
      user!,
      { url: "https://example.org/root-post", folderId: null },
      undefined,
      Date.UTC(2026, 11, 25, 5, 2, 0),
      fakeFetch,
    );
    expect(savedRoot.folderId).toBeNull();
    expect(savedRoot.folderName).toBe("Library");
  });

  it("blocks SSRF via the HTTP route and forbids guests", async () => {
    const onEnv = makeEnv(FLAG_ON);
    const member = await login(`url-m-${newId()}@x.com`, "member");
    const guest = await login(`url-g-${newId()}@x.com`, "guest");

    const ssrfRes = await fetchAndWait(
      app,
      makeReq(R.captureUrl, {
        cookie: member.cookie,
        body: { url: "http://127.0.0.1/secret" },
      }),
      onEnv,
    );
    expect(ssrfRes.status).toBe(400);
    const ssrfJson = (await ssrfRes.json()) as { error?: { code?: string } };
    expect(ssrfJson.error?.code).toBe("ssrf_blocked");

    const guestRes = await fetchAndWait(
      app,
      makeReq(R.captureUrl, {
        cookie: guest.cookie,
        body: { url: "https://example.org/post" },
      }),
      onEnv,
    );
    expect(guestRes.status).toBe(403);
  });
});
