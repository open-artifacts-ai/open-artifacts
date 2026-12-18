/// <reference types="node" />
// The browser leg of the walk (#4270 P02): the test account's web session in
// an HTTP client with a cookie jar. It seeds the workspace and plays the
// system browser through the real consent page of the desktop sign-in. No
// request here is answered by a stand-in. A real Chromium doing the same
// hand-off is P17's (e2e/real/signin.spec.ts).
import { randomBytes } from "node:crypto";
import {
  type APIRequestContext,
  expect,
  request as playwrightRequest,
} from "@playwright/test";
import { readSecretFile, type Target } from "./target.ts";

// Paths from packages/shared/src/routes.ts (R, AUTH, TEST_HOOKS).
const DEV_LOGIN = "/auth/dev-login";
const TEST_SESSION_HOOK = "/__test/session";
const ME = "/api/v1/me";
const TOKENS = "/api/v1/tokens";
export const DESKTOP_AUTHORIZE = "/auth/desktop/authorize";
/** The web session cookie outside dev (apps/server/src/auth/session.ts). */
const HOSTED_COOKIE = "__Host-oa_session";

/** Alphanumeric, so it is one search token. */
export const uniq = () => randomBytes(6).toString("hex");

export interface BrowserLeg {
  /** The account's user id: also the key that addresses an ask to them. */
  readonly userId: string;
  readonly email: string;
  readonly displayName: string;
  readonly request: APIRequestContext;
  /** A personal access token of the account, for seeding through the API. */
  readonly pat: string;
  dispose(): Promise<void>;
}

/** Headers the server asks of a state-changing request from its own pages. */
export const SAME_SITE = { "X-OA-Request": "1" } as const;

async function sessionCookieFor(
  target: Extract<Target, { kind: "staging" }>,
): Promise<string> {
  if (target.session.via === "cookie")
    return readSecretFile(target.session.file, "OA_DESKTOP_REAL_SESSION_FILE");
  const key = readSecretFile(
    target.session.keyFile,
    "OA_DESKTOP_REAL_HOOK_KEY_FILE",
  );
  const res = await fetch(`${target.origin}${TEST_SESSION_HOOK}`, {
    method: "POST",
    redirect: "manual",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${key}`,
    },
    body: JSON.stringify({ email: target.email, role: "member" }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok)
    throw new Error(
      `desktop real walk: the session hook answered ${res.status}`,
    );
  return ((await res.json()) as { cookie: string }).cookie;
}

/**
 * Dev sign-in (the local server only). fresh=1 makes it an interactive
 * session. The app inherits it at the consent step.
 */
async function devLogin(request: APIRequestContext, email: string) {
  const q = new URLSearchParams({
    email,
    role: "member",
    fresh: "1",
    next: "/",
  });
  const res = await request.get(`${DEV_LOGIN}?${q}`, { maxRedirects: 0 });
  expect(res.status(), await res.text()).toBe(302);
}

/**
 * A second member of the local workspace, so an @-mention has a person to
 * name. Returns their display name. A staging install keeps the people it has.
 */
export async function addLocalTeammate(
  target: Extract<Target, { kind: "local" }>,
  run: string,
): Promise<string> {
  // One word that only this run has, so typing it after "@" finds them.
  const name = `Sam${run.slice(-6)} Rivera`;
  const request = await playwrightRequest.newContext({
    baseURL: target.origin,
  });
  try {
    await devLogin(request, `teammate-${run}@e2e.test`);
    const named = await request.patch(ME, {
      headers: SAME_SITE,
      data: { displayName: name },
    });
    expect(named.ok(), await named.text()).toBe(true);
  } finally {
    await request.dispose();
  }
  return name;
}

/** Signs the test account in on the web side and mints its token. */
export async function openBrowserLeg(target: Target): Promise<BrowserLeg> {
  const run = uniq();
  const displayName = `Desktop Walk ${run}`;
  let email: string;
  let request: APIRequestContext;
  if (target.kind === "local") {
    email = `desktop-${run}@e2e.test`;
    request = await playwrightRequest.newContext({ baseURL: target.origin });
    await devLogin(request, email);
  } else {
    email = target.email;
    const url = new URL(target.origin);
    request = await playwrightRequest.newContext({
      baseURL: target.origin,
      storageState: {
        cookies: [
          {
            name: HOSTED_COOKIE,
            value: await sessionCookieFor(target),
            domain: url.hostname,
            path: "/",
            expires: -1,
            httpOnly: true,
            secure: true,
            sameSite: "Lax",
          },
        ],
        origins: [],
      },
    });
  }
  // Dev login and the session hook name a person after their address, and the
  // dashboard then asks for a real name in a dialog over every page.
  const named = await request.patch(ME, {
    headers: SAME_SITE,
    data: { displayName },
  });
  expect(named.ok(), await named.text()).toBe(true);
  const me = (await named.json()) as { user: { id: string } };
  const minted = await request.post(TOKENS, {
    headers: SAME_SITE,
    data: { label: `desktop-walk-${run}` },
  });
  expect(minted.ok(), await minted.text()).toBe(true);
  const { token } = (await minted.json()) as { token: string };
  return {
    userId: me.user.id,
    email,
    displayName,
    request,
    pat: token,
    dispose: () => request.dispose(),
  };
}

const hidden = (html: string, name: string): string => {
  const m = new RegExp(
    `<input type="hidden" name="${name}" value="([^"]+)"`,
  ).exec(html);
  if (!m?.[1])
    throw new Error(`desktop real walk: the consent page has no ${name} field`);
  return m[1];
};

