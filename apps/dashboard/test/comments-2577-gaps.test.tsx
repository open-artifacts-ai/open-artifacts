// #2577 client-only UI gaps 2 and 6 in the comments surface.
import { type ArtifactAgent, R, viewerPath } from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import {
  configure,
  fireEvent,
  getConfig,
  screen,
  waitFor,
} from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { installHarness, mount, server } from "./harness";
import { FIRST_LOAD_MS } from "./timeouts";

type Opts = { onHello: () => void; iframe: HTMLIFrameElement; url: string };
vi.mock("../src/viewer/bridge", async () => {
  const { loadArtifactFrame } = await import("../src/viewer/frame");
  return {
    createBridge: (o: Opts) => {
      loadArtifactFrame(o.iframe, o.url);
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

const heldAgent: ArtifactAgent = {
  key: "agent:Web",
  name: "Web",
  online: true,
  owner: "Sam",
  askState: "held",
};

const openComments = async () => {
  mount(viewerPath(OWNED));
  const toggle = await screen.findByRole("button", { name: /^Comments/i });
  if (!screen.queryByRole("complementary", { name: "Comments" })) {
    fireEvent.click(toggle);
  }
  return screen.findByRole("textbox", { name: "Comment on the whole page" });
};

describe("#2577 client-only comment UI gaps (2 & 6)", () => {
  it("shows '<Owner>\\'s agent answers once <Owner> allows it.' before sending when mentioning a held agent (gap 2)", async () => {
    server.use(
      http.get(`*${R.artifactAgents(OWNED)}`, () =>
        HttpResponse.json([heldAgent]),
      ),
    );
    const box = await openComments();
    fireEvent.focus(box);
    fireEvent.change(box, { target: { value: "hi @Web can you check?" } });
    expect(
      await screen.findByText("Sam's agent answers once Sam allows it."),
    ).toBeInTheDocument();

    fireEvent.change(box, { target: { value: "hi without mention" } });
    await waitFor(() =>
      expect(
        screen.queryByText("Sam's agent answers once Sam allows it."),
      ).toBeNull(),
    );
  });

  it("shows the rate-limit line with owner name and plain-text 'Agents can\\'t ask other people\\'s agents.' (gap 6)", async () => {
    const now = new Date().toISOString();
    server.use(
      http.get(`*${R.comments(OWNED)}`, () =>
        HttpResponse.json({
          open: 1,
          truncated: false,
          threads: [
            {
              id: "t_rate",
              anchor: { kind: "note" },
              version: 1,
              status: "open",
              resolvedBy: null,
              resolvedAt: null,
              createdAt: now,
              comments: [
                {
                  id: "c_rate",
                  body: "@Web check this",
                  author: { kind: "user", name: "Alice Lee", me: true },
                  createdAt: now,
                  editedAt: null,
                  typed: true,
                  can: { edit: false, delete: false },
                  mentions: [
                    {
                      key: "agent:Web",
                      name: "Web",
                      for: "Sam Patel",
                      delivery: "gone",
                    },
                  ],
                  notice:
                    "That's a lot of mentions. Try again in a few minutes.",
                },
                {
                  id: "c_agent_ask",
                  body: "@Web please check",
                  author: {
                    kind: "agent",
                    name: "Docs",
                    for: "Dev Patel",
                    linked: true,
                    me: false,
                  },
                  createdAt: now,
                  editedAt: null,
                  typed: true,
                  can: { edit: false, delete: false },
                  mentions: [
                    {
                      key: "agent:Web",
                      name: "Web",
                      for: "Sam Patel",
                      delivery: "gone",
                    },
                  ],
                },
              ],
            },
          ],
        }),
      ),
    );
    await openComments();
    expect(
      await screen.findByText(
        "You've asked Sam's agents 10 times this hour. Try again in a few minutes, or mention Sam.",
      ),
    ).toBeInTheDocument();
    expect(
      await screen.findByText("Agents can't ask other people's agents."),
    ).toBeInTheDocument();
  });
});
