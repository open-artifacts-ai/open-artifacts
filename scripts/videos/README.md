# Launch film and five tutorials

Leo chose [“Scripted UI recordings hosted on Cloudflare Stream or R2”](https://hq.open-artifacts.app/a/Z1t8VM5EiCANcPQN?thread=QAr6BVtAhgam8wZR) (`scripted_ui_cloudflare`). [Review the scripts and cuts on HQ](https://hq.open-artifacts.app/a/UUQUuLP9j6FyDjXi) or generate the same review page locally.

[Storyboards](storyboards.ts) contain every shot, its duration, the action to film and the exact line to read. A single picnic runs through all six films. Each tutorial also starts from its own workspace state and can run alone.

| ID | Length | Story | Intended placement |
| --- | ---: | --- | --- |
| `launch` | 1:25 | Start in Desktop, connect OpenCode, make a checklist, request napkins, watch them appear and answer on a phone | Landing hero and social |
| `setup` | 1:00 | Install on Mac, create a workspace and get a first comment back | `docs.open-artifacts.com/getting-started/what-is-open-artifacts`, `/download` |
| `comments` | 1:00 | Select words, pin the map, compare quiet and active tabs, drag the mobile sheet and answer an Ask | `docs.open-artifacts.com/comments-and-asks/asks` |
| `formats` | 1:00 | Co-edit a Doc, present two slides with private notes and keep checklist data across versions | `docs.open-artifacts.com/working-with-artifacts/presentations-and-signatures` |
| `memory` | 1:15 | Compare global and project notes, approve an Always-on rule and hand a question to another machine | `docs.open-artifacts.com/working-with-artifacts/memory`, `docs.open-artifacts.com/technical-details/the-bus` |
| `sharing` | 1:00 | Compare link access, preview folder sharing and review the signer and document version | `docs.open-artifacts.com/working-with-artifacts/share-an-artifact` |

## Run from the repository root

Use the repository's Node and pnpm versions. Full renders need Chromium from the pinned Playwright package and `ffmpeg` with `libx264`, `tpad` and `ffprobe` on PATH. The review script needs no browser installation or media binaries.

```sh
pnpm install --frozen-lockfile
pnpm --filter @oa/videos review
# Open scripts/videos/dist/index.html to read the scripts before filming.

pnpm --filter @oa/videos exec playwright install chromium
pnpm test:prep
pnpm --filter @oa/videos capture
pnpm --filter @oa/videos review
```

The capture command builds the Worker, dashboard, Desktop renderer and guide, then records all six in both light and dark. It creates a temporary local install per project and mode. Use a free loopback port (default 8953, override with `OA_E2E_PORT`). Run one worker at a time. No account, external agent, login cookies or Cloudflare credentials are needed.

For a faster iteration after `pnpm --filter @oa/videos run prepare-scenes`, reuse the builds. Rebuild when product files change.

```sh
# Exercise every action and save a still per shot, skipping the encode.
OA_VIDEO_STILLS=1 pnpm --filter @oa/videos exec playwright test --project=light -g 'comments$'

# Render a single film with motion and rebuild the review page.
pnpm --filter @oa/videos exec playwright test --project=dark -g 'comments$'
pnpm --filter @oa/videos review
```

Open `scripts/videos/dist/index.html` in a browser with H.264 playback. Select a film, choose a time to seek or hide shot directions to read the narration. When both renders match the script, the footage starts in the browser’s preferred theme. Use the selector to compare the same shot in the other theme. Missing or out-of-date cuts show the script alone. Intermediate PNGs and per-shot MP4s live under `scripts/videos/test-results/` and Playwright clears them on the next run. Keep both generated directories out of git.

## What is real in the recording

- Playwright runs the built apps against the dashboard's [disposable Wrangler fixture](../../apps/dashboard/e2e/real/fixtures.ts). Local overrides enable the relevant surfaces only inside these dev Workers. The bus stories use the self-hosted fixture. Formats and sharing use the hosted Team fixture. The browser allows loopback requests and serves the two `.test` origins from local builds. External requests are blocked.
- Desktop uses its built markup and a test IPC bridge supplies sign-in return and connector state. The Get started guide is rendered offline from `apps/landing/src/content/docs/get-started.md`. Cut over Finder, Google and chat entry to keep identity and machine configuration out of frame. The edit cuts back to Desktop in under a second. It makes no claim about provisioning time.
- Scripted MCP clients publish the sample pages. Local bus sessions register as Planner and Reviewer on two simulated machines. The capture waits for actual delivery, the viewer's update signals and a server-confirmed choice. The Docs scene uses a second signed-in browser context. Live data is stored by the real page API.
- All names and addresses are fictional. Visibility examples are separate local pages. Folder and signing previews stop before invitations are sent. The capture never reads the operator's client profile, sends email or changes a production flag.

## Timing and verification

The camera captures lossless PNGs at 1280 × 720 CSS pixels with 1.5× device scale. The phone uses a 390 × 844 viewport and fits inside the 16:9 canvas without cropping. Chromium omits the native pointer, so the harness draws one at the actual mouse coordinates and uses a touch ring on the phone.

Motion uses 30 eased input samples per half second. Playwright's virtual clock advances in 16 and 17 ms steps, totaling exactly 500 ms. Each typed character is held for three frames. For live changes, the camera records the same view before and after the application signal. Reading holds repeat a settled frame for the remaining cue time. The frame count is independent of CPU speed and network latency. Short-lived server IDs, timestamps, agent colors and platform fonts can differ between runs.

Edit the shot list and its matching action in `e2e/` together. The harness checks the shot order and sample budget. Keep a cue to two lines of at most 42 characters each and 15 characters per second. Each caption starts on its shot boundary. When two WebVTT cues touch, the first ends 1 ms early so Chromium shows only the new caption when paused at the cut. The final cue ends with the film. Video and narration timings stay unchanged.

For existing renders such as the [cuts from #4958](https://github.com/open-artifacts-ai/open-artifacts/pull/4958), run `pnpm --filter @oa/videos review --refresh-captions` to replace the generated English tracks without re-encoding. This updates both themes for complete cuts whose recorded shots match the storyboard. Plain `review` leaves the tracks untouched.

```sh
pnpm exec vitest run scripts/videos
pnpm check-no-sleeps
pnpm typecheck
pnpm lint
```

The encoder checks every presentation timestamp with ffprobe, including both sides of each cut. The media test independently decodes a two-shot clip, verifies the phone matte and rejects bad durations and poster sizes. It skips on machines missing the media tools. Rendering always requires them. For a failed step, inspect the named Playwright step and the last captured frame, then rerun the single film.

## Handoff

Each verified `scripts/videos/dist/<light|dark>/<id>/` contains four files.

| File | Use |
| --- | --- |
| `video.mp4` | Silent 1920 × 1080 H.264, 60 fps, yuv420p, fast start |
| `captions.en.vtt` | English WebVTT using the narration verbatim |
| `poster.png` | Full-size frame from the named poster shot, without the pointer |
| `timeline.json` | ffprobe metadata and the ordered shots with seconds, frame counts, directions and voiceover |

For optional voiceover, read the timed lines in order. Record a WAV with pauses from time zero to the last cue. To audition a recording from the cut's directory while preserving the original video, run `ffmpeg -i video.mp4 -i leo.wav -map 0:v -map 1:a -c:v copy -c:a aac -af apad -shortest -movflags +faststart voiced.mp4`. Check the first and last cues against the recording.

## Landing and Docs players

`pnpm --filter @oa/videos review` also writes `scripts/videos/dist/landing.json`. It lists the title, timed narration and available themes for each cut that passed the review checks. Missing files, outdated shots or mismatched captions keep that theme out of the manifest. With just one complete theme, both appearances use that cut.

The static site omits the players by default. After publishing verified cuts to the Cloudflare R2 bucket bound as `VIDEOS_BUCKET` on `open-artifacts-landing`, supply `LANDING_VIDEO_MANIFEST` and `LANDING_VIDEO_BASE_URL` (for example `/videos/v1`) at build time. The landing Worker (`apps/landing/src/worker.ts`) serves `/videos/*` from `VIDEOS_BUCKET` with byte-range `206 Partial Content` support, `text/vtt; charset=utf-8` captions, immutable cache headers, and strict key sanitization (failing closed with `404` when `VIDEOS_BUCKET` is absent). The site's content security policy keeps media and posters same-origin.

To preview the R2 upload plan without writing any objects, run:

```sh
pnpm --filter @oa/videos publish:r2 -- --bucket open-artifacts-videos --prefix v1 --dry-run
```

Remove `--dry-run` when ready to upload all verified cuts and `landing.json` to R2.

To preview the [overview and five tutorials](https://github.com/open-artifacts-ai/open-artifacts/issues/4882) locally after recording, run these commands from the repository root.

```sh
LANDING_VIDEO_MANIFEST="$PWD/scripts/videos/dist/landing.json" \
LANDING_VIDEO_BASE_URL=/videos/v1 pnpm --filter @oa/landing build:v10
mkdir -p apps/landing/dist/videos/v1
cp -R scripts/videos/dist/{light,dark} apps/landing/dist/videos/v1/
pnpm --filter @oa/landing preview
```

The copy step simulates the media route for a local preview only. Keep the private recordings out of git and production builds. The original home page, other guides and Markdown copies have no video placements.
