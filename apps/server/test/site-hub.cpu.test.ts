// #3313 Slice 2: a hub request's in-isolate work. Wall-clock budgets run
// serially via vitest.cpu.config.ts (median of 7); absolute times are reports
// (asserted only under test:cpu:strict), the scaling checks are gates.
import { describe, expect, it } from "vitest";
import {
  type Hub,
  type HubPage,
  listed,
  parseConfig,
  searchable,
} from "../src/site/hub-data.js";
import { renderMarkdown } from "../src/site/hub-markdown.js";
import {
  indexHtml,
  llmsTxt,
  navHtml,
  ordered,
} from "../src/site/hub-render.js";
import { budget, medianMs } from "./cpu-time.js";

const id = (i: number) => `A${String(i).padStart(15, "A").replace(/0/g, "B")}`;

function hub(n: number): Hub {
  const pages = new Map<string, HubPage>();
  const live: Hub["live"] = new Map();
  const items: Array<{ slug: string; title: string }> = [];
  for (let i = 0; i < n; i++) {
    const slug = `page-${i}`;
    pages.set(slug, {
      slug,
      artifactId: id(i),
      title: `Page ${i}`,
      summary: "A summary that is about one line long, like most of them.",
      tags: [],
      status: "published",
      ...(i % 3 === 0 ? { pinnedVersion: 1 } : {}),
    });
    live.set(id(i), {
      id: id(i),
      format: "markdown",
      currentVersion: 2,
      updatedAt: 0,
      dataWriters: "viewers",
      capabilities: "{}",
    });
    items.push({ slug, title: `Page ${i}` });
  }
  const config = parseConfig({
    title: "Docs",
    kind: "docs",
    nav: [{ section: "All", items }],
  });
  return { config, pages, live };
}

/** Everything a page view or feed does with the page list, once. */
function listWork(h: Hub) {
  const now = Date.now();
  const l = ordered(h.config, listed(h, now));
  const bySlug = new Map(l.map((p) => [p.slug, p]));
  navHtml(h.config, bySlug, "page-1");
  indexHtml(h.config, l);
  llmsTxt("https://docs.example.com", h.config, l);
  searchable(h, now);
}

describe("hub CPU", () => {
  it("lists 2,000 pages in a few ms, scaling linearly", async ({
    annotate,
  }) => {
    const small = hub(200);
    const big = hub(2000);
    // Ten passes over 200 pages against one over 2,000: the same page count,
    // so linear work costs about the same, and quadratic work ~10x more.
    // (The Workers clock is coarse; one 200-page pass can read as 0 ms.)
    const s = await medianMs(async () => {
      for (let i = 0; i < 10; i++) listWork(small);
    });
    const b = await medianMs(async () => listWork(big));
    await budget(annotate, "hub list work, 2,000 pages", b, 10);
    expect(b).toBeLessThan(3 * s + 5);
  });

  it("renders a 100 KB Markdown page within budget", async ({ annotate }) => {
    const para = `Some *text* with a [link](images/a.png) and \`code\`.\n\n`;
    const md =
      `${"## Heading\n\n".concat(para.repeat(20))}\`\`\`ts\nconst x = 1;\n\`\`\`\n\n`.repeat(
        Math.ceil(100_000 / 1300),
      );
    const ms = await medianMs(async () =>
      renderMarkdown(md, "page", ["https://artifacts.example.com"]),
    );
    await budget(annotate, "render ~100 KB Markdown", ms, 30);
  });
});
