// open-artifacts-cloud#677: signup-only reserved brand slugs, with admin
// creation and recheck still allowed to take them.
import { describe, expect, it } from "vitest";
import {
  isValidSlug,
  RESERVED_SLUGS,
  SIGNUP_RESERVED_SLUGS,
  signupSlugError,
  signupSlugRule,
  slugError,
  slugRule,
} from "../src/slugs.js";

describe("signup-only reserved slugs (#677)", () => {
  it("rejects every brand slug at signup, with slug_reserved", () => {
    for (const slug of SIGNUP_RESERVED_SLUGS) {
      expect(signupSlugRule(slug)).toBe("reserved");
      expect(signupSlugError(slug)).toBe("slug_reserved");
    }
  });

  it("the admin rule still allows them (install creation and recheck)", () => {
    for (const slug of SIGNUP_RESERVED_SLUGS) {
      expect(RESERVED_SLUGS).not.toContain(slug);
      expect(slugRule(slug)).toBe("ok");
      expect(isValidSlug(slug)).toBe(true);
      expect(slugError(slug)).toBeNull();
    }
  });

  it("keeps RESERVED_SLUGS blocked for signup too", () => {
    for (const slug of RESERVED_SLUGS) {
      expect(signupSlugRule(slug)).toBe("reserved");
      expect(signupSlugError(slug)).toBe("slug_reserved");
    }
  });

  it("keeps the shape rule first: invalid beats reserved", () => {
    for (const slug of ["", "Oa", "-oa", "oa-", "xn--oa", "a".repeat(40)]) {
      expect(signupSlugRule(slug)).toBe("invalid");
      expect(signupSlugError(slug)).toBe("slug_invalid");
    }
  });

  it("allows an ordinary slug at signup", () => {
    for (const slug of ["leo", "rl-a", "acme", "my-team-2"]) {
      expect(signupSlugRule(slug)).toBe("ok");
      expect(signupSlugError(slug)).toBeNull();
    }
  });
});