/** Reconnect after the user revoked their Memory grant. The browser
 * follows the proxy's S256 loopback callback, separate from Desktop's. */
export async function approveMemory(
  leg: BrowserLeg,
  target: Target,
  raw: string,
) {
  const url = new URL(raw);
  expect(url.origin).toBe(target.origin);
  expect(url.pathname).toBe("/oauth/authorize");
  expect(url.searchParams.get("resource")).toBe(`${target.origin}/memory/mcp`);
  const consent = await leg.request.get(raw);
  expect(consent.status()).toBe(200);
  const html = await consent.text();
  expect(html).toContain(leg.email);
  const decision = await leg.request.post("/oauth/authorize", {
    form: {
      csrf: hidden(html, "csrf"),
      request: hidden(html, "request"),
      decision: "approve",
    },
    maxRedirects: 0,
  });
  expect(decision.status()).toBe(302);
  const back = new URL(decision.headers().location ?? "");
  expect(back.hostname).toBe("127.0.0.1");
  expect(back.pathname).toBe("/callback");
  expect((await fetch(back, { signal: AbortSignal.timeout(30_000) })).ok).toBe(
    true,
  );
}

/**
 * Plays the system browser for one desktop sign-in: opens the authorize URL
 * the app handed to the OS, reads the real consent page, approves it, and
 * follows the redirect to the app's loopback listener.
 */
export async function approveDesktopSignIn(
  leg: BrowserLeg,
  target: Target,
  authorizeUrl: string,
): Promise<void> {
  const url = new URL(authorizeUrl);
  expect(url.origin).toBe(target.origin);
  expect(url.pathname).toBe(DESKTOP_AUTHORIZE);
  const consent = await leg.request.get(authorizeUrl);
  const html = await consent.text();
  expect(consent.status(), html).toBe(200);
  // The real consent screen, for this app and this account.
  expect(html).toContain("Open Artifacts Desktop");
  expect(html).toContain(leg.email);
  const approved = await leg.request.post(DESKTOP_AUTHORIZE, {
    form: {
      csrf: hidden(html, "csrf"),
      request: hidden(html, "request"),
      decision: "approve",
    },
    maxRedirects: 0,
  });
  expect(approved.status(), await approved.text()).toBe(302);
  const back = approved.headers().location ?? "";
  const callback = new URL(back);
  expect(callback.hostname).toBe("127.0.0.1");
  expect(callback.pathname).toBe("/auth/callback");
  expect(callback.searchParams.get("code")).toBeTruthy();
  // The browser lands on the app's own loopback page.
  const landed = await fetch(back, { signal: AbortSignal.timeout(30_000) });
  expect(landed.ok, `loopback callback answered ${landed.status}`).toBe(true);
}
