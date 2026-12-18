import { R } from "@oa/shared";
import { APP, artifactFrame, expect, publishViaApi, test } from "./fixtures";

// Same shape as #5013 v3, with generated data only. Keep the 962-row search
// index inline so the parser, thumbnail and text anchoring see a realistic page.
function largeReport() {
  const index = Array.from({ length: 962 }, (_, i) => ({
    id: i,
    text: `Run ${i} ${"report ".repeat(42)}`,
  }));
  let cell = 0;
  const rows = Array.from({ length: 375 }, (_, row) => {
    const cells = Array.from({ length: row < 118 ? 6 : 5 }, () => {
      const i = cell++;
      const link = (label: string) =>
        `<a href="#production-release-workflow-execution-history-report-${i}" title="Open release report and test results for run ${i}" data-run="${i}">${label} for this daily release run ${i}</a>`;
      return `<td data-index="${i}" data-result="completed">${link("Results")}${i < 874 ? link("History") : ""}${i % 3 ? "<span>Review required</span>" : ""}</td>`;
    });
    return `<tr>${cells.join("")}</tr>`;
  });
  const tables = Array.from(
    { length: 22 },
    (_, i) =>
      `<table><tbody>${rows.splice(0, i ? 17 : 18).join("")}</tbody></table>`,
  );
  return `<!doctype html><html><head><meta name="viewport" content="width=device-width">
    <style>table{width:100%;table-layout:fixed}td{overflow-wrap:anywhere;padding:8px}a,span{display:block}</style></head>
    <body><h1 id="report">Review this release</h1><input type="search"><output></output>
    ${"<details><summary>More</summary>Run details</details>".repeat(57)}
    ${tables.join("")}
    <script>
      const index = ${JSON.stringify(index)};
      const search = document.querySelector("input");
      search.oninput = () => {
        document.querySelector("output").textContent = index.filter(row => row.text.includes(search.value)).length;
      };
      search.oninput();
    </script></body></html>`;
}

test.use({
  viewport: { width: 390, height: 844 },
  deviceScaleFactor: 3,
  isMobile: true,
  hasTouch: true,
});

test("a scrolled large report keeps fixed and sticky header text in its thumbnail (#5013)", async ({
  page,
  member,
}) => {
  const { id } = await publishViaApi(member.pat, {
    title: "Quarterly report",
    format: "html",
    content: `<!doctype html><meta name="viewport" content="width=device-width">
      <style>
        body{margin:0;padding-top:68px;font:18px/1.5 system-ui;background:white}
        header,nav{left:0;width:100%;height:68px;background:#1f3870;color:white;display:flex;align-items:center}
        header{position:fixed;top:0}nav{position:sticky;top:68px}
        strong{width:200px;padding-left:20px}p{margin:0;height:44px}
      </style>
      <aside style="position:absolute;top:2000px"><div>
        <header><strong>Quarterly report</strong><span><b>2026</b></span></header>
      </div></aside>
      <nav><strong>Revenue</strong><span><b>Totals</b></span></nav>
      <main>${"<p>Report entry</p>".repeat(50)}</main>`,
  });
  const chunk = page.waitForResponse(/\/_oa\/snapshot\.[^/]+\.js$/);
  await page.goto(`/a/${id}`);
  // Use the viewer's built chunk. The 50-row control takes the unfiltered
  // path. Adding 1,020 rows below the fold must not change a single pixel.
  const result = await artifactFrame(page)
    .locator("main")
    .evaluate(async (main, url) => {
      const { snapshot } = await import(url);
      await document.fonts.ready;
      window.scrollTo(0, 940);
      const control = await snapshot();
      main.insertAdjacentHTML("beforeend", "<p>Report entry</p>".repeat(1020));
      const scrolled = await snapshot();
      return {
        y: window.scrollY,
        rows: main.childElementCount,
        matches: Boolean(control) && scrolled === control,
      };
    }, (await chunk).url());
  expect(result).toEqual({ y: 940, rows: 1070, matches: true });
});

