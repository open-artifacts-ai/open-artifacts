import { randomUUID } from "node:crypto";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { DesignCommitSchema, viewerPath } from "@oa/shared";
import { APP, expect, test } from "./fixtures";

const SECTION = `<section data-artboard data-name="Landing" data-width="480" data-height="320">
<h1>Hello frame</h1>
<a id="go" href="#clicked">Go</a>
<p id="state">idle</p>
<script>
addEventListener("hashchange", () => {
  document.getElementById("state").textContent = "link worked";
});
</script>
</section>`;

test("HTML Artboards sit in a cross-origin frame the Canvas keeps until double click", async ({
  page,
  member,
  browserName,
}) => {
  test.skip(browserName !== "chromium", "Uses Chrome wheel input");
  test.setTimeout(90_000);
  page.setDefaultTimeout(10_000);
  const client = new Client({ name: "HTML Artboards", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL("/mcp", APP), {
      requestInit: { headers: { authorization: `Bearer ${member.pat}` } },
    }),
  );
  try {
    const create = await client.callTool({
      name: "design_create",
      arguments: {
        requestId: randomUUID(),
        title: "HTML Artboard example",
        html: SECTION,
      },
    });
    const { id } = DesignCommitSchema.parse(create.structuredContent);
    await page.goto(viewerPath(id));
    const canvas = page.getByRole("region", { name: "Canvas", exact: true });
    const board = canvas.getByRole("region", { name: "Landing" });
    const iframe = board.locator("iframe");
    await expect(iframe).toHaveAttribute(
      "sandbox",
      "allow-scripts allow-forms",
    );
    const src = await iframe.getAttribute("src");
    expect(new URL(src ?? "").origin).not.toBe(new URL(APP).origin);
    const shield = board.locator("[data-html-shield]");
    await expect(shield).toBeVisible();

    // A wheel over the shielded frame pans the Canvas.
    const before = await board.boundingBox();
    if (!before) throw new Error("Board geometry unavailable");
    await page.mouse.move(before.x + 100, before.y + 100);
    await page.mouse.wheel(0, 120);
    await expect
      .poll(async () => (await board.boundingBox())?.y ?? before.y)
      .toBeLessThan(before.y);

    // Double click hands the frame the pointer: its own link works.
    await shield.dblclick();
    await expect(shield).toHaveCount(0);
    const inner = page.frameLocator("iframe");
    await inner.locator("#go").click();
    await expect(inner.locator("#state")).toHaveText("link worked");

    // Escape inside the frame restores the shield.
    await inner.locator("body").press("Escape");
    await expect(shield).toBeVisible();
  } finally {
    await client.close();
  }
});
