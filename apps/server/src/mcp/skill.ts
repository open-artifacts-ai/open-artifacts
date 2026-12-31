// GET /skill.md on the app host: this instance's Agent Skill, from the
// pre-rendered template (skill.generated.ts) with its tokens filled in. One
// regex pass, memoized by host, limits and enabled features: no D1, no session, no Zod or Markdown work per request.
import {
  CONTEXT_BOOTSTRAP_FLAG,
  DOCS_UNIFY_MARKDOWN_FLAG,
  dataDocLimit,
  dataLimits,
  type Harness,
  harnessSkills,
  MCP_INSTANCE_CONFIG_FLAG,
  MCP_UNIFIED_MEMORY_FLAG,
  parseFeatures,
  parseHarness,
  REACT_RUNTIME_FLAG,
  type RuntimeFlags,
} from "@oa/shared";
import type { Context } from "hono";
import type { Env } from "../env.js";
import {
  type FlagUser,
  offlineFlags,
  type RuntimeFlagOptions,
  runtimeFlags,
} from "../flags/index.js";
import { type AppEnv, execCtx } from "../http/middleware.js";
import { busOn } from "../services/bus.js";
import {
  docsAvailable,
  docsCreationOpenFor,
} from "../services/docs-available.js";
import { githubReadsConfigured } from "../services/github-app.js";
import { BoundedMemo } from "../util/bounded-memo.js";
import { VERSION } from "../version.gen.js";
import {
  coreFormatHabits,
  docFormatLine,
  type FormatFeatures,
  planText,
} from "./instructions.js";
import {
  SKILL_HASH,
  SKILL_HASH_NO_SPACES,
  SKILL_PART_HASHES,
  SKILL_PART_HASHES_NO_SPACES,
  SKILL_PART_TEMPLATES,
  SKILL_PART_TEMPLATES_NO_SPACES,
  SKILL_TEMPLATE,
  SKILL_TEMPLATE_NO_SPACES,
} from "./skill.generated.js";
import { hostSlug, skillName, skillOrigin } from "./skill-common.js";
import {
  DOC_TOOL_CLOSE,
  DOC_TOOL_OPEN,
  SKILL_PARTS,
  type SkillPart,
  TOOL_COUNT_RE,
} from "./skill-template.js";

export const SKILL_PATH = "/skill.md";
export const SKILL_PART_PREFIX = "/skill/";
export const SKILL_PART_PATH = `${SKILL_PART_PREFIX}:part`;
export { SKILL_DOC_URI } from "./instructions.js";
export const IMPORT_DOC_URI = "openartifacts://docs/import";

type GithubEnv = Parameters<typeof githubReadsConfigured>[0];
type SkillEnv = GithubEnv &
  Pick<
    Env,
    | "APP_HOST"
    | "ENVIRONMENT"
    | "PLAN"
    | "SKILL_MD"
    | "BUS_HUB"
    | "DATA_DOC_BYTES"
    | "HOSTED"
    | "FEATURES"
    | "DOCS_PREVIEW"
  > &
  Partial<
    Pick<
      Env,
      "FLAG_OVERRIDES" | "QUONFIG_SDK_KEY" | "QUONFIG_ENV" | "INSTALL_ID" | "DB"
    >
  >;

const ANON_FLAG_USER: FlagUser = { id: "anon", role: "guest", email: "" };

/**
 * Evaluates instance-level runtime flags for public /skill.md routes (no
 * session). Offline envs (no QUONFIG_SDK_KEY) resolve from defaults +
 * FLAG_OVERRIDES + the workspace's Early Access opt-ins (#4308, one cached
 * D1 read). Always passes `allowStale:
 * false` so an expired snapshot never advertises a disabled feature.
 */
export async function skillRuntimeFlags(
  env: SkillEnv,
  ctx?: Pick<ExecutionContext, "waitUntil">,
  opts?: Omit<RuntimeFlagOptions, "allowStale">,
): Promise<RuntimeFlags> {
  return runtimeFlags(env as Env, ANON_FLAG_USER, ctx, {
    ...opts,
    allowStale: false,
  });
}

/**
 * Maps deployment switches + evaluated Quonfig runtime flags to the format
 * capabilities advertised in MCP instructions, RUNTIME_DOC and /skill.md.
 * Fail-closed: disabled flags are omitted from served agent guidance.
 */
