// #3974: caret placement, single trailing space, and mirror weight parity after @-mention insertion.
import { type ArtifactAgent, R, viewerPath } from "@oa/shared";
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
import { MentionMirror } from "../src/viewer/comments/MentionMirror";
import { installHarness, mount, server } from "./harness";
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

const AGENTS: ArtifactAgent[] = [
  { key: "role:product", name: "OA Product", online: true, state: "online" },
  { key: "agent:manager", name: "Manager", online: true, state: "online" },
];
const PEOPLE = [
  {
    kind: "user" as const,
    id: "usr_leo",
    name: "Leo Urbina",
    handle: "leo",
    me: false,
    canRead: true,
  },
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
  server.use(
    http.get(`*${R.artifactAgents(OWNED)}`, () => HttpResponse.json(AGENTS)),
    http.post(`*${R.artifactMentionCandidates(OWNED)}`, async ({ request }) => {
      const { q } = (await request.json()) as { q: string };
      const needle = q.trim().toLowerCase();
      const items =
        needle === ""
          ? PEOPLE
          : PEOPLE.filter(
              (p) =>
                p.handle.toLowerCase().includes(needle) ||
                p.name.toLowerCase().includes(needle),
            );
      return HttpResponse.json({ items });
    }),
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

const openCol = async () => {
  await hello();
  const btn = await screen.findByRole("button", { name: /^Comments/ });
  if (!screen.queryByRole("complementary", { name: "Comments" }))
    fireEvent.click(btn);
  return screen.findByRole("complementary", { name: "Comments" });
};

/** Simulate typing `chunk` at the textarea's current selectionStart/selectionEnd. */
function insertAtCaret(el: HTMLTextAreaElement, chunk: string) {
  const start = el.selectionStart;
  const end = el.selectionEnd;
  const next = el.value.slice(0, start) + chunk + el.value.slice(end);
  const pos = start + chunk.length;
  fireEvent.change(el, {
    target: { value: next, selectionStart: pos, selectionEnd: pos },
  });
}

describe("comment composer @-mention cursor and trailing space (#3974)", () => {
  it("Enter-to-select multi-word agent at end of text lands caret after single space and continues typing cleanly", async () => {
    mount(viewerPath(OWNED));
    const c = await openCol();
    const box = (await within(c).findByRole("textbox", {
      name: "Comment on the whole page",
    })) as HTMLTextAreaElement;
    box.focus();
    fireEvent.focus(box);
    fireEvent.change(box, {
      target: { value: "Check @OA P", selectionStart: 11, selectionEnd: 11 },
    });
    const menu = await within(c).findByRole("listbox");
    expect(
      within(menu).getByRole("option", { name: /OA Product/ }),
    ).toBeTruthy();

    fireEvent.keyDown(box, { key: "Enter" });
    expect(box.value).toBe("Check @OA Product ");
    expect(box.selectionStart).toBe(18);
    expect(box.selectionEnd).toBe(18);

    insertAtCaret(box, "please");
    expect(box.value).toBe("Check @OA Product please");
    expect(box.selectionStart).toBe(24);
    expect(box.selectionEnd).toBe(24);
  });

  it("click-to-select single-word agent and person at end of text preserves caret", async () => {
    mount(viewerPath(OWNED));
    const c = await openCol();
    const box = (await within(c).findByRole("textbox", {
      name: "Comment on the whole page",
    })) as HTMLTextAreaElement;
    box.focus();
    fireEvent.focus(box);

    fireEvent.change(box, {
      target: { value: "@Man", selectionStart: 4, selectionEnd: 4 },
    });
    const menu1 = await within(c).findByRole("listbox");
    fireEvent.mouseDown(
      within(menu1).getByRole("option", { name: /@Manager/ }),
    );
    expect(box.value).toBe("@Manager ");
    expect(box.selectionStart).toBe(9);
    expect(box.selectionEnd).toBe(9);

    insertAtCaret(box, "and @");
    const menu2 = await within(c).findByRole("listbox");
    const leoOpt = await within(menu2).findByRole("option", { name: /@leo/ });
    fireEvent.mouseDown(leoOpt);
    expect(box.value).toBe("@Manager and @leo ");
    expect(box.selectionStart).toBe(18);
    expect(box.selectionEnd).toBe(18);

    insertAtCaret(box, "look");
    expect(box.value).toBe("@Manager and @leo look");
    expect(box.selectionStart).toBe(22);
    expect(box.selectionEnd).toBe(22);
  });

  it("mid-sentence insertion reuses an existing following space (no double space) and lands caret after it", async () => {
    mount(viewerPath(OWNED));
    const c = await openCol();
    const box = (await within(c).findByRole("textbox", {
      name: "Comment on the whole page",
    })) as HTMLTextAreaElement;
    box.focus();
    fireEvent.focus(box);
    fireEvent.change(box, {
      target: {
        value: "Also noticed @OA P that it works",
        selectionStart: 18,
        selectionEnd: 18,
      },
    });
    const menu = await within(c).findByRole("listbox");
    fireEvent.mouseDown(
      within(menu).getByRole("option", { name: /OA Product/ }),
    );
    expect(box.value).toBe("Also noticed @OA Product that it works");
    expect(box.selectionStart).toBe(25);
    expect(box.selectionEnd).toBe(25);

    insertAtCaret(box, "now ");
    expect(box.value).toBe("Also noticed @OA Product now that it works");
    expect(box.selectionStart).toBe(29);
    expect(box.selectionEnd).toBe(29);
  });

  it("collapses multiple existing spaces after caret to a single trailing space and preserves newlines", async () => {
    mount(viewerPath(OWNED));
    const c = await openCol();
    const box = (await within(c).findByRole("textbox", {
      name: "Comment on the whole page",
    })) as HTMLTextAreaElement;
    box.focus();
    fireEvent.focus(box);

    fireEvent.change(box, {
      target: {
        value: "@Man  tomorrow",
        selectionStart: 4,
        selectionEnd: 4,
      },
    });
    await within(c).findByRole("listbox");
    fireEvent.keyDown(box, { key: "Enter" });
    expect(within(c).queryByRole("listbox")).toBeNull();
    expect(box.value).toBe("@Manager tomorrow");
    expect(box.selectionStart).toBe(9);
    expect(box.selectionEnd).toBe(9);

    insertAtCaret(box, "by ");
    expect(box.value).toBe("@Manager by tomorrow");
    expect(box.selectionStart).toBe(12);
    expect(box.selectionEnd).toBe(12);

    // Leading newline after caret is preserved.
    fireEvent.change(box, {
      target: {
        value: "@Man\ntomorrow",
        selectionStart: 4,
        selectionEnd: 4,
      },
    });
    await within(c).findByRole("listbox");
    fireEvent.keyDown(box, { key: "Enter" });
    expect(box.value).toBe("@Manager \ntomorrow");
    expect(box.selectionStart).toBe(9);
    expect(box.selectionEnd).toBe(9);
  });

  it("reply composer mid-sentence insertion via Enter avoids double space and preserves caret", async () => {
    const now = new Date().toISOString();
    server.use(
      http.get(`*${R.comments(OWNED)}`, () =>
        HttpResponse.json({
          threads: [
            {
              id: "t-reply-3974",
              anchor: { kind: "note" },
              version: 1,
              status: "open",
              resolvedBy: null,
              resolvedAt: null,
              createdAt: now,
              comments: [
                {
                  id: "c-reply-3974",
                  body: "Opening note",
                  author: { kind: "user", id: "u1", name: "Alex", me: false },
                  createdAt: now,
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
    );
    mount(viewerPath(OWNED));
    const c = await openCol();
    fireEvent.click(await within(c).findByRole("button", { name: "Reply" }));
    const replyBox = (await within(c).findByRole("textbox", {
      name: "Reply",
    })) as HTMLTextAreaElement;
    replyBox.focus();
    fireEvent.focus(replyBox);
    fireEvent.change(replyBox, {
      target: {
        value: "Ping @Man about this",
        selectionStart: 9,
        selectionEnd: 9,
      },
    });
    const menu = await within(c).findByRole("listbox");
    expect(within(menu).getByRole("option", { name: /@Manager/ })).toBeTruthy();

    fireEvent.keyDown(replyBox, { key: "Enter" });
    expect(replyBox.value).toBe("Ping @Manager about this");
    expect(replyBox.selectionStart).toBe(14);
    expect(replyBox.selectionEnd).toBe(14);
  });

  it("MentionMirror keeps pill font weight equal to textarea (no font-semibold) and transparent border", () => {
    const ta = document.createElement("textarea");
    document.body.append(ta);
    const { container } = render(
      <MentionMirror
        field={{ current: ta }}
        text="@OA Product hello"
        agents={AGENTS}
      />,
    );
    const mirror = container.querySelector("[data-oa-mirror]");
    const pill = container.querySelector("[data-oa-pill]");
    expect(mirror?.className).toContain("border-transparent");
    expect(pill?.className).not.toMatch(/\bfont-semibold\b/);
    ta.remove();
  });
});
