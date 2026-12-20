// Public CI only. Downstream reads the static JSON at a pinned SHA, never
// this generator or a proposed revision's packages, scripts or workflows.
import { execFileSync } from "node:child_process";
import { lstatSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  CONTENT_POLICY,
  INTERACTIVE_ROUTES,
  OAUTH_PROVIDER_ROUTES,
  type Policy,
  READONLY_TOKEN_ROUTES,
  ROUTE_POLICY,
  TEAM_ROUTES,
  TOOL_POLICY,
} from "../../apps/server/src/auth/route-policy-table.ts";
import {
  DEFAULT_RUNTIME_FLAGS,
  RUNTIME_FLAGS,
  runtimeFlagTier,
} from "../../packages/shared/dist/flags.js";
import { TEST_HOOK_REFUSALS } from "../../packages/shared/dist/hosted/test-hooks.js";
import {
  HOSTED_CONTRACT_MAX_BYTES,
  type HostedContract,
  HostedContractSchema,
  HostedDispositionSchema,
  parseHostedContract,
} from "../../packages/shared/dist/hosted-contract.js";
import {
  RATE_LIMITS,
  RATE_PREFIX,
  type RateKeyId,
} from "../../packages/shared/dist/rate-keys.js";
import { MIN_UPGRADE_FROM } from "../setup/src/version-guard.ts";
import {
  ADDITIVE_REVIEWED_MARK,
  migrationMarker,
  migrationReviewError,
  NON_ADDITIVE_MARK,
  nonAdditiveReason,
} from "./additive-sql.ts";
import {
  provenInvariants,
  verifyHostedInvariants,
} from "./hosted-invariants.ts";
import { rateKeyUses } from "./hosted-rate-keys.ts";
import {
  checkOptionalBindings,
  hostedTemplate,
  tagVersion,
} from "./hosted-template.ts";

const root = join(import.meta.dirname, "../..");
const contract = "contracts/hosted.v1.json";
const reviews = "contracts/changes";
const server = join(root, "apps/server");

type Rule = HostedContract["routes"][string];
function rule(key: string, p: Policy): Rule {
  // Only free-text explanations are intentionally omitted. A new auth
  // dimension must be classified before it can silently change a route.
  const known = (fields: string[]) => {
    for (const field of Object.keys(p))
      if (field !== "runtimeFlag" && !fields.includes(field))
        throw new Error(
          `unclassified authentication field for ${key}: ${field}`,
        );
  };
  const flags = p.runtimeFlag;
  const common = flags
    ? {
        runtimeFlags: typeof flags === "string" ? [flags] : [...flags].sort(),
      }
    : {};
  if ("artifact" in p) {
    known([
      "artifact",
      "guestArtifact",
      "signedIn",
      "planSharing",
      "allowDeleted",
      "anon401",
      "ctx",
    ]);
    if (p.ctx && Object.keys(p.ctx).some((field) => field !== "firstThumbnail"))
      throw new Error(`unclassified authentication context for ${key}`);
    return {
      ...common,
      auth: "artifact",
      action: p.artifact,
      ...(p.guestArtifact && { guestAction: p.guestArtifact }),
      ...(p.signedIn && { signedIn: p.signedIn }),
      ...(p.planSharing && { planSharing: p.planSharing }),
      ...(p.allowDeleted && { allowDeleted: p.allowDeleted }),
      ...(p.anon401 && { anon401: true }),
      ...(p.ctx?.firstThumbnail && { firstThumbnail: true }),
    };
  }
  if ("org" in p) {
    known(["org", "offWhen", "refuse"]);
    return {
      ...common,
      auth: "org",
      action: p.org,
      ...(p.offWhen && { offWhen: p.offWhen }),
      ...(p.refuse && { refuse: p.refuse }),
    };
  }
  for (const auth of ["user", "signed", "public"] as const) {
    if (auth in p) {
      known([auth]);
      return { ...common, auth };
    }
  }
  throw new Error(`unclassified route authentication: ${key}`);
}

function policies(table: Readonly<Record<string, Policy>>) {
  return Object.fromEntries(
    Object.entries(table).map(([key, p]) => [key, rule(key, p)]),
  );
}

export function routePolicies(
  table = ROUTE_POLICY,
  interactive = INTERACTIVE_ROUTES,
) {
  const routes = policies(table);
  for (const [field, keys] of [
    ["interactive", interactive],
    ["readOnlyToken", READONLY_TOKEN_ROUTES],
    ["team", TEAM_ROUTES],
  ] as const) {
    for (const key of keys) {
      if (!Object.hasOwn(routes, key))
        throw new Error(`unknown ${field} route: ${key}`);
      routes[key][field] = true;
    }
  }
  for (const key of OAUTH_PROVIDER_ROUTES) {
    if (Object.hasOwn(routes, key))
      throw new Error(`duplicate provider route: ${key}`);
    routes[key] = { auth: "oauth-provider" };
  }
  return routes;
}

