import type { ConnectorId } from "./connectors.ts";

export type ConnectorCategory =
  | "desktop-app"
  | "editor"
  | "cli-harness"
  | "web-app";

export type ConnectorConfigFormat =
  | "json-mcpServers"
  | "json-servers"
  | "json-opencode"
  | "toml"
  | "remote-mcp";

export interface ConnectorDefinition {
  readonly id: ConnectorId;
  readonly displayName: string;
  readonly category: ConnectorCategory;
  readonly configFormat: ConnectorConfigFormat;
  readonly receivesComments: boolean;
  readonly supportsOneClick: boolean;
  readonly logoKey: ConnectorId;
}

export const CONNECTOR_REGISTRY: readonly ConnectorDefinition[] = [
  {
    id: "claude-desktop",
    displayName: "Claude Desktop",
    category: "desktop-app",
    configFormat: "json-mcpServers",
    supportsOneClick: true,
    receivesComments: false,
    logoKey: "claude-desktop",
  },
  {
    id: "claude-code",
    displayName: "Claude Code",
    category: "cli-harness",
    configFormat: "json-mcpServers",
    supportsOneClick: true,
    receivesComments: true,
    logoKey: "claude-code",
  },
  {
    id: "vscode",
    displayName: "VS Code",
    category: "editor",
    configFormat: "json-servers",
    supportsOneClick: true,
    receivesComments: false,
    logoKey: "vscode",
  },
  {
    id: "cursor",
    displayName: "Cursor",
    category: "editor",
    configFormat: "json-mcpServers",
    supportsOneClick: true,
    receivesComments: false,
    logoKey: "cursor",
  },
  {
    id: "codex",
    displayName: "Codex",
    category: "cli-harness",
    configFormat: "toml",
    supportsOneClick: true,
    receivesComments: true,
    logoKey: "codex",
  },
  {
    id: "antigravity",
    displayName: "Antigravity",
    category: "desktop-app",
    configFormat: "json-mcpServers",
    supportsOneClick: true,
    receivesComments: true,
    logoKey: "antigravity",
  },
  {
    id: "opencode",
    displayName: "OpenCode",
    category: "cli-harness",
    configFormat: "json-opencode",
    supportsOneClick: true,
    receivesComments: true,
    logoKey: "opencode",
  },
  {
    id: "windsurf",
    displayName: "Windsurf",
    category: "editor",
    configFormat: "json-mcpServers",
    supportsOneClick: true,
    receivesComments: false,
    logoKey: "windsurf",
  },
  {
    id: "chatgpt",
    displayName: "ChatGPT",
    category: "web-app",
    configFormat: "remote-mcp",
    supportsOneClick: false,
    receivesComments: false,
    logoKey: "chatgpt",
  },
  {
    id: "gemini",
    displayName: "Gemini",
    category: "web-app",
    configFormat: "remote-mcp",
    supportsOneClick: false,
    receivesComments: false,
    logoKey: "gemini",
  },
] as const;

// CLI-only harnesses deliberately have no ConnectorId or Desktop writer.
export const GUIDED_APPS = [
  {
    id: "t3code",
    displayName: "T3 Code",
    receivesComments: true,
    supportsOneClick: false,
  },
  {
    id: "pi",
    displayName: "Pi",
    receivesComments: true,
    supportsOneClick: false,
  },
  {
    id: "orca",
    displayName: "Orca",
    receivesComments: false,
    supportsOneClick: false,
  },
] as const;
export type GuidedId = (typeof GUIDED_APPS)[number]["id"];
