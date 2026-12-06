import { Window } from "happy-dom";
import { describe, expect, it } from "vitest";
import { captureDomDocument } from "../src/lib/dom-capture.ts";
import {
  isDangerousUrl,
  sanitizeCss,
  sanitizeDocument,
  sanitizeHtmlString,
} from "../src/lib/dom-sanitizer.ts";

function parseDom(html: string, url = "https://example.com/page"): Document {
  const win = new Window({ url });
  win.document.write(html);
  win.document.close();
  return win.document as unknown as Document;
}

describe("isDangerousUrl", () => {
  it("flags javascript:, vbscript:, and executable data: URLs", () => {
    expect(isDangerousUrl("javascript:alert(1)")).toBe(true);
    expect(isDangerousUrl("  JaVaScRiPt:alert(1)")).toBe(true);
    expect(isDangerousUrl("java\tscript:alert(1)")).toBe(true);
    expect(isDangerousUrl("&#106;avascript:alert(1)")).toBe(true);
    expect(isDangerousUrl("vbscript:msgbox(1)")).toBe(true);
    expect(isDangerousUrl("data:text/html,<script>alert(1)</script>")).toBe(
      true,
    );
    expect(isDangerousUrl("data:image/svg+xml,<svg onload=alert(1)>")).toBe(
      true,
    );
  });

  it("allows safe https, mailto, relative, and raster data:image URLs", () => {
    expect(isDangerousUrl("https://example.com/path")).toBe(false);
    expect(isDangerousUrl("mailto:user@example.com")).toBe(false);
    expect(isDangerousUrl("/relative/path")).toBe(false);
    expect(isDangerousUrl("data:image/png;base64,iVBORw0KGgo=")).toBe(false);
  });
});

describe("sanitizeDocument (DOM)", () => {
  it("strips scripts, noscript, iframe, object, embed, base, and meta refresh", () => {
    const doc = parseDom(`<!DOCTYPE html>
      <html>
        <head>
          <title>Safe Page</title>
          <base href="https://evil.example/">
          <meta http-equiv="refresh" content="0;url=https://evil.example/">
          <meta http-equiv="REFRESH" content="5">
          <script>window.__xss = true;</script>
          <script src="https://evil.example/a.js"></script>
          <link rel="modulepreload" href="/app.js">
          <link rel="preload" as="script" href="/bundle.js">
        </head>
        <body>
          <h1>Hello</h1>
          <noscript><meta http-equiv="refresh" content="0;url=https://evil.example"></noscript>
          <iframe src="https://evil.example" srcdoc="<script>alert(1)</script>"></iframe>
          <object data="https://evil.example/x.swf"></object>
          <embed src="https://evil.example/x.swf">
        </body>
      </html>`);

    sanitizeDocument(doc);

    expect(doc.querySelectorAll("script").length).toBe(0);
    expect(doc.querySelectorAll("noscript").length).toBe(0);
    expect(doc.querySelectorAll("iframe").length).toBe(0);
    expect(doc.querySelectorAll("object").length).toBe(0);
    expect(doc.querySelectorAll("embed").length).toBe(0);
    expect(doc.querySelectorAll("base").length).toBe(0);
    expect(doc.querySelectorAll('meta[http-equiv="refresh"]').length).toBe(0);
    expect(doc.querySelectorAll('meta[http-equiv="REFRESH"]').length).toBe(0);
    expect(doc.querySelectorAll('link[rel="modulepreload"]').length).toBe(0);
    expect(doc.querySelectorAll('link[as="script"]').length).toBe(0);
    expect(doc.querySelector("h1")?.textContent).toBe("Hello");
  });

  it("strips all on* event handlers and dangerous URL attributes while keeping safe content", () => {
    const doc = parseDom(`<!DOCTYPE html>
      <html><body>
        <a id="bad-link" href="javascript:alert(1)" onclick="alert(2)">Bad</a>
        <a id="good-link" href="https://example.com/ok" onmouseover="steal()">Good</a>
        <img id="bad-img" src="data:text/html,<script>1</script>" onerror="alert(3)">
        <img id="good-img" src="data:image/png;base64,AAAA" alt="ok">
        <form id="bad-form" action="vbscript:evil()"><button formaction="javascript:x()">Go</button></form>
      </body></html>`);

    sanitizeDocument(doc);

    const badLink = doc.getElementById("bad-link");
    expect(badLink?.getAttribute("href")).toBeNull();
    expect(badLink?.getAttribute("onclick")).toBeNull();

    const goodLink = doc.getElementById("good-link");
    expect(goodLink?.getAttribute("href")).toBe("https://example.com/ok");
    expect(goodLink?.getAttribute("onmouseover")).toBeNull();

    const badImg = doc.getElementById("bad-img");
    expect(badImg?.getAttribute("src")).toBeNull();
    expect(badImg?.getAttribute("onerror")).toBeNull();

    const goodImg = doc.getElementById("good-img");
    expect(goodImg?.getAttribute("src")).toBe("data:image/png;base64,AAAA");

    const badForm = doc.getElementById("bad-form");
    expect(badForm?.getAttribute("action")).toBeNull();
    expect(
      badForm?.querySelector("button")?.getAttribute("formaction"),
    ).toBeNull();
  });

  it("sanitizes CSS expressions and javascript: URLs in style tags and attributes", () => {
    expect(
      sanitizeCss("width: expression(alert(1)); color: red;"),
    ).not.toContain("expression");
    expect(
      sanitizeCss('background: url("javascript:alert(1)");'),
    ).not.toContain("javascript:");
  });
});

