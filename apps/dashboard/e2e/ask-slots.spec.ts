// #2536: cross-page ask slots rendered over the sandboxed artifact iframe:
// - OA draws the card over `[data-oa-ask]` (never inside the iframe) with home
//   page title, "See it in context" link, placer note, and decided state
// - unreadable/unknown slots omitted by the server collapse to 0px (no placeholder)
import { readFileSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { PROTOCOL_VERSION } from "@oa/shared";
import { expect, test } from "@playwright/test";

const ID = "Cd5fGhJkLm6nPqRs";
const HOME_ID = "HomePage00000001";
const DIST = join(process.cwd(), "../../packages/runtime/dist");

test.use({
  launchOptions: { args: ["--disable-features=LocalNetworkAccessChecks"] },
});

test("cross-page ask slot renders over frame, decided state shows, and unknown slot collapses", async ({
  page,
}) => {
  const manifest = JSON.parse(
    readFileSync(join(DIST, "runtime.manifest.json"), "utf8"),
  );
  const schemas = manifest["src/schemas.ts"].file as string;
  const html = `<!doctype html><meta name="oa-format" content="html"><body style="margin:0;padding:24px;font:16px system-ui">
    <h1>Release tracker</h1>
    <div data-oa-ask="lead-pick" style="margin:16px 0"></div>
    <div data-oa-ask="hidden-pick" style="margin:16px 0"></div>
    <script>window.__nonce=new URLSearchParams(location.hash.slice(1)).get("oa")</script>
    <script src="/_oa/runtime.js"></script>
    <script>import("/_oa/${schemas}").then(()=>queueMicrotask(()=>parent.postMessage({oa:1,type:"hello",protocol:${PROTOCOL_VERSION},kind:"html",nonce:window.__nonce},"*")))</script>
  </body>`;

  await page.context().route("https://content.example.com/**", async (r) => {
    const u = new URL(r.request().url());
    if (u.pathname.startsWith("/_oa/")) {
      const name = u.pathname.endsWith("/runtime.js")
        ? manifest["src/index.ts"].file
        : u.pathname.split("/").pop();
      return r.fulfill({
        contentType: "text/javascript",
        body: readFileSync(join(DIST, name ?? ""), "utf8"),
      });
    }
    return r.fulfill({ contentType: "text/html", body: html });
  });

  await page.addInitScript(
    ({ id, homeId }) => {
      const real = window.fetch.bind(window);
      window.fetch = async (input, init) => {
        const url = new Request(input, init).url;
        if (url.includes(`/api/v1/artifacts/${id}/ask-slots`)) {
          return new Response(
            JSON.stringify([
              {
                key: "lead-pick",
                home: { artifactId: homeId, title: "Launch plan" },
                threadId: "t-lead-1",
                commentId: "c-lead-1",
                note: "Decide before Friday",
                placer: { name: "OA Manager L" },
                author: { kind: "agent", name: "OA Platform", me: false },
                ask: {
                  question: "Roll out to staging today?",
                  options: [
                    { id: "yes", label: "Yes, roll out" },
                    { id: "wait", label: "Hold until Monday" },
                  ],
                  to: [{ kind: "user", id: "me", name: "Me", me: true }],
                  closed: true,
                  answer: {
                    by: { kind: "user", id: "me", name: "Me", me: true },
                    optionId: "yes",
                    at: "2026-11-29T10:00:00Z",
                    typed: true,
                    yes: true,
                  },
                },
              },
            ]),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return real(input, init);
      };
    },
    { id: ID, homeId: HOME_ID },
  );

  await page.goto(`/a/${ID}?mock=agents`);

  // OA draws the overlay card in parent DOM (not inside the sandboxed iframe)
  const card = page.locator('[data-ask-slot="lead-pick"]');
  await expect(card).toBeVisible();
  await expect(card).toContainText("OA Platform asks you");
  await expect(card).toContainText("Launch plan");
  await expect(card).toContainText("Roll out to staging today?");
  await expect(card).toContainText("Decided: Yes, roll out");
  await expect(card).toContainText(
    "Note from OA Manager L, who put this here: Decide before Friday",
  );
  const ctxLink = card.locator("[data-ask-slot-context]");
  await expect(ctxLink).toHaveAttribute(
    "href",
    `/a/${HOME_ID}?thread=t-lead-1`,
  );

  // Unreadable/unknown slot has no card and collapses to 0px height inside the iframe
  await expect(page.locator('[data-ask-slot="hidden-pick"]')).toHaveCount(0);
  const frame = page.frameLocator("iframe.oa-vframe");
  await expect
    .poll(() =>
      frame
        .locator('[data-oa-ask="hidden-pick"]')
        .evaluate((el) => el.getBoundingClientRect().height),
    )
    .toBe(0);
});

// #3504: GET /ask-slots sends `Cache-Control: private, max-age=5` (#2536).
// When the viewer answers/resolves, edits, or withdraws within 5 seconds, the
// browser MUST NOT serve the stale cached GET /ask-slots from Chromium's HTTP
// cache: the [data-oa-ask] slot card must refresh immediately with zero wait.
test("ask slot refreshes immediately within 5s despite Cache-Control: private, max-age=5 (#3504)", async ({
  page,
  baseURL,
}) => {
  const vite = new URL(baseURL ?? "http://localhost:5199");

  let slotPhase: "open" | "decided" | "edited" | "withdrawn" = "open";
  let networkHits = 0;

  // Serve GET /ask-slots from a real HTTP server (not page.route, which
  // disables Chromium's HTTP cache and skips caching fulfilled responses) so
  // Chromium genuinely caches `Cache-Control: private, max-age=5`.
  const proxy = createServer((req, res) => {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    if (
      req.method === "GET" &&
      reqUrl.pathname === `/api/v1/artifacts/${ID}/ask-slots`
    ) {
      networkHits += 1;
      const base = {
        key: "launch-day",
        home: { artifactId: ID, title: "Landing page" },
        threadId: "t-hero-1",
        commentId: "c-hero-1",
        author: { kind: "agent", name: "OA Platform", me: false },
      };
      const body =
        slotPhase === "withdrawn"
          ? []
          : [
              {
                ...base,
                ask: {
                  question:
                    slotPhase === "edited"
                      ? "Which hero layout ships today?"
                      : "Which layout do we ship?",
                  options: [
                    { id: "wide", label: "Wide hero" },
                    { id: "compact", label: "Compact hero" },
                  ],
                  to: [{ kind: "user", id: "me", name: "Me", me: true }],
                  closed: slotPhase === "decided",
                  ...(slotPhase === "decided"
                    ? {
                        answer: {
                          by: { kind: "user", id: "me", name: "Me", me: true },
                          optionId: "compact",
                          at: "2026-11-29T10:00:00Z",
                          typed: true,
                          yes: true,
                        },
                      }
                    : {}),
                },
              },
            ];
      res.writeHead(200, {
        "content-type": "application/json",
        "cache-control": "private, max-age=5",
      });
      res.end(JSON.stringify(body));
      return;
    }

    const upstream = httpRequest(
      {
        hostname: vite.hostname,
        port: vite.port,
        path: req.url,
        method: req.method,
        headers: { ...req.headers, host: vite.host },
      },
      (upRes) => {
        res.writeHead(upRes.statusCode ?? 502, upRes.headers);
        upRes.pipe(res);
      },
    );
    upstream.on("error", () => {
      if (!res.headersSent) res.writeHead(502);
      res.end();
    });
    req.pipe(upstream);
  });

  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  const { port } = proxy.address() as AddressInfo;

  try {
    // Point only the iframe's /content-url at Vite's cross-origin mock-askslots
    // page (zero page.route calls, keeping Chromium's HTTP cache enabled).
    await page.addInitScript(
      ({ id, frameUrl }) => {
        const real = window.fetch.bind(window);
        window.fetch = async (input, init) => {
          const url =
            typeof input === "string"
              ? input
              : input instanceof URL
                ? input.href
                : input.url;
          if (url.includes(`/api/v1/artifacts/${id}/content-url`)) {
            return new Response(
              JSON.stringify({ url: frameUrl, version: 1, expiresAt: null }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          return real(input, init);
        };
      },
      {
        id: ID,
        frameUrl: `${vite.origin}/mock-askslots.html?id=${ID}`,
      },
    );

    // ?mock=asks seeds real comment threads in MSW and leaves GET /ask-slots
    // unhandled so it flows through Chromium's real HTTP cache to `proxy`.
    await page.goto(`http://127.0.0.1:${port}/a/${ID}?mock=asks`);

    const card = page.locator('[data-ask-slot="launch-day"]');
    await expect(card).toBeVisible();
    await expect(card).toContainText("Which layout do we ship?");
    await expect(card).toContainText("Open the thread to answer.");
    expect(networkHits).toBe(1);

    // Open the comments panel to answer and resolve within the 5s max-age window.
    await page.getByRole("button", { name: /^Comments/ }).click();
    const panel = page.getByRole("complementary", { name: "Comments" });
    const askThread = panel
      .locator("[data-thread]")
      .filter({ hasText: "Which layout do we ship?" });
    await expect(askThread).toBeVisible();

    // 1. Answer + Resolve -> card must immediately show "✓ Decided: Compact hero".
    await askThread.getByRole("button", { name: /Compact hero/ }).click();
    slotPhase = "decided";
    await askThread.getByRole("button", { name: /^Resolve$/ }).click();
    await expect(card).toContainText("Decided: Compact hero", {
      timeout: 2500,
    });
    const hitsAfterResolve = networkHits;
    expect(hitsAfterResolve).toBeGreaterThan(1);

    // 2. Edit a comment -> invalidated refetch must bypass HTTP cache immediately.
    const editableThreadId = await panel
      .locator("[data-thread]")
      .filter({ hasText: "Ship the banner?" })
      .getAttribute("data-thread");
    expect(editableThreadId).toBeTruthy();
    const editableThread = panel.locator(`[data-thread="${editableThreadId}"]`);
    await expect(editableThread).toBeVisible();
    slotPhase = "edited";
    await editableThread
      .getByRole("button", { name: "Comment actions" })
      .click();
    await editableThread.getByRole("button", { name: /^Edit$/ }).click();
    await editableThread.getByRole("textbox").fill("Ship the banner today?");
    await editableThread.getByRole("button", { name: /^Save$/ }).click();
    await expect(card).toContainText("Which hero layout ships today?", {
      timeout: 2500,
    });
    expect(networkHits).toBeGreaterThan(hitsAfterResolve);

    // 3. Withdraw (delete / withdrawn slot list) -> card vanishes & slot collapses to 0px.
    const hitsBeforeWithdraw = networkHits;
    slotPhase = "withdrawn";
    await editableThread
      .getByRole("button", { name: "Comment actions" })
      .click();
    await editableThread.getByRole("button", { name: /^Delete$/ }).click();
    const confirm = page.getByRole("alertdialog");
    if (await confirm.isVisible().catch(() => false)) {
      await confirm.getByRole("button", { name: /^Delete/ }).click();
    }
    await expect(card).toHaveCount(0, { timeout: 2500 });
    expect(networkHits).toBeGreaterThan(hitsBeforeWithdraw);
    const frame = page.frameLocator("iframe.oa-vframe");
    await expect
      .poll(() =>
        frame
          .locator('[data-oa-ask="launch-day"]')
          .evaluate((el) => el.getBoundingClientRect().height),
      )
      .toBe(0);
  } finally {
    proxy.closeAllConnections();
    await new Promise<void>((resolve) => proxy.close(() => resolve()));
  }
});
