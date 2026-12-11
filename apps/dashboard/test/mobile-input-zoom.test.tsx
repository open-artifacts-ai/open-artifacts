// #3438 / #3448: fast unit + component verification of the global mobile
// zoom-guard stylesheet rule and viewport meta tag. Keeps multi-screen coverage
// out of Playwright so the merge queue stays fast and flake-free.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fireEvent, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { installHarness, mount } from "./harness";

installHarness();

const DASHBOARD_ROOT = join(__dirname, "..");
const REPO_ROOT = join(DASHBOARD_ROOT, "../..");
const INDEX_HTML = readFileSync(join(DASHBOARD_ROOT, "index.html"), "utf8");
const STYLES_CSS = readFileSync(join(DASHBOARD_ROOT, "src/styles.css"), "utf8");
const MAIN_TSX = readFileSync(join(DASHBOARD_ROOT, "src/main.tsx"), "utf8");

/** Extract all `@media (pointer: coarse), (hover: none), (max-width: 767px)` blocks from a stylesheet. */
function extractMobileZoomBlocks(css: string): string[] {
  const uncommented = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const mediaHeader =
    /@media\s*\(pointer:\s*coarse\)\s*,\s*\(hover:\s*none\)\s*,\s*\(max-width:\s*767px\)\s*\{/g;
  const blocks: string[] = [];
  for (const match of uncommented.matchAll(mediaHeader)) {
    let depth = 1;
    let i = match.index + match[0].length;
    const start = i;
    while (i < uncommented.length && depth > 0) {
      if (uncommented[i] === "{") depth++;
      else if (uncommented[i] === "}") depth--;
      i++;
    }
    blocks.push(uncommented.slice(start, i - 1).trim());
  }
  return blocks;
}

/** Extract the global mobile font-size guard block from apps/dashboard/src/styles.css. */
function parseMobileZoomRule(css: string) {
  const uncommented = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const mediaHeader =
    /@media\s*\(pointer:\s*coarse\)\s*,\s*\(hover:\s*none\)\s*,\s*\(max-width:\s*767px\)\s*\{/;
  const match = mediaHeader.exec(uncommented);
  if (!match) {
    throw new Error(
      "Missing @media (pointer: coarse), (hover: none), (max-width: 767px) rule in src/styles.css",
    );
  }
  // Confirm the rule is unlayered (no unmatched @layer { preceding it).
  const before = uncommented.slice(0, match.index);
  let layerDepth = 0;
  for (const token of before.matchAll(/@layer\b[^{;]*\{|\{|\}/g)) {
    if (token[0].startsWith("@layer")) layerDepth++;
    else if (token[0] === "{" && layerDepth > 0) layerDepth++;
    else if (token[0] === "}" && layerDepth > 0) layerDepth--;
  }
  // Extract balanced media block body.
  let depth = 1;
  let i = match.index + match[0].length;
  const start = i;
  while (i < uncommented.length && depth > 0) {
    if (uncommented[i] === "{") depth++;
    else if (uncommented[i] === "}") depth--;
    i++;
  }
  const body = uncommented.slice(start, i - 1).trim();
  const ruleMatch = /^([\s\S]+?)\{([\s\S]+?)\}$/.exec(body);
  if (!ruleMatch) {
    throw new Error(`Unexpected rule body inside mobile @media block: ${body}`);
  }
  return {
    layerDepth,
    selector: ruleMatch[1].trim(),
    declarations: ruleMatch[2].trim(),
  };
}

/**
 * Expand `:where(a, b, ...)` and `:not(x, y, ...)` to simple selectors so
 * jsdom's selector engine evaluates the exact same match set as browsers.
 */
function matchesMobileZoomSelector(el: Element, rawSelector: string): boolean {
  const normalized = rawSelector.replace(/\s+/g, " ").trim();
  const inner = normalized.replace(/^:where\(([\s\S]+)\)$/, "$1").trim();
  // Rewrite CSS4 :not(a, b, c) into chained :not(a):not(b):not(c) for jsdom.
  const jsdomSafe = inner.replace(/:not\(([^)]+)\)/g, (_m, args: string) =>
    args
      .split(",")
      .map((part) => `:not(${part.trim()})`)
      .join(""),
  );
  return el.matches(jsdomSafe);
}

const NON_TEXT_INPUT_TYPES = new Set([
  "hidden",
  "checkbox",
  "radio",
  "file",
  "button",
  "submit",
  "reset",
  "range",
  "color",
  "image",
]);

function visibleTextFields(root: ParentNode): HTMLElement[] {
  const out: HTMLElement[] = [];
  for (const el of root.querySelectorAll<HTMLElement>(
    'input, textarea, select, [contenteditable]:not([contenteditable="false"])',
  )) {
    if (el instanceof HTMLInputElement) {
      const t = (el.getAttribute("type") ?? "text").toLowerCase();
      if (NON_TEXT_INPUT_TYPES.has(t) || el.disabled) continue;
    } else if (
      (el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) &&
      el.disabled
    ) {
      continue;
    }
    if (el.getAttribute("aria-hidden") === "true" && el.tabIndex < 0) continue;
    out.push(el);
  }
  return out;
}

describe("mobile text-field zoom guard (#3438, #3448)", () => {
  it("keeps pinch zoom enabled in index.html viewport meta", () => {
    const meta = /<meta\s+name="viewport"\s+content="([^"]+)"/i.exec(
      INDEX_HTML,
    );
    expect(meta?.[1]).toBeDefined();
    const content = meta?.[1] ?? "";
    expect(content).toContain("width=device-width");
    expect(content).toContain("initial-scale=1.0");
    expect(content).toContain("viewport-fit=cover");
    expect(content).not.toMatch(/maximum-scale\s*=/i);
    expect(content).not.toMatch(/user-scalable\s*=\s*(no|0)/i);
  });

  it("defines one unlayered :where() >= 16px rule in src/styles.css loaded by main.tsx", () => {
    expect(MAIN_TSX).toMatch(/import\s+["']\.\/styles\.css["']/);
    const rule = parseMobileZoomRule(STYLES_CSS);
    // Unlayered CSS beats Tailwind @layer utilities without !important.
    expect(rule.layerDepth).toBe(0);
    // Wrapped in :where() (0 specificity) so larger unlayered fields keep their size.
    expect(rule.selector).toMatch(/^:where\([\s\S]+\)$/);
    expect(rule.declarations).toMatch(/font-size:\s*max\(16px,\s*1rem\)/);
    expect(rule.declarations).not.toContain("!important");
  });

  it("matches every text field kind and excludes non-text inputs", () => {
    const { selector } = parseMobileZoomRule(STYLES_CSS);
    const mustMatch: HTMLElement[] = [
      document.createElement("input"),
      ...[
        "text",
        "search",
        "email",
        "url",
        "tel",
        "password",
        "number",
        "date",
      ].map((type) => {
        const el = document.createElement("input");
        el.type = type;
        return el;
      }),
      document.createElement("textarea"),
      document.createElement("select"),
      ...["true", "", "plaintext-only"].map((ce) => {
        const el = document.createElement("div");
        el.setAttribute("contenteditable", ce);
        return el;
      }),
    ];
    for (const el of mustMatch) {
      expect(
        matchesMobileZoomSelector(el, selector),
        `Expected rule to match <${el.tagName.toLowerCase()} type="${el.getAttribute("type") ?? ""}" contenteditable="${el.getAttribute("contenteditable") ?? ""}">`,
      ).toBe(true);
    }

    const mustNotMatch: HTMLElement[] = [
      ...[...NON_TEXT_INPUT_TYPES].map((type) => {
        const el = document.createElement("input");
        el.type = type;
        return el;
      }),
      (() => {
        const el = document.createElement("div");
        el.setAttribute("contenteditable", "false");
        return el;
      })(),
      document.createElement("button"),
    ];
    for (const el of mustNotMatch) {
      expect(
        matchesMobileZoomSelector(el, selector),
        `Expected rule NOT to match <${el.tagName.toLowerCase()} type="${el.getAttribute("type") ?? ""}">`,
      ).toBe(false);
    }
  });

  it.each([
    {
      name: "Library search",
      path: "/",
      ready: () => screen.findByRole("searchbox"),
    },
    {
      name: "Viewer comment and reply boxes",
      path: "/a/Cd5fGhJkLm6nPqRs",
      ready: async () => {
        fireEvent.click(
          await screen.findByRole("button", { name: /^Comments/ }),
        );
        await screen.findByRole("textbox", {
          name: "Comment on the whole page",
        });
        const replyBtns = await screen.findAllByRole("button", {
          name: "Reply",
        });
        const firstReply = replyBtns[0];
        if (!firstReply) throw new Error("Expected at least one Reply button");
        fireEvent.click(firstReply);
        return screen.findByRole("textbox", { name: "Reply" });
      },
    },
    {
      name: "Viewer Share panel",
      path: "/a/Ef7hJkLmNp8qRsTv?panel=open&tab=share",
      ready: () => screen.findByLabelText("Email"),
    },
    {
      name: "Settings /profile",
      path: "/settings/profile",
      ready: () => screen.findByLabelText("Display name"),
    },
    {
      name: "Settings /instance",
      path: "/settings/instance",
      ready: () => screen.findByLabelText("Instance name"),
    },
    {
      name: "Settings /members invite",
      path: "/settings/members?invite=1",
      ready: () => screen.findByPlaceholderText("name@example.com"),
    },
    {
      name: "Settings /connections",
      path: "/settings/connections",
      ready: () => screen.findByLabelText("MCP server URL"),
    },
  ])(
    "covers every focusable text field rendered on $name",
    async ({ name, path, ready }) => {
      const { selector } = parseMobileZoomRule(STYLES_CSS);
      mount(path);
      await ready();
      const fields = visibleTextFields(document.body);
      expect(
        fields.length,
        `${name} should render text fields`,
      ).toBeGreaterThan(0);
      for (const el of fields) {
        expect(
          matchesMobileZoomSelector(el, selector),
          `${name}: uncovered field <${el.tagName.toLowerCase()} type="${el.getAttribute("type") ?? ""}" aria-label="${el.getAttribute("aria-label") ?? ""}">`,
        ).toBe(true);
      }
    },
  );

  it.each([
    {
      file: "apps/dashboard/src/viewer/comments/chat/chat.css",
      selectors: [".oa-chat .inp input", ".oa-chat .inp textarea"],
      declaration: /font-size:\s*max\(16px,\s*1rem\)/,
    },
    {
      file: "apps/dashboard/src/viewer/comments/passAsk.css",
      selectors: [".pass-reason"],
      declaration: /font-size:\s*max\(16px,\s*1rem\)/,
    },
    {
      file: "apps/dashboard/src/viewer/viewer.css",
      selectors: [
        ".oa-vt-input",
        ".oa-sug-reply-in",
        ".oa-ask-input",
        ".oa-chip-date-input",
        ".oa-src-cm-host",
      ],
      declaration:
        /font-size:\s*max\(16px,\s*1rem\)[\s\S]*--oa-src-editor-font-size:\s*max\(16px,\s*1rem\)/,
    },
    {
      file: "apps/dashboard/src/inbox/searchable-inbox.css",
      selectors: [
        ".oa-ib-search-input",
        ".oa-ib-save-input",
        ".oa-ib-save-input.mono",
        ".oa-ib-saved-field",
        ".oa-ib-saved-field.mono",
      ],
      declaration: /font-size:\s*max\(16px,\s*1rem\)/,
    },
    {
      file: "apps/dashboard/src/library/searchFilters.css",
      selectors: [".sf-inp", ".sf-dates input"],
      declaration: /font-size:\s*max\(16px,\s*1rem\)/,
    },
    {
      file: "apps/dashboard/src/library/libraryHeaderV2.css",
      selectors: [".libv2-agent-search"],
      declaration: /font-size:\s*max\(16px,\s*1rem\)/,
    },
    {
      file: "packages/ui/src/components/Field.module.css",
      selectors: ["input.control", "textarea.control", "select.control"],
      declaration: /font-size:\s*max\(16px,\s*1rem\)/,
    },
  ])(
    "overrides unlayered <16px text-field rules in $file under mobile/touch @media",
    ({ file, selectors, declaration }) => {
      const css = readFileSync(join(REPO_ROOT, file), "utf8");
      const blocks = extractMobileZoomBlocks(css);
      expect(
        blocks.length,
        `${file} must define @media (pointer: coarse), (hover: none), (max-width: 767px)`,
      ).toBeGreaterThan(0);
      const joined = blocks.join("\n");
      for (const sel of selectors) {
        expect(joined, `${file} mobile block must cover ${sel}`).toContain(sel);
      }
      expect(joined).toMatch(declaration);
    },
  );

  it("wires CodeMirror source editor font-size through --oa-src-editor-font-size with 12.5px desktop default", () => {
    const cm = readFileSync(
      join(DASHBOARD_ROOT, "src/viewer/source/CodeMirrorEditor.tsx"),
      "utf8",
    );
    expect(cm).toContain('fontSize: "var(--oa-src-editor-font-size, 12.5px)"');
  });
});