describe("sanitizeHtmlString (service worker fallback)", () => {
  it("strips nested scripts, meta refresh, on* handlers, and javascript: URLs", () => {
    const dirty = `<!DOCTYPE html>
      <html>
        <head>
          <meta http-equiv="refresh" content="0;url=https://evil.example">
          <scr<script>ipt>alert(1)</script>
          <script type="module">alert(2)</script>
        </head>
        <body onload="evil()">
          <a href="javascript:alert(3)" onclick="x()">Click</a>
          <a href="https://safe.example">Safe</a>
          <iframe src="https://evil.example"></iframe>
        </body>
      </html>`;

    const clean = sanitizeHtmlString(dirty);
    expect(clean.toLowerCase()).not.toContain("<script");
    expect(clean.toLowerCase()).not.toContain("<iframe");
    expect(clean.toLowerCase()).not.toContain("http-equiv");
    expect(clean.toLowerCase()).not.toContain("onload=");
    expect(clean.toLowerCase()).not.toContain("onclick=");
    expect(clean.toLowerCase()).not.toContain("javascript:");
    expect(clean).toContain('href="https://safe.example"');
  });
});

describe("captureDomDocument", () => {
  it("inlines stylesheets and raster images, resolves relative links, and strips scripts without mutating live DOM", async () => {
    const doc = parseDom(
      `<!DOCTYPE html>
      <html>
        <head>
          <title>Article Title</title>
          <link rel="stylesheet" href="/styles.css">
          <script>console.log("live");</script>
        </head>
        <body>
          <a href="/next">Next</a>
          <img src="/logo.png" alt="Logo" onerror="evil()">
        </body>
      </html>`,
      "https://blog.example.com/posts/1",
    );

    const fakeFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url === "https://blog.example.com/styles.css") {
        return new Response("body { color: #222; }", {
          status: 200,
          headers: { "Content-Type": "text/css" },
        });
      }
      if (url === "https://blog.example.com/logo.png") {
        return new Response(new Uint8Array([137, 80, 78, 71]), {
          status: 200,
          headers: { "Content-Type": "image/png" },
        });
      }
      return new Response(null, { status: 404 });
    };

    const captured = await captureDomDocument(doc, {
      baseUrl: "https://blog.example.com/posts/1",
      fetchFn: fakeFetch,
    });

    expect(captured.title).toBe("Article Title");
    expect(captured.html).toContain("body { color: #222; }");
    expect(captured.html).toContain("data:image/png;base64,iVBORw==");
    expect(captured.html).toContain('href="https://blog.example.com/next"');
    expect(captured.html).not.toContain("<script");
    expect(captured.html).not.toContain("onerror=");
    // Original live document must remain untouched
    expect(doc.querySelectorAll("script").length).toBe(1);
  });
});
