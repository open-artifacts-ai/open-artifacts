import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Theme templates are the one place a stray tag becomes an XSS hole or a
 * broken page, and they are served from a Hub artifact rather than built from
 * this repo, so the rules are checked here (design 3.5 and 3.6).
 */

const THEME_DIR = "scripts/site-sync/theme";
const THEMES = ["blog", "docs"] as const;

const ESCAPED_TOKENS = new Set([
  "site.title",
  "page.title",
  "page.summary",
  "page.author",
  "page.date",
  "page.canonicalUrl",
  "page.ogImage",
  "page.artifactUrl",
  "page.markdownUrl",
]);

const RAW_TOKENS = new Set([
  "page.contentHtml",
  "site.navHtml",
  "site.indexHtml",
  "site.searchHtml",
]);

const read = (path: string) => readFile(join(THEME_DIR, path), "utf8");

/** Token blocks in a stylesheet, per selector, so two files can be compared. */
function tokenBlocks(css: string): Map<string, Map<string, string>> {
  const out = new Map<string, Map<string, string>>();
  for (const m of css.matchAll(/(:root[^{}]*)\{([^{}]*)\}/g)) {
    const selector = (m[1] ?? "").trim().replace(/\s+/g, " ");
    const decls = new Map<string, string>();
    for (const d of (m[2] ?? "").matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/g)) {
      decls.set(d[1] as string, (d[2] as string).trim());
    }
    out.set(selector, decls);
  }
  return out;
}

