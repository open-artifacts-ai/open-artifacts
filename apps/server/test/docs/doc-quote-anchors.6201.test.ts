// #6201: Quote-only Doc comment anchor validation against live DocRoom
// (and pinned older Doc versions) + server-side Yjs RelativePosition stamping.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import {
  docFragment,
  docToYXmlFragment,
  markdownToDoc,
  resolvePosition,
  yXmlFragmentToDoc,
} from "@oa/doc-schema";
import { type Member, newId, R, type TextAnchor } from "@oa/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { createApp } from "../../src/app.js";
import { createPat } from "../../src/auth/pat.js";
import {
  findDocQuote,
  resolveDocQuoteAnchor,
} from "../../src/docs/quote-anchor.js";
import { type DocRoom, MAX_PENDING_QUOTES } from "../../src/docs/room.js";
import { editDoc } from "../../src/services/doc-edit.js";
import { DOC_SWITCH } from "../../src/services/doc-switch.js";
import { putShare } from "../../src/services/shares.js";
import { getUser } from "../../src/services/users.js";
import { api, errOf, login } from "../helpers.js";
import {
  close as mcpClose,
  connect as mcpConnect,
  textOf,
  tool,
} from "../mcp-helpers.js";

const app = createApp();
const tag = newId().slice(0, 6).toLowerCase();
let owner: { cookie: string; userId: string; member: Member };
let viewer: { cookie: string; userId: string; member: Member; email: string };
let ownerPat: string;

const savedDocSwitch = DOC_SWITCH.creation;
DOC_SWITCH.creation = true;
const savedPlan = (env as { PLAN?: string }).PLAN;

beforeAll(async () => {
  (env as { PLAN?: string }).PLAN = "paid";
  const o = await login(`dq-o-${tag}@x.com`);
  const v = await login(`dq-v-${tag}@x.com`);
  const om = await getUser(env, o.userId);
  const vm = await getUser(env, v.userId);
  if (!om || !vm) throw new Error("no user");
  owner = { ...o, member: om };
  viewer = { ...v, member: vm, email: `dq-v-${tag}@x.com` };
  ownerPat = (await createPat(env, owner.userId, "Quote Bot")).token;
});

afterAll(() => {
  (env as { PLAN?: string }).PLAN = savedPlan;
  DOC_SWITCH.creation = savedDocSwitch;
});

function fromBase64(b64: string): Uint8Array {
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}

function must<T>(value: T | null | undefined, label = "value"): T {
  if (value === null || value === undefined) {
    throw new Error(`Expected ${label} to be defined`);
  }
  return value;
}

function makeDocPair(md: string) {
  const pm = markdownToDoc(md).doc;
  const ydoc = new Y.Doc();
  const frag = docFragment(ydoc);
  docToYXmlFragment(pm, frag);
  return { pm, ydoc, frag };
}

async function createDoc(content: string) {
  const r = await api(app, R.artifacts, owner.cookie, {
    method: "POST",
    body: { title: "Doc Quote Test", format: "doc", content },
  });
  expect(r.status).toBe(201);
  const { id } = (await r.json()) as { id: string };
  await putShare(env, owner.member, id, {
    email: viewer.email,
    role: "viewer",
  });
  const ns = env.DOC_ROOM;
  if (!ns) throw new Error("DOC_ROOM unbound");
  const stub = ns.get(ns.idFromName(id));
  await runInDurableObject(stub, (room: DocRoom) => {
    room.budgetCap = 1_000_000;
  });
  return { id, stub };
}

