import { env } from "cloudflare:workers";
import { newId } from "@oa/shared";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { createPat } from "../src/auth/pat.js";
import { sessionCookieName, signSession } from "../src/auth/session.js";
import type { Env } from "../src/env.js";
import {
  canonicalJson,
  loadSigningKeyset,
  type PublicSigningJwk,
  publicSigningJwks,
  resetPersistedSigningKeyCache,
  signCanonicalPayload,
  verifyCanonicalPayload,
} from "../src/esigning/keys.js";
import { signSignatureRequest } from "../src/esigning/service.js";
import { publish } from "../src/services/artifacts.js";
import { putShare } from "../src/services/shares.js";
import { getUser } from "../src/services/users.js";
import { api, login } from "./helpers.js";
import { connect, tool } from "./mcp-helpers.js";

const app = createApp();
const enc = new TextEncoder();

const OFF_ENV: Env = {
  ...(env as object),
  FLAG_OVERRIDES: undefined,
} as Env;

const ON_ENV: Env = {
  ...(env as object),
  ENVIRONMENT: "dev",
  FLAG_OVERRIDES: "artifacts.esigning=true",
} as Env;

const PROD_ZERO_CONFIG_ENV: Env = {
  ...(env as object),
  ENVIRONMENT: "production",
  SIGNING_KEYS_JSON: undefined,
  FLAG_OVERRIDES: "artifacts.esigning=true",
} as Env;

const PROD_NO_SECRETS_ENV: Env = {
  ...(env as object),
  ENVIRONMENT: "production",
  SIGNING_KEYS_JSON: undefined,
  CONTENT_SIGNING_KEY: "",
  SESSION_SECRET: "",
  FLAG_OVERRIDES: "artifacts.esigning=true",
} as Env;

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", enc.encode(text));
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function reqWithEnv(
  targetEnv: Env,
  path: string,
  auth?: string,
  opts: {
    method?: string;
    body?: unknown;
    headers?: Record<string, string>;
  } = {},
) {
  const headers = new Headers(opts.headers);
  if (auth) {
    if (auth.startsWith("oa_pat_") || auth.startsWith("Bearer ")) {
      headers.set(
        "authorization",
        auth.startsWith("Bearer ") ? auth : `Bearer ${auth}`,
      );
    } else {
      headers.set("cookie", auth);
      if (opts.method && opts.method !== "GET" && opts.method !== "HEAD") {
        headers.set("x-oa-request", "1");
      }
    }
  }
  let body: string | undefined;
  if (opts.body !== undefined) {
    headers.set("content-type", "application/json");
    body = JSON.stringify(opts.body);
  }
  const scheme = targetEnv.ENVIRONMENT === "production" ? "https" : "http";
  const req = new Request(`${scheme}://app.localhost${path}`, {
    method: opts.method ?? "GET",
    headers,
    body,
  });
  return app.fetch(req, targetEnv);
}

async function sessionCookieFor(
  targetEnv: Env,
  userId: string,
): Promise<string> {
  const row = await env.DB.prepare(
    "select session_epoch e from users where id = ?",
  )
    .bind(userId)
    .first<{ e: number }>();
  const token = await signSession(targetEnv, userId, Date.now(), {
    provider: "access",
    epoch: row?.e ?? 0,
  });
  return `${sessionCookieName(targetEnv)}=${token}`;
}

