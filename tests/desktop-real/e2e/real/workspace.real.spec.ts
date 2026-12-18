/// <reference types="node" />
// The desktop app against a real workspace (#4270 P02, gaps G65 and G48).
//
// Real Electron loads the real dashboard, served by the real server, with
// artifact content on its own origin. The walk signs the dev app in through
// the server's consent page, then visits every surface the audit could not
// check (N10), at desktop size and 390px, light and dark, and writes a matrix
// of pass / known fail (by gap id) to test-results/real-matrix.
//
// It fails on a cell that fails without a known gap, on a known gap that no
// longer fails (delete its line in known-gaps.ts), and on a stand-in page.
import { mkdirSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, type Page, test } from "@playwright/test";
import {
  applyVariant,
  assertRealDashboard,
  type Desktop,
  launchDesktop,
  signIn,
  workspaceView,
} from "./app.ts";
import { KNOWN_GAPS } from "./known-gaps.ts";
import { type Cell, Matrix, VARIANTS, type Variant } from "./matrix.ts";
import { seedWorkspace, type Workspace } from "./seed.ts";
import { type BrowserLeg, openBrowserLeg } from "./session.ts";
import { type Ctx, SURFACES, type Surface } from "./surfaces.ts";
import { resolveTarget, type Target } from "./target.ts";
import { realTimeout } from "./timeouts.ts";

const SUITE_ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const OUT =
  process.env.OA_DESKTOP_REAL_OUT ??
  join(SUITE_ROOT, "test-results", "real-matrix");

/** Dashboard page backgrounds (--oa-bg in packages/ui, and apps/dashboard/index.html). */
const PAGE_BG = { light: "rgb(238, 240, 243)", dark: "rgb(19, 21, 24)" };

