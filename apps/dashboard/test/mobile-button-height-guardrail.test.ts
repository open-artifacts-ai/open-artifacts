// #5589: static CSS + TSX guardrail preventing mobile button height inflations
// (>= 36px visible height/min-height) across apps/dashboard/src and
// packages/ui/src. Design of record: Canonical UI Styleguide v2
// (https://hq.open-artifacts.app/a/hqQvmLykmok5K41f).
//
// Compact toolbar, banner, chip, tab, toggle, secondary link and inline buttons
// keep 28px (or 24px XS) visible faces and expand transparent vertical touch
// targets to 44px via ::after (or a reserved transparent slot). Every exception
// requires an exact (file, selector, property) allowlist entry with a reason;
// wildcards and file-wide bypasses are forbidden.
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "../../..");

const SCAN_CSS_ROOTS = ["apps/dashboard/src", "packages/ui/src"] as const;
const SCAN_TSX_ROOTS = ["apps/dashboard/src", "packages/ui/src"] as const;

type AllowlistCategory =
  | "input"
  | "menu-or-choice-row"
  | "primary-fullwidth-action"
  | "transparent-hit-wrapper"
  | "structural-bar"
  | "resize-handle"
  | "artwork";

type AllowlistEntry = {
  file: string;
  selector: string;
  property: "height" | "min-height" | "block-size" | "min-block-size";
  category: AllowlistCategory;
  reason: string;
};

type CssViolation = {
  file: string;
  line: number;
  selector: string;
  property: "height" | "min-height" | "block-size" | "min-block-size";
  value: string;
  px: number;
  context: string;
};

type TsxViolation = {
  file: string;
  line: number;
  token: string;
  px: number;
  lineText: string;
  snippet: string;
};

type TsxAllowlistEntry = {
  file: string;
  token: string;
  marker: string;
  category: "input" | "menu-or-choice-row";
  reason: string;
};

const MOBILE_AT_RULE_RE =
  /max-width|max-inline-size|(?:^|[\s(])(?:width|inline-size)\s*<=?|pointer\s*:\s*coarse|any-pointer\s*:\s*coarse|hover\s*:\s*none|any-hover\s*:\s*none/i;

const PHONE_SELECTOR_RE = /phone|mobile|touch/i;

const TRACKED_HEIGHT_PROPS = new Set([
  "height",
  "min-height",
  "block-size",
  "min-block-size",
]);

const PSEUDO_ELEMENT_RE = /::?(?:before|after|backdrop|placeholder)\b/i;

function walkFiles(dir: string, ext: ".css" | ".tsx"): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (
      entry.name === "node_modules" ||
      entry.name === "dist" ||
      entry.name === ".git"
    ) {
      continue;
    }
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkFiles(full, ext));
    } else if (entry.name.endsWith(ext)) {
      out.push(full);
    }
  }
  return out.sort();
}

function stripCssComments(css: string): string {
  let out = "";
  let i = 0;
  while (i < css.length) {
    if (css[i] === "/" && css[i + 1] === "*") {
      const end = css.indexOf("*/", i + 2);
      const stop = end === -1 ? css.length : end + 2;
      for (let k = i; k < stop; k++) {
        out += css[k] === "\n" ? "\n" : " ";
      }
      i = stop;
    } else {
      out += css[i];
      i++;
    }
  }
  return out;
}

/** Split a selector list on top-level commas (ignoring commas inside (), []). */
function splitSelectorList(raw: string): string[] {
  const parts: string[] = [];
  let depthParen = 0;
  let depthBracket = 0;
  let start = 0;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === "(") depthParen++;
    else if (ch === ")" && depthParen > 0) depthParen--;
    else if (ch === "[") depthBracket++;
    else if (ch === "]" && depthBracket > 0) depthBracket--;
    else if (ch === "," && depthParen === 0 && depthBracket === 0) {
      const s = normalizeSelector(raw.slice(start, i));
      if (s) parts.push(s);
      start = i + 1;
    }
  }
  const tail = normalizeSelector(raw.slice(start));
  if (tail) parts.push(tail);
  return parts;
}

