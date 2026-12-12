import { describe, expect, it } from "vitest";
import {
  DESIGN_HTML_ARTBOARD_MAX_BYTES,
  DesignCreateSchema,
  DesignHtmlFilesSchema,
  DesignHtmlPathSchema,
  DesignLayoutSchema,
  DesignNativeSchema,
  designHtmlFilePath,
  isDesignHtmlArtboard,
  validateDesignHtmlArtboards,
} from "../src/design.js";
import {
  DesignHtmlError,
  parseDesignHtmlShorthand,
} from "../src/design-html.js";

const section = (attrs: string, body = "<p>hi</p>") =>
  `<section data-artboard ${attrs}>${body}</section>`;

const reason = (html: string) => {
  try {
    parseDesignHtmlShorthand(html);
  } catch (e) {
    if (e instanceof DesignHtmlError) return e.reason;
    throw e;
  }
  return undefined;
};

describe("parseDesignHtmlShorthand", () => {
  it("lays boards out in a row with the shorthand gap and keeps explicit x/y", () => {
    const { boards, files } = parseDesignHtmlShorthand(
      [
        section('data-name="One" data-width="800" data-height="300"'),
        section('data-name="Two" data-width="200" data-height="300"'),
        section(
          'data-name="Three" data-width="600" data-height="300" data-x="-50" data-y="900"',
        ),
        section('data-name="Four" data-width="600" data-height="300"'),
      ].join(""),
    );
    expect(boards.map((b) => b.position)).toEqual([
      { x: 0, y: 0 },
      { x: 880, y: 0 },
      { x: -50, y: 900 },
      { x: 630, y: 0 },
    ]);
    expect(boards.map((b) => b.device)).toEqual([
      "desktop",
      "mobile",
      "desktop",
      "desktop",
    ]);
    expect(Object.keys(files)).toEqual(boards.map((b) => b.src));
  });

  it("wraps each section with the original head", () => {
    const { files } = parseDesignHtmlShorthand(
      `<!doctype html><html><head><style>p{color:red}</style></head><body>${section('data-name="A" data-width="300" data-height="200" data-device="mobile"')}</body></html>`,
    );
    expect(files["artboards/a.html"]).toBe(
      `<!doctype html><html><head><style>p{color:red}</style></head><body>${section('data-name="A" data-width="300" data-height="200" data-device="mobile"')}</body></html>`,
    );
  });

  it("ignores comments and raw text inside script, style and textarea", () => {
    const { boards } = parseDesignHtmlShorthand(
      `<!-- ${section('data-name="Ghost" data-width="300" data-height="200"')} -->` +
        section(
          'data-name="Real" data-width="300" data-height="200"',
          `<script>const s = "</section><section data-artboard>";</script><textarea></section></textarea><div><section>inner</section></div>`,
        ),
    );
    expect(boards.map((b) => b.name)).toEqual(["Real"]);
  });

  it("rejects nested artboards, a 13th artboard, and unclosed sections", () => {
    expect(
      reason(
        section(
          'data-name="A" data-width="300" data-height="200"',
          section('data-name="B" data-width="300" data-height="200"'),
        ),
      ),
    ).toBe("design_html_nested_artboard");
    const many = (n: number) =>
      Array.from({ length: n }, (_, i) =>
        section(`data-name="B${i}" data-width="200" data-height="200"`, ""),
      ).join("");
    expect(reason(many(12))).toBeUndefined();
    expect(reason(many(13))).toBe("design_html_too_many_artboards");
    expect(
      reason(
        '<section data-artboard data-name="A" data-width="300" data-height="200">',
      ),
    ).toBe("design_html_unclosed_artboard");
    expect(reason("<p>none</p>")).toBe("design_html_no_artboards");
  });

  it("requires a name and a 160..4096 size", () => {
    expect(reason(section('data-width="300" data-height="200"'))).toBe(
      "design_html_invalid_artboard",
    );
    expect(reason(section('data-name="A" data-height="200"'))).toBe(
      "design_html_invalid_artboard",
    );
    expect(
      reason(section('data-name="A" data-width="159" data-height="200"')),
    ).toBe("design_html_invalid_artboard");
    expect(
      reason(section('data-name="A" data-width="4097" data-height="200"')),
    ).toBe("design_html_invalid_artboard");
    expect(
      reason(section('data-name="A" data-width="4096" data-height="160"')),
    ).toBeUndefined();
  });

  it("enforces per-file and total byte caps in UTF-8 bytes", () => {
    const big = (n: number) =>
      section(
        'data-name="A" data-width="300" data-height="200"',
        "é".repeat(n),
      );
    expect(reason(big(DESIGN_HTML_ARTBOARD_MAX_BYTES / 2))).toBe(
      "design_html_too_large",
    );
    const filler = "x".repeat(40 * 1024);
    const three = ["A", "B", "C"]
      .map((n) =>
        section(`data-name="${n}" data-width="300" data-height="200"`, filler),
      )
      .join("");
    expect(reason(three)).toBe("design_html_too_large");
  });

  it("dedupes slugs", () => {
    const { boards } = parseDesignHtmlShorthand(
      ["Hero!", "hero", "HERO"]
        .map((n) =>
          section(`data-name="${n}" data-width="300" data-height="200"`, ""),
        )
        .join(""),
    );
    expect(boards.map((b) => b.src)).toEqual([
      "artboards/hero.html",
      "artboards/hero-2.html",
      "artboards/hero-3.html",
    ]);
  });
});

