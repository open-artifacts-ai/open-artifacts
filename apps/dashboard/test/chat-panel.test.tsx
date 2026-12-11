import { type ChatMessage, R } from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { expect, it, onTestFinished, vi } from "vitest";
import {
  ChatMessages,
  PAGE_UNANSWERED_AFTER_MS,
} from "../src/viewer/comments/chat/ChatMessages";
import { arts, installHarness, mount, server } from "./harness";

installHarness();
const [artifact] = arts;
if (!artifact) throw new Error("Missing page fixture");
const note: ChatMessage = {
  id: "question",
  author: { kind: "user", id: "person", name: "Leo" },
  text: "Hello",
  createdAt: "2026-12-03T12:00:00Z",
  inReplyTo: null,
  done: false,
  suggestedByPage: true,
};

it("opens a chat-only page for a viewer and preserves authorship and wordless replies", async () => {
  server.use(
    http.get(`*${R.artifact(artifact.id)}`, () =>
      HttpResponse.json({
        ...artifact,
        comments: false,
        chat: true,
        access: "viewer",
        // #4201: viewers only see Chat when the server grants comments.read (e.g. team/commenter).
        can: {
          edit: false,
          share: false,
          setVisibility: false,
          delete: false,
          transfer: false,
          move: false,
          dataWrite: false,
          readComments: true,
          comment: true,
          chat: false,
        },
      }),
    ),
    http.get(`*${R.chat(artifact.id)}`, () =>
      HttpResponse.json({
        agent: null,
        answering: false,
        unread: null,
        messages: [
          {
            ...note,
            pictures: [
              { id: "meal", type: "image/jpeg", bytes: 100, w: 10, h: 10 },
            ],
          },
          {
            ...note,
            id: "reply",
            author: { kind: "agent", id: "session", name: "Coach" },
            inReplyTo: note.id,
            text: "",
            done: true,
            suggestedByPage: false,
          },
        ],
      }),
    ),
  );
  mount(`/a/${artifact.id}`);
  fireEvent.click(await screen.findByRole("button", { name: "Chat" }));
  expect(await screen.findByText("No agent is answering.")).toBeVisible();
  expect(screen.queryByRole("button", { name: "Pick an agent" })).toBeNull();
  expect(screen.getByText("suggested by the page")).toBeVisible();
  expect(screen.getByText("Coach")).toBeVisible();
  expect(screen.getByText("Handled without a reply.")).toBeVisible();
  expect(
    screen.getByRole("link", { name: "View referenced photo 1" }),
  ).toHaveAttribute("href", R.chatPicture(artifact.id, "meal"));
  // #3833: agent replies to person messages must not re-quote the person's text.
  expect(screen.getAllByText("Hello")).toHaveLength(1);
});

