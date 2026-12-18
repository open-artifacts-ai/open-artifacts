import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { buildDesignSystem } from "../src/build.mjs";
import { sourceDiff, syncDesignSystem } from "../src/cli.mjs";

const root = path.resolve(fileURLToPath(new URL("../../../", import.meta.url)));
const fixtures = path.resolve(
  fileURLToPath(new URL("./fixtures", import.meta.url)),
);

describe("design-sync bundle", () => {
  it("packages the actual UI tokens and self-hosted font assets deterministically", async () => {
    const first = await buildDesignSystem(root);
    const second = await buildDesignSystem(root);
    expect(second.bundleHash).toBe(first.bundleHash);
    expect(first.manifest.source.repository).toBe(
      "open-artifacts-ai/open-artifacts",
    );
    expect(first.files["tokens.css"]).toContain("--oa-bg: #eef0f3");
    expect(first.files["tokens.css"]).toContain("--oa-bg: #131518");
    expect(first.files["tokens.css"]).not.toContain('@import "./fonts.css"');
    expect(first.manifest.boardTokens).toBe("board-tokens.css");
    expect(first.manifest.insertion).toContain("board-tokens.css");
    expect(first.manifest.insertion).toContain(
      "design/artboards/<sha256>.html",
    );
    expect(first.manifest.insertion).not.toContain("data-oa-node");
    expect(first.files["components/button.html"]).not.toContain("data-oa-node");
    expect(first.files["components/artifact-card.html"]).not.toContain(
      "data-oa-node",
    );
    expect(first.files["board-tokens.css"]).toContain("--oa-bg: #eef0f3");
    expect(first.files["board-tokens.css"]).toContain("--oa-bg: #131518");
    expect(first.files["board-tokens.css"]).toContain(
      "--oa-font-sans: ui-sans-serif, system-ui",
    );
    expect(first.files["board-tokens.css"]).not.toMatch(
      /@font-face|@import|url\s*\(/i,
    );
    const fonts = Object.keys(first.files).filter((name) =>
      name.endsWith(".woff2"),
    );
    expect(fonts.length).toBeGreaterThan(0);
    for (const name of fonts) expect(first.files["tokens.css"]).toContain(name);
    expect(first.manifest.components.map((component) => component.id)).toEqual([
      "button",
      "artifact-card",
    ]);
    expect(first.files["index.html"]).toContain("oa-kit-button-primary");
  });

  it("rejects active HTML and source traversal before publishing", async () => {
    await expect(
      buildDesignSystem(path.join(fixtures, "unsafe-html")),
    ).rejects.toThrow("Unsafe component HTML");
    await expect(
      buildDesignSystem(
        path.join(fixtures, "unsafe-html"),
        ".design-sync/config-style.json",
      ),
    ).rejects.toThrow("Unsafe component HTML");
    await expect(
      buildDesignSystem(path.join(fixtures, "traversal")),
    ).rejects.toThrow("Invalid component");
  });

  it("reports source changes and explicit removals", () => {
    expect(
      sourceDiff(
        { "a.css": "old", "b.css": "same" },
        { "a.css": "new", "b.css": "same", "c.css": "new" },
      ),
    ).toEqual({ added: ["c.css"], changed: ["a.css"], removed: [] });
    expect(sourceDiff({ "a.css": "old" }, {})).toEqual({
      added: [],
      changed: [],
      removed: ["a.css"],
    });
  });

  it("publishes with a pinned remote version, then skips identical content and rejects a changed remote", async () => {
    let state;
    let remoteVersion = 0;
    let uploadCount = 0;
    const store = {
      async read() {
        if (!state)
          throw Object.assign(new Error("missing"), { code: "ENOENT" });
        return JSON.stringify(state);
      },
      async write(_path, value) {
        state = JSON.parse(value);
      },
    };
    const request = async (_origin, _token, method, route, body) => {
      if (method === "GET") return { currentVersion: remoteVersion };
      if (route === "/api/v1/uploads") {
        uploadCount += 1;
        return {
          artifactId: "DesignSystem123",
          uploadId: String(uploadCount),
          url: `https://example.test/api/v1/uploads/${uploadCount}`,
        };
      }
      if (method === "POST" && route === "/api/v1/artifacts") {
        expect(body.visibility).toBe("private");
        remoteVersion = 1;
        return {
          version: remoteVersion,
          url: "https://example.test/a/DesignSystem123",
        };
      }
      if (method === "POST" && route.endsWith("/versions")) {
        expect(body.expectedVersion).toBe(remoteVersion);
        remoteVersion += 1;
        return { version: remoteVersion };
      }
      throw new Error(`Unexpected request ${method} ${route}`);
    };
    const args = {
      root,
      origin: "https://example.test",
      token: "test-only",
      stateStore: store,
      request,
      putFile: async () => ({ ok: true }),
    };
    const created = await syncDesignSystem(args);
    expect(created.status).toBe("created");
    expect(created.version).toBe(1);
    const previousUploads = uploadCount;
    const repeated = await syncDesignSystem(args);
    expect(repeated.status).toBe("unchanged");
    expect(uploadCount).toBe(previousUploads);
    state.bundleHash = "old";
    const updated = await syncDesignSystem(args);
    expect(updated.status).toBe("updated");
    expect(updated.version).toBe(2);
    state.version = 1;
    await expect(syncDesignSystem(args)).rejects.toThrow(
      "Remote Design System changed",
    );
  });
});
