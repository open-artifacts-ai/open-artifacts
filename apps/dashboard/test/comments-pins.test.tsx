import { R, VIEWER_TOP_NAV_V2_FLAG, viewerPath } from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import {
  act,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fullPath } from "../src/viewer/paths";
import { installClock } from "./clock";
import { calls, installHarness, mount, server, wait } from "./harness";

type Opts = {
  iframe: HTMLIFrameElement;
  url: string;
  onHello: () => void;
  onInteracted: () => void;
  onCommentSelect: (a: unknown) => void;
  onCommentPositions: (p: unknown[], ghost?: { x: number; y: number }) => void;
  onCommentOpen: (id: string) => void;
  onCommentEscape: () => void;
  onCommentPin: (
    p: { x: number; y: number; page?: number },
    at?: { x: number; y: number },
  ) => void;
};
const opts: Opts[] = [];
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
installClock();

const OWNED = (
  fixtures.artifacts.find((a) => a.title === "Landing page") as { id: string }
).id;

const viewport = (width: number, coarse = false) => {
  vi.spyOn(window, "matchMedia").mockImplementation(
    (q: string) =>
      ({
        matches:
          q === "(pointer: coarse)"
            ? coarse
            : q === "(min-width: 960px)"
              ? width >= 960
              : q === "(max-width: 600px)"
                ? width <= 600
                : q === "(width < 640px)" && width < 640,
        media: q,
        addEventListener: () => {},
        removeEventListener: () => {},
      }) as unknown as MediaQueryList,
  );
};
const hello = async () => {
  await waitFor(() => expect(opts.length).toBeGreaterThan(0));
  await act(async () => opts.at(-1)?.onHello());
};
/** The column starts closed (#1731): open it with the Comments button. */
const col = async () => {
  const b = await screen.findByRole("button", { name: /^Comments/ });
  if (!screen.queryByRole("complementary", { name: "Comments" }))
    fireEvent.click(b);
  return screen.findByRole("complementary", { name: "Comments" });
};

type Pin = { x: number; y: number; page?: number };
const onPin = (p: Pin) => act(async () => opts.at(-1)?.onCommentPin(p));

const CAN = {
  edit: true,
  share: true,
  setVisibility: true,
  delete: true,
  transfer: false,
  move: false,
  dataWrite: true,
};

const H1 = "a".repeat(64);
const H2 = "b".repeat(64);

const pinThread = (id: string, n: number, hash: string | null) => ({
  id,
  anchor: { kind: "pin", version: 2, x: 0.25, y: 0.5, contentHash: hash },
  version: 2,
  status: "open",
  resolvedBy: null,
  resolvedAt: null,
  createdAt: `2026-11-05T10:0${n}:00Z`,
  comments: [
    {
      id: `c${id}`,
      body: `note ${id}`,
      author: { kind: "guest", name: "Guest", me: false },
      createdAt: `2026-11-05T10:0${n}:00Z`,
      editedAt: null,
      typed: false,
      can: { edit: false, delete: false },
    },
  ],
});

/** OWNED as an image (or pdf) artifact whose shown version has this hash. */
function asFormat(
  format: "image" | "pdf" | "html",
  hash: string | null,
  o: { comment?: boolean; threads?: unknown[] } = {},
) {
  const art = fixtures.artifacts.find((a) => a.id === OWNED);
  const ver = fixtures.versions[OWNED]?.[0];
  server.use(
    http.get(`*${R.artifact(OWNED)}`, () =>
      HttpResponse.json({
        ...art,
        format,
        ...(o.comment === false ? { can: { ...CAN, comment: false } } : {}),
      }),
    ),
    http.get(`*${R.versions(OWNED)}`, () =>
      HttpResponse.json([{ ...ver, format, contentHash: hash }]),
    ),
    http.get(`*${R.comments(OWNED)}`, () =>
      HttpResponse.json({
        threads: o.threads ?? [],
        open: (o.threads ?? []).length,
        truncated: false,
      }),
    ),
  );
}

beforeEach(() => {
  opts.length = 0;
  setMode.mockClear();
  setComments.mockClear();
  focus.mockClear();
  viewport(1280);
});
afterEach(() => vi.restoreAllMocks());

const tool = (name: string) => screen.findByRole("button", { name });

