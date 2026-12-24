// #2610 part 2 → #3939: the "who is notified" dropdown replaces the page-agent
// chip. The page agent is a ticked recipient; unticking it sends
// `notifyPageAgent: false`. Signal-based waits only.
import { type Me, R, viewerPath } from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { calls, installHarness, mount, mountHosted, server } from "./harness";

type Opts = {
  iframe: HTMLIFrameElement;
  url: string;
  onHello: () => void;
  onCommentSelect: (a: unknown) => void;
};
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
        commentOnSelection: () => {},
        clearSelection: () => {},
      };
    },
  };
});

installHarness();

const OWNED = (
  fixtures.artifacts.find((a) => a.title === "Landing page") as { id: string }
).id;
const AGENT = {
  key: "agent:0123456789abcdef0123456789abcdef",
  name: "OA Design",
};
/** GET R.artifact with (or without) the page's agent. */
const withPageAgent = (pageAgent: object | null) =>
  http.get(`*${R.artifact(OWNED)}`, () => {
    const a = fixtures.artifacts.find((x) => x.id === OWNED);
    return HttpResponse.json({ ...a, ...(pageAgent ? { pageAgent } : {}) });
  });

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

const col = async () => {
  const b = await screen.findByRole("button", { name: /^Comments/ });
  if (!screen.queryByRole("complementary", { name: "Side panel" }))
    fireEvent.click(b);
  const c = await screen.findByRole("complementary", { name: "Side panel" });
  // Flat shelf keeps the composer collapsed to one line until focused.
  fireEvent.focus(noteBox(c));
  return c;
};
const trigger = () => document.querySelector("[data-notify-trigger]");
const notifyItem = async (name: string) =>
  within(await screen.findByRole("menu")).getByRole("menuitemcheckbox", {
    name: new RegExp(name),
  });
/** POSTs of new threads, read live (calls() fills as requests go). */
const posts = () => {
  const all = calls("POST");
  return {
    get list() {
      return all.filter((c) => c.path === R.comments(OWNED));
    },
  };
};
const noteBox = (c: HTMLElement) =>
  within(c).getByRole("textbox", { name: "Comment on the whole page" });

const AGENTS = [
  { key: "agent:docs", name: "OA Docs", online: true, state: "online" },
  { key: "agent:design", name: "OA Design", online: true, state: "online" },
];
const withAgents = () =>
  http.get(`*${R.artifactAgents(OWNED)}`, () => HttpResponse.json(AGENTS));

