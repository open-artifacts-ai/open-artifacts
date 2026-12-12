import {
  type ArtifactAgent,
  DEFAULT_RUNTIME_FLAGS,
  R,
  viewerPath,
} from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import {
  act,
  cleanup,
  configure,
  fireEvent,
  getConfig,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { HttpResponse, http } from "msw";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  actor,
  MentionMenu,
  matchAgents,
  mentionedKeys,
  mentionMenuPos,
  mentionQuery,
  nextAskFor,
  removeMention,
  unmatchedMentions,
  unmatchedMessage,
} from "../src/viewer/comments/asks";
import { clockTime } from "../src/viewer/versionDate";
import { installClock, settle } from "./clock";
import {
  calls,
  installHarness,
  lastClient,
  mount,
  server,
  wait,
} from "./harness";
import { FIRST_LOAD_MS } from "./timeouts";

type Opts = {
  iframe: HTMLIFrameElement;
  url: string;
  onHello: () => void;
  onInteracted: () => void;
  onCommentSelect: (a: unknown) => void;
  onCommentPositions: (p: unknown[]) => void;
  onCommentOpen: (id: string) => void;
};
const opts: Opts[] = [];
// #2229: count how often a thread's problems are worked out (passes through).
const problemCalls = vi.hoisted(() => [] as unknown[]);
vi.mock("../src/viewer/comments/asks", async (orig) => {
  const m = await orig<typeof import("../src/viewer/comments/asks")>();
  return {
    ...m,
    newProblems: (cs: Parameters<typeof m.newProblems>[0]) => {
      problemCalls.push(cs);
      return m.newProblems(cs);
    },
  };
});
const setMode = vi.fn();
const setComments = vi.fn();
const focus = vi.fn();
// Like the real bridge, the mock loads the frame (Shell ignores earlier loads).
vi.mock("../src/viewer/bridge", async () => {
  const { loadArtifactFrame } = await import("../src/viewer/frame");
  return {
    createBridge: (o: Opts) => {
      loadArtifactFrame(o.iframe, o.url);
      opts.push(o);
      return {
        dispose: () => {},
        requestThumbnail: () => {},
        setTheme: () => {},
        setArtifact: () => {},
        scrollTo: () => {},
        setCommentsMode: setMode,
        setComments,
        focusComment: focus,
      };
    },
  };
});

installHarness();

// Most waits here follow a write: the PATCH or POST, then the list refetch it
// invalidates (a second round trip through MSW), then the render. Each hop is
// CPU-bound and slows about 30x on a loaded runner (#1004), which can pass
// setup.ts's 5 s asyncUtilTimeout. Stay under the test timeout so a wait that
// never resolves still reports its own failure.
const defaultAsyncTimeout = getConfig().asyncUtilTimeout;
beforeAll(() => configure({ asyncUtilTimeout: FIRST_LOAD_MS }));
afterAll(() => configure({ asyncUtilTimeout: defaultAsyncTimeout }));

/** A viewport: matchMedia answers the two breakpoints the comments layout uses. */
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
const hello = () =>
  act(async () => {
    await waitFor(() => expect(opts.length).toBeGreaterThan(0));
    opts.at(-1)?.onHello();
  });
/** The column starts closed (#1731): open it with the Comments button. */
const col = async () => {
  const b = await screen.findByRole("button", { name: /^Comments/ });
  if (!screen.queryByRole("complementary", { name: "Comments" }))
    fireEvent.click(b);
  return screen.findByRole("complementary", { name: "Comments" });
};
const OWNED = (
  fixtures.artifacts.find((a) => a.title === "Landing page") as { id: string }
).id;

const askThread = (over: object = {}, askOver: object = {}) => ({
  id: "t-ask",
  anchor: { kind: "note" },
  version: 1,
  status: "open",
  resolvedBy: null,
  resolvedAt: null,
  createdAt: "2026-11-05T10:00:00Z",
  comments: [
    {
      id: "c-ask",
      body: "Which layout?",
      author: {
        kind: "user",
        id: "owner",
        name: "Leo",
        agent: "OA Product",
        me: false,
      },
      createdAt: "2026-11-05T10:00:00Z",
      editedAt: null,
      typed: false,
      can: { edit: false, delete: false },
      ask: {
        question: "Which layout?",
        options: [
          { id: "a", label: "List only", detail: "Detail on its own screen" },
          { id: "b", label: "Side by side" },
        ],
        recommended: { optionId: "b", why: "Both stay in view." },
        to: [{ kind: "user", id: "me", name: "Me", me: true }],
        closed: false,
        ...askOver,
      },
    },
  ],
  ...over,
});

const serveThreads = (get: () => unknown[]) =>
  server.use(
    http.get(`*${R.comments(OWNED)}`, () =>
      HttpResponse.json({
        threads: get(),
        open: get().length,
        truncated: false,
      }),
    ),
  );

beforeEach(() => {
  opts.length = 0;
  viewport(1280);
});

/**
 * Kill-switch: comments.ask_cards_v2 is GA (on by default). Tests of the
 * legacy card pin it off; `me` merges extra /me fields (e.g. a guest role).
 */
const askCardsV2Off = (me: object = {}) =>
  server.use(
    http.get("*/api/v1/me", () =>
      HttpResponse.json({
        ...fixtures.me,
        ...me,
        flags: { ...DEFAULT_RUNTIME_FLAGS, "comments.ask_cards_v2": false },
      }),
    ),
  );
afterEach(() => vi.restoreAllMocks());

installClock();

describe("withdrawn asks (#2511)", () => {
  const states: [string, object, RegExp][] = [
    ["withdrawn", { withdrawn: { at: "2026-11-05T11:00:00Z" } }, /^Withdrawn$/],
    [
      "replaced on this page",
      { withdrawn: { at: "2026-11-05T11:00:00Z" }, replacedBy: "c-new" },
      /^Withdrawn\. See the new card\.$/,
    ],
    [
      "replaced on another page",
      {
        withdrawn: {
          at: "2026-11-05T11:00:00Z",
          replacedBy: {
            artifactId: "Ab3dEfGhJk4mNpQr",
            threadId: "Th4dEfGhJk4mNpQr",
            commentId: "Cm4dEfGhJk4mNpQr",
            title: "Launch post",
          },
        },
      },
      /^Withdrawn\. Replaced by a card on Launch post\.$/,
    ],
  ];
  it.each(states)(
    "%s: a line, no options, no buttons, not 'for you'",
    async (_n, over, line) => {
      serveThreads(() => [askThread({}, over)]);
      mount(viewerPath(OWNED));
      const c = await col();
      const card = await waitFor(() => {
        const el = c.querySelector("[data-ask-withdrawn]");
        if (!el) throw new Error("no card");
        return el as HTMLElement;
      });
      expect(
        card.querySelector("[data-ask-withdrawn-line]")?.textContent,
      ).toMatch(line);
      expect(within(card).queryAllByRole("button")).toHaveLength(0);
      expect(within(card).queryByText("List only")).toBeNull();
      expect(c.querySelector("[data-needs-you]")).toBeNull();
    },
  );
  it("'the new card' opens the thread of the card that replaced it", async () => {
    serveThreads(() => [
      askThread(
        { id: "t-old" },
        { withdrawn: { at: "2026-11-05T11:00:00Z" }, replacedBy: "c-new" },
      ),
      {
        ...askThread({ id: "t-new" }, {}),
        comments: [{ ...askThread({}, {}).comments[0], id: "c-new" }],
      },
    ]);
    mount(viewerPath(OWNED));
    const c = await col();
    fireEvent.click(
      await within(c).findByRole("link", { name: "the new card" }),
    );
    await waitFor(() =>
      expect(
        c.querySelector('[data-thread="t-new"]')?.hasAttribute("data-active"),
      ).toBe(true),
    );
  });
  it("links the page a card moved to", async () => {
    serveThreads(() => [askThread({}, states[2]?.[1] ?? {})]);
    mount(viewerPath(OWNED));
    const c = await col();

    const a = await within(c).findByRole("link", { name: "Launch post" });
    expect(a.getAttribute("href")).toBe("/a/Ab3dEfGhJk4mNpQr");
  });
});

describe("asks on the comments column", () => {
  it("links a URL in the question", async () => {
    serveThreads(() => [
      askThread({}, { question: "Which of https://a.com/x?" }),
    ]);
    mount(viewerPath(OWNED));
    const c = await col();
    const a = await within(c).findByRole("link", { name: "https://a.com/x" });
    expect(a.getAttribute("href")).toBe("https://a.com/x");
    expect(a.getAttribute("target")).toBe("_blank");
    expect(a.getAttribute("rel")).toBe("noopener noreferrer");
  });
  it("option details have no links, keep other formatting, and a click anywhere picks", async () => {
    let answered: unknown = null;
    serveThreads(() => [
      askThread(
        {},
        {
          options: [
            {
              id: "a",
              label: "List only",
              detail:
                "See https://a.com/x and [the doc](https://b.com/y) with **bold** and `code`",
            },
            { id: "b", label: "Side by side" },
          ],
        },
      ),
    ]);
    server.use(
      http.post(
        `*${R.commentAnswer(OWNED, "t-ask", "c-ask")}`,
        async ({ request }) => {
          answered = await request.json();
          return HttpResponse.json({});
        },
      ),
    );
    mount(viewerPath(OWNED));
    const c = await col();
    const btn = await within(c).findByRole("button", { name: /List only/ });
    expect(btn.querySelector("a")).toBeNull();
    expect(btn.querySelector("strong")?.textContent).toBe("bold");
    expect(btn.querySelector("code")?.textContent).toBe("code");
    expect(btn.textContent).toContain("https://a.com/x");
    expect(btn.textContent).toContain("the doc");
    fireEvent.click(btn.querySelector("strong") as HTMLElement);
    await waitFor(() => expect(answered).toEqual({ optionId: "a" }));
  });
  it("shows a sign-off split and submits a reason with Not yet", async () => {
    askCardsV2Off();
    const sam = { id: "sam", kind: "user", name: "Sam", me: false };
    const me = { id: "me", kind: "user", name: "Me", me: true };
    serveThreads(() => [
      askThread(
        {},
        {
          shape: "signoff",
          signoffState: "split",
          canSignOff: true,
          to: [me, sam],
          options: [
            { id: "ready", label: "Ready" },
            { id: "not_yet", label: "Not yet" },
          ],
          recommended: undefined,
          picks: [
            {
              by: sam,
              at: "2026-11-05T10:00:00Z",
              typed: true,
              optionId: "not_yet",
              reason: "Review the email",
            },
            {
              by: me,
              at: "2026-11-05T10:02:00Z",
              typed: true,
              optionId: "ready",
            },
          ],
        },
      ),
    ]);
    let sent: unknown;
    server.use(
      http.post(
        `*${R.commentAnswer(OWNED, "t-ask", "c-ask")}`,
        async ({ request }) => {
          sent = await request.json();
          return HttpResponse.json({});
        },
      ),
    );
    mount(viewerPath(OWNED));
    const c = await col();
    expect(await within(c).findByText(/Sam · Not yet/)).toHaveTextContent(
      "Review the email",
    );
    fireEvent.click(within(c).getByRole("button", { name: "Not yet" }));
    expect(
      within(c).getByRole("button", { name: "Send reason" }),
    ).toBeDisabled();
    fireEvent.change(within(c).getByLabelText("What needs to change?"), {
      target: { value: "  Check on mobile  " },
    });
    fireEvent.click(within(c).getByRole("button", { name: "Send reason" }));
    await waitFor(() =>
      expect(sent).toEqual({ optionId: "not_yet", reason: "Check on mobile" }),
    );
    fireEvent.click(within(c).getByRole("tab", { name: /Decisions/ }));
    fireEvent.click(await within(c).findByRole("button", { name: "Split 1" }));
    expect(within(c).getByText("Not decided")).toBeInTheDocument();
    expect(within(c).getByText("Not yet")).toBeInTheDocument();
  });

  it("shows the question, options, recommendation and why, and answers with the option id", async () => {
    askCardsV2Off();
    let answered: unknown = null;
    serveThreads(() => [
      askThread(
        {},
        answered
          ? {
              answer: {
                optionId: "a",
                by: { kind: "user", id: "me", name: "Me", me: true },
                at: "2026-11-05T11:00:00Z",
                typed: true,
                yes: true,
              },
            }
          : {},
      ),
    ]);
    server.use(
      http.post(
        `*${R.commentAnswer(OWNED, "t-ask", "c-ask")}`,
        async ({ request }) => {
          answered = await request.json();
          return HttpResponse.json({});
        },
      ),
    );
    mount(viewerPath(OWNED));
    const c = await col();
    expect(await within(c).findByText("Which layout?")).toBeInTheDocument();
    expect(within(c).getByText("Detail on its own screen")).toBeInTheDocument();
    expect(within(c).getByText("Recommended")).toBeInTheDocument();
    const recommended = within(c).getByRole("button", { name: /Side by side/ });
    expect(recommended).toHaveTextContent("Why: Both stay in view.");
    expect(recommended).not.toHaveAccessibleName(/Both stay in view/);
    expect(recommended).toHaveAccessibleDescription("Why: Both stay in view.");
    expect(within(c).getByText(/1 ask for you/)).toBeInTheDocument();
    fireEvent.click(within(c).getByRole("button", { name: /List only/ }));
    await waitFor(() => expect(answered).toEqual({ optionId: "a" }));
    expect(await within(c).findByText(/You picked A/)).toBeInTheDocument();
  });

  it("an agent asks once in the dated comment header", async () => {
    const base = askThread();
    serveThreads(() => [
      askThread({
        comments: [
          {
            ...base.comments[0],
            author: {
              kind: "agent",
              id: "agent:product",
              name: "OA Product",
              me: false,
              linked: true,
              product: "Claude Code",
              animal: { id: "fox", color: 1 },
            },
          },
        ],
      }),
    ]);
    mount(viewerPath(OWNED));
    const c = await col();
    await within(c).findByText("Which layout?");
    const head = c.querySelector("[data-ask-from]") as HTMLElement;
    expect(head.textContent).toMatch(/^OA Product asks you · /);
    expect(c.querySelectorAll("[data-ask-from]")).toHaveLength(1);
    expect(head.querySelector("[data-agent-tag]")).toBeNull();
  });

  it.each([
    [[{ kind: "user", id: "me", name: "Me", me: true }], "Leo asks you"],
    [[{ kind: "user", id: "u1", name: "Sam", me: false }], "Leo asks Sam"],
    [
      [
        { kind: "user", id: "u1", name: "Sam", me: false },
        { kind: "user", id: "u2", name: "Maya", me: false },
      ],
      "Leo asks Sam and Maya",
    ],
    [
      [
        { kind: "user", id: "u1", name: "Sam", me: false },
        { kind: "user", id: "u2", name: "Maya", me: false },
        { kind: "user", id: "u3", name: "Lee", me: false },
        { kind: "user", id: "u4", name: "Kim", me: false },
      ],
      "Leo asks Sam and 3 others",
    ],
    [[], "Leo asks"],
  ])("names who an ask is for: %#", async (to, expected) => {
    serveThreads(() => [askThread({}, { to })]);
    mount(viewerPath(OWNED));
    const c = await col();
    await within(c).findByText("Which layout?");
    expect(c.querySelector("[data-ask-from]")?.textContent).toContain(
      `${expected} · `,
    );
  });

  it("says who asks, amber while it needs you, with a key badge per option and a Recommended tag", async () => {
    serveThreads(() => [askThread()]);
    mount(viewerPath(OWNED));
    const c = await col();
    await within(c).findByText("Which layout?");
    expect(c.querySelector("[data-ask-from]")?.textContent).toMatch(
      / asks you · /,
    );
    expect(c.querySelector("[data-ask]")).toHaveAttribute("data-needs-you");
    const keys = [...c.querySelectorAll("[data-option-key]")].map(
      (k) => k.textContent,
    );
    expect(keys).toEqual(["A", "B"]);
    expect(
      within(c).getByRole("button", { name: /Side by side/ }),
    ).toHaveTextContent("Recommended");
    expect(
      within(c).getByRole("button", { name: /Side by side/ }),
    ).toHaveAttribute("aria-pressed", "false");
  });

  it("keeps letters on named options", async () => {
    serveThreads(() => [
      askThread(
        {},
        {
          options: [
            { id: "wide", label: "Wide layout" },
            { id: "compact", label: "Compact list" },
          ],
          recommended: undefined,
        },
      ),
    ]);
    mount(viewerPath(OWNED));
    const c = await col();
    await within(c).findByText("Which layout?");
    const keys = [...c.querySelectorAll("[data-option-key]")].map(
      (k) => k.textContent,
    );
    expect(keys).toEqual(["A", "B"]);
  });

  it("keeps option letters even when every id equals its label", async () => {
    serveThreads(() => [
      askThread(
        {},
        {
          options: [
            { id: "yes", label: " Yes " },
            { id: "no", label: "No" },
          ],
          recommended: undefined,
        },
      ),
    ]);
    mount(viewerPath(OWNED));
    const c = await col();
    await within(c).findByText("Which layout?");
    expect(c.querySelectorAll("[data-option-key]")).toHaveLength(2);
  });

  it("omits the letter from the decided line when it equals the label", async () => {
    askCardsV2Off();
    serveThreads(() => [
      askThread(
        { status: "resolved" },
        {
          options: [
            { id: "yes", label: "Yes" },
            { id: "no", label: "No" },
          ],
          recommended: undefined,
          closed: true,
          answer: {
            optionId: "yes",
            by: { kind: "user", id: "me", name: "Me", me: true },
            at: "2026-11-05T11:00:00Z",
            typed: true,
            yes: true,
          },
        },
      ),
    ]);
    mount(viewerPath(OWNED));
    const c = await col();
    fireEvent.click(
      await within(c).findByRole("button", { name: /Show resolved/ }),
    );
    const line = await within(c).findByRole("button", { name: /Show$/ });
    expect(line.textContent).toMatch(/^Which layout\? Yes · you, /);
  });

  it("drops the amber once you have picked", async () => {
    askCardsV2Off();
    serveThreads(() => [
      askThread(
        {},
        {
          answer: {
            optionId: "b",
            by: { kind: "user", id: "me", name: "Me", me: true },
            at: "2026-11-05T11:00:00Z",
            typed: true,
            yes: true,
          },
        },
      ),
    ]);
    mount(viewerPath(OWNED));
    const c = await col();
    await within(c).findByText(/You picked B/);
    expect(c.querySelector("[data-ask]")).not.toHaveAttribute("data-needs-you");
  });

  it("shows 'You picked B · time · Change' and Change reopens the options", async () => {
    askCardsV2Off();
    serveThreads(() => [
      askThread(
        {},
        {
          answer: {
            optionId: "b",
            by: { kind: "user", id: "me", name: "Me", me: true },
            at: "2026-11-05T11:00:00Z",
            typed: true,
            yes: true,
          },
        },
      ),
    ]);
    mount(viewerPath(OWNED));
    const c = await col();
    const side = await within(c).findByRole("button", { name: /Side by side/ });
    expect(side).toHaveAttribute("aria-pressed", "true");
    expect(within(c).getByText(/You picked B/)).toBeInTheDocument();
    expect(within(c).getByRole("button", { name: /List only/ })).toBeDisabled();
    fireEvent.click(within(c).getByRole("button", { name: "Change" }));
    expect(within(c).getByRole("button", { name: /List only/ })).toBeEnabled();
  });

  it("Change, then another option, sends the new answer and locks again once it lands", async () => {
    askCardsV2Off();
    let picked = "b";
    let sent: unknown;
    serveThreads(() => [
      askThread(
        {},
        {
          answer: {
            optionId: picked,
            by: { kind: "user", id: "me", name: "Me", me: true },
            at: "2026-11-05T11:00:00Z",
            typed: true,
            yes: true,
          },
        },
      ),
    ]);
    server.use(
      http.post(
        `*${R.commentAnswer(OWNED, "t-ask", "c-ask")}`,
        async ({ request }) => {
          sent = await request.json();
          picked = "a";
          return HttpResponse.json({});
        },
      ),
    );
    mount(viewerPath(OWNED));
    const c = await col();
    await within(c).findByText(/You picked B/);
    fireEvent.click(within(c).getByRole("button", { name: "Change" }));
    fireEvent.click(within(c).getByRole("button", { name: /List only/ }));
    await waitFor(() => expect(sent).toEqual({ optionId: "a" }));
    expect(await within(c).findByText(/You picked A/)).toBeInTheDocument();
    // The new answer ends Change mode: the others lock again.
    await waitFor(() =>
      expect(
        within(c).getByRole("button", { name: /Side by side/ }),
      ).toBeDisabled(),
    );
    expect(
      within(c).getByRole("button", { name: "Change" }),
    ).toBeInTheDocument();
  });

  it("clears an answer error once the ask shows as answered from elsewhere", async () => {
    askCardsV2Off();
    let answered = false;
    serveThreads(() => [
      askThread(
        {},
        answered
          ? {
              answer: {
                optionId: "a",
                by: { kind: "user", id: "me", name: "Me", me: true },
                at: "2026-11-05T11:00:00Z",
                typed: true,
                yes: true,
              },
            }
          : {},
      ),
    ]);
    server.use(
      http.post(
        `*${R.commentAnswer(OWNED, "t-ask", "c-ask")}`,
        () => new HttpResponse(null, { status: 500 }),
      ),
    );
    mount(viewerPath(OWNED));
    const c = await col();
    fireEvent.click(
      await within(c).findByRole("button", { name: /Side by side/ }),
    );
    expect(await within(c).findByRole("alert")).toBeInTheDocument();
    answered = true;
    server.use(
      http.post(
        `*${R.commentAnswer(OWNED, "t-ask", "c-ask")}`,
        () => new HttpResponse(null, { status: 500 }),
      ),
    );
    // A refetch (here: a second failed tap's settle) now shows the ask answered.
    fireEvent.click(
      await within(c).findByRole("button", { name: /Side by side/ }),
    );
    await waitFor(() =>
      expect(within(c).getByText(/You picked A/)).toBeInTheDocument(),
    );
    await waitFor(() => expect(within(c).queryByRole("alert")).toBeNull());
  });

  it("gives someone it isn't addressed to no answer buttons", async () => {
    serveThreads(() => [
      askThread(
        {},
        { to: [{ kind: "user", id: "x", name: "Sam", me: false }] },
      ),
    ]);
    mount(viewerPath(OWNED));
    const c = await col();
    await within(c).findByText("Which layout?");
    expect(within(c).getByRole("button", { name: /List only/ })).toBeDisabled();
    expect(
      within(c).getByText("Only the people asked can answer."),
    ).toBeInTheDocument();
  });

  it.each([
    [409, "The agent already closed this ask, so it can't be changed."],
    [403, "Only the people this ask is addressed to can answer."],
    [
      400,
      "That option isn't on this ask any more. Reload to see the current ones.",
    ],
  ])("explains a %i in plain words", async (status, copy) => {
    serveThreads(() => [askThread()]);
    server.use(
      http.post(
        `*${R.commentAnswer(OWNED, "t-ask", "c-ask")}`,
        () => new HttpResponse(null, { status }),
      ),
    );
    mount(viewerPath(OWNED));
    const c = await col();
    fireEvent.click(
      await within(c).findByRole("button", { name: /Side by side/ }),
    );
    expect(await within(c).findByRole("alert")).toHaveTextContent(copy);
  });

  // #4354: a memory Always-on card's 409s say why, instead of "closed".
  it.each([
    [
      "version_conflict",
      "This memory item changed (now version 2, proposed at version 1). Save again with alwaysOn: true to confirm the latest text.",
      "This item changed after the ask was posted. Reload to see the latest version.",
    ],
    [
      "memory_full",
      "Always-on memory is already 5000 of 4000 characters. Trim an existing always-on rule or raise the limit in Settings > Experimental first.",
      "Always-on memory is already 5000 of 4000 characters. Trim an existing always-on rule or raise the limit in Settings > Experimental first.",
    ],
    [
      "memory_full",
      "",
      "Always-on memory is over its limit. Trim an Always-on rule or raise the limit in Settings > Experimental.",
    ],
    [
      "conflict",
      "This memory item has expired, so it cannot be made always-on.",
      "This memory item has expired, so it cannot be made always-on.",
    ],
    [
      "conflict",
      "That thread is resolved",
      "The agent already closed this ask, so it can't be changed.",
    ],
    [
      "withdrawn",
      "That ask was withdrawn",
      "The agent already closed this ask, so it can't be changed.",
    ],
  ])("explains a 409 %s (%j) in plain words", async (code, message, copy) => {
    serveThreads(() => [askThread()]);
    server.use(
      http.post(`*${R.commentAnswer(OWNED, "t-ask", "c-ask")}`, () =>
        HttpResponse.json({ error: { code, message } }, { status: 409 }),
      ),
    );
    mount(viewerPath(OWNED));
    const c = await col();
    fireEvent.click(
      await within(c).findByRole("button", { name: /Side by side/ }),
    );
    expect(await within(c).findByRole("alert")).toHaveTextContent(copy);
  });

  it("collapses a decided, closed ask to one line that toggles, with a reply link", async () => {
    askCardsV2Off();
    serveThreads(() => [
      askThread(
        { status: "resolved" },
        {
          closed: true,
          answer: {
            optionId: "b",
            by: { kind: "user", id: "me", name: "Me", me: true },
            at: "2026-11-05T11:00:00Z",
            typed: true,
            yes: true,
          },
        },
      ),
    ]);
    mount(viewerPath(OWNED));
    const c = await col();
    fireEvent.click(
      await within(c).findByRole("button", { name: /Show resolved/ }),
    );
    const line = await within(c).findByRole("button", { name: /Show$/ });
    // The triangle is decoration: the name ends in "Show", not the glyph.
    expect(line).toHaveTextContent(/Which layout\? B, Side by side · you, .+/);
    // versionDate, not a 24-hour HH:MM.
    expect(line.textContent).not.toMatch(/\d\d:\d\d/);
    expect(line).toHaveAttribute("aria-expanded", "false");
    expect(within(c).queryByRole("button", { name: /List only/ })).toBeNull();
    fireEvent.click(line);
    expect(within(c).getByRole("button", { name: /List only/ })).toBeDisabled();
    expect(line).toHaveTextContent("Hide ▴");
    fireEvent.click(line);
    expect(within(c).queryByRole("button", { name: /List only/ })).toBeNull();
    fireEvent.click(
      within(c).getByRole("button", { name: "Reply to ask for a change" }),
    );
    expect(
      await within(c).findByRole("textbox", { name: "Reply" }),
    ).toBeInTheDocument();
  });

  it("a second Reply on the open thread moves the caret back into the box (#3042 review)", async () => {
    askCardsV2Off();
    // A decided ask keeps its "Reply to ask for a change" link, which opens the
    // reply box of a thread that is already open: the caret has to come back.
    serveThreads(() => [
      askThread(
        {},
        {
          closed: true,
          answer: {
            optionId: "b",
            by: { kind: "user", id: "me", name: "Me", me: true },
            at: "2026-11-05T11:00:00Z",
            typed: true,
            yes: true,
          },
        },
      ),
    ]);
    mount(viewerPath(OWNED));
    const c = await col();
    fireEvent.click(await within(c).findByRole("button", { name: "Reply" }));
    const box = await within(c).findByRole("textbox", { name: "Reply" });
    await waitFor(() => expect(document.activeElement).toBe(box));
    // The reader clicked away and asks again.
    box.blur();
    expect(document.activeElement).not.toBe(box);
    fireEvent.click(
      within(c).getByRole("button", { name: "Reply to ask for a change" }),
    );
    await waitFor(() => expect(document.activeElement).toBe(box));
  });

  it("Next ask goes to the following ask in page order, wrapping around", async () => {
    const mk = (id: string, anchor: object) => {
      const t = askThread({ id, anchor });
      (t.comments[0] as { id: string }).id = `c-${id}`;
      return t;
    };
    const text = (exact: string) => ({
      kind: "text",
      version: 1,
      exact,
      prefix: "",
      suffix: "",
    });
    // Created in the reverse of page order.
    const tText2 = mk("t2", text("two"));
    const tText1 = mk("t1", text("one"));
    const tNote = mk("n", { kind: "note" });
    serveThreads(() => [tText2, tText1, tNote]);
    mount(viewerPath(OWNED));
    const c = await col();
    await within(c).findAllByText("Which layout?");
    await hello();
    await act(async () =>
      opts.at(-1)?.onCommentPositions([
        { id: "t1", state: "ok", top: 10 },
        { id: "t2", state: "ok", top: 50 },
      ]),
    );
    const next = async (id: string, to: string) => {
      const card = c.querySelector(`[data-thread="${id}"]`) as HTMLElement;
      fireEvent.click(within(card).getByRole("button", { name: /Next ask/ }));
      await waitFor(() =>
        expect(c.querySelector(`[data-thread="${to}"]`)).toHaveAttribute(
          "data-active",
        ),
      );
    };
    await next("n", "t1");
    await next("t1", "t2");
    await next("t2", "n");
  });

  it("says 'Text changed since this ask' on a partial ask anchor", async () => {
    const t = askThread({
      anchor: { kind: "text", version: 1, exact: "x", prefix: "", suffix: "" },
    });
    serveThreads(() => [t]);
    mount(viewerPath(OWNED));
    const c = await col();
    await within(c).findAllByText("Which layout?");
    await hello();
    await act(async () =>
      opts
        .at(-1)
        ?.onCommentPositions([{ id: "t-ask", state: "partial", top: 5 }]),
    );
    expect(
      await within(c).findByText("Text changed since this ask"),
    ).toBeInTheDocument();
  });
});

