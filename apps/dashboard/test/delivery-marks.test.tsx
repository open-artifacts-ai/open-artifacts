import {
  type Comment,
  type CommentNotified,
  HOSTED_AI_AGENT_KEY,
} from "@oa/shared";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  Delivery,
  DeliveryFaces,
  HELD_AFTER_MS,
  MentionedText,
  newProblems,
  settleCommentForDisplay,
} from "../src/viewer/comments/asks";

const ag = (
  name: string,
  delivery: CommentNotified["delivery"],
  key = `agent:${name}`,
): CommentNotified => ({
  key,
  name,
  linked: true,
  animal: { id: "fox", color: 1 },
  delivery,
});
const comment = (id: string, over: Partial<Comment> = {}) =>
  ({ id, body: "x", ...over }) as unknown as Comment;

describe("#2229 the mark inside the chip", () => {
  const states = [
    ["delivered", false],
    ["seen", false],
    ["queued", true],
    ["gone", true],
  ] as const;
  for (const [d, wait] of states) {
    it(`${d} is ${wait ? "dashed" : "solid"} (#3939)`, () => {
      const { container } = render(
        <MentionedText body="hi @Sirius" mentions={[ag("Sirius", d)]} marks />,
      );
      const chip = container.querySelector("[data-mention-chip]");
      expect(chip?.textContent).toBe("@Sirius");
      expect(chip?.hasAttribute("data-dashed")).toBe(wait);
      expect(chip?.querySelector("[data-avatar]")).toBeNull();
    });
  }
  it("no marks without the prop, and none for a guest", () => {
    const m = [ag("Sirius", "delivered")];
    const a = render(<MentionedText body="hi @Sirius" mentions={m} />);
    expect(a.container.querySelector("[data-dashed]")).toBeNull();
    const b = render(
      <MentionedText body="hi @Sirius" mentions={m} guest marks />,
    );
    expect(b.container.querySelector("[data-dashed]")).toBeNull();
    expect(b.container.querySelector("[data-avatar]")).toBeNull();
  });
  it("details open on hover, focus and tap, and close on Escape", () => {
    const { container } = render(
      <MentionedText
        body="hi @Sirius"
        mentions={[ag("Sirius", "delivered")]}
        marks
      />,
    );
    const chip = container.querySelector("[data-mention-chip]") as HTMLElement;
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.mouseEnter(chip);
    expect(screen.getByRole("dialog").textContent).toContain("Delivered");
    fireEvent.mouseLeave(chip);
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.focus(chip);
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    fireEvent.keyDown(chip, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(chip);
    expect(chip.getAttribute("aria-expanded")).toBe("true");
  });
  it("a held mention's details say so", () => {
    const { container } = render(
      <MentionedText
        body="hi @Sirius"
        mentions={[ag("Sirius", "queued")]}
        marks
      />,
    );
    fireEvent.mouseEnter(
      container.querySelector("[data-mention-chip]") as Element,
    );
    expect(screen.getByRole("dialog").textContent).toContain(
      "Away. Gets this when its machine reconnects",
    );
  });
});

describe("#2229 faces in the header", () => {
  const six = [
    ag("A", "delivered"),
    ag("B", "delivered"),
    ag("C", "delivered"),
    ag("D", "delivered"),
    ag("E", "queued"),
    ag("F", "delivered"),
  ];
  it("shows three faces, +3, and one summary mark with 4 of 6 less the held", () => {
    const { container } = render(<DeliveryFaces told={six} />);
    expect(container.querySelectorAll("[data-avatar]")).toHaveLength(3);
    expect(container.querySelector("[data-more]")?.textContent).toBe("+3");
    expect(container.querySelector("[data-summary]")?.textContent).toBe(
      "5 of 6",
    );
    expect(container.querySelectorAll("[data-mark]")).toHaveLength(1);
    expect(
      container.querySelector("[data-mark]")?.getAttribute("data-mark"),
    ).toBe("wait");
    expect(screen.getByRole("button").getAttribute("aria-label")).toBe(
      "5 of 6 delivered",
    );
  });
  it("two agents all delivered: two faces, two ticks, no count", () => {
    const { container } = render(<DeliveryFaces told={six.slice(0, 2)} />);
    expect(container.querySelectorAll("[data-avatar]")).toHaveLength(2);
    expect(container.querySelector("[data-more]")).toBeNull();
    expect(container.querySelector("[data-summary]")).toBeNull();
    expect(container.querySelector('[data-mark="ok"]')).not.toBeNull();
    expect(screen.getByRole("button").getAttribute("aria-label")).toBe(
      "2 of 2 delivered",
    );
  });
  it("lists every agent on hover, problems first", () => {
    const { container } = render(<DeliveryFaces told={six} />);
    fireEvent.mouseEnter(container.querySelector("button") as Element);
    const rows = [...container.querySelectorAll("[data-told]")];
    expect(rows).toHaveLength(6);
    expect(rows[0]?.textContent).toBe("E: held until it's back");
    expect(rows[1]?.textContent).toBe("A: delivered");
  });
  it("opens on focus", () => {
    const { container } = render(<DeliveryFaces told={six} />);
    fireEvent.focus(container.querySelector("button") as Element);
    expect(screen.getByRole("tooltip")).toBeInTheDocument();
  });
});

describe("#2229 a problem gets its sentence once", () => {
  const held = (id: string) =>
    comment(id, { notified: [ag("Sirius", "queued")] });
  it("counts an observed offline mention and a queued reply as one notice", () => {
    const first = comment("c1", {
      mentions: [ag("Sirius", "queued")],
      requestFacts: [{ key: "agent:Sirius", status: "offline" }],
    });
    const problems = newProblems([first, held("c2")]);
    expect([...problems.keys()]).toEqual(["c1"]);
    expect(problems.get("c1")?.[0]?.fact?.status).toBe("offline");
  });
  it("only the first comment it happens in carries it", () => {
    const cs = [held("c1"), held("c2"), comment("c3")];
    const m = newProblems(cs);
    expect([...m.keys()]).toEqual(["c1"]);
    const { container } = render(<Delivery c={cs[0] as Comment} />);
    expect(container.textContent).toBe(
      "Sirius is offline. Held until it's back.",
    );
    const again = render(
      <Delivery c={cs[1] as Comment} problems={m.get("c2") ?? []} />,
    );
    expect(again.container.textContent).toBe("");
  });
  it("a new agent, or a new state, gets its own", () => {
    const cs = [
      held("c1"),
      comment("c2", { notified: [ag("Sirius", "queued"), ag("Vega", "gone")] }),
      comment("c3", { notified: [ag("Sirius", "gone")] }),
    ];
    const m = newProblems(cs);
    expect(m.get("c2")?.map((p) => p.m.name)).toEqual(["Vega"]);
    expect(m.get("c3")?.map((p) => p.m.name)).toEqual(["Sirius"]);
  });
  it("delivered agents have no line at all", () => {
    const c = comment("c1", {
      mentions: [ag("Sirius", "delivered")],
      notified: [ag("Vega", "seen")],
    });
    expect(render(<Delivery c={c} />).container.textContent).toBe("");
  });
});

describe("#2229 copy and face stack", () => {
  it("expired: the sentence once, and the one-shape hover", () => {
    const c = comment("c1", { notified: [ag("Vega", "gone")] });
    expect(render(<Delivery c={c} />).container.textContent).toBe(
      "Vega didn't get this: it was offline too long. @-mention it to try again.",
    );
    const { container } = render(<DeliveryFaces told={[ag("Vega", "gone")]} />);
    fireEvent.mouseEnter(container.querySelector("button") as Element);
    expect(container.querySelector("[data-told]")?.textContent).toBe(
      "Vega: expired, offline too long",
    );
  });
  it("faces overlap by 3px in a card-coloured ring, the first on top", () => {
    const { container } = render(
      <DeliveryFaces told={[ag("A", "delivered"), ag("B", "delivered")]} />,
    );
    const f = [...container.querySelectorAll<HTMLElement>("[data-face]")];
    expect(f.map((x) => x.style.marginLeft)).toEqual(["0px", "-3px"]);
    expect(Number(f[0]?.style.zIndex)).toBeGreaterThan(
      Number(f[1]?.style.zIndex),
    );
    expect(f[0]?.className).toContain("ring-[1.5px]");
    expect(f[0]?.className).toContain("ring-card");
  });
  it("compact: the summary mark and its count, no faces", () => {
    const { container } = render(
      <DeliveryFaces
        compact
        told={[ag("A", "delivered"), ag("B", "queued")]}
      />,
    );
    expect(container.querySelector("[data-face]")).toBeNull();
    expect(container.querySelector("[data-summary]")?.textContent).toBe(
      "1 of 2",
    );
    expect(screen.getByRole("button").getAttribute("aria-label")).toBe(
      "1 of 2 delivered",
    );
  });

  it("a gone mention: Product's sentence and hover", () => {
    const c = comment("c1", { mentions: [ag("Vega", "gone")] });
    expect(render(<Delivery c={c} />).container.textContent).toBe(
      "Vega isn't on the bus anymore. Mention another agent.",
    );
    const { container } = render(
      <MentionedText body="hi @Vega" mentions={[ag("Vega", "gone")]} marks />,
    );
    fireEvent.mouseEnter(
      container.querySelector("[data-mention-chip]") as Element,
    );
    expect(screen.getByRole("dialog").textContent).toContain("Not on the bus");
  });

  it("Escape on an open mark closes it and goes no further", () => {
    const outer = vi.fn();
    const { container } = render(
      // biome-ignore lint/a11y/noStaticElementInteractions: stands for the panel's key handler
      <div onKeyDown={outer}>
        <MentionedText
          body="hi @Vega"
          mentions={[ag("Vega", "delivered")]}
          marks
        />
      </div>,
    );
    const chip = container.querySelector("[data-mention-chip]") as HTMLElement;
    // Closed: Escape is not ours, it goes on to the panel.
    fireEvent.keyDown(chip, { key: "Escape" });
    expect(outer).toHaveBeenCalledTimes(1);
    outer.mockClear();
    fireEvent.mouseEnter(chip);
    const keep = fireEvent.keyDown(chip, { key: "Escape" });
    expect(keep).toBe(false);
    expect(outer).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).toBeNull();
  });
  it("a second tap closes it, whatever hover or focus the browser fakes", () => {
    const { container } = render(
      <MentionedText
        body="hi @Vega"
        mentions={[ag("Vega", "delivered")]}
        marks
      />,
    );
    const chip = container.querySelector("[data-mention-chip]") as HTMLElement;
    const tap = () => {
      fireEvent.pointerDown(chip, { pointerType: "touch" });
      fireEvent.mouseEnter(chip);
      fireEvent.focus(chip);
      fireEvent.click(chip);
    };
    tap();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    tap();
    expect(screen.queryByRole("dialog")).toBeNull();
  });
  it("details stay inside the comment's column", () => {
    const rect = (l: number, r: number) =>
      ({
        left: l,
        right: r,
        top: 0,
        bottom: 0,
        width: r - l,
        height: 0,
      }) as DOMRect;
    const spy = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: HTMLElement) {
        if (this.hasAttribute("data-comment")) return rect(0, 300);
        if (this.hasAttribute("data-person-card")) {
          const t = this.style.transform.match(/-?\d+/);
          return rect(260 + Number(t?.[0] ?? 0), 360 + Number(t?.[0] ?? 0));
        }
        return rect(0, 0);
      });
    try {
      const { container } = render(
        <li data-comment="c">
          <MentionedText
            body="hi @Vega"
            mentions={[ag("Vega", "delivered")]}
            marks
          />
        </li>,
      );
      fireEvent.mouseEnter(
        container.querySelector("[data-mention-chip]") as Element,
      );
      expect(
        (container.querySelector("[data-person-card]") as HTMLElement).style
          .transform,
      ).toBe("translateX(-60px)");
    } finally {
      spy.mockRestore();
    }
  });
});

