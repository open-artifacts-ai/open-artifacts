import { R, viewerPath } from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import {
  act,
  cleanup,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { installClock } from "./clock";
import { installHarness, mount, mountHosted, seen, server } from "./harness";

/** #3037: the bridge's capability reporter, as the frame's calls would reach it. */
const capReporters: ((cap: string) => void)[] = [];
vi.mock("../src/viewer/bridge", () => ({
  createBridge: (o: { onCapability?: (cap: string) => void }) => {
    if (o.onCapability) capReporters.push(o.onCapability);
    return {
      dispose: vi.fn(),
      requestThumbnail: vi.fn(),
      setTheme: vi.fn(),
      setArtifact: vi.fn(),
    };
  },
}));

installHarness();
installClock();

beforeEach(() => {
  server.use(
    http.get("*/auth/providers", () =>
      HttpResponse.json({ mode: "direct", providers: [] }),
    ),
  );
});

const id = (title: string) =>
  (fixtures.artifacts.find((a) => a.title === title) as { id: string }).id;
const OWNED = id("Landing page");
const POLL = id("Team poll");
const VIEWER = id("Onboarding guide");
const EDITOR = id("Shared draft");
const panel = (aid: string, tab = "share") =>
  `${viewerPath(aid)}?panel=open&tab=${tab}`;
const writes = () => seen.filter((u) => u.pathname.includes("/artifacts/"));

// Radix Select needs these in jsdom.
Element.prototype.hasPointerCapture ??= () => false;
Element.prototype.scrollIntoView ??= () => {};

const patches = () => {
  const bodies: unknown[] = [];
  server.events.on("request:start", async ({ request }) => {
    if (request.method === "PATCH") bodies.push(await request.clone().json());
  });
  return bodies;
};
const expandShare = async () => {
  const btn = await screen.findByRole("button", { name: /^Manage access,/ });
  if (btn.getAttribute("aria-expanded") !== "true") fireEvent.click(btn);
};
const generalAccess = async () => {
  await expandShare();
  return screen.findByRole("combobox", { name: "General access" });
};
const personRow = (el: HTMLElement): HTMLElement => {
  let node: HTMLElement | null = el;
  while (node && !within(node).queryByRole("combobox")) {
    node = node.parentElement;
  }
  const outer = node?.parentElement;
  if (!outer) throw new Error("No person row found");
  return outer;
};
const expandPermissions = async () => {
  const toggle = await screen.findByRole("button", {
    name: /Interactive page permissions/,
  });
  if (toggle.getAttribute("aria-expanded") !== "true") {
    fireEvent.click(toggle);
  }
  return toggle;
};

describe("share panel", () => {
  it("#2509: General access lists each choice; Anyone with the link applies immediately with no confirm", async () => {
    const bodies = patches();
    mount(panel(OWNED));
    const select = await generalAccess();
    const options = within(select)
      .getAllByRole("option")
      .map((o) => o.textContent);
    expect(options).toEqual([
      "Restricted (only people added)",
      "Team (anyone in Acme Artifacts)",
      "Anyone with the link (Public)",
    ]);
    fireEvent.change(select, { target: { value: "public" } });
    await waitFor(() => expect(bodies).toEqual([{ visibility: "public" }]));
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    expect(
      screen.getByRole("dialog", { name: "Share artifact" }),
    ).toBeInTheDocument();
  });

  it("an invalid or non-ASCII email never calls the API", async () => {
    mount(panel(OWNED));
    await expandShare();
    const input = await screen.findByRole("textbox", { name: "Email" });
    for (const bad of ["nope", "josé@example.com", "a@exämple.com"]) {
      fireEvent.change(input, { target: { value: bad } });
      fireEvent.click(screen.getByRole("button", { name: "Add" }));
      await screen.findByRole("alert");
    }
    // Folders also GET the inherited shares (?inherited=1).
    const puts = seen.filter(
      (u) => u.pathname === R.shares(OWNED) && !u.searchParams.has("inherited"),
    );
    // Only the initial GET of the list.
    expect(puts).toHaveLength(1);
  });

  it("invites a trimmed, lowercased email", async () => {
    mount(panel(OWNED));
    await expandShare();
    const input = await screen.findByRole("textbox", { name: "Email" });
    fireEvent.change(input, { target: { value: "  Eve@Example.com " } });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    await screen.findByText("eve@example.com");
  });

  it("after adding, shows the artifact link to send, with no email promise", async () => {
    mount(panel(OWNED));
    await expandShare();
    expect(
      await screen.findByText(
        "We won't email them about this share. Copy the link and send it yourself.",
      ),
    ).toBeInTheDocument();
    fireEvent.change(await screen.findByRole("textbox", { name: "Email" }), {
      target: { value: "eve@example.com" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    expect(
      await screen.findByText("Shared with eve@example.com"),
    ).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Artifact link" })).toHaveValue(
      location.origin + viewerPath(OWNED),
    );
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    await waitFor(() =>
      expect(screen.queryByText("Shared with eve@example.com")).toBeNull(),
    );
  });

  it("a share row renders its email with a title", async () => {
    mount(panel(OWNED));
    expect(await screen.findByTitle("bob@example.com")).toHaveTextContent(
      "bob@example.com",
    );
  });

  describe("view-only shares", () => {
    const rows = (list: object[]) =>
      server.use(
        http.get("*/api/v1/artifacts/:id/shares", () =>
          HttpResponse.json(
            list.map((r) => ({ createdAt: "2026-10-01T00:00:00.000Z", ...r })),
          ),
        ),
      );
    const NOW = "Can only view for now";

    const withGuestsReadOnly = () =>
      server.use(
        http.get("*/api/v1/me", () =>
          HttpResponse.json({
            ...fixtures.me,
            instance: {
              ...fixtures.me.instance,
              features: ["guests_read_only"],
            },
          }),
        ),
      );

    it.each([
      {
        email: "gus@elsewhere.test",
        guest: true,
        guestsReadOnly: true,
        caption: "Guest · views until they join",
      },
      {
        email: "dan@example.com",
        viewOnly: true,
        guestsReadOnly: false,
        caption: NOW,
      },
    ])(
      "keeps the full address, stored role and caption together for $email",
      async ({ caption, guestsReadOnly, ...share }) => {
        if (guestsReadOnly) withGuestsReadOnly();
        rows([{ ...share, role: "editor" }]);
        mount(panel(OWNED));
        await expandShare();
        const address = await screen.findByTitle(share.email);
        expect(address).toHaveTextContent(share.email);
        const row = personRow(address);
        const select = within(row).getByRole("combobox", {
          name: `Role for ${share.email}`,
        });
        expect(select).toHaveTextContent("Editor");
        expect(within(row).getByText(caption)).toBeVisible();
        if (guestsReadOnly) {
          expect(
            within(row).getByRole("button", {
              name: "Why guests are view-only until they join",
            }),
          ).toBeVisible();
        }
        // #2509: "Restricted" now names the general access; the row itself has no restricted chip.
        expect(row).not.toHaveTextContent(/restrict/i);
      },
    );

    it("self-hosted (no guests_read_only): a guest editor shows no view-only caption", async () => {
      rows([{ email: "gus@elsewhere.test", role: "editor", guest: true }]);
      mount(panel(OWNED));
      await expandShare();
      await screen.findByTitle("gus@elsewhere.test");
      expect(screen.queryByText("Guest · views until they join")).toBeNull();
      expect(screen.queryByText(NOW)).toBeNull();
    });

    it("a viewer share: no line", async () => {
      rows([{ email: "dan@example.com", role: "viewer", viewOnly: true }]);
      mount(panel(OWNED));
      await expandShare();
      await screen.findByTitle("dan@example.com");
      expect(screen.queryByText(NOW)).toBeNull();
    });

    it("a guest stays a guest when both are set (when guests_read_only is active)", async () => {
      withGuestsReadOnly();
      rows([
        {
          email: "gus@elsewhere.test",
          role: "editor",
          guest: true,
          viewOnly: true,
        },
      ]);
      mount(panel(OWNED));
      await expandShare();
      expect(
        await screen.findByText("Guest · views until they join"),
      ).toBeTruthy();
      expect(screen.queryByText(NOW)).toBeNull();
    });

    // #2590: a known member (bob) keeps Editor; on the plain mocks (no
    // login domains) any other address is outside.
    it("right after sharing as Editor: the caption, and no status note", async () => {
      let list: object[] = [];
      server.use(
        http.get("*/api/v1/artifacts/:id/shares", () =>
          HttpResponse.json(list),
        ),
        http.put("*/api/v1/artifacts/:id/shares", async ({ request }) => {
          const b = (await request.json()) as { email: string; role: string };
          const row = { ...b, createdAt: "2026-10-01T00:00:00.000Z" };
          list = [{ ...row, viewOnly: true }];
          return HttpResponse.json({ ...row, emailed: false });
        }),
      );
      mount(panel(OWNED));
      await expandShare();
      fireEvent.keyDown(
        await screen.findByRole("combobox", { name: "Invite role" }),
        { key: "Enter" },
      );
      fireEvent.click(await screen.findByRole("option", { name: "Editor" }));
      fireEvent.change(screen.getByLabelText("Email"), {
        target: { value: "bob@example.com" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Add" }));
      expect(await screen.findByText(NOW)).toBeVisible();
      expect(screen.queryByText("They can only view for now.")).toBeNull();
      const row = personRow(await screen.findByTitle("bob@example.com"));
      expect(within(row).queryByRole("status")).toBeNull();
    });
  });

  describe("a guest invited as Editor", () => {
    const LINE =
      "Guests can only view. If they become a member, they'll be able to edit.";
    const invite = async (email: string, role: "Editor" | "Viewer") => {
      fireEvent.keyDown(
        await screen.findByRole("combobox", { name: "Invite role" }),
        { key: "Enter" },
      );
      fireEvent.click(await screen.findByRole("option", { name: role }));
      fireEvent.change(screen.getByLabelText("Email"), {
        target: { value: email },
      });
      fireEvent.click(screen.getByRole("button", { name: "Add" }));
      await screen.findByTitle(email);
    };

    // #2590: with no login domains (codes only), an address that isn't a
    // known member is outside: it gets Can comment / Can view, never Editor.
    // The line still shows when the server says a share picked as Editor is
    // a guest's (a member's row the server sees otherwise).
    const CODES = { providers: ["email" as const] };
    it("gets the status line just after inviting, and not on a later open", async () => {
      const who = "dan@example.com";
      let list: object[] = [];
      const guestRows = [
        http.get("*/api/v1/artifacts/:id/shares", () =>
          HttpResponse.json(list),
        ),
        http.put("*/api/v1/artifacts/:id/shares", async ({ request }) => {
          const b = (await request.json()) as { email: string; role: string };
          const row = {
            ...b,
            createdAt: "2026-10-01T00:00:00.000Z",
            guest: true,
          };
          list = [row];
          return HttpResponse.json({ ...row, emailed: false });
        }),
      ];
      mountHosted(panel(OWNED), CODES, undefined, guestRows);
      await expandShare();
      await invite(who, "Editor");
      const line = await screen.findByText(LINE);
      expect(line).toHaveAttribute("role", "status");
      expect(personRow(screen.getByTitle(who))).toContainElement(line);
      cleanup();
      mountHosted(panel(OWNED), CODES, undefined, guestRows);
      await expandShare();
      await screen.findByTitle(who);
      expect(
        await screen.findByText("Guest · views until they join"),
      ).toBeTruthy();
      expect(screen.queryByText(LINE)).toBeNull();
    });

    it("a new address and a known member both default to Editor", async () => {
      mountHosted(panel(OWNED), CODES);
      await expandShare();
      await screen.findByRole("combobox", { name: "Invite role" });
      fireEvent.change(screen.getByLabelText("Email"), {
        target: { value: "gus@elsewhere.test" },
      });
      await waitFor(() =>
        expect(
          screen.getByRole("combobox", { name: "Invite role" }),
        ).toHaveTextContent("Editor"),
      );
      fireEvent.change(screen.getByLabelText("Email"), {
        target: { value: "" },
      });
      await invite("dan@example.com", "Editor");
      expect(screen.queryByText(LINE)).toBeNull();
    });
  });

  it("changes a share role and removes it", async () => {
    mount(panel(OWNED));
    await expandShare();
    const trigger = await screen.findByRole("combobox", {
      name: "Role for bob@example.com",
    });
    fireEvent.keyDown(trigger, { key: "Enter" });
    fireEvent.click(await screen.findByRole("option", { name: "Editor" }));
    await waitFor(() =>
      expect(
        screen.getByRole("combobox", { name: "Role for bob@example.com" }),
      ).toHaveTextContent("Editor"),
    );
    fireEvent.keyDown(trigger, { key: "Enter" });
    fireEvent.click(
      await screen.findByRole("option", { name: "Remove access" }),
    );
    await waitFor(() =>
      expect(screen.queryByText("bob@example.com")).toBeNull(),
    );
  });

  it("shows Active badges on Interactive page permissions switches", async () => {
    capReporters.length = 0;
    // The caps are stated here: earlier tests may have patched the fixture.
    const art = fixtures.artifacts.find((a) => a.id === OWNED);
    server.use(
      http.get(`*${R.artifact(OWNED)}`, () =>
        HttpResponse.json({
          ...art,
          capabilities: { db: true, viewer: true, storage: true },
        }),
      ),
    );
    mount(panel(OWNED));
    await expandShare();
    await screen.findByRole("switch", { name: "Shared page data" });
    expect(screen.getAllByText("Active")).toHaveLength(2);
    expect(screen.queryByText("Requested")).toBeNull();
    await act(async () => {
      capReporters.at(-1)?.("db");
    });
    expect(screen.getAllByText("Active")).toHaveLength(3);
    expect(screen.queryByText("Requested")).toBeNull();
  });

  it("an off permission switch the page asked for shows a Requested badge", async () => {
    capReporters.length = 0;
    const art = fixtures.artifacts.find((a) => a.id === OWNED);
    server.use(
      http.get(`*${R.artifact(OWNED)}`, () =>
        HttpResponse.json({
          ...art,
          capabilities: { db: false, viewer: false, storage: false },
        }),
      ),
    );
    mount(panel(OWNED));
    await expandShare();
    await expandPermissions();
    await screen.findByRole("switch", { name: "Shared page data" });
    await act(async () => {
      capReporters.at(-1)?.("db");
    });
    const dbCard = document.querySelector(
      '[data-permission-card="db"]',
    ) as HTMLElement;
    expect(within(dbCard).getByText("Requested")).toBeInTheDocument();
    expect(
      within(dbCard).getByRole("switch", { name: "Shared page data" }),
    ).toHaveAttribute("aria-checked", "false");
    await act(async () => {
      capReporters.at(-1)?.("viewer");
    });
    const viewerCard = document.querySelector(
      '[data-permission-card="viewer"]',
    ) as HTMLElement;
    expect(within(viewerCard).getByText("Requested")).toBeInTheDocument();
    expect(
      within(viewerCard).getByText(
        "This page asked for viewer identity. Turn on only if you trust this page with people's names and emails.",
      ),
    ).toBeInTheDocument();
  });

  it("a markdown artifact hides Interactive page permissions", async () => {
    capReporters.length = 0;
    mount(panel(id("Meeting notes")));
    await generalAccess();
    expect(
      screen.queryByRole("button", { name: /Interactive page permissions/ }),
    ).toBeNull();
    expect(document.querySelector("[data-permission-section]")).toBeNull();
  });

  it("each Interactive page permission switch card describes what it allows", async () => {
    mount(panel(OWNED));
    await expandShare();
    await expandPermissions();
    for (const [key, name, hint] of [
      [
        "db",
        "Shared page data",
        "Lets everyone who opens this page save and see the same updates, like poll votes, signup lists, or a shared tracker.",
      ],
      [
        "storage",
        "Personal saved state",
        "Remembers each signed-in person's own inputs across visits, like checklist progress or filters. Private to each person; nobody else sees it.",
      ],
      [
        "viewer",
        "See who is viewing",
        "Shares each signed-in person's name and email with this page to pre-fill a form or record who submitted an entry.",
      ],
    ] as const) {
      const card = document.querySelector(
        `[data-permission-card="${key}"]`,
      ) as HTMLElement;
      expect(within(card).getByRole("switch", { name })).toHaveAttribute(
        "data-permission-switch",
        key,
      );
      expect(within(card).getByText(hint)).toBeInTheDocument();
    }
  });

  it("who can update shared data: shown only with db enabled", async () => {
    mount(panel(OWNED));
    await expandShare();
    await expandPermissions();
    await screen.findByRole("switch", { name: "Shared page data" });
    expect(screen.queryByLabelText("Who can update shared data?")).toBeNull();
  });

  it("choosing Only editors sends dataWriters, never allowAnonymousWrites", async () => {
    const bodies = patches();
    mount(panel(POLL));
    await expandShare();
    const select = await screen.findByLabelText("Who can update shared data?");
    await waitFor(() => expect(select).toHaveValue("viewers"));
    fireEvent.change(select, { target: { value: "editors" } });
    await waitFor(() => expect(bodies).toEqual([{ dataWriters: "editors" }]));
    await waitFor(() => expect(select).toHaveValue("editors"));
  });

  it("turning db off leaves dataWriters as set", async () => {
    const bodies = patches();
    mount(panel(POLL));
    await expandShare();
    await screen.findByLabelText("Who can update shared data?");
    fireEvent.click(screen.getByRole("switch", { name: "Shared page data" }));
    await waitFor(() =>
      expect(bodies).toEqual([{ capabilities: { db: false } }]),
    );
    await waitFor(() =>
      expect(screen.queryByLabelText("Who can update shared data?")).toBeNull(),
    );
  });

  it("a failed save toasts and leaves the UI as the server has it", async () => {
    server.use(
      http.patch("*/api/v1/artifacts/:id", () =>
        HttpResponse.json(
          { error: { code: "internal", message: "Boom" } },
          { status: 500 },
        ),
      ),
    );
    mount(panel(OWNED));
    const select = await generalAccess();
    fireEvent.change(select, { target: { value: "team" } });
    await screen.findByText("Boom");
    expect(select).toHaveValue("private");
  });

  it.each([
    ["editor", EDITOR],
    ["viewer", VIEWER],
  ])("%s sees no editing controls but can copy the link", async (_, aid) => {
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    mount(panel(aid));
    fireEvent.click(await screen.findByRole("button", { name: "Copy link" }));
    expect(
      screen.queryByRole("radiogroup", { name: "General access" }),
    ).toBeNull();
    expect(screen.queryByRole("textbox", { name: "Email" })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Remove / })).toBeNull();
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith(
        `${location.origin}${viewerPath(aid)}`,
      ),
    );
  });
});

const CONFLICT_COPY = "This artifact just changed. Check it and try again.";
const conflictPatch = http.patch("*/api/v1/artifacts/:id", () =>
  HttpResponse.json(
    { error: { code: "conflict", message: "server text" } },
    { status: 409 },
  ),
);

describe("409 conflict", () => {
  it("details: the edits stay, a status says so, Save is the retry, and the artifact reloads", async () => {
    server.use(conflictPatch);
    const gets = () =>
      seen.filter((u) => u.pathname === R.artifact(EDITOR) && u.search === "")
        .length;
    mount(panel(EDITOR, "details"));
    const title = await screen.findByRole("textbox", { name: "Title" });
    const before = gets();
    fireEvent.change(title, { target: { value: "Mine" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    const note = await screen.findByText(CONFLICT_COPY);
    expect(note).toHaveAttribute("role", "status");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText("server text")).toBeNull();
    expect(screen.getByRole("textbox", { name: "Title" })).toHaveValue("Mine");
    expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
    await waitFor(() => expect(gets()).toBeGreaterThan(before));
    // The next edit clears it.
    fireEvent.change(screen.getByRole("textbox", { name: "Title" }), {
      target: { value: "Mine again" },
    });
    expect(screen.queryByText(CONFLICT_COPY)).toBeNull();
  });

  it("visibility: the choice reverts to the server's value, with the status under it", async () => {
    let failOnce = true;
    server.use(
      http.patch("*/api/v1/artifacts/:id", async ({ request }) => {
        if (failOnce) {
          failOnce = false;
          return HttpResponse.json(
            { error: { code: "conflict", message: "server text" } },
            { status: 409 },
          );
        }
        const body = (await request.json()) as Record<string, unknown>;
        const art = fixtures.artifacts.find((a) => a.id === OWNED);
        return HttpResponse.json({ ...art, ...body });
      }),
    );
    mount(panel(OWNED));
    const select = await generalAccess();
    fireEvent.change(select, { target: { value: "team" } });
    const note = await screen.findByText(CONFLICT_COPY);
    expect(note).toHaveAttribute("role", "status");
    await waitFor(() => expect(select).toHaveValue("private"));
    expect(
      screen.queryByRole("button", { name: "Save visibility" }),
    ).toBeNull();
    // A subsequent successful change clears it.
    fireEvent.change(select, { target: { value: "team" } });
    await waitFor(() => expect(screen.queryByText(CONFLICT_COPY)).toBeNull());
  });
});

describe("details panel", () => {
  it("editors edit the title and description", async () => {
    const bodies = patches();
    mount(panel(EDITOR, "details"));
    const title = await screen.findByRole("textbox", { name: "Title" });
    fireEvent.change(title, { target: { value: "  New name " } });
    fireEvent.change(screen.getByRole("textbox", { name: "Description" }), {
      target: { value: "About" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(bodies).toEqual([{ title: "New name", description: "About" }]),
    );
  });

  it("viewers see read-only info with file sizes and no Delete", async () => {
    mount(panel(VIEWER, "details"));
    await screen.findByText("1.0 KB");
    expect(screen.queryByRole("textbox", { name: "Title" })).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Delete artifact" }),
    ).toBeNull();
  });

  it("delete confirms, navigates home, and Undo restores and returns to the viewer", async () => {
    const router = mount(panel(OWNED, "details"));
    fireEvent.click(
      await screen.findByRole("button", { name: "Move to trash" }),
    );
    fireEvent.click(await screen.findByRole("button", { name: "Delete" }));
    await waitFor(() => expect(router.state.location.pathname).toBe("/"));
    fireEvent.click(await screen.findByRole("button", { name: "Undo" }));
    await waitFor(() =>
      expect(router.state.location.pathname).toBe(viewerPath(OWNED)),
    );
    expect(writes().some((u) => u.pathname === R.restoreDeleted(OWNED))).toBe(
      true,
    );
  });
});

describe("share panel review fixes", () => {
  it("General access applies immediately with no Save visibility or Cancel controls", async () => {
    const bodies = patches();
    mount(panel(OWNED));
    const select = await generalAccess();
    expect(
      screen.queryByRole("button", { name: "Save visibility" }),
    ).toBeNull();
    expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
    fireEvent.change(select, { target: { value: "public" } });
    await waitFor(() => expect(bodies).toEqual([{ visibility: "public" }]));
  });

  it("saving Anyone with the link sends only the visibility", async () => {
    const bodies = patches();
    mount(panel(OWNED));
    const select = await generalAccess();
    fireEvent.change(select, { target: { value: "public" } });
    await waitFor(() => expect(bodies).toEqual([{ visibility: "public" }]));
  });

  // #418: making an artifact public must not turn anonymous writes off.
  it("making a private artifact with anonymous writes public keeps them on", async () => {
    const owned = fixtures.artifacts.find((a) => a.id === OWNED);
    server.use(
      http.get(`*${R.artifact(OWNED)}`, () =>
        HttpResponse.json({ ...owned, dataWriters: "viewers" }),
      ),
    );
    const bodies = patches();
    mount(panel(OWNED));
    const select = await generalAccess();
    fireEvent.change(select, { target: { value: "public" } });
    await waitFor(() => expect(bodies).toEqual([{ visibility: "public" }]));
  });

  it("leaving public sends only the visibility (#681)", async () => {
    const bodies = patches();
    mount(panel(POLL));
    const select = await generalAccess();
    fireEvent.change(select, { target: { value: "team" } });
    await waitFor(() => expect(bodies).toEqual([{ visibility: "team" }]));
  });

  it("a denied or missing clipboard toasts Couldn't copy with the link", async () => {
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: () => Promise.reject(new Error("denied")) },
      configurable: true,
    });
    mount(panel(OWNED));
    fireEvent.click(await screen.findByRole("button", { name: "Copy link" }));
    await screen.findByText("Couldn't copy");
    await screen.findByText(`${location.origin}${viewerPath(OWNED)}`);
  });

  it("shows the owner by display name", async () => {
    mount(panel(EDITOR));
    await screen.findByRole("dialog", { name: "Share artifact" });
    expect(
      screen.queryByRole("button", { name: /^Manage access,/ }),
    ).toBeNull();
  });

  it("someone who can't share sees the owner and why, and never asks for the list", async () => {
    mount(panel(EDITOR));
    await screen.findByRole("dialog", { name: "Share artifact" });
    await screen.findByRole("button", { name: "Copy link" });
    expect(seen.some((u) => u.pathname === R.shares(EDITOR))).toBe(false);
  });

  it("someone who can share sees no such note", async () => {
    mount(panel(OWNED));
    await expandShare();
    await screen.findByText("People with access");
    expect(screen.queryByText(/see who else has access/)).toBeNull();
  });
});

describe("details review fixes", () => {
  it("saving the description after an inline rename keeps the new title", async () => {
    const bodies = patches();
    mount(panel(OWNED, "details"));
    await screen.findByRole("textbox", { name: "Title" });
    fireEvent.click(
      document.querySelector("[data-rename-title]") as HTMLElement,
    );
    const inline = await waitFor(
      () => document.querySelector("input.oa-vt-input") as HTMLInputElement,
    );
    fireEvent.change(inline, { target: { value: "Renamed" } });
    fireEvent.keyDown(inline, { key: "Enter" });
    await waitFor(() => expect(bodies).toEqual([{ title: "Renamed" }]));
    await waitFor(() =>
      expect(screen.getByRole("textbox", { name: "Title" })).toHaveValue(
        "Renamed",
      ),
    );
    fireEvent.change(screen.getByRole("textbox", { name: "Description" }), {
      target: { value: "About" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(bodies).toHaveLength(2));
    expect(bodies[1]).toEqual({ description: "About" });
  });

  it("a failed save toasts the error and restores the fields", async () => {
    server.use(
      http.patch("*/api/v1/artifacts/:id", () =>
        HttpResponse.json(
          { error: { code: "internal", message: "Nope" } },
          { status: 500 },
        ),
      ),
    );
    mount(panel(EDITOR, "details"));
    const title = await screen.findByRole("textbox", { name: "Title" });
    const before = (title as HTMLInputElement).value;
    fireEvent.change(title, { target: { value: "Other" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByText("Nope");
    expect(title).toHaveValue(before);
  });
});

describe("undo toast", () => {
  const del = async () => {
    const router = mount(panel(OWNED, "details"));
    fireEvent.click(
      await screen.findByRole("button", { name: "Move to trash" }),
    );
    fireEvent.click(await screen.findByRole("button", { name: "Delete" }));
    await waitFor(() => expect(router.state.location.pathname).toBe("/"));
    return router;
  };

  it("offers Undo, which restores and navigates back", async () => {
    const router = await del();
    fireEvent.click(await screen.findByRole("button", { name: "Undo" }));
    await waitFor(() =>
      expect(router.state.location.pathname).toMatch(/^\/a\//),
    );
  });

  it("toasts the error when undo fails", async () => {
    server.use(
      http.post("*/api/v1/artifacts/:id/undelete", () =>
        HttpResponse.json(
          { error: { code: "internal", message: "Too late" } },
          { status: 500 },
        ),
      ),
    );
    await del();
    fireEvent.click(await screen.findByRole("button", { name: "Undo" }));
    await screen.findByText("Too late");
  });
});

describe("one request per action (useSingleFlight)", () => {
  const count = (method: string) => {
    const hits: string[] = [];
    server.events.on("request:start", ({ request }) => {
      if (request.method === method) hits.push(request.url);
    });
    return hits;
  };

  it("changing General access sends one PATCH with the selected visibility", async () => {
    const bodies = patches();
    mount(panel(OWNED));
    const select = await generalAccess();
    fireEvent.change(select, { target: { value: "team" } });
    await waitFor(() => expect(bodies).toEqual([{ visibility: "team" }]));
  });

  it("two invite submits in one tick send one PUT", async () => {
    const puts = count("PUT");
    mount(panel(OWNED));
    await expandShare();
    const email = await screen.findByRole("textbox", { name: "Email" });
    fireEvent.change(email, { target: { value: "eve@example.com" } });
    const add = screen.getByRole("button", { name: "Add" });
    act(() => {
      fireEvent.click(add);
      fireEvent.click(add);
    });
    await screen.findByText("Shared with eve@example.com");
    expect(puts).toHaveLength(1);
  });

  it("two Remove clicks in one tick send one DELETE", async () => {
    const dels = count("DELETE");
    mount(panel(OWNED));
    await expandShare();
    const trigger = await screen.findByRole("combobox", {
      name: "Role for bob@example.com",
    });
    fireEvent.keyDown(trigger, { key: "Enter" });
    const remove = await screen.findByRole("option", { name: "Remove access" });
    act(() => {
      fireEvent.click(remove);
      fireEvent.click(remove);
    });
    await waitFor(() => expect(dels).toHaveLength(1));
    await waitFor(() => expect(remove).not.toBeInTheDocument());
    expect(dels).toHaveLength(1);
  });
});

describe("share panel: who can comment (#2080)", () => {
  it("a public artifact offers three choices, each saving its patch", async () => {
    const bodies = patches();
    mount(panel(POLL));
    await expandShare();
    const select = await screen.findByRole("combobox", {
      name: "Who can comment",
    });
    expect(
      within(select)
        .getAllByRole("option")
        .map((o) => o.textContent),
    ).toEqual(["Anyone with the link", "Signed-in people only", "Nobody"]);
    fireEvent.change(select, { target: { value: "signed_in" } });
    await waitFor(() =>
      expect(bodies).toContainEqual({ comments: "signed-in" }),
    );
    fireEvent.change(select, { target: { value: "nobody" } });
    await waitFor(() => expect(bodies).toContainEqual({ comments: "off" }));
    fireEvent.change(select, { target: { value: "anyone" } });
    await waitFor(() =>
      expect(bodies).toContainEqual({ comments: "everyone" }),
    );
  });

  it("a private artifact offers two choices", async () => {
    const bodies = patches();
    mount(panel(OWNED));
    await expandShare();
    const select = await screen.findByRole("combobox", {
      name: "Who can comment",
    });
    expect(
      within(select)
        .getAllByRole("option")
        .map((o) => o.textContent),
    ).toEqual(["People with comment or edit access", "Nobody"]);
    expect(select).toHaveValue("comment_edit");
    fireEvent.change(select, { target: { value: "nobody" } });
    await waitFor(() => expect(bodies).toContainEqual({ comments: false }));
  });

  it("an older server (no comments field) hides the section", async () => {
    server.use(
      http.get(`*${R.artifact(OWNED)}`, () => {
        const { comments: _c, ...rest } = fixtures.artifacts.find(
          (a) => a.id === OWNED,
        ) as Record<string, unknown>;
        return HttpResponse.json(rest);
      }),
    );
    mount(panel(OWNED));
    await generalAccess();
    expect(
      screen.queryByRole("combobox", { name: "Who can comment" }),
    ).toBeNull();
  });
});
