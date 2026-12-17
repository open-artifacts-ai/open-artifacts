import { type CommentAuthor, PRESENCE_PALETTE_SIZE } from "@oa/shared";
import { render, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import {
  AuthorFace,
  AuthorSub,
  PartyFace,
  PresenceDot,
} from "../src/viewer/comments/AuthorFace";

const base = { me: false } as const;
const linked: CommentAuthor = {
  ...base,
  kind: "agent",
  name: "OA Product",
  for: "Leo Urbina",
  linked: true,
  product: "Claude Code",
  animal: { id: "duck", color: 2 },
};
const unlinked: CommentAuthor = {
  ...base,
  kind: "agent",
  name: "OA Product",
  for: "Leo Urbina",
  linked: false,
};
const face = (a: CommentAuthor) =>
  render(
    <>
      <AuthorFace a={a} />
      <AuthorSub a={a} />
    </>,
  ).container;

describe("#1822 author face", () => {
  it("#3742 uses the first handle letter and shows the handle only once", () => {
    const c = face({ ...base, kind: "user", name: "@samwu", handle: "samwu" });
    const avatar = c.querySelector("[data-avatar]");
    expect(avatar).toHaveTextContent("S");
    expect(avatar).toHaveAttribute("title", "@samwu");
  });
  it("a linked agent is the animal in a square tile, colored from the palette, with product and for-line", () => {
    const c = face(linked);
    const f = c.querySelector<HTMLElement>('[data-avatar="agent"]');
    expect(f?.dataset.linked).toBe("true");
    expect(f?.dataset.animal).toBe("duck");
    expect(f?.style.backgroundColor).toBe("var(--oa-presence-2)");
    expect(f?.className).toMatch(/rounded-(md|\[)/);
    expect(f?.className).not.toMatch(/rounded-full/);
    expect(c.textContent).toContain("Claude Code");
    expect(c.textContent).toContain("for Leo Urbina");
  });
  it("an unlinked agent has no animal: dashed outline mark, not linked, for-line", () => {
    const c = face(unlinked);
    const f = c.querySelector<HTMLElement>('[data-avatar="agent"]');
    expect(f?.dataset.linked).toBe("false");
    expect(f?.dataset.animal).toBeUndefined();
    expect(f?.style.backgroundColor).toBe("");
    expect(f?.className).toMatch(/border-dashed/);
    expect(c.textContent).toContain("not linked");
    expect(c.textContent).toContain("for Leo Urbina");
  });
  it("forwards small to the agent tile so chips stay 16px (#3452)", () => {
    const { container } = render(<AuthorFace a={linked} small />);
    const f = container.querySelector<HTMLElement>('[data-avatar="agent"]');
    expect(f?.dataset.linked).toBe("true");
    expect(f?.dataset.animal).toBe("duck");
    expect(f?.className).toMatch(/\bsize-4\b/);
    expect(f?.className).not.toMatch(/\bsize-6\b/);
  });
  it("a person keeps initials in a circle and no agent line", () => {
    const c = face({ ...base, kind: "user", name: "Maya Singh" });
    const f = c.querySelector<HTMLElement>("[data-avatar]");
    expect(f?.dataset.avatar).toBe("");
    expect(f?.textContent).toBe("MS");
    expect(f?.className).toMatch(/rounded-full/);
    expect(c.textContent).toBe("MS");
  });
  it("same name, linked vs unlinked, render differently", () => {
    const a = face(linked).innerHTML;
    const b = face(unlinked).innerHTML;
    expect(a).not.toBe(b);
    expect(b).not.toContain("duck");
  });
  it("linked without an animal falls back to the unlinked look", () => {
    const c = face({ ...linked, animal: undefined });
    const f = c.querySelector<HTMLElement>('[data-avatar="agent"]');
    expect(f?.dataset.linked).toBe("false");
    expect(f?.dataset.animal).toBeUndefined();
    expect(c.textContent).toContain("not linked");
  });
  it("a palette index past the end wraps", () => {
    const c = face({ ...linked, animal: { id: "duck", color: 11 } });
    expect(
      c.querySelector<HTMLElement>('[data-avatar="agent"]')?.style
        .backgroundColor,
    ).toBe(`var(--oa-presence-${11 % PRESENCE_PALETTE_SIZE})`);
  });
  it("a negative palette index stays in range", () => {
    const c = face({ ...linked, animal: { id: "duck", color: -1 } });
    expect(
      c.querySelector<HTMLElement>('[data-avatar="agent"]')?.style
        .backgroundColor,
    ).toBe(`var(--oa-presence-${PRESENCE_PALETTE_SIZE - 1})`);
  });
  it("a linked agent is announced as linked, even with no product", () => {
    const c = face({ ...linked, product: undefined });
    expect(c.querySelector(".sr-only")?.textContent).toBe("linked, ");
    expect(c.textContent).toContain("for Leo Urbina");
    expect(face(unlinked).querySelector(".sr-only")).toBeNull();
  });

  it("a linked agent's app shows its mark beside the product, for every kind (agy S6)", () => {
    for (const [product, tag] of [
      ["Claude Code", "IMG"],
      ["Codex", "SPAN"],
      ["Antigravity", "SPAN"],
      ["oh-my-pi", "SPAN"],
      ["pi", "IMG"],
      ["Hermes", "IMG"],
    ] as const) {
      const c = face({ ...linked, product });
      const line = c.querySelector("[data-for]") as HTMLElement;
      const mark = within(line).getByRole("img", { name: product });
      expect(mark.tagName, product).toBe(tag);
      // The name is read once: from the mark, not again from the word.
      expect(line.textContent).toBe(`linked, ${product} · for Leo Urbina`);
      expect(within(line).getByText(product)).toHaveAttribute(
        "aria-hidden",
        "true",
      );
    }
  });
  it("a kind the server has no product for: its token with a first-letter tile (agy S6)", () => {
    const c = face({ ...linked, product: undefined, appKind: "kiro" });
    const line = c.querySelector("[data-for]") as HTMLElement;
    expect(line.textContent).toBe("linked, kiro · for Leo Urbina");
    const mark = within(line).getByRole("img", { name: "kiro" });
    expect(mark.style.maskImage).toContain(encodeURIComponent(">K</text>"));
  });
  it("no mark for an unlinked agent, or a linked one with no app (agy S6)", () => {
    expect(face(unlinked).querySelector('[role="img"], img')).toBeNull();
    const c = face({ ...linked, product: undefined });
    expect(c.querySelector("[data-for]")?.textContent).toBe(
      "linked, for Leo Urbina",
    );
    expect(c.querySelector("[data-for] [role=img], [data-for] img")).toBeNull();
  });
});

describe("#3132 an agent shown as its role", () => {
  it("names the role; the session and who holds the role now are small print", () => {
    const c = face({
      ...linked,
      name: "OA Platform",
      session: "OA Platform L",
      role: { name: "OA Platform", machine: "laptop" },
    });
    expect(c.querySelector("[data-role-session]")?.textContent).toBe(
      "on the laptop · ",
    );
    const moved = face({
      ...linked,
      name: "OA Platform",
      session: "OA Platform L",
      role: {
        name: "OA Platform",
        machine: "laptop",
        holder: "OA Platform W",
        holderMachine: "workstation",
      },
    });
    expect(moved.querySelector("[data-role-session]")?.textContent).toBe(
      "was on the laptop, now on the workstation · ",
    );
    expect(moved.textContent).toContain("for Leo Urbina");
  });

  it("falls back to the app when no machine label is available", () => {
    const c = face({
      ...linked,
      session: "OA Platform L",
      role: { name: "OA Platform" },
    });
    expect(c.querySelector("[data-role-session]")?.textContent).toBe(
      "on Claude Code · ",
    );
  });

  it("an agent with no role shows no session line", () => {
    expect(face(linked).querySelector("[data-role-session]")).toBeNull();
  });

  it("shows 'asked by <name>' in AuthorSub when askedBy is present (#2577 gap 3)", () => {
    const { container } = render(<AuthorSub a={linked} askedBy="Dev Patel" />);
    expect(container.querySelector("[data-for]")?.textContent).toBe(
      "linked, Claude Code · for Leo Urbina · asked by Dev Patel",
    );

    const unlinkedView = render(<AuthorSub a={unlinked} askedBy="Dev" />);
    expect(
      unlinkedView.container.querySelector("[data-for]")?.textContent,
    ).toBe("not linked · for Leo Urbina · asked by Dev");

    const absent = render(<AuthorSub a={linked} />);
    expect(
      absent.container.querySelector("[data-for]")?.textContent,
    ).not.toContain("asked by");
  });
});

describe("#3942 PartyFace, PresenceDot and medium faces", () => {
  const party = (p: {
    linked?: boolean;
    animal?: { id: string; color: number };
  }) => render(<PartyFace p={p} />).container;

  it("an unlinked party draws nothing by default (legacy delivery rows)", () => {
    const c = party({});
    expect(c.querySelector("[data-avatar]")).toBeNull();
  });
  it("with `robot`, an unlinked or unknown party draws the dashed robot", () => {
    const c = render(<PartyFace p={{ linked: false }} robot />).container;
    const f = c.querySelector<HTMLElement>('[data-avatar="agent"]');
    expect(f?.dataset.linked).toBe("false");
    expect(f?.className).toMatch(/border-dashed/);

    const unknown = render(<PartyFace p={{}} robot />).container;
    expect(
      unknown.querySelector<HTMLElement>('[data-avatar="agent"]')?.dataset
        .linked,
    ).toBe("false");
  });
  it("with `robot`, a linked party keeps its animal tile", () => {
    const c = render(
      <PartyFace p={{ linked: true, animal: { id: "fox", color: 2 } }} robot />,
    ).container;
    const f = c.querySelector<HTMLElement>('[data-avatar="agent"]');
    expect(f?.dataset.linked).toBe("true");
    expect(f?.dataset.animal).toBe("fox");
  });
  it("a medium person face is 20px", () => {
    const c = render(
      <AuthorFace a={{ kind: "user", name: "Maya Singh", me: false }} medium />,
    ).container;
    const f = c.querySelector<HTMLElement>("[data-avatar]");
    expect(f?.className).toMatch(/\bsize-5\b/);
  });
  it("a medium agent face forwards medium to the tile", () => {
    const c = render(<AuthorFace a={linked} medium />).container;
    const f = c.querySelector<HTMLElement>('[data-avatar="agent"]');
    expect(f?.className).toMatch(/\bsize-5\b/);
  });
  it("PresenceDot reports live and away", () => {
    const on = render(<PresenceDot on />).container.querySelector<HTMLElement>(
      "[data-presence]",
    );
    expect(on?.dataset.presence).toBe("on");
    const off = render(
      <PresenceDot on={false} />,
    ).container.querySelector<HTMLElement>("[data-presence]");
    expect(off?.dataset.presence).toBe("off");
  });
});
