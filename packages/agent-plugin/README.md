# Open Artifacts Agent Plugin Package

Reproducible submission package and deterministic ZIP builder for the official AI connector and plugin directories (`#5661`):

- **ChatGPT & Codex Plugins Directory** (`plugin/`): portable Agent Plugins 1.0.0 package (`plugin.json`, `mcp.json`, `skills/get-started/SKILL.md`, and 4 light/dark official brand PNG icons under `assets/`).
- **Claude Code / Cowork Plugin Directory** (`claude-plugin/`): standalone Claude plugin manifest (`.claude-plugin/plugin.json`, `.mcp.json`, and `skills/get-started/SKILL.md`) targeting `https://mcp.open-artifacts.app/mcp`.

## Build and verify

```bash
# Validate manifests, assets, zero-hooks and zero-secrets guards, and build deterministic ZIP
pnpm --filter @oa/agent-plugin build

# Verify without writing dist/
pnpm --filter @oa/agent-plugin verify

# Include the recorded walkthrough URL when building a submission ZIP
node packages/agent-plugin/scripts/build.mjs --demo-recording-url https://example.org/walkthrough

# Regenerate the 4 official brand PNG icons in plugin/assets/
pnpm --filter @oa/agent-plugin icons

# Run unit tests and typecheck
pnpm --filter @oa/agent-plugin test
pnpm --filter @oa/agent-plugin typecheck

# Validate the Claude plugin folder with Claude Code CLI
claude plugin validate ./packages/agent-plugin/claude-plugin
```

The build writes `packages/agent-plugin/dist/open-artifacts-agent-plugin.zip` (gitignored).

## Submission reminders

- Reviewer credentials are never stored in this repository or ZIP; enter the dedicated non-MFA reviewer test account only in the directory submission form.
- Complete domain verification (`/.well-known/openai-apps-challenge` for OpenAI, `/.well-known/google-connected-apps` for Gemini) on `mcp.open-artifacts.app` before running Scan Tools.
