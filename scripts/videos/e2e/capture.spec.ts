import { test } from "@playwright/test";
import { spendDeviceCodes } from "../../../apps/dashboard/e2e/real/bus-confirm.ts";
import {
  createToken,
  startServer,
} from "../../../apps/dashboard/e2e/real/fixtures.ts";
import { mcpWithToken } from "../../../apps/dashboard/e2e/real/mcp-client.ts";
import { camera } from "./camera.ts";
import { checklist } from "./checklist.ts";
import { formats } from "./formats.ts";
import { memory } from "./memory.ts";
import { sharing } from "./sharing.ts";
import { connectedAgent, setup } from "./workspace.ts";

for (const hosted of [false, true]) {
  test.describe(hosted ? "hosted" : "local bus", () => {
    let stop: () => Promise<void>;
    test.beforeAll(async () => {
      process.env.OA_E2E_HOSTED = hosted ? "1" : "0";
      process.env.OA_E2E_SKIP_BUILD = "1";
      stop = await startServer();
    });
    test.afterAll(async () => {
      await stop?.();
    });
    test.afterEach(async () => {
      await spendDeviceCodes();
    });
    const titles = hosted
      ? (["formats", "sharing"] as const)
      : (["launch", "setup", "comments", "memory"] as const);
    for (const id of titles) {
      test(id, async ({ browser, page, colorScheme }) => {
        const { take, finish } = camera(
          id,
          colorScheme === "dark" ? "dark" : "light",
        );
        await setup(page, id);
        const token = await createToken(page, "Planner");
        const live = hosted
          ? undefined
          : await connectedAgent(page, token, "Planner", "Laptop");
        const agent = live?.agent ?? (await mcpWithToken(token, "Planner"));
        try {
          const scene = { take, page, agent };
          if (id === "sharing") await sharing(scene);
          else if (id === "formats") {
            const editor = await browser.newPage({ serviceWorkers: "block" });
            try {
              await formats(scene, editor);
            } finally {
              await editor.close();
            }
          } else if (!live) throw new Error(`${id} requires a connected agent`);
          else if (id === "memory") await memory(scene, live.openMemory);
          else await checklist(scene, id, live.delivered);
        } finally {
          if (live) await live.close();
          else await agent.close();
        }
        finish();
      });
    }
  });
}
