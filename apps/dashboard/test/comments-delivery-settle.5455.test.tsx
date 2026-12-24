import {
  type Comment as CommentT,
  type CommentThread,
  R,
  viewerPath,
} from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import {
  cleanup,
  configure,
  fireEvent,
  getConfig,
  render,
  screen,
  within,
} from "@testing-library/react";
import { HttpResponse, http } from "msw";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  agentRepliedLater,
  Delivery,
  DeliveryFaces,
  newProblems,
  settleCommentForDisplay,
} from "../src/viewer/comments/asks";
import { installHarness, mount, mountHosted, server } from "./harness";
import { FIRST_LOAD_MS } from "./timeouts";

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
const defaultAsyncTimeout = getConfig().asyncUtilTimeout;
beforeAll(() => configure({ asyncUtilTimeout: FIRST_LOAD_MS }));
afterAll(() => configure({ asyncUtilTimeout: defaultAsyncTimeout }));
afterEach(() => cleanup());

const OWNED = (
  fixtures.artifacts.find((a) => a.title === "Landing page") as { id: string }
).id;

const BUSY_SINCE = new Date(Date.now() - 13 * 60_000).toISOString();
const BUSY_UNTIL = new Date(Date.now() + 10 * 60_000).toISOString();
const OLD_CREATED = new Date(Date.now() - 8 * 60_000).toISOString();
const REPLY_CREATED = new Date(Date.now() - 3 * 60_000).toISOString();
const AGENT_KEY = "agent:art1:owner1:ns:codex";
const ROLE_KEY = "role:0123456789abcdef0123456789abcdef";

const makeThread = (
  replyAuthor?: CommentT["author"],
  opts: {
    mentionKey?: string;
    mentionName?: string;
    mentionOwner?: string;
    mentionLinked?: boolean;
    mentionAnimal?: { id: string; color: number };
    delivery?: "queued" | "gone" | "withdrawn" | "delivered" | "seen";
    requestFacts?: CommentT["requestFacts"];
  } = {},
): CommentThread => {
  const name = opts.mentionName ?? "Audit pin deployment failures";
  const key = opts.mentionKey ?? AGENT_KEY;
  const root: CommentT = {
    id: "c-root-5455",
    body: `Checking with @${name}`,
    author: { kind: "user", id: "u-leo", name: "Leo", me: true },
    typed: true,
    createdAt: OLD_CREATED,
    editedAt: null,
    can: { edit: true, delete: true },
    mentions: [
      {
        key,
        name,
        for: opts.mentionOwner ?? "Leo",
        linked: opts.mentionLinked ?? true,
        product: "Codex",
        animal: opts.mentionAnimal ?? { id: "fox", color: 2 },
        delivery: opts.delivery ?? "queued",
        busy: true,
        busySince: BUSY_SINCE,
        busyUntil: BUSY_UNTIL,
      },
    ],
    ...(opts.requestFacts ? { requestFacts: opts.requestFacts } : {}),
  };
  const comments: CommentT[] = [root];
  if (replyAuthor) {
    comments.push({
      id: "c-reply-5455",
      body: "Root cause identified.",
      author: replyAuthor,
      typed: false,
      createdAt: REPLY_CREATED,
      editedAt: null,
      can: { edit: false, delete: false },
    });
  }
  return {
    id: "t-5455",
    anchor: { kind: "note" },
    version: 1,
    status: "open",
    resolvedBy: null,
    resolvedAt: null,
    createdAt: OLD_CREATED,
    comments,
  };
};

const sameLinkedReply: CommentT["author"] = {
  kind: "agent",
  name: "Audit pin deployment failures",
  for: "Leo",
  linked: true,
  product: "Codex",
  animal: { id: "fox", color: 2 },
  me: false,
};

