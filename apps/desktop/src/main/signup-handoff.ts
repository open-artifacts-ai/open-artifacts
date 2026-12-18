import { createHmac } from "node:crypto";
import { completeAuthCallback, createAuthHandoff } from "@oa/desktop-core";
import { SignInError, type SignInFailure } from "../sign-in.ts";
import { SIGNUP_ORIGIN } from "../signup-origin.ts";

// Provisioning alone can outlast the normal five-minute sign-in window.
const SIGNUP_TTL = 30 * 60_000;
const REDIRECT = "open-artifacts://auth/callback";
const CALLBACK =
  /^open-artifacts:\/\/auth\/callback\?(?:code=[A-Za-z0-9._~-]{1,512}|error=access_denied)&state=[A-Za-z0-9_-]{43}\.([a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?)$/;

type SignupResult = {
  instanceOrigin: string;
  code: string;
  codeVerifier: string;
  redirectUri: string;
};

/** The signup tab learns a nonce and the public PKCE challenge only. It
 * authenticates the provisioned slug in OAuth state. Neither a return URL
 * nor the verifier nor a session credential travels in the deep link. */
export function startSignupHandoff() {
  const handoff = createAuthHandoff({
    instanceOrigin: SIGNUP_ORIGIN,
    redirectUri: REDIRECT,
    ttlMs: SIGNUP_TTL,
  });
  const url = `${SIGNUP_ORIGIN}/#desktop=${handoff.state}.${handoff.codeChallenge}`;
  let resolve!: (value: SignupResult) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<SignupResult>((accept, decline) => {
    resolve = accept;
    reject = decline;
  });
  const fail = (reason: SignInFailure) => reject(new SignInError(reason));
  const timer = setTimeout(() => fail("expired"), SIGNUP_TTL);
  let done = false;
  function receive(raw: string) {
    if (done || raw.length > 700) return;
    const slug = CALLBACK.exec(raw)?.[1];
    if (!slug || slug === "signup") return;
    const mac = createHmac("sha256", handoff.state)
      .update(slug)
      .digest("base64url");
    const result = completeAuthCallback(
      { ...handoff, state: `${mac}.${slug}` },
      raw,
    );
    if (!result.ok) {
      if (result.reason === "denied") fail("denied");
      return;
    }
    done = true;
    resolve({
      instanceOrigin: `https://${slug}.open-artifacts.app`,
      code: result.code,
      codeVerifier: result.codeVerifier,
      redirectUri: REDIRECT,
    });
  }
  return {
    url,
    receive,
    result: promise.finally(() => {
      done = true;
      clearTimeout(timer);
    }),
    async cancel() {
      done = true;
      fail("cancelled");
    },
  };
}