function rateLimits(updates?: Map<string, string>) {
  const src = join(server, "src");
  const used = new Set<string>();
  for (const path of readdirSync(src, {
    recursive: true,
    encoding: "utf8",
  }).sort()) {
    if (!path.endsWith(".ts") || path.endsWith(".test.ts")) continue;
    const file = join(src, path);
    if (!lstatSync(file).isFile())
      throw new Error(`expected a regular file: ${path}`);
    const regenerate = updates
      ? (text: string) => updates.set(file, text)
      : undefined;
    for (const key of rateKeyUses(path, readFileSync(file, "utf8"), regenerate))
      used.add(key);
  }
  return Object.fromEntries(
    (Object.keys(RATE_PREFIX) as RateKeyId[]).map((id) => {
      if (!used.has(id)) throw new Error(`unused rate key: ${id}`);
      const row = RATE_LIMITS[id];
      return [
        id,
        { ...row, prefix: RATE_PREFIX[id], routes: [...row.routes].sort() },
      ];
    }),
  );
}

const migrationsDir = join(server, "migrations");
export function migrationIds(dir = migrationsDir) {
  return Object.fromEntries(
    readdirSync(dir)
      .filter((file) => file.endsWith(".sql"))
      .map((file) => {
        const sql = readFileSync(join(dir, file), "utf8");
        const marker = migrationMarker(sql);
        if (marker === NON_ADDITIVE_MARK) return [file, "non-additive"];
        if (marker === ADDITIVE_REVIEWED_MARK)
          return [file, "additive-reviewed"];
        return [
          file,
          nonAdditiveReason(sql) === null ? "additive-verified" : "unmarked",
        ];
      }),
  );
}

function checkIntroductions(
  base: HostedContract,
  actual: HostedContract,
  dir: string,
) {
  for (const [file, kind] of Object.entries(actual.migrations)) {
    if (Object.hasOwn(base.migrations, file) || kind === "additive-verified")
      continue;
    const sql = readFileSync(join(dir, file), "utf8");
    const error = migrationReviewError(sql);
    if (error) throw new Error(`add migrations ${file}: ${error}`);
  }

  // Removal and changes to shipped tag/storage require an explicit
  // non-additive disposition in the per-entry check below.
  const shipped = new Set(
    Object.values(base.durableObjects).map((row) => row.tag),
  );
  for (const [cls, { tag }] of Object.entries(actual.durableObjects)) {
    if (Object.hasOwn(base.durableObjects, cls)) continue;
    if (shipped.has(tag))
      throw new Error(
        `add durableObjects ${cls}: cannot reuse shipped migration tag ${tag}`,
      );
    const version = tagVersion(tag);
    if (
      version !== null &&
      [...shipped].some((old) => (tagVersion(old) ?? 0n) >= version)
    )
      throw new Error(
        `add durableObjects ${cls}: ${tag} must follow all shipped migration tags`,
      );
    for (const [name, binding] of Object.entries(actual.bindings))
      if (
        binding.type === "durable_object_namespace" &&
        binding.className === cls
      )
        throw new Error(
          `#1315: introduce ${cls} unbound in release 1, then add ${name} in release 2 until Phase 2 automates two-step WFP upload`,
        );
  }
}

export function generateHostedContract(
  updates?: Map<string, string>,
): HostedContract {
  return HostedContractSchema.parse({
    schemaVersion: 1,
    runtimeFlags: Object.fromEntries(
      RUNTIME_FLAGS.map((key) => [
        key,
        {
          defaultEnabled: DEFAULT_RUNTIME_FLAGS[key],
          tier: runtimeFlagTier(key),
        },
      ]),
    ),
    provenInvariants,
    rateLimits: rateLimits(updates),
    routes: routePolicies(),
    contentRoutes: policies(CONTENT_POLICY),
    tools: policies(TOOL_POLICY),
    hookRefusals: [...TEST_HOOK_REFUSALS].sort(),
    ...hostedTemplate(
      readFileSync(join(server, "wrangler.template.jsonc"), "utf8"),
    ),
    upgrade: { minimumFrom: MIN_UPGRADE_FROM },
    migrations: migrationIds(),
  });
}

/** UTF-16 code unit order at every depth, independent of locale and checkout. */
export function render(value: unknown): string {
  const json = JSON.stringify(
    value,
    (_key, v) =>
      v && typeof v === "object" && !Array.isArray(v)
        ? Object.fromEntries(
            Object.keys(v)
              .sort()
              .map((key) => [key, v[key]]),
          )
        : v,
    2,
  );
  return `${json}\n`;
}

