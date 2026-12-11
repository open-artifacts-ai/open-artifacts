import { describe, expect, it } from "vitest";
import {
  anchorInputSchema,
  anchorResponseSchema,
  anchorSchema,
  createTextAnchor,
  createTextResolver,
  minSurvivingChars,
  parseArtifactMessage,
  type Resolution,
  resolveTextAnchor,
  selectionAnchorSchema,
} from "../src/index.js";

const DOC =
  "The quick brown fox jumps over the lazy dog. Pack my box with five dozen liquor jugs.";
const anchorOf = (text: string, quote: string, nth = 0) => {
  let i = -1;
  for (let k = 0; k <= nth; k++) i = text.indexOf(quote, i + 1);
  return createTextAnchor(text, i, i + quote.length, 1);
};

describe("createTextAnchor", () => {
  it("keeps about 32 chars of context and empty context at the edges", () => {
    const a = anchorOf(DOC, "quick");
    expect(a.exact).toBe("quick");
    expect(a.prefix).toBe("The ");
    expect(a.suffix).toBe(DOC.slice(9, 9 + 32));
    const end = anchorOf(DOC, "jugs.");
    expect(end.suffix).toBe("");
    expect(end.prefix).toHaveLength(32);
  });
  it("produces anchors the schema accepts and never splits a surrogate pair", () => {
    const t = "😀😀😀 hello 😀 world 😀😀";
    const a = createTextAnchor(t, 1, t.indexOf("hello") + 3, 2, { line: 1 });
    expect(a.exact.startsWith("😀")).toBe(true);
    expect(anchorSchema.safeParse(a).success).toBe(true);
  });
  it("cuts an over-long quote to the schema cap", () => {
    const t = "x".repeat(5000);
    const a = createTextAnchor(t, 10, 4000, 1);
    expect(a.exact).toHaveLength(1000);
    expect(anchorSchema.safeParse(a).success).toBe(true);
  });
  it("rejects an empty selection", () => {
    expect(() => createTextAnchor("abc", 1, 1, 1)).toThrow(RangeError);
  });
});

describe("anchorSchema caps", () => {
  const ok = { kind: "text", version: 1, exact: "a", prefix: "", suffix: "" };
  it.each([
    ["note", { kind: "note" }, true],
    ["text", ok, true],
    ["exact 1000", { ...ok, exact: "a".repeat(1000) }, true],
    ["exact 1001", { ...ok, exact: "a".repeat(1001) }, false],
    ["prefix 64", { ...ok, prefix: "a".repeat(64) }, true],
    ["prefix 65", { ...ok, prefix: "a".repeat(65) }, false],
    ["suffix 65", { ...ok, suffix: "a".repeat(65) }, false],
    ["path 256", { ...ok, block: { path: "p".repeat(256) } }, true],
    ["path 257", { ...ok, block: { path: "p".repeat(257) } }, false],
    [
      "pin edges",
      { kind: "pin", version: 1, x: 0, y: 1, contentHash: "h" },
      true,
    ],
    [
      "pin x>1",
      { kind: "pin", version: 1, x: 1.01, y: 0, contentHash: "h" },
      false,
    ],
    [
      "pin y<0",
      { kind: "pin", version: 1, x: 0, y: -0.1, contentHash: "h" },
      false,
    ],
    ["unknown key", { kind: "note", extra: 1 }, false],
  ])("%s", (_n, v, valid) => {
    expect(anchorSchema.safeParse(v).success).toBe(valid);
  });
});

const slice = (t: string, r: Resolution) =>
  r.state === "exact" || r.state === "partial"
    ? t.slice(r.start, r.end)
    : r.state;

