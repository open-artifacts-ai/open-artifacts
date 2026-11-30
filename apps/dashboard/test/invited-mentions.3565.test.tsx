// #3565 Slice 1: invited people in @-mentions (Full address + Invited badge,
// dashed avatar, subtitles, amber composer/comment pills, composer note, and
// hover/focus/tap detail popover).

import {
  type CommentAuthor,
  type MentionCandidate,
  viewerPath,
} from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AuthorFace, initials } from "../src/viewer/comments/AuthorFace";
import {
  MentionChips,
  MentionedText,
  MentionMenu,
  mentionQuery,
  mentionSpans,
  removeMention,
} from "../src/viewer/comments/asks";
import { MentionMirror } from "../src/viewer/comments/MentionMirror";
import {
  mentionsWithPeople,
  personAsAgent,
} from "../src/viewer/comments/people";
import { installHarness, mount, server } from "./harness";

type Opts = { onHello: () => void; iframe: HTMLIFrameElement; url: string };
vi.mock("../src/viewer/bridge", async () => {
  const { loadArtifactFrame } = await import("../src/viewer/frame");
  return {
    createBridge: (o: Opts) => {
      loadArtifactFrame(o.iframe, o.url);
      return {
        dispose: () => {},
        requestThumbnail: () => {},
        setTheme: () => {},
        setArtifact: () => {},
        scrollTo: () => {},
        setCommentsMode: () => {},
        setComments: () => {},
        focusComment: () => {},
      };
    },
  };
});

installHarness();

const OWNED = (
  fixtures.artifacts.find((a) => a.title === "Landing page") as { id: string }
).id;

const PABLO: MentionCandidate = {
  kind: "user",
  id: "usr_pablo",
  name: "pablo.reyes@mit.edu",
  me: false,
  invited: true,
  canRead: true,
};

const SAM_ORTIZ: MentionCandidate = {
  kind: "user",
  id: "usr_sam_ortiz",
  name: "Sam Ortiz",
  me: false,
  invited: true,
  canRead: false,
};

const PAULA: MentionCandidate = {
  kind: "user",
  id: "usr_paula",
  name: "Paula Andrade",
  me: false,
  canRead: true,
};

describe("initials & AuthorFace for invited members (#3565)", () => {
  it("uses the first letter for an email address and keeps two-letter initials for names", () => {
    expect(initials("pablo.reyes@mit.edu")).toBe("P");
    expect(initials("Sam Ortiz")).toBe("SO");
    expect(initials("Paula Andrade")).toBe("PA");
  });

  it("renders a dashed-ring avatar when invited and solid circle when active", () => {
    const { container, rerender } = render(<AuthorFace a={PABLO} small />);
    const inv = container.querySelector<HTMLElement>("[data-avatar]");
    expect(inv?.dataset.invited).toBe("true");
    expect(inv?.textContent).toBe("P");
    expect(inv?.className).toContain("border-dashed");

    rerender(<AuthorFace a={PAULA} small />);
    const act = container.querySelector<HTMLElement>("[data-avatar]");
    expect(act?.dataset.invited).toBeUndefined();
    expect(act?.textContent).toBe("PA");
    expect(act?.className).not.toContain("border-dashed");
  });
});

describe("mentionQuery, mentionSpans & removeMention with email addresses", () => {
  it("supports searching full email addresses without swallowing earlier mentions", () => {
    expect(mentionQuery("hi @pablo.reyes@mit.edu")).toBe("pablo.reyes@mit.edu");
    expect(mentionQuery("hi @Bob @pablo")).toBe("pablo");
    expect(mentionQuery("hi @pablo.reyes@mit.edu @sam")).toBe("sam");
    expect(mentionQuery("hi @pablo.reyes@mit.edu ")).toBeNull();
    expect(mentionQuery("mail me@mit.edu")).toBeNull();
    expect(mentionQuery("hi @Bob-")).toBe("Bob");
    expect(mentionQuery("hi @Bob's")).toBeNull();
  });

  it("matches and removes @pablo.reyes@mit.edu spans cleanly", () => {
    const entry = personAsAgent(PABLO);
    const text = "Can you check the numbers, @pablo.reyes@mit.edu?";
    const spans = mentionSpans(text, [entry]);
    expect(spans).toEqual([{ key: entry.key, start: 27, end: 47 }]);
    expect(removeMention(text, entry.name, [entry])).toBe(
      "Can you check the numbers,?",
    );
  });
});

