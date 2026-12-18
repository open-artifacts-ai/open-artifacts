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

  it("handles out-of-range numeric entities like &#99999999; without throwing RangeError", () => {
    expect(() =>
      isDangerousUrl("&#99999999;javascript:alert(1)"),
    ).not.toThrow();
    expect(() =>
      isDangerousUrl("&#x999999999999;https://example.com"),
    ).not.toThrow();
    expect(isDangerousUrl("https://example.com/&#99999999;")).toBe(false);
  });

  it("allows safe https, mailto, relative, and raster data:image URLs", () => {
    expect(isDangerousUrl("https://example.com/path")).toBe(false);
    expect(isDangerousUrl("mailto:user@example.com")).toBe(false);
    expect(isDangerousUrl("/relative/path")).toBe(false);
    expect(isDangerousUrl("data:image/png;base64,iVBORw0KGgo=")).toBe(false);
    expect(isDangerousUrl("data:image/jpeg;base64,AAAA")).toBe(false);
    expect(isDangerousUrl("data:image/webp,AAAA")).toBe(false);
    expect(isDangerousUrl("data:image/avif;base64,AAAA")).toBe(false);
  });

  it("catches leading-zero numeric entities and enforces strict data: allowlist", () => {
    expect(isDangerousUrl("&#0000000106;avascript:alert(1)")).toBe(true);
    expect(isDangerousUrl("&#x00000006a;avascript:alert(1)")).toBe(true);
    expect(isDangerousUrl("data:application/xml,<x/>")).toBe(true);
    expect(isDangerousUrl("data:text/xml,<x/>")).toBe(true);
    expect(isDangerousUrl("data:text/plain,hello")).toBe(true);
    expect(isDangerousUrl("data:image/svg+xml;base64,PHN2Zz4=")).toBe(true);
    expect(isDangerousUrl("data:image/png;base64,iVBORw0KGgo=")).toBe(false);
  });
});

