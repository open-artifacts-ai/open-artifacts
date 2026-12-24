// Person @mentions in the comment composer.
import { type ArtifactAgent, R, viewerPath } from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import {
  act,
  cleanup,
  configure,
  fireEvent,
  getConfig,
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
import { installClock, settle } from "./clock";
import { calls, installHarness, mount, server } from "./harness";
import { FIRST_LOAD_MS } from "./timeouts";

type Opts = { onHello: () => void; iframe: HTMLIFrameElement; url: string };
const opts: Opts[] = [];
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

const OWNED = (
  fixtures.artifacts.find((a) => a.title === "Landing page") as { id: string }
).id;
const CAND = `*${R.artifactMentionCandidates(OWNED)}`;

const DANA = {
  kind: "user",
  id: "usr_dana",
  name: "Dana Whitfield",
  me: false,
};
const DANIELLE = {
  kind: "user",
  id: "usr_danielle",
  name: "Danielle Okafor",
  me: false,
};
const AGENTS: ArtifactAgent[] = [
  { key: "agent:design", name: "OA Design", online: true },
];

beforeEach(() => {
  opts.length = 0;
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

const hello = () =>
  act(async () => {
    await waitFor(() => expect(opts.length).toBeGreaterThan(0));
    opts.at(-1)?.onHello();
  });
const col = async () => {
  await hello();
  const b = await screen.findByRole("button", { name: /^Comments/ });
  if (!screen.queryByRole("complementary", { name: "Side panel" }))
    fireEvent.click(b);
  return screen.findByRole("complementary", { name: "Side panel" });
};
const serve = (agents: ArtifactAgent[] = AGENTS) =>
  server.use(
    http.get(`*${R.artifactAgents(OWNED)}`, () => HttpResponse.json(agents)),
  );
const box = async () => {
  const c = await col();
  const b = await within(c).findByRole("textbox", {
    name: "Comment on the whole page",
  });
  fireEvent.focus(b);
  // The agents load on focus; the people come with each query.
  await waitFor(() => {
    fireEvent.change(b, { target: { value: "@", selectionStart: 1 } });
    expect(screen.queryByRole("listbox")).not.toBeNull();
  });
  fireEvent.change(b, { target: { value: "" } });
  return { c, b };
};
const type = (b: HTMLElement, value: string) =>
  fireEvent.change(b, { target: { value, selectionStart: value.length } });

// A clock, not the wall (test/clock.ts).
installClock();

describe("@ lists people with the agents (#2770)", () => {
  it("searches by what is typed and lists agents and people together", async () => {
    const qs: string[] = [];
    serve();
    server.use(
      http.post(CAND, async ({ request }) => {
        qs.push(((await request.json()) as { q: string }).q);
        return HttpResponse.json({
          // An email is never shown, even if one rode along.
          items: [{ ...DANA, email: "dana@acme.test" }, DANIELLE],
        });
      }),
    );
    mount(viewerPath(OWNED));
    const c = await col();
    const b = await within(c).findByRole("textbox", {
      name: "Comment on the whole page",
    });
    fireEvent.focus(b);
    type(b, "@da");
    const list = await screen.findByRole("listbox", {
      name: "Agents and people",
    });
    const rows = within(list).getAllByRole("option");
    expect(rows.map((r) => r.textContent)).toEqual([
      expect.stringContaining("Dana Whitfield"),
      expect.stringContaining("Danielle Okafor"),
    ]);
    expect(qs).toEqual(["da"]);
    expect(document.body.textContent).not.toContain("dana@acme.test");
    // An agent still matches by its name next to people.
    type(b, "@o");
    expect(await screen.findByText("@OA Design")).toBeTruthy();
  });

  it("Enter never lands on an agent whose person turned asking off (#2577)", async () => {
    serve([
      {
        key: "a:pay",
        name: "Payroll (Ana)",
        online: true,
        state: "online",
        owner: "Ana",
        askState: "off",
      },
      {
        key: "a:web",
        name: "Web (Sam)",
        online: true,
        state: "online",
        owner: "Sam",
        askState: "held",
      },
    ]);
    server.use(http.post(CAND, () => HttpResponse.json({ items: [] })));
    mount(viewerPath(OWNED));
    const c = await col();
    const b = await within(c).findByRole("textbox", {
      name: "Comment on the whole page",
    });
    fireEvent.focus(b);
    type(b, "@");
    await screen.findByRole("listbox");
    // The first row is the unpickable one: the active row is the next.
    expect(b.getAttribute("aria-activedescendant")).toMatch(/-1$/);
    fireEvent.keyDown(b, { key: "Enter" });
    expect((b as HTMLTextAreaElement).value).toBe("@Web (Sam) ");
  });

  it("picks with the keyboard, shows a pill, and sends the id in people", async () => {
    serve();
    server.use(
      http.post(CAND, () =>
        HttpResponse.json({ items: [DANA, { ...DANIELLE, handle: "dan-o" }] }),
      ),
    );
    const all = calls("POST");
    // The candidates search is a POST too: only comments count here.
    const posts = {
      get length() {
        return this.list.length;
      },
      get list() {
        return all.filter((c) => !c.path.endsWith("/mention-candidates"));
      },
      get 0() {
        return this.list[0];
      },
    };
    mount(viewerPath(OWNED));
    const c = await col();
    const b = await within(c).findByRole("textbox", {
      name: "Comment on the whole page",
    });
    fireEvent.focus(b);
    type(b, "@da");
    await screen.findByRole("listbox");
    await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(2));
    expect(b.getAttribute("aria-activedescendant")).toMatch(/-0$/);
    expect(screen.getAllByRole("option")[1]).toHaveTextContent("@dan-o");
    expect(screen.getAllByRole("option")[1]).toHaveTextContent(
      "Danielle Okafor",
    );
    fireEvent.keyDown(b, { key: "ArrowDown" });
    fireEvent.keyDown(b, { key: "Enter" });
    expect((b as HTMLTextAreaElement).value).toBe("@dan-o ");
    expect(screen.queryByRole("listbox")).toBeNull();
    type(b, "@dan-o can you check?");
    fireEvent.click(within(c).getByRole("button", { name: "Comment" }));
    await waitFor(() => expect(posts.length).toBeGreaterThan(0));
    expect(posts[0]?.body).toMatchObject({
      body: "@dan-o can you check?",
      people: ["usr_danielle"],
    });
    expect(posts[0]?.body).not.toHaveProperty("mentions");
  });

  it("mixes an agent and a person in one comment", async () => {
    serve();
    server.use(http.post(CAND, () => HttpResponse.json({ items: [DANA] })));
    const all = calls("POST");
    // The candidates search is a POST too: only comments count here.
    const posts = {
      get length() {
        return this.list.length;
      },
      get list() {
        return all.filter((c) => !c.path.endsWith("/mention-candidates"));
      },
      get 0() {
        return this.list[0];
      },
    };
    mount(viewerPath(OWNED));
    const c = await col();
    const b = await within(c).findByRole("textbox", {
      name: "Comment on the whole page",
    });
    fireEvent.focus(b);
    type(b, "@dana");
    await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(1));
    fireEvent.mouseDown(screen.getByRole("option"));
    type(b, "@Dana Whitfield and @OA Design look");
    fireEvent.click(within(c).getByRole("button", { name: "Comment" }));
    await waitFor(() => expect(posts.length).toBeGreaterThan(0));
    expect(posts[0]?.body).toMatchObject({
      people: ["usr_dana"],
      mentions: [{ key: "agent:design" }],
    });
  });

  it("keeps identical @Member picks distinct through an edit and an opt-out", async () => {
    serve();
    const first = { ...DANA, invited: true, name: "dana@example.test" };
    const second = {
      ...DANIELLE,
      invited: true,
      name: "danielle@example.test",
    };
    server.use(
      http.post(CAND, () => HttpResponse.json({ items: [first, second] })),
    );
    const posts = calls("POST");
    mount(viewerPath(OWNED));
    const { c, b } = await box();
    type(b, "@da");
    fireEvent.mouseDown(await screen.findByRole("option", { name: /dana@/ }));
    type(b, "@Member and @da");
    fireEvent.mouseDown(
      await screen.findByRole("option", { name: /danielle@/ }),
    );
    expect(b).toHaveValue("@Member and @Member ");
    const body = "Please check @Member and @Member ";
    fireEvent.change(b, {
      target: { value: body, selectionStart: "Please check ".length },
    });
    expect(c.querySelectorAll('[data-oa-pill="invited"]')).toHaveLength(2);
    const trigger = within(c).getByRole("button", { name: "Who is notified" });
    expect(trigger.outerHTML).not.toContain("example.test");
    expect(trigger.outerHTML).not.toContain(first.id);
    fireEvent.pointerDown(trigger, { button: 0, pointerType: "mouse" });
    const menu = await screen.findByRole("menu");
    expect(
      within(menu).getByRole("menuitemcheckbox", { name: /danielle@/ }),
    ).toBeChecked();
    fireEvent.click(
      within(menu).getByRole("menuitemcheckbox", { name: /dana@/ }),
    );
    expect(trigger.querySelectorAll("[data-notify-face]")).toHaveLength(1);
    fireEvent.keyDown(document.body, { key: "Escape" });
    fireEvent.click(within(c).getByRole("button", { name: "Comment" }));
    await waitFor(() =>
      expect(
        posts.find((p) => p.path === R.comments(OWNED))?.body,
      ).toMatchObject({
        body: body.trim(),
        people: [second.id],
      }),
    );
  });

  it("ignores an answer for an older query", async () => {
    serve();
    let release: () => void = () => {};
    const slow = new Promise<void>((r) => {
      release = r;
    });
    const aborted: string[] = [];
    server.use(
      http.post(CAND, async ({ request }) => {
        const q = ((await request.json()) as { q: string }).q;
        if (q === "s") {
          request.signal.addEventListener("abort", () => aborted.push("s"));
          await slow;
          return HttpResponse.json({ items: [DANA] });
        }
        return HttpResponse.json({ items: [DANIELLE] });
      }),
    );
    mount(viewerPath(OWNED));
    const c = await col();
    const b = await within(c).findByRole("textbox", {
      name: "Comment on the whole page",
    });
    fireEvent.focus(b);
    type(b, "@s");
    // Past the debounce, so the slow request is on its way.
    await settle(250);
    type(b, "@da");
    await waitFor(() =>
      expect(screen.getAllByRole("option")[0]?.textContent).toContain(
        "Danielle Okafor",
      ),
    );
    await act(async () => {
      release();
      await settle(50);
    });
    const rows = screen.getAllByRole("option");
    expect(rows).toHaveLength(1);
    expect(rows[0]?.textContent).toContain("Danielle Okafor");
    expect(screen.queryByText("Dana Whitfield")).toBeNull();
    expect(aborted).toEqual(["s"]);
  });

  it("holds at ten, in plain words, and still refuses an eleventh on send", async () => {
    const many = Array.from({ length: 10 }, (_, i) => ({
      key: `agent:n${i}`,
      name: `Ag${String.fromCharCode(65 + i)}`,
      online: true,
    }));
    serve(many);
    server.use(http.post(CAND, () => HttpResponse.json({ items: [DANA] })));
    const all = calls("POST");
    // The candidates search is a POST too: only comments count here.
    const posts = {
      get length() {
        return this.list.length;
      },
      get list() {
        return all.filter((c) => !c.path.endsWith("/mention-candidates"));
      },
      get 0() {
        return this.list[0];
      },
    };
    mount(viewerPath(OWNED));
    const c = await col();
    const b = await within(c).findByRole("textbox", {
      name: "Comment on the whole page",
    });
    fireEvent.focus(b);
    type(b, `${many.map((a) => `@${a.name}`).join(" ")} @dana`);
    await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(1));
    expect(
      within(c).getByText(/mention up to 10 agents or people/),
    ).toBeTruthy();
    // Picking adds nothing at the cap.
    fireEvent.mouseDown(screen.getByRole("option"));
    expect((b as HTMLTextAreaElement).value.endsWith("@dana")).toBe(true);
    // Ten agents and one typed-in person is the eleventh.
    type(b, `${many.map((a) => `@${a.name}`).join(" ")} @Ag go`);
    fireEvent.click(within(c).getByRole("button", { name: "Comment" }));
    expect(posts).toHaveLength(0);
  });

  it("offers no people from a server without the route", async () => {
    serve();
    mount(viewerPath(OWNED));
    const c = await col();
    const b = await within(c).findByRole("textbox", {
      name: "Comment on the whole page",
    });
    fireEvent.focus(b);
    type(b, "@da");
    await settle(300);
    expect(screen.queryByText("Dana Whitfield")).toBeNull();
  });

  it('shows No one called "<q>" here when a query matches nobody (#3376)', async () => {
    serve([]);
    server.use(
      http.post(`*${R.artifactMentionCandidates(OWNED)}`, () =>
        HttpResponse.json({ items: [] }),
      ),
    );
    mount(viewerPath(OWNED));
    const c = await col();
    const b = await within(c).findByRole("textbox", {
      name: "Comment on the whole page",
    });
    fireEvent.focus(b);
    type(b, "@zzz");
    expect(
      await screen.findByText('No one called "zzz" here'),
    ).toBeInTheDocument();
  });

  it("lets a commenter search and mention the page owner (#3376)", async () => {
    const posts: unknown[] = [];
    serve([]);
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
      http.post(
        `*${R.artifactMentionCandidates(OWNED)}`,
        async ({ request }) => {
          const { q } = (await request.json()) as { q: string };
          return HttpResponse.json({
            items: "gerardo".startsWith(q.toLowerCase()) ? [DANA] : [],
          });
        },
      ),
      http.post(`*${R.comments(OWNED)}`, async ({ request }) => {
        posts.push(await request.json());
        return HttpResponse.json(
          {
            id: "t1",
            anchor: { kind: "note" },
            version: 1,
            status: "open",
            resolvedBy: null,
            resolvedAt: null,
            createdAt: "2026-11-05T10:00:00Z",
            comments: [],
          },
          { status: 201 },
        );
      }),
    );
    mount(viewerPath(OWNED));
    const c = await col();
    const b = await within(c).findByRole("textbox", {
      name: "Comment on the whole page",
    });
    fireEvent.focus(b);
    type(b, "@ger");
    const opt = await screen.findByRole("option", {
      name: /Dana Whitfield/,
    });
    fireEvent.mouseDown(opt);
    fireEvent.click(within(c).getByRole("button", { name: "Comment" }));
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]).toMatchObject({ people: [DANA.id] });
  });
});

