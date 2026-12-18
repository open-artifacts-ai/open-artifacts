// #4263 Slice 1: a published html page that loads /_oa/react-v1/boot.js and
// carries a <script type="text/oa-jsx"> renders under the real content host's
// CSP (sandbox, no other source restrictions) and reaches data-oa-ready=1.
// artifacts.react_runtime is on for this install (fixtures.ts); flag off (every
// /_oa/react-v1/ path 404s) is the server tests' (react-runtime.4263.test.ts),
// since one wrangler dev serves the whole run. Waits on the attribute, no sleeps.
import {
  artifactFrame,
  CONTENT_HOST,
  expect,
  publishViaApi,
  test,
  uniq,
} from "./fixtures";

const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"></head><body>
<div id="root"></div>
<script type="text/oa-jsx">
import { useState } from "react";
import clsx from "clsx";
import { Button } from "@/components/ui/button";

export default function App() {
  const [n, setN] = useState(0);
  return (
    <Button data-testid="btn" className={clsx("px-4")} onClick={() => setN(n + 1)}>
      clicked {n}
    </Button>
  );
}
</script>
<script type="module" src="/_oa/react-v1/boot.js"></script>
</body></html>`;

test("a text/oa-jsx page renders a Button and sets data-oa-ready", {
  tag: "@smoke",
}, async ({ page, member }) => {
  const { id } = await publishViaApi(member.pat, {
    title: `React page ${uniq()}`,
    format: "html",
    content: PAGE,
  });
  await page.goto(`/a/${id}`);
  const frame = artifactFrame(page);
  await expect(frame.locator("html")).toHaveAttribute("data-oa-ready", "1");
  const btn = frame.getByTestId("btn");
  await expect(btn).toHaveText("clicked 0");
  expect(await btn.evaluate((e) => e.tagName)).toBe("BUTTON");
  await btn.click();
  await expect(btn).toHaveText("clicked 1");
});

test("the runtime is served from the content host; unknown names 404", async ({
  request,
}) => {
  const base = `http://${CONTENT_HOST}/_oa/react-v1`;
  const boot = await request.get(`${base}/boot.js`);
  expect(boot.status()).toBe(200);
  expect(boot.headers()["content-type"]).toContain("text/javascript");
  expect(boot.headers()["cache-control"]).toBe(
    "public, max-age=300, must-revalidate",
  );
  const manifest = await request.get(`${base}/manifest.json`);
  expect(manifest.headers()["cache-control"]).toBe(
    "public, max-age=300, must-revalidate",
  );
  expect((await request.get(`${base}/not-in-manifest.js`)).status()).toBe(404);
});
