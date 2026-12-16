import { statSync } from "node:fs";
import { join } from "node:path";
import {
  enrolledProxyTargets,
  mcpUrl,
  originOf,
  readMachineCredential,
} from "@oa/bus-adapter-claude-code";
import { codexBinFile } from "@oa/bus-daemon";
import { type Ctx, tilde } from "../context.ts";
import { shellQuote } from "../launcher.ts";
import { safeText } from "./claude-proof-check.ts";
import { codexConfig, type Doc, findCodexBin, readToml, str } from "./codex.ts";
import { codexConnections, freeCodexName } from "./codex-proof.ts";

type Problem = { head: string; fixes: string[] };
type Connection = ReturnType<typeof codexConnections>[number];

// Codex owns OAuth (including its OS keyring). Read only its status, never
// print the command's output: even the server list can contain credentials.
async function signedInServers(ctx: Ctx) {
  const signedIn = new Map<string, string>();
  const bin = findCodexBin({
    configFile: codexBinFile(ctx.home),
    path: ctx.env.PATH,
    app: ctx.codexApp,
  });
  try {
    const r = await ctx.exec(bin ?? "codex", ["mcp", "list", "--json"]);
    const rows: unknown = r.code === 0 ? JSON.parse(r.stdout) : null;
    if (!Array.isArray(rows)) return signedIn;
    for (const row of rows) {
      if (
        row?.enabled === false ||
        typeof row?.name !== "string" ||
        typeof row.transport?.url !== "string"
      )
        continue;
      if (["oauth", "o_auth", "bearer_token"].includes(row.auth_status))
        signedIn.set(row.name, row.transport.url);
    }
  } catch {
    // Unknown sign-in state must never count as a working connection.
  }
  return signedIn;
}

function hasCredential(
  ctx: Ctx,
  { name, entry, cred }: Connection,
  machine: boolean,
  signedIn?: ReadonlyMap<string, string>,
) {
  const nonempty = (key: string) => {
    const value = ctx.env[key];
    return typeof value === "string" && value.trim() !== "";
  };
  if (cred?.machine) return machine;
  if (cred?.tokenFile !== undefined) {
    // Legacy mcp-proxy accepts ~/ paths. Don't open arbitrary files from TOML.
    const file = cred.tokenFile.startsWith("~/")
      ? join(ctx.userHome, cred.tokenFile.slice(2))
      : cred.tokenFile;
    try {
      const st = statSync(file);
      return st.isFile() && st.size > 0;
    } catch {
      return false;
    }
  }
  if (cred?.tokenEnv !== undefined)
    return (
      nonempty(cred.tokenEnv) &&
      Array.isArray(entry.env_vars) &&
      entry.env_vars.includes(cred.tokenEnv)
    );
  // Codex reports bearer_token even when the named variable is unset.
  const token =
    entry.bearer_token_env_var ?? authHeader(entry.env_http_headers);
  if (typeof token === "string" && !nonempty(token)) return false;
  return typeof entry.url === "string" && signedIn?.get(name) === entry.url;
}

function authHeader(headers: unknown): unknown {
  if (!headers || typeof headers !== "object") return undefined;
  return Object.entries(headers).find(
    ([key]) => key.toLowerCase() === "authorization",
  )?.[1];
}

// Never interpolate an arbitrary TOML key into a suggested shell command.
const cliName = (name: string) =>
  /^[a-zA-Z0-9_][a-zA-Z0-9_-]*$/.test(name) ? name : undefined;

const approved = ({ entry }: Connection) =>
  entry.default_tools_approval_mode === "approve";

// A readable but non-private machine.json is deliberately excluded from
// enrolledProxyTargets. Still check Codex for that host, without counting the
// unusable machine credential as a sign-in.
function checkTargets(
  home: string,
  targets: ReturnType<typeof enrolledProxyTargets>,
) {
  const result = targets.map((t) => ({ ...t, machine: true }));
  if (targets.some((t) => !t.name)) return result;
  const main = readMachineCredential(home);
  if (!main?.open) return result;
  try {
    const origin = mcpUrl(originOf(main.hub)).origin;
    if (!targets.some((t) => t.origin === origin))
      result.push({ origin, machine: false });
  } catch {
    // Never suggest a command using an unsafe origin.
  }
  return result;
}

function credentialFix(
  ctx: Ctx,
  path: string,
  { name, cred, entry }: Connection,
) {
  if (cred?.machine)
    return `Make machine.json private (mode 0600) and run ${ctx.busCmd} install again.`;
  if (
    cred ||
    !cliName(name) ||
    entry.bearer_token_env_var !== undefined ||
    authHeader(entry.env_http_headers) ||
    authHeader(entry.http_headers)
  )
    return `Check the credentials for ${safeText(name)} in ${path}, then run ${ctx.busCmd} doctor.`;
  return `Run codex mcp login ${name}, then restart Codex.`;
}

/** #3707: bus registration and a skill do not give Codex access to pages.
 * Offer the approval change explicitly. Never silently grant tool permissions
 * on a user's OAuth, Desktop or CLI-managed connection. */
export async function codexMcpProblems(
  ctx: Ctx,
  targets = enrolledProxyTargets(ctx.home),
): Promise<Problem[]> {
  const file = codexConfig(ctx.userHome, ctx.env);
  const path = safeText(tilde(ctx, file), 160);
  let doc: Doc;
  try {
    doc = readToml(file).doc;
  } catch {
    return [
      {
        head: "Can't check the Open Artifacts server in Codex",
        fixes: [`Check ${path} and run ${ctx.busCmd} doctor again.`],
      },
    ];
  }
  const problems: Problem[] = [];
  let signedIn: Map<string, string> | undefined;
  for (const { origin, name: instance, machine } of checkTargets(
    ctx.home,
    targets,
  )) {
    const entries = codexConnections(
      doc,
      origin,
      !instance,
      ctx.userHome,
      ctx.home,
    );
    const base = instance ? `open-artifacts-${instance}` : "open-artifacts";
    const host = new URL(origin).host;
    const first = entries[0];
    if (!first) {
      const name = freeCodexName(doc, base);
      problems.push({
        head: `Codex has no enabled Open Artifacts server for ${host}`,
        fixes: [
          `Run ${ctx.busCmd} install or run both commands below.`,
          `codex mcp add ${name} --url ${shellQuote(`${origin}/mcp`)}`,
          `codex mcp login ${name}`,
          ...approvalFix(path, name),
        ],
      });
      continue;
    }
    const usable = entries.filter(
      (e) => e.cred && hasCredential(ctx, e, machine),
    );
    if (usable.some(approved)) continue;
    const remote = entries.filter((e) => !e.cred);
    if (remote.length) {
      signedIn ??= await signedInServers(ctx);
      usable.push(
        ...remote.filter((e) => hasCredential(ctx, e, machine, signedIn)),
      );
    }
    const selected = usable.find(approved) ?? usable[0] ?? first;
    if (!usable.length) {
      problems.push({
        head: `Can't confirm Codex is signed in to Open Artifacts on ${host}`,
        fixes: [credentialFix(ctx, path, selected)],
      });
    }
    if (!approved(selected)) {
      problems.push({
        head: `Codex -a never blocks Open Artifacts tools that need approval on ${host}`,
        fixes: approvalFix(path, selected.name),
      });
    }
  }
  return problems;
}

function approvalFix(path: string, name: string) {
  const key = cliName(name) ?? str(safeText(name));
  return [
    `If you trust this server to run without prompts, edit ${path}.`,
    `Set default_tools_approval_mode = "approve" under [mcp_servers.${key}].`,
    "Restart Codex.",
  ];
}
