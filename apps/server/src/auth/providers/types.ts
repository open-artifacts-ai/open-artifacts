import type { VerifiedIdentity } from "@oa/auth-core";
import type { Env } from "../../env.js";
import type { ProviderId } from "../config.js";

export type { VerifiedIdentity };

/**
 * A redirect (OIDC) sign-in provider. oidc.ts owns the state cookie, PKCE
 * and nonce; a provider builds its authorize URL and redeems the code.
 */
export interface OidcProvider {
  id: ProviderId;
  /** The path its authorization response comes back to. */
  callbackPath: string;
  /**
   * How the provider delivers the authorization response. "form_post" (direct
   * Apple) sends a cross-site POST body and needs SameSite=None; Secure on the
   * state cookie in production. Brokered Apple relays via 303 GET ("query").
   * Defaults to "query".
   */
  responseMode?: "query" | "form_post" | ((env: Env) => "query" | "form_post");
  authorizeUrl(
    env: Env,
    a: {
      state: string;
      nonce: string;
      challenge: string;
      /** Force a fresh authentication at the provider (break-glass, P3 T18). */
      reauth?: boolean;
      /**
       * A silent-sign-in ticket (#2026) for the hosted broker to verify; the
       * broker decides, and anything it rejects gets the account picker.
       */
      silent?: string;
    },
  ): Promise<string> | string;
  /**
   * Exchanges the code and verifies the result (nonce included). Throws
   * ApiError("unauthorized") after logOidcFail(stage) on any failure.
   */
  redeem(
    env: Env,
    a: {
      code: string;
      verifier: string;
      nonce: string;
      /** The broker's own state, relayed back by the hosted broker. */
      bstate?: string;
    },
  ): Promise<VerifiedIdentity>;
}
