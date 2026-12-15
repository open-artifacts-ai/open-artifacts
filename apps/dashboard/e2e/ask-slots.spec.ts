// #2536: cross-page ask slots rendered over the sandboxed artifact iframe:
// - OA draws the card over `[data-oa-ask]` (never inside the iframe) with home
//   page title, "See it in context" link, placer note, and decided state
// - unreadable/unknown slots omitted by the server collapse to 0px (no placeholder)
// #4373: sticky/fixed bars inside the iframe clip overlaid ask cards
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { type AddressInfo, connect as netConnect } from "node:net";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { type CommentThread, PROTOCOL_VERSION, R } from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import { expect, type Page, test } from "@playwright/test";

const ID = "Cd5fGhJkLm6nPqRs";
const HOME_ID = "HomePage00000001";
const DIST = join(process.cwd(), "../../packages/runtime/dist");

test.use({
  launchOptions: { args: ["--disable-features=LocalNetworkAccessChecks"] },
});

async function openPlacedAsk(page: Page, query = "") {
  const manifest = JSON.parse(
    readFileSync(join(DIST, "runtime.manifest.json"), "utf8"),
  );
  const schemas = manifest["src/schemas.ts"].file as string;
  const html = `<!doctype html><meta name="oa-format" content="html"><body style="margin:0;padding:24px;min-height:200vh;font:16px system-ui">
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

  await page.goto(`/a/${ID}?mock=agents${query}`);
}

for (const [width, flat] of [
  [390, true],
  [390, false],
  [959, false],
  [1280, true],
  [1280, false],
] as const) {
  test(`side panel stays clickable over embedded asks (${width}px, ${flat ? "flat" : "classic"})`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 844 });
    // Classic phones show Comments in a separate dialog. Exercise their Details tab.
    const details = !flat && width === 390;
    await openPlacedAsk(
      page,
      `&panel=open&tab=${details ? "details" : "comments"}&flags=viewer.top_nav_v2=${flat}`,
    );
    const panel = page.getByRole("complementary", { name: "Side panel" });
    await expect(
      panel
        .getByRole("tablist")
        .first()
        .getByRole("tab", {
          name: details ? "Details" : /^Comments/,
          selected: true,
        }),
    ).toBeVisible();
    const link = page.locator(
      '[data-ask-slot="lead-pick"] [data-ask-slot-context]',
    );
    await expect(link).toBeInViewport();
    // Hit-test a real link, which would take the click if the card painted on top.
    if (width < 960) {
      const sheet = flat && width === 390;
      const hitAtLink = () =>
        link.evaluate((el) => {
          const { x, y, width, height } = el.getBoundingClientRect();
          const top = document.elementFromPoint(x + width / 2, y + height / 2);
          return {
            panel: !!top?.closest('aside[aria-label="Side panel"]'),
            backdrop: !!top?.closest("[data-sheet-backdrop]"),
          };
        });
      if (sheet) {
        // Half-height phone Comments sheet shields the page behind its backdrop,
        // and expanding it covers the embedded ask directly with the sheet.
        expect((await hitAtLink()).backdrop).toBe(true);
        await panel.locator("[data-sheet-handle]").click();
        await expect(panel).toHaveAttribute("data-sheet-height", "full");
        await expect.poll(async () => (await hitAtLink()).panel).toBe(true);
      } else {
        expect((await hitAtLink()).panel).toBe(true);
      }
    } else {
      await link.click({ trial: true });
    }
    await panel.getByRole("button", { name: "Close panel" }).click();
    await expect(panel).toBeHidden();
    await link.click({ trial: true });
  });
}

test("cross-page ask slot renders over frame, decided state shows, and unknown slot collapses", async ({
  page,
}) => {
  await openPlacedAsk(page);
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

test("wheel over a placed card scrolls its iframe and tracks every reported position", async ({
  page,
}) => {
  await openPlacedAsk(page);
  const card = page.locator('[data-ask-slot="lead-pick"]');
  const slot = page
    .frameLocator("iframe.oa-vframe")
    .locator('[data-oa-ask="lead-pick"]');
  await expect(card).toBeVisible();
  await expect(slot).toHaveAttribute("data-oa-ask-sized", /^[1-9]\d*$/);
  const reports = await card.evaluateHandle((el) => {
    const samples: Array<{ y: number; offset: number }> = [];
    // The viewer bridge is already mounted. Sample the committed DOM in the
    // same message dispatch to catch an extra layout or React frame of lag.
    const overlay = el.closest("[data-ask-slots]");
    if (!overlay) throw new Error("Missing ask overlay");
    window.addEventListener("message", (e) => {
      if (
        e.source !==
          document.querySelector<HTMLIFrameElement>("iframe.oa-vframe")
            ?.contentWindow ||
        e.data?.type !== "ask.slots"
      )
        return;
      const marker = e.data.slots.find(
        (s: { key: string }) => s.key === "lead-pick",
      );
      if (marker) {
        const y = marker.rect.y;
        samples.push({
          y,
          offset:
            el.getBoundingClientRect().top -
            overlay.getBoundingClientRect().top -
            y,
        });
      }
    });
    return samples;
  });

  for (const delta of [32, 24, -16]) {
    const before = await slot.evaluate(() => window.scrollY);
    await card.hover();
    await page.mouse.wheel(0, delta);
    await expect
      .poll(() => slot.evaluate(() => window.scrollY))
      .toBe(before + delta);
    const y = await slot.evaluate((el) => el.getBoundingClientRect().y);
    await expect
      .poll(() => reports.evaluate((samples) => samples.at(-1)?.y))
      .toBe(y);
  }
  const offsets = await reports.evaluate((samples) =>
    samples.map((s) => Math.abs(s.offset)),
  );
  expect(Math.max(...offsets)).toBeLessThanOrEqual(1);
});

for (const width of [1100, 390]) {
  for (const scheme of ["light", "dark"] as const) {
    test(`live reference and list answer at home and clear on revoked access (${width}, ${scheme})`, async ({
      page,
    }, info) => {
      await page.setViewportSize({ width, height: 850 });
      await page.emulateMedia({ colorScheme: scheme });
      const manifest = JSON.parse(
        readFileSync(join(DIST, "runtime.manifest.json"), "utf8"),
      );
      const schemas = manifest["src/schemas.ts"].file as string;
      const html = `<!doctype html><meta name="oa-format" content="html"><body style="margin:0;padding:24px;font:16px system-ui">
    <style>:root{color-scheme:light dark}body{background:Canvas;color:CanvasText}</style><h1>Platform status</h1>
    <p>Sign-up page: built and checked. Blocked on <a href="#oa-ask-release">an ask</a></p>
    <div data-oa-ask-list="team"></div>
    <script>window.__nonce=new URLSearchParams(location.hash.slice(1)).get("oa")</script>
    <script src="/_oa/runtime.js"></script>
    <script>import("/_oa/${schemas}").then(()=>queueMicrotask(()=>parent.postMessage({oa:1,type:"hello",protocol:${PROTOCOL_VERSION},kind:"html",nonce:window.__nonce},"*")))</script>
  </body>`;

      await page
        .context()
        .route("https://content.example.com/**", async (r) => {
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

      const me = structuredClone(fixtures.me);
      me.flags["asks.phase2"] = true;
      await page.addInitScript(
        ({ me, id, home }) => {
          let answered = false;
          const real = window.fetch.bind(window);
          window.fetch = async (input, init) => {
            const req = new Request(input, init);
            const url = new URL(req.url);
            if (url.pathname === "/api/v1/me") return Response.json(me);
            if (
              url.pathname ===
                `/api/v1/artifacts/${home}/comments/thread/comments/home-answer/answer` &&
              req.method === "POST"
            ) {
              answered = true;
              return Response.json({
                id: "home-answer",
                body: "Release the sign-up page?",
                author: { kind: "agent", name: "OA Platform", me: false },
                createdAt: "2026-12-01T10:00:00Z",
                editedAt: null,
                typed: false,
                can: { edit: false, delete: false },
              });
            }
            if (url.pathname === `/api/v1/artifacts/${id}/ask-slots`) {
              const reply = (items: unknown[]) =>
                Response.json(
                  url.searchParams.get("view") === "list"
                    ? { items, nextOffset: null }
                    : items,
                );
              if (sessionStorage.getItem("revoked")) return reply([]);
              const user = { kind: "user", id: "me", me: true, name: "Leo" };
              return reply([
                {
                  key: "release",
                  home: { artifactId: home, title: "Opening runbook" },
                  threadId: "thread",
                  commentId: "home-answer",
                  author: { kind: "agent", name: "OA Platform", me: false },
                  ask: {
                    question: "Release the sign-up page?",
                    options: [
                      { id: "yes", label: "Ready to build" },
                      { id: "no", label: "Wait" },
                    ],
                    to: [user],
                    closed: answered,
                    ...(answered && {
                      answer: {
                        optionId: "yes",
                        by: user,
                        at: "2026-12-01T10:00:00Z",
                        typed: true,
                        yes: true,
                      },
                    }),
                  },
                },
              ]);
            }
            return real(input, init);
          };
        },
        { me, id: ID, home: HOME_ID },
      );
      await page.goto(`/a/${ID}?mock=agents`);
      const chip = page.getByRole("button", { name: "◷ Ask · waiting on Leo" });
      const list = page.getByRole("region", { name: "Live asks" });
      await expect(chip).toBeVisible();
      await expect(list).toContainText("Release the sign-up page?");
      const shot = info.outputPath("live-chips-and-list.png");
      await page.screenshot({ path: shot });
      await info.attach("live-chips-and-list", {
        path: shot,
        contentType: "image/png",
      });
      await chip.click();
      const details = page.getByRole("dialog", { name: "Ask details" });
      await expect(details).toBeVisible();
      const close = details.getByRole("button", { name: "Close" });
      await expect(close).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(chip).toBeFocused();
      await chip.click();
      await page
        .locator('[data-slot="dialog-overlay"]')
        .click({ position: { x: 4, y: 4 } });
      await expect(details).toHaveCount(0);
      await expect(chip).toBeFocused();
      await chip.click();
      await details.getByRole("button", { name: "Ready to build" }).click();
      await expect(details).toContainText("Decided: Ready to build");
      await close.click();
      const answeredChip = page.getByTitle("✓ Decided: Ready to build");
      await expect(answeredChip).toBeFocused();
      await expect(list).toContainText("Decided: Ready to build");
      await answeredChip.click();
      await page.evaluate(() => sessionStorage.setItem("revoked", "1"));
      await expect(
        page.getByRole("button", { name: "An ask you can't open" }),
      ).toBeDisabled({ timeout: 12000 });
      await expect(details).toHaveCount(0);
      await expect(list).toContainText("Nothing is waiting on you.");
      await expect(
        page.frameLocator("iframe.oa-vframe").locator("body"),
      ).not.toContainText("Ready to build");
    });
  }
}

// Resolve `localhost` to the literal loopback IP (`::1` or `127.0.0.1`) that
// Vite actually bound, bypassing glibc `AI_ADDRCONFIG`. In Linux containers
// without a global IPv6 address, `server.listen(port, "localhost")` binds
// `[::1]:port` while Node's `fetch`/`net.connect` calls `getaddrinfo` with
// `AI_ADDRCONFIG`, stripping `::1` and hitting `ECONNREFUSED 127.0.0.1` (#3515).
async function resolveViteTarget(vite: URL): Promise<{
  host: string;
  hostHeader: string;
  port: number;
  origin: string;
}> {
  const port = Number(vite.port) || (vite.protocol === "https:" ? 443 : 80);
  if (vite.hostname !== "localhost") {
    return {
      host: vite.hostname.replace(/^\[|\]$/g, ""),
      hostHeader: vite.host,
      port,
      origin: vite.origin,
    };
  }
  const sockets: ReturnType<typeof netConnect>[] = [];
  const probe = (host: string) =>
    new Promise<string>((resolve, reject) => {
      const sock = netConnect({ host, port });
      sockets.push(sock);
      sock.once("connect", () => {
        sock.destroy();
        resolve(host);
      });
      sock.once("error", (err) => {
        sock.destroy();
        reject(err);
      });
    });
  try {
    const host = await Promise.any([probe("::1"), probe("127.0.0.1")]);
    const hostHeader = `${host.includes(":") ? `[${host}]` : host}:${port}`;
    return {
      host,
      hostHeader,
      port,
      origin: `${vite.protocol}//${hostHeader}`,
    };
  } finally {
    for (const sock of sockets) {
      if (!sock.destroyed) sock.destroy();
    }
  }
}

