// #3999 Slice 1: live in-thread agent activity, active-tab ping suppression,
// top-3 mention recency ranking, draft persistence across live version swaps,
// and inline highlight/resolve polish.
import {
  type ArtifactAgent,
  type BusAgent,
  type CommentThread,
  R,
  viewerPath,
} from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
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
  artifactIdFromPath,
  isViewingArtifactInFocusedTab,
} from "../src/foryou/push";
import { MentionMenu } from "../src/viewer/comments/asks";
import { CommentsBody } from "../src/viewer/comments/CommentsBody";
import {
  clearAllCommentDrafts,
  clearCommentDraft,
  loadCommentDraft,
  saveCommentDraft,
} from "../src/viewer/comments/draftStorage";
import {
  rankMentionsWithRecency,
  recentMentionKeys,
  recordRecentMentions,
} from "../src/viewer/comments/mentionRecency";
import { workingAgentsInThread } from "../src/viewer/comments/threadActivity";
import {
  type CommentsApi,
  CommentsProvider,
} from "../src/viewer/comments/useComments";
import { installHarness, lastClient, mount, server } from "./harness";
import { FIRST_LOAD_MS } from "./timeouts";

type Opts = {
  onHello: () => void;
  onCommentOpen: (id: string) => void;
  iframe: HTMLIFrameElement;
  url: string;
};
const opts: Opts[] = [];
const setCommentsCalls: unknown[][] = [];
const focusCommentCalls: string[] = [];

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
        setCommentsMode: () => {},
        setComments: (...args: unknown[]) => setCommentsCalls.push(args),
        focusComment: (id: string) => focusCommentCalls.push(id),
        clearSelection: () => {},
        commentOnSelection: () => {},
      };
    },
  };
});

installHarness();
const defaultAsyncTimeout = getConfig().asyncUtilTimeout;
beforeAll(() => configure({ asyncUtilTimeout: FIRST_LOAD_MS }));
afterAll(() => configure({ asyncUtilTimeout: defaultAsyncTimeout }));

const OWNED = (
  fixtures.artifacts.find((a) => a.title === "Landing page") as { id: string }
).id;

const ROLE_PRODUCT_KEY =
  "role:123456789ABCDEFG:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

const makeBusAgent = (over: Partial<BusAgent> = {}): BusAgent => ({
  id: "bus-1",
  namespace: "repo/oa",
  name: "claude-1",
  kind: "claude-code",
  machineId: "m1",
  machineLabel: "mbp",
  global: false,
  state: "live",
  running: true,
  since: null,
  updatedAt: "2026-12-06T12:00:00Z",
  status: "working",
  statusLabel: "Updating v3...",
  role: "Product",
  roleId: "123456789ABCDEFG",
  ...over,
});

const makeThread = (over: Partial<CommentThread> = {}): CommentThread => ({
  id: "t-live-1",
  anchor: {
    kind: "text",
    version: 1,
    exact: "Launch hero copy",
    prefix: "",
    suffix: "",
  },
  version: 1,
  status: "open",
  resolvedBy: null,
  resolvedAt: null,
  createdAt: "2026-12-06T12:00:00Z",
  comments: [
    {
      id: "c-1",
      author: { kind: "user", name: "Alex", me: true },
      body: "@Product please update v3",
      createdAt: "2026-12-06T12:00:00Z",
      editedAt: null,
      typed: true,
      can: { edit: true, delete: true },
      mentions: [{ key: ROLE_PRODUCT_KEY, name: "Product" }],
    },
  ],
  agents: [
    {
      key: ROLE_PRODUCT_KEY,
      name: "Product",
      canRemove: true,
    },
  ],
  ...over,
});

