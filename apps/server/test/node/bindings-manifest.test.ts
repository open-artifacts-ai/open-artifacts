import { readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const SERVER = join(import.meta.dirname, "../..");

const VALID_CATEGORIES = new Set([
  "required",
  "optional_zero_cost",
  "optional_provisioned",
  "test_only",
] as const);

type Category =
  | "required"
  | "optional_zero_cost"
  | "optional_provisioned"
  | "test_only";

interface ManifestEntry {
  category: Category;
  section: string;
  reason: string;
}

interface BindingsManifest {
  version: number;
  bindings: Record<string, ManifestEntry>;
}

const NON_BINDING_TOP_LEVEL_KEYS = new Set([
  "name",
  "main",
  "compatibility_date",
  "compatibility_flags",
  "workers_dev",
  "preview_urls",
  "routes",
  "migrations",
  "triggers",
  "define",
  "observability",
]);

const BINDING_TOP_LEVEL_KEYS = new Set([
  "browser",
  "ai",
  "images",
  "assets",
  "d1_databases",
  "r2_buckets",
  "kv_namespaces",
  "vectorize",
  "services",
  "queues",
  "send_email",
  "durable_objects",
  "ratelimits",
  "vars",
]);

/** Strip JSONC comments and trailing commas, matching packages/bundle/src/template.ts. */
function stripJsonc(text: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const c = text[i] as string;
    const n = text[i + 1];
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j + 1;
    } else if (c === "/" && n === "/") {
      while (i < text.length && text[i] !== "\n") i++;
    } else if (c === "/" && n === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end < 0 ? text.length : end + 2;
    } else {
      out += c;
      i++;
    }
  }
  return out.replace(/,(\s*[}\]])/g, "$1");
}

function extractTemplateBindings(
  tpl: Record<string, unknown>,
): Map<string, string> {
  const found = new Map<string, string>();
  const add = (name: unknown, section: string) => {
    if (typeof name !== "string" || !name) {
      throw new Error(
        `Invalid binding name in section ${section}: ${String(name)}`,
      );
    }
    if (found.has(name)) {
      throw new Error(
        `Duplicate binding name "${name}" in wrangler.template.jsonc (${found.get(name)} and ${section})`,
      );
    }
    found.set(name, section);
  };

  for (const key of Object.keys(tpl)) {
    if (
      !NON_BINDING_TOP_LEVEL_KEYS.has(key) &&
      !BINDING_TOP_LEVEL_KEYS.has(key)
    ) {
      throw new Error(
        `Unhandled top-level key "${key}" in wrangler.template.jsonc — categorize it in bindings-manifest.test.ts and bindings.manifest.json`,
      );
    }
  }

  for (const single of ["browser", "ai", "images", "assets"] as const) {
    const entry = tpl[single] as { binding?: string } | undefined;
    if (entry?.binding) add(entry.binding, single);
  }

  for (const list of [
    "d1_databases",
    "r2_buckets",
    "kv_namespaces",
    "vectorize",
    "services",
  ] as const) {
    const items = tpl[list] as Array<{ binding?: string }> | undefined;
    for (const item of items ?? []) add(item.binding, list);
  }

  const queues = tpl.queues as
    | { producers?: Array<{ binding?: string }> }
    | undefined;
  for (const p of queues?.producers ?? []) add(p.binding, "queues");

  for (const item of (tpl.send_email as Array<{ name?: string }> | undefined) ??
    []) {
    add(item.name, "send_email");
  }

  const durableObjects = tpl.durable_objects as
    | { bindings?: Array<{ name?: string }> }
    | undefined;
  for (const item of durableObjects?.bindings ?? []) {
    add(item.name, "durable_objects");
  }

  for (const item of (tpl.ratelimits as Array<{ name?: string }> | undefined) ??
    []) {
    add(item.name, "ratelimits");
  }

  const vars = tpl.vars as Record<string, unknown> | undefined;
  for (const key of Object.keys(vars ?? {})) {
    add(key, "vars");
  }

  return found;
}

/** Parse `export interface Env` in apps/server/src/env.ts -> Map<propName, isOptional>. */
function parseEnvProperties(envSourcePath: string): Map<string, boolean> {
  const src = ts.createSourceFile(
    envSourcePath,
    readFileSync(envSourcePath, "utf8"),
    ts.ScriptTarget.Latest,
    true,
  );
  const props = new Map<string, boolean>();
  for (const stmt of src.statements) {
    if (ts.isInterfaceDeclaration(stmt) && stmt.name.text === "Env") {
      for (const member of stmt.members) {
        if (ts.isPropertySignature(member) && member.name) {
          const name = ts.isIdentifier(member.name)
            ? member.name.text
            : ts.isStringLiteral(member.name)
              ? member.name.text
              : null;
          if (name) props.set(name, member.questionToken !== undefined);
        }
      }
    }
  }
  return props;
}

describe("bindings.manifest.json contract", () => {
  const tpl = JSON.parse(
    stripJsonc(readFileSync(join(SERVER, "wrangler.template.jsonc"), "utf8")),
  ) as Record<string, unknown>;
  const manifest = JSON.parse(
    readFileSync(join(SERVER, "bindings.manifest.json"), "utf8"),
  ) as BindingsManifest;
  const templateBindings = extractTemplateBindings(tpl);
  const envProps = parseEnvProperties(join(SERVER, "src/env.ts"));

  it("has 1:1 exact coverage between bindings.manifest.json and wrangler.template.jsonc", () => {
    const manifestKeys = Object.keys(manifest.bindings).sort();
    const templateKeys = [...templateBindings.keys()].sort();

    const missing = templateKeys.filter((k) => !(k in manifest.bindings));
    const stale = manifestKeys.filter((k) => !templateBindings.has(k));

    expect(
      missing,
      `Uncategorized bindings in wrangler.template.jsonc: ${missing.join(", ")}`,
    ).toEqual([]);
    expect(
      stale,
      `Stale entries in bindings.manifest.json: ${stale.join(", ")}`,
    ).toEqual([]);
    expect(manifestKeys).toEqual(templateKeys);
  });

  it("every manifest entry has a valid category, matching section, and non-empty reason", () => {
    expect(manifest.version).toBe(1);
    for (const [name, entry] of Object.entries(manifest.bindings)) {
      expect(
        VALID_CATEGORIES.has(entry.category),
        `${name} has invalid category: ${String(entry.category)}`,
      ).toBe(true);
      expect(entry.section, `${name} section mismatch`).toBe(
        templateBindings.get(name),
      );
      expect(
        typeof entry.reason === "string" && entry.reason.trim().length > 0,
        `${name} must have a non-empty reason`,
      ).toBe(true);
    }
  });

  it("every manifest binding exists on Env and every optional_* / test_only binding is optional (?:) in src/env.ts", () => {
    for (const [name, entry] of Object.entries(manifest.bindings)) {
      expect(
        envProps.has(name),
        `${name} is in bindings.manifest.json but missing from interface Env in src/env.ts`,
      ).toBe(true);
      if (
        entry.category === "optional_zero_cost" ||
        entry.category === "optional_provisioned" ||
        entry.category === "test_only"
      ) {
        expect(
          envProps.get(name),
          `${name} is categorized as ${entry.category} and must be declared optional (?:) in src/env.ts`,
        ).toBe(true);
      }
    }
  });
});