test("a large HTML report generates a thumbnail and accepts a selection comment (#5013)", async ({
  page,
  member,
}) => {
  const bytes = new TextEncoder().encode(largeReport());
  expect(bytes.length).toBeGreaterThan(970_000);
  const entry = "index.html";
  const reserved = await fetch(APP + R.uploads, {
    method: "POST",
    headers: {
      authorization: `Bearer ${member.pat}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ path: entry, size: bytes.length }),
  });
  expect(reserved.ok, reserved.ok ? "" : await reserved.text()).toBe(true);
  const { url, uploadId, artifactId } = await reserved.json();
  expect((await fetch(url, { method: "PUT", body: bytes })).status).toBe(204);
  const { id } = await publishViaApi(member.pat, {
    id: artifactId,
    title: "Release report",
    format: "html",
    entry,
    files: { [entry]: { uploadId } },
    comments: "signed-in",
  });

  // Count clone work on an editor's first open. A full capture can succeed
  // on a large runner even when the same clone would exhaust a phone.
  await page.addInitScript(() => {
    if (window === window.top) return;
    let clones = 0;
    const clone = Node.prototype.cloneNode;
    Node.prototype.cloneNode = function (deep) {
      if (this.nodeType === Node.ELEMENT_NODE) clones++;
      return clone.call(this, deep);
    };
    Object.defineProperty(window, "clonedElements", { get: () => clones });
  });
  const thumbnail = page.waitForResponse(
    (r) =>
      new URL(r.url()).pathname === R.thumbnail(id) &&
      r.request().method() === "PUT",
  );
  await page.goto(`/a/${id}`);
  const frame = artifactFrame(page);
  await expect(frame.locator("output")).toHaveText("962");
  expect((await thumbnail).ok()).toBe(true);
  expect(await frame.locator("*").count()).toBeGreaterThan(6600);
  expect(
    await frame
      .locator("body")
      .evaluate(() => Reflect.get(window, "clonedElements")),
  ).toBeLessThan(1024);

  await frame.locator("summary").first().tap();
  await expect(frame.locator("details[open]")).toHaveCount(1);
  await frame.locator("tr").last().scrollIntoViewIfNeeded();
  await frame.locator("input").fill("Run 961 ");
  await expect(frame.locator("output")).toHaveText("1");
  // A marker added to a page that had none still gets the shell's size.
  await frame.locator("body").evaluate((body) => {
    const slot = document.createElement("div");
    slot.dataset.oaAsk = "late";
    body.append(slot);
  });
  await expect(frame.locator("[data-oa-ask]")).toHaveAttribute(
    "data-oa-ask-sized",
    "0",
  );
  await expect(frame.locator("[data-oa-id]")).toHaveCount(0);

  const heading = frame.locator("h1");
  await heading.scrollIntoViewIfNeeded();
  await heading.evaluate((el) => {
    const range = document.createRange();
    range.selectNodeContents(el);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
  });
  await page.getByRole("button", { name: "Comment on selection" }).last().tap();
  const sheet = page.locator("[data-sheet-height]");
  await sheet
    .getByRole("textbox", { name: "Add a comment" })
    .fill("Check this release");
  const saved = page.waitForResponse(
    (r) =>
      new URL(r.url()).pathname === R.comments(id) &&
      r.request().method() === "POST",
  );
  await sheet.getByRole("button", { name: "Comment", exact: true }).tap();
  const response = await saved;
  expect(response.status()).toBe(201);
  expect((await response.json()).anchor).toMatchObject({
    kind: "text",
    exact: "Review this release",
    blockId: "report",
  });
  // Check the persisted thread, independently of the composer's draft highlight.
  await page.reload();
  await expect
    .poll(() =>
      heading.evaluate(() =>
        ["oa-comment", "oa-comment-active"].some(
          (key) => CSS.highlights.get(key)?.size,
        ),
      ),
    )
    .toBe(true);
});
