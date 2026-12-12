// @vitest-environment happy-dom

import {
  buildInlineEditLocator,
  collectEditableLeaves,
} from "@oa/runtime/inline-edit";
import { expect, it } from "vitest";
import { applyHtmlInlinePatches } from "../../src/services/inline-edit-patch.js";

/** #4539: the path the runtime walker sends is the path the server resolves on
 * the stored artboard body. A board is a `<section data-artboard>`; the runtime
 * must not inject anything the server's parse of the stored bytes lacks. */
const BODY = `<main>
<section data-artboard>
  <h1>Checkout</h1>
  <p>First line</p>
  <p>Second line</p>
  <div><span>Total</span><span>$12</span></div>
  <ul><li>One</li><li>Two</li></ul>
</section>
</main>`;
const STORED = `<!DOCTYPE html>
<html><head><title>Board</title><style>h1{color:red}</style></head><body>
${BODY}
</body></html>`;

it("resolves every runtime-built locator to the same leaf on the stored body", () => {
  document.head.innerHTML = "<title>Board</title><style>h1{color:red}</style>";
  document.body.innerHTML = `\n${BODY}\n`;
  const leaves = collectEditableLeaves(document.body, { format: "html" });
  expect(leaves.length).toBeGreaterThanOrEqual(7);
  for (const leaf of leaves) {
    const beforeText = leaf.textContent ?? "";
    const locator = buildInlineEditLocator(leaf, "html", leaves, beforeText);
    expect(locator.kind).toBe("element_path");
    const out = applyHtmlInlinePatches(STORED, [
      { locator, beforeText, afterText: "EDITED" },
    ]);
    expect(out.ok, `${beforeText}: ${JSON.stringify(out)}`).toBe(true);
    if (!out.ok) continue;
    const expected = STORED.replace(`>${beforeText}<`, ">EDITED<");
    // Duplicate texts never occur in the fixture, so a single replace is exact.
    expect(out.content).toBe(expected);
  }
});

it("refuses a patch whose before text no longer matches the stored leaf", () => {
  document.body.innerHTML = `\n${BODY}\n`;
  const leaves = collectEditableLeaves(document.body, { format: "html" });
  const h1 = document.querySelector("h1") as HTMLElement;
  const locator = buildInlineEditLocator(h1, "html", leaves, "Checkout");
  const out = applyHtmlInlinePatches(STORED, [
    { locator, beforeText: "Cart", afterText: "x" },
  ]);
  expect(out.ok).toBe(false);
});
