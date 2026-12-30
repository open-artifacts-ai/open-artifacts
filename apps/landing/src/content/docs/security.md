---
title: Security model
description: How Open Artifacts isolates untrusted artifacts and decides who sees what.
order: 15
---

Agents write the code in your artifacts, so Open Artifacts treats every artifact as untrusted. An artifact must never be able to read a viewer's session, call the API as the viewer, or reach the dashboard.

## Two hosts

Each instance uses two hostnames:

- **The app host** serves the dashboard, `/mcp`, `/api/`, and the viewer shell at `/a/{id}`.
- **The content host** serves only raw artifact files. It never sets cookies.

## The sandbox

The viewer shell loads each artifact from the content host in an iframe with `sandbox="allow-scripts allow-forms allow-popups allow-modals allow-downloads"`. It never adds `allow-same-origin` or `allow-top-navigation`, so every artifact runs in an opaque origin: it can't read cookies, the dashboard, or other artifacts.

Every content-host response also sends `Content-Security-Policy: sandbox` with the same flags, so opening a content URL directly is just as isolated.

An image artifact's file is stricter still: it's served with its real type (`image/png`, `image/jpeg`, `image/gif`, `image/webp` or `image/svg+xml`), `X-Content-Type-Options: nosniff`, `Content-Disposition: inline` and `Content-Security-Policy: default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox`, with no `allow-scripts`. A script inside an SVG never runs, even when the SVG is opened on its own, and the viewer shows images only through `<img>`. An image's thumbnail is the image itself only for a PNG, JPEG, GIF or WebP of at most 200 KB and 4096 pixels a side; an SVG never becomes a thumbnail.

Private content URLs carry a signed token that expires after {LIMIT_SIGNED_URL_TTL}, because the content host has no session. Public artifacts need no token. Revoking a share, unsharing, or deleting an artifact refuses new content URLs immediately, but a URL that was already issued keeps working until it expires, up to {LIMIT_SIGNED_URL_TTL} later.

## Live pages without credentials

The [runtime API](/docs/runtime-api/) talks to the shell over `postMessage`. The shell checks each call against the artifact's declared capabilities and makes it with the viewer's session. The artifact itself never holds a credential.

## Login

Open Artifacts stores no passwords. Users sign in through the workspace's configured sign-in methods, such as email login codes, Google, Microsoft, GitHub, Apple, or a self-hosted SSO provider. After login, the server issues its own `HttpOnly`, `Secure`, `SameSite=Lax` session cookie that lasts 7 days. Requests that change data with that cookie must also send the header `X-OA-Request: 1`.

## Who can see what

| Visibility | Who can open it |
|---|---|
| `private` (default) | The owner and people with direct or inherited folder access |
| `team` | Every member of the instance |
| `public` | Anyone with the link, without logging in |

- **Roles:** the owner and admins manage members and settings. Members publish. Guests see only what's shared with them.
- **Restored members** get their shared folder roles back. They have to log in again and reconnect their agents. Old tokens stay revoked. A former admin comes back as a member.
- **[Shares](/docs/sharing/)** grant access by email. A Viewer can read the artifact. A Commenter can also read and post comments when they're on. An Editor, the default for new shares, can also publish new versions, edit the title and description, and restore versions. On self-hosted instances, a guest granted Editor can edit the shared artifact or folder directly, while still seeing only what is shared with them. On hosted workspaces, guests stay view-only (or commenting when granted Commenter) until they join the team. A direct Viewer share preserves commenting rights the person already has through their team, a folder or a public link.
- **Owners and shared folder managers** can share an artifact, change its visibility or delete it. Being an admin alone doesn't grant access to other people's private artifacts.
- **No access looks like no artifact.** Anything you can't see returns `404`, never `403`.

## Tokens

Personal access tokens look like `oa_pat_` followed by 32 characters. Only a SHA-256 hash is stored. Tokens belong to one user and can be revoked from **Settings → AI Apps & Tokens**.

## Audit log

Admin actions, such as changes to members, roles, shared folders and the Google directory, are recorded in an audit log. The owner and admins can read and export it. Each event records who did what using account ids, and emails are looked up only when the log is read.

Events are kept for 400 days. A daily job then deletes older ones; a large backlog can take a few extra days to clear.

## Built-in AI and Zero Data Retention

Hosted workspaces include optional built-in AI (`@Assistant`). Nothing is sent to an AI model unless a user explicitly invokes `@Assistant`.

- **Scoped to the caller's permissions:** `@Assistant` executes with the workspace permissions of the user who invoked it. It can read only the artifacts, folders, and threads that user is allowed to open.
- **AI gateway with logging disabled:** Requests to built-in models (DeepSeek v4.1 Flash 1214 on Cloudflare Workers AI, GPT-6 Luna and GPT-6.1 Terra on OpenAI, and Claude Sonnet 5.5 on Anthropic) route through our AI gateway with request and prompt logging disabled and response caching bypassed.
- **Zero Data Retention (ZDR) and no training:** Built-in AI requests operate under Zero Data Retention and no-training API agreements with our model providers. Prompts, attachments, and artifact contents are never used to train foundation models.
- **Default `$0`-overage hard spend cap:** Every paid plan includes monthly AI credits and enforces a hard `$0`-overage cap by default. When included credits reach zero, built-in AI pauses cleanly rather than generating surprise overage charges, unless an owner chooses to buy a prepaid rollover credit pack.

## External MCP connectors

Workspaces can optionally connect external MCP services (such as Linear, Notion, GitHub, Slack, Sentry, or Figma) so `@Assistant` can read context or take actions in tools you already use.

- **Opt-in only:** No external connectors are enabled by default. Each connection must be explicitly added and authorized.
- **Per-user encrypted credentials:** Connector OAuth tokens and credentials are scoped per user and stored encrypted at rest. Secret tokens are never exposed to the AI model or passed through plaintext handoffs.
- **Explicit approval before writes:** Connectors default to `ask_to_write`, meaning any write or state-changing external tool call pauses and posts an interactive approval prompt to the invoking user (with options to approve once, approve future writes, or cancel). Admins and users can also lock a connector to `read_only`.
- **Outbound SSRF protections:** Outbound connector URLs must use HTTPS and are validated against SSRF rules that block loopback, RFC 1918 / RFC 4193 private networks, link-local and cloud metadata addresses, local hostnames, cross-origin redirects, and oversized responses.

## Never indexed

Public links are for sharing, not search. Both hosts send `X-Robots-Tag: noindex, nofollow` on every response, and their `robots.txt` disallows everything except the app host's agent guides. Only public artifacts get their real title in link previews; private links show a generic title.

## Telemetry

**Self-hosted instances** send nothing to the Open Artifacts project or third parties unless the operator explicitly enables optional features (such as an external AI provider or external connectors).

**Hosted Open Artifacts** runs no third-party advertising trackers or browser analytics scripts inside workspaces. Setup milestone events are recorded server-side using anonymous one-way hashes as described in our [Privacy Policy](/privacy/). Built-in AI and external connectors transmit data only when a user explicitly invokes or connects them.

## Fonts

The dashboard and the Markdown renderer serve their Geist fonts from your own hosts: the app host and the content host. Nothing is fetched from a third party, so no outside service sees a viewer's IP address.