describe("quote-anchor pure ProseMirror/Yjs resolution (#6201)", () => {
  it("resolves single-paragraph quotes and stamps canonical context + Yjs positions", () => {
    const { pm, ydoc, frag } = makeDocPair(
      "Intro line.\n\nAlpha target omega in the middle.\n\nOutro line.",
    );
    try {
      const resolved = must(
        resolveDocQuoteAnchor(pm, ydoc, frag, {
          exact: "target",
          prefix: "",
          suffix: "",
        }),
        "resolved quote",
      );
      expect(resolved.exact).toBe("target");
      expect(resolved.prefix).toBe("Intro line.\nAlpha ");
      expect(resolved.suffix).toBe(" omega in the middle.\nOutro line");
      const a = must(
        resolvePosition(
          pm,
          ydoc,
          frag,
          Y.decodeRelativePosition(fromBase64(resolved.yjs.from)),
        ),
        "from pos",
      );
      const b = must(
        resolvePosition(
          pm,
          ydoc,
          frag,
          Y.decodeRelativePosition(fromBase64(resolved.yjs.to)),
        ),
        "to pos",
      );
      expect(pm.textBetween(a, b, "\n")).toBe("target");
    } finally {
      ydoc.destroy();
    }
  });

  it("handles inline formatting, multi-block, GFM tables, and code blocks", () => {
    const md = [
      "# Overview",
      "",
      "Check **bold text** and `inline code` with [a link](https://example.com).",
      "",
      "| Metric | Value |",
      "| --- | --- |",
      "| Latency | 42ms |",
      "",
      "```ts",
      "const first = 1;",
      "const second = 2;",
      "```",
    ].join("\n");
    const { pm, ydoc, frag } = makeDocPair(md);
    try {
      const inline = must(
        resolveDocQuoteAnchor(pm, ydoc, frag, {
          exact: "bold text and inline code with a link",
        }),
        "inline quote",
      );
      expect(inline.exact).toBe("bold text and inline code with a link");

      // Multi-block quote copied from Markdown with blank line (\n\n) normalizes to \n.
      const multi = must(
        resolveDocQuoteAnchor(pm, ydoc, frag, {
          exact: "Overview\n\nCheck bold text",
        }),
        "multi-block quote",
      );
      expect(multi.exact).toBe("Overview\nCheck bold text");

      const tableCell = must(
        resolveDocQuoteAnchor(pm, ydoc, frag, {
          exact: "42ms",
          prefix: "Latency\n",
        }),
        "table cell quote",
      );
      expect(tableCell.exact).toBe("42ms");

      const code = must(
        resolveDocQuoteAnchor(pm, ydoc, frag, {
          exact: "const first = 1;\nconst second = 2;",
        }),
        "code block quote",
      );
      expect(code.exact).toBe("const first = 1;\nconst second = 2;");

      // Every resolved yjs pair round-trips cleanly.
      for (const r of [inline, multi, tableCell, code]) {
        const a = must(
          resolvePosition(
            pm,
            ydoc,
            frag,
            Y.decodeRelativePosition(fromBase64(r.yjs.from)),
          ),
          "from pos",
        );
        const b = must(
          resolvePosition(
            pm,
            ydoc,
            frag,
            Y.decodeRelativePosition(fromBase64(r.yjs.to)),
          ),
          "to pos",
        );
        expect(pm.textBetween(a, b, "\n")).toBe(r.exact);
      }
    } finally {
      ydoc.destroy();
    }
  });

  it("keeps Yjs range pinned when text is inserted immediately before and after the quote", () => {
    const { pm, ydoc, frag } = makeDocPair("Ship it on Friday.");
    try {
      const resolved = must(
        resolveDocQuoteAnchor(pm, ydoc, frag, {
          exact: "Friday.",
        }),
        "resolved quote",
      );

      // Insert text at the very start AND append text right after the end of the paragraph.
      const yPara = frag.get(0) as Y.XmlElement;
      const yText = yPara.get(0) as Y.XmlText;
      yText.insert(0, "URGENT: ");
      yText.insert(yText.length, " (confirmed)");

      const updatedPm = yXmlFragmentToDoc(frag);
      const a = must(
        resolvePosition(
          updatedPm,
          ydoc,
          frag,
          Y.decodeRelativePosition(fromBase64(resolved.yjs.from)),
        ),
        "updated from",
      );
      const b = must(
        resolvePosition(
          updatedPm,
          ydoc,
          frag,
          Y.decodeRelativePosition(fromBase64(resolved.yjs.to)),
        ),
        "updated to",
      );
      expect(updatedPm.textBetween(a, b, "\n")).toBe("Friday.");
    } finally {
      ydoc.destroy();
    }
  });

  it("disambiguates duplicate quotes via prefix and suffix and never splits surrogate pairs", () => {
    const { pm, ydoc } = makeDocPair(
      `${"🚀".repeat(20)}First foo here.\n\nSecond foo there.${"🎉".repeat(20)}`,
    );
    try {
      const first = must(
        findDocQuote(pm, {
          exact: "foo",
          prefix: "First ",
          suffix: " here.",
        }),
        "first match",
      );
      const second = must(
        findDocQuote(pm, {
          exact: "foo",
          prefix: "Second ",
          suffix: " there.",
        }),
        "second match",
      );
      expect(second.from).toBeGreaterThan(first.to);

      // Markdown `\n\n` prefix across blocks still disambiguates the second occurrence.
      const mdDoc = markdownToDoc(
        "First section.\n\nrepeated\n\nSecond section.\n\nrepeated",
      ).doc;
      const firstCrossBlock = must(
        findDocQuote(mdDoc, {
          exact: "repeated",
          prefix: "First section.\n\n",
        }),
        "first cross-block match",
      );
      const secondCrossBlock = must(
        findDocQuote(mdDoc, {
          exact: "repeated",
          prefix: "Second section.\n\n",
        }),
        "second cross-block match",
      );
      expect(secondCrossBlock.from).toBeGreaterThan(firstCrossBlock.to);
      expect(secondCrossBlock.prefix).toBe(
        "First section.\nrepeated\nSecond section.\n".slice(-32),
      );

      // Empty prefix/suffix around emoji context must never emit lone surrogates.
      const hasLoneSurrogate = (s: string) =>
        /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(
          s,
        );
      const noCtx = must(findDocQuote(pm, { exact: "First" }), "noCtx match");
      expect(hasLoneSurrogate(noCtx.prefix)).toBe(false);
      expect(hasLoneSurrogate(noCtx.suffix)).toBe(false);

      // Nonexistent and whitespace-only quotes return null.
      expect(findDocQuote(pm, { exact: "missing phrase" })).toBeNull();
      expect(findDocQuote(pm, { exact: "   \n  " })).toBeNull();
    } finally {
      ydoc.destroy();
    }
  });

  it("locates contextual matches past 512 repeated occurrences and rejects unresolved truncated scans", () => {
    const repeated = `${"foo ".repeat(512)}unique foo here`;
    const { pm, ydoc, frag } = makeDocPair(repeated);
    try {
      // Exact contextual match past occurrence #512 resolves to the real tail match.
      const matched = must(
        findDocQuote(pm, {
          exact: "foo",
          prefix: "unique ",
          suffix: " here",
        }),
        "tail contextual match",
      );
      expect(matched.from).toBeGreaterThan(512 * 4);
      expect(matched.prefix).toBe("unique ");
      expect(matched.suffix).toBe(" here");

      // Also verify Yjs relative position stamping points to occurrence #513.
      const resolved = must(
        resolveDocQuoteAnchor(pm, ydoc, frag, {
          exact: "foo",
          prefix: "unique ",
          suffix: " here",
        }),
        "resolved tail match",
      );
      const a = must(
        resolvePosition(
          pm,
          ydoc,
          frag,
          Y.decodeRelativePosition(fromBase64(resolved.yjs.from)),
        ),
        "tail from pos",
      );
      expect(a).toBe(matched.from);

      // Prefix-only and suffix-only contextual lookups past #512 also resolve.
      const byPrefix = must(
        findDocQuote(pm, { exact: "foo", prefix: "unique " }),
        "tail prefix match",
      );
      expect(byPrefix.from).toBe(matched.from);
      const bySuffix = must(
        findDocQuote(pm, { exact: "foo", suffix: " here" }),
        "tail suffix match",
      );
      expect(bySuffix.from).toBe(matched.from);

      // Cross-block Markdown `\n\n` context past #512 resolves via Pass 2 contextual lookup.
      const crossBlockMd = `${"foo ".repeat(512)}\n\nunique\n\nfoo\n\nhere`;
      const crossPm = markdownToDoc(crossBlockMd).doc;
      const crossMatch = must(
        findDocQuote(crossPm, {
          exact: "foo",
          prefix: "unique\n\n",
          suffix: "\n\nhere",
        }),
        "cross-block tail match",
      );
      expect(crossMatch.from).toBeGreaterThan(512 * 4);

      // Unresolved context over >512 candidates refuses rather than silently stamping #1.
      expect(
        findDocQuote(pm, {
          exact: "foo",
          prefix: "nonexistent ",
          suffix: " missing",
        }),
      ).toBeNull();
    } finally {
      ydoc.destroy();
    }
  });

  it("preserves whitespace-only prefix/suffix constraints across truncated scans (Codex R2)", () => {
    // Repro 1: `"xfoo ".repeat(512) + "\n\nfoo"` with whitespace-only prefix `"\n\n"`.
    const prePair = makeDocPair(`${"xfoo ".repeat(512)}\n\nfoo`);
    try {
      const resolved = must(
        resolveDocQuoteAnchor(prePair.pm, prePair.ydoc, prePair.frag, {
          exact: "foo",
          prefix: "\n\n",
          suffix: "",
        }),
        "whitespace-only prefix tail match",
      );
      const a = must(
        resolvePosition(
          prePair.pm,
          prePair.ydoc,
          prePair.frag,
          Y.decodeRelativePosition(fromBase64(resolved.yjs.from)),
        ),
        "tail from",
      );
      const b = must(
        resolvePosition(
          prePair.pm,
          prePair.ydoc,
          prePair.frag,
          Y.decodeRelativePosition(fromBase64(resolved.yjs.to)),
        ),
        "tail to",
      );
      expect(a).toBeGreaterThan(512 * 5);
      expect(b - a).toBe(3);
      expect(prePair.pm.textBetween(a, b, "\n")).toBe("foo");
      expect(resolved.prefix.endsWith("\n")).toBe(true);
    } finally {
      prePair.ydoc.destroy();
    }

    // Repro 2: `"fooX ".repeat(512) + "foo\n\nend"` with whitespace-only suffix `"\n\n"`.
    const sufPair = makeDocPair(`${"fooX ".repeat(512)}foo\n\nend`);
    try {
      const resolved = must(
        resolveDocQuoteAnchor(sufPair.pm, sufPair.ydoc, sufPair.frag, {
          exact: "foo",
          prefix: "",
          suffix: "\n\n",
        }),
        "whitespace-only suffix tail match",
      );
      const a = must(
        resolvePosition(
          sufPair.pm,
          sufPair.ydoc,
          sufPair.frag,
          Y.decodeRelativePosition(fromBase64(resolved.yjs.from)),
        ),
        "suffix tail from",
      );
      const b = must(
        resolvePosition(
          sufPair.pm,
          sufPair.ydoc,
          sufPair.frag,
          Y.decodeRelativePosition(fromBase64(resolved.yjs.to)),
        ),
        "suffix tail to",
      );
      expect(a).toBeGreaterThan(512 * 5);
      expect(sufPair.pm.textBetween(a, b, "\n")).toBe("foo");
      expect(resolved.suffix.startsWith("\n")).toBe(true);
    } finally {
      sufPair.ydoc.destroy();
    }

    // Unresolved whitespace-only prefix/suffix on >512 repeats rejects rather than stamping #1.
    const noBreakPre = markdownToDoc("xfoo ".repeat(513)).doc;
    expect(
      findDocQuote(noBreakPre, { exact: "foo", prefix: "\n\n" }),
    ).toBeNull();
    const noBreakSuf = markdownToDoc("fooX ".repeat(513)).doc;
    expect(
      findDocQuote(noBreakSuf, { exact: "foo", suffix: "\n\n" }),
    ).toBeNull();
    // Malformed lone-surrogate context over >512 repeats also rejects rather than stamping #1.
    expect(
      findDocQuote(noBreakPre, { exact: "foo", prefix: "\ude80" }),
    ).toBeNull();
  });

  it("rejects split/lone UTF-16 surrogate quotes and regenerates malformed prefix/suffix context", () => {
    const { pm, ydoc, frag } = makeDocPair("🚀target🎉");
    const hasLoneSurrogate = (s: string) =>
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(
        s,
      );
    try {
      // Half-emoji `exact` quotes (lone low or high surrogates) must be rejected.
      expect(findDocQuote(pm, { exact: "\ude80target" })).toBeNull();
      expect(findDocQuote(pm, { exact: "target\ud83c" })).toBeNull();
      expect(
        resolveDocQuoteAnchor(pm, ydoc, frag, { exact: "\ude80target" }),
      ).toBeNull();

      // Valid `exact` with malformed lone-surrogate `prefix`/`suffix` must regenerate clean context.
      const clean = must(
        resolveDocQuoteAnchor(pm, ydoc, frag, {
          exact: "target",
          prefix: "\ude80",
          suffix: "\ud83c",
        }),
        "regenerated surrogate context",
      );
      expect(clean.exact).toBe("target");
      expect(clean.prefix).toBe("🚀");
      expect(clean.suffix).toBe("🎉");
      expect(hasLoneSurrogate(clean.prefix)).toBe(false);
      expect(hasLoneSurrogate(clean.suffix)).toBe(false);
    } finally {
      ydoc.destroy();
    }
  });
});

