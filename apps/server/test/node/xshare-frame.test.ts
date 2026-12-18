import type { OnBehalfOf } from "@oa/auth-core/sharing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  frameHeaders,
  frameTicket,
  serveFrame,
} from "../../src/content/xshare.js";
import { renderStatic } from "../../src/content/xshare-render.js";
import type { Env } from "../../src/env.js";
import { ApiError } from "../../src/http/errors.js";
import { redact } from "../../src/log.js";
import { servePdfPreview } from "../../src/page-reads/xshare-pdf.js";

const { loadFrame, loadFrameFile } = vi.hoisted(() => ({
  loadFrame: vi.fn(),
  loadFrameFile: vi.fn(),
}));
vi.mock("../../src/services/xshare-frame.js", () => ({
  loadFrame,
  loadFrameFile,
}));

const env = {
  ENVIRONMENT: "production",
  HOSTED: "1",
  APP_HOST: "bob.example.com",
  CONTENT_HOST: "bob.content.example.com",
  CONTENT_SIGNING_KEY: "test-only-".repeat(4),
  FLAG_OVERRIDES: "sharing.cross_instance=true",
} as Env;
const uid = "123456789ABCDEFG";
const id = "RSTUVWXYZ2345678";
const enc = (s: string) => new TextEncoder().encode(s);
const source = enc("<h1>Shared privately</h1>");
const file = { path: "index.html", type: "text/html", size: source.length };
const fixture = {
  issuer: "https://alice.example.com",
  epoch: 2,
  rev: 3,
  version: 4,
  network: false,
  entry: file.path,
  files: [file],
};
const open = (url: string, override: Partial<Env> = {}, dest = "iframe") =>
  serveFrame(
    { ...env, ...override },
    new Request(url, { headers: { "sec-fetch-dest": dest } }),
  );