// #3504: GET /ask-slots sends `Cache-Control: private, max-age=5` (#2536), and
// another Worker isolate may hold a separately primed 5 s server cache.
// Normal reads preserve server caching; answering/resolving, editing, and
// withdrawing the actual slotted asks must immediately refresh [data-oa-ask]
// cards within 5 s, bypassing both Chromium's HTTP cache and the primed isolate
// cache, with zero polling or sleeps.
test("ask slots refresh immediately within 5s across browser and isolate caches on answer, resolve, edit, and withdraw (#3504)", async ({
  page,
  baseURL,
}) => {
  const vite = await resolveViteTarget(
    new URL(baseURL ?? "http://localhost:5199"),
  );
  const meAuthor = {
    kind: "user" as const,
    id: fixtures.me.user.id,
    name: fixtures.me.user.name ?? fixtures.me.user.email,
    me: true,
  };
  const agentAuthor = {
    kind: "agent" as const,
    name: "OA Platform",
    me: false,
  };

  // Single source of truth for the page's threads & slotted asks. Every
  // GET /ask-slots response is derived directly from this state.
  const threads: CommentThread[] = [
    {
      id: "t-launch-day",
      anchor: { kind: "note" },
      version: 1,
      status: "open",
      resolvedBy: null,
      resolvedAt: null,
      createdAt: "2026-11-29T10:00:00Z",
      comments: [
        {
          id: "c-launch-day",
          body: "Which layout do we ship?",
          author: agentAuthor,
          createdAt: "2026-11-29T10:00:00Z",
          editedAt: null,
          typed: false,
          can: { edit: false, delete: false },
          ask: {
            question: "Which layout do we ship?",
            options: [
              { id: "wide", label: "Wide hero" },
              { id: "compact", label: "Compact hero" },
            ],
            to: [meAuthor],
            closed: false,
          },
        },
      ],
    },
    {
      id: "t-runbook",
      anchor: { kind: "note" },
      version: 1,
      status: "open",
      resolvedBy: null,
      resolvedAt: null,
      createdAt: "2026-11-29T10:01:00Z",
      comments: [
        {
          id: "c-runbook",
          body: "Use the new opening runbook?",
          author: meAuthor,
          createdAt: "2026-11-29T10:01:00Z",
          editedAt: null,
          typed: true,
          can: { edit: true, delete: true },
          ask: {
            question: "Use the new opening runbook?",
            options: [
              { id: "yes", label: "Yes, switch" },
              { id: "no", label: "Keep the old one" },
            ],
            to: [meAuthor],
            closed: false,
          },
        },
      ],
    },
  ];
  const slotBindings = [
    { key: "launch-day", threadId: "t-launch-day", commentId: "c-launch-day" },
    { key: "runbook", threadId: "t-runbook", commentId: "c-runbook" },
  ] as const;

  const deriveAskSlots = () =>
    slotBindings.flatMap(({ key, threadId, commentId }) => {
      const t = threads.find((x) => x.id === threadId);
      const c = t?.comments.find((x) => x.id === commentId);
      if (!t || !c?.ask || c.ask.withdrawn || c.ask.replacedBy) return [];
      return [
        {
          key,
          home: { artifactId: ID, title: "Landing page" },
          threadId: t.id,
          commentId: c.id,
          ask: c.ask,
          author: c.author,
        },
      ];
    });

  // Simulates a separate Worker B isolate with a 5 s per-viewer cache that
  // mutations on Worker A never invalidate: only an explicit Cache-Control
  // bypass recomputes from `threads`.
  let workerBCache: { body: string; expiresAt: number } | null = null;
  const askSlotRequests: { bypass: boolean; body: string }[] = [];
  const waitBypassResolvers: Array<() => void> = [];
  const nextBypassAskSlots = () =>
    new Promise<void>((resolve) => {
      waitBypassResolvers.push(resolve);
    });

  const wsClients = new Set<Duplex>();
  const tunneledSockets = new Set<Duplex>();
  let resolveWsConnected!: () => void;
  const wsConnected = new Promise<void>((resolve) => {
    resolveWsConnected = resolve;
  });
  const sendWs = (sock: Duplex, msg: object) => {
    const payload = Buffer.from(JSON.stringify(msg), "utf8");
    const hdr =
      payload.length < 126
        ? Buffer.from([0x81, payload.length])
        : Buffer.from([0x81, 126, payload.length >> 8, payload.length & 0xff]);
    sock.write(Buffer.concat([hdr, payload]));
  };
  const broadcastComments = () => {
    const open = threads.filter((t) => t.status === "open").length;
    for (const sock of wsClients) {
      if (!sock.destroyed) sendWs(sock, { type: "comments", open });
    }
  };

  const readJson = async (req: IncomingMessage) => {
    const chunks: Buffer[] = [];
    for await (const ch of req) chunks.push(Buffer.from(ch));
    return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<
      string,
      unknown
    >;
  };

  const landing = fixtures.artifacts.find((a) => a.id === ID);
  const versions = fixtures.versions[ID] ?? [];

  // Real HTTP server (no MSW, no page.route) so Chromium's real HTTP cache is
  // active for `Cache-Control: private, max-age=5`.
  const proxy = createServer(async (req, res) => {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    const path = reqUrl.pathname;
    const json = (
      body: unknown,
      status = 200,
      extraHeaders: Record<string, string> = {},
    ) => {
      res.writeHead(status, {
        "content-type": "application/json",
        ...extraHeaders,
      });
      res.end(JSON.stringify(body));
    };

    // The pre-phase2 placed card ("Open the thread to answer."): asks.phase2
    // is GA, so this test's /me pins it off.
    if (req.method === "GET" && path === R.me)
      return json({
        ...fixtures.me,
        flags: { ...fixtures.me.flags, "asks.phase2": false },
      });
    if (req.method === "GET" && path === R.artifact(ID)) return json(landing);
    if (req.method === "GET" && path === R.versions(ID)) return json(versions);
    if (req.method === "GET" && path === R.artifactAgents(ID)) return json([]);
    if (req.method === "GET" && path === R.contentUrl(ID)) {
      return json({
        url: `${vite.origin}/mock-askslots.html?id=${ID}`,
        version: 1,
        expiresAt: null,
      });
    }
    if (req.method === "GET" && path === R.comments(ID)) {
      return json({
        threads,
        open: threads.filter((t) => t.status === "open").length,
        truncated: false,
      });
    }
    if (req.method === "GET" && path === R.askSlots(ID)) {
      const cc = String(req.headers["cache-control"] ?? "").toLowerCase();
      const bypass = /\bno-cache\b|\bno-store\b/.test(cc);
      let body: string;
      if (!bypass && workerBCache && workerBCache.expiresAt > Date.now()) {
        body = workerBCache.body;
      } else {
        body = JSON.stringify(deriveAskSlots());
        workerBCache = { body, expiresAt: Date.now() + 5_000 };
      }
      askSlotRequests.push({ bypass, body });
      if (bypass) {
        while (waitBypassResolvers.length > 0) waitBypassResolvers.shift()?.();
      }
      res.writeHead(200, {
        "content-type": "application/json",
        "cache-control": "private, max-age=5",
      });
      res.end(body);
      return;
    }

    // Mutations (Worker A): update `threads` ONLY; do NOT clear `workerBCache`.
    const answerMatch = path.match(
      new RegExp(
        `^/api/v1/artifacts/${ID}/comments/([^/]+)/comments/([^/]+)/answer$`,
      ),
    );
    if (req.method === "POST" && answerMatch) {
      const [, tid, cid] = answerMatch;
      const body = await readJson(req);
      const t = threads.find((x) => x.id === tid);
      const c = t?.comments.find((x) => x.id === cid);
      if (!c?.ask)
        return json({ error: { code: "not_found", message: "no" } }, 404);
      c.ask = {
        ...c.ask,
        answer: {
          by: meAuthor,
          optionId: String(body.optionId ?? ""),
          at: "2026-11-29T10:05:00Z",
          typed: true,
          yes: true,
        },
      };
      return json(c);
    }

    const statusMatch = path.match(
      new RegExp(`^/api/v1/artifacts/${ID}/comments/([^/]+)$`),
    );
    if (req.method === "PATCH" && statusMatch) {
      const [, tid] = statusMatch;
      const body = await readJson(req);
      const t = threads.find((x) => x.id === tid);
      if (!t) return json({ error: { code: "not_found", message: "no" } }, 404);
      const next = body.status === "resolved" ? "resolved" : "open";
      t.status = next;
      t.resolvedBy = next === "resolved" ? meAuthor : null;
      t.resolvedAt = next === "resolved" ? "2026-11-29T10:06:00Z" : null;
      for (const c of t.comments) {
        if (c.ask) c.ask = { ...c.ask, closed: next === "resolved" };
      }
      return json(t);
    }

    const editMatch = path.match(
      new RegExp(`^/api/v1/artifacts/${ID}/comments/([^/]+)/comments/([^/]+)$`),
    );
    if (req.method === "PATCH" && editMatch) {
      const [, tid, cid] = editMatch;
      const body = await readJson(req);
      const t = threads.find((x) => x.id === tid);
      const c = t?.comments.find((x) => x.id === cid);
      if (!c) return json({ error: { code: "not_found", message: "no" } }, 404);
      c.body = String(body.body ?? c.body);
      c.editedAt = "2026-11-29T10:07:00Z";
      return json(c);
    }

    const withdrawMatch = path.match(
      new RegExp(
        `^/api/v1/artifacts/${ID}/comments/([^/]+)/comments/([^/]+)/withdraw$`,
      ),
    );
    if (req.method === "POST" && withdrawMatch) {
      const [, tid, cid] = withdrawMatch;
      const t = threads.find((x) => x.id === tid);
      const c = t?.comments.find((x) => x.id === cid);
      if (!c?.ask)
        return json({ error: { code: "not_found", message: "no" } }, 404);
      if (c.ask.answer || c.ask.closed) {
        return json(
          { error: { code: "already_answered", message: "already answered" } },
          409,
        );
      }
      c.ask = { ...c.ask, withdrawn: { at: "2026-11-29T10:08:00Z" } };
      broadcastComments();
      return json(c);
    }

    if (path.startsWith("/api/")) {
      return json({ error: { code: "not_found", message: "Not found" } }, 404);
    }

    // Proxy Vite assets over the probed literal loopback IP (`vite.origin`)
    // so Node never invokes `AI_ADDRCONFIG` DNS lookup for `localhost` (#3515).
    const upUrl = new URL(req.url ?? "/", vite.origin);
    const upHeaders = new Headers();
    const proxyOrigin = `http://${req.headers.host ?? "127.0.0.1"}`;
    for (const [k, v] of Object.entries(req.headers)) {
      if (
        v === undefined ||
        /^(host|connection|keep-alive|transfer-encoding|accept-encoding)$/i.test(
          k,
        )
      )
        continue;
      const val = Array.isArray(v) ? v.join(", ") : v;
      if (/^(origin|referer)$/i.test(k) && val.startsWith(proxyOrigin)) {
        upHeaders.set(k, vite.origin + val.slice(proxyOrigin.length));
      } else {
        upHeaders.set(k, val);
      }
    }
    let upRes: Response;
    try {
      upRes = await fetch(upUrl, {
        method: req.method,
        headers: upHeaders,
        redirect: "manual",
      });
    } catch {
      try {
        upRes = await fetch(upUrl, {
          method: req.method,
          headers: upHeaders,
          redirect: "manual",
        });
      } catch (err) {
        if (!res.headersSent) {
          const detail =
            err instanceof Error
              ? err.cause
                ? `${err.message}: ${String(err.cause)}`
                : err.message
              : String(err);
          res.writeHead(502, { "content-type": "text/plain" });
          res.end(detail);
        }
        return;
      }
    }
    const outHeaders: Record<string, string> = {};
    upRes.headers.forEach((v, k) => {
      if (
        !/^(transfer-encoding|content-encoding|connection|keep-alive|content-length)$/i.test(
          k,
        )
      )
        outHeaders[k] = v;
    });
    const buf = Buffer.from(await upRes.arrayBuffer());
    outHeaders["content-length"] = String(buf.length);
    res.writeHead(upRes.status, outHeaders);
    res.end(buf);
  });

  proxy.on("upgrade", (req, socket, head) => {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    if (reqUrl.pathname !== R.events(ID)) {
      // Tunnel Vite HMR WebSocket upgrades so `/@vite/client` can reload if
      // another worker triggers lazy dep re-optimization (`504 Outdated Optimize Dep`).
      const up = netConnect({
        host: vite.host,
        port: vite.port,
      });
      tunneledSockets.add(socket);
      tunneledSockets.add(up);
      const cleanup = () => {
        tunneledSockets.delete(socket);
        tunneledSockets.delete(up);
      };
      socket.on("close", () => {
        cleanup();
        up.destroy();
      });
      up.on("close", () => {
        cleanup();
        socket.destroy();
      });
      socket.on("error", () => up.destroy());
      up.on("error", () => socket.destroy());
      up.on("connect", () => {
        const proxyOrigin = `http://${req.headers.host ?? "127.0.0.1"}`;
        const hdrs = Object.entries(req.headers)
          .flatMap(([k, v]) => {
            if (v === undefined) return [];
            const raw = Array.isArray(v) ? v.join(", ") : v;
            const lower = k.toLowerCase();
            const val =
              lower === "host"
                ? vite.hostHeader
                : lower === "origin" && raw.startsWith(proxyOrigin)
                  ? vite.origin + raw.slice(proxyOrigin.length)
                  : raw;
            return [`${k}: ${val}`];
          })
          .join("\r\n");
        up.write(
          `${req.method ?? "GET"} ${req.url ?? "/"} HTTP/1.1\r\n${hdrs}\r\n\r\n`,
        );
        if (head.length > 0) up.write(head);
        up.pipe(socket);
        socket.pipe(up);
      });
      return;
    }
    const key = req.headers["sec-websocket-key"];
    if (typeof key !== "string") {
      socket.destroy();
      return;
    }
    const accept = createHash("sha1")
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64");
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    wsClients.add(socket);
    socket.on("close", () => wsClients.delete(socket));
    sendWs(socket, { type: "hello", version: 1 });
    resolveWsConnected();
  });

  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  const { port } = proxy.address() as AddressInfo;

  try {
    // ?mock=off skips MSW so every API & WebSocket call hits `proxy` natively.
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));
    const navRes = await page.goto(`http://127.0.0.1:${port}/a/${ID}?mock=off`);
    expect(navRes?.status()).toBe(200);
    await wsConnected;
    expect(pageErrors).toEqual([]);

    const launchCard = page.locator('[data-ask-slot="launch-day"]');
    const runbookCard = page.locator('[data-ask-slot="runbook"]');
    await expect(launchCard).toBeVisible();
    await expect(runbookCard).toBeVisible();
    await expect(launchCard).toContainText("Which layout do we ship?");
    await expect(launchCard).toContainText("Open the thread to answer.");
    await expect(runbookCard).toContainText("Use the new opening runbook?");

    // Initial load preserved normal server-cached reads (no Cache-Control bypass).
    expect(askSlotRequests.length).toBeGreaterThanOrEqual(1);
    expect(askSlotRequests.every((r) => !r.bypass)).toBe(true);

    // Open the comments column to interact with the slotted asks within 5 s.
    await page.getByRole("button", { name: /^Comments/ }).click();
    const panel = page.getByRole("complementary", { name: "Comments" });

    // 1. Answer + Resolve slotted ask "launch-day" -> bypasses Chromium HTTP
    // cache AND Worker B's separately primed 5 s cache immediately.
    const launchThread = panel.locator('[data-thread="t-launch-day"]');
    await expect(launchThread).toBeVisible();
    await launchThread.getByRole("button", { name: /Compact hero/ }).click();
    await launchThread.getByRole("button", { name: /^Resolve$/ }).click();
    await expect(launchCard).toContainText("Decided: Compact hero", {
      timeout: 2500,
    });
    expect(askSlotRequests.some((r) => r.bypass)).toBe(true);

    // 2. Edit slotted ask "runbook" -> immediately triggers a cache-bypassing
    // GET /ask-slots refetch after PATCH settles.
    const runbookThread = panel.locator('[data-thread="t-runbook"]');
    await expect(runbookThread).toBeVisible();
    const editRefetch = nextBypassAskSlots();
    await runbookThread
      .getByRole("button", { name: "Comment actions" })
      .click();
    await runbookThread.getByRole("button", { name: /^Edit$/ }).click();
    await runbookThread
      .getByRole("textbox")
      .fill("Revised: start the new runbook on Monday.");
    await runbookThread.getByRole("button", { name: /^Save$/ }).click();
    await editRefetch;
    // #3776: check the settled card, not a frame mid-save. The edit box closes
    // once the PATCH settles. The ask card hides a body that repeats the
    // question (#3752), so the edit is new context that must show below it.
    await expect(runbookThread.getByRole("textbox")).toHaveCount(0);
    await expect(runbookThread.locator("[data-ask-body]")).toContainText(
      "Revised: start the new runbook on Monday.",
    );

    // 3. Withdraw eligible unanswered slotted ask "runbook" via the real
    // POST .../withdraw endpoint -> broadcasts WS `comments`, refreshes with
    // Cache-Control: no-cache across Worker B's primed cache, removes the card,
    // and collapses [data-oa-ask="runbook"] to 0px (event-driven, no polling).
    const withdrawRes = await fetch(
      `http://127.0.0.1:${port}${R.commentWithdraw(ID, "t-runbook", "c-runbook")}`,
      {
        method: "POST",
        headers: { "content-type": "application/json", "x-oa-request": "1" },
        body: "{}",
      },
    );
    expect(withdrawRes.status).toBe(200);
    await expect(runbookCard).toHaveCount(0, { timeout: 2500 });
    const frame = page.frameLocator("iframe.oa-vframe");
    const runbookSlot = frame.locator('[data-oa-ask="runbook"]');
    await expect(runbookSlot).toHaveAttribute("data-oa-ask-sized", "0", {
      timeout: 2500,
    });
    expect(
      await runbookSlot.evaluate((el) => el.getBoundingClientRect().height),
    ).toBe(0);
    // "launch-day" stays decided in its slot.
    await expect(launchCard).toContainText("Decided: Compact hero");

    // 4. Reconnect `hello` catch-up within 5 s: mutate "launch-day" directly
    // on Worker A while disconnected (reopen it; no `comments` frame, primed
    // browser HTTP cache and Worker B 5 s cache both still hold Decided), then
    // close the socket with 4408 (EVENTS_TTL_CLOSE) so the client reconnects
    // immediately and receives a reconnect `hello`.
    const launch = threads.find((t) => t.id === "t-launch-day");
    if (!launch?.comments[0]?.ask) throw new Error("missing launch-day ask");
    launch.status = "open";
    launch.resolvedBy = null;
    launch.resolvedAt = null;
    launch.comments[0].ask = { ...launch.comments[0].ask, closed: false };

    const reconnectRefetch = nextBypassAskSlots();
    // RFC 6455 close frame with status code 4408 (0x1138 = EVENTS_TTL_CLOSE).
    const close4408 = Buffer.from([0x88, 0x02, 0x11, 0x38]);
    for (const sock of [...wsClients]) {
      if (!sock.destroyed) {
        sock.write(close4408);
        sock.end();
      }
    }
    await reconnectRefetch;
    await expect(launchCard).toContainText("Open the thread to answer.", {
      timeout: 2500,
    });
  } finally {
    for (const sock of wsClients) sock.destroy();
    for (const sock of tunneledSockets) sock.destroy();
    proxy.closeAllConnections();
    await new Promise<void>((resolve) => proxy.close(() => resolve()));
  }
});

