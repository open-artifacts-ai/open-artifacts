import { env } from "cloudflare:workers";
import { newId } from "@oa/shared";
import { beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createPat } from "../src/auth/pat.js";
import type { Env } from "../src/env.js";
import {
  canonicalJson,
  type PublicSigningJwk,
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

const PROD_NO_KEYS_ENV: Env = {
  ...(env as object),
  ENVIRONMENT: "production",
  SIGNING_KEYS_JSON: undefined,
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
  const req = new Request(`http://app.localhost${path}`, {
    method: opts.method ?? "GET",
    headers,
    body,
  });
  return app.fetch(req, targetEnv);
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

  it("fails closed with 503 in production when SIGNING_KEYS_JSON is missing", async () => {
    const res = await reqWithEnv(
      PROD_NO_KEYS_ENV,
      "/.well-known/oa-signing.json",
    );
    expect(res.status).toBe(503);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("esigning_unavailable");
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
    expect(json.keys).toHaveLength(1);
    expect(json.keys[0]).toEqual({
      kty: "OKP",
      crv: "Ed25519",
      kid: "prod-k1",
      x: privJwk.x,
      use: "sig",
      alg: "EdDSA",
    });
    expect("d" in (json.keys[0] ?? {})).toBe(false);
    expect(text).not.toContain(privJwk.d as string);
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
});
