import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type StatusReply, validatedInstanceOrigin } from "@oa/bus-ipc";
import { BUS_ROUTES } from "@oa/bus-protocol";
import { type Ctx, tilde } from "../context.ts";
import { ago } from "../copy.ts";
import { requireHubOrigin } from "../machine.ts";
import { claudeConfigFile } from "./claude-proof.ts";
import { safeText } from "./claude-proof-check.ts";
import { isProxy } from "./machine-proxy.ts";

/**
 * #2688: which live Claude sessions are not linked, and why. A session is
 * linked when its `oa-bus mcp-proof` helper bound a proof to it; the helper
 * fails open (Claude must still connect) and Claude never runs it again, so
 * nothing else says when it did not. Causes and counts only: no proof, hash
 * or header is read, kept or printed here.
 */

/** The event the helper logs when it linked nothing (cause only). */
export const UNBOUND_EVENT = "mcp_proof_unbound";

const DAY_MS = 86_400_000;

export type Line = {
  level: "pass" | "fail" | "warn" | "info";
  head: string;
  notes: string[];
};

/** A hub address as its origin (ws as http); undefined when it is not a URL. */
export function hubOrigin(hub: string): string | undefined {
  try {
    return requireHubOrigin(hub);
  } catch {
    return undefined;
  }
}

/** Causes a session can be unlinked for. A code this CLI does not know is printed as it is. */
const CAUSE: Record<string, string> = {
  no_helper_call:
    "its helper never reported to the daemon (the entry has no helper, the entry is an sse one, Claude runs with another CLAUDE_CONFIG_DIR, or the helper could not tell it was under Claude)",
  proof_timed_out:
    "its helper's proof arrived before the session was recorded and expired",
  proof_refused: "the process its helper named did not match this session",
  proof_unmapped:
    "its folder is not tied to an instance yet; the proof is held and binds once you run `oa-bus use`",
  wrong_instance:
    "the link proof targeted a different instance than this session's active bus lane",
  not_added: "the target instance is not added to oa-bus on this machine",
  revoked: "this machine's access to the target instance was revoked",
};

/** Calls that linked nothing: the daemon's own ring, then the helper's own log. */
const UNBOUND: Record<string, string> = {
  no_live_record: "no live session record appeared for the process in a minute",
  process_mismatch: "the process behind the call did not match the session",
  no_process_start: "the process's start time could not be read",
  no_claude_ancestor:
    "no Claude process above the helper (a wrapper, an IDE, the SDK, or more than 12 levels)",
  process_table_error: "the helper could not read the process table",
  process_not_matched:
    "the daemon could not match the process to a live session (a reused pid, or an unreadable start time)",
  bad_instance: "the helper names an instance that is not a valid name",
  unmapped_folder:
    "the session's folder is not tied to an instance yet, so the proof is held until it is",
  wrong_instance:
    "the proof was for another instance than the session's, so it was dropped",
  not_added: "the target instance is not added to oa-bus on this machine",
  revoked: "this machine's access to the target instance was revoked",
  daemon_unreachable: "the daemon did not answer in time, or is not running",
  invalid_t3code_thread:
    "T3CODE_THREAD_ID is set in the environment but is not a valid T3 Code thread id",
  t3code_hello_refused:
    "the daemon refused the T3 Code thread identity when binding the link proof",
  t3code_not_bound:
    "the daemon could not bind the T3 Code thread's link proof on the hub",
  link_unsupported:
    "the running daemon does not support hello-based link proofs (update oa-bus)",
};

const INSTANCE_REFUSAL_CAUSES = new Set([
  "wrong_instance",
  "not_added",
  "revoked",
]);

type InstanceDetail = {
  active_instance?: string;
  active_origin?: string;
  target_instance?: string;
  target_origin?: string;
};

function formatInstance(name?: string, origin?: string): string | undefined {
  const n = name ? safeText(name, 64) : undefined;
  const o = validatedInstanceOrigin(origin);
  if (n && o) return `${n} (${o})`;
  return n ?? o;
}