function entries(data: HostedContract) {
  const {
    schemaVersion: _,
    hookRefusals,
    provenInvariants = [],
    ...tables
  } = data;
  const rows = new Map<string, string>();
  for (const [section, table] of Object.entries(tables))
    for (const [id, row] of Object.entries(table ?? {}))
      rows.set(`${section} ${id}`, render(row));
  for (const code of hookRefusals) rows.set(`hookRefusals ${code}`, code);
  for (const id of provenInvariants) rows.set(`provenInvariants ${id}`, id);
  return rows;
}

export function changes(
  base: HostedContract | null,
  next: HostedContract,
): string[] {
  if (base === null) return ["add hosted.v1"];
  const before = entries(base);
  const after = entries(next);
  const result = [];
  for (const key of new Set([...before.keys(), ...after.keys()])) {
    if (!before.has(key)) result.push(`add ${key}`);
    else if (!after.has(key)) result.push(`remove ${key}`);
    else if (before.get(key) !== after.get(key)) result.push(`change ${key}`);
  }
  return result.sort();
}

export function checkHostedContract(
  expected: HostedContract,
  committed: string,
  base: HostedContract | null,
  dispositions: unknown[],
  dir = migrationsDir,
): void {
  const actual = parseHostedContract(committed);
  const drift = changes(actual, expected);
  if (committed !== render(expected))
    throw new Error(
      `stale ${contract}: ${drift.join(", ") || "noncanonical JSON"}. Run pnpm generate-hosted-contract`,
    );

  if (base) checkIntroductions(base, actual, dir);
  const missing = new Set(changes(base, actual));
  for (const raw of dispositions) {
    const note = HostedDispositionSchema.parse(raw);
    for (const key of note.changes) {
      if (!missing.delete(key))
        throw new Error(`duplicate or stale hosted disposition: ${key}`);
      if (note.compatibility === "additive" && !key.startsWith("add "))
        throw new Error(`not additive: ${key}`);
    }
  }
  if (missing.size)
    throw new Error(
      `missing compatibility and test disposition in ${reviews}/<name>.json: ${[...missing].join(", ")}`,
    );
}

function readBounded(path: string) {
  const stat = lstatSync(join(root, path));
  if (!stat.isFile() || stat.size > HOSTED_CONTRACT_MAX_BYTES)
    throw new Error(`expected a bounded regular file at ${path}`);
  return readFileSync(join(root, path), "utf8");
}

function git(...args: string[]) {
  return execFileSync("git", args, { cwd: root, encoding: "utf8" }).trimEnd();
}

function check(expected: HostedContract) {
  verifyHostedInvariants(readBounded);
  checkOptionalBindings(readBounded("apps/server/src/env.ts"));
  // For a PR or merge group compare the tested merge tree to the event base.
  // Local runs and manual workflows use the branch point with main.
  const event = process.env.GITHUB_EVENT_NAME;
  const sha =
    process.env.BASE_SHA ||
    (event === "pull_request" || event === "merge_group"
      ? ""
      : git("merge-base", "origin/main", "HEAD"));
  if (!/^[0-9a-f]{40}$/.test(sha))
    throw new Error("missing or invalid hosted contract base SHA");
  const basePaths = new Set(
    git("ls-tree", "-r", "--name-only", sha, "--", "contracts").split("\n"),
  );
  const base = basePaths.has(contract)
    ? parseHostedContract(git("show", `${sha}:${contract}`))
    : null;
  // Only new notes count. A previous PR's disposition cannot cover a
  // removal, reintroduction, or subsequent change to the same entry.
  const notes = readdirSync(join(root, reviews))
    .filter(
      (name) => name.endsWith(".json") && !basePaths.has(`${reviews}/${name}`),
    )
    .map((name) => JSON.parse(readBounded(`${reviews}/${name}`)));
  checkHostedContract(expected, readBounded(contract), base, notes);
  console.log(
    `hosted.v1 matches server sources. Reviewed changes: ${changes(base, expected).length}.`,
  );
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    const updates =
      process.argv[2] === "--write" ? new Map<string, string>() : undefined;
    const data = generateHostedContract(updates);
    if (updates) {
      const bytes = render(data);
      parseHostedContract(bytes);
      const path = join(root, contract);
      if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink())
        throw new Error(`refusing to overwrite symlink: ${contract}`);
      for (const [file, text] of updates) {
        writeFileSync(file, text);
        console.log(`Updated rate keys in ${file}`);
      }
      writeFileSync(path, bytes);
      console.log(`Wrote ${contract}`);
    } else check(data);
  } catch (e) {
    console.error(`Hosted contract: ${e instanceof Error ? e.message : e}`);
    process.exitCode = 1;
  }
}