describe("theme stylesheets", () => {
  it("share one light and dark palette", async () => {
    const [docs, blog] = await Promise.all(
      THEMES.map((t) => read(`${t}/styles.css`)),
    );
    const a = tokenBlocks(docs as string);
    const b = tokenBlocks(blog as string);
    expect([...a.keys()].sort()).toEqual([...b.keys()].sort());
    expect(a.size).toBeGreaterThanOrEqual(3);
    for (const [selector, decls] of a) {
      expect(decls.size).toBeGreaterThan(0);
      expect(b.get(selector)).toEqual(decls);
      // Every color and size is declared: a var() with no fallback must exist.
      for (const value of decls.values()) expect(value).not.toMatch(/^var\(--/);
    }
  });

  it("never loads anything from another origin", async () => {
    for (const theme of THEMES) {
      const css = await read(`${theme}/styles.css`);
      expect(css).not.toMatch(/@import/);
      expect(css).not.toMatch(/url\(\s*['"]?https?:/i);
      expect(css).not.toMatch(/expression\(|javascript:/i);
    }
  });
});

describe("theme templates", () => {
  for (const theme of THEMES) {
    describe(theme, () => {
      it("uses only the documented tokens", async () => {
        for (const file of ["layout.html", "index.html"]) {
          const html = await read(`${theme}/${file}`);
          const found = [
            ...html.matchAll(/\{\{\{?\s*([A-Za-z][A-Za-z0-9.]*)\s*\}?\}\}/g),
          ];
          expect(found.length, `${file} has no tokens`).toBeGreaterThan(0);
          for (const m of found) {
            const token = m[1] as string;
            const raw = m[0].startsWith("{{{");
            expect(
              raw ? RAW_TOKENS.has(token) : ESCAPED_TOKENS.has(token),
              `${file}: ${raw ? "raw" : "escaped"} token ${token}`,
            ).toBe(true);
            // Raw slots must be triple-braced; escaped tokens must not be.
            expect(m[0].includes("{{{")).toBe(raw);
          }
        }
      });

      it("carries no JavaScript", async () => {
        for (const file of ["layout.html", "index.html"]) {
          const html = await read(`${theme}/${file}`);
          expect(html).not.toMatch(/<script/i);
          expect(html).not.toMatch(/\son[a-z]+\s*=/i);
          expect(html).not.toMatch(/javascript:/i);
        }
      });

      it("never points at another origin", async () => {
        for (const file of ["layout.html", "index.html"]) {
          const html = await read(`${theme}/${file}`);
          const urls = [...html.matchAll(/(?:href|src)="([^"]+)"/g)].map(
            (m) => m[1] as string,
          );
          for (const url of urls) {
            if (url.startsWith("{{")) continue;
            // Same-origin paths and fragments only: a theme can't pull in a
            // third-party script, font or stylesheet.
            expect(url, `${file}: ${url}`).toMatch(/^(#|\/(?!\/))/);
          }
          // The one asset every page needs comes from the Hub's theme prefix.
          expect(urls).toContain("/_theme/styles.css");
          expect(urls).toContain("/_theme/favicon.svg");
        }
      });

      it("keeps the CSP-head comments", async () => {
        for (const file of ["layout.html", "index.html"]) {
          const html = await read(`${theme}/${file}`);
          // Zero JS is a security boundary here, not a preference.
          expect(html).toMatch(/script-src 'none'|Zero JS/);
        }
      });

      it("declares the canonical URL and description", async () => {
        const html = await read(`${theme}/layout.html`);
        expect(html).toContain("{{page.canonicalUrl}}");
        expect(html).toContain("{{page.summary}}");
        expect(html).toContain("{{site.title}}");
      });
    });
  }

  it("docs layout renders the nav, content and index slots", async () => {
    const layout = await read("docs/layout.html");
    expect(layout).toContain("{{{site.navHtml}}}");
    expect(layout).toContain("{{{page.contentHtml}}}");
    expect(layout).toContain("{{page.markdownUrl}}");
    const index = await read("docs/index.html");
    expect(index).toContain("{{{site.indexHtml}}}");
    expect(index).toContain("{{{site.navHtml}}}");
  });

  it("blog layout renders the post and the index slot", async () => {
    const layout = await read("blog/layout.html");
    expect(layout).toContain("{{{page.contentHtml}}}");
    expect(layout).toContain("{{page.date}}");
    expect(layout).toContain("{{page.author}}");
    expect(await read("blog/index.html")).toContain("{{{site.indexHtml}}}");
  });
});

describe("hub CMS", () => {
  const cms = () => readFile("scripts/site-sync/hub/index.html", "utf8");

  it("is one file with one inline script that parses", async () => {
    const html = await cms();
    const scripts = [...html.matchAll(/<script([^>]*)>([\s\S]*?)<\/script>/g)];
    expect(scripts).toHaveLength(1);
    expect(scripts[0]?.[1] ?? "").not.toContain("src=");
    // Compiles the body without running it: catches a broken template edit.
    expect(() => new Function(scripts[0]?.[2] ?? "")).not.toThrow();
  });

  it("edits the two collections the Hub serves from", async () => {
    const html = await cms();
    expect(html).toContain('collection("pages")');
    expect(html).toContain('collection("config")');
    expect(html).toContain('get("site")');
    expect(html).toContain('set("site"');
  });

  it("tells the editor what a refused write means", async () => {
    const html = await cms();
    for (const code of [
      "data_editors_only",
      "unauthorized",
      "capability_denied",
      "rate_limited",
      "quota_exceeded",
      "no_shell",
    ])
      expect(html, code).toContain(code);
    // And that it never silently swallows a failed write.
    expect(html).toMatch(/catch \(error\)/);
  });

  // #3313 / Leo's keep_pinned_exclude_search pick: a page may pin a version,
  // and a pinned page behind the newest is left out of search. The CMS has to
  // be able to set that pin AND clear it, or a page could never come back.
  it("pins a version and can publish latest again", async () => {
    const html = await cms();
    expect(html).toContain("pinnedVersion");
    expect(html).toContain("Publish latest");
    // Unpinning replaces the document: `update` with a missing field would keep
    // the old pin.
    expect(html).toMatch(/nextDoc\(undefined\)/);
    expect(html).toContain("pages.set(id, next)");
    expect(html).not.toMatch(/pinnedVersion:\s*undefined/);
    // A pin is not a private draft: say so where it is set.
    expect(html).toContain("Pinning only changes what the site shows.");
    // A pinned row says where it stands. The editor runs in the viewer's
    // sandboxed frame: no cookie, no /api, so it may not call the instance.
    expect(html).toContain("Behind: the newest recorded is v");
    expect(html).toContain("the newest recorded at the last sync");
    expect(html).toContain("artifactVersion");
    expect(html).not.toContain("/api/v1/");
  });

  it("never opens a browser dialog", async () => {
    const html = await cms();
    // confirm/alert/prompt are blocked or unreliable inside the viewer's
    // sandboxed frame, so destructions are asked inline instead.
    expect(html).not.toMatch(/\b(?:confirm|alert|prompt)\s*\(/);
    expect(html).toContain("Remove from site? The page itself stays.");
  });

  it("loads nothing from another origin", async () => {
    const html = await cms();
    expect(html).not.toMatch(/https?:\/\//);
    expect(html).not.toMatch(/eval\(|document\.write|new Function/);
  });
});
