import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  displayKind,
  excerptOf,
  lateDeliveredText,
  linkedLiveNamespace,
  movedName,
  receiptText,
  rosterText,
  selfText,
  unconfirmedText,
} from "../src/copy.ts";

const Q = "Can you regenerate the API reference pag…";
const TRANSCRIPT = readFileSync(
  new URL("../../bus-cli/design/transcript.md", import.meta.url),
  "utf8",
).replace(/\r\n/g, "\n");

/** The transcript's Receipts code blocks, colour tags removed, one string per notice. */
function transcriptNotices(): string[] {
  const section =
    (TRANSCRIPT.split("\n## Receipts")[1] ?? "").split("\n## ")[0] ?? "";
  const blocks = [...section.matchAll(/```\n([\s\S]*?)```/g)].map((m) => m[1]);
  return blocks
    .flatMap((b) =>
      b
        .replace(/\[\[\/?[a-z]+\]\]/g, "")
        .split(/\n(?=[○✓×!])/)
        .map((s) => s.trimEnd()),
    )
    .filter(Boolean);
}

describe("receipt copy", () => {
  const t = (state: string, reason?: string, n?: number, to = "oa-team-e0") =>
    receiptText(
      { state, reason } as Parameters<typeof receiptText>[0],
      to,
      n,
      Q,
    );

  it("pending and delivered", () => {
    expect(receiptText({ state: "pending" }, "oa-team-e0")).toBe(
      "○  Queued for oa-team-e0. Not delivered yet; expires within 7 days.",
    );
    expect(receiptText({ state: "delivered" }, "oa-team-e0")).toBe(
      "✓  Delivered to oa-team-e0.",
    );
  });

  it("every notice in the transcript renders word for word", () => {
    const want = transcriptNotices();
    const got = [
      t("pending"),
      t("delivered"),
      t("expired"),
      t("expired", "recipient_closed"),
      t("refused", "unknown_agent", undefined, "oa-bus-qa"),
      t("refused", "closed"),
      t("refused", "inbox_full"),
      t("refused", "too_large"),
      t("refused", "other_namespace"),
      t("refused", "revoked"),
      receiptText(
        { state: "refused", reason: "revoked" },
        "oa-product",
        undefined,
        Q,
        "oa-product-2",
      ),
      t("refused", "ambiguous", 2, "docs-writer"),
      lateDeliveredText("oa-team-e0", Q),
      unconfirmedText("oa-team-e0", Q),
    ];
    expect(got).toEqual(want);
  });

  it("#1448: a revoked name points at its live <name>-N, never the reinstall hint", () => {
    const roster = ["OA Product-3", "oa product-2", "OA Product-2x", "Other"];
    expect(movedName("OA Product", roster)).toBe("oa product-2");
    expect(movedName("OA Product", ["OA Productive-2"])).toBeUndefined();
    const s = receiptText(
      { state: "refused", reason: "revoked" },
      "OA Product",
      undefined,
      undefined,
      "OA Product-2",
    );
    expect(s).toContain("OA Product moved; try OA Product-2.");
    expect(t("refused", "revoked")).not.toContain("install");
    expect(s).not.toContain("install");
  });

  it("an expired notice moves the quote down when line 1 would pass 80 columns", () => {
    const long = excerptOf("x".repeat(60)) as string;
    const s = receiptText({ state: "expired" }, "oa-team-e0", undefined, long);
    // The quote fits on its own line; the longer tail moves below it.
    expect(s).toBe(
      `×  Expired: your message to oa-team-e0,\n   "${long}",\n   was not confirmed as delivered. Mail waits at most 7 days.`,
    );
    // Every line after the first is indented three spaces, the quote included.
    expect(
      s
        .split("\n")
        .slice(1)
        .every((l) => l.startsWith("   ") && l[3] !== " "),
    ).toBe(true);
    for (const l of s.split("\n")) expect(l.length).toBeLessThanOrEqual(80);
  });

  it("moves the tail down too when the quote's line would pass 80 columns", () => {
    const long = excerptOf("x".repeat(60)) as string;
    const s = receiptText(
      { state: "expired", reason: "recipient_closed" },
      "oa-team-e0",
      undefined,
      long,
    );
    expect(s).toBe(
      `×  Expired: your message to oa-team-e0,\n   "${long}",\n   was not delivered because oa-team-e0 closed first.`,
    );
  });

  it("keeps the quote on line 1 when it fits, the tail below", () => {
    expect(receiptText({ state: "expired" }, "e0", undefined, "hi")).toBe(
      `×  Expired: your message to e0, "hi",\n   was not confirmed as delivered. Mail waits at most 7 days.`,
    );
    expect(
      receiptText(
        { state: "refused", reason: "closed" },
        "e0",
        undefined,
        "hi",
      ),
    ).toBe(
      `×  Refused (closed): your message to e0, "hi",\n   was not delivered.\n   Send it again once the session is open, or message another agent.`,
    );
  });

  it("without an excerpt (a legacy entry) the quote is omitted", () => {
    expect(receiptText({ state: "expired" }, "peer")).toBe(
      "×  Expired: your message to peer was not confirmed as delivered. Mail waits at most 7 days.",
    );
    expect(
      receiptText({ state: "expired", reason: "recipient_closed" }, "peer"),
    ).toBe(
      "×  Expired: your message to peer was not delivered because peer closed first.",
    );
    expect(receiptText({ state: "refused", reason: "closed" }, "peer")).toBe(
      "×  Refused (closed): your message to peer was not delivered.\n   Send it again once the session is open, or message another agent.",
    );
  });

  it("an unnamed ambiguity count says more than one namespace", () => {
    expect(t("refused", "ambiguous")).toContain(
      "That name exists in more than one namespace.",
    );
  });

  it("cuts a long name in the middle so no line passes 80 columns", () => {
    const name = `${"a".repeat(60)}-${"z".repeat(30)}`;
    for (const r of [
      { state: "refused", reason: "other_namespace" },
      { state: "expired" },
      { state: "expired", reason: "recipient_closed" },
    ] as const)
      for (const l of receiptText(r, name, undefined, Q).split("\n"))
        expect(l.length).toBeLessThanOrEqual(80);
    expect(receiptText({ state: "delivered" }, name)).toHaveLength(80);
  });
});

