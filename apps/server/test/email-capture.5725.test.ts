import { env } from "cloudflare:workers";
import {
  CAPTURE_EMAIL_LIMITS,
  EmailCaptureConfigSchema,
  newId,
  R,
} from "@oa/shared";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { verifyInboundSender } from "../src/email/inbound-auth.js";
import { parseMimeEmail } from "../src/email/mime.js";
import type { Env } from "../src/env.js";
import { resetFlagsMemoryCache } from "../src/flags/index.js";
import {
  captureEmailDomain,
  handleInboundCaptureEmail,
  parseCaptureRecipient,
  sanitizeCaptureFolderName,
} from "../src/services/email-capture.js";
import {
  eraseMember,
  SYSTEM_ACTOR,
  setUserStatus,
} from "../src/services/members.js";
import { fetchAndWait, login } from "./helpers.js";

const app = createApp();
const enc = new TextEncoder();

const FLAG_ON = "capture.email=true";
const CAPTURE_DOMAIN = "in.example.test";

function makeEnv(flagOverrides?: string): Env {
  return {
    ...(env as unknown as Env),
    APP_HOST: "app.localhost",
    CAPTURE_EMAIL_DOMAIN: CAPTURE_DOMAIN,
    QUONFIG_SDK_KEY: undefined,
    FLAG_OVERRIDES: flagOverrides,
  };
}

function makeReq(
  method: string,
  path: string,
  opts: {
    cookie?: string;
    body?: unknown;
    headers?: Record<string, string>;
  } = {},
): Request {
  const headers = new Headers(opts.headers);
  headers.set("x-oa-request", "1");
  if (opts.cookie) headers.set("cookie", opts.cookie);
  headers.set("origin", "http://app.localhost");
  let body: BodyInit | undefined;
  if (opts.body !== undefined) {
    headers.set("content-type", "application/json");
    body = JSON.stringify(opts.body);
  }
  return new Request(`http://app.localhost${path}`, {
    method,
    headers,
    body,
  });
}

function makeEmailMessage(opts: {
  from: string;
  to: string;
  raw: string | Uint8Array;
  headers?: Record<string, string>;
  rawSize?: number;
}): { message: ForwardableEmailMessage; rejected: () => string | null } {
  const bytes = typeof opts.raw === "string" ? enc.encode(opts.raw) : opts.raw;
  const h = new Headers(opts.headers);
  let rejectReason: string | null = null;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
  const message = {
    from: opts.from,
    to: opts.to,
    headers: h,
    raw: stream,
    rawSize: opts.rawSize ?? bytes.byteLength,
    setReject(reason: string) {
      rejectReason = reason;
    },
    forward: async () => {},
    reply: async () => {},
  } as unknown as ForwardableEmailMessage;
  return { message, rejected: () => rejectReason };
}

function bytesToBase64(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

const VALID_PDF = enc.encode("%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n");
const VALID_PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49,
  0x48, 0x44, 0x52,
]);
const FAKE_SVG = enc.encode("<svg><script>alert(1)</script></svg>");

function buildMultipartRaw(opts: {
  authResults?: string[];
  from: string;
  to: string;
  subject: string;
  date?: string;
  text?: string;
  html?: string;
  attachments?: Array<{
    filename: string;
    contentType: string;
    content: Uint8Array;
    disposition?: "attachment" | "inline";
  }>;
}): Uint8Array {
  const boundary = "----oa-test-boundary-5725";
  const lines: string[] = [];
  for (const ar of opts.authResults ?? []) {
    lines.push(`Authentication-Results: ${ar}`);
  }
  lines.push(`From: ${opts.from}`);
  lines.push(`To: ${opts.to}`);
  lines.push(`Subject: ${opts.subject}`);
  lines.push(`Date: ${opts.date ?? "Tue, 24 Dec 2026 03:00:00 +0000"}`);
  lines.push("MIME-Version: 1.0");
  lines.push(`Content-Type: multipart/mixed; boundary="${boundary}"`);
  lines.push("");

  if (opts.text !== undefined) {
    lines.push(`--${boundary}`);
    lines.push("Content-Type: text/plain; charset=utf-8");
    lines.push("Content-Transfer-Encoding: 8bit");
    lines.push("");
    lines.push(opts.text);
  }
  if (opts.html !== undefined) {
    lines.push(`--${boundary}`);
    lines.push("Content-Type: text/html; charset=utf-8");
    lines.push("Content-Transfer-Encoding: 8bit");
    lines.push("");
    lines.push(opts.html);
  }
  for (const att of opts.attachments ?? []) {
    lines.push(`--${boundary}`);
    lines.push(`Content-Type: ${att.contentType}; name="${att.filename}"`);
    lines.push("Content-Transfer-Encoding: base64");
    lines.push(
      `Content-Disposition: ${att.disposition ?? "attachment"}; filename="${att.filename}"`,
    );
    lines.push("");
    lines.push(bytesToBase64(att.content));
  }
  lines.push(`--${boundary}--`);
  lines.push("");
  return enc.encode(lines.join("\r\n"));
}