describe("DesignHtmlPathSchema", () => {
  it("accepts artboards/<slug>.html only", () => {
    expect(DesignHtmlPathSchema.safeParse("artboards/a-1.html").success).toBe(
      true,
    );
    for (const bad of [
      "../x.html",
      "artboards/../a.html",
      "/artboards/a.html",
      "artboards/a.HTML",
      "artboards/sub/a.html",
      "artboards/a%2e.html",
      "artboards\\a.html",
      "artboards/-a.html",
      "artboards/a.html\n",
      "artboards/a.htm",
    ])
      expect(DesignHtmlPathSchema.safeParse(bad).success, bad).toBe(false);
  });
});

const board = (over: Record<string, unknown> = {}) => ({
  id: crypto.randomUUID(),
  name: "B",
  device: "desktop" as const,
  elements: [],
  ...over,
});
const html = (src: string) => ({
  id: crypto.randomUUID(),
  name: "B",
  device: "desktop" as const,
  kind: "html" as const,
  src,
  size: { width: 300, height: 200 },
  elements: [],
});
const layout = (boards: unknown[]) => [
  { id: crypto.randomUUID(), name: "P", boards },
];

describe("HTML Artboard layout", () => {
  it("requires src, size and no elements; rejects src without kind and duplicate src", () => {
    const ok = html("artboards/a.html");
    expect(DesignLayoutSchema.safeParse(layout([ok])).success).toBe(true);
    expect(isDesignHtmlArtboard(ok)).toBe(true);
    const { src: _src, ...noSrc } = ok;
    expect(DesignLayoutSchema.safeParse(layout([noSrc])).success).toBe(false);
    const { size: _size, ...noSize } = ok;
    expect(DesignLayoutSchema.safeParse(layout([noSize])).success).toBe(false);
    expect(
      DesignLayoutSchema.safeParse(
        layout([
          { ...ok, elements: [{ id: crypto.randomUUID(), kind: "text" }] },
        ]),
      ).success,
    ).toBe(false);
    expect(
      DesignLayoutSchema.safeParse(layout([board({ src: "artboards/a.html" })]))
        .success,
    ).toBe(false);
    expect(
      DesignLayoutSchema.safeParse(layout([ok, html("artboards/a.html")]))
        .success,
    ).toBe(false);
  });
});

describe("validateDesignHtmlArtboards", () => {
  const native = (srcs: string[], files: Record<string, string> | null) => ({
    layout: { value: DesignLayoutSchema.parse(layout(srcs.map(html))) },
    html: files ? { value: files } : undefined,
  });
  it("finds missing sources and orphan files", () => {
    expect(
      validateDesignHtmlArtboards(
        native(["artboards/a.html"], { "artboards/a.html": "x" }),
      ),
    ).toBeUndefined();
    expect(
      validateDesignHtmlArtboards(native(["artboards/a.html"], null)),
    ).toEqual({
      reason: "design_html_src_missing",
      src: "artboards/a.html",
    });
    const orphan = native([], { "artboards/z.html": "x" });
    expect(validateDesignHtmlArtboards(orphan)).toEqual({
      reason: "design_html_file_orphan",
      src: "artboards/z.html",
    });
    expect(
      validateDesignHtmlArtboards(orphan, { allowOrphans: true }),
    ).toBeUndefined();
  });

  it("is stored as native html field state", () => {
    const parsed = DesignNativeSchema.parse({
      layout: { value: [], revision: crypto.randomUUID() },
      elements: {},
      html: {
        value: { "artboards/a.html": "x" },
        revision: crypto.randomUUID(),
      },
    });
    expect(parsed.html?.value).toEqual({ "artboards/a.html": "x" });
    expect(designHtmlFilePath("artboards/a.html")).toBe(
      "design/artboards/a.html",
    );
  });
});

describe("DesignCreateSchema html", () => {
  const base = { requestId: crypto.randomUUID(), title: "T" };
  it("takes html alone, not with pages or files", () => {
    expect(
      DesignCreateSchema.safeParse({ ...base, html: "<p/>" }).success,
    ).toBe(true);
    expect(
      DesignCreateSchema.safeParse({ ...base, html: "<p/>", pages: [] })
        .success,
    ).toBe(false);
    expect(
      DesignCreateSchema.safeParse({
        ...base,
        html: "<p/>",
        files: { "artboards/a.html": "x" },
      }).success,
    ).toBe(false);
    expect(DesignHtmlFilesSchema.safeParse({ "../a.html": "x" }).success).toBe(
      false,
    );
  });
});
