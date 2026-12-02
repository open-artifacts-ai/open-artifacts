import { AUTH, type BusMachine, type Member } from "@oa/shared";
import type { Context } from "hono";
import { canConnect } from "../auth/agents.js";
import type { Env } from "../env.js";
import { isEmbedRequest } from "../http/embed.js";
import { ApiError } from "../http/errors.js";
import type { AppEnv } from "../http/middleware.js";
import {
  checkFormCsrf,
  formCsrf,
  html,
  messagePage,
  pageResponse,
  type SafeHtml,
  sessionUser,
} from "../http/pages.js";
import { logError } from "../log.js";
import type { AppType } from "../routes/index.js";
import { type BusView, busOn } from "../services/bus.js";
import {
  BUS_PAGE_TEMPLATE,
  BUS_REVOKE_TEMPLATE,
  BUS_SNIPPETS,
} from "./page-template.js";
import { busOff } from "./routes.js";

// The member's /bus page (#1300): their machines (revoke), server-rendered
// from Design's design/screens/bus*.html. No script runs (PAGE_CSP), so
// revoke is a confirm page and a plain POST. Every POST answers 303 to
// /bus?done=... or /bus?error=... (post-redirect-get).

// ---------------------------------------------------------------- deps
// The page's deps are the real services (services/bus.ts); tests inject
// fakes of the same shape.

/** What the page calls: services/bus.ts in the app. */
export type BusPageDeps = {
  /** One hub read. */
  busView(env: Env, userId: string): Promise<BusView>;
  /** The caller's machine `id` (revoked or not) from D1, or null when unknown or another member's. */
  busMachine(env: Env, userId: string, id: string): Promise<BusMachine | null>;
  /** False for an unknown or another member's machine; true (idempotent) for the caller's own. Throws ApiError internal when closing its sockets fails after the revoke. */
  revokeBusMachine(env: Env, userId: string, id: string): Promise<boolean>;
};

// ---------------------------------------------------------------- routes

export const BUS_PAGE = "/bus";
const revokePath = (id: string) =>
  `/bus/machines/${encodeURIComponent(id)}/revoke`;

const CSRF_REVOKE = "bus-revoke";
/** Bound on the revoke form body. */
const MAX_FORM_BYTES = 16 * 1024;
const MACHINE_ID = /^[A-Za-z0-9_-]{1,128}$/;

// ---------------------------------------------------------------- copy

const ERRORS = {
  not_found: "That machine isn't on your list.",
  expired: "This page expired. Reload it and try again.",
  failed: "Something went wrong and nothing changed. Try again in a minute.",
} as const;
type ErrorCode = keyof typeof ERRORS;
/** Revoked in D1, but its open connection didn't close (shown with `m`, the machine). */
const REVOKE_FAILED = "revoke_failed";

// ---------------------------------------------------------------- rendering

type Slot = Parameters<typeof html>[1];

/**
 * Fills a Design template through the escaping `html` tag: every string is
 * escaped, only `html` results stay markup. `blocks` names the
 * `<!-- block:NAME -->` sections kept; every other block is removed whole.
 * Throws on a placeholder without a value or an unknown kept block.
 */
export function renderTemplate(
  template: string,
  values: Record<string, Slot>,
  blocks: readonly string[] = [],
): SafeHtml {
  const keep = new Set(blocks);
  const seen = new Set<string>();
  let t = template;
  const block = /<!-- block:([a-z_]+) -->([\s\S]*?)<!-- \/block:\1 -->/g;
  for (let prev = ""; prev !== t; ) {
    prev = t;
    t = t.replace(block, (_, name: string, body: string) => {
      seen.add(name);
      return keep.has(name) ? body : "";
    });
  }
  for (const b of keep)
    if (!seen.has(b)) throw new Error(`template block ${b} not found`);
  const parts = t.split(/\{\{([a-z_]+)\}\}/);
  const strings: string[] = [];
  const slots: Slot[] = [];
  for (const [i, p] of parts.entries()) {
    if (i % 2 === 0) strings.push(p);
    else if (Object.hasOwn(values, p)) slots.push(values[p]);
    else throw new Error(`template placeholder {{${p}}} has no value`);
  }
  return html(
    Object.assign(strings, { raw: strings }) as unknown as TemplateStringsArray,
    ...slots,
  );
}

