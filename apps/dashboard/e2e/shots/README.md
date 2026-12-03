# Option C: project rail shots

Taken from the dashboard's mock bus (`/agents?mock=bus`) by
`e2e/agents-rail.spec.ts`, with three changes in that spec only: the first agent
sits on a tailnet machine (`leonardos-macbook-pro.tailb6503e.ts.net`) and holds a
role equal to its own name, and one extra agent has no name yet.

Refresh them with:

```
RAIL_C_SHOTS_DIR=apps/dashboard/e2e/shots \
  pnpm --filter @oa/dashboard exec playwright test e2e/agents-rail.spec.ts
```

| File | What it shows |
| --- | --- |
| `rail-c-light-1280-1-rail.png` | 1280, light: the rail column (Projects, Machines, Apps, each A to Z with counts) with "open-bus" picked, the list narrowed to that project, the panel following it. |
| `rail-c-light-1280-2-panel.png` | 1280, light: All projects picked, so the rail's three "All" rows read as selected from the first render. Every row's second line is its status; no status pill. The panel shows the short machine and the short folder, with their full forms under them. |
| `rail-c-light-1280-3-unnamed.png` | 1280, light: "1 has no name yet · Show" clicked; the unnamed session is an ordinary calm row. |
| `rail-c-light-390-1-rail.png` | 390, light: the rail as one "Project, machine or app" picker line, one project picked. |
| `rail-c-light-390-2-panel.png` | 390, light: a row tapped, the panel stacked under the list as a card and brought into view. |
| `rail-c-light-390-3-unnamed.png` | 390, light: the unnamed row open, "· Hide" to close it. |
| `rail-c-dark-1280-1-rail.png` | The first three shots in dark, at 1280. |
| `rail-c-dark-1280-2-panel.png` | |
| `rail-c-dark-1280-3-unnamed.png` | |
| `rail-c-dark-390-1-rail.png` | The same three shots in dark, at 390. |
| `rail-c-dark-390-2-panel.png` | |
| `rail-c-dark-390-3-unnamed.png` | |