describe("sanitizeCss", () => {
  it("strips CSS comments, decodes backslash escapes, strips @import, nested expression(), behavior:, -moz-binding:, dangerous url(), and </style breakouts", () => {
    // Nested parentheses in expression()
    expect(
      sanitizeCss("width: expression((1 + alert(1))); color: red;"),
    ).not.toContain("expression");

    // Backslash-escaped javascript: URL
    const escapedJs = sanitizeCss("background: url(\\6a avascript:alert(1));");
    expect(escapedJs.toLowerCase()).not.toContain("javascript:");
    expect(escapedJs).toContain("url()");

    // Comment-split javascript: URL and @import
    expect(
      sanitizeCss("background: url(/*x*/javascript:alert(1));").toLowerCase(),
    ).not.toContain("javascript:");
    expect(
      sanitizeCss(
        '@import url("https://evil.example/a.css"); body { color: red; }',
      ),
    ).not.toContain("@import");
    expect(
      sanitizeCss("@\\69 mport 'https://evil.example/a.css';"),
    ).not.toContain("evil.example");

    // data:image/svg+xml in url()
    expect(
      sanitizeCss(
        'background: url("data:image/svg+xml,<svg onload=alert(1)>");',
      ).toLowerCase(),
    ).not.toContain("svg+xml");

    // behavior and -moz-binding
    expect(sanitizeCss("behavior: url(xss.htc); color: blue;")).not.toContain(
      "behavior",
    );
    expect(
      sanitizeCss("-moz-binding: url(http://evil/x.xml#xss); color: blue;"),
    ).not.toContain("-moz-binding");

    // </style breakout (case-insensitive)
    const breakout = sanitizeCss(
      "body { color: red; } </StYlE><script>alert(1)</script>",
    );
    expect(breakout.toLowerCase()).not.toContain("</style");
  });

  it("defeats double-escaped backslashes, reassembled @import, and image-set() javascript URLs", () => {
    // Double-escaped backslash in @import
    const dblImport = sanitizeCss(
      '@\\5c 69 mport "https://evil.example/a.css";',
    );
    expect(dblImport.toLowerCase()).not.toContain("@import");
    expect(dblImport).not.toContain("evil.example");

    // Double-escaped backslash in url()
    const dblUrl = sanitizeCss("background: url(\\5c 6a avascript:alert(1));");
    expect(dblUrl.toLowerCase()).not.toContain("javascript:");
    expect(dblUrl).toContain("url()");

    // Token reassembly via expression() removal
    const reassembled = sanitizeCss(
      '@expression()import "https://evil.example/a.css"; body { color: green; }',
    );
    expect(reassembled.toLowerCase()).not.toContain("@import");
    expect(reassembled).not.toContain("evil.example");
    expect(reassembled).toContain("color: green");

    // image-set() and -webkit-image-set() with dangerous URLs
    const imgSet = sanitizeCss(
      'background-image: image-set("javascript:alert(1)" 1x);',
    );
    expect(imgSet.toLowerCase()).not.toContain("javascript:");
    expect(imgSet).toContain("image-set()");

    const webkitImgSet = sanitizeCss(
      "background-image: -webkit-image-set('javascript:alert(1)' 1x);",
    );
    expect(webkitImgSet.toLowerCase()).not.toContain("javascript:");
    expect(webkitImgSet).toContain("-webkit-image-set()");
  });

  it("defeats EOF-unclosed @import, EOF-unclosed/trailing-modifier url()/image-set(), and 2048-backslash expression()@import reassembly", () => {
    // 1. EOF-unclosed quoted @import
    const unclosedImport = sanitizeCss('@import "https://evil.example/a.css');
    expect(unclosedImport.toLowerCase()).not.toContain("@import");
    expect(unclosedImport).not.toContain("evil.example");

    const unclosedSingleImport = sanitizeCss(
      "@import 'https://evil.example/a.css",
    );
    expect(unclosedSingleImport.toLowerCase()).not.toContain("@import");
    expect(unclosedSingleImport).not.toContain("evil.example");

    // 2. EOF-unclosed quoted url(), data:image/svg+xml url(), and trailing URL modifier
    const unclosedJsUrl = sanitizeCss('background: url("javascript:alert(1)');
    expect(unclosedJsUrl.toLowerCase()).not.toContain("javascript:");
    expect(unclosedJsUrl).toContain("url()");

    const unclosedSvgUrl = sanitizeCss(
      'background: url("data:image/svg+xml;base64,PHN2Zz4=',
    );
    expect(unclosedSvgUrl.toLowerCase()).not.toContain("svg+xml");
    expect(unclosedSvgUrl).toContain("url()");

    const trailingModUrl = sanitizeCss(
      'background: url("javascript:alert(1)" foo);',
    );
    expect(trailingModUrl.toLowerCase()).not.toContain("javascript:");
    expect(trailingModUrl).toContain("url()");

    // Unclosed quote in image-set()
    const unclosedImgSet = sanitizeCss(
      'background-image: image-set("javascript:alert(1)',
    );
    expect(unclosedImgSet.toLowerCase()).not.toContain("javascript:");
    expect(unclosedImgSet).toContain("image-set()");

    // 3. 2048-backslash expression() reassembly after backslash strip
    const deepBackslashReassembly = sanitizeCss(
      `@ex${"\\".repeat(2048)}pression()import "https://evil.example/a.css"; body { color: blue; }`,
    );
    expect(deepBackslashReassembly.toLowerCase()).not.toContain("@import");
    expect(deepBackslashReassembly).not.toContain("evil.example");
    expect(deepBackslashReassembly).toContain("color: blue");
  });
});