function instanceMismatchNote(
  cause: string,
  detail: InstanceDetail,
): string | undefined {
  const active = formatInstance(detail.active_instance, detail.active_origin);
  const distinctTargetName =
    detail.target_instance &&
    (cause !== "wrong_instance" ||
      detail.target_instance !== detail.active_instance)
      ? detail.target_instance
      : undefined;
  const target = formatInstance(distinctTargetName, detail.target_origin);
  if (cause === "wrong_instance") {
    if (active && target)
      return `wrong_instance: this session is on ${active}, but the link proof targeted ${target}`;
    if (target)
      return `wrong_instance: the link proof targeted ${target}, which is a different instance than this session's`;
    return `wrong_instance: ${CAUSE.wrong_instance}`;
  }
  if (cause === "not_added") {
    if (target && active)
      return `not_added: target instance ${target} is not added to oa-bus on this machine (this session is on ${active})`;
    if (target)
      return `not_added: target instance ${target} is not added to oa-bus on this machine`;
    return `not_added: ${CAUSE.not_added}`;
  }
  if (cause === "revoked") {
    if (target && active)
      return `revoked: this machine's access to ${target} was revoked (this session is on ${active})`;
    if (target)
      return `revoked: this machine's access to ${target} was revoked`;
    return `revoked: ${CAUSE.revoked}`;
  }
  return undefined;
}

function instanceMismatchFix(
  ctx: Ctx,
  cause: string,
  detail: InstanceDetail,
): string | undefined {
  const targetName =
    detail.target_instance &&
    (cause !== "wrong_instance" ||
      detail.target_instance !== detail.active_instance)
      ? safeText(detail.target_instance, 64)
      : undefined;
  const targetOrigin = validatedInstanceOrigin(detail.target_origin);
  if (cause === "wrong_instance") {
    if (targetName)
      return `Fix: run \`${ctx.busCmd} use ${targetName}\` in this folder, switch to a workspace folder bound to ${targetName}, or target this session's active instance instead`;
    if (targetOrigin)
      return `Fix: enroll ${targetOrigin} with \`${ctx.busCmd} add ${targetOrigin}\` (or \`${ctx.busCmd} setup\`), then run \`${ctx.busCmd} use <instance>\` in this folder or switch workspace folder`;
    return `Fix: run \`${ctx.busCmd} use <instance>\` in this folder, or switch to a workspace folder bound to the target instance`;
  }
  if (cause === "not_added") {
    return `Fix: run \`${ctx.busCmd} add ${targetOrigin ?? "<url>"}\` to enroll the target instance on this machine, then retry`;
  }
  if (cause === "revoked") {
    return `Fix: re-enroll the target instance with \`${ctx.busCmd} add ${targetOrigin ?? "<url>"}\` (or \`${ctx.busCmd} install\`), then retry`;
  }
  return undefined;
}

/** The helper's logged failures in the last day: reason to count and latest time. */
export function helperFailures(
  ctx: Ctx,
): Map<string, { n: number; at: string }> {
  const out = new Map<string, { n: number; at: string }>();
  let text: string;
  try {
    text = readFileSync(join(ctx.home, "logs", "events.log"), "utf8");
  } catch {
    return out;
  }
  for (const l of text.split("\n")) {
    if (!l.includes(` ${UNBOUND_EVENT} `)) continue;
    const at = l.split(" ")[0] ?? "";
    if (!(ctx.now() - Date.parse(at) < DAY_MS)) continue;
    const reason = / reason=(\S+)/.exec(l)?.[1];
    if (!reason) continue;
    const cur = out.get(reason);
    out.set(reason, { n: (cur?.n ?? 0) + 1, at });
  }
  return out;
}

const when = (at: string) => at.slice(0, 16).replace("T", " ");