const mint = async () => (await frameTicket(env, uid, id)).url;
const missing = { code: "not_found" };
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-13T04:30:00Z"));
  loadFrame.mockReset().mockResolvedValue(fixture);
  loadFrameFile.mockReset().mockResolvedValue(source);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("remote frame capability", () => {
  it("binds the ticket to the content host, reauthorizes each request and redacts paths", async () => {
    const { url, version } = await frameTicket(env, uid, id);
    expect(version).toBe(fixture.version);
    expect(url).toMatch(/^https:\/\/bob\.content\.example\.com\/xv1\//);
    expect(redact(new URL(url).pathname)).toBe("<path>");
    for (let n = 0; n < 2; n++)
      expect(await (await open(url)).text()).toContain(
        "<h1>Shared privately</h1>",
      );
    expect(loadFrame).toHaveBeenCalledTimes(3);
    expect(loadFrameFile).toHaveBeenCalledTimes(2);
    expect(loadFrameFile).toHaveBeenCalledWith(
      env,
      uid,
      id,
      3,
      4,
      "index.html",
      false,
      2,
      undefined,
    );
  });

  it("passes the execution context to both live member checks", async () => {
    const url = await mint();
    const ctx = { waitUntil: vi.fn() };
    await serveFrame(
      env,
      new Request(url, { headers: { "sec-fetch-dest": "iframe" } }),
      ctx,
    );
    expect(loadFrame).toHaveBeenLastCalledWith(env, uid, id, ctx);
    expect(loadFrameFile).toHaveBeenLastCalledWith(
      env,
      uid,
      id,
      3,
      4,
      "index.html",
      false,
      2,
      ctx,
    );
  });

  it("refuses other hosts, query strings, document loads, edits and expiry", async () => {
    const url = await mint();
    const wrong = url.replace(uid, id);
    for (const test of [
      wrong,
      `${url}?dl=1`,
      url.replace("bob.content", "bob"),
      url.replace(id, uid),
      url.replace(".2.3.4.0.", ".2.3.4.1."),
      `${url.slice(0, -2)}!?`,
    ])
      await expect(open(test)).rejects.toMatchObject(missing);
    await expect(open(url, {}, "document")).rejects.toMatchObject(missing);
    await expect(
      open(url, { APP_HOST: "other.example.com" }),
    ).rejects.toMatchObject(missing);
    await expect(
      open(url, { CONTENT_HOST: env.APP_HOST }),
    ).rejects.toMatchObject(missing);
    await expect(open(url, { HOSTED: undefined })).rejects.toMatchObject(
      missing,
    );
    vi.advanceTimersByTime(60000);
    await expect(open(url)).rejects.toMatchObject(missing);
    expect(loadFrame).toHaveBeenCalledTimes(1);
    expect(loadFrameFile).not.toHaveBeenCalled();
  });

  it.each([
    { epoch: 3 },
    { rev: 4 },
    { version: 5 },
    { network: true },
    { issuer: "https://bob.content.example.com" },
  ])("invalidates old frames on %j", async (change) => {
    const url = await mint();
    loadFrame.mockResolvedValue({ ...fixture, ...change });
    await expect(open(url)).rejects.toMatchObject(missing);
    expect(loadFrameFile).not.toHaveBeenCalled();
  });

  it("refuses after revocation even if an old grant remains in the inbox", async () => {
    const url = await mint();
    loadFrameFile.mockRejectedValue(new ApiError("not_found", "Not found"));
    await expect(open(url)).rejects.toMatchObject(missing);
  });

  it("never inherits CORS, cookies, navigation or scripts from local content", () => {
    const headers = new Headers({
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Credentials": "true",
      "Set-Cookie": "s=1",
      "Content-Security-Policy": "sandbox allow-scripts",
    });
    frameHeaders(env, headers);
    for (const key of [
      "access-control-allow-origin",
      "access-control-allow-credentials",
      "set-cookie",
    ])
      expect(headers.get(key)).toBeNull();
    expect(headers.get("cache-control")).toBe("private, no-store");
    expect(headers.get("referrer-policy")).toBe("no-referrer");
    expect(headers.get("x-dns-prefetch-control")).toBe("off");
    expect(headers.get("x-content-type-options")).toBe("nosniff");
    expect(headers.get("content-security-policy")).toBe(
      "sandbox; default-src 'none'; script-src 'none'; connect-src 'none'; img-src data:; font-src data:; media-src data:; style-src 'unsafe-inline'; frame-src 'none'; worker-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors https://bob.example.com",
    );
  });
});

const render = (text: string, path = file.path, type = file.type) => {
  const data = enc(text);
  return renderStatic(
    { entry: path, files: [{ path, type, size: data.length }] },
    async () => data,
  );
};
describe("static remote rendering", () => {
  it.each([false, true])(
    "drops cross-origin and active channels with consent %s",
    async (network) => {
      const data =
        enc(`<!doctype html><meta http-equiv=refresh content="0;url=https://bad.example">
    <base href="https://bad.example/"><link rel="preload" href="foo"><style>@import "https://bad.example";</style>
    <p style="background:url(//bad.example)" onclick="evil()">hello <a href="https://bad.example" ping="/leak">world</a></p>
    <form action="https://bad.example"><input autofocus></form><embed src="/evil"><iframe srcdoc="<script>evil()</script>"></iframe>
    <svg><foreignObject><p>evil</p></foreignObject></svg><math><mtext>evil</mtext></math>
    <script>fetch('https://bad.example')</script>
    <img src="https://bad.example" alt="safe" onerror="evil()"><img src="data:image/svg+xml;base64,PHN2Zy8+" alt="safe">
    <img src="../private.png"><img src="file:///tmp"><img src="//bad.example"><img src="http://127.0.0.1">
    <video src="//bad.example"></video>`);
      const fetch = vi.fn();
      vi.stubGlobal("fetch", fetch);
      loadFrame.mockResolvedValue({
        ...fixture,
        network,
        files: [{ ...file, size: data.length }],
      });
      loadFrameFile.mockResolvedValue(data);
      const html = await (await open(await mint())).text();
      expect(html).toContain("<p>hello world</p>");
      expect(html).not.toMatch(
        /evil|bad\.example|127\.0\.0\.1|<script|<iframe|<video|<svg|<math|<form|<input|<img|<base|@import|<link|refresh|src=|href=/i,
      );
      expect(fetch).not.toHaveBeenCalled();
      expect(loadFrameFile).toHaveBeenCalledOnce();
    },
  );

  it("loads only the exact manifest path and inlines a signature-checked raster", async () => {
    const data = enc(
      '<img src="./logo.png" alt="&quot; onerror=&quot;bad"><img src="absent.png"><img src="bad.png">',
    );
    const logo = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    const img = {
      path: "assets/logo.png",
      type: "image/png",
      size: logo.length,
    };
    const read = vi.fn(async (path: string) =>
      path === img.path
        ? logo
        : path.endsWith("bad.png")
          ? enc("notapng!")
          : data,
    );
    const html = await renderStatic(
      {
        entry: "assets/index.html",
        files: [
          { ...file, path: "assets/index.html", size: data.length },
          img,
          { ...img, path: "assets/bad.png" },
        ],
      },
      read,
    );
    expect(read.mock.calls.map(([p]) => p)).toEqual([
      "assets/index.html",
      img.path,
      "assets/bad.png",
    ]);
    expect(html).toContain(
      'alt="&quot; onerror=&quot;bad" src="data:image/png;base64,iVBORw0KGgo="',
    );
    expect(html.match(/<img/g)).toHaveLength(1);
  });

  it("renders Markdown and code with literal markup escaped, never native PDF", async () => {
    const markdown = await render(
      "# hello\n\n[Link](https://bad.example)\n\n<script>hi</script>",
      "notes.md",
      "text/markdown",
    );
    expect(markdown).toContain("<h1>hello</h1>");
    expect(markdown).toContain("&lt;script&gt;hi&lt;/script&gt;");
    expect(markdown).not.toContain("bad.example");
    expect(await render("<img src=x>", "index.ts", "text/plain")).toContain(
      "<pre><code>&lt;img src=x&gt;</code></pre>",
    );
    expect(await render("%PDF", "test.pdf", "application/pdf")).toContain(
      "static preview",
    );
    expect(
      await render("<div id=root></div><script src=page.js></script>"),
    ).toContain("static preview");
  });

  it("refuses traversal, duplicate manifest entries, excess and mismatched sizes", async () => {
    const read = vi.fn(async () => source);
    for (const extra of [
      { ...file, path: "../x" },
      { ...file, path: "%2e%2e/x" },
      file,
      { ...file, path: "big", size: 25 * 1024 * 1024 },
    ])
      await expect(
        renderStatic({ entry: file.path, files: [file, extra] }, read),
      ).rejects.toMatchObject(missing);
    expect(read).not.toHaveBeenCalled();
    await expect(
      renderStatic({ entry: file.path, files: [{ ...file, size: 1 }] }, read),
    ).rejects.toMatchObject(missing);
  });
});

describe("server PDF previews", () => {
  const read = {
    v: 1,
    type: "OnBehalfOf",
    iss: "https://bob.example.com",
    aud: fixture.issuer,
    kid: "a".repeat(16),
    iat: 1797120000,
    nonce: "b".repeat(22),
    grant: id,
    rev: 3,
    artifact: id,
    subject: "bob@example.com",
    agent: null,
    op: "read",
    version: null,
    path: null,
  } as const satisfies OnBehalfOf;
  const bytes = enc("RIFF1234WEBP");
  const metadata = {
    etag: "f".repeat(32),
    customMetadata: { by: "server", v: "4" },
    httpMetadata: { contentType: "image/webp" },
    size: bytes.length,
  };
  const r2 = (head: unknown, get: unknown) =>
    ({
      ...env,
      FILES: {
        head: vi.fn(async () => head),
        get: vi.fn(async () => ({
          ...metadata,
          ...(get as object),
          body: new Response(bytes).body,
        })),
      },
    }) as unknown as Env;
  const manifest = async (env: Env) =>
    (await servePdfPreview(env, read, 4)).json<
      Parameters<typeof renderStatic>[0]
    >();
  const fileRequest = (path: string): OnBehalfOf => ({
    ...read,
    op: "file",
    version: 4,
    path,
  });
  it("uses only the existing current-version server preview, without launching a browser", async () => {
    const env = r2(metadata, metadata);
    const data = await manifest(env);
    const html = await renderStatic(data, async (path) => {
      const response = await servePdfPreview(env, fileRequest(path), 4);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      return new Uint8Array(await response.arrayBuffer());
    });
    expect(env.FILES.get).toHaveBeenCalledWith(`thumbs/${id}.webp`);
    expect(html).toContain("PDF preview");
    expect(html).toContain("data:image/webp;base64,");
    expect(html).not.toContain(metadata.etag);
  });
  it.each([
    null,
    { ...metadata, customMetadata: { by: "client", v: "4" } },
    { ...metadata, customMetadata: { by: "server", v: "3" } },
    { ...metadata, httpMetadata: { contentType: "image/svg+xml" } },
  ])("never forwards a missing or untrusted capture", async (obj) => {
    const env = r2(obj, metadata);
    const data = await manifest(env);
    const html = await renderStatic(data, vi.fn());
    expect(html).toContain("static preview");
    await expect(
      servePdfPreview(env, fileRequest(data.entry), 4),
    ).rejects.toMatchObject(missing);
  });
  it("rechecks ETag and version on file when a new capture raced the read", async () => {
    for (const changed of [
      { etag: "e".repeat(32) },
      { customMetadata: { by: "server", v: "5" } },
    ]) {
      const env = r2(metadata, changed);
      await expect(
        servePdfPreview(env, fileRequest((await manifest(env)).entry), 4),
      ).rejects.toMatchObject(missing);
    }
  });
});
