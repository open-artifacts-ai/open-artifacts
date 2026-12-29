import { describe, expect, it } from "vitest";
import type { Env } from "../../src/env.js";
import { validateHostedEnv } from "../../src/hosted-env.js";

const VALID_BROKER_KEY =
  "MC4CAQAwBQYDK2VwBCIEIAABAgMEBQYHCAkKCwwNDg8QERITFBUWFxgZGhscHR4f";
const VALID_DIR_TOKEN_KEY = "0123456789abcdef0123456789abcdef";

function validHostedEnv(overrides: Partial<Env> = {}): Partial<Env> {
  return {
    HOSTED: "1",
    INSTALL_ID: "inst-123",
    AUTH_PROVIDERS: "google,email",
    AUTH_DOMAINS: "example.com",
    GOOGLE_CLIENT_ID: "cid.apps.googleusercontent.com",
    AUTH_BROKER_URL: "https://auth.hosted.example",
    BROKER_SIGNING_KEY: VALID_BROKER_KEY,
    OPTOUT_PLATFORM: "on",
    OPTOUT_HASH_KEY: "optout-hash-secret",
    OPTOUT_UNSUBSCRIBE_URL: "https://signup.hosted.example/unsubscribe",
    DIRECTORY_BROKER_URL: "https://directory.hosted.example",
    DIRECTORY_TOKEN_KEY: VALID_DIR_TOKEN_KEY,
    ...overrides,
  };
}