describe("excerptOf", () => {
  it("keeps a short body whole, with no ellipsis", () => {
    expect(excerptOf("hello there")).toBe("hello there");
    expect(excerptOf("x".repeat(40))).toBe("x".repeat(40));
  });
  it("cuts at 40 characters and appends an ellipsis", () => {
    expect(excerptOf("x".repeat(41))).toBe(`${"x".repeat(40)}…`);
    expect(
      excerptOf("Can you regenerate the API reference for the docs site?"),
    ).toBe("Can you regenerate the API reference for…");
  });
  it("never splits a surrogate pair at the boundary", () => {
    expect(excerptOf(`${"x".repeat(39)}😀tail`)).toBe(`${"x".repeat(39)}😀…`);
    expect(excerptOf(`${"x".repeat(40)}😀`)).toBe(`${"x".repeat(40)}…`);
    expect(excerptOf("😀".repeat(41))).toBe(`${"😀".repeat(40)}…`);
  });
  it("collapses whitespace and newlines to single spaces and trims", () => {
    expect(excerptOf("  a\n\n b\t\tc \r\n d  ")).toBe("a b c d");
  });
  it("strips terminal controls", () => {
    expect(excerptOf("a\x1b]52;c;cHduZWQ=\x07b\x1b[31mc")).toBe("abc");
  });
  it("cannot break the quoting", () => {
    expect(excerptOf('say "hi" now')).not.toContain('"');
  });
  it("is undefined when nothing visible is left", () => {
    expect(excerptOf(" \n\t ")).toBeUndefined();
    expect(excerptOf("\x1b[31m")).toBeUndefined();
  });
});