const snippet = (
  name: keyof typeof BUS_SNIPPETS,
  values: Record<string, Slot>,
) => renderTemplate(BUS_SNIPPETS[name], values);

const DAY = new Intl.DateTimeFormat("en-US", {
  timeZone: "UTC",
  month: "short",
  day: "numeric",
});
const DAY_YEAR = new Intl.DateTimeFormat("en-US", {
  timeZone: "UTC",
  month: "short",
  day: "numeric",
  year: "numeric",
});
const TIME = new Intl.DateTimeFormat("en-US", {
  timeZone: "UTC",
  hour: "numeric",
  minute: "2-digit",
});
const ymd = (d: Date) => d.toISOString().slice(0, 10);

/** "Oct 21", or "Oct 21, 2025" outside this year (UTC: the server has no viewer zone). */
export function dayOf(iso: string, now = new Date()): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.getUTCFullYear() === now.getUTCFullYear()
    ? DAY.format(d)
    : DAY_YEAR.format(d);
}

/** "Never", "today at 9:41 AM UTC" or "Nov 2 at 6:10 PM UTC"; "today" is the UTC day. */
export function lastUsedOf(iso: string | null, now = new Date()): string {
  if (!iso) return "Never";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "Never";
  const day = ymd(d) === ymd(now) ? "today" : dayOf(iso, now);
  return `${day} at ${TIME.format(d)} UTC`;
}

function machineRow(m: BusMachine, live: boolean, now: Date): SafeHtml {
  const base = {
    label: m.label,
    added: dayOf(m.createdAt, now),
    last_used: lastUsedOf(m.lastUsedAt, now),
  };
  if (m.revokedAt)
    return snippet("machine-row-revoked", {
      ...base,
      revoked_on: dayOf(m.revokedAt, now),
    });
  const row =
    !live || m.connected === null
      ? "machine-row-unknown"
      : m.connected
        ? "machine-row-live"
        : "machine-row-offline";
  return snippet(row, { ...base, revoke_url: revokePath(m.id) });
}

function summaryOf(view: BusView): string {
  const n = view.machines.length;
  if (n === 0) return "";
  const count = `${n} ${n === 1 ? "machine" : "machines"}`;
  if (!view.live) return count;
  const on = view.machines.filter((m) => !m.revokedAt && m.connected).length;
  return `${count} · ${on} live`;
}

function messageOf(url: URL, view: BusView): SafeHtml | "" {
  const done = url.searchParams.get("done");
  if (done === "revoked") {
    const id = url.searchParams.get("m");
    const m = view.machines.find((x) => x.id === id);
    return snippet("message-ok", {
      text: m ? `${m.label} revoked.` : "Machine revoked.",
    });
  }
  const err = url.searchParams.get("error");
  if (err === REVOKE_FAILED) {
    const id = url.searchParams.get("m");
    const m = view.machines.find((x) => x.id === id);
    return m
      ? snippet("message-revoke-partial", {
          label: m.label,
          retry_url: revokePath(m.id),
        })
      : snippet("message-error", { text: ERRORS.failed });
  }
  if (err && Object.hasOwn(ERRORS, err))
    return snippet("message-error", { text: ERRORS[err as ErrorCode] });
  return "";
}

type Access = "full" | "revoke";

/** canConnect: the whole page. Otherwise, with an unrevoked machine: revoke only. Else none (404). */
function accessOf(user: Member, view: BusView | null): Access | null {
  if (canConnect(user)) return "full";
  return view?.machines.some((m) => !m.revokedAt) ? "revoke" : null;
}