describe("validateHostedEnv", () => {
  it("returns empty array when HOSTED is not 1", () => {
    expect(
      validateHostedEnv({
        OPTOUT_PLATFORM: "on",
        AUTH_PROVIDERS: "google",
        DIRECTORY_BROKER_URL: "http://not-https",
      }),
    ).toEqual([]);
  });

  it("returns empty array for a fully valid hosted env", () => {
    expect(validateHostedEnv(validHostedEnv())).toEqual([]);
  });

  it("returns empty array for a minimal hosted env with access-only and no optout/directory", () => {
    expect(
      validateHostedEnv({
        HOSTED: "1",
        AUTH_PROVIDERS: "access",
      }),
    ).toEqual([]);
  });

  describe("OPTOUT_PLATFORM=on (#689 regression)", () => {
    it("fails when BROKER_SIGNING_KEY is missing", () => {
      const errs = validateHostedEnv(
        validHostedEnv({
          AUTH_PROVIDERS: "access",
          DIRECTORY_BROKER_URL: undefined,
          BROKER_SIGNING_KEY: undefined,
        }),
      );
      expect(errs).toContain("OPTOUT_PLATFORM=on requires BROKER_SIGNING_KEY");
    });

    it("fails when BROKER_SIGNING_KEY is not a valid PKCS#8 Ed25519 key", () => {
      const errs = validateHostedEnv(
        validHostedEnv({
          AUTH_PROVIDERS: "access",
          DIRECTORY_BROKER_URL: undefined,
          BROKER_SIGNING_KEY: "not-a-valid-key",
        }),
      );
      expect(errs).toContain(
        "OPTOUT_PLATFORM=on requires BROKER_SIGNING_KEY to be a valid PKCS#8 Ed25519 key",
      );
    });

    it("accepts surrounding whitespace on BROKER_SIGNING_KEY for opt-out-only installs (matching hosted-optout.ts)", () => {
      const errs = validateHostedEnv({
        HOSTED: "1",
        AUTH_PROVIDERS: "access",
        OPTOUT_PLATFORM: "on",
        BROKER_SIGNING_KEY: `  ${VALID_BROKER_KEY}\n`,
        OPTOUT_HASH_KEY: "optout-hash-secret",
        OPTOUT_UNSUBSCRIBE_URL: "https://signup.hosted.example/unsubscribe",
      });
      expect(errs).toEqual([]);
    });

    it("fails when OPTOUT_HASH_KEY is missing", () => {
      const errs = validateHostedEnv(
        validHostedEnv({ OPTOUT_HASH_KEY: undefined }),
      );
      expect(errs).toContain("OPTOUT_PLATFORM=on requires OPTOUT_HASH_KEY");
    });

    it("fails when OPTOUT_UNSUBSCRIBE_URL is missing", () => {
      const errs = validateHostedEnv(
        validHostedEnv({ OPTOUT_UNSUBSCRIBE_URL: undefined }),
      );
      expect(errs).toContain(
        "OPTOUT_PLATFORM=on requires OPTOUT_UNSUBSCRIBE_URL",
      );
    });

    it("fails when OPTOUT_UNSUBSCRIBE_URL is not https or has query/fragment", () => {
      for (const bad of [
        "http://signup.hosted.example/unsubscribe",
        "https://signup.hosted.example/unsubscribe?x=1",
        "https://signup.hosted.example/unsubscribe#frag",
        "not-a-url",
      ]) {
        const errs = validateHostedEnv(
          validHostedEnv({ OPTOUT_UNSUBSCRIBE_URL: bad }),
        );
        expect(errs, bad).toContain(
          "OPTOUT_PLATFORM=on requires OPTOUT_UNSUBSCRIBE_URL to be an https URL without query or fragment",
        );
      }
    });

    it("reports all three missing fields when OPTOUT_PLATFORM=on has none set", () => {
      const errs = validateHostedEnv({
        HOSTED: "1",
        AUTH_PROVIDERS: "access",
        OPTOUT_PLATFORM: "on",
      });
      expect(errs).toEqual([
        "OPTOUT_PLATFORM=on requires BROKER_SIGNING_KEY",
        "OPTOUT_PLATFORM=on requires OPTOUT_HASH_KEY",
        "OPTOUT_PLATFORM=on requires OPTOUT_UNSUBSCRIBE_URL",
      ]);
    });
  });

  describe("AUTH_PROVIDERS includes google", () => {
    it("fails when GOOGLE_CLIENT_ID is missing", () => {
      const errs = validateHostedEnv(
        validHostedEnv({ GOOGLE_CLIENT_ID: undefined }),
      );
      expect(errs).toContain(
        "AUTH_PROVIDERS includes google: requires GOOGLE_CLIENT_ID",
      );
    });

    it("fails when AUTH_BROKER_URL is missing", () => {
      const errs = validateHostedEnv(
        validHostedEnv({ AUTH_BROKER_URL: undefined }),
      );
      expect(errs).toContain(
        "AUTH_PROVIDERS includes google: requires AUTH_BROKER_URL under HOSTED=1",
      );
    });

    it("fails when AUTH_BROKER_URL is not https", () => {
      const errs = validateHostedEnv(
        validHostedEnv({ AUTH_BROKER_URL: "http://auth.hosted.example" }),
      );
      expect(errs).toContain(
        "AUTH_PROVIDERS includes google: AUTH_BROKER_URL must be a valid https URL",
      );
    });

    it("fails when INSTALL_ID is missing", () => {
      const errs = validateHostedEnv(
        validHostedEnv({
          DIRECTORY_BROKER_URL: undefined,
          INSTALL_ID: undefined,
        }),
      );
      expect(errs).toContain(
        "AUTH_PROVIDERS includes google: requires INSTALL_ID for broker transport",
      );
    });

    it("fails when BROKER_SIGNING_KEY is missing or malformed", () => {
      const missing = validateHostedEnv(
        validHostedEnv({
          OPTOUT_PLATFORM: undefined,
          DIRECTORY_BROKER_URL: undefined,
          BROKER_SIGNING_KEY: undefined,
        }),
      );
      expect(missing).toContain(
        "AUTH_PROVIDERS includes google: requires BROKER_SIGNING_KEY",
      );

      const bad = validateHostedEnv(
        validHostedEnv({
          OPTOUT_PLATFORM: undefined,
          DIRECTORY_BROKER_URL: undefined,
          BROKER_SIGNING_KEY: "bad",
        }),
      );
      expect(bad).toContain(
        "AUTH_PROVIDERS includes google: BROKER_SIGNING_KEY must be a valid PKCS#8 Ed25519 key",
      );
    });
  });

  describe("sign-in provider secrets guard under HOSTED=1 (#3087)", () => {
    it("allows public provider client IDs under HOSTED=1", () => {
      expect(
        validateHostedEnv(
          validHostedEnv({
            MICROSOFT_CLIENT_ID: "ms-cid",
            GITHUB_CLIENT_ID: "gh-cid",
            APPLE_CLIENT_ID: "com.openartifacts.signin",
          }),
        ),
      ).toEqual([]);
    });

    it("forbids direct sign-in provider secrets under HOSTED=1", () => {
      for (const secretOverride of [
        { MICROSOFT_CLIENT_SECRET: "ms-sec" },
        { GITHUB_CLIENT_SECRET: "gh-sec" },
        { APPLE_CLIENT_SECRET: "ap-sec" },
        { APPLE_PRIVATE_KEY: "-----BEGIN PRIVATE KEY-----\nabc" },
      ] as Partial<Env>[]) {
        expect(
          validateHostedEnv(validHostedEnv(secretOverride)),
          JSON.stringify(secretOverride),
        ).toContain(
          "HOSTED=1 forbids direct sign-in provider secrets (MICROSOFT_CLIENT_SECRET / GITHUB_CLIENT_SECRET / APPLE_CLIENT_SECRET / APPLE_PRIVATE_KEY); use AUTH_BROKER_URL",
        );
      }
    });
  });

  describe("DIRECTORY_BROKER_URL rules", () => {
    it("forbids direct Google directory credentials under HOSTED=1", () => {
      const errsId = validateHostedEnv(
        validHostedEnv({ GOOGLE_DIRECTORY_CLIENT_ID: "dir-cid" }),
      );
      expect(errsId).toContain(
        "HOSTED=1 forbids direct directory credentials (GOOGLE_DIRECTORY_CLIENT_ID / GOOGLE_DIRECTORY_CLIENT_SECRET); use DIRECTORY_BROKER_URL",
      );

      const errsSecret = validateHostedEnv(
        validHostedEnv({ GOOGLE_DIRECTORY_CLIENT_SECRET: "dir-secret" }),
      );
      expect(errsSecret).toContain(
        "HOSTED=1 forbids direct directory credentials (GOOGLE_DIRECTORY_CLIENT_ID / GOOGLE_DIRECTORY_CLIENT_SECRET); use DIRECTORY_BROKER_URL",
      );
    });

    it("fails when DIRECTORY_BROKER_URL is not https", () => {
      const errs = validateHostedEnv(
        validHostedEnv({ DIRECTORY_BROKER_URL: "http://dir.hosted.example" }),
      );
      expect(errs).toContain("DIRECTORY_BROKER_URL must be a valid https URL");
    });

    it("accepts DIRECTORY_BROKER_URL sharing origin with AUTH_BROKER_URL (matching directory/transport.ts)", () => {
      const errs = validateHostedEnv(
        validHostedEnv({
          AUTH_BROKER_URL: "https://broker.hosted.example",
          DIRECTORY_BROKER_URL: "https://broker.hosted.example/dir",
        }),
      );
      expect(errs).toEqual([]);
    });

    it("fails when DIRECTORY_BROKER_URL is set without a valid AUTH_DOMAINS entry", () => {
      for (const domains of [undefined, "", "   ", "not a domain"]) {
        const errs = validateHostedEnv(
          validHostedEnv({ AUTH_DOMAINS: domains }),
        );
        expect(errs, String(domains)).toContain(
          "DIRECTORY_BROKER_URL requires AUTH_DOMAINS with at least one valid domain",
        );
      }
    });

    it("fails when DIRECTORY_TOKEN_KEY is missing or too short", () => {
      const missing = validateHostedEnv(
        validHostedEnv({ DIRECTORY_TOKEN_KEY: undefined }),
      );
      expect(missing).toContain(
        "DIRECTORY_BROKER_URL requires DIRECTORY_TOKEN_KEY (32+ characters)",
      );

      const short = validateHostedEnv(
        validHostedEnv({ DIRECTORY_TOKEN_KEY: "too-short" }),
      );
      expect(short).toContain(
        "DIRECTORY_BROKER_URL requires DIRECTORY_TOKEN_KEY (32+ characters)",
      );
    });

    it("fails when INSTALL_ID or BROKER_SIGNING_KEY is missing for DIRECTORY_BROKER_URL", () => {
      const errs = validateHostedEnv({
        HOSTED: "1",
        AUTH_PROVIDERS: "access",
        AUTH_DOMAINS: "example.com",
        DIRECTORY_BROKER_URL: "https://directory.hosted.example",
        DIRECTORY_TOKEN_KEY: VALID_DIR_TOKEN_KEY,
      });
      expect(errs).toEqual([
        "DIRECTORY_BROKER_URL requires INSTALL_ID",
        "DIRECTORY_BROKER_URL requires BROKER_SIGNING_KEY",
      ]);
    });
  });

  describe("REVIEWER_LOGIN_* (#5661 Deliverable 3)", () => {
    const VALID_HASH =
      "pbkdf2_sha256$100000$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

    it("accepts a valid reviewer email and PBKDF2 hash distinct from OWNER_EMAIL", () => {
      const errs = validateHostedEnv(
        validHostedEnv({
          OWNER_EMAIL: "owner@example.com",
          REVIEWER_LOGIN_EMAIL: "reviewer@sandbox.example",
          REVIEWER_LOGIN_PASSWORD_HASH: VALID_HASH,
        }),
      );
      expect(errs).toEqual([]);
    });

    it("rejects partial reviewer login configuration", () => {
      expect(
        validateHostedEnv(
          validHostedEnv({
            REVIEWER_LOGIN_EMAIL: "reviewer@sandbox.example",
            REVIEWER_LOGIN_PASSWORD_HASH: undefined,
          }),
        ),
      ).toContain("REVIEWER_LOGIN_EMAIL requires REVIEWER_LOGIN_PASSWORD_HASH");
      expect(
        validateHostedEnv(
          validHostedEnv({
            REVIEWER_LOGIN_EMAIL: undefined,
            REVIEWER_LOGIN_PASSWORD_HASH: VALID_HASH,
          }),
        ),
      ).toContain("REVIEWER_LOGIN_PASSWORD_HASH requires REVIEWER_LOGIN_EMAIL");
    });

    it("rejects REVIEWER_LOGIN_EMAIL matching OWNER_EMAIL or invalid hash format", () => {
      expect(
        validateHostedEnv(
          validHostedEnv({
            OWNER_EMAIL: "owner@example.com",
            REVIEWER_LOGIN_EMAIL: "OWNER@example.com",
            REVIEWER_LOGIN_PASSWORD_HASH: VALID_HASH,
          }),
        ),
      ).toContain("REVIEWER_LOGIN_EMAIL must not equal OWNER_EMAIL");
      expect(
        validateHostedEnv(
          validHostedEnv({
            OWNER_EMAIL: "owner@example.com",
            REVIEWER_LOGIN_EMAIL: "reviewer@sandbox.example",
            REVIEWER_LOGIN_PASSWORD_HASH: "not-a-valid-hash",
          }),
        ),
      ).toContain(
        "REVIEWER_LOGIN_PASSWORD_HASH must be a valid pbkdf2_sha256$100000$<salt>$<key> hash",
      );
    });
  });
});