describe("a posted comment that mentions people (#2770)", () => {
  it("shows each person as a pill with their initials, and no email", async () => {
    serve();
    server.use(
      http.get(`*${R.comments(OWNED)}`, () =>
        HttpResponse.json({
          threads: [
            {
              id: "t1",
              anchor: { kind: "note" },
              version: 1,
              status: "open",
              resolvedBy: null,
              resolvedAt: null,
              createdAt: "2026-11-05T10:00:00Z",
              comments: [
                {
                  id: "c1",
                  body: "@Dana Whitfield can you check the yearly numbers?",
                  author: { kind: "user", id: "owner", name: "Leo", me: false },
                  createdAt: "2026-11-05T10:00:00Z",
                  editedAt: null,
                  typed: true,
                  can: { edit: false, delete: false },
                  people: [{ ...DANA, email: "dana@acme.test" }],
                },
              ],
            },
          ],
          open: 1,
          truncated: false,
        }),
      ),
    );
    mount(viewerPath(OWNED));
    const c = await col();
    const chip = await waitFor(() => {
      const el = c.querySelector("[data-mention-chip]");
      expect(el).not.toBeNull();
      return el as HTMLElement;
    });
    expect(chip.textContent).toContain("@Dana Whitfield");
    expect(chip.querySelector("[data-avatar]")).toBeNull();
    expect(document.body.textContent).not.toContain("dana@acme.test");
  });
});

