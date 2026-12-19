import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const DASHBOARD_SRC = join(import.meta.dirname, "..", "src");

/**
 * Bucket B (#5216): self-hosted Cloudflare Access enterprise IdP strings.
 * Only the exact phrase "Cloudflare Access" is allowlisted in these files; any
 * other vendor mention in them still fails this test.
 */
const CLOUDFLARE_ACCESS_IDP_ALLOWLIST = new Set([
  "auth/ProviderIcon.tsx",
  "pages/SignIn.tsx",
  "settings/SignInMethods.tsx",
  "settings/loginCopy.ts",
]);

const FORBIDDEN_VENDOR_COPY =
  /\b(?:cloudflare|workers\s+(?:ai|paid|free)|worker\s+(?:secrets?|requests?)|durable\s+objects?)\b/i;

const FORBIDDEN_VENDOR_CODES = /\b(?:D1|R2|KV)\b/;

const URL_ONLY = /^https?:\/\/\S+$/;

function walkSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkSourceFiles(full));
    else if (/\.(?:ts|tsx)$/.test(entry.name)) out.push(full);
  }
  return out;
}

function collectUserCopyNodes(
  filePath: string,
  source: string,
): { line: number; text: string }[] {
  const sf = ts.createSourceFile(
    filePath,
    source,
    ts.ScriptTarget.Latest,
    true,
    filePath.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const found: { line: number; text: string }[] = [];

  const visit = (node: ts.Node) => {
    if (
      ts.isStringLiteral(node) ||
      ts.isNoSubstitutionTemplateLiteral(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node)
    ) {
      const parent = node.parent;
      const isModuleSpecifier =
        (ts.isImportDeclaration(parent) || ts.isExportDeclaration(parent)) &&
        parent.moduleSpecifier === node;
      const text = node.text.trim();
      if (!isModuleSpecifier && text && !URL_ONLY.test(text)) {
        const { line } = sf.getLineAndCharacterOfPosition(
          node.getStart(sf, false),
        );
        found.push({ line: line + 1, text });
      }
    } else if (ts.isJsxText(node)) {
      const text = node.getText(sf).trim();
      if (text) {
        const { line } = sf.getLineAndCharacterOfPosition(
          node.getStart(sf, false),
        );
        found.push({ line: line + 1, text });
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
  return found;
}

describe("dashboard user-facing vendor copy guard (#5216)", () => {
  it("contains no Cloudflare or infra vendor copy outside the tight Cloudflare Access IdP allowlist", () => {
    const violations: string[] = [];
    const seenAllowlisted = new Set<string>();

    for (const filePath of walkSourceFiles(DASHBOARD_SRC)) {
      const rel = relative(DASHBOARD_SRC, filePath).split(sep).join("/");
      const source = readFileSync(filePath, "utf8");
      const allowAccess = CLOUDFLARE_ACCESS_IDP_ALLOWLIST.has(rel);

      for (const { line, text } of collectUserCopyNodes(filePath, source)) {
        if (allowAccess && /Cloudflare Access/.test(text)) {
          seenAllowlisted.add(rel);
        }
        const scrubbed = allowAccess
          ? text.replaceAll("Cloudflare Access", "")
          : text;
        if (
          FORBIDDEN_VENDOR_COPY.test(scrubbed) ||
          FORBIDDEN_VENDOR_CODES.test(scrubbed)
        ) {
          violations.push(`${rel}:${line}: ${text.slice(0, 140)}`);
        }
      }
    }

    expect(violations).toEqual([]);
    expect([...seenAllowlisted].sort()).toEqual(
      [...CLOUDFLARE_ACCESS_IDP_ALLOWLIST].sort(),
    );
  });
});
