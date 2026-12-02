# Docs sync (#3313)

`apps/landing/src/content/docs/*.md` stay the source of truth in git. This
script turns them into what the docs site serves once the Docs Hub exists:

- one **public Markdown artifact** per page, with every placeholder filled;
- one **`pages` document** per page in the Docs Hub's live data, holding the
  metadata the Hub renders from (title, summary, sidebar section, order);
- the Hub's **`config`/`site` document**: title, tagline, and the sidebar in
  reading order.

Nothing here talks to `apps/server/src/site/` (Slice 1). It only uses the
public REST API, so it works against any instance.

## Dry run (default)

```sh
node --experimental-strip-types scripts/site-sync/cli.ts
node --experimental-strip-types scripts/site-sync/cli.ts --json > /tmp/docs-plan.json
node --experimental-strip-types scripts/site-sync/cli.ts --out /tmp/docs-plan
```

A dry run never touches the network. `--out` writes the resolved Markdown for
every page plus `plan.json`, which is what to read before publishing.

## Publish

```sh
OA_API_URL=https://artifacts.example.com \
OA_TOKEN=<personal access token> \
node --experimental-strip-types scripts/site-sync/cli.ts \
  --publish --hub <docs-hub-artifact-id> --artifact-ids docs-artifacts.json
```

`docs-artifacts.json` maps slug to the page artifact published last time
(`{"setup": "CkyAe3uSYRnYthKz"}`). With it, a re-run versions the same
artifacts instead of creating a new one per page; without it, every run creates
new artifacts.

## Rules the code holds to

- A page's slug is its file name and must match
  `/^[a-z0-9]+(?:-[a-z0-9]+)*$/`. Hub page document ids are slugs.
- Every placeholder is filled from the same list the landing site uses
  (`apps/landing/src/lib/placeholders.ts`), and an unfilled one fails the run:
  no page is ever published with `{LIMIT_…}` in it.
- `](/docs/<slug>/…)` becomes `](/<slug>/…)`, and
  `https://open-artifacts.com/docs/…` becomes
  `https://docs.open-artifacts.com/…`.
- A page with no sidebar section fails the run instead of being filed by guess:
  add `section:` to its frontmatter, or list it in `SECTION_BY_SLUG`.

## What this PR does not do

The landing side of the move is a separate PR, after Slice 2 (hub mode) is
live: `apps/landing/src/pages/docs/*` removal so `public/_redirects` 301s win,
and the `llms.txt` links pointing at `docs.open-artifacts.com/<slug>.md`.
