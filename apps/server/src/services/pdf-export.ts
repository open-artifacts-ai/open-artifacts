import {
  PDF_EXPORT_FLAG,
  type PdfExportResult,
  type PdfPageFormat,
  R,
} from "@oa/shared";
import { authorize, type Caller, callerOf } from "../auth/authz.js";
import { contentKey } from "../auth/keys.js";
import { isPubliclyServable } from "../auth/policy.js";
import {
  type ContentViewer,
  contentViewer,
  signCapture,
  signContent,
} from "../content/signing.js";
import type { Env } from "../env.js";
import { flagUserOf, runtimeFlags } from "../flags/index.js";
import { ApiError, appOrigin, contentOrigin } from "../http/errors.js";
import { logError } from "../log.js";
import {
  hasArtifactVersion,
  loadPdfExportRow,
  type PdfExportRow,
} from "../page-reads/index.js";
import { decodeBase64 } from "../util/base64.js";
import { hmacSign, hmacVerify } from "../util/crypto.js";
import { readVersionFile } from "./artifacts.js";
import { type Cdp, connectCdp, LaunchError } from "./cdp.js";
import { captureContinue } from "./thumbs.js";
import { getUserWithEpoch } from "./users.js";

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

const STOP_KEY = "browser_stop";
const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const isBudgetError = (e: unknown) =>
  (e as { status?: unknown })?.status === 429 ||
  /\b429\b|time limit exceeded/i.test(String((e as Error)?.message ?? e));

/**
 * Strict SSRF allowlist for Browser Rendering during PDF export:
 * allows ONLY http:/https: requests whose canonical URL starts with
 * `scope` (the exact `(contentOrigin, artifactId, version)` signed prefix),
 * same-origin static renderer/runtime assets under `/_oa/`, or local in-memory
 * `data:` / `blob:` URLs. Rejects `file:`, external hosts, cloud metadata
 * (`169.254.169.254`), loopback (`127.0.0.1`), path traversal, and other
 * artifacts on the same content origin.
 */
export function isAllowedPdfFetchUrl(reqUrl: string, scope: string): boolean {
  if (!scope.endsWith("/")) return false;
  let parsed: URL;
  let scopeUrl: URL;
  try {
    parsed = new URL(reqUrl);
    scopeUrl = new URL(scope);
  } catch {
    return false;
  }
  if (parsed.protocol === "data:" || parsed.protocol === "blob:") return true;
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;
  if (parsed.href.startsWith(scope)) return true;
  return (
    parsed.origin === scopeUrl.origin && parsed.pathname.startsWith("/_oa/")
  );
}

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
  // Native Design has its own preview/authority contract, not an entry renderer.
  if (artifact.nativeDesign === 1)
    throw new ApiError(
      "bad_request",
      "Design pages cannot be exported as PDF.",
    );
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

/** Strips ASCII control characters (\x00-\x1f, \x7f). */
function stripControlChars(s: string): string {
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0x20 && c !== 0x7f) out += s[i];
  }
  return out;
}

/**
 * Safe PDF download filename from artifact title. Strips control chars
 * (\x00-\x1f, \x7f) and filesystem-unsafe chars, and falls back to
 * "artifact.pdf" when the sanitized stem is empty or dot-only ("." / "..").
 */