function normalizeSelector(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

/** Combine parent selectors with a nested child selector list (CSS Nesting). */
function resolveNestedSelectors(
  parents: string[],
  childHeader: string,
): string[] {
  const children = splitSelectorList(childHeader);
  if (parents.length === 0) return children;
  const resolved: string[] = [];
  for (const parent of parents) {
    for (const child of children) {
      if (child.includes("&")) {
        resolved.push(normalizeSelector(child.replaceAll("&", parent)));
      } else {
        resolved.push(normalizeSelector(`${parent} ${child}`));
      }
    }
  }
  return resolved;
}

/** Parse a CSS length into pixels when statically comparable to 36px. */
function parseLengthPx(rawValue: string): number | null {
  const cleaned = rawValue
    .replace(/!important\s*$/i, "")
    .trim()
    .toLowerCase();
  const m = /^([0-9]+(?:\.[0-9]+)?)(px|rem|em)$/.exec(cleaned);
  if (!m) return null;
  const n = Number(m[1]);
  const unit = m[2];
  if (unit === "px") return n;
  return n * 16;
}

type Frame =
  | { kind: "at"; header: string }
  | { kind: "rule"; selectors: string[] };

/** Parse a CSS source string and return every mobile/touch height >= 36px hit. */
function scanCssSource(file: string, css: string): CssViolation[] {
  const clean = stripCssComments(css);
  const violations: CssViolation[] = [];
  const stack: Frame[] = [];
  let buf = "";
  let bufStartLine = 1;
  let line = 1;

  const activeSelectors = (): string[] => {
    for (let i = stack.length - 1; i >= 0; i--) {
      const f = stack[i];
      if (f.kind === "rule") return f.selectors;
    }
    return [];
  };

  const activeMobileAtRules = (): string[] =>
    stack
      .filter((f): f is { kind: "at"; header: string } => f.kind === "at")
      .map((f) => f.header)
      .filter((h) => MOBILE_AT_RULE_RE.test(h));

  const flushDecls = (text: string, startLine: number) => {
    const selectors = activeSelectors();
    if (selectors.length === 0) return;
    const mobileAt = activeMobileAtRules();
    let curLine = startLine;
    for (const part of text.split(";")) {
      const colon = part.indexOf(":");
      if (colon !== -1) {
        const prop = part.slice(0, colon).trim().toLowerCase();
        if (TRACKED_HEIGHT_PROPS.has(prop)) {
          const val = part.slice(colon + 1).trim();
          const px = parseLengthPx(val);
          if (px !== null && px >= 36) {
            for (const selector of selectors) {
              if (PSEUDO_ELEMENT_RE.test(selector)) continue;
              const isPhoneSelector = PHONE_SELECTOR_RE.test(selector);
              if (mobileAt.length === 0 && !isPhoneSelector) continue;
              violations.push({
                file,
                line: curLine,
                selector,
                property: prop as CssViolation["property"],
                value: val,
                px,
                context:
                  mobileAt.length > 0
                    ? mobileAt.join(" > ")
                    : "phone-scoped selector",
              });
            }
          }
        }
      }
      for (const ch of part) {
        if (ch === "\n") curLine++;
      }
    }
  };

  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (ch === "{") {
      let header = buf.trim();
      const lastSemi = header.lastIndexOf(";");
      if (lastSemi !== -1) {
        flushDecls(header.slice(0, lastSemi + 1), bufStartLine);
        header = header.slice(lastSemi + 1).trim();
      }
      const norm = normalizeSelector(header);
      if (norm.startsWith("@")) {
        stack.push({ kind: "at", header: norm });
      } else {
        stack.push({
          kind: "rule",
          selectors: resolveNestedSelectors(activeSelectors(), norm),
        });
      }
      buf = "";
      bufStartLine = line;
    } else if (ch === "}") {
      flushDecls(buf, bufStartLine);
      stack.pop();
      buf = "";
      bufStartLine = line;
    } else {
      if (buf.length === 0 && !/\s/.test(ch)) {
        bufStartLine = line;
      }
      buf += ch;
    }
    if (ch === "\n") line++;
  }

  return violations;
}

