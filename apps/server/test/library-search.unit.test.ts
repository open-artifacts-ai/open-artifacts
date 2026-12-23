import { describe, expect, it } from "vitest";
import {
  cut,
  fuseLibrary,
  isNaturalLanguage,
  libraryDailyLimits,
  pageSummary,
  sampleHeadings,
  summaryHash,
} from "../src/services/library-search.js";
import { extractHeadings } from "../src/services/search.js";

const c = (id: string, title = id, updatedAt = 0) => ({ id, title, updatedAt });

describe("which queries ask for meaning (#5705)", () => {
  it.each([
    "quarterly launch plan",
    "how do we rotate keys?",
    "plan for release 2.0",
    "品質管理の方針",
    "où est le résumé",
  ])("reads as language: %s", (q) => expect(isNaturalLanguage(q)).toBe(true));
  it.each([
    "",
    "invoice",
    "#5705",
    "#5705 #5706 plan",
    '"exact launch phrase"',
    "apps/server/src/cron.ts",
    "7aV5XRcGvSsHbAod",
    "v0.631.0 2429524",
  ])("is a literal lookup: %s", (q) =>
    expect(isNaturalLanguage(q)).toBe(false),
  );
});

describe("fusion", () => {
  it("scores 1 / (60 + rank) per list and says which list found a page", () => {
    expect(
      fuseLibrary("some query", [c("a"), c("b")], [c("b"), c("x")]),
    ).toEqual([
      { id: "b", kind: "hybrid" },
      { id: "a", kind: "keyword" },
      { id: "x", kind: "semantic" },
    ]);
  });
  it("puts exact titles first, whatever their case, spacing and rank", () => {
    const hits = fuseLibrary(
      "Launch  plan",
      [c("a"), c("exact", "launch plan")],
      [c("a"), c("b")],
    );
    expect(hits.map((h) => h.id)).toEqual(["exact", "a", "b"]);
  });
  it("breaks a tie by keyword rank, then date, then ID", () => {
    expect(fuseLibrary("q q", [c("k")], [c("s")]).map((h) => h.id)).toEqual([
      "k",
      "s",
    ]);
  });
});

describe("the page summary", () => {
  it("holds title, description, headings and opening, within 1,600 characters", () => {
    const p = {
      title: "T".repeat(400),
      description: "D".repeat(900),
      headings: Array.from({ length: 80 }, (_, i) => `Heading number ${i}`),
      body: "word ".repeat(5000),
    };
    const s = pageSummary(p);
    expect(s.length).toBeLessThanOrEqual(1600);
    expect(s).toContain("Heading number 0 ");
    expect(s).toContain("Heading number 79");
    expect(s).toContain("word word");
    expect(pageSummary(p)).toBe(s);
  });
  it("gives a short page's spare room to its opening", () => {
    const s = pageSummary({
      title: "Menu",
      description: null,
      headings: [],
      body: "a ".repeat(3000),
    });
    expect(s.length).toBeGreaterThan(1590);
  });
  it("never splits a code point and never repeats a heading", () => {
    expect(cut("ab😀", 3)).toBe("ab");
    expect(sampleHeadings(["One", " one ", "Two"], 500)).toBe("One · Two");
  });
  it("hashes the text it embeds", async () => {
    expect(await summaryHash("a")).toBe(await summaryHash("a"));
    expect(await summaryHash("a")).not.toBe(await summaryHash("b"));
  });
});

describe("headings", () => {
  it("reads Markdown headings outside code fences", () => {
    expect(
      extractHeadings(
        "markdown",
        "# One\n```sh\n# not one\n```\n## Two ##\n#no",
      ),
    ).toEqual(["One", "Two"]);
  });
  it("reads HTML headings outside comments, scripts and templates", () => {
    expect(
      extractHeadings(
        "html",
        "<h1 class=x>A <b>&amp; B</b></h1><!-- <h2>no</h2> --><script>'<h2>no</h2>'</script><template><h2>no</h2></template><h3>C</h3>",
      ),
    ).toEqual(["A & B", "C"]);
  });
  it("stays bounded on markup that never closes", () => {
    expect(extractHeadings("html", "<h1>".repeat(16_000))).toEqual([]);
  });
});

it("LIBRARY_DAILY_LIMIT can only lower a hosted install's budget", () => {
  const limits = (LIBRARY_DAILY_LIMIT?: string, HOSTED?: string) =>
    libraryDailyLimits({ LIBRARY_DAILY_LIMIT, HOSTED } as never);
  expect(limits()).toEqual({ docs: 3072, bulk: 2560 });
  expect(limits("0")).toEqual({ docs: 0, bulk: 0 });
  expect(limits("many")).toEqual({ docs: 0, bulk: 0 });
  expect(limits("9000")).toEqual({ docs: 9000, bulk: 7500 });
  expect(limits("9000", "1")).toEqual({ docs: 3072, bulk: 2560 });
});