export function formatFeaturesOf(
  env: Parameters<typeof docsAvailable>[0],
  flags: Partial<RuntimeFlags>,
): FormatFeatures {
  const docs = docsAvailable(env, flags);
  return {
    docs,
    docCreation: docsCreationOpenFor(env, flags),
    reactRuntime: flags[REACT_RUNTIME_FLAG] === true,
    instanceConfig: flags[MCP_INSTANCE_CONFIG_FLAG] === true,
    // Absent, not false, while off: nothing derived from it may differ.
    ...(flags[CONTEXT_BOOTSTRAP_FLAG] === true
      ? { contextBootstrap: true }
      : {}),
    ...(docs &&
    docsCreationOpenFor(env, flags) &&
    flags[DOCS_UNIFY_MARKDOWN_FLAG] === true
      ? { unifyMarkdown: true }
      : {}),
    ...(flags[MCP_UNIFIED_MEMORY_FLAG] === true ? { unifiedMemory: true } : {}),
  };
}

/** Internal isolate memo key for runtime flags (never exposed in HTTP headers). */
const flagMemoKey = (f: FormatFeatures): string =>
  `${f.docCreation ? 1 : 0}${f.instanceConfig ? 1 : 0}${f.unifiedMemory ? 1 : 0}${f.contextBootstrap ? 1 : 0}${f.unifyMarkdown ? "u" : ""}`;

const hasRuntimeFormatFlag = (f: FormatFeatures): boolean =>
  Boolean(
    f.docCreation === false ||
      f.docCreation ||
      f.instanceConfig ||
      f.unifyMarkdown ||
      f.unifiedMemory ||
      f.contextBootstrap,
  );

/** Parts whose rendered output and ETag depend on runtime feature flags. */
const isFlagAwarePart = (part: SkillPart): boolean =>
  part === "setup" || part === "files" || part === "tools" || part === "import";

/**
 * The doc-gated tool section (edit_doc) and the tool count, per install: kept
 * only when docsAvailable(env), as tools/list offers the tool (#2578).
 */
export const applyDocTools = (md: string, docs: boolean): string => {
  const withMarks = md.replace(TOOL_COUNT_RE, (_, all: string, none: string) =>
    docs ? all : none,
  );
  if (docs)
    return withMarks
      .replaceAll(DOC_TOOL_OPEN, "")
      .replaceAll(DOC_TOOL_CLOSE, "");
  const a = withMarks.indexOf(`\n\n${DOC_TOOL_OPEN}`);
  const b = withMarks.indexOf(DOC_TOOL_CLOSE);
  return a < 0 || b < a
    ? withMarks
    : withMarks.slice(0, a) + withMarks.slice(b + DOC_TOOL_CLOSE.length);
};

const FLAG_IF_RE =
  /<!--if:(!?)(docs|docCreation|reactRuntime|github|bus|instanceConfig|contextBootstrap|unifiedMemory)-->([\s\S]*?)<!--\/if:\1\2-->/g;

/**
 * Applies doc and inline runtime-flag gates to a pre-rendered skill template
 * BEFORE install tokens are substituted (so an install value containing marker
 * text is never cut).
 */
export const applyFeatureGates = (
  md: string,
  features: FormatFeatures & { github?: boolean; bus?: boolean },
): string => {
  const docs = Boolean(features.docs);
  let out =
    applyDocTools(md, docs) +
    (docs && features.docCreation === false
      ? "\nNew Docs creation is off.\n"
      : "");
  // Loop so nested feature gates (e.g. bus inside github for tool counts) resolve.
  for (;;) {
    const next = out.replace(
      FLAG_IF_RE,
      (
        _,
        neg: string,
        flag:
          | "docs"
          | "docCreation"
          | "reactRuntime"
          | "github"
          | "bus"
          | "instanceConfig"
          | "contextBootstrap"
          | "unifiedMemory",
        inner: string,
      ) => {
        const on =
          flag === "docCreation"
            ? docs && features.docCreation !== false
            : Boolean(features[flag]);
        return (neg === "!" ? !on : on) ? inner : "";
      },
    );
    if (next === out) break;
    out = next;
  }
  // #6162: apply Markdown -> Doc unification copy ONLY when flag is ON so
  // emitted templates and flag-OFF ETags stay byte-identical to main.
  if (features.unifyMarkdown) {
    out = out
      .replace(
        "- markdown: rendered with code highlighting and mermaid diagrams.\n",
        "",
      )
      .replace(
        '- **Markdown or documents**: `format: "markdown"`.',
        '- **Documents or Markdown**: `format: "doc"` (`format: "markdown"` transparently aliases to `"doc"`).',
      )
      .replace(
        '- **Mermaid**: `format: "markdown"` inside a fenced ```mermaid block.',
        '- **Mermaid**: `format: "doc"` inside a fenced ```mermaid block.',
      );
  }
  return out;
};

