import { describe, expect, it } from "vitest";
import { findSecrets, hasSecret, maskSecrets } from "../src/secret-scan.js";

// Fakes, joined at run time so no scanner mistakes this file for a leak.
const j = (...p: string[]) => p.join("");
const KEYS: Record<string, string> = {
  anthropic_key: j("sk-", "ant-", "api03-abcDEF1234567890abcd"),
  api_key: j("sk-", "proj-abcDEF1234567890abcdef"),
  github_token: j("gh", "p_abcdefghijklmnopqrstuvwxyz0123456789"),
  gitlab_token: j("gl", "pat-abcDEF1234567890abcd"),
  slack_token: j("xo", "xb-1234567890-abcdefghij"),
  aws_key: j("AK", "IAABCDEFGHIJKLMNOP"),
  google_key: j("AI", `za${"a1B2c3D4e5".repeat(3)}abcde`),
  stripe_key: j("sk_", "live_abcdefghijklmnop1234"),
  npm_token: j("np", `m_${"a1b2c3".repeat(6)}`),
  oa_token: j("oa_", "pat_abcdefgh12345678"),
  jwt: j("ey", "JhbGciOiJIUzI1NiJ9.ey", "JzdWIiOiIxMjM0NTY3.c2lnbmF0dXJl"),
};

describe("secret scan (#5643)", () => {
  it.each(Object.entries(KEYS))("masks a %s inside a sentence", (type, key) => {
    const r = maskSecrets(`Use ${key} for deploys.`);
    expect(r).toEqual({
      text: `Use [REDACTED:${type}] for deploys.`,
      count: 1,
    });
  });

  it("masks a PEM block, closed or clipped", () => {
    const head = j("-----BEGIN RSA PRIVATE", " KEY-----");
    const tail = j("-----END RSA PRIVATE", " KEY-----");
    expect(maskSecrets(`a ${head}\nMIIabc\n${tail} b`).text).toBe(
      "a [REDACTED:private_key] b",
    );
    expect(maskSecrets(`a ${head}\nMIIabc`).text).toBe(
      "a [REDACTED:private_key]",
    );
  });

  it("keeps the words around a value it masks", () => {
    expect(maskSecrets("postgres://app:hunter2@db.test/x").text).toBe(
      "postgres://[REDACTED:url_credentials]db.test/x",
    );
    expect(maskSecrets('API_KEY="abcd1234efgh5678"').text).toBe(
      'API_KEY="[REDACTED:secret_value]"',
    );
    expect(maskSecrets("Authorization: Bearer abcdefghij1234567890").text).toBe(
      "Authorization: Bearer [REDACTED:bearer_token]",
    );
  });

  it("leaves ordinary prose, links, paths and our own markers alone", () => {
    for (const s of [
      "Prefer pnpm. Never use npm in this repo.",
      "The token: ask the owner before rotating it.",
      "See https://example.com/docs?page=2 and git@github.com:acme/app.git",
      "Run sk-learn-style-estimators-in-notebooks first.",
      "password: [REDACTED:secret_value]",
      "commit 42cb937a3c0f fixed src/auth/token.ts:120",
    ])
      expect(findSecrets(s), s).toEqual([]);
  });

  it("is stable: masked text holds no secret", () => {
    const all = Object.values(KEYS).join(" and ");
    const once = maskSecrets(all);
    expect(once.count).toBe(Object.keys(KEYS).length);
    expect(hasSecret(once.text)).toBe(false);
  });

  it("stays linear on hostile input", () => {
    const begin = j("-----BEGIN PRIVATE", " KEY-----");
    for (const s of [
      "sk-".repeat(20_000),
      "a:".repeat(30_000),
      `https://${"a".repeat(60_000)}`,
      `token=${"a".repeat(60_000)}`,
      begin.repeat(2_000),
    ]) {
      const at = performance.now();
      maskSecrets(s);
      expect(performance.now() - at).toBeLessThan(1_000);
    }
  });
});
