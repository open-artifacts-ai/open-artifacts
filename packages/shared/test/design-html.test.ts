import { describe, expect, it } from "vitest";
import {
  DESIGN_HTML_ARTBOARD_MAX_BYTES,
  DESIGN_HTML_TOTAL_MAX_BYTES,
  DesignCreateSchema,
  DesignHtmlFileRefSchema,
  DesignHtmlFilesSchema,
  DesignHtmlPathSchema,
  DesignHtmlStoredSchema,
  DesignLayoutSchema,
  DesignNativeSchema,
  designHtmlBlobPath,
  designHtmlFilePath,
  designHtmlServedPath,
  isDesignHtmlArtboard,
  validateDesignHtmlArtboards,
} from "../src/design.js";
import { projectDesignComponents } from "../src/design-components.js";
import {
  DesignHtmlError,
  parseDesignHtmlShorthand,
} from "../src/design-html.js";
import { storeDesignHtmlFiles } from "../src/design-html-store.js";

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

  it("rejects nested artboards, a 49th artboard, and unclosed sections", () => {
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
    expect(reason(many(48))).toBeUndefined();
    expect(reason(many(49))).toBe("design_html_too_many_artboards");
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
    const many = (names: string[]) =>
      names
        .map((n) =>
          section(
            `data-name="${n}" data-width="300" data-height="200"`,
            filler,
          ),
        )
        .join("");
    expect(reason(many(["A", "B", "C", "D", "E", "F"]))).toBeUndefined();
    expect(reason(many(["A", "B", "C", "D", "E", "F", "G"]))).toBe(
      "design_html_too_large",
    );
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

const sha = (c: string) => c.repeat(64);
const kib = (n: number, c = "x") => c.repeat(n * 1024);

describe("content-addressed HTML Artboard files (#4422)", () => {
  it("applies the 128 KiB per-file edge and names the limit", () => {
    const at = DesignHtmlFilesSchema.safeParse({
      "artboards/a.html": kib(128),
    });
    expect(at.success).toBe(true);
    const over = DesignHtmlFilesSchema.safeParse({
      "artboards/a.html": `${kib(128)}x`,
    });
    expect(over.success).toBe(false);
    expect(over.error?.issues[0]?.message).toContain("128 KiB");
  });

  it("counts identical bodies once toward the 256 KiB total", () => {
    const body = kib(128);
    const other = kib(128, "y");
    const shared = DesignHtmlFilesSchema.safeParse({
      "artboards/a.html": body,
      "artboards/b.html": body,
      "artboards/c.html": other,
    });
    expect(shared.success).toBe(true);
    const over = DesignHtmlFilesSchema.safeParse({
      "artboards/a.html": body,
      "artboards/b.html": other,
      "artboards/c.html": "z",
    });
    expect(over.success).toBe(false);
    expect(over.error?.issues[0]?.message).toContain("256 KiB");
    expect(DESIGN_HTML_TOTAL_MAX_BYTES).toBe(256 * 1024);
  });

  it("hashes the UTF-8 bytes and stores identical bodies once", async () => {
    const { refs, blobs } = await storeDesignHtmlFiles({
      "artboards/a.html": "<p>é</p>",
      "artboards/b.html": "<p>é</p>",
      "artboards/c.html": "<p>c</p>",
    });
    const expected = Buffer.from(
      await crypto.subtle.digest("SHA-256", Buffer.from("<p>é</p>")),
    ).toString("hex");
    expect(refs["artboards/a.html"]).toEqual({
      file: designHtmlBlobPath(expected),
      bytes: 9,
    });
    expect(refs["artboards/b.html"]).toBe(refs["artboards/a.html"]);
    expect(Object.keys(blobs)).toHaveLength(2);
    expect(blobs[designHtmlBlobPath(expected)]).toBe("<p>é</p>");
  });

  it("hashes a lone surrogate as the U+FFFD bytes that get stored", async () => {
    const { refs } = await storeDesignHtmlFiles({
      "artboards/a.html": "a\ud800",
      "artboards/b.html": "a\ufffd",
    });
    expect(refs["artboards/a.html"]).toEqual(refs["artboards/b.html"]);
  });

  it("stores a reference, a legacy string, or both, and refuses bad references", () => {
    const ref = { file: designHtmlBlobPath(sha("a")), bytes: 5 };
    expect(
      DesignHtmlStoredSchema.safeParse({ "artboards/a.html": ref }).success,
    ).toBe(true);
    expect(
      DesignHtmlStoredSchema.safeParse({ "artboards/a.html": "<p/>" }).success,
    ).toBe(true);
    expect(
      DesignHtmlStoredSchema.safeParse({
        "artboards/a.html": ref,
        "artboards/b.html": "<p/>",
      }).success,
    ).toBe(true);
    for (const file of [
      "design/artboards/abc.html",
      designHtmlBlobPath(sha("A")),
      `design/assets/${sha("a")}.png`,
    ])
      expect(
        DesignHtmlFileRefSchema.safeParse({ file, bytes: 5 }).success,
      ).toBe(false);
    expect(
      DesignHtmlFileRefSchema.safeParse({ ...ref, extra: 1 }).success,
    ).toBe(false);
  });

  it("keeps the Slice 1 caps on legacy inline values", () => {
    expect(
      DesignHtmlStoredSchema.safeParse({ "artboards/a.html": kib(48) }).success,
    ).toBe(true);
    expect(
      DesignHtmlStoredSchema.safeParse({ "artboards/a.html": `${kib(48)}x` })
        .success,
    ).toBe(false);
  });

  it("never accepts a reference object on create", () => {
    expect(
      DesignHtmlFilesSchema.safeParse({
        "artboards/a.html": { file: designHtmlBlobPath(sha("a")), bytes: 1 },
      }).success,
    ).toBe(false);
  });

  it("resolves the served path for references and legacy values", () => {
    const file = designHtmlBlobPath(sha("b"));
    const native = {
      html: {
        value: {
          "artboards/a.html": { file, bytes: 3 },
          "artboards/b.html": "<p/>",
        },
      },
    };
    expect(designHtmlServedPath(native, "artboards/a.html")).toBe(file);
    expect(designHtmlServedPath(native, "artboards/b.html")).toBe(
      "design/artboards/b.html",
    );
    expect(designHtmlServedPath(native, "artboards/z.html")).toBeUndefined();
  });

  const board = (n: number, kind?: "html") => ({
    id: crypto.randomUUID(),
    name: `B${n}`,
    device: "desktop" as const,
    elements: [],
    ...(kind && {
      kind,
      src: `artboards/b${n}.html`,
      size: { width: 200, height: 200 },
    }),
  });
  const layout = (primitive: number, html: number) => [
    {
      id: crypto.randomUUID(),
      name: "Page",
      boards: [
        ...Array.from({ length: primitive }, (_, i) => board(i)),
        ...Array.from({ length: html }, (_, i) => board(i, "html")),
      ],
    },
  ];

  it("allows 12 primitive plus 48 HTML boards, and no more of either", () => {
    expect(DesignLayoutSchema.safeParse(layout(12, 48)).success).toBe(true);
    expect(DesignLayoutSchema.safeParse(layout(13, 0)).success).toBe(false);
    expect(DesignLayoutSchema.safeParse(layout(0, 49)).success).toBe(false);
  });

  it("projects components with 48 HTML boards but still caps primitive boards", () => {
    const source = (primitive: number, html: number) => ({
      layout: {
        value: DesignLayoutSchema.parse(layout(primitive, html)),
        revision: "r",
      },
      elements: {},
    });
    expect(() => projectDesignComponents(source(12, 48))).not.toThrow();
    expect(() => projectDesignComponents(source(13, 0))).toThrow();
  });
});

describe("auto layout wrapping and empty files (#4422)", () => {
  const boardsOf = (n: number, w: number) =>
    Array.from({ length: n }, (_, i) =>
      section(`data-name="W${i}" data-width="${w}" data-height="200"`, ""),
    ).join("");

  it("keeps 12 boards in one row", () => {
    const { boards } = parseDesignHtmlShorthand(boardsOf(12, 1440));
    expect(boards.every((b) => b.position.y === 0)).toBe(true);
    expect(boards[11]?.position.x).toBe(11 * (1440 + 80));
  });

  it("wraps 48 boards at 4096 px inside the canvas limit", () => {
    const { boards } = parseDesignHtmlShorthand(boardsOf(48, 4096));
    expect(boards).toHaveLength(48);
    for (const b of boards) {
      expect(Math.abs(b.position.x)).toBeLessThanOrEqual(100000);
      expect(Math.abs(b.position.y)).toBeLessThanOrEqual(100000);
    }
    expect(boards[12]?.position).toEqual({ x: 0, y: 280 });
    expect(boards[13]?.position).toEqual({ x: 4096 + 80, y: 280 });
    expect(boards[18]?.position).toEqual({ x: 0, y: 560 });
  });

  it("refuses an empty HTML file with a clear message", () => {
    const r = DesignHtmlFilesSchema.safeParse({ "artboards/a.html": "" });
    expect(r.success).toBe(false);
    expect(JSON.stringify(r.error?.issues)).toContain("design_html_empty");
  });
});
