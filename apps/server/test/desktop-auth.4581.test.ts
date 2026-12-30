// #4581: GET /auth/desktop/authorize takes client=desktop (default) or client=ios.
import {
  createExecutionContext,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { DESKTOP_APP_FLAG, newId } from "@oa/shared";
import { describe, expect, it } from "vitest";
import type { Env } from "../src/env.js";
import worker from "../src/index.js";
import { b64urlEncode } from "../src/util/crypto.js";
import { login } from "./helpers.js";

const APP_ORIGIN = "http://app.localhost";
const REDIRECT = "open-artifacts://auth/callback";

async function req(path: string, init: RequestInit = {}): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await worker.fetch(
    new Request(`${APP_ORIGIN}${path}`, init) as Parameters<
      typeof worker.fetch
    >[0],
    { ...env, FLAG_OVERRIDES: `${DESKTOP_APP_FLAG}=true` } as Env,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return res;
}

function hidden(html: string, name: string): string {
  const m = new RegExp(`name="${name}"\\s+value="([^"]+)"`, "i").exec(html);
  if (!m?.[1]) throw new Error(`Missing hidden input ${name}`);
  return m[1];
}

async function signIn(client: string | null) {
  const { cookie } = await login(
    `client-${newId().slice(0, 8).toLowerCase()}@example.com`,
    "member",
  );
  const verifier = b64urlEncode(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64urlEncode(
    new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)),
    ),
  );
  const state = b64urlEncode(crypto.getRandomValues(new Uint8Array(24)));
  const q = new URLSearchParams({
    response_type: "code",
    code_challenge: challenge,
    code_challenge_method: "S256",
    state,
    redirect_uri: REDIRECT,
  });
  if (client !== null) q.set("client", client);
  const consent = await req(`/auth/desktop/authorize?${q}`, {
    headers: { cookie },
  });
  return { client, cookie, verifier, consent };
}

async function finish(
  s: Awaited<ReturnType<typeof signIn>>,
): Promise<{ label: string; consentHtml: string }> {
  const html = await s.consent.text();
  const approve = await req("/auth/desktop/authorize", {
    method: "POST",
    headers: {
      cookie: s.cookie,
      "content-type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      csrf: hidden(html, "csrf"),
      request: hidden(html, "request"),
      decision: "approve",
    }).toString(),
  });
  let callbackHref: string;
  if (s.client === "ios") {
    expect(approve.status).toBe(302);
    callbackHref = approve.headers.get("location") ?? "";
  } else {
    expect(approve.status).toBe(200);
    const page = await approve.text();
    expect(page).toContain(">Open Open Artifacts</a>");
    callbackHref =
      /id="oa-open"[^>]*href="([^"]+)"/
        .exec(page)?.[1]
        ?.replaceAll("&amp;", "&") ?? "";
  }
  const code = new URL(callbackHref).searchParams.get("code");
  const tokenRes = await req("/auth/desktop/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: code ?? "",
      code_verifier: s.verifier,
      redirect_uri: REDIRECT,
    }).toString(),
  });
  expect(tokenRes.status).toBe(200);
  const { token_id } = (await tokenRes.json()) as { token_id: string };
  const row = await env.DB.prepare("select label from tokens where id = ?1")
    .bind(token_id)
    .first<{ label: string }>();
  return { label: row?.label ?? "", consentHtml: html };
}

describe("desktop auth client (#4581)", () => {
  it("client=ios names the iPhone app on consent and labels the token", async () => {
    const s = await signIn("ios");
    expect(s.consent.status).toBe(200);
    const { label, consentHtml } = await finish(s);
    expect(consentHtml).toContain("Open Artifacts for iPhone");
    expect(consentHtml).not.toContain("Open Artifacts Desktop");
    expect(label).toBe("Open Artifacts for iPhone");
  });

  it.each([
    ["no client", null],
    ["client=desktop", "desktop"],
  ])("%s keeps the Desktop copy and token label", async (_n, client) => {
    const s = await signIn(client);
    expect(s.consent.status).toBe(200);
    const { label, consentHtml } = await finish(s);
    expect(consentHtml).toContain("Open Artifacts Desktop");
    expect(consentHtml).not.toContain("iPhone");
    expect(label).toBe("Open Artifacts Desktop");
  });

  it.each(["android", "", "IOS", "ios,desktop"])(
    "client=%j gets the invalid-parameters page",
    async (client) => {
      const s = await signIn(client);
      expect(s.consent.status).toBe(400);
      const html = await s.consent.text();
      expect(html).toContain("Invalid sign-in parameters");
      expect(html).toContain("Open Artifacts Desktop");
    },
  );

  it("client=ios invalid-parameters copy says the Open Artifacts app", async () => {
    const q = new URLSearchParams({ client: "ios", response_type: "token" });
    const res = await req(`/auth/desktop/authorize?${q}`);
    expect(res.status).toBe(400);
    const html = await res.text();
    expect(html).toContain(
      "Start signing in again from the Open Artifacts app.",
    );
    expect(html).not.toContain("Desktop");
  });
});
