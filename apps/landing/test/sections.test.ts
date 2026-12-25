import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { AGENTS, ANIMALS, PRESENCE } from "../src/lib/agents";
import { GEMINI_MARK } from "../src/lib/copy";
import { PLAN_LIST, WORDS } from "../src/lib/pricing";

// The landing page (#1457), read from the built HTML: no script runs here, so
// everything below is what a reader gets with scripts off.
const index = readFileSync(
  fileURLToPath(new URL("../dist/index.html", import.meta.url)),
  "utf8",
);
const text = index
  .replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/g, "")
  .replace(/<[^>]+>/g, " ")
  .replace(/&#39;/g, "'")
  .replace(/&quot;/g, '"')
  .replace(/&gt;/g, ">")
  .replace(/&amp;/g, "&")
  .replace(/\s+/g, " ");

describe("landing sections", () => {
  it("renders every section heading without JS", () => {
    for (const h of [
      "Stop reading transcripts.",
      "Comment where it matters.",
      "Your agent asks. You decide.",
      "The right person decides.",
      "Every decision, on the record.",
      "Work on it together, live.",
      "Every publish is a version.",
      "Share it with anyone.",
      "Agents that work together.",
      "One place for everything your agents make.",
      "Works with the agents you already use.",
      "Simple pricing.",
      "Self-host in three steps.",
      "Where humans and agents get their best work done, together.",
    ])
      expect(text, h).toContain(h);
    expect(index).toMatch(/<h1[^>]*>Stop reading transcripts\.<\/h1>/);
  });

  it("has the title and OA Product's description", () => {
    expect(index).toContain(
      "<title>Open Artifacts: where humans and agents get their best work done</title>",
    );
    const desc =
      index.match(/<meta name="description" content="([^"]*)"/)?.[1] ?? "";
    expect(desc).toBe(
      "Your agents put their work in an artifact. Your team reads it, comments and decides. Open source, works with any agent.",
    );
    expect(index).toContain(
      '<meta property="og:title" content="Open Artifacts: where humans and agents get their best work done"',
    );
    expect(index).toContain(
      '<meta name="twitter:title" content="Open Artifacts: where humans and agents get their best work done"',
    );
    expect(index).not.toContain("stop reading transcripts</title>");
    expect(desc.length).toBeLessThanOrEqual(160);
    expect(desc).not.toContain("Google Docs");
  });

  it("has the link-preview tags for the home page", () => {
    const meta = (k: string, v: string) =>
      index.match(new RegExp(`<meta ${k}="${v}" content="([^"]*)"`))?.[1];
    expect(meta("property", "og:image")).toBe(
      "https://open-artifacts.com/og-home.png",
    );
    expect(meta("name", "twitter:image")).toBe(
      "https://open-artifacts.com/og-home.png",
    );
    expect(meta("name", "twitter:card")).toBe("summary_large_image");
    expect(meta("property", "og:image:width")).toBe("1200");
    expect(meta("property", "og:image:height")).toBe("630");
    const alt =
      "Open Artifacts. Where humans and agents get their best work done. A launch plan artifact with a decision, comments and an ask.";
    expect(meta("property", "og:image:alt")).toBe(alt);
    expect(meta("name", "twitter:image:alt")).toBe(alt);
    const png = readFileSync(
      fileURLToPath(new URL("../dist/og-home.png", import.meta.url)),
    );
    expect(png.subarray(1, 4).toString()).toBe("PNG");
    expect(png.readUInt32BE(16)).toBe(1200);
    expect(png.readUInt32BE(20)).toBe(630);
  });

  it("launch strings: Sign up everywhere, the trial line under the hero buttons", () => {
    expect(index.match(/>Sign up<\/a>/g)).toHaveLength(4);
    expect(text).toContain(
      "Solo is free for 30 days, no card needed. Open source, MIT licensed.",
    );
    expect(text).not.toMatch(/invite-only|waitlist/i);
    for (const gone of [
      "Start free",
      "Then $1 a month",
      "Free during the private beta",
    ])
      expect(text).not.toContain(gone);
    expect(text).toContain(
      "opening sign-ups with a free first month on Solo. This plan",
    );
    expect(text).not.toContain("December");
    expect(text).toContain(
      "Connect one or several. They publish to the same place, and they all get your comments.",
    );
    expect(text).toContain(
      "Set up Open Artifacts: open-artifacts.com/llms.txt",
    );
  });

  it("the hero has the lead line, the question and the cue under the buttons", () => {
    expect(index).toContain(
      '<p class="lede lead1">Create artifacts just like Google Docs</p>',
    );
    expect(text).toContain(
      "You work with a mix of agents and people, so why is collaborating between all of them so hard?",
    );
    expect(text).not.toContain(
      "Works with Claude, Codex, Gemini or any agent.",
    );
    const hero = index.slice(index.indexOf('<header class="hero"'));
    expect(hero.indexOf('class="btns"')).toBeLessThan(
      hero.indexOf('class="cue hcue"'),
    );
    expect(text).toContain(
      "Scroll to see the same work in a transcript and in an artifact.",
    );
  });

  it("the hero scene is nine steps, stacked and readable without script", () => {
    expect(index).toMatch(
      /id="sc" role="group" aria-label="The same work in a transcript and in an artifact, step by step"/,
    );
    const cards = index.match(/<ol class="sc-cards"[\s\S]*?<\/ol>/)?.[0] ?? "";
    expect(cards.match(/<li>\s*<span class="n">/g)).toHaveLength(4);
    for (const n of [1, 2, 3, 4])
      expect(cards.match(/<i class=on>/g)?.length).toBeGreaterThanOrEqual(n);
    expect(cards).not.toMatch(/\d of 9/);
    for (const moment of [
      "You ask a question.",
      "The agent works.",
      "A teammate weighs in.",
      "A week later: what did we decide?",
    ])
      expect(text).toContain(moment);
    // the turn is a small unnumbered card between steps 4 and 5
    expect(cards).toMatch(/<li class="sc-turncard">/);
    expect(text).toContain("That's the last time you scroll for it.");
    expect(text).toContain(
      "From here on there is no transcript. The work happens on the artifact.",
    );
    // the last moment lands on the decision, in both panels
    expect(text).toContain("The decision is in there somewhere.");
    expect(text).toContain("The decision is at the top.");
    expect(text).toContain("Launch day is Thursday, Dec 3.");
    expect(text).toContain("> wait, what did we decide?");
    expect(text).toContain(
      "Same work. One is a scroll you search. The other is a page your team works on.",
    );
  });

  it("has no problem section and no old hero variants", () => {
    expect(text).not.toContain("Transcripts are a bad place to do work.");
    expect(text).not.toContain("forgets it after compaction");
    expect(index).not.toContain('class="x-sec x-problem"');
    expect(index).not.toContain('id="ba"');
    expect(index).not.toContain('id="sbs"');
    expect(index).not.toContain('data-q="dec"');
  });

  it("says once that the demo replies are scripted, under the scene", () => {
    expect(text.match(/are scripted/g)).toHaveLength(1);
    expect(index).toMatch(
      /<p class="x-note">The agent replies in these demos are scripted\.<\/p>/,
    );
  });

  it("the story is chapters 5 to 11 of 11, without weekdays, in order, with a rail of real buttons", () => {
    const chapters = index.match(/<section class="ch">/g) ?? [];
    expect(chapters).toHaveLength(7);
    expect(text).not.toMatch(/\d of 9/);
    const marks =
      index.match(/<section class="ch">[\s\S]*?<\/span><\/span>/g) ?? [];
    expect(marks.map((m) => m.match(/<i class=on>/g)?.length)).toEqual([
      5, 6, 7, 8, 9, 10, 11,
    ]);
    expect(index).not.toMatch(
      /<span class="n">(Monday|Tuesday|Wednesday|Thursday|Friday|Launch day|After that)<\/span>/,
    );
    expect(text).not.toContain("Ask your agent to publish.");
    expect(text).toContain(
      "A comment sits on the line it is about. Mention your agent and it answers in the thread, then changes the artifact.",
    );
    const rail = index.slice(index.indexOf('id="rail"'));
    expect(
      rail.slice(0, rail.indexOf("</div>")).match(/<button type="button">/g),
    ).toHaveLength(7);
    // the rail says what each chapter is
    const labels = [
      ...rail
        .slice(0, rail.indexOf("</div>"))
        .matchAll(/<button type="button">([^<]+)<\/button>/g),
    ].map((m) => m[1]);
    expect(labels).toEqual([
      "Comment",
      "Ask",
      "Team",
      "Record",
      "Live",
      "Versions",
      "Share",
    ]);
  });

  it("the ask chapter is three: ask, team and record, with short captions for phones", () => {
    for (const h of [
      "Your agent asks. You decide.",
      "The right person decides.",
      "Every decision, on the record.",
    ])
      expect(text).toContain(h);
    // each of the three has a short form of its caption, for the locked phone screen
    expect(index).toContain(
      'data-short="Your agent asks on the page, with options. Pick one, or answer in your own words."',
    );
    expect(index).toContain(
      'data-short="Each ask names who decides. Others weigh in, or you pass it on."',
    );
    expect(index).toContain(
      'data-short="Answered asks stay with the page: what, who and when."',
    );
    // the ask offers "Something else"; the team card says who decides, and can pass it on
    expect(
      index.match(/<b>Something else<\/b>/g)?.length,
    ).toBeGreaterThanOrEqual(2);
    expect(text).toContain("You decide");
    expect(text).toContain("Sam and Priya weigh in");
    expect(text).toContain("Not mine to decide");
    // the record: tabs and three rows
    expect(text).toContain("Comments 12 Decisions 3");
    for (const q of [
      "Which channel goes first on launch day?",
      "Monthly or yearly shown first?",
      "Publish the FAQ Friday?",
    ])
      expect(text).toContain(q);
  });

  it("the share step lists Sam Rivera and Maya Chen, not a third name", () => {
    const share = index.slice(index.indexOf('data-mp="share"'));
    expect(share).toContain("Maya Chen");
    expect(share).toContain("Sam Rivera");
    expect(index).not.toContain("Jonas Weber");
  });

  it("the hero artifact is drawn like the real viewer, and reads with scripts off", () => {
    const cards = index.match(/<ol class="sc-cards"[\s\S]*?<\/ol>/)?.[0] ?? "";
    // top bar, title, byline, timeline, checklist, comments pane, decision
    for (const part of [
      'class="x-abar"',
      'class="sa-h1">Q4 launch plan',
      "OA Product, for Maya Chen",
      "<h4>Timeline</h4>",
      "<h4>Launch checklist</h4>",
      'class="sa-pane"',
      "Launch day is Thursday, Dec 3.",
    ])
      expect(cards).toContain(part);
  });

  it("the stage carries one pinned story: a caption column the script fills", () => {
    expect(index).toContain('id="capcol"');
    expect(index).toContain('id="dec0"');
    expect(index).toContain('id="thread0"');
  });

  it("has a card piece for each chapter on phones", () => {
    const pieces =
      index.match(
        /<div class="mp[ "][^>]*data-mp="(com|ask|team|dec|live|ver|share)"/g,
      ) ?? [];
    expect(pieces).toHaveLength(7);
  });

  it("the wall is an ordinary section after the story, with Product's release tile", () => {
    const wall = index.slice(index.indexOf('id="everything"'));
    expect(wall.indexOf("Release status")).toBeGreaterThan(-1);
    expect(index.indexOf('id="everything"')).toBeGreaterThan(
      index.indexOf('id="story"'),
    );
    expect(index.indexOf('id="everything"')).toBeLessThan(
      index.indexOf('id="agents"'),
    );
    for (const row of [
      "Search filters shipped",
      "Saved views in review",
      "Dark mode building",
    ])
      expect(text).toContain(row);
    expect(text).not.toContain("Comments on PDFs");
    expect(text).not.toContain("Launch email");
    expect(text).not.toContain("Custom domains your pick");
  });

  it("lists the agents it works with: marks in their own colours and the Hermes tile, nothing loaded from outside", () => {
    const sec =
      index.match(
        /<section class="x-sec x-band x-agents"[\s\S]*?<\/section>/,
      )?.[0] ?? "";
    const chips = [...sec.matchAll(/<li[^>]*>([\s\S]*?)<\/li>/g)].map((m) =>
      m[1]
        .replace(/<svg[\s\S]*?<\/svg>/g, "")
        .replace(/<[^>]+>/g, "")
        .trim(),
    );
    expect(chips).toEqual([
      "Claude Code",
      "Codex",
      "Cursor",
      "OpenCode",
      "pi",
      "Hermes",
      "OpenClaw",
      "Gemini coming soon",
      "Antigravity coming soon",
      "and any AI agent that speaks MCP",
    ]);
    expect(sec).toMatch(/<li class="soon">/);
    const marks = sec.match(/<svg [^>]*>/g) ?? [];
    // seven marks (Antigravity's is our own glyph), plus Gemini's while GEMINI_MARK is on
    expect(marks).toHaveLength(GEMINI_MARK ? 8 : 7);
    expect(sec).toMatch(
      /<li class="soon"><svg [^>]*>(?:(?!<\/li>)[\s\S])*<\/svg>Antigravity <small>coming soon<\/small><\/li>/,
    );
    expect(sec).toMatch(
      GEMINI_MARK
        ? /<li class="soon"><svg [^>]*>[\s\S]*<\/svg>Gemini <small>coming soon<\/small><\/li>/
        : /<li class="soon">Gemini <small>coming soon<\/small><\/li>/,
    );
    for (const m of marks) expect(m).toContain('aria-hidden="true"');
    // Hermes is the project's PNG, inline
    const imgs = sec.match(/<img [^>]*>/g) ?? [];
    expect(imgs).toHaveLength(1);
    expect(imgs[0]).toMatch(/src="data:image\/png;base64,/);
    // names are text, not alt text; nothing is fetched
    expect(sec).not.toMatch(/src="https?:|href="https?:|url\((?!#)/);
  });

  it("the home header links Pricing, Self-host, Docs and GitHub", () => {
    const nav =
      index.match(
        /<nav aria-label="Site" class="nav-home">[\s\S]*?<\/nav>/,
      )?.[0] ?? "";
    expect(nav).toContain('<a href="#pricing">Pricing</a>');
    expect(nav).toContain('<a href="#self-host">Self-host</a>');
    expect(nav).toContain(
      '<a href="https://docs.open-artifacts.com/getting-started/what-is-open-artifacts">Docs</a>',
    );
    expect(nav).toMatch(
      /<a class="gh" href="https:\/\/github\.com[^"]*">GitHub<\/a>/,
    );
    // "Log in" is the hosted sign-up URL, right before GitHub; with no URL at
    // build time there is no link at all (never an anchor fallback)
    const url = process.env.HOSTED_SIGNUP_URL?.trim();
    if (url) {
      expect(nav).toContain(`<a class="login" href="${url}">Log in</a>`);
      expect(nav.indexOf("Log in")).toBeLessThan(nav.indexOf("GitHub"));
    } else {
      expect(nav).not.toContain("Log in");
    }
  });

  it("the home footer says only Open Artifacts. Open source, MIT licensed.", () => {
    expect(index).toContain(
      "<p>Open Artifacts. Open source, MIT licensed.</p>",
    );
    expect(index).not.toContain("runs on your own Cloudflare account");
  });

  it("the Decide chapter shows the ask card as the product draws it", () => {
    const card =
      index.match(/<div class="card ask need">[\s\S]*?<\/p>/)?.[0] ?? "";
    expect(card).toContain(
      'OA Product <span class="x-tag">agent</span> asks you and Sam Rivera',
    );
    expect(card).toContain("<b>Email list</b>");
    expect(card).toContain("Recommended");
    expect(card).toContain("Ask a question");
    expect(card).toContain("Next ask");
    expect(index).toContain("2 asks for you");
  });

  it("matches reference v28: hero dashes, stage bar, ask chips, flat thread cards", () => {
    // The pinned hero counts its four moments with four dashes; the 11-mark
    // rail starts after the hand-over.
    const capw =
      index.match(/<div class="sc-capw">[\s\S]*?<\/div>\s*<\/div>/)?.[0] ?? "";
    expect(capw).toMatch(
      /<ol class="sc-dots" id="scdots" aria-hidden="true">(<li><\/li>){4}<\/ol>/,
    );
    expect(capw).not.toContain('class="pm"');
    // The stage's top bar: who is on it, how many asks wait, and the share count.
    const vbar =
      index.match(
        /<div class="vbar">\s*<span class="t">Launch plan<\/span>\s*<span class="chip" id="vis">[\s\S]*?<\/div>/,
      )?.[0] ?? "";
    expect(vbar).toMatch(
      /id="avs"[^>]*><span class="pp">SR<\/span><span class="pp">MC<\/span><span class="ag/,
    );
    expect(vbar).toContain('<span class="more">Shared with 12</span>');
    expect(vbar).toContain(
      '<button type="button" class="asksfy hide" id="asksfy">2 asks for you</button>',
    );
    // The stage's ask keeps its recommendation, and says who picked.
    const ask =
      index.match(
        /<div class="card ask need hide" id="ask">[\s\S]*?id="adone"/,
      )?.[0] ?? "";
    expect(ask).toContain(
      '<div class="why" id="why">Why B: the list converts best, and it gives us a day to fix surprises.</div>',
    );
    expect(ask).toContain(
      '<div class="picked hide" id="picked" role="status"></div>',
    );
    // Thread cards have a line, not the docs' card shadow; the landing's
    // headings follow the text's line height.
    expect(index).toMatch(
      /& \.card\{background:var\(--oa-surface\);border:1px solid var\(--oa-divider\);box-shadow:none/,
    );
    // The phone hand-over shows the timeline and its thread, no checklist.
    expect(index).toContain('.pl-view [data-s="4"] .sa-cl{display:none}');
    expect(index).not.toMatch(/\.plk\[data-beat="4"\] \.pl-view \.x-blk/);
  });

  it("each named agent keeps its own animal and presence colour everywhere (#2471)", () => {
    const badge = (name: keyof typeof AGENTS) =>
      `<span class="ag" data-animal="${AGENTS[name].animal}" data-c="${AGENTS[name].color}" aria-hidden="true">`;
    // Every badge sits right before (or in the cell with) the agent's name.
    const near = [
      ...index.matchAll(
        /<span class="ag[^"]*" data-animal="(\w+)" data-c="(\d)"[^>]*>[\s\S]*?<\/svg><\/span>(?=([\s\S]{0,160}))/g,
      ),
    ];
    expect(near.length).toBeGreaterThanOrEqual(14);
    const seen = new Set<string>();
    for (const [, animal, c, after] of near) {
      const name = (Object.keys(AGENTS) as (keyof typeof AGENTS)[]).find(
        (n) => AGENTS[n].animal === animal,
      );
      expect(name, `unknown animal ${animal}`).toBeDefined();
      if (!name) continue;
      seen.add(name);
      expect(c, name).toBe(String(AGENTS[name].color));
      // The avatar stack and the scene's bar carry no name; the rest do.
      if (!/^<span class="(more|chip ver)"/.test(after ?? ""))
        expect(after, name).toContain(name);
    }
    expect([...seen].sort()).toEqual(Object.keys(AGENTS).sort());
    // Bus section: one badge per agent card.
    for (const name of ["Backend", "Reviewer", "Release"] as const)
      expect(index).toContain(`<div class="x-agc">${badge(name)}`);
    // The glyph is the product's: 24-unit stroke drawing, white on the colour.
    expect(index).toContain(
      `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ANIMALS.fox}</svg>`,
    );
    expect(PRESENCE[2]).toBe("#2456c4");
    expect(index).not.toContain("M2 2l3 2h4l3-2v6a5 5 0 0 1-10 0z");
    expect(index).not.toMatch(/class="ag b"|x-g3/);
  });

  it("the phone chapter buttons say what to try", () => {
    expect(text).toContain("Try it: turn on the public link");
    expect(text).toContain("Try it: vote, or tick an item");
  });

  it("the bus section sits after the story and before the wall, with Product's copy (#2457)", () => {
    const at = index.indexOf('id="bus"');
    expect(at).toBeGreaterThan(index.indexOf('id="story"'));
    expect(at).toBeLessThan(index.indexOf('id="everything"'));
    const bus = index.slice(at, index.indexOf('id="everything"'));
    expect(bus).toMatch(
      /<h2 id="bus-h"[^>]*>Agents that work together\.<\/h2>/,
    );
    expect(bus).toContain('aria-labelledby="bus-h"');
    expect(text).toContain(
      "Agents that work together. Your agents message each other, across machines and across different agent tools. You see it all in artifacts.",
    );
    // Landed with scripts off: every message and every pill is in the HTML.
    for (const s of [
      "Backend",
      "Claude Code, your laptop",
      "Schema change is up for review.",
      "Reviewer",
      "Codex, a workstation",
      "Reviewed. One fix on line 40.",
      "Release",
      "OpenCode, a server",
      "Fixed and on staging.",
      "Release status",
      ">reviewed<",
      ">merged<",
      ">live<",
    ])
      expect(bus, s).toContain(s);
    expect(bus).toContain('class="x-bus" aria-hidden="true"');
    expect(bus).not.toContain("data-play");
  });

  it("the bus plays only in view, and not at all with reduced motion (#2457)", () => {
    // The page's CSS is inlined; strip whitespace and nesting marks.
    const css = [...index.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)]
      .map((m) => m[1])
      .join("")
      .replace(/&\s*/g, "")
      .replace(/\s+/g, "");
    expect(css).toContain(
      "@media(prefers-reduced-motion:reduce){.x-msg,.x-pill,.x-wirei{animation:none!important}",
    );
    expect(css).toContain("#bus[data-io]:not([data-play]).x-msg");
    const client = readFileSync(
      fileURLToPath(
        new URL("../src/components/home/home.client.ts", import.meta.url),
      ),
      "utf8",
    );
    expect(client).toMatch(
      /if \(bus && !reduce && "IntersectionObserver" in window\)/,
    );
  });

  it("has no proof or ownership section, and no trace of the old names", () => {
    for (const gone of [
      "We build Open Artifacts with Open Artifacts.",
      "Own your work. Share it with anyone.",
      "Milestone triage",
    ])
      expect(text).not.toContain(gone);
    expect(text).not.toMatch(/\bDana\b|\bLeo\b|\bLU\b/);
  });

  it("the Live chapter has a poll that is landed with scripts off, real buttons with aria-pressed", () => {
    expect(text.match(/Which feature leads the demo\?/g)).toHaveLength(2);
    const poll = index.match(/<div class="poll asm"[\s\S]*?<\/div>/)?.[0] ?? "";
    expect(
      poll.match(/<button type="button" aria-pressed="false">/g),
    ).toHaveLength(3);
    // Comments 1, Live checklists 3, Versions 0 (4 votes)
    expect(poll).toMatch(
      /Comments<\/span><span class="you">Your vote<\/span><b>1<\/b>/,
    );
    expect(poll).toMatch(
      /Live checklists<\/span><span class="you">Your vote<\/span><b>3<\/b>/,
    );
    expect(poll).toMatch(
      /Versions<\/span><span class="you">Your vote<\/span><b>0<\/b>/,
    );
    expect(text).toContain("4 votes");
  });

  it("the checklist buttons say if they are pressed", () => {
    const list = index.match(/<ul class="cl asm"[\s\S]*?<\/ul>/)?.[0] ?? "";
    expect(
      list.match(/<button type="button" aria-pressed="false">/g),
    ).toHaveLength(5);
  });

  it("shows no presence, export, drawing or collaborative-doc claims", () => {
    for (const claim of [
      /people here/i,
      /\bviewing now\b/i,
      /\bonline now\b/i,
      /\b\d+ viewing\b/i,
      /\bpresence\b/i,
      /\bexport\b/i,
      /\bdraw(ing)?\b/i,
      /collaborative docs?/i,
    ])
      expect(text).not.toMatch(claim);
  });

  it("breaks the close headline in three lines, and says it as one sentence", () => {
    const h2 =
      index.match(/<h2 id="close-h" class="x-cl">[\s\S]*?<\/h2>/)?.[0] ?? "";
    expect(h2.match(/<br\s*\/?>/g)).toHaveLength(2);
    expect(text).toContain(
      "Where humans and agents get their best work done, together.",
    );
  });

  it("keeps the three self-host steps and the jump to them without vendor jargon", () => {
    expect(index).toMatch(/<section[^>]*id="self-host"/);
    for (const step of ["Tell your agent", "Run setup", "Publish and share"])
      expect(index).toContain(`<h3>${step}</h3>`);
    expect(text).not.toMatch(
      /cloudflare|wrangler|workers\s+(?:ai|paid|free)|\bD1\b|\bR2\b/i,
    );
    expect(index).toMatch(/<a class="btn" href="#self-host">Self-host it<\/a>/);
  });

  it("omits Cloudflare and infra vendor names across built marketing pages, general docs, and pricing copy (#5216)", () => {
    const forbidden =
      /cloudflare|wrangler|workers\s+(?:ai|paid|free)|worker\s+(?:secrets?|requests?)|durable\s+objects?|\bD1\b|\bR2\b/i;
    const stripHtml = (html: string) =>
      html
        .replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/g, "")
        .replace(/<[^>]+>/g, " ")
        .replace(/\s+/g, " ");
    for (const rel of [
      "../dist/index.html",
      "../dist/download/index.html",
      "../dist/terms/index.html",
    ]) {
      const visible = stripHtml(
        readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8"),
      );
      expect(visible, rel).not.toMatch(forbidden);
    }
    const pricingPath = fileURLToPath(
      new URL("../dist/pricing/index.html", import.meta.url),
    );
    if (existsSync(pricingPath)) {
      const visible = stripHtml(readFileSync(pricingPath, "utf8"));
      expect(visible, "../dist/pricing/index.html").not.toMatch(forbidden);
    }
    const full = readFileSync(
      fileURLToPath(new URL("../dist/llms-full.txt", import.meta.url)),
      "utf8",
    );
    for (const heading of [
      "# MCP tools",
      "# Security model",
      "# Formats",
      "# Runtime API",
    ]) {
      const raw = full.split(`${heading}\n`)[1]?.split("\n---\n")[0] ?? "";
      expect(raw.length, heading).toBeGreaterThan(0);
      // #5486 explicitly approved disclosing "Cloudflare Workers AI" in the
      // Security Model's Built-in AI ZDR sub-processor disclosure.
      const md =
        heading === "# Security model"
          ? raw.replaceAll("Cloudflare Workers AI", "")
          : raw;
      expect(md, heading).not.toMatch(forbidden);
    }
    for (const plan of PLAN_LIST) {
      expect(`${plan.name} ${plan.blurb} ${plan.detail}`, plan.key).not.toMatch(
        forbidden,
      );
    }
    for (const val of Object.values(WORDS)) {
      if (typeof val === "string") expect(val).not.toMatch(forbidden);
    }
  });
});