describe("resolveTextAnchor", () => {
  const quote = "brown fox jumps";
  const anchor = anchorOf(DOC, quote);
  const cases: [string, string, Resolution["state"], string | number][] = [
    ["unchanged", DOC, "exact", quote],
    ["edit before", `Intro added. ${DOC}`, "exact", quote],
    ["edit after", `${DOC} More text.`, "exact", quote],
    ["moved", DOC.split(". ").reverse().join(". "), "exact", quote],
    [
      "whitespace collapsed",
      DOC.replace("brown fox", "brown   fox\n"),
      "exact",
      "brown   fox\n jumps".replace("\n ", "\n "),
    ],
    [
      "edit inside, most survives",
      DOC.replace("fox jumps", "fox jump"),
      "partial",
      "brown fox jump",
    ],
    ["quote replaced", DOC.replace(quote, "cat sleeps"), "collapsed", 10],
    ["quote deleted", DOC.replace(quote, ""), "collapsed", 10],
    [
      "everything gone",
      "Entirely different words, nothing alike at all.",
      "orphan",
      "orphan",
    ],
    ["empty doc", "", "orphan", "orphan"],
  ];
  it.each(cases)("%s", (_n, text, state, expected) => {
    const r = resolveTextAnchor(text, anchor);
    expect(r.state).toBe(state);
    if (state === "collapsed") expect(r).toEqual({ state, at: expected });
    else if (state === "exact" && _n === "whitespace collapsed") {
      expect(slice(text, r)).toContain("brown");
      expect(
        text
          .slice((r as { start: number }).start, (r as { end: number }).end)
          .replace(/\s+/g, " "),
      ).toBe(quote);
    } else if (state !== "orphan") expect(slice(text, r)).toBe(expected);
  });

  it("whitespace collapse in the document finds a quote that had a double space", () => {
    const t = "alpha  beta   gamma delta";
    const a = anchorOf(t, "beta   gamma");
    const r = resolveTextAnchor("alpha beta gamma delta", a);
    expect(r.state).toBe("exact");
    expect(slice("alpha beta gamma delta", r)).toBe("beta gamma");
  });

  describe("repeated quotes", () => {
    const t = "red apple. green apple. blue apple. green apple pie.";
    it("picks the match whose context agrees", () => {
      const second = anchorOf(t, "apple", 1);
      const r = resolveTextAnchor(t, second);
      expect(r).toEqual({
        state: "exact",
        start: t.indexOf("apple", 11),
        end: t.indexOf("apple", 11) + 5,
      });
      const fourth = anchorOf(t, "apple", 3);
      expect(resolveTextAnchor(t, fourth)).toMatchObject({
        start: t.lastIndexOf("apple"),
      });
    });
    it("still picks right after an edit before it", () => {
      const a = anchorOf(t, "apple", 2);
      const t2 = `Fruit: ${t}`;
      const r = resolveTextAnchor(t2, a);
      expect(r).toMatchObject({
        state: "exact",
        start: t2.indexOf("blue apple") + 5,
      });
    });
    it("uses the block line to break a context tie", () => {
      const lines = "x\nsame\nx\nsame\nx\nsame";
      const a = {
        ...anchorOf("a same b", "same"),
        prefix: "",
        suffix: "",
        block: { line: 4 },
      };
      const r = resolveTextAnchor(lines, a);
      expect(r).toMatchObject({
        state: "exact",
        start: lines.indexOf("same", 7),
      });
    });
    it("falls back to the earliest when nothing breaks the tie", () => {
      const a = { ...anchorOf("a same b", "same"), prefix: "", suffix: "" };
      expect(resolveTextAnchor("same same", a)).toMatchObject({ start: 0 });
    });
  });

  describe("unicode offsets", () => {
    it("emoji and CJK are UTF-16 offsets", () => {
      const t = "前置 😀 这是一个测试 句子 😀 end";
      const a = anchorOf(t, "这是一个测试");
      const t2 = `新增 😀😀 ${t}`;
      const r = resolveTextAnchor(t2, a);
      expect(r.state).toBe("exact");
      expect(slice(t2, r)).toBe("这是一个测试");
    });
    it("partial match never splits a surrogate pair", () => {
      const t = "before ##### 😀😀😀😀😀😀😀😀😀😀 after text here";
      const a = anchorOf(t, "😀😀😀😀😀😀😀😀😀😀");
      const t2 = t.replace("😀😀😀😀😀😀😀😀😀😀", "😀😀😀😀😀😀😀😀😀X");
      const r = resolveTextAnchor(t2, a);
      expect(r.state).toBe("partial");
      expect(slice(t2, r)).toBe("😀😀😀😀😀😀😀😀😀");
    });
  });

  describe("document edges", () => {
    it("empty prefix at the start", () => {
      const a = anchorOf(DOC, "The quick brown");
      expect(a.prefix).toBe("");
      expect(resolveTextAnchor(DOC, a)).toEqual({
        state: "exact",
        start: 0,
        end: 15,
      });
      expect(
        resolveTextAnchor(
          DOC.replace("The quick brown", "Gone entirely now"),
          a,
        ),
      ).toEqual({ state: "collapsed", at: 17 }); // the suffix says where
    });
    it("empty suffix at the end", () => {
      const a = anchorOf(DOC, "liquor jugs.");
      expect(a.suffix).toBe("");
      const t2 = DOC.replace("liquor jugs.", "");
      expect(resolveTextAnchor(t2, a)).toEqual({
        state: "collapsed",
        at: t2.length,
      });
    });
  });

  describe("partial threshold boundary", () => {
    it("minSurvivingChars is max(8, 30%)", () => {
      expect(minSurvivingChars(10)).toBe(8);
      expect(minSurvivingChars(40)).toBe(12);
      expect(minSurvivingChars(1000)).toBe(300);
    });
    // 40-char quote needs 12 surviving. Edit the middle so a run of n remains.
    const q = "abcdefghijklmnopqrstuvwxyz0123456789ABCD";
    const t = `lead-in words here: ${q} :trailing words here`;
    const a = anchorOf(t, q);
    it.each([
      [12, "partial"],
      [11, "collapsed"],
    ])("a surviving run of %i of 40 chars is %s", (n, state) => {
      // keep the first n chars, destroy the rest with characters absent from q
      const t2 = t.replace(q, q.slice(0, n) + "!".repeat(40 - n));
      const r = resolveTextAnchor(t2, a);
      expect(r.state).toBe(state);
      if (r.state === "partial") expect(slice(t2, r)).toBe(q.slice(0, n));
    });
    it("a short quote is whole or collapsed, never partial", () => {
      const s = anchorOf(DOC, "lazy dog");
      expect(
        resolveTextAnchor(DOC.replace("lazy dog", "lazy cat"), s).state,
      ).toBe("collapsed");
    });
  });

  it("context edited on one side still finds the spot", () => {
    const a = anchorOf(DOC, "brown fox jumps");
    const t2 = DOC.replace("brown fox jumps", "cat").replace(
      "The quick ",
      "A fast ",
    );
    expect(resolveTextAnchor(t2, a).state).toBe("collapsed");
  });

  it("is deterministic", () => {
    const t2 = DOC.replace("fox jumps", "fox jump");
    expect(resolveTextAnchor(t2, anchor)).toEqual(
      resolveTextAnchor(t2, anchor),
    );
  });
});