const read = (path: string): unknown => {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
};

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Whether `servers` has an entry at the instance's /mcp (any type); `sse` limits it to those. */
function matching(servers: unknown, origin: string, sse = false): string[] {
  if (!isObj(servers)) return [];
  const names: string[] = [];
  for (const [name, e] of Object.entries(servers)) {
    if (!sse && isObj(e) && isProxy(e, origin)) {
      names.push(name);
      continue;
    }
    if (!isObj(e) || typeof e.url !== "string") continue;
    if (sse && e.type !== "sse") continue;
    try {
      const u = new URL(e.url);
      if (u.origin === origin && u.pathname.replace(/\/+$/, "") === "/mcp")
        names.push(name);
    } catch {}
  }
  return names;
}

/**
 * Whether an entry for the instance applies to a session in `cwd`: one at user
 * scope, a local-scope one for that folder, or a project-scope `.mcp.json`
 * there. A session reaching the instance another way (a claude.ai connector,
 * another project's entry) is not one this check can judge.
 */
export function entryApplies(ctx: Ctx, origin: string, cwd: string): boolean {
  const doc = read(claudeConfigFile(ctx.userHome, ctx.env));
  if (isObj(doc)) {
    if (matching(doc.mcpServers, origin).length > 0) return true;
    const p = isObj(doc.projects) ? doc.projects[cwd] : undefined;
    if (isObj(p) && matching(p.mcpServers, origin).length > 0) return true;
  }
  const proj = read(join(cwd, ".mcp.json"));
  return isObj(proj) && matching(proj.mcpServers, origin).length > 0;
}

/**
 * The checks for the live Claude sessions. `st` is the daemon's status reply
 * (undefined when it is not running: doctor already says so). Fails per
 * unlinked live session that has an instance entry, passes when every such
 * session is linked, and lists recent unbound helper calls. A session with no
 * entry for the instance is not judged; one info line says how many.
 */
