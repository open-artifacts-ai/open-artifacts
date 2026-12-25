// GET /llms.txt on the app host: this instance's setup guide for any AI agent
// (Connect, Restart, Verify, Troubleshoot). All of its wording lives in this
// file. The dashboard clients come from agentClients (@oa/shared). Additional
// manual connections below do not change Settings → Connections.
// Public: the instance's address and nothing else (no user data, no tokens).
// Memoized by app host and feature switches. No session. The public Memory
// flag can include workspace Early Access. With OAUTH_STORE dual or d1, serveAppHost's store
// marker check still runs first, as on every app-host path but /healthz: an
// OAuthStoreConfigError from it is a 503, and any other failure there (D1
// erroring on a cold isolate) is uncaught.
import {
  agentClients,
  hostSlug,
  MEMORY_MCP_PATH,
  PRODUCT_NAME,
  type Snippet,
  secretFile,
} from "@oa/shared";
import type { Context } from "hono";
import type { Env } from "../env.js";
import { type AppEnv, execCtx } from "../http/middleware.js";
import { busOn } from "../services/bus.js";
import { BoundedMemo } from "../util/bounded-memo.js";
import {
  BUS_PKG,
  BUS_PKG_WHY,
  SKILL_COMMAND_MIN_BUS,
  VERSION,
} from "../version.gen.js";
import {
  BUS_CHECK_STOP,
  type BusPin,
  busInstallBlocks,
  busNoPin,
  pinHasSkillCommand,
} from "./bus-install.js";
import { isMemoryEnabled } from "./oauth-api.js";
import { SKILL_PATH, skillEnabled } from "./skill.js";
import { skillOrigin } from "./skill-common.js";

export const LLMS_PATH = "/llms.txt";

/**
 * The Claude Code plugin block. Off until the plugin is published: while
 * off, the guide leaves the block out entirely.
 */
export const CLAUDE_PLUGIN_ENABLED = false;

/** The plugin's marketplace, name and the option that points it at an instance. */
export const CLAUDE_PLUGIN = {
  marketplace: "open-artifacts-ai/open-artifacts",
  name: "open-artifacts",
  option: "instance_url",
} as const;

/** The MCP server name every client snippet registers. */
const SERVER_NAME = "open-artifacts";

type LlmsEnv = Pick<Env, "APP_HOST" | "SKILL_MD"> & Parameters<typeof busOn>[0];

const KIMI_WORK_HOME =
  "~/Library/Application Support/kimi-desktop/daimon-share/daimon";

/** Manual OAuth connections with no Desktop toggle or dashboard card. */
function manualClients(mcpUrl: string): Snippet[] {
  return [
    {
      agent: "Kimi Work",
      variant: "oauth",
      language: "json",
      file: `${KIMI_WORK_HOME}/runtime/kimi-code/home/mcp.json`,
      code: JSON.stringify(
        { mcpServers: { [SERVER_NAME]: { url: mcpUrl, auth: "oauth" } } },
        null,
        2,
      ),
      hint: "Open a local Work project in Kimi for macOS first. Confirm the daimon folder exists. If KIMI_SHARE_DIR is set, use its daimon folder. Leave Kimi Code CLI and Codex settings alone.",
      verify:
        "Restart Kimi, sign in through the browser and check that open-artifacts lists publish_artifact in Work.",
      reload: "Quit Kimi completely and reopen the Work project.",
    },
    {
      agent: "Kimi Code",
      variant: "oauth",
      language: "json",
      file: "~/.kimi-code/mcp.json",
      code: JSON.stringify(
        { mcpServers: { [SERVER_NAME]: { url: mcpUrl } } },
        null,
        2,
      ),
      hint: "Use the standalone `kimi` terminal client. If KIMI_CODE_HOME is set, use the mcp.json inside it. Kimi Work on macOS has its own profile and settings.",
      verify:
        "Run `/mcp-config login open-artifacts` in Kimi Code, sign in through the browser and check the tools with `/mcp`.",
      reload: "Start a new session with `/new`.",
    },
    {
      agent: "Gemini CLI",
      variant: "oauth",
      language: "json",
      file: "~/.gemini/settings.json",
      code: JSON.stringify(
        { mcpServers: { [SERVER_NAME]: { httpUrl: mcpUrl } } },
        null,
        2,
      ),
      hint: "Use the gemini terminal client in a trusted project. If GEMINI_CLI_HOME is set, use the .gemini folder inside it. Gemini on the web and Antigravity have separate setup.",
      verify:
        "Run `/mcp auth open-artifacts` in Gemini CLI, sign in through the browser and check the tools with `/mcp`.",
      reload: "Use `/mcp reload` or restart Gemini CLI.",
    },
  ];
}

