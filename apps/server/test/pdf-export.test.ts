import { env } from "cloudflare:workers";
import {
  AUTH,
  DESIGN_CREATE_PATH,
  DesignCommitSchema,
  HOSTED_AI_DEFAULT_MODEL,
  type Member,
  newId,
  R,
} from "@oa/shared";
import { PDFDocument } from "pdf-lib";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { assistant } from "../src/ai/assistant-stub.js";
import { hostedAiAgentAttr } from "../src/ai/identity.js";
import { TurnImages } from "../src/ai/images.js";
import { executeMcpRead } from "../src/ai/mcp-reads.js";
import { turnCatalog } from "../src/ai/tool-routing.js";
import { createApp } from "../src/app.js";
import { callerOf } from "../src/auth/authz.js";
import { sessionCookieName, signSession } from "../src/auth/session.js";
import { contentApp } from "../src/content/app.js";
import { PRINT_STYLE_TAG } from "../src/content/inject.js";
import {
  CAPTURE_HEADER,
  signContent,
  signContentPrefix,
  signDownload,
} from "../src/content/signing.js";
import {
  MAX_EMAILS_PER_DAY,
  MAX_EMAILS_PER_RECIPIENT_PER_DAY,
  MAX_EMAILS_PER_USER_PER_DAY,
} from "../src/email/send.js";
import type { Env } from "../src/env.js";
import {
  dispatchCompletion,
  dispatchInvites,
} from "../src/esigning/delivery.js";
import {
  createSignatureRequest,
  getSignatureCertificate,
  signSignatureRequest,
} from "../src/esigning/service.js";
import { runtimeFlags } from "../src/flags/index.js";
import { createServer } from "../src/mcp/server.js";
import { mintRequestCaller } from "../src/page-reads/caller.js";
import { patch, publish, softDelete } from "../src/services/artifacts.js";
import {
  recordBrowserLimit,
  reservePdfLaunch,
} from "../src/services/browser-budget.js";
import { createSealedFolder } from "../src/services/folders.js";
import {
  COMPLETION_ATTACHMENT_BYTES,
  isAllowedPdfFetchUrl,
  PDF_EXPORT_TTL_SEC,
  PDF_PAPER_INCHES,
  pdfFilename,
  printCertificateHtml,
  signPdfExportToken,
  verifyPdfExportToken,
} from "../src/services/pdf-export.js";
import { deleteShare, putShare } from "../src/services/shares.js";
import { getUser, getUserWithEpoch } from "../src/services/users.js";
import { sha256Hex } from "../src/util/crypto.js";
import encryptedBlank from "./fixtures/encrypted-blank.pdf.b64?raw";
import { api, login } from "./helpers.js";

const app = createApp();
const tag = newId().slice(0, 6).toLowerCase();

let owner: Member;
let ownerCookie: string;
let other: Member;
let otherCookie: string;

const envFlagOn = (extra: Partial<Env> = {}): Env => ({
  ...(env as Env),
  FLAG_OVERRIDES: "artifacts.pdf_export=true",
  ...extra,
});

const envFlagOff = (extra: Partial<Env> = {}): Env => ({
  ...(env as Env),
  FLAG_OVERRIDES: "artifacts.pdf_export=false",
  ...extra,
});

const FAKE_PDF = new TextEncoder().encode("%PDF-1.7\n1 0 obj\n<<>>\nendobj\n");
const FAKE_PDF_B64 = btoa(String.fromCharCode(...FAKE_PDF));

type FakeBrowserOpts = {
  pdfData?: string;
  /** Override URL reported by Page.getFrameTree or trigger off-origin nav. */
  offOriginRedirect?: string;
  /** Fail launch with status. */
  launchStatus?: number;
  onLaunch?: () => Promise<void>;
  /** Extra paused requests to emit on the main session S1 during Page.navigate. */
  subresources?: Array<{
    requestId: string;
    resourceType: string;
    url: string;
    frameId?: string;
  }>;
  /** Simulate attaching a child OOPIF/iframe target S2 and emitting paused requests on it. */
  childIframeRequests?: Array<{
    requestId: string;
    resourceType: string;
    url: string;
  }>;
};

