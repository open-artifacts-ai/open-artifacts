import { expect } from "@playwright/test";
import type { Scene } from "./workspace.ts";

export async function desktop({ page, take }: Scene) {
  const guide = await page.context().newPage();
  await guide.goto(
    "https://guide.test/getting-started/what-is-open-artifacts/",
  );
  await take(
    "download",
    guide.getByRole("link", { name: "Download Open Artifacts Desktop" }),
  );

  // Exercise the built renderer. Substitute only the Electron IPC boundary,
  // so no installer, browser OAuth, credential store or app config is touched.
  const app = await page.context().newPage();
  await app.addInitScript(() => {
    let signedIn = false;
    let connected = false;
    Object.assign(window, {
      oaDesktop: {
        auth: {
          status: async () => ({
            signedIn,
            instanceOrigin: signedIn
              ? "https://picnic.example.test"
              : undefined,
          }),
          startSignIn: async () => {
            await new Promise<void>((resolve) =>
              window.addEventListener("return-to-desktop", () => resolve(), {
                once: true,
              }),
            );
            signedIn = true;
            return { ok: true };
          },
        },
        app: {
          status: async () => ({
            busStatus: { state: "running", hubConnected: true },
          }),
        },
        tabs: { list: async () => null },
        folders: { list: async () => [] },
        connectors: {
          detect: async () => [
            {
              id: "opencode",
              displayName: "OpenCode",
              detected: true,
              configured: connected,
              localVerified: connected,
              status: connected ? "connected" : "installed",
            },
          ],
          connect: async () => {
            connected = true;
            return { ok: true };
          },
        },
      },
    });
  });
  await app.goto("https://desktop.test/");
  const create = app.getByRole("button", { name: "Create workspace" });
  await take("create", create);
  await create.click();
  await take("handoff", app.getByText("Finish setup in your browser"), "hold");
  await app.evaluate(() =>
    window.dispatchEvent(new Event("return-to-desktop")),
  );
  const toggle = app.getByRole("switch", { name: "Toggle OpenCode" });
  await take("connect", toggle);
  await toggle.click();
  await expect(toggle).toBeChecked();
  const open = app.getByRole("button", { name: /Open Workspace/ });
  await take("ready", open, "hold");
  await open.click();
  await app.close();
  const prompt = guide
    .locator("blockquote")
    .filter({ hasText: "Publish a private page" });
  await prompt.evaluate((element) =>
    element.scrollIntoView({ block: "center" }),
  );
  await take("prompt", prompt, "hold");
  await guide.close();
}
