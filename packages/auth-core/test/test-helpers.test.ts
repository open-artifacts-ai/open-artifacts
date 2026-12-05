import { describe, expect, it } from "vitest";
import { makeTestIdentity as makeFromRoot } from "../src/index.js";
import { makeTestIdentity } from "../src/test-helpers.js";

describe("makeTestIdentity", () => {
  it("returns safe defaults including emailVerified: true", () => {
    const id = makeTestIdentity();
    expect(id).toEqual({
      provider: "google",
      subject: "test-subject",
      email: "user@example.com",
      emailVerified: true,
      name: "Test User",
      tenant: "example.com",
    });
  });

  it("applies overrides cleanly", () => {
    const id = makeTestIdentity({
      provider: "access",
      email: "alice@acme.test",
      emailVerified: false,
      tenant: null,
      hd: "acme.test",
      bound: "email",
      authTime: 1_700_000_000_000,
    });
    expect(id).toEqual({
      provider: "access",
      subject: "test-subject",
      email: "alice@acme.test",
      emailVerified: false,
      name: "Test User",
      tenant: null,
      hd: "acme.test",
      bound: "email",
      authTime: 1_700_000_000_000,
    });
  });

  it("is re-exported from @oa/auth-core root index", () => {
    expect(makeFromRoot).toBe(makeTestIdentity);
  });
});