describe("the header lists every agent the comment notified", () => {
  const rows = (c: HTMLElement) =>
    [...c.querySelectorAll("[data-told]")].map((r) => r.textContent);
  const hover = (c: HTMLElement) =>
    fireEvent.mouseEnter(c.querySelector("button") as Element);
  it("mentions only", () => {
    const { container } = render(
      <DeliveryFaces mentions={[ag("Sirius", "delivered")]} />,
    );
    hover(container);
    expect(rows(container)).toEqual(["Sirius: delivered"]);
    expect(screen.getByRole("button").getAttribute("aria-label")).toBe(
      "1 of 1 delivered",
    );
  });
  it("notified only", () => {
    const { container } = render(
      <DeliveryFaces told={[ag("Vega", "delivered")]} />,
    );
    hover(container);
    expect(rows(container)).toEqual(["Vega: delivered"]);
  });
  it("a gone mention reads as its chip does, a gone thread agent as before", () => {
    const { container } = render(
      <DeliveryFaces mentions={[ag("X", "gone")]} told={[ag("Y", "gone")]} />,
    );
    hover(container);
    expect(rows(container)).toEqual([
      "X: not on the bus",
      "Y: expired, offline too long",
    ]);
  });
  it("both, mentions first, a duplicate key once", () => {
    const { container } = render(
      <DeliveryFaces
        mentions={[ag("Sirius", "delivered"), ag("Vega", "delivered")]}
        told={[ag("Rigel", "delivered"), ag("Vega", "delivered")]}
      />,
    );
    hover(container);
    expect(rows(container)).toEqual([
      "Sirius: delivered",
      "Vega: delivered",
      "Rigel: delivered",
    ]);
    expect(screen.getByRole("button").getAttribute("aria-label")).toBe(
      "3 of 3 delivered",
    );
  });
});

