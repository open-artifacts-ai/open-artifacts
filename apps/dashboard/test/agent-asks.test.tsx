// #2577: asking someone else's agent: the held-request notice, the Settings list and the @ list.
import { R } from "@oa/shared";
import { createHandlers } from "@oa/shared/mocks";
import { focusManager } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { getResponse, type HttpHandler, HttpResponse, http } from "msw";
import { describe, expect, it, vi } from "vitest";
import { allowedText, endDate, leftoverText } from "../src/foryou/held";
import { agentAsksOn, forYouVariant } from "../src/mockForYou";
import { MentionMenu } from "../src/viewer/comments/asks";
import { installClock, settle } from "./clock";
import {
  calls,
  events,
  installHarness,
  lastClient,
  mount,
  server,
} from "./harness";
import { FIRST_LOAD_MS } from "./timeouts";

installHarness();
installClock();

const asks = (...first: HttpHandler[]) =>
  server.use(
    ...first,
    ...createHandlers({ events, forYou: "held", agentAsks: true }),
  );

const openNotice = async (...first: HttpHandler[]) => {
  asks(...first);
  mount("/");
  fireEvent.click(
    await screen.findByRole(
      "button",
      { name: /^For you/ },
      { timeout: FIRST_LOAD_MS },
    ),
  );
  const panel = await screen.findByRole("dialog", { name: "For you" });
  fireEvent.click(
    await within(panel).findByRole("button", {
      name: "Dev Patel wants to ask your agent",
    }),
  );
  await within(panel).findByRole("button", { name: "Allow once" });
  return panel;
};