const orcaSetup = (bus: boolean) =>
  `**Orca.** In orca.dev, use the section for the CLI running in the worktree (such as Claude Code, Codex CLI or OpenCode). Configure it once on the machine that runs it. In an itsorca.dev pod, check which home and tools the pod can access. The orca-desktop.com MCP server manages containers.${bus ? " With multiple instances, an explicit folder mapping wins. A registered Git worktree otherwise inherits the primary checkout's mapping. A separate clone or an isolated pod may need its own bus setup. Check `oa-bus status --instances` where the CLI runs. If a mapping is missing, have the person run `oa-bus use` in a terminal in that worktree." : ""}`;

/** The guide's inputs for one instance. */
export const llmsInputs = (host: string) => {
  const origin = skillOrigin(host);
  const mcpUrl = `${origin}/mcp`;
  const tokenFile = secretFile("pat", { hostSlug: hostSlug(host) });
  // The dashboard's call (Settings → Connections). Token variants read the file at
  // connect time (headersHelper, http_headers_helper, {file:}): never a token.
  const all = agentClients(mcpUrl, { tokenFile });
  const clients = all
    .filter((s) => s.variant === "oauth")
    .flatMap((s) =>
      s.agent === "Generic" ? [...manualClients(mcpUrl), s] : [s],
    );
  const tokens = all.filter((s) => s.variant === "token");
  return { origin, mcpUrl, tokenFile, clients, tokens };
};

const intro = (s: Snippet) =>
  s.file
    ? `Add this to \`${s.file}\` (create the file if it doesn't exist, and keep any servers already in it):`
    : s.language === "bash"
      ? "Run:"
      : "Add this to your client's MCP configuration (keep any servers already in it):";

const clientBlock = (s: Snippet) =>
  [
    `### ${s.agent}`,
    intro(s),
    `\`\`\`${s.language}`,
    s.code,
    "```",
    ...(s.hint ? [`Note: ${s.hint}`] : []),
    `Then: ${s.verify}`,
  ].join("\n");

/** One client's token-file setup, or a note when it has none (Cursor). */
const tokenBlock = (agent: string, s: Snippet | undefined) =>
  s
    ? [
        `#### ${agent}`,
        ...(s.language === "text"
          ? [s.code]
          : [intro(s), `\`\`\`${s.language}`, s.code, "```"]),
        ...(s.hint ? [`Note: ${s.hint}`] : []),
        `Then: ${s.verify}`,
      ].join("\n")
    : `#### ${agent}\nNo token-file option: sign in through the browser as above.`;

const pluginBlock = (origin: string) => {
  const { marketplace, name, option } = CLAUDE_PLUGIN;
  return `### Claude Code: prefer the plugin
If you are Claude Code, install the ${PRODUCT_NAME} plugin instead of the plain server above. It adds the server and the skill together, and points them at this instance through the plugin's own option:
\`\`\`bash
claude plugin marketplace add ${marketplace}
claude plugin install ${name}
printf '{"${option}":"${origin}"}' | claude plugin configure ${name} --values-stdin
\`\`\`
Then run \`claude plugin configure ${name}\` and check \`${option}\` shows ${origin}. If the plugin can't be installed, use the Claude Code section above.

`;
};

/**
 * The setup order when the bus is on for this instance (busOn). The bus is
 * part of setup, not an add-on: one numbered sequence, agreed once. OA Product
 * edits this wording; keep it plain, no em dashes.
 */
const SETUP_STEPS_TITLE = "## Setup steps";
const SETUP_STEPS_INTRO =
  "Do these in order. They are all part of setup, so don't stop to offer the bus as an option.";
