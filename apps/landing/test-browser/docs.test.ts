import { afterAll, beforeAll, expect, it } from "vitest";
import { createTestHarness } from "wrangler";

const server = createTestHarness({
  workers: [{ configPath: "./wrangler.jsonc" }],
});
let base: URL;
beforeAll(async () => {
  ({ url: base } = await server.listen());
});
afterAll(async () => {
  await server.close();
});

it("serves 301 redirects for retired /docs/* routes and preserves /llms.txt", async () => {
  const cases: Array<[string, string]> = [
    [
      "/docs",
      "https://docs.open-artifacts.com/getting-started/what-is-open-artifacts",
    ],
    [
      "/docs/",
      "https://docs.open-artifacts.com/getting-started/what-is-open-artifacts",
    ],
    [
      "/docs/get-started/",
      "https://docs.open-artifacts.com/getting-started/what-is-open-artifacts",
    ],
    [
      "/docs/get-started.md",
      "https://docs.open-artifacts.com/getting-started/what-is-open-artifacts.md",
    ],
    [
      "/docs/connectors/",
      "https://docs.open-artifacts.com/getting-started/connect-your-agents",
    ],
    [
      "/docs/connectors/claude-web",
      "https://docs.open-artifacts.com/getting-started/connect-your-agents#claude-web",
    ],
    [
      "/docs/connectors/chatgpt/",
      "https://docs.open-artifacts.com/getting-started/connect-your-agents#chatgpt",
    ],
    [
      "/docs/connectors/codex",
      "https://docs.open-artifacts.com/getting-started/connect-your-agents",
    ],
    [
      "/docs/connectors/kimi-code/",
      "https://docs.open-artifacts.com/getting-started/connect-your-agents#kimi-code",
    ],
    [
      "/docs/desktop/",
      "https://docs.open-artifacts.com/working-with-artifacts/desktop-and-assistant",
    ],
    [
      "/docs/memory/",
      "https://docs.open-artifacts.com/working-with-artifacts/memory",
    ],
    [
      "/docs/asks-and-comments/",
      "https://docs.open-artifacts.com/comments-and-asks/asks",
    ],
    [
      "/docs/agent-bus/",
      "https://docs.open-artifacts.com/technical-details/the-bus",
    ],
    [
      "/docs/agent-bus.md",
      "https://docs.open-artifacts.com/technical-details/the-bus.md",
    ],
    [
      "/docs/hosted/",
      "https://docs.open-artifacts.com/technical-details/hosted",
    ],
    [
      "/docs/setup/",
      "https://docs.open-artifacts.com/technical-details/self-hosting-set-up",
    ],
    [
      "/docs/self-hosting-costs/",
      "https://docs.open-artifacts.com/technical-details/self-hosting-run-it#costs",
    ],
    [
      "/docs/upgrade/",
      "https://docs.open-artifacts.com/technical-details/self-hosting-run-it#upgrade",
    ],
    [
      "/docs/uninstall/",
      "https://docs.open-artifacts.com/technical-details/self-hosting-run-it#uninstall",
    ],
    [
      "/docs/security/",
      "https://docs.open-artifacts.com/technical-details/security-model",
    ],
    [
      "/docs/unknown-legacy-route",
      "https://docs.open-artifacts.com/getting-started/what-is-open-artifacts",
    ],
  ];

  for (const [path, target] of cases) {
    const res = await fetch(new URL(path, base), { redirect: "manual" });
    expect(res.status, path).toBe(301);
    expect(res.headers.get("location"), path).toBe(target);
  }

  for (const path of ["/llms.txt", "/llms-full.txt"]) {
    const res = await fetch(new URL(path, base), { redirect: "manual" });
    expect(res.status, path).toBe(200);
    const body = await res.text();
    expect(body, path).toContain("# Open Artifacts");
    expect(body, path).toContain("https://docs.open-artifacts.com/");
  }
});
