# Docs sync (#3313)

`apps/landing/src/content/docs/**/*.md` stay the source of truth in git. This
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
  `/^[a-z0-9]+(?:-[a-z0-9]+)*$/`. Hub page document ids are slugs. Connector
  guides and links use flat slugs, so `connectors/codex.md` becomes `connectors-codex`.
- Every placeholder is filled from the same list the landing site uses
  (`apps/landing/src/lib/placeholders.ts`), and an unfilled one fails the run:
  no page is ever published with `{LIMIT_…}` in it.
- `](/docs/<slug>/…)` becomes `](/<slug>/…)`, and
  `https://open-artifacts.com/docs/…` becomes
  `https://docs.open-artifacts.com/…`.
- A page with no sidebar section fails the run instead of being filed by guess:
  add `section:` to its frontmatter, or list it in `SECTION_BY_SLUG`.

## Theme files

`theme/docs/` and `theme/blog/` are the site themes. Each is published into the
Hub artifact's `theme/` prefix (`manifest`: `theme/layout.html`,
`theme/index.html`, `theme/styles.css`, plus `theme/favicon.svg` and
`theme/og-default.png`), and `siteApp` serves them at `/_theme/*`.

- `layout.html` is every page; `index.html` is the Hub's home route.
- Only the documented tokens are used (design 3.5). Both files carry no
  JavaScript at all: the rendered page's CSP is `script-src 'none'`.
- `styles.css` is plain CSS with no imports or external URLs, and both themes
  declare the same light/dark palette (a test fails if they drift).

### Markup the server generates into the slots

The CSS styles what the server puts in `{{{site.navHtml}}}`,
`{{{site.indexHtml}}}` and `{{{site.searchHtml}}}`. Keep to this markup:

```html
<!-- site.navHtml (docs) -->
<div class="nav-group">
  <p class="nav-title">Getting started</p>
  <ul>
    <li><a href="/setup" aria-current="page" class="current">Set up Open Artifacts</a></li>
  </ul>
</div>

<!-- site.indexHtml (docs home) -->
<ul class="cards">
  <li><a class="card" href="/setup"><h2>Set up Open Artifacts</h2><p>Summary</p></a></li>
</ul>

<!-- site.indexHtml (blog home) -->
<ul class="posts">
  <li><p class="post-date">30 November 2026</p><a href="/slug"><h2>Title</h2><p>Summary</p></a></li>
</ul>

<!-- site.searchHtml -->
<ol class="results">
  <li><a href="/setup">Title</a><p>snippet with <mark>match</mark></p></li>
</ol>
```

## Pinning a page's version

A Hub page may carry `pinnedVersion` (a whole number, 1 or more). With it, the
site serves that version instead of the newest, and a pinned page **behind** the
newest version is left out of `/search` until it is published again — Leo's
pick (`keep_pinned_exclude_search`) on the design page
(https://artifacts.leourbina.com/a/J3QKYJvS1ansb7o9).

A page may also carry `artifactVersion` (the newest version its publisher
recorded). The CMS uses it to say where a pin stands ("Behind: newest is v5")
because the editor runs in the viewer's sandboxed frame, which has no cookie and
no `/api`: it cannot read the artifact's version itself, and it says so rather
than guessing when the field is absent.

The CMS sets a pin with the row's Version field and clears it with **Publish
latest**. Clearing replaces the document (`set`, not `update`): an `update` with
the field missing would leave the old pin in place. The docs sync never pins:
every page it publishes is the newest one.

## Hub CMS

`hub/index.html` is the in-app editor for a Site Hub: it is published as the
Hub artifact's `index.html`, so it opens at `/a/<hub-id>` on APP_HOST. It edits
the same two collections the site reads (`config/site`, `pages/*`) through
`window.openArtifacts.db`, so the Hub is published with
`capabilities: { db: true, viewer: true }` and `dataWriters: "editors"`.
It is the only file here with JavaScript, and the custom domain never serves
it.

## What this PR does not do

The landing side of the move is a separate PR, after Slice 2 (hub mode) is
live: `apps/landing/src/pages/docs/*` removal so `public/_redirects` 301s win,
and the `llms.txt` links pointing at `docs.open-artifacts.com/<slug>.md`.