describe("the held-request notice", () => {
  it("shows who asked, the words, and the four choices of a page in a shared folder", async () => {
    const panel = await openNotice();
    expect(panel).toHaveTextContent("Dev Patel wants to ask your agent");
    expect(panel).toHaveTextContent('on "Launch status" · 3 requests');
    expect(panel).toHaveTextContent("and is it this week or last week?");
    expect(panel).toHaveTextContent("the date in row 5 is wrong");
    for (const name of [
      "Allow once",
      "Allow on this page for 30 days",
      'Allow in the "Launch" shared folder…',
      "Allow on all pages…",
      "Not now",
    ])
      expect(within(panel).getByRole("button", { name })).toBeInTheDocument();
    expect(panel).toHaveTextContent(
      `Web hasn't been sent any of this. "Allow once" passes these 3 to Web, marked as from Dev, not from you.`,
    );
  });

  it("Allow once passes exactly the listed words, then the row is gone", async () => {
    const posts = calls("POST");
    const panel = await openNotice();
    fireEvent.click(within(panel).getByRole("button", { name: "Allow once" }));
    await waitFor(() =>
      expect(posts.some((c) => c.path.endsWith("/allow"))).toBe(true),
    );
    const body = posts.find((c) => c.path.endsWith("/allow"))?.body as {
      level: string;
      items: { commentId: string; wordsHash: string }[];
    };
    expect(body.level).toBe("once");
    expect(body.items.map((i) => i.commentId)).toEqual([
      "c_held1",
      "c_held2",
      "c_held3",
    ]);
    expect(body.items.every((i) => /^[0-9a-f]{64}$/.test(i.wordsHash))).toBe(
      true,
    );
    await waitFor(() =>
      expect(
        within(panel).queryByRole("button", { name: "Allow once" }),
      ).toBeNull(),
    );
    expect(
      await screen.findByText(
        "Web got Dev's 3 requests. Dev's next one will ask you again.",
      ),
    ).toBeInTheDocument();
  });

  it.each([
    ["page", "ent_page_1", null, "Allow on this page for 30 days"],
    [
      "space",
      "ent_space_1",
      'Allow in the "Launch" shared folder…',
      'Allow Dev in "Launch"',
    ],
    ["all", "ent_all_1", "Allow on all pages…", "Allow Dev on all pages"],
  ] as const)(
    "shows Undo on %s allow toast when entryId is present and revokes on click (#2577 gap 4)",
    async (scope, entryId, openStep, confirmName) => {
      const deletes = calls("DELETE");
      const panel = await openNotice(
        http.post("*/api/v1/me/agent-asks/held/:id/allow", () =>
          HttpResponse.json({
            sent: 3,
            changed: 0,
            waiting: 0,
            entryId,
          }),
        ),
        http.delete(
          `*${R.agentListen(entryId)}`,
          () => new HttpResponse(null, { status: 204 }),
        ),
      );
      if (openStep) {
        fireEvent.click(within(panel).getByRole("button", { name: openStep }));
      }
      fireEvent.click(
        await within(panel).findByRole("button", { name: confirmName }),
      );
      const undo = await screen.findByRole("button", { name: "Undo" });
      expect(undo, scope).toBeInTheDocument();
      if (scope === "space") {
        expect(
          screen.getByText(
            /pages in the "Launch" shared folder go straight to your agents/,
          ),
        ).toBeInTheDocument();
      }
      fireEvent.click(undo);
      await waitFor(() =>
        expect(
          deletes.some((c) => c.path === R.agentListen(entryId)),
          scope,
        ).toBe(true),
      );
      expect(
        await screen.findByText(
          "Removed Dev from your list. Future requests will ask you again.",
        ),
      ).toBeInTheDocument();
    },
  );

  it("omits Undo on allow toasts when entryId is absent (#2577 gap 4)", async () => {
    const panel = await openNotice(
      http.post("*/api/v1/me/agent-asks/held/:id/allow", () =>
        HttpResponse.json({
          sent: 3,
          changed: 0,
          waiting: 0,
        }),
      ),
    );
    fireEvent.click(
      within(panel).getByRole("button", {
        name: "Allow on this page for 30 days",
      }),
    );
    expect(
      await screen.findByText(/Web got Dev's 3 requests/),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
  });

  it("shows '<name> changed this · <time>' for edited held items (#2577 gap 7)", async () => {
    const editedAt = "2026-11-29T10:14:00.000Z";
    const panel = await openNotice(
      heldWith((r) => ({
        ...r,
        items: (r.items as Record<string, unknown>[]).map((i, n) =>
          n === 0 ? { ...i, editedAt } : i,
        ),
      })),
    );
    expect(panel).toHaveTextContent(/Dev changed this · \d{1,2}:\d{2}/);
    expect(panel).toHaveTextContent(/Dev wrote · \d{1,2}:\d{2}/);
  });

  const HASHES = ["a", "b", "c"].map((c) => c.repeat(64));
  const heldWith = (
    over: (r: Record<string, unknown>) => Record<string, unknown>,
    seen?: { current: Record<string, unknown> | null },
  ) =>
    http.get(`*${R.agentAskHeld}`, async ({ request }) => {
      const base = (await getResponse(
        createHandlers({ events, forYou: "held", agentAsks: true }),
        request,
      )) as Response;
      const j = (await base.json()) as { requests: Record<string, unknown>[] };
      const r = over(j.requests[0] ?? {});
      if (seen) seen.current = r;
      return HttpResponse.json({ requests: [r] });
    });

  it("sends exactly the hashes the notice showed", async () => {
    const posts = calls("POST");
    const panel = await openNotice();
    fireEvent.click(within(panel).getByRole("button", { name: "Allow once" }));
    await waitFor(() =>
      expect(posts.some((c) => c.path.endsWith("/allow"))).toBe(true),
    );
    const body = posts.find((c) => c.path.endsWith("/allow"))?.body as {
      items: { wordsHash: string }[];
    };
    expect(body.items.map((i) => i.wordsHash)).toEqual(HASHES);
  });

  it("shows a body with markup and a link as plain text", async () => {
    const panel = await openNotice(
      heldWith((r) => ({
        ...r,
        items: [
          {
            ...(r.items as Record<string, unknown>[])[0],
            body: "<b>bold</b> see https://evil.example/x and [x](https://e.example)",
          },
        ],
      })),
    );
    expect(panel).toHaveTextContent(
      "<b>bold</b> see https://evil.example/x and [x](https://e.example)",
    );
    expect(
      panel.querySelector("a[href*='evil'], a[href*='e.example']"),
    ).toBeNull();
    expect(panel.querySelector("li b")).toBeNull();
  });

  it("changed words keep the card; so does an hourly limit", async () => {
    const panel = await openNotice(
      http.post("*/api/v1/me/agent-asks/held/:id/allow", () =>
        HttpResponse.json({ sent: 2, changed: 1, waiting: 0 }),
      ),
    );
    fireEvent.click(within(panel).getByRole("button", { name: "Allow once" }));
    expect(
      await screen.findByText(/1 request changed while you were reading/),
    ).toBeInTheDocument();
    expect(
      within(panel).getByRole("button", { name: "Allow once" }),
    ).toBeInTheDocument();
  });

  it("an hourly limit keeps the card", async () => {
    const panel = await openNotice(
      http.post("*/api/v1/me/agent-asks/held/:id/allow", () =>
        HttpResponse.json({ sent: 2, changed: 0, waiting: 1 }),
      ),
    );
    fireEvent.click(within(panel).getByRole("button", { name: "Allow once" }));
    expect(
      await screen.findByText(/1 is still waiting because of the hourly limit/),
    ).toBeInTheDocument();
    expect(
      within(panel).getByRole("button", { name: "Allow once" }),
    ).toBeInTheDocument();
  });

  it("words that change under the confirm step go back to the notice and send nothing", async () => {
    const posts = calls("POST");
    let hash = "a".repeat(64);
    const panel = await openNotice(
      heldWith((r) => ({
        ...r,
        items: (r.items as Record<string, unknown>[]).map((i, n) =>
          n === 0 ? { ...i, wordsHash: hash } : i,
        ),
      })),
    );
    fireEvent.click(
      within(panel).getByRole("button", { name: "Allow on all pages\u2026" }),
    );
    expect(
      await within(panel).findByText("Allow Dev on all pages?"),
    ).toBeInTheDocument();
    expect(panel).toHaveTextContent(
      "Allows Dev's 3 waiting requests now, and later ones on every page until the date you pick.",
    );
    hash = "f".repeat(64);
    act(() => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });
    expect(
      await within(panel).findByText(
        "The words changed. Read them again before you allow.",
      ),
    ).toBeInTheDocument();
    expect(
      within(panel).getByRole("button", { name: "Allow once" }),
    ).toBeInTheDocument();
    expect(posts.some((c) => c.path.endsWith("/allow"))).toBe(false);
  });

  it("words that change on the notice itself say so, mark only the changed one, and Allow once sends the new hash", async () => {
    const posts = calls("POST");
    let hash = "a".repeat(64);
    const panel = await openNotice(
      heldWith((r) => ({
        ...r,
        items: (r.items as Record<string, unknown>[]).map((i, n) =>
          n === 1 ? { ...i, wordsHash: hash } : i,
        ),
      })),
    );
    expect(within(panel).queryByText(/The words changed/)).toBeNull();
    hash = "f".repeat(64);
    act(() => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });
    expect(
      await within(panel).findByText(
        "The words changed. Read them again before you allow.",
      ),
    ).toBeInTheDocument();
    const marked = [...panel.querySelectorAll("[data-changed]")];
    expect(marked).toHaveLength(1);
    expect(marked[0]).toHaveTextContent("and is it this week or last week?");
    fireEvent.click(within(panel).getByRole("button", { name: "Allow once" }));
    await waitFor(() =>
      expect(posts.some((c) => c.path.endsWith("/allow"))).toBe(true),
    );
    const body = posts.find((c) => c.path.endsWith("/allow"))?.body as {
      items: { wordsHash: string }[];
    };
    expect(body.items.map((i) => i.wordsHash)).toContain("f".repeat(64));
    // Acting clears the line.
    await waitFor(() =>
      expect(within(panel).queryByText(/The words changed/)).toBeNull(),
    );
  });

  it("an unchanged refetch says nothing", async () => {
    const gets = calls("GET");
    const panel = await openNotice();
    const held = () => gets.filter((c) => c.path.endsWith(R.agentAskHeld));
    const before = held().length;
    act(() => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });
    // The refetch is the event: it has started, and only once the query has
    // taken its answer (nothing left fetching) can it have changed anything.
    await waitFor(() => expect(held().length).toBeGreaterThan(before));
    await waitFor(() => expect(lastClient.isFetching()).toBe(0));
    await settle(300);
    expect(within(panel).queryByText(/The words changed/)).toBeNull();
    expect(panel.querySelector("[data-changed]")).toBeNull();
  });

  it("the end date is a minute inside the longest", async () => {
    const posts = calls("POST");
    const panel = await openNotice();
    fireEvent.click(
      within(panel).getByRole("button", { name: "Allow on all pages\u2026" }),
    );
    fireEvent.click(await within(panel).findByLabelText(/^1 year/));
    const at = Date.now();
    fireEvent.click(
      within(panel).getByRole("button", { name: "Allow Dev on all pages" }),
    );
    await waitFor(() =>
      expect(posts.some((c) => c.path.endsWith("/allow"))).toBe(true),
    );
    const b = posts.find((c) => c.path.endsWith("/allow"))?.body as {
      until: number;
    };
    expect(b.until).toBeLessThan(at + 365 * 86_400_000);
  });

  it("this page sends level page; no passkey", async () => {
    const posts = calls("POST");
    const panel = await openNotice();
    fireEvent.click(
      within(panel).getByRole("button", {
        name: "Allow on this page for 30 days",
      }),
    );
    await waitFor(() =>
      expect(posts.some((c) => c.path.endsWith("/allow"))).toBe(true),
    );
    const call = posts.find((c) => c.path.endsWith("/allow"))?.body as
      | { level: string; assertion?: unknown }
      | undefined;
    expect(call?.level).toBe("page");
    expect(call?.assertion).toBeUndefined();
  });

  it("all pages asks once more for an end date, with no passkey, then allows", async () => {
    const posts = calls("POST");
    const panel = await openNotice();
    fireEvent.click(
      within(panel).getByRole("button", { name: "Allow on all pages\u2026" }),
    );
    expect(
      await within(panel).findByText("Allow Dev on all pages?"),
    ).toBeInTheDocument();
    expect(panel).not.toHaveTextContent(/passkey/i);
    expect(posts.some((c) => c.path.endsWith("/allow"))).toBe(false);
    fireEvent.click(within(panel).getByLabelText(/^90 days/));
    fireEvent.click(
      within(panel).getByRole("button", { name: "Allow Dev on all pages" }),
    );
    await waitFor(() =>
      expect(posts.some((c) => c.path.endsWith("/allow"))).toBe(true),
    );
    const b = posts.find((c) => c.path.endsWith("/allow"))?.body as {
      level: string;
      until: number;
      assertion?: unknown;
    };
    expect(b.level).toBe("all");
    expect(b.assertion).toBeUndefined();
    expect(b.until).toBeGreaterThan(Date.now() + 89 * 86_400_000);
    expect(posts.some((c) => c.path.includes("/challenge"))).toBe(false);
  });

  it("a shared folder asks for an end date only and sends level space", async () => {
    const posts = calls("POST");
    const panel = await openNotice();
    fireEvent.click(
      within(panel).getByRole("button", {
        name: `Allow in the "Launch" shared folder\u2026`,
      }),
    );
    expect(
      within(panel).getByRole("heading", {
        name: 'Allow Dev in the "Launch" shared folder?',
      }),
    ).toBeVisible();
    fireEvent.click(
      await within(panel).findByRole("button", {
        name: `Allow Dev in "Launch"`,
      }),
    );
    await waitFor(() =>
      expect(posts.some((c) => c.path.endsWith("/allow"))).toBe(true),
    );
    const b = posts.find((c) => c.path.endsWith("/allow"))?.body as {
      level: string;
      until: number;
    };
    expect(b.level).toBe("space");
    expect(b.until).toBeGreaterThan(Date.now());
  });

  it("on a page open to guests only Allow once and Not now show", async () => {
    server.use(
      http.get(`*${R.agentAskHeld}`, () =>
        HttpResponse.json({
          requests: [
            {
              id: "held_dev1",
              sender: { id: "u_dev", name: "Dev Patel" },
              artifact: { id: "a", title: "Public roadmap" },
              items: [
                {
                  commentId: "c1",
                  threadId: "t1",
                  agentKey: "k",
                  agentName: "Web",
                  way: "mention",
                  body: "which quarter?",
                  wordsHash: "a".repeat(64),
                  createdAt: Date.now(),
                },
              ],
              since: Date.now(),
              lastAt: Date.now(),
              quietUntil: null,
              open: true,
              space: null,
            },
          ],
        }),
      ),
      ...createHandlers({ events, forYou: "held", agentAsks: true }),
    );
    mount("/");
    fireEvent.click(
      await screen.findByRole(
        "button",
        { name: /^For you/ },
        { timeout: FIRST_LOAD_MS },
      ),
    );
    const panel = await screen.findByRole("dialog", { name: "For you" });
    fireEvent.click(
      await within(panel).findByRole("button", {
        name: "Dev Patel wants to ask your agent",
      }),
    );
    await within(panel).findByText(/which quarter/);
    expect(
      within(panel)
        .getAllByRole("button")
        .map((b) => b.textContent)
        .filter((t) => /^(Allow|Not now)/.test(t ?? "")),
    ).toEqual(["Allow once", "Not now"]);
    expect(panel).toHaveTextContent(
      "Anyone with the link can read Web's reply on this page.",
    );
  });

  it("Not now quiets it and the row leaves", async () => {
    const posts = calls("POST");
    const panel = await openNotice();
    fireEvent.click(within(panel).getByRole("button", { name: "Not now" }));
    await waitFor(() =>
      expect(posts.some((c) => c.path.endsWith("/not-now"))).toBe(true),
    );
    expect(
      await screen.findByText(
        /You won't hear about Dev's requests again today/,
      ),
    ).toBeInTheDocument();
  });

  it("words: dates, results and leftovers", () => {
    const now = new Date("2026-11-15T12:00:00Z").getTime();
    expect(endDate(now + 30 * 86_400_000, now)).toBe("15 December");
    expect(endDate(now + 365 * 86_400_000, now)).toBe("15 November next year");
    expect(leftoverText({ changed: 1, waiting: 2 })).toBe(
      "1 request changed while you were reading, so it's held again with the new words. 2 are still waiting because of the hourly limit.",
    );
    expect(
      allowedText({
        level: "page",
        sent: 3,
        asker: "Dev Patel",
        agent: "Web",
        page: "Launch status",
        until: now + 30 * 86_400_000,
        now,
      }),
    ).toBe(
      `Web got Dev's 3 requests. Dev's later ones on "Launch status" go straight to Web until 15 December.`,
    );
  });
});

