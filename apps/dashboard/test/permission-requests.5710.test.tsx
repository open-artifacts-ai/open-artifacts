import {
  type ArtifactSummary,
  DEFAULT_RUNTIME_FLAGS,
  R,
  VIEWER_PERMISSION_REQUESTS_FLAG,
  VIEWER_TOP_NAV_V2_FLAG,
  viewerPath,
} from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import {
  act,
  fireEvent,
  renderHook,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  permissionPromptTitle,
  requestedPermissions,
  usePermissionPrompt,
} from "../src/viewer/permissionRequests";
import { installHarness, mount, server } from "./harness";
import { FIRST_LOAD_MS } from "./timeouts";

// #5710 (DoR KM84VGVaxBGjbJgC v3): the page's own calls reach the shell through
// the bridge's reporter, as they do in the viewer.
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
Element.prototype.hasPointerCapture ??= () => false;
Element.prototype.scrollIntoView ??= () => {};

const landing = fixtures.artifacts.find((a) => a.title === "Landing page");
if (!landing) throw new Error("Missing Landing page fixture");
const OWNED = landing.id;

type Options = {
  on?: boolean;
  topNav?: boolean;
  panelV2?: boolean;
  agentActions?: boolean;
  caps?: Partial<ArtifactSummary["capabilities"]>;
  artifact?: Partial<ArtifactSummary>;
};

/** The viewer, the flags and the page's capabilities, stated by the test. */
function open({
  on = true,
  topNav = true,
  panelV2 = true,
  agentActions = false,
  caps = {},
  artifact = {},
}: Options = {}) {
  const state: ArtifactSummary = {
    ...structuredClone(landing as ArtifactSummary),
    capabilities: { db: false, viewer: false, storage: false, ...caps },
    ...artifact,
  };
  server.use(
    http.get("*/api/v1/me", () =>
      HttpResponse.json({
        ...fixtures.me,
        flags: {
          ...DEFAULT_RUNTIME_FLAGS,
          "share.panel_v2": panelV2,
          "artifacts.agent_actions": agentActions,
          [VIEWER_TOP_NAV_V2_FLAG]: topNav,
          [VIEWER_PERMISSION_REQUESTS_FLAG]: on,
        },
      }),
    ),
    http.get(`*${R.artifact(OWNED)}`, () => HttpResponse.json(state)),
  );
  capReporters.length = 0;
  mount(viewerPath(OWNED));
  return state;
}

const patches: unknown[] = [];
/** A PATCH the test settles by hand: the server's answer, not the click. */
function holdPatch(state: ArtifactSummary) {
  let release: (status: number) => void = () => {};
  const held = new Promise<number>((resolve) => {
    release = resolve;
  });
  server.use(
    http.patch(`*${R.artifact(OWNED)}`, async ({ request }) => {
      const body = (await request.json()) as {
        capabilities?: Partial<ArtifactSummary["capabilities"]>;
      };
      patches.push(body);
      const status = await held;
      if (status !== 200)
        return HttpResponse.json(
          { error: { code: "internal", message: "Boom" } },
          { status },
        );
      Object.assign(state.capabilities, body.capabilities);
      return HttpResponse.json(state);
    }),
  );
  return release;
}

const report = async (...caps: string[]) => {
  await waitFor(() => expect(capReporters.length).toBeGreaterThan(0));
  await act(async () => {
    for (const cap of caps) capReporters.at(-1)?.(cap);
  });
};

const share = (name: RegExp | string = /^Share/) =>
  screen.findByRole("button", { name }, { timeout: FIRST_LOAD_MS });
const loaded = () =>
  screen.findAllByRole(
    "heading",
    { name: landing.title },
    { timeout: FIRST_LOAD_MS },
  );
const prompt = () =>
  document.querySelector<HTMLElement>("[data-permission-prompt]");
const dot = () => document.querySelector(".oa-perm-dot");
const sw = (name: string) => screen.getByRole("switch", { name });