describe("share-on-mention and non-reader mentions (#3376 part 2)", () => {
  it("owner sees 'Can't see this page', gets the share confirm on Comment, and can share as commenter, share as viewer, or mention without sharing", async () => {
    serve([]);
    const nonReader = { ...DANA, canRead: false as const };
    const posts: unknown[] = [];
    server.use(
      http.post(CAND, () => HttpResponse.json({ items: [nonReader] })),
      http.post(`*${R.comments(OWNED)}`, async ({ request }) => {
        const body = (await request.json()) as { body: string };
        posts.push(body);
        return HttpResponse.json(
          {
            id: `t-share-${posts.length}`,
            anchor: { kind: "note" },
            version: 1,
            status: "open",
            resolvedBy: null,
            resolvedAt: null,
            createdAt: "2026-11-05T10:00:00Z",
            comments: [
              {
                id: `c-share-${posts.length}`,
                body: body.body,
                author: { kind: "user", id: "owner", name: "Leo", me: true },
                createdAt: "2026-11-05T10:00:00Z",
                editedAt: null,
                typed: true,
                can: { edit: true, delete: true },
                people: [DANA],
              },
            ],
          },
          { status: 201 },
        );
      }),
    );

    mount(viewerPath(OWNED));
    const c = await col();
    const b = await within(c).findByRole("textbox", {
      name: "Comment on the whole page",
    });
    fireEvent.focus(b);

    // 1. Share as commenter
    type(b, "@dana");
    const opt = await screen.findByRole("option", {
      name: /Dana Whitfield/,
    });
    expect(opt).toHaveTextContent("Can't see this page");
    fireEvent.mouseDown(opt);
    expect(within(c).queryByText(/Will notify/)).toBeNull();
    fireEvent.click(within(c).getByRole("button", { name: "Comment" }));
    expect(posts).toHaveLength(0);
    expect(
      await within(c).findByText("Share with Dana Whitfield?"),
    ).toBeTruthy();
    expect(
      within(c).getByRole("button", { name: "Share as commenter" }),
    ).toBeTruthy();
    expect(
      within(c).getByRole("button", { name: "Share as viewer" }),
    ).toBeTruthy();
    expect(
      within(c).getByRole("button", { name: "Mention without sharing" }),
    ).toBeTruthy();
    fireEvent.click(
      within(c).getByRole("button", { name: "Share as commenter" }),
    );
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]).toMatchObject({
      people: [DANA.id],
      sharePeople: "commenter",
    });
    // Flat shelf keeps the draft until the POST response settles.
    await waitFor(() => expect(b).toHaveValue(""));

    // 2. Share as viewer
    type(b, "@dana");
    fireEvent.mouseDown(
      await screen.findByRole("option", { name: /Dana Whitfield/ }),
    );
    fireEvent.click(within(c).getByRole("button", { name: "Comment" }));
    fireEvent.click(
      await within(c).findByRole("button", { name: "Share as viewer" }),
    );
    await waitFor(() => expect(posts).toHaveLength(2));
    expect(posts[1]).toMatchObject({
      people: [DANA.id],
      sharePeople: "viewer",
    });
    await waitFor(() => expect(b).toHaveValue(""));

    // 3. Mention without sharing
    type(b, "@dana");
    fireEvent.mouseDown(
      await screen.findByRole("option", { name: /Dana Whitfield/ }),
    );
    fireEvent.click(within(c).getByRole("button", { name: "Comment" }));
    fireEvent.click(
      await within(c).findByRole("button", { name: "Mention without sharing" }),
    );
    await waitFor(() => expect(posts).toHaveLength(3));
    expect(posts[2]).toMatchObject({ people: [DANA.id] });
    expect(posts[2]).not.toHaveProperty("sharePeople");
  });

  it("commenter (cannot share) sees 'Can't see this page', gets the ask-the-owner note, and posts without sharePeople", async () => {
    serve([]);
    const nonReader = { ...DANA, canRead: false as const };
    const posts: unknown[] = [];
    const base = fixtures.artifacts.find((a) => a.id === OWNED);
    server.use(
      http.get(`*${R.artifact(OWNED)}`, () =>
        HttpResponse.json({
          ...base,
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
      http.post(CAND, () => HttpResponse.json({ items: [nonReader] })),
      http.post(`*${R.comments(OWNED)}`, async ({ request }) => {
        const body = (await request.json()) as { body: string };
        posts.push(body);
        return HttpResponse.json(
          {
            id: "t-com-unshared",
            anchor: { kind: "note" },
            version: 1,
            status: "open",
            resolvedBy: null,
            resolvedAt: null,
            createdAt: "2026-11-05T10:00:00Z",
            comments: [
              {
                id: "c-com-unshared",
                body: body.body,
                author: { kind: "user", id: "com", name: "Leo", me: true },
                createdAt: "2026-11-05T10:00:00Z",
                editedAt: null,
                typed: true,
                can: { edit: true, delete: true },
                people: [DANA],
                notice:
                  "Dana Whitfield can't see this page. Ask the owner to share it.",
              },
            ],
          },
          { status: 201 },
        );
      }),
    );

    mount(viewerPath(OWNED));
    const c = await col();
    const b = await within(c).findByRole("textbox", {
      name: "Comment on the whole page",
    });
    fireEvent.focus(b);
    type(b, "@dana");
    const opt = await screen.findByRole("option", {
      name: /Dana Whitfield/,
    });
    expect(opt).toHaveTextContent("Can't see this page");
    fireEvent.mouseDown(opt);
    expect(
      within(c).getByText(
        "Dana Whitfield can't see this page. Ask the owner to share it.",
      ),
    ).toBeTruthy();
    fireEvent.click(within(c).getByRole("button", { name: "Comment" }));
    expect(within(c).queryByText("Share with Dana Whitfield?")).toBeNull();
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]).toMatchObject({ people: [DANA.id] });
    expect(posts[0]).not.toHaveProperty("sharePeople");
  });

  it("#3432: bare @ suggests people immediately without typing, caches per page/thread, and preserves Can't see this page for mentioned thread non-readers", async () => {
    const emptyQueries: { q: string; threadId?: string }[] = [];
    const narrowedQueries: string[] = [];
    const nonReader = { ...DANIELLE, canRead: false };
    const threadPerson = {
      kind: "user" as const,
      id: "usr_thread",
      name: "Sam Thread",
      me: false,
    };
    const mentionedNonReader = {
      kind: "user" as const,
      id: "usr_zzzoe",
      name: "E2E zzzoe",
      me: false,
    };
    serve();
    server.use(
      http.get(`*${R.comments(OWNED)}`, () =>
        HttpResponse.json({
          threads: [
            {
              id: "t-bare-1",
              anchor: { kind: "note" },
              version: 1,
              status: "open",
              resolvedBy: null,
              resolvedAt: null,
              createdAt: "2026-11-05T10:00:00Z",
              comments: [
                {
                  id: "c-bare-1",
                  body: "Checking bare @ in reply with @zzzoe",
                  author: threadPerson,
                  people: [mentionedNonReader],
                  createdAt: "2026-11-05T10:00:00Z",
                  editedAt: null,
                  typed: true,
                  can: { edit: false, delete: false },
                },
              ],
            },
          ],
          open: 1,
          truncated: false,
        }),
      ),
      http.post(CAND, async ({ request }) => {
        const body = (await request.json()) as { q: string; threadId?: string };
        if (body.q === "") {
          emptyQueries.push(body);
          if (body.threadId === "t-bare-1") {
            return HttpResponse.json({
              items: [
                { ...threadPerson, canRead: true },
                { ...mentionedNonReader, canRead: false },
                DANA,
                nonReader,
              ],
            });
          }
          return HttpResponse.json({ items: [DANA, nonReader] });
        }
        narrowedQueries.push(body.q);
        return HttpResponse.json({
          items: [DANA, nonReader].filter((p) =>
            p.name.toLowerCase().includes(body.q.toLowerCase()),
          ),
        });
      }),
    );

    mount(viewerPath(OWNED));
    const c = await col();
    const wholeBox = await within(c).findByRole("textbox", {
      name: "Comment on the whole page",
    });
    fireEvent.focus(wholeBox);
    type(wholeBox, "@");

    // Bare @ shows people immediately (with "Can't see this page" for non-readers)
    const danaOpt = await screen.findByRole("option", {
      name: /Dana Whitfield/,
    });
    const danielleOpt = await screen.findByRole("option", {
      name: /Danielle Okafor/,
    });
    expect(danaOpt).toBeTruthy();
    expect(danielleOpt).toHaveTextContent("Can't see this page");
    expect(emptyQueries).toEqual([{ q: "" }]);

    // Typing still narrows
    type(wholeBox, "@danielle");
    await waitFor(() => expect(narrowedQueries).toContain("danielle"));
    await waitFor(() =>
      expect(
        screen.queryByRole("option", { name: /Dana Whitfield/ }),
      ).toBeNull(),
    );
    expect(
      screen.getByRole("option", { name: /Danielle Okafor/ }),
    ).toBeTruthy();

    // Reopening bare @ on whole page reuses the per-page cache
    type(wholeBox, "@");
    await screen.findByRole("option", { name: /Dana Whitfield/ });
    expect(emptyQueries).toEqual([{ q: "" }]);
    type(wholeBox, "");

    // Open reply box in thread t-bare-1 and type bare @:
    // server supplies thread participants with authoritative canRead (including Can't see this page for E2E zzzoe)
    fireEvent.click(within(c).getByRole("button", { name: "Reply" }));
    const replyBox = await within(c).findByRole("textbox", { name: "Reply" });
    fireEvent.focus(replyBox);
    type(replyBox, "@");
    await screen.findByRole("option", { name: /Sam Thread/ });
    const zzzoeOpt = await screen.findByRole("option", {
      name: /E2E zzzoe/,
    });
    expect(zzzoeOpt).toHaveTextContent("Can't see this page");
    const opts = screen
      .getAllByRole("option")
      .map((el) => el.textContent ?? "");
    const samIdx = opts.findIndex((t) => t.includes("Sam Thread"));
    const zzzoeIdx = opts.findIndex((t) => t.includes("E2E zzzoe"));
    const danaIdx = opts.findIndex((t) => t.includes("Dana Whitfield"));
    expect(samIdx).toBeGreaterThanOrEqual(0);
    expect(zzzoeIdx).toBeGreaterThan(samIdx);
    expect(danaIdx).toBeGreaterThan(zzzoeIdx);
    expect(emptyQueries).toEqual([{ q: "" }, { q: "", threadId: "t-bare-1" }]);

    // Reopening bare @ in the same thread reuses the cached thread result
    type(replyBox, "");
    type(replyBox, "@");
    await screen.findByRole("option", { name: /E2E zzzoe/ });
    expect(emptyQueries).toEqual([{ q: "" }, { q: "", threadId: "t-bare-1" }]);
  });
});