/**
 * The install has the spaces feature: the skill keeps its spaces lines
 * (list_spaces, the shared-space wording). Without it they are left out, as
 * tools/list and the server instructions leave them out (parity 1).
 */
const spacesIn = (env: Pick<Env, "FEATURES">): boolean =>
  parseFeatures(env.FEATURES).includes("spaces");

/**
 * The skill's upgrade line (with its paragraph break), or "" on HOSTED=1:
 * a hosted tenant can't run the self-host upgrade, and /upgrade.md is 404
 * there (review item 39).
 */
export const upgradeLine = (env: Pick<Env, "APP_HOST" | "HOSTED">): string =>
  env.HOSTED === "1"
    ? ""
    : `To upgrade this instance to the latest release: ${skillOrigin(env.APP_HOST)}/upgrade.md.\n\n`;

/** Public by default; SKILL_MD=off (any case) turns the route and resource off. */
export const skillEnabled = (env: Pick<Env, "SKILL_MD">): boolean =>
  env.SKILL_MD?.trim().toLowerCase() !== "off";

/**
 * The skill's words on the bus being part of setup. OA Product edits this;
 * plain words, no em dashes.
 */
export const busSetupLine = (origin: string): string =>
  `- The bus is part of Open Artifacts setup, not an extra. If you find no bus tools (oa_bus), setup is not finished: tell your person, and when they say go, follow the "Install the bus" step of ${origin}/llms.txt (it checks the download before running it; never run \`npx @open-artifacts/bus\`). They approve this machine once in their browser. See https://docs.open-artifacts.com/technical-details/the-bus.`;

/** #2476, #2477: the naming and first-page habits, taught only with the bus on. */
const FIRST_PAGE_HABIT =
  '- Setup is unfinished only when the `list_artifacts` tool with `scope: "mine"` shows no pages of your person on this instance (colleagues\' pages don\'t count). Only then, even in a new session, finish it now: ask your person what to call you (suggest a short name from the project) and check the bus `self` tool shows it. If they already have pages, never re-run setup or ask for a name again. Then publish the first page: a short page about the project you\'re in, with `visibility: "private"`. Right after publishing it, post a comment ("I\'m {name}, your agent. Type @{name} in any comment and I\'ll answer in the thread. Try it here.") and an ask to `me` ("What should I publish next?", options fitted to the project, such as "A status page for this project", "A summary of the README", "Nothing for now"). Deliver the result once in that thread. For "Nothing for now", use `react_to_comment` or stay silent. Do this once, never on later pages. Then tell your person Open Artifacts is connected, with the address and the page\'s link. Use your session name if they skipped naming, and follow that page so the mention and the pick reach you.';

export const FOLLOW_PR_LINE =
  "- On opening a connected GitHub PR, call the bus `follow` tool with its URL as `target`.\n";

export const busLine = (on: boolean, origin: string): string =>
  on
    ? "- Find peers by bus name with the oa_bus list_agents tool (it comes from the bus client, not from /mcp). Your harness's own session list does not show agents on other machines. Use the plain name for `send_message` and when referring to that peer on a page.\n" +
      "- For direct messages, use the bus tools installed for your harness: the oa_bus MCP server, or the oa-bus extension. Don't borrow another harness's config to get them. If they fail, report it to your lead or human with the error and any fix it suggests. Don't run that fix without your user's yes.\n" +
      busSetupLine(origin) +
      "\n" +
      FIRST_PAGE_HABIT +
      "\n"
    : "";

export const skillUrl = (env: SkillEnv): string | undefined =>
  skillEnabled(env) ? skillOrigin(env.APP_HOST) + SKILL_PATH : undefined;

/**
 * The per-harness line for `/skill.md?harness=`, or "" without a known
 * harness or with the bus off: the skill never teaches the bus when the hub is
 * off. Vendor-neutral on purpose (a neutral test fetches every variant): it
 * names tool names, never a harness path or a vendor. The shared-folder copy
 * names harnesses so an agent can pick its own tools (#1963).
 */
