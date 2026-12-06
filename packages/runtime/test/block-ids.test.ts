import { BLOCK_ID_RE } from "@oa/shared";
import { beforeEach, describe, expect, it } from "vitest";
import {
  closestBlockId,
  findBlockById,
  isValidBlockId,
  stampBlockIds,
} from "../src/block-ids.js";

beforeEach(() => {
  document.body.innerHTML = "";
});

describe("stampBlockIds (#3999)", () => {
  it("preserves valid author-supplied data-oa-id verbatim", () => {
    document.body.innerHTML = `
      <section data-oa-id="sec-pricing">
        <h2>Pricing</h2>
        <p data-oa-id="custom.price:1">Starter plan is $10.</p>
        <div data-oa-id="custom-card">Card text</div>
      </section>
    `;
    const byId = stampBlockIds(document.body);
    expect(document.querySelector("section")?.getAttribute("data-oa-id")).toBe(
      "sec-pricing",
    );
    expect(document.querySelector("p")?.getAttribute("data-oa-id")).toBe(
      "custom.price:1",
    );
    expect(document.querySelector("div")?.getAttribute("data-oa-id")).toBe(
      "custom-card",
    );
    expect(byId.get("sec-pricing")).toBe(document.querySelector("section"));
    expect(byId.get("custom.price:1")).toBe(document.querySelector("p"));
    expect(byId.get("custom-card")).toBe(document.querySelector("div"));
  });

  it("adopts valid author id attributes when data-oa-id is absent", () => {
    document.body.innerHTML = `
      <h2 id="overview">Overview</h2>
      <p id="intro-p">Welcome.</p>
    `;
    stampBlockIds(document.body);
    expect(
      document.getElementById("overview")?.getAttribute("data-oa-id"),
    ).toBe("overview");
    expect(document.getElementById("intro-p")?.getAttribute("data-oa-id")).toBe(
      "intro-p",
    );
  });

  it("stamps headings, paragraphs, lists, blockquotes, pre, tables, tr, and figures deterministically", () => {
    document.body.innerHTML = `
      <article>
        <h1>Roadmap</h1>
        <p>First paragraph.</p>
        <ul>
          <li>Item one</li>
          <li>Item two</li>
        </ul>
        <blockquote>A quote.</blockquote>
        <pre><code>const x = 1;</code></pre>
        <table><tr><td>Cell</td></tr></table>
        <figure><figcaption>Caption</figcaption></figure>
      </article>
    `;
    stampBlockIds(document.body);
    expect(document.querySelector("article")?.getAttribute("data-oa-id")).toBe(
      "oa-b-doc-article-1",
    );
    expect(document.querySelector("h1")?.getAttribute("data-oa-id")).toBe(
      "oa-b-h1-roadmap",
    );
    expect(document.querySelector("p")?.getAttribute("data-oa-id")).toBe(
      "oa-b-roadmap-p-1",
    );
    const items = Array.from(document.querySelectorAll("li"));
    expect(items[0]?.getAttribute("data-oa-id")).toBe("oa-b-roadmap-li-1");
    expect(items[1]?.getAttribute("data-oa-id")).toBe("oa-b-roadmap-li-2");
    expect(
      document.querySelector("blockquote")?.getAttribute("data-oa-id"),
    ).toBe("oa-b-roadmap-blockquote-1");
    expect(document.querySelector("pre")?.getAttribute("data-oa-id")).toBe(
      "oa-b-roadmap-pre-1",
    );
    expect(document.querySelector("table")?.getAttribute("data-oa-id")).toBe(
      "oa-b-roadmap-table-1",
    );
    expect(document.querySelector("tr")?.getAttribute("data-oa-id")).toBe(
      "oa-b-roadmap-tr-1",
    );
    expect(document.querySelector("figure")?.getAttribute("data-oa-id")).toBe(
      "oa-b-roadmap-figure-1",
    );
  });

  it("keeps heading-scoped block IDs stable across v1 -> v2 rewording and edits in other sections", () => {
    const v1 = document.createElement("div");
    v1.innerHTML = `
      <h2>Overview</h2>
      <p>Original overview text.</p>
      <h2>Pricing</h2>
      <p>Old pricing sentence that will be rewritten completely.</p>
      <p>Second pricing paragraph.</p>
    `;
    stampBlockIds(v1);
    const v1PricingP1 = v1.querySelectorAll("p")[1]?.getAttribute("data-oa-id");
    const v1PricingP2 = v1.querySelectorAll("p")[2]?.getAttribute("data-oa-id");

    const v2 = document.createElement("div");
    v2.innerHTML = `
      <h2>Overview</h2>
      <p>Original overview text.</p>
      <p>Brand new paragraph added to Overview!</p>
      <h2>Pricing</h2>
      <p>Completely different wording for tiers and enterprise billing.</p>
      <p>Second pricing paragraph.</p>
    `;
    stampBlockIds(v2);
    const v2PricingP1 = v2.querySelectorAll("p")[2]?.getAttribute("data-oa-id");
    const v2PricingP2 = v2.querySelectorAll("p")[3]?.getAttribute("data-oa-id");

    expect(v1PricingP1).toBe("oa-b-pricing-p-1");
    expect(v2PricingP1).toBe(v1PricingP1);
    expect(v2PricingP2).toBe(v1PricingP2);
  });

  it("rejects XSS and unsafe data-oa-id values and replaces them safely", () => {
    document.body.innerHTML = `
      <p data-oa-id='"><script>alert(1)</script>'>First</p>
      <p data-oa-id="has spaces">Second</p>
      <p data-oa-id="${"x".repeat(120)}">Too long</p>
      <div data-oa-id='bad"quote'>Div</div>
    `;
    stampBlockIds(document.body);
    const ps = Array.from(document.querySelectorAll("p"));
    for (const p of ps) {
      const id = p.getAttribute("data-oa-id");
      expect(id).toBeTruthy();
      expect(BLOCK_ID_RE.test(id ?? "")).toBe(true);
    }
    // Unsafe data-oa-id on non-block element is stripped.
    expect(document.querySelector("div")?.hasAttribute("data-oa-id")).toBe(
      false,
    );
  });

  it("is idempotent across repeated runs and never collides with newly added blocks", () => {
    document.body.innerHTML = `
      <h2>Pricing</h2>
      <p>First</p>
      <p data-oa-id="sec-keep">Kept</p>
    `;
    stampBlockIds(document.body);
    const snap1 = document.body.innerHTML;
    stampBlockIds(document.body);
    expect(document.body.innerHTML).toBe(snap1);

    // Append a new paragraph dynamically and re-run.
    const extra = document.createElement("p");
    extra.textContent = "Third";
    document.body.append(extra);
    stampBlockIds(document.body);
    expect(extra.getAttribute("data-oa-id")).toBe("oa-b-pricing-p-3");
    // Earlier elements kept their exact IDs.
    expect(document.querySelectorAll("p")[0]?.getAttribute("data-oa-id")).toBe(
      "oa-b-pricing-p-1",
    );
    expect(document.querySelectorAll("p")[1]?.getAttribute("data-oa-id")).toBe(
      "sec-keep",
    );
  });

  it("skips script, style, template, and svg subtrees", () => {
    document.body.innerHTML = `
      <script><p>ignored</p></script>
      <template><p>ignored</p></template>
      <svg><text>ignored</text></svg>
      <p>Real</p>
    `;
    stampBlockIds(document.body);
    expect(document.querySelector("p")?.getAttribute("data-oa-id")).toBe(
      "oa-b-doc-p-1",
    );
  });

  it("closestBlockId and findBlockById handle special allowed characters and reject unsafe selectors", () => {
    document.body.innerHTML = `
      <section data-oa-id="sec:v2.pricing_1">
        <p data-oa-id="p:1.2-a"><span>Nested text</span></p>
      </section>
    `;
    const spanText = document.querySelector("span")?.firstChild ?? null;
    expect(closestBlockId(spanText)).toBe("p:1.2-a");
    expect(findBlockById(document.body, "p:1.2-a")).toBe(
      document.querySelector("p"),
    );
    expect(findBlockById(document.body, "sec:v2.pricing_1")).toBe(
      document.querySelector("section"),
    );
    expect(findBlockById(document.body, 'p"] , *')).toBeNull();
    expect(isValidBlockId('p"] , *')).toBe(false);
  });

  it("resists DOM clobbering on forms with named attribute inputs", () => {
    document.body.innerHTML = `
      <form data-oa-id="bad quote">
        <input name="getAttribute">
        <input name="setAttribute">
        <input name="removeAttribute">
        <p>Safe paragraph</p>
      </form>
    `;
    expect(() => stampBlockIds(document.body)).not.toThrow();
    const form = document.querySelector("form");
    expect(
      form && Element.prototype.hasAttribute.call(form, "data-oa-id"),
    ).toBe(false);
    expect(document.querySelector("p")?.getAttribute("data-oa-id")).toBe(
      "oa-b-doc-p-1",
    );
  });

  it("bounds closestBlockId to descendants of document.body", () => {
    document.documentElement.setAttribute("data-oa-id", "html-id");
    document.body.setAttribute("data-oa-id", "body-id");
    document.body.innerHTML = `<div><span>Unstamped text</span></div>`;
    try {
      const spanText = document.querySelector("span")?.firstChild ?? null;
      expect(closestBlockId(spanText)).toBeUndefined();
      expect(closestBlockId(document.body)).toBeUndefined();
      expect(closestBlockId(document.documentElement)).toBeUndefined();
    } finally {
      document.body.removeAttribute("data-oa-id");
      document.documentElement.removeAttribute("data-oa-id");
    }
  });

  it("resists DOM clobbering of parentElement/ownerDocument and handles non-Element nodes in closestBlockId", () => {
    document.documentElement.setAttribute("data-oa-id", "html-id");
    document.body.setAttribute("data-oa-id", "body-id");
    document.body.innerHTML = `
      <form><input name="parentElement"><input name="ownerDocument"><span>text</span></form>
      <section data-oa-id="sec-form">
        <form><input name="parentElement"><input name="ownerDocument"><input name="nodeType"><span>nested</span></form>
        <!-- comment inside section -->
      </section>
      <!-- top-level comment -->
    `;
    try {
      const forms = document.querySelectorAll("form");
      const topForm = forms[0] ?? null;
      const topSpan = topForm?.querySelector("span") ?? null;
      const topText = topSpan?.firstChild ?? null;
      expect(closestBlockId(topForm)).toBeUndefined();
      expect(closestBlockId(topSpan)).toBeUndefined();
      expect(closestBlockId(topText)).toBeUndefined();

      const nestedForm = forms[1] ?? null;
      const nestedText = nestedForm?.querySelector("span")?.firstChild ?? null;
      expect(closestBlockId(nestedForm)).toBe("sec-form");
      expect(closestBlockId(nestedText)).toBe("sec-form");

      const section = document.querySelector("section");
      const sectionComment = Array.from(section?.childNodes ?? []).find(
        (n) => n.nodeType === 8,
      );
      expect(sectionComment).toBeDefined();
      expect(closestBlockId(sectionComment ?? null)).toBe("sec-form");

      const bodyComment = Array.from(document.body.childNodes).find(
        (n) => n.nodeType === 8,
      );
      expect(bodyComment).toBeDefined();
      expect(closestBlockId(bodyComment ?? null)).toBeUndefined();

      const frag = document.createDocumentFragment();
      expect(closestBlockId(frag)).toBeUndefined();
    } finally {
      document.body.removeAttribute("data-oa-id");
      document.documentElement.removeAttribute("data-oa-id");
    }
  });
});
