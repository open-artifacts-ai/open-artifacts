import {
  AUDIT_NEXT_CURSOR_HEADER,
  AUDIT_TEAM_WINDOW_DAYS,
  AUDIT_WINDOW_HEADER,
  type AuditExportFormat,
  AuditExportFormatSchema,
  type Member,
  R,
} from "@oa/shared";
import type { Context } from "hono";
import {
  caller,
  capOfCaller,
  interactiveSession,
  requireUser,
} from "../auth/authz.js";
import { orgCan } from "../auth/policy.js";
import { scopedPlan } from "../billing/features.js";
import { auditPlanError, billingActive } from "../billing/plan.js";
import { ApiError } from "../http/errors.js";
import type { AppEnv } from "../http/middleware.js";
import {
  AUDIT_PAGE_MAX,
  auditFilters,
  exportAudit,
  listAudit,
  parseAuditQuery,
  userActor,
} from "../services/audit.js";
import type { AppType } from "./index.js";

const DEFAULT_LIMIT = 50;
const MAX_TEAM_WINDOW_DAYS = 400;

/** 1..AUDIT_PAGE_MAX, default 50; anything else 400. */
function limitOf(raw: string | undefined): number {
  if (raw === undefined) return DEFAULT_LIMIT;
  const n = Number(raw);
  if (!/^\d+$/.test(raw) || n < 1 || n > AUDIT_PAGE_MAX)
    throw new ApiError("bad_request", "Invalid limit", {
      path: "limit",
      reason: "invalid",
    });
  return n;
}

/** "ndjson" (default) or "csv"; anything else 400. */
function formatOf(raw: string | undefined): AuditExportFormat {
  if (raw === undefined) return "ndjson";
  const parsed = AuditExportFormatSchema.safeParse(raw);
  if (!parsed.success)
    throw new ApiError("bad_request", "Invalid format", {
      path: "format",
      reason: "invalid",
    });
  return parsed.data;
}

/**
 * One server-side setting for the Team audit window in days (#2458):
 * 0..400, default AUDIT_TEAM_WINDOW_DAYS (30). "0" refuses Team like Solo
 * so switching Team between 30 days and Business-only is a config change.
 */
export function teamAuditWindowDays(raw: string | undefined): number {
  if (raw === undefined) return AUDIT_TEAM_WINDOW_DAYS;
  const t = raw.trim();
  if (!t || !/^\d+$/.test(t)) return AUDIT_TEAM_WINDOW_DAYS;
  return Math.min(MAX_TEAM_WINDOW_DAYS, Number(t));
}

/**
 * Org owners and admins in an interactive browser session only (audit.read;
 * a cap, PAT, or OAuth agent grant drops it); everyone else 404.
 */
function requireAuditor(c: Context<AppEnv>): Member {
  const user = requireUser(c);
  if (
    !interactiveSession(c) ||
    !orgCan(user, "audit.read", {
      cap: capOfCaller(caller(c)),
      read: c.req.method === "GET",
    })
  )
    throw new ApiError("not_found", "Not found");
  return user;
}

/**
 * Hosted billing: Business reads the whole log; Team and the Team trial the
 * last `teamAuditWindowDays` days (0 = refused); Solo and free are refused.
 * Returns the window in days (null: all of it). A lapsed plan keeps its tier.
 * Self-hosted is never limited. Runs after requireAuditor, so a non-admin
 * gets 404 first. Applied last on reading and export.
 */
function auditWindow(c: Context<AppEnv>): {
  days: number | null;
  since: number;
} {
  if (!billingActive(c.env)) return { days: null, since: 0 };
  const plan = scopedPlan();
  if (plan?.tier === "business") return { days: null, since: 0 };
  if (plan?.tier === "team" || plan?.tier === "trial") {
    const days = teamAuditWindowDays(c.env.AUDIT_TEAM_WINDOW_DAYS);
    if (days <= 0) throw auditPlanError(plan.tier);
    return {
      days,
      since: Date.now() - days * 86_400_000,
    };
  }
  throw auditPlanError(plan?.tier);
}

export function mountAudit(app: AppType): void {
  app.get(R.audit, async (c) => {
    requireAuditor(c);
    const w = auditWindow(c);
    const queries = c.req.queries();
    const parsed = parseAuditQuery(queries);
    if (w.days) c.header(AUDIT_WINDOW_HEADER, String(w.days));
    return c.json(
      await listAudit(
        c.env,
        c.req.query("cursor"),
        limitOf(c.req.query("limit")),
        auditFilters(queries),
        w.since,
        parsed,
      ),
    );
  });

  // Bounded per request (exportAudit); NDJSON continues via header, CSV up to 10,000 rows.
  app.get(R.auditExport, async (c) => {
    const auditor = requireAuditor(c);
    const w = auditWindow(c);
    const queries = c.req.queries();
    const parsed = parseAuditQuery(queries);
    const format = formatOf(c.req.query("format"));
    const { stream, nextCursor } = await exportAudit(
      c.env,
      c.req.query("cursor"),
      auditFilters(queries),
      w.since,
      userActor(auditor.id),
      parsed,
      format,
    );
    const headers: Record<string, string> =
      format === "csv"
        ? {
            "content-type": "text/csv; charset=utf-8",
            "content-disposition": 'attachment; filename="audit-log.csv"',
            "cache-control": "no-store",
          }
        : {
            "content-type": "application/x-ndjson; charset=utf-8",
            "content-disposition": 'attachment; filename="audit.ndjson"',
            "cache-control": "no-store",
          };
    if (w.days) headers[AUDIT_WINDOW_HEADER] = String(w.days);
    if (nextCursor) headers[AUDIT_NEXT_CURSOR_HEADER] = nextCursor;
    return new Response(stream, { headers });
  });
}