/**
 * How the name gets set per harness. A slash command is typed by the person
 * (an agent cannot type one), and each marks the name chosen so the agent
 * stays in the @ list between sessions: Claude Code reads the session file's
 * nameSource, pi and Codex send a chosen rename. OA Product edits this; no em dashes.
 */
const NAMING_HARNESS =
  "To set it: in Claude Code, ask them to type `/rename <name>`; in Claude Desktop's Code tab, to rename the session in Desktop; in Codex, `/rename <name>`; in pi, `/name <name>`. Use the name they give, or your suggestion if they say yes to it. If they skip it, carry on with your session name. After they say it's done, check the bus `self` tool; the new name can take a few seconds to show.";
/**
 * The skill is a step of its own (#2624), so a session started after setup has
 * it even when the bus install was refused or failed. OA Product edits this; no em dashes.
 */
const skillStep = (
  origin: string,
  pin: BusPin | null,
  plugin: boolean,
  skillMin: string | null,
) => {
  const report =
    'When the check passes, or you have saved the file yourself, tell the person: "The Open Artifacts skill is installed for {harness}." ({harness} is the name of your agent tool.)';
  const follow = `Then read ${origin}${SKILL_PATH} now and follow it from now on.`;
  const manual = `If the installer doesn't know your harness (the check finds none of its harnesses), or these commands can't run, save ${origin}${SKILL_PATH} the way your harness keeps skills, and tell the person where you saved it.`;
  const saveByHand = `Save ${origin}${SKILL_PATH} the way your harness keeps skills, and tell the person where you saved it.`;
  const checkCmd = `skill --check --instance ${origin}`;
  const installCmd = `skill --instance ${origin}`;
  const bySkill =
    pin && pinHasSkillCommand(pin.version, skillMin)
      ? `Run this. Like the bus step, it downloads a checked copy of the bus and runs from that. It prints one line per harness with where the skill is saved, and exits 0 only if it is saved for all of them:\n\n${busInstallBlocks(origin, pin, checkCmd)}\n\nIf it exits non-zero, save the skill with this, which changes nothing about the bus, then run the check again:\n\n${busInstallBlocks(origin, pin, installCmd)}\n\nIf a command fails or prints MISMATCH, don't try another way to run the bus: ${manual}`
      : pin
        ? `This instance's pinned bus (version ${pin.version}) has no \`skill\` command, so there is no command to run for this. ${saveByHand}`
        : `This build has no checked bus release, so there is no command to run from a checked copy. If \`oa-bus\` is already on this machine, \`oa-bus ${checkCmd}\` prints where the skill is saved and \`oa-bus ${installCmd}\` saves it. Otherwise, ${saveByHand.charAt(0).toLowerCase()}${saveByHand.slice(1)}`;
  const stands =
    "This step still applies if the bus step failed or was refused.";
  if (plugin) {
    const { name } = CLAUDE_PLUGIN;
    return `**Install the skill.** ${stands} If you are Claude Code, install the ${name} plugin as described under "Claude Code: prefer the plugin" below. The plugin brings the skill. Check it with \`claude plugin list\`: ${name} is listed and enabled. ${report} ${follow}\n\nOn any other harness: ${bySkill} ${report} ${follow}`;
  }
  return `**Install the skill.** ${stands} ${bySkill} ${report} ${follow}`;
};
const setupSteps = (
  origin: string,
  mcpUrl: string,
  skill: boolean,
  pin: BusPin | null,
  pinWhy: string,
  plugin: boolean,
  skillMin: string | null,
): string[] => [
  `**Connect.** Add the MCP server at \`${mcpUrl}\` to your agent tool and log in through the person's browser. Never ask them to paste a token into the chat.`,
  `**Install the bus.** ${
    pin
      ? `Run these in a shell, in order. They download one copy of the bus (version ${pin.version}), check it against this instance's pin, and run the installer from that checked copy. Never run \`npx @open-artifacts/bus\` instead: it would download a second copy that nobody checked.\n\n${busInstallBlocks(origin, pin)}\n\n${BUS_CHECK_STOP}`
      : busNoPin(pinWhy)
  } The bus is how you hear when your person comments or answers an ask on your pages, even with one agent on one machine. They approve this machine once, in their browser. For T3 Code, follow the [bus guide](https://docs.open-artifacts.com/technical-details/the-bus.md). Have the person paste the code only into T3 Code's sign-in page.`,
  ...(skill ? [skillStep(origin, pin, plugin, skillMin)] : []),
  "**Habit lines.** The installer asks nothing about habits: the bus sends its rules to each session. It prints one line if it removed an old habit block.",
  "**Check.** The bus tools load when your session restarts or reloads. If the installer says to restart, tell the person the next session finishes setup by itself, then restart. Check after the restart: the bus `self` tool answers with your name and the server's tool list shows `publish_artifact`. If it still doesn't, setup is not done: tell the person what failed and the exact fix.",
  `**Ask what to call you.** Ask your person what to call you. Suggest a short name from the project, such as "Acme Web". Tell them it's the name they'll type after @ in comments. Set it, then check that the bus \`self\` tool shows it. ${NAMING_HARNESS}`,
  `**Publish a first page.** Publish a short page about the project you're in (what it is and what you're working on) with \`visibility: "private"\`. On this first page only, right after publishing and before you give them the link: (a) follow the page with the bus \`follow\` tool so other people's new comments there reach you too (skip this if the bus step failed); (b) post a comment on it with \`add_comment\`: "I'm {name}, your agent. Type @{name} in any comment and I'll answer in the thread. Try it here." ({name} is the name the person gave you in setup, or else your session name); (c) post an ask with \`add_comment\`, with \`to\` set to \`me\` (your person): "What should I publish next?", with options such as "A status page for this project", "A summary of the README" and "Nothing for now" (fit the options to the project). Then tell the person Open Artifacts is connected, with the address ${origin} and the link to this page. Deliver the result once in that thread. For "Nothing for now", use \`react_to_comment\` or stay silent.`,
];
const SETUP_FAILURE =
  "If the bus step fails, tell the person: \"Open Artifacts is connected, but the bus isn't, so I won't see your comments unless you tell me. To fix it: <the installer's printed fix>.\"";
