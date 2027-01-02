# `oa-design-sync`

The repository is the source of truth for a Design System artifact. The local
CLI reads only paths named in `.design-sync/config.json`, expands local CSS
imports, packages self-hosted font assets, and publishes a static HTML/CSS
catalog with a `design-system.json` manifest. It never runs repository React
or npm scripts on the server.

```sh
node packages/design-sync/bin/oa-design-sync.mjs check
node packages/design-sync/bin/oa-design-sync.mjs sync --origin https://open-artifacts-staging.ilogan.app --state .design-sync/artifact.staging.json
```

Set `OA_TOKEN` through a local secret manager before `sync`; do not type a
literal token into shell history. The CLI does not print it. `sync`
creates a private artifact on first use. Later runs compare the bundle hash,
verify the remote version, and publish with `expectedVersion`. The state file
records the artifact ID, version, source commit and per-file hashes. A second
run with the same source is a no-op. For a different instance, use a separate
`--state` file. Review and commit the desired state file when that instance's
artifact ID should be shared by the team.

An HTML Artboard (`design_create` `html`/`files` or `design_apply` `html.<slug>`,
stored as a self-contained content-addressed file at
`design/artboards/<sha256>.html`) currently inlines `board-tokens.css` and a
chosen component's HTML and CSS from a **specific artifact version**. Because
HTML Artboards do not yet bundle immutable font files alongside their HTML
(128 KiB per board, 256 KiB total distinct files), this board-safe stylesheet
keeps the color, spacing and type-scale tokens while omitting `@font-face` and
font `url()` references in favor of configured system font stacks. The catalog
retains the full `tokens.css` and hashed self-hosted fonts for visual review.
Record the source artifact ID and version when pinning a board, and never
persist private signed asset URLs, which expire. The catalog's snippets are
static semantic HTML/CSS compatible with HTML Artboard inline text editing
while preserving class names; React components remain in the repository. An
update to the catalog never silently changes a board that pinned an earlier
version.

The first config maps two curated snippets to `@oa/ui` sources. A source change
appears in the manifest diff even if a snippet still needs human adjustment;
the preview makes that review visible before a board upgrades its pin.