describe("the page agent in the who-is-notified dropdown (#3939)", () => {
  it("unticking an explicitly mentioned page agent also opts out of automatic delivery", async () => {
    server.use(
      withAgents(),
      withPageAgent({
        ...AGENT,
        key: "agent:design",
        for: "Ada Lovelace",
        me: true,
      }),
    );
    const p = posts();
    mount(viewerPath(OWNED));
    const c = await col();
    const b = noteBox(c);
    fireEvent.focus(b);
    fireEvent.change(b, { target: { value: "@OA Design please look" } });
    await waitFor(() =>
      expect(c.querySelector("[data-oa-pill]")).toHaveTextContent("@OA Design"),
    );
    fireEvent.pointerDown(trigger() as HTMLElement, {
      button: 0,
      pointerType: "mouse",
    });
    const item = await notifyItem("OA Design");
    expect(screen.getAllByRole("menuitemcheckbox")).toHaveLength(1);
    fireEvent.click(item);
    expect(trigger()).toHaveAccessibleName("No one is notified");
    fireEvent.keyDown(document.body, { key: "Escape" });
    fireEvent.click(within(c).getByRole("button", { name: "Comment" }));
    await waitFor(() =>
      expect(p.list[0]?.body).toMatchObject({
        body: "@OA Design please look",
        notifyPageAgent: false,
      }),
    );
    expect(p.list[0]?.body).not.toHaveProperty("mentions");
  });

  it("an agent @mention replaces the page agent and sends no opt-out", async () => {
    server.use(
      withAgents(),
      withPageAgent({ ...AGENT, for: "Ada Lovelace", me: true }),
    );
    const p = posts();
    mount(viewerPath(OWNED));
    const c = await col();
    await waitFor(() => expect(trigger()).not.toBeNull());
    const b = noteBox(c);
    fireEvent.focus(b);
    fireEvent.change(b, {
      target: { value: "@OA Docs please look", selectionStart: 20 },
    });
    const submit = await within(c).findByRole("button", { name: "Comment" });
    fireEvent.click(submit);
    await waitFor(() => expect(p.list.length).toBeGreaterThan(0));
    expect(p.list[0]?.body).toMatchObject({ body: "@OA Docs please look" });
    expect(p.list[0]?.body).not.toHaveProperty("notifyPageAgent");
  });

  it("shows the page agent ticked, and unticking it opts out", async () => {
    server.use(withPageAgent({ ...AGENT, for: "Ada Lovelace", me: true }));
    const p = posts();
    mount(viewerPath(OWNED));
    const c = await col();
    await waitFor(() => expect(trigger()).not.toBeNull());
    expect(trigger()?.getAttribute("aria-label")).toBe("Who is notified");
    fireEvent.change(noteBox(c), { target: { value: "Quietly" } });
    fireEvent.pointerDown(trigger() as HTMLElement, {
      button: 0,
      pointerType: "mouse",
    });
    const item = await notifyItem("OA Design");
    expect(item.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(item);
    expect(trigger()?.getAttribute("aria-label")).toBe("No one is notified");
    fireEvent.keyDown(document.body, { key: "Escape" });
    const submit = await within(c).findByRole("button", { name: "Comment" });
    fireEvent.click(submit);
    await waitFor(() =>
      expect(p.list[0]?.body).toMatchObject({ notifyPageAgent: false }),
    );
    // The next note starts with the page agent again.
    // Re-focus the collapsed flat-shelf note composer to inspect its trigger
    // rather than the newly created thread's reply composer.
    await waitFor(() =>
      expect((noteBox(c) as HTMLTextAreaElement).value).toBe(""),
    );
    fireEvent.focus(noteBox(c));
    const noteComposer = noteBox(c).closest("[data-oa-composer]");
    await waitFor(() =>
      expect(
        noteComposer
          ?.querySelector("[data-notify-trigger]")
          ?.getAttribute("aria-label"),
      ).toBe("Who is notified"),
    );
  });

  it("shows the page agent's linked animal tile in the trigger", async () => {
    server.use(
      withPageAgent({
        key: "role:EfjbhAUGRURazbuj:0123456789abcdef0123456789abcdef",
        name: "OA Manager L",
        for: "Ada Lovelace",
        me: true,
        linked: true,
        product: "Claude Code",
        animal: { id: "fox", color: 1 },
      }),
    );
    mount(viewerPath(OWNED));
    await col();
    await waitFor(() => expect(trigger()).not.toBeNull());
    const tile = (trigger() as HTMLElement).querySelector<HTMLElement>(
      '[data-avatar="agent"]',
    );
    expect(tile).not.toBeNull();
    expect(tile).toHaveAttribute("data-linked", "true");
    expect(tile).toHaveAttribute("data-animal", "fox");
  });

  it("#3610: while the first note is in flight, its thread already shows the page agent, sending; the body never carries it", async () => {
    let release = () => {};
    const held = new Promise<void>((r) => {
      release = r;
    });
    let stored: object | null = null;
    server.use(
      withPageAgent({ ...AGENT, for: "Ada Lovelace", me: true }),
      // The list the refetch reads: the thread once the server has it.
      http.get(`*${R.comments(OWNED)}`, () =>
        HttpResponse.json({
          threads: stored ? [stored] : [],
          open: stored ? 1 : 0,
          truncated: false,
        }),
      ),
      http.post(`*${R.comments(OWNED)}`, async ({ request }) => {
        await held;
        const b = (await request.json()) as { body: string };
        const c = {
          id: "c-3610",
          body: b.body,
          author: { kind: "user", id: "u", name: "Ada", me: true },
          createdAt: new Date().toISOString(),
          editedAt: null,
          typed: true,
          can: { edit: true, delete: true },
          mentions: [
            {
              ...AGENT,
              delivery: "delivered",
              expiresAt: "2030-01-01T00:00:00.000Z",
            },
          ],
        };
        stored = {
          id: "t-3610",
          anchor: { kind: "note" },
          version: 1,
          status: "open",
          resolvedBy: null,
          resolvedAt: null,
          createdAt: c.createdAt,
          comments: [c],
          agents: [{ ...AGENT, canRemove: true }],
        };
        return HttpResponse.json(stored, { status: 201 });
      }),
    );
    try {
      const p = posts();
      mount(viewerPath(OWNED));
      const c = await col();
      await waitFor(() => expect(trigger()).not.toBeNull());
      fireEvent.change(noteBox(c), { target: { value: "First note" } });
      fireEvent.click(within(c).getByRole("button", { name: "Comment" }));
      await waitFor(() => expect(p.list.length).toBe(1));
      expect(p.list[0]?.body).not.toHaveProperty("pageAgent");
      // In flight: the thread counts the agent (not "LU 1"), and its delivery mark reads sending.
      const pill = await within(c).findByRole("button", {
        name: "1 person and 1 agent in this thread",
      });
      const pending = pill.closest("[data-thread]") as HTMLElement;
      expect(
        within(pending).getByRole("button", { name: "0 of 1 delivered" }),
      ).toBeTruthy();
      expect(
        within(pending).queryByRole("button", { name: "1 of 1 delivered" }),
      ).toBeNull();
      release();
      // Landed: the server's thread replaces it, with the returned delivery.
      const delivered = await within(c).findByRole("button", {
        name: "1 of 1 delivered",
      });
      const landed = delivered.closest("[data-thread]") as HTMLElement;
      expect(
        within(landed).getByRole("button", {
          name: "1 person and 1 agent in this thread",
        }),
      ).toBeTruthy();
      expect(
        within(c).queryByRole("button", { name: "0 of 1 delivered" }),
      ).toBeNull();
    } finally {
      release();
    }
  });

  it("no page-agent recipient without a page agent (a person published it)", async () => {
    const gets = calls("GET");
    server.use(withPageAgent(null));
    mount(viewerPath(OWNED));
    const c = await col();
    noteBox(c);
    await waitFor(() =>
      expect(gets.some((x) => x.path === R.artifact(OWNED))).toBe(true),
    );
    expect(trigger()?.getAttribute("aria-label")).toBe("No one is notified");
  });

  it("no page-agent recipient for a guest, even if the field came", async () => {
    const gets = calls("GET");
    mountHosted(
      viewerPath(OWNED),
      true,
      (m: Me): Me => ({ ...m, user: { ...m.user, role: "guest" } }),
      [withPageAgent({ ...AGENT, for: "Leo Urbina", me: false })],
    );
    await col();
    await waitFor(() =>
      expect(gets.some((x) => x.path === R.artifact(OWNED))).toBe(true),
    );
    expect(trigger()).toBeNull();
  });
});
