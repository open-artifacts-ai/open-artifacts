// #2610 part 1: who published the version on screen, in OA Product's words.
import { describe, expect, it } from "vitest";
import {
  cardLines,
  fullLine,
  lineParts,
  publisherFor,
  sheetLines,
} from "../src/viewer/publisher";

const NOW = Date.parse("2026-11-16T12:00:00Z");
const ago = (h: number) => new Date(NOW - h * 3600_000).toISOString();
const agent = {
  name: "OA Design",
  version: null,
  linked: true,
  animal: { id: "fox", color: 1 },
};
const leo = { id: "u-leo", email: "leo@example.com", name: "Leo Urbina" };
const maya = { id: "u-maya", email: "maya@example.com", name: "Maya Chen" };
const member = { outsider: false, meId: "u-ada" };
const info = { agent, createdBy: leo, version: 12, createdAt: ago(2) };

describe("who sees what", () => {
  it("a member sees the agent and the person", () => {
    const p = publisherFor(info, member, 12);
    expect(p.agent?.name).toBe("OA Design");
    expect(fullLine(p, NOW)).toBe(
      "Published by OA Design, Leo's agent, 2 hours ago",
    );
  });
  it("a guest or a signed-out visitor sees the person only, whatever the server sent", () => {
    for (const viewer of [
      { outsider: true, meId: "u-g" },
      { outsider: true, meId: null },
    ]) {
      const p = publisherFor(info, viewer, 12);
      expect(p.agent).toBeNull();
      expect(fullLine(p, NOW)).toBe("Published by Leo Urbina, 2 hours ago");
      expect(lineParts(p, 0, NOW).join(" · ")).not.toContain("OA Design");
    }
  });
  it("your own agent: Product's three strings", () => {
    const p = publisherFor(info, { outsider: false, meId: "u-leo" }, 12);
    // The bar: "{agent} · your agent · {time}".
    expect(lineParts(p, 0, NOW).join(" · ")).toBe(
      "OA Design · your agent · 2 hours ago",
    );
    // The tooltip and spoken label: "Published by {agent}, your agent, {time}".
    expect(fullLine(p, NOW)).toBe(
      "Published by OA Design, your agent, 2 hours ago",
    );
    // The sheet: "Your agent · {time} · version {n}".
    expect(sheetLines(p, NOW)[1]).toBe("Your agent · 2 hours ago · version 12");
  });
  it("everyone else sees {person}'s agent", () => {
    const p = publisherFor(info, member, 12);
    expect(lineParts(p, 0, NOW)).toContain("Leo's agent");
    expect(sheetLines(p, NOW)[1]).toMatch(/^Leo Urbina's agent · /);
  });
});

describe("the line beside the title", () => {
  const p = publisherFor(info, member, 12);
  it("drops the time, then whose agent, then the name", () => {
    expect(lineParts(p, 0, NOW)).toEqual([
      "OA Design",
      "Leo's agent",
      "2 hours ago",
    ]);
    expect(lineParts(p, 1, NOW)).toEqual(["OA Design", "Leo's agent"]);
    expect(lineParts(p, 2, NOW)).toEqual(["OA Design"]);
    expect(lineParts(p, 3, NOW)).toEqual([]);
  });
  it("the full line stays the name at every stage", () => {
    expect(fullLine(p, NOW)).toBe(
      "Published by OA Design, Leo's agent, 2 hours ago",
    );
  });
  it("a page a person published: their name", () => {
    const q = publisherFor(
      { agent: null, createdBy: maya, version: 3, createdAt: ago(2) },
      member,
      3,
    );
    expect(lineParts(q, 0, NOW)).toEqual(["Maya Chen", "2 hours ago"]);
    expect(fullLine(q, NOW)).toBe("Published by Maya Chen, 2 hours ago");
    expect(sheetLines(q, NOW)).toEqual([
      "Published by Maya Chen",
      "2 hours ago · version 3",
    ]);
  });
  it("an older version names itself in the line and spells out 'version N' for screen readers", () => {
    const q = publisherFor(
      {
        agent: null,
        createdBy: maya,
        version: 9,
        createdAt: "2026-11-03T10:00:00Z",
      },
      member,
      12,
    );
    expect(lineParts(q, 0, NOW)).toEqual(["Maya Chen", "v9 · last week"]);
    expect(fullLine(q, NOW)).toBe(
      "Published by Maya Chen, version 9, last week",
    );
  });
});

describe("the phone sheet", () => {
  it("Published by, then whose agent, when and which version", () => {
    const p = publisherFor(info, member, 12);
    expect(sheetLines(p, NOW)).toEqual([
      "Published by OA Design",
      "Leo Urbina's agent · 2 hours ago · version 12",
    ]);
  });
});

describe("the desktop card (screens v4)", () => {
  const first = { person: maya, createdAt: "2026-11-03T10:00:00Z" };
  it("linked agent: name, owner + product, published version + time, first published by", () => {
    const linked = { ...info, agent: { ...agent, product: "Claude Code" } };
    const p = publisherFor(linked, member, 12);
    expect(cardLines(p, first, NOW)).toEqual({
      name: "OA Design",
      sub: "Leo Urbina's agent · Claude Code",
      published: "Published version 12 · 2 hours ago",
      first: "First published by Maya Chen · Nov 3",
    });
  });
  it("your own linked agent: Your agent · product", () => {
    const linked = { ...info, agent: { ...agent, product: "Claude Code" } };
    const p = publisherFor(linked, { outsider: false, meId: "u-leo" }, 12);
    expect(cardLines(p, first, NOW).sub).toBe("Your agent · Claude Code");
  });
  it("unlinked agent without product: does not repeat the agent name", () => {
    const unlinked = {
      ...info,
      agent: { name: "Claude Code", version: "2.0" },
    };
    const p = publisherFor(unlinked, member, 12);
    expect(cardLines(p, first, NOW)).toEqual({
      name: "Claude Code",
      sub: "Leo Urbina's agent",
      published: "Published version 12 · 2 hours ago",
      first: "First published by Maya Chen · Nov 3",
    });
  });
  it("masked agent does not duplicate the owner line", () => {
    const masked = {
      ...info,
      agent: {
        name: "Leo Urbina's agent",
        version: null,
        masked: true as const,
      },
    };
    const p = publisherFor(masked, member, 12);
    expect(cardLines(p, first, NOW).sub).toBeNull();
  });
  it("person-published or guest: person name only, with published and first published lines", () => {
    const p = publisherFor(
      { agent: null, createdBy: maya, version: 3, createdAt: ago(2) },
      member,
      3,
    );
    expect(cardLines(p, first, NOW)).toEqual({
      name: "Maya Chen",
      sub: null,
      published: "Published version 3 · 2 hours ago",
      first: "First published by Maya Chen · Nov 3",
    });
  });
});

describe("a signed-out visitor never gets an email (OA Axe, #2644)", () => {
  const signedOut = { outsider: true, meId: null, signedOut: true };
  it("with a real name: the name only, nowhere an email", () => {
    const p = publisherFor(info, signedOut, 12);
    expect(p?.agent).toBeNull();
    expect(p?.person.email).toBeNull();
    const all = [
      fullLine(p!, NOW),
      ...sheetLines(p!, NOW),
      ...lineParts(p!, 0, NOW),
      ...lineParts(p!, 2, NOW),
    ].join(" ");
    expect(all).toContain("Leo Urbina");
    expect(all).not.toContain("@");
  });
  it.each([null, "", "  ", "leo@example.com"])(
    "with name %j: no publisher, so the line is hidden",
    (name) => {
      expect(
        publisherFor({ ...info, createdBy: { ...leo, name } }, signedOut, 12),
      ).toBeNull();
    },
  );
  it("a guest with no name still gets the line (signed in)", () => {
    const p = publisherFor(
      { ...info, createdBy: { ...leo, name: null } },
      { outsider: true, meId: "u-ada" },
      12,
    );
    expect(p).not.toBeNull();
  });
});