describe("sanitizeDocument (DOM)", () => {
  it("strips scripts, noscript, iframe, object, embed, base, math, SVG animation/use/foreignObject, and meta refresh", () => {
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
          <math><mtext><img src="x" onerror="alert(1)"></mtext></math>
          <svg>
            <a href="https://safe.example">
              <animate attributeName="href" to="javascript:alert(1)"></animate>
              <set attributeName="onmouseover" to="alert(1)"></set>
              <animateTransform attributeName="transform"></animateTransform>
              <animateMotion path="M0,0"></animateMotion>
            </a>
            <foreignObject><script>alert(1)</script></foreignObject>
            <use href="data:image/svg+xml,<svg onload=alert(1)>"></use>
          </svg>
        </body>
      </html>`);

    sanitizeDocument(doc);

    expect(doc.querySelectorAll("script").length).toBe(0);
    expect(doc.querySelectorAll("noscript").length).toBe(0);
    expect(doc.querySelectorAll("iframe").length).toBe(0);
    expect(doc.querySelectorAll("object").length).toBe(0);
    expect(doc.querySelectorAll("embed").length).toBe(0);
    expect(doc.querySelectorAll("base").length).toBe(0);
    expect(doc.querySelectorAll("math").length).toBe(0);
    expect(doc.querySelectorAll("animate").length).toBe(0);
    expect(doc.querySelectorAll("set").length).toBe(0);
    expect(doc.querySelectorAll("animatetransform").length).toBe(0);
    expect(doc.querySelectorAll("animatemotion").length).toBe(0);
    expect(doc.querySelectorAll("foreignobject").length).toBe(0);
    expect(doc.querySelectorAll("use").length).toBe(0);
    expect(doc.querySelectorAll('meta[http-equiv="refresh"]').length).toBe(0);
    expect(doc.querySelectorAll('meta[http-equiv="REFRESH"]').length).toBe(0);
    expect(doc.querySelectorAll('link[rel="modulepreload"]').length).toBe(0);
    expect(doc.querySelectorAll('link[as="script"]').length).toBe(0);
    expect(doc.querySelector("h1")?.textContent).toBe("Hello");
  });

  it("strips <template> elements and their nested scripts/handlers", () => {
    const doc = parseDom(`<!DOCTYPE html>
      <html><body>
        <template><script>alert(1)</script><img src="x" onerror="alert(1)"></template>
        <p>Safe</p>
      </body></html>`);
    sanitizeDocument(doc);
    expect(doc.querySelectorAll("template").length).toBe(0);
    expect(doc.documentElement.outerHTML.toLowerCase()).not.toContain(
      "<template",
    );
    expect(doc.documentElement.outerHTML.toLowerCase()).not.toContain(
      "alert(1)",
    );
    expect(doc.querySelector("p")?.textContent).toBe("Safe");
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
});

describe("sanitizeHtmlString (state-machine tokenizer)", () => {
  it("defeats quoted '>' in attributes, '/' separators, </style> breakout, <math>, SVG <animate>, comments, CDATA, and out-of-range entities", () => {
    const dirty = `<!DOCTYPE html>
      <html>
        <head>
          <meta http-equiv="refresh" content="0;url=https://evil.example">
          <script type="module">alert(2)</script>
          <style>body { color: red; background: url(\\6a avascript:alert(1)); } @import "https://evil.example/x.css";</style>
        </head>
        <body onload="evil()">
          <!-- comment <script>alert(1)</script> -->
          <![CDATA[<script>alert(1)</script>]]>
          <img title=">" onerror="alert(1)" src="https://safe.example/a.png">
          <svg/onload=alert(1)><animate attributeName="href" to="javascript:alert(1)"></animate></svg>
          <a/href="javascript:alert(3)" onclick="x()">Bad</a>
          <a href="&#99999999;">Entity</a>
          <a href="https://safe.example">Safe</a>
          <math><mtext><img src=x onerror=alert(1)></mtext></math>
          <iframe src="https://evil.example"></iframe>
        </body>
      </html>`;

    const clean = sanitizeHtmlString(dirty);
    const lower = clean.toLowerCase();
    expect(lower).not.toContain("<script");
    expect(lower).not.toContain("<iframe");
    expect(lower).not.toContain("<math");
    expect(lower).not.toContain("<animate");
    expect(lower).not.toContain("http-equiv");
    expect(lower).not.toContain("onload");
    expect(lower).not.toContain("onerror");
    expect(lower).not.toContain("onclick");
    expect(lower).not.toContain("javascript:");
    expect(lower).not.toContain("@import");
    expect(lower).not.toContain("<!--");
    expect(lower).not.toContain("<![cdata[");
    expect(clean).toContain('href="https://safe.example"');
    expect(clean).toContain('src="https://safe.example/a.png"');
  });

  it("defeats <style/> self-closing bypass, <template>, leading-zero entities, and non-image data: URLs", () => {
    const dirty = `<!DOCTYPE html>
      <html>
        <head>
          <style/>@import "https://evil.example/a.css"; background: url(javascript:alert(1));</style>
        </head>
        <body>
          <template><script>alert(1)</script><img src="x" onerror="alert(1)"></template>
          <a href="&#0000000106;avascript:alert(1)">Bad1</a>
          <a href="&#x00000006a;avascript:alert(1)">Bad2</a>
          <a href="data:application/xml,<x/>">Bad3</a>
          <a href="data:text/xml,<x/>">Bad4</a>
          <img src="data:image/png;base64,iVBORw0KGgo=" alt="ok">
        </body>
      </html>`;

    const clean = sanitizeHtmlString(dirty);
    const lower = clean.toLowerCase();
    expect(lower).not.toContain("@import");
    expect(lower).not.toContain("evil.example");
    expect(lower).not.toContain("javascript:");
    expect(lower).not.toContain("<template");
    expect(lower).not.toContain("<script");
    expect(lower).not.toContain("onerror");
    expect(lower).not.toContain("alert(1)");
    expect(lower).not.toContain("application/xml");
    expect(lower).not.toContain("text/xml");
    expect(clean).toContain('src="data:image/png;base64,iVBORw0KGgo="');
  });

  it("decodes HTML entities inside <svg><style> before CSS sanitization", () => {
    const dirty = `<svg><style>@&#x69;mport "https://evil.example/a.css"; body { color: green; }</style></svg>`;
    const clean = sanitizeHtmlString(dirty);
    expect(clean.toLowerCase()).not.toContain("@import");
    expect(clean).not.toContain("evil.example");
    expect(clean).toContain("color: green");
  });
});

