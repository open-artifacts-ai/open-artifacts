// The `tools/list` export for both MCP endpoints (#5661): input schemas kept to
// the JSON Schema subset every connector directory and model API accepts. Only
// the advertised schema changes; Zod still validates every call.

type Node = Record<string, unknown>;

const UUID_KEYS = "Keys are UUIDs.";

/** One schema node, rewritten. Keyword positions only, so a property may be named `const`. */
export function toWireSchema(schema: unknown): unknown {
  if (!schema || typeof schema !== "object" || Array.isArray(schema))
    return schema;
  const out: Node = {};
  let mappedOneOf: unknown[] | undefined;
  let mappedAnyOf: unknown[] | undefined;
  for (const [key, value] of Object.entries(schema as Node)) {
    switch (key) {
      case "properties":
      case "patternProperties":
        out[key] = Object.fromEntries(
          Object.entries(value as Node).map(([k, v]) => [k, toWireSchema(v)]),
        );
        break;
      case "items":
      case "additionalProperties":
      case "not":
        out[key] = Array.isArray(value)
          ? value.map(toWireSchema)
          : toWireSchema(value);
        break;
      case "allOf":
      case "prefixItems":
        out[key] = (value as unknown[]).map(toWireSchema);
        break;
      case "anyOf":
        mappedAnyOf = (value as unknown[]).map(toWireSchema);
        break;
      case "oneOf":
        mappedOneOf = (value as unknown[]).map(toWireSchema);
        break;
      case "const":
        out.enum = [value];
        break;
      // Handled below, once every other keyword is in place.
      case "propertyNames":
      case "exclusiveMinimum":
      case "exclusiveMaximum":
        break;
      default:
        out[key] = value;
    }
  }
  if (mappedAnyOf && mappedOneOf) {
    const existingAllOf = Array.isArray(out.allOf) ? out.allOf : [];
    out.allOf = [
      ...existingAllOf,
      { anyOf: mappedAnyOf },
      { anyOf: mappedOneOf },
    ];
  } else if (mappedAnyOf) {
    out.anyOf = mappedAnyOf;
  } else if (mappedOneOf) {
    out.anyOf = mappedOneOf;
  }
  const node = schema as Node;
  const step = out.type === "integer" ? 1 : 0;
  if (typeof node.exclusiveMinimum === "number")
    out.minimum = node.exclusiveMinimum + step;
  if (typeof node.exclusiveMaximum === "number")
    out.maximum = node.exclusiveMaximum - step;
  // `format: "uuid"` already says it; the pattern Zod adds beside it is 180
  // characters on every id (most of design_apply's size).
  if (out.format === "uuid") delete out.pattern;
  // A record's key rule is kept as prose.
  const keys = node.propertyNames as Node | undefined;
  const rule =
    keys?.format === "uuid"
      ? UUID_KEYS
      : typeof keys?.pattern === "string"
        ? `Keys match ${keys.pattern}.`
        : undefined;
  if (rule)
    out.description =
      typeof out.description === "string" ? `${out.description} ${rule}` : rule;
  return out;
}