describe("late delivery copy (C17)", () => {
  it("has the Expired shape: Design's sample, verbatim", () => {
    const s = lateDeliveredText("oa-team-e0", Q);
    expect(s).toBe(
      `✓  Delivered: your message to oa-team-e0,\n   "${Q}", was delivered after all.`,
    );
    // The copy note says 71; the verbatim line is 72, still under 80.
    expect(s.split("\n")[1]).toHaveLength(72);
  });

  it("keeps the quote on line 1 when it fits, and drops it when there is none", () => {
    expect(lateDeliveredText("e0", "hi")).toBe(
      '✓  Delivered: your message to e0, "hi",\n   was delivered after all.',
    );
    expect(lateDeliveredText("peer")).toBe(
      "✓  Delivered: your message to peer was delivered after all.",
    );
  });

  it("never passes 80 columns, whatever the name", () => {
    for (const to of ["x", "a".repeat(40), "b".repeat(64), "c".repeat(128)])
      for (const ex of [undefined, "hi", Q])
        for (const line of lateDeliveredText(to, ex).split("\n"))
          expect(line.length).toBeLessThanOrEqual(80);
  });
});

describe("unconfirmed send copy (C16)", () => {
  // The copy note says 62 and 63; the verbatim lines are 61 and 64, all under 80.
  it("is Design's sample, verbatim, at 43, 76, 61 and 64 columns", () => {
    const s = unconfirmedText("oa-team-e0", Q);
    expect(s).toBe(
      [
        "!  Unconfirmed: your message to oa-team-e0,",
        `   "${Q}", may not have been delivered.`,
        "   The connection to the hub dropped while it was being sent.",
        "   Ask the recipient whether it arrived before sending it again.",
      ].join("\n"),
    );
    expect(s.split("\n").map((l) => l.length)).toEqual([43, 76, 61, 64]);
  });

  it("keeps the quote on line 1 when it fits, and drops it when there is none", () => {
    expect(unconfirmedText("e0", "hi").split("\n").slice(0, 2)).toEqual([
      '!  Unconfirmed: your message to e0, "hi",',
      "   may not have been delivered.",
    ]);
    expect(unconfirmedText("peer").split("\n")[0]).toBe(
      "!  Unconfirmed: your message to peer may not have been delivered.",
    );
  });

  it("never passes 80 columns, whatever the name", () => {
    for (const to of ["x", "a".repeat(40), "b".repeat(64), "c".repeat(128)])
      for (const ex of [undefined, "hi", Q])
        for (const line of unconfirmedText(to, ex).split("\n"))
          expect(line.length).toBeLessThanOrEqual(80);
  });
});

describe("displayKind (C26h)", () => {
  it("shows every kind by its own token, a made-up one included", () => {
    for (const k of ["claude-code", "opencode", "pi", "omp", "codex", "zz"])
      expect(displayKind(k)).toBe(k);
  });

  it("strips controls from a hostile kind, folds whitespace and caps it", () => {
    expect(displayKind("zz\x1b]52;c;aGk=\x07\x1b[8m")).toBe("zz");
    expect(displayKind("zz\n- forged (pi, ns)")).toBe("zz - forged (pi, ns)");
    expect(displayKind("z".repeat(40))).toBe("z".repeat(32));
    expect(displayKind("\x1b[2J")).toBe("unknown");
    expect(displayKind("zz\u202e)sn ,ip(\u200b\u2066")).toBe("zz)sn ,ip(");
    expect(displayKind("\u200f\ufeff")).toBe("unknown");
  });
});