it("does not quote person messages on agent replies, quotes answered page-code messages once via .re, and adds no blank margin between sender and text (#3833)", async () => {
  const meId = fixtures.me.user.id;
  server.use(
    http.get(`*${R.artifact(artifact.id)}`, () =>
      HttpResponse.json({
        ...artifact,
        comments: true,
        chat: true,
        access: "owner",
        owner: { ...artifact.owner, id: meId, name: "Leo" },
      }),
    ),
    http.get(`*${R.chat(artifact.id)}`, () =>
      HttpResponse.json({
        agent: "Cycling Coach",
        answering: true,
        unread: null,
        messages: [
          {
            ...note,
            id: "pg-1",
            author: { kind: "page", id: null, name: "page" },
            text: "Ride logged: Tue · Threshold 2×20, TSS 92",
            data: { type: "ride_logged", tss: 92 },
            suggestedByPage: false,
          },
          {
            ...note,
            id: "ag-1",
            author: { kind: "agent", id: "session", name: "Cycling Coach" },
            inReplyTo: "pg-1",
            text: "Logged. Best second interval this block.",
            done: true,
            suggestedByPage: false,
          },
          {
            ...note,
            id: "me-1",
            author: { kind: "user", id: meId, name: "Leo" },
            text: "Thursday feels like too much. Can I swap it?",
            suggestedByPage: false,
          },
          {
            ...note,
            id: "ag-2",
            author: { kind: "agent", id: "session", name: "Cycling Coach" },
            inReplyTo: "me-1",
            text: "Moved VO2 5×4 to Saturday.",
            done: true,
            suggestedByPage: false,
          },
          {
            ...note,
            id: "pg-2",
            author: { kind: "page", id: null, name: "page" },
            text: "Plan next week",
            suggestedByPage: false,
          },
          {
            ...note,
            id: "ag-3",
            author: { kind: "agent", id: "session", name: "Cycling Coach" },
            inReplyTo: "pg-2",
            text: "Next week is on the page.",
            done: true,
            suggestedByPage: false,
          },
        ],
      }),
    ),
  );
  mount(`/a/${artifact.id}`);
  fireEvent.click(await screen.findByRole("button", { name: /^Comments/ }));
  fireEvent.mouseDown(await screen.findByRole("tab", { name: "Chat" }), {
    button: 0,
  });
  const log = await screen.findByRole("log", { name: "Messages" });
  await within(log).findByText("Moved VO2 5×4 to Saturday.");

  // Person message appears once, with no blockquote above the agent reply.
  expect(
    within(log).getAllByText("Thursday feels like too much. Can I swap it?"),
  ).toHaveLength(1);
  const personReply = within(log)
    .getByText("Moved VO2 5×4 to Saturday.")
    .closest(".b.ag") as HTMLElement;
  expect(personReply.querySelector(".re, blockquote")).toBeNull();

  // Answered page messages do not duplicate as standalone <article> rows;
  // each shows once as a .re quote inside its agent reply.
  expect(log.querySelectorAll("article")).toHaveLength(0);
  const rideReply = within(log)
    .getByText("Logged. Best second interval this block.")
    .closest(".b.ag") as HTMLElement;
  const rideDetails = rideReply.querySelector("details.re");
  expect(rideDetails).not.toBeNull();
  expect(rideDetails?.querySelector("summary")?.textContent).toBe(
    "Page, for Leo: Ride logged: Tue · Threshold 2×20, TSS 92",
  );
  expect(rideDetails?.querySelector("pre")?.textContent).toContain(
    '"ride_logged"',
  );

  const planReply = within(log)
    .getByText("Next week is on the page.")
    .closest(".b.ag") as HTMLElement;
  const planQuote = planReply.querySelector("blockquote.re");
  expect(planQuote?.textContent).toBe("Page, for Leo: Plan next week");

  // Own message has no <p> margin wrapper between <small>You</small> and text.
  const ownBubble = within(log)
    .getByText("Thursday feels like too much. Can I swap it?")
    .closest(".b.me") as HTMLElement;
  expect(ownBubble.querySelector("p")).toBeNull();
  expect(ownBubble.querySelector("small")?.textContent).toBe("You");
});