describe("legal e-signing (#4005 slice 1)", () => {
  const tag = newId()
    .replace(/[^a-zA-Z0-9]/g, "")
    .toLowerCase()
    .slice(0, 8);
  let owner: { cookie: string; userId: string; email: string };
  let signerA: { cookie: string; userId: string; email: string };
  let signerB: { cookie: string; userId: string; email: string };
  let outsider: { cookie: string; userId: string; email: string };
  let signerAPat: string;
  let artifactId: string;
  const v1Content = `# Master Services Agreement (${tag})\n\nVersion 1 terms.`;
  const v2Content = `# Master Services Agreement (${tag})\n\nVersion 2 updated terms.`;
  const v3Content = `# Master Services Agreement (${tag})\n\nVersion 3 final terms.`;
  const v4Content = `# Master Services Agreement (${tag})\n\nVersion 4 post-signing revision.`;

  beforeAll(async () => {
    owner = {
      ...(await login(`esign-owner-${tag}@example.com`, "member")),
      email: `esign-owner-${tag}@example.com`,
    };
    signerA = {
      ...(await login(`esign-a-${tag}@example.com`, "member")),
      email: `esign-a-${tag}@example.com`,
    };
    signerB = {
      ...(await login(`esign-b-${tag}@example.com`, "member")),
      email: `esign-b-${tag}@example.com`,
    };
    outsider = {
      ...(await login(`esign-out-${tag}@example.com`, "member")),
      email: `esign-out-${tag}@example.com`,
    };

    signerAPat = (await createPat(env, signerA.userId, "esign-agent-pat"))
      .token;

    const uOwner = await getUser(env, owner.userId);
    if (!uOwner) throw new Error("missing owner user");

    const pub1 = await publish(
      env,
      uOwner,
      {
        title: `MSA ${tag}`,
        format: "markdown",
        content: v1Content,
      },
      null,
    );
    artifactId = pub1.id;

    // Publish v2 and v3 so we have multi-version history.
    await publish(
      env,
      uOwner,
      {
        id: artifactId,
        title: `MSA ${tag}`,
        format: "markdown",
        content: v2Content,
      },
      null,
    );
    await publish(
      env,
      uOwner,
      {
        id: artifactId,
        title: `MSA ${tag}`,
        format: "markdown",
        content: v3Content,
      },
      null,
    );

    // Share with signerA, signerB, and outsider so they have read access to the artifact.
    await putShare(env, uOwner, artifactId, {
      email: signerA.email,
      role: "viewer",
    });
    await putShare(env, uOwner, artifactId, {
      email: signerB.email,
      role: "viewer",
    });
    await putShare(env, uOwner, artifactId, {
      email: outsider.email,
      role: "viewer",
    });
  });

  it("returns 404 on every e-signing endpoint when artifacts.esigning is off (even unauthenticated)", async () => {
    const fakeReqId = newId();
    const cases: Array<[string, string, string | undefined]> = [
      ["GET", "/.well-known/oa-signing.json", undefined],
      ["GET", "/.well-known/oa-signing.json", owner.cookie],
      ["GET", `/api/v1/artifacts/${artifactId}/signatures`, undefined],
      ["GET", `/api/v1/artifacts/${artifactId}/signatures`, owner.cookie],
      ["POST", `/api/v1/artifacts/${artifactId}/signatures`, undefined],
      ["POST", `/api/v1/artifacts/${artifactId}/signatures`, owner.cookie],
      [
        "GET",
        `/api/v1/artifacts/${artifactId}/signatures/${fakeReqId}/certificate`,
        undefined,
      ],
      [
        "GET",
        `/api/v1/artifacts/${artifactId}/signatures/${fakeReqId}/certificate`,
        owner.cookie,
      ],
      [
        "POST",
        `/api/v1/artifacts/${artifactId}/signatures/${fakeReqId}/sign`,
        undefined,
      ],
      [
        "POST",
        `/api/v1/artifacts/${artifactId}/signatures/${fakeReqId}/sign`,
        signerA.cookie,
      ],
      [
        "POST",
        `/api/v1/artifacts/${artifactId}/signatures/${fakeReqId}/decline`,
        undefined,
      ],
      [
        "POST",
        `/api/v1/artifacts/${artifactId}/signatures/${fakeReqId}/withdraw`,
        undefined,
      ],
    ];

    for (const [method, path, auth] of cases) {
      const res = await reqWithEnv(OFF_ENV, path, auth, {
        method,
        body: method === "POST" ? {} : undefined,
      });
      expect(res.status, `${method} ${path} (auth=${Boolean(auth)})`).toBe(404);
    }
  });

  it("fails closed with 503 when all signing key sources are missing", async () => {
    for (const missingEnv of [
      PROD_NO_SECRETS_ENV,
      {
        ...PROD_NO_SECRETS_ENV,
        ENVIRONMENT: "dev" as const,
        CONTENT_SIGNING_KEY: "   ",
        SESSION_SECRET: "   ",
      },
    ]) {
      const res = await reqWithEnv(missingEnv, "/.well-known/oa-signing.json");
      expect(res.status).toBe(503);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code).toBe("esigning_unavailable");
    }
  });

  it("publishes public-only Ed25519 JWKS at /.well-known/oa-signing.json and never leaks private key d", async () => {
    // Generate a real Ed25519 keypair and configure SIGNING_KEYS_JSON with private `d`.
    const kp = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
      "sign",
      "verify",
    ])) as CryptoKeyPair;
    const privJwk = (await crypto.subtle.exportKey(
      "jwk",
      kp.privateKey,
    )) as JsonWebKey;
    expect(privJwk.d).toBeTruthy();

    const customEnv: Env = {
      ...ON_ENV,
      ENVIRONMENT: "production",
      SIGNING_KEYS_JSON: JSON.stringify({
        activeKid: "prod-k1",
        keys: [
          {
            kid: "prod-k1",
            kty: "OKP",
            crv: "Ed25519",
            x: privJwk.x,
            d: privJwk.d,
          },
        ],
      }),
    };

    const res = await reqWithEnv(customEnv, "/.well-known/oa-signing.json");
    expect(res.status).toBe(200);
    const text = await res.text();
    const json = JSON.parse(text) as { keys: Record<string, unknown>[] };
    const prodKey = json.keys.find((k) => k.kid === "prod-k1");
    expect(prodKey).toEqual({
      kty: "OKP",
      crv: "Ed25519",
      kid: "prod-k1",
      x: privJwk.x,
      use: "sig",
      alg: "EdDSA",
    });
    for (const key of json.keys) {
      expect("d" in key).toBe(false);
    }
    expect(text).not.toContain(privJwk.d as string);

    // Verify D1 signing_public_keys stores strictly public columns and never private material.
    const cols = await env.DB.prepare(
      "PRAGMA table_info(signing_public_keys)",
    ).all<{ name: string }>();
    expect(cols.results.map((c) => c.name).sort()).toEqual([
      "created_at",
      "kid",
      "x",
    ]);
    const stored = await env.DB.prepare(
      "SELECT kid, x, created_at FROM signing_public_keys WHERE kid = ?1",
    )
      .bind("prod-k1")
      .first<{ kid: string; x: string; created_at: number }>();
    expect(stored?.kid).toBe("prod-k1");
    expect(stored?.x).toBe(privJwk.x);
    expect(JSON.stringify(stored)).not.toContain(privJwk.d as string);
  });

  it("binds (artifactId, version, sha256(bytes)), supports supersedes chain, blocks PAT/agent & non-invited signers, seals 2-party Ed25519 certificate, and preserves v3 validity after publishing v4", async () => {
    // 1. Create request on v2, then supersede it with a request on v3.
    const createV2 = await reqWithEnv(
      ON_ENV,
      `/api/v1/artifacts/${artifactId}/signatures`,
      owner.cookie,
      {
        method: "POST",
        body: {
          version: 2,
          title: "MSA v2 Draft",
          parties: [
            { name: "Alice Signer", email: signerA.email.toUpperCase() },
            {
              name: "Bob Signer",
              email: signerB.email,
              role: "counterparty",
              org: "Acme Corp",
            },
          ],
        },
      },
    );
    expect(createV2.status).toBe(201);
    const v2Body = (await createV2.json()) as {
      request: {
        id: string;
        version: number;
        contentHash: string;
        status: string;
      };
    };
    expect(v2Body.request.version).toBe(2);
    expect(v2Body.request.contentHash).toBe(await sha256Hex(v2Content));
    expect(v2Body.request.status).toBe("pending");

    // Supersede v2 with v3.
    const createV3 = await reqWithEnv(
      ON_ENV,
      `/api/v1/artifacts/${artifactId}/signatures`,
      owner.cookie,
      {
        method: "POST",
        body: {
          version: 3,
          title: "MSA v3 Final",
          message: "Please review and sign v3.",
          supersedesRequestId: v2Body.request.id,
          parties: [
            { name: "Alice Signer", email: signerA.email.toUpperCase() },
            {
              name: "Bob Signer",
              email: signerB.email,
              role: "counterparty",
              org: "Acme Corp",
            },
          ],
        },
      },
    );
    expect(createV3.status).toBe(201);
    const v3Body = (await createV3.json()) as {
      request: {
        id: string;
        version: number;
        contentHash: string;
        status: string;
        supersedesId: string | null;
      };
    };
    const reqV3Id = v3Body.request.id;
    expect(v3Body.request.version).toBe(3);
    expect(v3Body.request.contentHash).toBe(await sha256Hex(v3Content));
    expect(v3Body.request.supersedesId).toBe(v2Body.request.id);

    // Confirm v2 is now superseded.
    const listAfterSupersede = await reqWithEnv(
      ON_ENV,
      `/api/v1/artifacts/${artifactId}/signatures`,
      owner.cookie,
    );
    expect(listAfterSupersede.status).toBe(200);
    const listData = (await listAfterSupersede.json()) as {
      requests: Array<{ id: string; status: string }>;
    };
    expect(
      listData.requests.find((r) => r.id === v2Body.request.id)?.status,
    ).toBe("superseded");

    // 2. Agent/PAT caller is REFUSED on /sign and /decline with 403 human_session_required.
    const patSign = await reqWithEnv(
      ON_ENV,
      `/api/v1/artifacts/${artifactId}/signatures/${reqV3Id}/sign`,
      signerAPat,
      {
        method: "POST",
        body: { consentAccepted: true, typedLegalName: "Alice Signer" },
      },
    );
    expect(patSign.status).toBe(403);
    expect(
      ((await patSign.json()) as { error: { code: string } }).error.code,
    ).toBe("human_session_required");

    const patDecline = await reqWithEnv(
      ON_ENV,
      `/api/v1/artifacts/${artifactId}/signatures/${reqV3Id}/decline`,
      signerAPat,
      { method: "POST", body: { reason: "agent attempt" } },
    );
    expect(patDecline.status).toBe(403);
    expect(
      ((await patDecline.json()) as { error: { code: string } }).error.code,
    ).toBe("human_session_required");

    // A cookie alongside a bearer credential is still an agent request.
    const mixed = await reqWithEnv(
      ON_ENV,
      `/api/v1/artifacts/${artifactId}/signatures/${reqV3Id}/sign`,
      signerA.cookie,
      {
        method: "POST",
        headers: { authorization: `Bearer ${signerAPat}` },
        body: { consentAccepted: true, typedLegalName: "Alice Signer" },
      },
    );
    expect(mixed.status).toBe(403);
    const signer = await getUser(env, signerA.userId);
    if (!signer) throw new Error("Missing signer");
    for (const method of ["oauth", "pat"] as const) {
      await expect(
        signSignatureRequest(
          ON_ENV,
          signer,
          method,
          artifactId,
          reqV3Id,
          { consentAccepted: true, typedLegalName: "Alice Signer" },
          {},
        ),
      ).rejects.toMatchObject({ code: "human_session_required" });
    }
    const signedCount = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM signature_parties WHERE request_id = ? AND status = 'signed'",
    )
      .bind(reqV3Id)
      .first("n");
    expect(signedCount).toBe(0);

    // 3. Non-invited user cannot sign another party's slot.
    const outsiderSign = await reqWithEnv(
      ON_ENV,
      `/api/v1/artifacts/${artifactId}/signatures/${reqV3Id}/sign`,
      outsider.cookie,
      {
        method: "POST",
        body: { consentAccepted: true, typedLegalName: "Outsider" },
      },
    );
    expect(outsiderSign.status).toBe(403);
    expect(
      ((await outsiderSign.json()) as { error: { code: string } }).error.code,
    ).toBe("forbidden");

    // 4. Party 1 (Alice) signs with interactive browser session.
    const signA = await reqWithEnv(
      ON_ENV,
      `/api/v1/artifacts/${artifactId}/signatures/${reqV3Id}/sign`,
      signerA.cookie,
      {
        method: "POST",
        body: { consentAccepted: true, typedLegalName: "Alice Q. Signer" },
        headers: {
          "cf-connecting-ip": "198.51.100.42",
          "user-agent": "Mozilla/5.0 TestBrowser",
        },
      },
    );
    expect(signA.status).toBe(200);
    const signAData = (await signA.json()) as {
      completed: boolean;
      request: { status: string; hasCertificate: boolean };
    };
    expect(signAData.completed).toBe(false);
    expect(signAData.request.status).toBe("pending");
    expect(signAData.request.hasCertificate).toBe(false);

    // Certificate is not available until all parties sign.
    const certPending = await reqWithEnv(
      ON_ENV,
      `/api/v1/artifacts/${artifactId}/signatures/${reqV3Id}/certificate`,
      owner.cookie,
    );
    expect(certPending.status).toBe(409);

    // 5. Party 2 (Bob) signs -> seals Ed25519 Certificate of Completion!
    const signB = await reqWithEnv(
      ON_ENV,
      `/api/v1/artifacts/${artifactId}/signatures/${reqV3Id}/sign`,
      signerB.cookie,
      {
        method: "POST",
        body: { consentAccepted: true, typedLegalName: "Bob R. Signer" },
      },
    );
    expect(signB.status).toBe(200);
    const signBData = (await signB.json()) as {
      completed: boolean;
      request: {
        status: string;
        hasCertificate: boolean;
        certificateKid: string;
      };
    };
    expect(signBData.completed).toBe(true);
    expect(signBData.request.status).toBe("completed");
    expect(signBData.request.hasCertificate).toBe(true);
    expect(signBData.request.certificateKid).toBeTruthy();

    // Follow the completed request's verification URL as an invited viewer.
    const reader = await connect(signerAPat, { env: ON_ENV });
    const status = await tool(reader, "signing_status", {
      id: artifactId,
      version: 3,
    });
    await reader.close();
    expect(status.isError).toBeFalsy();
    const records = status.structuredContent?.requests as {
      id: string;
      verificationUrl: string;
    }[];
    const completed = records.find((r) => r.id === reqV3Id);
    expect(completed).toMatchObject({
      status: "completed",
      hasCertificate: true,
    });
    const certRes = await reqWithEnv(
      ON_ENV,
      new URL(completed?.verificationUrl ?? "").pathname,
      signerA.cookie,
    );
    expect(certRes.status).toBe(200);
    const cert = (await certRes.json()) as {
      requestId: string;
      artifactId: string;
      version: number;
      contentHash: string;
      kid: string;
      alg: string;
      canonicalPayload: string;
      signature: string;
      certificate: {
        signers: Array<{
          email: string;
          typedLegalName: string;
          authMethod: string;
        }>;
      };
    };
    expect(cert.version).toBe(3);
    expect(cert.contentHash).toBe(await sha256Hex(v3Content));
    expect(cert.alg).toBe("EdDSA");
    expect(cert.certificate.signers).toHaveLength(2);

    const jwksRes = await reqWithEnv(ON_ENV, "/.well-known/oa-signing.json");
    expect(jwksRes.status).toBe(200);
    const jwks = (await jwksRes.json()) as { keys: PublicSigningJwk[] };
    const matchingKey = jwks.keys.find((k) => k.kid === cert.kid);
    expect(matchingKey).toBeDefined();
    expect("d" in (matchingKey as unknown as Record<string, unknown>)).toBe(
      false,
    );

    // Offline verification passes for exact canonicalPayload.
    const valid = await verifyCanonicalPayload(
      cert.canonicalPayload,
      cert.signature,
      matchingKey as PublicSigningJwk,
    );
    expect(valid).toBe(true);

    // Tampered payload fails verification!
    const tamperedPayload = cert.canonicalPayload.replace(
      "Alice Q. Signer",
      "Eve Tamperer",
    );
    expect(tamperedPayload).not.toBe(cert.canonicalPayload);
    const tamperedValid = await verifyCanonicalPayload(
      tamperedPayload,
      cert.signature,
      matchingKey as PublicSigningJwk,
    );
    expect(tamperedValid).toBe(false);

    // 7. Immutability: publishing v4 leaves v3's certificate valid & verifiable, and v4 unsigned!
    const uOwner = await getUser(env, owner.userId);
    if (!uOwner) throw new Error("missing owner");
    const pub4 = await publish(
      env,
      uOwner,
      {
        id: artifactId,
        title: `MSA ${tag}`,
        format: "markdown",
        content: v4Content,
      },
      null,
    );
    expect(pub4.version).toBe(4);

    const certAfterV4 = await reqWithEnv(
      ON_ENV,
      `/api/v1/artifacts/${artifactId}/signatures/${reqV3Id}/certificate`,
      owner.cookie,
    );
    expect(certAfterV4.status).toBe(200);
    const cert4Data = (await certAfterV4.json()) as typeof cert;
    expect(cert4Data.version).toBe(3);
    expect(cert4Data.contentHash).toBe(await sha256Hex(v3Content));
    expect(cert4Data.canonicalPayload).toBe(cert.canonicalPayload);
    expect(cert4Data.signature).toBe(cert.signature);
    expect(
      await verifyCanonicalPayload(
        cert4Data.canonicalPayload,
        cert4Data.signature,
        matchingKey as PublicSigningJwk,
      ),
    ).toBe(true);

    // v4 has no signature request.
    const listAfterV4 = await reqWithEnv(
      ON_ENV,
      `/api/v1/artifacts/${artifactId}/signatures`,
      owner.cookie,
    );
    const allReqs = (
      (await listAfterV4.json()) as {
        requests: Array<{ version: number; status: string }>;
      }
    ).requests;
    expect(allReqs.filter((r) => r.version === 4)).toHaveLength(0);

    // Cannot withdraw or supersede a completed request.
    const withdrawCompleted = await reqWithEnv(
      ON_ENV,
      `/api/v1/artifacts/${artifactId}/signatures/${reqV3Id}/withdraw`,
      owner.cookie,
      { method: "POST" },
    );
    expect(withdrawCompleted.status).toBe(409);

    const supersedeCompleted = await reqWithEnv(
      ON_ENV,
      `/api/v1/artifacts/${artifactId}/signatures`,
      owner.cookie,
      {
        method: "POST",
        body: {
          version: 4,
          supersedesRequestId: reqV3Id,
          parties: [{ name: "Alice", email: signerA.email }],
        },
      },
    );
    expect(supersedeCompleted.status).toBe(409);
  });

  it("supports idempotent withdrawal by editors and decline (human session invited party)", async () => {
    // Create request on v4 for withdraw test.
    const createForWithdraw = await reqWithEnv(
      ON_ENV,
      `/api/v1/artifacts/${artifactId}/signatures`,
      owner.cookie,
      {
        method: "POST",
        body: {
          version: 4,
          parties: [{ name: "Alice", email: signerA.email }],
        },
      },
    );
    expect(createForWithdraw.status).toBe(201);
    const reqW = (
      (await createForWithdraw.json()) as { request: { id: string } }
    ).request;

    // Viewers cannot withdraw.
    const viewerWithdraw = await reqWithEnv(
      ON_ENV,
      `/api/v1/artifacts/${artifactId}/signatures/${reqW.id}/withdraw`,
      signerA.cookie,
      { method: "POST" },
    );
    expect(viewerWithdraw.status).toBe(404);

    // An editor withdraws and the owner retries. The event is recorded once.
    const editor = await login(`esign-editor-${tag}@example.com`);
    const owningMember = await getUser(env, owner.userId);
    if (!owningMember) throw new Error("missing owner");
    await putShare(env, owningMember, artifactId, {
      email: `esign-editor-${tag}@example.com`,
      role: "editor",
    });
    const editorWithdraw = await reqWithEnv(
      ON_ENV,
      `/api/v1/artifacts/${artifactId}/signatures/${reqW.id}/withdraw`,
      editor.cookie,
      { method: "POST" },
    );
    expect(editorWithdraw.status).toBe(200);
    const ownerWithdraw = await reqWithEnv(
      ON_ENV,
      `/api/v1/artifacts/${artifactId}/signatures/${reqW.id}/withdraw`,
      owner.cookie,
      { method: "POST" },
    );
    expect(ownerWithdraw.status).toBe(200);
    expect(
      await env.DB.prepare(
        "SELECT COUNT(*) AS n FROM signature_events WHERE request_id = ? AND event_type = 'request.withdrawn'",
      )
        .bind(reqW.id)
        .first("n"),
    ).toBe(1);
    expect(
      ((await ownerWithdraw.json()) as { request: { status: string } }).request
        .status,
    ).toBe("withdrawn");

    // Create request on v4 for decline test.
    const createForDecline = await reqWithEnv(
      ON_ENV,
      `/api/v1/artifacts/${artifactId}/signatures`,
      owner.cookie,
      {
        method: "POST",
        body: {
          version: 4,
          parties: [{ name: "Bob", email: signerB.email }],
        },
      },
    );
    expect(createForDecline.status).toBe(201);
    const reqD = (
      (await createForDecline.json()) as { request: { id: string } }
    ).request;

    const declineRes = await reqWithEnv(
      ON_ENV,
      `/api/v1/artifacts/${artifactId}/signatures/${reqD.id}/decline`,
      signerB.cookie,
      { method: "POST", body: { reason: "Needs legal review" } },
    );
    expect(declineRes.status).toBe(200);
    expect(
      ((await declineRes.json()) as { request: { status: string } }).request
        .status,
    ).toBe("declined");

    // Helper sanity: default api() without flag override still returns 404.
    const defaultOff = await api(
      app,
      `/api/v1/artifacts/${artifactId}/signatures`,
      owner.cookie,
    );
    expect(defaultOff.status).toBe(404);
  });

  it("rejects malformed SIGNING_KEYS_JSON, mismatched entry.x, invalid public x, and non-Ed25519 keys with 503 (never 500)", async () => {
    const kp1 = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
      "sign",
      "verify",
    ])) as CryptoKeyPair;
    const kp2 = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
      "sign",
      "verify",
    ])) as CryptoKeyPair;
    const jwk1 = (await crypto.subtle.exportKey(
      "jwk",
      kp1.privateKey,
    )) as JsonWebKey;
    const jwk2 = (await crypto.subtle.exportKey(
      "jwk",
      kp2.privateKey,
    )) as JsonWebKey;
    const pkcs8Bytes = new Uint8Array(
      await crypto.subtle.exportKey("pkcs8", kp1.privateKey),
    );
    const pkcs8B64 = btoa(String.fromCharCode(...pkcs8Bytes));

    const badConfigs: Array<[string, string]> = [
      ["invalid json", "{not-json"],
      ["null element in keys", JSON.stringify({ keys: [null] })],
      ["primitive element in keys", JSON.stringify({ keys: ["bad"] })],
      ["array element in keys", JSON.stringify({ keys: [[]] })],
      [
        "wrong kty",
        JSON.stringify({
          keys: [
            { kid: "k1", kty: "RSA", crv: "Ed25519", x: jwk1.x, d: jwk1.d },
          ],
        }),
      ],
      [
        "wrong crv",
        JSON.stringify({
          keys: [{ kid: "k1", kty: "OKP", crv: "P-256", x: jwk1.x, d: jwk1.d }],
        }),
      ],
      [
        "wrong alg",
        JSON.stringify({
          keys: [
            {
              kid: "k1",
              kty: "OKP",
              crv: "Ed25519",
              alg: "RS256",
              x: jwk1.x,
              d: jwk1.d,
            },
          ],
        }),
      ],
      [
        "mismatched x with d",
        JSON.stringify({
          keys: [{ kid: "k1", x: jwk2.x, d: jwk1.d }],
        }),
      ],
      [
        "mismatched x with pkcs8",
        JSON.stringify({
          keys: [{ kid: "k1", x: jwk2.x, pkcs8: pkcs8B64 }],
        }),
      ],
      [
        "mismatched x with seed",
        JSON.stringify({
          keys: [{ kid: "k1", x: jwk2.x, seed: jwk1.d }],
        }),
      ],
      [
        "corrupt pkcs8 der",
        JSON.stringify({
          keys: [{ kid: "k1", pkcs8: "AAAA" }],
        }),
      ],
      [
        "invalid public-only x length",
        JSON.stringify({
          activeKid: "k1",
          keys: [
            { kid: "k1", x: jwk1.x, d: jwk1.d },
            { kid: "old", x: "AAAA" },
          ],
        }),
      ],
    ];

    for (const [label, cfg] of badConfigs) {
      const badEnv: Env = {
        ...ON_ENV,
        ENVIRONMENT: "production",
        SIGNING_KEYS_JSON: cfg,
      };
      const res = await reqWithEnv(badEnv, "/.well-known/oa-signing.json");
      expect(res.status, label).toBe(503);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code, label).toBe("esigning_unavailable");
    }
  });

  it("validates signing keyset BEFORE mutating on /sign and supports idempotent sealing recovery", async () => {
    const createRes = await reqWithEnv(
      ON_ENV,
      `/api/v1/artifacts/${artifactId}/signatures`,
      owner.cookie,
      {
        method: "POST",
        body: {
          version: 4,
          parties: [{ name: "Alice", email: signerA.email }],
        },
      },
    );
    expect(createRes.status).toBe(201);
    const reqId = ((await createRes.json()) as { request: { id: string } })
      .request.id;

    // Attempting to sign when SIGNING_KEYS_JSON is invalid fails with 503 BEFORE mutating DB.
    const badKeysEnv: Env = {
      ...ON_ENV,
      SIGNING_KEYS_JSON: "{bad-json",
    };
    const failedSign = await reqWithEnv(
      badKeysEnv,
      `/api/v1/artifacts/${artifactId}/signatures/${reqId}/sign`,
      signerA.cookie,
      {
        method: "POST",
        body: { consentAccepted: true, typedLegalName: "Alice" },
      },
    );
    expect(failedSign.status).toBe(503);
    expect(
      ((await failedSign.json()) as { error: { code: string } }).error.code,
    ).toBe("esigning_unavailable");

    // Party is still pending and zero party.signed events exist.
    const partyRow = await env.DB.prepare(
      "SELECT status FROM signature_parties WHERE request_id = ?1",
    )
      .bind(reqId)
      .first<{ status: string }>();
    expect(partyRow?.status).toBe("pending");
    const signedEventsBefore = await env.DB.prepare(
      "SELECT COUNT(*) as n FROM signature_events WHERE request_id = ?1 AND event_type = 'party.signed'",
    )
      .bind(reqId)
      .first<{ n: number }>();
    expect(signedEventsBefore?.n).toBe(0);

    // Simulate a wedged state (party already signed while request still pending) and verify idempotent sealing recovery.
    const now = Date.now();
    await env.DB.prepare(
      `UPDATE signature_parties
       SET status = 'signed', signed_at = ?1, signed_user_id = ?2,
           auth_method = 'access', typed_legal_name = 'Alice', consent_accepted_at = ?1
       WHERE request_id = ?3`,
    )
      .bind(now, signerA.userId, reqId)
      .run();

    const recoverRes = await reqWithEnv(
      ON_ENV,
      `/api/v1/artifacts/${artifactId}/signatures/${reqId}/sign`,
      signerA.cookie,
      {
        method: "POST",
        body: { consentAccepted: true, typedLegalName: "Alice" },
      },
    );
    expect(recoverRes.status).toBe(200);
    const recoverBody = (await recoverRes.json()) as {
      completed: boolean;
      request: { status: string; hasCertificate: boolean };
    };
    expect(recoverBody.completed).toBe(true);
    expect(recoverBody.request.status).toBe("completed");
    expect(recoverBody.request.hasCertificate).toBe(true);
  });

  it("handles concurrent 2-party signing atomically with both party.signed events in the sealed certificate", async () => {
    const createRes = await reqWithEnv(
      ON_ENV,
      `/api/v1/artifacts/${artifactId}/signatures`,
      owner.cookie,
      {
        method: "POST",
        body: {
          version: 4,
          parties: [
            { name: "Alice", email: signerA.email },
            { name: "Bob", email: signerB.email },
          ],
        },
      },
    );
    expect(createRes.status).toBe(201);
    const reqId = ((await createRes.json()) as { request: { id: string } })
      .request.id;

    const [resA, resB] = await Promise.all([
      reqWithEnv(
        ON_ENV,
        `/api/v1/artifacts/${artifactId}/signatures/${reqId}/sign`,
        signerA.cookie,
        {
          method: "POST",
          body: { consentAccepted: true, typedLegalName: "Alice Concurrent" },
        },
      ),
      reqWithEnv(
        ON_ENV,
        `/api/v1/artifacts/${artifactId}/signatures/${reqId}/sign`,
        signerB.cookie,
        {
          method: "POST",
          body: { consentAccepted: true, typedLegalName: "Bob Concurrent" },
        },
      ),
    ]);
    expect(resA.status).toBe(200);
    expect(resB.status).toBe(200);

    const certRes = await reqWithEnv(
      ON_ENV,
      `/api/v1/artifacts/${artifactId}/signatures/${reqId}/certificate`,
      owner.cookie,
    );
    expect(certRes.status).toBe(200);
    const cert = (await certRes.json()) as {
      canonicalPayload: string;
      signature: string;
      kid: string;
      certificate: {
        hashFormat: string;
        files: Array<{ path: string; sha256: string; bytes: number }>;
        events: Array<{ eventType: string; partyId: string | null }>;
      };
    };

    // Both party.signed events MUST appear in the sealed certificate!
    const partySignedInCert = cert.certificate.events.filter(
      (e) => e.eventType === "party.signed",
    );
    expect(partySignedInCert).toHaveLength(2);
    expect(new Set(partySignedInCert.map((e) => e.partyId)).size).toBe(2);
    expect(cert.certificate.hashFormat).toBe("raw-file-v1");
    expect(cert.certificate.files).toHaveLength(1);

    // Exactly one request.completed event in DB.
    const completedEvents = await env.DB.prepare(
      "SELECT COUNT(*) as n FROM signature_events WHERE request_id = ?1 AND event_type = 'request.completed'",
    )
      .bind(reqId)
      .first<{ n: number }>();
    expect(completedEvents?.n).toBe(1);
  });

  it("rejects signing against a withdrawn request with 409 and zero spurious events, and rejects concurrent double-supersede with 409", async () => {
    // 1. Withdraw then sign -> 409, zero party.signed events.
    const createW = await reqWithEnv(
      ON_ENV,
      `/api/v1/artifacts/${artifactId}/signatures`,
      owner.cookie,
      {
        method: "POST",
        body: {
          version: 4,
          parties: [{ name: "Alice", email: signerA.email }],
        },
      },
    );
    expect(createW.status).toBe(201);
    const reqWId = ((await createW.json()) as { request: { id: string } })
      .request.id;

    const withdrawRes = await reqWithEnv(
      ON_ENV,
      `/api/v1/artifacts/${artifactId}/signatures/${reqWId}/withdraw`,
      owner.cookie,
      { method: "POST" },
    );
    expect(withdrawRes.status).toBe(200);

    const signAfterWithdraw = await reqWithEnv(
      ON_ENV,
      `/api/v1/artifacts/${artifactId}/signatures/${reqWId}/sign`,
      signerA.cookie,
      {
        method: "POST",
        body: { consentAccepted: true, typedLegalName: "Alice Late" },
      },
    );
    expect(signAfterWithdraw.status).toBe(409);

    const spuriousSigned = await env.DB.prepare(
      "SELECT COUNT(*) as n FROM signature_events WHERE request_id = ?1 AND event_type = 'party.signed'",
    )
      .bind(reqWId)
      .first<{ n: number }>();
    expect(spuriousSigned?.n).toBe(0);

    // 2. Concurrent double-supersede -> one 201, one 409, single request.superseded event.
    const createPrior = await reqWithEnv(
      ON_ENV,
      `/api/v1/artifacts/${artifactId}/signatures`,
      owner.cookie,
      {
        method: "POST",
        body: {
          version: 4,
          parties: [{ name: "Alice", email: signerA.email }],
        },
      },
    );
    expect(createPrior.status).toBe(201);
    const priorId = ((await createPrior.json()) as { request: { id: string } })
      .request.id;

    const [sup1, sup2] = await Promise.all([
      reqWithEnv(
        ON_ENV,
        `/api/v1/artifacts/${artifactId}/signatures`,
        owner.cookie,
        {
          method: "POST",
          body: {
            version: 4,
            supersedesRequestId: priorId,
            parties: [{ name: "Alice", email: signerA.email }],
          },
        },
      ),
      reqWithEnv(
        ON_ENV,
        `/api/v1/artifacts/${artifactId}/signatures`,
        owner.cookie,
        {
          method: "POST",
          body: {
            version: 4,
            supersedesRequestId: priorId,
            parties: [{ name: "Bob", email: signerB.email }],
          },
        },
      ),
    ]);
    const statuses = [sup1.status, sup2.status].sort((a, b) => a - b);
    expect(statuses).toEqual([201, 409]);

    const supersededEvents = await env.DB.prepare(
      "SELECT COUNT(*) as n FROM signature_events WHERE request_id = ?1 AND event_type = 'request.superseded'",
    )
      .bind(priorId)
      .first<{ n: number }>();
    expect(supersededEvents?.n).toBe(1);

    const supersedingRows = await env.DB.prepare(
      "SELECT COUNT(*) as n FROM signature_requests WHERE supersedes_id = ?1",
    )
      .bind(priorId)
      .first<{ n: number }>();
    expect(supersedingRows?.n).toBe(1);
  });

  it("hashes multi-file artifacts via oa-manifest-v1 per-file canonical manifest and includes files in the certificate", async () => {
    const uOwner = await getUser(env, owner.userId);
    if (!uOwner) throw new Error("missing owner");
    const htmlContent = "<h1>Multi-file Agreement</h1>";
    const termsContent = "Exhibit A: Standard Terms";

    const multi = await publish(
      env,
      uOwner,
      {
        title: `Multi-file MSA ${tag}`,
        entry: "index.html",
        files: {
          "terms.txt": termsContent,
          "index.html": htmlContent,
        },
      },
      null,
    );
    await putShare(env, uOwner, multi.id, {
      email: signerA.email,
      role: "viewer",
    });

    const expectedFiles = [
      {
        path: "index.html",
        sha256: await sha256Hex(htmlContent),
        bytes: enc.encode(htmlContent).byteLength,
      },
      {
        path: "terms.txt",
        sha256: await sha256Hex(termsContent),
        bytes: enc.encode(termsContent).byteLength,
      },
    ];
    const expectedManifestHash = await sha256Hex(
      canonicalJson({ format: "oa-manifest-v1", files: expectedFiles }),
    );

    const createMulti = await reqWithEnv(
      ON_ENV,
      `/api/v1/artifacts/${multi.id}/signatures`,
      owner.cookie,
      {
        method: "POST",
        body: {
          parties: [{ name: "Alice", email: signerA.email }],
        },
      },
    );
    expect(createMulti.status).toBe(201);
    const reqMulti = (
      (await createMulti.json()) as {
        request: { id: string; contentHash: string };
      }
    ).request;
    expect(reqMulti.contentHash).toBe(expectedManifestHash);

    const signMulti = await reqWithEnv(
      ON_ENV,
      `/api/v1/artifacts/${multi.id}/signatures/${reqMulti.id}/sign`,
      signerA.cookie,
      {
        method: "POST",
        body: { consentAccepted: true, typedLegalName: "Alice Multi" },
      },
    );
    expect(signMulti.status).toBe(200);

    const certRes = await reqWithEnv(
      ON_ENV,
      `/api/v1/artifacts/${multi.id}/signatures/${reqMulti.id}/certificate`,
      owner.cookie,
    );
    expect(certRes.status).toBe(200);
    const cert = (await certRes.json()) as {
      contentHash: string;
      certificate: {
        hashFormat: string;
        files: Array<{ path: string; sha256: string; bytes: number }>;
      };
    };
    expect(cert.contentHash).toBe(expectedManifestHash);
    expect(cert.certificate.hashFormat).toBe("oa-manifest-v1");
    expect(cert.certificate.files).toEqual(expectedFiles);
  });

  it("signs and verifies zero-config in production when SIGNING_KEYS_JSON is unset", async () => {
    const prodOwnerCookie = await sessionCookieFor(
      PROD_ZERO_CONFIG_ENV,
      owner.userId,
    );
    const prodSignerACookie = await sessionCookieFor(
      PROD_ZERO_CONFIG_ENV,
      signerA.userId,
    );

    const createRes = await reqWithEnv(
      PROD_ZERO_CONFIG_ENV,
      `/api/v1/artifacts/${artifactId}/signatures`,
      prodOwnerCookie,
      {
        method: "POST",
        body: {
          version: 4,
          parties: [{ name: "Alice ZeroConfig", email: signerA.email }],
        },
      },
    );
    expect(createRes.status).toBe(201);
    const reqId = ((await createRes.json()) as { request: { id: string } })
      .request.id;

    const signRes = await reqWithEnv(
      PROD_ZERO_CONFIG_ENV,
      `/api/v1/artifacts/${artifactId}/signatures/${reqId}/sign`,
      prodSignerACookie,
      {
        method: "POST",
        body: { consentAccepted: true, typedLegalName: "Alice ZeroConfig" },
      },
    );
    expect(signRes.status).toBe(200);
    const signBody = (await signRes.json()) as {
      completed: boolean;
      request: { status: string; certificateKid: string };
    };
    expect(signBody.completed).toBe(true);
    expect(signBody.request.status).toBe("completed");
    expect(signBody.request.certificateKid).toMatch(
      /^oa-ed25519-[0-9a-f]{16}$/,
    );

    const certRes = await reqWithEnv(
      PROD_ZERO_CONFIG_ENV,
      `/api/v1/artifacts/${artifactId}/signatures/${reqId}/certificate`,
      prodOwnerCookie,
    );
    expect(certRes.status).toBe(200);
    const cert = (await certRes.json()) as {
      kid: string;
      canonicalPayload: string;
      signature: string;
    };

    const jwksRes = await reqWithEnv(
      PROD_ZERO_CONFIG_ENV,
      "/.well-known/oa-signing.json",
    );
    expect(jwksRes.status).toBe(200);
    const jwksText = await jwksRes.text();
    const jwks = JSON.parse(jwksText) as { keys: PublicSigningJwk[] };
    const key = jwks.keys.find((k) => k.kid === cert.kid);
    expect(key).toBeDefined();
    expect(
      await verifyCanonicalPayload(
        cert.canonicalPayload,
        cert.signature,
        key as PublicSigningJwk,
      ),
    ).toBe(true);
    for (const k of jwks.keys) {
      expect(Object.keys(k).sort()).toEqual([
        "alg",
        "crv",
        "kid",
        "kty",
        "use",
        "x",
      ]);
    }
  });

  it("preserves verifiable historical JWKs across secret rotation and SIGNING_KEYS_JSON overrides", async () => {
    const secretA = `rotate-secret-a-${tag}-0123456789abcdef`;
    const secretB = `rotate-secret-b-${tag}-fedcba9876543210`;
    const envA: Env = {
      ...PROD_ZERO_CONFIG_ENV,
      CONTENT_SIGNING_KEY: secretA,
    };
    const envB: Env = {
      ...PROD_ZERO_CONFIG_ENV,
      CONTENT_SIGNING_KEY: secretB,
    };
    const prodOwnerCookie = await sessionCookieFor(envA, owner.userId);
    const prodSignerACookie = await sessionCookieFor(envA, signerA.userId);
    const prodSignerBCookie = await sessionCookieFor(envB, signerB.userId);

    // 1. Create and sign a request under secret A.
    const createA = await reqWithEnv(
      envA,
      `/api/v1/artifacts/${artifactId}/signatures`,
      prodOwnerCookie,
      {
        method: "POST",
        body: {
          version: 4,
          parties: [{ name: "Alice RotA", email: signerA.email }],
        },
      },
    );
    expect(createA.status).toBe(201);
    const reqAId = ((await createA.json()) as { request: { id: string } })
      .request.id;

    const signA = await reqWithEnv(
      envA,
      `/api/v1/artifacts/${artifactId}/signatures/${reqAId}/sign`,
      prodSignerACookie,
      {
        method: "POST",
        body: { consentAccepted: true, typedLegalName: "Alice RotA" },
      },
    );
    expect(signA.status).toBe(200);
    const certA = (await (
      await reqWithEnv(
        envA,
        `/api/v1/artifacts/${artifactId}/signatures/${reqAId}/certificate`,
        prodOwnerCookie,
      )
    ).json()) as { kid: string; canonicalPayload: string; signature: string };
    expect(certA.kid).toMatch(/^oa-ed25519-[0-9a-f]{16}$/);

    // 2. Rotate CONTENT_SIGNING_KEY to secret B and sign a second request.
    const createB = await reqWithEnv(
      envB,
      `/api/v1/artifacts/${artifactId}/signatures`,
      prodOwnerCookie,
      {
        method: "POST",
        body: {
          version: 4,
          parties: [{ name: "Bob RotB", email: signerB.email }],
        },
      },
    );
    expect(createB.status).toBe(201);
    const reqBId = ((await createB.json()) as { request: { id: string } })
      .request.id;

    const signB = await reqWithEnv(
      envB,
      `/api/v1/artifacts/${artifactId}/signatures/${reqBId}/sign`,
      prodSignerBCookie,
      {
        method: "POST",
        body: { consentAccepted: true, typedLegalName: "Bob RotB" },
      },
    );
    expect(signB.status).toBe(200);
    const certB = (await (
      await reqWithEnv(
        envB,
        `/api/v1/artifacts/${artifactId}/signatures/${reqBId}/certificate`,
        prodOwnerCookie,
      )
    ).json()) as { kid: string; canonicalPayload: string; signature: string };
    expect(certB.kid).toMatch(/^oa-ed25519-[0-9a-f]{16}$/);
    expect(certB.kid).not.toBe(certA.kid);

    // 3. /.well-known/oa-signing.json under secret B serves BOTH kidA and kidB.
    const jwksBRes = await reqWithEnv(envB, "/.well-known/oa-signing.json");
    expect(jwksBRes.status).toBe(200);
    const jwksB = (await jwksBRes.json()) as { keys: PublicSigningJwk[] };
    const keyA = jwksB.keys.find((k) => k.kid === certA.kid);
    const keyB = jwksB.keys.find((k) => k.kid === certB.kid);
    expect(keyA).toBeDefined();
    expect(keyB).toBeDefined();
    // Deduplicated by kid.
    expect(new Set(jwksB.keys.map((k) => k.kid)).size).toBe(jwksB.keys.length);

    // Old signature verifies against JWKS served after rotation; new signature verifies with kidB.
    expect(
      await verifyCanonicalPayload(
        certA.canonicalPayload,
        certA.signature,
        keyA as PublicSigningJwk,
      ),
    ).toBe(true);
    expect(
      await verifyCanonicalPayload(
        certB.canonicalPayload,
        certB.signature,
        keyB as PublicSigningJwk,
      ),
    ).toBe(true);
    // Cross-verification with wrong key fails.
    expect(
      await verifyCanonicalPayload(
        certA.canonicalPayload,
        certA.signature,
        keyB as PublicSigningJwk,
      ),
    ).toBe(false);

    // 4. Explicit SIGNING_KEYS_JSON override signs with its activeKid AND preserves historical D1 keys in JWKS.
    const kp = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
      "sign",
      "verify",
    ])) as CryptoKeyPair;
    const privJwk = (await crypto.subtle.exportKey(
      "jwk",
      kp.privateKey,
    )) as JsonWebKey;
    const overrideKid = `explicit-override-${tag}`;
    const envOverride: Env = {
      ...envB,
      SIGNING_KEYS_JSON: JSON.stringify({
        activeKid: overrideKid,
        keys: [
          {
            kid: overrideKid,
            kty: "OKP",
            crv: "Ed25519",
            x: privJwk.x,
            d: privJwk.d,
          },
        ],
      }),
    };

    const jwksOverrideRes = await reqWithEnv(
      envOverride,
      "/.well-known/oa-signing.json",
    );
    expect(jwksOverrideRes.status).toBe(200);
    const jwksOverrideText = await jwksOverrideRes.text();
    const jwksOverride = JSON.parse(jwksOverrideText) as {
      keys: PublicSigningJwk[];
    };
    expect(jwksOverride.keys.find((k) => k.kid === overrideKid)).toEqual({
      kty: "OKP",
      crv: "Ed25519",
      kid: overrideKid,
      x: privJwk.x,
      use: "sig",
      alg: "EdDSA",
    });
    expect(jwksOverride.keys.find((k) => k.kid === certA.kid)).toEqual(keyA);
    expect(jwksOverride.keys.find((k) => k.kid === certB.kid)).toEqual(keyB);
    expect(jwksOverrideText).not.toContain(privJwk.d as string);

    // Ensure D1 rows never contain private key `d`.
    const allStored = await env.DB.prepare(
      "SELECT kid, x, created_at FROM signing_public_keys",
    ).all<{ kid: string; x: string; created_at: number }>();
    const serializedRows = JSON.stringify(allStored.results);
    expect(serializedRows).not.toContain(privJwk.d as string);
    expect(serializedRows).toContain(certA.kid);
    expect(serializedRows).toContain(certB.kid);
    expect(serializedRows).toContain(overrideKid);
  });

  it("fails closed with 503 when a configured kid conflicts with a previously persisted public key x", async () => {
    const kp1 = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
      "sign",
      "verify",
    ])) as CryptoKeyPair;
    const kp2 = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
      "sign",
      "verify",
    ])) as CryptoKeyPair;
    const kpSibling = (await crypto.subtle.generateKey(
      { name: "Ed25519" },
      true,
      ["sign", "verify"],
    )) as CryptoKeyPair;
    const jwk1 = (await crypto.subtle.exportKey(
      "jwk",
      kp1.privateKey,
    )) as JsonWebKey;
    const jwk2 = (await crypto.subtle.exportKey(
      "jwk",
      kp2.privateKey,
    )) as JsonWebKey;
    const jwkSibling = (await crypto.subtle.exportKey(
      "jwk",
      kpSibling.privateKey,
    )) as JsonWebKey;
    const reusedKid = `conflict-kid-${tag}`;
    const siblingKid = `conflict-sibling-${tag}`;

    const envFirst: Env = {
      ...PROD_ZERO_CONFIG_ENV,
      SIGNING_KEYS_JSON: JSON.stringify({
        activeKid: reusedKid,
        keys: [{ kid: reusedKid, x: jwk1.x, d: jwk1.d }],
      }),
    };
    const okRes = await reqWithEnv(envFirst, "/.well-known/oa-signing.json");
    expect(okRes.status).toBe(200);

    // Reusing the same kid with a DIFFERENT key material fails closed with 503 (warm cache path).
    const envConflicting: Env = {
      ...PROD_ZERO_CONFIG_ENV,
      SIGNING_KEYS_JSON: JSON.stringify({
        activeKid: reusedKid,
        keys: [{ kid: reusedKid, x: jwk2.x, d: jwk2.d }],
      }),
    };
    const warmConflictRes = await reqWithEnv(
      envConflicting,
      "/.well-known/oa-signing.json",
    );
    expect(warmConflictRes.status).toBe(503);
    expect(
      ((await warmConflictRes.json()) as { error: { code: string } }).error
        .code,
    ).toBe("esigning_unavailable");

    // Simulate cold isolate restart: D1 check (INSERT OR IGNORE -> changes=0 -> SELECT x) still fails closed with 503!
    resetPersistedSigningKeyCache(env.DB);
    const coldConflictRes = await reqWithEnv(
      envConflicting,
      "/.well-known/oa-signing.json",
    );
    expect(coldConflictRes.status).toBe(503);
    const coldBody = (await coldConflictRes.json()) as {
      error: { code: string; message: string };
    };
    expect(coldBody.error.code).toBe("esigning_unavailable");
    expect(coldBody.error.message).toContain(
      "Signing key kid conflicts with previously persisted public key",
    );

    // Multi-key config containing a conflicting kid also fails closed without inserting sibling keys.
    resetPersistedSigningKeyCache(env.DB);
    const envMultiConflict: Env = {
      ...PROD_ZERO_CONFIG_ENV,
      SIGNING_KEYS_JSON: JSON.stringify({
        activeKid: siblingKid,
        keys: [
          { kid: siblingKid, x: jwkSibling.x, d: jwkSibling.d },
          { kid: reusedKid, x: jwk2.x, d: jwk2.d },
        ],
      }),
    };
    await expect(loadSigningKeyset(envMultiConflict)).rejects.toMatchObject({
      code: "esigning_unavailable",
      message: "Signing key kid conflicts with previously persisted public key",
    });
    const siblingRow = await env.DB.prepare(
      "SELECT kid FROM signing_public_keys WHERE kid = ?1",
    )
      .bind(siblingKid)
      .first<{ kid: string }>();
    expect(siblingRow).toBeNull();

    // Original persisted x remains intact and matching config still succeeds after cache reset.
    const stored = await env.DB.prepare(
      "SELECT x FROM signing_public_keys WHERE kid = ?1",
    )
      .bind(reusedKid)
      .first<{ x: string }>();
    expect(stored?.x).toBe(jwk1.x);
    const restoredRes = await reqWithEnv(
      envFirst,
      "/.well-known/oa-signing.json",
    );
    expect(restoredRes.status).toBe(200);
  });

  it("preserves verification of pre-0082 dev-ed25519-1 certificates against /.well-known/oa-signing.json in dev", async () => {
    const devSessionSecret = `legacy-dev-session-${tag}-0123456789abcdef`;
    const devEnv: Env = {
      ...ON_ENV,
      ENVIRONMENT: "dev",
      SIGNING_KEYS_JSON: undefined,
      SESSION_SECRET: devSessionSecret,
    };

    // Reproduce the exact pre-0082 legacy dev-ed25519-1 signing key (SHA-256 of material).
    const material = `oa:esigning:dev-key:v1:${devSessionSecret}`;
    const digest = new Uint8Array(
      await crypto.subtle.digest("SHA-256", enc.encode(material)),
    );
    const pkcs8Prefix = new Uint8Array([
      0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70,
      0x04, 0x22, 0x04, 0x20,
    ]);
    const der = new Uint8Array(pkcs8Prefix.length + digest.length);
    der.set(pkcs8Prefix, 0);
    der.set(digest, pkcs8Prefix.length);
    const legacyPrivateKey = await crypto.subtle.importKey(
      "pkcs8",
      der,
      { name: "Ed25519" },
      false,
      ["sign"],
    );

    const legacyPayload = canonicalJson({
      artifactId,
      version: 1,
      kid: "dev-ed25519-1",
      signedAt: 1700000000000,
    });
    const sigBuf = await crypto.subtle.sign(
      { name: "Ed25519" },
      legacyPrivateKey,
      enc.encode(legacyPayload),
    );
    const legacySignature = btoa(String.fromCharCode(...new Uint8Array(sigBuf)))
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");

    // /.well-known/oa-signing.json in dev includes BOTH the active derived key and legacy dev-ed25519-1.
    const jwksRes = await reqWithEnv(devEnv, "/.well-known/oa-signing.json");
    expect(jwksRes.status).toBe(200);
    const jwks = (await jwksRes.json()) as { keys: PublicSigningJwk[] };
    const legacyKey = jwks.keys.find((k) => k.kid === "dev-ed25519-1");
    expect(legacyKey).toBeDefined();
    expect(Object.keys(legacyKey as PublicSigningJwk).sort()).toEqual([
      "alg",
      "crv",
      "kid",
      "kty",
      "use",
      "x",
    ]);
    expect(
      await verifyCanonicalPayload(
        legacyPayload,
        legacySignature,
        legacyKey as PublicSigningJwk,
      ),
    ).toBe(true);
    // Deduplicated by kid.
    expect(jwks.keys.filter((k) => k.kid === "dev-ed25519-1")).toHaveLength(1);

    // Legacy dev-ed25519-1 is NOT emitted in production.
    const prodJwksRes = await reqWithEnv(
      { ...PROD_ZERO_CONFIG_ENV, SESSION_SECRET: devSessionSecret },
      "/.well-known/oa-signing.json",
    );
    expect(prodJwksRes.status).toBe(200);
    const prodJwks = (await prodJwksRes.json()) as { keys: PublicSigningJwk[] };
    expect(
      prodJwks.keys.find((k) => k.kid === "dev-ed25519-1"),
    ).toBeUndefined();

    // Never overwrites an explicitly configured dev-ed25519-1 key in dev.
    const customKp = (await crypto.subtle.generateKey(
      { name: "Ed25519" },
      true,
      ["sign", "verify"],
    )) as CryptoKeyPair;
    const customPrivJwk = (await crypto.subtle.exportKey(
      "jwk",
      customKp.privateKey,
    )) as JsonWebKey;
    const customDevJwks = await publicSigningJwks({
      ENVIRONMENT: "dev",
      SESSION_SECRET: devSessionSecret,
      SIGNING_KEYS_JSON: JSON.stringify({
        activeKid: "dev-ed25519-1",
        keys: [
          {
            kid: "dev-ed25519-1",
            x: customPrivJwk.x,
            d: customPrivJwk.d,
          },
        ],
      }),
    });
    const configuredDevKeys = customDevJwks.keys.filter(
      (k) => k.kid === "dev-ed25519-1",
    );
    expect(configuredDevKeys).toHaveLength(1);
    expect(configuredDevKeys[0]?.x).toBe(customPrivJwk.x);
  });

  it("fails closed with 503 on signing when all secrets are missing without mutating signer state", async () => {
    const prodOwnerCookie = await sessionCookieFor(
      PROD_ZERO_CONFIG_ENV,
      owner.userId,
    );
    const createRes = await reqWithEnv(
      PROD_ZERO_CONFIG_ENV,
      `/api/v1/artifacts/${artifactId}/signatures`,
      prodOwnerCookie,
      {
        method: "POST",
        body: {
          version: 4,
          parties: [{ name: "Alice NoSecret", email: signerA.email }],
        },
      },
    );
    expect(createRes.status).toBe(201);
    const reqId = ((await createRes.json()) as { request: { id: string } })
      .request.id;

    const signerAUser = await getUser(env, signerA.userId);
    if (!signerAUser) throw new Error("Missing signerA");
    await expect(
      signSignatureRequest(
        PROD_NO_SECRETS_ENV,
        signerAUser,
        "access",
        artifactId,
        reqId,
        { consentAccepted: true, typedLegalName: "Alice NoSecret" },
        {},
      ),
    ).rejects.toMatchObject({ code: "esigning_unavailable" });

    const partyRow = await env.DB.prepare(
      "SELECT status FROM signature_parties WHERE request_id = ?1",
    )
      .bind(reqId)
      .first<{ status: string }>();
    expect(partyRow?.status).toBe("pending");
  });
});

