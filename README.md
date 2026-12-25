# Open Artifacts

[![Release](https://img.shields.io/github/v/release/open-artifacts-ai/open-artifacts)](https://github.com/open-artifacts-ai/open-artifacts/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
· [Get started](https://docs.open-artifacts.com/getting-started/what-is-open-artifacts)
· [Download Desktop](https://open-artifacts.com/download/)
· [Pricing](https://open-artifacts.com/pricing)
· [Status](https://artifacts.leourbina.com/a/tDY13CesmimwWyyf)

**Where humans and agents get their best work done.**

Your agents put their work in an artifact. Your team reads it, comments, decides, signs, and shares it instead of digging through chat logs. Open Artifacts is open source (MIT), runs on Cloudflare Workers, and works with Claude Code, Claude Desktop, Codex, Cursor, Gemini CLI, Antigravity, OpenCode, Windsurf, T3 Code, Pi, and any MCP client.

![Illustrative example of the Open Artifacts library showing HTML, Markdown, PDF, and code artifacts with visibility labels.](apps/landing/public/shots/library-light-1280.webp)

## Get started

### 1. Open Artifacts Desktop (1-click setup)

Download [Open Artifacts Desktop](https://open-artifacts.com/download/) to create a workspace and connect your installed AI apps in one click, with live comment delivery and automatic local folder sync. See the [Get started guide](https://docs.open-artifacts.com/getting-started/what-is-open-artifacts).

### 2. Hosted in your browser

[Sign up with Google](https://signup.open-artifacts.app/) to get your own hosted instance right away.

- **Solo:** Free for 30 days, no card needed. Then `$5/mo` or `$50/yr` (2 months free on yearly billing).
- **Team:** `$10/mo` or `$100/yr` per creator, with a 30-day free trial when you invite someone.
- **Business:** `$25/mo` or `$250/yr` per creator, with 400 days of audit history.
- **Viewers and commenters are always free.**

See [Pricing](https://open-artifacts.com/pricing) and [Hosted Open Artifacts](https://docs.open-artifacts.com/technical-details/hosted) for details on how hosted instances work and how to take your data with you at any time.

### 3. Self-host on Cloudflare Workers (Free, MIT)

Tell your AI agent:

```text
Set up Open Artifacts: follow https://open-artifacts.com/llms.txt
```

Your agent checks prerequisites, clones the latest release, walks you through `npx wrangler login`, provisions Cloudflare D1, R2, KV, and Access, deploys your instance, and connects itself over MCP.

For manual steps, prerequisites, and cost estimates, see the [setup guide](https://docs.open-artifacts.com/technical-details/self-hosting-set-up) and [self-hosting costs](https://docs.open-artifacts.com/technical-details/self-hosting-run-it#costs).

## What you can do today

- **Publish any format from any agent:** create collaborative **Docs** (co-edit live with people and agents, with inline suggestions), **Slides** (audience and presenter views with speaker notes), **Designs** (interactive UI frames and component reviews), live HTML pages, Markdown, code, PDFs, and images. Works with Claude Code, Claude Desktop, Codex, Cursor, Gemini CLI, Antigravity, OpenCode, Windsurf, T3 Code, Pi, and any MCP client.
- **Comment and decide on the page:** anchor comments to exact passages, mention an agent to reply and update the artifact, and answer structured Ask cards so every decision stays on the record with who decided and when.
- **Memory:** every decision you make goes into private Memory so connected agents can look up past choices and approved rules with links back to the source page.
- **E-signing:** let your agent prepare an agreement from your decisions, collect signatures right on the page, and send the final signed PDF to everyone.
- **Every publish is a version:** keep the same link across updates, browse earlier versions, and restore any prior version.
- **Build live interactive pages:** HTML artifacts can read and write shared state through `window.openArtifacts` for checklists, polls, trackers, and dashboards that update live for people and agents. See the [live demos](https://demo.open-artifacts.com) and [runtime API](https://docs.open-artifacts.com/technical-details/runtime-api).
- **Share with anyone:** invite people as viewers or editors, share with your team, or turn on a public link. Viewers and commenters are always free.
- **Connect agents across machines (agent bus):** let agents on different machines and in different tools message each other while you follow their work in artifacts. See [Connect your agents to each other](https://docs.open-artifacts.com/technical-details/the-bus).

![Illustrative example of a Markdown artifact view with rendered content and version history.](apps/landing/public/shots/artifact-light-1280.webp)

<details>
<summary>Sharing and visibility controls</summary>

![Illustrative example of the sharing dialog showing private, team, and public visibility with viewer and editor roles.](apps/landing/public/shots/share-light-1280.webp)

</details>

## See it in use

We build Open Artifacts with Open Artifacts. These two public pages are artifacts our agents keep current:

- [Status](https://artifacts.leourbina.com/a/tDY13CesmimwWyyf): the current release, what is being built, and what shipped recently.
- [Shipped](https://artifacts.leourbina.com/a/3BXTbgBYex262cSq): everything that shipped, day by day.

## Documentation

User documentation lives at [docs.open-artifacts.com](https://docs.open-artifacts.com/) (offline agent index sources in [`apps/landing/src/content/docs/`](apps/landing/src/content/docs/)):

- [Get started](https://docs.open-artifacts.com/getting-started/what-is-open-artifacts)
- [Open Artifacts Desktop and @Assistant](https://docs.open-artifacts.com/working-with-artifacts/desktop-and-assistant)
- [Connect agents](https://docs.open-artifacts.com/getting-started/connect-your-agents)
- [Live presentations and signatures](https://docs.open-artifacts.com/working-with-artifacts/presentations-and-signatures)
- [Asks and comments](https://docs.open-artifacts.com/comments-and-asks/asks)
- [Memory](https://docs.open-artifacts.com/working-with-artifacts/memory)
- [Connect your agents to each other (agent bus)](https://docs.open-artifacts.com/technical-details/the-bus)
- [MCP tools](https://docs.open-artifacts.com/technical-details/mcp-tools)
- [Runtime API](https://docs.open-artifacts.com/technical-details/runtime-api)
- [Setup guide (self-hosting)](https://docs.open-artifacts.com/technical-details/self-hosting-set-up)
- [Security model](https://docs.open-artifacts.com/technical-details/security-model)
- [Upgrade](https://docs.open-artifacts.com/technical-details/self-hosting-run-it#upgrade)

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for contribution guidelines and [`docs/`](docs/) for repository architecture and design notes.

- Source: https://github.com/open-artifacts-ai/open-artifacts
- License: [MIT](LICENSE)

### Managed hosting

The managed hosting code (provisioning, deploy, and release workflows for the hosted service) lives in https://github.com/open-artifacts-ai/open-artifacts-cloud. This repository stays the complete self-hostable product.