describe("Settings: who can ask my agents", () => {
  const settings = async () => {
    server.use(...createHandlers({ events, agentAsks: true }));
    mount("/settings/connections");
    return screen.findByRole(
      "heading",
      { name: "My agents listen to" },
      { timeout: FIRST_LOAD_MS },
    );
  };

  it("lists who is listened to, with scope and end", async () => {
    await settings();
    const row = (id: string) =>
      document.querySelector(`[data-listen="${id}"]`) as HTMLElement;
    await waitFor(() => expect(row("l_maya")).toBeTruthy());
    expect(row("l_maya")).toHaveTextContent("Maya Chen");
    expect(row("l_maya")).toHaveTextContent("All pages my agents work on");
    expect(row("l_dev")).toHaveTextContent('"Launch status" only');
    expect(row("l_priya")).toHaveTextContent(
      'Pages in the "Launch" shared folder',
    );
    expect(row("l_dev")).toHaveTextContent(/until \d+ \w+/);
  });

  it("Remove deletes the entry", async () => {
    const dels = calls("DELETE");
    await settings();
    fireEvent.click(
      await screen.findByRole("button", { name: "Remove Maya Chen" }),
    );
    await waitFor(() =>
      expect(dels.some((c) => c.path === R.agentListen("l_maya"))).toBe(true),
    );
    await waitFor(() =>
      expect(document.querySelector('[data-listen="l_maya"]')).toBeNull(),
    );
  });

  it("the switch saves, and Off says what it means", async () => {
    const puts = calls("PUT");
    await settings();
    const sw = await screen.findByRole("switch", {
      name: "Teammates can ask my agents",
    });
    await waitFor(() => expect(sw).toBeEnabled());
    expect(sw).toHaveAttribute("aria-checked", "true");
    fireEvent.click(sw);
    await waitFor(() =>
      expect(puts.find((c) => c.path === R.agentRequests)?.body).toEqual({
        on: false,
      }),
    );
    expect(
      await screen.findByText(
        /Off: your agents only answer you, and teammates are told so\./,
      ),
    ).toBeInTheDocument();
  });

  it("the switch hint shows on and off, and the fine print sits under the list", async () => {
    await settings();
    expect(
      await screen.findByText(
        /^On: anyone not on your list waits until you allow them/,
      ),
    ).toBeInTheDocument();
    expect(
      await screen.findByText(
        /^Your agents are told to bring merging, deploying, deleting, sharing and making a page public back to you.*list doesn't apply on pages open to guests or to anyone with the link\.$/,
      ),
    ).toBeInTheDocument();
    // Remove is a link-styled button.
    expect(
      screen.getByRole("button", { name: "Remove Maya Chen" }),
    ).toHaveClass("underline");
  });

  it("an empty list says what to expect", async () => {
    server.use(
      http.get(`*${R.agentListens}`, () => HttpResponse.json({ entries: [] })),
      ...createHandlers({ events, agentAsks: true }),
    );
    mount("/settings/connections");
    expect(
      await screen.findByText(
        /^Nobody yet\. When a teammate asks one of your agents/,
        undefined,
        { timeout: FIRST_LOAD_MS },
      ),
    ).toBeInTheDocument();
  });
});

