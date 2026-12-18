import { createHash, createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { startSignupHandoff } from "../src/main/signup-handoff.ts";

function callback(url: string, slug = "acme") {
  const nonce = new URL(url).hash.slice("#desktop=".length).split(".")[0] ?? "";
  const mac = createHmac("sha256", nonce).update(slug).digest("base64url");
  return `open-artifacts://auth/callback?code=ok&state=${mac}.${slug}`;
}

describe("Desktop signup", () => {
  it("only accepts the active nonce and authenticated hosted name at the exact endpoint", async () => {
    const attempt = startSignupHandoff();
    expect(attempt.url).toMatch(
      /^https:\/\/signup\.open-artifacts\.app\/#desktop=[\w-]{32}\.[\w-]{43}$/,
    );
    const valid = callback(attempt.url);
    for (const bad of [
      valid.replace("open-artifacts:", "https:"),
      valid.replace("//auth", "//user@auth"),
      valid.replace("//auth", "//auth:443"),
      valid.replace("/callback", "/bad/../callback"),
      valid.replace(".acme", ".other"),
      valid.replace("state=", "state=x"),
      `${valid}#other`,
      `${valid}&state=other`,
      `${valid}&url=https://evil.example`,
      callback(attempt.url, "user@evil.example"),
      callback(attempt.url, "signup"),
      callback(attempt.url, "evil/"),
      callback(attempt.url, "a".repeat(33)),
    ])
      attempt.receive(bad.replace("code=ok", "code=bad"));
    attempt.receive(valid);
    attempt.receive(valid.replace("code=ok", "code=replay"));
    const result = await attempt.result;
    expect(result).toMatchObject({
      instanceOrigin: "https://acme.open-artifacts.app",
      code: "ok",
      redirectUri: "open-artifacts://auth/callback",
    });
    expect(attempt.url).not.toContain(result.codeVerifier);
    expect(
      attempt.url.endsWith(
        createHash("sha256").update(result.codeVerifier).digest("base64url"),
      ),
    ).toBe(true);
  });

  it("ignores superseded links and honors denial", async () => {
    const first = startSignupHandoff();
    await first.cancel();
    await expect(first.result).rejects.toThrow("cancelled");
    const next = startSignupHandoff();
    next.receive(callback(first.url));
    next.receive(callback(next.url).replace("code=ok", "error=access_denied"));
    await expect(next.result).rejects.toThrow("cancelled");
  });

  it("expires after provisioning time without accepting late returns", async () => {
    vi.useFakeTimers();
    try {
      const session = startSignupHandoff();
      vi.advanceTimersByTime(30 * 60_000);
      session.receive(callback(session.url));
      await expect(session.result).rejects.toThrow("expired");
    } finally {
      vi.useRealTimers();
    }
  });
});
