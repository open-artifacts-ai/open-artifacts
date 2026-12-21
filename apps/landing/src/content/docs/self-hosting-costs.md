---
title: Self-hosting costs
description: What an instance costs on Cloudflare's free and paid plans.
order: 17
---

Every feature works on the Cloudflare Workers Free plan. For personal use, an instance usually costs nothing.

## What it uses

| Cloudflare product | Used for |
|---|---|
| Workers | The app, the MCP server, the API, and artifact serving |
| D1 | Metadata and the search index |
| R2 | Artifact files and thumbnails |
| KV | OAuth state for MCP clients |
| Durable Objects | Live-page data, one per artifact |
| Access (Zero Trust) | Login |
| Vectorize and Workers AI | Recall by meaning (optional) |

## Access login seats

Every person who logs in to your instance through Cloudflare Access, viewers included, uses a Zero Trust seat. A seat is held until you remove the user, however many times they log in.

- **Free plan:** up to 50 users at no cost. Once all 50 seats are used, new users can't log in.
- **Pay-as-you-go:** $7 per user per month, and every user is billable, not just those past 50.

To see or free seats, open **Zero Trust → Team & Resources → Users** in the Cloudflare dashboard. You can also turn on seat expiration there, so people who haven't logged in for a while stop using a seat. Sources: Cloudflare's [seat management](https://developers.cloudflare.com/cloudflare-one/team-and-resources/users/seat-management/) docs and [Zero Trust plans](https://www.cloudflare.com/plans/zero-trust-services/).

A personal instance uses one seat. For a team, count everyone you'll share with. A login option that doesn't use Access is planned.

## Recall by meaning

Recall by meaning lets an agent find a saved page, comment or decision by what it means, not only by the words in it. Keyword search always works and is the fallback. With recall on, Open Artifacts uses both.

Setup turns it on by default, on a new install and on `--upgrade`. It creates one index for your instance (`<name>-recall-eg2-256`) in your Cloudflare account. The text of an entry goes to an embedding model that runs inside the same Cloudflare account, through the Workers AI binding. It is not sent anywhere else.

- **Free plan:** the index holds about 19,500 entries at 256 dimensions. Past that, new entries stay keyword-only: they are still saved and still found by their words.
- **Permission:** creating the index needs the optional Vectorize Write permission on the deploy token. The token link cannot select it, so add it by hand: in the token form, under Account permissions, pick Vectorize and set it to Write. Without it, recall stays off and search stays keyword-only. Setup says so in one line and carries on. If an index with the recall name already exists but has other dimensions, another metric or a field of the wrong type, setup leaves it untouched, keeps recall off and says what differs: delete or rename it, then rerun setup. Workers AI needs no extra token permission.
- **Both lists need it:** `list_user_decisions` and `memory_search` (your private Memory notes, plus decisions and comment threads on the main connection) use the same index. `AI` and `RECALL_INDEX` must both be bound on the Worker. If either is missing, or recall is paused for the day after a Workers AI allowance or index error, both tools answer by keywords only and say `recall: "keyword"`.
- **Backfill:** nothing to run. The scheduled job embeds entries and Memory notes that existed before recall was bound, notes you edit, everything again if the index is deleted and recreated empty (checked on every run), and it removes the vectors of Memory notes you delete or that expire.
- **Check it:** `/healthz` reports `recall` as `hybrid` (by meaning and keywords) or `keyword`, and `oa-bus doctor` shows the same as "Recall".
- **Opt out:** pass `--no-recall` to setup. Nothing is created, and `--upgrade` keeps the choice.

## Built-in AI and AI Gateway

Built-in `@Assistant` uses the same `AI` binding (Workers AI) as recall by meaning. The default model (`@cf/deepseek-ai/deepseek-v4.1-flash-1214`) runs directly inside your Cloudflare account with no `AI_GATEWAY_ID` required, and self-hosted usage is never metered by Open Artifacts.

To route requests through Cloudflare AI Gateway (for logging, rate limits, Zero Data Retention policies, or multi-provider Unified Billing models), set the optional `AI_GATEWAY_ID` Worker var in `apps/server/wrangler.jsonc`. See `docs/self-hosting/ai-gateway-and-bindings.md` in the repository for gateway setup, optional bindings (`IMAGES`, `RL_GITHUB_WEBHOOK`, `RL_GITHUB_READ`), and optional secrets (`SIGNING_KEYS_JSON`, `APNS_*`, `IOS_APP_ID`).

## Staying within the free plan

The free plan allows 100,000 Worker requests a day and 10 ms of CPU time per request. Open Artifacts is built to those limits:

- Markdown, code highlighting, PDFs, and diffs render in the viewer's browser, not the Worker.
- Large uploads stream straight to R2 instead of passing through the Worker.
- Every request path is tested against the CPU budget.

The dashboard's **Usage** page shows today's requests, database reads and writes, and KV writes, plus a CPU card with how many requests hit the CPU limit and how much CPU a typical busy request uses. It warns as you near the limits. It needs an optional `ANALYTICS_TOKEN` secret with Account Analytics read access; without it, the page explains how to add one.

## Free vs Paid limits

An instance applies the Workers Free limits unless its Worker variable `PLAN` is `paid`. Setup sets `PLAN` from your Cloudflare plan: `paid` when it reads Workers Paid or you pass `--yes-paid`, otherwise `free`. Pass `--plan paid` or `--plan free` to choose it yourself. `/healthz` reports the value as `plan`.

| Limit | Workers Free | Workers Paid |
|---|---|---|
| Live-page data document size | {LIMIT_DATA_DOC_FREE} | {LIMIT_DATA_DOC_PAID} |
| MCP request size | {LIMIT_MCP_BODY_FREE} | {LIMIT_MCP_BODY_PAID} |
| CPU time per request | 10 ms | 30 seconds |

## Hitting the CPU limit

On the Workers Free plan, each request gets 10 ms of CPU time. A request that needs more is stopped by Cloudflare. You might notice:

- A publish or a page load that fails, sometimes with Cloudflare's **Error 1102** ("Worker exceeded resource limits").
- An agent reporting a failed publish that works when it tries again.
- A note at the end of an agent's tool result saying your instance hit the free-plan CPU limit several times today. It appears once there are 3 or more hits in a day.
- A notice in the dashboard saying your instance hit the CPU limit today.

It usually comes from bursts of large publishes. A few hits a day are normal, and a retry generally succeeds.

To see how often it happens, open **Settings → Usage** in the dashboard. The CPU card shows how many requests hit the limit today and how much CPU a typical busy request uses compared with the 10 ms budget.

If it happens often, move the account to Workers Paid ($5 a month), which raises the limit to 30 seconds per request. In the Cloudflare dashboard, go to **Workers & Pages → Plans** and choose Paid. The CPU limit rises right away. To also get the Paid size limits above, run setup again with `--upgrade --plan paid`.

## When to upgrade

The free plan handles personal use; sustained bursts of large publishes can exceed the 10 ms CPU limit. Workers Paid ($5 a month) is recommended for heavy or team use.

Consider Workers Paid (from $5 a month) if you publish heavily, share public links that get a lot of traffic, or run busy live pages. Paid plans raise the request and CPU limits. After upgrading, run setup again with `--upgrade --plan paid` so the instance uses the Paid limits too.

Server-side thumbnails (Browser Run) are best-effort and work best on Workers Paid. On Free, previews fall back to the in-browser capture.

Cloudflare's free allowances change from time to time. Check Cloudflare's pricing pages for the current numbers.

### Collaborative Docs on Workers Free

Docs are available on Workers Paid by default and eligible on Workers Free. Workers Free creation and live access to existing Docs require `docs.enabled`, off by default. Hosted and Workers Paid keep live access. On all plans this flag controls inline comments and agent highlights. Their `DocRoom` instances share the account's Durable Object requests, SQLite rows written, and 5 GB storage allowance with `BusHub`, `UserPresence`, and `ArtifactRuntime`. Free includes 100,000 Durable Object requests and 100,000 SQLite rows written daily; `setAlarm()` also counts as a row written. Reaching an account allowance can interrupt other features until the daily reset. See [Cloudflare pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/) and [limits](https://developers.cloudflare.com/durable-objects/platform/limits/).

Free DocRooms enforce four inbound update frames per second per socket and actor, and up to 2,000 writes per room per UTC day across WebSockets and edit_doc. Suggestions have 400 credits and direct edits have 1,600. Each room reserves 16 credits at a time. Hibernation can leave unused credits and an attempted agent edit consumes a credit even if validation fails. This reserves headroom for other work but is not an account-wide quota guarantee: multiple rooms and other features still share the allowance. A missing `PLAN` uses Free limits.

A Doc's stored Yjs-state cap is shown in the editor and applies on every plan. Local compaction and agent conversion timings are development measurements, not proof of Cloudflare production CPU compliance. Production CPU and staging acceptance still require separate measurement.
