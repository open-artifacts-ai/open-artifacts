// #2610 part 2: the box for a new thread shows the page's agent it will
// notify, and ✕ sends notifyPageAgent: false. Signal-based waits only.
import { type Me, R, viewerPath } from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import {
  act,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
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
  if (!screen.queryByRole("complementary", { name: "Comments" }))
    fireEvent.click(b);
  return screen.findByRole("complementary", { name: "Comments" });
};
const chip = () => document.querySelector("[data-notify-chip]");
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

describe("an @mentioned agent replaces the page agent (#2610)", () => {
  it("hides the chip while an agent is mentioned, and sends no opt-out", async () => {
    server.use(
      withAgents(),
      withPageAgent({ ...AGENT, for: "Ada Lovelace", me: true }),
    );
    const p = posts();
    mount(viewerPath(OWNED));
    const c = await col();
    await waitFor(() => expect(chip()).not.toBeNull());
    const b = noteBox(c);
    fireEvent.focus(b);
    await waitFor(() => {
      fireEvent.change(b, {
        target: { value: "@OA Docs please look", selectionStart: 20 },
      });
      expect(chip()).toBeNull();
    });
    // The mention goes, the chip comes back.
    fireEvent.change(b, {
      target: { value: "please look", selectionStart: 11 },
    });
    await waitFor(() => expect(chip()).not.toBeNull());
    fireEvent.change(b, {
      target: { value: "@OA Docs please look", selectionStart: 20 },
    });
    await waitFor(() => expect(chip()).toBeNull());
    fireEvent.click(within(c).getByRole("button", { name: "Comment" }));
    await waitFor(() => expect(p.list.length).toBeGreaterThan(0));
    expect(p.list[0]?.body).toMatchObject({ body: "@OA Docs please look" });
    expect(p.list[0]?.body).not.toHaveProperty("notifyPageAgent");
  });

  it("a removed chip plus an agent mention still sends no opt-out", async () => {
    server.use(
      withAgents(),
      withPageAgent({ ...AGENT, for: "Ada Lovelace", me: true }),
    );
    const p = posts();
    mount(viewerPath(OWNED));
    const c = await col();
    await waitFor(() => expect(chip()).not.toBeNull());
    fireEvent.click(
      within(chip() as HTMLElement).getByRole("button", {
        name: "Stop notifying OA Design",
      }),
    );
    expect(chip()).toBeNull();
    const b = noteBox(c);
    fireEvent.focus(b);
    await waitFor(() => {
      fireEvent.change(b, {
        target: { value: "@OA Docs take a look", selectionStart: 20 },
      });
      expect(
        within(c).getByRole("button", { name: "Remove mention of OA Docs" }),
      ).toBeTruthy();
    });
    fireEvent.click(within(c).getByRole("button", { name: "Comment" }));
    await waitFor(() => expect(p.list.length).toBeGreaterThan(0));
    expect(p.list[0]?.body).not.toHaveProperty("notifyPageAgent");
  });
});