describe("captureDomDocument", () => {
  it("inlines stylesheets (escaping </style> breakouts) and raster images, resolves relative links, and strips scripts without mutating live DOM", async () => {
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
        return new Response(
          "body { color: #222; } /* </style><script>alert(1)</script> */ </STYLE><script>alert(2)</script>",
          {
            status: 200,
            headers: { "Content-Type": "text/css" },
          },
        );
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
    // Only the real closing </style> tag should exist — no breakout inside CSS
    expect(captured.html.toLowerCase().match(/<\/style>/g)?.length).toBe(1);
    // Original live document must remain untouched
    expect(doc.querySelectorAll("script").length).toBe(1);
  });

  it("only inlines images matching SAFE_DATA_IMAGE_RE (skips image/svg+xml and image/x-icon)", async () => {
    const doc = parseDom(
      `<!DOCTYPE html>
      <html>
        <body>
          <img id="png" src="/ok.png">
          <img id="svg" src="/bad.svg">
          <img id="ico" src="/favicon.ico">
        </body>
      </html>`,
      "https://blog.example.com/",
    );

    const fakeFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/ok.png")) {
        return new Response(new Uint8Array([137, 80, 78, 71]), {
          status: 200,
          headers: { "Content-Type": "image/png" },
        });
      }
      if (url.endsWith("/bad.svg")) {
        return new Response("<svg onload=alert(1)/>", {
          status: 200,
          headers: { "Content-Type": "image/svg+xml" },
        });
      }
      if (url.endsWith("/favicon.ico")) {
        return new Response(new Uint8Array([0, 0, 1, 0]), {
          status: 200,
          headers: { "Content-Type": "image/x-icon" },
        });
      }
      return new Response(null, { status: 404 });
    };

    const captured = await captureDomDocument(doc, {
      baseUrl: "https://blog.example.com/",
      fetchFn: fakeFetch,
    });

    expect(captured.html).toContain("data:image/png;base64,");
    expect(captured.html).not.toContain("data:image/svg+xml");
    expect(captured.html).not.toContain("data:image/x-icon");
    expect(captured.html).toContain('src="https://blog.example.com/bad.svg"');
    expect(captured.html).toContain(
      'src="https://blog.example.com/favicon.ico"',
    );
  });
});
