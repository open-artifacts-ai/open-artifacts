import type { CommentAuthor } from "@oa/shared";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import {
  MentionedText,
  MentionMenu,
  mentionedKeys,
} from "../src/viewer/comments/asks";
import {
  mentionsWithPeople,
  personAsAgent,
} from "../src/viewer/comments/people";

const leo = {
  kind: "user",
  id: "usr_leo",
  name: "Leo Urbina",
  handle: "leo",
  me: true,
} satisfies CommentAuthor;

describe("comment handles (#3718)", () => {
  it("uses the current handle for stored labels, legacy names and repeated mentions", () => {
    const mentions = mentionsWithPeople({
      people: [{ ...leo, mentionedAs: "leo.old" }],
    });
    const { container } = render(
      <MentionedText
        body="Hi @Leo Urbina, @LEO.OLD and @leo.old!"
        mentions={mentions}
      />,
    );
    expect(container).toHaveTextContent("Hi @leo, @leo and @leo!");
    const chips = screen.getAllByRole("button", { name: "@leo" });
    expect(chips).toHaveLength(3);
    expect(chips[0]).toHaveAttribute("data-me");
    expect(container).not.toHaveTextContent(leo.name);
    fireEvent.focus(chips[0]);
    const profile = screen.getByRole("dialog", { name: leo.name });
    expect(profile).toHaveTextContent("@leo");
    fireEvent.keyDown(chips[0], { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("matches the handle without a stored label and respects agent, code, link and word boundaries", () => {
    const mentions = mentionsWithPeople({
      people: [leo],
      mentions: [
        { key: "agent:design", name: "OA Design", delivery: "queued" },
      ],
    });
    const { container } = render(
      <MentionedText
        body={
          "@LEO and @OA Design. Plain @leo.dev @leon `@Leo Urbina` [@leo](https://example.org)"
        }
        mentions={mentions}
        marks
      />,
    );
    expect(screen.getAllByRole("button").map((b) => b.textContent)).toEqual([
      "@leo",
      "@OA Design",
    ]);
    expect(screen.getByRole("button", { name: "@OA Design" })).toHaveAttribute(
      "data-dashed",
    );
    expect(container.querySelector("code")).toHaveTextContent("@Leo Urbina");
    expect(screen.getByRole("link")).toHaveTextContent("@leo");
  });

  it("does not mistake case variants of one person's name and handle for two people", () => {
    render(
      <MentionedText
        body="@Leo"
        mentions={mentionsWithPeople({
          people: [{ ...leo, name: "Leo", mentionedAs: "leo" }],
        })}
      />,
    );
    expect(screen.getByRole("button", { name: "@leo" })).toHaveAttribute(
      "data-me",
    );
  });

  it("keeps the handle for guests without attaching a private profile", () => {
    const { container } = render(
      <MentionedText
        guest
        body="Thanks @Leo Urbina."
        mentions={mentionsWithPeople({ people: [leo] })}
      />,
    );
    expect(container).toHaveTextContent("Thanks @leo.");
    expect(screen.queryByRole("button")).toBeNull();
    expect(container.innerHTML).not.toContain(leo.id);
  });

  it("uses the current handle after an unnamed invitee signs in", () => {
    render(
      <MentionedText
        body="Welcome @Member."
        mentions={mentionsWithPeople({
          people: [{ ...leo, mentionedAs: "Member" }],
        })}
      />,
    );
    const chip = screen.getByRole("button", { name: "@leo" });
    expect(chip).not.toHaveAttribute("data-invited");
    fireEvent.focus(chip);
    expect(screen.getByRole("dialog")).toHaveAccessibleName(leo.name);
  });

  it("keeps a tapped profile open through synthetic mouseout until a tap outside", () => {
    render(
      <MentionedText
        body="@leo"
        mentions={mentionsWithPeople({ people: [leo] })}
      />,
    );
    const handle = screen.getByRole("button", { name: "@leo" });
    fireEvent.pointerDown(handle, { pointerType: "touch" });
    fireEvent.click(handle);
    fireEvent.mouseLeave(handle);
    expect(screen.getByRole("dialog")).toHaveAccessibleName(leo.name);
    fireEvent.pointerDown(document.body, { pointerType: "touch" });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("fits a scrolling profile between an Ask action and the mention when neither side has room", () => {
    const spy = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: HTMLElement) {
        if (this.hasAttribute("data-person-card"))
          return new DOMRect(0, 126, 276, 96);
        if (this.hasAttribute("data-comment"))
          return new DOMRect(0, 0, 320, 400);
        if (this.matches("button[data-option]"))
          return new DOMRect(0, 150, 300, 40);
        if (this.hasAttribute("data-ask-decided"))
          return new DOMRect(0, 10, 300, 30);
        return new DOMRect(0, 100, 50, 20);
      });
    try {
      render(
        <div data-comment="">
          <div data-ask="">
            <button type="button" data-ask-decided="">
              Show
            </button>
            <MentionedText
              body="@leo"
              mentions={mentionsWithPeople({ people: [leo] })}
            />
            <button type="button" data-option="first">
              Annual price
            </button>
          </div>
        </div>,
      );
      const handle = screen.getByRole("button", { name: "@leo" });
      fireEvent.focus(handle);
      const profile = screen.getByRole("dialog");
      expect(profile.className).toContain("bottom-[calc(100%+6px)]");
      expect(profile.style.maxHeight).toBe("54px");
      expect(profile).toHaveClass("overflow-y-auto");
      fireEvent.blur(handle, { relatedTarget: profile });
      expect(profile).toBeInTheDocument();
      fireEvent.blur(profile);
      expect(screen.queryByRole("dialog")).toBeNull();
    } finally {
      spy.mockRestore();
    }
  });

  it("uses a public name only once, and never an active member's email or internal id", () => {
    const unsafe = "hidden@domain.test";
    const matches = [
      personAsAgent({ ...leo, handle: undefined }),
      personAsAgent({ ...leo, id: "usr_2", name: unsafe, handle: unsafe }),
      personAsAgent({ ...leo, id: "usr_3", name: "usr_3", handle: "usr_3" }),
    ];
    const { container } = render(
      <MentionMenu id="people" matches={matches} active={0} onPick={vi.fn()} />,
    );
    expect(
      screen.getAllByRole("option").map((el) => el.getAttribute("aria-label")),
    ).toEqual(["@Leo Urbina", "@Member", "@Member"]);
    expect(container.innerHTML).not.toContain(unsafe);
    expect(container.innerHTML).not.toContain("usr_");
  });

  it("reserves a picked handle for the person, even with an agent of the same name", () => {
    const agent = { key: "agent:leo", name: "Leo", online: true };
    const person = { ...personAsAgent(leo), pickedAt: 0 };
    expect(mentionedKeys("@leo, hi", [agent, person])).toEqual([person.key]);
    expect(mentionedKeys("@leo and @Leo", [agent, person])).toEqual([
      person.key,
      agent.key,
    ]);
    expect(mentionedKeys("@leo.dev", [agent, person])).toEqual([]);
  });

  it.each(["@Member and @Member", "@Member\n\n`@Member` and **@Member**"])(
    "attaches identical invite labels in submission order in %s",
    (body) => {
      const people = ["first", "second"].map((id) => ({
        kind: "user" as const,
        id,
        name: `${id}@example.test`,
        invited: true,
        me: false,
      }));
      render(
        <MentionedText body={body} mentions={mentionsWithPeople({ people })} />,
      );
      const chips = screen.getAllByRole("button", { name: "@Member" });
      expect(chips).toHaveLength(2);
      expect(document.body).not.toHaveTextContent("example.test");
      for (const [i, chip] of chips.entries()) {
        fireEvent.focus(chip);
        expect(screen.getByRole("dialog")).toHaveAccessibleName(
          people[i]?.name,
        );
        fireEvent.blur(chip);
      }
    },
  );

  it("leaves ambiguous invite labels without a profile across paragraphs after an opt-out", () => {
    const { container } = render(
      <MentionedText
        body={"@Member\n\n@Member"}
        mentions={mentionsWithPeople({
          people: [
            {
              kind: "user",
              id: "one",
              name: "one@example.test",
              invited: true,
              me: false,
            },
          ],
        })}
      />,
    );
    expect(container.querySelectorAll("[data-mention-chip]")).toHaveLength(2);
    expect(screen.queryByRole("button")).toBeNull();
    expect(container.innerHTML).not.toContain("one@example.test");
  });

  it("shows a handle and name before access information and keeps agents distinct", () => {
    const matches = [
      personAsAgent({ ...leo, canRead: false }),
      { key: "agent:design", name: "OA Design", online: true },
    ];
    render(
      <MentionMenu id="people" matches={matches} active={0} onPick={vi.fn()} />,
    );
    const [person, agent] = screen.getAllByRole("option");
    expect(person).toHaveAccessibleName(/@leo Leo Urbina.*Can't see this page/);
    expect(within(person).getByText("@leo").tagName).toBe("B");
    expect(person).not.toHaveTextContent(leo.id);
    expect(agent).toHaveAccessibleName(/^@OA Design/);
  });
});