describe("the mock switches", () => {
  const q = (s: string) => new URLSearchParams(s);
  it("?mock=foryou&foryou=held shows the held row, like ?mock=agent-asks", () => {
    for (const s of ["mock=foryou&foryou=held", "mock=agent-asks"]) {
      expect(forYouVariant(q(s))).toBe("held");
      expect(agentAsksOn(q(s))).toBe(true);
    }
    expect(forYouVariant(q("mock=foryou"))).toBe("mixed");
    expect(agentAsksOn(q("mock=foryou"))).toBe(false);
    expect(forYouVariant(q("mock=bus"))).toBeUndefined();
  });
});

describe("the @ list", () => {
  const agent = (
    name: string,
    owner: string | null,
    askState?: "listening" | "held" | "off",
  ) => ({
    key: `k:${name}`,
    name,
    online: true,
    state: "online" as const,
    owner,
    askState,
  });
  const menu = (agents: ReturnType<typeof agent>[], onPick = vi.fn()) => {
    render(
      <MentionMenu
        id="m"
        matches={agents}
        all={agents}
        active={0}
        onPick={onPick}
      />,
    );
    return onPick;
  };

  it("one line a row: @Name, then the owner", () => {
    menu([
      agent("Web", "Sam", "held"),
      agent("Docs", "Maya", "listening"),
      agent("Payroll", "Ana", "off"),
    ]);
    expect(screen.getByRole("option", { name: /Web/ })).toHaveTextContent(
      "@Web",
    );
    expect(screen.getByRole("option", { name: /Web/ })).toHaveTextContent(
      "for Sam",
    );
    expect(screen.getByRole("option", { name: /Docs/ })).toHaveTextContent(
      "@Docs",
    );
    expect(screen.getByRole("option", { name: /Docs/ })).toHaveTextContent(
      "for Maya",
    );
    expect(screen.getByRole("option", { name: /Payroll/ })).toHaveTextContent(
      "@Payroll",
    );
    expect(screen.getByRole("option", { name: /Payroll/ })).toHaveTextContent(
      "for Ana",
    );
    expect(screen.getByRole("option", { name: /Payroll/ })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
  });

  it("one Sessions heading, in one listbox", () => {
    menu([
      agent("Design", null, undefined),
      agent("Web", "Sam", "held"),
      agent("Docs", "Maya", "listening"),
    ]);
    const box = screen.getByRole("listbox");
    expect(
      within(box).getByRole("group", { name: "Sessions" }),
    ).toBeInTheDocument();
    // Options only are selectable, in one run of ids.
    expect(screen.getAllByRole("option").map((o) => o.id)).toEqual([
      "m-0",
      "m-1",
      "m-2",
    ]);
  });

  it("people sit under a People heading, before the agents", () => {
    menu([
      {
        key: "person:u_sam",
        name: "Sam Okafor",
        online: false,
      } as ReturnType<typeof agent>,
      agent("Design", null),
      agent("Web", "Sam", "held"),
    ]);
    const box = screen.getByRole("listbox");
    const people = within(box).getByRole("group", { name: "People" });
    expect(within(people).getByRole("option")).toHaveTextContent("Sam Okafor");
    expect(screen.getAllByRole("option").map((o) => o.id)).toEqual([
      "m-0",
      "m-1",
      "m-2",
    ]);
  });

  it("a single own session still sits under the Sessions heading", () => {
    menu([agent("Design", null)]);
    expect(screen.getByRole("group", { name: "Sessions" })).toBeInTheDocument();
  });

  it("an agent whose person turned asking off can't be picked", () => {
    const onPick = menu([
      agent("Payroll", "Ana", "off"),
      agent("Web", "Sam", "held"),
    ]);
    const off = screen.getByRole("option", { name: /Payroll/ });
    expect(off).toHaveAttribute("aria-disabled", "true");
    fireEvent.mouseDown(off);
    expect(onPick).not.toHaveBeenCalled();
    fireEvent.mouseDown(screen.getByRole("option", { name: /Web/ }));
    expect(onPick).toHaveBeenCalledTimes(1);
  });

  it("offers 'Mention <owner> instead' on an off agent and picks the person or notifies fallback (#2577 gap 5)", () => {
    const onPick = vi.fn();
    const onMentionOwner = vi.fn();
    const ana = {
      key: "person:u_ana",
      name: "Ana Silva",
      online: false,
    } as ReturnType<typeof agent>;
    render(
      <MentionMenu
        id="m"
        matches={[agent("Payroll", "Ana", "off"), ana]}
        all={[agent("Payroll", "Ana", "off"), ana]}
        active={0}
        onPick={onPick}
        onMentionOwner={onMentionOwner}
      />,
    );
    const instead = screen.getByRole("button", { name: "Mention Ana instead" });
    fireEvent.mouseDown(instead);
    expect(onPick).toHaveBeenCalledWith(ana);
    expect(onMentionOwner).not.toHaveBeenCalled();
  });
});
