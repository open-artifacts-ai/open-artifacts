import ts from "typescript";
import { parseTemplate } from "../../packages/bundle/src/template.ts";
import type { HostedContract } from "../../packages/shared/dist/hosted-contract.js";

type Binding = HostedContract["bindings"][string];
type BindingType = Exclude<Binding["type"], "durable_object_namespace">;
const arrays: Record<string, BindingType> = {
  d1_databases: "d1",
  kv_namespaces: "kv_namespace",
  r2_buckets: "r2_bucket",
  vectorize: "vectorize",
  ratelimits: "ratelimit",
  send_email: "send_email",
  services: "service",
};
const singles: Record<string, BindingType> = {
  ai: "ai",
  assets: "assets",
  browser: "browser",
};
const settings = new Set([
  "name",
  "main",
  "compatibility_date",
  "compatibility_flags",
  "workers_dev",
  "preview_urls",
  "routes",
  "triggers",
  "define",
  "observability",
]);

// Only vN tags encode an order. Other Wrangler tags are opaque.
export function tagVersion(tag: string) {
  return /^v[0-9]+$/.test(tag) ? BigInt(tag.slice(1)) : null;
}

/** Keep only a binding's name and kind. Fail on unfamiliar template sections
 * so a new family cannot be silently omitted. A class can precede its binding. */
export function hostedTemplate(jsonc: string) {
  const tpl = parseTemplate(jsonc);
  const bindings: HostedContract["bindings"] = Object.create(null);
  const durableObjects: HostedContract["durableObjects"] = Object.create(null);
  function bind(name: unknown, row: Binding) {
    if (typeof name !== "string" || Object.hasOwn(bindings, name))
      throw new Error(
        `missing or duplicate ${row.type} binding name: ${String(name)}`,
      );
    bindings[name] = row;
  }

  for (const [section, value] of Object.entries(tpl)) {
    if (settings.has(section)) continue;
    if (Object.hasOwn(singles, section)) {
      bind(value.binding, { type: singles[section] });
    } else if (Object.hasOwn(arrays, section)) {
      const field =
        section === "ratelimits" || section === "send_email"
          ? "name"
          : "binding";
      for (const entry of value) bind(entry[field], { type: arrays[section] });
    } else if (section === "vars") {
      for (const [name, variable] of Object.entries(value))
        bind(name, {
          type: typeof variable === "string" ? "plain_text" : "json",
        });
    } else if (section === "durable_objects") {
      for (const entry of value.bindings)
        bind(entry.name, {
          type: "durable_object_namespace",
          className: entry.class_name,
        });
    } else if (section === "migrations") {
      const tags = new Set<string>();
      let previous = 0n;
      for (const step of value) {
        const { tag, ...operations } = step;
        if (
          typeof tag !== "string" ||
          tags.has(tag) ||
          !Object.keys(operations).length
        )
          throw new Error(
            `invalid or duplicate Durable Object migration tag: ${String(tag)}`,
          );
        // Wrangler executes these in template order. Check before the
        // contract is canonicalized by class name and loses that order.
        const version = tagVersion(tag);
        if (version !== null) {
          if (version <= previous)
            throw new Error(
              `non-monotonic Durable Object migration tag: ${tag}`,
            );
          previous = version;
        }
        tags.add(tag);
        for (const [op, classes] of Object.entries(operations)) {
          if (
            !["new_classes", "new_sqlite_classes"].includes(op) ||
            !Array.isArray(classes) ||
            !classes.length
          )
            throw new Error(
              `unclassified Durable Object migration: ${tag} ${op}`,
            );
          for (const name of classes) {
            if (typeof name !== "string" || Object.hasOwn(durableObjects, name))
              throw new Error(
                `invalid or duplicate class in ${tag}: ${String(name)}`,
              );
            durableObjects[name] = {
              tag,
              storage: op === "new_classes" ? "kv" : "sqlite",
            };
          }
        }
      }
    } else throw new Error(`unclassified template section: ${section}`);
  }
  return { bindings, durableObjects };
}

export function checkOptionalBindings(source: string) {
  const file = ts.createSourceFile("env.ts", source, ts.ScriptTarget.Latest);
  const env = file.statements
    .filter(ts.isInterfaceDeclaration)
    .filter((node) => node.name.text === "Env");
  if (!env.length)
    throw new Error("Missing Env interface in apps/server/src/env.ts");
  for (const declaration of env) {
    for (const field of declaration.members) {
      if (!ts.isPropertySignature(field) || field.questionToken || !field.type)
        continue;
      const name = field.name.getText(file);
      if (name === "ARTIFACT_RUNTIME") continue;
      function visit(node: ts.Node) {
        if (ts.isIdentifier(node) && node.text === "DurableObjectNamespace")
          throw new Error(
            `#1315: ${name} must be optional in env.ts (${name}?: DurableObjectNamespace)`,
          );
        ts.forEachChild(node, visit);
      }
      visit(field.type);
    }
  }
}