describe("a queued notice is sending until the comment is 30s old", () => {
  afterEach(() => vi.useRealTimers());
  const T0 = Date.parse("2026-11-12T10:00:00Z");
  const at = (ms: number) => new Date(T0 + ms).toISOString();
  it("header: sending, then held once the timer passes 30s", () => {
    vi.useFakeTimers({ now: T0 + 5_000 });
    const { container } = render(
      <DeliveryFaces told={[ag("Vega", "queued")]} createdAt={at(0)} />,
    );
    expect(container.querySelector('[data-mark="sending"]')).not.toBeNull();
    expect(container.querySelector('[data-mark="wait"]')).toBeNull();
    fireEvent.mouseEnter(container.querySelector("button") as Element);
    expect(container.querySelector("[data-told]")?.textContent).toBe(
      "Vega: sending",
    );
    act(() => {
      vi.advanceTimersByTime(HELD_AFTER_MS);
    });
    expect(container.querySelector('[data-mark="wait"]')).not.toBeNull();
    expect(container.querySelector("[data-told]")?.textContent).toBe(
      "Vega: held until it's back",
    );
  });
  it("a clock running behind cannot stretch sending past 30s", () => {
    vi.useFakeTimers({ now: T0 - 600_000 });
    const { container } = render(
      <DeliveryFaces told={[ag("Vega", "queued")]} createdAt={at(0)} />,
    );
    expect(container.querySelector('[data-mark="sending"]')).not.toBeNull();
    act(() => {
      vi.advanceTimersByTime(HELD_AFTER_MS + 10);
    });
    expect(container.querySelector('[data-mark="wait"]')).not.toBeNull();
  });
  it("header: already over 30s old is held at once, no timer left", () => {
    vi.useFakeTimers({ now: T0 + HELD_AFTER_MS + 1 });
    const { container } = render(
      <DeliveryFaces told={[ag("Vega", "queued")]} createdAt={at(0)} />,
    );
    expect(container.querySelector('[data-mark="wait"]')).not.toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });
  it("chip: sending, then held", () => {
    vi.useFakeTimers({ now: T0 + 1_000 });
    const { container } = render(
      <MentionedText
        body="hi @Vega"
        mentions={[ag("Vega", "queued")]}
        marks
        createdAt={at(0)}
      />,
    );
    const chip = container.querySelector("[data-mention-chip]") as Element;
    expect(chip.hasAttribute("data-dashed")).toBe(true);
    fireEvent.mouseEnter(chip);
    expect(screen.getByRole("dialog").textContent).toContain("Sending");
    act(() => {
      vi.advanceTimersByTime(HELD_AFTER_MS);
    });
    expect(chip.hasAttribute("data-dashed")).toBe(true);
    expect(screen.getByRole("dialog").textContent).toContain(
      "Away. Gets this when its machine reconnects",
    );
  });
  it("the held sentence stays hidden under 30s and appears after", () => {
    vi.useFakeTimers({ now: T0 + 2_000 });
    const c = comment("c1", {
      createdAt: at(0),
      notified: [ag("Sirius", "queued")],
    });
    const { container } = render(<Delivery c={c} />);
    expect(container.textContent).toBe("");
    act(() => {
      vi.advanceTimersByTime(HELD_AFTER_MS);
    });
    expect(container.textContent).toBe(
      "Sirius is offline. Held until it's back.",
    );
  });
  it("an expired notice's sentence is not delayed", () => {
    vi.useFakeTimers({ now: T0 + 2_000 });
    const c = comment("c1", {
      createdAt: at(0),
      notified: [ag("Vega", "gone")],
    });
    expect(render(<Delivery c={c} />).container.textContent).toContain(
      "Vega didn't get this",
    );
  });
  it("delivered never shows sending, and sets no timer", () => {
    vi.useFakeTimers({ now: T0 + 1_000 });
    const { container } = render(
      <DeliveryFaces told={[ag("Vega", "delivered")]} createdAt={at(0)} />,
    );
    expect(container.querySelector('[data-mark="sending"]')).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("#3425 busy live session vs away vs delivered", () => {
  const T0 = Date.parse("2026-11-29T08:30:00Z");
  const at = (ms: number) => new Date(T0 + ms).toISOString();
  afterEach(() => vi.useRealTimers());

  it("mention chip, Delivery line, and DeliveryFaces show busy wording immediately with duration", () => {
    vi.useFakeTimers({ now: T0 });
    const busyMention: CommentNotified = {
      ...ag("OA Agy Link", "queued"),
      busy: true,
      busySince: at(-25 * 60_000),
      busyUntil: at(10 * 60_000),
    };
    const { container, rerender } = render(
      <>
        <MentionedText
          body="hi @OA Agy Link"
          mentions={[busyMention]}
          marks
          createdAt={at(-2_000)}
        />
        <Delivery
          c={comment("c1", { createdAt: at(-2_000), mentions: [busyMention] })}
        />
        <DeliveryFaces mentions={[busyMention]} createdAt={at(-2_000)} />
      </>,
    );
    const chip = container.querySelector("[data-mention-chip]") as Element;
    expect(chip.hasAttribute("data-dashed")).toBe(true);
    fireEvent.mouseEnter(chip);
    expect(screen.getByRole("dialog").textContent).toContain(
      "Will reach OA Agy Link when it finishes its current step (busy for 25 min)",
    );
    expect(
      container.querySelector('[data-mention="agent:OA Agy Link"]')
        ?.textContent,
    ).toBe(
      "Will reach OA Agy Link when it finishes its current step (busy for 25 min)",
    );
    // Flip to delivered without reload: busy wording and Delivery line disappear.
    const delivered: CommentNotified = ag("OA Agy Link", "delivered");
    rerender(
      <>
        <MentionedText
          body="hi @OA Agy Link"
          mentions={[delivered]}
          marks
          createdAt={at(-2_000)}
        />
        <Delivery
          c={comment("c1", { createdAt: at(-2_000), mentions: [delivered] })}
        />
        <DeliveryFaces mentions={[delivered]} createdAt={at(-2_000)} />
      </>,
    );
    expect(chip.hasAttribute("data-dashed")).toBe(false);
    expect(screen.getByRole("dialog").textContent).toContain("Delivered");
    expect(
      container.querySelector('[data-mention="agent:OA Agy Link"]'),
    ).toBeNull();
  });

  it("busy live session without busySince omits duration and never shows bare queued or offline", () => {
    vi.useFakeTimers({ now: T0 });
    const busyMention: CommentNotified = {
      ...ag("OA Agy Link", "queued"),
      busy: true,
      busyUntil: at(60_000),
    };
    const { container } = render(
      <MentionedText
        body="hi @OA Agy Link"
        mentions={[busyMention]}
        marks
        createdAt={at(-1_000)}
      />,
    );
    const chip = container.querySelector("[data-mention-chip]") as Element;
    fireEvent.mouseEnter(chip);
    const text = screen.getByRole("dialog").textContent ?? "";
    expect(text).toContain(
      "Will reach OA Agy Link when it finishes its current step",
    );
    expect(text.toLowerCase()).not.toContain("queued");
    expect(text.toLowerCase()).not.toContain("offline");
  });

  it("away or offline session keeps its own wording and never shows busy", () => {
    vi.useFakeTimers({ now: T0 + HELD_AFTER_MS + 1_000 });
    const awayMention = ag("Sirius", "queued");
    const { container } = render(
      <>
        <MentionedText
          body="hi @Sirius"
          mentions={[awayMention]}
          marks
          createdAt={at(0)}
        />
        <Delivery
          c={comment("c1", { createdAt: at(0), mentions: [awayMention] })}
        />
      </>,
    );
    const chip = container.querySelector("[data-mention-chip]") as Element;
    expect(chip.hasAttribute("data-dashed")).toBe(true);
    fireEvent.mouseEnter(chip);
    expect(screen.getByRole("dialog").textContent).toContain(
      "Away. Gets this when its machine reconnects",
    );
    expect(
      container.querySelector('[data-mention="agent:Sirius"]')?.textContent,
    ).toBe("Sirius is offline. Held until it's back.");
  });
});

describe("#4138 pending delivery without a live working report", () => {
  const now = Date.parse("2026-12-09T14:00:00Z");
  const at = (ms: number) => new Date(now + ms).toISOString();
  afterEach(() => vi.useRealTimers());

  it("expires each pending target independently in the header", () => {
    vi.useFakeTimers({ now });
    const targets = ["Manager", "Design"].map((name, i) => ({
      ...ag(name, "queued"),
      busy: true,
      busyUntil: at((i + 1) * 1_000),
    }));
    render(<DeliveryFaces told={targets} />);
    const header = screen.getByRole("button");
    act(() => vi.advanceTimersByTime(1_000));
    expect(header).toHaveAccessibleDescription(
      "Delivery to Manager pending. Will reach Design when it finishes its current step",
    );
    act(() => vi.advanceTimersByTime(1_000));
    expect(header).toHaveAccessibleDescription(
      "Delivery to Manager pending. Delivery to Design pending.",
    );
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps Sending first, then shows a single pending line for an idle agent", () => {
    vi.useFakeTimers({ now });
    const m = { ...ag("Design", "queued"), busy: false };
    const { container } = render(
      <>
        <DeliveryFaces mentions={[m]} told={[m]} createdAt={at(0)} />
        <Delivery
          c={comment("c", { createdAt: at(0), mentions: [m], notified: [m] })}
        />
      </>,
    );
    expect(
      container.querySelector('[data-mark="sending"]'),
    ).toBeInTheDocument();
    expect(container.querySelector("[data-mention]")).toBeNull();
    act(() => vi.advanceTimersByTime(HELD_AFTER_MS));
    expect(
      container.querySelectorAll("[data-mention], [data-notified]"),
    ).toHaveLength(1);
    expect(container.querySelector("[data-mention]")).toHaveTextContent(
      "Delivery to Design pending.",
    );
    expect(container.querySelector('[data-mark="wait"]')).toBeInTheDocument();
    expect(container.textContent).not.toMatch(
      /busy|offline|working|current step/,
    );
  });

  it("expires in place on the delivery line, profile and header, and honors a refresh", () => {
    vi.useFakeTimers({ now });
    const view = (ms: number) => {
      const m = {
        ...ag("Manager", "queued"),
        busy: true,
        busySince: at(-25 * 60_000),
        busyUntil: at(ms),
      };
      return (
        <>
          <MentionedText body="@Manager" mentions={[m]} marks />
          <DeliveryFaces told={[m]} />
          <Delivery c={comment("c", { notified: [m] })} />
        </>
      );
    };
    const { container, rerender } = render(view(1_000));
    const line = container.querySelector("[data-notified]");
    const header = screen.getByRole("button", { name: "0 of 1 delivered" });
    fireEvent.mouseEnter(
      container.querySelector("[data-mention-chip]") as Element,
    );
    expect(screen.getByRole("dialog")).toHaveTextContent("busy for 25 min");
    rerender(view(2_000));
    act(() => vi.advanceTimersByTime(1_999));
    expect(line).toHaveTextContent("busy for 25 min");
    expect(header).toHaveAccessibleDescription(/busy for 25 min/);
    act(() => vi.advanceTimersByTime(1));
    expect(line).toHaveTextContent("Delivery to Manager pending.");
    expect(header).toHaveAccessibleDescription("Delivery to Manager pending.");
    expect(screen.getByRole("dialog")).toHaveTextContent("Delivery pending.");
    expect(container.textContent).not.toMatch(
      /offline|working|current step|busy for/,
    );
    rerender(view(10_000));
    expect(line).toHaveTextContent("busy for 25 min");
  });

  it.each([undefined, "invalid", at(-1)])(
    "never trusts a cached busy claim with deadline %s",
    (busyUntil) => {
      vi.useFakeTimers({ now });
      const m = {
        ...ag("Manager", "queued"),
        busy: true,
        busyUntil,
        busySince: at(-276 * 60_000),
      };
      const { container } = render(
        <Delivery c={comment("c", { mentions: [m] })} />,
      );
      expect(container.textContent).toBe("Delivery to Manager pending.");
      expect(vi.getTimerCount()).toBe(0);
    },
  );
});

describe("#2577 sender-side requestFacts (gap 1)", () => {
  const T0 = Date.UTC(2026, 10, 29, 12, 0, 0);
  const at = (ms: number) => new Date(T0 + ms).toISOString();
  const lapses = new Date(Date.UTC(2026, 11, 6, 12, 0, 0)).toISOString();

  afterEach(() => vi.useRealTimers());

  it("shows Waiting for <owner> immediately on waiting_owner instead of generic queued/sending", () => {
    vi.useFakeTimers({ now: T0 + 1_000 });
    const web: CommentNotified = {
      ...ag("Web", "queued"),
      for: "Sam Patel",
    };
    const facts = [
      { key: "agent:Web", status: "waiting_owner" as const, lapsesAt: lapses },
    ];
    const { container } = render(
      <>
        <MentionedText
          body="hi @Web"
          mentions={[web]}
          requestFacts={facts}
          marks
          createdAt={at(0)}
        />
        <DeliveryFaces
          mentions={[web]}
          requestFacts={facts}
          createdAt={at(0)}
        />
        <Delivery
          c={comment("c1", {
            createdAt: at(0),
            mentions: [web],
            requestFacts: facts,
          })}
        />
      </>,
    );
    const chip = container.querySelector("[data-mention-chip]") as Element;
    expect(chip.hasAttribute("data-dashed")).toBe(true);
    fireEvent.mouseEnter(chip);
    expect(screen.getByRole("dialog").textContent).toContain("Waiting for Sam");
    expect(screen.getByRole("dialog").textContent).not.toContain(
      "Away. Gets this",
    );
    fireEvent.mouseLeave(chip);

    const line = container.querySelector('[data-mention="agent:Web"]');
    expect(line?.getAttribute("data-request-fact")).toBe("waiting_owner");
    expect(line?.textContent).toContain("Waiting for Sam");
    expect(line?.textContent).not.toContain("offline");

    fireEvent.mouseEnter(
      container.querySelector("[data-delivery-faces] button") as Element,
    );
    expect(screen.getByRole("tooltip").textContent).toContain(
      "Waiting for Sam",
    );
  });

  it("shows the 7-day lapsed chip, line, and multi-target row without framing as a refusal", () => {
    vi.useFakeTimers({ now: T0 + 8 * 24 * 3600_000 });
    const web: CommentNotified = {
      ...ag("Web", "queued"),
      for: "Sam Patel",
    };
    const facts = [
      { key: "agent:Web", status: "lapsed" as const, lapsesAt: lapses },
    ];
    const { container } = render(
      <>
        <MentionedText
          body="hi @Web"
          mentions={[web]}
          requestFacts={facts}
          marks
          createdAt={at(0)}
        />
        <DeliveryFaces
          mentions={[web]}
          requestFacts={facts}
          createdAt={at(0)}
        />
        <Delivery
          c={comment("c1", {
            createdAt: at(0),
            mentions: [web],
            requestFacts: facts,
          })}
        />
      </>,
    );
    const chip = container.querySelector("[data-mention-chip]") as Element;
    expect(chip.hasAttribute("data-dashed")).toBe(true);
    fireEvent.mouseEnter(chip);
    expect(screen.getByRole("dialog").textContent).toContain(
      "Lapsed after 7 days",
    );
    fireEvent.mouseLeave(chip);

    const line = container.querySelector('[data-mention="agent:Web"]');
    expect(line?.getAttribute("data-request-fact")).toBe("lapsed");
    expect(line?.textContent).toBe(
      "Sam didn't pass this on. Mention Sam to reach them.",
    );

    fireEvent.mouseEnter(
      container.querySelector("[data-delivery-faces] button") as Element,
    );
    expect(screen.getByRole("tooltip").textContent).toBe(
      "Web: lapsed after 7 days",
    );
  });

  it("shows the offline line immediately when requestFacts reports observed offline", () => {
    vi.useFakeTimers({ now: T0 + 1_000 });
    const web: CommentNotified = {
      ...ag("Web", "queued"),
      for: "Sam Patel",
    };
    const facts = [{ key: "agent:Web", status: "offline" as const }];
    const { container } = render(
      <>
        <MentionedText
          body="hi @Web"
          mentions={[web]}
          requestFacts={facts}
          marks
          createdAt={at(0)}
        />
        <DeliveryFaces
          mentions={[web]}
          requestFacts={facts}
          createdAt={at(0)}
        />
        <Delivery
          c={comment("c1", {
            createdAt: at(0),
            mentions: [web],
            requestFacts: facts,
          })}
        />
      </>,
    );
    const chip = container.querySelector("[data-mention-chip]") as Element;
    expect(chip.hasAttribute("data-dashed")).toBe(true);
    fireEvent.mouseEnter(chip);
    expect(screen.getByRole("dialog").textContent).toContain(
      "Sent. Web is offline and gets it when it is back.",
    );
    fireEvent.mouseLeave(chip);
    const line = container.querySelector('[data-mention="agent:Web"]');
    expect(line?.getAttribute("data-request-fact")).toBe("offline");
    expect(line?.textContent).toBe(
      "Sent. Web is offline and gets it when it is back.",
    );

    fireEvent.mouseEnter(
      container.querySelector("[data-delivery-faces] button") as Element,
    );
    expect(screen.getByRole("tooltip").textContent).toBe(
      "Web: offline, gets it when back",
    );
  });

  it("renders HostedAiMark (zero animal tiles) in delivery faces, tooltip, and problems for @Assistant (#5253)", () => {
    const assistant: CommentNotified = {
      key: HOSTED_AI_AGENT_KEY,
      name: "Assistant",
      hosted: true,
      linked: true,
      animal: { id: "rhino", color: 5 },
      delivery: "delivered",
    };
    const busAgent = ag("OA Agy Link", "queued");
    const { container } = render(
      <>
        <DeliveryFaces
          mentions={[assistant]}
          told={[busAgent]}
          createdAt={at(0)}
        />
        <Delivery
          c={comment("c1", {
            createdAt: at(0),
            mentions: [{ ...assistant, delivery: "gone" }],
          })}
        />
      </>,
    );
    const faces = container.querySelector("[data-delivery-faces]");
    expect(faces?.querySelectorAll("[data-hosted-ai-mark]")).toHaveLength(1);
    expect(faces?.querySelectorAll('[data-animal="rhino"]')).toHaveLength(0);
    // Linked bus agent keeps its exact fox animal tile.
    expect(faces?.querySelectorAll('[data-animal="fox"]')).toHaveLength(1);

    fireEvent.mouseEnter(
      container.querySelector("[data-delivery-faces] button") as Element,
    );
    const tip = screen.getByRole("tooltip");
    const asstRow = tip.querySelector(`[data-told="${HOSTED_AI_AGENT_KEY}"]`);
    expect(asstRow?.querySelectorAll("[data-hosted-ai-mark]")).toHaveLength(1);
    expect(asstRow?.querySelectorAll("[data-animal]")).toHaveLength(0);
    const busRow = tip.querySelector('[data-told="agent:OA Agy Link"]');
    expect(busRow?.querySelectorAll('[data-animal="fox"]')).toHaveLength(1);

    const problemRow = container.querySelector(
      `[data-mention="${HOSTED_AI_AGENT_KEY}"]`,
    );
    expect(problemRow?.querySelectorAll("[data-hosted-ai-mark]")).toHaveLength(
      1,
    );
    expect(problemRow?.querySelectorAll("[data-animal]")).toHaveLength(0);
  });
});

describe("#5779 immediate drop vs hold expiry copy", () => {
  it("immediate drop on a reply uses 'not on the bus' copy, never 'offline too long'", () => {
    const dropped = { ...ag("Runtime", "gone"), dropped: true as const };
    const c = comment("c1", { notified: [dropped] });
    expect(render(<Delivery c={c} />).container.textContent).toBe(
      "Runtime isn't on the bus anymore. Mention another agent.",
    );
    const { container } = render(<DeliveryFaces told={[dropped]} />);
    fireEvent.mouseEnter(container.querySelector("button") as Element);
    expect(container.querySelector("[data-told]")?.textContent).toBe(
      "Runtime: not on the bus",
    );
  });

  it("hold-TTL expiry on a reply keeps the 'offline too long' copy", () => {
    const expired = ag("Vega", "gone");
    const c = comment("c1", { notified: [expired] });
    expect(render(<Delivery c={c} />).container.textContent).toBe(
      "Vega didn't get this: it was offline too long. @-mention it to try again.",
    );
    const { container } = render(<DeliveryFaces told={[expired]} />);
    fireEvent.mouseEnter(container.querySelector("button") as Element);
    expect(container.querySelector("[data-told]")?.textContent).toBe(
      "Vega: expired, offline too long",
    );
  });

  it("strips dropped when a later reply from the same agent suppresses gone to seen", () => {
    const c1 = comment("c1", {
      notified: [
        {
          ...ag("Runtime", "gone"),
          for: "Leo",
          dropped: true as const,
        },
      ],
    });
    const c2 = comment("c2", {
      author: {
        kind: "agent",
        name: "Runtime",
        for: "Leo",
        linked: true,
        animal: { id: "fox", color: 1 },
        me: false,
      },
    });
    const settled = settleCommentForDisplay(c1, [c1, c2]);
    expect(settled.notified?.[0]?.delivery).toBe("seen");
    expect(settled.notified?.[0]?.dropped).toBeUndefined();
  });

  it("wraps long agent names on dropped problem rows with overflow-wrap:anywhere", () => {
    const longName = "RuntimeOnAnExtremelyLongMachineNameWithNoSpaces";
    const dropped = { ...ag(longName, "gone"), dropped: true as const };
    const { container } = render(
      <Delivery c={comment("c1", { notified: [dropped] })} />,
    );
    const li = container.querySelector("li[data-notified]");
    expect(li?.className).toContain("[overflow-wrap:anywhere]");
    expect(li?.textContent).toBe(
      `${longName} isn't on the bus anymore. Mention another agent.`,
    );
  });
});
