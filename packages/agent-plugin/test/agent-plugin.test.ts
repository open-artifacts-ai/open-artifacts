import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  createBrandIconPng,
  PLUGIN_ICON_SPECS,
  readPngDimensions,
} from "../scripts/brand-icons.mjs";
import {
  buildAgentPluginZip,
  contrastRatio,
  DEFAULT_CLAUDE_PLUGIN_DIR,
  DEFAULT_PLUGIN_DIR,
  EXPECTED_MCP_URL,
  EXPECTED_OAUTH_URLS,
  MCP_SCHEMA_URL,
  PLUGIN_SCHEMA_URL,
  readZipEntries,
  validatePluginPackage,
} from "../scripts/build.mjs";

const readJson = (path: string) => JSON.parse(readFileSync(path, "utf8"));

function withTempPluginCopy<T>(fn: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), "oa-agent-plugin-"));
  try {
    cpSync(DEFAULT_PLUGIN_DIR, dir, { recursive: true });
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("Open Artifacts Agent Plugin package (#5661 Deliverable 2)", () => {
  it("passes full package validation with zero errors", () => {
    const res = validatePluginPackage(DEFAULT_PLUGIN_DIR);
    expect(res.errors).toEqual([]);
    expect(res.ok).toBe(true);
  });

  it("declares valid Agent Plugins 1.0.0 plugin.json metadata and review cases", () => {
    const plugin = readJson(join(DEFAULT_PLUGIN_DIR, "plugin.json"));
    expect(plugin.$schema).toBe(PLUGIN_SCHEMA_URL);
    expect(plugin.name).toBe("open-artifacts");
    expect(plugin.version).toMatch(/^\d+\.\d+\.\d+$/);

    const openai = plugin.extensions["com.openai"];
    const iface = openai.interface;
    expect(iface.displayName.length).toBeLessThanOrEqual(30);
    expect(iface.shortDescription.length).toBeLessThanOrEqual(30);
    expect(iface.longDescription.length).toBeLessThanOrEqual(4000);
    expect(iface.websiteURL).toBe("https://open-artifacts.com");
    expect(iface.supportURL).toBe("https://docs.open-artifacts.com");
    expect(iface.privacyPolicyURL).toBe("https://open-artifacts.com/privacy/");
    expect(iface.termsOfServiceURL).toBe("https://open-artifacts.com/terms/");
    expect(iface.brandColor).toBe("#2350D0");
    expect(iface.brandColorDark).toBe("#7F9CFF");
    expect(contrastRatio(iface.brandColor, "#FFFFFF")).toBeGreaterThanOrEqual(
      2,
    );
    expect(
      contrastRatio(iface.brandColorDark, "#212121"),
    ).toBeGreaterThanOrEqual(2);
    expect(iface.defaultPrompt).toHaveLength(3);
    expect(openai.onboardingSkill).toBe("./skills/get-started/SKILL.md");
    expect(openai.review.test_cases.positive).toHaveLength(5);
    expect(openai.review.test_cases.negative).toHaveLength(3);
    expect(openai.review.commerce).toBe(false);
    expect(openai.hooks).toBeUndefined();
    expect(openai.apps).toBeUndefined();
    expect(openai.review.test_credentials).toBeUndefined();
    expect(openai.review.reviewer_instructions).toBeUndefined();
  });

  it("declares verified production MCP gateway and OAuth DCR endpoints in mcp.json", () => {
    const mcp = readJson(join(DEFAULT_PLUGIN_DIR, "mcp.json"));
    expect(mcp.$schema).toBe(MCP_SCHEMA_URL);
    const server = mcp.mcpServers["open-artifacts"];
    expect(server).toEqual({
      type: "streamable-http",
      url: EXPECTED_MCP_URL,
      extensions: {
        "com.openai": {
          auth: {
            type: "oauth",
            authorizationUrl: EXPECTED_OAUTH_URLS.authorizationUrl,
            tokenUrl: EXPECTED_OAUTH_URLS.tokenUrl,
            registrationUrl: EXPECTED_OAUTH_URLS.registrationUrl,
            client: { mode: "dcr" },
          },
        },
      },
    });
  });

  it("ships deterministic, valid square PNG icons matching the official brand mark", () => {
    for (const spec of PLUGIN_ICON_SPECS) {
      const filePath = join(DEFAULT_PLUGIN_DIR, "assets", spec.file);
      const actual = readFileSync(filePath);
      const dims = readPngDimensions(actual);
      expect(dims, spec.file).toEqual({ width: spec.size, height: spec.size });
      const regenerated = createBrandIconPng(spec.size, spec.theme);
      expect(actual.equals(regenerated), `${spec.file} in sync`).toBe(true);
    }
  });

  it("ships a valid, synced Claude Code / Cowork plugin manifest targeting the same MCP gateway", () => {
    const manifest = readJson(
      join(DEFAULT_CLAUDE_PLUGIN_DIR, ".claude-plugin", "plugin.json"),
    );
    expect(manifest.name).toBe("open-artifacts-mcp");
    expect(manifest.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(manifest.privacyPolicyUrl).toBe(
      "https://open-artifacts.com/privacy/",
    );
    expect(manifest.icon).toBe("./.claude-plugin/icon.png");
    expect(manifest.hooks).toBeUndefined();

    const mcp = readJson(join(DEFAULT_CLAUDE_PLUGIN_DIR, ".mcp.json"));
    expect(mcp).toEqual({
      mcpServers: {
        "open-artifacts": {
          type: "http",
          url: EXPECTED_MCP_URL,
        },
      },
    });

    // Claude directory icon (512x512) and onboarding skill stay byte-identical to plugin/.
    const claudeIcon = readFileSync(
      join(DEFAULT_CLAUDE_PLUGIN_DIR, ".claude-plugin", "icon.png"),
    );
    const pluginLogo = readFileSync(
      join(DEFAULT_PLUGIN_DIR, "assets", "logo.png"),
    );
    expect(readPngDimensions(claudeIcon)).toEqual({ width: 512, height: 512 });
    expect(claudeIcon.equals(pluginLogo)).toBe(true);

    const claudeSkill = readFileSync(
      join(DEFAULT_CLAUDE_PLUGIN_DIR, "skills", "get-started", "SKILL.md"),
    );
    const pluginSkill = readFileSync(
      join(DEFAULT_PLUGIN_DIR, "skills", "get-started", "SKILL.md"),
    );
    expect(claudeSkill.equals(pluginSkill)).toBe(true);
  });

  it("builds a byte-identical deterministic ZIP containing only the expected clean package files", () => {
    const first = buildAgentPluginZip({ write: false });
    const second = buildAgentPluginZip({ write: false });

    expect(first.sha256).toBe(second.sha256);
    expect(first.zipBuf.equals(second.zipBuf)).toBe(true);
    expect(first.entryNames).toEqual([
      "assets/icon-dark.png",
      "assets/icon.png",
      "assets/logo-dark.png",
      "assets/logo.png",
      "mcp.json",
      "plugin.json",
      "skills/get-started/SKILL.md",
    ]);

    const extracted = readZipEntries(first.zipBuf);
    expect([...extracted.keys()]).toEqual(first.entryNames);
    for (const relPath of first.entryNames) {
      const disk = readFileSync(join(DEFAULT_PLUGIN_DIR, relPath));
      expect(extracted.get(relPath)?.equals(disk), relPath).toBe(true);
    }
  });

  it("injects --demo-recording-url cleanly into the built ZIP without mutating source", () => {
    const demoUrl = "https://open-artifacts.com/demo/walkthrough";
    const built = buildAgentPluginZip({
      write: false,
      demoRecordingUrl: demoUrl,
    });
    const extracted = readZipEntries(built.zipBuf);
    const zipPlugin = JSON.parse(
      extracted.get("plugin.json")?.toString("utf8") ?? "{}",
    );
    expect(zipPlugin.extensions["com.openai"].review.demo_recording_url).toBe(
      demoUrl,
    );

    const diskPlugin = readJson(join(DEFAULT_PLUGIN_DIR, "plugin.json"));
    expect(
      diskPlugin.extensions["com.openai"].review.demo_recording_url,
    ).toBeUndefined();

    expect(() =>
      buildAgentPluginZip({
        write: false,
        demoRecordingUrl: "http://insecure.example/video",
      }),
    ).toThrow(/https:\/\//);
  });

  it("rejects lifecycle hooks, credentials, forbidden review keys, and invalid icons", () => {
    withTempPluginCopy((dir) => {
      mkdirSync(join(dir, "hooks"), { recursive: true });
      writeFileSync(join(dir, "hooks", "hooks.json"), '{"hooks":[]}\n');
      const res = validatePluginPackage(dir);
      expect(res.ok).toBe(false);
      expect(res.errors.some((e) => /hooks\/hooks\.json/.test(e))).toBe(true);
    });

    withTempPluginCopy((dir) => {
      const mcpPath = join(dir, "mcp.json");
      const mcp = readJson(mcpPath);
      mcp.mcpServers["open-artifacts"].extensions["com.openai"].auth.client = {
        mode: "dcr",
        clientSecret: "super-secret-value",
      };
      writeFileSync(mcpPath, JSON.stringify(mcp, null, 2));
      const res = validatePluginPackage(dir);
      expect(res.ok).toBe(false);
      expect(res.errors.some((e) => /secret|credential/i.test(e))).toBe(true);
    });

    withTempPluginCopy((dir) => {
      const pluginPath = join(dir, "plugin.json");
      const plugin = readJson(pluginPath);
      plugin.extensions["com.openai"].review.test_credentials = {
        email: "reviewer@example.com",
      };
      plugin.extensions["com.openai"].interface.shortDescription =
        "This subtitle is intentionally longer than thirty characters";
      writeFileSync(pluginPath, JSON.stringify(plugin, null, 2));
      const res = validatePluginPackage(dir);
      expect(res.ok).toBe(false);
      expect(res.errors.some((e) => /test_credentials/.test(e))).toBe(true);
      expect(res.errors.some((e) => /shortDescription/.test(e))).toBe(true);
    });

    withTempPluginCopy((dir) => {
      writeFileSync(join(dir, "assets", "icon.png"), "not-a-png");
      const res = validatePluginPackage(dir);
      expect(res.ok).toBe(false);
      expect(res.errors.some((e) => /not a valid PNG/.test(e))).toBe(true);
    });
  });
});
