import {
  PDF_EXPORT_FLAG,
  type PdfExportResult,
  type PdfPageFormat,
  R,
} from "@oa/shared";
import { authorize, type Caller } from "../auth/authz.js";
import { contentKey } from "../auth/keys.js";
import { isPubliclyServable } from "../auth/policy.js";
import {
  type ContentViewer,
  contentViewer,
  signCapture,
  signContent,
} from "../content/signing.js";
import type { Env } from "../env.js";
import { type FlagUser, flagUserOf, runtimeFlags } from "../flags/index.js";
import { ApiError, appOrigin, contentOrigin } from "../http/errors.js";
import { logError } from "../log.js";
import { hasArtifactVersion, loadPdfExportRow } from "../page-reads/index.js";
import { decodeBase64 } from "../util/base64.js";
import { hmacSign, hmacVerify } from "../util/crypto.js";
import { type Cdp, connectCdp, LaunchError } from "./cdp.js";
import { captureContinue } from "./thumbs.js";

/** Capability-scoped PDF export URLs live for 2 hours (#3996). */
export const PDF_EXPORT_TTL_SEC = 2 * 60 * 60;
const SKEW_SEC = 60;
const TOKEN_RE = /^([1-9]\d{0,11})\.([A-Za-z0-9_-]{43})$/;
const VIEWER_TOKEN_RE =
  /^([1-9]\d{0,11})\.([1-9A-HJ-NP-Za-km-z]{16})\.(0|[1-9]\d{0,9})\.([A-Za-z0-9_-]{43})$/;

/** Paper dimensions in inches for CDP Page.printToPDF. */
export const PDF_PAPER_INCHES: Record<
  PdfPageFormat,
  { paperWidth: number; paperHeight: number }
> = {
  Letter: { paperWidth: 8.5, paperHeight: 11 },
  A4: { paperWidth: 8.27, paperHeight: 11.69 },
};

export const PDF_RENDER = {
  /** Whole render, launch to printToPDF. */
  totalMs: 25_000,
  navigationMs: 12_000,
  /** Internal signed content URL lifetime: enough for one render. */
  urlTtlSec: 60,
  viewportWidth: 1200,
  viewportHeight: 900,
} as const;

class TimeoutError extends Error {}

const notFound = () => new ApiError("not_found", "Not found");

const READY: Record<string, string> = {
  html: 'document.readyState === "complete" && "openArtifacts" in window',
  markdown: 'document.documentElement.hasAttribute("data-oa-rendered")',
  doc: 'document.documentElement.hasAttribute("data-oa-rendered")',
  code: 'document.documentElement.hasAttribute("data-oa-rendered")',
  image: 'document.documentElement.hasAttribute("data-oa-rendered")',
  pdf: 'document.documentElement.hasAttribute("data-oa-rendered") && !!document.querySelector(".page canvas, .oa-error")',
};

const sameOrigin = (u: string, origin: string) => {
  try {
    return new URL(u).origin === origin;
  } catch {
    return false;
  }
};

const pollFor = (cond: string, ms: number) =>
  `new Promise((r) => { const end = Date.now() + ${ms}; (function f() {
    let ok = false; try { ok = !!(${cond}); } catch {}
    if (ok) return r(true); if (Date.now() >= end) return r(false); setTimeout(f, 50);
  })(); })`;

const SETTLE = `new Promise((r) => { const end = Date.now() + 2000; let n = -1, at = Date.now();
  (function f() { const c = performance.getEntriesByType("resource").length;
    if (c !== n) { n = c; at = Date.now(); }
    if (Date.now() - at >= 500 || Date.now() >= end) return r(true); setTimeout(f, 100);
  })(); })`;