it("hides fresh unanswered page messages while answering, reveals them at 5m with (no answer yet), and shows immediately when stopped (#3833)", () => {
  vi.useFakeTimers();
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const now = new Date("2026-12-03T12:00:00.000Z");
  vi.setSystemTime(now);
  const meId = fixtures.me.user.id;
  const fresh: ChatMessage = {
    ...note,
    id: "pg-fresh",
    author: { kind: "page", id: null, name: "page" },
    text: "Ride logged",
    suggestedByPage: false,
    createdAt: "2026-12-03T11:59:00.000Z", // 1m old (< 5m)
  };
  const stale: ChatMessage = {
    ...note,
    id: "pg-stale",
    author: { kind: "page", id: null, name: "page" },
    text: "Synced Garmin",
    data: { rides: 2 },
    suggestedByPage: false,
    createdAt: "2026-12-03T11:55:00.000Z", // 5m old (>= 5m)
  };
  const handledPage: ChatMessage = {
    ...note,
    id: "pg-handled",
    author: { kind: "page", id: null, name: "page" },
    text: "Updated totals",
    suggestedByPage: false,
    createdAt: "2026-12-03T11:40:00.000Z", // 20m old, but handled
  };
  const handledReply: ChatMessage = {
    ...note,
    id: "ag-handled",
    author: { kind: "agent", id: "session", name: "Cycling Coach" },
    inReplyTo: "pg-handled",
    text: "",
    done: true,
    suggestedByPage: false,
    createdAt: "2026-12-03T11:40:05.000Z",
  };

  const { rerender } = render(
    <ChatMessages
      artifactId={artifact.id}
      messages={[handledPage, handledReply, stale, fresh]}
      viewerId={meId}
      ownerId={meId}
      ownerName="Leo"
      answering={true}
    />,
  );

  const log = screen.getByRole("log", { name: "Messages" });
  // (a) Fresh unanswered page message (< 5m, answering) is hidden.
  expect(within(log).queryByText("Ride logged")).toBeNull();
  // (b) Stale unanswered page message (>= 5m) shows as standalone .sys row with "(no answer yet)".
  const staleRow = within(log)
    .getByText("Synced Garmin")
    .closest("article.sys") as HTMLElement;
  expect(staleRow).not.toBeNull();
  expect(staleRow.querySelector("summary")?.textContent).toBe(
    "Page, for Leo: Synced Garmin (no answer yet)",
  );
  expect(staleRow.querySelector("pre")?.textContent).toContain('"rides": 2');
  // Wordless handled page message never shows as "(no answer yet)".
  expect(log.querySelectorAll("article.sys")).toHaveLength(1);
  expect(within(log).getByText("Handled without a reply.")).toBeVisible();

  // Advancing to 4m59.999s after fresh.createdAt keeps fresh hidden.
  act(() => {
    vi.advanceTimersByTime(PAGE_UNANSWERED_AFTER_MS - 60_000 - 1);
  });
  expect(within(log).queryByText("Ride logged")).toBeNull();

  // Crossing the 5-minute threshold reveals fresh automatically with "(no answer yet)".
  act(() => {
    vi.advanceTimersByTime(1);
  });
  const revealedRow = within(log)
    .getByText("Ride logged")
    .closest("article.sys") as HTMLElement;
  expect(revealedRow).not.toBeNull();
  expect(revealedRow.textContent).toBe(
    "Page, for Leo: Ride logged (no answer yet)",
  );

  // (c) When agent is stopped (answering=false), even a 0s-old unanswered page message shows immediately.
  const brandNew: ChatMessage = {
    ...note,
    id: "pg-stopped",
    author: { kind: "page", id: null, name: "page" },
    text: "Plan next week",
    suggestedByPage: false,
    createdAt: new Date(Date.now()).toISOString(),
  };
  rerender(
    <ChatMessages
      artifactId={artifact.id}
      messages={[brandNew]}
      viewerId={meId}
      ownerId={meId}
      ownerName="Leo"
      answering={false}
    />,
  );
  const stoppedRow = within(log)
    .getByText("Plan next week")
    .closest("article.sys") as HTMLElement;
  expect(stoppedRow).not.toBeNull();
  expect(stoppedRow.textContent).toBe(
    "Page, for Leo: Plan next week (no answer yet)",
  );
});

it("wires conversation.answering=true through ChatPanel for fresh and stale unanswered page messages (#3833)", async () => {
  const meId = fixtures.me.user.id;
  const freshAt = new Date(Date.now() - 60_000).toISOString();
  const staleAt = new Date(
    Date.now() - PAGE_UNANSWERED_AFTER_MS - 60_000,
  ).toISOString();
  server.use(
    http.get(`*${R.artifact(artifact.id)}`, () =>
      HttpResponse.json({
        ...artifact,
        comments: false,
        chat: true,
        access: "owner",
        owner: { ...artifact.owner, id: meId, name: "Leo" },
      }),
    ),
    http.get(`*${R.chat(artifact.id)}`, () =>
      HttpResponse.json({
        agent: "Cycling Coach",
        answering: true,
        unread: null,
        messages: [
          {
            ...note,
            id: "pg-stale",
            author: { kind: "page", id: null, name: "page" },
            text: "Stale event",
            suggestedByPage: false,
            createdAt: staleAt,
          },
          {
            ...note,
            id: "pg-fresh",
            author: { kind: "page", id: null, name: "page" },
            text: "Fresh event",
            suggestedByPage: false,
            createdAt: freshAt,
          },
        ],
      }),
    ),
  );
  mount(`/a/${artifact.id}`);
  fireEvent.click(await screen.findByRole("button", { name: "Chat" }));
  const log = await screen.findByRole("log", { name: "Messages" });
  const staleRow = (await within(log).findByText("Stale event")).closest(
    "article.sys",
  ) as HTMLElement;
  expect(staleRow.textContent).toBe(
    "Page, for Leo: Stale event (no answer yet)",
  );
  expect(within(log).queryByText("Fresh event")).toBeNull();
});