describe("#5455 defensive UI guard for historical queued/busy threads", () => {
  it("suppresses busy waiting banner and marks target seen when the same linked agent replied later", () => {
    const t = makeThread(sameLinkedReply);
    const root = t.comments[0];
    const mention = root?.mentions?.[0];
    if (!root || !mention) throw new Error("missing test fixture");
    expect(agentRepliedLater(mention, t.comments.slice(1))).toBe(true);
    expect(newProblems(t.comments).size).toBe(0);

    const display = settleCommentForDisplay(root, t.comments);
    expect(display.mentions?.[0]?.delivery).toBe("seen");
    expect(display.mentions?.[0]?.busy).toBeUndefined();

    render(
      <>
        <DeliveryFaces
          mentions={display.mentions as never}
          createdAt={display.createdAt}
        />
        <Delivery
          c={display}
          problems={newProblems(t.comments).get(display.id) ?? []}
        />
      </>,
    );
    expect(
      screen.getByRole("button", { name: "1 of 1 delivered" }),
    ).toBeTruthy();
    expect(
      screen.queryByText(/Will reach Audit pin deployment failures/i),
    ).toBeNull();
    expect(screen.queryByText("0 of 1")).toBeNull();
  });

  it("matches role-keyed mentions and suppresses stale gone + offline requestFacts", () => {
    const t = makeThread(
      {
        kind: "agent",
        name: "Reviewer",
        session: "Codex-3",
        for: "Leo",
        linked: true,
        product: "Codex",
        role: { name: "Reviewer" },
        me: false,
      },
      {
        mentionKey: ROLE_KEY,
        mentionName: "Reviewer",
        mentionLinked: false,
        delivery: "gone",
        requestFacts: [{ key: ROLE_KEY, status: "offline" }],
      },
    );
    expect(newProblems(t.comments).size).toBe(0);
    const root = t.comments[0];
    if (!root) throw new Error("missing test fixture");
    const display = settleCommentForDisplay(root, t.comments);
    expect(display.mentions?.[0]?.delivery).toBe("seen");
    expect(display.requestFacts).toBeUndefined();
  });

  it("does NOT suppress when no reply exists, or when reply is unlinked, wrong owner, wrong animal, held, lapsed, or withdrawn", () => {
    // 1. No reply yet -> keeps queued/busy banner.
    const noReply = makeThread(undefined);
    expect(newProblems(noReply.comments).get("c-root-5455")?.length).toBe(1);

    // 2. Unlinked token with same name -> NOT suppressed.
    const unlinked = makeThread({
      kind: "agent",
      name: "Audit pin deployment failures",
      for: "Leo",
      linked: false,
      me: false,
    });
    expect(newProblems(unlinked.comments).get("c-root-5455")?.length).toBe(1);

    // 3. Different owner -> NOT suppressed.
    const otherOwner = makeThread({
      ...sameLinkedReply,
      for: "Alice",
    });
    expect(newProblems(otherOwner.comments).get("c-root-5455")?.length).toBe(1);

    // 4. Different identity animal fingerprint -> NOT suppressed.
    const otherAnimal = makeThread({
      ...sameLinkedReply,
      animal: { id: "owl", color: 4 },
    });
    expect(newProblems(otherAnimal.comments).get("c-root-5455")?.length).toBe(
      1,
    );

    // 5. waiting_owner hold -> NOT suppressed.
    const held = makeThread(sameLinkedReply, {
      requestFacts: [{ key: AGENT_KEY, status: "waiting_owner" }],
    });
    expect(newProblems(held.comments).get("c-root-5455")?.length).toBe(1);
    const heldRoot = held.comments[0];
    if (!heldRoot) throw new Error("missing test fixture");
    expect(
      settleCommentForDisplay(heldRoot, held.comments).mentions?.[0]?.delivery,
    ).toBe("queued");

    // 6. lapsed hold -> NOT suppressed.
    const lapsed = makeThread(sameLinkedReply, {
      requestFacts: [{ key: AGENT_KEY, status: "lapsed" }],
    });
    expect(newProblems(lapsed.comments).get("c-root-5455")?.length).toBe(1);

    // 7. withdrawn -> stays withdrawn.
    const withdrawn = makeThread(sameLinkedReply, { delivery: "withdrawn" });
    const withdrawnRoot = withdrawn.comments[0];
    if (!withdrawnRoot) throw new Error("missing test fixture");
    expect(
      settleCommentForDisplay(withdrawnRoot, withdrawn.comments).mentions?.[0]
        ?.delivery,
    ).toBe("withdrawn");

    // 8. Missing author on a later comment (minimal test fixtures) -> does not throw and does not suppress.
    const missingAuthorThread = makeThread(undefined);
    missingAuthorThread.comments.push({
      id: "c-no-author",
      body: "minimal",
    } as unknown as CommentT);
    expect(() => newProblems(missingAuthorThread.comments)).not.toThrow();
    expect(
      newProblems(missingAuthorThread.comments).get("c-root-5455")?.length,
    ).toBe(1);

    // 9. Presence mismatch on product, appKind, or animal -> NOT suppressed.
    const { product: _p, ...replyWithoutProduct } = sameLinkedReply;
    expect(
      newProblems(makeThread(replyWithoutProduct).comments).get("c-root-5455")
        ?.length,
    ).toBe(1);
    const { animal: _a, ...replyWithoutAnimal } = sameLinkedReply;
    expect(
      newProblems(makeThread(replyWithoutAnimal).comments).get("c-root-5455")
        ?.length,
    ).toBe(1);
    expect(
      newProblems(
        makeThread({ ...sameLinkedReply, appKind: "custom-harness" }).comments,
      ).get("c-root-5455")?.length,
    ).toBe(1);
  });

  for (const mode of ["hosted", "self-hosted"] as const) {
    it(`renders historical thread as 1 of 1 delivered without waiting banner in ${mode} mode`, async () => {
      vi.spyOn(window, "matchMedia").mockImplementation(
        (q: string) =>
          ({
            matches: q === "(min-width: 960px)",
            media: q,
            onchange: null,
            addListener: () => {},
            removeListener: () => {},
            addEventListener: () => {},
            removeEventListener: () => {},
            dispatchEvent: () => false,
          }) as MediaQueryList,
      );
      const thread = makeThread(sameLinkedReply);
      const handler = http.get(`*${R.comments(OWNED)}`, () =>
        HttpResponse.json({
          threads: [thread],
          open: 1,
          truncated: false,
        }),
      );
      if (mode === "hosted") {
        mountHosted(viewerPath(OWNED), true, undefined, [handler]);
      } else {
        server.use(handler);
        mount(viewerPath(OWNED));
      }
      const toggle = await screen.findByRole("button", { name: /^Comments/i });
      if (!screen.queryByRole("complementary", { name: "Side panel" })) {
        fireEvent.click(toggle);
      }
      const panel = await screen.findByRole("complementary", {
        name: "Side panel",
      });
      await within(panel).findByText("Root cause identified.");
      expect(
        within(panel).getByRole("button", { name: "1 of 1 delivered" }),
      ).toBeTruthy();
      expect(
        within(panel).queryByText(/Will reach Audit pin deployment failures/i),
      ).toBeNull();
      expect(within(panel).queryByText("0 of 1")).toBeNull();
    });

    it(`preserves busy waiting banner when target agent has NOT replied in ${mode} mode`, async () => {
      vi.spyOn(window, "matchMedia").mockImplementation(
        (q: string) =>
          ({
            matches: q === "(min-width: 960px)",
            media: q,
            onchange: null,
            addListener: () => {},
            removeListener: () => {},
            addEventListener: () => {},
            removeEventListener: () => {},
            dispatchEvent: () => false,
          }) as MediaQueryList,
      );
      const thread = makeThread(undefined);
      const handler = http.get(`*${R.comments(OWNED)}`, () =>
        HttpResponse.json({
          threads: [thread],
          open: 1,
          truncated: false,
        }),
      );
      if (mode === "hosted") {
        mountHosted(viewerPath(OWNED), true, undefined, [handler]);
      } else {
        server.use(handler);
        mount(viewerPath(OWNED));
      }
      const toggle = await screen.findByRole("button", { name: /^Comments/i });
      if (!screen.queryByRole("complementary", { name: "Side panel" })) {
        fireEvent.click(toggle);
      }
      const panel = await screen.findByRole("complementary", {
        name: "Side panel",
      });
      const matches = await within(panel).findAllByText(
        /Will reach Audit pin deployment failures when it finishes its current step/i,
      );
      expect(matches.some((el) => el.tagName === "LI")).toBe(true);
      expect(within(panel).getByText("0 of 1")).toBeTruthy();
    });
  }
});