/** Whether the `artifacts.pdf_export` Quonfig flag is enabled for `caller`. */
export async function isPdfExportEnabled(
  env: Env,
  caller: Caller,
  ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<boolean> {
  return (await runtimeFlags(env, flagUserOf(caller), ctx))[PDF_EXPORT_FLAG];
}

const pdfSigningKey = (env: Env) => contentKey(env, "oa:pdf-export");

function pdfPayload(
  id: string,
  version: number,
  format: PdfPageFormat,
  landscape: boolean,
  exp: number,
  viewer: ContentViewer | null,
): string {
  const base = `${id}:${version}:${format}:${landscape ? "1" : "0"}:${exp}:pdf`;
  return viewer ? `${base}:u:${viewer.uid}:${viewer.epoch}` : base;
}

function inWindow(exp: number, maxTtl: number, now: number): boolean {
  const nowSec = Math.floor(now / 1000);
  return exp > nowSec && exp <= nowSec + maxTtl + SKEW_SEC;
}

/**
 * Mints a capability-scoped HMAC token bound strictly to
 * `(artifactId, version, format, landscape, exp[, viewer])`.
 */
export async function signPdfExportToken(
  env: Env,
  opts: {
    id: string;
    version: number;
    format: PdfPageFormat;
    landscape: boolean;
    viewer: ContentViewer | null;
    now?: number;
    ttlSec?: number;
  },
): Promise<{ token: string; exp: number }> {
  const now = opts.now ?? Date.now();
  const ttl = Math.min(opts.ttlSec ?? PDF_EXPORT_TTL_SEC, PDF_EXPORT_TTL_SEC);
  const exp = Math.floor(now / 1000) + ttl;
  const sig = await hmacSign(
    await pdfSigningKey(env),
    pdfPayload(
      opts.id,
      opts.version,
      opts.format,
      opts.landscape,
      exp,
      opts.viewer,
    ),
  );
  const token = opts.viewer
    ? `${exp}.${opts.viewer.uid}.${opts.viewer.epoch}.${sig}`
    : `${exp}.${sig}`;
  return { token, exp };
}

/**
 * Verifies a PDF export capability token in constant time. Rejects expired,
 * far-future, malformed, or tampered tokens (including any change to id,
 * version, format, landscape, or viewer).
 */
export async function verifyPdfExportToken(
  env: Env,
  token: string,
  opts: {
    id: string;
    version: number;
    format: PdfPageFormat;
    landscape: boolean;
    now?: number;
  },
): Promise<{ exp: number; viewer: ContentViewer | null } | null> {
  const now = opts.now ?? Date.now();
  let exp: number;
  let sig: string;
  let viewer: ContentViewer | null = null;
  const two = TOKEN_RE.exec(token);
  if (two) {
    exp = Number(two[1]);
    sig = two[2] ?? "";
  } else {
    const four = VIEWER_TOKEN_RE.exec(token);
    if (!four) return null;
    exp = Number(four[1]);
    viewer = { uid: four[2] ?? "", epoch: Number(four[3]) };
    sig = four[4] ?? "";
  }
  if (!inWindow(exp, PDF_EXPORT_TTL_SEC, now)) return null;
  const ok = await hmacVerify(
    await pdfSigningKey(env),
    pdfPayload(opts.id, opts.version, opts.format, opts.landscape, exp, viewer),
    sig,
  );
  return ok ? { exp, viewer } : null;
}

/**
 * Authorizes `caller` to read `input.id`, verifies the requested version
 * exists, and mints a 2-hour capability-scoped PDF download URL.
 */
export async function mintPdfExport(
  env: Env,
  caller: Caller,
  input: {
    id: string;
    version?: number;
    format?: PdfPageFormat;
    landscape?: boolean;
  },
  sessionEpoch?: number | null,
  now = Date.now(),
): Promise<PdfExportResult> {
  const { artifact } = await authorize(env, caller, input.id, "view");
  const version = input.version ?? artifact.currentVersion;
  if (!(await hasArtifactVersion(env, artifact.id, version))) throw notFound();

  const format: PdfPageFormat = input.format ?? "Letter";
  const landscape = input.landscape ?? false;
  const viewer =
    caller.kind === "user"
      ? contentViewer(env, caller.user.id, sessionEpoch)
      : null;

  const { token, exp } = await signPdfExportToken(env, {
    id: artifact.id,
    version,
    format,
    landscape,
    viewer,
    now,
  });

  const params = new URLSearchParams({
    token,
    v: String(version),
    format,
    landscape: landscape ? "1" : "0",
  });
  const url = `${appOrigin(env)}${R.artifactPdfDownload(artifact.id)}?${params.toString()}`;
  return {
    url,
    expiresAt: new Date(exp * 1000).toISOString(),
    artifactId: artifact.id,
    version,
    format,
    landscape,
  };
}

/** Safe PDF download filename from artifact title (falls back to id-vN.pdf). */
export function pdfFilename(
  title: string | null | undefined,
  id: string,
  version: number,
): string {
  const clean = (title ?? "")
    .trim()
    .replace(/[/\\?%*:|"<>]/g, "-")
    .replace(/\s+/g, " ")
    .slice(0, 80)
    .trim();
  const base = clean || `${id}-v${version}`;
  return base.toLowerCase().endsWith(".pdf") ? base : `${base}.pdf`;
}

/**
 * Validates the capability token, re-checks live artifact/user state and
 * Quonfig flag, and renders the artifact version to PDF via Browser Rendering.
 * Throws `not_configured` (503) when `env.BROWSER` is unavailable.
 */
export async function renderPdfExport(
  env: Env,
  params: {
    id: string;
    version: number;
    format: PdfPageFormat;
    landscape: boolean;
    token: string;
  },
  ctx?: Pick<ExecutionContext, "waitUntil">,
  o: {
    now?: number;
    totalMs?: number;
    navigationMs?: number;
  } = {},
): Promise<{ bytes: Uint8Array; filename: string }> {
  const now = o.now ?? Date.now();
  const verified = await verifyPdfExportToken(env, params.token, {
    id: params.id,
    version: params.version,
    format: params.format,
    landscape: params.landscape,
    now,
  });
  if (!verified) throw notFound();

  const { viewer } = verified;
  const row = await loadPdfExportRow(
    env,
    params.id,
    params.version,
    viewer?.uid ?? null,
  );

  if (!row || row.deleted_at != null) throw notFound();
  if (viewer) {
    if (row.viewer_status !== "active" || row.viewer_epoch !== viewer.epoch)
      throw notFound();
  } else if (
    !isPubliclyServable({
      visibility: row.visibility,
      deleted: false,
      sealed: row.sealed === 1,
    })
  ) {
    throw notFound();
  }

  const flagUser: FlagUser = viewer
    ? {
        id: viewer.uid,
        role: (row.viewer_role as FlagUser["role"]) ?? "member",
        email: row.viewer_email ?? "",
      }
    : { id: "anon", role: "guest", email: "" };
  const flags = await runtimeFlags(env, flagUser, ctx);
  if (!flags[PDF_EXPORT_FLAG]) throw notFound();

  const binding = env.BROWSER;
  if (!binding)
    throw new ApiError(
      "not_configured",
      "PDF export requires headless browser rendering (BROWSER binding) to be configured on this instance.",
    );

  const artifactFormat = row.vformat ?? row.format;
  const { prefix } = await signContent(
    env,
    params.id,
    params.version,
    now,
    PDF_RENDER.urlTtlSec,
  );
  const captureValue = await signCapture(
    env,
    params.id,
    params.version,
    now,
    PDF_RENDER.urlTtlSec,
  );
  const targetUrl = `${contentOrigin(env)}${prefix}__view`;

  let bytes: Uint8Array;
  try {
    bytes = await printToPdf(
      binding,
      targetUrl,
      o.totalMs ?? PDF_RENDER.totalMs,
      o.navigationMs ?? PDF_RENDER.navigationMs,
      READY[artifactFormat] ?? null,
      captureValue,
      params.format,
      params.landscape,
    );
  } catch (e) {
    logError("pdf_export_failed", e, {
      artifactId: params.id,
      version: params.version,
      kind:
        e instanceof LaunchError
          ? "launch_failed"
          : e instanceof TimeoutError
            ? "timeout"
            : "failed",
    });
    throw new ApiError(
      "storage_unavailable",
      "PDF rendering failed. Please try again later.",
    );
  }

  return {
    bytes,
    filename: pdfFilename(row.title, params.id, params.version),
  };
}

/**
 * Opens an isolated headless browser via CDP (`connectCdp`), loads the
 * artifact content URL with every top-level navigation pinned to
 * `contentOrigin(env)` (no cookies, no internal credentials, popups closed,
 * dialogs dismissed), and prints to PDF via `Page.printToPDF`.
 */
async function printToPdf(
  binding: Fetcher,
  url: string,
  totalMs: number,
  navigationMs: number,
  ready: string | null,
  captureValue: string,
  paperFormat: PdfPageFormat,
  landscape: boolean,
): Promise<Uint8Array> {
  const origin = new URL(url).origin;
  const capture = {
    scope: url.slice(0, url.lastIndexOf("/") + 1),
    value: captureValue,
  };
  let cdp: Cdp | null = null;
  let done = false;
  const timers: ReturnType<typeof setTimeout>[] = [];
  const wait = (ms: number) =>
    new Promise<void>((r) => {
      timers.push(setTimeout(r, ms));
    });
  const deadline = wait(totalMs).then(() => {
    throw new TimeoutError("PDF export timed out");
  });

  const run = async (): Promise<Uint8Array> => {
    const c = await connectCdp(binding);
    if (done) {
      await c.close();
      throw new TimeoutError("PDF export timed out");
    }
    cdp = c;
    let target = "";
    let left = false;
    ({ targetId: target } = await c.send<{ targetId: string }>(
      "Target.createTarget",
      { url: "about:blank" },
    ));
    const { sessionId: s } = await c.send<{ sessionId: string }>(
      "Target.attachToTarget",
      { targetId: target, flatten: true },
    );
    c.on("Target.attachedToTarget", (p) => {
      const t = p.targetInfo as { targetId: string; type: string };
      if (t.type === "page")
        void c
          .send("Target.closeTarget", { targetId: t.targetId })
          .catch(() => {});
      else
        void c
          .send("Runtime.runIfWaitingForDebugger", {}, String(p.sessionId))
          .catch(() => {});
    });
    c.on("Fetch.requestPaused", (p, sid) => {
      if (sid !== s) return;
      const reqUrl = (p.request as { url?: string } | undefined)?.url ?? "";
      if (p.frameId === target && !sameOrigin(reqUrl, origin)) {
        left = true;
        void c
          .send(
            "Fetch.failRequest",
            { requestId: p.requestId, errorReason: "BlockedByClient" },
            s,
          )
          .catch(() => {});
      } else {
        void c
          .send("Fetch.continueRequest", captureContinue(p, target, capture), s)
          .catch(() => {});
      }
    });
    c.on("Page.javascriptDialogOpening", (_p, sid) => {
      void c
        .send("Page.handleJavaScriptDialog", { accept: false }, sid)
        .catch(() => {});
    });
    let loaded = () => {};
    const load = new Promise<void>((r) => {
      loaded = r;
    });
    c.on("Page.loadEventFired", (_p, sid) => {
      if (sid === s) loaded();
    });
    await Promise.all([
      c.send(
        "Target.setAutoAttach",
        { autoAttach: true, waitForDebuggerOnStart: true, flatten: true },
        s,
      ),
      c.send("Page.enable", {}, s),
      c.send(
        "Fetch.enable",
        { patterns: [{ urlPattern: "*", resourceType: "Document" }] },
        s,
      ),
      c.send(
        "Emulation.setDeviceMetricsOverride",
        {
          width: PDF_RENDER.viewportWidth,
          height: PDF_RENDER.viewportHeight,
          deviceScaleFactor: 1,
          mobile: false,
        },
        s,
      ),
    ]);
    const t0 = Date.now();
    const nav = await c.send<{ errorText?: string }>(
      "Page.navigate",
      { url },
      s,
    );
    const offHost = () => new Error("navigation left the content host");
    if (left) throw offHost();
    if (nav.errorText) throw new Error(`navigation failed: ${nav.errorText}`);
    await Promise.race([load, wait(navigationMs)]);
    if (left) throw offHost();
    const leftMs = navigationMs - (Date.now() - t0);
    if (leftMs > 0) {
      const evaluate = (expression: string, ms: number) =>
        Promise.race([
          c
            .send<{ result?: { value?: unknown } }>(
              "Runtime.evaluate",
              { expression, awaitPromise: true, returnByValue: true },
              s,
            )
            .then((r) => r.result?.value === true),
          wait(ms).then(() => false),
        ]);
      const signalled =
        ready !== null && (await evaluate(pollFor(ready, leftMs), leftMs));
      const settleMs = Math.min(2_000, navigationMs - (Date.now() - t0));
      if (!signalled && settleMs > 0) await evaluate(SETTLE, settleMs);
    }
    if (left) throw offHost();
    const { frameTree } = await c.send<{
      frameTree: { frame: { url: string } };
    }>("Page.getFrameTree", {}, s);
    if (!sameOrigin(frameTree.frame.url, origin)) throw offHost();

    const paper = PDF_PAPER_INCHES[paperFormat];
    const { data } = await c.send<{ data: string }>(
      "Page.printToPDF",
      {
        landscape,
        printBackground: true,
        preferCSSPageSize: true,
        paperWidth: paper.paperWidth,
        paperHeight: paper.paperHeight,
      },
      s,
    );
    const pdf = decodeBase64(data);
    if (!pdf || pdf.byteLength === 0) throw new Error("PDF output is empty");
    return pdf;
  };

  try {
    return await Promise.race([run(), deadline]);
  } finally {
    done = true;
    for (const t of timers) clearTimeout(t);
    await (cdp as Cdp | null)?.close();
  }
}