describe("#3999 Slice 1 unit helpers", () => {
  it("workingAgentsInThread shows active working agent and clears on reply, idle, resolve, or foreign owner", () => {
    const thread = makeThread();
    const working = makeBusAgent();

    // Open thread with working role-keyed agent -> shows status row
    expect(workingAgentsInThread(thread, [working], "Alex")).toEqual([
      { key: ROLE_PRODUCT_KEY, name: "Product", label: "Updating v3..." },
    ]);

    // Goes idle -> clears
    expect(
      workingAgentsInThread(thread, [{ ...working, status: "idle" }], "Alex"),
    ).toEqual([]);

    // Resolved thread -> clears
    expect(
      workingAgentsInThread(
        { ...thread, status: "resolved" },
        [working],
        "Alex",
      ),
    ).toEqual([]);

    // Agent replies after mention -> clears even while still working
    const replied = makeThread({
      comments: [
        ...thread.comments,
        {
          id: "c-2",
          author: { kind: "agent", name: "Product", me: false },
          body: "Done, v3 is live.",
          createdAt: "2026-12-06T12:01:00Z",
          editedAt: null,
          typed: false,
          can: { edit: false, delete: false },
        },
      ],
    });
    expect(workingAgentsInThread(replied, [working], "Alex")).toEqual([]);

    // Foreign user's session agent with same display name -> never cross-matched
    const foreignThread = makeThread({
      comments: [
        {
          id: "c-f1",
          author: { kind: "user", name: "Sam", me: false },
          body: "@claude-1 take a look",
          createdAt: "2026-12-06T12:00:00Z",
          editedAt: null,
          typed: true,
          can: { edit: false, delete: false },
          mentions: [
            {
              key: "agent:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
              name: "claude-1",
              for: "Sam",
            },
          ],
        },
      ],
      agents: [
        {
          key: "agent:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
          name: "claude-1",
          for: "Sam",
          canRemove: false,
        },
      ],
    });
    expect(
      workingAgentsInThread(
        foreignThread,
        [makeBusAgent({ role: undefined, roleId: undefined })],
        "Alex",
      ),
    ).toEqual([]);

    // Fail-closed: session agent with missing ownerFor (no canMute, no machine) -> never matched
    const unownedThread = makeThread({
      comments: [
        {
          id: "c-u1",
          author: { kind: "user", name: "Alex", me: true },
          body: "@claude-1 check this",
          createdAt: "2026-12-06T12:00:00Z",
          editedAt: null,
          typed: true,
          can: { edit: true, delete: true },
          mentions: [
            {
              key: "agent:cccccccccccccccccccccccccccccccc",
              name: "claude-1",
            },
          ],
        },
      ],
      agents: [
        {
          key: "agent:cccccccccccccccccccccccccccccccc",
          name: "claude-1",
          canRemove: false,
        },
      ],
    });
    expect(
      workingAgentsInThread(
        unownedThread,
        [makeBusAgent({ role: undefined, roleId: undefined })],
        "Alex",
      ),
    ).toEqual([]);

    // Fail-closed: matching display name in `for` alone without server-authoritative canMute/machine -> never matched
    const collidingNameThread = makeThread({
      comments: [
        {
          id: "c-u2",
          author: { kind: "user", name: "Alex", me: false },
          body: "@claude-1 check this",
          createdAt: "2026-12-06T12:00:00Z",
          editedAt: null,
          typed: true,
          can: { edit: false, delete: false },
          mentions: [
            {
              key: "agent:dddddddddddddddddddddddddddddddd",
              name: "claude-1",
              for: "Alex",
            },
          ],
        },
      ],
      agents: [
        {
          key: "agent:dddddddddddddddddddddddddddddddd",
          name: "claude-1",
          for: "Alex",
          canRemove: false,
        },
      ],
    });
    expect(
      workingAgentsInThread(
        collidingNameThread,
        [makeBusAgent({ role: undefined, roleId: undefined })],
        "Alex",
      ),
    ).toEqual([]);

    // Server-authoritative ownership (`canMute: true` or `machine` present) -> matched
    const ownSessionThread = makeThread({
      comments: [
        {
          id: "c-u3",
          author: { kind: "user", name: "Alex", me: true },
          body: "@claude-1 check this",
          createdAt: "2026-12-06T12:00:00Z",
          editedAt: null,
          typed: true,
          can: { edit: true, delete: true },
          mentions: [
            {
              key: "agent:eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
              name: "claude-1",
            },
          ],
        },
      ],
      agents: [
        {
          key: "agent:eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
          name: "claude-1",
          canMute: true,
          canRemove: true,
        },
      ],
    });
    expect(
      workingAgentsInThread(
        ownSessionThread,
        [makeBusAgent({ role: undefined, roleId: undefined })],
        "Alex",
      ),
    ).toEqual([
      {
        key: "agent:eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
        name: "claude-1",
        label: "Updating v3...",
      },
    ]);
  });

  it("isViewingArtifactInFocusedTab checks visibilityState, hasFocus, and matching artifact path", () => {
    expect(artifactIdFromPath("/a/AbCd1234/v/2?thread=t1")).toBe("AbCd1234");
    expect(artifactIdFromPath("/a/AbCd1234/")).toBe("AbCd1234");
    expect(artifactIdFromPath("/a/AbCd1234#comment-1")).toBe("AbCd1234");
    expect(artifactIdFromPath("/a/AbCd1234/v/2/")).toBe("AbCd1234");
    expect(artifactIdFromPath("/a/AbCd1234/full")).toBeNull();
    expect(artifactIdFromPath("/a/AbCd1234/diff/1/2")).toBeNull();
    expect(artifactIdFromPath("a/AbCd1234")).toBeNull();
    expect(artifactIdFromPath("//evil.example/a/AbCd1234")).toBeNull();
    expect(artifactIdFromPath("/settings/notifications")).toBeNull();

    const focusedDoc = {
      visibilityState: "visible" as DocumentVisibilityState,
      hasFocus: () => true,
    };
    const blurredDoc = {
      visibilityState: "visible" as DocumentVisibilityState,
      hasFocus: () => false,
    };
    const hiddenDoc = {
      visibilityState: "hidden" as DocumentVisibilityState,
      hasFocus: () => true,
    };

    expect(
      isViewingArtifactInFocusedTab("AbCd1234", focusedDoc, {
        pathname: "/a/AbCd1234",
      }),
    ).toBe(true);
    expect(
      isViewingArtifactInFocusedTab("AbCd1234", focusedDoc, {
        pathname: "/a/AbCd1234/v/3",
      }),
    ).toBe(true);
    expect(
      isViewingArtifactInFocusedTab("AbCd1234", blurredDoc, {
        pathname: "/a/AbCd1234",
      }),
    ).toBe(false);
    expect(
      isViewingArtifactInFocusedTab("AbCd1234", hiddenDoc, {
        pathname: "/a/AbCd1234",
      }),
    ).toBe(false);
    expect(
      isViewingArtifactInFocusedTab("AbCd1234", focusedDoc, {
        pathname: "/a/OtherId",
      }),
    ).toBe(false);
  });

  it("rankMentionsWithRecency floats up to 3 most recently mentioned entries before remaining entries", () => {
    const entries: (ArtifactAgent & { canRead?: boolean })[] = [
      { key: "person:u1", name: "alice", online: false },
      { key: "person:u2", name: "bob", online: false },
      { key: "role:r1", name: "Alpha", online: true, state: "online" },
      { key: "role:r2", name: "Beta", online: true, state: "online" },
      { key: "role:r3", name: "Gamma", online: true, state: "online" },
      { key: "role:r4", name: "Delta", online: true, state: "online" },
    ];
    recordRecentMentions("art-1", "u-me", ["role:r4"]);
    recordRecentMentions("art-1", "u-me", ["role:r2"]);
    recordRecentMentions("art-1", "u-me", ["person:u2"]);
    recordRecentMentions("art-1", "u-me", ["role:r3"]);

    const keys = recentMentionKeys("art-1", "u-me", []);
    const ranked = rankMentionsWithRecency(entries, keys);
    // Top 3 in recency order (r3, person:u2, r2); 4th recent (r4) stays in remaining order
    expect(ranked.recentCount).toBe(3);
    expect(ranked.items.map((e) => e.key)).toEqual([
      "role:r3",
      "person:u2",
      "role:r2",
      "person:u1",
      "role:r1",
      "role:r4",
    ]);
  });

  it("MentionMenu renders a dedicated Recent section while keeping remaining People, Roles, and Sessions groups intact", () => {
    const base: ArtifactAgent[] = [
      { key: "person:u1", name: "alice", online: false },
      { key: "person:u2", name: "bob", online: false },
      { key: "role:r1", name: "Alpha", online: true, state: "online" },
      { key: "role:r2", name: "Beta", online: true, state: "online" },
      { key: "agent:s1", name: "claude-1", online: true, state: "online" },
      { key: "agent:s2", name: "codex-2", online: true, state: "online" },
    ];
    // Promote a session, a person, and a role into Recent (mixed kinds)
    const { items, recentCount } = rankMentionsWithRecency(base, [
      "agent:s2",
      "person:u2",
      "role:r2",
    ]);
    expect(recentCount).toBe(3);

    const view = render(
      <MentionMenu
        id="m-test"
        matches={items}
        recentCount={recentCount}
        active={0}
        onPick={() => {}}
      />,
    );
    const groups = Array.from(view.container.querySelectorAll("fieldset")).map(
      (fs) => ({
        label: fs.querySelector("legend")?.textContent,
        options: Array.from(fs.querySelectorAll('[role="option"]')).map(
          (o) => ({
            id: o.id,
            text: o.textContent,
          }),
        ),
      }),
    );

    expect(groups.map((g) => g.label)).toEqual([
      "Recent",
      "People",
      "Roles",
      "Sessions",
    ]);
    expect(groups[0]?.options.map((o) => o.id)).toEqual([
      "m-test-0",
      "m-test-1",
      "m-test-2",
    ]);
    expect(groups[0]?.options.map((o) => o.text)).toEqual([
      expect.stringContaining("@codex-2"),
      expect.stringContaining("@bob"),
      expect.stringContaining("@Beta"),
    ]);
    expect(groups[1]?.options).toEqual([
      expect.objectContaining({
        id: "m-test-3",
        text: expect.stringContaining("@alice"),
      }),
    ]);
    expect(groups[2]?.options).toEqual([
      expect.objectContaining({
        id: "m-test-4",
        text: expect.stringContaining("@Alpha"),
      }),
    ]);
    expect(groups[3]?.options).toEqual([
      expect.objectContaining({
        id: "m-test-5",
        text: expect.stringContaining("@claude-1"),
      }),
    ]);
    cleanup();
  });

  it("draftStorage isolates drafts by viewerId and clearAllCommentDrafts wipes all draft keys on sign-out", () => {
    window.sessionStorage.setItem("oa:unrelated", "keep-me");
    saveCommentDraft("art-1", "t-1", "user A reply", "user-a");
    saveCommentDraft("art-1", null, "user A note", "user-a");
    saveCommentDraft("art-1", "t-1", "guest reply", null);

    // Cross-user isolation
    expect(loadCommentDraft("art-1", "t-1", "user-a")).toBe("user A reply");
    expect(loadCommentDraft("art-1", null, "user-a")).toBe("user A note");
    expect(loadCommentDraft("art-1", "t-1", "user-b")).toBe("");
    expect(loadCommentDraft("art-1", null, "user-b")).toBe("");
    expect(loadCommentDraft("art-1", "t-1", null)).toBe("guest reply");
    expect(loadCommentDraft("art-1", "t-2", "user-a")).toBe("");

    clearCommentDraft("art-1", "t-1", "user-a");
    expect(loadCommentDraft("art-1", "t-1", "user-a")).toBe("");
    expect(loadCommentDraft("art-1", null, "user-a")).toBe("user A note");

    // Sign-out clears all oa:comment-draft:* keys without touching unrelated storage
    clearAllCommentDrafts();
    expect(loadCommentDraft("art-1", null, "user-a")).toBe("");
    expect(loadCommentDraft("art-1", "t-1", null)).toBe("");
    expect(window.sessionStorage.getItem("oa:unrelated")).toBe("keep-me");
    window.sessionStorage.removeItem("oa:unrelated");
  });
});