describe("DocRoom.resolveQuote coalescing and rate guard (#6201)", () => {
  it("coalesces concurrent resolveQuote and matchesQuote calls onto a single loadDoc and enforces caps", async () => {
    const ns = env.DOC_ROOM;
    if (!ns) throw new Error("DOC_ROOM unbound");
    const stub = ns.get(ns.idFromName(newId()));

    const ydoc = new Y.Doc();
    let fromBytes: Uint8Array;
    let toBytes: Uint8Array;
    try {
      docToYXmlFragment(
        markdownToDoc("Hello collaborative world").doc,
        docFragment(ydoc),
      );
      const frag = docFragment(ydoc);
      const para = frag.get(0) as Y.XmlElement;
      const text = para.get(0) as Y.XmlText;
      fromBytes = Y.encodeRelativePosition(
        Y.createRelativePositionFromTypeIndex(text, 6),
      );
      toBytes = Y.encodeRelativePosition(
        Y.createRelativePositionFromTypeIndex(text, 19),
      );
      const update = Y.encodeStateAsUpdate(ydoc);
      await runInDurableObject(stub, (_room: DocRoom, state) => {
        state.storage.sql.exec(
          "INSERT INTO updates (data, at) VALUES (?, 1)",
          update,
        );
      });
    } finally {
      ydoc.destroy();
    }

    const res = await runInDurableObject(stub, async (r: DocRoom) => {
      const [r1, r2, r3, m1] = await Promise.all([
        r.resolveQuote("collaborative", "", "", "u:a1"),
        r.resolveQuote("world", "collaborative ", "", "u:a2"),
        r.resolveQuote("does not exist", "", "", "u:a3"),
        r.matchesQuote(fromBytes, toBytes, "collaborative", "u:a4"),
      ]);
      const loadsAfterBatch = r.docLoads;

      r.budgetCap = 2;
      const b1 = await r.resolveQuote("Hello", "", "", "u:spam");
      const b2 = await r.resolveQuote("Hello", "", "", "u:spam");
      const b3 = await r.resolveQuote("Hello", "", "", "u:spam");

      r.budgetCap = 1000;
      const burst = await Promise.all(
        Array.from({ length: MAX_PENDING_QUOTES + 4 }, (_, i) =>
          r.resolveQuote("Hello", "", "", `u:burst-${i}`),
        ),
      );
      return {
        r1,
        r2,
        r3,
        m1,
        loadsAfterBatch,
        b1: b1 !== null,
        b2: b2 !== null,
        b3: b3 !== null,
        burstAccepted: burst.filter((v) => v !== null).length,
        burstRejected: burst.filter((v) => v === null).length,
      };
    });

    expect(res.r1?.exact).toBe("collaborative");
    expect(res.r1?.yjs.from).toBeTruthy();
    expect(res.r1?.yjs.to).toBeTruthy();
    expect(res.r2?.exact).toBe("world");
    expect(res.r2?.prefix).toBe("collaborative ");
    expect(res.r3).toBeNull();
    expect(res.m1).toBe(true);
    expect(res.loadsAfterBatch).toBe(1);
    expect(res.b1).toBe(true);
    expect(res.b2).toBe(true);
    expect(res.b3).toBe(false);
    expect(res.burstAccepted).toBe(MAX_PENDING_QUOTES);
    expect(res.burstRejected).toBe(4);
  });
});