describe("a pin whose page changed reaches the frame (#1657)", () => {
  it("the shell sends changed:true for a pin stamped with another version's hash", async () => {
    asFormat("image", H2, { threads: [pinThread("p1", 1, H1)] });
    mount(viewerPath(OWNED));
    await col();
    await hello();
    await waitFor(() => {
      const sent = setComments.mock.calls.at(-1)?.[0] as
        | { id: string; changed?: boolean }[]
        | undefined;
      expect(sent?.find((t) => t.id === "p1")?.changed).toBe(true);
    });
  });

  it("and sends no flag when the pin's hash is the shown version's", async () => {
    asFormat("image", H1, { threads: [pinThread("p1", 1, H1)] });
    mount(viewerPath(OWNED));
    await col();
    await hello();
    await waitFor(() => {
      const sent = setComments.mock.calls.at(-1)?.[0] as
        | { id: string; changed?: boolean }[]
        | undefined;
      expect(sent?.find((t) => t.id === "p1")).not.toHaveProperty("changed");
    });
  });
});

describe("comments: pins on images and pdfs (#1490)", () => {
  it("#4375: an image is always in Pin mode with no Select/Pin toggle", async () => {
    asFormat("image", H1);
    mount(viewerPath(OWNED));
    await col();
    await hello();
    // #4375: images are always-on pin — no Select/Pin toggle.
    expect(screen.queryByRole("button", { name: "Pin" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Select" })).toBeNull();
    // The bridge receives pin mode.
    await waitFor(() => expect(setMode).toHaveBeenLastCalledWith("pin"));
    // Esc does NOT leave pin mode for images (it's not a "chosen" mode).
    fireEvent.keyDown(document.body, { key: "Escape" });
    await wait(30);
    await waitFor(() => expect(setMode).toHaveBeenLastCalledWith("pin"));
  });

  it("a pdf opens in Select mode (#1657)", async () => {
    asFormat("pdf", H1);
    mount(viewerPath(OWNED));
    await col();
    await hello();
    expect(await tool("Select")).toHaveAttribute("aria-pressed", "true");
    expect(screen.queryByText("Click where you want to comment")).toBeNull();
  });

  it("#4375: keeps a cue on the page when pin mode is always-on and the column is closed", async () => {
    asFormat("image", H1);
    mount(viewerPath(OWNED));
    await col();
    await hello();
    // The column shows the pin hint.
    expect(
      await screen.findByText("Click where you want to comment"),
    ).toBeInTheDocument();
    // Close the column; the bar still shows the cue.
    fireEvent.click(screen.getByRole("button", { name: /^Comments/ }));
    await waitFor(() =>
      expect(
        screen.queryByRole("complementary", { name: "Comments" }),
      ).toBeNull(),
    );
    const bar = (
      await screen.findByText("Click where you want to comment")
    ).closest("[role=status]") as HTMLElement;
    expect(
      within(bar).getByText("Click where you want to comment"),
    ).toBeInTheDocument();
    // #4375: the bar has no Select button for images.
    expect(within(bar).queryByRole("button", { name: "Select" })).toBeNull();
  });

  it("#4375: says Tap on a touch screen for images (always-on pin)", async () => {
    asFormat("image", H1);
    viewport(1280, true);
    mount(viewerPath(OWNED));
    await col();
    await hello();
    expect(
      await screen.findByText("Tap where you want to comment"),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Esc to cancel/)).toBeNull();
  });

  it("the frame's Esc (comment.escape) leaves pin mode", async () => {
    asFormat("pdf", H1);
    mount(viewerPath(OWNED));
    await col();
    fireEvent.click(await tool("Pin"));
    await waitFor(() => expect(setMode).toHaveBeenLastCalledWith("pin"));
    await act(async () => opts.at(-1)?.onCommentEscape());
    await waitFor(() => expect(setMode).toHaveBeenLastCalledWith("select"));
  });

  it("a forged comment.escape outside pin mode does nothing", async () => {
    asFormat("pdf", H1);
    mount(viewerPath(OWNED));
    await col();
    setMode.mockClear();
    await act(async () => opts.at(-1)?.onCommentEscape());
    expect(screen.getByRole("button", { name: "Select" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  });

  it("in full screen, the first Esc leaves pin mode and the second leaves full screen", async () => {
    asFormat("pdf", H1);
    viewport(1280);
    const router = mount(fullPath(OWNED));
    fireEvent.click(await screen.findByRole("button", { name: /^Comments/ }));
    const sheet = await screen.findByRole("dialog", { name: "Comments" });
    fireEvent.click(within(sheet).getByRole("button", { name: "Pin" }));
    await waitFor(() => expect(setMode).toHaveBeenLastCalledWith("pin"));
    fireEvent.keyDown(document.body, { key: "Escape" });
    await waitFor(() => expect(setMode).toHaveBeenLastCalledWith("select"));
    await wait(30);
    expect(router.state.location.pathname).toBe(fullPath(OWNED));
    fireEvent.keyDown(document.body, { key: "Escape" });
    await waitFor(() =>
      expect(router.state.location.pathname).toBe(viewerPath(OWNED)),
    );
  });

  it("#4375: an image stays in pin mode after placing a pin (no fallback to Select)", async () => {
    asFormat("image", H1);
    mount(viewerPath(OWNED));
    await col();
    await hello();
    await onPin({ x: 0.25, y: 0.75 });
    await screen.findByRole("textbox", { name: "Add a comment" });
    // #4375: images never fall back to Select — still pin mode.
    await waitFor(() => expect(setMode).toHaveBeenLastCalledWith("pin"));
    // No Select/Pin toggle visible.
    expect(screen.queryByRole("button", { name: "Pin" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Select" })).toBeNull();
  });

  it("Esc in a text field, an IME or a modal does not leave a chosen pin mode (#1698)", async () => {
    asFormat("pdf", H1);
    mount(viewerPath(OWNED));
    const c = await col();
    fireEvent.click(await tool("Pin"));
    await waitFor(() => expect(setMode).toHaveBeenLastCalledWith("pin"));
    setMode.mockClear();
    const box = within(c).getByRole("textbox", {
      name: "Comment on the whole page",
    });
    fireEvent.keyDown(box, { key: "Escape" });
    fireEvent.keyDown(document.body, { key: "Escape", isComposing: true });
    const modal = document.createElement("div");
    modal.setAttribute("aria-modal", "true");
    const inside = document.createElement("button");
    modal.append(inside);
    document.body.append(modal);
    inside.focus();
    fireEvent.keyDown(inside, { key: "Escape" });
    const radix = document.createElement("div");
    radix.setAttribute("role", "dialog");
    radix.setAttribute("data-state", "open");
    const inRadix = document.createElement("button");
    radix.append(inRadix);
    document.body.append(radix);
    fireEvent.keyDown(inRadix, { key: "Escape" });
    expect(setMode).not.toHaveBeenCalledWith("select");
    radix.remove();
    expect(await tool("Pin")).toHaveAttribute("aria-pressed", "true");
    modal.remove();
    fireEvent.keyDown(document.body, { key: "Escape" });
    await waitFor(() => expect(setMode).toHaveBeenLastCalledWith("select"));
  });

  it("#4375: a comment.pin on an image is always accepted (always-on pin mode)", async () => {
    asFormat("image", H1);
    mount(viewerPath(OWNED));
    await col();
    await hello();
    await onPin({ x: 0.5, y: 0.5 });
    expect(
      await screen.findByRole("textbox", { name: "Add a comment" }),
    ).toBeInTheDocument();
  });

  it("#4375: in full screen on an image, Esc closes full screen (always-on pin, no toggle)", async () => {
    asFormat("image", H1);
    viewport(1280);
    const router = mount(fullPath(OWNED));
    fireEvent.click(await screen.findByRole("button", { name: /^Comments/ }));
    await screen.findByRole("dialog", { name: "Comments" });
    await hello();
    // No Select/Pin toggle in the sheet for images.
    expect(screen.queryByRole("button", { name: "Pin" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Select" })).toBeNull();
    setMode.mockClear();
    fireEvent.keyDown(document.body, { key: "Escape" });
    await waitFor(() =>
      expect(router.state.location.pathname).toBe(viewerPath(OWNED)),
    );
    expect(setMode).not.toHaveBeenCalledWith("select");
  });

  it("in full screen on a pdf, a chosen pin mode takes the first Esc (#1698)", async () => {
    asFormat("pdf", H1);
    viewport(1280);
    const router = mount(fullPath(OWNED));
    fireEvent.click(await screen.findByRole("button", { name: /^Comments/ }));
    const sheet = await screen.findByRole("dialog", { name: "Comments" });
    fireEvent.click(within(sheet).getByRole("button", { name: "Pin" }));
    await waitFor(() => expect(setMode).toHaveBeenLastCalledWith("pin"));
    fireEvent.keyDown(document.body, { key: "Escape" });
    await waitFor(() => expect(setMode).toHaveBeenLastCalledWith("select"));
    await wait(30);
    expect(router.state.location.pathname).toBe(fullPath(OWNED));
    fireEvent.keyDown(document.body, { key: "Escape" });
    await waitFor(() =>
      expect(router.state.location.pathname).toBe(viewerPath(OWNED)),
    );
  });

  it("offers pins on a pdf but not on html", async () => {
    asFormat("pdf", H1);
    mount(viewerPath(OWNED));
    await col();
    expect(await tool("Pin")).toBeInTheDocument();
  });

  it("offers no Pin tool on html", async () => {
    asFormat("html", H1);
    mount(viewerPath(OWNED));
    await col();
    await screen.findByText(/No comments yet/);
    expect(screen.queryByRole("button", { name: "Pin" })).toBeNull();
  });

  it("a comment.pin outside pin mode is ignored (page code can forge it)", async () => {
    asFormat("pdf", H1);
    mount(viewerPath(OWNED));
    await col();
    await onPin({ x: 0.5, y: 0.5 });
    await wait(30);
    expect(screen.queryByRole("textbox", { name: "Add a comment" })).toBeNull();
  });

  it("a comment.pin from a viewer who can't comment is ignored, and they get no tools", async () => {
    asFormat("image", H1, { comment: false });
    mount(viewerPath(OWNED));
    await col();
    await screen.findByText(/No comments yet/);
    expect(screen.queryByRole("button", { name: "Pin" })).toBeNull();
    await onPin({ x: 0.5, y: 0.5 });
    await wait(30);
    expect(screen.queryByRole("textbox", { name: "Add a comment" })).toBeNull();
  });

  it("a placed pin becomes a draft; nothing posts until submit, and the client sends no contentHash", async () => {
    asFormat("image", H1);
    const posts = calls("POST");
    mount(viewerPath(OWNED));
    await col();
    await hello();
    // #4375: images are always in pin mode — no need to click Pin.
    await onPin({ x: 0.25, y: 0.75 });
    const box = await screen.findByRole("textbox", { name: "Add a comment" });
    expect(screen.getByText("New comment")).toBeInTheDocument();
    await wait(30);
    expect(posts).toHaveLength(0);
    fireEvent.change(box, { target: { value: "Here" } });
    fireEvent.click(screen.getByRole("button", { name: "Comment" }));
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]?.body).toMatchObject({
      anchor: { kind: "pin", version: 2, x: 0.25, y: 0.75 },
      body: "Here",
    });
    const sent = posts[0]?.body as { anchor: Record<string, unknown> };
    expect(sent.anchor).not.toHaveProperty("contentHash");
  });

  it("shows a ghost pin at the click while composing, cleared on cancel and on post", async () => {
    asFormat("image", H1);
    mount(viewerPath(OWNED));
    await col();
    await hello();
    const ghost = () =>
      setComments.mock.calls.at(-1)?.[1] as
        | { x: number; y: number }
        | undefined;
    // #4375: images are always in pin mode.
    await onPin({ x: 0.25, y: 0.75 });
    const box = await screen.findByRole("textbox", { name: "Add a comment" });
    await waitFor(() =>
      expect(ghost()).toEqual({
        x: 0.25,
        y: 0.75,
        badge: { initials: expect.any(String) },
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(ghost()).toBeUndefined());
    // Place again and post: the real pin replaces it.
    await onPin({ x: 0.5, y: 0.5 });
    const box2 = await screen.findByRole("textbox", { name: "Add a comment" });
    await waitFor(() => expect(ghost()).toMatchObject({ x: 0.5, y: 0.5 }));
    fireEvent.change(box2, { target: { value: "Here" } });
    fireEvent.click(screen.getByRole("button", { name: "Comment" }));
    await waitFor(() => expect(ghost()).toBeUndefined());
    expect(box).toBeDefined();
  });

  it("labels image pin cards Pinned spot, with no number, and focuses the pin on click", async () => {
    asFormat("image", H1, {
      threads: [pinThread("a", 1, H1), pinThread("b", 2, H1)],
    });
    mount(viewerPath(OWNED));
    const c = await col();
    const labels = await within(c).findAllByText("Pinned spot");
    expect(labels).toHaveLength(2);
    expect(within(c).queryByText(/Pin \d/)).toBeNull();
    // #4375: no Pin button in the column for images (always-on pin).
    expect(within(c).queryByRole("button", { name: "Pin" })).toBeNull();
    const shows = within(c).getAllByRole("button", {
      name: "Show pin in page",
    });
    expect(shows).toHaveLength(2);
    fireEvent.click(shows[1] as HTMLElement);
    await waitFor(() => expect(focus).toHaveBeenCalledWith("b"));
  });

  it("a pdf pin's card says only its page", async () => {
    const t = pinThread("a", 1, H1);
    (t.anchor as { page?: number }).page = 3;
    asFormat("pdf", H1, { threads: [t] });
    mount(viewerPath(OWNED));
    const c = await col();
    expect(await within(c).findByText("Page 3")).toBeInTheDocument();
    expect(within(c).queryByText(/Pin/, { selector: "p" })).toBeNull();
  });

  it("says the image or page changed only when both hashes are known and differ", async () => {
    asFormat("image", H2, { threads: [pinThread("a", 1, H1)] });
    mount(viewerPath(OWNED));
    await col();
    expect(
      await screen.findByText("The image changed since this was placed."),
    ).toBeInTheDocument();
  });

  it("says This file changed on a pdf (the hash covers the whole file)", async () => {
    asFormat("pdf", H2, { threads: [pinThread("a", 1, H1)] });
    mount(viewerPath(OWNED));
    await col();
    expect(
      await screen.findByText("This file changed since this was placed."),
    ).toBeInTheDocument();
  });

  it("says nothing when the hashes match, or the shown version's is unknown", async () => {
    asFormat("image", H1, { threads: [pinThread("a", 1, H1)] });
    mount(viewerPath(OWNED));
    await col();
    await screen.findAllByText("Pinned spot");
    expect(screen.queryByText(/changed since this was placed/)).toBeNull();
  });

  it("says nothing when the pin's own hash is null, even if the version's is known", async () => {
    asFormat("image", H2, { threads: [pinThread("a", 1, null)] });
    mount(viewerPath(OWNED));
    await col();
    await screen.findAllByText("Pinned spot");
    expect(screen.queryByText(/changed since this was placed/)).toBeNull();
  });

  it("says nothing when the shown version has no hash", async () => {
    asFormat("image", null, { threads: [pinThread("a", 1, H1)] });
    mount(viewerPath(OWNED));
    await col();
    await screen.findAllByText("Pinned spot");
    expect(screen.queryByText(/changed since this was placed/)).toBeNull();
  });
});

describe("bubble pins and click-to-comment (#2019)", () => {
  const onPinAt = (p: Pin, at = { x: 300, y: 200 }) =>
    act(async () => opts.at(-1)?.onCommentPin(p, at));
  const threads = () =>
    setComments.mock.calls.at(-1)?.[0] as {
      id: string;
      badge?: {
        initials?: string;
        icon?: string;
        color?: string;
        label?: string;
      };
    }[];

  it("each pin goes to the frame with its author's initials and a name for the button", async () => {
    asFormat("image", H1, { threads: [pinThread("a", 1, H1)] });
    mount(viewerPath(OWNED));
    await hello();
    await waitFor(() =>
      expect(threads()?.[0]?.badge).toEqual({
        initials: "GU",
        label: "Comment by Guest",
      }),
    );
  });

  it("a linked agent's pin carries its face and palette colour", async () => {
    const t = pinThread("a", 1, H1);
    t.comments[0].author = {
      kind: "agent",
      name: "Claude Code",
      linked: true,
      animal: { id: "duck", color: 2 },
      me: false,
    } as never;
    asFormat("image", H1, { threads: [t] });
    mount(viewerPath(OWNED));
    await hello();
    await waitFor(() => expect(threads()?.[0]?.badge?.icon).toBeTruthy());
    const b = threads()[0].badge;
    expect(b?.color).toBe("#2456c4");
    expect(b?.label).toBe("Comment by Claude Code");
    expect(b?.icon).toContain("<");
    expect(b?.icon).not.toContain("<svg");
  });

  it("a signed-out viewer of a public image sees initials or the robot, never a face (#2004)", async () => {
    const art = fixtures.artifacts.find((a) => a.id === OWNED);
    const ver = fixtures.versions[OWNED]?.[0];
    const agent = pinThread("a", 1, H1);
    // What a leaky server would send: the card draws no face without `linked`,
    // and the bubble must not either.
    agent.comments[0].author = {
      kind: "agent",
      name: "Ada's agent",
      linked: true,
      animal: { id: "duck", color: 1 },
      me: false,
    } as never;
    const person = pinThread("b", 2, H1);
    server.use(
      http.get("*/api/v1/me", () =>
        HttpResponse.json(
          { error: { code: "unauthorized", message: "no" } },
          { status: 401 },
        ),
      ),
      http.get(`*${R.artifact(OWNED)}`, () =>
        HttpResponse.json({
          ...art,
          format: "image",
          can: undefined,
          visibility: "public",
          commenters: "everyone",
        }),
      ),
      http.get(`*${R.versions(OWNED)}`, () =>
        HttpResponse.json([{ ...ver, format: "image", contentHash: H1 }]),
      ),
      http.get(`*${R.comments(OWNED)}`, () =>
        HttpResponse.json({
          threads: [agent, person],
          open: 2,
          truncated: false,
        }),
      ),
    );
    mount(viewerPath(OWNED));
    await hello();
    await waitFor(() => expect(threads()?.length).toBe(2));
    const badges = threads().map((t) => t.badge);
    expect(badges[0]).toMatchObject({ dashed: true });
    expect(badges[0]).not.toHaveProperty("color", "#2456c4");
    expect(badges[1]).toMatchObject({ initials: "GU" });
  });

  it("comments on an html page carry no badge", async () => {
    asFormat("html", null, { threads: [pinThread("a", 1, null)] });
    mount(viewerPath(OWNED));
    await hello();
    await waitFor(() => expect(setComments).toHaveBeenCalled());
    const sent = (setComments.mock.calls.at(-1)?.[0] ?? []) as {
      badge?: unknown;
    }[];
    expect(sent.every((t) => t.badge === undefined)).toBe(true);
  });

  it("on a wide screen the box opens beside the flag, not in the list, and the list stays closed", async () => {
    asFormat("image", H1);
    mount(viewerPath(OWNED));
    await hello();
    await tool("Comments");
    await onPinAt({ x: 0.25, y: 0.75 });
    const box = await screen.findByRole("textbox", { name: "Add a comment" });
    const beside = box.closest("[data-pin-beside]");
    expect(beside).not.toBeNull();
    expect(
      screen.queryByRole("complementary", { name: "Comments" }),
    ).toBeNull();
    // It posts the same pin anchor as the list's box does.
    let body: unknown;
    server.use(
      http.post(`*${R.comments(OWNED)}`, async ({ request }) => {
        body = await request.json();
        return HttpResponse.json({}, { status: 201 });
      }),
    );
    fireEvent.change(box, { target: { value: "Here" } });
    fireEvent.click(
      within(beside as HTMLElement).getByRole("button", { name: "Comment" }),
    );
    await waitFor(() => expect(body).toBeDefined());
    expect(body).toMatchObject({
      anchor: { kind: "pin", x: 0.25, y: 0.75 },
      body: "Here",
    });
    await waitFor(() =>
      expect(document.querySelector("[data-pin-beside]")).toBeNull(),
    );
  });

  it("the box beside the flag follows it when the page scrolls (#2386)", async () => {
    // jsdom has no layout: give the frame a size so the box is not clamped to the margin.
    for (const [k, v] of [
      ["clientWidth", 1000],
      ["clientHeight", 800],
    ] as const)
      vi.spyOn(HTMLElement.prototype, k, "get").mockReturnValue(v);
    asFormat("image", H1);
    mount(viewerPath(OWNED));
    await hello();
    await tool("Comments");
    await onPinAt({ x: 0.25, y: 0.75 }, { x: 300, y: 400 });
    const box = await screen.findByRole("textbox", { name: "Add a comment" });
    const beside = () => box.closest("[data-pin-beside]") as HTMLElement;
    const before = Number.parseFloat(beside().style.top);
    // The frame reports the flag 100px higher.
    await act(async () =>
      opts.at(-1)?.onCommentPositions([], { x: 300, y: 300 }),
    );
    await waitFor(() =>
      expect(Number.parseFloat(beside().style.top)).toBe(before - 100),
    );
    // Typed words are kept while it moves.
    fireEvent.change(box, { target: { value: "kept" } });
    await act(async () =>
      opts.at(-1)?.onCommentPositions([], { x: 300, y: 250 }),
    );
    expect((box as HTMLTextAreaElement).value).toBe("kept");
  });

  it("a flag position with no pin box open does nothing (#2386)", async () => {
    asFormat("image", H1);
    mount(viewerPath(OWNED));
    await hello();
    await tool("Comments");
    await act(async () =>
      opts.at(-1)?.onCommentPositions([], { x: 300, y: 300 }),
    );
    expect(document.querySelector("[data-pin-beside]")).toBeNull();
  });

  it("Cancel in the box beside the flag drops the flag", async () => {
    asFormat("image", H1);
    mount(viewerPath(OWNED));
    await hello();
    await onPinAt({ x: 0.5, y: 0.5 });
    await screen.findByRole("textbox", { name: "Add a comment" });
    fireEvent.click(
      within(
        document.querySelector("[data-pin-beside]") as HTMLElement,
      ).getByRole("button", { name: "Cancel" }),
    );
    await waitFor(() =>
      expect(document.querySelector("[data-pin-beside]")).toBeNull(),
    );
    await waitFor(() =>
      expect(setComments.mock.calls.at(-1)?.[1]).toBeUndefined(),
    );
  });

  it("on a phone the flag drops and the box is in the comments sheet", async () => {
    viewport(390, true);
    asFormat("image", H1);
    mount(viewerPath(OWNED));
    await hello();
    await onPinAt({ x: 0.25, y: 0.75 });
    const box = await screen.findByRole("textbox", { name: "Add a comment" });
    expect(box.closest("[data-pin-beside]")).toBeNull();
    expect(box.closest("[role='dialog']")).not.toBeNull();
    expect(document.querySelector("[data-pin-beside]")).toBeNull();
  });

  it.each([
    [390, true],
    [599, false],
    [599, true],
    [600, false],
    [600, true],
    [601, false],
    [601, true],
    [639, true],
    [640, true],
    [1280, true],
  ] as const)(
    "places the image composer at %ipx with top nav v2 %s (#4987)",
    async (width, topNavV2) => {
      viewport(width, width === 390);
      asFormat("image", H1);
      server.use(
        http.get(`*${R.me}`, () =>
          HttpResponse.json({
            ...fixtures.me,
            flags: { ...fixtures.me.flags, [VIEWER_TOP_NAV_V2_FLAG]: topNavV2 },
          }),
        ),
      );
      mount(viewerPath(OWNED));
      await hello();
      await onPinAt({ x: 0.25, y: 0.75 });
      const box = await screen.findByRole("textbox", { name: "Add a comment" });
      expect(box).toHaveFocus();
      if (width < 640) {
        const dialog = width <= 600 && !topNavV2;
        expect(
          box.closest(
            dialog ? '[role="dialog"]' : "aside[aria-label='Side panel']",
          ),
        ).toBeTruthy();
        if (width <= 600) {
          if (dialog) {
            expect(
              box.closest('[role="dialog"][data-sheet-height="pin"]'),
            ).toHaveClass("data-[sheet-height=pin]:h-[34dvh]");
          } else {
            expect(
              box.closest("[data-flat-shelf][data-sheet-height]"),
            ).toBeTruthy();
          }
        } else {
          expect(box.closest("[data-sheet-height]")).toBeNull();
        }
        expect(document.querySelector("[data-pin-beside]")).toBeNull();
      } else {
        expect(box.closest("[data-pin-beside]")).toBeTruthy();
        expect(document.querySelector("[data-flat-shelf]")).toBeNull();
      }
    },
  );

  it("without a click position (an older frame) the box stays in the list", async () => {
    asFormat("image", H1);
    mount(viewerPath(OWNED));
    await hello();
    await col();
    await onPin({ x: 0.25, y: 0.75 });
    const box = await screen.findByRole("textbox", { name: "Add a comment" });
    expect(box.closest("[data-pin-beside]")).toBeNull();
  });
});