describe("MentionMenu, MentionMirror & MentionChips for invited people", () => {
  it("shows Invited badge, dashed avatar, and email/access subtitles in MentionMenu", () => {
    const matches = [PABLO, PAULA, SAM_ORTIZ].map(personAsAgent);
    render(
      <MentionMenu id="menu" matches={matches} active={0} onPick={vi.fn()} />,
    );
    const options = screen.getAllByRole("option");
    expect(options).toHaveLength(3);

    // Unnamed invitee (can read)
    expect(options[0]).toHaveTextContent("pablo.reyes@mit.edu");
    expect(
      within(options[0] as HTMLElement).getByText("Invited"),
    ).toBeVisible();
    expect(
      within(options[0] as HTMLElement).getByText(
        "Hasn't signed in · gets an email",
      ),
    ).toBeVisible();
    expect(
      options[0]?.querySelector<HTMLElement>("[data-avatar]")?.dataset.invited,
    ).toBe("true");

    // Active signed-in member
    expect(options[1]).toHaveTextContent("Paula Andrade");
    expect(within(options[1] as HTMLElement).queryByText("Invited")).toBeNull();
    expect(within(options[1] as HTMLElement).getByText("Person")).toBeVisible();

    // Named invitee (can't see this page)
    expect(options[2]).toHaveTextContent("Sam Ortiz");
    expect(
      within(options[2] as HTMLElement).getByText("Invited"),
    ).toBeVisible();
    expect(
      within(options[2] as HTMLElement).getByText(
        "Hasn't signed in · can't see this page",
      ),
    ).toBeVisible();
  });

  it("renders amber composer pill in MentionMirror and amber dashed-dot chip in MentionChips", () => {
    const ta = document.createElement("textarea");
    document.body.append(ta);
    const pool = [PABLO, PAULA].map(personAsAgent);
    const text = "Check with @pablo.reyes@mit.edu and @Paula Andrade";

    const { container: mirrorDom } = render(
      <MentionMirror field={{ current: ta }} text={text} agents={pool} />,
    );
    const pills = [
      ...mirrorDom.querySelectorAll<HTMLElement>("[data-oa-pill]"),
    ];
    expect(pills).toHaveLength(2);
    expect(pills[0]?.dataset.oaPill).toBe("invited");
    expect(pills[0]?.textContent).toBe("@pablo.reyes@mit.edu");
    expect(pills[1]?.dataset.oaPill).toBe("");
    expect(pills[1]?.textContent).toBe("@Paula Andrade");

    const { container: chipsDom } = render(
      <MentionChips text={text} agents={pool} onRemove={vi.fn()} />,
    );
    const pabloChip = chipsDom.querySelector<HTMLElement>(
      `[data-chip="${pool[0]?.key}"]`,
    );
    expect(pabloChip?.dataset.invited).toBe("true");
    expect(pabloChip?.querySelector("[data-invited-dot]")).not.toBeNull();
    const paulaChip = chipsDom.querySelector<HTMLElement>(
      `[data-chip="${pool[1]?.key}"]`,
    );
    expect(paulaChip?.dataset.invited).toBeUndefined();
    // "Will notify" lists signed-in people only; invitees have their own note.
    expect(chipsDom.textContent).toContain("Will notify Paula Andrade");
    expect(chipsDom.textContent).not.toContain(
      "Will notify pablo.reyes@mit.edu",
    );

    const { container: inviteeOnlyDom } = render(
      <MentionChips
        text="Check with @pablo.reyes@mit.edu"
        agents={pool}
        onRemove={vi.fn()}
      />,
    );
    expect(inviteeOnlyDom.textContent).not.toContain("Will notify");
    ta.remove();
  });
});

describe("MentionedText posted invited pill & hover card", () => {
  it("renders amber pill with dashed dot and opens hover/focus/tap popover with Escape close", async () => {
    const people: CommentAuthor[] = [
      {
        kind: "user",
        id: "usr_pablo",
        name: "pablo.reyes@mit.edu",
        invited: true,
        me: false,
      },
    ];
    const mentions = mentionsWithPeople({ people });
    render(
      <MentionedText
        body="Can you check the numbers, @pablo.reyes@mit.edu?"
        mentions={mentions}
      />,
    );
    const chip = screen.getByRole("button", { name: "@pablo.reyes@mit.edu" });
    expect(chip).toHaveAttribute("data-invited", "true");
    expect(chip).toHaveAccessibleDescription(
      "pablo.reyes@mit.edu: Invited, hasn't signed in yet. Sent by email.",
    );
    expect(screen.queryByRole("tooltip")).toBeNull();

    // Hover opens the detail card; Escape on window (even unfocused) closes it.
    fireEvent.mouseEnter(chip);
    const tip = screen.getByRole("tooltip");
    expect(tip).toHaveTextContent("pablo.reyes@mit.edu");
    expect(tip).toHaveTextContent(
      "Invited, hasn't signed in yet. Sent by email.",
    );

    const esc = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    });
    window.dispatchEvent(esc);
    expect(esc.defaultPrevented).toBe(true);
    await waitFor(() => expect(screen.queryByRole("tooltip")).toBeNull());

    // Focus opens it, and Escape on chip closes it.
    fireEvent.focus(chip);
    expect(screen.getByRole("tooltip")).toBeVisible();
    fireEvent.keyDown(chip, { key: "Escape" });
    expect(screen.queryByRole("tooltip")).toBeNull();

    // Click/tap toggles it open.
    fireEvent.click(chip);
    expect(screen.getByRole("tooltip")).toBeVisible();
  });

  it("never renders invited pill or tooltip for guests", () => {
    const people: CommentAuthor[] = [
      {
        kind: "user",
        id: "usr_pablo",
        name: "pablo.reyes@mit.edu",
        invited: true,
        me: false,
      },
    ];
    const mentions = mentionsWithPeople({ people });
    const { container } = render(
      <MentionedText
        body="Hi @pablo.reyes@mit.edu"
        mentions={mentions}
        guest
      />,
    );
    expect(screen.queryByRole("button")).toBeNull();
    expect(
      container
        .querySelector("[data-mention-chip]")
        ?.getAttribute("data-invited"),
    ).toBeNull();
  });
});