describe("REST + MCP quote-only Doc comment anchors (#6201)", () => {
  it("stamps Yjs positions on REST quote-only Doc comments and survives edit_doc edits before and around the quote", async () => {
    const doc = await createDoc(
      "# Launch Plan\n\nAlpha target sentence in the plan.\n\nFinal wrap-up.",
    );

    const res = await api(app, R.comments(doc.id), owner.cookie, {
      method: "POST",
      body: {
        body: "Anchor on target sentence",
        anchor: {
          kind: "text",
          exact: "target sentence",
          prefix: "",
          suffix: "",
          blockId: "sec-1",
        },
      },
    });
    expect(res.status).toBe(201);
    const created = (await res.json()) as {
      id: string;
      anchor: TextAnchor;
    };
    expect(created.anchor.kind).toBe("text");
    expect(created.anchor.exact).toBe("target sentence");
    expect(created.anchor.prefix).toBe("Launch Plan\nAlpha ");
    expect(created.anchor.suffix).toBe(" in the plan.\nFinal wrap-up.");
    expect(created.anchor.blockId).toBe("sec-1");
    expect(created.anchor.yjs?.from).toBeTruthy();
    expect(created.anchor.yjs?.to).toBeTruthy();

    // Verify stored anchor via GET list endpoint as well.
    const listRes = await api(app, R.comments(doc.id), owner.cookie);
    expect(listRes.status).toBe(200);
    const listed = (await listRes.json()) as {
      threads: { id: string; anchor: TextAnchor }[];
    };
    const storedAnchor = must(
      listed.threads.find((t) => t.id === created.id)?.anchor,
      "stored anchor",
    );
    const storedYjs = must(storedAnchor.yjs, "stored yjs");
    expect(storedYjs).toEqual(created.anchor.yjs);

    // Apply edit_doc edits BEFORE the paragraph, BEFORE the quote in the same
    // paragraph, and AFTER the quote in the same paragraph.
    const editedBeforePara = await editDoc(env, owner.member, null, doc.id, {
      ops: [
        { op: "insert", at: "start", markdown: "Preamble added before.\n" },
      ],
    });
    expect(editedBeforePara.version).toBeGreaterThanOrEqual(1);

    await editDoc(env, owner.member, null, doc.id, {
      ops: [{ op: "replace", quote: "Alpha ", with: "Updated lead-in: " }],
    });

    await editDoc(env, owner.member, null, doc.id, {
      ops: [
        {
          op: "replace",
          quote: " in the plan.",
          with: " after surrounding edits.",
        },
      ],
    });

    // Stored Yjs relative positions must still resolve to "target sentence" in the live DocRoom!
    const stillMatches = await doc.stub.matchesQuote(
      fromBase64(storedYjs.from),
      fromBase64(storedYjs.to),
      storedAnchor.exact,
      `u:${owner.userId}`,
    );
    expect(stillMatches).toBe(true);

    // Now replace the quoted text itself and verify matchesQuote detects the change.
    await editDoc(env, owner.member, null, doc.id, {
      ops: [{ op: "replace", quote: "target sentence", with: "rewritten" }],
    });
    const afterRewrite = await doc.stub.matchesQuote(
      fromBase64(storedYjs.from),
      fromBase64(storedYjs.to),
      storedAnchor.exact,
      `u:${owner.userId}`,
    );
    expect(afterRewrite).toBe(false);

    // Quoting unsaved live text from edit_doc (before saveVersion) succeeds and stamps Yjs.
    const unsavedRes = await api(app, R.comments(doc.id), owner.cookie, {
      method: "POST",
      body: {
        body: "Anchor on unsaved live edit",
        anchor: {
          kind: "text",
          exact: "rewritten",
          prefix: "",
          suffix: "",
        },
      },
    });
    expect(unsavedRes.status).toBe(201);
    const unsaved = (await unsavedRes.json()) as { anchor: TextAnchor };
    expect(unsaved.anchor.yjs?.from).toBeTruthy();
    expect(unsaved.anchor.yjs?.to).toBeTruthy();
  });

  it("rejects nonexistent quotes on REST with 400 invalid_anchor without storing an orphan thread", async () => {
    const doc = await createDoc("# Notes\n\nOnly real prose lives here.");

    const bad = await api(app, R.comments(doc.id), owner.cookie, {
      method: "POST",
      body: {
        body: "Commenting on phantom text",
        anchor: {
          kind: "text",
          exact: "completely nonexistent quote",
          prefix: "",
          suffix: "",
        },
      },
    });
    expect(bad.status).toBe(400);
    expect((await errOf(bad)).code).toBe("invalid_anchor");

    const listRes = await api(app, R.comments(doc.id), owner.cookie);
    const listed = (await listRes.json()) as { threads: unknown[] };
    expect(listed.threads).toHaveLength(0);
  });

  it("disambiguates duplicate quotes via prefix/suffix and stamps Yjs for the chosen occurrence", async () => {
    const doc = await createDoc("First foo here.\n\nSecond foo there.");

    const res = await api(app, R.comments(doc.id), owner.cookie, {
      method: "POST",
      body: {
        body: "Second occurrence",
        anchor: {
          kind: "text",
          exact: "foo",
          prefix: "Second ",
          suffix: " there.",
        },
      },
    });
    expect(res.status).toBe(201);
    const created = (await res.json()) as { anchor: TextAnchor };
    expect(created.anchor.prefix).toBe("Second ");
    expect(created.anchor.suffix).toBe(" there.");
    const yjs = must(created.anchor.yjs, "stamped yjs");

    // Mutate only the FIRST "foo" via edit_doc -> stamped yjs on the SECOND "foo" must still match!
    await editDoc(env, owner.member, null, doc.id, {
      ops: [{ op: "replace", quote: "First foo", with: "First bar" }],
    });
    const stillMatchesSecond = await doc.stub.matchesQuote(
      fromBase64(yjs.from),
      fromBase64(yjs.to),
      "foo",
      `u:${owner.userId}`,
    );
    expect(stillMatchesSecond).toBe(true);

    // Mutate the SECOND "foo" -> now stamped yjs must no longer match!
    await editDoc(env, owner.member, null, doc.id, {
      ops: [{ op: "replace", quote: "Second foo", with: "Second baz" }],
    });
    const afterMutatingSecond = await doc.stub.matchesQuote(
      fromBase64(yjs.from),
      fromBase64(yjs.to),
      "foo",
      `u:${owner.userId}`,
    );
    expect(afterMutatingSecond).toBe(false);
  });

  it("validates and stamps quote-only Doc comments via MCP add_comment and rejects nonexistent quotes", async () => {
    const doc = await createDoc(
      "# Spec\n\nMCP agents quote exact Doc passages cleanly.",
    );
    const client = await mcpConnect(ownerPat);
    try {
      const okRes = await tool(client, "add_comment", {
        id: doc.id,
        body: "Good spec sentence",
        verbose: true,
        anchor: {
          kind: "text",
          exact: "exact Doc passages",
          prefix: "",
          suffix: "",
        },
      });
      expect(okRes.isError).not.toBe(true);
      const okData = okRes.structuredContent as {
        thread: { id: string; anchor: TextAnchor };
      };
      expect(okData.thread.anchor.kind).toBe("text");
      expect(okData.thread.anchor.exact).toBe("exact Doc passages");
      expect(okData.thread.anchor.prefix).toBe("Spec\nMCP agents quote ");
      expect(okData.thread.anchor.suffix).toBe(" cleanly.");
      const mcpYjs = must(okData.thread.anchor.yjs, "mcp yjs");

      // Apply edit_doc before the quote and verify the MCP-created yjs anchor survives.
      await editDoc(env, owner.member, null, doc.id, {
        ops: [{ op: "replace", quote: "MCP agents", with: "All agents" }],
      });
      expect(
        await doc.stub.matchesQuote(
          fromBase64(mcpYjs.from),
          fromBase64(mcpYjs.to),
          "exact Doc passages",
          `u:${owner.userId}`,
        ),
      ).toBe(true);

      // Nonexistent quote via MCP add_comment must fail cleanly.
      const badRes = await tool(client, "add_comment", {
        id: doc.id,
        body: "This quote is fabricated",
        anchor: {
          kind: "text",
          exact: "fabricated text not in doc",
          prefix: "",
          suffix: "",
        },
      });
      expect(badRes.isError).toBe(true);
      expect(textOf(badRes)).toContain("Live quote unavailable or changed");
    } finally {
      await mcpClose(client);
    }
  });

  it("validates pinned older versions against that snapshot without stamping live Yjs positions", async () => {
    const doc = await createDoc("# Draft\n\nOriginal v1 sentence here.");

    // Edit and save v2 so v1 is a pinned older version.
    await editDoc(env, owner.member, null, doc.id, {
      ops: [
        {
          op: "replace",
          quote: "Original v1 sentence here.",
          with: "Updated v2 sentence here.",
        },
      ],
    });
    const saved = await doc.stub.saveVersion({
      name: "v2",
      by: { kind: "person", key: owner.userId, userId: owner.userId },
    });
    expect("version" in saved && saved.version).toBe(2);

    // Pinned v1 quote that existed in v1 succeeds WITHOUT live yjs positions.
    const v1Ok = await api(app, R.comments(doc.id), owner.cookie, {
      method: "POST",
      body: {
        body: "Commenting on historical v1",
        anchor: {
          kind: "text",
          version: 1,
          exact: "Original v1 sentence",
          prefix: "",
          suffix: "",
        },
      },
    });
    expect(v1Ok.status).toBe(201);
    const v1Thread = (await v1Ok.json()) as { anchor: TextAnchor };
    expect(v1Thread.anchor.version).toBe(1);
    expect(v1Thread.anchor.exact).toBe("Original v1 sentence");
    expect(v1Thread.anchor.prefix).toBe("Draft\n");
    expect(v1Thread.anchor.suffix).toBe(" here.");
    expect(v1Thread.anchor.yjs).toBeUndefined();

    // Pinned v1 quote naming text that only exists in v2 is rejected with invalid_anchor.
    const v1Missing = await api(app, R.comments(doc.id), owner.cookie, {
      method: "POST",
      body: {
        body: "Wrong version quote",
        anchor: {
          kind: "text",
          version: 1,
          exact: "Updated v2 sentence",
          prefix: "",
          suffix: "",
        },
      },
    });
    expect(v1Missing.status).toBe(400);
    expect((await errOf(v1Missing)).code).toBe("invalid_anchor");

    // Current/live version quoting removed v1 text is rejected with invalid_anchor.
    const liveOld = await api(app, R.comments(doc.id), owner.cookie, {
      method: "POST",
      body: {
        body: "Stale live quote",
        anchor: {
          kind: "text",
          exact: "Original v1 sentence",
          prefix: "",
          suffix: "",
        },
      },
    });
    expect(liveOld.status).toBe(400);
    expect((await errOf(liveOld)).code).toBe("invalid_anchor");

    // Current/live version quoting v2 text succeeds WITH live yjs positions.
    const liveOk = await api(app, R.comments(doc.id), owner.cookie, {
      method: "POST",
      body: {
        body: "Current v2 quote",
        anchor: {
          kind: "text",
          exact: "Updated v2 sentence",
          prefix: "",
          suffix: "",
        },
      },
    });
    expect(liveOk.status).toBe(201);
    const liveThread = (await liveOk.json()) as { anchor: TextAnchor };
    expect(liveThread.anchor.version).toBe(2);
    expect(liveThread.anchor.yjs?.from).toBeTruthy();
    expect(liveThread.anchor.yjs?.to).toBeTruthy();

    // Nonexistent future version keeps 422 anchor_not_in_version.
    const missingVer = await api(app, R.comments(doc.id), owner.cookie, {
      method: "POST",
      body: {
        body: "Future version",
        anchor: {
          kind: "text",
          version: 99,
          exact: "Updated v2 sentence",
          prefix: "",
          suffix: "",
        },
      },
    });
    expect(missingVer.status).toBe(422);
    expect((await errOf(missingVer)).code).toBe("anchor_not_in_version");
  });
});