describe("the default page-agent chip (#2610)", () => {
  it("shows Notifying {agent} ✕ on a new note, and sends no opt-out when kept", async () => {
    server.use(withPageAgent({ ...AGENT, for: "Ada Lovelace", me: true }));
    const p = posts();
    mount(viewerPath(OWNED));
    const c = await col();
    await waitFor(() => expect(chip()).not.toBeNull());
    expect(chip()?.textContent).toContain("Notifying");
    expect(chip()?.textContent).toContain("OA Design");
    expect(
      within(chip() as HTMLElement).getByRole("button", {
        name: "Stop notifying OA Design",
      }),
    ).toBeTruthy();
    fireEvent.change(noteBox(c), { target: { value: "Hello" } });
    fireEvent.click(within(c).getByRole("button", { name: "Comment" }));
    await waitFor(() =>
      expect(p.list[0]?.body).toMatchObject({ body: "Hello" }),
    );
    expect(p.list[0]?.body).not.toHaveProperty("notifyPageAgent");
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
      await waitFor(() => expect(chip()).not.toBeNull());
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

  it("#3610: with the chip removed, the in-flight thread shows no agent", async () => {
    let release = () => {};
    const held = new Promise<void>((r) => {
      release = r;
    });
    server.use(
      withPageAgent({ ...AGENT, for: "Ada Lovelace", me: true }),
      http.post(`*${R.comments(OWNED)}`, async () => {
        await held;
        return HttpResponse.json(
          { error: { code: "internal", message: "x" } },
          { status: 500 },
        );
      }),
    );
    const p = posts();
    mount(viewerPath(OWNED));
    const c = await col();
    await waitFor(() => expect(chip()).not.toBeNull());
    fireEvent.click(
      within(chip() as HTMLElement).getByRole("button", {
        name: "Stop notifying OA Design",
      }),
    );
    fireEvent.change(noteBox(c), { target: { value: "Quiet one" } });
    fireEvent.click(within(c).getByRole("button", { name: "Comment" }));
    await waitFor(() => expect(p.list.length).toBe(1));
    try {
      expect(
        await within(c).findByRole("button", {
          name: "1 person in this thread",
        }),
      ).toBeTruthy();
    } finally {
      release();
    }
  });

  it("shows the linked agent's animal tile at chip size (including role-keyed publishers, #3452)", async () => {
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
    await waitFor(() => expect(chip()).not.toBeNull());
    const tile = (chip() as HTMLElement).querySelector<HTMLElement>(
      '[data-avatar="agent"]',
    );
    expect(tile).not.toBeNull();
    expect(tile).toHaveAttribute("data-linked", "true");
    expect(tile).toHaveAttribute("data-animal", "fox");
    expect(tile?.className).toMatch(/\bsize-4\b/);
    expect(tile?.className).not.toMatch(/\bborder-dashed\b/);
  });

  it("falls back to the unlinked bot tile when the page agent is unlinked or has no face", async () => {
    server.use(
      withPageAgent({ ...AGENT, for: "Ada Lovelace", me: true, linked: false }),
    );
    mount(viewerPath(OWNED));
    await col();
    await waitFor(() => expect(chip()).not.toBeNull());
    const tile = (chip() as HTMLElement).querySelector<HTMLElement>(
      '[data-avatar="agent"]',
    );
    expect(tile).not.toBeNull();
    expect(tile).toHaveAttribute("data-linked", "false");
    expect(tile?.className).toMatch(/\bsize-4\b/);
  });

  it("✕ removes it and the thread opts out", async () => {
    server.use(withPageAgent({ ...AGENT, for: "Ada Lovelace", me: true }));
    const p = posts();
    mount(viewerPath(OWNED));
    const c = await col();
    await waitFor(() => expect(chip()).not.toBeNull());
    fireEvent.click(
      within(chip() as HTMLElement).getByRole("button", {
        name: "Stop notifying OA Design",
      }),
    );
    expect(chip()).toBeNull();
    fireEvent.change(noteBox(c), { target: { value: "Quietly" } });
    fireEvent.click(within(c).getByRole("button", { name: "Comment" }));
    await waitFor(() =>
      expect(p.list[0]?.body).toMatchObject({ notifyPageAgent: false }),
    );
    // The next note starts with the chip again.
    await waitFor(() => expect(chip()).not.toBeNull());
  });

  it("a teammate's agent says whose it is", async () => {
    server.use(withPageAgent({ ...AGENT, for: "Leo Urbina", me: false }));
    mount(viewerPath(OWNED));
    await col();
    await waitFor(() => expect(chip()).not.toBeNull());
    expect(chip()?.textContent).toContain("OA Design · Leo's agent");
  });

  it("your own agent is just its name, even with `for` set", async () => {
    server.use(withPageAgent({ ...AGENT, for: "Ada Lovelace", me: true }));
    mount(viewerPath(OWNED));
    await col();
    await waitFor(() => expect(chip()).not.toBeNull());
    expect(chip()?.textContent).not.toContain("'s agent");
    expect(chip()?.textContent).toContain("OA Design");
  });

  it("a comment on selected text: the chip, and the opt-out with it", async () => {
    server.use(withPageAgent({ ...AGENT, for: "Ada Lovelace", me: true }));
    const p = posts();
    mount(viewerPath(OWNED));
    await col();
    await act(async () => {
      await waitFor(() => expect(opts.length).toBeGreaterThan(0));
      opts.at(-1)?.onHello();
    });
    await act(async () =>
      opts.at(-1)?.onCommentSelect({
        kind: "text",
        exact: "Landing",
        prefix: "",
        suffix: "",
      }),
    );
    const box = await screen.findByRole("textbox", { name: "Add a comment" });
    const card = box.closest("[data-oa-composing]") as HTMLElement;
    const sel = await waitFor(() => {
      const el = card.querySelector("[data-notify-chip]");
      if (!el) throw new Error("no chip");
      return el as HTMLElement;
    });
    fireEvent.click(
      within(sel).getByRole("button", { name: "Stop notifying OA Design" }),
    );
    fireEvent.change(box, { target: { value: "On this word" } });
    fireEvent.click(within(card).getByRole("button", { name: "Comment" }));
    await waitFor(() =>
      expect(p.list[0]?.body).toMatchObject({
        anchor: { kind: "text" },
        notifyPageAgent: false,
      }),
    );
  });

  it("no chip without a page agent (a person published it)", async () => {
    const gets = calls("GET");
    server.use(withPageAgent(null));
    mount(viewerPath(OWNED));
    const c = await col();
    noteBox(c);
    await waitFor(() =>
      expect(gets.some((x) => x.path === R.artifact(OWNED))).toBe(true),
    );
    expect(chip()).toBeNull();
  });

  it("no chip for a guest, even if the field came", async () => {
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
    expect(chip()).toBeNull();
  });

  it("no chip on a reply", async () => {
    server.use(withPageAgent({ ...AGENT, for: "Ada Lovelace", me: true }));
    mount(viewerPath(OWNED));
    const c = await col();
    await waitFor(() => expect(chip()).not.toBeNull());
    // The one chip is the note box's; a thread's reply box has none.
    const t = (await within(c).findAllByRole("button", { name: /^Reply/ }))[0];
    if (t) fireEvent.click(t);
    await within(c).findByRole("textbox", { name: "Reply" });
    expect(document.querySelectorAll("[data-notify-chip]")).toHaveLength(1);
  });
});