export function sessionChecks(
  ctx: Ctx,
  st: StatusReply | undefined,
  hub: string | undefined,
): Line[] {
  const out: Line[] = [];
  const origin = hub === undefined ? undefined : hubOrigin(hub);
  if (st?.claude_sessions === undefined && st !== undefined) {
    out.push({
      level: "warn",
      head: "Claude Code: this daemon is too old to say which sessions are linked.",
      notes: [`Fix: run ${ctx.busCmd} install to update it`],
    });
  } else if (st && origin !== undefined) {
    const live = st.claude_sessions ?? [];
    const judged = live.filter((s) => entryApplies(ctx, origin, s.cwd));
    const skipped = live.length - judged.length;
    // #3593: a session can be "linked" and still be unlinked in practice. The
    // daemon's view is its own binding; the proof a live connection carries is
    // minted once, when that connection opens, and the client caches it. So a
    // proof attempt for the session's own process that failed AFTER the last
    // binding means the connection Claude is holding carries none, and every
    // write says "this connection sent no link proof" until it reconnects.
    const postLinkUnbound = (s: (typeof judged)[number]) =>
      s.state === "linked" && s.pid !== undefined
        ? (st.unbound_proofs ?? []).filter(
            (u) =>
              u.pid === s.pid &&
              u.at >= (s.linked_at ?? 0) &&
              ctx.now() - u.at < DAY_MS,
          )
        : [];
    const staleProof = (s: (typeof judged)[number]) =>
      postLinkUnbound(s).some((u) => !INSTANCE_REFUSAL_CAUSES.has(u.cause));
    const instanceRefusalAfterLink = (s: (typeof judged)[number]) => {
      if (staleProof(s)) return undefined;
      const hits = postLinkUnbound(s).filter((u) =>
        INSTANCE_REFUSAL_CAUSES.has(u.cause),
      );
      return hits.at(-1);
    };
    const bad = judged.filter((s) => s.state === "unlinked" || staleProof(s));
    for (const s of bad) {
      if (staleProof(s)) {
        out.push({
          level: "fail",
          head: `Claude Code: the session ${safeText(s.name, 200)} in ${safeText(tilde(ctx, s.cwd), 200)} is linked on the bus but its open connection carries no proof.`,
          notes: [
            "Its posts and asks aren't tied to it, and its answers won't reach it, until that connection is replaced.",
            "Fix: in Claude Code run /mcp and Reconnect (or restart the session). A restart of the bus daemon does not replace it.",
          ],
        });
      } else {
        const mismatchNote = s.cause
          ? instanceMismatchNote(s.cause, s)
          : undefined;
        const mismatchFix = s.cause
          ? instanceMismatchFix(ctx, s.cause, s)
          : undefined;
        out.push({
          level: "fail",
          head: `Claude Code: the session ${safeText(s.name, 200)} in ${safeText(tilde(ctx, s.cwd), 200)} is not linked.`,
          notes: [
            `What it posts can't be tied to it. Likely cause: ${mismatchNote ?? (s.cause === undefined ? CAUSE.no_helper_call : (CAUSE[s.cause] ?? `the daemon reports ${safeText(s.cause, 60)}`))}.`,
            mismatchFix ??
              `Fix: restart the session; if it stays unlinked, start the bus in that folder, or update the daemon (${ctx.busCmd} install)`,
          ],
        });
      }
    }
    for (const s of judged) {
      const refusal = instanceRefusalAfterLink(s);
      if (!refusal) continue;
      const note =
        instanceMismatchNote(refusal.cause, refusal) ??
        UNBOUND[refusal.cause] ??
        `the daemon reports ${safeText(refusal.cause, 60)}`;
      const fix = instanceMismatchFix(ctx, refusal.cause, refusal);
      out.push({
        level: "warn",
        head: `Claude Code: the session ${safeText(s.name, 200)} in ${safeText(tilde(ctx, s.cwd), 200)} had a link proof refused (${safeText(refusal.cause, 60)}).`,
        notes: [note, ...(fix ? [fix] : [])],
      });
    }
    if (bad.length > 0)
      out.push({
        level: "info",
        head: "Other causes the daemon can't see: the entry is signed in as a different member than this machine's owner, or CLAUDE_CONFIG_DIR differs between this shell and the chat.",
        notes: [],
      });
    const linked = judged.filter(
      (s) => s.state === "linked" && !staleProof(s),
    ).length;
    if (bad.length === 0 && linked > 0)
      out.push({
        level: "pass",
        head: `Claude Code: ${linked === 1 ? "the live session is" : `all ${linked} live sessions are`} linked.`,
        notes: [],
      });
    if (skipped > 0)
      out.push({
        level: "info",
        head: `${skipped === 1 ? "1 live Claude session has" : `${skipped} live Claude sessions have`} no entry for this instance, so ${skipped === 1 ? "it isn't" : "they aren't"} checked.`,
        notes: [],
      });
  }
  const recent: string[] = [];
  for (const u of st?.unbound_proofs ?? [])
    if (ctx.now() - u.at < DAY_MS) {
      const mismatchNote = instanceMismatchNote(u.cause, u);
      recent.push(
        `${when(new Date(u.at).toISOString())}: ${mismatchNote ?? UNBOUND[u.cause] ?? `the daemon reports ${safeText(u.cause, 60)}`}`,
      );
    }
  for (const [reason, v] of helperFailures(ctx))
    recent.push(
      `${when(v.at)}: ${UNBOUND[reason] ?? `the helper reports ${safeText(reason, 60)}`}${v.n > 1 ? ` (${v.n} times)` : ""}`,
    );
  if (recent.length > 0)
    out.push({
      level: "info",
      head: "Claude Code: recent helper runs that linked nothing:",
      notes: recent,
    });
  return out;
}

/** The names of the instance's entries that are `sse`: Claude's helper cannot link those. Read-only. */
export function sseEntries(ctx: Ctx, origin: string): string[] {
  const doc = read(claudeConfigFile(ctx.userHome, ctx.env));
  if (!isObj(doc)) return [];
  const names = matching(doc.mcpServers, origin, true);
  if (isObj(doc.projects))
    for (const p of Object.values(doc.projects))
      if (isObj(p)) names.push(...matching(p.mcpServers, origin, true));
  return names;
}