describe("short quotes need context (M1)", () => {
  it("does not jump to the same words elsewhere when the context is found at the old spot", () => {
    const before = "Intro. Q3 revenue grew 4%. Later table: Q3 revenue | 12";
    const a = anchorOf(before, "Q3 revenue");
    const after = "Intro. Q4 revenue grew 4%. Later table: Q3 revenue | 12";
    const r = resolveTextAnchor(after, a);
    expect(r.state).not.toBe("exact");
    expect(r.state).toBe("partial"); // " revenue" survives at the old spot, not the table cell
    if (r.state === "partial") expect(r.start).toBeLessThan(20);
  });
  it("does not match inside a longer word", () => {
    const before = "We need art here.";
    const a = anchorOf(before, "art");
    const r = resolveTextAnchor("We need music here. A start.", a);
    expect(r).toEqual({ state: "collapsed", at: 8 });
  });
  it("still takes a bounded short quote when no context exists anywhere", () => {
    const a = anchorOf("alpha beta gamma delta", "beta");
    const r = resolveTextAnchor("Totally rewritten: beta.", a);
    expect(r).toMatchObject({ state: "exact", start: 19, end: 23 });
  });
  it("a short quote that moved with its context is still exact", () => {
    const a = anchorOf("one two three four five six seven", "four");
    const r = resolveTextAnchor("PRE one two three four five six seven", a);
    expect(r).toMatchObject({ state: "exact", start: 18 });
  });
});

