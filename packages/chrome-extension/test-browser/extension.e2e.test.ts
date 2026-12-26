import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type BrowserContext, chromium } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const EXT_DIR = join(import.meta.dirname, "..", "dist", "extension");

interface MockServerState {
  baseUrl: string;
  server: Server;
  meRequests: number;
  folderRequests: number;
  publishedPayloads: Array<Record<string, unknown>>;
}

async function startMockOaServer(): Promise<MockServerState> {
  const state = {
    meRequests: 0,
    folderRequests: 0,
    publishedPayloads: [] as Array<Record<string, unknown>>,
  };

  let baseUrl = "";
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", baseUrl || "http://127.0.0.1");
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader(
      "Access-Control-Allow-Headers",
      "Authorization, Content-Type",
    );
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, OPTIONS");
    res.setHeader("Access-Control-Allow-Private-Network", "true");
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    if (req.method === "GET" && url.pathname === "/article") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(
        "<!DOCTYPE html><html><head><title>Field Notes on Launch</title></head><body><article><h1>Field Notes</h1><p>Start with a small group.</p></article></body></html>",
      );
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/v1/me") {
      state.meRequests += 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          user: {
            id: "usr_e2e",
            email: "ada@example.com",
            name: "Ada Lovelace",
          },
        }),
      );
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/v1/folders") {
      state.folderRequests += 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          items: [
            {
              id: "fld_notes",
              name: "Research notes",
              parentId: null,
              kind: "normal",
            },
          ],
          nextCursor: null,
        }),
      );
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/v1/folders") {
      res.writeHead(201, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          id: "fld_captures",
          name: "Captures",
          parentId: null,
          kind: "normal",
        }),
      );
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/v1/uploads") {
      res.writeHead(201, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          uploadId: "up_e2e_1",
          artifactId: "art_e2e_1",
          url: `${baseUrl}/api/v1/uploads/up_e2e_1?sig=ok`,
          expiresAt: "2026-12-31T00:00:00.000Z",
        }),
      );
      return;
    }

    if (req.method === "PUT" && url.pathname.startsWith("/api/v1/uploads/")) {
      req.resume();
      req.on("end", () => {
        res.writeHead(204);
        res.end();
      });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/v1/artifacts") {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(
          Buffer.concat(chunks).toString("utf8"),
        ) as Record<string, unknown>;
        state.publishedPayloads.push(body);
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            id: "art_e2e_1",
            version: 1,
            url: `${baseUrl}/a/art_e2e_1`,
            title: String(body.title ?? "Field Notes"),
          }),
        );
      });
      return;
    }

    res.writeHead(404);
    res.end("Not Found");
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const port = (server.address() as AddressInfo).port;
  baseUrl = `http://127.0.0.1:${port}`;
  return {
    get meRequests() {
      return state.meRequests;
    },
    get folderRequests() {
      return state.folderRequests;
    },
    publishedPayloads: state.publishedPayloads,
    baseUrl,
    server,
  };
}

