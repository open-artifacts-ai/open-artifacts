---
name: verify
description: Check a change and prove its behavior against local self-hosted and hosted installs.
---

From the repo root with Node >=22.13 and the pinned pnpm, run `scripts/check.sh`.
Fix failures before continuing. For non-UI changes, also exercise the affected
command or API with a valid input and one expected failure in a disposable fixture.

For app changes, use the real Playwright fixtures. They build the dashboard,
start local Wrangler with temporary storage and test identities, then shut it
down. Use only synthetic data. Never point these tests at a deployed instance.
Replace the example spec with coverage for the changed surface in each suite.

```bash
set -eo pipefail
proof=$(mktemp -d)
echo "$proof"
pnpm --filter @oa/dashboard exec playwright install chromium
unset HOSTED OA_E2E_HOSTED
for mode in real hosted; do
  pnpm --filter @oa/dashboard exec playwright test -c "playwright.$mode.config.ts" \
    --project=chromium agent-actions.spec.ts --output="$proof/$mode" \
    2>&1 | tee "$proof/$mode.log"
done
```

The real config is self-hosted. The hosted config sets `OA_E2E_HOSTED=1`,
which the fixture maps to Worker `HOSTED=1`. Confirm the mode via `me.instance.hosted`.
Use a free `OA_E2E_PORT` and the next port for the embedder.

In both modes, verify the intended result after reload and a refusal (e.g.
a viewer cannot edit, sees an error and leaves data unchanged). For UI, compare
desktop and 390px in light and dark against the design, including error states.
In the spec, capture each state with
`await page.screenshot({ path: test.info().outputPath("desktop-light.png") })`
using distinct names. Report the SHA, commands, observed results and sanitized
logs/screenshots. Keep raw traces and credentials private.
