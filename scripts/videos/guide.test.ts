import { describe, expect, it } from "vitest";
import { renderGetStartedGuide, renderGuideHtml } from "./e2e/guide.ts";

describe("offline Get started guide renderer", () => {
  it("renders the real get-started.md with the Desktop download link and Picnic prompt", () => {
    const html = renderGetStartedGuide();
    expect(html).toContain("<title>Get started | Open Artifacts docs</title>");
    expect(html).toContain(
      '<a href="/download/">Download Open Artifacts Desktop</a>',
    );
    expect(html).toContain(
      "<blockquote><p>Publish a private page called Picnic on Open Artifacts. Make a checklist with sandwiches and a blanket. Send me the link.</p></blockquote>",
    );
    expect(html).toContain("prefers-color-scheme: dark");
    expect(html).not.toContain("<!-- Tutorial 1 video");
  });

  it("escapes raw HTML and strips untrusted or protocol-relative link URLs", () => {
    const html = renderGuideHtml(
      "---\ntitle: Demo <script>\n---\n\n[Click](javascript:alert(1)) [Evil](//evil.example/phish) **bold** `<tag>`",
    );
    expect(html).toContain("Demo &lt;script&gt;");
    expect(html).toContain('<a href="#">Click</a>');
    expect(html).toContain('<a href="#">Evil</a>');
    expect(html).toContain("<strong>bold</strong>");
    expect(html).toContain("<code>&lt;tag&gt;</code>");
    expect(html).not.toContain("javascript:");
    expect(html).not.toContain("evil.example");
  });
});