describe("no context at all (#1739)", () => {
  const bare = (exact: string) => ({
    kind: "text" as const,
    version: 1,
    exact,
    prefix: "",
    suffix: "",
  });
  it("an unfound quote is orphan, not collapsed at the start", () => {
    expect(
      resolveTextAnchor("Some page text here.", bare("not on the page at all")),
    ).toEqual({ state: "orphan" });
  });
  it("a short quote does not match inside a longer word", () => {
    expect(resolveTextAnchor("the cat sat", bare("he"))).toEqual({
      state: "orphan",
    });
  });
  it("a short quote on word boundaries is still exact", () => {
    expect(resolveTextAnchor("the cat, he sat", bare("he"))).toMatchObject({
      state: "exact",
      start: 9,
      end: 11,
    });
  });
  it("an empty prefix with a suffix sent still means the document start", () => {
    const a = { ...bare("gone words"), suffix: " and the rest" };
    expect(resolveTextAnchor("all of it rewritten", a)).toEqual({
      state: "collapsed",
      at: 0,
    });
  });
});

describe("a weak hit beside its context is still the quote (N1)", () => {
  it("keeps TODO when the line around it was reworded", () => {
    const before = "Shopping list\n- milk\n- eggs\n- TODO: fix login";
    const a = anchorOf(before, "TODO");
    const after =
      "Shopping list\n- milk\n- eggs\n- [ ] TODO fix the login flow";
    const r = resolveTextAnchor(after, a);
    expect(r).toEqual({
      state: "exact",
      start: after.indexOf("TODO"),
      end: after.indexOf("TODO") + 4,
    });
  });
  it("keeps Tuesday when words were added around it", () => {
    const before = "The review was moved to Tuesday at noon in the big room.";
    const a = anchorOf(before, "Tuesday");
    const after =
      "The review was moved to next Tuesday, noon, in the big room.";
    const r = resolveTextAnchor(after, a);
    expect(r).toMatchObject({
      state: "exact",
      start: after.indexOf("Tuesday"),
    });
  });
  it("does not pick the other copy of a word that sits after the located suffix", () => {
    const before = "Status: yes. Owner: yes.";
    const a = anchorOf(before, "yes");
    const r = resolveTextAnchor("Status: no. Owner: yes.", a);
    expect(r.state).not.toBe("exact");
  });
  it("does not pick a later copy when the first was changed", () => {
    const before = "Plan: Q3 revenue grew. Also Q3 revenue fell";
    const a = anchorOf(before, "Q3 revenue");
    const r = resolveTextAnchor(
      "Plan: Q4 revenue grew. Also Q3 revenue fell",
      a,
    );
    expect(r.state).not.toBe("exact");
  });
  it("still refuses a same-word hit far from the located context", () => {
    const before = "Intro. Q3 revenue grew 4%. Later table: Q3 revenue | 12";
    const a = anchorOf(before, "Q3 revenue");
    const after = `Intro. Q4 revenue grew 4%. ${"filler words ".repeat(20)}Later table: Q3 revenue | 12`;
    expect(resolveTextAnchor(after, a).state).not.toBe("exact");
  });
});