beforeEach(() => {
  patches.length = 0;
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
afterEach(() => vi.restoreAllMocks());

describe("requested permissions (pure)", () => {
  const caps = { db: false, viewer: false, storage: false, streams: [] };
  it("keeps what the page used, minus what is on, in Share's order", () => {
    const used = new Set(["viewer", "db", "storage"] as const);
    expect(
      requestedPermissions(used, { ...caps, storage: true }, { agent: false }),
    ).toEqual(["db", "viewer"]);
  });

  it("counts a key once and leaves out streams and an agent the person can't enable", () => {
    const used = new Set(["agent", "streams", "db"] as const);
    expect(requestedPermissions(used, caps, { agent: false })).toEqual(["db"]);
    expect(requestedPermissions(used, caps, { agent: true })).toEqual([
      "db",
      "agent",
    ]);
  });

  it("names one request and counts several", () => {
    expect(permissionPromptTitle(["db"])).toBe(
      "Page requests shared data access",
    );
    expect(permissionPromptTitle(["storage"])).toBe(
      "Page requests personal storage",
    );
    expect(permissionPromptTitle(["viewer"])).toBe(
      "Page requests viewer names and emails",
    );
    expect(permissionPromptTitle(["agent"])).toBe(
      "Page requests agent actions",
    );
    expect(permissionPromptTitle(["db", "storage"])).toBe(
      "2 permissions requested",
    );
  });

  it("dismissal holds for this set, a new key brings it back, zero clears it", () => {
    const { result, rerender } = renderHook(
      ({ keys }: { keys: ("db" | "storage" | "viewer")[] }) =>
        usePermissionPrompt(keys),
      { initialProps: { keys: ["db"] } },
    );
    expect(result.current.visible).toBe(true);
    act(() => result.current.dismiss());
    expect(result.current.visible).toBe(false);
    rerender({ keys: ["db", "viewer"] });
    expect(result.current.visible).toBe(true);
    act(() => result.current.dismiss());
    expect(result.current.visible).toBe(false);
    // Granted: forgotten. Asked again later: it shows.
    rerender({ keys: ["viewer"] });
    expect(result.current.visible).toBe(false);
    rerender({ keys: [] });
    rerender({ keys: ["viewer"] });
    expect(result.current.visible).toBe(true);
  });
});

describe("interactive page permission prompt (#5710)", () => {
  it("flag off: no prompt and no dot, whatever the page calls", async () => {
    open({ on: false });
    const button = await share("Share");
    await report("db", "viewer");
    expect(prompt()).toBeNull();
    expect(dot()).toBeNull();
    expect(button).toHaveAccessibleName("Share");
    expect(document.querySelector("[data-permission-cue]")).toBeNull();
  });

  it("flag on, nothing requested: the toolbar is as it was, with no cue", async () => {
    open();
    const button = await share("Share");
    expect(button).toHaveAccessibleName("Share");
    expect(dot()).toBeNull();
    expect(prompt()).toBeNull();
    // The paper plane stays icon-only.
    expect(button).toHaveTextContent("");
  });

  it("asking for something already on raises nothing", async () => {
    open({ caps: { db: true } });
    await share("Share");
    await report("db");
    expect(prompt()).toBeNull();
    expect(dot()).toBeNull();
  });

  it.each([
    ["db", "Page requests shared data access"],
    ["storage", "Page requests personal storage"],
    ["viewer", "Page requests viewer names and emails"],
  ])(
    "one request (%s) names it and puts the dot on Share",
    async (cap, title) => {
      open();
      await share("Share");
      await report(cap);
      const row = await waitFor(() => {
        const el = prompt();
        if (!el) throw new Error("no prompt");
        return el;
      });
      expect(within(row).getByText(title)).toBeInTheDocument();
      expect(
        within(row).getByRole("button", { name: "Review" }),
      ).toBeInTheDocument();
      expect(
        within(row).getByRole("button", { name: "Dismiss permission notice" }),
      ).toBeInTheDocument();
      const button = screen.getByRole("button", {
        name: "Share, 1 permission requested",
      });
      expect(button).toContainElement(dot() as HTMLElement);
      // The dot is the only change to the button.
      expect(button).toHaveTextContent("");
    },
  );

  it("several requests give the count, each key once", async () => {
    open();
    await share("Share");
    await report("db", "db", "storage", "viewer");
    const row = await waitFor(() => {
      const el = prompt();
      if (!el) throw new Error("no prompt");
      return el;
    });
    expect(within(row).getByText("3 permissions requested")).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Share, 3 permissions requested" }),
    ).toBeInTheDocument();
  });

  it("dismissing keeps the dot, returns focus to Share and a new request brings the prompt back", async () => {
    open();
    await share("Share");
    await report("db");
    fireEvent.click(
      await screen.findByRole("button", { name: "Dismiss permission notice" }),
    );
    expect(prompt()).toBeNull();
    const button = screen.getByRole("button", {
      name: "Share, 1 permission requested",
    });
    expect(dot()).not.toBeNull();
    expect(button).toHaveFocus();
    // Said again: still dismissed.
    await report("db");
    expect(prompt()).toBeNull();
    // A key it hasn't dismissed.
    await report("viewer");
    await waitFor(() => expect(prompt()).not.toBeNull());
    expect(
      within(prompt() as HTMLElement).getByText("2 permissions requested"),
    ).toBeVisible();
  });

  it.each([true, false])(
    "Review opens Share on the requested switch, whole menu intact (Share v2 %s)",
    async (panelV2) => {
      open({ panelV2 });
      await share("Share");
      await report("db");
      fireEvent.click(await screen.findByRole("button", { name: "Review" }));
      const popover = await screen.findByRole("dialog", {
        name: "Share artifact",
      });
      if (panelV2) {
        const requested = await within(popover).findByRole("switch", {
          name: "Shared page data",
        });
        await waitFor(() => expect(requested).toHaveFocus());
        // Nothing is granted by looking.
        expect(requested).toHaveAttribute("aria-checked", "false");
        expect(
          within(popover).getByRole("button", {
            name: /Interactive page permissions/,
          }),
        ).toHaveAttribute("aria-expanded", "true");
        expect(within(popover).getByText("Add people")).toBeInTheDocument();
        expect(within(popover).getByText("People with access")).toBeVisible();
        expect(within(popover).getByText("Requested")).toBeVisible();
      } else {
        const box = await within(popover).findByRole("checkbox", {
          name: "Database",
        });
        await waitFor(() => expect(box).toHaveFocus());
        expect(box).not.toBeChecked();
        expect(
          within(popover).getByRole("radiogroup", { name: "General access" }),
        ).toBeInTheDocument();
      }
      expect(patches).toEqual([]);
    },
  );

  it("the Share button opens the compact menu, whose count jumps to the switches", async () => {
    open();
    await share("Share");
    await report("storage");
    // Closed popover, opened from the dot.
    fireEvent.click(
      screen.getByRole("button", { name: "Share, 1 permission requested" }),
    );
    const popover = await screen.findByRole("dialog", {
      name: "Share artifact",
    });
    expect(within(popover).queryByText("Add people")).toBeNull();
    const jump = await within(popover).findByRole("button", {
      name: /1 permission requested/,
    });
    fireEvent.click(jump);
    const storage = await within(popover).findByRole("switch", {
      name: "Personal saved state",
    });
    await waitFor(() => expect(storage).toHaveFocus());
    expect(storage).toHaveAttribute("aria-checked", "false");
  });

  it("a request that arrives while Share is open opens the access menu without moving focus", async () => {
    open();
    fireEvent.click(await share("Share"));
    const popover = await screen.findByRole("dialog", {
      name: "Share artifact",
    });
    const close = within(popover).getByRole("button", { name: "Close share" });
    close.focus();
    expect(within(popover).queryByText("Add people")).toBeNull();
    await report("db");
    await within(popover).findByText("Add people");
    expect(
      within(popover).getByRole("switch", { name: "Shared page data" }),
    ).toBeInTheDocument();
    expect(close).toHaveFocus();
  });

  it("does not open the access menu under an invite being typed", async () => {
    open();
    fireEvent.click(await share("Share"));
    const popover = await screen.findByRole("dialog", {
      name: "Share artifact",
    });
    const input = await within(popover).findByRole("textbox");
    input.focus();
    await report("db");
    expect(within(popover).queryByText("Add people")).toBeNull();
    expect(
      await within(popover).findByRole("button", {
        name: /1 permission requested/,
      }),
    ).toBeInTheDocument();
    expect(input).toHaveFocus();
  });

  it("the viewer identity switch shows its warning before it is turned on", async () => {
    open();
    await share("Share");
    await report("viewer");
    fireEvent.click(await screen.findByRole("button", { name: "Review" }));
    const popover = await screen.findByRole("dialog", {
      name: "Share artifact",
    });
    const identity = await within(popover).findByRole("switch", {
      name: "See who is viewing",
    });
    expect(identity).toHaveAccessibleDescription(
      "This page asked for viewer identity. Turn on only if you trust this page with people’s names and emails.",
    );
    expect(identity).toHaveAttribute("aria-checked", "false");
  });

  it("each switch takes its own click: pending disables, the server's answer clears the dot", async () => {
    const state = open();
    const release = holdPatch(state);
    await share("Share");
    await report("db", "storage");
    fireEvent.click(await screen.findByRole("button", { name: "Review" }));
    const popover = await screen.findByRole("dialog", {
      name: "Share artifact",
    });
    const db = await within(popover).findByRole("switch", {
      name: "Shared page data",
    });
    fireEvent.click(db);
    // Pending: one save at a time, and nothing confirmed yet.
    await within(popover).findByText("Saving…");
    for (const s of within(popover).getAllByRole("switch"))
      expect(s).toBeDisabled();
    // The menu stays on what the server has: still off, still requested,
    // the summary agrees with the toolbar.
    expect(db).toHaveAttribute("aria-checked", "false");
    expect(within(popover).getAllByText("Requested")).toHaveLength(2);
    expect(within(popover).queryByText("Active")).toBeNull();
    expect(within(popover).getByText("2 requested")).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Share, 2 permissions requested" }),
    ).toBeInTheDocument();
    release(200);
    await within(popover).findByText("Shared page data enabled.");
    expect(patches).toEqual([{ capabilities: { db: true } }]);
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Share, 1 permission requested" }),
      ).toBeInTheDocument(),
    );
    expect(sw("Shared page data")).toHaveAttribute("aria-checked", "true");
    expect(sw("Personal saved state")).toHaveAttribute("aria-checked", "false");
    expect(sw("Personal saved state")).toBeEnabled();
  });

  it("while a save is out the identity warning stays and shared data's writers choice is locked", async () => {
    const state = open({ caps: { db: true } });
    const release = holdPatch(state);
    await share("Share");
    await report("viewer", "db");
    fireEvent.click(await screen.findByRole("button", { name: "Review" }));
    const popover = await screen.findByRole("dialog", {
      name: "Share artifact",
    });
    const identity = await within(popover).findByRole("switch", {
      name: "See who is viewing",
    });
    const writers = within(popover).getByRole("combobox", {
      name: "Who can update shared data?",
    });
    expect(writers).toBeEnabled();
    fireEvent.click(identity);
    await within(popover).findByText("Saving…");
    expect(identity).toHaveAttribute("aria-checked", "false");
    expect(identity).toHaveAccessibleDescription(
      /This page asked for viewer identity/,
    );
    expect(writers).toBeDisabled();
    release(200);
    await within(popover).findByText("See who is viewing enabled.");
    await waitFor(() => expect(writers).toBeEnabled());
  });

  it("Manage access collapses the menu after Review, and the count row comes back", async () => {
    open();
    await share("Share");
    await report("db");
    fireEvent.click(await screen.findByRole("button", { name: "Review" }));
    const popover = await screen.findByRole("dialog", {
      name: "Share artifact",
    });
    const manage = await within(popover).findByRole("button", {
      name: /^Manage access/,
    });
    expect(manage).toHaveAttribute("aria-expanded", "true");
    await within(popover).findByText("Add people");
    fireEvent.click(manage);
    expect(manage).toHaveAttribute("aria-expanded", "false");
    expect(within(popover).queryByText("Add people")).toBeNull();
    expect(
      within(popover).getByRole("button", { name: /1 permission requested/ }),
    ).toBeInTheDocument();
    // Reviewing again opens it again.
    fireEvent.click(
      within(popover).getByRole("button", { name: /1 permission requested/ }),
    );
    await within(popover).findByText("Add people");
    expect(manage).toHaveAttribute("aria-expanded", "true");
  });

  it("a failed save keeps the request and retries from the same switch", async () => {
    const state = open();
    const fail = holdPatch(state);
    await share("Share");
    await report("viewer");
    fireEvent.click(await screen.findByRole("button", { name: "Review" }));
    const popover = await screen.findByRole("dialog", {
      name: "Share artifact",
    });
    const identity = await within(popover).findByRole("switch", {
      name: "See who is viewing",
    });
    fireEvent.click(identity);
    fail(500);
    await within(popover).findByText(
      "Couldn’t save. The permission is still off.",
    );
    expect(
      screen.getByRole("button", { name: "Share, 1 permission requested" }),
    ).toBeInTheDocument();
    expect(identity).toHaveAttribute("aria-checked", "false");
    await waitFor(() => expect(identity).toBeEnabled());
    // Same switch, same click.
    const retry = holdPatch(state);
    fireEvent.click(identity);
    retry(200);
    await within(popover).findByText("See who is viewing enabled.");
    await waitFor(() => expect(dot()).toBeNull());
    expect(patches).toEqual([
      { capabilities: { viewer: true } },
      { capabilities: { viewer: true } },
    ]);
  });

  // A second bridge on the same frame only changes the nonce in its URL: the
  // page never reloads, and every later call goes unanswered.
  it.each([500, 200])(
    "a save answered %i keeps the frame's bridge, so its next call still counts",
    async (status) => {
      const state = open();
      const answer = holdPatch(state);
      await share("Share");
      await report("db");
      const bridges = capReporters.length;
      fireEvent.click(await screen.findByRole("button", { name: "Review" }));
      const popover = await screen.findByRole("dialog", {
        name: "Share artifact",
      });
      fireEvent.click(
        await within(popover).findByRole("switch", {
          name: "Shared page data",
        }),
      );
      await within(popover).findByText("Saving…");
      answer(status);
      await within(popover).findByText(
        status === 200 ? "Shared page data enabled." : /Couldn’t save/,
      );
      fireEvent.click(
        within(popover).getByRole("button", { name: "Close share" }),
      );
      expect(capReporters).toHaveLength(bridges);
    },
  );

  it("with Share closed, the server's answer shows as a quiet confirmation that clears", async () => {
    const state = open();
    const release = holdPatch(state);
    await share("Share");
    await report("db");
    fireEvent.click(await screen.findByRole("button", { name: "Review" }));
    const popover = await screen.findByRole("dialog", {
      name: "Share artifact",
    });
    fireEvent.click(
      await within(popover).findByRole("switch", { name: "Shared page data" }),
    );
    release(200);
    await within(popover).findByText("Shared page data enabled.");
    fireEvent.click(
      within(popover).getByRole("button", { name: "Close share" }),
    );
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "Share artifact" }),
      ).toBeNull(),
    );
    const note = await screen.findByText("Shared page data enabled.");
    expect(prompt()).toBeNull();
    expect(dot()).toBeNull();
    fireEvent.click(
      within(note.parentElement as HTMLElement).getByRole("button", {
        name: "Dismiss confirmation",
      }),
    );
    expect(screen.queryByText("Shared page data enabled.")).toBeNull();
  });

  it("turning a used permission off asks for it again", async () => {
    const state = open({ caps: { db: true } });
    await share("Share");
    await report("db");
    expect(prompt()).toBeNull();
    fireEvent.click(await share("Share"));
    const popover = await screen.findByRole("dialog", {
      name: "Share artifact",
    });
    fireEvent.click(
      await within(popover).findByRole("button", {
        name: /Restricted|Manage access/,
      }),
    );
    const release = holdPatch(state);
    fireEvent.click(
      await within(popover).findByRole("switch", { name: "Shared page data" }),
    );
    release(200);
    await within(popover).findByText("Shared page data disabled.");
    await waitFor(() => expect(prompt()).not.toBeNull());
    expect(
      screen.getByRole("button", { name: "Share, 1 permission requested" }),
    ).toBeInTheDocument();
  });

  it("agent actions appear only for the owner with artifacts.agent_actions", async () => {
    open({ agentActions: true });
    await share("Share");
    await report("agent");
    expect(
      await screen.findByText("Page requests agent actions"),
    ).toBeVisible();
  });

  it("agent actions without the flag are no request", async () => {
    open({ agentActions: false });
    await share("Share");
    await report("agent");
    expect(prompt()).toBeNull();
    expect(dot()).toBeNull();
  });

  it("someone who can't change permissions sees no prompt and no dot", async () => {
    open({
      artifact: {
        access: "viewer",
        owner: {
          id: "someone-else",
          email: "ada@example.com",
          name: "Ada",
          handle: "ada",
        },
        can: {
          edit: false,
          share: false,
          setVisibility: false,
          delete: false,
          transfer: false,
          move: false,
          dataWrite: false,
        },
      },
    });
    await loaded();
    await report("db", "viewer");
    expect(prompt()).toBeNull();
    expect(dot()).toBeNull();
    expect(screen.queryByRole("button", { name: /^Share, / })).toBeNull();
  });

  it("an editor without setVisibility sees none of it", async () => {
    open({
      artifact: {
        access: "editor",
        can: {
          edit: true,
          share: true,
          setVisibility: false,
          delete: false,
          transfer: false,
          move: false,
          dataWrite: true,
        },
      },
    });
    await share("Share");
    await report("db");
    expect(prompt()).toBeNull();
    expect(dot()).toBeNull();
  });

  it("a document that isn't a page of its own code has no requests", async () => {
    open({ artifact: { format: "markdown" } });
    await share("Share");
    await report("db");
    expect(prompt()).toBeNull();
    expect(dot()).toBeNull();
  });

  it("needs the new top bar: the legacy title bar is untouched", async () => {
    open({ topNav: false });
    await loaded();
    await report("db");
    expect(prompt()).toBeNull();
    expect(dot()).toBeNull();
  });
});