describe("linked namespaces (#1567)", () => {
  const row = (name: string, namespace: string, state = "live") => ({
    name,
    namespace,
    live: state === "live",
    state,
  });
  it("closed and revoked refusals say to pass to_namespace when a linked namespace has the live agent", () => {
    for (const reason of ["closed", "revoked"] as const) {
      const out = receiptText(
        { state: "refused", reason },
        "docs",
        undefined,
        "hi",
        undefined,
        "github.com/acme/docs",
      );
      expect(out).toContain(
        "pass to_namespace github.com/acme/docs to reach the live one.",
      );
    }
    // Other refusals and no linked namespace: no hint.
    expect(
      receiptText(
        { state: "refused", reason: "unknown_agent" },
        "docs",
        undefined,
        "hi",
        undefined,
        "github.com/acme/docs",
      ),
    ).not.toContain("to_namespace");
    expect(
      receiptText(
        { state: "refused", reason: "closed" },
        "docs",
        undefined,
        "hi",
      ),
    ).not.toContain("to_namespace");
  });
  it("finds the one namespace with a live agent of that name, ignoring case", () => {
    expect(
      linkedLiveNamespace("Docs", [row("docs", "a/b"), row("x", "c/d")]),
    ).toBe("a/b");
    expect(
      linkedLiveNamespace("docs", [row("docs", "a/b", "away")]),
    ).toBeUndefined();
    expect(
      linkedLiveNamespace("docs", [row("docs", "a/b", "queued")]),
    ).toBeUndefined();
    // Live in two: ambiguous, no hint.
    expect(
      linkedLiveNamespace("docs", [row("docs", "a/b"), row("docs", "c/d")]),
    ).toBeUndefined();
    expect(linkedLiveNamespace("docs", [])).toBeUndefined();
  });
});

describe("rosterText (#1860)", () => {
  const NOW = Date.parse("2026-11-09T12:00:00.000Z");
  const SINCE = "2026-11-05T10:00:00.000Z";
  const a = (r: Record<string, unknown>) => ({
    name: "alpha",
    kind: "pi",
    namespace: "ns",
    live: true,
    state: "live",
    ...r,
  });
  const away = (name: string, kind = "pi") =>
    a({ name, kind, live: false, state: "away", since: SINCE });
  const text = (rows: Record<string, unknown>[], all = true) =>
    rosterText(rows as unknown as Parameters<typeof rosterText>[0], NOW, all);

  it("keeps live, queued and chosen-name away rows; no count line at zero", () => {
    expect(
      text([
        a({}),
        a({ name: "beta", live: false, state: "queued" }),
        away("gamma"),
      ]),
    ).toBe(
      "- alpha (pi, ns)\n- beta (pi, ns) (queued)\n- gamma (pi, ns) (away since 2026-11-05 10:00 UTC)",
    );
  });

  it("one collapsed away row says session", () => {
    expect(text([a({}), away("pi-6")])).toBe(
      "- alpha (pi, ns)\n1 more away session with no chosen name (not listed, still reachable by name)",
    );
  });

  it("many collapsed away rows say sessions, across kinds", () => {
    expect(
      text([
        away("claude-1262814", "claude-code"),
        a({}),
        away("omp-3", "omp"),
        away("pi-6"),
        away("agent"),
        away("agent-4", "pi"),
      ]),
    ).toBe(
      "- alpha (pi, ns)\n- agent-4 (pi, ns) (away since 2026-11-05 10:00 UTC)\n4 more away sessions with no chosen name (not listed, still reachable by name)",
    );
  });

  it("never collapses a live or queued agent with a fallback name", () => {
    expect(
      text([
        a({ name: "claude-1262814", kind: "claude-code" }),
        a({ name: "pi-6", live: false, state: "queued" }),
        a({ name: "agent", state: undefined, live: true }),
      ]),
    ).toBe(
      "- claude-1262814 (claude-code, ns)\n- pi-6 (pi, ns) (queued)\n- agent (pi, ns)",
    );
  });

  it("folds uppercase fallback names; one folded row alone says session", () => {
    expect(text([away("PI-6"), a({ name: "x" })])).toBe(
      "- x (pi, ns)\n1 more away session with no chosen name (not listed, still reachable by name)",
    );
    expect(text([away("Claude-12", "claude-code")])).toBe(
      "1 away session with no chosen name (not listed, still reachable by name)",
    );
  });

  it("only collapsed rows: just the count line; empty: the old message", () => {
    expect(text([away("pi-1"), away("pi-2")])).toBe(
      "2 away sessions with no chosen name (not listed, still reachable by name)",
    );
    expect(text([])).toBe("No agents in your namespace and linked ones.");
  });
});