describe("#3999 Slice 1 UI flows", () => {
  beforeEach(() => {
    opts.length = 0;
    setCommentsCalls.length = 0;
    focusCommentCalls.length = 0;
    vi.spyOn(window, "matchMedia").mockImplementation(
      (q: string) =>
        ({
          matches: q === "(min-width: 960px)",
          media: q,
          addEventListener: () => {},
          removeEventListener: () => {},
        }) as unknown as MediaQueryList,
    );
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  const openCol = async () => {
    const existing = screen.queryByRole("complementary", { name: "Comments" });
    if (existing) return existing;
    fireEvent.click(await screen.findByRole("button", { name: /^Comments/ }));
    return screen.findByRole("complementary", { name: "Comments" });
  };

  it("renders live working agent status row in an open thread and clears when idle", async () => {
    let busStatus: BusAgent["status"] = "working";
    server.use(
      http.get(`*${R.comments(OWNED)}`, () =>
        HttpResponse.json({
          threads: [makeThread()],
          open: 1,
          truncated: false,
        }),
      ),
      http.get(`*${R.busAgents}`, () =>
        HttpResponse.json({
          live: true,
          agents: [makeBusAgent({ status: busStatus })],
          droppedNotices: 0,
        }),
      ),
    );

    mount(viewerPath(OWNED));
    const col = await openCol();

    const row = await waitFor(() => {
      const el = col.querySelector("[data-thread-agent-activity]");
      expect(el).not.toBeNull();
      return el as HTMLElement;
    });
    expect(row.textContent).toContain("Product");
    expect(row.textContent).toContain('working: "Updating v3..."');

    // Agent transitions to idle -> indicator clears automatically
    busStatus = "idle";
    await act(async () => {
      await lastClient.invalidateQueries({ queryKey: ["bus", "agents"] });
    });
    await waitFor(() =>
      expect(col.querySelector("[data-thread-agent-activity]")).toBeNull(),
    );
  });

  it("floats top-3 recently mentioned people/agents in @ picker and preserves keyboard nav + Escape (#3985)", async () => {
    const agents: ArtifactAgent[] = [
      { key: "role:a1", name: "Alpha", online: true, state: "online" },
      { key: "role:b2", name: "Beta", online: true, state: "online" },
      { key: "role:g3", name: "Gamma", online: true, state: "online" },
      { key: "role:z4", name: "Zeta", online: true, state: "online" },
    ];
    server.use(
      http.get(`*${R.comments(OWNED)}`, () =>
        HttpResponse.json({ threads: [], open: 0, truncated: false }),
      ),
      http.get(`*${R.artifactAgents(OWNED)}`, () => HttpResponse.json(agents)),
      http.post(`*${R.artifactMentionCandidates(OWNED)}`, () =>
        HttpResponse.json({ items: [] }),
      ),
      http.get(`*${R.busAgents}`, () =>
        HttpResponse.json({ live: true, agents: [], droppedNotices: 0 }),
      ),
    );

    // Seed recency for the signed-in mock user on OWNED
    const meId = fixtures.me.user.id;
    recordRecentMentions(OWNED, meId, ["role:b2"]);
    recordRecentMentions(OWNED, meId, ["role:g3"]);
    recordRecentMentions(OWNED, meId, ["role:z4"]);

    mount(viewerPath(OWNED));
    fireEvent.click(await screen.findByRole("button", { name: /^Comments/ }));
    const col = await screen.findByRole("complementary", { name: "Comments" });
    const box = within(col).getByRole("textbox", {
      name: "Comment on the whole page",
    }) as HTMLTextAreaElement;

    fireEvent.focus(box);
    fireEvent.change(box, { target: { value: "@", selectionStart: 1 } });

    const menu = await screen.findByRole("listbox");
    const names = within(menu)
      .getAllByRole("option")
      .map((el) => el.textContent ?? "");
    expect(names[0]).toContain("Zeta");
    expect(names[1]).toContain("Gamma");
    expect(names[2]).toContain("Beta");
    expect(names[3]).toContain("Alpha");

    // Keyboard nav works: ArrowDown moves to 2nd option (Gamma), Escape closes
    fireEvent.keyDown(box, { key: "ArrowDown" });
    expect(box.getAttribute("aria-activedescendant")).toMatch(/-1$/);
    fireEvent.keyDown(box, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
  });

  it("preserves unsent reply and note drafts in sessionStorage across version remounts and clears on submit", async () => {
    const thread = makeThread({ id: "t-draft-1" });
    server.use(
      http.get(`*${R.comments(OWNED)}`, () =>
        HttpResponse.json({
          threads: [thread],
          open: 1,
          truncated: false,
        }),
      ),
      http.get(`*${R.busAgents}`, () =>
        HttpResponse.json({ live: true, agents: [], droppedNotices: 0 }),
      ),
      http.post(`*${R.commentReplies(OWNED, "t-draft-1")}`, async () =>
        HttpResponse.json({
          id: "c-reply-1",
          author: { kind: "user", name: "Alex", me: true },
          body: "Draft surviving v1->v2",
          createdAt: "2026-12-06T12:05:00Z",
          editedAt: null,
          typed: true,
          can: { edit: true, delete: true },
        }),
      ),
    );

    const first = mount(viewerPath(OWNED));
    expect(first).toBeTruthy();
    const col1 = await openCol();
    fireEvent.click(await within(col1).findByRole("button", { name: "Reply" }));
    const reply1 = await within(col1).findByRole("textbox", { name: "Reply" });
    fireEvent.change(reply1, { target: { value: "Draft surviving v1->v2" } });
    expect(loadCommentDraft(OWNED, "t-draft-1", fixtures.me.user.id)).toBe(
      "Draft surviving v1->v2",
    );

    // Simulate a live version swap (v1 -> v2) remounting the viewer cleanly
    cleanup();
    mount(viewerPath(OWNED));
    const col2 = await openCol();
    fireEvent.click(await within(col2).findByRole("button", { name: "Reply" }));
    const reply2 = await within(col2).findByRole("textbox", { name: "Reply" });
    expect(reply2).toHaveValue("Draft surviving v1->v2");

    // Submitting clears the persisted draft
    fireEvent.click(within(col2).getByRole("button", { name: "Reply" }));
    await waitFor(() =>
      expect(loadCommentDraft(OWNED, "t-draft-1", fixtures.me.user.id)).toBe(
        "",
      ),
    );
  });

  it("hidden preload layer (shown=false) never clobbers v1 draft and hydrates cleanly when shown flips false -> true", async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const thread = makeThread({ id: "t-preload-1" });
    const makeApi = (shown: boolean): CommentsApi => ({
      enabled: true,
      shown,
      viewerId: "user-preload",
      viewerName: "Alex",
      canComment: true,
      canMention: false,
      canShare: false,
      capped: false,
      guest: false,
      outsider: false,
      artifactId: "art-preload",
      version: shown ? 1 : 2,
      pinFormat: null,
      contentHash: null,
      mode: "select",
      pinChosen: false,
      setMode: () => {},
      older: false,
      open: 1,
      listedOpen: 1,
      loading: false,
      error: null,
      refetch: () => {},
      threads: [thread],
      live: {
        kept: new Set(),
        tint: new Set(),
        arrived: [],
        announce: { text: "", n: 0 },
      },
      ordered: [thread],
      orphans: [],
      positions: new Map(),
      active: "t-preload-1",
      select: () => {},
      reveal: () => {},
      revealed: { id: null, tick: 0 },
      revealDone: { current: 0 },
      draft: null,
      pinBeside: null,
      cancelDraft: () => {},
      draftSeed: null,
      reopenDraft: () => {},
      setDraftDirty: () => {},
      draftText: { current: "" },
      setDraftText: () => {},
      showResolved: false,
      setShowResolved: () => {},
      view: "comments",
      setView: () => {},
      chatText: "",
      setChatText: () => {},
      chatDraftId: 1,
      clearChatDraft: () => {},
      chatSending: false,
      markChatSending: () => {},
      decisions: [],
      openDecision: null,
      setOpenDecision: () => {},
      guestName: "",
      setGuestName: () => {},
      onSelect: () => {},
      onPositions: () => {},
      onOpen: () => {},
      onPin: () => {},
      onEscape: () => {},
      hasSelection: false,
      onSelection: () => {},
      commentOnSelection: () => {},
      dropDraft: () => {},
      onAway: () => {},
      resync: () => {},
    });

    // Mount v1 (shown=true) and v2 preload (shown=false) simultaneously
    const v1Api = makeApi(true);
    const v2HiddenApi = makeApi(false);
    const view = render(
      <QueryClientProvider client={qc}>
        <div data-testid="layer-v1">
          <CommentsProvider value={v1Api}>
            <CommentsBody />
          </CommentsProvider>
        </div>
        <div data-testid="layer-v2">
          <CommentsProvider value={v2HiddenApi}>
            <CommentsBody />
          </CommentsProvider>
        </div>
      </QueryClientProvider>,
    );

    const v1Box = within(view.getByTestId("layer-v1")).getByRole("textbox", {
      name: "Reply",
    }) as HTMLTextAreaElement;
    const v1Note = within(view.getByTestId("layer-v1")).getByRole("textbox", {
      name: "Comment on the whole page",
    }) as HTMLTextAreaElement;

    // User types in v1 while v2 preload is mounted with shown=false
    fireEvent.change(v1Box, { target: { value: "live reply in v1" } });
    fireEvent.change(v1Note, { target: { value: "live note in v1" } });
    expect(loadCommentDraft("art-preload", "t-preload-1", "user-preload")).toBe(
      "live reply in v1",
    );
    expect(loadCommentDraft("art-preload", null, "user-preload")).toBe(
      "live note in v1",
    );

    // Re-render v2 while still hidden (shown=false): MUST NOT clobber v1's drafts!
    view.rerender(
      <QueryClientProvider client={qc}>
        <div data-testid="layer-v1">
          <CommentsProvider value={makeApi(true)}>
            <CommentsBody />
          </CommentsProvider>
        </div>
        <div data-testid="layer-v2">
          <CommentsProvider value={makeApi(false)}>
            <CommentsBody />
          </CommentsProvider>
        </div>
      </QueryClientProvider>,
    );
    expect(loadCommentDraft("art-preload", "t-preload-1", "user-preload")).toBe(
      "live reply in v1",
    );
    expect(loadCommentDraft("art-preload", null, "user-preload")).toBe(
      "live note in v1",
    );

    // Live swap completes: v1 unmounts and v2 flips shown: false -> true
    view.rerender(
      <QueryClientProvider client={qc}>
        <div data-testid="layer-v2">
          <CommentsProvider value={makeApi(true)}>
            <CommentsBody />
          </CommentsProvider>
        </div>
      </QueryClientProvider>,
    );

    const v2Box = within(view.getByTestId("layer-v2")).getByRole("textbox", {
      name: "Reply",
    }) as HTMLTextAreaElement;
    const v2Note = within(view.getByTestId("layer-v2")).getByRole("textbox", {
      name: "Comment on the whole page",
    }) as HTMLTextAreaElement;
    expect(v2Box).toHaveValue("live reply in v1");
    expect(v2Note).toHaveValue("live note in v1");
    expect(loadCommentDraft("art-preload", "t-preload-1", "user-preload")).toBe(
      "live reply in v1",
    );
  });

  it("flipping shown false -> true never calls onText('') or deletes sessionStorage draft transiently and restores caret to restore.length", () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const thread = makeThread({ id: "t-caret-1" });
    const setDraftText = vi.fn();
    const draftText = { current: "" };
    const draftAnchor = {
      anchor: {
        kind: "text" as const,
        version: 1,
        exact: "Launch hero copy",
        prefix: "",
        suffix: "",
      },
    };
    const makeApi = (shown: boolean): CommentsApi => ({
      enabled: true,
      shown,
      viewerId: "user-caret",
      viewerName: "Alex",
      canComment: true,
      canMention: false,
      canShare: false,
      capped: false,
      guest: false,
      outsider: false,
      artifactId: "art-caret",
      version: 2,
      pinFormat: null,
      contentHash: null,
      mode: "select",
      pinChosen: false,
      setMode: () => {},
      older: false,
      open: 1,
      listedOpen: 1,
      loading: false,
      error: null,
      refetch: () => {},
      threads: [thread],
      live: {
        kept: new Set(),
        tint: new Set(),
        arrived: [],
        announce: { text: "", n: 0 },
      },
      ordered: [thread],
      orphans: [],
      positions: new Map(),
      active: "t-caret-1",
      select: () => {},
      reveal: () => {},
      revealed: { id: null, tick: 0 },
      revealDone: { current: 0 },
      draft: draftAnchor,
      pinBeside: null,
      cancelDraft: () => {},
      draftSeed: null,
      reopenDraft: () => {},
      setDraftDirty: () => {},
      draftText,
      setDraftText,
      showResolved: false,
      setShowResolved: () => {},
      view: "comments",
      setView: () => {},
      chatText: "",
      setChatText: () => {},
      chatDraftId: 1,
      clearChatDraft: () => {},
      chatSending: false,
      markChatSending: () => {},
      decisions: [],
      openDecision: null,
      setOpenDecision: () => {},
      guestName: "",
      setGuestName: () => {},
      onSelect: () => {},
      onPositions: () => {},
      onOpen: () => {},
      onPin: () => {},
      onEscape: () => {},
      hasSelection: false,
      onSelection: () => {},
      commentOnSelection: () => {},
      dropDraft: () => {},
      onAway: () => {},
      resync: () => {},
    });

    // Mount hidden preload layer while drafts are empty
    const view = render(
      <QueryClientProvider client={qc}>
        <CommentsProvider value={makeApi(false)}>
          <CommentsBody />
        </CommentsProvider>
      </QueryClientProvider>,
    );

    // While hidden, v1 populates both the inline draft ref and sessionStorage drafts
    const restoredDraft = "Restored inline draft!";
    const restoredReply = "Restored reply draft!";
    const restoredNote = "Restored note draft!";
    draftText.current = restoredDraft;
    saveCommentDraft("art-caret", "t-caret-1", restoredReply, "user-caret");
    saveCommentDraft("art-caret", null, restoredNote, "user-caret");

    const removeItemSpy = vi.spyOn(Storage.prototype, "removeItem");
    const setItemSpy = vi.spyOn(Storage.prototype, "setItem");

    // Flip shown: false -> true
    view.rerender(
      <QueryClientProvider client={qc}>
        <CommentsProvider value={makeApi(true)}>
          <CommentsBody />
        </CommentsProvider>
      </QueryClientProvider>,
    );

    // Effect 2 must NEVER fire with stale "" and clobber onText / sessionStorage even transiently
    expect(setDraftText).not.toHaveBeenCalledWith("");
    expect(removeItemSpy).not.toHaveBeenCalled();
    expect(setItemSpy).not.toHaveBeenCalled();
    expect(loadCommentDraft("art-caret", "t-caret-1", "user-caret")).toBe(
      restoredReply,
    );
    expect(loadCommentDraft("art-caret", null, "user-caret")).toBe(
      restoredNote,
    );

    // Auto-focused draft composer restores text AND places caret at restore.length after commit
    const draftBox = view.getByRole("textbox", {
      name: "Add a comment",
    }) as HTMLTextAreaElement;
    expect(draftBox).toHaveValue(restoredDraft);
    expect(draftBox.selectionStart).toBe(restoredDraft.length);
    expect(draftBox.selectionEnd).toBe(restoredDraft.length);
  });

  it("resolving an active thread immediately clears its inline highlight and active state", async () => {
    let isResolved = false;
    const thread = makeThread({ id: "t-res-1" });
    server.use(
      http.get(`*${R.comments(OWNED)}`, () =>
        HttpResponse.json({
          threads: [
            isResolved
              ? {
                  ...thread,
                  status: "resolved",
                  resolvedBy: { kind: "user", name: "Alex", me: true },
                  resolvedAt: "2026-12-06T12:06:00Z",
                }
              : thread,
          ],
          open: isResolved ? 0 : 1,
          truncated: false,
        }),
      ),
      http.get(`*${R.busAgents}`, () =>
        HttpResponse.json({ live: true, agents: [], droppedNotices: 0 }),
      ),
      http.patch(`*${R.commentThread(OWNED, "t-res-1")}`, () => {
        isResolved = true;
        return HttpResponse.json({
          ...thread,
          status: "resolved",
          resolvedBy: { kind: "user", name: "Alex", me: true },
          resolvedAt: "2026-12-06T12:06:00Z",
        });
      }),
    );

    mount(viewerPath(OWNED));
    const col = await openCol();
    // Activate thread via inline highlight click
    await act(async () => opts.at(-1)?.onCommentOpen("t-res-1"));
    await waitFor(() =>
      expect(
        col.querySelector('[data-thread="t-res-1"][data-active]'),
      ).not.toBeNull(),
    );

    // Click Resolve -> immediately clears active and sends resolved: true to frame
    fireEvent.click(within(col).getByRole("button", { name: "Resolve" }));
    await waitFor(() => {
      const last = setCommentsCalls.at(-1)?.[0] as
        | { id: string; resolved?: boolean; active?: boolean }[]
        | undefined;
      expect(last).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: "t-res-1", resolved: true }),
        ]),
      );
      expect(last?.[0]?.active).toBeUndefined();
    });
  });
});
