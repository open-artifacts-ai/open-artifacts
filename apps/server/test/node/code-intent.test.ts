import { describe, expect, it } from "vitest";
import { matchesLink, sameCodeIntent } from "../../src/auth/code-intent.js";

describe("pending code intent", () => {
  const plain = {};
  const legacy = { lk: 1 as const };
  const link = { lk: 1 as const, lb: "binding-a" };
  const other = { ...link, lb: "binding-b" };

  it("keeps a request only for the same operation and identity", () => {
    expect(sameCodeIntent(plain, plain)).toBe(true);
    expect(sameCodeIntent(link, link)).toBe(true);
    for (const [a, b] of [
      [plain, link],
      [link, plain],
      [link, other],
    ] as const)
      expect(sameCodeIntent(a, b)).toBe(false);
  });

  it("verifies the pending link only with the original mailbox and binding", async () => {
    const email = "member@example.test";
    const original = { e: email, binding: "binding-a" };
    const bind = async (proof: typeof original) => proof.binding;
    expect(await matchesLink(link, email, original, bind)).toBe(true);
    for (const proof of [
      null,
      { ...original, e: "other@example.test" },
      { ...original, binding: "binding-b" },
    ])
      expect(await matchesLink(link, email, proof, bind)).toBe(false);
    expect(await matchesLink(legacy, email, original, bind)).toBe(false);
  });

  it("requires a fresh request after an unbound legacy link", () => {
    for (const next of [legacy, plain, link])
      expect(sameCodeIntent(legacy, next)).toBe(false);
  });
});