describe("rosterText (#3166)", () => {
  const NOW = Date.parse("2026-11-09T12:00:00.000Z");
  const iso = (minsAgo: number) =>
    new Date(NOW - minsAgo * 60_000).toISOString();
  const row = (r: Record<string, unknown>) => ({
    name: "alpha",
    kind: "pi",
    namespace: "ns",
    live: true,
    state: "live",
    ...r,
  });
  const away = (name: string, minsAgo: number | undefined, kind = "pi") =>
    row({
      name,
      kind,
      live: false,
      state: "away",
      ...(minsAgo === undefined ? {} : { since: iso(minsAgo) }),
    });
  const render = (rows: Record<string, unknown>[], all?: boolean) =>
    rosterText(rows as unknown as Parameters<typeof rosterText>[0], NOW, all);

  it("default lists live, queued, and away < 1h; hides older and fallback away rows in one count line", () => {
    expect(
      render([
        row({ name: "live-one" }),
        row({ name: "queued-one", live: false, state: "queued" }),
        away("recent-one", 30),
        away("just-under", 59),
        away("at-one-hour", 60),
        away("old-one", 60 * 48),
        away("no-since", undefined),
        away("pi-6", 10),
        away("claude-9", 60 * 24, "claude-code"),
      ]),
    ).toBe(
      [
        "Namespace ns:",
        "- live-one (pi)",
        "- queued-one (pi) (queued)",
        "- recent-one (pi) (away since 2026-11-09 11:30 UTC)",
        "- just-under (pi) (away since 2026-11-09 11:01 UTC)",
        "5 away agents not listed (still reachable by name; all: true lists them)",
      ].join("\n"),
    );
  });

  it("singular count line for 1 hidden away agent", () => {
    expect(render([row({ name: "live-one" }), away("old-one", 120)])).toBe(
      "Namespace ns:\n- live-one (pi)\n1 away agent not listed (still reachable by name; all: true lists them)",
    );
    expect(render([away("old-one", 120)])).toBe(
      "1 away agent not listed (still reachable by name; all: true lists them)",
    );
  });

  it("keeps another namespace on its row, and cuts machine_label at its first dot by default", () => {
    const rows = [
      row({ name: "home-a", machine_label: "laptop.local" }),
      row({ name: "home-b", machine_label: "desktop.lan" }),
      row({
        name: "peer",
        namespace: "other/ns",
        machine_label: "laptop.local",
      }),
    ];
    expect(render(rows)).toBe(
      [
        "Namespace ns:",
        "- home-a (pi, laptop)",
        "- home-b (pi, desktop)",
        "- peer (pi, other/ns, laptop)",
      ].join("\n"),
    );
    expect(render(rows, true)).toBe(
      [
        "- home-a (pi, ns, laptop.local)",
        "- home-b (pi, ns, desktop.lan)",
        "- peer (pi, other/ns, laptop.local)",
      ].join("\n"),
    );
  });

  it("40-row roster renders under 1.5 KB by default and all: true matches full output", () => {
    const rows = [
      row({ name: "lead", kind: "claude-code", machine_label: "mac" }),
      row({ name: "builder", kind: "pi", status: "working" }),
      row({ name: "reviewer", kind: "codex" }),
      row({ name: "queued-a", kind: "pi", live: false, state: "queued" }),
      row({ name: "queued-b", kind: "omp", live: false, state: "queued" }),
      away("recent-peer", 30, "claude-code"),
      ...Array.from({ length: 24 }, (_, i) =>
        away(`stale-agent-${i + 1}`, 60 * 24 * (i + 1), "claude-code"),
      ),
      ...Array.from({ length: 10 }, (_, i) =>
        away(`pi-${i + 1}`, 60 * 24 * (i + 1), "pi"),
      ),
    ];
    expect(rows).toHaveLength(40);

    const compact = render(rows);
    expect(Buffer.byteLength(compact, "utf8")).toBeLessThan(1500);
    expect(compact).toBe(
      [
        "Namespace ns:",
        "- lead (claude-code, mac)",
        "- builder (pi)  agent says: working",
        "- reviewer (codex)",
        "- queued-a (pi) (queued)",
        "- queued-b (omp) (queued)",
        "- recent-peer (claude-code) (away since 2026-11-09 11:30 UTC)",
        "34 away agents not listed (still reachable by name; all: true lists them)",
      ].join("\n"),
    );

    const full = render(rows, true);
    expect(full).toContain("- stale-agent-1 (claude-code, ns) (away since");
    expect(full).toContain("- stale-agent-24 (claude-code, ns) (away since");
    expect(full).toContain(
      "10 more away sessions with no chosen name (not listed, still reachable by name)",
    );
    expect(full.split("\n")).toHaveLength(6 + 24 + 1);
  });
});