export const harnessNote = (
  harness: Harness | undefined,
  on: boolean,
): string => {
  if (!harness || !on) return "";
  const { busToolName, skillPath } = harnessSkills[harness];
  // #1963: ~/.agents/skills (pi and omp's copy) is read by Codex 0.94+,
  // OpenCode, OpenClaw and, when opted in, Hermes, so that copy names each
  // harness's bus tools.
  if (skillPath.startsWith("~/.agents/skills/"))
    return "Bus tools by harness\n\n- pi, oh-my-pi, OpenClaw and Hermes use `oabus_list_agents`, `oabus_send_message`.\n- Codex uses `mcp__oa_bus__list_agents`, `mcp__oa_bus__send_message`.\n- OpenCode and CyberStrike use `oa_bus_list_agents`, `oa_bus_send_message`.\n- Gemini CLI uses `mcp_oa_bus_*`.\n\n";
  // #5636: its hooks bring queued mail; `self` is the fallback.
  if (harness === "kimi-code")
    return `Queued messages arrive with your next prompt or when a turn ends. Idle chats cannot wake. If none arrive that way, call \`${busToolName("self")}\` each turn. Use \`${busToolName("follow")}\`, \`${busToolName("list_agents")}\` and \`${busToolName("send_message")}\`.\n\n`;
  if (harness === "kimi-work" || harness === "gemini-cli")
    return `Call \`${busToolName("self")}\` each turn for messages. Idle chats cannot wake.${harness === "kimi-work" ? " Chats on one project server share an address." : ""} Use \`${busToolName("follow")}\`, \`${busToolName("list_agents")}\` and \`${busToolName("send_message")}\`.\n\n`;
  return `This copy is for one harness: here \`${busToolName("list_agents")}\` is list_agents and \`${busToolName("send_message")}\` is send_message.\n\n`;
};

const memo = new BoundedMemo<string>();

/** FNV-1a, 32 bits: a short, stable suffix for an ETag. */
const fnv = (s: string): string => {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
};

/** The skill for this instance, optionally rendered for one harness. */
export async function renderSkill(
  env: SkillEnv,
  harness?: Harness | undefined,
  flags?: Partial<RuntimeFlags>,
): Promise<string> {
  const { plan, docBytes } = dataLimits(env);
  const hosted = env.HOSTED === "1" ? "h" : "";
  const spaces = spacesIn(env);
  const bus = busOn(env);
  const resolvedFlags = flags ?? (await skillRuntimeFlags(env));
  const docs = docsAvailable(env, resolvedFlags);
  const features = formatFeaturesOf(env, resolvedFlags);
  const key = `${env.ENVIRONMENT}|${env.APP_HOST}|${plan}|${docBytes}|${hosted}|${spaces ? "s" : ""}|${bus ? "b" : ""}|${docs ? "d" : ""}|${flagMemoKey(features)}${features.contextBootstrap ? "c" : ""}|${harness ?? ""}`;
  const hit = memo.get(key);
  if (hit !== undefined) return hit;
  const md = await fillSkillTokens(
    spaces ? SKILL_TEMPLATE : SKILL_TEMPLATE_NO_SPACES,
    env,
    plan,
    docBytes,
    bus,
    features,
  );
  // The harness note is inserted at render time, before "## Connect", so
  // the template (and every absent-harness byte) stays exactly as it was.
  const note = harnessNote(harness, bus);
  const out = !note
    ? md
    : md
        .replace("\n## Connect", `\n${note}## Connect`)
        // A refresh must keep the note: the same harness on the refetch URL.
        .replaceAll(
          `${skillOrigin(env.APP_HOST)}/skill.md`,
          `${skillOrigin(env.APP_HOST)}/skill.md?harness=${harness}`,
        );
  memo.set(key, out);
  return out;
}

const fillSkillTokens = (
  tpl: string,
  env: SkillEnv,
  plan: ReturnType<typeof dataLimits>["plan"],
  docBytes: number,
  bus: boolean,
  features: FormatFeatures,
): Promise<string> =>
  skillName(env.APP_HOST).then((name) => {
    const origin = skillOrigin(env.APP_HOST);
    const v: Record<string, string> = {
      ...planText(plan, docBytes),
      origin,
      host: env.APP_HOST,
      name,
      hostSlug: hostSlug(env.APP_HOST),
      version: VERSION,
      upgradeLine: upgradeLine(env),
      busPeers: busLine(bus, origin),
      followPr: bus ? FOLLOW_PR_LINE : "",
      formatHabits: coreFormatHabits(features),
      docFormat: docFormatLine(
        Boolean(features.docs),
        features.docCreation !== false,
        Boolean(features.unifyMarkdown),
      ),
    };
    // Before the values go in: an install value containing the marker text
    // must not be cut.
    return applyFeatureGates(tpl, {
      ...features,
      bus,
      github: githubReadsConfigured(env),
    }).replace(/\{\{(\w+)\}\}/g, (m, k: string) => v[k] ?? m);
  });

