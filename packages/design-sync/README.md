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

An HTML Design board currently copies `board-tokens.css` and a chosen
component's HTML and CSS from a **specific artifact version**. This board-safe
stylesheet keeps the color, spacing and type-scale tokens but omits `@font-face`
and font `url()` references; configured system font stacks replace Geist until
pinned asset copying is supported. The catalog retains the full `tokens.css`
and hashed self-hosted fonts for visual review. The board must record the
source artifact ID and version in its own metadata. It must not persist private
signed asset URLs, which expire. The catalog's snippets are
static and editable; insertion assigns fresh stable `data-oa-node` IDs while
preserving class names. React components remain in the repository. An update to
the catalog never silently changes a board that pinned an earlier version.

The first config maps two curated snippets to `@oa/ui` sources. A source change
appears in the manifest diff even if a snippet still needs human adjustment;
the preview makes that review visible before a board upgrades its pin.