describe("#3942 who-is-notified recipient logic", () => {
  const PABLO = {
    kind: "user",
    id: "usr_pablo",
    name: "pablo.reyes@mit.edu",
    me: false,
    invited: true,
    canRead: true,
  };
  const trigger = () =>
    document.querySelector<HTMLElement>("[data-notify-trigger]") as HTMLElement;
  const notifyItem = (name: RegExp) =>
    within(screen.getByRole("menu")).getByRole("menuitemcheckbox", {
      name,
    });

  it("a readable invited person is tickable and enabled (by email, not signed in)", async () => {
    serve();
    server.use(http.post(CAND, () => HttpResponse.json({ items: [PABLO] })));
    mount(viewerPath(OWNED));
    const c = await col();
    const b = await within(c).findByRole("textbox", {
      name: "Comment on the whole page",
    });
    fireEvent.focus(b);
    type(b, "@pablo");
    const opt = await screen.findByRole("option", {
      name: /pablo\.reyes@mit\.edu/i,
    });
    fireEvent.mouseDown(opt);
    await waitFor(() => expect(b).toHaveValue("@Member "));
    expect(c).not.toHaveTextContent(PABLO.name);
    fireEvent.pointerDown(trigger(), { button: 0, pointerType: "mouse" });
    const item = await waitFor(() => notifyItem(/pablo\.reyes@mit\.edu/i));
    expect(item.getAttribute("aria-checked")).toBe("true");
    expect(item.getAttribute("aria-disabled")).not.toBe("true");
    expect(item).toHaveTextContent("by email, not signed in");
  });

  it("clears mentionExcluded on submit: an unticked mention is ticked again next comment", async () => {
    const all = calls("POST");
    const posts = {
      get list() {
        return all.filter((c) => c.path === R.comments(OWNED));
      },
    };
    serve();
    server.use(http.post(CAND, () => HttpResponse.json({ items: [DANA] })));
    mount(viewerPath(OWNED));
    const c = await col();
    const b = await within(c).findByRole("textbox", {
      name: "Comment on the whole page",
    });
    fireEvent.focus(b);
    type(b, "@OA Design and @dana");
    const opt = await screen.findByRole("option", {
      name: /Dana Whitfield/,
    });
    fireEvent.mouseDown(opt);
    await waitFor(() =>
      expect(b).toHaveValue("@OA Design and @Dana Whitfield "),
    );
    // Untick the agent.
    fireEvent.pointerDown(trigger(), { button: 0, pointerType: "mouse" });
    const design = await waitFor(() => notifyItem(/OA Design/));
    expect(design.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(design);
    expect(design.getAttribute("aria-checked")).toBe("false");
    fireEvent.keyDown(document.body, { key: "Escape" });
    // Post: the unticked agent is not in mentions.
    fireEvent.click(await within(c).findByRole("button", { name: "Comment" }));
    await waitFor(() => expect(posts.list.length).toBeGreaterThan(0));
    expect(posts.list[0]?.body).toMatchObject({ people: [DANA.id] });
    expect(posts.list[0]?.body).not.toHaveProperty("mentions", [
      { key: "agent:design" },
    ]);
    // The post lands, the box clears, and the exclusion resets.
    await waitFor(() => expect(b).toHaveValue(""));
    await settle(0);
    // The next comment starts fresh: the same mention is ticked again.
    type(b, "@OA Design again");
    await waitFor(() => expect(trigger()).not.toBeNull());
    fireEvent.pointerDown(trigger(), { button: 0, pointerType: "mouse" });
    const again = await waitFor(() => notifyItem(/OA Design/));
    expect(again.getAttribute("aria-checked")).toBe("true");
  });
});
