import { describe, expect, it } from "vitest";
import { redactText } from "../src/index.ts";

// Assembled at run time so no scanner reads this file as a leak.
const j = (...parts: string[]) => parts.join("");
const RANDOM = j("q7Zr2Lm9", "Xv4Tb8Nc1Kd6", "Hf3Wj5Ys0Pa");

const secrets: [string, string][] = [
  ["github pat", j("ghp_", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8")],
  ["github fine-grained", j("github_", "pat_11ABCDEFG0abcdefghij_klmnop1234")],
  ["gitlab", j("glpat-", "xY12zW34vU56tS78rQ90")],
  ["aws access key", j("AKIA", "IOSFODNN7EXAMPLE")],
  ["stripe live", j("sk_", "live_51H8abcdEFGHijklMNOPqrst")],
  ["stripe webhook", j("whsec_", "a1B2c3D4e5F6g7H8i9J0k1L2")],
  ["openai", j("sk-", "proj-Ab12Cd34Ef56Gh78Ij90Kl12Mn34")],
  ["anthropic", j("sk-", "ant-api03-Ab12Cd34Ef56Gh78Ij90")],
  ["google", j("AIza", "SyA1234567890abcdefghijklmnopqrstu")],
  ["slack", j("xox", "b-123456789012-abcdefABCDEF")],
  ["npm", j("npm_", "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8")],
  ["open artifacts", j("oa_", "pat_shortish12345")],
  [
    "jwt",
    j("eyJhbGciOiJIUzI1NiJ9", ".eyJzdWIiOiIxIn0", ".dBjftJeZ4CVP-mB92K27u"),
  ],
  ["random token", RANDOM],
  ["hex token", j("9f86d081884c7d659a2f", "eaa0c55ad015a3bf4f1b")],
];

describe("redactText", () => {
  it.each(secrets)("removes a %s anywhere in prose", (_name, secret) => {
    const out = redactText(`please use ${secret} for this, ok?`);
    expect(out.text).not.toContain(secret);
    expect(out.text).toContain("[REDACTED:");
    expect(out.count).toBeGreaterThan(0);
  });

  it.each([
    [
      "bearer header",
      j("Authorization: Bearer ", "abc.def-123"),
      "abc.def-123",
    ],
    ["basic header", j("Basic ", "dXNlcjpwYXNz"), "dXNlcjpwYXNz"],
    ["db url", "postgres://admin:hunter2!@db.internal:5432/app", "hunter2!"],
    ["url token only", "https://tokenvalue@host.example/x", "tokenvalue"],
    ["query token", "https://x.example/p?token=abc123&x=1", "abc123"],
    ["env line", "DATABASE_PASSWORD=correct-horse", "correct-horse"],
    ["export line", "export API_KEY='letmein99'", "letmein99"],
    ["json field", '{"client_secret": "shh-value"}', "shh-value"],
    ["yaml field", "password: swordfish", "swordfish"],
    ["spoken", "the password is swordfish42", "swordfish42"],
    ["azure", "AccountKey=abc+def/ghi==;Endpoint=x", "abc+def/ghi"],
    ["cli flag", "run it with --token s3cr3tvalue", "s3cr3tvalue"],
  ])("removes a %s", (_name, input, raw) => {
    expect(redactText(input).text).not.toContain(raw);
  });

  it("removes a whole PEM block, even when it is cut off", () => {
    const body = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC";
    const begin = j("-----BEGIN ", "RSA PRIVATE KEY-----");
    const end = j("-----END ", "RSA PRIVATE KEY-----");
    const whole = redactText(`a\n${begin}\n${body}\n${end}\nz`).text;
    expect(whole).toBe("a\n[REDACTED:private_key]\nz");
    expect(redactText(`${begin}\n${body}`).text).not.toContain(body);
  });

  it("anonymizes home folders on all three systems", () => {
    const out = redactText(
      "/home/jdoe/code/x /Users/Jane.Doe/y C:\\Users\\jdoe\\z /home/jdoe -home-jdoe-code",
    ).text;
    expect(out).not.toMatch(/jdoe|Jane/);
    expect(out).toContain("~/code/x");
    expect(out).toContain("~/y");
  });

  it("scrubs emails and phone numbers unless asked not to", () => {
    const text = "mail jo@example.com or call +1 (415) 555-0134";
    expect(redactText(text).text).toBe(
      "mail [REDACTED:email] or call [REDACTED:phone]",
    );
    expect(redactText(text, { pii: false }).text).toBe(text);
  });

  it("leaves ordinary writing and code names alone", () => {
    const text =
      "Never edit packages/bus-cli/src/commands/status-view.ts; prefer useOptimisticUpdatesInTheFrontend since 2026-12-22 (v0.617.1).";
    expect(redactText(text)).toMatchObject({ text, count: 0 });
  });

  // A pattern that backtracks over the whole string outlives the test timeout.
  it.each(["a", "a.", "A1-", "x:", "token", "<a ", "-----BEGIN "])(
    "stays fast on a very long run of %j",
    (piece) => {
      expect(() =>
        redactText(piece.repeat(100_000 / piece.length)),
      ).not.toThrow();
    },
  );

  it("is stable when run twice", () => {
    const once = redactText(`API_KEY=${RANDOM} and ${secrets[0]?.[1]}`).text;
    expect(redactText(once).text).toBe(once);
  });
});