const setupBlock = (
  origin: string,
  mcpUrl: string,
  skill: boolean,
  pin: BusPin | null,
  pinWhy: string,
  plugin: boolean,
  skillMin: string | null,
) =>
  `${SETUP_STEPS_TITLE}\n\n${SETUP_STEPS_INTRO}\n\n${setupSteps(
    origin,
    mcpUrl,
    skill,
    pin,
    pinWhy,
    plugin,
    skillMin,
  )
    .map((t, i) => `${i + 1}. ${t}`)
    .join("\n")}\n\n${SETUP_FAILURE}\n\n`;

/**
 * Environment guard at the top of llms.txt: catches chat apps (including those
 * with a sandboxed Linux VM or linked-computer shell) before coding-agent
 * instructions, redirects Claude Desktop users to the Code tab first, and gives
 * a plain-language custom-connector fallback. OA Product edits this wording;
 * keep it plain, no em dashes.
 */
export const CHAT_APPS_TITLE = "First: check what app you are in";
export const CODING_AGENTS_TITLE = "For coding agents";
export const CHAT_APPS_DOCS =
  "https://docs.open-artifacts.com/getting-started/connect-your-agents#web-and-mobile-apps";
const chatAppsBlock = (
  mcpUrl: string,
  origin: string,
  bus: boolean,
  memory: boolean,
) =>
  `## ${CHAT_APPS_TITLE}

If you are in a chat app (claude.ai, Claude Desktop's Chat or Cowork tab, ChatGPT, or mobile chat), you cannot run the setup steps below, even if you have a sandboxed Linux VM or linked-computer shell. STOP HERE and ignore the rest of this file.

In your reply to the person, do NOT mention npm, checksums, skills, tool names, or "the bus", and do NOT offer to install anything on their computer from Chat or Cowork.

Give them these two options in plain language:

1. Best option (${bus ? "full setup with live comment auto-replies" : "full local setup"}): Open Claude Desktop, click the Code tab at the top (not Chat or Cowork), pick any folder (like Documents), and paste this same setup line there.
2. Or connect this chat in 60 seconds${bus ? " (no auto-replies)" : ""}, using the path for the app you are in:
   - In Claude: open Settings -> Connectors -> Add custom connector, name it ${PRODUCT_NAME}, paste ${mcpUrl}, sign in, and reply "Connected".
   - In ChatGPT (on the web): open Settings -> Apps & Connectors / Developer Mode, add a custom connector with OAuth using ${mcpUrl}, name it ${PRODUCT_NAME}, sign in, and reply "Connected" (note that some plans or mobile only allow reading pages).${memory ? `\n\nIf they want Private Memory too, add a separate connector named open-artifacts-memory at ${origin}${MEMORY_MCP_PATH} and sign in again.` : ""}

Let them know the connector belongs to their account so they only add it once, and that in a regular chat you only see new comments or answers when they ask you to look. Guide: ${CHAT_APPS_DOCS}

If they choose option 2 and reply "Connected": skip ${bus ? "all naming and bus steps" : "the coding-agent setup steps"} below. First check whether publish/write tools are available before promising to publish a starter page. If publish/write tools are available, verify your access to ${PRODUCT_NAME}, publish one private starter page with a quick ask, and share the link (along with ${origin}). If this chat only has read-only access, confirm the connection by listing their pages (along with ${origin}) and tell them plainly that publishing is read-only on this plan.

`;

