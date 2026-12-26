import { existsSync, readdirSync, readFileSync } from "node:fs";
import { CONNECTOR_DOCS_URLS } from "@oa/desktop-core";
import { describe, expect, it } from "vitest";
import { CONNECTOR_SLUGS, DOCS_SITE, docsUrl } from "../src/lib/docs-urls";

const dist = new URL("../dist/", import.meta.url);
const srcDocs = new URL("../src/content/docs/", import.meta.url);
const redirectsPath = new URL("../public/_redirects", import.meta.url);

const read = (file: string) => readFileSync(new URL(file, dist), "utf8");
const index = read("llms.txt");
const full = read("llms-full.txt");
const redirects = readFileSync(redirectsPath, "utf8")
  .split(/\r?\n/)
  .map((line) => line.trim())
  .filter((line) => line && !line.startsWith("#"))
  .map((line) => {
    const [from, to, status] = line.split(/\s+/);
    return { from, to, status };
  });

describe("Mintlify docs consolidation (#5747)", () => {
  it("retires duplicate Astro docs pages from dist/", () => {
    expect(existsSync(new URL("docs/", dist))).toBe(false);
    expect(existsSync(new URL("llms.txt", dist))).toBe(true);
    expect(existsSync(new URL("llms-full.txt", dist))).toBe(true);
  });

  it("redirects every retired /docs route with 301 to docs.open-artifacts.com", () => {
    const byFrom = new Map(redirects.map((r) => [r.from, r]));
    const sourceSlugs = readdirSync(srcDocs, {
      recursive: true,
      encoding: "utf8",
    })
      .filter((name) => name.endsWith(".md"))
      .map((name) => name.replaceAll("\\", "/").replace(/\.md$/, ""))
      .sort();

    expect(sourceSlugs.length).toBeGreaterThan(25);
    for (const r of redirects) {
      expect(r.status, r.from).toBe("301");
      expect(r.to, r.from).toMatch(/^https:\/\/docs\.open-artifacts\.com\//);
    }

    for (const [from, to] of [
      ["/docs", docsUrl("get-started")],
      ["/docs/", docsUrl("get-started")],
      ["/docs/connectors", docsUrl("connect-agents")],
      ["/docs/connectors/", docsUrl("connect-agents")],
      ["/docs/bus-installs", docsUrl("bus-installs")],
      ["/docs/bus-installs/", docsUrl("bus-installs")],
      ["/docs/*", docsUrl("get-started")],
    ]) {
      expect(byFrom.get(from)?.to, from).toBe(to);
      expect(byFrom.get(from)?.status, from).toBe("301");
    }

    for (const slug of sourceSlugs) {
      const htmlTarget = docsUrl(slug);
      const mdTarget = docsUrl(slug, { md: true });
      expect(byFrom.get(`/docs/${slug}`)?.to, `/docs/${slug}`).toBe(htmlTarget);
      expect(byFrom.get(`/docs/${slug}/`)?.to, `/docs/${slug}/`).toBe(
        htmlTarget,
      );
      expect(byFrom.get(`/docs/${slug}.md`)?.to, `/docs/${slug}.md`).toBe(
        mdTarget,
      );
    }

    for (const id of CONNECTOR_SLUGS) {
      expect(byFrom.get(`/docs/connectors/${id}/`)?.to, id).toBe(
        docsUrl(`connectors/${id}`),
      );
    }

    for (const [id, hash] of [
      ["claude-web", "#claude-web"],
      ["chatgpt", "#chatgpt"],
      ["kimi-code", "#kimi-code"],
      ["kimi-work", "#kimi-work"],
      ["gemini", "#gemini"],
      ["gemini-cli", "#gemini-cli"],
      ["claude-desktop", "#claude-desktop"],
      ["vscode", "#vs-code"],
      ["antigravity", "#antigravity"],
      ["windsurf", "#windsurf"],
    ] as const) {
      expect(byFrom.get(`/docs/connectors/${id}`)?.to, id).toBe(
        `${DOCS_SITE}/getting-started/connect-your-agents${hash}`,
      );
    }

    // Connectors without a dedicated anchor on the Mintlify page redirect cleanly without a broken hash.
    for (const id of ["claude-code", "codex", "cursor", "opencode", "orca"]) {
      expect(byFrom.get(`/docs/connectors/${id}`)?.to, id).toBe(
        `${DOCS_SITE}/getting-started/connect-your-agents`,
      );
    }

    // Catch-all must stay last so explicit redirects always match first.
    expect(redirects.at(-1)?.from).toBe("/docs/*");
  });

  it("keeps no internal /docs/ hrefs in any built HTML page", () => {
    const htmlFiles = readdirSync(dist, {
      recursive: true,
      encoding: "utf8",
    }).filter((name) => name.endsWith(".html"));
    expect(htmlFiles.length).toBeGreaterThan(0);
    for (const file of htmlFiles) {
      const html = read(file);
      expect(html, file).not.toMatch(/href="\/docs(?:\/|")/);
      expect(html, file).not.toContain("https://open-artifacts.com/docs");
    }
  });

  it("points llms.txt and llms-full.txt doc links to docs.open-artifacts.com", () => {
    expect(index).not.toContain("](/docs/");
    expect(index).not.toContain("https://open-artifacts.com/docs/");
    expect(full).not.toContain("](/docs/");
    expect(full).not.toContain("https://open-artifacts.com/docs/");
    expect(index).toContain(docsUrl("get-started", { md: true }));
    expect(index).toContain(docsUrl("connect-agents", { md: true }));
    expect(index).toContain(docsUrl("agent-bus", { md: true }));
    expect(index).toContain(docsUrl("move-from-claude", { md: true }));
    expect(index).toContain(docsUrl("mcp-tools", { md: true }));
    expect(index).toContain(docsUrl("setup", { md: true }));
    expect(index).toContain(docsUrl("security", { md: true }));
  });

  it("points Desktop connector docs URLs to docs.open-artifacts.com", () => {
    const expectedAnchors: Record<string, string> = {
      "claude-desktop": "#claude-desktop",
      vscode: "#vs-code",
      antigravity: "#antigravity",
      windsurf: "#windsurf",
      chatgpt: "#chatgpt",
      gemini: "#gemini",
    };
    for (const [id, url] of Object.entries(CONNECTOR_DOCS_URLS)) {
      expect(url, id).toBe(
        `${DOCS_SITE}/getting-started/connect-your-agents${expectedAnchors[id] ?? ""}`,
      );
    }
  });

  it("strips obsolete Astro #fragment suffixes from .md links in llms output", () => {
    expect(index).not.toMatch(/\.md#/);
    expect(full).not.toMatch(/\.md#/);
  });

  it("keeps llms-full.txt content complete with source docs", () => {
    const guideHeadings = [
      "# Get started",
      "# Open Artifacts Desktop",
      "# Hosted Open Artifacts",
      "# Connect agents",
      "# Connect your agents to each other",
      "# Asks and comments",
      "# Formats",
      "# Memory",
      "# Sharing",
      "# Built-in assistant and connectors",
      "# MCP tools",
      "# Runtime API",
      "# Security model",
      "# Self-host Open Artifacts",
    ];
    let prev = -1;
    for (const h of guideHeadings) {
      const pos = full.indexOf(h);
      expect(pos, h).toBeGreaterThan(prev);
      prev = pos;
    }
    expect(full).toContain("# Orca");
    expect(full).not.toMatch(/invite-only|waitlist|private beta/i);
  });
});