async function countArtifactsFor(userId: string): Promise<number> {
  const row = await env.DB.prepare(
    "select count(*) as n from artifacts where owner_id = ?",
  )
    .bind(userId)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

describe("email capture #5725 — helpers & MIME parser", () => {
  it("parses folded headers, RFC 2047 subjects, HTML, and binary attachments", () => {
    const raw = buildMultipartRaw({
      authResults: [
        "mx.cloudflare.net; spf=pass; dkim=pass header.d=example.com",
      ],
      from: "Alice Sender <alice@example.com>",
      to: `capture+aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa+reading-list@${CAPTURE_DOMAIN}`,
      subject: "=?UTF-8?Q?Quarterly_Report_=E2=80=94_Q4?=",
      html: '<html><head><style>.x{}</style></head><body><h1>Q4 Notes</h1><script>alert(1)</script><p>Read <a href="https://example.com">docs</a> and <a href="javascript:alert(2)">bad</a></p></body></html>',
      attachments: [
        {
          filename: "report.pdf",
          contentType: "application/pdf",
          content: VALID_PDF,
        },
        {
          filename: "chart.png",
          contentType: "image/png",
          content: VALID_PNG,
        },
      ],
    });
    const parsed = parseMimeEmail(raw);
    expect(parsed.subject).toBe("Quarterly Report — Q4");
    expect(parsed.fromAddress).toBe("alice@example.com");
    expect(parsed.html).toContain("<h1>Q4 Notes</h1>");
    expect(parsed.attachments).toHaveLength(2);
    expect(parsed.attachments[0]?.filename).toBe("report.pdf");
    expect(parsed.attachments[0]?.content).toEqual(VALID_PDF);
    expect(parsed.attachments[1]?.filename).toBe("chart.png");
    expect(parsed.attachments[1]?.content).toEqual(VALID_PNG);
  });

  it("parses recipient +folder tags and sanitizes unsafe folder names", () => {
    const tok = "abcdefghijklmnopqrstuvwxyz234567";
    expect(parseCaptureRecipient(`capture+${tok}@${CAPTURE_DOMAIN}`)).toEqual({
      token: tok,
      folderTag: null,
      domain: CAPTURE_DOMAIN,
    });
    expect(
      parseCaptureRecipient(`capture+${tok}+Taxes-2026@${CAPTURE_DOMAIN}`),
    ).toEqual({
      token: tok,
      folderTag: "Taxes-2026",
      domain: CAPTURE_DOMAIN,
    });
    expect(parseCaptureRecipient(`not-capture@${CAPTURE_DOMAIN}`)).toBeNull();
    expect(parseCaptureRecipient(`capture+short@${CAPTURE_DOMAIN}`)).toBeNull();

    expect(sanitizeCaptureFolderName("Taxes-2026")).toBe("Taxes-2026");
    expect(sanitizeCaptureFolderName("../../etc")).toBe("etc");
    expect(sanitizeCaptureFolderName("..")).toBe("Captures");
    expect(sanitizeCaptureFolderName("Memory")).toBe("Captures");
    expect(sanitizeCaptureFolderName(null)).toBe("Captures");
  });

  it("enforces SPF/DKIM pass from outermost header and rejects spoofing", () => {
    // Missing header -> fail closed
    expect(
      verifyInboundSender({
        authenticationResults: [],
        envelopeFrom: "alice@example.com",
        headerFrom: "alice@example.com",
        senderPolicy: "own_email_only",
        memberEmail: "alice@example.com",
      }).ok,
    ).toBe(false);

    // Lower spoofed pass header must NOT override outermost fail
    expect(
      verifyInboundSender({
        authenticationResults: [
          "mx.cloudflare.net; spf=fail; dkim=pass header.d=example.com",
          "mx.evil.test; spf=pass; dkim=pass header.d=example.com",
        ],
        envelopeFrom: "alice@example.com",
        headerFrom: "alice@example.com",
        senderPolicy: "any_verified",
        memberEmail: "alice@example.com",
      }).ok,
    ).toBe(false);

    // Unaligned DKIM domain rejected
    expect(
      verifyInboundSender({
        authenticationResults: [
          "mx.cloudflare.net; spf=pass; dkim=pass header.d=attacker.test",
        ],
        envelopeFrom: "alice@example.com",
        headerFrom: "alice@example.com",
        senderPolicy: "own_email_only",
        memberEmail: "alice@example.com",
      }),
    ).toMatchObject({ ok: false, reason: "dkim_unaligned" });

    // own_email_only rejects mismatched header From even if envelope matches
    expect(
      verifyInboundSender({
        authenticationResults: [
          "mx.cloudflare.net; spf=pass; dkim=pass header.d=example.com",
        ],
        envelopeFrom: "alice@example.com",
        headerFrom: "boss@corp.example",
        senderPolicy: "own_email_only",
        memberEmail: "alice@example.com",
      }),
    ).toMatchObject({ ok: false, reason: "sender_mismatch" });
  });
});

describe("email capture #5725 — REST API & inbound capture", () => {
  it("fails closed with 404 on all REST routes and rejects inbound mail with zero writes when flag is off", async () => {
    resetFlagsMemoryCache();
    const { cookie, userId } = await login(`off-${newId()}@example.com`);
    const offEnv = makeEnv(undefined);

    for (const [method, path, body] of [
      ["GET", R.captureEmail, undefined],
      ["PUT", R.captureEmail, { enabled: true }],
      ["POST", R.captureEmailRotate, undefined],
    ] as const) {
      const res = await fetchAndWait(
        app,
        makeReq(method, path, { cookie, body }),
        offEnv,
      );
      expect(res.status, `${method} ${path}`).toBe(404);
    }

    const tok = "a".repeat(32);
    await env.DB.prepare(
      `insert into email_capture_addresses
         (user_id, local_part_token, enabled, sender_policy, created_at, rotated_at, updated_at)
       values (?, ?, 1, 'any_verified', 1, 1, 1)`,
    )
      .bind(userId, tok)
      .run();

    const { message, rejected } = makeEmailMessage({
      from: "sender@example.com",
      to: `capture+${tok}@${CAPTURE_DOMAIN}`,
      raw: buildMultipartRaw({
        authResults: [
          "mx.cloudflare.net; spf=pass; dkim=pass header.d=example.com",
        ],
        from: "sender@example.com",
        to: `capture+${tok}@${CAPTURE_DOMAIN}`,
        subject: "Should be dropped",
        text: "No DB or R2 write should happen.",
      }),
    });
    const outcome = await handleInboundCaptureEmail(message, offEnv);
    expect(outcome).toEqual({ status: "rejected", reason: "feature_disabled" });
    // SMTP bounce oracle guard: setReject always receives a uniform generic message.
    expect(rejected()).toBe("Message rejected");
    expect(await countArtifactsFor(userId)).toBe(0);
  });

  it("supports side-effect-free GET, PUT, rotation, and strict user isolation", async () => {
    resetFlagsMemoryCache();
    const onEnv = makeEnv(FLAG_ON);
    const a = await login(`alice-${newId()}@example.com`);
    const b = await login(`bob-${newId()}@example.com`);
    const guest = await login(`guest-${newId()}@example.com`, "guest");

    // Guest forbidden
    const guestRes = await fetchAndWait(
      app,
      makeReq("GET", R.captureEmail, { cookie: guest.cookie }),
      onEnv,
    );
    expect(guestRes.status).toBe(403);

    // Initial GET is side-effect-free (no DB row created)
    const get0 = await fetchAndWait(
      app,
      makeReq("GET", R.captureEmail, { cookie: a.cookie }),
      onEnv,
    );
    expect(get0.status).toBe(200);
    expect(get0.headers.get("cache-control")).toBe("private, no-store");
    const cfg0 = EmailCaptureConfigSchema.parse(await get0.json());
    expect(cfg0).toEqual({
      enabled: false,
      address: null,
      senderPolicy: "own_email_only",
      rotatedAt: null,
    });
    const rowCount = await env.DB.prepare(
      "select count(*) as n from email_capture_addresses where user_id = ?",
    )
      .bind(a.userId)
      .first<{ n: number }>();
    expect(rowCount?.n).toBe(0);

    // PUT enables and provisions unguessable token
    const put1 = await fetchAndWait(
      app,
      makeReq("PUT", R.captureEmail, {
        cookie: a.cookie,
        body: { enabled: true },
      }),
      onEnv,
    );
    expect(put1.status).toBe(200);
    const cfg1 = EmailCaptureConfigSchema.parse(await put1.json());
    expect(cfg1.enabled).toBe(true);
    expect(cfg1.senderPolicy).toBe("own_email_only");
    expect(cfg1.address).toMatch(
      new RegExp(`^capture\\+[a-z2-7]{32}@${CAPTURE_DOMAIN}$`),
    );

    // Rotate changes address and immediately invalidates the old token
    const rot = await fetchAndWait(
      app,
      makeReq("POST", R.captureEmailRotate, { cookie: a.cookie }),
      onEnv,
    );
    expect(rot.status).toBe(200);
    const cfg2 = EmailCaptureConfigSchema.parse(await rot.json());
    expect(cfg2.enabled).toBe(true);
    expect(cfg2.address).not.toBe(cfg1.address);

    // Bob never sees Alice's address
    const getB = await fetchAndWait(
      app,
      makeReq("GET", R.captureEmail, { cookie: b.cookie }),
      onEnv,
    );
    const cfgB = EmailCaptureConfigSchema.parse(await getB.json());
    expect(cfgB.address).toBeNull();

    // Old rotated address is rejected
    const { message: oldMsg } = makeEmailMessage({
      from: `alice@example.com`,
      to: cfg1.address as string,
      raw: buildMultipartRaw({
        authResults: [
          "mx.cloudflare.net; spf=pass; dkim=pass header.d=example.com",
        ],
        from: "alice@example.com",
        to: cfg1.address as string,
        subject: "Old token test",
        text: "Should be rejected after rotation.",
      }),
    });
    const oldOut = await handleInboundCaptureEmail(oldMsg, onEnv);
    expect(oldOut).toEqual({ status: "rejected", reason: "unknown_recipient" });
  });

  it("captures multipart HTML + PDF/PNG attachments privately into Captures and +folder, skipping SVG", async () => {
    resetFlagsMemoryCache();
    const onEnv = makeEnv(FLAG_ON);
    const aliceEmail = `cap-${newId()}@example.com`;
    const alice = await login(aliceEmail);

    const putRes = await fetchAndWait(
      app,
      makeReq("PUT", R.captureEmail, {
        cookie: alice.cookie,
        body: { enabled: true },
      }),
      onEnv,
    );
    const cfg = EmailCaptureConfigSchema.parse(await putRes.json());
    const parsedTo = parseCaptureRecipient(cfg.address as string);
    expect(parsedTo).not.toBeNull();

    // 1. Default Captures folder with HTML (XSS sanitized) + PDF + PNG + unsafe SVG skipped
    const raw1 = buildMultipartRaw({
      authResults: [
        "mx.cloudflare.net; spf=pass; dkim=pass header.d=example.com",
      ],
      from: `Alice <${aliceEmail}>`,
      to: cfg.address as string,
      subject: "Board Memo & Attachments",
      html: '<h2>Summary</h2><script>window.evil=1</script><p>Revenue grew <b>20%</b>. <a href="javascript:alert(1)">Click</a></p>',
      attachments: [
        {
          filename: "deck.pdf",
          contentType: "application/pdf",
          content: VALID_PDF,
        },
        {
          filename: "diagram.png",
          contentType: "image/png",
          content: VALID_PNG,
        },
        {
          filename: "xss.svg",
          contentType: "image/svg+xml",
          content: FAKE_SVG,
        },
      ],
    });
    const { message: msg1 } = makeEmailMessage({
      from: aliceEmail,
      to: cfg.address as string,
      raw: raw1,
    });
    const out1 = await handleInboundCaptureEmail(msg1, onEnv);
    expect(out1.status).toBe("captured");
    if (out1.status !== "captured") throw new Error("expected captured");
    expect(out1.folder).toBe("Captures");
    expect(out1.attachments).toBe(2);

    // Parent artifact is private markdown in Captures folder
    const parent = await env.DB.prepare(
      `select a.id, a.title, a.format, a.visibility, a.attachment_only, f.name as folder_name
       from artifacts a left join folders f on f.id = a.folder_id
       where a.id = ?`,
    )
      .bind(out1.artifactId)
      .first<{
        id: string;
        title: string;
        format: string;
        visibility: string;
        attachment_only: number;
        folder_name: string;
      }>();
    expect(parent).toMatchObject({
      title: "Board Memo & Attachments",
      format: "markdown",
      visibility: "private",
      attachment_only: 0,
      folder_name: "Captures",
    });

    // Body stored in R2 has XSS stripped and provenance header present
    const version = await env.DB.prepare(
      "select manifest from versions where artifact_id = ? and version = 1",
    )
      .bind(out1.artifactId)
      .first<{ manifest: string }>();
    const manifest = JSON.parse(version?.manifest ?? "[]") as Array<{
      key: string;
    }>;
    const obj = await env.FILES.get(manifest[0]?.key as string);
    const md = await obj?.text();
    expect(md).toContain("## Summary");
    expect(md).toContain("Revenue grew 20%");
    expect(md).toContain("1 unsupported or oversized attachment skipped");
    expect(md).not.toContain("<script");
    expect(md).not.toContain("javascript:");

    // Two attachment_only artifacts linked via artifact_attachments
    const links = await env.DB.prepare(
      `select l.label, c.format, c.visibility, c.attachment_only
       from artifact_attachments l
       join artifacts c on c.id = l.attached_artifact_id
       where l.parent_artifact_id = ?
       order by l.position`,
    )
      .bind(out1.artifactId)
      .all<{
        label: string;
        format: string;
        visibility: string;
        attachment_only: number;
      }>();
    expect(links.results).toEqual([
      {
        label: "deck.pdf",
        format: "pdf",
        visibility: "private",
        attachment_only: 1,
      },
      {
        label: "diagram.png",
        format: "image",
        visibility: "private",
        attachment_only: 1,
      },
    ]);

    // 2. +folder routing creates the sanitized folder
    const taggedTo = `capture+${parsedTo?.token}+Newsletters@${CAPTURE_DOMAIN}`;
    const { message: msg2 } = makeEmailMessage({
      from: aliceEmail,
      to: taggedTo,
      raw: buildMultipartRaw({
        authResults: [
          "mx.cloudflare.net; spf=pass; dkim=pass header.d=example.com",
        ],
        from: aliceEmail,
        to: taggedTo,
        subject: "Weekly Dispatch",
        text: "Hello from newsletter.",
      }),
    });
    const out2 = await handleInboundCaptureEmail(msg2, onEnv);
    expect(out2.status).toBe("captured");
    if (out2.status === "captured") {
      expect(out2.folder).toBe("Newsletters");
      const tagged = await env.DB.prepare(
        `select f.name as folder_name from artifacts a join folders f on f.id = a.folder_id where a.id = ?`,
      )
        .bind(out2.artifactId)
        .first<{ folder_name: string }>();
      expect(tagged?.folder_name).toBe("Newsletters");
    }
  });

  it("enforces own_email_only vs any_verified, SPF/DKIM failures, size limits, and rate limits", async () => {
    resetFlagsMemoryCache();
    const onEnv = makeEnv(FLAG_ON);
    const aliceEmail = `policy-${newId()}@example.com`;
    const alice = await login(aliceEmail);

    const putRes = await fetchAndWait(
      app,
      makeReq("PUT", R.captureEmail, {
        cookie: alice.cookie,
        body: { enabled: true, senderPolicy: "own_email_only" },
      }),
      onEnv,
    );
    const cfg = EmailCaptureConfigSchema.parse(await putRes.json());
    const to = cfg.address as string;

    // Third-party verified sender rejected under own_email_only
    const { message: thirdParty1 } = makeEmailMessage({
      from: "newsletter@substack.com",
      to,
      raw: buildMultipartRaw({
        authResults: [
          "mx.cloudflare.net; spf=pass; dkim=pass header.d=substack.com",
        ],
        from: "newsletter@substack.com",
        to,
        subject: "Third party",
        text: "Blocked under own_email_only",
      }),
    });
    expect(await handleInboundCaptureEmail(thirdParty1, onEnv)).toEqual({
      status: "rejected",
      reason: "sender_mismatch",
    });

    // Switch to any_verified
    await fetchAndWait(
      app,
      makeReq("PUT", R.captureEmail, {
        cookie: alice.cookie,
        body: { senderPolicy: "any_verified" },
      }),
      onEnv,
    );

    // Spoofed/failed DKIM STILL rejected under any_verified
    const { message: spoofed } = makeEmailMessage({
      from: "spoof@evil.test",
      to,
      raw: buildMultipartRaw({
        authResults: [
          "mx.cloudflare.net; spf=pass; dkim=fail header.d=evil.test",
        ],
        from: "spoof@evil.test",
        to,
        subject: "Spoof",
        text: "Must reject",
      }),
    });
    expect(await handleInboundCaptureEmail(spoofed, onEnv)).toEqual({
      status: "rejected",
      reason: "dkim_not_pass",
    });

    // Verified third-party accepted under any_verified
    const { message: thirdParty2 } = makeEmailMessage({
      from: "newsletter@substack.com",
      to,
      raw: buildMultipartRaw({
        authResults: [
          "mx.cloudflare.net; spf=pass; dkim=pass header.d=substack.com",
        ],
        from: "newsletter@substack.com",
        to,
        subject: "Allowed newsletter",
        text: "Welcome!",
      }),
    });
    expect((await handleInboundCaptureEmail(thirdParty2, onEnv)).status).toBe(
      "captured",
    );

    // Oversized message rejected before reading stream
    const { message: huge } = makeEmailMessage({
      from: aliceEmail,
      to,
      raw: "small",
      rawSize: CAPTURE_EMAIL_LIMITS.maxEmailBytes + 1,
    });
    expect(await handleInboundCaptureEmail(huge, onEnv)).toEqual({
      status: "rejected",
      reason: "message_too_large",
    });

    // Hourly rate limit enforced via counters table
    const fixedNow = Date.UTC(2026, 11, 24, 3, 15, 0);
    const hourBucket = new Date(fixedNow).toISOString().slice(0, 13);
    await env.DB.prepare(
      `insert into counters (key, n, day) values (?, ?, ?)
       on conflict (key) do update set n = excluded.n, day = excluded.day`,
    )
      .bind(
        `cap_email:h:${alice.userId}`,
        CAPTURE_EMAIL_LIMITS.hourlyCap,
        hourBucket,
      )
      .run();

    const { message: limited } = makeEmailMessage({
      from: aliceEmail,
      to,
      raw: buildMultipartRaw({
        authResults: [
          "mx.cloudflare.net; spf=pass; dkim=pass header.d=example.com",
        ],
        from: aliceEmail,
        to,
        subject: "Over hourly cap",
        text: "Should be rate-limited.",
      }),
    });
    expect(
      await handleInboundCaptureEmail(limited, onEnv, undefined, fixedNow),
    ).toEqual({
      status: "rejected",
      reason: "rate_limit_hourly",
    });
  });

  it("blocks R1 spoofing, alignment, authserv-id, MIME-bomb, and domain-resolution attacks", () => {
    // 1. Quoted display-name spoofing extracts real angle address
    const spoofedDisplay = buildMultipartRaw({
      authResults: [
        "mx.cloudflare.net; spf=pass; dkim=pass header.d=example.com",
      ],
      from: '"Fake <alice@example.com>" <attacker@evil.test>',
      to: `capture+aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa@${CAPTURE_DOMAIN}`,
      subject: "Display spoof",
      text: "hi",
    });
    const parsedDisplay = parseMimeEmail(spoofedDisplay);
    expect(parsedDisplay.fromHeaderCount).toBe(1);
    expect(parsedDisplay.fromAddresses).toEqual(["attacker@evil.test"]);

    // 2. Duplicate From: header rejected
    const dupFrom = enc.encode(
      [
        "Authentication-Results: mx.cloudflare.net; spf=pass; dkim=pass header.d=example.com",
        "From: alice@example.com",
        "From: evil@attacker.test",
        `To: capture+aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa@${CAPTURE_DOMAIN}`,
        "Subject: Dup from",
        "",
        "body",
      ].join("\r\n"),
    );
    const parsedDup = parseMimeEmail(dupFrom);
    expect(parsedDup.fromHeaderCount).toBe(2);
    expect(
      verifyInboundSender({
        authenticationResults: parsedDup.authenticationResults,
        envelopeFrom: "alice@example.com",
        fromHeaderCount: parsedDup.fromHeaderCount,
        fromAddresses: parsedDup.fromAddresses,
        senderPolicy: "any_verified",
        memberEmail: "alice@example.com",
      }),
    ).toMatchObject({ ok: false, reason: "invalid_sender" });

    // 3. Multi-address From: header rejected
    const multiFrom = parseMimeEmail(
      enc.encode(
        [
          "Authentication-Results: mx.cloudflare.net; spf=pass; dkim=pass header.d=example.com",
          "From: alice@example.com, bob@example.com",
          `To: capture+aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa@${CAPTURE_DOMAIN}`,
          "Subject: Multi from",
          "",
          "body",
        ].join("\r\n"),
      ),
    );
    expect(
      verifyInboundSender({
        authenticationResults: multiFrom.authenticationResults,
        envelopeFrom: "alice@example.com",
        fromHeaderCount: multiFrom.fromHeaderCount,
        fromAddresses: multiFrom.fromAddresses,
        senderPolicy: "any_verified",
        memberEmail: "alice@example.com",
      }),
    ).toMatchObject({ ok: false, reason: "invalid_sender" });

    // 4. any_verified rejects From: spoofing when DKIM aligns with evil.test, not company.com
    expect(
      verifyInboundSender({
        authenticationResults: [
          "mx.cloudflare.net; spf=pass; dkim=pass header.d=evil.test",
        ],
        envelopeFrom: "bounce@evil.test",
        fromHeaderCount: 1,
        fromAddresses: ["ceo@company.com"],
        senderPolicy: "any_verified",
        memberEmail: "alice@example.com",
      }),
    ).toMatchObject({ ok: false, reason: "dkim_unaligned" });

    // 5. Missing header.d/header.i and bare-TLD header.d fail closed; quoted header.d & header.i pass
    for (const ar of [
      "mx.cloudflare.net; spf=pass; dkim=pass",
      "mx.cloudflare.net; spf=pass; dkim=pass header.d=com",
    ]) {
      expect(
        verifyInboundSender({
          authenticationResults: [ar],
          envelopeFrom: "alice@example.com",
          fromHeaderCount: 1,
          fromAddresses: ["alice@example.com"],
          senderPolicy: "own_email_only",
          memberEmail: "alice@example.com",
        }),
      ).toMatchObject({ ok: false, reason: "dkim_unaligned" });
    }
    expect(
      verifyInboundSender({
        authenticationResults: [
          'mx.cloudflare.net; spf=pass (ip=1.2.3.4, helo=a); dkim=pass header.d="example.com"',
        ],
        envelopeFrom: "alice@example.com",
        fromHeaderCount: 1,
        fromAddresses: ["alice@example.com"],
        senderPolicy: "own_email_only",
        memberEmail: "alice@example.com",
      }).ok,
    ).toBe(true);
    expect(
      verifyInboundSender({
        authenticationResults: [
          'mx.cloudflare.net; spf=pass; dkim=pass header.i="sender@example.com"',
        ],
        envelopeFrom: "alice@mail.example.com",
        fromHeaderCount: 1,
        fromAddresses: ["alice@mail.example.com"],
        senderPolicy: "own_email_only",
        memberEmail: "alice@mail.example.com",
      }).ok,
    ).toBe(true);
    // Narrower subdomain signer cannot authenticate parent domain sender
    expect(
      verifyInboundSender({
        authenticationResults: [
          'mx.cloudflare.net; spf=pass; dkim=pass header.i="sender@mail.example.com"',
        ],
        envelopeFrom: "alice@example.com",
        fromHeaderCount: 1,
        fromAddresses: ["alice@example.com"],
        senderPolicy: "own_email_only",
        memberEmail: "alice@example.com",
      }),
    ).toMatchObject({ ok: false, reason: "dkim_unaligned" });

    // 6. Forged authserv-id rejected; custom trustedAuthserv accepted
    expect(
      verifyInboundSender({
        authenticationResults: [
          "mx.evil.test; spf=pass; dkim=pass header.d=example.com",
        ],
        envelopeFrom: "alice@example.com",
        fromHeaderCount: 1,
        fromAddresses: ["alice@example.com"],
        senderPolicy: "own_email_only",
        memberEmail: "alice@example.com",
      }),
    ).toMatchObject({ ok: false, reason: "untrusted_authserv" });
    expect(
      verifyInboundSender({
        authenticationResults: [
          "mx.custom-corp.test; spf=pass; dkim=pass header.d=example.com",
        ],
        envelopeFrom: "alice@example.com",
        fromHeaderCount: 1,
        fromAddresses: ["alice@example.com"],
        senderPolicy: "own_email_only",
        memberEmail: "alice@example.com",
        trustedAuthserv: ["mx.custom-corp.test"],
      }).ok,
    ).toBe(true);

    // 7. Boundary > 70 bytes ignored; MAX_MIME_PARTS short-circuits
    const longBoundary = "b".repeat(71);
    const overBoundary = parseMimeEmail(
      enc.encode(
        `From: a@b.com\r\nContent-Type: multipart/mixed; boundary="${longBoundary}"\r\n\r\n--${longBoundary}\r\nContent-Type: text/plain\r\n\r\nhi\r\n--${longBoundary}--\r\n`,
      ),
    );
    expect(overBoundary.text).toBeNull();

    const manyPartsLines = [
      "From: a@b.com",
      'Content-Type: multipart/mixed; boundary="p"',
      "",
    ];
    for (let i = 0; i < 80; i++) {
      manyPartsLines.push("--p", "Content-Type: text/plain", "", `part ${i}`);
    }
    manyPartsLines.push("--p--", "");
    const manyParts = parseMimeEmail(enc.encode(manyPartsLines.join("\r\n")));
    expect(manyParts.truncatedParts).toBe(true);

    // 8. captureEmailDomain prefers APP_HOST over shared EMAIL_FROM domain
    expect(
      captureEmailDomain({
        APP_HOST: "acme.open-artifacts.app",
        EMAIL_FROM: "Open Artifacts <noreply@shared-platform.example>",
        CAPTURE_EMAIL_DOMAIN: undefined,
      }),
    ).toBe("acme.open-artifacts.app");
  });

  it("enforces restricted GET 403, email_recycled, erase wipe, and generic SMTP reject", async () => {
    resetFlagsMemoryCache();
    const onEnv = makeEnv(FLAG_ON);
    const email = `sec-${newId()}@example.com`;
    const member = await login(email);
    const admin = await login(`admin-${newId()}@example.com`, "owner");

    const putRes = await fetchAndWait(
      app,
      makeReq("PUT", R.captureEmail, {
        cookie: member.cookie,
        body: { enabled: true },
      }),
      onEnv,
    );
    const cfg = EmailCaptureConfigSchema.parse(await putRes.json());
    const to = cfg.address as string;

    // Restricted member GET returns 403
    await env.DB.prepare("update users set restricted_manual = 1 where id = ?")
      .bind(member.userId)
      .run();
    const restrictedGet = await fetchAndWait(
      app,
      makeReq("GET", R.captureEmail, { cookie: member.cookie }),
      onEnv,
    );
    expect(restrictedGet.status).toBe(403);
    await env.DB.prepare("update users set restricted_manual = 0 where id = ?")
      .bind(member.userId)
      .run();

    // email_recycled member rejects inbound mail with generic bounce message
    await env.DB.prepare("update users set email_recycled = 1 where id = ?")
      .bind(member.userId)
      .run();
    const { message: recycledMsg, rejected: recycledReject } = makeEmailMessage(
      {
        from: email,
        to,
        raw: buildMultipartRaw({
          authResults: [
            "mx.cloudflare.net; spf=pass; dkim=pass header.d=example.com",
          ],
          from: email,
          to,
          subject: "Recycled email",
          text: "Must reject",
        }),
      },
    );
    expect(await handleInboundCaptureEmail(recycledMsg, onEnv)).toEqual({
      status: "rejected",
      reason: "member_inactive",
    });
    expect(recycledReject()).toBe("Message rejected");
    await env.DB.prepare("update users set email_recycled = 0 where id = ?")
      .bind(member.userId)
      .run();

    // Comma inside Authentication-Results comment must NOT truncate dkim=pass
    const { message: commaCommentMsg } = makeEmailMessage({
      from: email,
      to,
      raw: buildMultipartRaw({
        authResults: [
          "mx.cloudflare.net; spf=pass (client IP, helo=mail.example.com); dkim=pass header.d=example.com",
        ],
        from: email,
        to,
        subject: "Comma in comment",
        text: "Should capture cleanly.",
      }),
    });
    expect(
      (await handleInboundCaptureEmail(commaCommentMsg, onEnv)).status,
    ).toBe("captured");

    // Member erasure wipes email_capture_addresses (fresh member with no artifacts)
    const erasable = await login(`erase-${newId()}@example.com`);
    await fetchAndWait(
      app,
      makeReq("PUT", R.captureEmail, {
        cookie: erasable.cookie,
        body: { enabled: true },
      }),
      onEnv,
    );
    await setUserStatus(
      onEnv,
      erasable.userId,
      "removed",
      "admin_remove",
      SYSTEM_ACTOR,
    );
    await eraseMember(onEnv, erasable.userId, SYSTEM_ACTOR);
    const left = await env.DB.prepare(
      "select count(*) as n from email_capture_addresses where user_id = ?",
    )
      .bind(erasable.userId)
      .first<{ n: number }>();
    expect(left?.n).toBe(0);
    void admin;
  });
});
