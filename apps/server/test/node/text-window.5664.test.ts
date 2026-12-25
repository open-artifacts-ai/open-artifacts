import { describe, expect, it } from "vitest";
import {
  FIND_PAGE_CHARS,
  notSliceable,
  SLICE_TEXT_BYTES,
  type SliceArgs,
  sliceText,
  TEXT_FIND_PAGE_CHARS,
  WINDOW_CHARS,
} from "../../src/services/text-window.js";

const source = { id: "page", version: 7, path: "index.html" };
const read = (text: string, args: SliceArgs = {}, from = source) =>
  sliceText(text, from, args);

/** Follow nextCursor to the end, checking every slice against its offsets. */
async function walk(text: string, args: SliceArgs = {}) {
  const pages = [];
  let cursor: string | undefined;
  do {
    const page = await read(text, { ...args, cursor });
    const { startOffset = -1, endOffset = -1 } = page.window ?? {};
    expect(page.content).toBe(text.slice(startOffset, endOffset));
    expect(page.content.length).toBeLessThanOrEqual(WINDOW_CHARS);
    pages.push(page);
    cursor = page.nextCursor;
    expect(pages.length).toBeLessThan(100);
  } while (cursor);
  expect(pages.map((p) => p.content).join("")).toBe(text);
  return pages;
}

const line = (i: number) => `<p data-row="${i}">${"x".repeat(60)}</p>`;
const page44k = Array.from({ length: 550 }, (_, i) => line(i)).join("\n");

describe("windowed reads (#5664)", () => {
  it("returns a file at the cap whole, without a window or a cursor", async () => {
    const text = "a".repeat(WINDOW_CHARS);
    expect(await read(text)).toEqual({ content: text });
    expect(await read("")).toEqual({ content: "" });
  });

  it("pages one character past the cap, and a 44 KB file by whole lines", async () => {
    expect((await read("a".repeat(WINDOW_CHARS + 1))).nextCursor).toBeTruthy();
    const pages = await walk(page44k);
    expect(pages).toHaveLength(2);
    const [first, last] = pages;
    expect(first.window).toMatchObject({
      mode: "lines",
      view: "raw",
      startLine: 1,
      totalLines: 550,
      startOffset: 0,
      totalChars: page44k.length,
      truncated: true,
      hasMore: true,
    });
    expect(first.content.endsWith("\n")).toBe(true);
    expect(last.window).toMatchObject({
      mode: "lines",
      startLine: (first.window?.endLine ?? 0) + 1,
      endLine: 550,
      hasMore: false,
    });
    expect(last).not.toHaveProperty("nextCursor");
  });

  it("reads exact lines, and continues them at the caller's line limit", async () => {
    const text = "one\r\ntwo\r\nthree\r\nfour\r\n";
    const part = await read(text, { startLine: 2, maxLines: 2 });
    expect(part.content).toBe("two\r\nthree\r\n");
    expect(part.window).toMatchObject({
      mode: "lines",
      startLine: 2,
      endLine: 3,
      totalLines: 4,
      hasMore: true,
    });
    const rest = await read(text, { maxLines: 2, cursor: part.nextCursor });
    expect(rest.content).toBe("four\r\n");
    expect((await walk(text, { maxLines: 1 })).length).toBe(4);
  });

  it("pages a minified file by offset without splitting a surrogate pair", async () => {
    // The odd first character puts every cap in the middle of a pair.
    const text = `x${"😀".repeat(22_000)}`;
    const pages = await walk(text);
    expect(pages.length).toBe(2);
    for (const page of pages) {
      expect(page.window?.mode).toBe("chars");
      expect(page.content).not.toMatch(/\p{Surrogate}/u);
    }
    // An offset inside a pair starts at the whole character.
    const at = await read(text, { offset: 2 });
    expect(at.window?.startOffset).toBe(1);
    expect(at.content.startsWith("😀")).toBe(true);
  });

  it("falls back to offsets only for the line that needs it", async () => {
    const text = `<html>\n${"y".repeat(40_000)}\n<p>end</p>\n`;
    const pages = await walk(text);
    expect(pages.map((p) => p.window?.mode)).toEqual([
      "lines",
      "chars",
      "chars",
    ]);
    expect(pages[0].content).toBe("<html>\n");
    expect(pages[2].window).toMatchObject({ startLine: 2, endLine: 3 });
  });

  it("refuses positions past the end and arguments that contradict", async () => {
    for (const args of [
      { startLine: 3 },
      { offset: 8 },
      { startLine: 1, offset: 0 },
      { find: "a", startLine: 1 },
      { find: "a", offset: 0 },
      { find: "a", maxLines: 5 },
      { cursor: "x", startLine: 1 },
      { cursor: "x", offset: 1 },
      { cursor: "not a cursor" },
    ])
      await expect(read("one\ntwo", args), JSON.stringify(args))
        .rejects //
        .toMatchObject({ code: "bad_request" });
    expect((await read("one\ntwo", { offset: 7 })).content).toBe("");
  });
});