it("wires conversation.answering=false through ChatPanel so fresh unanswered page messages show immediately when stopped (#3833)", async () => {
  const meId = fixtures.me.user.id;
  const freshAt = new Date(Date.now() - 60_000).toISOString();
  server.use(
    http.get(`*${R.artifact(artifact.id)}`, () =>
      HttpResponse.json({
        ...artifact,
        comments: false,
        chat: true,
        access: "owner",
        owner: { ...artifact.owner, id: meId, name: "Leo" },
      }),
    ),
    http.get(`*${R.chat(artifact.id)}`, () =>
      HttpResponse.json({
        agent: "Cycling Coach",
        answering: false,
        unread: null,
        messages: [
          {
            ...note,
            id: "pg-fresh-stopped",
            author: { kind: "page", id: null, name: "page" },
            text: "Fresh stopped event",
            suggestedByPage: false,
            createdAt: freshAt,
          },
        ],
      }),
    ),
  );
  mount(`/a/${artifact.id}`);
  fireEvent.click(await screen.findByRole("button", { name: "Chat" }));
  const stoppedLog = await screen.findByRole("log", { name: "Messages" });
  const stoppedRow = (
    await within(stoppedLog).findByText("Fresh stopped event")
  ).closest("article.sys") as HTMLElement;
  expect(stoppedRow.textContent).toBe(
    "Page, for Leo: Fresh stopped event (no answer yet)",
  );
});

it("leaves Chat out when the artifact has disabled it", async () => {
  server.use(
    http.get(`*${R.artifact(artifact.id)}`, () =>
      HttpResponse.json({ ...artifact, chat: false }),
    ),
  );
  mount(`/a/${artifact.id}`);
  fireEvent.click(await screen.findByRole("button", { name: /^Comments/ }));
  expect(await screen.findByRole("tab", { name: /Decisions/ })).toBeVisible();
  expect(screen.queryByRole("tab", { name: "Chat" })).toBeNull();
});

it("draws the viewer's messages as a right bubble labelled You, matched by user id, the agent as a named left bubble, and other members and the page as before", async () => {
  const meId = fixtures.me.user.id;
  server.use(
    http.get(`*${R.artifact(artifact.id)}`, () =>
      HttpResponse.json({
        ...artifact,
        comments: false,
        chat: true,
        access: "viewer",
        // #4201: viewers only see Chat when the server grants comments.read (e.g. team/commenter).
        can: {
          edit: false,
          share: false,
          setVisibility: false,
          delete: false,
          transfer: false,
          move: false,
          dataWrite: false,
          readComments: true,
          comment: true,
          chat: false,
        },
      }),
    ),
    http.get(`*${R.chat(artifact.id)}`, () =>
      HttpResponse.json({
        agent: "Coach",
        answering: true,
        messages: [
          {
            ...note,
            id: "mine",
            // Same name and email as the viewer, but a different id: not theirs.
            author: {
              kind: "user",
              id: "impostor",
              name: fixtures.me.user.name,
            },
            text: "Not mine",
          },
          {
            ...note,
            id: "own",
            author: { kind: "user", id: meId, name: "Whatever it says" },
            text: "Mine",
            suggestedByPage: false,
          },
          {
            ...note,
            id: "ag",
            author: { kind: "agent", id: meId, name: "Coach" },
            text: "Hi",
            suggestedByPage: false,
          },
          {
            ...note,
            id: "pg",
            author: { kind: "page", id: null, name: "page" },
            text: "Try this",
            suggestedByPage: false,
          },
        ],
      }),
    ),
  );
  mount(`/a/${artifact.id}`);
  fireEvent.click(await screen.findByRole("button", { name: "Chat" }));
  const log = await screen.findByRole("log", { name: "Messages" });
  const bubble = (text: string) =>
    within(log).getByText(text).closest(".b") as HTMLElement;
  await within(log).findByText("Mine");
  expect(bubble("Mine")).toHaveClass("b", "me");
  expect(within(bubble("Mine")).getByText("You")).toBeVisible();
  // Other members and the page keep today's rendering: no bubble class.
  expect(within(log).getByText("Not mine").closest(".b")).toBeNull();
  expect(
    within(
      within(log).getByText("Not mine").closest("article") as HTMLElement,
    ).getByText(fixtures.me.user.name ?? "", { selector: "strong" }),
  ).toBeVisible();
  // An agent whose id equals the viewer's is still the agent's bubble.
  expect(bubble("Hi")).toHaveClass("ag");
  expect(within(bubble("Hi")).getByText("Coach")).toBeVisible();
  expect(within(log).getByText("Try this").closest(".b")).toBeNull();
  expect(
    within(
      within(log).getByText("Try this").closest("article") as HTMLElement,
    ).getByText(/^Page, for /, { selector: "strong" }),
  ).toBeVisible();
});