describe("empty and weak context (M2)", () => {
  it("an empty prefix does not beat a surviving suffix", () => {
    const doc =
      "Opening sentence of the memo. Rest of the memo follows here, with more.";
    const a = anchorOf(doc, "Opening sentence of the memo.");
    expect(a.prefix).toBe("");
    const heading = `Heading\n${"x".repeat(500)}\n`;
    const after = heading + doc.replace("Opening sentence of the memo.", "");
    const r = resolveTextAnchor(after, a);
    expect(r).toEqual({ state: "collapsed", at: heading.length });
  });
  it("a short probe is taken only when unique", () => {
    const doc =
      "alpha. the quick one jumps on the second beta. gamma. delta on the end";
    const a = anchorOf(doc, "quick one jumps");
    // both sides edited, so only 8-char probes (' on the ') survive, at two places
    const edited = "ZZZ the. QQQ on the second beta. gamma delta on the end";
    const r = resolveTextAnchor(edited, {
      ...a,
      prefix: "xxxxxxxxxxxxxxxx, ok",
      suffix: " on the ",
    });
    expect(r.state).toBe("orphan");
  });
  it("a short probe repeated in the page is resolved by the block line", () => {
    const lines = ["on the a", "on the b", "on the c", "on the d"].join("\n");
    const a = {
      kind: "text" as const,
      version: 1,
      exact: "zzzzzzzzzzzz",
      prefix: "",
      suffix: "on the ",
      block: { line: 3 },
    };
    const r = resolveTextAnchor(lines, a);
    expect(r.state).toBe("collapsed");
    expect(r).toEqual({ state: "collapsed", at: lines.indexOf("on the c") });
  });
});

describe("many anchors on one text (B1)", () => {
  let seed = 99991;
  const rnd = () => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return (seed >>> 0) / 4294967296;
  };
  const make = (n: number) => {
    const w: string[] = [];
    let size = 0;
    while (size < n) {
      const x = Math.floor(rnd() * 36 ** 6).toString(36);
      w.push(x);
      size += x.length + 1;
    }
    return w.join(" ");
  };

  it("200 KB with 100 edited anchors resolves quickly through one resolver", () => {
    const text = make(200_000);
    const anchors = Array.from({ length: 100 }, (_, i) => {
      const at = 1000 + i * 1900;
      return createTextAnchor(text, at, at + 60, 1);
    });
    // edit one character inside each quote
    let edited = text;
    for (let i = 99; i >= 0; i--) {
      const at = 1000 + i * 1900 + 30;
      edited = `${edited.slice(0, at)}#${edited.slice(at + 1)}`;
    }
    const t0 = performance.now();
    const resolve = createTextResolver(edited);
    const out = anchors.map((a) => resolve(a));
    const ms = performance.now() - t0;
    expect(out.every((r) => r.state === "partial")).toBe(true);
    expect(ms).toBeLessThan(3000);
  });

  it("long quotes over the work budget fall back to collapsed instead of stalling", () => {
    const text = make(50_000);
    const a = createTextAnchor(text, 20_000, 21_000, 1);
    const wide = `${text.slice(0, 20_500)}${"#".repeat(2500)}${text.slice(20_500)}`;
    const t0 = performance.now();
    const r = resolveTextAnchor(wide, a);
    expect(performance.now() - t0).toBeLessThan(2000);
    expect(["collapsed", "partial"]).toContain(r.state);
  });
});

describe("performance", () => {
  // Deterministic non-periodic ~1 MB of text (seeded xorshift), so quotes are unique.
  let seed = 2463534242;
  const rnd = () => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return (seed >>> 0) / 4294967296;
  };
  const words: string[] = [];
  let size = 0;
  while (size < 1_000_000) {
    const w = Math.floor(rnd() * 36 ** 6).toString(36);
    words.push(w);
    size += w.length + 1;
  }
  const big = words.join(" ");

  it("resolves in 1 MB of text within a generous bound, in every state", () => {
    const at = 500_000;
    const a = createTextAnchor(big, at, at + 40, 1);
    const lq = createTextAnchor(big, 700_000, 701_000, 1);
    const edit = (text: string, i: number, n: number, rep: string) =>
      text.slice(0, i) + rep + text.slice(i + n);
    const t0 = performance.now();
    expect(resolveTextAnchor(big, a)).toMatchObject({
      state: "exact",
      start: at,
    });
    expect(resolveTextAnchor(edit(big, at + 20, 1, "#"), a).state).toBe(
      "partial",
    );
    expect(resolveTextAnchor(edit(big, at, 40, ""), a)).toEqual({
      state: "collapsed",
      at,
    });
    expect(resolveTextAnchor(edit(big, 700_500, 1, "#"), lq).state).toBe(
      "partial",
    );
    expect(resolveTextAnchor("unrelated ".repeat(100_000), a).state).toBe(
      "orphan",
    );
    expect(performance.now() - t0).toBeLessThan(5000);
  });
});