describe("cursor pins (#5664)", () => {
  it("goes stale when anything it was issued for changes", async () => {
    const { nextCursor: cursor } = await read(page44k);
    expect(cursor?.length).toBeLessThanOrEqual(512);
    const stale = { code: "stale_cursor" };
    for (const [text, args, from] of [
      [page44k, {}, { ...source, id: "other" }],
      [page44k, {}, { ...source, version: 8 }],
      [page44k, {}, { ...source, path: "b.html" }],
      [page44k, { view: "text" as const }, source],
      [page44k, { find: "data-row" }, source],
      // Same length and position. Only the content hash can tell.
      [page44k.replace("xx", "xy"), {}, source],
    ] as const)
      await expect(read(text, { ...args, cursor }, from)).rejects.toMatchObject(
        stale,
      );
    // An explicit default is the same request.
    expect((await read(page44k, { view: "raw", cursor })).content).toBeTruthy();

    const found = await read(page44k, { find: "data-row" });
    await expect(
      read(page44k, { find: "data-ro", cursor: found.nextCursor }),
    ).rejects.toMatchObject(stale);
    await expect(
      read(page44k, { cursor: found.nextCursor }),
    ).rejects.toMatchObject(stale);
  });
});

describe("paginated find (#5664)", () => {
  it("finds markup, script and style past the cap with exact positions", async () => {
    const text = `${page44k}\n<style>.tab-panel{}</style>\n<div class="TAB-PANEL" data-tab="b">\n<script>let tabPanel</script>`;
    const res = await read(text, { find: "tab-panel" });
    expect(res).toMatchObject({ matches: 2, returnedMatches: 2 });
    expect(res.search).toMatchObject({
      view: "raw",
      query: "tab-panel",
      hasMore: false,
    });
    expect(res.search?.hits).toHaveLength(1);
    const hit = res.search?.hits[0];
    expect(hit).toMatchObject({
      matchIndex: 0,
      matches: 2,
      line: 551,
      startLine: 548,
      endLine: 553,
    });
    expect(hit?.content).toBe(text.slice(hit?.startOffset, hit?.endOffset));
    // Usable as an exact edit.
    expect(text.split(hit?.content ?? "").length).toBe(2);
    expect(res.content).toContain('data-tab="b"');
  });

  it("returns every match once over all pages, within the page budget", async () => {
    // Every line matches, then a minified line, then sparse matches.
    const text = [
      page44k.slice(0, 20_000),
      `data-row${"z".repeat(3_000)}`.repeat(8),
      ...Array.from({ length: 40 }, (_, i) => (i % 9 ? "gap" : "DATA-ROW")),
    ].join("\n");
    const expected = text.toLowerCase().split("data-row").length - 1;
    let cursor: string | undefined;
    let next = 0;
    do {
      const res = await read(text, { find: "data-row", cursor });
      expect(res.matches).toBe(expected);
      let size = 0;
      let end = -1;
      for (const hit of res.search?.hits ?? []) {
        expect(hit.matchIndex).toBe(next);
        next += hit.matches;
        size += hit.content.length;
        expect(hit.content).toBe(text.slice(hit.startOffset, hit.endOffset));
        expect(
          hit.content.toLowerCase().split("data-row").length - 1,
        ).toBeGreaterThanOrEqual(hit.matches);
        expect(hit.startOffset).toBeGreaterThanOrEqual(end);
        end = hit.endOffset;
      }
      expect(size).toBeLessThanOrEqual(FIND_PAGE_CHARS);
      cursor = res.nextCursor;
      expect(res.search?.hasMore).toBe(!!cursor);
    } while (cursor);
    expect(next).toBe(expected);
  });

  it("clips context on a minified line around the match, on whole characters", async () => {
    const text = `${"😀".repeat(5_000)}needle${"😀".repeat(5_000)}`;
    const res = await read(text, { find: "NEEDLE" });
    const hit = res.search?.hits[0];
    expect(hit?.content.length).toBeLessThanOrEqual(1_500);
    expect(hit?.content).toContain("needle");
    expect(hit?.content).not.toMatch(/\p{Surrogate}/u);
  });

  it("keeps offsets right after letters that grow when lowercased", async () => {
    const text = `${"İ".repeat(50)}\nTarget`;
    const hit = (await read(text, { find: "target" })).search?.hits[0];
    expect(hit?.line).toBe(2);
    expect(hit?.content).toBe(text);
  });

  it("reports no match plainly and uses a smaller page for stripped text", async () => {
    expect(await read("abc", { find: "zz" })).toEqual({
      content: "",
      matches: 0,
      returnedMatches: 0,
      search: { view: "raw", query: "zz", hasMore: false, hits: [] },
    });
    const text = Array(400).fill("needle in a line of prose").join("\n");
    const res = await read(text, { find: "needle", view: "text" });
    expect(res.search?.hits[0].content.length).toBeLessThanOrEqual(
      TEXT_FIND_PAGE_CHARS,
    );
    expect(res.nextCursor).toBeTruthy();
  });

  it("handles a 2.5 MB UTF-8 HTML file and dense matches without buffering offsets (#5841)", async () => {
    expect(SLICE_TEXT_BYTES).toBe(5 * 1024 * 1024);
    expect(notSliceable().message).toContain("5 MB");
    expect(notSliceable().message).toContain("downloadUrl");
    expect(notSliceable().message).toContain(
      "without find, startLine, maxLines, offset, or cursor",
    );

    const row = `<div class="block"><span>Café</span>${"p".repeat(200)}</div>\n`;
    const big = `<html>\n${row.repeat(11_000)}<p id="needle-end">Done</p>\n</html>\n`;
    expect(new TextEncoder().encode(big).byteLength).toBeGreaterThan(
      2.4 * 1024 * 1024,
    );

    const found = await read(big, { find: "needle-end" });
    expect(found.matches).toBe(1);
    const hit = found.search?.hits[0];
    expect(hit?.line).toBe(11_002);
    expect(hit?.content).toBe(big.slice(hit?.startOffset, hit?.endOffset));

    const slice = await read(big, { startLine: 11_002, maxLines: 1 });
    expect(slice.content).toBe('<p id="needle-end">Done</p>\n');

    // Dense single-character matches stay exact and within budget without a huge offsets array.
    const dense = "a".repeat(200_000);
    const p1 = await read(dense, { find: "a" });
    expect(p1.matches).toBe(200_000);
    expect(p1.returnedMatches).toBeGreaterThan(0);
    expect(p1.nextCursor).toBeTruthy();
    const totalLen = (p1.search?.hits ?? []).reduce(
      (n, h) => n + h.content.length,
      0,
    );
    expect(totalLen).toBeLessThanOrEqual(FIND_PAGE_CHARS);
    const p2 = await read(dense, { find: "a", cursor: p1.nextCursor });
    expect(p2.matches).toBe(200_000);
    expect(p2.search?.hits[0]?.matchIndex).toBe(p1.returnedMatches);
  });
});
