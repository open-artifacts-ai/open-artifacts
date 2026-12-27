// #4232 Slice 1: Manual Editing for Native Slides behind Quonfig `slides.manual_edit`.
// Deterministic Playwright mock E2E spec — ZERO sleeps (`pnpm check-no-sleeps`).
import { expect, type Page, test } from "@playwright/test";

const DECK_ID = "Cd5fGhJkLm6nPqRs";

const SAMPLE_MANIFEST = {
  schemaVersion: 1,
  assets: [],
  slides: [
    {
      id: "cover",
      title: "The Invisible Architecture of Color.",
      text: "Optics and perceptually uniform color systems.",
      alt: [],
    },
    {
      id: "trap",
      title: "HSL Trap",
      text: "RGB and HSL lie to your eyes about lightness.",
      alt: [],
    },
    {
      id: "oklch",
      title: "Enter OKLCH.",
      text: "Perceptually uniform lightness across every hue.",
      alt: [],
    },
  ],
};

const SAMPLE_DECK_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="oa-format" content="slides" />
<title>Color Deck</title>
<style>
  html,body{margin:0;height:100%;background:#13161b;color:#f3f4f6;font-family:system-ui,-apple-system,sans-serif;overflow:hidden}
  .os-stage{position:relative;width:100%;height:100%;display:grid;place-items:center}
  .os-frame{position:relative;width:100%;height:100%}
  .os-page{position:absolute;inset:0;display:grid;place-items:center;padding:32px;box-sizing:border-box}
  .os-page[hidden]{display:none}
  .os-counter{position:fixed;right:14px;bottom:10px;font:600 12px/1 ui-monospace,monospace;opacity:.7}
</style>
</head>
<body>
<div class="os-stage"><div class="os-frame" id="os-frame" data-osd-canvas>
  <div class="os-page" data-idx="0"><main data-slide-id="cover" style="background:#0b0d12;color:#f6f3ec"><div class="cover-copy"><h1>The Invisible Architecture of Color.</h1><p style="color:#b7bdc6">Optics and perceptually uniform color systems.</p></div><div class="cover-art"><svg aria-label="Prism Graphic" viewBox="0 0 220 220" fill="none"><circle cx="110" cy="110" r="92" stroke="rgba(255,255,255,0.16)" stroke-width="2"/><circle cx="110" cy="110" r="74" stroke="#ff6b4a" stroke-width="10" stroke-dasharray="60 16 42 16" stroke-linecap="round"/><polygon points="110,58 158,142 62,142" fill="rgba(255,255,255,0.06)" stroke="#f6f3ec" stroke-width="2.5"/></svg></div></main></div>
  <div class="os-page" data-idx="1" hidden><main data-slide-id="trap" style="background:#0f2636;color:#f4efe6"><h1>HSL Trap</h1></main></div>
  <div class="os-page" data-idx="2" hidden><main data-slide-id="oklch" style="background:#f6f3ec"><h1>Enter OKLCH.</h1></main></div>
</div></div>
<div class="os-counter"><span id="os-cur">1</span> / <span id="os-total">3</span></div>
<script>
(() => {
  let idx = 0;
  let nonce = null;
  const pages = () => Array.from(document.querySelectorAll('.os-page'));
  const show = (next) => {
    const list = pages();
    idx = Math.max(0, Math.min(list.length - 1, next));
    list.forEach((p, i) => { if (i === idx) p.removeAttribute('hidden'); else p.setAttribute('hidden', ''); });
    const cur = document.getElementById('os-cur');
    const tot = document.getElementById('os-total');
    if (cur) cur.textContent = String(idx + 1);
    if (tot) tot.textContent = String(list.length);
  };
  const report = () => {
    if (!nonce) return;
    window.parent.postMessage({
      oa: 1,
      type: 'slides.state',
      protocol: 1,
      nonce,
      index: idx,
      count: pages().length,
      step: 0,
      steps: 0,
    }, '*');
  };
  window.addEventListener('message', (ev) => {
    const m = ev.data;
    if (!m || typeof m !== 'object' || m.oa !== 1 || m.protocol !== 1) return;
    if (typeof m.nonce === 'string' && !nonce) nonce = m.nonce;
    if (m.nonce !== nonce) return;
    if (m.type === 'slides.state') { report(); return; }
    if (m.type === 'slides.next') { show(idx + 1); report(); return; }
    if (m.type === 'slides.previous') { show(idx - 1); report(); return; }
    if (m.type === 'slides.first') { show(0); report(); return; }
    if (m.type === 'slides.last') { show(pages().length - 1); report(); return; }
    if (m.type === 'slides.goto' && typeof m.index === 'number') { show(m.index); report(); }
  });
})();
</script>
</body>
</html>`;

async function wireSlidesMock(
  page: Page,
  opts: {
    manualEdit: boolean;
    theme?: "light" | "dark";
    html?: string;
    manifest?: typeof SAMPLE_MANIFEST;
    persistAcrossReload?: boolean;
    /** #4232 Slice 3: serve comment threads (and take posts / status changes) in-page. */
    threads?: unknown[];
    access?: "owner" | "commenter" | "viewer";
  },
) {
  const initialHtml = opts.html ?? SAMPLE_DECK_HTML;
  const initialManifest = opts.manifest ?? SAMPLE_MANIFEST;
  await page.context().route("https://content.example.com/**", async (r) => {
    await r.fulfill({
      contentType: "text/html; charset=utf-8",
      body: initialHtml,
    });
  });

  await page.addInitScript(
    ({
      id,
      manualEdit,
      manifest,
      html,
      theme,
      persistAcrossReload,
      threads,
      access,
    }) => {
      if (theme) {
        localStorage.setItem("oa:theme", theme);
      }
      const storageKey = `oa.e2e.slides.${id}`;
      const persisted = persistAcrossReload
        ? (() => {
            try {
              const raw = sessionStorage.getItem(storageKey);
              return raw
                ? (JSON.parse(raw) as {
                    version: number;
                    manifest: typeof manifest;
                    html: string;
                    notes: Record<string, string>;
                    saves: number;
                  })
                : null;
            } catch {
              return null;
            }
          })()
        : null;
      // Match Cd5fGhJkLm6nPqRs fixture currentVersion (v2) so the MSW live-events
      // WebSocket hello never announces a spurious v2 while editing.
      let currentVersion = persisted?.version ?? 2;
      let currentManifest = persisted?.manifest ?? structuredClone(manifest);
      let currentHtml = persisted?.html ?? html;
      let currentNotes: Record<string, string> = persisted?.notes ?? {
        cover: "Open calmly on the prism graphic.",
      };
      const win = window as unknown as {
        __oaSlidesState?: {
          html: string;
          manifest: typeof manifest;
          saves: number;
        };
      };
      win.__oaSlidesState = {
        html: currentHtml,
        manifest: currentManifest,
        saves: persisted?.saves ?? 0,
      };
      const syncSession = () => {
        if (!persistAcrossReload) return;
        try {
          sessionStorage.setItem(
            storageKey,
            JSON.stringify({
              version: currentVersion,
              manifest: currentManifest,
              html: currentHtml,
              notes: currentNotes,
              saves: win.__oaSlidesState?.saves ?? 0,
            }),
          );
        } catch {
          // ignore
        }
      };
      const commentThreads = threads as Array<Record<string, unknown>> | null;
      const canEdit = access === "owner";
      const canComment = access !== "viewer";
      let meId = "u1";
      const realFetch = window.fetch.bind(window);
      window.fetch = async (input, init) => {
        const req = new Request(input, init);
        const url = new URL(req.url, location.origin);
        const p = url.pathname;

        if (req.method === "GET" && p === "/api/v1/me") {
          const orig = await realFetch(input, init);
          const data = (await orig.json()) as Record<string, unknown>;
          meId = (data.user as { id?: string } | undefined)?.id ?? meId;
          const flags = ((data.flags as Record<string, boolean>) ??
            {}) as Record<string, boolean>;
          return new Response(
            JSON.stringify({
              ...data,
              flags: {
                ...flags,
                "slides.enabled": true,
                "slides.manual_edit": manualEdit,
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }

        if (req.method === "GET" && p === `/api/v1/artifacts/${id}`) {
          const orig = await realFetch(input, init);
          const data = (await orig.json()) as Record<string, unknown>;
          return new Response(
            JSON.stringify({
              ...data,
              id,
              title: "The Invisible Architecture of Color",
              format: "slides",
              currentVersion,
              comments: true,
              ...(canEdit
                ? {}
                : access === "viewer"
                  ? { access: "viewer" }
                  : { access: "viewer", shareRole: "commenter" }),
              can: {
                edit: canEdit,
                delete: canEdit,
                share: canEdit,
                setVisibility: canEdit,
                transfer: canEdit,
                move: canEdit,
                comment: canComment,
                dataWrite: canEdit,
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }

        if (req.method === "GET" && p === `/api/v1/artifacts/${id}/versions`) {
          const list = [];
          for (let v = currentVersion; v >= 1; v -= 1) {
            list.push({
              version: v,
              entry: "deck.html",
              format: "slides",
              language: null,
              message: null,
              createdAt: "2026-12-10T00:00:00.000Z",
              createdBy: { id: "u1", name: "Leo", email: "leo@example.com" },
              agent: null,
              contentHash: null,
              textIndexed: true,
              files: [
                {
                  path: "deck.html",
                  size: currentHtml.length,
                  contentType: "text/html; charset=utf-8",
                },
                {
                  path: "slides.json",
                  size: JSON.stringify(currentManifest).length,
                  contentType: "application/json; charset=utf-8",
                },
              ],
            });
          }
          return new Response(JSON.stringify(list), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }

        if (
          req.method === "GET" &&
          p === `/api/v1/artifacts/${id}/content-url`
        ) {
          return new Response(
            JSON.stringify({
              url: `https://content.example.com/p/${id}/v${currentVersion}/deck.html`,
              expiresAt: null,
              version: currentVersion,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }

        if (
          req.method === "GET" &&
          p.startsWith(`/api/v1/artifacts/${id}/versions/`) &&
          p.endsWith("/files/slides.json")
        ) {
          return new Response(JSON.stringify(currentManifest), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }

        if (
          req.method === "GET" &&
          p.startsWith(`/api/v1/artifacts/${id}/versions/`) &&
          p.endsWith("/files/deck.html")
        ) {
          return new Response(currentHtml, {
            status: 200,
            headers: { "content-type": "text/html; charset=utf-8" },
          });
        }

        if (
          req.method === "GET" &&
          p.startsWith(`/api/v1/artifacts/${id}/versions/`) &&
          p.endsWith("/presenter-notes")
        ) {
          return new Response(JSON.stringify({ notes: currentNotes }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }

        if (
          req.method === "POST" &&
          p === `/api/v1/artifacts/${id}/slides/edit`
        ) {
          const text =
            typeof init?.body === "string" ? init.body : await req.text();
          const body = JSON.parse(text) as {
            editSessionId: string;
            expectedVersion: number;
            files?: Array<{ path: string; content: string }>;
            presenterNotes?: Record<string, string>;
          };
          const coalesced = currentVersion > 2;
          if (!coalesced) currentVersion += 1;
          for (const f of body.files ?? []) {
            if (f.path === "deck.html") currentHtml = f.content;
            if (f.path === "slides.json")
              currentManifest = JSON.parse(f.content);
          }
          if (body.presenterNotes) {
            currentNotes = { ...body.presenterNotes };
          }
          win.__oaSlidesState = {
            html: currentHtml,
            manifest: currentManifest,
            saves: (win.__oaSlidesState?.saves ?? 0) + 1,
          };
          syncSession();
          return new Response(
            JSON.stringify({
              id,
              version: currentVersion,
              previousVersion: body.expectedVersion,
              coalesced,
              editSessionId: body.editSessionId,
              contentHash: "a".repeat(64),
              updatedFiles: (body.files ?? []).map((f) => f.path),
              fileDigests: {},
              presenterNotes: currentNotes,
              url: `${location.origin}/a/${id}`,
            }),
            {
              status: coalesced ? 200 : 201,
              headers: { "content-type": "application/json" },
            },
          );
        }

        const json = (body: unknown, status = 200, headers = {}) =>
          new Response(JSON.stringify(body), {
            status,
            headers: { "content-type": "application/json", ...headers },
          });
        if (commentThreads && p === `/api/v1/artifacts/${id}/comments`) {
          if (req.method === "GET") {
            return json({
              threads: commentThreads,
              open: commentThreads.filter((t) => t.status === "open").length,
              truncated: false,
            });
          }
          if (req.method === "POST") {
            const body = JSON.parse(await req.text()) as {
              body: string;
              anchor: unknown;
            };
            const t = {
              id: `thr-e2e-${commentThreads.length + 1}`,
              anchor: body.anchor,
              version: currentVersion,
              status: "open",
              resolvedBy: null,
              resolvedAt: null,
              createdAt: new Date().toISOString(),
              comments: [
                {
                  id: `cmt-e2e-${commentThreads.length + 1}`,
                  body: body.body,
                  author: { kind: "user", id: meId, name: "Leo", me: true },
                  createdAt: new Date().toISOString(),
                  editedAt: null,
                  typed: true,
                  can: { edit: true, delete: true },
                },
              ],
            };
            commentThreads.push(t);
            return json(t, 201);
          }
        }
        const threadMatch = p.match(
          new RegExp(`^/api/v1/artifacts/${id}/comments/([^/]+)$`),
        );
        if (commentThreads && threadMatch && req.method === "PATCH") {
          const { status } = JSON.parse(await req.text()) as {
            status: string;
          };
          const t = commentThreads.find((x) => x.id === threadMatch[1]);
          if (!t) return json({}, 404);
          t.status = status;
          return json(t, 200, { "X-OA-Status-Changed": "1" });
        }

        return realFetch(input, init);
      };
    },
    {
      id: DECK_ID,
      manualEdit: opts.manualEdit,
      manifest: initialManifest,
      html: initialHtml,
      theme: opts.theme ?? null,
      persistAcrossReload: Boolean(opts.persistAcrossReload),
      threads: opts.threads ?? null,
      access: opts.access ?? "owner",
    },
  );
}