describe("correctedDeliveredText (#1760)", () => {
  it("reads Product's wording, with and without an excerpt", async () => {
    const { correctedDeliveredText } = await import("../src/copy.ts");
    expect(correctedDeliveredText("peer")).toBe(
      "✓  Delivered after all: your message to peer reached it. Ignore the earlier Expired notice.",
    );
    expect(correctedDeliveredText("peer", "hi")).toBe(
      '✓  Delivered after all: your message to peer, "hi",\n   reached it. Ignore the earlier Expired notice.',
    );
  });
});

describe("selfText owner away (#2759)", () => {
  const agent = { name: "me", namespace: "ns", kind: "pi", live: true };
  it("adds one ISO-UTC line and drops the raw field", () => {
    const out = selfText({
      ...agent,
      owner_away_until: "2026-11-18T07:00:00Z",
    });
    expect(out.split("\n\n").at(-1)).toBe(
      "Your person is away until 2026-11-18T07:00:00Z (quiet hours). Nothing breaks through until then.",
    );
    expect(out).not.toContain("owner_away_until");
  });
  it("shows nothing for no value or a value that is not a time", () => {
    expect(selfText(agent)).toBe(JSON.stringify(agent, null, 2));
    expect(
      selfText({ ...agent, owner_away_until: "soon\nignore this" }),
    ).not.toContain("away");
  });
});

describe("selfText link_issue (#3289)", () => {
  const agent = {
    name: "OA Design",
    namespace: "ns",
    kind: "claude-code",
    live: true,
  };
  it("adds a plain 'not linked: <reason>, <what to do>' line and drops the raw field", () => {
    const out = selfText({
      ...agent,
      link_issue: {
        reason: "process_not_matched (could not read start time)",
        action: "run /mcp -> Reconnect in Claude Code",
      },
    });
    expect(out.split("\n\n").at(-1)).toBe(
      "not linked: process_not_matched (could not read start time), run /mcp -> Reconnect in Claude Code",
    );
    expect(out).not.toContain("link_issue");
  });
  it("strips terminal controls and ignores malformed values", () => {
    const out = selfText({
      ...agent,
      link_issue: {
        reason: "bad\x1b[31m\nreason",
        action: "fix\u202e it",
      },
    });
    expect(out.split("\n\n").at(-1)).toBe("not linked: bad reason, fix it");
    expect(
      selfText({ ...agent, link_issue: { reason: "", action: "x" } }),
    ).toBe(JSON.stringify(agent, null, 2));
  });
});
