/** Every provider an identities row may name (#3087). */
export type IdentityProvider =
  | "access"
  | "google"
  | "microsoft"
  | "github"
  | "apple";

/** What a redirect provider vouches for, after every check passed. */
export type VerifiedIdentity = {
  provider: IdentityProvider;
  /** The provider's stable subject (Access `sub`, Google `sub`). */
  subject: string;
  email: string;
  /**
   * The provider vouches for this exact address (#3087): Google's
   * email_verified (redeem requires it), Access always. Evidence of address
   * ownership only, never of domain membership.
   */
  emailVerified: boolean;
  name: string | null;
  /** Verified tenant (Google `hd`), or null when the provider has none. */
  tenant: string | null;
  /**
   * The signature-checked token's own `hd`, whatever the install's domains
   * (absent: tenant stands in). The only hd admit() judges evidence by.
   */
  hd?: string | null;
  /**
   * "email": admitted on strong evidence for its exact address although its
   * hd is not a listed domain (#2520). It may only match an existing active
   * row; it never creates one, never promotes a guest, never drifts.
   */
  bound?: "email";
  /** When the user last authenticated at the provider (ms), when it says. */
  authTime?: number | null;
  /**
   * True when the provider gave a private relay address (Apple "Hide my email")
   * that won't match an invited real address; the browser may confirm a real
   * address with an emailed code to link this subject (#3087).
   */
  privateEmail?: true;
};

/**
 * Build a valid VerifiedIdentity with safe defaults (emailVerified: true, etc.)
 * for tests so adding new required fields to VerifiedIdentity does not break
 * downstream test suites.
 */
export function makeTestIdentity(
  overrides: Partial<VerifiedIdentity> = {},
): VerifiedIdentity {
  return {
    provider: "google",
    subject: "test-subject",
    email: "user@example.com",
    emailVerified: true,
    name: "Test User",
    tenant: "example.com",
    ...overrides,
  };
}