/** Parses `<part>.md` from `/skill/:part` into a known SkillPart (#3169). */
export const parseSkillPart = (
  raw: string | undefined,
): SkillPart | undefined => {
  if (!raw?.endsWith(".md")) return undefined;
  const stem = raw.slice(0, -3);
  return (SKILL_PARTS as readonly string[]).includes(stem)
    ? (stem as SkillPart)
    : undefined;
};

// Only these two parts name or count the optional GitHub tools. Cache the
// capability, never the credentials.
const githubVariant = (part: SkillPart, env: GithubEnv) =>
  (part === "setup" || part === "tools") && githubReadsConfigured(env)
    ? "-github"
    : "";

/** One on-demand skill part for this instance, memoized per isolate (#3169). */
export async function renderSkillPart(
  part: SkillPart,
  env: SkillEnv,
  flags?: Partial<RuntimeFlags>,
): Promise<string> {
  const { plan, docBytes } = dataLimits(env);
  const hosted = env.HOSTED === "1" ? "h" : "";
  const spaces = spacesIn(env);
  const bus = busOn(env);
  const flagAware = isFlagAwarePart(part);
  const resolvedFlags = flagAware
    ? (flags ?? (await skillRuntimeFlags(env)))
    : {};
  const docs = docsAvailable(env, resolvedFlags);
  const features = formatFeaturesOf(env, resolvedFlags);
  // Neutral parts do not evaluate rollout flags or vary their cache.
  // Keep creation guidance only in the flag-aware files/tools/import parts.
  if (!flagAware) delete features.docCreation;
  const key = `part|${part}${githubVariant(part, env)}|${env.ENVIRONMENT}|${env.APP_HOST}|${plan}|${docBytes}|${hosted}|${spaces ? "s" : ""}|${bus ? "b" : ""}|${docs ? "d" : ""}|${flagAware ? flagMemoKey(features) : ""}${part === "import" && features.reactRuntime ? "r" : ""}${part === "import" && features.contextBootstrap ? "c" : ""}`;
  const hit = memo.get(key);
  if (hit !== undefined) return hit;
  const tpl = spaces
    ? SKILL_PART_TEMPLATES[part]
    : SKILL_PART_TEMPLATES_NO_SPACES[part];
  const out = await fillSkillTokens(tpl, env, plan, docBytes, bus, features);
  memo.set(key, out);
  return out;
}

type EtagEnv = GithubEnv &
  Pick<
    Env,
    "PLAN" | "DATA_DOC_BYTES" | "FEATURES" | "BUS_HUB" | "DOCS_PREVIEW"
  > &
  Partial<Pick<Env, "FLAG_OVERRIDES">>;

/**
 * ETag: version, plan and the template's hash (a git-less build keeps one
 * VERSION across template changes), plus the data-doc limit when
 * DATA_DOC_BYTES overrides the plan's, and "nospaces-" (with that
 * template's hash) without the spaces feature, and "-bus" with the bus on
 * (#1486: busLine changes the bytes). The host is fixed per deploy.
 * A harness render adds a hash of its note, so a table or wording change is a
 * new ETag rather than a 304 under the same VERSION.
 */
export const skillEtag = (
  env: EtagEnv,
  harness?: Harness | undefined,
  flags?: Partial<RuntimeFlags>,
): string => {
  const { plan, docBytes } = dataLimits(env);
  const doc = docBytes === dataDocLimit(plan) ? "" : `-${docBytes}`;
  const hosted = env.HOSTED === "1" ? "-hosted" : "";
  const spaces = spacesIn(env);
  const baseHash = spaces ? SKILL_HASH : SKILL_HASH_NO_SPACES;
  const on = busOn(env);
  const note = harnessNote(harness, on);
  const docs = docsAvailable(env, flags ?? offlineFlags(env as Env))
    ? "-docs"
    : "";
  const bus = on ? "-bus" : "";
  const features = formatFeaturesOf(env, flags ?? offlineFlags(env as Env));
  const hash =
    hasRuntimeFormatFlag(features) ||
    features.contextBootstrap ||
    features.unifiedMemory
      ? fnv(
          `${baseHash}\0${coreFormatHabits(features)}${features.contextBootstrap ? "\0context-bootstrap" : ""}${features.unifiedMemory ? "\0unified-memory" : ""}`,
        )
      : baseHash;
  const tpl = spaces ? hash : `nospaces-${hash}`;
  return `"${VERSION}-${plan}${doc}${hosted}${docs}${bus}-${tpl}${note ? `-${fnv(note)}` : ""}"`;
};

