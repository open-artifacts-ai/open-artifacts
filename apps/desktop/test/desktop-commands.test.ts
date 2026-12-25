import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { applicationMenu } from "../src/main/app-menu.ts";
import { presenterUrl } from "../src/main/page-commands.ts";
import { restorable, tabSession } from "../src/main/tab-session.ts";
import { workspaceDocument } from "../src/main/workspace-document.ts";

const origin = "https://workspace.example";
const deck = `${origin}/a/page`;
const session = "#session=0123456789abcdefghijkL";
const target = `${deck}/v/2/presenter${session}`;
describe("privileged desktop commands", () => {
  it.each([true, false])(
    "wires the platform menus and actual commands (mac %s)",
    (mac) => {
      const run = vi.fn();
      const menus = applicationMenu(mac, run);
      expect(menus.map((m) => m.label)).toEqual([
        ...(mac ? ["Open Artifacts"] : []),
        "File",
        "Edit",
        "View",
        "Folders",
        "Window",
        "Help",
      ]);
      const items = menus.flatMap(
        (m) =>
          m.submenu as Array<{
            id?: string;
            role?: string;
            accelerator?: string;
            visible?: boolean;
            click?: () => void;
          }>,
      );
      expect(items.some((i) => i.role === "paste")).toBe(true);
      expect(items.find((i) => i.id === "oa-quick-open")?.accelerator).toBe(
        "CmdOrCtrl+K",
      );
      for (let n = 1; n <= 9; n++) {
        const item = items.find((i) => i.id === `oa-tab-${n}`);
        expect(item).toMatchObject({
          accelerator: `${mac ? "Cmd" : "Ctrl"}+${n}`,
          visible: false,
        });
        item?.click?.();
        expect(run).toHaveBeenLastCalledWith(`tab-${n}`);
      }
      for (const action of [
        "settings",
        "new-tab",
        "import",
        "export",
        "close",
        "next",
        "previous",
        "presenter",
        "updates",
      ]) {
        items.find((i) => i.id === `oa-${action}`)?.click?.();
        expect(run).toHaveBeenLastCalledWith(action);
      }
    },
  );
  it("only lets the same workspace deck open the versioned presenter with a session", () => {
    expect(presenterUrl(deck, target)).toBe(true);
    for (const url of [
      target.replace(origin, "https://external.example"),
      target.replace("page", "other"),
      target.replace("2", "0"),
      target.replace(session, ""),
      target.replace(session, `?auth=other${session}`),
      `${target}&redirect`,
      target.replace("https://", "https://user@"),
    ]) {
      expect(presenterUrl(deck, url)).toBe(false);
    }
    expect(presenterUrl(origin, target)).toBe(false);
  });
  it("does not restore auth, presenter, foreign, malformed or content URLs", () => {
    for (const bad of [
      "file:///etc",
      null,
      "javascript:alert(1)",
      `${origin}//other`,
      `${origin}/auth/login`,
      `${origin}/c/cap`,
      `${origin}/a/../`,
      `${origin}/a/%2fevil`,
      `${origin}.attacker.test/a/1`,
      "https://user@workspace.example/a/1",
      target,
    ]) {
      expect(restorable(bad, origin)).toBeUndefined();
    }
  });
  it("round trips only stable paths for the same encrypted session, and revalidates the profile on read", () => {
    const dir = mkdtempSync(join(tmpdir(), "oa-profile-"));
    try {
      const path = join(dir, "tabs.json"),
        tabs = tabSession(path);
      const token = Buffer.from("do not persist");
      const tab = {
        id: "home",
        title: "Sensitive",
        pinned: true,
        zone: "server" as const,
        dirty: false,
        url: `${origin}/`,
      };
      tabs.save(
        origin,
        token,
        [
          tab,
          {
            ...tab,
            id: "doc",
            pinned: false,
            url: `${deck}?tab=doc&token=secret#note`,
          },
        ],
        "doc",
      );
      const json = readFileSync(path, "utf8");
      expect(json).not.toMatch(/secret|Sensitive|note|do not persist/);
      expect(tabs.read(origin, Buffer.from("other"))).toBeUndefined();
      expect(tabs.read("https://another.example", token)).toBeUndefined();
      const stored = JSON.parse(json);
      stored.urls.splice(1, 0, "https://another.example/a/1");
      stored.active = 2;
      writeFileSync(path, JSON.stringify(stored));
      expect(tabs.read(origin, token)).toEqual({
        urls: [tab.url, `${deck}?tab=doc`],
        active: 1,
      });
      writeFileSync(path, "{");
      expect(tabs.read(origin, token)).toBeUndefined();
      tabs.clear();
      expect(tabs.read(origin, token)).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("ensureReady waits for Workspace.install without blocking on the dispatch loop or double-installing", async () => {
    let resolveInstall!: () => void;
    let installCalls = 0;
    let nextCalls = 0;
    const executeJavaScript = vi.fn((code: string) => {
      if (code.includes("Workspace.install(")) {
        installCalls += 1;
        return new Promise<void>((resolve) => {
          resolveInstall = resolve;
        });
      }
      if (code.includes(".next()")) {
        nextCalls += 1;
        return new Promise<never>(() => {});
      }
      return Promise.resolve();
    });
    const frame = {
      url: `${origin}/a/deck`,
      origin,
      send: vi.fn(),
      executeJavaScript,
    };
    const doc = workspaceDocument(
      { mainFrame: frame, isDestroyed: () => false },
      "const Workspace = { install() {} };",
      true,
      () => true,
    );
    const dispatch = vi.fn(async () => ({}));

    let readySettled = false;
    const firstReady = doc.ensureReady(dispatch).then(() => {
      readySettled = true;
    });
    const secondReady = doc.ensureReady(dispatch);
    await Promise.resolve();
    expect(installCalls).toBe(1);
    expect(readySettled).toBe(false);

    resolveInstall();
    await Promise.all([firstReady, secondReady]);
    expect(readySettled).toBe(true);
    expect(nextCalls).toBe(1);

    // Subsequent ensureReady after install completes returns immediately without re-installing.
    await doc.ensureReady(dispatch);
    expect(installCalls).toBe(1);

    // Resetting mid-install settles ensureReady cleanly instead of hanging.
    doc.reset();
    let abortedReadySettled = false;
    const abortedReady = doc.ensureReady(dispatch).then(() => {
      abortedReadySettled = true;
    });
    await Promise.resolve();
    expect(installCalls).toBe(2);
    expect(abortedReadySettled).toBe(false);
    doc.reset();
    await abortedReady;
    expect(abortedReadySettled).toBe(true);
  });
});