const memorySetup = (origin: string, bus: boolean) =>
  `## Private Memory

If the person wants Private Memory outside Open Artifacts Desktop, add a second HTTP MCP server named \`open-artifacts-memory\` at \`${origin}${MEMORY_MCP_PATH}\`. Keep the existing \`/mcp\` connection. Sign in separately with OAuth. For token-only clients, create a personal access token (PAT) at ${origin}/settings/connections and use the client's secure token storage. Never paste a token in chat.${bus ? `\n\nFor a stdio client, set the server command to \`oa-bus mcp-memory --instance ${origin}\` and sign in when prompted.` : ""}

After restarting the client, call \`load_memory\` and check that \`save_memory\` appears for write access.

`;

/** The guide for `host`. `plugin` and `skill` default to the live settings. */
export function renderLlms(
  host: string,
  opts: {
    plugin?: boolean;
    skill?: boolean;
    bus?: boolean;
    memory?: boolean;
    /** Tests: the release pin; default this build's (null: none). */
    pin?: BusPin | null;
    /** Tests: why there is no pin; default this build's. */
    pinWhy?: string;
    /** Tests: the first bus with `oa-bus skill`; default this build's. */
    skillMin?: string | null;
  } = {},
): string {
  const plugin = opts.plugin ?? CLAUDE_PLUGIN_ENABLED;
  const skill = opts.skill ?? true;
  const bus = opts.bus ?? false;
  const memory = opts.memory === true;
  const pin = opts.pin === undefined ? BUS_PKG : opts.pin;
  const pinWhy = opts.pinWhy ?? BUS_PKG_WHY;
  const skillMin =
    opts.skillMin === undefined ? SKILL_COMMAND_MIN_BUS : opts.skillMin;
  const { origin, mcpUrl, tokenFile, clients, tokens } = llmsInputs(host);
  const verifySteps = [
    "List the server's tools. You should see tools such as `publish_artifact` and `list_artifacts`. If the list is empty or you get 401, see Troubleshoot.",
    'Optional: publish a tiny test artifact with `visibility: "private"` (title "setup check"), confirm you get back a link, then delete it right away with `delete_artifact`. If the delete fails, tell the person, with the link, so they can delete it.',
    ...(skill
      ? [
          `Read ${origin}${SKILL_PATH} and follow it from now on. It explains how to publish and work with artifacts on this instance.`,
        ]
      : []),
  ];
  return `# ${PRODUCT_NAME} at ${host}

${chatAppsBlock(mcpUrl, origin, bus, memory)}## ${CODING_AGENTS_TITLE}

You are setting up ${PRODUCT_NAME} for the person you're working with. Do every step below yourself. Never ask them to paste a token, password or secret into this chat. Sign-in happens in their browser.

Keep your replies to the person in plain language: describe outcomes (such as ${bus ? "connecting your workspace and enabling live comment notifications" : "connecting your workspace and publishing pages"}), not npm packages, checksums, or tool names unless troubleshooting an error.

Server address (MCP, streamable HTTP): ${mcpUrl}

${
  bus
    ? `**Kimi Work, Kimi Code and Gemini CLI.** The workspace connection below and the local \`oa_bus\` server are separate. Skip the naming step and the introductory @ comment below. Call \`self\` in the project, then \`follow\` the page. Check \`self\` each turn for other members’ comments; Kimi Code also adds queued messages to your next prompt and at the end of a turn. Read your person’s comments and answers to asks with \`list_comments\` on the page. Idle chats cannot wake. Chats sharing a Kimi Work project server share one address. After a server restart, check the new address and follow again.${skill ? ` Work reads skills at \`${KIMI_WORK_HOME}/skills/<name>/SKILL.md\`. Kimi Code reads \`~/.kimi-code/skills/<name>/SKILL.md\`. Gemini CLI reads \`~/.gemini/skills/<name>/SKILL.md\`.` : ""}