const viewport = (width: number) => {
  vi.spyOn(window, "matchMedia").mockImplementation(
    (q: string) =>
      ({
        matches:
          q === "(min-width: 960px)"
            ? width >= 960
            : q === "(max-width: 600px)"
              ? width <= 600
              : false,
        media: q,
        addEventListener: () => {},
        removeEventListener: () => {},
      }) as unknown as MediaQueryList,
  );
};

describe("Composer end-to-end invited mention flow", () => {
  beforeEach(() => {
    viewport(1280);
    server.use(
      http.post(
        "*/api/v1/artifacts/:id/mention-candidates",
        async ({ request }) => {
          const { q } = (await request.json()) as { q: string };
          const pool = [PABLO, SAM_ORTIZ, PAULA];
          const items = q.trim()
            ? pool.filter((p) =>
                p.name.toLowerCase().includes(q.trim().toLowerCase()),
              )
            : pool;
          return HttpResponse.json({ items });
        },
      ),
    );
  });

  it("picks an unreadable invitee, shows accurate share-first note, and opens share options", async () => {
    mount(viewerPath(OWNED));
    const btn = await screen.findByRole("button", { name: /^Comments/ });
    if (!screen.queryByRole("complementary", { name: "Comments" }))
      fireEvent.click(btn);
    const col = await screen.findByRole("complementary", { name: "Comments" });
    const box = await within(col).findByRole("textbox", {
      name: "Comment on the whole page",
    });
    fireEvent.focus(box);
    fireEvent.change(box, { target: { value: "@sam" } });

    const opt = await screen.findByRole("option", { name: /Sam Ortiz/i });
    expect(within(opt).getByText("Invited")).toBeVisible();
    expect(
      within(opt).getByText("Hasn't signed in · can't see this page"),
    ).toBeVisible();

    fireEvent.mouseDown(opt);
    await waitFor(() => expect(box).toHaveValue("@Sam Ortiz "));

    const note = col.querySelector("[data-invited-note]");
    expect(note).not.toBeNull();
    expect(note).toHaveTextContent(
      "Sam Ortiz hasn't signed in and can't open this page. Share it so they get this by email.",
    );
    expect(note?.textContent).not.toContain("They'll get this by email");
    const shareBtn = within(note as HTMLElement).getByRole("button", {
      name: "Share it",
    });
    fireEvent.click(shareBtn);
    expect(
      await within(col).findByRole("region", {
        name: "Share before commenting",
      }),
    ).toBeVisible();
    // Note stays accurate once the share confirmation is open.
    expect(note).toHaveTextContent(
      "Sam Ortiz hasn't signed in and can't open this page. Share it so they get this by email.",
    );
  });

  it("picks a readable unnamed invitee, shows the invited note without Share it, and drops duplicate Will notify", async () => {
    mount(viewerPath(OWNED));
    const btn = await screen.findByRole("button", { name: /^Comments/ });
    if (!screen.queryByRole("complementary", { name: "Comments" }))
      fireEvent.click(btn);
    const col = await screen.findByRole("complementary", { name: "Comments" });
    const box = await within(col).findByRole("textbox", {
      name: "Comment on the whole page",
    });
    fireEvent.focus(box);
    fireEvent.change(box, { target: { value: "Check @pablo" } });

    const opt = await screen.findByRole("option", {
      name: /pablo\.reyes@mit\.edu/i,
    });
    expect(within(opt).getByText("Invited")).toBeVisible();
    expect(
      within(opt).getByText("Hasn't signed in · gets an email"),
    ).toBeVisible();

    fireEvent.mouseDown(opt);
    await waitFor(() => expect(box).toHaveValue("Check @pablo.reyes@mit.edu "));

    const note = col.querySelector("[data-invited-note]");
    expect(note).not.toBeNull();
    expect(note).toHaveTextContent(
      "pablo.reyes@mit.edu hasn't signed in yet. They'll get this by email and can read it once they sign in.",
    );
    expect(
      within(note as HTMLElement).queryByRole("button", {
        name: "Share it",
      }),
    ).toBeNull();
    expect(col.textContent).not.toContain("Will notify pablo.reyes@mit.edu");
  });
});