export function pdfFilename(title: string | null | undefined): string {
  const clean = stripControlChars(title ?? "")
    .trim()
    .replace(/[/\\?%*:|"<>]/g, "-")
    .replace(/\s+/g, " ")
    .slice(0, 80)
    .trim();
  const stem = clean.toLowerCase().endsWith(".pdf")
    ? clean.slice(0, -4).trim()
    : clean;
  const safeStem = !stem || /^\.+$/.test(stem) ? "artifact" : stem;
  return `${safeStem}.pdf`;
}

/**
 * Validates the capability token, re-authorizes the viewer LIVE against D1
 * (enforcing revocation, session epoch, shares, space membership, visibility,
 * and sealed-folder isolation), checks the Quonfig flag, and returns the PDF
 * bytes (original R2 bytes for `format === "pdf"`, or Browser Rendering
 * `Page.printToPDF` for other formats).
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
  let viewerCaller: Caller;
  if (viewer) {
    const userRow = await getUserWithEpoch(env, viewer.uid);
    if (!userRow || userRow.sessionEpoch !== viewer.epoch) throw notFound();
    viewerCaller = callerOf(userRow.user);
    await authorize(env, viewerCaller, params.id, "view");
  } else {
    viewerCaller = { kind: "anonymous" };
  }

  const row = await loadPdfExportRow(env, params.id, params.version);
  if (!row || row.deleted_at != null) throw notFound();
  if (
    !viewer &&
    (row.visibility !== "public" ||
      row.sealed === 1 ||
      !isPubliclyServable({
        visibility: row.visibility,
        deleted: false,
        sealed: row.sealed === 1,
      }))
  ) {
    throw notFound();
  }

  const flags = await runtimeFlags(env, flagUserOf(viewerCaller), ctx);
  if (!flags[PDF_EXPORT_FLAG]) throw notFound();

  return await renderVersionPdf(env, viewerCaller, row, params, now, o);
}

/** Internal renderer for a completed signing request. The public download capability
 * and its separate pdf_export rollout remain enforced by renderPdfExport. */
export async function renderSigningVersionPdf(
  env: Env,
  caller: Caller,
  id: string,
  version: number,
): Promise<Uint8Array> {
  await authorize(env, caller, id, "view");
  const row = await loadPdfExportRow(env, id, version);
  if (!row || row.deleted_at != null) throw notFound();
  const result = await renderVersionPdf(
    env,
    caller,
    row,
    {
      id,
      version,
      format: "Letter",
      landscape: false,
    },
    Date.now(),
    { maxBytes: COMPLETION_ATTACHMENT_BYTES },
  );
  return result.bytes;
}

export class PdfAttachmentTooLarge extends Error {}

// Leave room for base64 expansion, MIME framing, and the message body.
export const COMPLETION_ATTACHMENT_BYTES = 5 * 1024 * 1024;

async function withBrowserBudget(
  env: Env,
  now: number,
  render: () => Promise<Uint8Array>,
) {
  const day = utcDay(now);
  const stop = await env.DB.prepare(
    "select 1 x from counters where key = ? and day = ?",
  )
    .bind(STOP_KEY, day)
    .first();
  if (stop) {
    throw new ApiError(
      "rate_limited",
      "PDF rendering budget exhausted for today; please try again tomorrow.",
    );
  }

  try {
    return await render();
  } catch (e) {
    if (isBudgetError(e)) {
      await env.DB.prepare(
        `insert into counters (key, n, day) values (?1, 1, ?2)
         on conflict (key) do update set n = 1, day = excluded.day`,
      )
        .bind(STOP_KEY, day)
        .run();
      throw new ApiError(
        "rate_limited",
        "PDF rendering is temporarily rate limited; please try again later.",
      );
    }
    throw e;
  }
}

async function renderVersionPdf(
  env: Env,
  viewerCaller: Caller,
  row: PdfExportRow,
  params: {
    id: string;
    version: number;
    format: PdfPageFormat;
    landscape: boolean;
  },
  now: number,
  o: { totalMs?: number; navigationMs?: number; maxBytes?: number },
): Promise<{ bytes: Uint8Array; filename: string }> {
  const filename = pdfFilename(row.title);
  const artifactFormat = row.vformat ?? row.format;

  // For native PDF artifacts, return the original PDF bytes directly from R2
  // instead of re-rendering page 1 through pdf.js + headless Chromium.
  if (artifactFormat === "pdf") {
    const { body } = await readVersionFile(
      env,
      viewerCaller,
      params.id,
      params.version,
      row.entry,
    );
    if (o.maxBytes !== undefined && body.size > o.maxBytes) {
      await body.body.cancel();
      throw new PdfAttachmentTooLarge();
    }
    return {
      bytes: new Uint8Array(await body.arrayBuffer()),
      filename,
    };
  }

  const binding = env.BROWSER;
  if (!binding)
    throw new ApiError(
      "not_configured",
      "PDF export requires headless browser rendering (BROWSER binding) to be configured on this instance.",
    );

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
    bytes = await withBrowserBudget(env, now, () =>
      printToPdf(
        binding,
        targetUrl,
        o.totalMs ?? PDF_RENDER.totalMs,
        o.navigationMs ?? PDF_RENDER.navigationMs,
        READY[artifactFormat] ?? null,
        captureValue,
        params.format,
        params.landscape,
        o.maxBytes,
      ),
    );
  } catch (e) {
    if (e instanceof ApiError || e instanceof PdfAttachmentTooLarge) throw e;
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

  return { bytes, filename };
}

/**
 * Opens an isolated headless browser via CDP (`connectCdp`), loads the
 * artifact content URL with EVERY request (main frame, child iframes,
 * OOPIFs, subresources, fetch/XHR, workers) pinned strictly to `capture.scope`
 * (or safe `data:`/`blob:` URLs), and prints to PDF via `Page.printToPDF`.
 */
async function printToPdf(
  binding: Fetcher,
  url: string,
  totalMs: number,
  navigationMs: number,
  ready: string | null,
  captureValue: string | null,
  paperFormat: PdfPageFormat,
  landscape: boolean,
  maxBytes?: number,
): Promise<Uint8Array> {
  const capture =
    captureValue === null
      ? null
      : {
          scope: url.slice(0, url.lastIndexOf("/") + 1),
          value: captureValue,
        };
  // The certificate is standalone generated HTML. It has no network scope or credentials.
  const allowed = (requestUrl: string) =>
    capture
      ? isAllowedPdfFetchUrl(requestUrl, capture.scope)
      : requestUrl === url;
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
      if (t.type === "page") {
        void c
          .send("Target.closeTarget", { targetId: t.targetId })
          .catch(() => {});
        return;
      }
      const childSid = String(p.sessionId);
      void (async () => {
        await c.send(
          "Fetch.enable",
          { patterns: [{ urlPattern: "*" }] },
          childSid,
        );
        await c
          .send(
            "Target.setAutoAttach",
            {
              autoAttach: true,
              waitForDebuggerOnStart: true,
              flatten: true,
            },
            childSid,
          )
          .catch(() => {});
        await c.send("Runtime.runIfWaitingForDebugger", {}, childSid);
      })().catch(() => {});
    });
    c.on("Fetch.requestPaused", (p, sid) => {
      const targetSid = sid ?? s;
      const reqUrl = (p.request as { url?: string } | undefined)?.url ?? "";
      if (!allowed(reqUrl)) {
        if (
          targetSid === s &&
          p.frameId === target &&
          p.resourceType === "Document"
        ) {
          left = true;
        }
        void c
          .send(
            "Fetch.failRequest",
            { requestId: p.requestId, errorReason: "BlockedByClient" },
            targetSid,
          )
          .catch(() => {});
        return;
      }
      const params =
        capture && targetSid === s && reqUrl.startsWith(capture.scope)
          ? captureContinue(p, target, capture)
          : { requestId: p.requestId };
      void c.send("Fetch.continueRequest", params, targetSid).catch(() => {});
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
      c.send("Fetch.enable", { patterns: [{ urlPattern: "*" }] }, s),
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
    if (!allowed(frameTree.frame.url)) throw offHost();

    const paper = PDF_PAPER_INCHES[paperFormat];
    const result = await c.send<{ data: string; stream?: string }>(
      "Page.printToPDF",
      {
        transferMode:
          maxBytes === undefined ? "ReturnAsBase64" : "ReturnAsStream",
        landscape,
        printBackground: true,
        preferCSSPageSize: true,
        paperWidth: paper.paperWidth,
        paperHeight: paper.paperHeight,
      },
      s,
    );
    if (maxBytes !== undefined) {
      if (!result.stream) throw new Error("Missing PDF stream");
      const chunks: Uint8Array[] = [];
      let size = 0;
      // The isolated CDP session closes the stream on success, error or timeout.
      for (;;) {
        const part = await c.send<{
          data: string;
          base64Encoded?: boolean;
          eof: boolean;
        }>("IO.read", { handle: result.stream, size: 64 * 1024 }, s);
        const bytes = part.base64Encoded
          ? decodeBase64(part.data)
          : new TextEncoder().encode(part.data);
        if (!bytes) throw new Error("Invalid PDF stream");
        size += bytes.byteLength;
        if (size > maxBytes) throw new PdfAttachmentTooLarge();
        chunks.push(bytes);
        if (part.eof) break;
      }
      if (!size) throw new Error("PDF output is empty");
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return bytes;
    }
    const pdf = decodeBase64(result.data);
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

/** Use the same isolated CDP renderer and paper settings for the sealed certificate. */
export async function printCertificateHtml(
  env: Env,
  html: string,
): Promise<Uint8Array> {
  const binding = env.BROWSER;
  if (!binding)
    throw new ApiError(
      "not_configured",
      "Certificate PDF rendering requires a browser binding.",
    );
  // At most nine URL characters per UTF-16 code unit after percent encoding.
  if (html.length > 128 * 1024) throw new PdfAttachmentTooLarge();
  return withBrowserBudget(env, Date.now(), () =>
    printToPdf(
      binding,
      `data:text/html;charset=utf-8,${encodeURIComponent(html)}`,
      PDF_RENDER.totalMs,
      PDF_RENDER.navigationMs,
      'document.readyState === "complete"',
      null,
      "Letter",
      false,
      COMPLETION_ATTACHMENT_BYTES,
    ),
  );
}