/** One of the caller's own machines, revoked or not (in the listed view). */
const ownMachine = (view: BusView, id: string | null | undefined) =>
  id && MACHINE_ID.test(id)
    ? view.machines.find((m) => m.id === id)
    : undefined;

/** One of the caller's own machines by id, from D1 (not limited to the listed 100). */
const lookUpMachine = (
  deps: BusPageDeps,
  env: Env,
  userId: string,
  id: string,
): Promise<BusMachine | null> =>
  MACHINE_ID.test(id)
    ? deps.busMachine(env, userId, id)
    : Promise.resolve(null);

function renderPage(
  c: Context<AppEnv>,
  view: BusView,
  access: Access,
): Response {
  const env = c.env;
  const now = new Date();
  const hasMachines = view.machines.length > 0;
  const blocks: string[] = [];
  if (!view.live && hasMachines) blocks.push("hub_line");
  if (access === "revoke") blocks.push("machines_note");
  blocks.push(hasMachines ? "machines_table" : "machines_empty");
  const values: Record<string, Slot> = {
    instance_host: env.APP_HOST,
    message: messageOf(new URL(c.req.url), view),
    machines_summary: summaryOf(view),
    machine_rows: view.machines.map((m) => machineRow(m, view.live, now)),
  };
  return pageResponse(
    renderTemplate(BUS_PAGE_TEMPLATE, values, blocks).value,
    200,
  );
}

// ---------------------------------------------------------------- handlers

const notFoundPage = () =>
  messagePage(
    "Page not found",
    "This page doesn't exist, or you don't have access to it.",
    404,
  );
const tokenRefused = () =>
  messagePage(
    "Use your browser",
    "This page needs a browser session, not a token.",
    401,
  );
const failedPage = () =>
  messagePage(
    "Something went wrong",
    "Nothing changed. Reload the page to try again.",
    500,
  );
const redirect = (location: string, status: 302 | 303) =>
  new Response(null, {
    status,
    headers: { location, "cache-control": "no-store" },
  });
const back = (q: string) => redirect(`${BUS_PAGE}?${q}`, 303);
const backError = (code: ErrorCode) => back(`error=${code}`);

type Signed = { user: Member } | { response: Response };

/**
 * A GET's caller: 404 while the bus is off or for an embed request (embed
 * mode drops the session, so a sign-in redirect would loop), 401 for a
 * token, a sign-in redirect without a session.
 */
function getCaller(c: Context<AppEnv>): Signed {
  if (!busOn(c.env)) return { response: busOff() };
  if (isEmbedRequest(c.req.raw)) return { response: notFoundPage() };
  if (c.var.tokenId) return { response: tokenRefused() };
  const user = sessionUser(c);
  if (!user) {
    const url = new URL(c.req.url);
    const next = encodeURIComponent(`${url.pathname}${url.search}`);
    return { response: redirect(`${AUTH.login}?next=${next}`, 302) };
  }
  return { user };
}

type Posted = { user: Member; form: FormData } | { response: Response };