it("keeps a non-owner editor's own message plain on the shared draft, with no bubble", async () => {
  const draft = arts.find((a) => a.title === "Shared draft");
  if (!draft) throw new Error("Missing shared draft fixture");
  const meId = fixtures.me.user.id;
  expect(draft.access).toBe("editor");
  expect(draft.owner.id).not.toBe(meId);
  server.use(
    http.get(`*${R.artifact(draft.id)}`, () =>
      HttpResponse.json({ ...draft, chat: true }),
    ),
    http.get(`*${R.chat(draft.id)}`, () =>
      HttpResponse.json({
        agent: "Coach",
        answering: true,
        messages: [
          {
            ...note,
            id: "editor-own",
            author: { kind: "user", id: meId, name: "Editor me" },
            text: "Editor note",
            suggestedByPage: false,
          },
          {
            ...note,
            id: "ag",
            author: { kind: "agent", id: "session", name: "Coach" },
            text: "Agent hi",
            suggestedByPage: false,
          },
        ],
      }),
    ),
  );
  mount(`/a/${draft.id}`);
  fireEvent.click(await screen.findByRole("button", { name: /^Comments/ }));
  fireEvent.mouseDown(await screen.findByRole("tab", { name: "Chat" }), {
    button: 0,
  });
  const log = await screen.findByRole("log", { name: "Messages" });
  await within(log).findByText("Editor note");
  expect(within(log).getByText("Editor note").closest(".b")).toBeNull();
  expect(
    within(
      within(log).getByText("Editor note").closest("article") as HTMLElement,
    ).getByText("Editor me", { selector: "strong" }),
  ).toBeVisible();
  expect(within(log).queryByText("You")).toBeNull();
  expect(within(log).getByText("Agent hi").closest(".b")).toHaveClass("ag");
});

const chatFor = (agent: string | null, answering = agent !== null) =>
  server.use(
    http.get(`*${R.artifact(artifact.id)}`, () =>
      HttpResponse.json({
        ...artifact,
        comments: false,
        chat: true,
        access: "owner",
        // #3825: the composer shows only when the summary says this person may write.
        can: {
          edit: true,
          share: true,
          setVisibility: true,
          delete: true,
          transfer: true,
          move: true,
          dataWrite: true,
          chat: true,
        },
      }),
    ),
    http.get(`*${R.chat(artifact.id)}`, () =>
      HttpResponse.json({
        agent,
        answering,
        messages: [],
      }),
    ),
  );