describe("Chrome Extension MV3 real Chromium E2E", () => {
  let mockServer: MockServerState;
  let userDataDir: string;
  let context: BrowserContext;
  let extensionId: string;

  beforeAll(async () => {
    expect(existsSync(join(EXT_DIR, "manifest.json"))).toBe(true);
    mockServer = await startMockOaServer();
    userDataDir = mkdtempSync(join(tmpdir(), "oa-chrome-ext-e2e-"));

    context = await chromium.launchPersistentContext(userDataDir, {
      channel: "chromium",
      headless: true,
      args: [
        `--disable-extensions-except=${EXT_DIR}`,
        `--load-extension=${EXT_DIR}`,
        "--no-sandbox",
      ],
    });

    const sw =
      context.serviceWorkers()[0] ??
      (await context.waitForEvent("serviceworker"));
    const match = /^chrome-extension:\/\/([a-p]{32})\//.exec(sw.url());
    expect(match).not.toBeNull();
    extensionId = match?.[1] ?? "";
  });

  afterAll(async () => {
    await context?.close();
    if (mockServer?.server) {
      await new Promise<void>((resolve) =>
        mockServer.server.close(() => resolve()),
      );
    }
    if (userDataDir) {
      rmSync(userDataDir, { recursive: true, force: true });
    }
  });

  it("loads the MV3 service worker, brand icons, options UI, and Capture v6 popup in real Chromium", async () => {
    // 1. Verify brand icon PNGs load with exact natural dimensions inside the extension origin
    const iconPage = await context.newPage();
    await iconPage.goto(`chrome-extension://${extensionId}/icons/icon-128.png`);
    const dims = await iconPage.evaluate(() => {
      const img = document.querySelector("img");
      return img
        ? { w: img.naturalWidth, h: img.naturalHeight }
        : { w: 0, h: 0 };
    });
    expect(dims).toEqual({ w: 128, h: 128 });
    await iconPage.close();

    // 2. Open Options page, verify initial empty state & zero em dashes, then seed an instance
    const optionsPage = await context.newPage();
    const consoleErrors: string[] = [];
    optionsPage.on("pageerror", (err) => consoleErrors.push(err.message));
    optionsPage.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    optionsPage.on("requestfailed", (req) =>
      consoleErrors.push(
        `requestfailed ${req.url()} ${req.failure()?.errorText}`,
      ),
    );

    await optionsPage.goto(`chrome-extension://${extensionId}/options.html`);
    await optionsPage.waitForSelector("#default-folder-select:disabled");

    const optionsTitle = await optionsPage.title();
    expect(optionsTitle).not.toContain("\u2014");
    const emptyBodyText =
      (await optionsPage.locator("body").textContent()) ?? "";
    expect(emptyBodyText).toContain("Extension settings");
    expect(emptyBodyText).toContain("Add your workspace");
    expect(emptyBodyText.toLowerCase()).not.toContain("instance");

    // Seed configured PAT workspace directly into real chrome.storage.local
    // (avoids Chromium's native OS optional_host_permissions dialog in headless mode)
    await optionsPage.evaluate(async (instanceUrl: string) => {
      await chrome.storage.local.set({
        "oa.instances": [
          {
            id: "inst_e2e",
            label: "Local OA",
            url: instanceUrl,
            auth: { kind: "pat", accessToken: "oa_pat_e2e_secret" },
          },
        ],
        "oa.activeInstanceId": "inst_e2e",
      });
    }, mockServer.baseUrl);

    await optionsPage.reload();
    await optionsPage.waitForSelector(".ws");
    const cardText = await optionsPage.locator(".ws").textContent();
    expect(cardText).toContain("Local OA");
    expect(cardText).toContain("Signed in with an access token");

    // Wait for default-folder-select to load folders from our local HTTP server
    await optionsPage.waitForFunction(
      () =>
        document.querySelectorAll("#default-folder-select option").length >= 3,
      undefined,
      { timeout: 5000 },
    );
    const optionValues = await optionsPage
      .locator("#default-folder-select option")
      .evaluateAll((els) => els.map((e) => (e as HTMLOptionElement).value));
    expect(consoleErrors).toEqual([]);
    expect(optionValues).toContain("fld_notes");
    expect(mockServer.folderRequests).toBeGreaterThanOrEqual(1);

    // Save Research notes as persistent default folder
    await optionsPage.selectOption("#default-folder-select", "fld_notes");
    await optionsPage.click("#save-defaults-btn");
    await optionsPage.waitForFunction(() =>
      (
        document.getElementById("defaults-feedback")?.textContent ?? ""
      ).includes("Saved. Applies to new captures."),
    );
    await optionsPage.close();

    // 2b. Open Publish a folder page and verify Studio restyle + workspace copy
    const folderPage = await context.newPage();
    folderPage.on("pageerror", (err) => consoleErrors.push(err.message));
    await folderPage.goto(
      `chrome-extension://${extensionId}/folder-picker.html`,
    );
    await folderPage.waitForSelector(
      "#pick-folder-btn:not([hidden]):not(:disabled)",
    );
    const folderBodyText =
      (await folderPage.locator("body").textContent()) ?? "";
    expect(folderBodyText).toContain("Publish a folder");
    expect(folderBodyText).toContain(
      "Turn a folder of web files into one private page in Local OA.",
    );
    expect(folderBodyText).toContain("Only me");
    expect(folderBodyText).toContain("Choose folder...");
    expect(folderBodyText).not.toContain("\u2014");
    expect(folderBodyText.toLowerCase()).not.toContain("instance");
    await folderPage.close();

    // 3. Open popup page and verify approved Capture v6 DoR layout + real folder picker
    const popupPage = await context.newPage();
    popupPage.on("pageerror", (err) => consoleErrors.push(err.message));
    await popupPage.goto(`chrome-extension://${extensionId}/popup.html`);

    await popupPage.waitForSelector("#view-form:not([hidden])");
    const popupText = (await popupPage.locator("body").textContent()) ?? "";
    expect(popupText).toContain("Clip to Library");
    expect(popupText).toContain("Only me");
    expect(popupText).toContain("Saving uses no AI credits.");
    expect(popupText).not.toContain("\u2014");

    // Wait for folders to finish loading and reflect saved default folder ("Research notes")
    await popupPage.waitForFunction(
      () =>
        document.getElementById("folder-btn-label")?.textContent ===
        "Research notes",
      undefined,
      { timeout: 5000 },
    );
    expect(await popupPage.locator("#folder-hint").textContent()).toBe(
      "Default folder",
    );

    // Open the custom folder listbox and switch to Library root for this capture only
    await popupPage.click("#folder-btn");
    await popupPage.waitForSelector("#folder-list:not([hidden])");
    const listText =
      (await popupPage.locator("#folder-list").textContent()) ?? "";
    expect(listText).toContain("None (Library root)");
    expect(listText).toContain("Captures");
    expect(listText).toContain("Research notes");

    await popupPage.click('#folder-list [data-value="__root__"]');
    expect(await popupPage.locator("#folder-hint").textContent()).toBe(
      "This capture only",
    );

    // Verify real MV3 service worker message validation rejects malformed payloads cleanly
    const badRes = await popupPage.evaluate(async () =>
      chrome.runtime.sendMessage({ type: "INVALID_UNKNOWN_TYPE" }),
    );
    expect(badRes).toEqual({
      ok: false,
      error: "Invalid background message payload.",
    });

    // Verify zero runtime uncaught page errors
    expect(consoleErrors).toEqual([]);
    await popupPage.close();
  });
});