describe("e-signing derived keyset unit behavior", () => {
  it("derives from CONTENT_SIGNING_KEY, falls back to SESSION_SECRET only when unset, and handles missing DB gracefully", async () => {
    const contentOnly = await loadSigningKeyset({
      CONTENT_SIGNING_KEY: "unit-content-secret-0123456789abcdef",
      SESSION_SECRET: "unit-session-secret-0123456789abcdef",
    });
    const contentWithoutSession = await loadSigningKeyset({
      CONTENT_SIGNING_KEY: "unit-content-secret-0123456789abcdef",
    });
    expect(contentOnly.activeKid).toBe(contentWithoutSession.activeKid);
    expect(contentOnly.publicKeys).toEqual(contentWithoutSession.publicKeys);
    expect(contentOnly.activeKid).toMatch(/^oa-ed25519-[0-9a-f]{16}$/);
    expect(contentOnly.activePrivateKey.extractable).toBe(false);

    // Falls back to SESSION_SECRET only when CONTENT_SIGNING_KEY is unset.
    const sessionFallback = await loadSigningKeyset({
      SESSION_SECRET: "unit-session-secret-0123456789abcdef",
    });
    expect(sessionFallback.activeKid).toMatch(/^oa-ed25519-[0-9a-f]{16}$/);
    expect(sessionFallback.activeKid).not.toBe(contentOnly.activeKid);

    // Pure unit sign + verify + publicSigningJwks work without DB bound.
    const signed = await signCanonicalPayload(
      { SESSION_SECRET: "unit-session-secret-0123456789abcdef" },
      { hello: "world", n: 1 },
    );
    const jwks = await publicSigningJwks({
      SESSION_SECRET: "unit-session-secret-0123456789abcdef",
    });
    expect(jwks.keys).toHaveLength(1);
    expect(jwks.keys[0]?.kid).toBe(signed.kid);
    expect(
      await verifyCanonicalPayload(
        signed.canonicalPayload,
        signed.signature,
        jwks.keys[0] as PublicSigningJwk,
      ),
    ).toBe(true);

    // Missing all secrets fails closed with 503 esigning_unavailable.
    await expect(loadSigningKeyset({})).rejects.toMatchObject({
      code: "esigning_unavailable",
    });
  });

  it("avoids repeated D1 writes on hot paths via the per-DB isolate-local cache", async () => {
    resetPersistedSigningKeyCache();
    const run = vi.fn(async () => ({ success: true, meta: { changes: 1 } }));
    const bind = vi.fn(() => ({ run }));
    const prepare = vi.fn(() => ({ bind }));
    const mockDb = { prepare } as unknown as D1Database;

    const unitEnv = {
      DB: mockDb,
      CONTENT_SIGNING_KEY: "hot-path-secret-0123456789abcdef",
    };

    const first = await loadSigningKeyset(unitEnv);
    const second = await loadSigningKeyset(unitEnv);
    const third = await loadSigningKeyset(unitEnv);

    expect(first.activeKid).toBe(second.activeKid);
    expect(second.activeKid).toBe(third.activeKid);
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("scopes persisted public-key dedup cache per D1 binding so two distinct DBs both persist the same key", async () => {
    const makeInMemorySigningDb = () => {
      const rows = new Map<
        string,
        { kid: string; x: string; created_at: number }
      >();
      const prepare = vi.fn((sql: string) => ({
        bind: (...args: unknown[]) => ({
          run: async () => {
            if (sql.startsWith("INSERT OR IGNORE INTO signing_public_keys")) {
              const [kid, x, createdAt] = args as [string, string, number];
              if (rows.has(kid)) {
                return { success: true, meta: { changes: 0 } };
              }
              rows.set(kid, { kid, x, created_at: createdAt });
              return { success: true, meta: { changes: 1 } };
            }
            throw new Error(`Unexpected run SQL: ${sql}`);
          },
          first: async () => {
            if (sql.startsWith("SELECT x FROM signing_public_keys")) {
              const [kid] = args as [string];
              const row = rows.get(kid);
              return row ? { x: row.x } : null;
            }
            throw new Error(`Unexpected first SQL: ${sql}`);
          },
        }),
      }));
      return {
        db: { prepare } as unknown as D1Database,
        rows,
        prepare,
      };
    };

    const dbA = makeInMemorySigningDb();
    const dbB = makeInMemorySigningDb();
    const sharedSecret = "multi-db-shared-secret-0123456789abcdef";

    const keyA = await loadSigningKeyset({
      DB: dbA.db,
      CONTENT_SIGNING_KEY: sharedSecret,
    });
    const keyB = await loadSigningKeyset({
      DB: dbB.db,
      CONTENT_SIGNING_KEY: sharedSecret,
    });

    expect(keyA.activeKid).toBe(keyB.activeKid);
    // Both distinct D1 instances persisted the key into their own signing_public_keys table!
    expect(dbA.rows.get(keyA.activeKid)?.x).toBe(keyA.publicKeys[0]?.x);
    expect(dbB.rows.get(keyB.activeKid)?.x).toBe(keyB.publicKeys[0]?.x);
    expect(dbA.prepare).toHaveBeenCalledTimes(1);
    expect(dbB.prepare).toHaveBeenCalledTimes(1);

    // Subsequent calls against each DB still hit their own per-DB cache (no extra writes).
    await loadSigningKeyset({ DB: dbA.db, CONTENT_SIGNING_KEY: sharedSecret });
    await loadSigningKeyset({ DB: dbB.db, CONTENT_SIGNING_KEY: sharedSecret });
    expect(dbA.prepare).toHaveBeenCalledTimes(1);
    expect(dbB.prepare).toHaveBeenCalledTimes(1);
  });
});