// biome-ignore lint/suspicious/noControlCharactersInRegex: strips terminal colour codes from an error message
const ANSI = /\u001b\[[0-9;]*m/g;
/**
 * For writing cells: OA_DESKTOP_REAL_ONLY=doc-edit,share-link and
 * OA_DESKTOP_REAL_VARIANTS=390-dark narrow the walk. The run then fails on the
 * cells it skipped, so a narrowed run can never pass for the whole matrix.
 */
const only = (name: string) => {
  const raw = process.env[name];
  return raw ? new Set(raw.split(",").map((s) => s.trim())) : null;
};
const ONLY_SURFACES = only("OA_DESKTOP_REAL_ONLY");
const ONLY_VARIANTS = only("OA_DESKTOP_REAL_VARIANTS");

const firstLines = (e: unknown) =>
  String(e instanceof Error ? e.message : e)
    .replace(ANSI, "")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(0, 3)
    .join(" ");

async function runCell(
  surface: Surface,
  base: Omit<Ctx, "note">,
  matrix: Matrix,
): Promise<Cell> {
  const { view, variant } = base;
  const notes: string[] = [];
  const known = KNOWN_GAPS[surface.id];
  const started = Date.now();
  let state: Cell["state"];
  let error = "";
  try {
    await surface.run({ ...base, note: (text) => notes.push(text) });
    state = known ? "fixed" : "pass";
  } catch (e) {
    error = firstLines(e);
    // The whole error, for whoever reads the run's log.
    console.error(
      `[${surface.id} @ ${variant.key}] ${String(e instanceof Error ? e.message : e).replace(ANSI, "")}`,
    );
    // A known gap only excuses its own symptom, never some other break.
    state =
      known && (await known.symptom(view).catch(() => false))
        ? "known_fail"
        : "fail";
  }
  const shot = join("shots", variant.key, `${surface.id}.png`);
  mkdirSync(join(matrix.dir, "shots", variant.key), { recursive: true });
  const shown = await view
    .screenshot({ path: join(matrix.dir, shot) })
    .then(() => true)
    .catch(() => false);
  const detail = [
    state === "known_fail" ? known?.why : "",
    state === "fixed"
      ? `${known?.gap} no longer fails here: delete its line in e2e/real/known-gaps.ts.`
      : "",
    state === "fail" || state === "known_fail" ? error : "",
    ...notes,
  ]
    .filter(Boolean)
    .join(" ");
  return {
    surface: surface.id,
    variant: variant.key,
    state,
    ...(known && state !== "fail" ? { gap: known.gap } : {}),
    ...(detail ? { detail } : {}),
    ...(shown ? { shot } : {}),
    ms: Date.now() - started,
  };
}

/** The app's chrome and the page both wear the variant's theme. */
async function expectTheme(desktop: Desktop, view: Page, variant: Variant) {
  await expect
    .poll(() =>
      desktop.chrome.evaluate(() =>
        document.documentElement.getAttribute("data-theme"),
      ),
    )
    .toBe(variant.theme);
  await expect
    .poll(() =>
      view.evaluate(
        () => getComputedStyle(document.documentElement).backgroundColor,
      ),
    )
    .toBe(PAGE_BG[variant.theme]);
}

test("the real workspace inside the dev app: every surface at desktop and 390px, light and dark", async () => {
  const target = resolveTarget();
  let leg: BrowserLeg | undefined;
  let ws: Workspace | undefined;
  let desktop: Desktop | undefined;
  const matrix = new Matrix(
    OUT,
    {
      target: target.kind,
      origin: target.origin,
      startedAt: new Date().toISOString(),
      notes: [
        "Each cell runs in the app's workspace view (a WebContentsView), on the real dashboard served by the workspace.",
        "A cell opens its page by loading the address in the view; the Library, Inbox and Memory cells go there by clicking.",
        "Each variant uses its own Doc and loads it once to stay within the room’s per-person sync budget.",
      ],
    },
    SURFACES.map((s) => ({ id: s.id, label: s.label })),
  );
  try {
    leg = await openBrowserLeg(target);
    ws = await seedWorkspace(target, leg);
    desktop = await launchDesktop(target);
    const account = leg;
    const seeded = ws;
    const app = desktop;
    app.chrome.setDefaultTimeout(realTimeout());

    const { startedBy } =
      await test.step("sign in through the server's consent page", () =>
        signIn(app, target, account));
    matrix.meta.notes.push(
      startedBy === "button"
        ? "Sign-in was started with the real address field and button."
        : "Sign-in was started through the app's bridge: the address field refuses the loopback server's plain http.",
    );

    const view = await workspaceView(app, target);
    view.setDefaultTimeout(realTimeout());
    await test.step("the view shows the real dashboard, signed in as the test account", async () => {
      await assertRealDashboard(view, target);
      // The session in the view is the server's own, for this account.
      await expect
        .poll(() =>
          view.evaluate(async () => {
            const res = await fetch("/api/v1/me", {
              credentials: "same-origin",
            });
            if (!res.ok) return `status ${res.status}`;
            const me = (await res.json()) as { user?: { email?: string } };
            return me.user?.email ?? "";
          }),
        )
        .toBe(account.email);
    });

    for (const variant of VARIANTS) {
      if (ONLY_VARIANTS && !ONLY_VARIANTS.has(variant.key)) continue;
      await test.step(variant.key, async () => {
        await applyVariant(app, view, variant);
        await view.goto(`${target.origin}/`);
        await assertRealDashboard(view, target);
        await expectTheme(app, view, variant);
        mkdirSync(join(OUT, "shots", variant.key), { recursive: true });
        await app.chrome.screenshot({
          path: join(OUT, "shots", variant.key, "_app-chrome.png"),
        });
        const workspace = { ...seeded, doc: seeded.docs[variant.key] };
        for (const surface of SURFACES) {
          if (ONLY_SURFACES && !ONLY_SURFACES.has(surface.id)) continue;
          const cell = await test.step(`${surface.label}`, () =>
            runCell(
              surface,
              {
                desktop: app,
                view,
                target,
                leg: account,
                ws: workspace,
                variant,
              },
              matrix,
            ));
          matrix.record(cell);
        }
      });
    }

    // Nothing but the sign-in left the app for the OS browser.
    const handedOff = (await app.externalUrls()).map(
      (u) => new URL(u).origin + new URL(u).pathname,
    );
    matrix.meta.notes.push(
      `Handed to the OS browser during the walk: ${handedOff.join(", ") || "nothing"}.`,
    );
    matrix.write();
  } finally {
    await desktop?.close().catch(() => undefined);
    await ws?.cleanup().catch(() => undefined);
    await leg?.dispose().catch(() => undefined);
  }

  const say = (cells: Cell[]) =>
    cells.map((c) => `${c.surface} @ ${c.variant}: ${c.detail ?? ""}`);
  expect(matrix.missing(), "cells the walk never reached").toEqual([]);
  expect(
    say(matrix.cells.filter((c) => c.state === "fail")),
    "cells that fail with no known gap: fix them, or file a gap and list it in known-gaps.ts",
  ).toEqual([]);
  expect(
    say(matrix.cells.filter((c) => c.state === "fixed")),
    "known gaps that no longer fail: delete their lines in known-gaps.ts",
  ).toEqual([]);
});

test("a stand-in page is refused: the guard needs the real dashboard", async () => {
  // What every other desktop suite loads in place of a workspace.
  const server = createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(
      "<!DOCTYPE html><html><head><title>OA Mock Server</title></head><body><h1>Mock OA Server</h1></body></html>",
    );
  });
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const standIn: Target = { kind: "local", origin, contentOrigin: origin };
  let desktop: Desktop | undefined;
  try {
    desktop = await launchDesktop(standIn);
    // Signed-out Home stays unloaded. Give the negative control its own
    // unprivileged window so this check does not depend on sign-in.
    await desktop.app.evaluate(async ({ BrowserWindow }, url) => {
      const probe = new BrowserWindow({
        show: false,
        webPreferences: {
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
        },
      });
      await probe.loadURL(url);
    }, origin);
    const view = await workspaceView(desktop, standIn);
    await expect(
      view.getByRole("heading", { name: "Mock OA Server" }),
    ).toBeVisible();
    await expect(
      assertRealDashboard(view, standIn, { timeout: 2_000 }),
    ).rejects.toThrow();
  } finally {
    await desktop?.close().catch(() => undefined);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
