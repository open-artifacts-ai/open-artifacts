# Launch film and five tutorials

[Storyboards](storyboards.ts) contain every shot of the six films: its length, the action, the on-screen title and the exact line to read. One story runs through all of them. A small bakery opens on Saturday, and Sam, Planner and Reviewer get it ready. Each film also starts from its own workspace and can run alone.

| ID | Length | Story | Intended placement |
| --- | ---: | --- | --- |
| `launch` | 1:29 | Get the app, connect AI apps, start with imported memories, watch a live page, comment, see it change, decide on a phone, share | Landing hero and social |
| `setup` | 1:00 | Install, create a workspace, connect one app and get a first edit back | `docs.open-artifacts.com/getting-started/what-is-open-artifacts`, `/download` |
| `comments` | 1:00 | Comment on words, pin an image, reload safely, drag the mobile sheet and answer an Ask | `docs.open-artifacts.com/comments-and-asks/asks` |
| `formats` | 1:00 | Write a Doc together, present with private notes and keep live data across versions | `docs.open-artifacts.com/working-with-artifacts/presentations-and-signatures` |
| `memory` | 1:15 | Global and project notes, an Always-on approval and two agents on two machines | `docs.open-artifacts.com/working-with-artifacts/memory`, `docs.open-artifacts.com/technical-details/the-bus` |
| `sharing` | 1:00 | Compare link access, share a folder and review a signature request before it goes out | `docs.open-artifacts.com/working-with-artifacts/share-an-artifact` |

## Run from the repository root

Use the repository's Node and pnpm versions. Renders need Chromium from the pinned Playwright package, and `ffmpeg` with `libx264` and `ffprobe` on PATH. The review script needs neither.

```sh
pnpm install --frozen-lockfile
pnpm --filter @oa/videos exec playwright install chromium
pnpm --filter @oa/videos capture
pnpm --filter @oa/videos review
```

`capture` builds the product, records every film in light and dark, then draws the finished cuts. It needs a free loopback port (default 8953, or set `OA_E2E_PORT`). It uses no account, outside agent, sign-in cookie or cloud credential.

Open `scripts/videos/dist/index.html` to review. Missing or out-of-date cuts show the script alone. Everything generated lives in `dist/` and `test-results/`. Keep both out of git.

## How a film is made

Recording and drawing are separate steps, so a change to the camera or the type never needs the app again.

1. **Take.** Playwright uses the real app and saves a sharp still, at 2.5 times its size, after each thing that changes. `take.json` holds those stills plus where the pointer went and what to look at ([camera.ts](e2e/camera.ts)). A shot's clock moves only through these calls, never by how long the machine took.
2. **Frame.** [film.ts](film.ts) turns a take into the exact state of any frame. It is plain arithmetic, so frames come out the same in any order.
3. **Draw.** [compose.ts](compose.ts) paints each frame in Chromium with [stage.ts](stage.ts) and [cards.ts](cards.ts), and streams it to the encoder. Shots render in parallel.

```sh
# After prepare-scenes, retake one film in one theme.
pnpm --filter @oa/videos exec playwright test --project=dark -g 'comments$'

# Look at two stills for each second, in dist/sheets, before a full render.
OA_VIDEO_SHEET=2 pnpm --filter @oa/videos run compose comments dark
pnpm --filter @oa/videos run compose comments dark
```

`OA_VIDEO_SHOT=mention,reload` draws only those shots. `OA_VIDEO_JOBS` sets how many render at once (6 by default). `OA_VIDEO_STORE` takes the store directory of a fixture server that is already running, for quick retakes.

## What is real in the recording

- The built app runs against the dashboard's [disposable Wrangler fixture](../../apps/dashboard/e2e/real/fixtures.ts), as a hosted workspace with the bus. Each film gets a new one. Local overrides turn on the flagged surfaces only there. Requests to other sites are blocked.
- The landing page and Desktop use their built markup. A test bridge stands in for Desktop's sign-in and connectors. The browser sign-in is cut. The films make no claim about how long setup takes.
- Scripted MCP clients publish the pages. Planner and Reviewer hold real bus sessions on two simulated machines. The recorder waits for the actual delivery, live update or confirmed answer. A second signed-in browser types in the Doc.
- The page's order counts are live data written through the product's own API.
- Two things are drawn, not filmed: the title cards, including the chat text at the start, and the prompt box in `setup`. The Memory address shows a workspace's own domain in place of `localhost`.
- All names and addresses are fictional. Folder sharing and signing stop before anything is sent.

## Timing and verification

Edit the storyboard and its scene in `e2e/` together. The recorder checks shot order, and that each shot's actions end before its cue does. Keep a cue to two lines of at most 42 characters and 15 characters a second. Where two captions touch, the first ends 1 ms early, so a player paused at the cut shows only the new one.

```sh
pnpm exec vitest run scripts/videos
pnpm check-no-sleeps
pnpm typecheck
pnpm lint
```

The encoder checks the size, color, frame count and every timestamp with ffprobe. The media test decodes a two-shot clip on its own and skips on machines without the media tools. Rendering always requires them.

`pnpm --filter @oa/videos review --refresh-captions` replaces the English tracks of complete cuts whose shots still match the storyboard, without a new render.

## Handoff

Each verified `scripts/videos/dist/<light|dark>/<id>/` contains four files.

| File | Use |
| --- | --- |
| `video.mp4` | Silent 1920 × 1080 H.264, 60 fps, yuv420p, fast start |
| `captions.en.vtt` | English WebVTT using the narration verbatim |
| `poster.png` | Full-size frame from the named poster shot |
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