async function openDeck(page: Page, hosted: boolean, count: number) {
  const extra = Array.from(
    { length: count - SAMPLE_MANIFEST.slides.length },
    (_, index) => ({
      id: `extra-${index}`,
      title: "Extra",
      text: "",
      alt: [],
    }),
  );
  await wireSlidesMock(page, {
    manualEdit: false,
    access: "viewer",
    manifest: {
      ...SAMPLE_MANIFEST,
      slides: [...SAMPLE_MANIFEST.slides, ...extra],
    },
    html: SAMPLE_DECK_HTML.replace(
      "</div></div>",
      `${extra
        .map(
          ({ id }) =>
            `<div class="os-page" hidden><main data-slide-id="${id}">Extra</main></div>`,
        )
        .join("")}$&`,
    ),
  });
  await page.goto(`/a/${DECK_ID}${hosted ? "?hosted=1" : ""}`);
  return page.locator(".oa-slide-row");
}

test.describe("Slides manual editing E2E (#4232 slice 1)", () => {
  for (const hosted of [false, true]) {
    for (const width of [480, 390]) {
      test(`99 slides fit larger labels starting at ${width}px (hosted=${hosted})`, async ({
        page,
      }) => {
        await page.setViewportSize({ width, height: 844 });
        const observerErrors: string[] = [];
        page.on("pageerror", ({ message }) => {
          if (message.includes("ResizeObserver loop"))
            observerErrors.push(message);
        });
        const row = await openDeck(page, hosted, 99);
        await expect(row.getByText("1 / 99")).toBeVisible();
        const read = row.getByText("Read slide text");
        await expect(read).toBeVisible();
        const style = await page.addStyleTag({
          content: ".oa-slide-row button { font-size: 20px }",
        });
        await expect(read).toHaveCSS("font-size", "20px");
        if (width === 480) {
          await expect(read).toBeVisible();
          await page.setViewportSize({ width: 390, height: 844 });
        }
        await expect(row).toHaveAttribute("data-tight", "secondary");
        await expect(read).toBeHidden();
        await expect(row.getByText("Present", { exact: true })).toBeVisible();
        await expect(row.getByText("1 / 99")).toBeVisible();
        expect(
          await row.evaluate((bar) => {
            let right = bar.getBoundingClientRect().left;
            for (const control of bar.querySelectorAll("button, output")) {
              const box = control.getBoundingClientRect();
              const content = control
                .querySelector(control.matches("output") ? "b" : "span")
                ?.getBoundingClientRect();
              if (
                box.left < right ||
                (content?.width &&
                  (content.left < box.left || content.right > box.right))
              )
                return false;
              right = box.right;
            }
            return (
              right <= bar.getBoundingClientRect().right &&
              bar.scrollWidth <= bar.clientWidth
            );
          }),
        ).toBe(true);
        await style.evaluate((node) => {
          node.textContent = "";
        });
        await expect(read).toBeVisible();
        expect(observerErrors).toEqual([]);
      });
    }
    test(`12 slides keep reading and presentation labels at 390px (hosted=${hosted})`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: 390, height: 844 });
      const row = await openDeck(page, hosted, 12);
      await expect(row.getByText("1 / 12")).toBeVisible();
      await expect(row.getByText("Present", { exact: true })).toBeVisible();
      await row.getByText("Read slide text").click();
      await expect(row.getByText("Back to slides")).toBeVisible();
    });
  }
  test("flag OFF: zero edit chrome and baseline playback controls work", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await wireSlidesMock(page, { manualEdit: false });
    await page.goto(`/a/${DECK_ID}`);

    await expect(page.getByRole("button", { name: "Go live" })).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Present", exact: true }),
    ).toBeVisible();
    await expect(page.locator("[data-doc-mode]")).toHaveCount(0);
    await expect(page.locator("[data-slides-filmstrip]")).toHaveCount(0);
    await expect(page.locator("[data-slides-visual-canvas]")).toHaveCount(0);
    await expect(page.locator("[data-slides-canvas-tools]")).toHaveCount(0);
    await expect(page.locator("[data-slides-floating-bar]")).toHaveCount(0);
    await expect(page.locator("[data-slides-notes-drawer]")).toHaveCount(0);
  });

  test("flag ON at 1280px: mode pill, filmstrip, notes drawer, clean Reading Mode with zero blank gap and zero overflow", async ({
    page,
    context,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await wireSlidesMock(page, { manualEdit: true, theme: "light" });
    await page.goto(`/a/${DECK_ID}`);

    // Mode pill, filmstrip, and bottom bar are visible
    await expect(
      page.getByRole("button", { name: "Slide mode: Editing" }),
    ).toBeVisible();
    await expect(page.locator("[data-slides-filmstrip]")).toBeVisible();
    await expect(page.locator("[data-slides-floating-bar]")).toBeVisible();

    // This deck's frame has no runtime to draw its slides (#5257): titles stand in.
    await expect(page.locator(".oa-slides-film-pic").nth(1)).toHaveText(
      "HSL Trap",
    );
    const lightVisuals = await page.evaluate(() => {
      const minis = Array.from(
        document.querySelectorAll<HTMLElement>(".oa-slides-film-mini"),
      );
      const ask = document.querySelector(
        "[data-slides-bottom-dock] .oa-ask-trigger",
      );
      const probe = document.createElement("div");
      probe.style.backgroundColor = "var(--oa-accent-soft)";
      probe.style.borderColor = "var(--oa-accent)";
      probe.style.color = "var(--oa-accent-fg)";
      document.body.appendChild(probe);
      const expectedSoft = getComputedStyle(probe).backgroundColor;
      const expectedBorder = getComputedStyle(probe).borderTopColor;
      const expectedFg = getComputedStyle(probe).color;
      probe.remove();
      const miniStyles = minis.map((m) => {
        const cs = getComputedStyle(m);
        return {
          paddingTop: cs.paddingTop,
          paddingLeft: cs.paddingLeft,
          borderTopWidth: cs.borderTopWidth,
        };
      });
      const askStyle = ask ? getComputedStyle(ask) : null;
      return {
        miniStyles,
        hasSnippet: Boolean(
          document.querySelector(".oa-slides-film-mini-snippet"),
        ),
        askBg: askStyle?.backgroundColor,
        askBorder: askStyle?.borderTopColor,
        askColor: askStyle?.color,
        expectedSoft,
        expectedBorder,
        expectedFg,
      };
    });
    expect(lightVisuals.miniStyles).toHaveLength(3);
    expect(lightVisuals.miniStyles[0]).toMatchObject({
      paddingTop: "0px",
      paddingLeft: "0px",
      borderTopWidth: "0px",
    });
    expect(lightVisuals.hasSnippet).toBe(false);
    expect(lightVisuals.askBg).toBe(lightVisuals.expectedSoft);
    expect(lightVisuals.askBorder).toBe(lightVisuals.expectedBorder);
    expect(lightVisuals.askColor).toBe(lightVisuals.expectedFg);

    // Open Speaker Notes drawer and confirm initial note loads
    await page.getByRole("button", { name: "Notes" }).click();
    const notesInput = page.getByLabel("Speaker notes for slide 1");
    await expect(notesInput).toBeVisible();
    await expect(notesInput).toHaveValue("Open calmly on the prism graphic.");

    // Check 0px horizontal overflow at 1280px
    const overflow1280 = await page.evaluate(
      () =>
        document.documentElement.scrollWidth -
        document.documentElement.clientWidth,
    );
    expect(overflow1280).toBeLessThanOrEqual(0);

    // Enter Reading Mode on an isolated commenter page (which exposes Read slide
    // text alongside the filmstrip & bottom dock): assert both controls exist
    // first, then confirm they hide in Reading Mode with NO blank gap above text.
    const commenterPage = await context.newPage();
    try {
      await commenterPage.setViewportSize({ width: 1280, height: 800 });
      await wireSlidesMock(commenterPage, {
        manualEdit: true,
        theme: "light",
        access: "commenter",
      });
      await commenterPage.goto(`/a/${DECK_ID}`);
      await expect(
        commenterPage.locator("[data-slides-filmstrip]"),
      ).toBeVisible();
      await expect(
        commenterPage.locator("[data-slides-floating-bar]"),
      ).toBeVisible();

      await commenterPage
        .getByRole("button", { name: "Read slide text" })
        .click();
      const reader = commenterPage.locator("section.oa-slide-reader");
      await expect(reader).toBeVisible();
      await expect(
        commenterPage.locator("[data-slides-floating-bar]"),
      ).toHaveCount(0);
      await expect(
        commenterPage.locator("[data-slides-filmstrip]"),
      ).toHaveCount(0);

      const stageCol = commenterPage.locator(".oa-slides-stage-col");
      await expect(stageCol).toBeVisible();
      const stageColBox = await stageCol.boundingBox();
      const readerBox = await reader.boundingBox();
      expect(stageColBox).not.toBeNull();
      expect(readerBox).not.toBeNull();
      // Reader starts cleanly right at the top of the stage column (no blank gap!).
      expect(
        Math.abs((readerBox?.y ?? 999) - (stageColBox?.y ?? 0)),
      ).toBeLessThan(4);
    } finally {
      await commenterPage.close();
    }
  });

  for (const theme of ["light", "dark"] as const) {
    test(`flag ON at 390px (${theme}): bottom dock never overlaps playback controls and 0px horizontal overflow`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: 390, height: 844 });
      await wireSlidesMock(page, { manualEdit: true, theme });
      await page.goto(`/a/${DECK_ID}`);

      const dock = page.locator("[data-slides-bottom-dock]");
      const controls = page.locator("nav.oa-slide-controls");
      const liveBtn = page.getByRole("button", { name: "Go live" });
      const prevBtn = page.getByRole("button", { name: "Previous" });
      const nextBtn = page.getByRole("button", { name: "Next" });
      const presentBtn = page.getByRole("button", { name: "Present" });

      await expect(dock).toBeVisible();
      await expect(controls).toBeVisible();
      await expect(liveBtn).toBeVisible();
      await expect(prevBtn).toBeVisible();
      await expect(nextBtn).toBeVisible();
      await expect(presentBtn).toBeVisible();

      // Bottom dock MUST sit strictly above playback controls (zero overlap!).
      // Poll bounding boxes so transient layout settling on loaded runners never flakes.
      await expect
        .poll(async () => {
          const [dockBox, controlsBox] = await Promise.all([
            dock.boundingBox(),
            controls.boundingBox(),
          ]);
          if (!dockBox || !controlsBox) return Number.POSITIVE_INFINITY;
          return dockBox.y + dockBox.height - controlsBox.y;
        })
        .toBeLessThanOrEqual(1);

      // Verify soft-tinted Ask Agent pill parity in both light and dark themes
      const askColors = await page.evaluate(() => {
        const ask = document.querySelector(
          "[data-slides-bottom-dock] .oa-ask-trigger",
        );
        const probe = document.createElement("div");
        probe.style.backgroundColor = "var(--oa-accent-soft)";
        probe.style.borderColor = "var(--oa-accent)";
        probe.style.color = "var(--oa-accent-fg)";
        document.body.appendChild(probe);
        const expectedSoft = getComputedStyle(probe).backgroundColor;
        const expectedBorder = getComputedStyle(probe).borderTopColor;
        const expectedFg = getComputedStyle(probe).color;
        probe.remove();
        const askStyle = ask ? getComputedStyle(ask) : null;
        return {
          askBg: askStyle?.backgroundColor,
          askBorder: askStyle?.borderTopColor,
          askColor: askStyle?.color,
          expectedSoft,
          expectedBorder,
          expectedFg,
        };
      });
      expect(askColors.askBg).toBe(askColors.expectedSoft);
      expect(askColors.askBorder).toBe(askColors.expectedBorder);
      expect(askColors.askColor).toBe(askColors.expectedFg);

      // Verify zero horizontal overflow at 390px
      const overflow390 = await page.evaluate(
        () =>
          document.documentElement.scrollWidth -
          document.documentElement.clientWidth,
      );
      expect(overflow390).toBeLessThanOrEqual(0);

      // Verify Slice 2 visual canvas + single-row floating bottom pill at 390px
      // (matching /tmp/dor-4232-v3.html Section 3 phone frame: <= 48px tall, all controls on ONE row, visible Notes label, 0px overflow)
      await expect(page.locator("[data-slides-visual-canvas]")).toBeVisible();
      const pill = page.locator("[data-slides-floating-bar]");
      const addTextBtn = page.locator("[data-slides-add-text]");
      const addShapeBtn = page.locator("[data-slides-add-shape]");
      const colorBtn = page.locator("[data-slides-cycle-color]");
      const deleteBtn = page.locator("[data-slides-delete-el]");
      const notesBtn = page.locator("[data-slides-notes-toggle]");
      const sourceBtn = page.locator("[data-slides-source-toggle]");
      const askBtn = page.locator("[data-slides-ask-trigger]");

      await expect(pill).toBeVisible();
      await expect(addTextBtn).toBeVisible();
      await expect(addShapeBtn).toBeVisible();
      await expect(colorBtn).toBeVisible();
      await expect(deleteBtn).toBeVisible();
      await expect(notesBtn).toBeVisible();
      await expect(sourceBtn).toBeVisible();
      await expect(askBtn).toBeVisible();

      const pillBox = await pill.boundingBox();
      const addTextBox = await addTextBtn.boundingBox();
      const addShapeBox = await addShapeBtn.boundingBox();
      const notesBtnBox = await notesBtn.boundingBox();
      const askBtnBox = await askBtn.boundingBox();
      expect(pillBox).not.toBeNull();
      expect(addTextBox).not.toBeNull();
      expect(addShapeBox).not.toBeNull();
      expect(notesBtnBox).not.toBeNull();
      expect(askBtnBox).not.toBeNull();

      // Single-row guarantee: compact pill height <= 44px (strictly <= 48px) and Ask Agent on same horizontal row as T / Shape / Notes!
      expect(pillBox?.height ?? 999).toBeLessThanOrEqual(44);
      const centerY = (b: { y: number; height: number } | null) =>
        (b?.y ?? 0) + (b?.height ?? 0) / 2;
      expect(Math.abs(centerY(askBtnBox) - centerY(addTextBox))).toBeLessThan(
        4,
      );
      expect(Math.abs(centerY(askBtnBox) - centerY(addShapeBox))).toBeLessThan(
        4,
      );
      expect(Math.abs(centerY(askBtnBox) - centerY(notesBtnBox))).toBeLessThan(
        4,
      );

      // Zero internal pill horizontal overflow and Ctrl+J shortcut hidden on mobile
      const pillOverflow = await pill.evaluate(
        (el) => el.scrollWidth - el.clientWidth,
      );
      expect(pillOverflow).toBeLessThanOrEqual(0);
      await expect(askBtn.locator(".oa-ask-kbd")).toBeHidden();

      const notesLbl = page.locator(
        "[data-slides-notes-toggle] .oa-slides-fb-lbl",
      );
      await expect(notesLbl).toBeVisible();
      await expect(notesLbl).toHaveText("Notes");
      const notesLblBox = await notesLbl.boundingBox();
      expect((notesLblBox?.width ?? 0) > 20).toBe(true);
    });
  }
});

