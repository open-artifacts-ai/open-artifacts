import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { tenant } from "./test/multitenant/fixture.js";
export default defineConfig({
  plugins: [
    cloudflareTest({
      main: "./src/multitenant/index.ts",
      miniflare: {
        bindings: { TEST_MIGRATIONS: await readD1Migrations("./migrations") },
        compatibilityDate: "2026-01-01",
        compatibilityFlags: ["nodejs_compat", "global_fetch_strictly_public"],
        durableObjects: Object.fromEntries(
          Object.entries({
            WORKSPACE_DB: "WorkspaceDbDO",
            BUS_HUB: "BusHub",
            ASSISTANT_AGENT: "AssistantAgent",
            ARTIFACT_RUNTIME: "ArtifactRuntime",
            USER_PRESENCE: "UserPresence",
            STREAM_HUB: "StreamHub",
            DOC_ROOM: "DocRoom",
            DIRECTORY_SYNC: "DirectorySync",
          }).map(([name, className]) => [name, { className, useSQLite: true }]),
        ),
        serviceBindings: {
          TENANT_CONFIG: async (req) =>
            Response.json(
              tenant(new URL(req.url).pathname.split("/").at(-1) ?? ""),
            ),
        },
        d1Databases: ["DEDICATED"],
        ratelimits: {
          RL_ANON: { namespace_id: "1234", simple: { limit: 1, period: 60 } },
        },
        r2Buckets: ["FILES"],
      },
    }),
  ],
  test: { testTimeout: 30000, include: ["test/multitenant/*.test.ts"] },
});
