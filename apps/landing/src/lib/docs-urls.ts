export const DOCS_SITE = "https://docs.open-artifacts.com";

export const DOC_PATHS: Readonly<Record<string, string>> = Object.freeze({
  "get-started": "getting-started/what-is-open-artifacts",
  "connect-agents": "getting-started/connect-your-agents",
  "claude-and-chatgpt": "getting-started/connect-your-agents",
  "move-from-claude": "getting-started/connect-your-agents",
  desktop: "working-with-artifacts/desktop-and-assistant",
  assistant: "working-with-artifacts/desktop-and-assistant",
  formats: "working-with-artifacts/presentations-and-signatures",
  memory: "working-with-artifacts/memory",
  sharing: "working-with-artifacts/share-an-artifact",
  "asks-and-comments": "comments-and-asks/asks",
  "agent-bus": "technical-details/the-bus",
  "bus-installs": "technical-details/the-bus",
  hosted: "technical-details/hosted",
  "mcp-tools": "technical-details/mcp-tools",
  "runtime-api": "technical-details/runtime-api",
  security: "technical-details/security-model",
  "self-hosting-costs": "technical-details/self-hosting-run-it",
  setup: "technical-details/self-hosting-set-up",
  uninstall: "technical-details/self-hosting-run-it",
  upgrade: "technical-details/self-hosting-run-it",
});

export const DOC_ANCHORS: Readonly<Record<string, string>> = Object.freeze({
  "self-hosting-costs": "#costs",
  uninstall: "#uninstall",
  upgrade: "#upgrade",
  "connectors/antigravity": "#antigravity",
  "connectors/chatgpt": "#chatgpt",
  "connectors/claude-desktop": "#claude-desktop",
  "connectors/claude-web": "#claude-web",
  "connectors/gemini": "#gemini",
  "connectors/gemini-cli": "#gemini-cli",
  "connectors/kimi-code": "#kimi-code",
  "connectors/kimi-work": "#kimi-work",
  "connectors/orca": "#orca",
  "connectors/vscode": "#vs-code",
  "connectors/windsurf": "#windsurf",
});

export const CONNECTOR_SLUGS = [
  "antigravity",
  "chatgpt",
  "claude-code",
  "claude-desktop",
  "claude-web",
  "codex",
  "cursor",
  "gemini",
  "gemini-cli",
  "kimi-code",
  "kimi-work",
  "opencode",
  "orca",
  "vscode",
  "windsurf",
] as const;

export const DOCS_DEFAULT_PATH = "getting-started/what-is-open-artifacts";
export const DOCS_CONNECT_PATH = "getting-started/connect-your-agents";

/** Map a legacy Astro docs slug (e.g. `setup`, `connectors/codex`) to its live Mintlify URL. */
export function docsUrl(
  slug: string,
  opts: { md?: boolean; hash?: string } = {},
): string {
  const clean = slug.replace(/^\/+|\/+$/g, "").replace(/\.md$/, "");
  const path = clean.startsWith("connectors/")
    ? DOCS_CONNECT_PATH
    : (DOC_PATHS[clean] ?? DOCS_DEFAULT_PATH);
  const ext = opts.md ? ".md" : "";
  const hash = opts.hash ?? (opts.md ? "" : (DOC_ANCHORS[clean] ?? ""));
  return `${DOCS_SITE}/${path}${ext}${hash}`;
}