it("draws the composer as one bar: photo, field named for the agent, Send", async () => {
  chatFor("Nutrition Coach");
  mount(`/a/${artifact.id}`);
  fireEvent.click(await screen.findByRole("button", { name: "Chat" }));
  const field = await screen.findByRole("textbox", { name: "Message" });
  expect(field).toHaveAttribute("placeholder", "Message Nutrition Coach…");
  expect(field).toHaveAttribute("rows", "1");
  expect(screen.getByRole("button", { name: "Add a photo" })).toBeVisible();
  expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
  expect(screen.queryByRole("button", { name: "Take photo" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Attach" })).toBeNull();
  fireEvent.change(field, { target: { value: "hi" } });
  expect(screen.getByRole("button", { name: "Send" })).toBeEnabled();
});

it("says 'Write a message…' when no agent is named", async () => {
  chatFor(null);
  mount(`/a/${artifact.id}`);
  fireEvent.click(await screen.findByRole("button", { name: "Chat" }));
  expect(
    await screen.findByRole("textbox", { name: "Message" }),
  ).toHaveAttribute("placeholder", "Write a message…");
});

it("still names a stopped agent in the placeholder", async () => {
  chatFor("Nutrition Coach", false);
  mount(`/a/${artifact.id}`);
  fireEvent.click(await screen.findByRole("button", { name: "Chat" }));
  expect(
    await screen.findByRole("textbox", { name: "Message" }),
  ).toHaveAttribute("placeholder", "Message Nutrition Coach…");
});

it("lists each live agent once and leaves out gone sessions in the agent picker", async () => {
  const base = fixtures.busAgents[0];
  const role = fixtures.busRoles[0];
  if (!base || !role) throw new Error("Missing bus fixtures");
  const agent = (
    id: string,
    name: string,
    state: "live" | "queued" | "away",
  ) => ({
    ...base,
    id,
    name,
    state,
    linked: true,
  });
  server.use(
    http.get(`*${R.artifact(artifact.id)}`, () =>
      HttpResponse.json({ ...artifact, chat: true, access: "owner" }),
    ),
    http.get(`*${R.chat(artifact.id)}`, () =>
      HttpResponse.json({
        agent: null,
        answering: false,
        unread: null,
        messages: [],
      }),
    ),
    http.get(`*${R.busAgents}`, () =>
      HttpResponse.json({
        agents: [
          agent("live1", "Chat 3810", "live"),
          agent("live1", "Chat 3810", "live"),
          agent("queued1", "Queued", "queued"),
          agent("away1", "Away", "away"),
          { ...agent("live2", "Unlinked", "live"), linked: false },
        ],
        live: true,
        droppedNotices: 0,
      }),
    ),
    http.get(`*${R.busRoles}`, () =>
      HttpResponse.json({
        roles: [
          { ...role, id: "r1", name: "manager" },
          { ...role, id: "r2", name: "Chat 3810", autoName: true },
          { ...role, id: "r3", name: "reviewer", vacant: true },
          { ...role, id: "r4", name: "away-role", awayHolder: true },
          {
            ...role,
            id: "r5",
            name: "unlinked-role",
            agentId: "live2",
            holderLinked: false,
          },
          {
            ...role,
            id: "r6",
            name: "unlinked-by-agent",
            agentId: "live2",
            holderLinked: undefined,
          },
        ],
        proposals: [],
        live: true,
      }),
    ),
  );
  mount(`/a/${artifact.id}`);
  fireEvent.click(await screen.findByRole("button", { name: /^Comments/ }));
  fireEvent.mouseDown(await screen.findByRole("tab", { name: "Chat" }), {
    button: 0,
  });
  expect(await screen.findByText("No agent is answering.")).toBeVisible();
  fireEvent.click(await screen.findByRole("button", { name: "Pick an agent" }));
  const select = await screen.findByLabelText("Who answers this page?");
  await screen.findByRole("option", { name: /^manager/ });
  const names = within(select)
    .getAllByRole("option")
    .map((o) => o.textContent?.replace(/ \(.*\)$/, ""));
  expect(names).toEqual(["Choose an agent or role", "manager", "Chat 3810"]);
});

it("shows a loading state in the agent picker until agents and roles finish loading (#3861)", async () => {
  const base = fixtures.busAgents[0];
  const role = fixtures.busRoles[0];
  if (!base || !role) throw new Error("Missing bus fixtures");
  let resolveAgents!: () => void;
  let resolveRoles!: () => void;
  const agentsGate = new Promise<void>((r) => {
    resolveAgents = r;
  });
  const rolesGate = new Promise<void>((r) => {
    resolveRoles = r;
  });
  server.use(
    http.get(`*${R.artifact(artifact.id)}`, () =>
      HttpResponse.json({ ...artifact, chat: true, access: "owner" }),
    ),
    http.get(`*${R.chat(artifact.id)}`, () =>
      HttpResponse.json({
        agent: null,
        answering: false,
        unread: null,
        messages: [],
      }),
    ),
    http.get(`*${R.busAgents}`, async () => {
      await agentsGate;
      return HttpResponse.json({
        agents: [
          { ...base, id: "live1", name: "Coach", state: "live", linked: true },
        ],
        live: true,
        droppedNotices: 0,
      });
    }),
    http.get(`*${R.busRoles}`, async () => {
      await rolesGate;
      return HttpResponse.json({
        roles: [{ ...role, id: "r1", name: "manager", holderLinked: true }],
        proposals: [],
        live: true,
      });
    }),
  );
  mount(`/a/${artifact.id}`);
  fireEvent.click(await screen.findByRole("button", { name: /^Comments/ }));
  fireEvent.mouseDown(await screen.findByRole("tab", { name: "Chat" }), {
    button: 0,
  });
  fireEvent.click(await screen.findByRole("button", { name: "Pick an agent" }));
  // While pending, show loading status and do not render an empty select.
  const loading = await screen.findByText("Loading agents…");
  expect(loading).toHaveAttribute("role", "status");
  expect(screen.queryByLabelText("Who answers this page?")).toBeNull();
  // Resolving only agents keeps loading until roles also resolve.
  resolveAgents();
  await Promise.resolve();
  expect(screen.getByText("Loading agents…")).toBeVisible();
  expect(screen.queryByLabelText("Who answers this page?")).toBeNull();
  // Once both resolve, the select renders with populated options.
  resolveRoles();
  const select = await screen.findByLabelText("Who answers this page?");
  const names = within(select)
    .getAllByRole("option")
    .map((o) => o.textContent?.replace(/ \(.*\)$/, ""));
  expect(names).toEqual(["Choose an agent or role", "manager", "Coach"]);
});
