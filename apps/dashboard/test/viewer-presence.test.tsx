import {
  type AgentProfile,
  type PresenceEntry,
  R,
  VIEWER_PRESENCE_FLAG,
  viewerPath,
} from "@oa/shared";
import { createHandlers } from "@oa/shared/mocks";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it, vi } from "vitest";
import { MentionedText } from "../src/viewer/comments/asks";
import { MentionMirror } from "../src/viewer/comments/MentionMirror";
import { CommentProfile } from "../src/viewer/comments/PersonCard";
import {
  mentionsWithPeople,
  personAsAgent,
} from "../src/viewer/comments/people";
import { createViewerPresence } from "../src/viewer/presence/roster";
import { arts, events, installHarness, mount, server } from "./harness";

installHarness();
const id = arts.find((a) => a.title === "Landing page")?.id ?? "";
const person = (i: number): PresenceEntry => ({
  key: String(i).padStart(16, "0"),
  kind: "person",
  name: `Visitor ${i}`,
  color: 1,
  named: true,
});
const me = person(0);
const animal = { id: "fox", color: 4 };
const agent: PresenceEntry = {
  ...person(1),
  kind: "agent",
  name: "Atlas",
  color: animal.color,
  agent: { animal, linked: true, owner: "Mira Chen", state: "editing" },
};
const anon: PresenceEntry = {
  ...person(2),
  kind: "anon",
  name: "Anonymous Duck",
  named: false,
  animal: "duck",
};
const profile: AgentProfile = {
  name: agent.name,
  animal,
  owner: "Mira Chen",
  state: "live",
};
const mine = {
  app: "Codex",
  machine: "Studio",
  namespace: "trips/field-notes",
  status: "Checking the route for day two",
};
function setup(enabled: boolean, top = true, detail: AgentProfile = profile) {
  events.presenceYou = () => me.key;
  const read = vi.fn(() => HttpResponse.json(detail));
  server.use(
    http.get(`*${R.agentProfile(id)}`, read),
    ...createHandlers({
      forYou: "calm",
      flags: { [VIEWER_PRESENCE_FLAG]: enabled, "viewer.top_nav_v2": top },
    }),
  );
  return read;
}
const send = async (viewers: PresenceEntry[]) => {
  await waitFor(() => expect(events.connections(id)).toBe(1));
  await act(async () => {
    events.emitPresence(id, [me, ...viewers]);
  });
};
const group = () => document.querySelector<HTMLElement>(".vp-group");
describe("viewer presence", () => {
  it.each([false, true])(
    "keeps matched, self, invited and failed tokens in sync (presence=%s)",
    (enabled) => {
      const people = [
        {
          kind: "user" as const,
          id: "mmmmmmmmmmmmmmmm",
          name: "Mira Chen",
          handle: "mira",
          me: true,
        },
        {
          kind: "user" as const,
          id: "nnnnnnnnnnnnnnnn",
          name: "Nina",
          handle: "nina",
          me: false,
          invited: true,
        },
      ];
      const atlas = {
        key: "agent:atlas",
        name: "Atlas",
        linked: true,
        animal,
        delivery: "delivered" as const,
      };
      const scout = {
        ...atlas,
        key: "agent:scout",
        name: "Scout",
        delivery: "gone" as const,
      };
      const mentions = mentionsWithPeople({ people, mentions: [atlas, scout] });
      const text = "@Atlas @mira @nina @Scout";
      const field = { current: document.createElement("textarea") };
      const { container } = render(
        <>
          <MentionMirror
            field={field}
            text={text}
            agents={[
              { ...atlas, online: true },
              ...people.map(personAsAgent),
              { ...scout, online: false },
            ]}
            presence={enabled}
          />
          <CommentProfile.Provider
            value={
              enabled
                ? {
                    artifactId: id,
                    thread: me.key,
                    comment: person(5).key,
                    audience: me.key,
                    restricted: false,
                  }
                : null
            }
          >
            <MentionedText body={text} mentions={mentions} />
          </CommentProfile.Provider>
        </>,
      );
      const chips = [...container.querySelectorAll("[data-mention-chip]")];
      const draft = [...container.querySelectorAll("[data-oa-pill]")];
      expect(chips.map((c) => c.textContent)).toEqual(text.split(" "));
      expect(chips.map((c) => c.textContent)).toEqual(
        draft.map((c) => c.textContent),
      );
      expect(draft.map((c) => c.getAttribute("data-oa-pill"))).toEqual([
        "",
        "me",
        "invited",
        "",
      ]);
      expect(chips.map((c) => c.hasAttribute("data-me"))).toEqual([
        false,
        true,
        false,
        false,
      ]);
      expect(chips.map((c) => c.hasAttribute("data-dashed"))).toEqual([
        false,
        false,
        true,
        enabled,
      ]);
      expect(
        container.querySelectorAll("[data-presence-mentions]"),
      ).toHaveLength(enabled ? 5 : 0);
    },
  );

  it("counts self outside the first hundred and keeps arrival order within tiers", () => {
    const store = createViewerPresence();
    const update = vi.fn();
    const off = store.subscribe(update);
    const viewing: PresenceEntry = {
      ...agent,
      key: person(5).key,
      agent: { owner: "Mira", state: "viewing" },
    };
    const viewers = [
      anon,
      person(4),
      viewing,
      person(3),
      agent,
      ...Array.from({ length: 95 }, (_, i) => person(i + 6)),
    ];
    store.receive({ type: "presence", total: 105, viewers }, me.key);
    const other = store.getSnapshot();
    expect(other?.total).toBe(104);
    expect(other?.viewers.slice(0, 4)).toEqual([
      agent,
      viewing,
      person(4),
      person(3),
    ]);
    expect(other?.viewers.at(-1)).toEqual(anon);
    expect(viewers[0]).toBe(anon);
    off();
    store.clear();
    expect(update).toHaveBeenCalledTimes(1);
    expect(store.getSnapshot()).toBeNull();
  });
  it("ignores presence frames with the flag off, including on a direct link", async () => {
    const read = setup(false);
    const router = mount(viewerPath(id));
    await send([agent, person(4)]);
    await waitFor(() =>
      expect(document.querySelector("[data-topnav-bar1]")).toBeTruthy(),
    );
    expect(group()).toBeNull();
    await act(async () => {
      await router.navigate({
        to: `/agents/profile/${id}?viewer=${agent.key}`,
      });
    });
    expect(await screen.findByText("Page not found")).toBeVisible();
    expect(read).not.toHaveBeenCalled();
  });
  it("hides when alone, sorts editing first, keeps the count slot and restores focus on Escape", async () => {
    setup(true, true, { ...profile, mine });
    mount(viewerPath(id));
    await send([]);
    expect(group()).toBeNull();
    await send([anon, person(3), agent]);
    await waitFor(() =>
      expect(group()).toHaveAccessibleName("3 others viewing this artifact"),
    );
    const faces = group() as HTMLElement;
    expect(faces.closest("[data-topnav-bar1]")).toBeTruthy();
    expect(
      faces.parentElement?.querySelector(".vp-group ~ [data-for-you-bell]"),
    ).toBeTruthy();
    const first = within(faces).getByRole("button", {
      name: "Atlas, editing, show viewers",
    });
    expect(first.querySelector('[data-animal="fox"]')).toBeTruthy();
    const more = within(faces).getByRole("button", { name: "2 more here" });
    fireEvent.click(more);
    const dialog = await screen.findByRole("dialog", { name: "Others here" });
    const rows = within(dialog).getAllByRole("button");
    expect(rows[0]).toHaveFocus();
    expect(rows[0]).toHaveTextContent("Atlas");
    expect(rows[1]).toHaveTextContent("Visitor 3");
    expect(rows[2]).toHaveTextContent("Anonymous Duck");
    fireEvent.click(rows[0] as HTMLElement);
    expect(await screen.findByText(mine.status)).toHaveAttribute(
      "title",
      mine.status,
    );
    expect(screen.getByText("Open agent page")).toHaveAttribute(
      "href",
      `/agents/profile/${id}?viewer=${agent.key}`,
    );
    fireEvent.click(screen.getByText("All viewers"));
    fireEvent.keyDown(document, { key: "Escape" });
    expect(more).toHaveFocus();
    expect(document.querySelector(".vp-panel")).toBeNull();
    await send([]);
    await waitFor(() => expect(group()).toBeNull());
  });
  it.each([
    ["classic", "", ".oa-vt"],
    ["full", "/full", null],
  ] as const)(
    "shows generic and unlinked faces without requesting profiles in %s",
    async (_variant, suffix, bar) => {
      const read = setup(true, false);
      mount(viewerPath(id) + suffix);
      await send([
        { ...agent, agent: undefined, name: "Agent", named: false },
        {
          ...agent,
          key: person(6).key,
          name: "Code tool",
          agent: { owner: "Sam", state: "viewing" },
        },
      ]);
      await waitFor(() => expect(group()).toBeTruthy());
      const faces = group() as HTMLElement;
      if (bar) expect(faces.closest(bar)).toBeTruthy();
      fireEvent.click(
        within(faces).getByRole("button", { name: "Agent, show viewers" }),
      );
      fireEvent.click(screen.getByRole("button", { name: "Agent" }));
      const card = screen.getByRole("dialog", { name: "Agent" });
      expect(card).not.toHaveTextContent("Not linked");
      expect(card.querySelector("a")).toBeNull();
      fireEvent.click(screen.getByText("All viewers"));
      fireEvent.click(
        within(screen.getByRole("dialog", { name: "Others here" })).getByRole(
          "button",
          { name: /Code tool/ },
        ),
      );
      expect(screen.getByText("Not linked")).toBeVisible();
      expect(read).not.toHaveBeenCalled();
    },
  );
  it.each([true, false])(
    "shows only the reader's authorized profile fields (owner %s)",
    async (owner) => {
      const data = {
        ...profile,
        state: "away" as const,
        ...(owner && {
          mine: {
            ...mine,
            lastActiveAt: new Date(Date.now() - 3600000).toISOString(),
          },
        }),
        work: [
          {
            artifactId: id,
            at: new Date().toISOString(),
            title: "Trip",
            version: 2,
          },
        ],
        asks: [],
      };
      setup(true, true, data);
      mount(`/agents/profile/${id}?viewer=${agent.key}`);
      expect(await screen.findByText("Recent work")).toBeVisible();
      expect(screen.getByText("No open asks.")).toBeVisible();
      expect(screen.getByText("Trip").closest("a")).toHaveAttribute(
        "href",
        viewerPath(id, 2),
      );
      expect(!!screen.queryByText("Where it runs")).toBe(owner);
      expect(!!screen.queryByText(mine.status)).toBe(owner);
      expect(!!screen.queryByText(/last seen/)).toBe(owner);
    },
  );
});
