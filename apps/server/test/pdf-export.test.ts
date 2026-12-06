import { env } from "cloudflare:workers";
import { type Member, newId, R } from "@oa/shared";
import { beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { contentApp } from "../src/content/app.js";
import { PRINT_STYLE_TAG } from "../src/content/inject.js";
import {
  CAPTURE_HEADER,
  signContent,
  signContentPrefix,
  signDownload,
} from "../src/content/signing.js";
import type { Env } from "../src/env.js";
import { createServer } from "../src/mcp/server.js";
import { patch, publish, softDelete } from "../src/services/artifacts.js";
import {
  PDF_EXPORT_TTL_SEC,
  PDF_PAPER_INCHES,
  signPdfExportToken,
  verifyPdfExportToken,
} from "../src/services/pdf-export.js";
import { getUser } from "../src/services/users.js";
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
  /** Override URL reported by Page.getFrameTree or trigger off-origin nav. */
  offOriginRedirect?: string;
  /** Fail launch with status. */
  launchStatus?: number;
};

function makeFakeBrowser(opts: FakeBrowserOpts = {}) {
  const calls: {
    method: string;
    params: Record<string, unknown>;
    sessionId?: string;
  }[] = [];
  const continued: Record<string, unknown>[] = [];
  const failed: Record<string, unknown>[] = [];
  let closed = 0;

  const binding = {
    async fetch(input: RequestInfo | URL, init?: RequestInit) {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/v1/devtools/browser") && init?.method === "POST") {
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
              emit("Page.loadEventFired", {}, "S1");
              break;
            }
            case "Fetch.continueRequest":
              continued.push(m.params ?? {});
              reply({});
              break;
            case "Fetch.failRequest":
              failed.push(m.params ?? {});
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
              reply({ data: FAKE_PDF_B64 });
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
  it("injects clean print CSS into served HTML artifacts with zero author config", async () => {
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
      env as Env,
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

  it("does not inject print CSS into raw file downloads (?dl=1)", async () => {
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
      env as Env,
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
    const headers = fake.continued[0]?.headers as {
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
    expect(fake.failed[0]).toMatchObject({ errorReason: "BlockedByClient" });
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
});
