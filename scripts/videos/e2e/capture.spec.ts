import { test } from "@playwright/test";
import { spendDeviceCodes } from "../../../apps/dashboard/e2e/real/bus-confirm.ts";
import {
  createToken,
  startServer,
} from "../../../apps/dashboard/e2e/real/fixtures.ts";
import { filmIds } from "../storyboards.ts";
import { camera } from "./camera.ts";
import { comments } from "./comments.ts";
import { formats } from "./formats.ts";
import { launch, setupFilm } from "./launch.ts";
import { memory } from "./memory.ts";
import { sharing } from "./sharing.ts";
import { connectedAgent, setup } from "./workspace.ts";

// Each film gets its own disposable hosted workspace with the bus, so nobody
// from another film is in it. OA_VIDEO_STORE reuses a server that is already
// running, for quick retakes.
let stop: (() => Promise<void>) | undefined;
test.beforeEach(async () => {
  if (process.env.OA_VIDEO_STORE) {
    process.env.OA_E2E_LOCAL_STORE_DIR = process.env.OA_VIDEO_STORE;
    return;
  }
  process.env.OA_E2E_SKIP_BUILD = "1";
  stop = await startServer();
});
test.afterEach(async () => {
  await spendDeviceCodes();
  await stop?.();
  stop = undefined;
});

for (const id of filmIds) {
  test(id, async ({ browser, page, colorScheme }) => {
    const theme = colorScheme === "dark" ? "dark" : "light";
    const film = camera(id, theme);
    await setup(page, id);
    const token = await createToken(page, "Planner");
    const live = await connectedAgent(page, token, "Planner", "Laptop");
    const { agent, delivered } = live;
    const scene = { film, page, agent };
    try {
      if (id === "launch")
        await launch(scene, await live.openMemory(), delivered);
      else if (id === "setup") await setupFilm(scene, delivered);
      else if (id === "comments") await comments(scene, delivered);
      else if (id === "memory") await memory(scene, live.openMemory);
      else if (id === "sharing") await sharing(scene);
      else {
        const editor = await browser.newPage({ serviceWorkers: "block" });
        try {
          await formats(scene, editor);
        } finally {
          await editor.close();
        }
      }
    } finally {
      await live.close();
    }
    film.finish();
  });
}
