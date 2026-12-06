import { env } from "cloudflare:workers";
import { newId } from "@oa/shared";
import { beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createPat } from "../src/auth/pat.js";
import type { Env } from "../src/env.js";
import {
  type PublicSigningJwk,
  verifyCanonicalPayload,
} from "../src/esigning/keys.js";
import { publish } from "../src/services/artifacts.js";
import { putShare } from "../src/services/shares.js";
import { getUser } from "../src/services/users.js";
import { api, login } from "./helpers.js";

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

    // 6. Fetch certificate and verify offline with /.well-known/oa-signing.json public JWK!
    const certRes = await reqWithEnv(
      ON_ENV,
      `/api/v1/artifacts/${artifactId}/signatures/${reqV3Id}/certificate`,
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

  it("supports withdraw (owner-only while pending) and decline (human session invited party)", async () => {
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

    // Non-owner viewer cannot withdraw (404 from authorize("delete")).
    const viewerWithdraw = await reqWithEnv(
      ON_ENV,
      `/api/v1/artifacts/${artifactId}/signatures/${reqW.id}/withdraw`,
      signerA.cookie,
      { method: "POST" },
    );
    expect(viewerWithdraw.status).toBe(404);

    // Owner withdraws while pending.
    const ownerWithdraw = await reqWithEnv(
      ON_ENV,
      `/api/v1/artifacts/${artifactId}/signatures/${reqW.id}/withdraw`,
      owner.cookie,
      { method: "POST" },
    );
    expect(ownerWithdraw.status).toBe(200);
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
});
