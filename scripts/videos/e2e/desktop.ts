import { expect } from "@playwright/test";
import { views } from "./camera.ts";
import type { Scene } from "./workspace.ts";

// The built Desktop renderer with only its Electron IPC boundary replaced, so
// no installer, browser sign-in, credential store or app config is touched.
const apps = [
  { id: "codex", displayName: "Codex" },
  { id: "antigravity", displayName: "Antigravity" },
  { id: "opencode", displayName: "OpenCode" },
  { id: "claude-code", displayName: "Claude Code" },
  { id: "cursor", displayName: "Cursor" },
];

async function openDesktop({ page }: Scene) {
  const app = await page.context().newPage();
  await app.setViewportSize(views.split);
  await app.addInitScript((found) => {
    let signedIn = false;
    const on = new Set<string>();
    const resolved = async () => ({ ok: true });
    Object.assign(window, {
      oaDesktop: {
        auth: {
          status: async () => ({
            signedIn,
            instanceOrigin: signedIn
              ? "https://little-fern.open-artifacts.app"
              : undefined,
          }),
          startSignIn: async () => {
            await new Promise<void>((done) =>
              window.addEventListener("return-to-desktop", () => done(), {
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
          setViewVisible: resolved,
        },
        tabs: { list: async () => null },
        folders: { list: async () => [] },
        connectors: {
          detect: async () =>
            found.map((item) => ({
              ...item,
              detected: true,
              configPath: null,
              configured: on.has(item.id),
              localVerified: on.has(item.id),
              status: on.has(item.id) ? "connected" : "installed",
            })),
          connect: async (id: string) => {
            on.add(id);
            return { ok: true };
          },
        },
      },
    });
  }, apps);
  await app.goto("https://desktop.test/");
  return app;
}

export async function download({ page, film }: Scene, zoom = 1.25) {
  const site = await page.context().newPage();
  await site.setViewportSize(views.split);
  // The page offers the visitor's own platform. Visit it from a Mac.
  await site.addInitScript(() =>
    Object.defineProperty(navigator, "userAgentData", {
      value: {
        platform: "macOS",
        getHighEntropyValues: async () => ({
          architecture: "arm",
          bitness: "64",
        }),
      },
    }),
  );
  await site.goto("https://guide.test/");
  const button = site.locator("[data-download]:visible").first();
  await expect(button).toBeVisible();
  await film.shot("download", "split", async (s) => {
    await s.show(site);
    s.hold(1);
    await s.look({ on: button, zoom });
    await s.click(button, undefined, async () => undefined);
  });
  await site.close();
}

export async function desktop(scene: Scene, kind: "launch" | "setup") {
  const { film } = scene;
  const app = await openDesktop(scene);
  const create = app.getByRole("button", { name: "Create workspace" });
  const waiting = app.getByText("Finish setup in your browser");
  const heading = app.getByRole("heading", { name: "Connect your AI apps" });
  const comeBack = async () => {
    await app.evaluate(() =>
      window.dispatchEvent(new Event("return-to-desktop")),
    );
    await expect(heading).toBeVisible();
  };
  await film.shot("create", "split", async (s) => {
    await s.show(app);
    s.hold(0.35);
    await s.look({ on: create, zoom: 1.55 });
    s.hold(kind === "launch" ? 0.3 : 1.2);
    await s.click(create, async () => {
      await expect(waiting).toBeVisible();
      if (kind === "launch") await comeBack();
    });
    await s.look({ zoom: 1 });
  });
  if (kind === "setup")
    await film.shot("browser", "split", async (s) => {
      await s.show(app, { on: create.or(waiting), zoom: 1.55 });
      s.hold(2);
      await s.change(comeBack);
      await s.look({ zoom: 1 });
    });
  const toggle = (name: string) =>
    app.getByRole("switch", { name: `Toggle ${name}` });
  await film.shot("connect", "split", async (s) => {
    await s.show(app, { zoom: 1 });
    s.hold(0.5);
    await s.look({ on: app.locator(".oa-onboard-box").first(), zoom: 1.24 });
    for (const name of kind === "launch"
      ? ["Claude Code", "Codex", "Cursor"]
      : ["Claude Code"]) {
      await s.click(toggle(name), () => expect(toggle(name)).toBeChecked());
      s.hold(0.3);
    }
  });
  if (kind === "setup")
    await film.shot("ready", "split", async (s) => {
      await s.show(app, { zoom: 1 });
      await s.ring(app.getByText("Connected", { exact: true }).first());
      s.hold(1.6);
      await s.ring(null);
      const open = app.getByRole("button", { name: /Open Workspace/ });
      await s.point(open);
    });
  await app.close();
}