describe("#2381 deciders on the card", () => {
  const person = (id: string, name: string, me = false) => ({
    kind: "user" as const,
    id,
    name,
    me,
  });
  const maya = person("maya", "Maya");
  const sam = person("sam", "Sam");
  const priya = person("priya", "Priya");
  const me = person("me", "Me", true);
  const pick = (by: ReturnType<typeof person>, optionId: string) => ({
    by,
    optionId,
    at: "2026-11-05T11:00:00Z",
    typed: true,
  });

  // #3794 review: the viewer's own decided pick on a pictured option reads only "✓ Your pick",
  // never also "You weighed in". Someone else's weigh-in on that option still shows.
  for (const decider of [undefined, me]) {
    it(`pictured: the viewer's own decided pick is the decision line alone${decider ? ", decider named" : ""}`, async () => {
      const pic = (id: string) => ({ pictureId: id });
      serveThreads(() => [
        askThread(
          {},
          {
            options: [
              { id: "a", label: "Split", picture: pic("HeroPicA11111111") },
              { id: "b", label: "Centred", picture: pic("HeroPicB11111111") },
            ],
            to: [me, maya],
            ...(decider ? { decider, role: "decide" } : {}),
            picks: [pick(me, "a"), pick(maya, "a")],
            answer: {
              optionId: "a",
              by: me,
              at: "2026-11-05T11:00:00Z",
              typed: true,
              yes: true,
            },
          },
        ),
      ]);
      mount(viewerPath(OWNED));
      const c = await col();
      await waitFor(() =>
        expect(c.querySelector('[data-option="a"]')).not.toBeNull(),
      );
      const box = c
        .querySelector('[data-option="a"]')
        ?.closest("[data-option-box]") as HTMLElement;
      expect(box).toHaveTextContent("✓ Your pick");
      expect(box).not.toHaveTextContent("You weighed in");
      expect(box.textContent).not.toMatch(/You\b.*weighed in/);
      const row = box.querySelector("[data-weigh-ins]");
      expect(row).toHaveTextContent(/^MMaya weighed in$/);
      expect(row?.querySelector('[data-view-by="me"]')).toBeNull();
    });
  }

  it("someone weighing in sees 'who decides', names inside options, and posts a weigh-in", async () => {
    askCardsV2Off();
    let answered: unknown = null;
    serveThreads(() => [
      askThread(
        {},
        {
          to: [maya, priya, me],
          decider: maya,
          role: "weigh",
          picks: [pick(priya, "b")],
        },
      ),
    ]);
    server.use(
      http.post(
        `*${R.commentAnswer(OWNED, "t-ask", "c-ask")}`,
        async ({ request }) => {
          answered = await request.json();
          return HttpResponse.json({});
        },
      ),
    );
    mount(viewerPath(OWNED));
    const c = await col();
    expect(
      await within(c).findByText("Maya decides; you can weigh in"),
    ).toBeInTheDocument();
    // #3794: Priya's view sits inside option B's own box, as a name.
    const viewB = c.querySelector('[data-option="b"] [data-weigh-ins]');
    expect(viewB).toHaveTextContent(/^PPriya$/);
    expect(within(c).queryByText(/Priya weighed in/)).toBeNull();
    fireEvent.click(within(c).getByRole("button", { name: /List only/ }));
    await waitFor(() => expect(answered).toEqual({ optionId: "a" }));
    // A weigh-in is not shown as the decision before the server says so.
    expect(within(c).queryByText(/decided/)).toBeNull();
  });

  it("#3796: people weighing in get no Something else row, before or after weighing in", async () => {
    askCardsV2Off();
    serveThreads(() => [
      askThread(
        {},
        {
          to: [maya, priya, me],
          decider: maya,
          role: "weigh",
          picks: [pick(priya, "b")],
        },
      ),
    ]);
    mount(viewerPath(OWNED));
    const c = await col();
    await within(c).findByText("Maya decides; you can weigh in");
    expect(within(c).queryByText(/Something else/)).toBeNull();
    expect(c.querySelector("[data-own-words]")).toBeNull();
  });

  it("#3796: an unaddressed reader (role absent) gets no Something else row", async () => {
    serveThreads(() => [
      askThread({}, { to: [maya, priya], decider: maya, picks: [] }),
    ]);
    mount(viewerPath(OWNED));
    const c = await col();
    await within(c).findByText("Which layout?");
    expect(within(c).queryByText(/Something else/)).toBeNull();
    expect(c.querySelector("[data-own-words]")).toBeNull();
  });

  it("#3796: the asker's user who is not the decider gets no Something else row", async () => {
    serveThreads(() => [
      askThread(
        {},
        { to: [maya], decider: maya, chosenBy: me, role: undefined, picks: [] },
      ),
    ]);
    mount(viewerPath(OWNED));
    const c = await col();
    await within(c).findByText("Which layout?");
    expect(within(c).queryByText(/Something else/)).toBeNull();
  });

  it("#3796: the decider, and a personal ask you decide, get the row", async () => {
    serveThreads(() => [
      askThread({}, { to: [me, sam], decider: me, role: "decide", picks: [] }),
    ]);
    mount(viewerPath(OWNED));
    expect(
      await within(await col()).findByRole("button", {
        name: /Something else/,
      }),
    ).toBeTruthy();
  });

  it("#3796: a personal ask with no decider named gets the row", async () => {
    serveThreads(() => [askThread({}, { to: [me], picks: [] })]);
    mount(viewerPath(OWNED));
    expect(
      await within(await col()).findByRole("button", {
        name: /Something else/,
      }),
    ).toBeTruthy();
  });

  const enableAskCardsV2 = () => {
    server.use(
      http.get("*/api/v1/me", () =>
        HttpResponse.json({
          ...fixtures.me,
          flags: {
            ...DEFAULT_RUNTIME_FLAGS,
            "comments.ask_cards_v2": true,
          },
        }),
      ),
    );
  };

  it("#3795: kill-switch: flag off keeps legacy after-weigh-in line and Send button", async () => {
    askCardsV2Off();
    const weighed = () =>
      serveThreads(() => [
        askThread(
          {},
          {
            to: [maya, priya, me],
            decider: maya,
            role: "weigh",
            picks: [pick(me, "b")],
          },
        ),
      ]);
    weighed();
    mount(viewerPath(OWNED));
    let c = await col();
    const line = () => c.querySelector("[data-ask-answer]")?.textContent ?? "";
    await waitFor(() => expect(line()).toBe("Your view is in. · Change"));
    expect(line()).not.toContain("Maya");
    expect(line()).not.toContain("guest");
    const changeBtn = within(c).getByRole("button", { name: "Change" });
    expect(changeBtn.classList.contains("underline")).toBe(false);
    cleanup();

    // Named guest with flag OFF also sees legacy line (no guest clause).
    askCardsV2Off({ user: { ...fixtures.me.user, role: "guest" } });
    weighed();
    mount(viewerPath(OWNED));
    c = await col();
    await waitFor(() => expect(line()).toBe("Your view is in. · Change"));
    expect(line()).not.toContain("guest");
    cleanup();

    // Decider with flag OFF sees legacy "Send" button on own-words form.
    serveThreads(() => [
      askThread({}, { to: [me, sam], decider: me, role: "decide", picks: [] }),
    ]);
    mount(viewerPath(OWNED));
    c = await col();
    fireEvent.click(
      await within(c).findByRole("button", { name: /Something else/ }),
    );
    expect(
      await within(c).findByRole("button", { name: "Send" }),
    ).toBeDisabled();
    expect(
      within(c).queryByRole("button", { name: "Decide: my own answer" }),
    ).toBeNull();
  });

  it("#3795: behind comments.ask_cards_v2, after-weigh-in line names decider, underlines Change, and adds guest clause only for named guests", async () => {
    const weighed = () =>
      serveThreads(() => [
        askThread(
          {},
          {
            to: [maya, priya, me],
            decider: maya,
            role: "weigh",
            picks: [pick(me, "b")],
          },
        ),
      ]);
    enableAskCardsV2();
    weighed();
    mount(viewerPath(OWNED));
    let c = await col();
    const line = () => c.querySelector("[data-ask-answer]")?.textContent ?? "";
    await waitFor(() =>
      expect(line()).toBe("Your view is in. Maya decides.Change"),
    );
    expect(line()).not.toMatch(/guest/);
    const changeBtn = within(c).getByRole("button", { name: "Change" });
    expect(changeBtn.classList.contains("underline")).toBe(true);
    cleanup();

    server.use(
      http.get("*/api/v1/me", () =>
        HttpResponse.json({
          ...fixtures.me,
          user: { ...fixtures.me.user, role: "guest" },
          flags: {
            ...DEFAULT_RUNTIME_FLAGS,
            "comments.ask_cards_v2": true,
          },
        }),
      ),
    );
    weighed();
    mount(viewerPath(OWNED));
    c = await col();
    await waitFor(() =>
      expect(line()).toBe(
        "Your view is in. Maya decides. As a guest you weigh in; you don't decide.Change",
      ),
    );
  });

  it("#3795: behind comments.ask_cards_v2, decider own-words submit sits inside the opened box, reads 'Decide: my own answer', and submits trimmed text", async () => {
    let sent: unknown = null;
    enableAskCardsV2();
    serveThreads(() => [
      askThread({}, { to: [me, sam], decider: me, role: "decide", picks: [] }),
    ]);
    server.use(
      http.post(
        `*${R.commentAnswer(OWNED, "t-ask", "c-ask")}`,
        async ({ request }) => {
          sent = await request.json();
          return HttpResponse.json({});
        },
      ),
    );
    mount(viewerPath(OWNED));
    const c = await col();
    const ownTrigger = await within(c).findByRole("button", {
      name: /Something else/,
    });
    // No standalone Decide / Weigh in confirm button before opening own words.
    expect(within(c).queryByRole("button", { name: /^Decide/ })).toBeNull();
    expect(within(c).queryByRole("button", { name: /^Weigh in/ })).toBeNull();
    fireEvent.click(ownTrigger);
    const ownBox = c.querySelector("[data-own-words-box]") as HTMLElement;
    expect(ownBox).not.toBeNull();
    const submit = within(ownBox).getByRole("button", {
      name: "Decide: my own answer",
    });
    expect(submit).toBeDisabled();
    expect(within(c).queryByRole("button", { name: "Send" })).toBeNull();
    expect(submit.className).toContain("bg-[var(--oa-accent)]");
    const box = within(ownBox).getByPlaceholderText(
      "Say what you'd like instead",
    );
    fireEvent.change(box, { target: { value: "   " } });
    expect(submit).toBeDisabled();
    fireEvent.change(box, { target: { value: "  1 + 3 + 5  " } });
    expect(submit).toBeEnabled();
    fireEvent.click(submit);
    await waitFor(() =>
      expect(sent).toEqual({ ownWords: { text: "1 + 3 + 5" } }),
    );
  });

  it("keeps 'Something else' open on failed preset submit with ask_cards_v2 off, and closes it on 1-click preset submit with ask_cards_v2 on", async () => {
    askCardsV2Off();
    // Flag off: failing preset submit leaves the open own-words editor and its draft visible.
    serveThreads(() => [
      askThread({}, { to: [me, sam], decider: me, role: "decide", picks: [] }),
    ]);
    server.use(
      http.post(
        `*${R.commentAnswer(OWNED, "t-ask", "c-ask")}`,
        () => new HttpResponse(null, { status: 500 }),
      ),
    );
    mount(viewerPath(OWNED));
    let c = await col();
    fireEvent.click(
      await within(c).findByRole("button", { name: /Something else/ }),
    );
    const draftOff = within(c).getByPlaceholderText(
      "Say what you'd like instead",
    );
    fireEvent.change(draftOff, { target: { value: "Keep this draft" } });
    fireEvent.click(within(c).getByRole("button", { name: /List only/ }));
    expect(await within(c).findByRole("alert")).toBeInTheDocument();
    expect(c.querySelector("[data-own-words-box]")).not.toBeNull();
    expect(
      within(c).getByPlaceholderText("Say what you'd like instead"),
    ).toHaveValue("Keep this draft");
    cleanup();

    // Flag on: 1-click preset submit closes the own-words editor immediately.
    let sent: unknown = null;
    enableAskCardsV2();
    serveThreads(() => [
      askThread({}, { to: [me, sam], decider: me, role: "decide", picks: [] }),
    ]);
    server.use(
      http.post(
        `*${R.commentAnswer(OWNED, "t-ask", "c-ask")}`,
        async ({ request }) => {
          sent = await request.json();
          return HttpResponse.json({});
        },
      ),
    );
    mount(viewerPath(OWNED));
    c = await col();
    fireEvent.click(
      await within(c).findByRole("button", { name: /Something else/ }),
    );
    expect(c.querySelector("[data-own-words-box]")).not.toBeNull();
    fireEvent.change(
      within(c).getByPlaceholderText("Say what you'd like instead"),
      { target: { value: "Draft discarded by 1-click preset" } },
    );
    fireEvent.click(within(c).getByRole("button", { name: /List only/ }));
    expect(c.querySelector("[data-own-words-box]")).toBeNull();
    await waitFor(() => expect(sent).toEqual({ optionId: "a" }));
  });

  it("#3795: behind comments.ask_cards_v2, a person weighing in commits in one click with no standalone Weigh in button and never sees the decision action", async () => {
    enableAskCardsV2();
    let picks = [pick(priya, "b")];
    let sent: unknown = null;
    serveThreads(() => [
      askThread(
        {},
        {
          to: [maya, priya, me],
          decider: maya,
          role: "weigh",
          picks,
        },
      ),
    ]);
    server.use(
      http.post(
        `*${R.commentAnswer(OWNED, "t-ask", "c-ask")}`,
        async ({ request }) => {
          sent = await request.json();
          picks = [pick(priya, "b"), pick(me, "a")];
          return HttpResponse.json({});
        },
      ),
    );
    mount(viewerPath(OWNED));
    const c = await col();
    await waitFor(() =>
      expect(c.querySelector("[data-ask-decider]")?.textContent).toContain(
        "Maya decides",
      ),
    );
    const noDecisionAction = () => {
      expect(
        within(c).queryByRole("button", { name: "Decide: my own answer" }),
      ).toBeNull();
      expect(within(c).queryByRole("button", { name: /^Decide/ })).toBeNull();
      expect(within(c).queryByRole("button", { name: /^Weigh in/ })).toBeNull();
      expect(within(c).queryByText(/Something else/)).toBeNull();
      expect(c.querySelector("[data-own-words-box]")).toBeNull();
    };
    noDecisionAction();
    // Clicking option A commits immediately in one click.
    fireEvent.click(within(c).getByRole("button", { name: /List only/ }));
    await waitFor(() => expect(sent).toEqual({ optionId: "a" }));
    await waitFor(() =>
      expect(c.querySelector("[data-ask-answer]")?.textContent).toBe(
        "Your view is in. Maya decides.Change",
      ),
    );
    expect(within(c).queryByText(/decided/)).toBeNull();
    noDecisionAction();
  });

  it("#3795: reconfirming the same weigh-in after Change commits in one click and exits edit mode cleanly", async () => {
    enableAskCardsV2();
    let picks = [pick(priya, "a")];
    let posts = 0;
    const makeThread = () =>
      askThread(
        {},
        {
          to: [maya, priya, me],
          decider: maya,
          role: "weigh",
          picks,
        },
      );
    serveThreads(() => [makeThread()]);
    server.use(
      http.post(
        `*${R.commentAnswer(OWNED, "t-ask", "c-ask")}`,
        async ({ request }) => {
          const body = (await request.json()) as { optionId: string };
          posts += 1;
          picks = [...picks.filter((p) => !p.by.me), pick(me, body.optionId)];
          return HttpResponse.json(makeThread().comments[0]);
        },
      ),
    );
    mount(viewerPath(OWNED));
    const c = await col();
    const optB = await within(c).findByRole("button", { name: /Side by side/ });
    // First weigh-in on B commits in one click.
    fireEvent.click(optB);
    await waitFor(() => expect(posts).toBe(1));
    await waitFor(() =>
      expect(c.querySelector("[data-ask-answer]")?.textContent).toBe(
        "Your view is in. Maya decides.Change",
      ),
    );
    // Click Change -> click B again -> commits in one click with no standalone Weigh in button.
    fireEvent.click(within(c).getByRole("button", { name: "Change" }));
    expect(within(c).getByRole("button", { name: "Cancel" })).toBeVisible();
    expect(within(c).queryByRole("button", { name: /^Weigh in/ })).toBeNull();
    fireEvent.click(within(c).getByRole("button", { name: /Side by side/ }));
    await waitFor(() => expect(posts).toBe(2));
    // Edit mode exits even though the picked option ID did not change.
    await waitFor(() =>
      expect(c.querySelector("[data-ask-answer]")?.textContent).toBe(
        "Your view is in. Maya decides.Change",
      ),
    );
    expect(within(c).queryByRole("alert")).toBeNull();
    expect(within(c).queryByRole("button", { name: "Cancel" })).toBeNull();
    expect(within(c).queryByRole("button", { name: /^Weigh in/ })).toBeNull();
  });

  it("#3795 + #3803: behind comments.ask_cards_v2, decider commits in one click (no standalone Decide button), unselected recommended uses neutral border (no green outline), and Something else is a clean solid row (no dashed border)", async () => {
    enableAskCardsV2();
    let sent: unknown = null;
    serveThreads(() => [
      askThread(
        {},
        {
          to: [me, sam],
          decider: me,
          role: "decide",
          picks: [pick(sam, "a")],
        },
      ),
    ]);
    server.use(
      http.post(
        `*${R.commentAnswer(OWNED, "t-ask", "c-ask")}`,
        async ({ request }) => {
          sent = await request.json();
          return HttpResponse.json({});
        },
      ),
    );
    mount(viewerPath(OWNED));
    const c = await col();
    const recBtn = await within(c).findByRole("button", {
      name: /Side by side/,
    });
    // No standalone Decide / Weigh in confirm button under the options.
    expect(within(c).queryByRole("button", { name: /^Decide/ })).toBeNull();
    expect(within(c).queryByRole("button", { name: /^Weigh in/ })).toBeNull();
    // Unselected recommended option (B: Side by side) keeps the Recommended pill and reason,
    // but uses the neutral default option border (no green outline until actually decided).
    expect(recBtn).not.toHaveAttribute("data-recommended-outline");
    expect(recBtn.className).toContain("border-[var(--oa-border)]");
    expect(recBtn.className).not.toContain("border-[var(--oa-success-fg)]");
    expect(recBtn.className).not.toContain("bg-[var(--oa-success-soft)]");
    expect(within(recBtn).getByText("Recommended")).toBeInTheDocument();
    expect(recBtn).toHaveTextContent("Why: Both stay in view.");
    // "Something else…" is a clean solid plain row with no dashed border.
    const ownBtn = within(c).getByRole("button", { name: "Something else…" });
    expect(ownBtn).not.toHaveAttribute("data-own-dashed");
    expect(ownBtn.className).not.toContain("border-dashed");
    expect(ownBtn.className).toContain("border-[var(--oa-border)]");
    expect(ownBtn.className).toContain("font-normal");
    expect(ownBtn.querySelector("b")).toBeNull();
    // Clicking option B commits immediately in one click.
    fireEvent.click(recBtn);
    await waitFor(() => expect(sent).toEqual({ optionId: "b" }));
  });

  it("#3795: decider changing an existing decision commits in one click with no standalone Decide button", async () => {
    enableAskCardsV2();
    let answerOpt = "b";
    let posts = 0;
    const makeThread = () =>
      askThread(
        {},
        {
          to: [me, sam],
          decider: me,
          role: "decide",
          closed: false,
          answer: {
            optionId: answerOpt,
            by: me,
            at: "2026-11-05T11:00:00Z",
            typed: true,
            yes: false,
          },
        },
      );
    serveThreads(() => [makeThread()]);
    server.use(
      http.post(
        `*${R.commentAnswer(OWNED, "t-ask", "c-ask")}`,
        async ({ request }) => {
          const body = (await request.json()) as { optionId: string };
          posts += 1;
          answerOpt = body.optionId;
          return HttpResponse.json(makeThread().comments[0]);
        },
      ),
    );
    mount(viewerPath(OWNED));
    const c = await col();
    const changeBtn = await within(c).findByRole("button", { name: "Change" });
    fireEvent.click(changeBtn);
    expect(within(c).getByRole("button", { name: "Cancel" })).toBeVisible();
    expect(within(c).queryByRole("button", { name: /^Decide/ })).toBeNull();
    fireEvent.click(within(c).getByRole("button", { name: /List only/ }));
    await waitFor(() => expect(posts).toBe(1));
    await waitFor(() =>
      expect(
        c.querySelector('[data-option="a"] [data-decided-tag]')?.textContent,
      ).toBe("✓ You decided"),
    );
    expect(within(c).queryByRole("button", { name: "Cancel" })).toBeNull();
  });

  it("green highlight appears only when an option is decided, never on an unselected recommended option (v2 cards, v2 bars, pictured options)", async () => {
    enableAskCardsV2();
    const alex = person("alex", "Alex");
    const picOpts = [
      {
        id: "a",
        label: "Stacked",
        picture: { pictureId: "HeroPicA11111111" },
      },
      {
        id: "b",
        label: "Side by side",
        picture: { pictureId: "HeroPicB11111111" },
      },
    ];
    serveThreads(() => [
      // 1. Open standard ask with recommended option B
      askThread(
        { id: "t-open" },
        {
          question: "Open standard ask?",
          to: [me, sam],
          decider: me,
          role: "decide",
        },
      ),
      // 2. Decided standard ask where option B was chosen
      askThread(
        { id: "t-decided" },
        {
          question: "Decided standard ask?",
          to: [me, sam],
          decider: me,
          role: "decide",
          closed: true,
          answer: {
            optionId: "b",
            by: me,
            at: "2026-11-05T11:00:00Z",
            typed: true,
            yes: false,
          },
        },
      ),
      // 3. Open 4+ person bar ask with recommended option B
      askThread(
        { id: "t-bars" },
        {
          question: "Open bars ask?",
          to: [me, sam, maya, priya, alex],
          decider: me,
          role: "decide",
          picks: [pick(sam, "a")],
        },
      ),
      // 4. Open pictured ask with recommended option B
      askThread(
        { id: "t-pic" },
        {
          question: "Open pictured ask?",
          options: picOpts,
          to: [me, sam],
          decider: me,
          role: "decide",
        },
      ),
    ]);
    mount(viewerPath(OWNED));
    const c = await col();
    const cardOf = (q: string) => {
      const el = Array.from(c.querySelectorAll("[data-comment]")).find((n) =>
        n.textContent?.includes(q),
      ) as HTMLElement | undefined;
      if (!el) throw new Error(`missing card ${q}`);
      return el;
    };

    await waitFor(() => cardOf("Open standard ask?"));

    // Standard open: unselected recommended option has neutral border, no green highlight, keeps pill & why
    const openRec = cardOf("Open standard ask?").querySelector(
      '[data-option="b"]',
    ) as HTMLElement;
    expect(openRec.className).toContain("border-[var(--oa-border)]");
    expect(openRec.className).not.toContain("border-[var(--oa-success-fg)]");
    expect(openRec.className).not.toContain("bg-[var(--oa-success-soft)]");
    expect(openRec).toHaveTextContent("Recommended");
    expect(openRec).toHaveTextContent("Why: Both stay in view.");

    // Standard decided: winning option HAS green border and green soft background; unpicked does NOT
    const decidedWin = cardOf("Decided standard ask?").querySelector(
      '[data-option="b"]',
    ) as HTMLElement;
    const decidedLose = cardOf("Decided standard ask?").querySelector(
      '[data-option="a"]',
    ) as HTMLElement;
    expect(decidedWin.className).toContain("border-[var(--oa-success-fg)]");
    expect(decidedWin.className).toContain("bg-[var(--oa-success-soft)]");
    expect(decidedLose.className).toContain("border-[var(--oa-border)]");
    expect(decidedLose.className).not.toContain(
      "border-[var(--oa-success-fg)]",
    );

    // 4+ person bar row: unselected recommended option has border-transparent, no green border
    const barsRec = cardOf("Open bars ask?").querySelector(
      '[data-option="b"]',
    ) as HTMLElement;
    expect(barsRec.className).toContain("border-transparent");
    expect(barsRec.className).not.toContain("border-[var(--oa-success-fg)]");
    expect(barsRec).toHaveTextContent("Recommended");

    // Pictured option box: unselected recommended option has neutral border, no green border
    const picRecBox = cardOf("Open pictured ask?")
      .querySelector('[data-option="b"]')
      ?.closest("[data-option-box]") as HTMLElement;
    expect(picRecBox.className).toContain("border-[var(--oa-border)]");
    expect(picRecBox.className).not.toContain("border-[var(--oa-success-fg)]");
  });

  it("kill-switch: flag off (comments.ask_cards_v2: false): unselected recommended option has no green highlight, while decided option does", async () => {
    askCardsV2Off();
    serveThreads(() => [
      askThread(
        { id: "t-legacy-open" },
        {
          question: "Legacy open ask?",
          to: [me, sam],
          decider: me,
          role: "decide",
        },
      ),
      askThread(
        { id: "t-legacy-decided" },
        {
          question: "Legacy decided ask?",
          to: [me, sam],
          decider: me,
          role: "decide",
          closed: false,
          answer: {
            optionId: "b",
            by: me,
            at: "2026-11-05T11:00:00Z",
            typed: true,
            yes: false,
          },
        },
      ),
    ]);
    mount(viewerPath(OWNED));
    const c = await col();
    const cardOf = (q: string) => {
      const el = Array.from(c.querySelectorAll("[data-comment]")).find((n) =>
        n.textContent?.includes(q),
      ) as HTMLElement | undefined;
      if (!el) throw new Error(`missing card ${q}`);
      return el;
    };

    await waitFor(() => cardOf("Legacy open ask?"));
    const openRec = cardOf("Legacy open ask?").querySelector(
      '[data-option="b"]',
    ) as HTMLElement;
    expect(openRec.className).not.toContain("oa-success-fg");
    expect(openRec.className).not.toContain("oa-success-soft");
    expect(openRec).toHaveTextContent("Recommended");
    expect(openRec).toHaveTextContent("Why: Both stay in view.");

    const decidedWin = cardOf("Legacy decided ask?").querySelector(
      '[data-option="b"]',
    ) as HTMLElement;
    expect(decidedWin.className).toContain("ring-[var(--oa-success-fg)]");
    expect(decidedWin.className).toContain("bg-[var(--oa-success-soft)]");
  });

  it("#3795: behind comments.ask_cards_v2, a former weigher on a decided ask sees only the Decided footer, never 'Your view is in.'", async () => {
    enableAskCardsV2();
    serveThreads(() => [
      askThread(
        {},
        {
          to: [maya, priya, me],
          decider: maya,
          role: "weigh",
          closed: true,
          picks: [pick(me, "a"), pick(maya, "b")],
          answer: {
            optionId: "b",
            by: maya,
            at: "2026-11-05T11:00:00Z",
            typed: true,
            yes: false,
          },
        },
      ),
    ]);
    mount(viewerPath(OWNED));
    const c = await col();
    const foot = await waitFor(() => {
      const el = c.querySelector("[data-ask-decided-foot]");
      if (!el) throw new Error("missing decided footer");
      return el as HTMLElement;
    });
    expect(foot.textContent).toMatch(/^Decided \d{2}:\d{2}\.$/);
    expect(c.querySelector("[data-ask-answer]")).toBeNull();
    expect(within(c).queryByText(/Your view is in/)).toBeNull();
  });

  it("#3795: behind comments.ask_cards_v2, an unaddressed reader never sees the decision action", async () => {
    enableAskCardsV2();
    serveThreads(() => [
      askThread({}, { to: [maya, priya], decider: maya, picks: [] }),
    ]);
    mount(viewerPath(OWNED));
    const c = await col();
    await within(c).findByText("Which layout?");
    expect(
      within(c).queryByRole("button", { name: "Decide: my own answer" }),
    ).toBeNull();
    expect(c.querySelector("[data-own-words-box]")).toBeNull();
  });

  it("names the other decider and keeps the weighers on your own ask (kill-switch: flag off)", async () => {
    askCardsV2Off();
    serveThreads(() => [
      askThread({}, { to: [me, sam], decider: me, role: "decide", picks: [] }),
      {
        ...askThread(
          {},
          {
            to: [sam, me],
            decider: sam,
            chosenBy: me,
            chosenReason: "Sam owns pricing.",
            role: "weigh",
            canTakeBack: true,
            picks: [],
          },
        ),
        id: "t-two",
      },
    ]);
    mount(viewerPath(OWNED));
    const c = await col();
    // Kill-switch: flag off (comments.ask_cards_v2: false) preserves pre-v2 rendering.
    expect(
      await within(c).findByText("Sam decides; you can weigh in"),
    ).toBeInTheDocument();
    expect(within(c).getByText("Sam weighs in")).toBeInTheDocument();
    expect(c.querySelector("[data-ask-chosen]")).toBeNull();
    expect(c.querySelector("[data-ask-chosen-reason]")).toBeNull();
    expect(within(c).queryByText("Sam owns pricing.")).toBeNull();
    // Pre-v2: "I'll decide this" sits before the options list.
    const takeBackBtn = within(c).getByRole("button", {
      name: "I'll decide this",
    });
    const twoCard = takeBackBtn.closest("[data-ask]");
    const optsList = twoCard?.querySelector("ul");
    expect(optsList).toBeTruthy();
    expect(
      takeBackBtn.compareDocumentPosition(optsList as Node) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(within(c).queryByText("You decide")).toBeNull();
    expect(within(c).queryByText("Pick an option to decide.")).toBeNull();
  });

  it("#3801: comments.ask_cards_v2 renders single-row attribution, chosenReason beneath who-decides box, and take-back after options", async () => {
    enableAskCardsV2();
    serveThreads(() => [
      askThread(
        {},
        {
          to: [sam, me],
          decider: sam,
          chosenBy: me,
          chosenReason: "Maya said Sam owns pricing.",
          role: "weigh",
          canTakeBack: true,
          picks: [],
        },
      ),
    ]);
    mount(viewerPath(OWNED));
    const c = await col();
    // One who-decides line: your own user chose Sam, so no second "decides" row.
    await waitFor(() =>
      expect(
        c
          .querySelector("[data-ask-chosen]")
          ?.textContent?.replace(/\u00a0/g, " "),
      ).toMatch(/You asked Sam to decide$/),
    );
    expect(within(c).queryByText(/decides/)).toBeNull();
    expect(within(c).getByText("You weigh in")).toBeInTheDocument();
    // chosenReason renders once, directly beneath the who-decides box.
    const reasons = c.querySelectorAll("[data-ask-chosen-reason]");
    expect(reasons).toHaveLength(1);
    expect(reasons[0]?.textContent).toBe("Maya said Sam owns pricing.");
    const deciderBox = c.querySelector("[data-ask-decider]");
    expect(deciderBox?.nextElementSibling).toBe(reasons[0]);
    // v2: "I'll decide this" sits after the options list.
    const takeBackBtn = within(c).getByRole("button", {
      name: "I'll decide this",
    });
    const optsList = c.querySelector("[data-ask] ul");
    expect(optsList).toBeTruthy();
    expect(
      (optsList as Node).compareDocumentPosition(takeBackBtn) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("#3801: comments.ask_cards_v2 omits chosenReason cleanly when absent, null, or blank", async () => {
    const mayaClaude = {
      kind: "agent" as const,
      id: "maya-claude",
      name: "Maya's Claude",
      me: false,
    };
    for (const bad of [undefined, null, "", "   "] as (
      | string
      | null
      | undefined
    )[]) {
      enableAskCardsV2();
      serveThreads(() => [
        askThread(
          {},
          {
            to: [sam, me],
            decider: sam,
            chosenBy: mayaClaude,
            ...(bad !== undefined
              ? { chosenReason: bad as unknown as string }
              : {}),
            role: "weigh",
            picks: [],
          },
        ),
      ]);
      mount(viewerPath(OWNED));
      const c = await col();
      await waitFor(() =>
        expect(
          c
            .querySelector("[data-ask-chosen]")
            ?.textContent?.replace(/\u00a0/g, " "),
        ).toMatch(/Maya's Claude asked Sam to decide$/),
      );
      expect(c.querySelector("[data-ask-chosen-reason]")).toBeNull();
      cleanup();
    }
  });

  it.each([200, 503])(
    "keeps the pass link hidden when the roster has no eligible editor (HTTP %i)",
    async (status) => {
      const t = askThread(
        {},
        { to: [me], decider: me, role: "decide", canPass: true },
      );
      serveThreads(() => [t]);
      server.use(
        http.post(`*${R.artifactMentionCandidates(OWNED)}`, () =>
          HttpResponse.json({ items: [] }, { status }),
        ),
      );
      mount(viewerPath(OWNED));
      const c = await col();
      await waitFor(() =>
        expect(
          lastClient
            .getQueryCache()
            .findAll({ queryKey: ["pass-candidates"] })
            .some(
              (q) => q.state.status === (status === 200 ? "success" : "error"),
            ),
        ).toBe(true),
      );
      expect(
        within(c).queryByRole("button", { name: "Not mine to decide" }),
      ).toBeNull();
    },
  );

  it("passes to an existing editor on a full ask with an optional reason", async () => {
    const t = askThread(
      {},
      {
        to: [me, sam],
        decider: me,
        role: "decide",
        canPass: true,
        passWithin: ["sam", "me"],
      },
    );
    serveThreads(() => [t]);
    let body: unknown;
    server.use(
      http.post(`*${R.artifactMentionCandidates(OWNED)}`, () =>
        HttpResponse.json({ items: [sam, maya] }),
      ),
      http.post(
        `*${R.commentAskDecider(OWNED, "t-ask", "c-ask")}`,
        async ({ request }) => {
          body = await request.json();
          return HttpResponse.json(t.comments[0]);
        },
      ),
    );
    mount(viewerPath(OWNED));
    const c = await col();
    fireEvent.click(
      await within(c).findByRole("button", { name: "Not mine to decide" }),
    );
    expect(within(c).getByText(/This ask has ten people/)).toBeInTheDocument();
    expect(within(c).queryByPlaceholderText("Search by name")).toBeNull();
    expect(
      within(c).queryByRole("combobox", { name: "New decider" }),
    ).toBeNull();
    const row = await within(c).findByRole("button", { name: "Sam" });
    expect(row).toHaveAttribute("aria-pressed", "false");
    expect(within(c).queryByRole("button", { name: "Maya" })).toBeNull();
    expect(row.querySelector(".pass-face")).not.toBeNull();
    fireEvent.click(row);
    expect(row).toHaveAttribute("aria-pressed", "true");
    fireEvent.change(within(c).getByLabelText("Why (optional)"), {
      target: { value: "Sam owns pricing" },
    });
    fireEvent.click(within(c).getByRole("button", { name: "Pass to Sam" }));
    await waitFor(() =>
      expect(body).toEqual({
        passTo: "sam",
        reason: "Sam owns pricing",
        expectedMoves: 0,
      }),
    );
  });

  it("hides 'can weigh in' in the post-pass decider bar once the ask is closed", async () => {
    askCardsV2Off();
    const t = askThread(
      {},
      {
        to: [me, sam],
        decider: sam,
        role: "weigh",
        closed: true,
        handoffs: [
          {
            from: me,
            to: sam,
            at: "2026-11-05T10:30:00Z",
            reason: "Sam owns pricing",
          },
        ],
        answer: {
          optionId: "a",
          by: sam,
          at: "2026-11-05T11:00:00Z",
          typed: true,
          yes: false,
        },
        picks: [
          {
            by: sam,
            optionId: "a",
            at: "2026-11-05T11:00:00Z",
            typed: true,
          },
        ],
      },
    );
    serveThreads(() => [t]);
    mount(viewerPath(OWNED));
    const c = await col();
    fireEvent.click(await within(c).findByRole("button", { name: /Show$/ }));
    await waitFor(() => expect(c.querySelector("[data-ask]")).not.toBeNull());
    expect(within(c).queryByText(/can weigh in/)).toBeNull();
    expect(c.querySelector(".pass-who")).toBeNull();
    expect(c.querySelector(".pass-history")).not.toBeNull();
  });

  it("keeps the open pass picker mounted on background refetch error and styles errors", async () => {
    const t = askThread(
      {},
      {
        to: [me, sam],
        decider: me,
        role: "decide",
        canPass: true,
      },
    );
    serveThreads(() => [t]);
    let failCandidates = false;
    server.use(
      http.post(`*${R.artifactMentionCandidates(OWNED)}`, () =>
        failCandidates
          ? HttpResponse.json({ message: "Too many searches" }, { status: 429 })
          : HttpResponse.json({ items: [sam] }),
      ),
      http.post(`*${R.commentAskDecider(OWNED, "t-ask", "c-ask")}`, () =>
        HttpResponse.json(
          { error: { code: "bad_request", message: "Could not pass ask" } },
          { status: 400 },
        ),
      ),
    );
    mount(viewerPath(OWNED));
    const c = await col();
    fireEvent.click(
      await within(c).findByRole("button", { name: "Not mine to decide" }),
    );
    const passBtn = within(c).getByRole("button", { name: "Pass on" });
    expect(passBtn).toBeDisabled();

    fireEvent.click(await within(c).findByRole("button", { name: "Sam" }));
    fireEvent.change(within(c).getByLabelText("Why (optional)"), {
      target: { value: "Sam owns pricing" },
    });

    // Simulate a background refetch failure while the picker is open.
    failCandidates = true;
    await lastClient.invalidateQueries({ queryKey: ["pass-candidates"] });
    await waitFor(() =>
      expect(
        lastClient
          .getQueryCache()
          .findAll({ queryKey: ["pass-candidates"] })
          .some((q) => q.state.status === "error"),
      ).toBe(true),
    );
    expect(within(c).getByLabelText("Why (optional)")).toHaveValue(
      "Sam owns pricing",
    );

    // Submit error renders with role="alert" and destructive class.
    fireEvent.click(within(c).getByRole("button", { name: "Pass to Sam" }));
    const alert = await within(c).findByRole("alert");
    expect(alert).toHaveClass("pass-error");
    expect(alert).toHaveTextContent(/Could not pass ask/);
  });
  const decidedCardLines = async (pick: RegExp) => {
    const mayaClaude = {
      kind: "agent" as const,
      id: "maya-claude",
      name: "Maya's Claude",
      me: false,
    };
    const myClaude = {
      kind: "agent" as const,
      id: "me-claude",
      name: "Me's Claude",
      me: true,
    };
    const decided = (by: ReturnType<typeof person>) => ({
      closed: true,
      canTakeBack: false,
      answer: {
        optionId: "a",
        by,
        at: "2026-11-05T11:00:00Z",
        typed: true,
        yes: false,
      },
      picks: [{ by, optionId: "a", at: "2026-11-05T11:00:00Z", typed: true }],
    });
    const all: [string, object, string][] = [
      [
        "decider",
        {
          to: [me, sam, priya],
          decider: me,
          chosenBy: mayaClaude,
          role: "decide",
          ...decided(me),
        },
        "Maya's Claude asked you to decide",
      ],
      [
        "weigher",
        {
          to: [sam, me],
          decider: sam,
          chosenBy: mayaClaude,
          role: "weigh",
          ...decided(sam),
        },
        "Maya's Claude asked Sam to decide",
      ],
      [
        "reader",
        {
          to: [sam, priya],
          decider: sam,
          chosenBy: mayaClaude,
          ...decided(sam),
        },
        "Maya's Claude asked Sam to decide",
      ],
      [
        "asker's own user",
        {
          to: [sam, me],
          decider: sam,
          chosenBy: myClaude,
          role: "weigh",
          ...decided(sam),
        },
        "Your Claude asked Sam to decide",
      ],
      [
        "asker's own user, whose agent is Codex",
        {
          to: [sam, me],
          decider: sam,
          chosenBy: { ...myClaude, name: "Atlas", product: "Codex" },
          role: "weigh",
          ...decided(sam),
        },
        "Your Codex asked Sam to decide",
      ],
      [
        "asker's own user, linked Codex",
        {
          to: [sam, me],
          decider: sam,
          chosenBy: {
            ...myClaude,
            name: "Atlas",
            product: "Codex",
            linked: true,
          },
          role: "weigh",
          ...decided(sam),
        },
        "Your Codex asked Sam to decide",
      ],
      [
        "asker's own user, unlinked Codex (no product)",
        {
          to: [sam, me],
          decider: sam,
          chosenBy: { ...myClaude, name: "Codex", linked: false },
          role: "weigh",
          ...decided(sam),
        },
        "Your Codex asked Sam to decide",
      ],
      [
        "asker's own user, unknown agent",
        {
          to: [sam, me],
          decider: sam,
          chosenBy: { ...myClaude, name: "Agent", linked: false },
          role: "weigh",
          ...decided(sam),
        },
        "Your agent asked Sam to decide",
      ],
    ];
    const cases = all.filter(([who]) => pick.test(who));
    expect(cases.length).toBeGreaterThan(0);
    for (const [who, over, line] of cases) {
      enableAskCardsV2();
      serveThreads(() => [askThread({}, over)]);
      mount(viewerPath(OWNED));
      const c = await col();
      const box = await waitFor(() => {
        const el = c.querySelector("[data-ask-chosen]");
        if (!el) throw new Error(`${who}: no chosen line`);
        return el as HTMLElement;
      });
      expect(
        box.textContent?.replace(/\u00a0/g, " ")?.endsWith(line),
        who,
      ).toBe(true);
      // Exactly one who-decides line per viewer, then the weigh-in span.
      const rows = [...c.querySelectorAll("[data-ask-decider] > span")].filter(
        (e) => !e.hasAttribute("data-ask-weighers"),
      );
      expect(rows, who).toHaveLength(1);
      expect(
        c.querySelector("[data-ask-decider]")?.textContent,
        who,
      ).not.toMatch(/decides/);
      expect(
        within(c).queryByRole("button", { name: "I'll decide this" }),
        who,
      ).toBeNull();
      cleanup();
    }
  };
  it("#3801: a decided card keeps who asked whom, per viewer, with no take back", () =>
    decidedCardLines(/^(decider|weigher|reader|asker's own user)$/));
  it("#3801: a linked Codex is named Codex on the line", () =>
    decidedCardLines(/^asker's own user, linked Codex$/));
  it("#3801: an unlinked Codex with no product is named from its own name, not Claude", () =>
    decidedCardLines(/unlinked Codex/));
  it("#3801: an unknown agent gets the neutral label, not Claude", () =>
    decidedCardLines(/unknown agent/));
  it("#3801: a product on the agent wins over its own name", () =>
    decidedCardLines(/whose agent is Codex/));

  it("'I'll decide this' shows only with canTakeBack and posts the take back", async () => {
    let body: unknown = null;
    serveThreads(() => [
      askThread(
        {},
        {
          to: [sam, me],
          decider: sam,
          chosenBy: me,
          role: "weigh",
          canTakeBack: true,
          picks: [],
        },
      ),
    ]);
    server.use(
      http.post(
        `*${R.commentAskDecider(OWNED, "t-ask", "c-ask")}`,
        async ({ request }) => {
          body = await request.json();
          return HttpResponse.json({});
        },
      ),
    );
    mount(viewerPath(OWNED));
    const c = await col();
    fireEvent.click(
      await within(c).findByRole("button", { name: "I'll decide this" }),
    );
    await waitFor(() => expect(body).toEqual({ takeBack: true }));
  });

  it("draws bars and a tally at four or more people, names at three or fewer", async () => {
    serveThreads(() => [
      askThread(
        {},
        {
          to: [me, maya, sam, priya, person("lee", "Lee")],
          decider: me,
          role: "decide",
          picks: [pick(maya, "a"), pick(sam, "a"), pick(priya, "b")],
        },
      ),
    ]);
    mount(viewerPath(OWNED));
    const c = await col();
    expect(await within(c).findByText(/3 of 4 weighed in/)).toBeInTheDocument();
    expect(c.querySelectorAll("[data-option-bar]").length).toBe(2);
    expect(within(c).queryByText(/Maya weighed in/)).toBeNull();
  });

  // #3800: kill-switch: flag off (comments.ask_cards_v2: false) renders bars only — no faces-under-bar row.
  it("#3800: kill-switch: flag off (comments.ask_cards_v2: false) omits faces under bars", async () => {
    askCardsV2Off();
    const lee = person("lee", "Lee");
    const dana = person("dana", "Dana");
    serveThreads(() => [
      askThread(
        {},
        {
          options: [
            { id: "a", label: "The Changelog" },
            { id: "b", label: "Shipped" },
            { id: "c", label: "What's new" },
          ],
          to: [me, maya, sam, priya, lee, dana],
          decider: me,
          role: "decide",
          canPass: true,
          picks: [
            pick(maya, "a"),
            pick(sam, "a"),
            pick(priya, "a"),
            pick(lee, "a"),
            { ...pick(dana, "b"), guest: true },
          ],
        },
      ),
    ]);
    mount(viewerPath(OWNED));
    const c = await col();
    expect(await within(c).findByText(/5 of 5 weighed in/)).toBeInTheDocument();
    expect(c.querySelectorAll("[data-option-bar]").length).toBe(3);
    expect(c.querySelectorAll("[data-option-faces]").length).toBe(0);
    expect(within(c).queryByText(/Picked by/)).toBeNull();
  });

  // #3800: behind comments.ask_cards_v2, the mock's faces under a bar: fixed colour per person, a guest grey, as every viewer.
  const zed = person("zed", "Zed");
  const VIEWER_CASES: [string, object][] = [
    ["decider", { role: "decide", decider: me, canPass: true }],
    ["invited weigher", { role: "weigh", decider: zed }],
    ["unaddressed reader", { decider: zed }],
    ["asker", { decider: zed, canTakeBack: true }],
  ];
  for (const decided of [false, true])
    for (const [viewer, extra] of VIEWER_CASES)
      it(`#3800: faces under a bar behind comments.ask_cards_v2: fixed colours, guest grey, empty option omitted (${viewer}, ${decided ? "decided" : "open"})`, async () => {
        enableAskCardsV2();
        const lee = person("lee", "Lee");
        const dana = person("dana", "Dana");
        const decider = (extra as { decider: typeof me }).decider;
        serveThreads(() => [
          askThread(
            {},
            {
              options: [
                { id: "a", label: "The Changelog" },
                { id: "b", label: "Shipped" },
                { id: "c", label: "What's new" },
              ],
              to: [me, zed, maya, sam, priya, lee, dana],
              picks: [
                pick(maya, "a"),
                pick(sam, "a"),
                pick(priya, "a"),
                pick(lee, "a"),
                { ...pick(dana, "b"), guest: true },
              ],
              ...extra,
              ...(decided
                ? {
                    closed: true,
                    answer: {
                      optionId: "b",
                      by: decider,
                      at: "2026-11-05T11:00:00Z",
                      typed: true,
                      yes: false,
                    },
                  }
                : {}),
            },
          ),
        ]);
        mount(viewerPath(OWNED));
        const c = await col();
        await waitFor(() =>
          expect(c.querySelectorAll("[data-option-faces]").length).toBe(2),
        );
        const colour = (opt: string, i: number) =>
          [
            ...(c
              .querySelector(`[data-option="${opt}"]`)
              ?.closest("li")
              ?.querySelectorAll<HTMLElement>(
                "[data-option-faces] [data-avatar]",
              ) ?? []),
          ][i]?.style.backgroundColor;
        expect(colour("a", 0)).toBe("rgb(122, 75, 209)"); // Maya purple
        expect(colour("a", 1)).toBe("rgb(15, 124, 134)"); // Sam teal
        expect(colour("a", 2)).toBe("rgb(194, 81, 46)"); // Priya orange
        expect(colour("a", 3)).toBe("rgb(74, 106, 31)"); // Lee green
        expect(colour("b", 0)).toBe("rgb(107, 114, 128)"); // guest Dana grey
        // Empty option has no faces row.
        expect(
          c
            .querySelector('[data-option="c"]')
            ?.closest("li")
            ?.querySelector("[data-option-faces]"),
        ).toBeNull();
        // Names reach assistive tech: faces are aria-hidden, a visually hidden line carries them.
        const names = (opt: string) =>
          c
            .querySelector(`[data-option="${opt}"]`)
            ?.closest("li")
            ?.querySelector("[data-option-faces] .sr-only")?.textContent;
        expect(names("a")).toBe("Picked by Maya, Sam, Priya, Lee");
        expect(names("b")).toBe("Picked by Dana (guest)");
      });

  it("#3800: clicking an empty bar row as a weigher behind comments.ask_cards_v2 commits immediately and adds picker face and accessible name", async () => {
    enableAskCardsV2();
    const lee = person("lee", "Lee");
    const dana = person("dana", "Dana");
    let picks = [
      pick(maya, "a"),
      pick(sam, "a"),
      pick(priya, "a"),
      pick(lee, "a"),
      { ...pick(dana, "b"), guest: true },
    ];
    serveThreads(() => [
      askThread(
        {},
        {
          options: [
            { id: "a", label: "The Changelog" },
            { id: "b", label: "Shipped" },
            { id: "c", label: "What's new" },
          ],
          to: [me, zed, maya, sam, priya, lee, dana],
          decider: zed,
          role: "weigh",
          picks,
        },
      ),
    ]);
    server.use(
      http.post(
        `*${R.commentAnswer(OWNED, "t-ask", "c-ask")}`,
        async ({ request }) => {
          const body = (await request.json()) as { optionId: string };
          picks = [...picks, pick(me, body.optionId)];
          return HttpResponse.json({});
        },
      ),
    );
    mount(viewerPath(OWNED));
    const c = await col();
    await waitFor(() =>
      expect(c.querySelectorAll("[data-option-faces]").length).toBe(2),
    );
    // Bar rows replace full option buttons; tally count sits in who-box and footer note sits below.
    expect(c.querySelectorAll("[data-option-barrow]").length).toBe(3);
    expect(c.querySelector("[data-ask-bars-count]")?.textContent).toBe(
      "5 of 6 weighed in",
    );
    expect(c.querySelector("[data-ask-tally]")?.textContent).toBe(
      "The tally decides nothing. Zed picks.",
    );
    const emptyOption = c.querySelector<HTMLButtonElement>('[data-option="c"]');
    expect(emptyOption).not.toBeNull();
    expect(emptyOption?.disabled).toBe(false);
    expect(
      emptyOption?.closest("li")?.querySelector("[data-option-faces]"),
    ).toBeNull();
    // Clicking the empty bar row commits immediately in one click (no standalone Weigh in button).
    expect(within(c).queryByRole("button", { name: /^Weigh in/ })).toBeNull();
    fireEvent.click(emptyOption as HTMLButtonElement);
    await waitFor(() =>
      expect(
        c
          .querySelector('[data-option="c"]')
          ?.closest("li")
          ?.querySelector("[data-option-faces] .sr-only")?.textContent,
      ).toBe(`Picked by ${me.name}`),
    );
    expect(
      c
        .querySelector('[data-option="c"]')
        ?.closest("li")
        ?.querySelectorAll("[data-option-faces] [data-avatar]").length,
    ).toBe(1);
  });

  it("#3800/#3804: pictured options render OptionPicture thumbnail and enlarge control in the four-person bar layout", async () => {
    enableAskCardsV2();
    const zed = person("zed", "Zed");
    const lee = person("lee", "Lee");
    const dana = person("dana", "Dana");
    let sent: unknown = null;
    serveThreads(() => [
      askThread(
        {},
        {
          options: [
            {
              id: "a",
              label: "The Changelog",
              detail: "Dense header layout",
              picture: { pictureId: "HeroPicA11111111" },
            },
            {
              id: "b",
              label: "Shipped",
              detail: "Card grid layout",
              picture: { pictureId: "HeroPicB11111111" },
            },
            { id: "c", label: "What's new" },
          ],
          to: [me, zed, maya, sam, priya, lee, dana],
          decider: zed,
          role: "weigh",
          picks: [
            pick(maya, "a"),
            pick(sam, "a"),
            pick(priya, "a"),
            pick(lee, "b"),
          ],
        },
      ),
    ]);
    server.use(
      http.post(
        `*${R.commentAnswer(OWNED, "t-ask", "c-ask")}`,
        async ({ request }) => {
          sent = await request.json();
          return HttpResponse.json({});
        },
      ),
    );
    mount(viewerPath(OWNED));
    const c = await col();
    await waitFor(() =>
      expect(c.querySelectorAll("[data-option-barrow]").length).toBe(3),
    );
    // Both pictured bar rows render OptionPicture thumbnails with ⤢ enlarge controls.
    const liA = c.querySelector('[data-option="a"]')?.closest("li");
    const liB = c.querySelector('[data-option="b"]')?.closest("li");
    const liC = c.querySelector('[data-option="c"]')?.closest("li");
    expect(liA?.querySelector("[data-option-box]")).not.toBeNull();
    expect(liA?.querySelector("[data-picture]")).not.toBeNull();
    expect(liA?.querySelector("[data-picture-enlarge]")?.textContent).toBe("⤢");
    expect(
      within(liA as HTMLElement).getByRole("button", {
        name: "Enlarge picture: Dense header layout",
      }),
    ).toBeVisible();
    expect(liB?.querySelector("[data-picture]")).not.toBeNull();
    expect(liB?.querySelector("[data-picture-enlarge]")?.textContent).toBe("⤢");
    expect(liC?.querySelector("[data-picture]")).toBeNull();
    // Clicking the bar row button commits immediately without opening the lightbox.
    fireEvent.click(c.querySelector('[data-option="a"]') as HTMLButtonElement);
    await waitFor(() => expect(sent).toEqual({ optionId: "a" }));
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    // Clicking the enlarge control opens the picture lightbox.
    fireEvent.click(
      within(liA as HTMLElement).getByRole("button", {
        name: "Enlarge picture: Dense header layout",
      }),
    );
    await waitFor(() =>
      expect(document.querySelector('[role="dialog"]')).not.toBeNull(),
    );
  });

  it("#3797: behind comments.ask_cards_v2, a decided ask stays a card with header 'asked', chosen tag, no Recommended chip, and no Reply link", async () => {
    enableAskCardsV2();
    serveThreads(() => [
      askThread(
        {},
        {
          to: [maya, me],
          decider: maya,
          role: "weigh",
          closed: true,
          recommended: { optionId: "a", why: "Cleaner layout" },
          picks: [pick(me, "a"), pick(maya, "b")],
          answer: {
            optionId: "b",
            by: maya,
            at: "2026-11-05T11:00:00Z",
            typed: true,
            yes: false,
          },
        },
      ),
    ]);
    mount(viewerPath(OWNED));
    const c = await col();
    const foot = await waitFor(() => {
      const el = c.querySelector("[data-ask-decided-foot]");
      if (!el) throw new Error("missing decided footer");
      return el as HTMLElement;
    });
    expect(c.querySelector("[data-ask-from]")).toHaveTextContent(/\basked\b/);
    expect(c.querySelector("[data-ask-from]")).not.toHaveTextContent(
      /\basks\b/,
    );
    expect(c.querySelector("[data-ask-decided]")).toBeNull();
    expect(within(c).queryByText("Reply to ask for a change")).toBeNull();
    expect(within(c).queryByText("Recommended")).toBeNull();
    expect(within(c).queryByText(/Something else/)).toBeNull();
    expect(
      c.querySelector('[data-option="b"] [data-decided-tag]'),
    ).toHaveTextContent("✓ Maya decided");
    expect(c.querySelector('[data-option="a"] [data-decided-tag]')).toBeNull();
    expect(foot.textContent).toMatch(/^Decided \d{2}:\d{2}\.$/);
  });

  it("#3797: behind comments.ask_cards_v2, team ask decided in own words lists options above green box with underlined Change link; personal ask keeps fold", async () => {
    enableAskCardsV2();
    serveThreads(() => [
      askThread(
        {},
        {
          to: [me, priya],
          decider: me,
          role: "decide",
          closed: false,
          picks: [pick(priya, "a")],
          answer: {
            by: me,
            at: "2026-11-05T11:00:00Z",
            typed: true,
            yes: false,
            ownWords: { text: "Ship two columns with Business inline." },
          },
        },
      ),
    ]);
    mount(viewerPath(OWNED));
    const c = await col();
    const box = await waitFor(() => {
      const el = c.querySelector("[data-own-decided]");
      if (!el) throw new Error("missing own-words decided box");
      return el as HTMLElement;
    });
    expect(c.querySelector("[data-unpicked]")).toBeNull();
    const firstOpt = c.querySelector('[data-option="a"]');
    expect(firstOpt).not.toBeNull();
    expect(
      (firstOpt as HTMLElement).compareDocumentPosition(box) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(box.querySelector("[data-decided-tag]")).toHaveTextContent(
      "✓ You decided",
    );
    const changeBtn = within(c).getByRole("button", { name: "Change" });
    expect(changeBtn.classList.contains("underline")).toBe(true);
    expect(changeBtn.className).toContain("text-[var(--oa-accent-fg)]");
  });

  it("#3797: behind comments.ask_cards_v2, personal ask decided in own words keeps 'N options not picked' fold", async () => {
    enableAskCardsV2();
    serveThreads(() => [
      askThread(
        {},
        {
          to: [me],
          decider: me,
          role: "decide",
          closed: false,
          picks: [],
          answer: {
            by: me,
            at: "2026-11-05T11:00:00Z",
            typed: true,
            yes: false,
            ownWords: { text: "Keep it simple." },
          },
        },
      ),
    ]);
    mount(viewerPath(OWNED));
    const c = await col();
    await waitFor(() =>
      expect(c.querySelector("[data-own-decided]")).not.toBeNull(),
    );
    expect(within(c).getByText("2 options not picked")).toBeInTheDocument();
  });

  it("#3797: behind comments.ask_cards_v2, team ask decided in own words with zero weigh-ins lists options above the green box", async () => {
    enableAskCardsV2();
    serveThreads(() => [
      askThread(
        {},
        {
          to: [me, maya],
          decider: me,
          role: "decide",
          closed: false,
          picks: [],
          answer: {
            by: me,
            at: "2026-11-05T11:00:00Z",
            typed: true,
            yes: false,
            ownWords: { text: "Keep it simple." },
          },
        },
      ),
    ]);
    mount(viewerPath(OWNED));
    const c = await col();
    const ownBox = await waitFor(() => {
      const el = c.querySelector("[data-own-decided]");
      if (!el) throw new Error("missing own-decided box");
      return el as HTMLElement;
    });
    expect(c.querySelector("[data-unpicked]")).toBeNull();
    expect(within(c).queryByText("2 options not picked")).toBeNull();
    const firstOpt = c.querySelector("[data-option]");
    expect(firstOpt).not.toBeNull();
    expect(
      (firstOpt as HTMLElement).compareDocumentPosition(ownBox) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  const answerAt = "2026-11-05T14:02:00Z";
  const deliveryAt = "2026-11-05T14:09:05Z";
  const decidedClock = clockTime(answerAt);
  for (const [label, author, answerDelivery, expected] of [
    [
      "agent asker, answerDelivery absent -> Decided HH:MM. alone",
      { kind: "agent", id: "a-maya", name: "Maya's Claude", me: false },
      undefined,
      `Decided ${decidedClock}.`,
    ],
    [
      "teammate's agent asker, answerDelivery delivered -> appends agent name and uses answer.at",
      { kind: "agent", id: "a-maya", name: "Maya's Claude", me: false },
      { state: "delivered" as const, at: deliveryAt },
      `Decided ${decidedClock}. Maya's Claude was told.`,
    ],
    [
      "viewer's own agent asker, answerDelivery delivered -> reuses ownAgentLabel",
      {
        kind: "agent",
        id: "a-me",
        name: "Atlas",
        product: "Codex",
        me: true,
      },
      { state: "delivered" as const, at: deliveryAt },
      `Decided ${decidedClock}. Your Codex was told.`,
    ],
    [
      "viewer's own unnamed agent asker, answerDelivery delivered -> Your agent was told.",
      { kind: "agent", id: "a-me-anon", name: "", me: true },
      { state: "delivered" as const, at: deliveryAt },
      `Decided ${decidedClock}. Your agent was told.`,
    ],
    [
      "teammate's unnamed agent asker, answerDelivery delivered -> omits empty agent name",
      { kind: "agent", id: "a-anon", name: "  ", me: false },
      { state: "delivered" as const, at: deliveryAt },
      `Decided ${decidedClock}.`,
    ],
    [
      "person asker (no agent) -> Decided HH:MM. alone even if answerDelivery is present",
      { kind: "user", id: "u-maya", name: "Maya", me: false },
      { state: "delivered" as const, at: deliveryAt },
      `Decided ${decidedClock}.`,
    ],
  ] as const) {
    it(`#3797: behind comments.ask_cards_v2, footer (${label})`, async () => {
      enableAskCardsV2();
      serveThreads(() => {
        const t = askThread(
          {},
          {
            to: [maya, me],
            decider: maya,
            role: "weigh",
            closed: true,
            picks: [pick(maya, "b")],
            answer: {
              optionId: "b",
              by: maya,
              at: answerAt,
              typed: true,
              yes: false,
            },
            ...(answerDelivery ? { answerDelivery } : {}),
          },
        );
        return [{ ...t, comments: [{ ...t.comments[0], author }] }];
      });
      mount(viewerPath(OWNED));
      const c = await col();
      const foot = await waitFor(() => {
        const el = c.querySelector("[data-ask-decided-foot]");
        if (!el) throw new Error("missing decided footer");
        return el as HTMLElement;
      });
      expect(foot.textContent).toBe(expected);
      expect(foot.textContent).not.toContain(clockTime(deliveryAt));
    });
  }

  it("#3797: behind comments.ask_cards_v2, own-words delivered footer says the agent was told and reads the text", async () => {
    enableAskCardsV2();
    serveThreads(() => {
      const t = askThread(
        {},
        {
          to: [me],
          decider: me,
          role: "decide",
          closed: true,
          answer: {
            by: me,
            at: answerAt,
            typed: true,
            yes: false,
            ownWords: { text: "Ideas 1 + 3 + 5" },
          },
          answerDelivery: { state: "delivered", at: deliveryAt },
        },
      );
      return [
        {
          ...t,
          comments: [
            {
              ...t.comments[0],
              author: {
                kind: "agent",
                id: "a-prod",
                name: "OA Product",
                me: false,
              },
            },
          ],
        },
      ];
    });
    mount(viewerPath(OWNED));
    const c = await col();
    const foot = await waitFor(() => {
      const el = c.querySelector("[data-ask-decided-foot]");
      if (!el) throw new Error("missing decided footer");
      return el as HTMLElement;
    });
    expect(foot.textContent).toBe(
      `Decided ${decidedClock}. OA Product was told and reads the text.`,
    );
  });

  it("#3772: why sits inside recommended option in muted text, hides when decided, and option detail never truncates literal ⋯", async () => {
    enableAskCardsV2();
    serveThreads(() => [
      askThread(
        {},
        {
          options: [
            {
              id: "a",
              label: "Keep six rows",
              detail:
                "All six table rows, including moving Resolve and ⋯ to the thread header",
            },
            { id: "b", label: "Trim to three", detail: "Shorter table" },
          ],
          recommended: { optionId: "a", why: "Keeps every row visible." },
          to: [me],
          decider: me,
          role: "decide",
          picks: [],
        },
      ),
    ]);
    mount(viewerPath(OWNED));
    const c = await col();
    const rec = await within(c).findByRole("button", {
      name: /Keep six rows/,
    });
    expect(rec).toHaveTextContent("Why: Keeps every row visible.");
    const detailSpan = within(rec).getByText(/moving Resolve and ⋯/);
    expect(detailSpan.className).not.toContain("truncate");
    expect(detailSpan.className).not.toContain("line-clamp");
  });

  it("#3797: kill-switch: flag off preserves legacy decided-ask fold bar and Reply link", async () => {
    askCardsV2Off();
    serveThreads(() => [
      askThread(
        {},
        {
          to: [maya, me],
          decider: maya,
          role: "weigh",
          closed: true,
          recommended: { optionId: "a", why: "Cleaner layout" },
          picks: [pick(me, "a"), pick(maya, "b")],
          answer: {
            optionId: "b",
            by: maya,
            at: "2026-11-05T11:00:00Z",
            typed: true,
            yes: false,
          },
        },
      ),
    ]);
    mount(viewerPath(OWNED));
    const c = await col();
    const foldBar = await waitFor(() => {
      const el = c.querySelector("[data-ask-decided]");
      if (!el) throw new Error("missing legacy decided fold bar");
      return el as HTMLElement;
    });
    expect(
      within(c).getByRole("button", { name: "Reply to ask for a change" }),
    ).toBeInTheDocument();
    expect(c.querySelector("[data-ask-decided-foot]")).toBeNull();
    fireEvent.click(foldBar);
    await waitFor(() =>
      expect(c.querySelector("[data-ask-from]")).toHaveTextContent(/\basks\b/),
    );
    expect(within(c).getByText("Recommended")).toBeInTheDocument();
    expect(c.querySelector("[data-ask-decided-foot]")).toBeNull();
  });

  it("#3798: kill-switch: flag off preserves legacy SignoffSummary", async () => {
    askCardsV2Off();
    serveThreads(() => [
      askThread(
        {},
        {
          shape: "signoff",
          signoffState: "split",
          canSignOff: true,
          canReask: true,
          to: [me, sam],
          options: [
            { id: "ready", label: "Ready" },
            { id: "not_yet", label: "Not yet" },
          ],
          recommended: undefined,
          picks: [
            {
              by: sam,
              at: "2026-11-05T10:00:00Z",
              typed: true,
              optionId: "not_yet",
              reason: "Review the email",
            },
            {
              by: me,
              at: "2026-11-05T10:02:00Z",
              typed: true,
              optionId: "ready",
            },
          ],
        },
      ),
    ]);
    mount(viewerPath(OWNED));
    const c = await col();
    expect(await within(c).findByText(/Sam · Not yet/)).toHaveTextContent(
      "Review the email",
    );
    expect(c.querySelector("[data-signoff-head]")).toBeNull();
    expect(c.querySelector("[data-signoff-row]")).toBeNull();
    expect(c.querySelector("[data-signoff-undecided]")).toBeNull();
    expect(
      within(c).getByText(
        "Sign-off records readiness. Actions need a separate ask.",
      ),
    ).toBeInTheDocument();
  });

  it("#3798: flag ON (comments.ask_cards_v2) renders SignoffRows with quoted reason and undecided line", async () => {
    enableAskCardsV2();
    serveThreads(() => [
      askThread(
        {},
        {
          shape: "signoff",
          signoffState: "split",
          canSignOff: true,
          canReask: true,
          to: [me, sam],
          options: [
            { id: "ready", label: "Ready" },
            { id: "not_yet", label: "Not yet" },
          ],
          recommended: undefined,
          picks: [
            {
              by: sam,
              at: "2026-11-05T10:00:00Z",
              typed: true,
              optionId: "not_yet",
              reason: "Review the email",
            },
            {
              by: me,
              at: "2026-11-05T10:02:00Z",
              typed: true,
              optionId: "ready",
            },
          ],
        },
      ),
    ]);
    mount(viewerPath(OWNED));
    const c = await col();
    const samRow = (
      await within(c).findByText("Review the email", { exact: false })
    ).closest("[data-signoff-row]") as HTMLElement;
    expect(samRow).not.toBeNull();
    expect(samRow).toHaveTextContent("Sam");
    expect(samRow).toHaveTextContent('"Review the email"');
    expect(samRow).toHaveTextContent("Not yet");
    expect(
      within(c).getByText(/It's decided when Sam changes to Ready\./),
    ).toBeInTheDocument();
    expect(c.querySelector("[data-signoff-footnote]")).toBeNull();
  });

  it("#3798: signed-out viewer (/me 401) fails closed to legacy SignoffSummary", async () => {
    server.use(
      http.get("*/api/v1/me", () =>
        HttpResponse.json(
          {
            error: { code: "unauthorized", message: "Authentication required" },
          },
          { status: 401 },
        ),
      ),
    );
    serveThreads(() => [
      askThread(
        {},
        {
          shape: "signoff",
          signoffState: "split",
          canSignOff: false,
          to: [maya, sam],
          options: [
            { id: "ready", label: "Ready" },
            { id: "not_yet", label: "Not yet" },
          ],
          recommended: undefined,
          picks: [
            {
              by: maya,
              at: "2026-11-05T10:00:00Z",
              typed: true,
              optionId: "ready",
            },
            {
              by: sam,
              at: "2026-11-05T10:00:00Z",
              typed: true,
              optionId: "not_yet",
              reason: "Check the email",
            },
          ],
        },
      ),
    ]);
    mount(viewerPath(OWNED));
    const c = await col();
    // useFlag fails closed for a viewer /me never describes, so a GA flag's
    // kill-switch holds for signed-out viewers too (#4323).
    expect(await within(c).findByText(/Sam · Not yet/)).toHaveTextContent(
      "Check the email",
    );
    expect(c.querySelector("[data-signoff-head]")).toBeNull();
    expect(c.querySelector("[data-signoff-row]")).toBeNull();
  });

  describe("sign-off card, as each viewer behind comments.ask_cards_v2 (#3798)", () => {
    const signoffOptions = [
      { id: "ready", label: "Ready" },
      { id: "not_yet", label: "Not yet" },
    ];
    const at = "2026-11-05T10:00:00Z";
    const splitPicks = [
      { by: maya, at, typed: true, optionId: "ready" },
      {
        by: sam,
        at,
        typed: true,
        optionId: "not_yet",
        reason: "Check the email",
      },
    ];
    const cases: [string, Record<string, unknown>, boolean, boolean][] = [
      // name, ask fields, shows Ready/Not yet, shows "Close and ask one person"
      [
        "a person asked who has not signed",
        {
          to: [me, maya, sam],
          canSignOff: true,
          signoffState: "waiting",
          picks: [splitPicks[0]],
        },
        true,
        false,
      ],
      [
        "a person asked who signed Not yet",
        {
          to: [me, maya, sam],
          canSignOff: true,
          signoffState: "split",
          picks: [splitPicks[0], { ...splitPicks[1], by: me }],
        },
        true,
        false,
      ],
      [
        "an unaddressed reader",
        {
          to: [maya, sam],
          canSignOff: false,
          signoffState: "split",
          picks: splitPicks,
        },
        false,
        false,
      ],
      [
        "the asker, who is not asked",
        {
          to: [maya, sam],
          canSignOff: false,
          canReask: true,
          signoffState: "split",
          picks: splitPicks,
        },
        false,
        true,
      ],
    ];
    it.each(cases)("%s", async (_name, fields, buttons, reask) => {
      enableAskCardsV2();
      serveThreads(() => [
        askThread(
          {},
          {
            shape: "signoff",
            options: signoffOptions,
            recommended: undefined,
            ...fields,
          },
        ),
      ]);
      mount(viewerPath(OWNED));
      const c = await col();
      await within(c).findByText("Which layout?");
      await waitFor(() =>
        expect(c.querySelectorAll("[data-signoff-row]").length).toBe(
          (fields.to as unknown[]).length,
        ),
      );
      const rows = c.querySelectorAll("[data-signoff-row]");
      // The mock's face: a filled round avatar with one letter, not two initials.
      for (const row of rows) {
        const face = row.querySelector("[data-avatar]") as HTMLElement;
        expect(face.textContent).toHaveLength(1);
        expect(face.className).toContain("text-white");
        expect(face.style.backgroundColor).toMatch(/^var\(--oa-presence-\d\)$/);
      }
      expect(within(c).queryByRole("button", { name: "Ready" }) !== null).toBe(
        buttons,
      );
      expect(
        within(c).queryByRole("button", { name: "Not yet" }) !== null,
      ).toBe(buttons);
      expect(
        within(c).queryByRole("button", {
          name: "Close and ask one person",
        }) !== null,
      ).toBe(reask);
      // No "Something else" and no weigh-in controls on a sign-off card.
      expect(within(c).queryByText(/Something else/)).toBeNull();
    });
  });

  describe("sign-off card with a signer who has not answered behind comments.ask_cards_v2 (#3798 review)", () => {
    const ada = { id: "ada", kind: "user", name: "Ada", me: true };
    const signoffOptions = [
      { id: "ready", label: "Ready" },
      { id: "not_yet", label: "Not yet" },
    ];
    const at = "2026-11-05T10:00:00Z";
    const ready = (by: typeof maya) => ({
      by,
      at,
      typed: true,
      optionId: "ready",
    });
    const tags = (c: HTMLElement) =>
      [...c.querySelectorAll("[data-signoff-row]")].map(
        (r) => r.querySelector("[data-signoff-tag]")?.textContent,
      );
    const mountSignoff = async (fields: Record<string, unknown>) => {
      enableAskCardsV2();
      serveThreads(() => [
        askThread(
          {},
          {
            shape: "signoff",
            options: signoffOptions,
            recommended: undefined,
            to: [maya, sam, ada],
            ...fields,
          },
        ),
      ]);
      mount(viewerPath(OWNED));
      const c = await col();
      await within(c).findByText("Which layout?");
      await waitFor(() =>
        expect(c.querySelectorAll("[data-signoff-row]").length).toBe(3),
      );
      return c;
    };
    it("names every signer still needed and keeps Waiting on the one without a pick", async () => {
      const c = await mountSignoff({
        canSignOff: true,
        signoffState: "split",
        picks: [
          ready(maya),
          {
            by: ada,
            at,
            typed: true,
            optionId: "not_yet",
            reason: "Review the approval email.",
          },
        ],
      });
      expect(tags(c)).toEqual(["✓ Ready", "Waiting", "Not yet"]);
      expect(
        within(c).getByText(
          "Not decided. It's decided when Ada changes to Ready and Sam signs off.",
        ),
      ).toBeInTheDocument();
    });
    it("keeps the mock's sentence when every other signer is Ready", async () => {
      const c = await mountSignoff({
        canSignOff: true,
        signoffState: "split",
        picks: [
          ready(maya),
          ready(sam),
          {
            by: ada,
            at,
            typed: true,
            optionId: "not_yet",
            reason: "Review the approval email.",
          },
        ],
      });
      expect(
        within(c).getByText(
          "Not decided. It's decided when Ada changes to Ready.",
        ),
      ).toBeInTheDocument();
    });
    it("lets the asker close and ask one person while a signer is pending", async () => {
      const c = await mountSignoff({
        canSignOff: false,
        canReask: true,
        signoffState: "split",
        picks: [
          ready(maya),
          {
            by: ada,
            at,
            typed: true,
            optionId: "not_yet",
            reason: "Review the approval email.",
          },
        ],
      });
      expect(
        within(c).getByRole("button", { name: "Close and ask one person" }),
      ).toBeInTheDocument();
      expect(tags(c)).toEqual(["✓ Ready", "Waiting", "Not yet"]);
    });
    it("renders signoffAction in the waiting card footnote when present", async () => {
      const c = await mountSignoff({
        canSignOff: true,
        signoffState: "waiting",
        signoffAction: "open the waitlist",
        picks: [ready(maya)],
      });
      expect(
        within(c).getByText(
          "Signing off is a record. It doesn't open the waitlist.",
        ),
      ).toBeInTheDocument();
      expect(
        within(c).queryByText(
          "Sign-off records readiness. Actions need a separate ask.",
        ),
      ).toBeNull();
    });
    it("uses singular wording for a 1-signer waiting ask", async () => {
      enableAskCardsV2();
      serveThreads(() => [
        askThread(
          {},
          {
            shape: "signoff",
            options: signoffOptions,
            recommended: undefined,
            to: [ada],
            canSignOff: true,
            signoffState: "waiting",
            picks: [],
          },
        ),
      ]);
      mount(viewerPath(OWNED));
      const c = await col();
      await within(c).findByText("Which layout?");
      await waitFor(() =>
        expect(c.querySelectorAll("[data-signoff-row]").length).toBe(1),
      );
      const head = c.querySelector("[data-signoff-head]");
      expect(head).not.toBeNull();
      expect(head?.textContent).toContain("One person signs off");
      expect(head?.textContent).toContain("0 of 1");
      expect(head?.textContent).not.toContain("All one");
    });
  });

  // #3794, mock 72J9 ".faces": everyone on one option shares one row, faces
  // first, then the names joined by ", ".
  for (const decided of [false, true]) {
    it(`draws two weigh-ins on one option as one faces row, ${decided ? "decided" : "open"}`, async () => {
      const dana = person("dana", "Dana");
      serveThreads(() => [
        askThread(
          {},
          {
            to: [maya, priya, dana, me],
            decider: maya,
            role: "weigh",
            picks: [pick(priya, "a"), pick(dana, "a"), pick(sam, "b")],
            ...(decided
              ? {
                  answer: {
                    optionId: "b",
                    by: maya,
                    at: "2026-11-05T11:00:00Z",
                    typed: true,
                    yes: false,
                  },
                }
              : {}),
          },
        ),
      ]);
      mount(viewerPath(OWNED));
      const c = await col();
      await waitFor(() =>
        expect(
          c.querySelector('[data-option="a"] [data-weigh-ins]'),
        ).not.toBeNull(),
      );
      const rows = c.querySelectorAll('[data-option="a"] [data-weigh-ins]');
      expect(rows).toHaveLength(1);
      expect(rows[0]?.querySelectorAll("[data-avatar]")).toHaveLength(2);
      expect(rows[0]).toHaveTextContent(
        decided ? /^PDPriya, Dana weighed in$/ : /^PDPriya, Dana$/,
      );
      // One person on B: one face, one name.
      const one = c.querySelectorAll('[data-option="b"] [data-weigh-ins]');
      expect(one).toHaveLength(1);
      expect(one[0]?.querySelectorAll("[data-avatar]")).toHaveLength(1);
      // Nobody on C (no such option): no empty row anywhere.
      expect(c.querySelectorAll("[data-weigh-ins]")).toHaveLength(2);
    });
  }
  it("two own-words weigh-ins keep each author in the same row as their own words", async () => {
    const sam = person("sam", "Sam Rivera");
    const words = (by: ReturnType<typeof person>, text: string) => ({
      by,
      at: "2026-11-05T10:00:00Z",
      typed: true,
      ownWords: { text },
    });
    serveThreads(() => [
      askThread(
        {},
        {
          to: [maya, priya, sam, me],
          decider: maya,
          role: "weigh",
          picks: [
            words(priya, "Keep the monthly price."),
            words(sam, "Show the annual discount."),
          ],
        },
      ),
    ]);
    mount(viewerPath(OWNED));
    const c = await col();
    await waitFor(() =>
      expect(c.querySelectorAll("[data-own-words-text]")).toHaveLength(2),
    );
    const rowOf = (text: string) =>
      within(c).getByText(text).closest("[data-weigh-ins]") as HTMLElement;
    const p = rowOf("Keep the monthly price.");
    const s = rowOf("Show the annual discount.");
    expect(p).not.toBe(s);
    expect(p).toHaveTextContent(/Priya/);
    expect(p).not.toHaveTextContent(/Sam/);
    expect(p).not.toHaveTextContent(/annual/);
    expect(s).toHaveTextContent(/Sam Rivera/);
    expect(s).not.toHaveTextContent(/Priya/);
    expect(s).not.toHaveTextContent(/monthly/);
  });
  it("a guest's weigh-in is marked, and the decision shows a tick by the decider", async () => {
    serveThreads(() => [
      askThread(
        {},
        {
          to: [maya, person("dana", "Dana"), me],
          decider: maya,
          role: "weigh",
          picks: [{ ...pick(person("dana", "Dana"), "a"), guest: true }],
          answer: {
            optionId: "b",
            by: maya,
            at: "2026-11-05T11:00:00Z",
            typed: true,
            yes: false,
          },
        },
      ),
    ]);
    mount(viewerPath(OWNED));
    const c = await col();
    expect(
      await within(c).findByText(/Dana \(guest\) weighed in/),
    ).toBeInTheDocument();
    expect(within(c).getByText(/Maya decided/)).toBeInTheDocument();
  });

  // #3794: the decision tick sits inside the chosen option beside its title, with
  // that option's weigh-ins in the same box, whoever is looking (mock 72J9 "decided").
  describe("the decision tick is inside the chosen option, for every viewer", () => {
    // The legacy decided card folds to its decision line: kill-switch path.
    beforeEach(() => askCardsV2Off());
    const answer = (by: ReturnType<typeof person>) => ({
      optionId: "b",
      by,
      at: "2026-11-05T11:00:00Z",
      typed: true,
      yes: false,
    });
    const viewers: {
      name: string;
      ask: object;
      tick: string;
    }[] = [
      {
        name: "an invited weigher",
        ask: {
          to: [maya, sam, me],
          decider: maya,
          role: "weigh",
          answer: answer(maya),
          picks: [pick(sam, "b"), pick(maya, "b")],
        },
        tick: "✓ Maya decided",
      },
      {
        name: "an unaddressed reader (no role)",
        ask: {
          to: [maya, sam],
          decider: maya,
          answer: answer(maya),
          picks: [pick(sam, "b"), pick(maya, "b")],
        },
        tick: "✓ Maya decided",
      },
      {
        name: "the decider",
        ask: {
          to: [me, sam],
          decider: me,
          role: "decide",
          answer: answer(me),
          picks: [pick(sam, "b"), pick(me, "b")],
        },
        tick: "✓ You decided",
      },
      {
        name: "the asker's own user, who is not the decider",
        ask: {
          to: [sam, me],
          decider: sam,
          answer: answer(sam),
          picks: [pick(maya, "b"), pick(sam, "b")],
        },
        tick: "✓ Sam decided",
      },
    ];
    for (const v of viewers) {
      it(`${v.name} sees the tick and the weigh-in in the same box`, async () => {
        serveThreads(() => [
          askThread({}, { closed: true, recommended: undefined, ...v.ask }),
        ]);
        mount(viewerPath(OWNED));
        const c = await col();
        // A decided card folds to its decision line; open it.
        await waitFor(() =>
          expect(c.querySelector("[data-ask-decided]")).not.toBeNull(),
        );
        fireEvent.click(c.querySelector("[data-ask-decided]") as Element);
        const tags = c.querySelectorAll("[data-decided-tag]");
        expect(tags).toHaveLength(1);
        expect(tags[0]).toHaveTextContent(v.tick);
        const box = tags[0]?.closest("[data-option]");
        expect(box).toHaveAttribute("data-option", "b");
        // The weigh-in under it is in the same box, and the tick is not outside it.
        expect(box?.querySelector("[data-weigh-ins]")).not.toBeNull();
        expect(box?.querySelector("[data-weigh-ins]")).toHaveTextContent(
          /weighed in/,
        );
        // Nothing else draws the decision, and the unpicked option has no tick.
        expect(c.querySelector("[data-option-views]")).toBeNull();
        expect(
          c.querySelector('[data-option="a"] [data-decided-tag]'),
        ).toBeNull();
      });
    }
  });

  it("explains not_decider in plain words", async () => {
    serveThreads(() => [
      askThread({}, { to: [me], decider: me, role: "decide", picks: [] }),
    ]);
    server.use(
      http.post(`*${R.commentAnswer(OWNED, "t-ask", "c-ask")}`, () =>
        HttpResponse.json(
          { error: { code: "not_decider", message: "x" } },
          { status: 403 },
        ),
      ),
    );
    mount(viewerPath(OWNED));
    const c = await col();
    fireEvent.click(
      await within(c).findByRole("button", { name: /Side by side/ }),
    );
    expect(await within(c).findByRole("alert")).toHaveTextContent(
      /can't decide this any more/,
    );
  });
});

/** The browser's passkey prompt, watched: an ask pick must never reach it. */
const watchPasskeyPrompt = () => {
  const get = vi.fn(async () => null);
  Object.defineProperty(navigator, "credentials", {
    value: { get },
    configurable: true,
  });
  return get;
};

describe("#2864 no passkey on asks", () => {
  const meP = { kind: "user" as const, id: "me", name: "Me", me: true };
  const verifiedAnswer = {
    optionId: "a",
    by: meP,
    at: "2026-11-05T11:00:00Z",
    typed: false,
    yes: false,
    verified: "passkey",
  };
  const passkeyAsk = (answer?: object) =>
    askThread(
      {},
      {
        confirm: "passkey",
        to: [meP],
        decider: meP,
        role: "decide",
        picks: [],
        ...(answer ? { answer } : {}),
      },
    );
  const opt = (c: HTMLElement, id: string) =>
    c.querySelector(`[data-option=${id}]`) as HTMLButtonElement;

  it("an ask an old server marks confirm: passkey is answered in one click, with no challenge and no WebAuthn call", async () => {
    const getCredential = watchPasskeyPrompt();
    const posts: unknown[] = [];
    let challenged = 0;
    serveThreads(() => [passkeyAsk()]);
    server.use(
      http.post(`*${R.commentAnswerChallenge(OWNED, "t-ask", "c-ask")}`, () => {
        challenged++;
        return HttpResponse.json({
          options: { challenge: "x" },
          expiresAt: "2099-01-01T00:00:00Z",
        });
      }),
      http.post(
        `*${R.commentAnswer(OWNED, "t-ask", "c-ask")}`,
        async ({ request }) => {
          posts.push(await request.json());
          return HttpResponse.json(askThread().comments[0]);
        },
      ),
    );
    mount(viewerPath(OWNED));
    const c = await col();
    await within(c).findByRole("button", { name: /Side by side/ });
    expect(c.querySelector("[data-passkey-hint]")).toBeNull();
    expect(c.textContent).not.toMatch(/passkey/i);
    fireEvent.click(opt(c, "b"));
    await waitFor(() => expect(posts).toEqual([{ optionId: "b" }]));
    expect(challenged).toBe(0);
    expect(getCredential).not.toHaveBeenCalled();
  });

  it("a passkey_required answer from an old server is a plain error: no passkey flow, no prompt", async () => {
    const getCredential = watchPasskeyPrompt();
    let challenged = 0;
    serveThreads(() => [passkeyAsk()]);
    server.use(
      http.post(`*${R.commentAnswerChallenge(OWNED, "t-ask", "c-ask")}`, () => {
        challenged++;
        return HttpResponse.json({}, { status: 500 });
      }),
      http.post(`*${R.commentAnswer(OWNED, "t-ask", "c-ask")}`, () =>
        HttpResponse.json(
          { error: { code: "passkey_required", message: "x" } },
          { status: 403 },
        ),
      ),
    );
    mount(viewerPath(OWNED));
    const c = await col();
    await within(c).findByRole("button", { name: /Side by side/ });
    fireEvent.click(opt(c, "b"));
    expect(await within(c).findByRole("alert")).toHaveTextContent(
      "Couldn't send your answer. Reload the page and try again.",
    );
    expect(c.textContent).not.toMatch(/Pick again|Add a passkey|terminal/);
    expect(challenged).toBe(0);
    expect(getCredential).not.toHaveBeenCalled();
    expect(opt(c, "b")).toBeEnabled();
  });

  it("an answer the server marks passkey-verified keeps its historical pill", async () => {
    serveThreads(() => [passkeyAsk(verifiedAnswer)]);
    mount(viewerPath(OWNED));
    const c = await col();
    await within(c).findAllByText(/You (picked|decided)/);
    expect(c.querySelector("[data-ask-verified]")?.textContent).toMatch(
      /Verified with passkey/,
    );
  });

  it("an unmarked answer shows no pill", async () => {
    serveThreads(() => [
      passkeyAsk({ ...verifiedAnswer, verified: undefined }),
    ]);
    mount(viewerPath(OWNED));
    const c = await col();
    await within(c).findAllByText(/You (picked|decided)/);
    expect(c.querySelector("[data-ask-verified]")).toBeNull();
  });
});

describe("#2381 S2 the Decisions tab", () => {
  const person = (id: string, name: string, me = false) => ({
    kind: "user" as const,
    id,
    name,
    me,
  });
  const maya = person("maya", "Maya");
  const sam = person("sam", "Sam");
  const priya = person("priya", "Priya");
  const decided = (
    key: string,
    question: string,
    at: string,
    over: object = {},
    askOver: object = {},
  ) => {
    const t = askThread(
      { id: `t-${key}` },
      {
        question,
        to: [maya, sam, priya],
        decider: maya,
        picks: [],
        answer: {
          optionId: "b",
          by: maya,
          at,
          typed: true,
          yes: false,
        },
        ...askOver,
      },
    ) as ReturnType<typeof askThread> & { comments: { id: string }[] };
    t.comments[0].id = `c-${key}`;
    return Object.assign(t, over);
  };
  const open = async () => {
    mount(viewerPath(OWNED));
    const c = await col();
    fireEvent.click(await within(c).findByRole("tab", { name: /Decisions/ }));
    return c;
  };

  it("two tabs with counts; Decisions lists waiting asks then decisions newest first and hides the composer", async () => {
    serveThreads(() => [
      askThread({}, {}),
      decided("old", "Older question?", "2026-11-05T09:00:00Z"),
      decided("new", "Newer question?", "2026-11-05T12:00:00Z"),
    ]);
    mount(viewerPath(OWNED));
    const c = await col();
    const tabs = await within(c).findAllByRole("tab");
    expect(tabs.map((t) => t.textContent)).toEqual(
      expect.arrayContaining([expect.stringMatching(/Comments/), "Decisions3"]),
    );
    expect(tabs[0]).toHaveAttribute("aria-selected", "true");
    fireEvent.click(within(c).getByRole("tab", { name: /Decisions/ }));
    const rows = c.querySelectorAll("[data-decision]");
    expect([...rows].map((r) => r.getAttribute("data-decision"))).toEqual([
      "c-ask",
      "c-new",
      "c-old",
    ]);
    expect(within(c).getByRole("tab", { name: /Decisions/ })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(within(c).queryByText(/^Show resolved/)).toBeNull();
    expect(
      within(c).queryByRole("button", { name: /ask.* for you/ }),
    ).toBeNull();
  });

  it("arrow keys move between the tabs", async () => {
    serveThreads(() => [decided("a", "Q?", "2026-11-05T09:00:00Z")]);
    mount(viewerPath(OWNED));
    const c = await col();
    const first = await within(c).findByRole("tab", { name: /Comments/ });
    fireEvent.keyDown(first, { key: "ArrowRight" });
    expect(within(c).getByRole("tab", { name: /Decisions/ })).toHaveAttribute(
      "aria-selected",
      "true",
    );
  });

  it("an arrow key on a tab never throws when the pane goes away before focus moves", async () => {
    const errors: unknown[] = [];
    const on = (e: PromiseRejectionEvent | ErrorEvent) => errors.push(e);
    window.addEventListener("error", on);
    serveThreads(() => [decided("a", "Q?", "2026-11-05T09:00:00Z")]);
    mount(viewerPath(OWNED));
    const c = await col();
    const first = await within(c).findByRole("tab", { name: /Comments/ });
    fireEvent.keyDown(first, { key: "ArrowRight" });
    cleanup();
    await settle(0);
    window.removeEventListener("error", on);
    expect(errors).toEqual([]);
  });

  it("opening a row moves focus to the back control, and back returns it to the row", async () => {
    serveThreads(() => [decided("a", "Q?", "2026-11-05T09:00:00Z")]);
    const c = await open();
    const rowBtn = c.querySelector(
      '[data-decision="c-a"] button',
    ) as HTMLElement;
    fireEvent.click(rowBtn);
    const back = await within(c).findByRole("button", { name: "Decisions" });
    await waitFor(() => expect(document.activeElement).toBe(back));
    fireEvent.click(back);
    await waitFor(() =>
      expect(document.activeElement).toBe(
        c.querySelector('[data-decision="c-a"] button'),
      ),
    );
  });

  it("a decision made on another version than the pinned one still opens (no bounce)", async () => {
    serveThreads(() => [
      decided("a", "On v2?", "2026-11-05T09:00:00Z", {
        version: 2,
        anchor: {
          kind: "text",
          version: 2,
          exact: "x",
          prefix: "",
          suffix: "",
        },
      }),
    ]);
    mount(viewerPath(OWNED, 1));
    const c = await col();
    fireEvent.click(await within(c).findByRole("tab", { name: /Decisions/ }));
    fireEvent.click(
      (await waitFor(() => {
        const b = c.querySelector('[data-decision="c-a"] button');
        if (!b) throw new Error("no row");
        return b;
      })) as HTMLElement,
    );
    expect(
      await within(c).findByRole("button", { name: "Decisions" }),
    ).toBeInTheDocument();
    await settle(50);
    expect(c.querySelector("[data-decision-thread]")).not.toBeNull();
  });

  it("the tabs name their panel, and an arrow key leaves an open decision", async () => {
    serveThreads(() => [decided("a", "Q?", "2026-11-05T09:00:00Z")]);
    const c = await open();
    const tab = within(c).getByRole("tab", { name: /Decisions/ });
    expect(tab.getAttribute("aria-controls")).toBe("oa-panel-decisions");
    const panel = c.querySelector("#oa-panel-decisions");
    expect(panel?.getAttribute("role")).toBe("tabpanel");
    expect(panel?.getAttribute("aria-labelledby")).toBe("oa-tab-decisions");
    fireEvent.click(
      c.querySelector('[data-decision="c-a"] button') as HTMLElement,
    );
    await within(c).findByRole("button", { name: "Decisions" });
    fireEvent.keyDown(tab, { key: "ArrowLeft" });
    fireEvent.keyDown(within(c).getByRole("tab", { name: /Comments/ }), {
      key: "ArrowRight",
    });
    expect(c.querySelector("[data-decision-thread]")).toBeNull();
    expect(c.querySelector('[data-decision="c-a"]')).not.toBeNull();
  });

  it("in the panel row, Comments stays selected at 960px and up and Decisions is selected below it", async () => {
    serveThreads(() => [decided("a", "Q?", "2026-11-05T09:00:00Z")]);
    mount(`${viewerPath(OWNED)}?panel=open&tab=comments`);
    const wide = await screen.findByRole("complementary", {
      name: "Side panel",
    });
    fireEvent.click(
      await within(wide).findByRole("tab", { name: /Decisions/ }),
    );
    const trigger = () =>
      wide.querySelector(
        '[role="tab"][id$="-trigger-comments"]',
      ) as HTMLElement;
    expect(trigger().getAttribute("data-state")).toBe("active");
    expect(wide.querySelector('[id$="-trigger-decisions"]')).toBeNull();
  });

  it("below 960px the panel row has Decisions and selects it", async () => {
    viewport(800);
    serveThreads(() => [decided("a", "Q?", "2026-11-05T09:00:00Z")]);
    mount(`${viewerPath(OWNED)}?panel=open&tab=comments`);
    const p = await screen.findByRole("complementary", { name: "Side panel" });
    const d = await waitFor(() => {
      const t = p.querySelector('[role="tab"][id$="-trigger-decisions"]');
      if (!t) throw new Error("no Decisions tab");
      return t as HTMLElement;
    });
    fireEvent.mouseDown(d);
    fireEvent.click(d);
    await waitFor(() => expect(d.getAttribute("data-state")).toBe("active"));
  });

  it("a row reads 'Maya decided', the weigh-ins without names, the time and no asker line", async () => {
    serveThreads(() => [
      decided(
        "a",
        "Which?",
        "2026-11-05T09:00:00Z",
        {},
        {
          picks: [
            { by: sam, optionId: "b", at: "x", typed: true },
            { by: priya, optionId: "a", at: "x", typed: true },
            { by: maya, optionId: "b", at: "x", typed: true },
          ],
        },
      ),
      decided(
        "b",
        "Solo?",
        "2026-11-05T08:00:00Z",
        {},
        {
          picks: [{ by: sam, optionId: "b", at: "x", typed: true }],
        },
      ),
      decided("c", "Nobody?", "2026-11-05T07:00:00Z"),
    ]);
    const c = await open();
    const meta = (k: string) =>
      c.querySelector(`[data-decision="c-${k}"] [data-decision-meta]`)
        ?.textContent ?? "";
    expect(meta("a")).toContain("Maya decided");
    expect(meta("a")).toContain("2 weighed in, 1 differed");
    expect(meta("a")).not.toContain("Asked by Leo");
    expect(meta("a")).not.toMatch(/Sam|Priya/);
    expect(meta("b")).toContain("1 weighed in");
    expect(meta("b")).not.toContain("differed");
    expect(meta("c")).not.toContain("weighed in");
    expect(within(c).getAllByText("Side by side").length).toBeGreaterThan(0);
  });

  it("'You decided' for the viewer's own decision, and a passkey-verified pill", async () => {
    serveThreads(() => [
      decided(
        "a",
        "Deploy?",
        "2026-11-05T09:00:00Z",
        {},
        {
          decider: person("me", "Me", true),
          answer: {
            optionId: "b",
            by: person("me", "Me", true),
            at: "2026-11-05T09:00:00Z",
            typed: true,
            yes: true,
            verified: "passkey",
          },
        },
      ),
    ]);
    const c = await open();
    expect(within(c).getByText("You decided")).toBeInTheDocument();
    expect(c.querySelector('[data-chip="verified"]')?.textContent).toContain(
      "Verified with passkey",
    );
  });

  it("a resolved thread keeps its decision with a chip, and a row opens the thread with a back row", async () => {
    serveThreads(() => [
      decided("a", "Resolved one?", "2026-11-05T09:00:00Z", {
        status: "resolved",
      }),
    ]);
    const c = await open();
    expect(c.querySelector('[data-chip="resolved"]')?.textContent).toBe(
      "Thread resolved",
    );
    fireEvent.click(within(c).getByRole("button", { name: /Side by side/ }));
    expect(
      await within(c).findByRole("button", { name: "Decisions" }),
    ).toBeInTheDocument();
    expect(c.querySelector("[data-decision-thread]")).not.toBeNull();
    fireEvent.click(within(c).getByRole("button", { name: "Decisions" }));
    expect(c.querySelector("[data-decision-thread]")).toBeNull();
    expect(c.querySelector('[data-decision="c-a"]')).not.toBeNull();
  });

  it("shows 'Was: <old>, <date>' and a 'Changed' chip for a changed decision", async () => {
    serveThreads(() => [
      decided(
        "a",
        "Changed?",
        "2026-11-05T09:00:00Z",
        {},
        {
          answer: {
            optionId: "b",
            by: maya,
            at: "2026-11-05T09:00:00Z",
            typed: true,
            yes: false,
            was: { optionId: "a", at: "2026-11-04T09:00:00Z" },
          },
        },
      ),
    ]);
    const c = await open();
    expect(c.querySelector("[data-was]")?.textContent).toMatch(
      /^Was: List only, /,
    );
    expect(c.querySelector('[data-chip="changed"]')?.textContent).toMatch(
      /^Changed /,
    );
  });

  it("a replaced decision strikes its pick and links 'Replaced' to the replacing row", async () => {
    serveThreads(() => [
      decided(
        "old",
        "Old?",
        "2026-11-05T09:00:00Z",
        {},
        { replacedBy: "c-new" },
      ),
      decided("new", "New?", "2026-11-05T10:00:00Z", {}, { replaces: "c-old" }),
    ]);
    const c = await open();
    const old = c.querySelector('[data-decision="c-old"]') as HTMLElement;
    const link = old.querySelector('a[data-chip="replaced"]') as HTMLElement;
    expect(link.textContent).toBe("Replaced");
    expect(old.querySelector(".line-through")).not.toBeNull();
    expect(c.querySelector('[data-decision="c-new"] .line-through')).toBeNull();
    // The link is not inside the row's button.
    expect(link.closest("button")).toBeNull();
    fireEvent.click(link);
    // Focus lands on the replacing row's button.
    expect(document.activeElement).toBe(
      c.querySelector('[data-decision="c-new"] button'),
    );
  });

  it("groups the weigh-in faces and count between the decider and time", async () => {
    serveThreads(() => [
      decided(
        "a",
        "Which?",
        "2026-11-05T09:00:00Z",
        {},
        {
          picks: [
            { by: sam, optionId: "b", at: "x", typed: true },
            { by: priya, optionId: "a", at: "x", typed: true },
          ],
        },
      ),
    ]);
    const c = await open();
    const meta =
      c.querySelector('[data-decision="c-a"] [data-decision-meta]')
        ?.textContent ?? "";
    expect(meta).toMatch(/Maya decided.*2 weighed in, 1 differed.+$/);
    expect(c.querySelectorAll("[data-weighed] [data-avatar]")).toHaveLength(2);
  });

  it("copes with replaces/replacedBy ids that point at nothing (the other ask was deleted)", async () => {
    serveThreads(() => [
      decided(
        "a",
        "Old?",
        "2026-11-05T09:00:00Z",
        {},
        {
          replacedBy: "c-deleted",
        },
      ),
      decided(
        "b",
        "New?",
        "2026-11-05T10:00:00Z",
        {},
        {
          replaces: "c-deleted",
        },
      ),
    ]);
    const c = await open();
    // The replaced row says so, as plain text: there is no row to link to.
    const old = c.querySelector('[data-decision="c-a"]') as HTMLElement;
    expect(old.querySelector('[data-chip="replaced"]')?.tagName).toBe("SPAN");
    expect(old.querySelector("a")).toBeNull();
    // The replacing row shows nothing odd.
    const fresh = c.querySelector('[data-decision="c-b"]') as HTMLElement;
    expect(fresh.querySelector('[data-chip="replaced"]')).toBeNull();
    expect(fresh.querySelector(".line-through")).toBeNull();
  });

  it("Waiting on me opens the original thread and keeps the selected filter on return", async () => {
    serveThreads(() => [
      askThread({}, {}),
      decided("other", "Already decided?", "2026-11-05T12:00:00Z"),
    ]);
    const c = await open();
    fireEvent.click(within(c).getByRole("button", { name: "Waiting on me 1" }));
    expect(within(c).queryByText("Already decided?")).toBeNull();
    fireEvent.click(within(c).getByRole("button", { name: /Waiting on you/ }));
    fireEvent.click(
      await within(c).findByRole("button", { name: "Decisions" }),
    );
    expect(
      within(c).getByRole("button", { name: "Waiting on me 1" }),
    ).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(within(c).getByRole("button", { name: "Split" }));
    expect(c.querySelector("[data-decision]")).toBeNull();
    expect(c.querySelector("[data-decisions-filter-empty]")?.textContent).toBe(
      "No split sign-offs on this page.",
    );
  });

  it("#3799/#3802 renders split sign-off in the same row shape as decided rows with FaceStack groups", async () => {
    serveThreads(() => [
      askThread(
        { id: "t-split" },
        {
          question: "Is the waitlist ready to open?",
          shape: "signoff",
          signoffState: "split",
          to: [maya, sam, priya],
          decider: undefined,
          picks: [
            {
              by: maya,
              optionId: "ready",
              at: "2026-11-05T11:00:00Z",
              typed: true,
            },
            {
              by: sam,
              optionId: "ready",
              at: "2026-11-05T11:05:00Z",
              typed: true,
            },
            {
              by: priya,
              optionId: "not_yet",
              reason: "Check the approval email.",
              at: "2026-11-05T11:10:00Z",
              typed: true,
            },
          ],
        },
      ),
      decided("done", "Which pricing table?", "2026-11-05T09:00:00Z"),
    ]);
    const c = await open();
    expect(within(c).getByRole("button", { name: "Split 1" })).toBeVisible();
    const splitRow = c.querySelector('[data-decision="c-ask"]') as HTMLElement;
    expect(splitRow.className).toContain("decision-row");
    expect(splitRow.textContent).toContain("Is the waitlist ready to open?");
    expect(splitRow.textContent).toContain("Not decided");
    expect(splitRow.querySelector(".decision-tag.split")?.textContent).toBe(
      "Split",
    );
    expect(
      splitRow.querySelector('[data-signoff-group="ready"]')?.textContent,
    ).toContain("Ready");
    expect(
      splitRow.querySelectorAll('[data-signoff-group="ready"] [data-face]'),
    ).toHaveLength(2);
    expect(
      splitRow.querySelector('[data-signoff-group="not_yet"]')?.textContent,
    ).toContain("Not yet");
    expect(
      splitRow.querySelectorAll('[data-signoff-group="not_yet"] [data-face]'),
    ).toHaveLength(1);
    // No em-dash reason line inside the summary row.
    expect(splitRow.textContent).not.toContain("Check the approval email.");
    expect(splitRow.textContent).not.toContain("Asked by");
  });

  it("#3802 includes open asks waiting on someone else, passed asks, and 3+ weigh-in faces", async () => {
    const me = person("me", "Ada", true);
    const dana = person("dana", "Dana");
    const passed = askThread(
      { id: "t-passed" },
      {
        question: "Monthly or yearly shown first?",
        to: [me, maya],
        decider: me,
        role: "decide",
        handoffs: [{ from: maya, to: me, at: "2026-11-05T12:00:00Z" }],
      },
    ) as ReturnType<typeof askThread> & { comments: { id: string }[] };
    passed.comments[0].id = "c-passed";
    const otherOpen = askThread(
      { id: "t-other-open" },
      {
        question: "Which pricing table goes on the landing page?",
        to: [maya, priya],
        decider: maya,
        role: undefined,
        picks: [
          { by: priya, optionId: "a", at: "2026-11-05T11:30:00Z", typed: true },
        ],
      },
    ) as ReturnType<typeof askThread> & { comments: { id: string }[] };
    otherOpen.comments[0].id = "c-other-open";
    const manyWeighers = decided(
      "many",
      "What do we call the weekly email?",
      "2026-11-05T08:00:00Z",
      {},
      {
        picks: [
          { by: sam, optionId: "b", at: "x", typed: true },
          { by: priya, optionId: "a", at: "x", typed: true },
          { by: dana, optionId: "b", at: "x", typed: true },
          { by: maya, optionId: "b", at: "x", typed: true },
        ],
      },
    );
    serveThreads(() => [manyWeighers, otherOpen, passed]);
    const c = await open();
    const rows = [...c.querySelectorAll("[data-decision]")];
    // Waiting on you first, then other open ask, then decided row.
    expect(rows.map((r) => r.getAttribute("data-decision"))).toEqual([
      "c-passed",
      "c-other-open",
      "c-many",
    ]);
    expect(rows[0]?.textContent).toContain("Waiting on you");
    expect(rows[0]?.textContent).toContain("You decide");
    expect(rows[0]?.textContent).toContain("Passed to you by Maya");
    expect(rows[1]?.textContent).toContain("Waiting on Maya");
    expect(rows[1]?.textContent).toContain("1 weighed in");
    expect(rows[2]?.textContent).toContain("3 weighed in, 1 differed");
    expect(
      rows[2]?.querySelectorAll("[data-weighed] [data-face]"),
    ).toHaveLength(3);
    // "Waiting on me" counts only asks needing the viewer (c-passed), not c-other-open.
    expect(
      within(c).getByRole("button", { name: "Waiting on me 1" }),
    ).toBeVisible();
    fireEvent.click(within(c).getByRole("button", { name: "Waiting on me 1" }));
    expect(
      [...c.querySelectorAll("[data-decision]")].map((r) =>
        r.getAttribute("data-decision"),
      ),
    ).toEqual(["c-passed"]);
  });

  it("#3799/#3802 omits invented tags, shows not_yet faces, +N badge on 4+ signers, take-back metadata, and name-fallback weigher exclusion", async () => {
    const me = person("me", "Ada", true);
    const dana = person("dana", "Dana");
    const eli = person("eli", "Eli");
    const deciderNoId = { kind: "user" as const, name: "Maya", me: false };
    const weighAsk = askThread(
      { id: "t-weigh" },
      {
        question: "Should we launch on Tuesday?",
        to: [me, sam],
        decider: sam,
        role: "weigh",
      },
    ) as ReturnType<typeof askThread> & { comments: { id: string }[] };
    weighAsk.comments[0].id = "c-weigh";

    const takenBack = askThread(
      { id: "t-taken-back" },
      {
        question: "Which footer copy?",
        to: [me, maya],
        decider: me,
        role: "decide",
        handoffs: [
          { from: maya, to: me, at: "2026-11-05T12:30:00Z", takeBack: true },
        ],
      },
    ) as ReturnType<typeof askThread> & { comments: { id: string }[] };
    takenBack.comments[0].id = "c-taken-back";

    const notYetOpenSignoff = askThread(
      { id: "t-not-yet" },
      {
        question: "Ready to cut the release branch?",
        shape: "signoff",
        signoffState: "waiting",
        canSignOff: true,
        to: [me, maya, sam, priya, dana],
        decider: undefined,
        picks: [
          {
            by: priya,
            optionId: "not_yet",
            at: "2026-11-05T11:00:00Z",
            typed: true,
          },
        ],
      },
    ) as ReturnType<typeof askThread> & { comments: { id: string }[] };
    notYetOpenSignoff.comments[0].id = "c-not-yet";

    const fourReadySplit = askThread(
      { id: "t-four-ready" },
      {
        question: "Ship the migration?",
        shape: "signoff",
        signoffState: "split",
        to: [maya, sam, priya, dana, eli],
        decider: undefined,
        picks: [
          {
            by: maya,
            optionId: "ready",
            at: "2026-11-05T10:00:00Z",
            typed: true,
          },
          {
            by: sam,
            optionId: "ready",
            at: "2026-11-05T10:01:00Z",
            typed: true,
          },
          {
            by: dana,
            optionId: "ready",
            at: "2026-11-05T10:02:00Z",
            typed: true,
          },
          {
            by: eli,
            optionId: "ready",
            at: "2026-11-05T10:03:00Z",
            typed: true,
          },
          {
            by: priya,
            optionId: "not_yet",
            at: "2026-11-05T10:04:00Z",
            typed: true,
          },
        ],
      },
    ) as ReturnType<typeof askThread> & { comments: { id: string }[] };
    fourReadySplit.comments[0].id = "c-four-ready";

    const noIdDecider = askThread(
      { id: "t-noid" },
      {
        question: "Which chart library?",
        to: [deciderNoId, priya],
        decider: deciderNoId,
        picks: [
          {
            by: deciderNoId,
            optionId: "a",
            at: "2026-11-05T09:00:00Z",
            typed: true,
          },
          { by: priya, optionId: "b", at: "2026-11-05T09:05:00Z", typed: true },
        ],
      },
    ) as ReturnType<typeof askThread> & { comments: { id: string }[] };
    noIdDecider.comments[0].id = "c-noid";

    serveThreads(() => [
      noIdDecider,
      weighAsk,
      notYetOpenSignoff,
      fourReadySplit,
      takenBack,
    ]);
    const c = await open();
    await within(c).findByRole("list", { name: "Decisions" });

    // No invented "Weigh in" or "Sign off" tags anywhere in Decisions.
    expect(c.textContent).not.toContain("Weigh in");
    expect(c.textContent).not.toContain("Sign off");

    // Decider-owned "Waiting on you" row sorts first and shows take-back metadata.
    const rows = [...c.querySelectorAll("[data-decision]")];
    expect(rows[0]?.getAttribute("data-decision")).toBe("c-taken-back");
    expect(rows[0]?.textContent).toContain("You decide");
    expect(rows[0]?.textContent).toContain("You took the decision back");

    // Open sign-off with only not_yet picks renders its not_yet face group.
    const notYetRow = c.querySelector(
      '[data-decision="c-not-yet"]',
    ) as HTMLElement;
    expect(
      notYetRow.querySelector('[data-signoff-group="not_yet"]')?.textContent,
    ).toContain("Not yet");
    expect(
      notYetRow.querySelectorAll('[data-signoff-group="not_yet"] [data-face]'),
    ).toHaveLength(1);

    // 4+ signers in a group show 3 faces plus "+1" badge.
    const fourRow = c.querySelector(
      '[data-decision="c-four-ready"]',
    ) as HTMLElement;
    expect(
      fourRow.querySelectorAll('[data-signoff-group="ready"] [data-face]'),
    ).toHaveLength(3);
    expect(
      fourRow.querySelector('[data-signoff-group="ready"] [data-more]')
        ?.textContent,
    ).toBe("+1");

    // Decider without id is excluded from weighers by name fallback.
    const noIdRow = c.querySelector('[data-decision="c-noid"]') as HTMLElement;
    expect(noIdRow.textContent).toContain("1 weighed in");
    expect(noIdRow.querySelectorAll("[data-weighed] [data-face]")).toHaveLength(
      1,
    );
  });
  it("says 'No decisions yet' when there are no decisions or asks waiting on me", async () => {
    serveThreads(() => []);
    const c = await open();
    expect(within(c).getByText("No decisions yet")).toBeInTheDocument();
    expect(
      within(c).getByText(
        "When an ask on this page is answered, the decision stays here.",
      ),
    ).toBeInTheDocument();
  });
});

describe("#2344 the comment body on an ask", () => {
  const STEPS = "Steps:\n1. Open the page\n2. Compare the layouts";
  const withBody = (body: string, over: object = {}, askOver: object = {}) => {
    const t = askThread(over, askOver) as {
      comments: { body: string }[];
    };
    t.comments[0].body = body;
    return t;
  };
  it("shows context below the question and expands it on request", async () => {
    serveThreads(() => [withBody(STEPS)]);
    mount(viewerPath(OWNED));
    const c = await col();
    await within(c).findByText(/Open the page/);
    const body = c.querySelector("[data-ask-body]") as HTMLElement;
    const more = within(c).getByRole("button", { name: "More" });
    expect(more).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(more);
    expect(more).toHaveAttribute("aria-expanded", "true");
    expect(body.textContent).toContain("Steps:");
    expect(body.querySelectorAll("ol > li").length).toBe(2);
    const q = within(c).getByText("Which layout?");
    expect(
      q.compareDocumentPosition(body) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });
  it("keeps the same text size and line-height classes when toggling More and Less", async () => {
    serveThreads(() => [withBody(STEPS)]);
    mount(viewerPath(OWNED));
    const c = await col();
    await within(c).findByText(/Open the page/);
    const body = c.querySelector("[data-ask-body]") as HTMLElement;
    const row = body.parentElement as HTMLElement;
    const toggle = within(c).getByRole("button", { name: "More" });
    expect(row.className).toContain("text-[length:var(--oa-text-sm)]");
    expect(row.className).toContain("leading-[1.45]");
    expect(toggle).toHaveAttribute("aria-expanded", "false");

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(toggle).toHaveTextContent("Less");
    expect(body.querySelector("p")).not.toBeNull();
    // Expanded ask context must inherit AskContext's 13px text token instead of
    // overriding it with regular comment text's 14px (--oa-text-md) token.
    for (const el of [body, ...body.querySelectorAll("*")]) {
      expect(el.className).not.toContain("--oa-text-md");
    }

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(toggle).toHaveTextContent("More");
    expect(body.querySelector("p")).toBeNull();
    expect(row.className).toContain("text-[length:var(--oa-text-sm)]");
    expect(row.className).toContain("leading-[1.45]");
  });
  it("renders markdown in the ask body, links allowed, hostile text inert, option buttons link-free", async () => {
    const hostile = [
      "Plan:",
      "- **first** see https://a.com/x",
      "- second [the doc](https://b.com/y)",
      "",
      '<img src=x onerror="alert(1)"> [bad](javascript:alert(1)) [paypal.com ](https://evil.example)',
    ].join("\n");
    serveThreads(() => [
      withBody(
        hostile,
        {},
        {
          options: [
            {
              id: "a",
              label: "List only",
              detail: "see https://a.com/x [d](https://b.com)",
            },
            { id: "b", label: "Side by side" },
          ],
        },
      ),
    ]);
    mount(viewerPath(OWNED));
    const c = await col();
    await within(c).findByText("Which layout?");
    const body = c.querySelector("[data-ask-body]") as HTMLElement;
    fireEvent.click(within(c).getByRole("button", { name: "More" }));
    expect(body.querySelectorAll("ul > li").length).toBe(2);
    expect(body.querySelector("li strong")?.textContent).toBe("first");
    expect(
      [...body.querySelectorAll("a")].map((a) => a.getAttribute("href")),
    ).toEqual(["https://a.com/x", "https://b.com/y", "https://evil.example"]);
    expect(body.querySelectorAll("a")[2]?.textContent).toBe(
      "https://evil.example",
    );
    expect(body.querySelector("img, script, iframe")).toBeNull();
    expect(body.textContent).toContain('<img src=x onerror="alert(1)">');
    expect(body.textContent).toContain("[bad](javascript:alert(1))");
    for (const b of within(c).getAllByRole("button"))
      expect(b.querySelector("a")).toBeNull();
  });
  it("hides the body when it only repeats the question", async () => {
    askCardsV2Off();
    serveThreads(() => [withBody("Decision: **WHICH** layout!")]);
    mount(viewerPath(OWNED));
    const c = await col();
    await within(c).findByText("Which layout?");
    expect(c.querySelector("[data-ask-body]")).toBeNull();
  });
  it("#3777: flag OFF preserves exact origin/main behavior by hiding body and More when body repeats the question and appends extra text", async () => {
    askCardsV2Off();
    serveThreads(() => [withBody("Which layout? Check mobile widths first.")]);
    mount(viewerPath(OWNED));
    const c = await col();
    await within(c).findByText("Which layout?");
    expect(c.querySelector("[data-ask-body]")).toBeNull();
    expect(within(c).queryByRole("button", { name: "More" })).toBeNull();
  });
  const enableV2 = () => {
    server.use(
      http.get("*/api/v1/me", () =>
        HttpResponse.json({
          ...fixtures.me,
          flags: {
            ...DEFAULT_RUNTIME_FLAGS,
            "comments.ask_cards_v2": true,
          },
        }),
      ),
    );
  };
  it("#3777: behind comments.ask_cards_v2, hides body when it only repeats the question", async () => {
    enableV2();
    serveThreads(() => [withBody("**WHICH** layout!")]);
    mount(viewerPath(OWNED));
    const c = await col();
    await within(c).findByText("Which layout?");
    expect(c.querySelector("[data-ask-body]")).toBeNull();
  });
  it("#3777: behind comments.ask_cards_v2, shows comment body text that adds words to the question", async () => {
    enableV2();
    serveThreads(() => [withBody("Which layout? Check mobile widths first.")]);
    mount(viewerPath(OWNED));
    const c = await col();
    await within(c).findByText("Which layout?");
    const body = await waitFor(() => {
      const el = c.querySelector("[data-ask-body]");
      if (!el) throw new Error("missing ask body");
      return el;
    });
    expect(body.textContent).toBe("Which layout? Check mobile widths first.");
  });
  it("#3777: behind comments.ask_cards_v2, shows edited ask body when revision appends words after the question", async () => {
    enableV2();
    serveThreads(() => [
      withBody(
        "Use the new opening runbook? (revised)",
        {},
        { question: "Use the new opening runbook?" },
      ),
    ]);
    mount(viewerPath(OWNED));
    const c = await col();
    await within(c).findByText("Use the new opening runbook?");
    const body = await waitFor(() => {
      const el = c.querySelector("[data-ask-body]");
      if (!el) throw new Error("missing ask body");
      return el;
    });
    expect(body.textContent).toBe("Use the new opening runbook? (revised)");
  });
  it("hides the body when empty", async () => {
    serveThreads(() => [withBody("")]);
    mount(viewerPath(OWNED));
    const c = await col();
    await within(c).findByText("Which layout?");
    expect(c.querySelector("[data-ask-body]")).toBeNull();
  });
  it("a collapsed decided ask hides the body, expanding shows it", async () => {
    askCardsV2Off();
    serveThreads(() => [
      withBody(
        STEPS,
        { status: "resolved" },
        {
          closed: true,
          answer: {
            optionId: "b",
            by: { kind: "user", id: "me", name: "Me", me: true },
            at: "2026-11-05T11:00:00Z",
            typed: true,
            yes: true,
          },
        },
      ),
    ]);
    mount(viewerPath(OWNED));
    const c = await col();
    fireEvent.click(
      await within(c).findByRole("button", { name: /Show resolved/ }),
    );
    const line = await within(c).findByRole("button", { name: /Show$/ });
    expect(c.querySelector("[data-ask-body]")).toBeNull();
    fireEvent.click(line);
    expect(c.querySelector("[data-ask-body]")).not.toBeNull();
  });
});

describe("@mentions in the composer", () => {
  it("puts the caret right after a picked name at once (#1795)", async () => {
    server.use(
      http.get(`*${R.artifactAgents(OWNED)}`, () =>
        HttpResponse.json([
          { key: "agent:design", name: "OA Design", online: true },
        ]),
      ),
    );
    mount(viewerPath(OWNED));
    const c = await col();
    const box = (await within(c).findByRole("textbox", {
      name: "Comment on the whole page",
    })) as HTMLTextAreaElement;
    fireEvent.focus(box);
    // The reader typed "@OA D" in front of words already in the box.
    fireEvent.change(box, {
      target: { value: "@OA D tail", selectionStart: 5, selectionEnd: 5 },
    });
    const menu = await within(c).findByRole("listbox", {
      name: "Agents on this page",
    });
    fireEvent.mouseDown(
      within(menu).getByRole("option", { name: /OA Design/ }),
    );
    expect(box).toHaveValue("@OA Design tail");
    // Not a frame later: keys typed right after the pick must land here.
    expect(box.selectionStart).toBe(11);
    expect(box.selectionEnd).toBe(11);
  });

  it("opens a picker on @, sends the picked key, and shows delivery in plain words", async () => {
    server.use(
      http.get(`*${R.artifactAgents(OWNED)}`, () =>
        HttpResponse.json([
          { key: "agent:product", name: "OA Product", online: true },
          { key: "agent:design", name: "OA Design", online: false },
        ]),
      ),
    );
    const posts = calls("POST");
    mount(viewerPath(OWNED));
    const c = await col();
    const box = await within(c).findByRole("textbox", {
      name: "Comment on the whole page",
    });
    fireEvent.focus(box);
    fireEvent.change(box, { target: { value: "@OA D", selectionStart: 5 } });
    const menu = await within(c).findByRole("listbox", {
      name: "Agents on this page",
    });
    const opt = within(menu).getByRole("option", { name: /OA Design/ });
    expect(
      within(menu).queryByRole("option", { name: /OA Product/ }),
    ).toBeNull();
    expect(opt.textContent).toContain("@OA Design");
    fireEvent.mouseDown(opt);
    expect(box).toHaveValue("@OA Design ");
    fireEvent.change(box, { target: { value: "@OA Design why B?" } });
    fireEvent.click(within(c).getByRole("button", { name: "Comment" }));
    // The mention picker's own people lookup is a POST too (`{ q }`), and it
    // can land first on a loaded runner: wait on the comment's own path.
    const comment = () =>
      posts.find((p) => p.path === R.comments(OWNED))?.body as
        | Record<string, unknown>
        | undefined;
    await waitFor(() =>
      expect(comment()).toMatchObject({
        anchor: { kind: "note" },
        body: "@OA Design why B?",
        mentions: [{ key: "agent:design" }],
      }),
    );
  });

  it("renders posted @names as chips, as text only", async () => {
    const t = askThread();
    const root = t.comments[0] as Record<string, unknown>;
    delete root.ask;
    root.body = "hi @C++ Bot and @OA Design. @OA Designer <b>x</b> @Bobby";
    root.mentions = [
      { key: "agent:c", name: "C++ Bot", delivery: "seen" },
      { key: "agent:b", name: "OA Design", delivery: "seen" },
    ];
    serveThreads(() => [t]);
    mount(viewerPath(OWNED));
    const c = await col();
    await within(c).findByText(/hi/);
    const chips = [...c.querySelectorAll("[data-mention-chip]")].map(
      (e) => e.textContent,
    );
    expect(chips).toEqual(["@C++ Bot", "@OA Design"]);
    const p = c.querySelector("[data-mention-chip]")?.closest("p");
    // The marks' descriptions (hidden, #2247) are not part of what is read or copied.
    const copy = p?.cloneNode(true) as HTMLElement;
    for (const h of copy.querySelectorAll("[hidden]")) h.remove();
    expect(copy.textContent).toBe(
      "hi @C++ Bot and @OA Design. @OA Designer <b>x</b> @Bobby",
    );
    expect(p?.querySelector("b")).toBeNull();
  });

  it("renders a body without mentions as plain text", async () => {
    const t = askThread();
    const root = t.comments[0] as Record<string, unknown>;
    delete root.ask;
    root.body = "no @OA Design chip here";
    serveThreads(() => [t]);
    mount(viewerPath(OWNED));
    const c = await col();
    await within(c).findByText("no @OA Design chip here");
    expect(c.querySelector("[data-mention-chip]")).toBeNull();
  });

  it("renders each mention's delivery as a mark in its chip, and the problem once", async () => {
    const t = askThread();
    const root = t.comments[0] as Record<string, unknown>;
    delete root.ask;
    root.body = "cc @OA Product and @OA Design";
    root.mentions = [
      { key: "agent:a", name: "OA Product", delivery: "queued" },
      { key: "agent:b", name: "OA Design", delivery: "seen" },
    ];
    serveThreads(() => [t]);
    mount(viewerPath(OWNED));
    const c = await col();
    expect(
      await within(c).findByText(
        "OA Product is offline. Held until it's back.",
      ),
    ).toBeInTheDocument();
    const chip = (n: string) =>
      [...c.querySelectorAll("[data-mention-chip]")].find((e) =>
        e.textContent?.includes(n),
      ) as HTMLElement;
    expect(chip("OA Product").hasAttribute("data-dashed")).toBe(true);
    expect(chip("OA Design").hasAttribute("data-dashed")).toBe(false);
    expect(within(c).queryByText(/OA Design: Seen/)).toBeNull();
    expect(within(c).queryByText(/Assigned to/)).toBeNull();
  });
});

describe("#2229 delivery marks in a thread", () => {
  const person = (id: string, over: object) => ({
    id,
    body: "plain reply",
    author: { kind: "user", id: "u", name: "Leo", me: false },
    createdAt: "2026-11-05T10:00:00Z",
    editedAt: null,
    typed: false,
    can: { edit: false, delete: false },
    ...over,
  });
  const told = (d: string) => [
    {
      key: "agent:s",
      name: "Sirius",
      linked: true,
      animal: { id: "fox", color: 1 },
      delivery: d,
    },
    {
      key: "agent:v",
      name: "Vega",
      linked: true,
      animal: { id: "fox", color: 2 },
      delivery: "delivered",
    },
  ];
  it("faces and a summary on a person's reply, the sentence once, none on an agent's reply", async () => {
    const t = askThread();
    t.comments = [
      person("c1", { notified: told("queued") }),
      person("c2", { notified: told("queued") }),
      person("c3", {
        author: {
          kind: "agent",
          id: "a",
          name: "Vega",
          me: false,
          linked: true,
        },
        notified: told("queued"),
      }),
    ] as never;
    serveThreads(() => [t]);
    mount(viewerPath(OWNED));
    const c = await col();
    await within(c).findAllByText("plain reply");
    const rows = [...c.querySelectorAll("[data-comment]")];
    const faces = rows.map((r) => r.querySelector("[data-delivery-faces]"));
    expect(faces[0]).not.toBeNull();
    expect(faces[1]).not.toBeNull();
    expect(faces[2]).toBeNull();
    expect(
      within(c).getAllByText("Sirius is offline. Held until it's back."),
    ).toHaveLength(1);
    expect(rows[0]?.querySelector("[data-summary]")?.textContent).toBe(
      "1 of 2",
    );
  });
  it("a thread's problems are worked out once, not per comment", async () => {
    const t = askThread();
    t.comments = [
      person("c1", { notified: told("queued") }),
      person("c2", { notified: told("queued") }),
      person("c3", { notified: told("queued") }),
      person("c4", { notified: told("queued") }),
    ] as never;
    serveThreads(() => [t]);
    mount(viewerPath(OWNED));
    const c = await col();
    await within(c).findAllByText("plain reply");
    const mine = problemCalls.filter((x) => (x as unknown[]).length === 4);
    expect(mine.length).toBeGreaterThan(0);
    // One call per distinct comments list: more comments does not mean more work.
    expect(new Set(mine).size).toBe(mine.length);
  });
  it("a tight header gives way: time, then faces, only then the name", async () => {
    const proto = HTMLElement.prototype;
    const sw = Object.getOwnPropertyDescriptor(proto, "scrollWidth");
    Object.defineProperty(proto, "scrollWidth", {
      configurable: true,
      get() {
        return this.hasAttribute("data-author-name") ? 200 : 0;
      },
    });
    try {
      const t = askThread();
      t.comments = [person("c1", { notified: told("queued") })] as never;
      serveThreads(() => [t]);
      mount(viewerPath(OWNED));
      const c = await col();
      await within(c).findAllByText("plain reply");
      const head = c.querySelector("[data-header-stage]") as HTMLElement;
      // The name stays cut off, so it steps to the end: no time, no faces, the count stays.
      await waitFor(() => expect(head.dataset.headerStage).toBe("2"));
      expect(c.querySelector("[data-face]")).toBeNull();
      expect(c.querySelector("[data-summary]")?.textContent).toBe("1 of 2");
      expect(head.querySelector("time, .sr-only")).not.toBeNull();
    } finally {
      if (sw) Object.defineProperty(proto, "scrollWidth", sw);
      else delete (proto as unknown as Record<string, unknown>).scrollWidth;
    }
  });
});

const AGENTS = [
  { key: "agent:product", name: "OA Product", online: true },
  { key: "agent:design", name: "OA Design", online: false },
  { key: "agent:bo", name: "Bo", online: true },
  { key: "agent:bob", name: "Bob", online: true },
];
const withAgents = () =>
  server.use(
    http.get(`*${R.artifactAgents(OWNED)}`, () => HttpResponse.json(AGENTS)),
  );
const noteBox = async () => {
  const c = await col();
  const box = await within(c).findByRole("textbox", {
    name: "Comment on the whole page",
  });
  fireEvent.focus(box);
  // Wait for the agents to load: the picker only opens once they have.
  await waitFor(() => {
    fireEvent.change(box, { target: { value: "@" } });
    expect(within(c).queryByRole("listbox")).not.toBeNull();
  });
  fireEvent.change(box, { target: { value: "" } });
  return { c, box };
};

describe("the comment composer has no person ask UI", () => {
  it("does not show Record as a decision in composers or comment action menus", async () => {
    const t = askThread();
    const plain = {
      ...t.comments[0],
      ask: undefined,
      body: "Just a note.",
      typed: true,
      can: { edit: true, delete: true },
    };
    serveThreads(() => [{ ...t, comments: [plain] }]);
    mount(viewerPath(OWNED));
    const c = await col();
    const box = await within(c).findByRole("textbox", {
      name: "Comment on the whole page",
    });
    fireEvent.focus(box);
    expect(
      within(c).queryByRole("checkbox", { name: "Record as a decision" }),
    ).toBeNull();
    fireEvent.click(
      await within(c).findByRole("button", { name: "Comment actions" }),
    );
    expect(
      within(c).queryByRole("button", { name: "Record as a decision" }),
    ).toBeNull();
  });
  it("renders no Comment | Ask mode switcher", async () => {
    serveThreads(() => []);
    mount(viewerPath(OWNED));
    const c = await col();
    await within(c).findByRole("textbox", {
      name: "Comment on the whole page",
    });
    expect(within(c).queryByRole("group", { name: "Post type" })).toBeNull();
    expect(within(c).queryByRole("button", { name: "Ask" })).toBeNull();
    expect(
      within(c).queryByRole("button", { name: "Comment mode" }),
    ).toBeNull();
  });
});

describe("the @ menu rows (per-session state, order, machine, selection)", () => {
  const hoursAgo = (h: number) =>
    new Date(Date.now() - h * 3600_000).toISOString();
  const MENU: ArtifactAgent[] = [
    {
      key: "a:away-b",
      name: "OA Backend",
      online: false,
      state: "away",
      lastActiveAt: hoursAgo(19),
      machine: "workstation",
    },
    {
      key: "a:mgr",
      name: "OA Manager",
      online: false,
      state: "away",
      lastActiveAt: hoursAgo(19),
      machine: "workstation",
    },
    {
      key: "a:mgr2",
      name: "OA Manager-2",
      online: true,
      state: "online",
      lastActiveAt: hoursAgo(0),
      machine: "laptop",
    },
    {
      key: "a:com",
      name: "OA Comments",
      online: true,
      state: "online",
      lastActiveAt: hoursAgo(0),
      machine: "laptop",
    },
  ];

  it("lists online before away, each alphabetical, and filters both", () => {
    expect(matchAgents(MENU, "oa")?.map((a) => a.name)).toEqual([
      "OA Comments",
      "OA Manager-2",
      "OA Backend",
      "OA Manager",
    ]);
    expect(matchAgents(MENU, "manager")?.map((a) => a.name)).toEqual([
      "OA Manager-2",
      "OA Manager",
    ]);
  });

  const open = (agents: ArtifactAgent[], active = 0, unnamedCount?: number) =>
    render(
      <MentionMenu
        id="m"
        matches={agents}
        all={agents}
        active={active}
        onPick={() => {}}
        unnamedCount={unnamedCount}
      />,
    );

  it("away reads 'away 19h' with a hollow dot; live own rows show app mark, machine icon, folder and since HH:MM with no 'online' text (#3143)", () => {
    const started = new Date(2026, 10, 28, 8, 10, 0).toISOString();
    const rich: ArtifactAgent[] = [
      {
        key: "a:mgr",
        name: "OA Manager L",
        online: true,
        state: "online",
        product: "Claude Code",
        machine: "MacBook",
        folder: "open-artifacts",
        startedAt: started,
      },
      {
        key: "a:kiro",
        name: "OA Kiro",
        online: true,
        state: "online",
        appKind: "kiro",
        machine: "workstation",
        folder: "subtitles",
        startedAt: started,
      },
      {
        key: "a:away-role",
        name: "OA Backend",
        session: "backend-1",
        online: false,
        state: "away",
        product: "Codex",
        machine: "workstation",
        lastActiveAt: hoursAgo(19),
      },
    ];
    open(rich);
    const mgr = screen.getByRole("option", { name: /OA Manager L/ });
    expect(mgr).toHaveTextContent(/Claude Code/);
    expect(mgr).toHaveTextContent(/MacBook/);
    expect(mgr.textContent).not.toMatch(/\bonline\b/i);
    expect(mgr.querySelector("[data-app-mark]")).toBeInTheDocument();
    expect(
      mgr.querySelector("[data-presence]")?.getAttribute("data-presence"),
    ).toBe("on");

    const kiro = screen.getByRole("option", { name: /OA Kiro/ });
    expect(kiro).toHaveTextContent(/kiro/);
    expect(kiro).toHaveTextContent(/workstation/);
    expect(kiro.querySelector("[data-app-mark]")).toBeInTheDocument();

    const away = screen.getByRole("option", { name: /OA Backend.*away 19h/ });
    expect(away).toBeInTheDocument();
    expect(
      away.querySelector("[data-presence]")?.getAttribute("data-presence"),
    ).toBe("off");
  });

  it("renders the linked holder's animal tile in @ menu options alongside the status dot, and the dashed robot when unlinked/vacant (#3452)", () => {
    const started = new Date(2026, 10, 28, 8, 10, 0).toISOString();
    open([
      {
        key: "role:u1:r1",
        name: "OA Manager L",
        online: true,
        state: "online",
        linked: true,
        product: "Claude Code",
        animal: { id: "parrot", color: 3 },
        machine: "Laptop",
        folder: "open-artifacts",
        startedAt: started,
        askState: "listening",
      },
      {
        key: "role:u1:r2",
        name: "OA Vacant",
        online: false,
        state: "away",
        askState: "listening",
      },
      {
        key: "role:u2:r3",
        name: "OA Design",
        online: true,
        state: "online",
        linked: true,
        product: "Codex",
        animal: { id: "fox", color: 1 },
        owner: "Sam",
        askState: "listening",
      },
    ]);

    const mgr = screen.getByRole("option", { name: /OA Manager L/ });
    expect(
      mgr.querySelector("[data-presence]")?.getAttribute("data-presence"),
    ).toBe("on");
    const parrot = mgr.querySelector<HTMLElement>('[data-avatar="agent"]');
    expect(parrot).toBeInTheDocument();
    expect(parrot?.dataset.linked).toBe("true");
    expect(parrot?.dataset.animal).toBe("parrot");
    expect(parrot?.className).toMatch(/\bsize-5\b/);

    const vacant = screen.getByRole("option", { name: /OA Vacant/ });
    expect(
      vacant.querySelector("[data-presence]")?.getAttribute("data-presence"),
    ).toBe("off");
    // #3942: an unlinked/vacant agent still draws the dashed robot face.
    const vacantFace = vacant.querySelector<HTMLElement>(
      '[data-avatar="agent"]',
    );
    expect(vacantFace?.dataset.linked).toBe("false");
    expect(vacant.querySelector("[data-animal]")).toBeNull();

    const design = screen.getByRole("option", { name: /OA Design/ });
    const fox = design.querySelector<HTMLElement>('[data-avatar="agent"]');
    expect(fox).toBeInTheDocument();
    expect(fox?.dataset.linked).toBe("true");
    expect(fox?.dataset.animal).toBe("fox");
  });

  it("renders AppMark + harness label consistently on role rows without repeating the role name (#3984)", () => {
    open([
      {
        key: "role:r1:same",
        name: "Manager",
        session: "Manager",
        online: true,
        state: "online",
        product: "Claude Code",
        machine: "leonardos-macbook-pro",
      },
      {
        key: "role:r2:distinct",
        name: "OA Design",
        session: "claude-code-24e2",
        online: true,
        state: "online",
        product: "Antigravity",
        machine: "macbook",
      },
      {
        key: "role:r3:away",
        name: "Platform",
        session: "Platform",
        online: false,
        state: "away",
        vacant: false,
        product: "Codex",
        machine: "workstation",
        lastActiveAt: hoursAgo(2),
      },
      {
        key: "role:r4:omitted",
        name: "Security",
        online: true,
        state: "online",
        product: "pi",
        machine: "laptop",
      },
      {
        key: "role:r5:vacant",
        name: "VacantRole",
        online: false,
        state: "away",
        vacant: true,
      },
      {
        key: "role:r6:other-owner",
        name: "Manager (Leo)",
        owner: "Leo",
        session: "Manager",
        online: true,
        state: "online",
        product: "Antigravity",
      },
    ]);

    const same = screen.getByRole("option", { name: /@Manager(?! \()/ });
    expect(same.querySelector("[data-app-mark]")).toBeInTheDocument();
    expect(same.textContent).toContain("Claude Code");
    expect(same.textContent).toContain("leonardos-macbook-pro");
    // Must not repeat "Manager" next to "@Manager".
    expect(same.textContent?.match(/Manager/g)).toHaveLength(1);

    const otherOwner = screen.getByRole("option", { name: /@Manager \(Leo\)/ });
    expect(otherOwner.querySelector("[data-app-mark]")).toBeInTheDocument();
    expect(otherOwner.textContent).toContain("Antigravity");
    expect(otherOwner.textContent).toContain("for Leo");
    // Must not repeat "Manager" next to "@Manager (Leo)".
    expect(otherOwner.textContent?.match(/Manager/g)).toHaveLength(1);

    const distinct = screen.getByRole("option", { name: /@OA Design/ });
    expect(distinct.querySelector("[data-app-mark]")).toBeInTheDocument();
    expect(distinct.textContent).toContain("Antigravity");
    expect(distinct.textContent).toContain("claude-code-24e2");
    expect(distinct.textContent).toContain("macbook");

    const away = screen.getByRole("option", { name: /@Platform/ });
    expect(away.querySelector("[data-app-mark]")).toBeInTheDocument();
    expect(away.textContent).toContain("Codex");
    expect(away.textContent).toContain("workstation");
    expect(away.textContent).toContain("away 2h");
    expect(away.textContent?.match(/Platform/g)).toHaveLength(1);

    const omitted = screen.getByRole("option", { name: /@Security/ });
    expect(omitted.querySelector("[data-app-mark]")).toBeInTheDocument();
    expect(omitted.textContent).toContain("pi");
    expect(omitted.textContent).toContain("laptop");

    const vacant = screen.getByRole("option", { name: /@VacantRole/ });
    expect(vacant.textContent).toContain(
      "vacant: saved until someone holds it",
    );
    expect(vacant.querySelector("[data-app-mark]")).toBeNull();
  });

  it("shows 'N agents not named yet · Name them' footer linking to /agents when unnamedCount > 0 (#3143)", () => {
    const { rerender } = open(MENU, 0, 1);
    expect(screen.getByText(/1 agent not named yet/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Name them" })).toHaveAttribute(
      "href",
      "/agents",
    );

    rerender(
      <MentionMenu
        id="m"
        matches={MENU}
        all={MENU}
        active={0}
        onPick={() => {}}
        unnamedCount={3}
      />,
    );
    expect(screen.getByText(/3 agents not named yet/)).toBeInTheDocument();

    rerender(
      <MentionMenu
        id="m"
        matches={MENU}
        all={MENU}
        active={0}
        onPick={() => {}}
        unnamedCount={0}
      />,
    );
    expect(screen.queryByText(/not named yet/)).not.toBeInTheDocument();
  });

  it.each(["online", "away"] as const)(
    "shows the %s role holder’s machine in the @ menu",
    (state) => {
      const role: ArtifactAgent = {
        key: "a:plat",
        name: "OA Platform",
        session: "OA Platform-2",
        online: state === "online",
        state,
        lastActiveAt: hoursAgo(0),
        machine: "workstation",
      };
      open([role]);
      expect(
        screen.getByRole("option", {
          name: /OA Platform.*workstation/,
        }),
      ).toBeInTheDocument();
      if (state === "away") {
        expect(screen.getByRole("option")).toHaveTextContent(/away/);
      } else {
        expect(screen.getByRole("option").textContent).not.toMatch(
          /\bonline\b/i,
        );
      }
      expect(screen.getByRole("option")).not.toHaveTextContent("OA Platform-2");
      expect(matchAgents([role], "oa plat")?.map((a) => a.key)).toEqual([
        "a:plat",
      ]);
    },
  );

  it("shows the machine on every own row that has one (#3143)", () => {
    open(matchAgents(MENU, "oa") ?? []);
    expect(
      screen.getByRole("option", { name: /OA Manager-2.*laptop/ }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("option", {
        name: /OA Manager(?!-).*workstation.*away 19h|OA Manager(?!-).*away 19h.*workstation/,
      }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("option", { name: /OA Backend/ }).textContent,
    ).toMatch(/workstation/);
    expect(
      screen.getByRole("option", { name: /OA Comments/ }).textContent,
    ).toMatch(/laptop/);
  });

  it("another member's agent leads with its owner, shows state only, and no machine", () => {
    const theirs: ArtifactAgent[] = [
      {
        key: "t:1",
        name: "OA Manager (Sam)",
        online: true,
        state: "online",
        owner: "Sam",
        machine: null,
        lastActiveAt: null,
      },
      {
        key: "t:2",
        name: "OA Manager-2 (Sam)",
        online: false,
        state: "away",
        owner: "Sam",
        machine: null,
        lastActiveAt: null,
      },
      ...MENU,
    ];
    open(matchAgents(theirs, "oa") ?? []);
    const row = screen.getByRole("option", { name: /OA Manager \(Sam\)/ });
    expect(row.querySelector("b")?.textContent).toBe("@OA Manager (Sam)");
    expect(row.textContent).toContain("for Sam");
    const away = screen.getByRole("option", {
      name: /OA Manager-2 \(Sam\)/,
    });
    expect(away.textContent).toContain("for Sam");
    expect(away.textContent).not.toMatch(/laptop|workstation/);
    // Your own agent shows its machine; a teammate's never does (#3143).
    expect(
      screen.getByRole("option", { name: /OA Comments/ }).textContent,
    ).toMatch(/laptop/);
  });

  it("an agent with no state (the bus did not answer) is a plain row: no dot, empty state, not dimmed, sorted last", () => {
    open([
      { key: "u:1", name: "OA Unknown", online: false },
      {
        key: "u:2",
        name: "OA Mine",
        online: false,
        state: "away",
        machine: "laptop",
        lastActiveAt: hoursAgo(3),
      },
      { key: "u:3", name: "OA Theirs (Sam)", online: false, owner: "Sam" },
    ]);
    const unknown = screen.getByRole("option", { name: /OA Unknown/ });
    expect(unknown.querySelector("b")?.textContent).toBe("@OA Unknown");
    expect(unknown.querySelector("[data-presence]")).toBeNull();
    expect(unknown.textContent).toContain("unknown");
    expect(
      screen.getByRole("option", { name: /OA Theirs/ }).textContent,
    ).toContain("for Sam");
    expect(
      matchAgents(
        [
          { key: "u:1", name: "A Unknown", online: false },
          { key: "u:2", name: "B Away", online: false, state: "away" },
          { key: "u:3", name: "C Online", online: true, state: "online" },
        ],
        "",
      )?.map((a) => a.name),
    ).toEqual(["C Online", "B Away", "A Unknown"]);
    expect(screen.getByRole("option", { name: /OA Mine/ }).textContent).toMatch(
      /laptop.*away 3h/,
    );
    expect(
      screen.getByRole("option", { name: /OA Theirs/ }).textContent,
    ).not.toMatch(/away|online/);
  });

  it("the selected row has the accent bar and soft fill; hover does not", () => {
    open(matchAgents(MENU, "oa") ?? [], 1);
    const rows = screen.getAllByRole("option");
    expect(rows[1]?.getAttribute("aria-selected")).toBe("true");
    for (const r of rows) {
      expect(r.className).toContain("aria-selected:bg-[var(--oa-accent-soft)]");
      expect(r.className).toContain("hover:bg-muted");
    }
  });
});

describe("@ picker details", () => {
  it("closes after a pick and stays closed for the rest of the sentence", async () => {
    withAgents();
    mount(viewerPath(OWNED));
    const { c, box } = await noteBox();
    fireEvent.change(box, { target: { value: "@OA D" } });
    fireEvent.mouseDown(
      within(await within(c).findByRole("listbox")).getByRole("option", {
        name: /OA Design/,
      }),
    );
    expect(within(c).queryByRole("listbox")).toBeNull();
    // Typing on past the finished name does not bring back "No agent works...".
    fireEvent.change(box, { target: { value: "@OA Design please" } });
    expect(within(c).queryByRole("listbox")).toBeNull();
    expect(within(c).queryByText(/No agent works/)).toBeNull();
  });

  it("works from the keyboard: arrows move, Enter picks, Escape closes", async () => {
    withAgents();
    mount(viewerPath(OWNED));
    const { c, box } = await noteBox();
    fireEvent.change(box, { target: { value: "@OA" } });
    const menu = await within(c).findByRole("listbox");
    const opts = () => within(menu).getAllByRole("option");
    expect(opts()[0]).toHaveAttribute("aria-selected", "true");
    expect(box).toHaveAttribute("aria-activedescendant", opts()[0]?.id);
    fireEvent.keyDown(box, { key: "ArrowDown" });
    expect(opts()[1]).toHaveAttribute("aria-selected", "true");
    expect(box).toHaveAttribute("aria-activedescendant", opts()[1]?.id);
    fireEvent.keyDown(box, { key: "Enter" });
    expect(box).toHaveValue("@OA Design ");
    expect(within(c).queryByRole("listbox")).toBeNull();
    fireEvent.change(box, { target: { value: "@OA" } });
    await within(c).findByRole("listbox");
    fireEvent.keyDown(box, { key: "Escape" });
    expect(within(c).queryByRole("listbox")).toBeNull();
    expect(box).toHaveValue("@OA");
  });

  it("keeps @-mention picker dismissed after Escape while editing the same @-token, and reopens on a new @ (#3984)", async () => {
    withAgents();
    mount(viewerPath(OWNED));
    const { c, box } = await noteBox();
    fireEvent.change(box, { target: { value: "@OA", selectionStart: 3 } });
    await within(c).findByRole("listbox");

    // Pressing Escape dismisses the menu for this @-token at offset 0.
    fireEvent.keyDown(box, { key: "Escape" });
    expect(within(c).queryByRole("listbox")).toBeNull();

    // Typing more characters, backspacing to "@", or moving the caret inside the same @-token stays dismissed.
    fireEvent.change(box, { target: { value: "@OA ", selectionStart: 4 } });
    expect(within(c).queryByRole("listbox")).toBeNull();
    fireEvent.change(box, { target: { value: "@", selectionStart: 1 } });
    expect(within(c).queryByRole("listbox")).toBeNull();
    fireEvent.select(box, { target: { selectionStart: 1 } });
    expect(within(c).queryByRole("listbox")).toBeNull();

    // Deleting the dismissed "@" at offset 0 completely and re-typing "@" at offset 0 reopens the picker.
    fireEvent.change(box, { target: { value: "", selectionStart: 0 } });
    fireEvent.change(box, { target: { value: "@", selectionStart: 1 } });
    await within(c).findByRole("listbox");

    // Dismissing again, then starting a new @-token at a different offset opens the picker cleanly.
    fireEvent.keyDown(box, { key: "Escape" });
    expect(within(c).queryByRole("listbox")).toBeNull();
    fireEvent.change(box, {
      target: { value: "@OA @", selectionStart: 5 },
    });
    await within(c).findByRole("listbox");
  });

  it("keeps a dismissed @-token dismissed after a prefix edit shifts its offset (#3984)", async () => {
    withAgents();
    mount(viewerPath(OWNED));
    const { c, box } = await noteBox();
    fireEvent.change(box, { target: { value: "x @OA", selectionStart: 5 } });
    await within(c).findByRole("listbox");

    // Dismiss at offset 2, move caret before "@", insert "x" (shifting "@" to offset 3), then return to end.
    fireEvent.keyDown(box, { key: "Escape" });
    expect(within(c).queryByRole("listbox")).toBeNull();
    fireEvent.select(box, { target: { selectionStart: 1 } });
    fireEvent.change(box, { target: { value: "xx @OA", selectionStart: 2 } });
    fireEvent.select(box, { target: { selectionStart: 6 } });
    expect(within(c).queryByRole("listbox")).toBeNull();
  });

  it("keeps a dismissed @-token dismissed after editing an earlier @-token shifts its offset (#3984)", async () => {
    withAgents();
    mount(viewerPath(OWNED));
    const { c, box } = await noteBox();
    fireEvent.change(box, { target: { value: "@X @OA", selectionStart: 6 } });
    await within(c).findByRole("listbox");

    // Dismiss @OA at offset 3, move caret after X, type Y (@XY @OA), then return to end of @OA.
    fireEvent.keyDown(box, { key: "Escape" });
    expect(within(c).queryByRole("listbox")).toBeNull();
    fireEvent.select(box, { target: { selectionStart: 2 } });
    fireEvent.change(box, { target: { value: "@XY @OA", selectionStart: 3 } });
    fireEvent.select(box, { target: { selectionStart: 7 } });
    expect(within(c).queryByRole("listbox")).toBeNull();
  });

  it("shifts a dismissed @-token when inserting a new @-prefix at offset 0 (#3984)", async () => {
    withAgents();
    mount(viewerPath(OWNED));
    const { c, box } = await noteBox();
    // Ensure React's SelectEventPlugin is not stuck in mouseDown from earlier mouseDown-only tests.
    fireEvent.mouseUp(box);
    box.focus();
    fireEvent.change(box, { target: { value: "@OA", selectionStart: 3 } });
    await within(c).findByRole("listbox");

    // Dismiss @OA at offset 0, move caret to offset 0, and paste "@ " before it ("@ @OA").
    fireEvent.keyDown(box, { key: "Escape" });
    expect(within(c).queryByRole("listbox")).toBeNull();
    fireEvent.select(box, { target: { selectionStart: 0, selectionEnd: 0 } });
    fireEvent.change(box, {
      target: { value: "@ @OA", selectionStart: 2, selectionEnd: 2 },
    });

    // The new "@" at offset 0 is NOT suppressed: placing the caret at offset 1 opens the picker.
    fireEvent.select(box, { target: { selectionStart: 1, selectionEnd: 1 } });
    await within(c).findByRole("listbox");

    // Moving the caret back to the end of the original "@OA" (shifted to offset 2) keeps it dismissed.
    fireEvent.select(box, { target: { selectionStart: 5, selectionEnd: 5 } });
    expect(within(c).queryByRole("listbox")).toBeNull();
  });

  it("drops a dismissed @-token when its '@' is replaced by pasting a new '@' over a selection (#3984)", async () => {
    withAgents();
    mount(viewerPath(OWNED));
    const { c, box } = await noteBox();
    // Ensure React's SelectEventPlugin is not stuck in mouseDown from earlier mouseDown-only tests.
    fireEvent.mouseUp(box);
    box.focus();
    fireEvent.change(box, { target: { value: "@OA", selectionStart: 3 } });
    await within(c).findByRole("listbox");

    // Dismiss @OA at offset 0, select "@O" ([0, 2]), and replace/paste "@ " ("@ A", caret at 2).
    fireEvent.keyDown(box, { key: "Escape" });
    expect(within(c).queryByRole("listbox")).toBeNull();
    fireEvent.select(box, {
      target: { selectionStart: 0, selectionEnd: 2 },
    });
    fireEvent.change(box, {
      target: { value: "@ A", selectionStart: 2, selectionEnd: 2 },
    });

    // The newly pasted "@" at offset 0 is NOT suppressed: placing the caret at offset 1 opens the picker.
    fireEvent.select(box, {
      target: { selectionStart: 1, selectionEnd: 1 },
    });
    await within(c).findByRole("listbox");
  });

  it("does not reopen the picker after picking a mention name that is a prefix of another roster name (#3984)", async () => {
    server.use(
      http.get(`*${R.artifactAgents(OWNED)}`, () =>
        HttpResponse.json([
          { key: "agent:oa", name: "OA", online: true, state: "online" },
          {
            key: "agent:design",
            name: "OA Design",
            online: true,
            state: "online",
          },
        ]),
      ),
    );
    mount(viewerPath(OWNED));
    const { c, box } = await noteBox();
    fireEvent.change(box, { target: { value: "@OA", selectionStart: 3 } });
    const menu = await within(c).findByRole("listbox");
    fireEvent.mouseDown(
      within(menu).getByRole("option", { name: /@OA(?! Design)/ }),
    );
    expect(box).toHaveValue("@OA ");
    expect(within(c).queryByRole("listbox")).toBeNull();

    // Editing the picked mention back to "@O" reopens the picker.
    fireEvent.change(box, { target: { value: "@O", selectionStart: 2 } });
    await within(c).findByRole("listbox");
  });

  it("mentions only whole @names after whitespace, longest first", async () => {
    withAgents();
    const posts = calls("POST");
    const commentPosts = () =>
      posts.filter((p) => p.path === R.comments(OWNED));
    mount(viewerPath(OWNED));
    const { c, box } = await noteBox();
    fireEvent.change(box, {
      target: { value: "@Bob look, mail me@Bo.com and ask @OA Product." },
    });
    // Close the menu the trailing text may open, then send.
    fireEvent.click(within(c).getByRole("button", { name: "Comment" }));
    await waitFor(() => expect(commentPosts().length).toBeGreaterThan(0));
    const sent = commentPosts()[0]?.body as { mentions: { key: string }[] };
    const keys = sent.mentions.map((m) => m.key).sort();
    expect(keys).toEqual(["agent:bob", "agent:product"]);
  });

  it("matches @Bob's and @Bob- as Bob, and the picker does not swallow them", async () => {
    const bob = {
      key: "agent:bob",
      name: "Bob",
      online: true,
    } as ArtifactAgent;
    expect(mentionedKeys("hi @Bob's idea", [bob])).toEqual(["agent:bob"]);
    expect(mentionedKeys("hi @Bob- ok", [bob])).toEqual(["agent:bob"]);
    expect(mentionedKeys("hi @Bobby", [bob])).toEqual([]);
    // A hyphen joined to more name is not Bob (review of #1763).
    expect(mentionedKeys("hi @Bob-Smith here", [bob])).toEqual([]);
    expect(mentionedKeys("hi @Bob.", [bob])).toEqual(["agent:bob"]);
    expect(mentionedKeys("mail me@Bob today", [bob])).toEqual([]);
    expect(mentionQuery("hi @Bob-")).toBe("Bob");
    expect(mentionQuery("hi @Bob's")).toBeNull();
    expect(mentionQuery("hi @OA Pro")).toBe("OA Pro");
  });

  it("refuses more mentions than a comment may carry, in plain words", async () => {
    const many = Array.from({ length: 11 }, (_, i) => ({
      key: `agent:n${i}`,
      name: `Ag${String.fromCharCode(65 + i)}`,
      online: true,
    }));
    server.use(
      http.get(`*${R.artifactAgents(OWNED)}`, () => HttpResponse.json(many)),
    );
    const posts = calls("POST");
    mount(viewerPath(OWNED));
    const c = await col();
    const box = await within(c).findByRole("textbox", {
      name: "Comment on the whole page",
    });
    fireEvent.focus(box);
    await waitFor(() => {
      fireEvent.change(box, { target: { value: "@" } });
      expect(within(c).queryByRole("listbox")).not.toBeNull();
    });
    fireEvent.change(box, {
      target: { value: `${many.map((a) => `@${a.name}`).join(" ")} go` },
    });
    fireEvent.click(within(c).getByRole("button", { name: "Comment" }));
    expect(await within(c).findByRole("alert")).toHaveTextContent(
      "Mention at most 10 agents or people in one comment.",
    );
    expect(posts.filter((p) => p.path === R.comments(OWNED))).toHaveLength(0);
  });

  it("lists who will be notified and unticking removes a mention", async () => {
    withAgents();
    const posts = calls("POST");
    const commentPosts = () =>
      posts.filter((p) => p.path === R.comments(OWNED));
    mount(viewerPath(OWNED));
    const c = await col();
    const box = await within(c).findByRole("textbox", {
      name: "Comment on the whole page",
    });
    fireEvent.focus(box);
    await waitFor(() => {
      fireEvent.change(box, { target: { value: "@", selectionStart: 1 } });
      expect(within(c).getByRole("listbox")).toBeTruthy();
    });
    expect(within(c).queryByText(/Assign to/)).toBeNull();
    fireEvent.change(box, {
      target: { value: "@OA Design and @OA Product go", selectionStart: 29 },
    });
    const trigger = c.querySelector("[data-notify-trigger]") as HTMLElement;
    fireEvent.pointerDown(trigger, { button: 0, pointerType: "mouse" });
    const menu = await screen.findByRole("menu");
    expect(
      within(menu)
        .getByRole("menuitemcheckbox", { name: /OA Design/ })
        .getAttribute("aria-checked"),
    ).toBe("true");
    expect(
      within(menu)
        .getByRole("menuitemcheckbox", { name: /OA Product/ })
        .getAttribute("aria-checked"),
    ).toBe("true");
    fireEvent.click(
      within(menu).getByRole("menuitemcheckbox", { name: /OA Product/ }),
    );
    fireEvent.keyDown(document.body, { key: "Escape" });
    fireEvent.click(within(c).getByRole("button", { name: "Comment" }));
    await waitFor(() => expect(commentPosts().length).toBeGreaterThan(0));
    const sent = commentPosts()[0]?.body as Record<string, unknown>;
    expect(sent.mentions).toEqual([{ key: "agent:design" }]);
    expect(sent).not.toHaveProperty("assign");
  });

  it("removes only the mentions mentionedKeys would count", () => {
    const bob = { key: "agent:bob", name: "Bob", online: true };
    const smith = { key: "agent:bs", name: "Bob Smith", online: true };
    const both = [bob, smith];
    expect(removeMention("hi @Bob and @Bob.", "Bob", both)).toBe("hi and.");
    expect(removeMention("hi @Bob.", "Bob", both)).toBe("hi.");
    expect(removeMention("@Bob @Bob x", "Bob", both)).toBe("x");
    expect(removeMention("a @Bob @Bob b", "Bob", both)).toBe("a b");
    const cpp = { key: "agent:cpp", name: "C++ Bot", online: true };
    expect(removeMention("go @C++ Bot now", "C++ Bot", [cpp])).toBe("go now");
    expect(removeMention("go @C++ Bot's way", "C++ Bot", [cpp])).toBe("go way");
    expect(removeMention("hi @Bob-x ok", "Bob", both)).toBe("hi @Bob-x ok");
    expect(removeMention("hi @Bob-Smith", "Bob", both)).toBe("hi @Bob-Smith");
    expect(removeMention("hi @Bob's idea", "Bob", both)).toBe("hi idea");
    expect(removeMention("hi @Bob Smith go", "Bob", both)).toBe(
      "hi @Bob Smith go",
    );
    expect(removeMention("hi @Bob Smith go", "Bob Smith", both)).toBe("hi go");
  });

  it("marks live agents with a green dot and no 'online' text; one with no state shows no dot or text (#3143)", async () => {
    withAgents();
    mount(viewerPath(OWNED));
    const c = await col();
    const box = await within(c).findByRole("textbox", {
      name: "Comment on the whole page",
    });
    fireEvent.focus(box);
    fireEvent.change(box, { target: { value: "@OA", selectionStart: 3 } });
    const menu = await within(c).findByRole("listbox", {
      name: "Agents on this page",
    });
    const prod = within(menu).getByRole("option", { name: /OA Product/ });
    expect(prod.querySelector("[data-presence]")?.className).toMatch(
      /bg-\[var\(--oa-success-fg/,
    );
    expect(prod.textContent).not.toMatch(/\bonline\b/i);
    const design = within(menu).getByRole("option", { name: /OA Design/ });
    expect(design.textContent).toContain("@OA Design");
    expect(design.querySelector("[data-presence]")).toBeNull();
  });

  it("does not resend the answer already picked", async () => {
    askCardsV2Off();
    serveThreads(() => [
      askThread(
        {},
        {
          answer: {
            optionId: "a",
            by: { kind: "user", id: "me", name: "Me", me: true },
            at: "2026-11-05T11:00:00Z",
            typed: true,
            yes: true,
          },
        },
      ),
    ]);
    mount(viewerPath(OWNED));
    const c = await col();
    expect(
      await within(c).findByRole("button", { name: /List only/ }),
    ).toBeDisabled();
    expect(
      within(c).getByRole("button", { name: /Side by side/ }),
    ).toBeDisabled();
    fireEvent.click(within(c).getByRole("button", { name: "Change" }));
    expect(
      within(c).getByRole("button", { name: /Side by side/ }),
    ).toBeEnabled();
    expect(within(c).getByRole("button", { name: /List only/ })).toBeDisabled();
  });
});

describe("round 2", () => {
  it("keeps the menu while a longer name still fits ('@OA ' with OA and OA Design)", async () => {
    server.use(
      http.get(`*${R.artifactAgents(OWNED)}`, () =>
        HttpResponse.json([
          { key: "agent:oa", name: "OA", online: true },
          { key: "agent:oad", name: "OA Design", online: true },
        ]),
      ),
    );
    mount(viewerPath(OWNED));
    const { c, box } = await noteBox();
    fireEvent.change(box, { target: { value: "@OA " } });
    const menu = await within(c).findByRole("listbox");
    expect(
      within(menu).getByRole("option", { name: /OA Design/ }),
    ).toBeInTheDocument();
    fireEvent.change(box, { target: { value: "@OA go" } });
    expect(within(c).queryByRole("listbox")).toBeNull();
  });

  it("does not pick on Shift+Enter or during IME composition", async () => {
    withAgents();
    mount(viewerPath(OWNED));
    const { c, box } = await noteBox();
    fireEvent.change(box, { target: { value: "@OA" } });
    await within(c).findByRole("listbox");
    fireEvent.keyDown(box, { key: "Enter", shiftKey: true });
    fireEvent.keyDown(box, { key: "Enter", isComposing: true });
    expect(box).toHaveValue("@OA");
    expect(within(c).getByRole("listbox")).toBeInTheDocument();
  });

  it("Next ask lands on an ask whose text is gone (an orphan)", async () => {
    const textAnchor = {
      kind: "text",
      version: 1,
      exact: "old words",
      prefix: "",
      suffix: "",
    };
    const t1 = askThread({ id: "t1" });
    const t2 = askThread({ id: "t2", anchor: textAnchor });
    (t1.comments[0] as { id: string }).id = "c1";
    (t2.comments[0] as { id: string }).id = "c2";
    serveThreads(() => [t1, t2]);
    mount(viewerPath(OWNED));
    const c = await col();
    await within(c).findAllByText("Which layout?");
    await hello();
    await act(async () =>
      opts
        .at(-1)
        ?.onCommentPositions([{ id: "t2", state: "orphan", top: null }]),
    );
    await within(c).findByText("On earlier text");
    const first = c.querySelector('[data-thread="t1"]') as HTMLElement;
    fireEvent.click(within(first).getByRole("button", { name: /Next ask/ }));
    await waitFor(() =>
      expect(c.querySelector('[data-thread="t2"]')).toHaveAttribute(
        "data-active",
      ),
    );
  });
});

describe("agent list loads on composer focus", () => {
  const agentCalls = () => {
    const n = { count: 0 };
    server.use(
      http.get(`*${R.artifactAgents(OWNED)}`, () => {
        n.count++;
        return HttpResponse.json(AGENTS);
      }),
    );
    return n;
  };
  const wholePage = async (c: HTMLElement) =>
    within(c).findByRole("textbox", { name: "Comment on the whole page" });

  it("makes no /agents call when the column opens", async () => {
    const n = agentCalls();
    mount(viewerPath(OWNED));
    const c = await col();
    await wholePage(c);
    await settle(50);
    expect(n.count).toBe(0);
  });

  it("calls once on focus for an owner", async () => {
    const n = agentCalls();
    mount(viewerPath(OWNED));
    const c = await col();
    const box = await wholePage(c);
    fireEvent.focus(box);
    await waitFor(() => expect(n.count).toBe(1));
    fireEvent.blur(box);
    fireEvent.focus(box);
    expect(n.count).toBe(1);
  });

  it("hints at @ in the placeholder for those who can mention", async () => {
    serveThreads(() => [askThread({}, {})]);
    mount(viewerPath(OWNED));
    const c = await col();
    expect(await wholePage(c)).toHaveAttribute(
      "placeholder",
      "Add a comment. Type @ to mention an agent or a person.",
    );
    fireEvent.click(await within(c).findByRole("button", { name: "Reply" }));
    expect(
      await within(c).findByRole("textbox", { name: "Reply" }),
    ).toHaveAttribute(
      "placeholder",
      "Reply. Type @ to mention an agent or a person.",
    );
  });

  it("hints at @ in the placeholder for a member commenter (#3376)", async () => {
    server.use(
      http.get(`*${R.artifact(OWNED)}`, () =>
        HttpResponse.json({
          ...fixtures.artifacts.find((a) => a.id === OWNED),
          access: "viewer",
          can: {
            edit: false,
            share: false,
            setVisibility: false,
            delete: false,
            transfer: false,
            move: false,
            dataWrite: true,
            comment: true,
          },
        }),
      ),
    );
    mount(viewerPath(OWNED));
    const c = await col();
    expect(await wholePage(c)).toHaveAttribute(
      "placeholder",
      "Add a comment. Type @ to mention an agent or a person.",
    );
  });

  it("loads agents on focus for a member commenter (#3376)", async () => {
    const n = agentCalls();
    server.use(
      http.get(`*${R.artifact(OWNED)}`, () =>
        HttpResponse.json({
          ...fixtures.artifacts.find((a) => a.id === OWNED),
          access: "viewer",
          can: {
            edit: false,
            share: false,
            setVisibility: false,
            delete: false,
            transfer: false,
            move: false,
            dataWrite: true,
            comment: true,
          },
        }),
      ),
    );
    mount(viewerPath(OWNED));
    const c = await col();
    const box = await wholePage(c);
    fireEvent.focus(box);
    await waitFor(() => expect(n.count).toBe(1));
  });

  it("retries a 5xx on the next focus but never a 404", async () => {
    let hits = 0;
    let status = 500;
    server.use(
      http.get(`*${R.artifactAgents(OWNED)}`, () => {
        hits++;
        return status === 200
          ? HttpResponse.json(AGENTS)
          : HttpResponse.json(
              { error: { code: "internal", message: "boom" } },
              { status },
            );
      }),
    );
    mount(viewerPath(OWNED));
    const c = await col();
    const box = await wholePage(c);
    fireEvent.focus(box);
    await waitFor(() => expect(hits).toBe(1));
    status = 200;
    fireEvent.blur(box);
    fireEvent.focus(box);
    await waitFor(() => expect(hits).toBe(2));
  });

  it("retries a 5xx on another composer's first focus", async () => {
    let hits = 0;
    server.use(
      http.get(`*${R.artifactAgents(OWNED)}`, () => {
        hits++;
        return HttpResponse.json(
          { error: { code: "internal", message: "boom" } },
          { status: 500 },
        );
      }),
    );
    serveThreads(() => [askThread({}, {})]);
    mount(viewerPath(OWNED));
    const c = await col();
    const box = await wholePage(c);
    fireEvent.focus(box);
    await waitFor(() => expect(hits).toBe(1));
    fireEvent.click(await within(c).findByRole("button", { name: "Reply" }));
    const reply = await within(c).findByRole("textbox", { name: "Reply" });
    fireEvent.focus(reply);
    await waitFor(() => expect(hits).toBe(2));
  });

  it("does not refetch after a 404", async () => {
    let hits = 0;
    server.use(
      http.get(`*${R.artifactAgents(OWNED)}`, () => {
        hits++;
        return HttpResponse.json(
          { error: { code: "not_found", message: "no" } },
          { status: 404 },
        );
      }),
    );
    mount(viewerPath(OWNED));
    const c = await col();
    const box = await wholePage(c);
    fireEvent.focus(box);
    await waitFor(() => expect(hits).toBe(1));
    fireEvent.blur(box);
    fireEvent.focus(box);
    await settle(50);
    expect(hits).toBe(1);
  });

  it("refreshes the roster on @ reopen in the same composer without offering stale rows, retaining explicit Away roles and #3382 metadata (#3479)", async () => {
    const started = new Date(2026, 10, 28, 8, 10, 0).toISOString();
    const twoHoursAgo = new Date(Date.now() - 2 * 3600_000).toISOString();
    const initialRoster: ArtifactAgent[] = [
      {
        key: "role:r1:cedar",
        name: "Cedar Exit",
        online: true,
        state: "online",
        product: "Codex",
        machine: "MacBook",
        folder: "open-artifacts",
        startedAt: started,
      },
      {
        key: "role:r2:manager",
        name: "Manager",
        online: true,
        state: "online",
        product: "Claude Code",
        machine: "workstation",
        folder: "open-artifacts",
        startedAt: started,
      },
    ];
    const afterExitRoster: ArtifactAgent[] = [
      {
        key: "role:r2:manager",
        name: "Manager",
        online: false,
        state: "away",
        product: "Claude Code",
        machine: "workstation",
        folder: "open-artifacts",
        lastActiveAt: twoHoursAgo,
        startedAt: started,
      },
    ];

    let hits = 0;
    server.use(
      http.get(`*${R.artifactAgents(OWNED)}`, () => {
        hits++;
        return HttpResponse.json(initialRoster);
      }),
    );

    mount(viewerPath(OWNED));
    const c = await col();
    const box = await wholePage(c);
    fireEvent.focus(box);
    fireEvent.change(box, { target: { value: "@", selectionStart: 1 } });

    const firstMenu = await within(c).findByRole("listbox", {
      name: "Agents on this page",
    });
    const cedar = within(firstMenu).getByRole("option", {
      name: /Cedar Exit/,
    });
    expect(cedar).toHaveTextContent(/Codex/);
    expect(cedar).toHaveTextContent(/MacBook/);
    expect(
      within(firstMenu).getByRole("option", { name: /Manager/ }),
    ).toBeInTheDocument();
    const hitsAfterFirstOpen = hits;

    // Close the picker via Escape, exit Cedar Exit (auto_name=1) and move
    // Manager (explicit auto_name=0 role) to Away, then reopen @ in the same composer.
    fireEvent.keyDown(box, { key: "Escape" });
    expect(within(c).queryByRole("listbox")).toBeNull();

    let releaseRefetch = () => {};
    const pendingRefetch = new Promise<void>((resolve) => {
      releaseRefetch = resolve;
    });
    server.use(
      http.get(`*${R.artifactAgents(OWNED)}`, async () => {
        hits++;
        await pendingRefetch;
        return HttpResponse.json(afterExitRoster);
      }),
    );

    // Clear and reopen @ within staleTime (30s) in the same composer.
    fireEvent.change(box, { target: { value: "", selectionStart: 0 } });
    fireEvent.change(box, { target: { value: "@", selectionStart: 1 } });

    // Reopening must request a fresh roster immediately and must NOT offer the
    // stale cached Cedar Exit row while the fresh roster is still in flight.
    await waitFor(() => expect(hits).toBeGreaterThan(hitsAfterFirstOpen));
    expect(within(c).queryByRole("option", { name: /Cedar Exit/ })).toBeNull();
    expect(within(c).queryByRole("listbox")).toBeNull();

    // Once the fresh roster lands, Cedar Exit is gone and Manager stays as Away
    // with its #3382 metadata intact.
    releaseRefetch();
    const reopenedMenu = await within(c).findByRole("listbox", {
      name: "Agents on this page",
    });
    expect(
      within(reopenedMenu).queryByRole("option", { name: /Cedar Exit/ }),
    ).toBeNull();
    const awayMgr = within(reopenedMenu).getByRole("option", {
      name: /Manager.*away 2h/,
    });
    expect(awayMgr).toHaveTextContent(/Claude Code/);
    expect(awayMgr).toHaveTextContent(/workstation/);
    expect(awayMgr.querySelector("[data-app-mark]")).toBeInTheDocument();
    expect(
      awayMgr.querySelector("[data-presence]")?.getAttribute("data-presence"),
    ).toBe("off");
  });

  it("keeps cached people selectable immediately on bare @ reopen while /agents refetches, hiding stale agents until settle (#3479, #3432)", async () => {
    const started = new Date(2026, 10, 28, 8, 10, 0).toISOString();
    const twoHoursAgo = new Date(Date.now() - 2 * 3600_000).toISOString();
    const initialRoster: ArtifactAgent[] = [
      {
        key: "role:r1:cedar",
        name: "Cedar Exit",
        online: true,
        state: "online",
        product: "Codex",
        machine: "MacBook",
        folder: "open-artifacts",
        startedAt: started,
      },
      {
        key: "role:r2:manager",
        name: "Manager",
        online: true,
        state: "online",
        product: "Claude Code",
        machine: "workstation",
        folder: "open-artifacts",
        startedAt: started,
      },
    ];
    const afterExitRoster: ArtifactAgent[] = [
      {
        key: "role:r2:manager",
        name: "Manager",
        online: false,
        state: "away",
        product: "Claude Code",
        machine: "workstation",
        folder: "open-artifacts",
        lastActiveAt: twoHoursAgo,
        startedAt: started,
      },
    ];
    const dana = {
      kind: "user",
      id: "usr_dana",
      name: "Dana Whitfield",
      me: false,
    };

    let agentHits = 0;
    server.use(
      http.get(`*${R.artifactAgents(OWNED)}`, () => {
        agentHits++;
        return HttpResponse.json(initialRoster);
      }),
      http.post(`*${R.artifactMentionCandidates(OWNED)}`, () =>
        HttpResponse.json({ items: [dana] }),
      ),
    );

    mount(viewerPath(OWNED));
    const c = await col();
    const box = await wholePage(c);
    fireEvent.focus(box);
    fireEvent.change(box, { target: { value: "@", selectionStart: 1 } });

    // Initial open populates both agents and the cached bare-@ people list.
    const firstMenu = await within(c).findByRole("listbox", {
      name: "Agents and people",
    });
    expect(
      await within(firstMenu).findByRole("option", { name: /Dana Whitfield/ }),
    ).toBeInTheDocument();
    expect(
      within(firstMenu).getByRole("option", { name: /Cedar Exit/ }),
    ).toBeInTheDocument();
    const hitsAfterFirst = agentHits;

    // Close picker, defer the next /agents response (Cedar gone, Manager Away).
    fireEvent.keyDown(box, { key: "Escape" });
    expect(within(c).queryByRole("listbox")).toBeNull();

    let releaseRefetch = () => {};
    const pendingRefetch = new Promise<void>((resolve) => {
      releaseRefetch = resolve;
    });
    server.use(
      http.get(`*${R.artifactAgents(OWNED)}`, async () => {
        agentHits++;
        await pendingRefetch;
        return HttpResponse.json(afterExitRoster);
      }),
    );

    // Reopen bare @ while /agents is still pending: cached person must be
    // visible & selectable immediately, while stale Cedar Exit is suppressed.
    fireEvent.change(box, { target: { value: "", selectionStart: 0 } });
    fireEvent.change(box, { target: { value: "@", selectionStart: 1 } });

    await waitFor(() => expect(agentHits).toBeGreaterThan(hitsAfterFirst));
    const pendingMenu = within(c).getByRole("listbox", {
      name: "Agents and people",
    });
    const danaOpt = within(pendingMenu).getByRole("option", {
      name: /Dana Whitfield/,
    });
    expect(danaOpt).toHaveAttribute("aria-selected", "true");
    expect(
      within(pendingMenu).queryByRole("option", { name: /Cedar Exit/ }),
    ).toBeNull();
    expect(
      within(pendingMenu).queryByRole("option", { name: /Manager/ }),
    ).toBeNull();

    // Verify Dana is actually selectable immediately while /agents is still deferred.
    fireEvent.keyDown(box, { key: "Enter" });
    expect(box).toHaveValue("@Dana Whitfield ");
    expect(within(c).queryByRole("listbox")).toBeNull();

    // Open bare @ again (still before releaseRefetch? Re-defer a fresh promise
    // so we also verify Manager appears Away as soon as /agents settles).
    let releaseSecond = () => {};
    const pendingSecond = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    server.use(
      http.get(`*${R.artifactAgents(OWNED)}`, async () => {
        agentHits++;
        await pendingSecond;
        return HttpResponse.json(afterExitRoster);
      }),
    );
    releaseRefetch();
    fireEvent.change(box, { target: { value: "@", selectionStart: 1 } });

    const secondPending = await within(c).findByRole("listbox", {
      name: "Agents and people",
    });
    expect(
      within(secondPending).getByRole("option", { name: /Dana Whitfield/ }),
    ).toBeInTheDocument();
    expect(
      within(secondPending).queryByRole("option", { name: /Cedar Exit/ }),
    ).toBeNull();

    // Once /agents settles, Manager appears Away alongside Dana and Cedar stays gone.
    releaseSecond();
    const settledMenu = await within(c).findByRole("listbox", {
      name: "Agents and people",
    });
    expect(
      await within(settledMenu).findByRole("option", {
        name: /Manager.*away 2h/,
      }),
    ).toBeInTheDocument();
    expect(
      within(settledMenu).getByRole("option", { name: /Dana Whitfield/ }),
    ).toBeInTheDocument();
    expect(
      within(settledMenu).queryByRole("option", { name: /Cedar Exit/ }),
    ).toBeNull();
  });

  it("shows Loading… instead of 'No one called' while initial /agents fetch is in flight, then shows Product once resolved (#3855)", async () => {
    const product: ArtifactAgent = {
      key: "role:r1:product",
      name: "Product",
      online: true,
      state: "online",
      product: "Claude Code",
      machine: "MacBook",
    };

    let releaseAgents = () => {};
    const pendingAgents = new Promise<void>((resolve) => {
      releaseAgents = resolve;
    });
    let candidatesHits = 0;
    let agentsHits = 0;
    server.use(
      http.get(`*${R.artifactAgents(OWNED)}`, async () => {
        agentsHits++;
        await pendingAgents;
        return HttpResponse.json([product]);
      }),
      http.post(`*${R.artifactMentionCandidates(OWNED)}`, () => {
        candidatesHits++;
        return HttpResponse.json({ items: [] });
      }),
    );

    mount(viewerPath(OWNED));
    const c = await col();
    const box = await wholePage(c);
    fireEvent.focus(box);
    fireEvent.change(box, { target: { value: "@Prod", selectionStart: 5 } });

    // Wait for both requests to be in flight / candidates to settle.
    await waitFor(() => expect(agentsHits).toBeGreaterThan(0));
    await waitFor(() => expect(candidatesHits).toBeGreaterThan(0));

    // Even after people candidates settled with [], the picker must show
    // Loading… and NEVER "No one called" while /agents is still pending.
    const loadingMenu = c.querySelector("[data-oa-picker-loading]");
    expect(loadingMenu).toBeInTheDocument();
    expect(loadingMenu).toHaveAttribute("aria-busy", "true");
    expect(loadingMenu).toHaveTextContent("Loading…");
    expect(within(c).queryByText(/No one called/)).toBeNull();

    // Once /agents resolves, Product appears and Loading… disappears.
    releaseAgents();
    const resolvedMenu = await within(c).findByRole("listbox", {
      name: "Agents on this page",
    });
    expect(
      await within(resolvedMenu).findByRole("option", { name: /Product/ }),
    ).toBeInTheDocument();
    expect(resolvedMenu).not.toHaveAttribute("aria-busy");
    expect(within(resolvedMenu).queryByText("Loading…")).toBeNull();
    expect(within(c).queryByText(/No one called/)).toBeNull();
  });

  it("shows Loading… on @ reopen while waitingForFreshAgents and only shows 'No one called' after resolution when unmatched (#3855)", async () => {
    const product: ArtifactAgent = {
      key: "role:r1:product",
      name: "Product",
      online: true,
      state: "online",
    };

    let agentsHits = 0;
    server.use(
      http.get(`*${R.artifactAgents(OWNED)}`, () => {
        agentsHits++;
        return HttpResponse.json([product]);
      }),
      http.post(`*${R.artifactMentionCandidates(OWNED)}`, () =>
        HttpResponse.json({ items: [] }),
      ),
    );

    mount(viewerPath(OWNED));
    const c = await col();
    const box = await wholePage(c);
    fireEvent.focus(box);
    fireEvent.change(box, { target: { value: "@Prod", selectionStart: 5 } });
    expect(
      await within(c).findByRole("option", { name: /Product/ }),
    ).toBeInTheDocument();
    const hitsAfterFirst = agentsHits;

    // Close picker and defer the fresh /agents fetch on reopen.
    fireEvent.keyDown(box, { key: "Escape" });
    expect(within(c).queryByRole("listbox")).toBeNull();

    let releaseRefresh = () => {};
    const pendingRefresh = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });
    let candidatesHits = 0;
    server.use(
      http.get(`*${R.artifactAgents(OWNED)}`, async () => {
        agentsHits++;
        await pendingRefresh;
        return HttpResponse.json([product]);
      }),
      http.post(`*${R.artifactMentionCandidates(OWNED)}`, () => {
        candidatesHits++;
        return HttpResponse.json({ items: [] });
      }),
    );

    // Reopen with "@Nope": while fresh /agents is in flight, must show Loading…,
    // NEVER "No one called".
    fireEvent.change(box, { target: { value: "", selectionStart: 0 } });
    fireEvent.change(box, { target: { value: "@Nope", selectionStart: 5 } });

    await waitFor(() => expect(agentsHits).toBeGreaterThan(hitsAfterFirst));
    await waitFor(() => expect(candidatesHits).toBeGreaterThan(0));

    const loadingMenu = c.querySelector("[data-oa-picker-loading]");
    expect(loadingMenu).toBeInTheDocument();
    expect(loadingMenu).toHaveAttribute("aria-busy", "true");
    expect(loadingMenu).toHaveTextContent("Loading…");
    expect(within(c).queryByText(/No one called/)).toBeNull();

    // Only after the fresh /agents list resolves does "No one called" appear.
    releaseRefresh();
    expect(
      await within(c).findByText('No one called "Nope" here'),
    ).toBeInTheDocument();
    expect(within(c).queryByText("Loading…")).toBeNull();
  });

  it("MentionMenu renders Loading… when loading is true and 'No one called' when false (#3855)", () => {
    const { container, rerender } = render(
      <MentionMenu
        id="m-3855"
        matches={[]}
        active={0}
        query="Prod"
        loading
        onPick={() => {}}
      />,
    );
    const loadingEl = container.querySelector("[data-oa-picker-loading]");
    expect(loadingEl).toBeInTheDocument();
    expect(loadingEl).toHaveAttribute("aria-busy", "true");
    expect(loadingEl).toHaveTextContent("Loading…");
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(screen.queryByText(/No one called/)).toBeNull();

    rerender(
      <MentionMenu
        id="m-3855"
        matches={[]}
        active={0}
        query="Prod"
        loading={false}
        onPick={() => {}}
      />,
    );
    const lb = screen.getByRole("listbox");
    expect(lb).not.toHaveAttribute("aria-busy");
    expect(screen.getByText('No one called "Prod" here')).toBeInTheDocument();
    expect(screen.queryByText("Loading…")).toBeNull();
  });
});

describe("round 3 copy", () => {
  it("does not show the editors-only wake hint to a member commenter (#3376)", async () => {
    server.use(
      http.get(`*${R.artifact(OWNED)}`, () =>
        HttpResponse.json({
          ...fixtures.artifacts.find((a) => a.id === OWNED),
          access: "viewer",
          can: {
            edit: false,
            share: false,
            setVisibility: false,
            delete: false,
            transfer: false,
            move: false,
            dataWrite: true,
            comment: true,
          },
        }),
      ),
    );
    mount(viewerPath(OWNED));
    const c = await col();
    const box = await within(c).findByRole("textbox", {
      name: "Comment on the whole page",
    });
    fireEvent.focus(box);
    fireEvent.change(box, { target: { value: "hi @Codex" } });
    expect(within(c).queryByText(/can wake agents/)).toBeNull();
  });
});

describe("actor (#1789)", () => {
  it("never says you for the owner's agent, and tags agents", () => {
    expect(actor({ kind: "agent", name: "Cursor", me: true }, "You")).toBe(
      "Cursor (agent)",
    );
    expect(actor({ kind: "user", name: "Leo", me: true }, "You")).toBe("You");
    expect(actor({ kind: "user", name: "Ada", me: false }, "You")).toBe("Ada");
  });
});

describe("removeMention", () => {
  it("keeps the line break before a removed mention", () => {
    expect(removeMention("hi\n@Bob there", "Bob")).toBe("hi\n there");
  });
  it("removes every mention of the name", () => {
    expect(removeMention("@Bob hi @bob, ok", "Bob")).toBe("hi, ok");
  });
});

describe("asks for you in the toolbar and header (#1614)", () => {
  const mk = (id: string, answered = false) => {
    const t = askThread(
      { id },
      answered
        ? {
            answer: {
              optionId: "a",
              by: { kind: "user", id: "me", name: "Me", me: true },
              at: "2026-11-05T11:00:00Z",
              typed: true,
              yes: true,
            },
          }
        : {},
    );
    (t.comments[0] as { id: string }).id = `c-${id}`;
    return t;
  };
  const toolbar = () => screen.findByRole("button", { name: /asks? for you$/ });
  const active = () =>
    document
      .querySelector("[data-thread][data-active]")
      ?.getAttribute("data-thread");

  it("counts and pluralises", async () => {
    serveThreads(() => [mk("a")]);
    mount(viewerPath(OWNED));
    expect(await toolbar()).toHaveTextContent("1 ask for you");
  });

  it("is hidden when the page has no asks", async () => {
    serveThreads(() => [
      { ...mk("a"), comments: [{ ...mk("a").comments[0], ask: undefined }] },
    ]);
    mount(viewerPath(OWNED));
    await screen.findByRole("button", { name: /^Comments/ });
    await wait(50);
    expect(screen.queryByText(/for you/)).not.toBeInTheDocument();
  });

  it("says nothing once all are answered (#2622: no 'No asks for you')", async () => {
    serveThreads(() => [mk("a", true), mk("b", true)]);
    mount(viewerPath(OWNED));
    await screen.findByRole("button", { name: /^Comments/ });
    expect(screen.queryByText("No asks for you")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /asks? for you$/ }),
    ).not.toBeInTheDocument();
  });

  it("opens the comments at the thread a comment email links to (#1467)", async () => {
    const resolved = { ...mk("r"), status: "resolved" as const };
    serveThreads(() => [mk("a"), mk("b"), resolved]);
    const router = mount(`${viewerPath(OWNED)}?thread=b`);
    expect(router.state.location.searchStr).toContain("thread=b");
    await screen.findByRole("complementary", { name: "Comments" });
    await waitFor(() => expect(active()).toBe("b"));
    await waitFor(() =>
      expect(router.state.location.searchStr).not.toContain("thread="),
    );
    cleanup();
    serveThreads(() => [mk("a"), resolved]);
    mount(`${viewerPath(OWNED)}?thread=r`);
    await screen.findByRole("complementary", { name: "Comments" });
    await waitFor(() => expect(active()).toBe("r"));
  });

  it("a thread link opens the side panel on Comments in one navigation", async () => {
    serveThreads(() => [mk("a"), mk("b")]);
    const router = mount(
      `${viewerPath(OWNED)}?panel=open&tab=versions&thread=b`,
    );
    await waitFor(() => expect(active()).toBe("b"));
    await waitFor(() => {
      const q = router.state.location.searchStr;
      expect(q).not.toContain("thread=");
      expect(q).toContain("panel=open");
      expect(q).toContain("tab=comments");
    });
  });

  it("keeps a thread link while the list fails, and opens it once it loads", async () => {
    server.use(
      http.get(`*${R.comments(OWNED)}`, () =>
        HttpResponse.json(
          { error: { code: "internal", message: "x" } },
          { status: 500 },
        ),
      ),
    );
    const router = mount(`${viewerPath(OWNED)}?thread=b`);
    await toolbar().catch(() => undefined);
    await settle(300);
    expect(router.state.location.searchStr).toContain("thread=b");
    serveThreads(() => [mk("a"), mk("b")]);
    await act(() => lastClient.invalidateQueries());
    await waitFor(() => expect(active()).toBe("b"));
    await waitFor(() =>
      expect(router.state.location.searchStr).not.toContain("thread="),
    );
  });

  it("drops a thread link to a thread that is gone", async () => {
    serveThreads(() => [mk("a")]);
    const router = mount(`${viewerPath(OWNED)}?thread=gone`);
    await toolbar();
    await waitFor(() =>
      expect(router.state.location.searchStr).not.toContain("thread="),
    );
    expect(
      screen.queryByRole("complementary", { name: "Comments" }),
    ).not.toBeInTheDocument();
  });

  it("steps through two asks and wraps, opening the closed column", async () => {
    serveThreads(() => [mk("a"), mk("b")]);
    mount(viewerPath(OWNED));
    const b = await toolbar();
    expect(b).toHaveTextContent("2 asks for you");
    expect(
      screen.queryByRole("complementary", { name: "Comments" }),
    ).not.toBeInTheDocument();
    fireEvent.click(b);
    await screen.findByRole("complementary", { name: "Comments" });
    const first = await waitFor(() => {
      const id = active();
      expect(id).toBeTruthy();
      return id;
    });
    // #4066 Option A Dynamic Handoff: toolbar pill moves into the opened column header.
    const colPill = await screen.findByRole("button", {
      name: "2 asks for you",
    });
    fireEvent.click(colPill);
    await waitFor(() => expect(active()).not.toBe(first));
    fireEvent.click(colPill);
    await waitFor(() => expect(active()).toBe(first));
  });

  it("hands off 'N asks for you' from toolbar to open wide column without duplicating (#4066)", async () => {
    serveThreads(() => [mk("a"), mk("b")]);
    mount(viewerPath(OWNED));
    const c = await col();
    const h = await within(c).findByRole("button", { name: "2 asks for you" });
    // Option A Dynamic Handoff (#4066): hide toolbar pill while the Comments column is open.
    const bar = document.querySelector(".oa-vt") as HTMLElement;
    expect(
      within(bar).queryByRole("button", { name: "2 asks for you" }),
    ).toBeNull();
    expect(
      screen.getAllByRole("button", { name: "2 asks for you" }),
    ).toHaveLength(1);
    // In-panel chip still steps through asks.
    fireEvent.click(h);
    await waitFor(() => expect(active()).toBeTruthy());
    const first = active();
    fireEvent.click(h);
    await waitFor(() => expect(active()).not.toBe(first));
  });

  it("hands off 'N asks for you' from toolbar when the desktop side panel is open on Comments (#4066)", async () => {
    serveThreads(() => [mk("a"), mk("b")]);
    mount(`${viewerPath(OWNED)}?panel=open&tab=comments`);
    const p = await screen.findByRole("complementary", { name: "Side panel" });
    const h = await within(p).findByRole("button", { name: "2 asks for you" });
    const bar = document.querySelector(".oa-vt") as HTMLElement;
    expect(
      within(bar).queryByRole("button", { name: "2 asks for you" }),
    ).toBeNull();
    expect(
      screen.getAllByRole("button", { name: "2 asks for you" }),
    ).toHaveLength(1);
    fireEvent.click(h);
    await waitFor(() => expect(active()).toBeTruthy());
  });
});

describe("asks for you with a single ask (#1614)", () => {
  it("clicking again still selects the ask when it is already active", async () => {
    serveThreads(() => [askThread()]);
    mount(viewerPath(OWNED));
    const b = await screen.findByRole("button", { name: /1 ask for you$/ });
    fireEvent.click(b);
    await waitFor(() =>
      expect(document.querySelector("[data-thread][data-active]")).toBeTruthy(),
    );
    focus.mockClear();
    // #4066: opening the comments surface hands the pill from the top bar into
    // the comments header, so re-query the live pill before the second click.
    fireEvent.click(
      await screen.findByRole("button", { name: /1 ask for you$/ }),
    );
    await waitFor(() => expect(focus).toHaveBeenCalledWith("t-ask"));
  });
});

describe("asks for you: reveal, surfaces, gone (#1614)", () => {
  const btn = () => screen.findByRole("button", { name: /1 ask for you$/ });

  it("an already-active ask in an open column scrolls and takes focus on click", async () => {
    const scroll = vi.fn();
    serveThreads(() => [askThread()]);
    mount(viewerPath(OWNED));
    const c = await col();
    // The column scrolls itself, never the document.
    c.style.overflowY = "auto";
    c.scrollTo = scroll;
    const b = (
      await screen.findAllByRole("button", { name: /1 ask for you$/ })
    )[0] as HTMLElement;
    fireEvent.click(b);
    const row = c.querySelector('[data-thread="t-ask"]') as HTMLElement;
    await waitFor(() => expect(row).toHaveAttribute("data-active"));
    await waitFor(() => expect(document.activeElement).toBe(row));
    (document.activeElement as HTMLElement).blur();
    scroll.mockClear();
    fireEvent.click(b);
    await waitFor(() => expect(scroll).toHaveBeenCalled());
    await waitFor(() => expect(document.activeElement).toBe(row));
  });

  it("focus is one-shot: reopening the column does not focus the row again", async () => {
    serveThreads(() => [askThread()]);
    mount(viewerPath(OWNED));
    const c = await col();
    fireEvent.click(
      (
        await screen.findAllByRole("button", { name: /1 ask for you$/ })
      )[0] as HTMLElement,
    );
    const row = c.querySelector('[data-thread="t-ask"]') as HTMLElement;
    await waitFor(() => expect(document.activeElement).toBe(row));
    const toggle = screen.getByRole("button", { name: /^Comments/ });
    fireEvent.click(toggle);
    await waitFor(() =>
      expect(
        screen.queryByRole("complementary", { name: "Comments" }),
      ).toBeNull(),
    );
    fireEvent.click(toggle);
    const c2 = await screen.findByRole("complementary", { name: "Comments" });
    const row2 = (await waitFor(() => {
      const r = c2.querySelector('[data-thread="t-ask"]');
      expect(r).toBeTruthy();
      return r;
    })) as HTMLElement;
    await wait(50);
    expect(document.activeElement).not.toBe(row2);
  });

  it("opens the side panel on a mid-width screen", async () => {
    viewport(800);
    serveThreads(() => [askThread()]);
    mount(viewerPath(OWNED));
    fireEvent.click(await btn());
    const tab = await screen.findByRole("tab", { name: /Comments/ });
    expect(tab).toHaveAttribute("aria-selected", "true");
    expect(await screen.findByText("Which layout?")).toBeInTheDocument();
  });

  it("opens the sheet on a phone, named for the ask count", async () => {
    viewport(400);
    serveThreads(() => [askThread()]);
    mount(viewerPath(OWNED));
    fireEvent.click(await btn());
    const sheet = await screen.findByRole("dialog", { name: "Comments" });
    expect(await within(sheet).findByText("Which layout?")).toBeInTheDocument();
  });

  it("is disabled once the artifact is gone", async () => {
    serveThreads(() => [askThread()]);
    mount(viewerPath(OWNED));
    const b = await btn();
    expect(b).toBeEnabled();
    await act(() =>
      fetch(R.artifact(OWNED), {
        method: "DELETE",
        headers: { "X-OA-Request": "1" },
      }),
    );
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: /1 ask for you$/ }),
      ).toBeDisabled(),
    );
  });
});

describe("nextAskFor", () => {
  const th = (id: string, mine = true) =>
    askThread(
      { id },
      mine ? {} : { to: [{ kind: "user", id: "x", name: "X", me: false }] },
    ) as never;
  const mkApi = (ordered: unknown[], orphans: unknown[] = []) =>
    ({ ordered, orphans }) as never;

  it("includeSelf with a null fromId returns the first pending ask", () => {
    expect(
      nextAskFor(mkApi([th("a"), th("b")]), null, { includeSelf: true }),
    ).toBe("a");
  });
  it("a fromId not in the list starts from the top", () => {
    expect(nextAskFor(mkApi([th("a"), th("b")]), "zzz")).toBe("a");
  });
  it("includeSelf returns fromId only when it is the sole pending ask", () => {
    const api = mkApi([th("a"), th("b", false)]);
    expect(nextAskFor(api, "a")).toBeUndefined();
    expect(nextAskFor(api, "a", { includeSelf: true })).toBe("a");
    expect(nextAskFor(api, "b", { includeSelf: true })).toBe("a");
  });
  it("finds asks in orphans, after the ordered ones", () => {
    const api = mkApi([th("a", false)], [th("o")]);
    expect(nextAskFor(api, "a")).toBe("o");
    expect(nextAskFor(api, null)).toBe("o");
  });
});

describe("#2895 own words: Something else on every ask (PROVISIONAL contract)", () => {
  const OWN = {};
  const open = async () => {
    mount(viewerPath(OWNED));
    return col();
  };
  const something = (c: HTMLElement) =>
    within(c).findByRole("button", { name: /Something else/ });
  const typeOwn = async (c: HTMLElement, text: string) => {
    fireEvent.click(await something(c));
    const box = await within(c).findByPlaceholderText(
      "Say what you'd like instead",
    );
    fireEvent.change(box, { target: { value: text } });
    return box;
  };

  it("draws Something else last, after the agent's options", async () => {
    serveThreads(() => [askThread({}, OWN)]);
    const c = await open();
    await something(c);
    const labels = within(c)
      .getAllByRole("button")
      .map((b) => b.getAttribute("data-option"))
      .filter(Boolean);
    expect(labels).toEqual(["a", "b", "__own"]);
  });

  it("an agent's own Other stays a normal option, and ours still shows last", async () => {
    let sent: unknown = null;
    serveThreads(() => [
      askThread(
        {},
        {
          options: [
            { id: "a", label: "List only" },
            { id: "o", label: "Other" },
          ],
          recommended: undefined,
        },
      ),
    ]);
    server.use(
      http.post(
        `*${R.commentAnswer(OWNED, "t-ask", "c-ask")}`,
        async ({ request }) => {
          sent = await request.json();
          return HttpResponse.json({});
        },
      ),
    );
    const c = await open();
    const other = await within(c).findByRole("button", { name: /Other/ });
    await something(c);
    // No box on the agent's option: one click is a plain pick.
    fireEvent.click(other);
    await waitFor(() => expect(sent).toEqual({ optionId: "o" }));
    expect(
      within(c).queryByPlaceholderText("Say what you'd like instead"),
    ).toBeNull();
    const ids = within(c)
      .getAllByRole("button")
      .map((b) => b.getAttribute("data-option"))
      .filter(Boolean);
    expect(ids).toEqual(["a", "o", "__own"]);
  });

  it("sends { ownWords: { text } } with no optionId, the words trimmed; Send waits for words", async () => {
    askCardsV2Off();
    let sent: unknown = null;
    serveThreads(() => [askThread({}, OWN)]);
    server.use(
      http.post(
        `*${R.commentAnswer(OWNED, "t-ask", "c-ask")}`,
        async ({ request }) => {
          sent = await request.json();
          return HttpResponse.json({});
        },
      ),
    );
    const c = await open();
    fireEvent.click(await something(c));
    expect(
      await within(c).findByRole("button", { name: "Send" }),
    ).toBeDisabled();
    const box = await within(c).findByPlaceholderText(
      "Say what you'd like instead",
    );
    fireEvent.change(box, { target: { value: "   " } });
    expect(within(c).getByRole("button", { name: "Send" })).toBeDisabled();
    fireEvent.change(box, { target: { value: "  1 + 3 + 5  " } });
    fireEvent.click(within(c).getByRole("button", { name: "Send" }));
    await waitFor(() =>
      expect(sent).toEqual({ ownWords: { text: "1 + 3 + 5" } }),
    );
  });

  it("caps at 1000 characters and counts near the limit", async () => {
    serveThreads(() => [askThread({}, OWN)]);
    const c = await open();
    const box = await typeOwn(c, "x");
    expect(box).toHaveAttribute("maxlength", "1000");
    expect(within(c).queryByText(/\/ 1000/)).toBeNull();
    fireEvent.change(box, { target: { value: "y".repeat(950) } });
    expect(await within(c).findByText("950 / 1000")).toBeInTheDocument();
  });

  it.each([
    ["empty", "Write your answer first."],
    ["too_long", "That's over 1,000 characters. Shorten it."],
  ])(
    "says %s in plain words and keeps the box and the words",
    async (reason, copy) => {
      askCardsV2Off();
      serveThreads(() => [askThread({}, OWN)]);
      server.use(
        http.post(`*${R.commentAnswer(OWNED, "t-ask", "c-ask")}`, () =>
          HttpResponse.json(
            {
              error: {
                code: "bad_request",
                message: "x",
                details: { path: "ownWords.text", reason },
              },
            },
            { status: 400 },
          ),
        ),
      );
      const c = await open();
      const box = await typeOwn(c, "my words");
      fireEvent.click(within(c).getByRole("button", { name: "Send" }));
      expect(await within(c).findByRole("alert")).toHaveTextContent(copy);
      expect(box).toHaveValue("my words");
    },
  );

  it("Escape closes the box and focus returns to the option", async () => {
    serveThreads(() => [askThread({}, OWN)]);
    const c = await open();
    const box = await typeOwn(c, "");
    fireEvent.keyDown(box, { key: "Escape" });
    await waitFor(() =>
      expect(
        within(c).queryByPlaceholderText("Say what you'd like instead"),
      ).toBeNull(),
    );
    await waitFor(() =>
      expect(document.activeElement).toBe(
        within(c).getByRole("button", { name: /Something else/ }),
      ),
    );
  });

  it("after sending: 'You answered in your own words' and the text", async () => {
    askCardsV2Off();
    serveThreads(() => [
      askThread(
        {},
        {
          ...OWN,
          answer: {
            by: { kind: "user", id: "me", name: "Me", me: true },
            at: "2026-11-05T10:05:00Z",
            typed: true,
            yes: false,
            ownWords: { text: "Ideas 1 + 3 + 5" },
          },
        },
      ),
    ]);
    const c = await open();
    expect(
      await within(c).findByText(/You answered in your own words/),
    ).toBeInTheDocument();
    expect(within(c).getByText("Ideas 1 + 3 + 5")).toBeInTheDocument();
  });

  it("adds words under a decided card against the answer the decider saw", async () => {
    const at = "2026-11-05T10:05:00Z";
    serveThreads(() => [
      askThread(
        {},
        {
          canAddToAnswer: true,
          answer: {
            optionId: "a",
            by: { kind: "user", name: "Me", me: true },
            at,
            typed: true,
            yes: true,
          },
        },
      ),
    ]);
    let sent: unknown;
    server.use(
      http.post(
        `*${R.commentAnswer(OWNED, "t-ask", "c-ask")}`,
        async ({ request }) => {
          sent = await request.json();
          return HttpResponse.json({});
        },
      ),
    );
    const c = await open();
    fireEvent.click(
      await within(c).findByRole("button", { name: "Add to your answer" }),
    );
    expect(
      within(c).getByRole("button", { name: "Add to my answer" }),
    ).toBeDisabled();
    fireEvent.change(
      within(c).getByRole("textbox", { name: "Add to your answer" }),
      { target: { value: "  Include the archive  " } },
    );
    fireEvent.click(
      within(c).getByRole("button", { name: "Add to my answer" }),
    );
    await waitFor(() =>
      expect(sent).toEqual({
        addToAnswer: at,
        ownWords: { text: "Include the archive" },
      }),
    );
  });

  it("Change reopens the box with the earlier words, and sending again posts the new ones", async () => {
    askCardsV2Off();
    let sent: unknown = null;
    serveThreads(() => [
      askThread(
        {},
        {
          answer: {
            by: { kind: "user", id: "me", name: "Me", me: true },
            at: "2026-11-05T10:05:00Z",
            typed: true,
            yes: false,
            ownWords: { text: "first words" },
          },
        },
      ),
    ]);
    server.use(
      http.post(
        `*${R.commentAnswer(OWNED, "t-ask", "c-ask")}`,
        async ({ request }) => {
          sent = await request.json();
          return HttpResponse.json({});
        },
      ),
    );
    const c = await open();
    await within(c).findByText(/You answered in your own words/);
    // The words are the green box; the fold lists only the original options.
    expect(
      within(c).queryByRole("button", { name: /Something else/ }),
    ).toBeNull();
    fireEvent.click(within(c).getByRole("button", { name: "Change" }));
    fireEvent.click(within(c).getByRole("button", { name: /Something else/ }));
    const box = await within(c).findByPlaceholderText(
      "Say what you'd like instead",
    );
    expect(box).toHaveValue("first words");
    fireEvent.change(box, { target: { value: "second words" } });
    fireEvent.click(within(c).getByRole("button", { name: "Send" }));
    await waitFor(() =>
      expect(sent).toEqual({ ownWords: { text: "second words" } }),
    );
  });

  it("the decided card: the words, who decided, 'own words, not one of the options', options folded", async () => {
    const answer = (me: boolean) => ({
      by: { kind: "user", id: me ? "me" : "sam", name: me ? "Me" : "Sam", me },
      at: "2026-11-05T10:05:00Z",
      typed: true,
      yes: false,
      ownWords: { text: "Ideas 1 + 3 + 5" },
    });
    serveThreads(() => [askThread({}, { answer: answer(true) })]);
    const c = await open();
    const card = await waitFor(() => {
      const el = c.querySelector("[data-own-decided]");
      expect(el).not.toBeNull();
      return el as HTMLElement;
    });
    expect(card).toHaveTextContent("Ideas 1 + 3 + 5");
    expect(card).toHaveTextContent("✓ You decided");
    expect(card).toHaveTextContent("Your own words, not one of the options.");
    expect(c.querySelector("[data-unpicked] summary")).toHaveTextContent(
      "2 options not picked",
    );
    expect(
      within(c).getByRole("button", { name: "Change" }),
    ).toBeInTheDocument();
    cleanup();
    serveThreads(() => [askThread({}, { answer: answer(false) })]);
    const d = await open();
    await waitFor(() =>
      expect(d.querySelector("[data-own-decided]")).toHaveTextContent(
        "Sam's own words, not one of the options.",
      ),
    );
  });

  it("#3796: someone weighing in sees the typed words in the green box, not a bare Something else row", async () => {
    serveThreads(() => [
      askThread(
        {},
        {
          role: "weigh",
          answer: {
            by: { kind: "user", id: "maya", name: "Maya", me: false },
            at: "2026-11-05T10:05:00Z",
            typed: true,
            yes: false,
            ownWords: { text: "Ideas 1 + 3 + 5" },
          },
        },
      ),
    ]);
    const c = await open();
    const card = await waitFor(() => {
      const el = c.querySelector("[data-own-decided]");
      expect(el).not.toBeNull();
      return el as HTMLElement;
    });
    expect(card).toHaveTextContent("Ideas 1 + 3 + 5");
    expect(card).toHaveTextContent("✓ Maya decided");
    expect(card).toHaveTextContent("Maya's own words, not one of the options.");
    // The fold lists only the original options: no Something else row.
    const fold = c.querySelector("[data-unpicked]") as HTMLElement;
    expect(fold.querySelectorAll("li")).toHaveLength(2);
    expect(within(fold).queryByText(/Something else/)).toBeNull();
  });

  for (const [who, role, decidedBy, to] of [
    ["a weigher", "weigh", false, true],
    ["the decider", "decide", true, true],
    ["a reader", undefined, false, false],
  ] as const) {
    it(`#3796: a stored written weigh-in stays beside a written decision for ${who}`, async () => {
      askCardsV2Off();
      const priya = {
        kind: "user",
        id: "priya",
        name: "Priya Nair",
        me: false,
      };
      const maya = { kind: "user", id: "maya", name: "Maya", me: false };
      const meA = { kind: "user", id: "me", name: "Me", me: true };
      const by = decidedBy ? meA : maya;
      serveThreads(() => [
        askThread(
          {},
          {
            role,
            decider: by,
            to: to ? [by, priya, meA] : [maya, priya],
            picks: [
              {
                by: priya,
                at: "2026-11-05T10:00:00Z",
                typed: true,
                ownWords: { text: "Keep the monthly price." },
              },
            ],
            answer: {
              by,
              at: "2026-11-05T10:05:00Z",
              typed: true,
              yes: false,
              ownWords: { text: "Ideas 1 + 3 + 5" },
            },
          },
        ),
      ]);
      const c = await open();
      const card = await waitFor(() => {
        const el = c.querySelector("[data-own-decided]");
        expect(el).not.toBeNull();
        return el as HTMLElement;
      });
      expect(card).toHaveTextContent("Ideas 1 + 3 + 5");
      const rows = c.querySelectorAll("[data-own-words-row]");
      expect(rows).toHaveLength(1);
      expect(rows[0]).toHaveTextContent(/Priya Nair/);
      expect(rows[0]).toHaveTextContent("Keep the monthly price.");
      // Outside the fold, which lists exactly A and B and no Something else.
      const fold = c.querySelector("[data-unpicked]") as HTMLElement;
      expect(fold.contains(rows[0] as Node)).toBe(false);
      expect(fold.querySelectorAll("li")).toHaveLength(2);
      expect(fold.querySelector("summary")).toHaveTextContent(
        "2 options not picked",
      );
      expect(within(c).queryByText(/Something else/)).toBeNull();
    });
  }

  it("wraps a long unbroken written weigh-in inside its row", async () => {
    askCardsV2Off();
    const priya = {
      kind: "user",
      id: "priya",
      name: "Priya Nair",
      me: false,
    };
    const maya = { kind: "user", id: "maya", name: "Maya", me: false };
    const meA = { kind: "user", id: "me", name: "Me", me: true };
    const long = `https://example.org/${"a".repeat(250)}`;
    serveThreads(() => [
      askThread(
        {},
        {
          role: "weigh",
          decider: maya,
          to: [maya, priya, meA],
          picks: [
            {
              by: priya,
              at: "2026-11-05T10:00:00Z",
              typed: true,
              ownWords: { text: long },
            },
          ],
          answer: {
            by: maya,
            at: "2026-11-05T10:05:00Z",
            typed: true,
            yes: false,
            ownWords: { text: long },
          },
        },
      ),
    ]);
    const c = await open();
    const quote = await waitFor(() => {
      const el = c.querySelector("[data-own-words-row] [data-own-words-text]");
      expect(el).not.toBeNull();
      return el as HTMLElement;
    });
    expect(quote.textContent).toBe(long);
    expect(quote.className).toContain("[overflow-wrap:anywhere]");
    expect(quote.className).toContain("min-w-0");
    expect(
      c.querySelector("[data-own-decided] [data-own-words-text]")?.className,
    ).toContain("[overflow-wrap:anywhere]");
    const fold = c.querySelector("[data-unpicked]") as HTMLElement;
    expect(fold.querySelectorAll("li")).toHaveLength(2);
    // A long display name wraps too: the author may shrink and breaks anywhere.
    const author = c.querySelector(
      "[data-own-words-row] [data-weigh-names]",
    ) as HTMLElement;
    for (const cls of ["min-w-0", "max-w-full", "[overflow-wrap:anywhere]"])
      expect(author.className).toContain(cls);
    expect(author.className).not.toContain("shrink-0");
  });

  it("others see it with the person's name", async () => {
    askCardsV2Off();
    serveThreads(() => [
      askThread(
        {},
        {
          ...OWN,
          answer: {
            by: { kind: "user", id: "sam", name: "Sam", me: false },
            at: "2026-11-05T10:05:00Z",
            typed: true,
            yes: false,
            ownWords: { text: "Something custom" },
          },
        },
      ),
    ]);
    const c = await open();
    expect(
      await within(c).findByText(/Sam answered in their own words/),
    ).toBeInTheDocument();
    expect(within(c).getByText("Something custom")).toBeInTheDocument();
  });

  it("the Decisions row leads with the words and says Own words", async () => {
    serveThreads(() => [
      askThread(
        { id: "t-d" },
        {
          ...OWN,
          question: "Which team case first?",
          closed: true,
          picks: ["a", "b"].map((optionId, i) => ({
            by: {
              kind: "user",
              name: `Reviewer ${i}`,
              id: `reviewer${i}`,
              me: false,
            },
            optionId,
            at: "2026-11-05T10:01:00Z",
            typed: true,
          })),
          answer: {
            by: { kind: "user", id: "me", name: "Me", me: true },
            at: "2026-11-05T10:05:00Z",
            typed: true,
            yes: false,
            startedFromOptionId: "a",
            ownWords: { text: "Ideas 1 + 3 + 5" },
          },
        },
      ),
    ]);
    const c = await open();
    fireEvent.click(await within(c).findByRole("tab", { name: /Decisions/ }));
    const row = await waitFor(() => {
      const r = c.querySelector("[data-decision]");
      expect(r).not.toBeNull();
      return r as HTMLElement;
    });
    expect(row).toHaveTextContent("Ideas 1 + 3 + 5");
    expect(row).toHaveTextContent("1 differed");
    expect(row).toHaveTextContent("Started from: List only");
    // The question above the words; then who decided, Own words, then the time.
    const text = row.textContent ?? "";
    expect(text.indexOf("Which team case first?")).toBeLessThan(
      text.indexOf("Ideas 1 + 3 + 5"),
    );
    expect(
      (row.querySelector("[data-decision-meta]")?.textContent ?? "").replace(
        /\s+/g,
        " ",
      ),
    ).toMatch(/You decided Own words Started from: /);
    expect(row.querySelector('[data-chip="own-words"]')).toHaveTextContent(
      "Own words",
    );
  });

  it("#3796: a risky ask (an option with an action) offers no Something else, even to the decider", async () => {
    serveThreads(() => [
      askThread(
        {},
        {
          ...OWN,
          role: "decide",
          options: [
            { id: "a", label: "Merge it", action: "merge" },
            { id: "b", label: "Wait" },
          ],
        },
      ),
    ]);
    const c = await open();
    await within(c).findByText("Merge it");
    expect(within(c).queryByText(/Something else/)).toBeNull();
  });

  it("#3796: once an option is decided, the decider sees no Something else row", async () => {
    serveThreads(() => [
      askThread(
        {},
        {
          ...OWN,
          role: "decide",
          answer: {
            optionId: "a",
            by: { kind: "user", id: "me", name: "Me", me: true },
            at: "2026-11-05T10:05:00Z",
            typed: true,
            yes: true,
          },
        },
      ),
    ]);
    const c = await open();
    await within(c).findByText("Side by side");
    expect(within(c).queryByText(/Something else/)).toBeNull();
    expect(c.querySelector("[data-own-words]")).toBeNull();
  });
});

describe("mentionMenuPos (#3426)", () => {
  it("opens below on desktop when room below is ample", () => {
    const pos = mentionMenuPos(
      { top: 120, bottom: 186, left: 900 },
      { innerWidth: 1280, innerHeight: 820 },
    );
    expect(pos.top).toBe(190);
    expect(pos.bottom).toBeUndefined();
    expect(pos.width).toBe(400);
    expect(pos.maxHeight).toBe(460);
  });

  it("anchors bottom to composer top when opening above on a scrolled phone sheet", () => {
    const pos = mentionMenuPos(
      { top: 597, bottom: 663, left: 16 },
      { innerWidth: 390, innerHeight: 664 },
    );
    expect(pos.top).toBeUndefined();
    // bottom = innerHeight - (anchor.top - 4) = 664 - 593 = 71
    expect(pos.bottom).toBe(71);
    expect(pos.left).toBe(12);
    expect(pos.width).toBe(366);
    expect(pos.maxHeight).toBe(460);
  });

  it("respects visualViewport height and offsetTop when the mobile keyboard is open", () => {
    const pos = mentionMenuPos(
      { top: 338, bottom: 404, left: 16 },
      {
        innerWidth: 390,
        innerHeight: 664,
        vvTop: 60,
        vvLeft: 0,
        vvWidth: 390,
        vvHeight: 420,
      },
    );
    // Below is 480 - 408 - 8 = 64 (< 220), above is 338 - 4 - 68 = 266 -> opens above
    expect(pos.top).toBeUndefined();
    expect(pos.bottom).toBe(664 - 334);
    expect(pos.maxHeight).toBe(266);
    // Menu top edge can never rise above vvTop + 8 = 68
    expect(664 - (pos.bottom ?? 0) - pos.maxHeight).toBeGreaterThanOrEqual(68);
  });

  it("clamps maxHeight above the keyboard when opening below near the top", () => {
    const pos = mentionMenuPos(
      { top: 100, bottom: 166, left: 16 },
      {
        innerWidth: 390,
        innerHeight: 664,
        vvTop: 0,
        vvLeft: 0,
        vvWidth: 390,
        vvHeight: 340,
      },
    );
    // Below is 340 - 170 - 8 = 162 >= above (88) -> opens below, capped above keyboard
    expect(pos.top).toBe(170);
    expect(pos.bottom).toBeUndefined();
    expect((pos.top ?? 0) + pos.maxHeight).toBeLessThanOrEqual(332);
  });
});

describe("mentionMenuPos horizontal alignment (#4309)", () => {
  const inside = (
    pos: { left: number; width: number },
    vvLeft: number,
    vvRight: number,
  ) => {
    expect(pos.left).toBeGreaterThanOrEqual(vvLeft + 12);
    expect(pos.left + pos.width).toBeLessThanOrEqual(vvRight - 12);
  };

  it("left-aligns to the composer on a wide composer, not anchor.right - width", () => {
    // 700px composer from x=200 to x=900 on a 1280px desktop.
    const pos = mentionMenuPos(
      { top: 120, bottom: 186, left: 200 },
      { innerWidth: 1280, innerHeight: 820 },
    );
    expect(pos.width).toBe(400);
    expect(pos.left).toBe(200);
    expect(pos.left).not.toBe(900 - 400);
    inside(pos, 0, 1280);
  });

  it("left-aligns on a 650px composer flush with the viewport's left padding", () => {
    const pos = mentionMenuPos(
      { top: 120, bottom: 186, left: 24 },
      { innerWidth: 1024, innerHeight: 820 },
    );
    expect(pos.left).toBe(24);
    inside(pos, 0, 1024);
  });

  it("clamps left on a narrow right-docked rail near vvRight", () => {
    // ~360px rail docked right: composer spans x=908..1268 on a 1280px desktop.
    const pos = mentionMenuPos(
      { top: 300, bottom: 366, left: 908 },
      { innerWidth: 1280, innerHeight: 820 },
    );
    expect(pos.width).toBe(400);
    expect(pos.left).toBe(1280 - 400 - 12);
    inside(pos, 0, 1280);
  });

  it("never goes past vvLeft + 12 when the anchor sits left of the visible area", () => {
    const pos = mentionMenuPos(
      { top: 120, bottom: 186, left: -40 },
      { innerWidth: 1280, innerHeight: 820 },
    );
    expect(pos.left).toBe(12);
    inside(pos, 0, 1280);
  });

  it("fills a 390px phone between the 12px paddings", () => {
    const pos = mentionMenuPos(
      { top: 400, bottom: 466, left: 16 },
      { innerWidth: 390, innerHeight: 664 },
    );
    expect(pos.width).toBe(366);
    expect(pos.left).toBe(12);
    inside(pos, 0, 390);
  });

  it("follows the iOS visualViewport when pinch-zoom pans and shrinks it", () => {
    // Zoomed in: visible area is x=100..300 (vvWidth 200), y=150..450.
    const pos = mentionMenuPos(
      { top: 260, bottom: 326, left: 40 },
      {
        innerWidth: 390,
        innerHeight: 664,
        vvTop: 150,
        vvLeft: 100,
        vvWidth: 200,
        vvHeight: 300,
      },
    );
    expect(pos.width).toBe(176);
    expect(pos.left).toBe(112);
    inside(pos, 100, 300);
    // Below is 450 - 330 - 8 = 112 < 220, above is 260 - 4 - 158 = 98 -> below
    expect(pos.top).toBe(330);
    expect((pos.top ?? 0) + pos.maxHeight).toBeLessThanOrEqual(450 - 8);
  });

  it("clamps a right-side anchor inside a panned visualViewport on a 390px phone", () => {
    const pos = mentionMenuPos(
      { top: 200, bottom: 266, left: 380 },
      {
        innerWidth: 390,
        innerHeight: 664,
        vvTop: 60,
        vvLeft: 30,
        vvWidth: 300,
        vvHeight: 420,
      },
    );
    expect(pos.width).toBe(276);
    expect(pos.left).toBe(330 - 276 - 12);
    inside(pos, 30, 330);
  });
});

describe("delete confirmation placement on ask cards (#3532)", () => {
  it("keeps Edit/Delete and Delete/Keep directly below the ask header, above the ask body and options", async () => {
    let threads = [
      askThread({
        comments: [
          {
            ...askThread().comments[0],
            body: "Context note before the decision card.",
            can: { edit: true, delete: true },
          },
          {
            id: "c-reply",
            body: "Follow-up reply under the ask card.",
            author: {
              kind: "user",
              id: "me",
              name: "Me",
              me: true,
            },
            createdAt: "2026-11-05T10:05:00Z",
            editedAt: null,
            typed: true,
            can: { edit: true, delete: true },
          },
        ],
      }),
    ];
    serveThreads(() => threads);
    const deleted: string[] = [];
    server.use(
      http.delete(
        `*${R.comments(OWNED)}/:threadId/comments/:commentId`,
        ({ params }) => {
          const cid = String(params.commentId);
          deleted.push(cid);
          if (cid === "c-ask") {
            threads = [];
          } else {
            threads = threads.map((t) => ({
              ...t,
              comments: t.comments.filter((c) => c.id !== cid),
            }));
          }
          return new HttpResponse(null, { status: 204 });
        },
      ),
    );

    mount(viewerPath(OWNED));
    const c = await col();
    const askBody = await within(c).findByText(
      "Context note before the decision card.",
    );
    const askRow = askBody.closest("li") as HTMLElement;
    const askHeader = askRow.querySelector(
      "[data-header-stage]",
    ) as HTMLElement;
    const askQuestion = within(askRow).getByText("Which layout?");

    fireEvent.click(
      within(askRow).getByRole("button", { name: "Comment actions" }),
    );
    const askEditBtn = within(askRow).getByRole("button", { name: "Edit" });
    const askDelBtn = within(askRow).getByRole("button", { name: "Delete" });
    expect(
      askHeader.compareDocumentPosition(askEditBtn) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      askDelBtn.compareDocumentPosition(askBody) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    fireEvent.click(askDelBtn);
    const askDialog = within(askRow).getByRole("alertdialog", {
      name: "Delete",
    });
    expect(
      within(askDialog).getByText("Delete this thread? Its replies go too."),
    ).toBeInTheDocument();
    expect(
      askHeader.compareDocumentPosition(askDialog) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      askDialog.compareDocumentPosition(askBody) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      askDialog.compareDocumentPosition(askQuestion) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    // Keep closes cleanly with no DELETE request.
    fireEvent.click(within(askDialog).getByRole("button", { name: "Keep" }));
    expect(
      within(askRow).queryByRole("alertdialog", { name: "Delete" }),
    ).toBeNull();
    expect(deleted).toEqual([]);

    // Reply under the ask card also places confirm above its body.
    const replyBody = within(c).getByText(
      "Follow-up reply under the ask card.",
    );
    const replyRow = replyBody.closest("li") as HTMLElement;
    const replyHeader = replyRow.querySelector(
      "[data-header-stage]",
    ) as HTMLElement;
    fireEvent.click(
      within(replyRow).getByRole("button", { name: "Comment actions" }),
    );
    fireEvent.click(within(replyRow).getByRole("button", { name: "Delete" }));
    const replyDialog = within(replyRow).getByRole("alertdialog", {
      name: "Delete",
    });
    expect(
      within(replyDialog).getByText("Delete this reply?"),
    ).toBeInTheDocument();
    expect(
      replyHeader.compareDocumentPosition(replyDialog) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      replyDialog.compareDocumentPosition(replyBody) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    // Confirming Delete on the root ask thread deletes it.
    fireEvent.click(within(replyDialog).getByRole("button", { name: "Keep" }));
    fireEvent.click(
      within(askRow).getByRole("button", { name: "Comment actions" }),
    );
    fireEvent.click(within(askRow).getByRole("button", { name: "Delete" }));
    fireEvent.click(
      within(
        within(askRow).getByRole("alertdialog", { name: "Delete" }),
      ).getByRole("button", { name: "Delete" }),
    );
    await waitFor(() => expect(deleted).toEqual(["c-ask"]));
    await waitFor(() =>
      expect(
        within(c).queryByText("Context note before the decision card."),
      ).toBeNull(),
    );
  });
});

describe("an @name that notifies no one (#2306)", () => {
  const bob = { key: "agent:bob", name: "Bob", online: true } as ArtifactAgent;

  it("finds capitalised names no agent matches", () => {
    expect(unmatchedMentions("@OA Platform how do we know", [bob])).toEqual([
      "OA Platform",
    ]);
    expect(unmatchedMentions("@Bob and @Zed, hi", [bob])).toEqual(["Zed"]);
    expect(unmatchedMentions("@Bob hi @Bob", [bob])).toEqual([]);
    expect(unmatchedMentions("@Zed @Zed", [bob])).toEqual(["Zed"]);
  });

  it("stays quiet for emails, a lone @, lower case, code and matched names", () => {
    for (const t of [
      "mail a@b.com",
      "Mail Me@Example today",
      "@Pablo.Reyes@mit.edu",
      "npm i @Types/node",
      "meet @ 5pm",
      "see @ Home",
      "ask @bob later",
      "run `npm i @Types/node` now",
      "```\n@Decorator\n```",
      "hi @Bob's idea",
      "hi @Bob.",
      "",
    ])
      expect(unmatchedMentions(t, [bob])).toEqual([]);
  });

  it("words the line for one, two and more names", () => {
    expect(unmatchedMessage(["A"])).toBe(
      "@A won't be notified. To notify someone, pick them from the @ list.",
    );
    expect(unmatchedMessage(["A", "B"])).toBe(
      "@A and @B won't be notified. To notify someone, pick them from the @ list.",
    );
    expect(unmatchedMessage(["A", "B", "C", "D"])).toBe(
      "@A, @B and 2 more won't be notified. To notify someone, pick them from the @ list.",
    );
  });

  const box = async () => {
    mount(viewerPath(OWNED));
    const c = await col();
    const b = await within(c).findByRole("textbox", {
      name: "Comment on the whole page",
    });
    fireEvent.focus(b);
    return { c, b };
  };

  const commentCalls = () => {
    const all = calls("POST");
    return () => all.filter((p) => p.path === R.comments(OWNED));
  };

  it("shows the line for an unknown name, and sending still works", async () => {
    server.use(
      http.get(`*${R.artifactAgents(OWNED)}`, () => HttpResponse.json([bob])),
    );
    const posts = commentCalls();
    const { c, b } = await box();
    fireEvent.change(b, { target: { value: "@Zed look" } });
    expect(await within(c).findByRole("status")).toHaveTextContent(
      "@Zed won't be notified. To notify someone, pick them from the @ list.",
    );
    fireEvent.click(within(c).getByRole("button", { name: "Comment" }));
    await waitFor(() => expect(posts().length).toBeGreaterThan(0));
    expect(
      (posts()[0]?.body as { mentions?: unknown[] } | undefined)?.mentions ??
        [],
    ).toEqual([]);
  });

  it("does not warn for a person picked from the @ menu", async () => {
    const dana = {
      kind: "user",
      id: "usr_dana",
      name: "Dana Whitfield",
      me: false,
      canRead: true,
    };
    server.use(
      http.get(`*${R.artifactAgents(OWNED)}`, () => HttpResponse.json([bob])),
      http.post(`*${R.artifactMentionCandidates(OWNED)}`, () =>
        HttpResponse.json({ items: [dana] }),
      ),
    );
    const { c, b } = await box();
    fireEvent.change(b, { target: { value: "@", selectionStart: 1 } });
    const menu = await within(c).findByRole("listbox", {
      name: "Agents and people",
    });
    fireEvent.mouseDown(
      await within(menu).findByRole("option", { name: /Dana Whitfield/ }),
    );
    expect(b).toHaveValue("@Dana Whitfield ");
    expect(within(c).queryByRole("status")).toBeNull();
  });

  it("warns and does not notify a person typed by name without picking from the @ list", async () => {
    const dana = {
      kind: "user",
      id: "usr_dana",
      name: "Dana Whitfield",
      me: false,
      canRead: true,
    };
    server.use(
      http.get(`*${R.artifactAgents(OWNED)}`, () => HttpResponse.json([bob])),
      http.post(`*${R.artifactMentionCandidates(OWNED)}`, () =>
        HttpResponse.json({ items: [dana] }),
      ),
    );
    const posts = commentCalls();
    const { c, b } = await box();
    fireEvent.change(b, { target: { value: "@", selectionStart: 1 } });
    const menu = await within(c).findByRole("listbox", {
      name: "Agents and people",
    });
    expect(
      await within(menu).findByRole("option", { name: /Dana Whitfield/ }),
    ).toBeInTheDocument();
    fireEvent.change(b, {
      target: { value: "@Dana Whitfield check", selectionStart: 21 },
    });
    expect(await within(c).findByRole("status")).toHaveTextContent(
      "@Dana Whitfield won't be notified. To notify someone, pick them from the @ list.",
    );
    fireEvent.click(within(c).getByRole("button", { name: "Comment" }));
    await waitFor(() => expect(posts()).toHaveLength(1));
    const posted = posts()[0]?.body as
      | { mentions?: unknown[]; people?: unknown[] }
      | undefined;
    expect(posted?.mentions ?? []).toEqual([]);
    expect(posted?.people).toBeUndefined();
  });

  it("waits for a loading list on Ctrl+Enter, then posts once with the resolved mention without a second click", async () => {
    let hits = 0;
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    server.use(
      http.get(`*${R.artifactAgents(OWNED)}`, async () => {
        hits++;
        await gate;
        return HttpResponse.json([bob]);
      }),
    );
    const posts = commentCalls();
    const { c, b } = await box();
    fireEvent.change(b, { target: { value: "@Bob look" } });
    const send = await within(c).findByRole("button", {
      name: "Checking names…",
    });
    expect(send).toBeEnabled();
    fireEvent.keyDown(b, { key: "Enter", ctrlKey: true });
    expect(send).toBeDisabled();
    expect(b).toHaveAttribute("readonly");
    expect(posts()).toHaveLength(0);
    expect(hits).toBe(1);
    release();
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(hits).toBe(1);
    expect(
      (posts()[0]?.body as { mentions?: unknown[] } | undefined)?.mentions,
    ).toEqual([{ key: "agent:bob" }]);
  });

  it("allows a pointer submit while the list loads, prevents edits while waiting, and posts once on resolution", async () => {
    let hits = 0;
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    server.use(
      http.get(`*${R.artifactAgents(OWNED)}`, async () => {
        hits++;
        await gate;
        return HttpResponse.json([bob]);
      }),
    );
    const posts = commentCalls();
    const { c, b } = await box();
    fireEvent.change(b, { target: { value: "@Bob look" } });
    const send = await within(c).findByRole("button", {
      name: "Checking names…",
    });
    expect(send).toBeEnabled();
    fireEvent.click(send);
    expect(send).toBeDisabled();
    expect(b).toHaveAttribute("readonly");
    fireEvent.change(b, { target: { value: "@Bob look newer edit" } });
    expect(b).toHaveValue("@Bob look");
    expect(posts()).toHaveLength(0);
    expect(hits).toBe(1);
    release();
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(hits).toBe(1);
    expect(
      posts()[0]?.body as { body?: string; mentions?: unknown[] } | undefined,
    ).toMatchObject({
      body: "@Bob look",
      mentions: [{ key: "agent:bob" }],
    });
    expect(b).toHaveValue("");
  });

  it("after a 404 list, the first Send warns without retrying, and the second sends", async () => {
    let hits = 0;
    server.use(
      http.get(`*${R.artifactAgents(OWNED)}`, () => {
        hits++;
        return HttpResponse.json(
          { error: { code: "not_found", message: "no" } },
          { status: 404 },
        );
      }),
    );
    const posts = commentCalls();
    const { c, b } = await box();
    await waitFor(() => expect(hits).toBe(1));
    fireEvent.change(b, { target: { value: "@Bob look" } });
    fireEvent.click(await within(c).findByRole("button", { name: "Comment" }));
    expect(await within(c).findByRole("status")).toHaveTextContent(
      "Couldn't check who's on this page, so @names won't notify anyone. Send again to post anyway.",
    );
    expect(hits).toBe(1);
    expect(posts()).toHaveLength(0);
    fireEvent.click(await within(c).findByRole("button", { name: "Comment" }));
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(hits).toBe(1);
    expect(
      (posts()[0]?.body as { mentions?: unknown[] } | undefined)?.mentions ??
        [],
    ).toEqual([]);
  });

  it("after a failed list, the first Send retries once then warns, and the second sends", async () => {
    let hits = 0;
    let releaseRetry: () => void = () => {};
    const retryGate = new Promise<void>((r) => {
      releaseRetry = r;
    });
    server.use(
      http.get(`*${R.artifactAgents(OWNED)}`, async () => {
        hits++;
        if (hits >= 2) await retryGate;
        return HttpResponse.json(
          { error: { code: "internal", message: "no" } },
          { status: 500 },
        );
      }),
    );
    const posts = commentCalls();
    const { c, b } = await box();
    await waitFor(() => expect(hits).toBe(1));
    fireEvent.change(b, { target: { value: "@Bob look" } });
    // Typing @ triggers a fresh check (#3479); let that settle first, then test Send retry.
    await waitFor(() => expect(hits).toBe(2));
    releaseRetry();
    const sendBtn = await within(c).findByRole("button", { name: "Comment" });
    fireEvent.click(sendBtn);
    await waitFor(() => expect(hits).toBe(3));
    expect(await within(c).findByRole("status")).toHaveTextContent(
      "Couldn't check who's on this page, so @names won't notify anyone. Send again to post anyway.",
    );
    expect(posts()).toHaveLength(0);
    fireEvent.click(await within(c).findByRole("button", { name: "Comment" }));
    await waitFor(() => expect(posts().length).toBeGreaterThan(0));
    expect(
      (posts()[0]?.body as { mentions?: unknown[] } | undefined)?.mentions ??
        [],
    ).toEqual([]);
  });

  it("after a failed list, a successful retry on Send resolves the mention and posts", async () => {
    let hits = 0;
    let releaseInitial: () => void = () => {};
    const initialGate = new Promise<void>((r) => {
      releaseInitial = r;
    });
    server.use(
      http.get(`*${R.artifactAgents(OWNED)}`, async () => {
        hits++;
        if (hits === 1) {
          await initialGate;
          return HttpResponse.json(
            { error: { code: "internal", message: "no" } },
            { status: 500 },
          );
        }
        return HttpResponse.json([bob]);
      }),
    );
    const posts = commentCalls();
    const { c, b } = await box();
    fireEvent.change(b, { target: { value: "@Bob look" } });
    releaseInitial();
    fireEvent.click(await within(c).findByRole("button", { name: "Comment" }));
    await waitFor(() => expect(posts().length).toBeGreaterThan(0));
    expect(
      (posts()[0]?.body as { mentions?: unknown[] } | undefined)?.mentions,
    ).toEqual([{ key: "agent:bob" }]);
  });
});

describe("withdraw ask button (#4401)", () => {
  const meAuthor = {
    kind: "user",
    id: "me",
    name: "Me",
    me: true,
  };
  const otherAuthor = {
    kind: "user",
    id: "owner",
    name: "Leo",
    agent: "OA Product",
    me: false,
  };
  const meAskThread = (askOver: object = {}) =>
    askThread({
      comments: [
        {
          ...askThread({}, askOver).comments[0],
          author: meAuthor,
        },
      ],
    });

  it("shows Withdraw ask for the asker on an open unanswered ask", async () => {
    serveThreads(() => [meAskThread()]);
    mount(viewerPath(OWNED));
    const c = await col();
    await within(c).findByText("Which layout?");
    await waitFor(() =>
      expect(c.querySelector("[data-withdraw-ask]")).not.toBeNull(),
    );
    expect(c.querySelector("[data-withdraw-ask]")?.textContent).toBe(
      "Withdraw ask",
    );
  });

  it("hides Withdraw ask for a non-asker viewer", async () => {
    serveThreads(() => [askThread()]);
    mount(viewerPath(OWNED));
    const c = await col();
    await within(c).findByText("Which layout?");
    expect(c.querySelector("[data-withdraw-ask]")).toBeNull();
  });

  it("hides Withdraw ask on an already-withdrawn ask", async () => {
    serveThreads(() => [
      meAskThread({ withdrawn: { at: "2026-11-05T11:00:00Z" } }),
    ]);
    mount(viewerPath(OWNED));
    const c = await col();
    await waitFor(() =>
      expect(c.querySelector("[data-ask-withdrawn]")).not.toBeNull(),
    );
    expect(c.querySelector("[data-withdraw-ask]")).toBeNull();
  });

  it("hides Withdraw ask on an answered ask", async () => {
    serveThreads(() => [
      meAskThread({
        answer: {
          optionId: "a",
          by: otherAuthor,
          at: "2026-11-05T11:00:00Z",
          typed: true,
          yes: true,
        },
      }),
    ]);
    mount(viewerPath(OWNED));
    const c = await col();
    await within(c).findByText("Which layout?");
    expect(c.querySelector("[data-withdraw-ask]")).toBeNull();
  });

  it("two-step confirm: clicking shows confirm and cancel, cancel reverts", async () => {
    serveThreads(() => [meAskThread()]);
    mount(viewerPath(OWNED));
    const c = await col();
    await waitFor(() =>
      expect(c.querySelector("[data-withdraw-ask]")).not.toBeNull(),
    );
    fireEvent.click(c.querySelector("[data-withdraw-ask]") as HTMLElement);
    expect(within(c).getByText("Withdraw ask?")).toBeInTheDocument();
    expect(c.querySelector("[data-withdraw-confirm]")).not.toBeNull();
    const cancel = c.querySelector("[data-withdraw-cancel]") as HTMLElement;
    fireEvent.click(cancel);
    await waitFor(() =>
      expect(c.querySelector("[data-withdraw-ask]")).not.toBeNull(),
    );
    expect(within(c).queryByText("Withdraw ask?")).toBeNull();
  });

  it("confirming Withdraw calls POST .../withdraw and transitions to Withdrawn", async () => {
    let withdrawn = false;
    const makeThread = () => {
      const over = withdrawn
        ? { withdrawn: { at: "2026-11-05T11:00:00Z" }, closed: true }
        : {};
      return meAskThread(over);
    };
    serveThreads(() => [makeThread()]);
    server.use(
      http.post(`*${R.commentWithdraw(OWNED, "t-ask", "c-ask")}`, () => {
        withdrawn = true;
        const t = makeThread();
        return HttpResponse.json(t.comments[0]);
      }),
    );
    const posts = calls("POST");
    mount(viewerPath(OWNED));
    const c = await col();
    await waitFor(() =>
      expect(c.querySelector("[data-withdraw-ask]")).not.toBeNull(),
    );
    fireEvent.click(c.querySelector("[data-withdraw-ask]") as HTMLElement);
    fireEvent.click(c.querySelector("[data-withdraw-confirm]") as HTMLElement);
    await waitFor(() =>
      expect(posts.some((p) => p.path.endsWith("/withdraw"))).toBe(true),
    );
    await waitFor(() =>
      expect(c.querySelector("[data-ask-withdrawn]")).not.toBeNull(),
    );
  });

  it("shows inline error on server failure", async () => {
    serveThreads(() => [meAskThread()]);
    server.use(
      http.post(`**/withdraw`, () =>
        HttpResponse.json(
          { error: { code: "forbidden", message: "No permission" } },
          { status: 403 },
        ),
      ),
    );
    mount(viewerPath(OWNED));
    const c = await col();
    await waitFor(() =>
      expect(c.querySelector("[data-withdraw-ask]")).not.toBeNull(),
    );
    fireEvent.click(c.querySelector("[data-withdraw-ask]") as HTMLElement);
    fireEvent.click(c.querySelector("[data-withdraw-confirm]") as HTMLElement);
    await waitFor(() =>
      expect(within(c).getByRole("alert")).toBeInTheDocument(),
    );
  });
});