describe("anchors saved before blocks were separated (#1708)", () => {
  it("keeps the right occurrence when the context straddles a block break", () => {
    const fused = "itemitemitem"; // the old flat text of three <li>item</li>
    const spaced = "item item item"; // the new one
    const anchor = createTextAnchor(fused, 4, 8, 1); // the 2nd item
    expect(anchor.prefix).toBe("item");
    expect(anchor.suffix).toBe("item");
    expect(createTextResolver(spaced)(anchor)).toEqual({
      state: "exact",
      start: 5,
      end: 9,
    });
    const first = createTextAnchor(fused, 0, 4, 1);
    expect(createTextResolver(spaced)(first)).toMatchObject({ start: 0 });
    const third = createTextAnchor(fused, 8, 12, 1);
    expect(createTextResolver(spaced)(third)).toMatchObject({ start: 10 });
  });

  // Hand-made anchors so that one side of the context alone decides. "item"
  // sits three times; only the second is followed/preceded by "b"/"a".
  const at = (text: string, a: { prefix: string; suffix: string }) =>
    createTextResolver(text)({
      kind: "text",
      version: 1,
      exact: "item",
      ...a,
    });

  it("a fused suffix alone picks the occurrence in spaced text", () => {
    expect(
      at("item a item b item c", { prefix: "", suffix: "bitemc" }),
    ).toEqual({ state: "exact", start: 7, end: 11 });
  });

  it("a fused prefix alone picks the occurrence in spaced text", () => {
    expect(at("item a item b item c", { prefix: "itema", suffix: "" })).toEqual(
      {
        state: "exact",
        start: 7,
        end: 11,
      },
    );
  });

  it("a spaced suffix alone picks the occurrence in fused text", () => {
    expect(at("itemaitembitemc", { prefix: "", suffix: " b item c" })).toEqual({
      state: "exact",
      start: 5,
      end: 9,
    });
  });

  it("a spaced prefix alone picks the occurrence in fused text", () => {
    expect(at("itemaitembitemc", { prefix: "item a ", suffix: "" })).toEqual({
      state: "exact",
      start: 5,
      end: 9,
    });
  });
});

describe("a short quote placed by context (#1735)", () => {
  it("an anchor {exact:'j', prefix, suffix} from one of many occurrences resolves to that one, not the first", () => {
    const text = Array.from(
      { length: 12 },
      (_, n) => `step ${n}: i pops j then k${n}`,
    ).join(". ");
    let at = -1;
    for (let k = 0; k <= 7; k++) at = text.indexOf("j", at + 1);
    const a = anchorOf(text, "j", 7);
    expect(a.prefix.length).toBeGreaterThan(0);
    expect(a.suffix.length).toBeGreaterThan(0);
    // The server keeps the live page's context, cut to 32 each side.
    const kept = {
      ...a,
      prefix: a.prefix.slice(-32),
      suffix: a.suffix.slice(0, 32),
    };
    expect(resolveTextAnchor(text, kept)).toEqual({
      state: "exact",
      start: at,
      end: at + 1,
    });
    expect(text.indexOf("j")).not.toBe(at);
  });
});

