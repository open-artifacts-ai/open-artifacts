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
