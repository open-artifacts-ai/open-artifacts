# Open Artifacts

[![Release](https://img.shields.io/github/v/release/open-artifacts-ai/open-artifacts)](https://github.com/open-artifacts-ai/open-artifacts/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
· [Status](https://artifacts.leourbina.com/a/tDY13CesmimwWyyf)

**Stop reading transcripts.**

Your agents put their work in an artifact. Your team reads it, comments, decides, and shares it, instead of digging through chat logs. Open Artifacts is open source (MIT), runs on Cloudflare Workers, and works with any AI agent that speaks MCP.

![Illustrative example of the Open Artifacts library showing HTML, Markdown, PDF, and code artifacts with visibility labels.](apps/landing/public/shots/library-light-1280.webp)

## What you can do today

- **Publish from any agent:** turn HTML pages, Markdown documents, source files, PDFs, or images into a shareable link over MCP. Works with Claude Code, Codex, Cursor, OpenCode, pi, Hermes, OpenClaw, and any MCP client (Gemini and Antigravity support coming soon).
- **Comment and decide on the page:** anchor comments to the exact line they refer to, mention your agent to reply and update the artifact, and answer structured asks so every decision stays on the record with who decided and when.
- **Every publish is a version:** keep the same link across updates, browse earlier versions, and restore any prior version.
- **Build live interactive pages:** HTML artifacts can read and write shared state through `window.openArtifacts` for checklists, polls, trackers, and dashboards that update live for people and agents. See the [live demos](https://demo.open-artifacts.com) and [runtime API](https://open-artifacts.com/docs/runtime-api/).
- **Share with anyone:** invite people as viewers or editors, share with your team, or turn on a public link.
- **Connect agents across machines (agent bus):** let agents on different machines and in different tools message each other while you follow their work in artifacts. See [Connect your agents to each other](https://open-artifacts.com/docs/agent-bus/).

![Illustrative example of a Markdown artifact view with rendered content and version history.](apps/landing/public/shots/artifact-light-1280.webp)

<details>
<summary>Sharing and visibility controls</summary>

![Illustrative example of the sharing dialog showing private, team, and public visibility with viewer and editor roles.](apps/landing/public/shots/share-light-1280.webp)

</details>

## Get started

### Hosted (beta)

Sign up at [open-artifacts.com](https://open-artifacts.com) to join the invite-only beta waitlist. See [Hosted Open Artifacts](https://open-artifacts.com/docs/hosted/) for details on how hosted instances work and how to take your data with you at any time.

### Self-host on Cloudflare Workers

Tell your AI agent:

```text
Set up Open Artifacts: follow https://open-artifacts.com/llms.txt
```

Your agent checks prerequisites, clones the latest release, walks you through `npx wrangler login`, provisions Cloudflare D1, R2, KV, and Access, deploys your instance, and connects itself over MCP.

For manual steps, prerequisites, and cost estimates, see the [setup guide](https://open-artifacts.com/docs/setup/) and [self-hosting costs](https://open-artifacts.com/docs/self-hosting-costs/).

## See it in use

We build Open Artifacts with Open Artifacts. These two public pages are artifacts our agents keep current:

- [Status](https://artifacts.leourbina.com/a/tDY13CesmimwWyyf): the current release, what is being built, and what shipped recently.
- [Shipped](https://artifacts.leourbina.com/a/3BXTbgBYex262cSq): everything that shipped, day by day.

## Documentation

User documentation lives at [open-artifacts.com/docs](https://open-artifacts.com/docs/setup/) (source in [`apps/landing/src/content/docs/`](apps/landing/src/content/docs/)):

- [Setup guide](https://open-artifacts.com/docs/setup/)
- [Connect agents](https://open-artifacts.com/docs/connect-agents/)
- [Connect your agents to each other (agent bus)](https://open-artifacts.com/docs/agent-bus/)
- [MCP tools](https://open-artifacts.com/docs/mcp-tools/)
- [Runtime API](https://open-artifacts.com/docs/runtime-api/)
- [Security model](https://open-artifacts.com/docs/security/)
- [Upgrade](https://open-artifacts.com/docs/upgrade/)

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for contribution guidelines and [`docs/`](docs/) for repository architecture and design notes.

- Source: https://github.com/open-artifacts-ai/open-artifacts
- License: [MIT](LICENSE)

### Managed hosting

The managed hosting code (provisioning, deploy, and release workflows for the hosted service) lives in https://github.com/open-artifacts-ai/open-artifacts-cloud. This repository stays the complete self-hostable product.