test.describe("Slides visual canvas & bottom tools E2E (#4232 slice 2)", () => {
  for (const theme of ["light", "dark"] as const) {
    test(`flag ON at 1280px (${theme}): drag with center snap guides, resize with dim pill, double-click edit, +Text/+Shape/Color/Delete, Ask Agent element chip, and 0px overflow`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: 1280, height: 800 });
      await wireSlidesMock(page, { manualEdit: true, theme });
      await page.goto(`/a/${DECK_ID}`);

      const canvas = page.locator("[data-slides-visual-canvas]");
      await expect(canvas).toBeVisible();

      // 16:9 canvas aspect ratio sanity check
      const canvasBox = await canvas.boundingBox();
      expect(canvasBox).not.toBeNull();
      const ratio =
        (canvasBox?.width ?? 0) / Math.max(1, canvasBox?.height ?? 1);
      expect(Math.abs(ratio - 16 / 9)).toBeLessThan(0.08);

      // Cover Prism inline SVG renders as an actual sanitized <svg>, NOT a dashed placeholder card!
      const prismSvg = canvas.locator("[data-canvas-svg-preview]");
      await expect(prismSvg).toBeVisible();
      await expect(canvas.locator(".oa-slides-cv-graphic-card")).toHaveCount(0);

      // Select Title box -> shows 4 handles + live dimension pill
      const titleEl = canvas.locator('[data-canvas-el-label="Title box"]');
      await expect(titleEl).toBeVisible();
      await titleEl.click();
      await expect(titleEl).toHaveAttribute("data-selected", "true");
      await expect(titleEl.locator(".oa-slides-h-dot")).toHaveCount(4);
      const dimPill = titleEl.locator("[data-canvas-dim-pill]");
      await expect(dimPill).toBeVisible();
      const initialDim = await dimPill.textContent();

      // Drag Title box toward center of canvas -> triggers center snap guides & persists position
      const elBox = await titleEl.boundingBox();
      expect(elBox).not.toBeNull();
      if (!canvasBox || !elBox) throw new Error("Missing bounding boxes");
      const startX = elBox.x + elBox.width / 2;
      const startY = elBox.y + elBox.height / 2;
      const centerX = canvasBox.x + canvasBox.width / 2;
      const centerY = canvasBox.y + canvasBox.height / 2;

      await page.mouse.move(startX, startY);
      await page.mouse.down();
      await page.mouse.move(centerX, centerY, { steps: 6 });
      await expect(page.locator("[data-slides-snap-v='on']")).toBeVisible();
      await expect(page.locator("[data-slides-snap-h='on']")).toBeVisible();
      await page.mouse.up();
      await expect(page.locator("[data-slides-snap-v='on']")).toHaveCount(0);

      // Resize via bottom-right handle -> dimension pill updates live
      const brHandle = titleEl.locator('[data-canvas-handle="br"]');
      const brBox = await brHandle.boundingBox();
      expect(brBox).not.toBeNull();
      if (!brBox) throw new Error("Missing resize handle box");
      await page.mouse.move(
        brBox.x + brBox.width / 2,
        brBox.y + brBox.height / 2,
      );
      await page.mouse.down();
      await page.mouse.move(
        brBox.x + brBox.width / 2 - 48,
        brBox.y + brBox.height / 2 + 28,
        { steps: 4 },
      );
      await page.mouse.up();
      await expect(dimPill).not.toHaveText(initialDim ?? "");

      // Double-click inline text edit preserving line break & sibling subtitle + SVG intact!
      await titleEl.dblclick();
      const editable = titleEl.locator("[data-canvas-el-text]");
      await expect(editable).toHaveAttribute("contenteditable", "true");
      await editable.evaluate((node) => {
        node.innerHTML = "Rebalanced<div>Color Architecture</div>";
      });
      await editable.blur();
      await expect(titleEl.locator("[data-canvas-el-text]")).toHaveText(
        "Rebalanced\nColor Architecture",
      );
      // Sibling subtitle and prism SVG remain intact after editing headline!
      await expect(
        canvas.locator('[data-canvas-el-label="Subtitle"]'),
      ).toContainText("Optics and perceptually uniform color systems.");
      await expect(canvas.locator("[data-canvas-svg-preview]")).toBeVisible();

      // + Text tool inserts positioned text box
      await page.locator("[data-slides-add-text]").click();
      const insertedText = canvas.locator('[data-canvas-el-label="Text box"]');
      await expect(insertedText).toBeVisible();
      await expect(insertedText).toContainText("New callout text");

      // + Shape tool inserts positioned shape block & selects it
      await page.locator("[data-slides-add-shape]").click();
      const insertedShape = canvas.locator('[data-canvas-el-label="Card"]');
      await expect(insertedShape).toBeVisible();
      await expect(insertedShape).toContainText("New card");
      const bgBeforeColor = await insertedShape.evaluate(
        (el) => getComputedStyle(el).backgroundColor,
      );

      // Color tool cycles shape fill color
      await page.locator("[data-slides-cycle-color]").click();
      await expect
        .poll(() =>
          insertedShape.evaluate((el) => getComputedStyle(el).backgroundColor),
        )
        .not.toBe(bgBeforeColor);

      // Open Ask Agent while shape is selected -> anchor chip shows "Element: Card" with stable slideId="cover" + elementId
      const insertedShapeId =
        await insertedShape.getAttribute("data-canvas-el");
      expect(insertedShapeId).toBeTruthy();
      await page.locator("[data-slides-ask-trigger]").click();
      const askAnchor = page.locator("[data-slides-ask-anchor]");
      await expect(askAnchor).toHaveText("Element: Card");
      await expect(askAnchor).toHaveAttribute(
        "data-slides-ask-slide-id",
        "cover",
      );
      await expect(askAnchor).toHaveAttribute(
        "data-slides-ask-element-id",
        insertedShapeId ?? "",
      );
      await page.locator("[data-slides-ask-trigger]").click();

      // Delete tool removes selected shape
      await page.locator("[data-slides-delete-el]").click();
      await expect(insertedShape).toHaveCount(0);

      // Silent auto-save (#4139): zero Saving... / Saved text anywhere
      await expect(page.getByText(/Saving\.\.\.|Saved/i)).toHaveCount(0);

      // Switch to Viewing mode -> zero visual canvas overlays or insert tools
      await page.getByRole("button", { name: "Slide mode: Editing" }).click();
      await page.getByRole("menuitem", { name: /Viewing/i }).click();
      await expect(page.locator("[data-slides-visual-canvas]")).toHaveCount(0);
      await expect(page.locator("[data-slides-canvas-tools]")).toHaveCount(0);

      // 0px horizontal overflow at 1280px
      const overflow1280 = await page.evaluate(
        () =>
          document.documentElement.scrollWidth -
          document.documentElement.clientWidth,
      );
      expect(overflow1280).toBeLessThanOrEqual(0);
    });
  }

  test("Codex v3 regressions: same-SVG url(#warm), 4,008-char Reading mode text, real Chromium Shift+Enter single <br>, full UUID non-reuse, and untouched <a href='#appendix'><img></a> on move", async ({
    page,
  }) => {
    const longParagraph = `${"p".repeat(4_000)}TAIL9876`;
    const v3Html = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><title>V3 Regressions</title></head>
<body>
<div class="os-stage"><div class="os-frame" id="os-frame" data-osd-canvas>
  <div class="os-page" data-idx="0"><main data-slide-id="cover" style="background:#0b0d12;color:#f6f3ec">
    <div class="col-left" style="position:relative;width:50%;height:100%">
      <h1>Initial Title</h1>
      <p>${longParagraph}</p>
    </div>
    <div class="col-right" style="position:relative;width:50%;height:100%">
      <svg aria-label="Warm Gradient Graphic" viewBox="0 0 100 100">
        <defs>
          <linearGradient id="warm"><stop offset="0%" stop-color="#ff6b4a" /><stop offset="100%" stop-color="#f6b26b" /></linearGradient>
        </defs>
        <rect class="grad-rect" x="0" y="0" width="80" height="80" fill="url(#warm)" />
        <circle class="bad-circle" cx="50" cy="50" r="20" fill="url(https://evil.test/grad)" />
      </svg>
      <a href="#appendix"><img src="https://cdn.example.com/appendix.png" alt="Appendix Diagram" /></a>
    </div>
  </main></div>
</div></div>
</body>
</html>`;
    const v3Manifest = {
      schemaVersion: 1,
      assets: [],
      slides: [
        {
          id: "cover",
          title: "Initial Title",
          text: longParagraph,
          alt: [],
        },
      ],
    };

    await page.setViewportSize({ width: 1280, height: 800 });
    await wireSlidesMock(page, {
      manualEdit: true,
      theme: "dark",
      html: v3Html,
      manifest: v3Manifest,
    });
    await page.goto(`/a/${DECK_ID}`);

    const canvas = page.locator("[data-slides-visual-canvas]");
    await expect(canvas).toBeVisible();

    // 1. Same-SVG url(#warm) survives preview with scoped ID while external url(https://...) is stripped
    const svgPreview = canvas.locator("[data-canvas-svg-preview]");
    await expect(svgPreview).toBeVisible();
    const scopedWarmId = await svgPreview
      .locator("linearGradient")
      .getAttribute("id");
    expect(scopedWarmId).toMatch(/^oa-svg-\d+-.*-warm$/);
    await expect(svgPreview.locator("rect")).toHaveAttribute(
      "fill",
      `url(#${scopedWarmId})`,
    );
    expect(await svgPreview.locator("circle").getAttribute("fill")).toBeNull();

    // 2. Real Chromium Shift+Enter on inline editor emits SINGLE A<br> (NOT A<br><br>)
    // AND preserves untouched 4,008-char paragraph in slides.json!
    const titleEl = canvas.locator('[data-canvas-el-label="Title box"]');
    await titleEl.dblclick();
    const editable = titleEl.locator("[data-canvas-el-text]");
    await expect(editable).toHaveAttribute("contenteditable", "true");
    await editable.evaluate((node) => {
      const range = document.createRange();
      range.selectNodeContents(node);
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
    });
    await page.keyboard.press("Backspace");
    await page.keyboard.type("A");
    await page.keyboard.press("Shift+Enter");
    await editable.blur();

    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (
              window as unknown as {
                __oaSlidesState?: { html: string; saves: number };
              }
            ).__oaSlidesState?.saves ?? 0,
        ),
      )
      .toBeGreaterThanOrEqual(1);

    const afterTextEdit = await page.evaluate(
      () =>
        (
          window as unknown as {
            __oaSlidesState?: {
              html: string;
              manifest: { slides: Array<{ title: string; text: string }> };
            };
          }
        ).__oaSlidesState,
    );
    expect(afterTextEdit?.html).toContain("A<br></h1>");
    expect(afterTextEdit?.html).not.toContain("A<br><br>");
    expect(afterTextEdit?.manifest.slides[0]?.text).toHaveLength(4_008);
    expect(afterTextEdit?.manifest.slides[0]?.text.endsWith("TAIL9876")).toBe(
      true,
    );

    // 3. Move nested Title box -> ONLY Title box moves to slide root; <a href="#appendix"><img></a> stays intact!
    const canvasBox = await canvas.boundingBox();
    const titleBox = await titleEl.boundingBox();
    expect(canvasBox).not.toBeNull();
    expect(titleBox).not.toBeNull();
    if (!canvasBox || !titleBox) throw new Error("Missing boxes");
    const savesBeforeMove = await page.evaluate(
      () =>
        (window as unknown as { __oaSlidesState?: { saves: number } })
          .__oaSlidesState?.saves ?? 0,
    );
    await page.mouse.move(
      titleBox.x + titleBox.width / 2,
      titleBox.y + titleBox.height / 2,
    );
    await page.mouse.down();
    await page.mouse.move(
      titleBox.x + titleBox.width / 2 + 80,
      titleBox.y + titleBox.height / 2 + 40,
      { steps: 5 },
    );
    await page.mouse.up();
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (window as unknown as { __oaSlidesState?: { saves: number } })
              .__oaSlidesState?.saves ?? 0,
        ),
      )
      .toBeGreaterThan(savesBeforeMove);

    const anchorIntact = await page.evaluate(() => {
      const html =
        (window as unknown as { __oaSlidesState?: { html: string } })
          .__oaSlidesState?.html ?? "";
      const doc = new DOMParser().parseFromString(html, "text/html");
      const img = doc.querySelector(
        'a[href="#appendix"] > img[src="https://cdn.example.com/appendix.png"]',
      );
      return Boolean(img);
    });
    expect(anchorIntact).toBe(true);

    // 4. Add shape -> delete shape -> add shape again -> full UUID IDs, distinct and never reused
    await page.locator("[data-slides-add-shape]").click();
    const card = canvas.locator('[data-canvas-el-label="Card"]');
    await expect(card).toBeVisible();
    const firstCardId = await card.getAttribute("data-canvas-el");
    expect(firstCardId).toMatch(
      /^cover-shp-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    );

    await page.locator("[data-slides-delete-el]").click();
    await expect(card).toHaveCount(0);

    await page.locator("[data-slides-add-shape]").click();
    await expect(card).toBeVisible();
    const secondCardId = await card.getAttribute("data-canvas-el");
    expect(secondCardId).toMatch(
      /^cover-shp-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    );
    expect(secondCardId).not.toBe(firstCardId);
  });

  test("Codex v4 regressions: dual #warm SVGs render distinct red/blue gradients, deleting #80 on 81-paragraph slide never reuses cover-el-80, and nested moves preserve subtitle Y (~46%), <a><img></a>, and Reading order", async ({
    page,
  }) => {
    const denseParagraphs = Array.from(
      { length: 81 },
      (_, i) => `<p>Paragraph ${i + 1}</p>`,
    ).join("");
    const v4Html = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><title>V4 Regressions</title></head>
<body>
<div class="os-stage"><div class="os-frame" id="os-frame" data-osd-canvas>
  <div class="os-page" data-idx="0"><main data-slide-id="dual-svg" style="background:#0b0d12;color:#f6f3ec">
    <svg aria-label="Red Gradient Graphic" viewBox="0 0 100 100" style="position:absolute;left:5%;top:15%;width:40%;height:70%">
      <defs>
        <linearGradient id="warm" x1="0%" y1="0%" x2="100%" y2="0%">
          <stop offset="0%" stop-color="#ff0000" />
          <stop offset="100%" stop-color="#ff0000" />
        </linearGradient>
      </defs>
      <rect x="0" y="0" width="100" height="100" fill="url(#warm)" />
    </svg>
    <svg aria-label="Blue Gradient Graphic" viewBox="0 0 100 100" style="position:absolute;left:55%;top:15%;width:40%;height:70%">
      <defs>
        <linearGradient id="warm" x1="0%" y1="0%" x2="100%" y2="0%">
          <stop offset="0%" stop-color="#0000ff" />
          <stop offset="100%" stop-color="#0000ff" />
        </linearGradient>
      </defs>
      <rect x="0" y="0" width="100" height="100" fill="url(#warm)" />
    </svg>
  </main></div>
  <div class="os-page" data-idx="1" hidden><main data-slide-id="cover" style="background:#0b0d12;color:#f6f3ec">
    ${denseParagraphs}
  </main></div>
  <div class="os-page" data-idx="2" hidden><main data-slide-id="layout" style="background:#0b0d12;color:#f6f3ec">
    <div class="col-left" style="position:relative;width:50%;height:100%">
      <h1>Nested Heading</h1>
      <p>Untouched Subtitle</p>
    </div>
    <div class="col-right" style="position:relative;width:50%;height:100%">
      <a href="#appendix"><img src="https://cdn.example.com/appendix.png" alt="Appendix Diagram" /></a>
    </div>
  </main></div>
  <div class="os-page" data-idx="3" hidden><main data-slide-id="order" style="background:#0b0d12;color:#f6f3ec">
    <div class="col-left" style="position:relative;width:50%;height:100%">
      <p>First</p>
      <p>Second</p>
      <p>Third</p>
    </div>
  </main></div>
</div></div>
</body>
</html>`;
    const v4Manifest = {
      schemaVersion: 1,
      assets: [],
      slides: [
        { id: "dual-svg", title: "Dual SVG", text: "", alt: [] },
        { id: "cover", title: "Dense 81", text: "", alt: [] },
        {
          id: "layout",
          title: "Nested Heading",
          text: "Untouched Subtitle",
          alt: [],
        },
        { id: "order", title: "First", text: "Second\nThird", alt: [] },
      ],
    };

    await page.setViewportSize({ width: 1280, height: 800 });
    await wireSlidesMock(page, {
      manualEdit: true,
      theme: "dark",
      html: v4Html,
      manifest: v4Manifest,
    });
    await page.goto(`/a/${DECK_ID}`);

    const canvas = page.locator("[data-slides-visual-canvas]");
    await expect(canvas).toBeVisible();

    // 1. Two SVGs both defining id="warm" get distinct scoped IDs and rasterize as distinct RED vs BLUE pixels in Chromium!
    const svgPreviews = canvas.locator("[data-canvas-svg-preview]");
    await expect(svgPreviews).toHaveCount(2);
    const svg1 = svgPreviews.nth(0);
    const svg2 = svgPreviews.nth(1);
    const gradId1 = await svg1.locator("linearGradient").getAttribute("id");
    const gradId2 = await svg2.locator("linearGradient").getAttribute("id");
    expect(gradId1).toMatch(/^oa-svg-0-.*-warm$/);
    expect(gradId2).toMatch(/^oa-svg-1-.*-warm$/);
    expect(gradId1).not.toBe(gradId2);
    await expect(svg1.locator("rect")).toHaveAttribute(
      "fill",
      `url(#${gradId1})`,
    );
    await expect(svg2.locator("rect")).toHaveAttribute(
      "fill",
      `url(#${gradId2})`,
    );

    const png1 = await svg1.locator("rect").screenshot();
    const png2 = await svg2.locator("rect").screenshot();
    const [rgb1, rgb2] = await page.evaluate(
      async ([b1, b2]) => {
        const sampleCenter = async (bytes: number[]) => {
          const blob = new Blob([new Uint8Array(bytes)], { type: "image/png" });
          const bmp = await createImageBitmap(blob);
          const c = document.createElement("canvas");
          c.width = bmp.width;
          c.height = bmp.height;
          const ctx = c.getContext("2d");
          if (!ctx) throw new Error("No 2d context");
          ctx.drawImage(bmp, 0, 0);
          const data = ctx.getImageData(
            Math.floor(bmp.width / 2),
            Math.floor(bmp.height / 2),
            1,
            1,
          ).data;
          return [data[0] ?? 0, data[1] ?? 0, data[2] ?? 0] as const;
        };
        return [await sampleCenter(b1), await sampleCenter(b2)] as const;
      },
      [Array.from(png1), Array.from(png2)],
    );
    // SVG 1 paints RED (#ff0000), SVG 2 paints BLUE (#0000ff) — ZERO gradient ID collision!
    expect(rgb1[0]).toBeGreaterThan(200);
    expect(rgb1[2]).toBeLessThan(50);
    expect(rgb2[2]).toBeGreaterThan(200);
    expect(rgb2[0]).toBeLessThan(50);

    // 2. Slide 2 (81 paragraphs): deleting cover-el-80 NEVER reassigns cover-el-80 to Paragraph 81!
    await page.locator('[data-slide-select="1"]').click();
    const el80 = canvas.locator('[data-canvas-el="cover-el-80"]');
    await expect(el80).toBeVisible();
    await expect(el80).toContainText("Paragraph 80");

    const savesBeforeDelete80 = await page.evaluate(
      () =>
        (window as unknown as { __oaSlidesState?: { saves: number } })
          .__oaSlidesState?.saves ?? 0,
    );
    // Select cover-el-80 via click (pointerdown) and delete via bottom bar delete button
    await el80.dispatchEvent("pointerdown", {
      button: 0,
      clientX: 10,
      clientY: 10,
      bubbles: true,
    });
    await page.locator("[data-slides-delete-el]").click();
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (window as unknown as { __oaSlidesState?: { saves: number } })
              .__oaSlidesState?.saves ?? 0,
        ),
      )
      .toBeGreaterThan(savesBeforeDelete80);

    await expect(canvas.locator('[data-canvas-el="cover-el-80"]')).toHaveCount(
      0,
    );
    const promoted81 = canvas.locator("[data-canvas-el]").filter({
      hasText: "Paragraph 81",
    });
    await expect(promoted81).toHaveCount(1);
    const promoted81Id = await promoted81.getAttribute("data-canvas-el");
    expect(promoted81Id).toBeTruthy();
    expect(promoted81Id).not.toBe("cover-el-80");

    // 3a + 3b. Slide 3: moving nested heading keeps sibling subtitle at ~46% AND keeps <a href="#appendix"><img></a> intact!
    await page.locator('[data-slide-select="2"]').click();
    const nestedHeading = canvas.locator('[data-canvas-el-label="Title box"]');
    const siblingSubtitle = canvas.locator('[data-canvas-el-label="Subtitle"]');
    await expect(nestedHeading).toBeVisible();
    await expect(siblingSubtitle).toBeVisible();
    const subtitleTopBefore = await siblingSubtitle.evaluate(
      (el) => (el as HTMLElement).style.top,
    );
    expect(subtitleTopBefore).toBe("46%");

    const headingBox = await nestedHeading.boundingBox();
    expect(headingBox).not.toBeNull();
    if (!headingBox) throw new Error("Missing heading box");
    const savesBeforeMoveHeading = await page.evaluate(
      () =>
        (window as unknown as { __oaSlidesState?: { saves: number } })
          .__oaSlidesState?.saves ?? 0,
    );
    await page.mouse.move(
      headingBox.x + headingBox.width / 2,
      headingBox.y + headingBox.height / 2,
    );
    await page.mouse.down();
    await page.mouse.move(
      headingBox.x + headingBox.width / 2 + 70,
      headingBox.y + headingBox.height / 2 + 24,
      { steps: 5 },
    );
    await page.mouse.up();
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (window as unknown as { __oaSlidesState?: { saves: number } })
              .__oaSlidesState?.saves ?? 0,
        ),
      )
      .toBeGreaterThan(savesBeforeMoveHeading);

    // Subtitle stayed at 46% (NOT shifted to 16%!) AND untouched siblings stayed inside their containers!
    const subtitleTopAfter = await siblingSubtitle.evaluate(
      (el) => (el as HTMLElement).style.top,
    );
    expect(subtitleTopAfter).toBe("46%");
    const layoutChecks = await page.evaluate(() => {
      const html =
        (window as unknown as { __oaSlidesState?: { html: string } })
          .__oaSlidesState?.html ?? "";
      const doc = new DOMParser().parseFromString(html, "text/html");
      const slide = doc.querySelector('[data-slide-id="layout"]');
      const imgInAnchor = slide?.querySelector(
        '.col-right > a[href="#appendix"] > img[src="https://cdn.example.com/appendix.png"]',
      );
      const subtitleInColLeft =
        slide?.querySelector<HTMLElement>(".col-left > p");
      const spacer = slide?.querySelector<HTMLElement>(
        ".col-left > h1[data-oa-flow-spacer]",
      );
      return {
        anchorIntact: Boolean(imgInAnchor),
        subtitleInColLeft: Boolean(subtitleInColLeft),
        spacerPresent: Boolean(spacer),
      };
    });
    expect(layoutChecks.anchorIntact).toBe(true);
    expect(layoutChecks.subtitleInColLeft).toBe(true);
    expect(layoutChecks.spacerPresent).toBe(true);

    // 3c. Slide 4: moving middle paragraph preserves Reading mode order (First, Second, Third) after text edit!
    await page.locator('[data-slide-select="3"]').click();
    const secondPara = canvas.locator('[data-canvas-el="order-el-2"]');
    await expect(secondPara).toBeVisible();
    await expect(secondPara.locator("[data-canvas-el-text]")).toHaveText(
      "Second",
    );
    const secondBox = await secondPara.boundingBox();
    expect(secondBox).not.toBeNull();
    if (!secondBox) throw new Error("Missing second paragraph box");

    const savesBeforeMoveSecond = await page.evaluate(
      () =>
        (window as unknown as { __oaSlidesState?: { saves: number } })
          .__oaSlidesState?.saves ?? 0,
    );
    await page.mouse.move(
      secondBox.x + secondBox.width / 2,
      secondBox.y + secondBox.height / 2,
    );
    await page.mouse.down();
    await page.mouse.move(
      secondBox.x + secondBox.width / 2 + 60,
      secondBox.y + secondBox.height / 2 + 16,
      { steps: 5 },
    );
    await page.mouse.up();
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (window as unknown as { __oaSlidesState?: { saves: number } })
              .__oaSlidesState?.saves ?? 0,
        ),
      )
      .toBeGreaterThan(savesBeforeMoveSecond);

    const savesBeforeTextEdit = await page.evaluate(
      () =>
        (window as unknown as { __oaSlidesState?: { saves: number } })
          .__oaSlidesState?.saves ?? 0,
    );
    await secondPara.dblclick();
    const editable = secondPara.locator("[data-canvas-el-text]");
    await expect(editable).toHaveAttribute("contenteditable", "true");
    await editable.evaluate((node) => {
      const range = document.createRange();
      range.selectNodeContents(node);
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
    });
    await page.keyboard.type("Second Edited");
    await editable.blur();
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (window as unknown as { __oaSlidesState?: { saves: number } })
              .__oaSlidesState?.saves ?? 0,
        ),
      )
      .toBeGreaterThan(savesBeforeTextEdit);

    const orderSlide = await page.evaluate(() => {
      const state = (
        window as unknown as {
          __oaSlidesState?: {
            manifest: { slides: Array<{ title: string; text: string }> };
          };
        }
      ).__oaSlidesState;
      return state?.manifest.slides[3] ?? null;
    });
    expect(orderSlide?.title).toBe("First");
    expect(orderSlide?.text).toBe("Second Edited\nThird");
  });

  test('Codex v5 regressions: Chromium CSS fill:url("#warm") preserved on save, nested move preserves .copy > p computed color + 46% Y + <a><img></a> + standalone <a> Reading order, and 82-paragraph delete-reload-delete never reuses cover-el-80', async ({
    page,
  }) => {
    const dense82 = Array.from(
      { length: 82 },
      (_, i) => `<p>Paragraph ${i + 1}</p>`,
    ).join("");
    const v5Html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>V5 Regressions</title>
<style>
  .copy > p { color: rgb(255, 107, 74); }
</style>
</head>
<body>
<div class="deck">
  <section class="slide" data-slide-id="css-svg" style="background:#0b0d12;color:#f6f3ec">
    <svg aria-label="Styled Gradient Graphic" viewBox="0 0 100 100" style="position:absolute;left:10%;top:15%;width:40%;height:70%">
      <defs>
        <linearGradient id="warm" x1="0%" y1="0%" x2="100%" y2="0%">
          <stop offset="0%" stop-color="#ff6b4a" />
          <stop offset="100%" stop-color="#f6b26b" />
        </linearGradient>
        <clipPath id="clipBox"><rect x="0" y="0" width="90" height="90" /></clipPath>
        <mask id="secretMask"><rect x="0" y="0" width="100" height="100" fill="#ffffff" /></mask>
      </defs>
      <rect class="styled-warm" x="0" y="0" width="100" height="100" style="fill:url(#warm);clip-path:url(#clipBox);mask:url(#secretMask)" />
      <circle class="styled-bad" cx="50" cy="50" r="10" style="fill:url(#missing);stroke:url(https://evil.test/x#warm)" />
    </svg>
  </section>
  <section class="slide" data-slide-id="layout" style="background:#0b0d12;color:#f6f3ec">
    <div class="copy" style="position:relative;width:50%;height:100%">
      <h1>Nested Heading</h1>
      <p>Untouched Subtitle</p>
    </div>
    <div class="col-right" style="position:relative;width:50%;height:100%">
      <a href="#appendix"><img src="https://cdn.example.com/appendix.png" alt="Appendix Diagram" /></a>
    </div>
  </section>
  <section class="slide" data-slide-id="anchor-order" style="background:#0b0d12;color:#f6f3ec">
    <div class="copy" style="position:relative;width:50%;height:100%">
      <a href="#first">First</a>
      <p>Second</p>
      <p>Third</p>
    </div>
  </section>
  <section class="slide" data-slide-id="cover" style="background:#0b0d12;color:#f6f3ec">
    ${dense82}
  </section>
</div>
</body>
</html>`;
    const v5Manifest = {
      schemaVersion: 1,
      assets: [],
      slides: [
        { id: "css-svg", title: "CSS SVG", text: "", alt: [] },
        {
          id: "layout",
          title: "Nested Heading",
          text: "Untouched Subtitle",
          alt: [],
        },
        { id: "anchor-order", title: "First", text: "Second\nThird", alt: [] },
        { id: "cover", title: "Dense 82", text: "", alt: [] },
      ],
    };

    await page.setViewportSize({ width: 1280, height: 800 });
    await wireSlidesMock(page, {
      manualEdit: true,
      theme: "dark",
      html: v5Html,
      manifest: v5Manifest,
      persistAcrossReload: true,
    });
    await page.goto(`/a/${DECK_ID}`);

    const canvas = page.locator("[data-slides-visual-canvas]");
    await expect(canvas).toBeVisible();

    // 1. Move SVG with CSS `style="fill:url(#warm)"` (Chromium serializes as `url("#warm")`) -> preserved on save!
    const svgEl = canvas.locator('[data-canvas-el="css-svg-el-1"]');
    await expect(svgEl).toBeVisible();
    const svgBox = await svgEl.boundingBox();
    expect(svgBox).not.toBeNull();
    if (!svgBox) throw new Error("Missing SVG box");
    const savesBeforeSvgMove = await page.evaluate(
      () =>
        (window as unknown as { __oaSlidesState?: { saves: number } })
          .__oaSlidesState?.saves ?? 0,
    );
    await page.mouse.move(
      svgBox.x + svgBox.width / 2,
      svgBox.y + svgBox.height / 2,
    );
    await page.mouse.down();
    await page.mouse.move(
      svgBox.x + svgBox.width / 2 + 50,
      svgBox.y + svgBox.height / 2 + 20,
      { steps: 5 },
    );
    await page.mouse.up();
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (window as unknown as { __oaSlidesState?: { saves: number } })
              .__oaSlidesState?.saves ?? 0,
        ),
      )
      .toBeGreaterThan(savesBeforeSvgMove);

    const svgStyleChecks = await page.evaluate(() => {
      const html =
        (window as unknown as { __oaSlidesState?: { html: string } })
          .__oaSlidesState?.html ?? "";
      const doc = new DOMParser().parseFromString(html, "text/html");
      const rect = doc.querySelector<SVGElement>("rect.styled-warm");
      const circle = doc.querySelector<SVGElement>("circle.styled-bad");
      return {
        rectFill: rect?.style.getPropertyValue("fill") ?? "",
        rectClip: rect?.style.getPropertyValue("clip-path") ?? "",
        rectMask: rect?.style.getPropertyValue("mask") ?? "",
        circleFill: circle?.style.getPropertyValue("fill") ?? "",
        circleStroke: circle?.style.getPropertyValue("stroke") ?? "",
      };
    });
    expect(svgStyleChecks.rectFill).toMatch(/^url\(["']?#warm["']?\)$/);
    expect(svgStyleChecks.rectClip).toMatch(/^url\(["']?#clipBox["']?\)$/);
    expect(svgStyleChecks.rectMask).toBe("");
    expect(svgStyleChecks.circleFill).toBe("");
    expect(svgStyleChecks.circleStroke).toBe("");

    // 2a. Slide 2: moving nested heading preserves untouched `.copy > p` computed color, 46% Y, AND `<a href="#appendix"><img></a>`!
    await page.locator('[data-slide-select="1"]').click();
    const nestedHeading = canvas.locator('[data-canvas-el-label="Title box"]');
    const siblingSubtitle = canvas.locator('[data-canvas-el-label="Subtitle"]');
    await expect(nestedHeading).toBeVisible();
    await expect(siblingSubtitle).toBeVisible();
    const headingBox = await nestedHeading.boundingBox();
    if (!headingBox) throw new Error("Missing heading box");
    const savesBeforeHeadingMove = await page.evaluate(
      () =>
        (window as unknown as { __oaSlidesState?: { saves: number } })
          .__oaSlidesState?.saves ?? 0,
    );
    await page.mouse.move(
      headingBox.x + headingBox.width / 2,
      headingBox.y + headingBox.height / 2,
    );
    await page.mouse.down();
    await page.mouse.move(
      headingBox.x + headingBox.width / 2 + 65,
      headingBox.y + headingBox.height / 2 + 20,
      { steps: 5 },
    );
    await page.mouse.up();
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (window as unknown as { __oaSlidesState?: { saves: number } })
              .__oaSlidesState?.saves ?? 0,
        ),
      )
      .toBeGreaterThan(savesBeforeHeadingMove);

    // Canvas element count excludes spacer (stays 3) and subtitle stays at 46% Y
    await expect(canvas.locator("[data-canvas-el]")).toHaveCount(3);
    const subtitleTop = await siblingSubtitle.evaluate(
      (el) => (el as HTMLElement).style.top,
    );
    expect(subtitleTop).toBe("46%");

    // Mount saved deck.html inside a real Chromium iframe to assert real computed `.copy > p` color!
    const computedChecks = await page.evaluate(() => {
      const html =
        (window as unknown as { __oaSlidesState?: { html: string } })
          .__oaSlidesState?.html ?? "";
      const iframe = document.createElement("iframe");
      iframe.style.position = "fixed";
      iframe.style.left = "-9999px";
      iframe.style.width = "720px";
      iframe.style.height = "405px";
      document.body.appendChild(iframe);
      const idoc = iframe.contentDocument;
      if (!idoc) throw new Error("Missing iframe document");
      idoc.open();
      idoc.write(html);
      idoc.close();
      const slide = idoc.querySelector<HTMLElement>(
        'section[data-slide-id="layout"]',
      );
      const copyP = slide?.querySelector<HTMLElement>(".copy > p") ?? null;
      const spacer =
        slide?.querySelector<HTMLElement>(".copy > h1[data-oa-flow-spacer]") ??
        null;
      const imgInAnchor =
        slide?.querySelector(
          '.col-right > a[href="#appendix"] > img[src="https://cdn.example.com/appendix.png"]',
        ) ?? null;
      const computedColor = copyP
        ? iframe.contentWindow?.getComputedStyle(copyP).color
        : "";
      iframe.remove();
      return {
        hasCopyP: Boolean(copyP),
        computedColor,
        spacerAriaHidden: spacer?.getAttribute("aria-hidden") ?? "",
        spacerInert: spacer?.hasAttribute("inert") ?? false,
        spacerVisibility: spacer?.style.visibility ?? "",
        spacerPointerEvents: spacer?.style.pointerEvents ?? "",
        spacerHasElId: spacer?.hasAttribute("data-oa-el-id") ?? true,
        anchorIntact: Boolean(imgInAnchor),
      };
    });
    expect(computedChecks.hasCopyP).toBe(true);
    expect(computedChecks.computedColor).toBe("rgb(255, 107, 74)");
    expect(computedChecks.spacerAriaHidden).toBe("true");
    expect(computedChecks.spacerInert).toBe(true);
    expect(computedChecks.spacerVisibility).toBe("hidden");
    expect(computedChecks.spacerPointerEvents).toBe("none");
    expect(computedChecks.spacerHasElId).toBe(false);
    expect(computedChecks.anchorIntact).toBe(true);

    // 2b. Slide 3: standalone `<a>First</a>` before nested `<p>Second</p>` preserves Reading order after moving + editing Second!
    await page.locator('[data-slide-select="2"]').click();
    const secondEl = canvas.locator("[data-canvas-el]").filter({
      hasText: "Second",
    });
    await expect(secondEl).toHaveCount(1);
    const secondBox = await secondEl.boundingBox();
    if (!secondBox) throw new Error("Missing Second box");
    const savesBeforeSecondMove = await page.evaluate(
      () =>
        (window as unknown as { __oaSlidesState?: { saves: number } })
          .__oaSlidesState?.saves ?? 0,
    );
    await page.mouse.move(
      secondBox.x + secondBox.width / 2,
      secondBox.y + secondBox.height / 2,
    );
    await page.mouse.down();
    await page.mouse.move(
      secondBox.x + secondBox.width / 2 + 55,
      secondBox.y + secondBox.height / 2 + 18,
      { steps: 5 },
    );
    await page.mouse.up();
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (window as unknown as { __oaSlidesState?: { saves: number } })
              .__oaSlidesState?.saves ?? 0,
        ),
      )
      .toBeGreaterThan(savesBeforeSecondMove);

    const savesBeforeSecondEdit = await page.evaluate(
      () =>
        (window as unknown as { __oaSlidesState?: { saves: number } })
          .__oaSlidesState?.saves ?? 0,
    );
    await secondEl.dblclick();
    const editableSecond = secondEl.locator("[data-canvas-el-text]");
    await expect(editableSecond).toHaveAttribute("contenteditable", "true");
    await editableSecond.evaluate((node) => {
      const range = document.createRange();
      range.selectNodeContents(node);
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
    });
    await page.keyboard.type("Second Edited");
    await editableSecond.blur();
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (window as unknown as { __oaSlidesState?: { saves: number } })
              .__oaSlidesState?.saves ?? 0,
        ),
      )
      .toBeGreaterThan(savesBeforeSecondEdit);

    const anchorOrderSlide = await page.evaluate(() => {
      const state = (
        window as unknown as {
          __oaSlidesState?: {
            manifest: { slides: Array<{ title: string; text: string }> };
          };
        }
      ).__oaSlidesState;
      return state?.manifest.slides[2] ?? null;
    });
    expect(anchorOrderSlide?.title).toBe("First");
    expect(anchorOrderSlide?.text).toBe("Second Edited\nThird");

    // 3. Slide 4 (82 paragraphs): delete #80 -> FULL page.reload() -> delete #79 -> Paragraph 82 NEVER reuses retired cover-el-80!
    await page.locator('[data-slide-select="3"]').click();
    const el80 = canvas.locator('[data-canvas-el="cover-el-80"]');
    await expect(el80).toBeVisible();
    await expect(el80).toContainText("Paragraph 80");

    const savesBeforeDel80 = await page.evaluate(
      () =>
        (window as unknown as { __oaSlidesState?: { saves: number } })
          .__oaSlidesState?.saves ?? 0,
    );
    await el80.dispatchEvent("pointerdown", {
      button: 0,
      clientX: 10,
      clientY: 10,
      bubbles: true,
    });
    await page.locator("[data-slides-delete-el]").click();
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (window as unknown as { __oaSlidesState?: { saves: number } })
              .__oaSlidesState?.saves ?? 0,
        ),
      )
      .toBeGreaterThan(savesBeforeDel80);

    // Verify cover-el-80 persisted in data-oa-deleted-ids on <section>
    const persistedDeletedBeforeReload = await page.evaluate(() => {
      const html =
        (window as unknown as { __oaSlidesState?: { html: string } })
          .__oaSlidesState?.html ?? "";
      const doc = new DOMParser().parseFromString(html, "text/html");
      return (
        doc
          .querySelector('section[data-slide-id="cover"]')
          ?.getAttribute("data-oa-deleted-ids") ?? ""
      );
    });
    expect(persistedDeletedBeforeReload).toBe("cover-el-80");

    // Genuine full page reload (wipes all in-memory Maps/refs!)
    await page.reload();
    await expect(canvas).toBeVisible();
    await page.locator('[data-slide-select="3"]').click();

    const el79 = canvas.locator('[data-canvas-el="cover-el-79"]');
    await expect(el79).toBeVisible();
    await expect(el79).toContainText("Paragraph 79");

    const savesBeforeDel79 = await page.evaluate(
      () =>
        (window as unknown as { __oaSlidesState?: { saves: number } })
          .__oaSlidesState?.saves ?? 0,
    );
    await el79.dispatchEvent("pointerdown", {
      button: 0,
      clientX: 10,
      clientY: 10,
      bubbles: true,
    });
    await page.locator("[data-slides-delete-el]").click();
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (window as unknown as { __oaSlidesState?: { saves: number } })
              .__oaSlidesState?.saves ?? 0,
        ),
      )
      .toBeGreaterThan(savesBeforeDel79);

    // Retired cover-el-80 and cover-el-79 MUST NEVER be reassigned to Paragraph 82!
    await expect(canvas.locator('[data-canvas-el="cover-el-80"]')).toHaveCount(
      0,
    );
    await expect(canvas.locator('[data-canvas-el="cover-el-79"]')).toHaveCount(
      0,
    );
    const p82El = canvas.locator("[data-canvas-el]").filter({
      hasText: "Paragraph 82",
    });
    await expect(p82El).toHaveCount(1);
    const p82Id = await p82El.getAttribute("data-canvas-el");
    expect(p82Id).toBeTruthy();
    expect(p82Id).not.toBe("cover-el-80");
    expect(p82Id).not.toBe("cover-el-79");
  });

  test("Cloned inert flow spacer & shared-<a> lift: saved deck.html keeps untouched subtitle at ~46% Y on 800x450 for stylesheet-sized heading, and moving heading inside shared <a> leaves .sibling inside .copy with Reading body Sibling\\nThird", async ({
    page,
    context,
  }) => {
    const v6Html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>Cloned Flow Spacer + Shared Anchor</title>
<style>
  html, body { margin: 0; padding: 0; }
  section.slide {
    position: relative;
    width: 800px;
    height: 450px;
    overflow: hidden;
    box-sizing: border-box;
  }
  .copy {
    display: flow-root;
    width: 50%;
    height: 100%;
    box-sizing: border-box;
  }
  .copy > h1 {
    font-size: 48px;
    line-height: 117px;
    margin: 72px 0 18px 0;
  }
  .copy > p {
    margin: 0;
    font-size: 20px;
    line-height: 28px;
    color: rgb(255, 107, 74);
  }
</style>
</head>
<body>
<div class="deck">
  <section class="slide" data-slide-id="styled-flow" style="width:800px;height:450px;background:#0b0d12;color:#f6f3ec">
    <div class="copy">
      <h1 id="hero-h1" tabindex="0">Styled Heading</h1>
      <p>Untouched Subtitle</p>
    </div>
  </section>
  <section class="slide" data-slide-id="shared-anchor" style="width:800px;height:450px;background:#0b0d12;color:#f6f3ec">
    <div class="copy">
      <a href="#card">
        <h1>Shared Heading</h1>
        <p class="sibling">Sibling</p>
      </a>
      <p>Third</p>
    </div>
  </section>
</div>
</body>
</html>`;
    const v6Manifest = {
      schemaVersion: 1,
      assets: [],
      slides: [
        {
          id: "styled-flow",
          title: "Styled Heading",
          text: "Untouched Subtitle",
          alt: [],
        },
        {
          id: "shared-anchor",
          title: "Shared Heading",
          text: "Sibling\nThird",
          alt: [],
        },
      ],
    };

    await page.setViewportSize({ width: 1280, height: 800 });
    await wireSlidesMock(page, {
      manualEdit: true,
      theme: "dark",
      html: v6Html,
      manifest: v6Manifest,
    });
    await page.goto(`/a/${DECK_ID}`);

    const canvas = page.locator("[data-slides-visual-canvas]");
    await expect(canvas).toBeVisible();

    // (a) Slide 1: drag stylesheet-sized heading -> open saved deck.html directly in 800x450 Chromium page!
    const styledHeading = canvas.locator('[data-canvas-el-label="Title box"]');
    await expect(styledHeading).toBeVisible();
    const hBox = await styledHeading.boundingBox();
    expect(hBox).not.toBeNull();
    if (!hBox) throw new Error("Missing styled heading box");

    const savesBeforeStyledMove = await page.evaluate(
      () =>
        (window as unknown as { __oaSlidesState?: { saves: number } })
          .__oaSlidesState?.saves ?? 0,
    );
    await page.mouse.move(hBox.x + hBox.width / 2, hBox.y + hBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(
      hBox.x + hBox.width / 2 + 80,
      hBox.y + hBox.height / 2 + 24,
      { steps: 5 },
    );
    await page.mouse.up();
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (window as unknown as { __oaSlidesState?: { saves: number } })
              .__oaSlidesState?.saves ?? 0,
        ),
      )
      .toBeGreaterThan(savesBeforeStyledMove);

    // Canvas still shows only 2 elements (cloned spacer strictly ignored)
    await expect(canvas.locator("[data-canvas-el]")).toHaveCount(2);

    const savedHtmlAfterStyledMove = await page.evaluate(
      () =>
        (window as unknown as { __oaSlidesState?: { html: string } })
          .__oaSlidesState?.html ?? "",
    );

    const deckPage = await context.newPage();
    try {
      await deckPage.setViewportSize({ width: 800, height: 450 });
      // Measure baseline pre-move subtitle Y in real Chromium at 800x450
      await deckPage.setContent(v6Html, { waitUntil: "load" });
      const baselineYRatio = await deckPage.evaluate(() => {
        const slide = document.querySelector<HTMLElement>(
          'section[data-slide-id="styled-flow"]',
        );
        const subtitle = slide?.querySelector<HTMLElement>(".copy > p") ?? null;
        if (!slide || !subtitle) return -1;
        const slideRect = slide.getBoundingClientRect();
        const subRect = subtitle.getBoundingClientRect();
        return (subRect.top - slideRect.top) / slideRect.height;
      });
      expect(baselineYRatio).toBeCloseTo(0.46, 2);

      // Now open the saved deck.html directly in Chromium at 800x450!
      await deckPage.setContent(savedHtmlAfterStyledMove, {
        waitUntil: "load",
      });

      const directMetrics = await deckPage.evaluate(() => {
        const slide = document.querySelector<HTMLElement>(
          'section[data-slide-id="styled-flow"]',
        );
        const subtitle = slide?.querySelector<HTMLElement>(".copy > p") ?? null;
        const spacer =
          slide?.querySelector<HTMLElement>(
            ".copy > h1[data-oa-flow-spacer]",
          ) ?? null;
        if (!slide || !subtitle || !spacer) {
          return null;
        }
        const slideRect = slide.getBoundingClientRect();
        const subRect = subtitle.getBoundingClientRect();
        const spacerStyle = window.getComputedStyle(spacer);
        const subStyle = window.getComputedStyle(subtitle);
        return {
          slideHeight: slideRect.height,
          subtitleYRatio: (subRect.top - slideRect.top) / slideRect.height,
          subtitleColor: subStyle.color,
          spacerAriaHidden: spacer.getAttribute("aria-hidden"),
          spacerInert: spacer.hasAttribute("inert"),
          spacerHasId: spacer.hasAttribute("id"),
          spacerHasElId: spacer.hasAttribute("data-oa-el-id"),
          spacerHasTabindex: spacer.hasAttribute("tabindex"),
          spacerVisibility: spacerStyle.visibility,
          spacerPointerEvents: spacerStyle.pointerEvents,
          spacerUserSelect: spacerStyle.userSelect,
          spacerInlineMargin: spacer.style.margin,
          spacerInlineHeight: spacer.style.height,
          spacerInlineFontSize: spacer.style.fontSize,
        };
      });

      expect(directMetrics).not.toBeNull();
      // 72px margin-top + 117px line-height + 18px margin-bottom = 207px / 450px = 46% Y (NOT 26%!)
      expect(directMetrics?.subtitleYRatio).toBeCloseTo(baselineYRatio, 3);
      expect(directMetrics?.subtitleYRatio).toBeGreaterThan(0.44);
      expect(directMetrics?.subtitleYRatio).toBeLessThan(0.48);
      expect(directMetrics?.subtitleColor).toBe("rgb(255, 107, 74)");
      expect(directMetrics?.spacerAriaHidden).toBe("true");
      expect(directMetrics?.spacerInert).toBe(true);
      expect(directMetrics?.spacerHasId).toBe(false);
      expect(directMetrics?.spacerHasElId).toBe(false);
      expect(directMetrics?.spacerHasTabindex).toBe(false);
      expect(directMetrics?.spacerVisibility).toBe("hidden");
      expect(directMetrics?.spacerPointerEvents).toBe("none");
      expect(directMetrics?.spacerUserSelect).toBe("none");
      expect(directMetrics?.spacerInlineMargin).toBe("");
      expect(directMetrics?.spacerInlineHeight).toBe("");
      expect(directMetrics?.spacerInlineFontSize).toBe("");
    } finally {
      await deckPage.close();
    }

    // (b) Slide 2: moving heading inside shared <a> with sibling <p class="sibling"> leaves .sibling inside .copy & preserves Reading body "Sibling\nThird"
    await page.locator('[data-slide-select="1"]').click();
    const sharedHeading = canvas.locator('[data-canvas-el-label="Title box"]');
    await expect(sharedHeading).toBeVisible();
    await expect(canvas.locator("[data-canvas-el]")).toHaveCount(3);
    const sharedBox = await sharedHeading.boundingBox();
    expect(sharedBox).not.toBeNull();
    if (!sharedBox) throw new Error("Missing shared heading box");

    const savesBeforeSharedMove = await page.evaluate(
      () =>
        (window as unknown as { __oaSlidesState?: { saves: number } })
          .__oaSlidesState?.saves ?? 0,
    );
    await page.mouse.move(
      sharedBox.x + sharedBox.width / 2,
      sharedBox.y + sharedBox.height / 2,
    );
    await page.mouse.down();
    await page.mouse.move(
      sharedBox.x + sharedBox.width / 2 + 70,
      sharedBox.y + sharedBox.height / 2 + 20,
      { steps: 5 },
    );
    await page.mouse.up();
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (window as unknown as { __oaSlidesState?: { saves: number } })
              .__oaSlidesState?.saves ?? 0,
        ),
      )
      .toBeGreaterThan(savesBeforeSharedMove);

    // Still exactly 3 canvas elements (cloned spacer strictly ignored)
    await expect(canvas.locator("[data-canvas-el]")).toHaveCount(3);

    // Edit moved heading to trigger Reading mode manifest sync
    const savesBeforeEdit = await page.evaluate(
      () =>
        (window as unknown as { __oaSlidesState?: { saves: number } })
          .__oaSlidesState?.saves ?? 0,
    );
    await sharedHeading.dblclick();
    const editable = sharedHeading.locator("[data-canvas-el-text]");
    await expect(editable).toHaveAttribute("contenteditable", "true");
    await editable.evaluate((node) => {
      const range = document.createRange();
      range.selectNodeContents(node);
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
    });
    await page.keyboard.type("Shared Heading Edited");
    await editable.blur();
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (window as unknown as { __oaSlidesState?: { saves: number } })
              .__oaSlidesState?.saves ?? 0,
        ),
      )
      .toBeGreaterThan(savesBeforeEdit);

    const sharedResult = await page.evaluate(() => {
      const state = (
        window as unknown as {
          __oaSlidesState?: {
            html: string;
            manifest: { slides: Array<{ title: string; text: string }> };
          };
        }
      ).__oaSlidesState;
      const doc = new DOMParser().parseFromString(
        state?.html ?? "",
        "text/html",
      );
      const slide = doc.querySelector('section[data-slide-id="shared-anchor"]');
      const copy = slide?.querySelector(".copy");
      const anchor = slide?.querySelector('.copy > a[href="#card"]');
      const sibling = slide?.querySelector(
        '.copy > a[href="#card"] > p.sibling',
      );
      const spacer = slide?.querySelector(
        '.copy > a[href="#card"] > h1[data-oa-flow-spacer]',
      );
      const movedH1 = slide?.querySelector(":scope > h1[data-oa-el-id]");
      return {
        anchorInCopy: Boolean(anchor && copy && anchor.parentElement === copy),
        siblingInAnchor: Boolean(
          sibling && anchor && sibling.parentElement === anchor,
        ),
        spacerBeforeSibling: Boolean(
          spacer && sibling && spacer.nextElementSibling === sibling,
        ),
        movedH1AtSlideRoot: Boolean(movedH1),
        title: state?.manifest.slides[1]?.title ?? "",
        text: state?.manifest.slides[1]?.text ?? "",
      };
    });

    expect(sharedResult.anchorInCopy).toBe(true);
    expect(sharedResult.siblingInAnchor).toBe(true);
    expect(sharedResult.spacerBeforeSibling).toBe(true);
    expect(sharedResult.movedH1AtSlideRoot).toBe(true);
    expect(sharedResult.title).toBe("Shared Heading Edited");
    expect(sharedResult.text).toBe("Sibling\nThird");
  });

  test("sole-child <a><div><h1>Title</h1></div></a> preserves link on move AND span { visibility: visible } inside moved heading renders hidden / 0 opacity inside inert spacer in Chromium", async ({
    page,
    context,
  }) => {
    const v7Html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>Sole-Child Anchor Chain + Spacer Ghosting Guard</title>
<style>
  html, body { margin: 0; padding: 0; }
  section.slide {
    position: relative;
    width: 800px;
    height: 450px;
    overflow: hidden;
    box-sizing: border-box;
  }
  .copy {
    display: flow-root;
    width: 60%;
    height: 100%;
    box-sizing: border-box;
  }
  .copy h1 {
    font-size: 40px;
    line-height: 56px;
    margin: 40px 0 16px 0;
  }
  span {
    visibility: visible;
  }
</style>
</head>
<body>
<div class="deck">
  <section class="slide" data-slide-id="sole-chain-and-ghost" style="width:800px;height:450px;background:#0b0d12;color:#f6f3ec">
    <div class="copy">
      <a href="#card"><div><h1>Linked <span>Badge</span> Title</h1></div></a>
      <p>Following Copy</p>
    </div>
  </section>
</div>
</body>
</html>`;
    const v7Manifest = {
      schemaVersion: 1,
      assets: [],
      slides: [
        {
          id: "sole-chain-and-ghost",
          title: "Linked Badge Title",
          text: "Following Copy",
          alt: [],
        },
      ],
    };

    await page.setViewportSize({ width: 1280, height: 800 });
    await wireSlidesMock(page, {
      manualEdit: true,
      theme: "dark",
      html: v7Html,
      manifest: v7Manifest,
    });
    await page.goto(`/a/${DECK_ID}`);

    const canvas = page.locator("[data-slides-visual-canvas]");
    await expect(canvas).toBeVisible();
    await expect(canvas.locator("[data-canvas-el]")).toHaveCount(2);

    const heading = canvas.locator('[data-canvas-el-label="Title box"]');
    await expect(heading).toBeVisible();
    const hBox = await heading.boundingBox();
    expect(hBox).not.toBeNull();
    if (!hBox) throw new Error("Missing linked heading box");

    const savesBefore = await page.evaluate(
      () =>
        (window as unknown as { __oaSlidesState?: { saves: number } })
          .__oaSlidesState?.saves ?? 0,
    );
    await page.mouse.move(hBox.x + hBox.width / 2, hBox.y + hBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(
      hBox.x + hBox.width / 2 + 75,
      hBox.y + hBox.height / 2 + 28,
      { steps: 5 },
    );
    await page.mouse.up();
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (window as unknown as { __oaSlidesState?: { saves: number } })
              .__oaSlidesState?.saves ?? 0,
        ),
      )
      .toBeGreaterThan(savesBefore);

    await expect(canvas.locator("[data-canvas-el]")).toHaveCount(2);

    const savedHtml = await page.evaluate(
      () =>
        (window as unknown as { __oaSlidesState?: { html: string } })
          .__oaSlidesState?.html ?? "",
    );

    const deckPage = await context.newPage();
    try {
      await deckPage.setViewportSize({ width: 800, height: 450 });
      await deckPage.setContent(savedHtml, { waitUntil: "load" });

      const metrics = await deckPage.evaluate(() => {
        const slide = document.querySelector<HTMLElement>(
          'section[data-slide-id="sole-chain-and-ghost"]',
        );
        const movedAnchor = slide?.querySelector<HTMLAnchorElement>(
          ':scope > a[href="#card"]',
        );
        const movedH1 = movedAnchor?.querySelector<HTMLElement>(
          ":scope > div > h1[data-oa-el-id]",
        );
        const spacer = slide?.querySelector<HTMLElement>(
          ".copy > a[data-oa-flow-spacer]",
        );
        const spacerSpan = spacer?.querySelector<HTMLElement>("span") ?? null;
        if (!slide || !movedAnchor || !movedH1 || !spacer || !spacerSpan) {
          return null;
        }
        const spacerCs = window.getComputedStyle(spacer);
        const spanCs = window.getComputedStyle(spacerSpan);
        return {
          anchorHref: movedAnchor.getAttribute("href"),
          anchorPosition: movedAnchor.style.position,
          movedH1Text: movedH1.textContent?.trim() ?? "",
          spacerHasHref: spacer.hasAttribute("href"),
          spacerOpacity: spacerCs.opacity,
          spacerVisibility: spacerCs.visibility,
          spacerPointerEvents: spacerCs.pointerEvents,
          spacerUserSelect: spacerCs.userSelect,
          spacerSpanVisibility: spanCs.visibility,
          spacerSpanInlineVisibility: spacerSpan.style.visibility,
          spacerSpanVisibilityPriority:
            spacerSpan.style.getPropertyPriority("visibility"),
        };
      });

      expect(metrics).not.toBeNull();
      expect(metrics?.anchorHref).toBe("#card");
      expect(metrics?.anchorPosition).toBe("absolute");
      expect(metrics?.movedH1Text).toBe("Linked Badge Title");
      expect(metrics?.spacerHasHref).toBe(false);
      expect(metrics?.spacerOpacity).toBe("0");
      expect(metrics?.spacerVisibility).toBe("hidden");
      expect(metrics?.spacerPointerEvents).toBe("none");
      expect(metrics?.spacerUserSelect).toBe("none");
      expect(metrics?.spacerSpanVisibility).toBe("hidden");
      expect(metrics?.spacerSpanInlineVisibility).toBe("hidden");
      expect(metrics?.spacerSpanVisibilityPriority).toBe("important");
    } finally {
      await deckPage.close();
    }
  });
});

// #4232 Slice 3: Suggesting mode + Comments & Suggestions rail parity.
const SHOTS_DIR = process.env.OA_SHOTS_DIR;

function slideSuggestionThread() {
  return {
    id: "thr-sug-1",
    anchor: {
      kind: "note",
      suggestionId: "ss-0a1b2c3d",
      slideId: "cover",
      elementId: "cover-el-1",
      slideEdit: {
        op: "text",
        label: "Title box",
        before: "The Invisible Architecture of Color.",
        after: "Architecture of Color, Made Visible.",
      },
    },
    version: 2,
    status: "open",
    resolvedBy: null,
    resolvedAt: null,
    createdAt: "2026-12-10T01:00:00.000Z",
    comments: [
      {
        id: "cmt-sug-1",
        body: 'Suggested edit on Slide 1 · Title box: replace "The Invisible Architecture of Color." with "Architecture of Color, Made Visible."',
        author: { kind: "user", id: "u-design", name: "Design", me: false },
        createdAt: "2026-12-10T01:00:00.000Z",
        editedAt: null,
        typed: true,
        can: { edit: false, delete: false },
      },
    ],
  };
}

async function noOverflow(page: Page) {
  const overflow = await page.evaluate(
    () =>
      document.documentElement.scrollWidth -
      document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);
}

async function openSlidesRail(page: Page) {
  const btn = page.getByRole("button", { name: /^Comments/ }).first();
  await btn.click();
}

test.describe("Slides Suggesting mode E2E (#4232 slice 3)", () => {
  for (const theme of ["light", "dark"] as const) {
    test(`1280px (${theme}): owner sees the slide suggestion card, Accept saves it, and 0px overflow`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: 1280, height: 800 });
      await wireSlidesMock(page, {
        manualEdit: true,
        theme,
        threads: [slideSuggestionThread()],
      });
      await page.goto(`/a/${DECK_ID}`);
      await expect(page.locator("[data-slides-visual-canvas]")).toBeVisible();

      await page.getByRole("button", { name: "Slide mode: Editing" }).click();
      await page.locator("[data-mode-pick='suggesting']").click();
      await expect(
        page.locator("[data-slides-visual-canvas][data-slides-suggesting]"),
      ).toBeVisible();
      // Pending suggestions read inline in Suggesting mode (Docs parity).
      await expect(page.locator("[data-slides-visual-canvas]")).toContainText(
        "Architecture of Color, Made Visible.",
      );

      await openSlidesRail(page);
      const card = page.locator("[data-slide-suggestion='text']");
      await expect(card).toBeVisible();
      await expect(card).toContainText("Slide 1 · Title box:");
      await expect(card.locator(".oa-sug-del")).toHaveText(
        "The Invisible Architecture of Color.",
      );
      await expect(card.locator(".oa-sug-ins")).toHaveText(
        "Architecture of Color, Made Visible.",
      );
      await page
        .locator('[data-canvas-el-label="Title box"]')
        .click({ position: { x: 8, y: 8 } });
      await noOverflow(page);
      if (SHOTS_DIR) {
        await page.screenshot({
          path: `${SHOTS_DIR}/s3-owner-1280-${theme}.png`,
        });
      }

      await card.getByRole("button", { name: "Accept" }).click();
      await expect
        .poll(() =>
          page.evaluate(
            () =>
              (
                window as unknown as {
                  __oaSlidesState?: { html: string };
                }
              ).__oaSlidesState?.html ?? "",
          ),
        )
        .toContain("Architecture of Color, Made Visible.");
    });

    test(`390px (${theme}): commenter suggests from the green canvas, Color and Delete only, and 0px overflow`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: 390, height: 844 });
      await wireSlidesMock(page, {
        manualEdit: true,
        theme,
        access: "commenter",
        threads: [slideSuggestionThread()],
      });
      await page.goto(`/a/${DECK_ID}`);
      await expect(
        page.getByRole("button", { name: "Slide mode: Suggesting" }),
      ).toBeVisible();
      const canvas = page.locator(
        "[data-slides-visual-canvas][data-slides-suggesting]",
      );
      await expect(canvas).toBeVisible();
      await expect(page.locator("[data-slides-cycle-color]")).toBeVisible();
      await expect(page.locator("[data-slides-delete-el]")).toBeVisible();
      await expect(page.locator("[data-slides-add-text]")).toHaveCount(0);
      await expect(page.locator("[data-slides-notes-toggle]")).toHaveCount(0);

      const subtitle = page.locator('[data-canvas-el-label="Subtitle"]');
      await subtitle.click({ position: { x: 6, y: 6 } });
      await expect(subtitle).toHaveAttribute("data-selected", "true");
      const border = await subtitle.evaluate(
        (el) => getComputedStyle(el).borderTopColor,
      );
      const expectedSuccess = await subtitle.evaluate((el) => {
        const probe = document.createElement("span");
        probe.style.color =
          getComputedStyle(el).getPropertyValue("--oa-success");
        document.body.appendChild(probe);
        const rgb = getComputedStyle(probe).color;
        probe.remove();
        return rgb;
      });
      expect(border).toBe(expectedSuccess);
      await noOverflow(page);
      if (SHOTS_DIR) {
        await page.screenshot({
          path: `${SHOTS_DIR}/s3-commenter-390-${theme}.png`,
        });
      }

      await page.locator("[data-slides-cycle-color]").click();
      await openSlidesRail(page);
      const own = page.locator("[data-slide-suggestion='color']");
      await expect(own).toBeVisible();
      await expect(own).toContainText("Change color");
      await expect(own.locator("[data-withdraw]")).toBeVisible();
      await expect(own.locator("[data-accept]")).toHaveCount(0);
      await noOverflow(page);
      if (SHOTS_DIR) {
        await page.screenshot({
          path: `${SHOTS_DIR}/s3-commenter-390-rail-${theme}.png`,
        });
      }
    });
  }
});
