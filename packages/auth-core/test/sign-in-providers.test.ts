import { exportPKCS8, generateKeyPair, jwtVerify } from "jose";
import { describe, expect, it } from "vitest";
import {
  APPLE_CLIENT_SECRET_TTL_S,
  APPLE_ISSUER,
  BROKER_SIGN_IN_PROVIDERS,
  brokerSignInRedeemRequest,
  connectorBrokerStateDomain,
  flowHash,
  isBrokerSignInProvider,
  keyId,
  parseGithubProfile,
  pkceChallenge,
  publicFromPkcs8,
  signAppleClientSecret,
  signInBrokerPaths,
  signInBrokerStateDomain,
  verifyRequest,
} from "../src/index.js";

const pk = (fill: number) =>
  Buffer.concat([
    Buffer.from("302e020100300506032b657004220420", "hex"),
    Buffer.alloc(32, fill),
  ]).toString("base64url");

describe("sign-in providers (@oa/auth-core)", () => {
  it("recognizes only github, microsoft, and apple as broker sign-in providers", () => {
    for (const p of BROKER_SIGN_IN_PROVIDERS) {
      expect(isBrokerSignInProvider(p)).toBe(true);
      expect(signInBrokerPaths(p)).toEqual({
        authorize: `/${p}/authorize`,
        callback: `/${p}/callback`,
        redeem: `/${p}/redeem`,
        installCallback: `/auth/callback/${p}`,
      });
    }
    expect(isBrokerSignInProvider("google")).toBe(false);
    expect(isBrokerSignInProvider("slack")).toBe(false);
    expect(isBrokerSignInProvider(undefined)).toBe(false);
  });

  it("assigns distinct broker state domains across providers and connectors", () => {
    const domains = [
      ...BROKER_SIGN_IN_PROVIDERS.map(signInBrokerStateDomain),
      connectorBrokerStateDomain("github"),
      connectorBrokerStateDomain("slack"),
    ];
    expect(new Set(domains).size).toBe(domains.length);
  });

  it("signs Ed25519 redeem requests bound strictly to each provider's redeem path", async () => {
    const key = pk(41);
    const x = await publicFromPkcs8(key);
    const expectedKid = await keyId(x);
    const now = 1_700_000_000_000;

    for (const p of BROKER_SIGN_IN_PROVIDERS) {
      const req = await brokerSignInRedeemRequest(
        {
          url: "https://auth.hosted.test",
          installId: "i12345678901",
          signingKey: key,
        },
        p,
        { code: "code-1", verifier: "ver-1", nonce: "nonce-1", bstate: "bs-1" },
        now,
      );
      expect(req.method).toBe("POST");
      expect(req.url).toBe(`https://auth.hosted.test/${p}/redeem`);
      const kid = req.headers.get("x-oa-kid") ?? "";
      const sig = req.headers.get("x-oa-sig") ?? "";
      const body = await req.text();
      expect(kid).toBe(expectedKid);
      expect(JSON.parse(body)).toEqual({
        install: "i12345678901",
        code: "code-1",
        verifier: "ver-1",
        ts: now,
        bstate: "bs-1",
        h: await flowHash("nonce-1", await pkceChallenge("ver-1")),
      });
      // Verifies on its own path only; never on Google or another provider.
      expect(await verifyRequest(x, `/${p}/redeem`, kid, body, sig)).toBe(true);
      expect(await verifyRequest(x, "/google/redeem", kid, body, sig)).toBe(
        false,
      );
      for (const other of BROKER_SIGN_IN_PROVIDERS) {
        if (other !== p) {
          expect(
            await verifyRequest(x, `/${other}/redeem`, kid, body, sig),
          ).toBe(false);
        }
      }
    }
  });

  it("signs Apple ES256 client_secret JWTs and passes through static secrets", async () => {
    expect(
      await signAppleClientSecret("com.example.signin", {
        kind: "static",
        value: "static-secret",
      }),
    ).toBe("static-secret");

    const kp = await generateKeyPair("ES256", { extractable: true });
    const pem = await exportPKCS8(kp.privateKey);
    const nowSec = Math.floor(Date.now() / 1000);
    const jwt = await signAppleClientSecret(
      "com.example.signin",
      {
        kind: "jwt",
        teamId: "TEAM123456",
        keyId: "KEY1234567",
        privateKey: pem,
      },
      nowSec,
    );
    const verified = await jwtVerify(jwt, kp.publicKey, {
      algorithms: ["ES256"],
      issuer: "TEAM123456",
      subject: "com.example.signin",
      audience: APPLE_ISSUER,
    });
    expect(verified.protectedHeader.kid).toBe("KEY1234567");
    expect(verified.payload.iat).toBe(nowSec);
    expect(verified.payload.exp).toBe(nowSec + APPLE_CLIENT_SECRET_TTL_S);
  });

  it("parses GitHub profile with primary+verified email only and ignores unverified/secondary/profile emails", () => {
    const ok = parseGithubProfile(
      { id: 4242, name: "  Ada Lovelace  ", email: "profile-only@example.com" },
      [
        { email: "secondary@example.com", primary: false, verified: true },
        { email: "Ada@Example.com", primary: true, verified: true },
      ],
    );
    expect(ok).toEqual({
      ok: true,
      profile: {
        subject: "4242",
        email: "ada@example.com",
        name: "Ada Lovelace",
      },
    });

    // Primary unverified + secondary verified -> rejected.
    expect(
      parseGithubProfile({ id: 4242, email: "profile@example.com" }, [
        { email: "primary@example.com", primary: true, verified: false },
        { email: "secondary@example.com", primary: false, verified: true },
      ]),
    ).toEqual({ ok: false, reason: "email_unverified" });

    // Non-positive or non-integer id -> claims failure.
    expect(
      parseGithubProfile({ id: 0 }, [
        { email: "a@example.com", primary: true, verified: true },
      ]),
    ).toEqual({ ok: false, reason: "claims" });
    expect(
      parseGithubProfile({ id: "4242" }, [
        { email: "a@example.com", primary: true, verified: true },
      ]),
    ).toEqual({ ok: false, reason: "claims" });
    expect(parseGithubProfile({ id: 4242 }, null)).toEqual({
      ok: false,
      reason: "claims",
    });
  });
});
