import { type ChatMessage, R } from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import { fireEvent, screen, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { expect, it } from "vitest";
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
      }),
    ),
    http.get(`*${R.chat(artifact.id)}`, () =>
      HttpResponse.json({
        agent: null,
        answering: false,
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
  expect(screen.getAllByText("Hello")).toHaveLength(2);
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
