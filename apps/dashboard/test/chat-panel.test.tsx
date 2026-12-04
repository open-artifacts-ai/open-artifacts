import { type ChatMessage, R } from "@oa/shared";
import { fireEvent, screen } from "@testing-library/react";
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

const chatFor = (agent: string | null, answering = agent !== null) =>
  server.use(
    http.get(`*${R.artifact(artifact.id)}`, () =>
      HttpResponse.json({
        ...artifact,
        comments: false,
        chat: true,
        access: "owner",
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