const MOBILE_TW_VARIANT_RE =
  /^(?:max-(?:xs|sm|md|lg)|max-\[[^\]]+\]|(?:any-)?pointer-coarse|(?:any-)?hover-none|\[@(?:media|container)[^\]]*(?:max-width|max-inline-size|width\s*<=?|inline-size\s*<=?|pointer\s*:\s*coarse|any-pointer\s*:\s*coarse|hover\s*:\s*none|any-hover\s*:\s*none)[^\]]*\])$/i;

/** Split a Tailwind token on top-level colons (ignoring colons inside [...]). */
function splitTailwindVariants(token: string): string[] {
  const parts: string[] = [];
  let cur = "";
  let bracketDepth = 0;
  for (let i = 0; i < token.length; i++) {
    const ch = token[i];
    if (ch === "[") bracketDepth++;
    else if (ch === "]" && bracketDepth > 0) bracketDepth--;
    if (ch === ":" && bracketDepth === 0) {
      parts.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  parts.push(cur);
  return parts;
}

function tailwindHeightUtilityPx(utility: string): number | null {
  const scale = /^(?:min-h|h|size)-(\d+(?:\.\d+)?)$/.exec(utility);
  if (scale) return Number(scale[1]) * 4;
  const arb = /^(?:min-h|h|size)-\[([^\]]+)\]$/.exec(utility);
  if (arb) return parseLengthPx(arb[1]);
  return null;
}

/** Scan TSX source for mobile/touch Tailwind height utilities >= 36px. */
function scanTsxSource(file: string, source: string): TsxViolation[] {
  const hits: TsxViolation[] = [];
  const lines = source.split("\n");
  for (let idx = 0; idx < lines.length; idx++) {
    const lineText = lines[idx];
    for (const m of lineText.matchAll(/[^\s"'`{}]+/g)) {
      const token = m[0].replace(/^\(+|\)+$/g, "");
      if (!token.includes(":")) continue;
      const segments = splitTailwindVariants(token);
      if (segments.length < 2) continue;
      const variants = segments.slice(0, -1);
      const utility = segments[segments.length - 1];
      const px = tailwindHeightUtilityPx(utility);
      if (
        px !== null &&
        px >= 36 &&
        variants.some((v) => MOBILE_TW_VARIANT_RE.test(v))
      ) {
        hits.push({
          file,
          line: idx + 1,
          token,
          px,
          lineText: lineText.trim(),
          snippet: lineText.trim().slice(0, 140),
        });
      }
    }
  }
  return hits;
}

/**
 * Exact (file, token, marker) TSX allowlist — ONLY for genuine inputs and
 * full-row list/menu items. Compact mobile buttons must use 28px/24px faces
 * with .oa-touch-hit transparent hit expansion.
 */
const TSX_MOBILE_HEIGHT_ALLOWLIST: readonly TsxAllowlistEntry[] = [
  {
    file: "apps/dashboard/src/viewer/panels/DocSaveVersion.tsx",
    token: "max-[600px]:h-11",
    marker: "TXT} max-[600px]:h-11",
    category: "input",
    reason: "Genuine version-name text <Input> field on mobile",
  },
  {
    file: "apps/dashboard/src/viewer/panels/Versions.tsx",
    token: "max-[600px]:h-11",
    marker: "TXT} pr-8 max-[600px]:h-11",
    category: "input",
    reason: "Genuine version search <Input> field on mobile",
  },
  {
    file: "apps/dashboard/src/viewer/panels/Versions.tsx",
    token: "max-[600px]:min-h-11",
    marker: "max-[600px]:min-h-11 max-[600px]:py-2.5",
    category: "menu-or-choice-row",
    reason: "Version history list-row selection item on mobile",
  },
  {
    file: "apps/dashboard/src/settings/InviteDialog.tsx",
    token: "max-[600px]:min-h-[82px]",
    marker: "max-[600px]:max-h-[176px] max-[600px]:min-h-[82px]",
    category: "input",
    reason:
      "The invite dialog's To field: a multi-line box of address chips (#5700)",
  },
  {
    file: "apps/dashboard/src/viewer/comments/asks.tsx",
    token: "max-[640px]:min-h-11",
    marker: '" max-[640px]:min-h-11 [@media(pointer:coarse)]:min-h-11"',
    category: "menu-or-choice-row",
    reason:
      "Opt-in MentionMenu touchFriendlyRows option row reserves 44px touch height on mobile (#6148)",
  },
  {
    file: "apps/dashboard/src/viewer/comments/asks.tsx",
    token: "[@media(pointer:coarse)]:min-h-11",
    marker: '" max-[640px]:min-h-11 [@media(pointer:coarse)]:min-h-11"',
    category: "menu-or-choice-row",
    reason:
      "Opt-in MentionMenu touchFriendlyRows option row reserves 44px touch height on coarse pointers (#6148)",
  },
];

const allowKey = (
  entry: Pick<AllowlistEntry, "file" | "selector" | "property">,
) => `${entry.file}::${entry.selector}::${entry.property}`;

/**
 * Exact (file, selector, property) allowlist — NO wildcards, NO file-wide bypasses.
 * Eligible categories per OA Design (#5589):
 *  - input: genuine text/date/number/search inputs & selects (>= 16px anti-zoom)
 *  - menu-or-choice-row: actual menu/list items and wrapping content choices
 *  - primary-fullwidth-action: primary full-width form/sheet/auth/handoff CTAs
 *  - transparent-hit-wrapper: transparent touch target with separately painted compact face
 *  - structural-bar: structural chrome/toolbar bar container (not a button)
 *  - resize-handle: drag/resize hit region (not a button)
 *  - artwork: non-button preview graphic
 */
const MOBILE_HEIGHT_ALLOWLIST: readonly AllowlistEntry[] = [
  // Genuine text/date/number/search inputs & selects (anti-zoom >= 16px)
  {
    file: "apps/dashboard/src/ai/hostedAi.css",
    selector: ".oa-ai-handle-input-wrap",
    property: "min-height",
    category: "input",
    reason:
      "Text-input wrapper housing the Assistant @handle input (>= 16px iOS anti-zoom field, DoR GCQ79KA9b5ANE9ZA v2, #6108)",
  },
  {
    file: "apps/dashboard/src/ai/hostedAi.css",
    selector: ".oa-ai-inst-field input",
    property: "min-height",
    category: "input",
    reason: "Genuine text input (>= 16px iOS anti-zoom field)",
  },
  {
    file: "apps/dashboard/src/ai/hostedAi.css",
    selector: ".oa-ai-quiet-prompt input",
    property: "min-height",
    category: "input",
    reason: "Genuine text input (>= 16px iOS anti-zoom field)",
  },
  {
    file: "apps/dashboard/src/ai/hostedAi.css",
    selector: ".oa-byok-field input",
    property: "min-height",
    category: "input",
    reason: "Genuine BYOK text input (>= 16px iOS anti-zoom field, #5711)",
  },
  {
    file: "apps/dashboard/src/ai/hostedAi.css",
    selector: ".oa-byok-field select",
    property: "min-height",
    category: "input",
    reason: "Genuine BYOK select control (>= 16px iOS anti-zoom field, #5711)",
  },
  {
    file: "apps/dashboard/src/folders/project-links.css",
    selector: ".project-links .search-input",
    property: "min-height",
    category: "input",
    reason: "Genuine search text input (>= 16px iOS anti-zoom field)",
  },
  {
    file: "apps/dashboard/src/inbox/searchable-inbox.css",
    selector: ".oa-ib-saved-field",
    property: "min-height",
    category: "input",
    reason: "Genuine saved-view text input (>= 16px iOS anti-zoom field)",
  },
  {
    file: "apps/dashboard/src/inbox/searchable-inbox.css",
    selector: ".oa-ib-save-input",
    property: "min-height",
    category: "input",
    reason: "Genuine save-view text input (>= 16px iOS anti-zoom field)",
  },
  {
    file: "apps/dashboard/src/library/libraryHeaderV2.css",
    selector: ".libv2-agent-search",
    property: "min-height",
    category: "input",
    reason: "Genuine agent search input (>= 16px iOS anti-zoom field)",
  },
  {
    file: "apps/dashboard/src/settings/experimental.css",
    selector: ".xp-num",
    property: "min-height",
    category: "input",
    reason: "Numeric input field wrapper housing .xp-num input",
  },
  {
    file: "apps/dashboard/src/settings/experimental.css",
    selector: ".xp-num input",
    property: "min-height",
    category: "input",
    reason: "Genuine numeric input (>= 16px iOS anti-zoom field)",
  },
  {
    file: "apps/dashboard/src/settings/referrals.css",
    selector: ".oa-ref-input",
    property: "height",
    category: "input",
    reason: "Genuine referral text input on narrow screens",
  },
  {
    file: "apps/dashboard/src/settings/referrals.css",
    selector: ".oa-ref-input",
    property: "min-height",
    category: "input",
    reason: "Genuine referral text input (>= 16px iOS anti-zoom field)",
  },
  {
    file: "apps/dashboard/src/viewer/viewer.css",
    selector: ".oa-chip-date-input",
    property: "height",
    category: "input",
    reason: "Genuine date input inside smart chip editor",
  },
  {
    file: "apps/dashboard/src/viewer/viewer.css",
    selector: ".oa-chip-date-input",
    property: "min-height",
    category: "input",
    reason: "Genuine date input (>= 16px iOS anti-zoom field)",
  },
  {
    file: "apps/dashboard/src/viewer/viewer.css",
    selector: ".oa-vt-input",
    property: "min-height",
    category: "input",
    reason: "Genuine viewer title rename input (>= 16px iOS anti-zoom field)",
  },
  {
    file: "apps/dashboard/src/viewer/viewer.css",
    selector: ".oa-sug-reply-in",
    property: "min-height",
    category: "input",
    reason: "Genuine suggestion reply input (>= 16px iOS anti-zoom field)",
  },
  {
    file: "apps/dashboard/src/viewer/viewer.css",
    selector: ".oa-ask-input",
    property: "min-height",
    category: "input",
    reason: "Genuine Ask composer text input (>= 16px iOS anti-zoom field)",
  },
  {
    file: "packages/ui/src/components/Field.module.css",
    selector: "input.control",
    property: "min-height",
    category: "input",
    reason: "Shared UI text input (>= 16px iOS anti-zoom field)",
  },
  {
    file: "packages/ui/src/components/Field.module.css",
    selector: "textarea.control",
    property: "min-height",
    category: "input",
    reason: "Shared UI textarea (>= 16px iOS anti-zoom field)",
  },
  {
    file: "packages/ui/src/components/Field.module.css",
    selector: "select.control",
    property: "min-height",
    category: "input",
    reason: "Shared UI select (>= 16px iOS anti-zoom field)",
  },

  // Actual menu/list rows and wrapping content choices
  {
    file: "apps/dashboard/src/folders/project-links.css",
    selector: ".project-links .fp-row",
    property: "min-height",
    category: "menu-or-choice-row",
    reason: "Folder picker list row item on mobile",
  },
  {
    file: "apps/dashboard/src/inbox/searchable-inbox.css",
    selector: ".oa-ib-ac-item",
    property: "min-height",
    category: "menu-or-choice-row",
    reason: "Inbox search autocomplete menu item row",
  },
  {
    file: "apps/dashboard/src/inbox/searchable-inbox.css",
    selector: ".oa-ib-snooze-item",
    property: "min-height",
    category: "menu-or-choice-row",
    reason: "Inbox snooze menu option row",
  },
  {
    file: "apps/dashboard/src/palette/commandPalette.css",
    selector: ".oa-cp-row",
    property: "min-height",
    category: "menu-or-choice-row",
    reason: "Command palette list/menu item row on mobile",
  },
  {
    file: "apps/dashboard/src/viewer/comments/liveAsks.css",
    selector: "[data-live-ask-phone] [data-ask-slot-option]",
    property: "min-height",
    category: "menu-or-choice-row",
    reason: "Wrapping live phone Ask option row (OA Design #5589 allowlist)",
  },
  {
    file: "apps/dashboard/src/ai/personalPicker.css",
    selector: ".oa-ai-mp-menu[data-personal] .oa-ai-mp-opt",
    property: "min-height",
    category: "menu-or-choice-row",
    reason: "Wrapping model menu option in the private credit picker (#5579)",
  },
  {
    file: "apps/dashboard/src/viewer/topNavV2.css",
    selector: '.oa-nav-menu [role="menuitem"]',
    property: "height",
    category: "menu-or-choice-row",
    reason: "Mobile viewer dropdown menu item row",
  },
  {
    file: "apps/dashboard/src/viewer/viewer.css",
    selector: ".oa-mention-pop.oa-mention-sheet .oa-mp-item",
    property: "min-height",
    category: "menu-or-choice-row",
    reason: "Mobile @-mention sheet choice row (OA Design #5589 allowlist)",
  },

  // Primary full-width form/sheet/auth/handoff actions
  {
    file: "apps/dashboard/src/handoff/handoff.css",
    selector: ".oa-handoff .action",
    property: "min-height",
    category: "primary-fullwidth-action",
    reason: "Full-width handoff sheet primary CTA (OA Design #5589 allowlist)",
  },
  {
    file: "apps/dashboard/src/library/assistant/libraryThread.css",
    selector: ".oa-lib-approval .oa-ask-quiet-btn",
    property: "min-height",
    category: "primary-fullwidth-action",
    reason:
      "Full-width mobile approval deny CTA per approved DoR gQGWxnVNPVXfYcJQ v3 (#6139)",
  },
  {
    file: "apps/dashboard/src/library/assistant/libraryThread.css",
    selector: ".oa-lib-approval .oa-ask-primary-btn",
    property: "min-height",
    category: "primary-fullwidth-action",
    reason:
      "Full-width mobile approval confirm CTA per approved DoR gQGWxnVNPVXfYcJQ v3 (#6139)",
  },
  {
    file: "apps/dashboard/src/library/assistant/libraryThread.css",
    selector: ".oa-split-main",
    property: "min-height",
    category: "primary-fullwidth-action",
    reason:
      "Full-width mobile split-approval primary CTA per approved DoR gQGWxnVNPVXfYcJQ v3 (#6139)",
  },
  {
    file: "apps/dashboard/src/library/assistant/libraryThread.css",
    selector: ".oa-split-caret",
    property: "min-height",
    category: "primary-fullwidth-action",
    reason:
      "Full-width mobile split-approval scope caret paired with .oa-split-main per DoR gQGWxnVNPVXfYcJQ v3 (#6139)",
  },

  // Transparent touch targets with separately painted compact faces
  {
    file: "apps/dashboard/src/viewer/viewer.css",
    selector: ".oa-slide-row button",
    property: "height",
    category: "transparent-hit-wrapper",
    reason:
      "Slides #5274 transparent 44px touch wrapper around painted 28px > span face",
  },
  {
    file: "apps/dashboard/src/viewer/topNavV2.css",
    selector: "[data-flat-shelf][data-sheet-height] .shelf-tabs-row .stab",
    property: "height",
    category: "transparent-hit-wrapper",
    reason:
      "Transparent borderless underline tab inside reserved 45px mobile sheet tab strip",
  },
  {
    file: "apps/dashboard/src/viewer/viewer.css",
    selector: ".oa-tt-btn",
    property: "height",
    category: "transparent-hit-wrapper",
    reason:
      "Borderless transparent 40px mobile table-toolbar touch target per approved DoR v2 79xEDrYw5jp9mR3Y (Design proof 7CfNiHo7RBigj3aa, #6207)",
  },

  // Structural bars, resize handles, and non-button artwork
  {
    file: "apps/dashboard/src/handoff/handoff.css",
    selector: ".oa-handoff.checking .identity",
    property: "height",
    category: "structural-bar",
    reason: "Handoff session-check top status bar (div, not a button)",
  },
  {
    file: "apps/dashboard/src/inbox/searchable-inbox.css",
    selector: ".oa-ib-list-toolbar:not(.oa-ib-list-head)",
    property: "height",
    category: "structural-bar",
    reason: "Inbox list toolbar bar container (not a button)",
  },
  {
    file: "apps/dashboard/src/inbox/searchable-inbox.css",
    selector: ".oa-ib-list-toolbar.bulk-active",
    property: "height",
    category: "structural-bar",
    reason: "Inbox bulk-active toolbar bar container (not a button)",
  },
  {
    file: "apps/dashboard/src/inbox/searchable-inbox.css",
    selector: ".oa-ib-bulk-strip",
    property: "height",
    category: "structural-bar",
    reason:
      "Inbox mobile 1-row bulk action strip reserving 44px for 28px buttons (#5581)",
  },
  {
    file: "apps/dashboard/src/settings/appearance.css",
    selector: ".oa-appearance .pre",
    property: "height",
    category: "artwork",
    reason: "Non-button theme swatch preview graphic",
  },
  {
    file: "apps/dashboard/src/viewer/topNavV2.css",
    selector: "[data-topnav-mobile] .mob-row",
    property: "min-height",
    category: "structural-bar",
    reason: "Mobile viewer primary top-nav bar container",
  },
  {
    file: "apps/dashboard/src/viewer/topNavV2.css",
    selector: "[data-topnav-mobile] .mob-row.sub",
    property: "min-height",
    category: "structural-bar",
    reason: "Mobile viewer secondary toolbar bar container",
  },
  {
    file: "apps/dashboard/src/viewer/topNavV2.css",
    selector: "[data-flat-shelf][data-sheet-height] .shelf-tabs-row",
    property: "height",
    category: "structural-bar",
    reason: "Mobile sheet tab bar row reserving 44px clear of drag handle",
  },
  {
    file: "apps/dashboard/src/viewer/topNavV2.css",
    selector:
      "[data-flat-shelf][data-sheet-height] .shelf-tabs-row .shelf-tabs",
    property: "height",
    category: "structural-bar",
    reason: "Mobile sheet tablist strip container",
  },
  {
    file: "apps/dashboard/src/viewer/viewer.css",
    selector: ".oa-doc-img-handle",
    property: "height",
    category: "resize-handle",
    reason: "Vertical image drag-resize handle hit region (not a button)",
  },
];

describe("mobile button height guardrail (#5589)", () => {
  it("forbids unallowlisted mobile CSS height/min-height >= 36px across dashboard and @oa/ui", () => {
    const allowed = new Map<string, AllowlistEntry>();
    for (const entry of MOBILE_HEIGHT_ALLOWLIST) {
      expect(entry.selector).not.toContain("*");
      expect(entry.selector).not.toContain(",");
      expect(entry.reason.trim().length).toBeGreaterThan(0);
      const key = allowKey(entry);
      expect(allowed.has(key), `Duplicate allowlist key: ${key}`).toBe(false);
      allowed.set(key, entry);
    }

    const cssFiles = SCAN_CSS_ROOTS.flatMap((root) =>
      walkFiles(join(REPO_ROOT, root), ".css"),
    );
    expect(cssFiles.length).toBeGreaterThan(10);

    const matchedAllowKeys = new Set<string>();
    const unexpected: CssViolation[] = [];

    for (const absPath of cssFiles) {
      const relPath = relative(REPO_ROOT, absPath).replaceAll("\\", "/");
      const source = readFileSync(absPath, "utf8");
      for (const hit of scanCssSource(relPath, source)) {
        const key = allowKey(hit);
        if (allowed.has(key)) {
          matchedAllowKeys.add(key);
        } else {
          unexpected.push(hit);
        }
      }
    }

    expect(
      unexpected,
      `Found mobile CSS height/min-height >= 36px violations (keep compact 28px/24px visual faces and use ::after touch hit-target expansion, or add an exact allowlist entry with reason):\n${unexpected
        .map(
          (v) =>
            `  - ${v.file}:${v.line} [${v.context}] ${v.selector} { ${v.property}: ${v.value}; }`,
        )
        .join("\n")}`,
    ).toEqual([]);

    const stale = MOBILE_HEIGHT_ALLOWLIST.filter(
      (entry) => !matchedAllowKeys.has(allowKey(entry)),
    );
    expect(
      stale,
      `Remove stale allowlist entries that no longer match any CSS rule:\n${stale
        .map((e) => `  - ${e.file} :: ${e.selector} (${e.property})`)
        .join("\n")}`,
    ).toEqual([]);
  });

  it("forbids unallowlisted mobile/touch Tailwind height utilities >= 36px in TSX", () => {
    const tsxFiles = SCAN_TSX_ROOTS.flatMap((root) =>
      walkFiles(join(REPO_ROOT, root), ".tsx"),
    );
    expect(tsxFiles.length).toBeGreaterThan(20);

    const matchedAllowIndexes = new Set<number>();
    const unexpected: TsxViolation[] = [];
    for (const absPath of tsxFiles) {
      const relPath = relative(REPO_ROOT, absPath).replaceAll("\\", "/");
      const source = readFileSync(absPath, "utf8");
      for (const hit of scanTsxSource(relPath, source)) {
        const allowIdx = TSX_MOBILE_HEIGHT_ALLOWLIST.findIndex(
          (entry) =>
            entry.file === hit.file &&
            entry.token === hit.token &&
            hit.lineText.includes(entry.marker),
        );
        if (allowIdx !== -1) {
          matchedAllowIndexes.add(allowIdx);
        } else {
          unexpected.push(hit);
        }
      }
    }

    expect(
      unexpected,
      `Found mobile/touch Tailwind height utilities >= 36px (keep compact faces and use .oa-touch-hit):\n${unexpected
        .map(
          (v) =>
            `  - ${v.file}:${v.line} ${v.token} (${v.px}px) -> ${v.snippet}`,
        )
        .join("\n")}`,
    ).toEqual([]);

    const stale = TSX_MOBILE_HEIGHT_ALLOWLIST.filter(
      (_, idx) => !matchedAllowIndexes.has(idx),
    );
    expect(
      stale,
      `Remove stale TSX allowlist entries:\n${stale
        .map((e) => `  - ${e.file} :: ${e.token} (${e.marker})`)
        .join("\n")}`,
    ).toEqual([]);
  });

  describe("parser self-tests", () => {
    it("catches synthetic mobile button min-height: 40px and nested selectors", () => {
      const css = `
        @media (max-width: 600px) {
          .compact-btn {
            min-height: 40px;
          }
          .toolbar {
            & button {
              height: 44px;
            }
          }
        }
        @container (max-width: 520px) {
          .chip {
            min-height: 2.5rem;
          }
        }
      `;
      const hits = scanCssSource("synthetic.css", css);
      expect(hits.map((h) => [h.selector, h.property, h.px])).toEqual([
        [".compact-btn", "min-height", 40],
        [".toolbar button", "height", 44],
        [".chip", "min-height", 40],
      ]);
    });

    it("splits grouped selectors so an allowlisted input cannot exempt a sibling button", () => {
      const css = `
        @media (max-width: 520px) {
          .my-input,
          .my-btn {
            min-height: 40px;
          }
        }
      `;
      const hits = scanCssSource("grouped.css", css);
      expect(hits.map((h) => h.selector)).toEqual([".my-input", ".my-btn"]);
    });

    it("passes clean compact 28px/24px rules with ::after hit-target expansion and ignores desktop-only rules", () => {
      const css = `
        .desktop-btn {
          height: 44px;
        }
        @media (max-width: 600px) {
          .clean-btn {
            position: relative;
            height: 28px;
            min-height: 28px;
          }
          .clean-btn::after {
            content: "";
            position: absolute;
            inset: -9px 0;
          }
          .clean-xs {
            position: relative;
            height: 24px;
          }
          .clean-xs::after {
            content: "";
            position: absolute;
            inset: -11px 0;
          }
        }
        @media (min-width: 880px) {
          .desktop-only {
            min-height: 44px;
          }
        }
      `;
      expect(scanCssSource("clean.css", css)).toEqual([]);
    });

    it("catches mobile/touch Tailwind utility height inflations >= 36px (including arbitrary max-[], fractional scales, container queries, and mixed variant chains) and ignores compact sizes", () => {
      const tsx = `
        <Button className="h-7 max-md:min-h-9 max-[600px]:h-11" />
        <Button className="max-sm:h-[40px] pointer-coarse:min-h-[2.5rem] any-pointer-coarse:h-9.5" />
        <Button className="dark:max-md:min-h-10 max-[600px]:hover:h-13 [@container(max-width:520px)]:size-11" />
        <Button className="h-7 max-md:h-7 max-[600px]:h-7 max-md:min-h-[28px] oa-touch-hit" />
      `;
      expect(scanTsxSource("Synthetic.tsx", tsx).map((h) => h.token)).toEqual([
        "max-md:min-h-9",
        "max-[600px]:h-11",
        "max-sm:h-[40px]",
        "pointer-coarse:min-h-[2.5rem]",
        "any-pointer-coarse:h-9.5",
        "dark:max-md:min-h-10",
        "max-[600px]:hover:h-13",
        "[@container(max-width:520px)]:size-11",
      ]);
    });
  });
});
