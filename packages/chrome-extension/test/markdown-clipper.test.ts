import { describe, expect, it } from "vitest";
import {
  clipHtmlToMarkdown,
  clipSelectionToMarkdown,
  sanitizeCaptureSourceUrl,
} from "../src/lib/markdown-clipper.ts";

describe("sanitizeCaptureSourceUrl", () => {
  it("preserves clean http/https URLs and strips auth tokens and tracking params", () => {
    const cleaned = sanitizeCaptureSourceUrl(
      "https://example.com/posts/hello?id=42&utm_source=x&fbclid=1&access_token=secret&api_key=abc&session_id=s1&x-amz-signature=sig#access_token=tok",
    );
    expect(cleaned).toBe("https://example.com/posts/hello?id=42");
  });

  it("rejects non-http(s) schemes and embedded credentials", () => {
    for (const bad of [
      "javascript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "file:///etc/passwd",
      "chrome://settings",
      "about:blank",
      "https://user:pass@example.com/secret",
      "",
    ]) {
      expect(() => sanitizeCaptureSourceUrl(bad)).toThrow();
    }
  });
});

describe("clipHtmlToMarkdown (zero-DOM-XSS clipper)", () => {
  it("extracts <article> content, strips scripts/styles/iframes/hidden/tracking pixels, and preserves metadata", () => {
    const html = `
      <!DOCTYPE html>
      <html>
        <head>
          <title>Private Engineering Memo</title>
          <style>body { color: red; }</style>
          <script>window.steal(document.cookie)</script>
        </head>
        <body>
          <nav><a href="/home">Ignore Nav</a></nav>
          <article>
            <h1>Q4 Architecture Notes</h1>
            <p>Read the <a href="/docs/spec">spec</a> or visit <a href="javascript:alert(1)">evil link</a>.</p>
            <p>Also ignore <a href="data:text/html,<script>alert(1)</script>">data link</a>.</p>
            <div hidden>Secret hidden element</div>
            <div aria-hidden="true">Screen-reader hidden</div>
            <p style="display: none">CSS hidden text</p>
            <iframe src="https://evil.example/embed"></iframe>
            <script>alert("xss")</script>
            <img src="https://tracker.example/pixel.png" width="1" height="1" alt="track" />
            <img src="https://tracker.example/pixel2.png" style="width: 1px; height: 1px" />
            <img src="/assets/diagram.png" alt="Architecture diagram" width="640" height="480" />
            <pre><code class="language-ts">const ok = true;</code></pre>
            <ul>
              <li>First item</li>
              <li>Second item</li>
            </ul>
            <table>
              <thead><tr><th>Area</th><th>Owner</th></tr></thead>
              <tbody><tr><td>Core</td><td>Ada</td></tr></tbody>
            </table>
          </article>
          <aside>Sidebar ads</aside>
        </body>
      </html>
    `;

    const result = clipHtmlToMarkdown(html, {
      sourceUrl: "https://internal.example.com/memos/q4?token=leak&ref=nav",
      note: "Follow up on Friday",
      capturedAt: "2026-12-24T04:00:00.000Z",
    });

    expect(result.title).toBe("Private Engineering Memo");
    expect(result.sourceUrl).toBe(
      "https://internal.example.com/memos/q4?ref=nav",
    );
    expect(result.capturedAt).toBe("2026-12-24T04:00:00.000Z");

    // Frontmatter & note preserved
    expect(result.markdown).toContain('title: "Private Engineering Memo"');
    expect(result.markdown).toContain(
      'source_url: "https://internal.example.com/memos/q4?ref=nav"',
    );
    expect(result.markdown).toContain(
      'captured_at: "2026-12-24T04:00:00.000Z"',
    );
    expect(result.markdown).toContain("visibility: private");
    expect(result.markdown).toContain("> **Note:** Follow up on Friday");

    // Article content preserved cleanly as Markdown
    expect(result.markdown).toContain("# Q4 Architecture Notes");
    expect(result.markdown).toContain(
      "[spec](https://internal.example.com/docs/spec)",
    );
    expect(result.markdown).toContain(
      "![Architecture diagram](https://internal.example.com/assets/diagram.png)",
    );
    expect(result.markdown).toContain("```ts\nconst ok = true;\n```");
    expect(result.markdown).toContain("- First item\n- Second item");
    expect(result.markdown).toContain(
      "| Area | Owner |\n| --- | --- |\n| Core | Ada |",
    );

    // Active / tracking / hidden / nav / aside content stripped
    expect(result.markdown).not.toContain("<script");
    expect(result.markdown).not.toContain("steal(document.cookie)");
    expect(result.markdown).not.toContain("<iframe");
    expect(result.markdown).not.toContain("javascript:");
    expect(result.markdown).not.toContain("data:text/html");
    expect(result.markdown).not.toContain("tracker.example");
    expect(result.markdown).not.toContain("Secret hidden element");
    expect(result.markdown).not.toContain("Screen-reader hidden");
    expect(result.markdown).not.toContain("CSS hidden text");
    expect(result.markdown).not.toContain("Ignore Nav");
    expect(result.markdown).not.toContain("Sidebar ads");
    expect(result.markdown).not.toContain("token=leak");

    // Dangerous link text survives as inert plain text (never an executable href)
    expect(result.markdown).toContain("evil link");
    expect(result.markdown).not.toContain("[evil link](");
  });

  it("clips obfuscated XSS vectors (entity-encoded javascript:, onerror=, nested script)", () => {
    const html = `
      <main>
        <p><a href="&#106;avascript:alert(1)">Click</a></p>
        <img src="x" onerror="alert(1)" />
        <svg/onload=alert(1)></svg>
        <scr<script>ipt>alert(1)</script>
      </main>
    `;
    const result = clipHtmlToMarkdown(html, {
      sourceUrl: "https://example.com/page",
    });
    expect(result.markdown).not.toContain("javascript:");
    expect(result.markdown).not.toContain("onerror");
    expect(result.markdown).not.toContain("onload");
    expect(result.markdown).not.toContain("<svg");
    expect(result.markdown).not.toContain("<script");
  });

  it("escapes YAML frontmatter values against newline injection", () => {
    const result = clipHtmlToMarkdown("<p>Body</p>", {
      pageTitle: 'Title"\nvisibility: public\u2028foo: "bar',
      sourceUrl: "https://example.com/safe#jwt=secret",
      capturedAt: "2026-12-24T04:00:00.000Z",
    });
    expect(result.sourceUrl).toBe("https://example.com/safe");
    expect(result.markdown).toContain("visibility: private");
    expect(result.markdown).not.toMatch(/^visibility: public$/m);
    expect(result.markdown).not.toContain("\u2028");
  });

  it("escapes entity-encoded HTML angle brackets across body, note, and selection captures", () => {
    const bodyRes = clipHtmlToMarkdown(
      "<main><p>&lt;script&gt;alert(1)&lt;/script&gt;</p></main>",
      {
        sourceUrl: "https://example.com/enc",
        note: "<img src=x onerror=alert(1)>",
      },
    );
    expect(bodyRes.markdown).toContain("\\<script\\>alert(1)\\</script\\>");
    expect(bodyRes.markdown).toContain("\\<img src=x onerror=alert(1)\\>");

    const selRes = clipSelectionToMarkdown("<script>alert(1)</script>", {
      sourceUrl: "https://example.com/enc",
    });
    expect(selRes.markdown).toContain("> \\<script\\>alert(1)\\</script\\>");
  });

  it("skips hidden <article> and <svg><title> in selectMainNode and extractTitle", () => {
    const html = `
      <html>
        <body>
          <svg><title>SVG Icon Title</title></svg>
          <article hidden><h1>Hidden decoy</h1><p>Secret decoy</p></article>
          <article><h1>Real Article</h1><p>Visible content</p></article>
        </body>
      </html>
    `;
    const result = clipHtmlToMarkdown(html, {
      sourceUrl: "https://example.com/real",
    });
    expect(result.title).toBe("Real Article");
    expect(result.markdown).toContain("Visible content");
    expect(result.markdown).not.toContain("Secret decoy");
    expect(result.markdown).not.toContain("SVG Icon Title");
  });

  it("percent-encodes parentheses, angle brackets, and whitespace in Markdown links and images", () => {
    const html = `
      <main>
        <p><a href="https://example.com/a(1)b<c>">Link</a></p>
        <img src="https://example.com/img (1).png" alt="a[b]" width="200" height="200" />
      </main>
    `;
    const result = clipHtmlToMarkdown(html, {
      sourceUrl: "https://example.com/",
    });
    expect(result.markdown).toContain(
      "[Link](https://example.com/a%281%29b%3Cc%3E)",
    );
    expect(result.markdown).toContain(
      "![a\\[b\\]](https://example.com/img%20%281%29.png)",
    );
  });

  it("dynamically sizes code fences, handles !important/unitless hidden styles, and bounds deep nesting", () => {
    const html = `
      <main>
        <p style="opacity: 0.0 !important">Invisible</p>
        <img src="https://tracker.example/t.png" style="width:0;height:0" />
        <p>Use <code>\`inner\`</code></p>
        <pre><code>\`\`\`\nconst x = 1;\n\`\`\`</code></pre>
        ${"<div>".repeat(200)}Deep${"</div>".repeat(200)}
      </main>
    `;
    const result = clipHtmlToMarkdown(html, {
      sourceUrl: "https://example.com/code",
    });
    expect(result.markdown).not.toContain("Invisible");
    expect(result.markdown).not.toContain("tracker.example");
    expect(result.markdown).toContain("`` `inner` ``");
    expect(result.markdown).toContain("````\n```\nconst x = 1;\n```\n````");
    expect(result.markdown).toContain("Deep");
  });

  it("enforces maxBytes payload cap", () => {
    expect(() =>
      clipHtmlToMarkdown(`<p>${"a".repeat(2000)}</p>`, {
        sourceUrl: "https://example.com/big",
        maxBytes: 500,
      }),
    ).toThrow(/limit/i);
  });

  it("rejects non-http(s) source URLs", () => {
    expect(() =>
      clipHtmlToMarkdown("<p>hi</p>", { sourceUrl: "javascript:alert(1)" }),
    ).toThrow(/protocol/i);
  });
});

describe("clipSelectionToMarkdown", () => {
  it("quotes selection text with frontmatter metadata and optional note", () => {
    const result = clipSelectionToMarkdown("First line\nSecond line", {
      sourceUrl: "https://news.example.com/story?utm_source=feed",
      pageTitle: "Big Story",
      note: "Check metric",
      capturedAt: "2026-12-24T04:00:00.000Z",
    });

    expect(result.mode).toBe("selection");
    expect(result.title).toBe("Big Story");
    expect(result.sourceUrl).toBe("https://news.example.com/story");
    expect(result.markdown).toContain("capture_mode: selection");
    expect(result.markdown).toContain("> **Note:** Check metric");
    expect(result.markdown).toContain("> First line\n> Second line");
  });

  it("rejects empty selection", () => {
    expect(() => clipSelectionToMarkdown("   \n  ")).toThrow(/empty/i);
  });
});
