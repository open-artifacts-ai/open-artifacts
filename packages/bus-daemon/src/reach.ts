// The daemon's one HTTP call (#1346): ask the hub, with this machine's token,
// that the role the calling agent holds reach more namespaces. The route is
// POST BUS_ROUTES.reachProposals; it only records a proposal and returns the
// one-time link the member confirms in a browser. Everything here is
// deliberately narrow: the URL is the configured hub's and nothing a frame or
// a tool names, a redirect is an error (the token must not follow it), the
// call is bounded in time, and the token never reaches a log, an error or a
// tool result. Not a general client.
import { REACH_COPY } from "@oa/bus-ipc";
import { BUS_ROUTES } from "@oa/bus-protocol";

/** How long the hub gets to answer before the tool says it did not. */
export const REACH_TIMEOUT_MS = 10_000;
/** A reply bigger than this is not the route's. */
const MAX_REPLY_CHARS = 16_384;

export type ReachResult =
  | { ok: true; confirmUrl: string; expiresAt: string }
  | { ok: false; code: string; message: string };

export { REACH_COPY } from "@oa/bus-ipc";

const fail = (
  code: string,
  message: string,
): { ok: false; code: string; message: string } => ({
  ok: false,
  code,
  message,
});

/** The hub's http(s) base from its configured ws(s) or http(s) url, like the socket's own. */
export const reachUrl = (hub: string): string =>
  `${hub.replace(/^ws/, "http").replace(/\/+$/, "")}${BUS_ROUTES.reachProposals}`;

/** Only the instance's own confirm page is ever returned. */
function ownConfirmUrl(raw: unknown, hub: string): string | undefined {
  if (typeof raw !== "string") return undefined;
  try {
    const u = new URL(raw);
    const own = new URL(reachUrl(hub));
    if (
      u.origin === own.origin &&
      u.pathname === "/bus/reach/confirm" &&
      !u.search &&
      /^#[A-Za-z0-9_-]{43}$/.test(u.hash)
    )
      return u.href;
  } catch {}
  return undefined;
}

/** Control characters out; capped. For the hub's own message on a plan refusal. */
const shown = (s: string, token: string): string =>
  s
    .split(token)
    .join("")
    // biome-ignore lint/suspicious/noControlCharactersInRegex: strips them
    .replace(/[\u0000-\u001f\u007f-\u009f‪-‮⁦-⁩]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, 300);

export async function proposeReach(o: {
  /** The configured hub url (ws, wss, http or https), never from a frame. */
  hub: string;
  /** This machine's token. */
  token: string;
  /** The calling session's ref, from its attested connection. */
  nativeRef: string;
  namespaces: string[];
  fetch?: typeof fetch;
  timeoutMs?: number;
  /** A line for the daemon log: never the token, the link or a namespace. */
  log?: (line: string) => void;
}): Promise<ReachResult> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), o.timeoutMs ?? REACH_TIMEOUT_MS);
  try {
    let res: Response;
    let text: string;
    try {
      res = await (o.fetch ?? fetch)(reachUrl(o.hub), {
        method: "POST",
        redirect: "error",
        signal: ctl.signal,
        headers: {
          authorization: `Bearer ${o.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          nativeRef: o.nativeRef,
          namespaces: o.namespaces,
        }),
      });
      text = await res.text();
    } catch (e) {
      // The error's own text is never used: it may carry the url or headers.
      o.log?.(
        `reach proposal failed: ${e instanceof Error ? e.name : "error"}`,
      );
      return fail("hub_unavailable", REACH_COPY.down);
    }
    if (text.length > MAX_REPLY_CHARS)
      return fail("bad_reply", REACH_COPY.bad_reply);
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {}
    const body = (json ?? {}) as {
      confirmUrl?: unknown;
      expiresAt?: unknown;
      error?: {
        message?: unknown;
        details?: { reason?: unknown; field?: unknown };
      };
    };
    if (res.status === 200) {
      const url = ownConfirmUrl(body.confirmUrl, o.hub);
      if (
        !url ||
        typeof body.expiresAt !== "string" ||
        Number.isNaN(Date.parse(body.expiresAt))
      )
        return fail("bad_reply", REACH_COPY.bad_reply);
      return { ok: true, confirmUrl: url, expiresAt: body.expiresAt };
    }
    if (res.status === 401)
      return fail("unauthorized", REACH_COPY.unauthorized);
    if (res.status === 404) return fail("unsupported", REACH_COPY.old_hub);
    if (res.status === 409) {
      const why = body.error?.details?.reason;
      if (
        why === "no_role" ||
        why === "ambiguous" ||
        why === "rate_limited" ||
        why === "proposal_limit" ||
        why === "no_bus"
      )
        return fail(why, REACH_COPY[why]);
      return fail("refused", REACH_COPY.refused);
    }
    // The route's 400 for a namespace: not canonical, or the role's own (it cannot tell which).
    if (res.status === 400 && body.error?.details?.field === "namespaces")
      return fail("bad_namespaces", REACH_COPY.bad_namespaces);
    // 402/403 (a plan cap), 400, 429, 5xx: the hub's own words, when it has some.
    const msg =
      typeof body.error?.message === "string"
        ? shown(body.error.message, o.token)
        : "";
    return fail(
      res.status === 429 ? "rate_limited" : "refused",
      `${msg || "The hub refused the request."} (HTTP ${res.status}) Nothing changed.`,
    );
  } finally {
    clearTimeout(timer);
  }
}