test("sticky header inside iframe clips the overlaid ask card (#4373)", async ({
  page,
}) => {
  const manifest = JSON.parse(
    readFileSync(join(DIST, "runtime.manifest.json"), "utf8"),
  );
  const schemas = manifest["src/schemas.ts"].file as string;
  const html = `<!doctype html><meta name="oa-format" content="html"><body style="margin:0;min-height:300vh;font:16px system-ui">
    <header style="position:sticky;top:0;height:60px;background:#333;z-index:10">Nav</header>
    <div style="padding:24px">
      <div data-oa-ask="clipped-slot" style="margin:0 0 16px"></div>
      <p style="height:2000px">Long content</p>
    </div>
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
        if (url.includes(`/api/v1/artifacts/${id}/ask-slots`))
          return Response.json([
            {
              key: "clipped-slot",
              home: { artifactId: homeId, title: "Clip test" },
              threadId: "t-clip-1",
              commentId: "c-clip-1",
              author: { kind: "agent", name: "Bot", me: false },
              ask: {
                question: "Approve?",
                options: [
                  { id: "y", label: "Yes" },
                  { id: "n", label: "No" },
                ],
                to: [{ kind: "user", id: "me", name: "Me", me: true }],
                closed: false,
              },
            },
          ]);
        return real(input, init);
      };
    },
    { id: ID, homeId: HOME_ID },
  );

  await page.goto(`/a/${ID}?mock=agents`);
  const card = page.locator('[data-ask-slot="clipped-slot"]');
  await expect(card).toBeVisible();

  const frame = page.frameLocator("iframe.oa-vframe");
  const slot = frame.locator('[data-oa-ask="clipped-slot"]');
  await expect(slot).toHaveAttribute("data-oa-ask-sized", /^[1-9]\d*$/);

  // Scroll the iframe so the ask slot moves behind the sticky header
  await card.hover();
  await page.mouse.wheel(0, 200);
  await expect
    .poll(() => slot.evaluate(() => window.scrollY))
    .toBeGreaterThan(50);

  // The card should now have a clip-path that trims from the top
  await expect
    .poll(() =>
      card.evaluate((el) => {
        const cp = el.style.clipPath;
        if (!cp?.startsWith("inset(")) return null;
        const top = Number.parseFloat(
          cp.match(/inset\(([0-9.]+)px/)?.[1] ?? "0",
        );
        return top > 0 ? top : null;
      }),
    )
    .not.toBeNull();
});