/** ETag for GET /skill/<part>.md (#3169). */
export const skillPartEtag = (
  part: SkillPart,
  env: EtagEnv,
  flags?: Partial<RuntimeFlags>,
): string => {
  const { plan, docBytes } = dataLimits(env);
  const doc = docBytes === dataDocLimit(plan) ? "" : `-${docBytes}`;
  const hosted = env.HOSTED === "1" ? "-hosted" : "";
  const spaces = spacesIn(env);
  const baseHash = spaces
    ? SKILL_PART_HASHES[part]
    : SKILL_PART_HASHES_NO_SPACES[part];
  const docs = docsAvailable(
    env,
    isFlagAwarePart(part) ? (flags ?? offlineFlags(env as Env)) : {},
  )
    ? "-docs"
    : "";
  const bus = busOn(env) ? "-bus" : "";
  const flagAware = isFlagAwarePart(part);
  const features = flagAware
    ? formatFeaturesOf(env, flags ?? offlineFlags(env as Env))
    : {};
  const hash =
    part === "import"
      ? features.reactRuntime ||
        features.contextBootstrap ||
        features.unifyMarkdown ||
        features.unifiedMemory ||
        (features.docs && features.docCreation === false)
        ? fnv(
            `${baseHash}\0${features.reactRuntime ? "react-runtime" : ""}\0${features.docCreation === false ? "creation-off" : ""}${features.contextBootstrap ? "\0context-bootstrap" : ""}${features.unifiedMemory ? "\0unified-memory" : ""}${features.unifyMarkdown ? "\0unify-markdown" : ""}`,
          )
        : baseHash
      : flagAware && hasRuntimeFormatFlag(features)
        ? fnv(
            part === "files"
              ? `${baseHash}\0${docFormatLine(Boolean(features.docs), features.docCreation !== false, Boolean(features.unifyMarkdown))}${features.unifyMarkdown ? "\0unify-markdown" : ""}`
              : `${baseHash}\0tools\0${flagMemoKey(features)}`,
          )
        : baseHash;
  const tpl = spaces ? hash : `nospaces-${hash}`;
  return `"${VERSION}-${plan}${doc}${hosted}${docs}${bus}-${part}${githubVariant(part, env)}-${tpl}"`;
};

const serveMarkdown = async (
  c: Context<AppEnv>,
  etag: string,
  body: () => Promise<string>,
) => {
  const headers = {
    "Content-Type": "text/markdown; charset=utf-8",
    "Cache-Control": "public, max-age=0, must-revalidate",
    "Access-Control-Allow-Origin": "*",
    ETag: etag,
  };
  const inm = c.req.header("if-none-match");
  if (
    inm
      ?.split(/\s*,\s*/)
      .some((t) => t === etag || t === `W/${etag}` || t === "*")
  )
    return c.body(null, 304, headers);
  return c.body(await body(), 200, headers);
};

export async function serveSkill(c: Context<AppEnv>) {
  if (!skillEnabled(c.env)) return c.notFound();
  const harness = parseHarness(c.req.query("harness"));
  const flags = await skillRuntimeFlags(c.env, execCtx(c));
  return serveMarkdown(c, skillEtag(c.env, harness, flags), () =>
    renderSkill(c.env, harness, flags),
  );
}

/** GET /skill/<part>.md: on-demand skill parts (#3169). */
export async function serveSkillPart(c: Context<AppEnv>) {
  if (!skillEnabled(c.env)) return c.notFound();
  const part = parseSkillPart(c.req.param("part"));
  if (!part) return c.notFound();
  const flags = isFlagAwarePart(part)
    ? await skillRuntimeFlags(c.env, execCtx(c))
    : undefined;
  return serveMarkdown(c, skillPartEtag(part, c.env, flags), () =>
    renderSkillPart(part, c.env, flags),
  );
}