describe("partial-match work per resolve pass (#1735)", () => {
  it("500 anchors of 1000 unfound chars: the first get partial, those past the total budget collapse", () => {
    let seed = 12345;
    const rnd = (n: number) => {
      let s = "";
      for (let i = 0; i < n; i++) {
        seed = (seed * 1103515245 + 12345) & 0x7fffffff;
        s += String.fromCharCode(97 + ((seed >> 8) % 26));
      }
      return s;
    };
    const parts: string[] = [];
    const anchors: Parameters<typeof resolveTextAnchor>[1][] = [];
    for (let i = 0; i < 500; i++) {
      const prefix = rnd(32);
      const piece = rnd(400);
      parts.push(prefix, piece, rnd(300), " ");
      anchors.push({
        kind: "text",
        version: 1,
        exact: piece + rnd(600),
        prefix,
        suffix: "",
      });
    }
    const resolve = createTextResolver(parts.join(""));
    const states = anchors.map((a) => resolve(a).state);
    expect(states.slice(0, 4).every((s) => s === "partial")).toBe(true);
    expect(states.slice(-100).every((s) => s === "collapsed")).toBe(true);
    expect(states.filter((s) => s === "partial").length).toBeLessThan(20);
    expect(states.every((s) => s === "partial" || s === "collapsed")).toBe(
      true,
    );
  });
});

describe("Yjs anchor encoding and response preservation", () => {
  const text = { kind: "text", version: 1, exact: "a", prefix: "", suffix: "" };
  it("preserves Yjs positions on forward-compatible responses", () => {
    const yjs = { from: "AQdkZWZhdWx0AA==", to: "AQdkZWZhdWx0AA==" };
    expect(
      anchorResponseSchema.parse({ ...text, yjs, future: "strip" }),
    ).toEqual({ ...text, yjs });
    expect(anchorSchema.parse({ ...text, yjs })).toEqual({ ...text, yjs });
  });
  it.each(["not base64", "AA", "A===", "AB==", "====", "", "A".repeat(260)])(
    "rejects invalid encoding %s",
    (value) => {
      expect(
        anchorSchema.safeParse({ ...text, yjs: { from: value, to: value } })
          .success,
      ).toBe(false);
    },
  );
});

describe("optional blockId on text anchors (#3999)", () => {
  it("omits blockId when absent so serialized anchors stay identical", () => {
    const a = createTextAnchor(DOC, 4, 9, 1);
    expect("blockId" in a).toBe(false);
    expect(anchorSchema.parse(a)).toEqual(a);
    expect(anchorResponseSchema.parse(a)).toEqual(a);
  });

  it("accepts valid blockId across anchor schemas and createTextAnchor", () => {
    for (const blockId of [
      "sec-pricing",
      "oa-b-pricing-p-1",
      "ns:block.v2_0-a",
      "a".repeat(96),
    ]) {
      const a = createTextAnchor(DOC, 4, 9, 1, undefined, blockId);
      expect(a.blockId).toBe(blockId);
      expect(anchorSchema.parse(a)).toEqual(a);
      expect(anchorResponseSchema.parse(a)).toEqual(a);
      expect(anchorInputSchema.parse(a)).toEqual(a);
      const { version: _v, ...sel } = a;
      expect(selectionAnchorSchema.parse(sel)).toEqual(sel);
    }
  });

  it("rejects unsafe or invalid blockId values", () => {
    const base = createTextAnchor(DOC, 4, 9, 1);
    for (const bad of [
      "",
      "has space",
      '"><script>alert(1)</script>',
      'foo"]',
      "bad/slash",
      "a".repeat(97),
    ]) {
      expect(anchorSchema.safeParse({ ...base, blockId: bad }).success).toBe(
        false,
      );
      expect(
        anchorInputSchema.safeParse({ ...base, blockId: bad }).success,
      ).toBe(false);
      // createTextAnchor silently drops invalid blockIds.
      const built = createTextAnchor(DOC, 4, 9, 1, undefined, bad);
      expect("blockId" in built).toBe(false);
    }
  });

  it("accepts 'block' position state in comment.positions protocol messages", () => {
    const parsed = parseArtifactMessage({
      oa: 1,
      nonce: "n".repeat(16),
      type: "comment.positions",
      positions: [{ id: "t1", state: "block", top: 120 }],
    });
    expect(parsed).not.toBeNull();
    expect(
      parsed?.type === "comment.positions" ? parsed.positions[0]?.state : null,
    ).toBe("block");
  });
});