/** A POST's caller and form: bus off, embed, cross-site, token, session, size, then the form's CSRF. */
async function postCaller(
  c: Context<AppEnv>,
  scope: string,
  handle: string,
): Promise<Posted> {
  // As every #1291 bus route: BUS_HUB unbound or a hosted install is 404.
  if (!busOn(c.env)) return { response: busOff() };
  if (isEmbedRequest(c.req.raw)) return { response: notFoundPage() };
  // No sameOrigin(): the page's no-referrer policy makes browsers send
  // `Origin: null`. The signed token and the SameSite=Lax cookie cover CSRF.
  if (c.req.header("sec-fetch-site") === "cross-site")
    return {
      response: messagePage("Not allowed", "Cross-site request.", 403),
    };
  if (c.var.tokenId) return { response: tokenRefused() };
  const user = sessionUser(c);
  if (!user)
    return {
      response: messagePage(
        "Logged out",
        "Your session ended. Log in and try again.",
        401,
      ),
    };
  // Fails closed: no content-length (a chunked body), or anything but plain
  // digits, is refused before the body is read.
  const cl = c.req.header("content-length") ?? "";
  if (!/^\d{1,9}$/.test(cl) || Number(cl) > MAX_FORM_BYTES)
    return { response: messagePage("Not saved", "Invalid form.", 400) };
  let form: FormData;
  try {
    form = await c.req.raw.formData();
  } catch {
    return { response: messagePage("Not saved", "Invalid form.", 400) };
  }
  const csrf = form.get("csrf");
  if (
    typeof csrf !== "string" ||
    !(await checkFormCsrf(c.env, scope, user.id, handle, csrf))
  )
    return { response: backError("expired") };
  return { user, form };
}

export function mountBusPage(app: AppType, deps: BusPageDeps): void {
  app.get(BUS_PAGE, async (c) => {
    const who = getCaller(c);
    if ("response" in who) return who.response;
    try {
      const view = await deps.busView(c.env, who.user.id);
      const url = new URL(c.req.url);
      // A capped caller whose last machine is revoked has nothing to revoke,
      // except right after a revoke of one of theirs: a partial one shows its
      // retry line, a successful one (the retry) its "revoked" line.
      const after =
        url.searchParams.get("error") === REVOKE_FAILED ||
        url.searchParams.get("done") === "revoked";
      const retry =
        after && ownMachine(view, url.searchParams.get("m")) !== undefined;
      const access = accessOf(who.user, view) ?? (retry ? "revoke" : null);
      if (!access) return notFoundPage();
      return renderPage(c, view, access);
    } catch (e) {
      logError("bus_page_failed", e);
      return failedPage();
    }
  });

  app.get("/bus/machines/:id/revoke", async (c) => {
    const who = getCaller(c);
    if ("response" in who) return who.response;
    const id = c.req.param("id");
    try {
      // An own machine that's already revoked still loads: revoke is
      // idempotent, and it's how a partial revoke is retried. A capped
      // caller's access is about the machine: one of theirs, or 404.
      const m = await lookUpMachine(deps, c.env, who.user.id, id);
      if (!m)
        return canConnect(who.user) ? backError("not_found") : notFoundPage();
      const page = renderTemplate(BUS_REVOKE_TEMPLATE, {
        label: m.label,
        instance_host: c.env.APP_HOST,
        form_action: revokePath(id),
        csrf_token: await formCsrf(c.env, CSRF_REVOKE, who.user.id, id),
        cancel_url: BUS_PAGE,
      });
      return pageResponse(page.value, 200);
    } catch (e) {
      logError("bus_page_failed", e);
      return failedPage();
    }
  });

  app.post("/bus/machines/:id/revoke", async (c) => {
    const id = c.req.param("id");
    const p = await postCaller(c, CSRF_REVOKE, id);
    if ("response" in p) return p.response;
    if (!canConnect(p.user)) {
      // A capped caller may revoke any machine of their own, revoked or not
      // (the retry after a partial revoke); anything else is 404.
      try {
        if (!(await lookUpMachine(deps, c.env, p.user.id, id)))
          return notFoundPage();
      } catch (e) {
        logError("bus_page_failed", e);
        return failedPage();
      }
    }
    if (!MACHINE_ID.test(id)) return backError("not_found");
    try {
      if (!(await deps.revokeBusMachine(c.env, p.user.id, id)))
        return backError("not_found");
    } catch (e) {
      logError("bus_revoke_failed", e);
      return e instanceof ApiError && e.code === "revoke_not_closed"
        ? back(`error=${REVOKE_FAILED}&m=${encodeURIComponent(id)}`)
        : backError("failed");
    }
    return back(`done=revoked&m=${encodeURIComponent(id)}`);
  });
}