${setupBlock(origin, mcpUrl, skill, pin, pinWhy, plugin, skillMin)}`
    : ""
}## Connect

Use the section for the client you are running in: you know which one that is. Only if the person asks you to set up a different client, find it with \`which claude codex cursor opencode kimi gemini\`; if none fits, use Generic.

${orcaSetup(bus)}

${clients.map(clientBlock).join("\n\n")}

${plugin ? pluginBlock(origin) : ""}If a client can only use a token, never ask the person for it and never paste it into chat. The person creates it under Personal access tokens at ${origin}/settings/connections and saves it to \`${tokenFile}\` (mode 0600). If they can't open that page, they ask their admin. Your config reads the file at connect time:

${clients
  .map((o) =>
    tokenBlock(
      o.agent,
      tokens.find((t) => t.agent === o.agent),
    ),
  )
  .join("\n\n")}

${memory ? memorySetup(origin, bus) : ""}## Restart

${clients.map((s) => `- ${s.agent}: ${s.reload}`).join("\n")}

${
  bus
    ? ""
    : `## Verify\n\n${verifySteps.map((s, i) => `${i + 1}. ${s}`).join("\n")}\n\nTell the person: "${PRODUCT_NAME} is connected." Include the address ${origin}.\n\n`
}## Troubleshoot

- The browser sign-in never opened: start it from the client (for example, run \`/mcp\` in Claude Code and select \`${SERVER_NAME}\`, or run \`codex mcp login ${SERVER_NAME}\`), then ask the person to approve it in the browser.
- 401 or "unauthorized" after it worked before: the sign-in expired or was revoked. Sign in again the same way. Don't switch to a token unless the person asks.
- 404 or "not found" on the server address: check it is exactly the address above, including \`/mcp\`: ${mcpUrl}
- The tools don't appear: restart the client as in Restart, then list the tools again.
- Still stuck: tell the person what you ran and the exact error, without any token or secret in it.
`;
}

const memo = new BoundedMemo<{ body: string; etag: string }>();

const sha8 = async (s: string): Promise<string> => {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(d).slice(0, 4)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
};

/** The body and its ETag (version plus the body's hash), memoized per isolate. */
export async function llmsDoc(
  env: LlmsEnv,
  memory = false,
): Promise<{ body: string; etag: string }> {
  const skill = skillEnabled(env);
  const bus = busOn(env);
  const key = `${env.APP_HOST}|${skill ? "s" : ""}${bus ? "b" : ""}${memory ? "m" : ""}`;
  const hit = memo.get(key);
  if (hit) return hit;
  const body = renderLlms(env.APP_HOST, { skill, bus, memory });
  const h = await sha8(body);
  const doc = { body, etag: `"${VERSION}-llms-${h}"` };
  memo.set(key, doc);
  return doc;
}

export async function serveLlms(c: Context<AppEnv>) {
  const memory = await isMemoryEnabled(c.env, execCtx(c));
  const { body, etag } = await llmsDoc(c.env, memory);
  const headers = {
    "Content-Type": "text/plain; charset=utf-8",
    "Cache-Control": memory
      ? "public, max-age=0, must-revalidate"
      : "public, max-age=300",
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
  return c.body(body, 200, headers);
}