export const sseCheck = (ctx: Ctx, name: string): Line => ({
  level: "warn",
  head: `Claude Code: the ${safeText(name, 80)} entry is an sse entry, which can't be linked.`,
  notes: [`Fix: re-add it with the http type, then run ${ctx.busCmd} install`],
});

/** The server's own record of which credentials linked and the proof-less writes since (#3593). */
export type LinkReport = {
  creds: {
    cred: string;
    first_linked_at: number;
    last_linked_at: number;
    last_ref: string | null;
  }[];
  /** `outstanding`: the server says its credential has not linked since (event order). */
  misses: { at: number; cred: string; why: string; outstanding: boolean }[];
};

const REPORT_MS = 4000;

/** The member's link report from the hub (machine token), or undefined on any failure. Never throws. */
export async function fetchLinkReport(
  ctx: Ctx,
  hub: string,
  token: string,
): Promise<LinkReport | undefined> {
  try {
    const res = await ctx.fetch(
      new URL(BUS_ROUTES.linkReport, hub.replace(/^ws(s?):/, "http$1:")),
      {
        redirect: "error",
        signal: AbortSignal.timeout(REPORT_MS),
        headers: { authorization: `Bearer ${token}` },
      },
    );
    if (!res.ok) return undefined;
    const j: unknown = JSON.parse((await res.text()).slice(0, 100_000));
    if (!isObj(j) || !Array.isArray(j.creds) || !Array.isArray(j.misses))
      return undefined;
    const num = (v: unknown): v is number =>
      typeof v === "number" && Number.isFinite(v);
    const creds: LinkReport["creds"] = [];
    for (const r of j.creds)
      if (
        isObj(r) &&
        typeof r.cred === "string" &&
        num(r.first_linked_at) &&
        num(r.last_linked_at)
      )
        creds.push({
          cred: r.cred,
          first_linked_at: r.first_linked_at,
          last_linked_at: r.last_linked_at,
          last_ref: typeof r.last_ref === "string" ? r.last_ref : null,
        });
    const misses: LinkReport["misses"] = [];
    for (const r of j.misses)
      if (
        isObj(r) &&
        typeof r.cred === "string" &&
        typeof r.why === "string" &&
        num(r.at)
      )
        misses.push({
          at: r.at,
          cred: r.cred,
          why: r.why,
          outstanding: r.outstanding === true,
        });
    return { creds, misses };
  } catch {
    return undefined;
  }
}

/**
 * #3593: the server's truth. FAILS when, in the last 24 h, a credential that
 * had linked sent write calls with no link proof, and has not linked since
 * (the connection Claude holds carries none; only /mcp Reconnect replaces
 * it). `undefined` report = the server could not be asked: one warning.
 */
export function linkReportChecks(
  ctx: Ctx,
  report: LinkReport | undefined,
  /** No warning when the server can't be asked (the daemon is down too: doctor already says so). */
  quiet = false,
): Line[] {
  if (report === undefined)
    return quiet
      ? []
      : [
          {
            level: "warn",
            head: "Claude Code: could not ask the server which connections linked, so proof-less writes were not checked.",
            notes: [],
          },
        ];
  const now = ctx.now();
  // The server says which misses are still outstanding (no link since, by
  // event order), so a miss of a credential past the report's cred cap counts.
  const bad = report.misses.filter(
    (m) => m.outstanding === true && now - m.at < DAY_MS,
  );
  if (bad.length === 0) return [];
  const last = bad.reduce((a, b) => (b.at > a.at ? b : a));
  return [
    {
      level: "fail",
      head: `Claude Code: the server saw ${bad.length} write${bad.length === 1 ? "" : "s"} from a linked connection with no link proof (last ${ago(last.at, now)}, ${safeText(last.why, 40)}).`,
      notes: [
        "Those writes were refused and nothing was written; the connection that linked has since lost its proof.",
        "Fix: in Claude Code run /mcp and Reconnect (or restart the session).",
      ],
    },
  ];
}
