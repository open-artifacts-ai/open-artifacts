// Schema for a trusted reader of contracts/hosted.v1.json. A review of a
// candidate SHA must use the reader's own version of this schema and fetch
// only the JSON. Never load a candidate's implementation or dependencies.
import { z } from "zod";
import { RATE_BINDINGS, RATE_CONDITIONS, RATE_SCOPES } from "./rate-keys.js";

export const HOSTED_CONTRACT_MAX_BYTES = 256 * 1024;
const name = z
  .string()
  .max(128)
  .regex(/^[A-Za-z][A-Za-z0-9_.-]*$/);
const route = z
  .string()
  .max(512)
  .regex(
    /^(?:ALL|GET|HEAD|POST|PUT|PATCH|DELETE) \/[A-Za-z0-9_.:/@*{}[\]^+-]*$/,
  );
const bindingName = z
  .string()
  .max(128)
  .regex(/^[A-Z_][A-Z0-9_]*$/);
const className = z
  .string()
  .max(128)
  .regex(/^[A-Za-z][A-Za-z0-9_]*$/);
const version = z.string().regex(/^\d{1,6}\.\d{1,6}\.\d{1,6}$/);
const unique = (values: string[]) => new Set(values).size === values.length;

const runtimeFlag = z.strictObject({
  defaultEnabled: z.boolean(),
  tier: z.enum(["internal", "beta", "ga"]),
});
const invariantId = z
  .string()
  .max(128)
  .regex(/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/);

const rateLimit = z.strictObject({
  prefix: z
    .string()
    .max(100)
    .regex(/^(?:[a-z0-9-]+(?::[a-z0-9-]+)*|\$\{installKey\}):$/),
  scope: z.enum(RATE_SCOPES),
  routes: z.array(route).nonempty().refine(unique),
  binding: z.enum(RATE_BINDINGS),
  fallback: z.enum(RATE_BINDINGS).optional(),
  when: z.enum(RATE_CONDITIONS).optional(),
});

const yes = z.literal(true).optional();
const common = {
  interactive: yes,
  readOnlyToken: yes,
  team: yes,
  runtimeFlags: z.array(name).nonempty().refine(unique).optional(),
};
const policy = z.discriminatedUnion("auth", [
  z.strictObject({
    ...common,
    auth: z.enum(["public", "signed", "user", "oauth-provider"]),
  }),
  z.strictObject({
    ...common,
    auth: z.literal("org"),
    action: name,
    offWhen: name.optional(),
    refuse: z.literal("admins_only").optional(),
  }),
  z.strictObject({
    ...common,
    auth: z.literal("artifact"),
    action: name,
    guestAction: name.optional(),
    signedIn: yes,
    allowDeleted: yes,
    anon401: yes,
    firstThumbnail: yes,
    planSharing: yes,
  }),
]);

// Only binding names, kinds, and the class targeted by a DO binding.
// In particular, vars, namespace IDs, secret values and SQL never cross.
const binding = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.enum([
      "ai",
      "assets",
      "browser",
      "d1",
      "kv_namespace",
      "r2_bucket",
      "ratelimit",
      "send_email",
      "vectorize",
      "plain_text",
      "json",
      "service",
    ]),
  }),
  z.strictObject({ type: z.literal("durable_object_namespace"), className }),
]);
const introduction = z.strictObject({
  tag: name,
  storage: z.enum(["sqlite", "kv"]),
});

export const HostedContractSchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    // A v1 base from before the public checks has neither field.
    runtimeFlags: z.record(name, runtimeFlag).optional(),
    provenInvariants: z.array(invariantId).nonempty().refine(unique).optional(),
    rateLimits: z.record(name, rateLimit),
    routes: z.record(route, policy),
    contentRoutes: z.record(route, policy),
    tools: z.record(name, policy),
    hookRefusals: z
      .array(
        z
          .string()
          .max(64)
          .regex(/^[a-z][a-z0-9_]*$/),
      )
      .nonempty()
      .refine(unique),
    bindings: z.record(bindingName, binding),
    durableObjects: z.record(className, introduction),
    upgrade: z.strictObject({ minimumFrom: version }),
    migrations: z.record(
      z
        .string()
        .max(160)
        .regex(/^\d{4}_[a-z0-9_]+\.sql$/),
      z.enum([
        "unmarked",
        "additive-verified",
        "additive-reviewed",
        "non-additive",
      ]),
    ),
  })
  .superRefine((data, ctx) => {
    if (data.runtimeFlags) {
      for (const section of ["routes", "contentRoutes", "tools"] as const) {
        for (const [key, rule] of Object.entries(data[section])) {
          for (const flag of rule.runtimeFlags ?? []) {
            if (!Object.hasOwn(data.runtimeFlags, flag))
              ctx.addIssue({
                code: "custom",
                path: [section, key, "runtimeFlags"],
                message: `Unknown runtime flag ${flag}`,
              });
          }
        }
      }
    }
    const prefixes = new Set<string>();
    for (const [id, row] of Object.entries(data.rateLimits)) {
      if (prefixes.has(row.prefix))
        ctx.addIssue({
          code: "custom",
          path: ["rateLimits", id],
          message: "Duplicate prefix",
        });
      prefixes.add(row.prefix);
      for (const key of row.routes) {
        if (!Object.hasOwn(data.routes, key))
          ctx.addIssue({
            code: "custom",
            path: ["rateLimits", id],
            message: `Missing route ${key}`,
          });
      }
    }
    for (const [id, row] of Object.entries(data.bindings)) {
      if (
        row.type === "durable_object_namespace" &&
        !Object.hasOwn(data.durableObjects, row.className)
      )
        ctx.addIssue({
          code: "custom",
          path: ["bindings", id],
          message: `Missing introduction for ${row.className}`,
        });
    }
  });
export type HostedContract = z.infer<typeof HostedContractSchema>;

export function parseHostedContract(json: string): HostedContract {
  if (new TextEncoder().encode(json).length > HOSTED_CONTRACT_MAX_BYTES)
    throw new Error("hosted.v1.json exceeds the size limit");
  return HostedContractSchema.parse(JSON.parse(json));
}

/** Public PR review metadata, separate from the machine-readable export. */
export const HostedDispositionSchema = z.strictObject({
  compatibility: z.enum(["additive", "compatible", "breaking"]),
  tests: z.string().trim().min(8).max(500),
  changes: z
    .array(z.string().regex(/^(?:add|change|remove) \S.*$/))
    .nonempty()
    .refine(unique),
});
export type HostedDisposition = z.infer<typeof HostedDispositionSchema>;
