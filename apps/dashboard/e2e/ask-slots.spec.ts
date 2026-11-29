// #2536: cross-page ask slots rendered over the sandboxed artifact iframe:
// - OA draws the card over `[data-oa-ask]` (never inside the iframe) with home
//   page title, "See it in context" link, placer note, and decided state
// - unreadable/unknown slots omitted by the server collapse to 0px (no placeholder)
import { readFileSync } from "node:fs";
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
