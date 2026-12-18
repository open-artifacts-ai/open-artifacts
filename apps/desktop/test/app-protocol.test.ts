import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  APP_PROTOCOL_CSP,
  createAppProtocolHandler,
} from "../src/main/app-protocol.ts";

describe("signed app://desktop static chrome protocol handler", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  function setupDistDir() {
    const root = mkdtempSync(join(tmpdir(), "oa-desktop-proto-"));
    tempDirs.push(root);
    const distDir = join(root, "dist");
    const assetsDir = join(distDir, "assets");
    mkdirSync(assetsDir, { recursive: true });
    writeFileSync(
      join(distDir, "index.html"),
      "<!DOCTYPE html><html><body>OK</body></html>",
    );
    writeFileSync(join(assetsDir, "app.js"), "console.log('ok');");
    writeFileSync(join(assetsDir, "app.css"), "body{margin:0}");
    writeFileSync(join(assetsDir, "geist.woff2"), Buffer.from("wOF2"));
    writeFileSync(join(distDir, "secret.txt"), "disallowed-ext");

    const outsideSecret = join(root, "outside.html");
    writeFileSync(outsideSecret, "<h1>escaped</h1>");
    symlinkSync(outsideSecret, join(distDir, "escape.html"));

    return { distDir };
  }

  it("serves index.html and allowlisted assets with strict CSP and security headers", async () => {
    const { distDir } = setupDistDir();
    const handle = createAppProtocolHandler({ distDir });

    const rootRes = await handle(new Request("app://desktop/"));
    expect(rootRes.status).toBe(200);
    expect(rootRes.headers.get("content-type")).toBe(
      "text/html; charset=utf-8",
    );
    expect(rootRes.headers.get("content-security-policy")).toBe(
      APP_PROTOCOL_CSP,
    );
    expect(rootRes.headers.get("content-security-policy")).toContain(
      "style-src 'self'",
    );
    expect(rootRes.headers.get("content-security-policy")).not.toContain(
      "unsafe-inline",
    );
    expect(rootRes.headers.get("content-security-policy")).toContain(
      "frame-ancestors 'none'",
    );
    expect(rootRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await rootRes.text()).toContain("OK");

    const jsRes = await handle(new Request("app://desktop/assets/app.js"));
    expect(jsRes.status).toBe(200);
    expect(jsRes.headers.get("content-type")).toBe(
      "application/javascript; charset=utf-8",
    );

    const fontRes = await handle(
      new Request("app://desktop/assets/geist.woff2"),
    );
    expect(fontRes.status).toBe(200);
    expect(fontRes.headers.get("content-type")).toBe("font/woff2");
  });

  it("rejects path traversal, symlink escapes, unknown extensions, non-GET methods, and non-desktop hosts", async () => {
    const { distDir } = setupDistDir();
    const handle = createAppProtocolHandler({ distDir });

    expect((await handle(new Request("app://evil/index.html"))).status).toBe(
      403,
    );
    expect(
      (await handle(new Request("https://open-artifacts.app/index.html")))
        .status,
    ).toBe(403);
    expect(
      (await handle(new Request("app://desktop/", { method: "POST" }))).status,
    ).toBe(405);
    // WHATWG URL normalizes raw `/../` inside distDir (404); raw unnormalized `%2e%2e` and symlinks return 403.
    expect([403, 404]).toContain(
      (await handle(new Request("app://desktop/../outside.html"))).status,
    );
    expect(
      (
        await handle({
          method: "GET",
          url: "app://desktop/%2e%2e/outside.html",
        } as Request)
      ).status,
    ).toBe(403);
    expect(
      (await handle(new Request("app://desktop/escape.html"))).status,
    ).toBe(403);
    expect((await handle(new Request("app://desktop/secret.txt"))).status).toBe(
      403,
    );
    expect((await handle(new Request("app://desktop/missing.js"))).status).toBe(
      404,
    );
  });
});