function makeFakeBrowser(opts: FakeBrowserOpts = {}) {
  const calls: {
    method: string;
    params: Record<string, unknown>;
    sessionId?: string;
  }[] = [];
  const continued: { params: Record<string, unknown>; sessionId?: string }[] =
    [];
  const failed: { params: Record<string, unknown>; sessionId?: string }[] = [];
  let closed = 0;

  const binding = {
    async fetch(input: RequestInfo | URL, init?: RequestInit) {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/v1/devtools/browser") && init?.method === "POST") {
        await opts.onLaunch?.();
        if (opts.launchStatus) {
          return new Response("busy", { status: opts.launchStatus });
        }
        return new Response(JSON.stringify({ sessionId: "s-pdf-1" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("/v1/devtools/browser/s-pdf-1")) {
        const pair = new WebSocketPair();
        const client = pair[0];
        const server = pair[1];
        server.accept();
        let navUrl = "";
        server.addEventListener("message", (ev) => {
          const m = JSON.parse(String(ev.data)) as {
            id: number;
            method: string;
            params?: Record<string, unknown>;
            sessionId?: string;
          };
          calls.push({
            method: m.method,
            params: m.params ?? {},
            sessionId: m.sessionId,
          });
          const reply = (result: Record<string, unknown> = {}) =>
            server.send(JSON.stringify({ id: m.id, result }));
          const emit = (
            method: string,
            params: Record<string, unknown>,
            sessionId?: string,
          ) =>
            server.send(
              JSON.stringify(
                sessionId ? { method, params, sessionId } : { method, params },
              ),
            );

          switch (m.method) {
            case "Target.createTarget":
              reply({ targetId: "T1" });
              break;
            case "Target.attachToTarget":
              reply({ sessionId: "S1" });
              break;
            case "Page.navigate": {
              navUrl = String(m.params?.url ?? "");
              const scope = navUrl.slice(0, navUrl.lastIndexOf("/") + 1);
              const origin = new URL(navUrl).origin;
              // Pause main-frame document request (and optional off-origin redirect).
              emit(
                "Fetch.requestPaused",
                {
                  requestId: "R1",
                  frameId: "T1",
                  resourceType: "Document",
                  request: { url: navUrl, headers: { Accept: "text/html" } },
                },
                "S1",
              );
              for (const sub of opts.subresources ?? []) {
                emit(
                  "Fetch.requestPaused",
                  {
                    requestId: sub.requestId,
                    frameId: sub.frameId ?? "T1",
                    resourceType: sub.resourceType,
                    request: {
                      url: sub.url
                        .replace("__SCOPE__", scope)
                        .replace("__ORIGIN__", origin),
                      headers: {},
                    },
                  },
                  "S1",
                );
              }
              if (opts.childIframeRequests?.length) {
                emit(
                  "Target.attachedToTarget",
                  {
                    sessionId: "S2",
                    targetInfo: { targetId: "T2", type: "iframe" },
                    waitingForDebugger: true,
                  },
                  "S1",
                );
              }
              if (opts.offOriginRedirect) {
                emit(
                  "Fetch.requestPaused",
                  {
                    requestId: "R2",
                    frameId: "T1",
                    resourceType: "Document",
                    request: {
                      url: opts.offOriginRedirect,
                      headers: { Accept: "text/html" },
                    },
                  },
                  "S1",
                );
              }
              reply({});
              if (!opts.childIframeRequests?.length) {
                emit("Page.loadEventFired", {}, "S1");
              }
              break;
            }
            case "Runtime.runIfWaitingForDebugger": {
              reply({});
              if (m.sessionId === "S2" && opts.childIframeRequests?.length) {
                const scope = navUrl.slice(0, navUrl.lastIndexOf("/") + 1);
                for (const req of opts.childIframeRequests) {
                  emit(
                    "Fetch.requestPaused",
                    {
                      requestId: req.requestId,
                      frameId: "T2",
                      resourceType: req.resourceType,
                      request: {
                        url: req.url.replace("__SCOPE__", scope),
                        headers: {},
                      },
                    },
                    "S2",
                  );
                }
                emit("Page.loadEventFired", {}, "S1");
              }
              break;
            }
            case "Fetch.continueRequest":
              continued.push({
                params: m.params ?? {},
                sessionId: m.sessionId,
              });
              reply({});
              break;
            case "Fetch.failRequest":
              failed.push({ params: m.params ?? {}, sessionId: m.sessionId });
              reply({});
              break;
            case "Runtime.evaluate":
              reply({ result: { value: true } });
              break;
            case "Page.getFrameTree":
              reply({
                frameTree: {
                  frame: { url: opts.offOriginRedirect ?? navUrl },
                },
              });
              break;
            case "Page.printToPDF":
              reply(
                m.params?.transferMode === "ReturnAsStream"
                  ? { stream: "pdf" }
                  : { data: opts.pdfData ?? FAKE_PDF_B64 },
              );
              break;
            case "IO.read":
              reply({
                data: opts.pdfData ?? FAKE_PDF_B64,
                base64Encoded: true,
                eof: true,
              });
              break;
            case "Browser.close":
              closed++;
              reply({});
              break;
            default:
              reply({});
          }
        });
        return new Response(null, { status: 101, webSocket: client });
      }
      return new Response("not found", { status: 404 });
    },
  } as unknown as Fetcher;

  return {
    binding,
    calls,
    continued,
    failed,
    get closed() {
      return closed;
    },
  };
}

/** Call an MCP tool directly via the server's registered tool handler. */
async function callMcpTool(
  testEnv: Env,
  user: Member,
  toolName: string,
  args: Record<string, unknown>,
) {
  const server = createServer({
    env: testEnv,
    user,
    sessionEpoch: 0,
    agent: null,
  });
  // Access registered tool through MCP SDK internal registry.
  const tools = (
    server as unknown as {
      _registeredTools: Record<
        string,
        {
          handler: (
            input: Record<string, unknown>,
            extra: Record<string, unknown>,
          ) => Promise<{
            isError?: boolean;
            content: { type: string; text?: string }[];
            structuredContent?: Record<string, unknown>;
          }>;
        }
      >;
    }
  )._registeredTools;
  const tool = tools[toolName];
  if (!tool) throw new Error(`MCP tool not registered: ${toolName}`);
  return tool.handler(args, {});
}

beforeAll(async () => {
  const a = await login(`pdf-owner-${tag}@example.com`);
  const ownerRow = await getUser(env as Env, a.userId);
  if (!ownerRow) throw new Error("expected owner user");
  owner = ownerRow;
  ownerCookie = a.cookie;
  const b = await login(`pdf-other-${tag}@example.com`);
  const otherRow = await getUser(env as Env, b.userId);
  if (!otherRow) throw new Error("expected other user");
  other = otherRow;
  otherCookie = b.cookie;
});

describe("auto-injected clean print CSS (#3996)", () => {
  it("injects clean print CSS into served HTML artifacts when artifacts.pdf_export is on", async () => {
    const pub = await publish(
      env as Env,
      owner,
      {
        title: "Printable Report",
        format: "html",
        content:
          "<!doctype html><html><head><title>R</title></head><body><h1>Hi</h1></body></html>",
      },
      null,
    );
    const prefix = await signContentPrefix(env as Env, pub.id, 1);
    const r = await contentApp.fetch(
      new Request(`http://content.localhost${prefix}__view`, {
        headers: { "Sec-Fetch-Dest": "iframe" },
      }),
      envFlagOn(),
    );
    expect(r.status).toBe(200);
    const html = await r.text();
    expect(html).toContain(PRINT_STYLE_TAG);
    expect(html).toContain("print-color-adjust:exact");
    expect(html).toContain("overflow:visible!important");
    expect(html).toContain("::highlight(oa-comment)");
    expect(html).toContain(
      "[data-oa-chrome],[data-oa-comment-marker]{display:none!important}",
    );
  });

  it("does not inject print CSS when artifacts.pdf_export is off", async () => {
    const pub = await publish(
      envFlagOff(),
      owner,
      {
        title: "Flag Off Report",
        format: "html",
        content:
          "<!doctype html><html><head><title>Off</title></head><body><h1>Hi</h1></body></html>",
      },
      null,
    );
    const prefix = await signContentPrefix(envFlagOff(), pub.id, 1);
    const r = await contentApp.fetch(
      new Request(`http://content.localhost${prefix}__view`, {
        headers: { "Sec-Fetch-Dest": "iframe" },
      }),
      envFlagOff(),
    );
    expect(r.status).toBe(200);
    const html = await r.text();
    expect(html).not.toContain("data-oa-print");
  });

  it("does not inject print CSS into raw file downloads (?dl=1) even when flag is on", async () => {
    const pub = await publish(
      env as Env,
      owner,
      {
        title: "Downloadable",
        format: "html",
        content: "<html><head></head><body>raw</body></html>",
      },
      null,
    );
    const { path } = await signDownload(env as Env, pub.id, 1, "index.html");
    const r = await contentApp.fetch(
      new Request(`http://content.localhost${path}`, {
        headers: { "Sec-Fetch-Dest": "document" },
      }),
      envFlagOn(),
    );
    expect(r.status).toBe(200);
    const body = await r.text();
    expect(body).not.toContain("data-oa-print");
    expect(body).toBe("<html><head></head><body>raw</body></html>");
  });
});

describe("PDF export capability token signing & verification (#3996)", () => {
  it("binds strictly to (id, version, format, landscape, exp, viewer) and rejects tampering/expiry", async () => {
    const id = newId();
    const now = Date.UTC(2026, 11, 6, 12, 0, 0);
    const { token, exp } = await signPdfExportToken(env as Env, {
      id,
      version: 2,
      format: "A4",
      landscape: true,
      viewer: { uid: owner.id, epoch: 0 },
      now,
    });
    expect(exp).toBe(Math.floor(now / 1000) + PDF_EXPORT_TTL_SEC);

    // Valid
    const ok = await verifyPdfExportToken(env as Env, token, {
      id,
      version: 2,
      format: "A4",
      landscape: true,
      now: now + 60_000,
    });
    expect(ok).toEqual({ exp, viewer: { uid: owner.id, epoch: 0 } });

    // Tampered artifact id
    expect(
      await verifyPdfExportToken(env as Env, token, {
        id: newId(),
        version: 2,
        format: "A4",
        landscape: true,
        now,
      }),
    ).toBeNull();

    // Tampered version
    expect(
      await verifyPdfExportToken(env as Env, token, {
        id,
        version: 1,
        format: "A4",
        landscape: true,
        now,
      }),
    ).toBeNull();

    // Tampered format
    expect(
      await verifyPdfExportToken(env as Env, token, {
        id,
        version: 2,
        format: "Letter",
        landscape: true,
        now,
      }),
    ).toBeNull();

    // Tampered landscape
    expect(
      await verifyPdfExportToken(env as Env, token, {
        id,
        version: 2,
        format: "A4",
        landscape: false,
        now,
      }),
    ).toBeNull();

    // Expired (past 2 hours)
    expect(
      await verifyPdfExportToken(env as Env, token, {
        id,
        version: 2,
        format: "A4",
        landscape: true,
        now: now + (PDF_EXPORT_TTL_SEC + 1) * 1000,
      }),
    ).toBeNull();

    // Domain separation: a /c/ content token cannot verify as a PDF export token
    const content = await signContent(env as Env, id, 2, now);
    const contentTok = content.prefix.split("/")[2] ?? "";
    expect(
      await verifyPdfExportToken(env as Env, contentTok, {
        id,
        version: 2,
        format: "A4",
        landscape: true,
        now,
      }),
    ).toBeNull();
  });
});

describe("PDF export REST + MCP + Quonfig flag + authz (#3996)", () => {
  it.each(["sample", "blank"] as const)(
    "keeps native %s Design outside the ordinary PDF entry renderer",
    async (template) => {
      const flags = "artifacts.pdf_export=true,design.enabled=true";
      const created = await api(
        app,
        DESIGN_CREATE_PATH,
        ownerCookie,
        {
          method: "POST",
          body: {
            requestId: crypto.randomUUID(),
            title: "Native PDF boundary",
            template,
          },
        },
        envFlagOn({ FLAG_OVERRIDES: flags }),
      );
      expect(created.status).toBe(201);
      const native = DesignCommitSchema.parse(await created.json());
      const fake = makeFakeBrowser();
      const onEnv = envFlagOn({ FLAG_OVERRIDES: flags, BROWSER: fake.binding });
      const mint = await api(
        app,
        R.artifactPdf(native.id),
        ownerCookie,
        { method: "POST", body: {} },
        onEnv,
      );
      expect(mint.status).toBe(400);
      expect(await mint.json()).toMatchObject({
        error: { code: "bad_request" },
      });
      const mcp = await callMcpTool(onEnv, owner, "download_pdf", {
        id: native.id,
      });
      expect(mcp.isError).toBe(true);
      expect(mcp.content[0]?.text).toContain("Design");
      const current = await getUserWithEpoch(onEnv, owner.id);
      if (!current) throw new Error("expected current PDF viewer");
      const signed = await signPdfExportToken(onEnv, {
        id: native.id,
        version: native.version,
        format: "Letter",
        landscape: false,
        viewer: { uid: owner.id, epoch: current.sessionEpoch },
      });
      const query = new URLSearchParams({
        token: signed.token,
        v: String(native.version),
        format: "Letter",
        landscape: "0",
      });
      const download = await api(
        app,
        `${R.artifactPdfDownload(native.id)}?${query}`,
        null,
        {},
        onEnv,
      );
      expect(download.status).toBe(404);
      expect(fake.calls).toHaveLength(0);
    },
  );

  it("fails closed when artifacts.pdf_export is false (404 on REST, clean error on MCP)", async () => {
    const pub = await publish(
      env as Env,
      owner,
      {
        title: "Private Doc",
        format: "html",
        content: "<h1>Secret</h1>",
        visibility: "private",
      },
      null,
    );
    const offEnv = envFlagOff();

    const r = await api(
      app,
      R.artifactPdf(pub.id),
      ownerCookie,
      { method: "POST", body: {} },
      offEnv,
    );
    expect(r.status).toBe(404);

    const mcpRes = await callMcpTool(offEnv, owner, "download_pdf", {
      id: pub.id,
    });
    expect(mcpRes.isError).toBe(true);
    expect(mcpRes.content[0]?.text).toContain("not enabled");
  });

  it("denies non-members and anonymous callers on private artifacts", async () => {
    const pub = await publish(
      env as Env,
      owner,
      {
        title: "Owner Private",
        format: "html",
        content: "<h1>Private</h1>",
        visibility: "private",
      },
      null,
    );
    const onEnv = envFlagOn();

    // Non-member REST
    const rOther = await api(
      app,
      R.artifactPdf(pub.id),
      otherCookie,
      { method: "POST", body: {} },
      onEnv,
    );
    expect([403, 404]).toContain(rOther.status);

    // Anonymous REST
    const rAnon = await api(
      app,
      R.artifactPdf(pub.id),
      null,
      { method: "POST", body: {} },
      onEnv,
    );
    expect([401, 403, 404]).toContain(rAnon.status);

    // Non-member MCP
    const mcpOther = await callMcpTool(onEnv, other, "download_pdf", {
      id: pub.id,
    });
    expect(mcpOther.isError).toBe(true);
  });

  it("returns structured 503 not_configured when BROWSER binding is unset", async () => {
    const pub = await publish(
      env as Env,
      owner,
      {
        title: "No Browser",
        format: "html",
        content: "<h1>Hello</h1>",
        visibility: "private",
      },
      null,
    );
    const onEnv = envFlagOn({ BROWSER: undefined });

    const mint = await api(
      app,
      R.artifactPdf(pub.id),
      ownerCookie,
      { method: "POST", body: { format: "A4", landscape: true } },
      onEnv,
    );
    expect(mint.status).toBe(200);
    const data = (await mint.json()) as {
      url: string;
      expiresAt: string;
      artifactId: string;
      version: number;
      format: string;
      landscape: boolean;
    };
    expect(data.artifactId).toBe(pub.id);
    expect(data.version).toBe(1);
    expect(data.format).toBe("A4");
    expect(data.landscape).toBe(true);

    // Download URL works without cookies and returns clean 503 not_configured
    const dlPath = new URL(data.url).pathname + new URL(data.url).search;
    const dl = await api(app, dlPath, null, {}, onEnv);
    expect(dl.status).toBe(503);
    const err = (await dl.json()) as {
      error: { code: string; message: string };
    };
    expect(err.error.code).toBe("not_configured");
  });

  it("renders PDF via BROWSER binding with exact paper size, works cookie-free for private artifacts, and rejects tampering/deletion", async () => {
    const pub = await publish(
      env as Env,
      owner,
      {
        title: "Quarterly Report",
        format: "html",
        content: "<h1>Q4</h1>",
        visibility: "private",
      },
      null,
    );
    const fake = makeFakeBrowser();
    const onEnv = envFlagOn({ BROWSER: fake.binding });

    // Mint via MCP download_pdf tool
    const mcpRes = await callMcpTool(onEnv, owner, "download_pdf", {
      id: pub.id,
      format: "A4",
      landscape: true,
    });
    expect(mcpRes.isError).toBeFalsy();
    const structured = mcpRes.structuredContent as {
      url: string;
      expiresAt: string;
      artifactId: string;
      version: number;
      format: string;
      landscape: boolean;
    };
    expect(structured.artifactId).toBe(pub.id);
    expect(structured.version).toBe(1);
    expect(structured.format).toBe("A4");
    expect(structured.landscape).toBe(true);

    // Download cookie-free (no session cookie needed)
    const dlUrl = new URL(structured.url);
    const dl = await api(app, dlUrl.pathname + dlUrl.search, null, {}, onEnv);
    expect(dl.status).toBe(200);
    expect(dl.headers.get("content-type")).toBe("application/pdf");
    expect(dl.headers.get("content-disposition")).toContain(
      "Quarterly Report.pdf",
    );
    expect(dl.headers.get("cache-control")).toBe("private, no-store");
    expect(dl.headers.get("x-content-type-options")).toBe("nosniff");
    const bytes = new Uint8Array(await dl.arrayBuffer());
    expect(new TextDecoder().decode(bytes.subarray(0, 5))).toBe("%PDF-");

    // Verify CDP Page.printToPDF params
    const printCall = fake.calls.find((c) => c.method === "Page.printToPDF");
    expect(printCall?.params).toMatchObject({
      landscape: true,
      printBackground: true,
      preferCSSPageSize: true,
      paperWidth: PDF_PAPER_INCHES.A4.paperWidth,
      paperHeight: PDF_PAPER_INCHES.A4.paperHeight,
    });
    // Verify capture header was injected only on content-origin document
    expect(fake.continued.length).toBeGreaterThanOrEqual(1);
    const headers = fake.continued[0]?.params.headers as {
      name: string;
      value: string;
    }[];
    expect(headers?.some((h) => h.name === CAPTURE_HEADER)).toBe(true);
    expect(fake.closed).toBe(1);

    // Tampering query params is rejected (404)
    const tampered = new URL(structured.url);
    tampered.searchParams.set("format", "Letter");
    const rTampered = await api(
      app,
      tampered.pathname + tampered.search,
      null,
      {},
      onEnv,
    );
    expect(rTampered.status).toBe(404);

    // Turning off flag invalidates download URL (404)
    const rFlagOff = await api(
      app,
      dlUrl.pathname + dlUrl.search,
      null,
      {},
      envFlagOff({ BROWSER: fake.binding }),
    );
    expect(rFlagOff.status).toBe(404);

    // Soft-deleting the artifact invalidates the capability link immediately
    await softDelete(env as Env, owner, pub.id);
    const rDeleted = await api(
      app,
      dlUrl.pathname + dlUrl.search,
      null,
      {},
      onEnv,
    );
    expect(rDeleted.status).toBe(404);
  });

  it("blocks SSRF / off-origin main-frame redirects during PDF rendering", async () => {
    const pub = await publish(
      env as Env,
      owner,
      {
        title: "Redirect Attack",
        format: "html",
        content:
          "<script>location='http://169.254.169.254/latest/meta-data/'</script>",
        visibility: "private",
      },
      null,
    );
    const fake = makeFakeBrowser({
      offOriginRedirect: "http://169.254.169.254/latest/meta-data/",
    });
    const onEnv = envFlagOn({ BROWSER: fake.binding });

    const mint = await api(
      app,
      R.artifactPdf(pub.id),
      ownerCookie,
      { method: "POST", body: {} },
      onEnv,
    );
    expect(mint.status).toBe(200);
    const { url } = (await mint.json()) as { url: string };
    const dlUrl = new URL(url);
    const dl = await api(app, dlUrl.pathname + dlUrl.search, null, {}, onEnv);
    // Must not return 200 or leak internal error
    expect(dl.status).toBe(503);
    expect(fake.failed.length).toBeGreaterThanOrEqual(1);
    expect(fake.failed[0]?.params).toMatchObject({
      errorReason: "BlockedByClient",
    });
    expect(fake.closed).toBe(1);
  });

  it("revokes anonymous public-artifact PDF link if artifact becomes private", async () => {
    const pub = await publish(
      env as Env,
      owner,
      {
        title: "Public Then Private",
        format: "html",
        content: "<h1>Public</h1>",
        visibility: "public",
      },
      null,
    );
    const fake = makeFakeBrowser();
    const onEnv = envFlagOn({ BROWSER: fake.binding });

    const mint = await api(
      app,
      R.artifactPdf(pub.id),
      null,
      { method: "POST", body: {} },
      onEnv,
    );
    expect(mint.status).toBe(200);
    const { url } = (await mint.json()) as { url: string };
    const dlUrl = new URL(url);

    // Works while public
    const r1 = await api(app, dlUrl.pathname + dlUrl.search, null, {}, onEnv);
    expect(r1.status).toBe(200);

    // Make private -> anonymous PDF link immediately fails with 404
    await patch(env as Env, owner, pub.id, { visibility: "private" });
    const r2 = await api(app, dlUrl.pathname + dlUrl.search, null, {}, onEnv);
    expect(r2.status).toBe(404);
  });

  it("blocks child-iframe/OOPIF and off-scope subresource SSRF while allowing in-scope assets and data:/blob:", async () => {
    const origin = "https://content.example.com";
    const scope = `${origin}/c/tok123/`;
    expect(isAllowedPdfFetchUrl(`${scope}__view`, scope)).toBe(true);
    expect(isAllowedPdfFetchUrl(`${scope}assets/app.js`, scope)).toBe(true);
    // Same-origin static renderer/runtime assets under /_oa/
    expect(isAllowedPdfFetchUrl(`${origin}/_oa/render.js`, scope)).toBe(true);
    expect(isAllowedPdfFetchUrl("data:image/png;base64,AA==", scope)).toBe(
      true,
    );
    expect(
      isAllowedPdfFetchUrl("blob:https://content.example.com/uuid", scope),
    ).toBe(true);
    expect(isAllowedPdfFetchUrl("file:///etc/passwd", scope)).toBe(false);
    expect(
      isAllowedPdfFetchUrl("http://169.254.169.254/latest/meta-data/", scope),
    ).toBe(false);
    expect(isAllowedPdfFetchUrl("http://127.0.0.1:8080/secret", scope)).toBe(
      false,
    );
    expect(isAllowedPdfFetchUrl("https://evil.example/leak", scope)).toBe(
      false,
    );
    expect(
      isAllowedPdfFetchUrl("https://evil.example/_oa/render.js", scope),
    ).toBe(false);
    // Same content origin, different artifact/prefix
    expect(isAllowedPdfFetchUrl(`${origin}/p/other/1/__view`, scope)).toBe(
      false,
    );
    // Path traversal out of scope or out of /_oa/
    expect(isAllowedPdfFetchUrl(`${scope}../other/__view`, scope)).toBe(false);
    expect(
      isAllowedPdfFetchUrl(`${origin}/_oa/../p/other/v1/__view`, scope),
    ).toBe(false);

    const pub = await publish(
      env as Env,
      owner,
      {
        title: "Subresource & OOPIF SSRF",
        format: "html",
        content: "<h1>Test</h1>",
        visibility: "private",
      },
      null,
    );
    const fake = makeFakeBrowser({
      subresources: [
        {
          requestId: "SUB_OK",
          resourceType: "Stylesheet",
          url: "__SCOPE__style.css",
        },
        {
          requestId: "SUB_OA_RENDER",
          resourceType: "Script",
          url: "__ORIGIN__/_oa/render.js",
        },
        {
          requestId: "SUB_OA_TRAVERSAL",
          resourceType: "Script",
          url: "__ORIGIN__/_oa/../p/other/v1/__view",
        },
        {
          requestId: "SUB_EVIL_OA",
          resourceType: "Script",
          url: "https://evil.example/_oa/render.js",
        },
        {
          requestId: "SUB_DATA",
          resourceType: "Image",
          url: "data:image/png;base64,iVBORw0KGgo=",
        },
        {
          requestId: "SUB_META",
          resourceType: "Fetch",
          url: "http://169.254.169.254/latest/meta-data/",
        },
        {
          requestId: "SUB_OTHER_ART",
          resourceType: "Image",
          url: "http://content.localhost/p/otherArtifact/1/secret.png",
        },
      ],
      childIframeRequests: [
        {
          requestId: "CHILD_EVIL",
          resourceType: "Document",
          url: "https://evil.example/ssrf",
        },
        {
          requestId: "CHILD_FILE",
          resourceType: "XHR",
          url: "file:///etc/passwd",
        },
      ],
    });
    const onEnv = envFlagOn({ BROWSER: fake.binding });

    const mint = await api(
      app,
      R.artifactPdf(pub.id),
      ownerCookie,
      { method: "POST", body: {} },
      onEnv,
    );
    expect(mint.status).toBe(200);
    const { url } = (await mint.json()) as { url: string };
    const dlUrl = new URL(url);
    const dl = await api(app, dlUrl.pathname + dlUrl.search, null, {}, onEnv);
    expect(dl.status).toBe(200);

    // Main session Fetch.enable must intercept ALL resource types (no resourceType filter)
    const mainFetchEnable = fake.calls.find(
      (c) => c.method === "Fetch.enable" && c.sessionId === "S1",
    );
    expect(mainFetchEnable?.params).toEqual({
      patterns: [{ urlPattern: "*" }],
    });

    // Child OOPIF session S2 must enable Fetch BEFORE Runtime.runIfWaitingForDebugger
    const childFetchIdx = fake.calls.findIndex(
      (c) => c.method === "Fetch.enable" && c.sessionId === "S2",
    );
    const childResumeIdx = fake.calls.findIndex(
      (c) =>
        c.method === "Runtime.runIfWaitingForDebugger" && c.sessionId === "S2",
    );
    expect(childFetchIdx).toBeGreaterThan(-1);
    expect(childResumeIdx).toBeGreaterThan(childFetchIdx);

    // All off-scope requests (main subresources + child OOPIF) must be aborted
    const failedIds = fake.failed.map((f) => f.params.requestId);
    expect(failedIds).toContain("SUB_META");
    expect(failedIds).toContain("SUB_OTHER_ART");
    expect(failedIds).toContain("SUB_OA_TRAVERSAL");
    expect(failedIds).toContain("SUB_EVIL_OA");
    expect(failedIds).toContain("CHILD_EVIL");
    expect(failedIds).toContain("CHILD_FILE");
    for (const f of fake.failed) {
      expect(f.params.errorReason).toBe("BlockedByClient");
    }

    // In-scope subresource, /_oa/ static asset, and data: URI continued WITHOUT X-OA-Capture header
    const subOk = fake.continued.find((c) => c.params.requestId === "SUB_OK");
    expect(subOk).toBeDefined();
    expect(subOk?.params.headers).toBeUndefined();
    const subOaRender = fake.continued.find(
      (c) => c.params.requestId === "SUB_OA_RENDER",
    );
    expect(subOaRender).toBeDefined();
    expect(subOaRender?.params.headers).toBeUndefined();
    const subData = fake.continued.find(
      (c) => c.params.requestId === "SUB_DATA",
    );
    expect(subData).toBeDefined();
    expect(subData?.params.headers).toBeUndefined();
  });

  it("refuses /pdf/download immediately after viewer share revocation or post-mint sealing", async () => {
    const pub = await publish(
      env as Env,
      owner,
      {
        title: "Revocable Share",
        format: "html",
        content: "<h1>Shared</h1>",
        visibility: "private",
      },
      null,
    );
    await putShare(env as Env, owner, pub.id, {
      email: other.email,
      role: "viewer",
    });

    const fake = makeFakeBrowser();
    const onEnv = envFlagOn({ BROWSER: fake.binding });

    // Shared viewer mints a 2-hour capability link
    const mint = await api(
      app,
      R.artifactPdf(pub.id),
      otherCookie,
      { method: "POST", body: {} },
      onEnv,
    );
    expect(mint.status).toBe(200);
    const { url } = (await mint.json()) as { url: string };
    const dlUrl = new URL(url);

    // Works while share is active
    const ok = await api(app, dlUrl.pathname + dlUrl.search, null, {}, onEnv);
    expect(ok.status).toBe(200);

    // Revoke share -> 2-hour capability link is immediately refused (404)
    await deleteShare(env as Env, owner, pub.id, other.email);
    const revoked = await api(
      app,
      dlUrl.pathname + dlUrl.search,
      null,
      {},
      onEnv,
    );
    expect(revoked.status).toBe(404);

    // Re-share and then move into a sealed folder -> immediately refused (404)
    await putShare(env as Env, owner, pub.id, {
      email: other.email,
      role: "viewer",
    });
    const mint2 = await api(
      app,
      R.artifactPdf(pub.id),
      otherCookie,
      { method: "POST", body: {} },
      onEnv,
    );
    expect(mint2.status).toBe(200);
    const { url: url2 } = (await mint2.json()) as { url: string };
    const dlUrl2 = new URL(url2);

    const sealed = await createSealedFolder(
      env as Env,
      owner.id,
      null,
      "Memory",
    );
    await (env as Env).DB.prepare(
      "update artifacts set folder_id = ?1 where id = ?2",
    )
      .bind(sealed.id, pub.id)
      .run();

    const afterSeal = await api(
      app,
      dlUrl2.pathname + dlUrl2.search,
      null,
      {},
      onEnv,
    );
    expect(afterSeal.status).toBe(404);
  });

  it("enforces RL_ANON rate limiting and Referrer-Policy: no-referrer on /pdf/download", async () => {
    const pub = await publish(
      env as Env,
      owner,
      {
        title: "Rate Limited",
        format: "html",
        content: "<h1>RL</h1>",
        visibility: "private",
      },
      null,
    );
    const fake = makeFakeBrowser();
    const allowEnv = envFlagOn({
      BROWSER: fake.binding,
      RL_ANON: { limit: async () => ({ success: true }) } as never,
    });

    const mint = await api(
      app,
      R.artifactPdf(pub.id),
      ownerCookie,
      { method: "POST", body: {} },
      allowEnv,
    );
    expect(mint.status).toBe(200);
    const { url } = (await mint.json()) as { url: string };
    const dlUrl = new URL(url);

    // Allowed download sets Referrer-Policy: no-referrer
    const ok = await api(
      app,
      dlUrl.pathname + dlUrl.search,
      null,
      {},
      allowEnv,
    );
    expect(ok.status).toBe(200);
    expect(ok.headers.get("referrer-policy")).toBe("no-referrer");

    // Exhausted RL_ANON returns 429 rate_limited without launching Browser Rendering
    const callsBefore = fake.calls.length;
    const denyEnv = envFlagOn({
      BROWSER: fake.binding,
      RL_ANON: { limit: async () => ({ success: false }) } as never,
    });
    const limited = await api(
      app,
      dlUrl.pathname + dlUrl.search,
      null,
      {},
      denyEnv,
    );
    expect(limited.status).toBe(429);
    expect(limited.headers.get("referrer-policy")).toBe("no-referrer");
    expect(fake.calls.length).toBe(callsBefore);
  });

  it("sanitizes control chars and dot-only filenames in Content-Disposition", async () => {
    expect(pdfFilename("Q4\r\n\x00\x1f\x7f Report")).toBe("Q4 Report.pdf");
    expect(pdfFilename("")).toBe("artifact.pdf");
    expect(pdfFilename("   ")).toBe("artifact.pdf");
    expect(pdfFilename("\r\n\x00\x7f")).toBe("artifact.pdf");
    expect(pdfFilename(".")).toBe("artifact.pdf");
    expect(pdfFilename("..")).toBe("artifact.pdf");
    expect(pdfFilename("...")).toBe("artifact.pdf");
    expect(pdfFilename(".pdf")).toBe("artifact.pdf");
    expect(pdfFilename("..pdf")).toBe("artifact.pdf");
    expect(pdfFilename("Board Deck.pdf")).toBe("Board Deck.pdf");

    const pub = await publish(
      env as Env,
      owner,
      {
        title: "..",
        format: "html",
        content: "<h1>Dots</h1>",
        visibility: "private",
      },
      null,
    );
    const fake = makeFakeBrowser();
    const onEnv = envFlagOn({ BROWSER: fake.binding });

    const mint = await api(
      app,
      R.artifactPdf(pub.id),
      ownerCookie,
      { method: "POST", body: {} },
      onEnv,
    );
    expect(mint.status).toBe(200);
    const { url } = (await mint.json()) as { url: string };
    const dlUrl = new URL(url);
    const dl = await api(app, dlUrl.pathname + dlUrl.search, null, {}, onEnv);
    expect(dl.status).toBe(200);
    expect(dl.headers.get("content-disposition")).toBe(
      `attachment; filename="artifact.pdf"; filename*=UTF-8''artifact.pdf`,
    );
  });

  it("returns original PDF bytes directly from R2 for format='pdf' artifacts without Browser Rendering", async () => {
    const rawPdf = new TextEncoder().encode(
      "%PDF-1.7\n%original-r2-bytes-marker\n1 0 obj\n<<>>\nendobj\n%%EOF\n",
    );
    const rawPdfB64 = btoa(String.fromCharCode(...rawPdf));
    const pub = await publish(
      env as Env,
      owner,
      {
        title: "Native PDF",
        format: "pdf",
        files: { "document.pdf": { base64: rawPdfB64 } },
        entry: "document.pdf",
        visibility: "private",
      },
      null,
    );

    // BROWSER is intentionally undefined: native PDF must bypass Browser Rendering
    const onEnv = envFlagOn({ BROWSER: undefined });
    const mint = await api(
      app,
      R.artifactPdf(pub.id),
      ownerCookie,
      { method: "POST", body: {} },
      onEnv,
    );
    expect(mint.status).toBe(200);
    const { url } = (await mint.json()) as { url: string };
    const dlUrl = new URL(url);
    const dl = await api(app, dlUrl.pathname + dlUrl.search, null, {}, onEnv);
    expect(dl.status).toBe(200);
    expect(dl.headers.get("content-type")).toBe("application/pdf");
    const got = new Uint8Array(await dl.arrayBuffer());
    expect(new TextDecoder().decode(got)).toBe(
      new TextDecoder().decode(rawPdf),
    );
  });
});

beforeEach(async () => {
  await env.DB.prepare(
    "delete from counters where key like 'browser_%' or key like 'signing_%'",
  ).run();
});

it("limits concurrent tenant exports and isolates signing from the short and daily stops", async () => {
  const e = envFlagOn({});
  const now = Date.UTC(2026, 1, 1);
  const attempts = await Promise.all(
    Array.from({ length: 8 }, () => reservePdfLaunch(e, "browser", now)),
  );
  expect(attempts.filter(Boolean)).toHaveLength(4);
  await recordBrowserLimit(e, "browser", now + 30_000, { status: 429 });
  expect(await reservePdfLaunch(e, "browser", now + 60_000)).toBe(false);
  expect(await reservePdfLaunch(e, "signing", now + 60_000)).toBe(true);
  expect(await reservePdfLaunch(e, "browser", now + 90_000)).toBe(true);
  await recordBrowserLimit(
    e,
    "browser",
    now + 90_000,
    new Error("daily quota exceeded"),
  );
  expect(await reservePdfLaunch(e, "browser", now + 180_000)).toBe(false);
  expect(await reservePdfLaunch(e, "signing", now + 180_000)).toBe(true);
  expect(await reservePdfLaunch(e, "browser", now + 86_400_000)).toBe(true);
});

it("delivers the immutable signed document and sealed certificate PDFs, retrying a failed completion without signing twice", async () => {
  await env.DB.prepare(
    "insert or replace into counters(key,n,day) values('browser_stop',1,?)",
  )
    .bind(new Date().toISOString().slice(0, 10))
    .run();
  const page = await PDFDocument.create();
  page.addPage();
  const fake = makeFakeBrowser({ pdfData: await page.saveAsBase64() });
  const sent: EmailMessageBuilder[] = [];
  let refuse = false;
  const targetEnv: Env = {
    ...(env as Env),
    ENVIRONMENT: "dev",
    FLAG_OVERRIDES: "artifacts.esigning=true",
    BROWSER: fake.binding,
    PLAN: "paid",
    EMAIL_FROM: "sender@example.com",
    EMAIL: {
      send: async (message) => {
        if (refuse) throw new Error("transport unavailable");
        sent.push(message as EmailMessageBuilder);
        return { messageId: newId() };
      },
    },
  };
  const pub = await publish(
    targetEnv,
    owner,
    { title: "An agreement", format: "html", content: "<h1>Signed terms</h1>" },
    null,
  );
  const request = await createSignatureRequest(targetEnv, owner, pub.id, {
    parties: [{ name: "A Signer", email: owner.email, role: "signer" }],
  });
  expect((await dispatchInvites(targetEnv, request, owner)).sent).toBe(1);
  sent.length = 0;
  refuse = true;
  const sign = () =>
    signSignatureRequest(
      targetEnv,
      owner,
      "google",
      pub.id,
      request.id,
      { consentAccepted: true, typedLegalName: "A <Signer>" },
      {},
    );
  await expect(sign()).rejects.toThrow("signature request is complete");
  refuse = false;
  const setCount = (key: string, count: number) =>
    targetEnv.DB.prepare(
      "INSERT OR REPLACE INTO counters (key, n, day) VALUES (?, ?, ?)",
    )
      .bind(key, count, new Date().toISOString().slice(0, 10))
      .run();
  const caps = [
    ["email:*", MAX_EMAILS_PER_DAY],
    [`email:${owner.id}`, MAX_EMAILS_PER_USER_PER_DAY],
    [
      `email:to:${await sha256Hex(owner.email.toLowerCase())}`,
      MAX_EMAILS_PER_RECIPIENT_PER_DAY,
    ],
  ] as const;
  const renders = fake.calls.length;
  for (const [key, cap] of caps) {
    await setCount(key, cap);
    await expect(sign()).rejects.toThrow("signature request is complete");
    expect(sent).toHaveLength(0);
    expect(fake.calls).toHaveLength(renders);
    await setCount(key, 1);
  }
  expect((await sign()).completed).toBe(true);
  expect((await sign()).completed).toBe(true);
  expect(sent).toHaveLength(1);
  expect(sent[0]?.to).toBe(owner.email);
  const attachments = sent[0]?.attachments ?? [];
  expect(attachments.map((a) => a.filename)).toEqual([
    "An agreement - signed.pdf",
    "certificate-of-completion.pdf",
  ]);
  const pages = await Promise.all(
    attachments.map(async (a) =>
      (await PDFDocument.load(a.content as Uint8Array)).getPageCount(),
    ),
  );
  expect(pages).toEqual([2, 1]);
  const certNav = fake.calls.find(
    (c) =>
      c.method === "Page.navigate" && String(c.params.url).startsWith("data:"),
  );
  expect(decodeURIComponent(String(certNav?.params.url))).toContain(
    "A &lt;Signer&gt;",
  );
  expect(decodeURIComponent(String(certNav?.params.url))).toContain(
    request.contentHash,
  );
});

it.each([
  "encrypted",
  "oversized original",
  "oversized total",
  "oversized payload",
] as const)(
  "delivers completed mail for an %s PDF or certificate",
  async (scenario) => {
    const encrypted = encryptedBlank.replace(/\s/g, "");
    const on = {
      ...(env as Env),
      ENVIRONMENT: "dev" as const,
      FLAG_OVERRIDES: "artifacts.esigning=true",
    };
    const account = await login(`pdf-completion-${newId()}@example.com`);
    const signer = await getUser(on, account.userId);
    if (!signer) throw new Error("Missing test signer");
    const pub = await publish(
      on,
      signer,
      {
        title: "Protected agreement",
        format: "pdf",
        files: { "agreement.pdf": { base64: encrypted } },
        entry: "agreement.pdf",
      },
      null,
    );
    const pending = await createSignatureRequest(on, signer, pub.id, {
      parties: [{ name: "Signer", email: signer.email, role: "signer" }],
    });
    const { request } = await signSignatureRequest(
      on,
      signer,
      "google",
      pub.id,
      pending.id,
      { consentAccepted: true, typedLegalName: "Signer" },
      {},
    );
    const certificate = await getSignatureCertificate(
      on,
      callerOf(signer),
      pub.id,
      request.id,
    );
    const pdf = await PDFDocument.create();
    pdf.addPage();
    const fake = makeFakeBrowser({ pdfData: await pdf.saveAsBase64() });
    const message = vi.fn(async (_m: EmailMessageBuilder) => ({
      messageId: newId(),
    }));
    const read = vi.fn(
      async () => new ArrayBuffer(COMPLETION_ATTACHMENT_BYTES),
    );
    const size =
      scenario === "oversized original"
        ? COMPLETION_ATTACHMENT_BYTES + 1
        : COMPLETION_ATTACHMENT_BYTES;
    const FILES =
      scenario === "oversized original" || scenario === "oversized total"
        ? ({
            get: async () => ({
              size,
              body: new ReadableStream(),
              arrayBuffer: read,
            }),
          } as unknown as R2Bucket)
        : on.FILES;
    const deliveryEnv: Env = {
      ...on,
      FILES,
      BROWSER: fake.binding,
      EMAIL_FROM: "sender@example.com",
      EMAIL: { send: message } as unknown as SendEmail,
    };
    if (scenario === "encrypted")
      certificate.canonicalPayload = "<".repeat(100_000);
    if (scenario === "oversized payload")
      certificate.canonicalPayload = "x".repeat(300 * 1024);
    expect(
      (await dispatchCompletion(deliveryEnv, signer, request, certificate))
        .sent,
    ).toBe(1);
    const mail = message.mock.calls[0]?.[0];
    expect(mail?.text).toContain(`/a/${pub.id}/v/1`);
    expect(mail?.html).toContain(`/signatures/${request.id}/certificate`);
    if (scenario === "encrypted") {
      const navigation = fake.calls.find((c) => c.method === "Page.navigate");
      const html = decodeURIComponent(String(navigation?.params.url));
      expect(html).toContain(`/signatures/${request.id}/certificate`);
      expect(html.length).toBeLessThan(8192);
      const attachments = mail?.attachments ?? [];
      expect(attachments).toHaveLength(2);
      expect(attachments[0]?.content).toEqual(
        Uint8Array.from(atob(encrypted), (c) => c.charCodeAt(0)),
      );
      expect(
        (
          await PDFDocument.load(attachments[1]?.content as Uint8Array)
        ).getPageCount(),
      ).toBe(1);
    } else {
      expect(mail?.attachments ?? []).toHaveLength(0);
      if (scenario !== "oversized total") {
        expect(read).not.toHaveBeenCalled();
        expect(fake.calls).toHaveLength(0);
      }
    }
  },
);

it("keeps certificate cooldown independent of export stops", async () => {
  await env.DB.prepare(
    "insert or replace into counters(key,n,day) values('browser_stop',1,?)",
  )
    .bind(new Date().toISOString().slice(0, 10))
    .run();
  const limited = makeFakeBrowser({ launchStatus: 429 });
  await expect(
    printCertificateHtml(
      envFlagOn({ BROWSER: limited.binding }),
      "<p>certificate</p>",
    ),
  ).rejects.toMatchObject({ code: "rate_limited" });
  expect(
    await env.DB.prepare(
      "select n from counters where key='signing_cooldown'",
    ).first(),
  ).toBeTruthy();
  const fetch = vi.fn();
  await expect(
    printCertificateHtml(
      envFlagOn({ BROWSER: { fetch } as unknown as Fetcher }),
      "<p>retry</p>",
    ),
  ).rejects.toThrow("rate limited");
  expect(fetch).not.toHaveBeenCalled();
});

describe("Assistant private PDF delivery (#5429)", () => {
  const flags =
    "artifacts.pdf_export=true,agents.hosted_ai=true,ai.tool_search=true,ai.workspace_reads=true";
  it("isolates PDF selections, limits outstanding links and removes them on erasure", async () => {
    const actor = await login(
      `pdf-receipts-${newId().toLowerCase()}@example.com`,
    );
    const service = assistant(env, actor.userId);
    const selection = {
      artifactId: newId(),
      version: 1,
      epoch: 0,
      format: "A4" as const,
      landscape: false,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    };
    expect(await service.rememberPdf(other.id, selection)).toBeNull();
    expect(
      await service.rememberPdf(actor.userId, {
        ...selection,
        expiresAt: new Date(0).toISOString(),
      }),
    ).toBeNull();
    const id = await service.rememberPdf(actor.userId, selection);
    if (!id) throw new Error("Missing PDF receipt");
    expect(await service.lookupPdf(actor.userId, id)).toEqual(selection);
    expect(await service.lookupPdf(owner.id, id)).toBeNull();
    for (let i = 1; i < 32; i++)
      expect(await service.rememberPdf(actor.userId, selection)).toBeTruthy();
    expect(await service.rememberPdf(actor.userId, selection)).toBeNull();
    expect(await service.lookupPdf(actor.userId, id)).toEqual(selection);
    await service.eraseConnectors();
    expect(await service.lookupPdf(actor.userId, id)).toBeNull();
    expect(await service.rememberPdf(actor.userId, selection)).toBeNull();
  });
  it.each([false, true])(
    "delivers a session-only attachment without returning a capability (hosted=%s)",
    async (hosted) => {
      const pub = await publish(
        env as Env,
        owner,
        {
          title: "Member export",
          format: "html",
          content: "<p>Ready</p>",
          visibility: "private",
        },
        null,
      );
      await putShare(env as Env, owner, pub.id, {
        email: other.email,
        role: "viewer",
      });
      const fake = makeFakeBrowser();
      const local = envFlagOn({
        FLAG_OVERRIDES: flags,
        HOSTED: hosted ? "1" : undefined,
        PLAN: "paid",
        BROWSER: fake.binding,
      });
      const ctx = {
        env: local,
        user: other,
        caller: mintRequestCaller(callerOf(other)),
        agent: hostedAiAgentAttr(),
        images: new TurnImages(HOSTED_AI_DEFAULT_MODEL),
        effects: {
          postedComments: [],
          published: [],
          editedDocs: [],
          savedMemories: 0,
        },
      };
      const args = { id: pub.id, format: "A4", landscape: true };
      const catalog = async (e: Env) =>
        turnCatalog({ ...ctx, env: e }, await runtimeFlags(e, other), []);
      expect((await catalog(local)).allowed.has("download_pdf")).toBe(true);
      expect((await catalog(local)).inline.has("download_pdf")).toBe(false);
      const result = await executeMcpRead(ctx, "download_pdf", args);
      expect(result.ok).toBe(true);
      const raw = String(result.output.content);
      expect(raw).not.toMatch(/token=|pdf\\?\/download/);
      const data = JSON.parse(raw.split("\n")[1] ?? "{}");
      expect(data).toMatchObject({
        artifactId: pub.id,
        format: "A4",
        landscape: true,
        version: 1,
      });
      const url = new URL(data.url);
      expect(url.search).toBe("");
      expect(url.pathname).toMatch(/^\/api\/v1\/ai\/pdf\/[a-zA-Z0-9]{16}$/);
      const read = (cookie: string | null, e = local) =>
        api(app, url.pathname, cookie, {}, e);
      const service = assistant(local, other.id);
      const stored = await service.lookupPdf(
        other.id,
        url.pathname.split("/").at(-1) ?? "",
      );
      expect(stored).not.toHaveProperty("url");
      if (!stored) throw new Error("Missing PDF selection");
      const stale = await service.rememberPdf(other.id, {
        ...stored,
        epoch: stored.epoch + 1,
      });
      if (!stale) throw new Error("Missing stale selection");
      expect(
        (await api(app, R.aiPdf(stale), otherCookie, {}, local)).status,
      ).toBe(404);
      expect((await read(null)).status).toBe(401);
      expect((await read(ownerCookie)).status).toBe(404);
      for (const key of [
        "ai.workspace_reads",
        "agents.hosted_ai",
        "ai.tool_search",
        "artifacts.pdf_export",
      ]) {
        const disabled = {
          ...local,
          FLAG_OVERRIDES: flags.replace(`${key}=true`, `${key}=false`),
        };
        expect((await catalog(disabled)).allowed.has("download_pdf"), key).toBe(
          false,
        );
        expect((await read(otherCookie, disabled)).status, key).toBe(404);
        expect(
          (
            await executeMcpRead(
              { ...ctx, env: disabled },
              "download_pdf",
              args,
            )
          ).ok,
          key,
        ).toBe(false);
      }
      for (const headers of [
        { authorization: "Basic test" },
        { "x-oa-embed": "1" },
      ] as Record<string, string>[]) {
        const blocked = await api(
          app,
          url.pathname,
          otherCookie,
          { headers },
          local,
        );
        expect(blocked.status).toBe(403);
      }
      const dev = await signSession(local, other.id, Date.now(), {
        provider: "dev",
        epoch: stored.epoch,
      });
      expect((await read(`${sessionCookieName(local)}=${dev}`)).status).toBe(
        403,
      );
      const ok = await read(otherCookie);
      expect(ok.status).toBe(200);
      expect(ok.headers.get("cache-control")).toBe("private, no-store");
      expect(ok.headers.get("content-disposition")).toContain("attachment");
      expect(new Uint8Array(await ok.arrayBuffer())).toEqual(FAKE_PDF);
      const second = await signSession(local, other.id, Date.now(), {
        provider: "access",
        epoch: stored.epoch,
      });
      const loggedOut = `${sessionCookieName(local)}=${second}`;
      const logoutDuringRender = makeFakeBrowser({
        async onLaunch() {
          const logout = await api(
            app,
            AUTH.logout,
            loggedOut,
            { method: "POST" },
            local,
          );
          expect(logout.status).toBe(204);
        },
      });
      const stopped = await read(loggedOut, {
        ...local,
        BROWSER: logoutDuringRender.binding,
      });
      expect(stopped.status).toBe(404);
      expect(stopped.headers.has("content-disposition")).toBe(false);
      const revokedDuringRender = makeFakeBrowser({
        async onLaunch() {
          await deleteShare(env as Env, owner, pub.id, other.email);
        },
      });
      const revoked = await read(otherCookie, {
        ...local,
        BROWSER: revokedDuringRender.binding,
      });
      expect(revoked.status).toBe(404);
      expect(revoked.headers.has("content-disposition")).toBe(false);
      const limit = vi.fn(async () => ({ success: false }));
      expect(
        (await read(otherCookie, { ...local, RL_ANON: { limit } })).status,
      ).toBe(404);
      expect(limit).not.toHaveBeenCalled();
      expect((await executeMcpRead(ctx, "download_pdf", args)).ok).toBe(false);
    },
  );
});
