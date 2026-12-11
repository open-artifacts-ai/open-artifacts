// #4308 Slice 2: Settings > Experimental (Design of Record KYp9xQ6zYJd1Jscu v2).
// The tab and route behind labs.early_access for owners and admins, and the
// page on GET/PATCH R.settingsEarlyAccess: optimistic toggles that refetch
// /me, auto-enroll with per-feature opt-out, dependencies, the reassurance
// note, and loading, empty and error states.
import {
  DEFAULT_RUNTIME_FLAGS,
  type EarlyAccessFeature,
  type EarlyAccessView,
  type LabsPrefs,
  type Me,
  R,
  type Role,
} from "@oa/shared";
import { createHandlers, fixtures } from "@oa/shared/mocks";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";
import { applyEarlyAccessLocal } from "../src/api/earlyAccess";
import { qk } from "../src/api/queries";
import { calls, installHarness, lastClient, mount, server } from "./harness";

installHarness();

const LABS = { "labs.early_access": true } as const;

/** The stateful mocks with Early Access on (or `labs: false`). */
function serve({
  labs = true,
  role = "owner",
  prefs,
  flags = {},
}: {
  labs?: boolean;
  role?: Role;
  prefs?: Partial<LabsPrefs>;
  flags?: Record<string, boolean>;
} = {}) {
  server.use(
    ...createHandlers({
      flags: { ...(labs ? LABS : {}), ...flags },
      ...(prefs && { earlyAccess: prefs }),
    }),
  );
  if (role !== "owner")
    server.use(
      http.get(`*${R.me}`, () =>
        HttpResponse.json({
          ...fixtures.me,
          user: { ...fixtures.me.user, role },
          flags: { ...DEFAULT_RUNTIME_FLAGS, ...(labs ? LABS : {}), ...flags },
        } satisfies Me),
      ),
    );
}

const feature = (
  over: Partial<EarlyAccessFeature> & Pick<EarlyAccessFeature, "key">,
): EarlyAccessFeature => ({
  title: over.key,
  description: `About ${over.key}.`,
  stage: "beta",
  requires: [],
  enabled: false,
  choice: null,
  lockedBy: null,
  ...over,
});

/** A fixed GET answer (on top of `serve`). */
const serveView = (view: EarlyAccessView) =>
  server.use(
    http.get(`*${R.settingsEarlyAccess}`, () => HttpResponse.json(view)),
  );

/** The bodies of every Early Access PATCH from now on (read live). */
const patches = () => {
  const all = calls("PATCH");
  return {
    map: <T,>(f: (c: { body: unknown }) => T) =>
      all.filter((c) => c.path === R.settingsEarlyAccess).map(f),
  };
};

/** Holds every Early Access PATCH until `release()`, then lets the mocks answer. */
function holdPatch() {
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  server.use(
    http.patch(`*${R.settingsEarlyAccess}`, async () => {
      await gate;
      return undefined;
    }),
  );
  return release;
}

const tabs = () =>
  screen.findByRole("navigation", { name: "Settings sections" });
const sw = (name: string | RegExp) => screen.findByRole("switch", { name });
const row = (key: string) => {
  const el = document.querySelector(`[data-feature="${key}"]`);
  if (!(el instanceof HTMLElement)) throw new Error(`no row ${key}`);
  return el;
};
const loaded = () =>
  screen.findByRole("heading", { name: "Available features" });

describe("Settings > Experimental: tab and route gate", () => {
  it("labs.early_access off: no tab, and the route is Not found without calling the API", async () => {
    serve({ labs: false });
    const gets = calls("GET");
    mount("/settings/experimental");
    expect(await screen.findByText(/page not found/i)).toBeInTheDocument();
    const nav = screen.queryByRole("navigation", { name: "Settings sections" });
    if (nav)
      expect(
        within(nav).queryByRole("link", { name: /experimental/i }),
      ).toBeNull();
    expect(gets.some((c) => c.path === R.settingsEarlyAccess)).toBe(false);
  });

  it("labs.early_access off: an owner's tab row has no Experimental tab", async () => {
    serve({ labs: false });
    mount("/settings/profile");
    const nav = await tabs();
    await within(nav).findByRole("link", { name: "Profile" });
    expect(
      within(nav).queryByRole("link", { name: /experimental/i }),
    ).toBeNull();
  });

  it.each(["owner", "admin"] as const)(
    "%s sees the Experimental tab with the FlaskConical lab icon, current on its page",
    async (role) => {
      serve({ role });
      mount("/settings/experimental");
      const nav = await tabs();
      const tab = await within(nav).findByRole("link", {
        name: "Experimental",
      });
      expect(tab).toHaveAttribute("href", "/settings/experimental");
      expect(tab).toHaveAttribute("aria-current", "page");
      const icon = tab.querySelector('svg[data-icon="flask-conical"]');
      expect(icon).not.toBeNull();
      expect(icon).toHaveAttribute("aria-hidden", "true");
      expect(icon?.getAttribute("class")).toMatch(/lucide-flask-conical/);
      // After Instance, as the design draws it.
      const labels = within(nav)
        .getAllByRole("link")
        .map((a) => a.textContent);
      expect(labels.indexOf("Experimental")).toBe(
        labels.indexOf("Instance") + 1,
      );
      await loaded();
    },
  );

  it("a member sees no tab and is sent to Connections", async () => {
    serve({ role: "member" });
    const gets = calls("GET");
    const router = mount("/settings/experimental");
    await waitFor(() =>
      expect(router.state.location.pathname).toBe("/settings/connections"),
    );
    const nav = await tabs();
    await within(nav).findByRole("link", { name: "Profile" });
    expect(
      within(nav).queryByRole("link", { name: /experimental/i }),
    ).toBeNull();
    expect(gets.some((c) => c.path === R.settingsEarlyAccess)).toBe(false);
  });

  it("a guest is sent to /shared", async () => {
    serve({ role: "guest" });
    const router = mount("/settings/experimental");
    await waitFor(() => expect(router.state.location.pathname).toBe("/shared"));
    expect(screen.queryByRole("link", { name: /experimental/i })).toBeNull();
  });
});

describe("Settings > Experimental: the page", () => {
  it("draws the default state: intro, count, auto-enroll card and Beta/Preview rows", async () => {
    serve({ prefs: { enabled: ["folders.enabled"] } });
    mount("/settings/experimental");
    await loaded();
    expect(document.title).toMatch(/Experimental/);
    expect(
      screen.getByText(
        "Try experimental features early for everyone in your workspace. Features here may change.",
      ),
    ).toBeInTheDocument();
    expect(screen.getByText(/^1 of \d+ active$/)).toBeInTheDocument();
    expect(
      screen.getByText(
        /Changes apply to everyone in Acme Artifacts right away\. Turning a feature off never deletes existing work\./,
      ),
    ).toBeInTheDocument();
    const auto = await sw("Auto-enroll in new experimental features");
    expect(auto).toHaveAttribute("aria-checked", "false");
    expect(auto).toHaveAccessibleDescription(
      /Turn on new previews automatically/,
    );
    expect(screen.queryByText(/Auto-enroll is on\./)).toBeNull();

    const folders = await sw("Folders");
    expect(folders).toHaveAttribute("aria-checked", "true");
    expect(folders).toHaveAccessibleDescription(/nested folders/);
    expect(
      within(row("folders.enabled")).getByText("Beta"),
    ).toBeInTheDocument();
    expect(
      within(row("design.enabled")).getByText("Preview"),
    ).toBeInTheDocument();
    const fb = within(row("folders.enabled")).getByRole("link", {
      name: "Send feedback on Folders",
    });
    expect(fb.getAttribute("href")).toMatch(/^mailto:.*subject=Feedback/);
  });

  it("toggling a feature PATCHes it, flips at once, and refetches /me so the flag goes live", async () => {
    serve();
    const sent = patches();
    const release = holdPatch();
    mount("/settings/experimental");
    const folders = await sw("Folders");
    expect(folders).toHaveAttribute("aria-checked", "false");
    const gets = calls("GET");
    fireEvent.click(folders);
    // Optimistic: on, and saving, while the server holds the answer.
    await waitFor(() =>
      expect(folders).toHaveAttribute("aria-checked", "true"),
    );
    expect(
      within(row("folders.enabled")).getByText("Saving..."),
    ).toBeInTheDocument();
    expect(folders).toBeDisabled();
    expect(gets.some((c) => c.path === R.me)).toBe(false);
    release();
    await waitFor(() =>
      expect(sent.map((c) => c.body)).toEqual([
        { flags: { "folders.enabled": true } },
      ]),
    );
    await waitFor(() => expect(gets.some((c) => c.path === R.me)).toBe(true));
    await waitFor(() =>
      expect(lastClient.getQueryData<Me>(qk.me)?.flags["folders.enabled"]).toBe(
        true,
      ),
    );
    await waitFor(() => expect(folders).toBeEnabled());
    expect(screen.queryByText("Saving...")).toBeNull();
  });

  it("auto-enroll turns on every feature with no choice; a per-feature opt-out sticks", async () => {
    serve({ prefs: { disabled: ["artifacts.esigning"] } });
    const sent = patches();
    mount("/settings/experimental");
    const auto = await sw("Auto-enroll in new experimental features");
    fireEvent.click(auto);
    await screen.findByText(
      "Auto-enroll is on. New experimental features will activate automatically.",
    );
    await waitFor(() =>
      expect(sent.map((c) => c.body)).toEqual([{ autoEnroll: true }]),
    );
    await waitFor(() => expect(auto).toBeEnabled());
    // Inherited rows say so; the stored opt-out stays off with its pill.
    expect(await sw("Folders")).toHaveAttribute("aria-checked", "true");
    expect(
      within(row("folders.enabled")).getByText("Included via Auto-enroll"),
    ).toBeInTheDocument();
    expect(await sw("E-signatures")).toHaveAttribute("aria-checked", "false");
    expect(
      within(row("artifacts.esigning")).getByText("Excluded from Auto-enroll"),
    ).toBeInTheDocument();

    // Opting one more out.
    fireEvent.click(await sw("Folders"));
    await waitFor(() =>
      expect(sent.map((c) => c.body)).toContainEqual({
        flags: { "folders.enabled": false },
      }),
    );
    await waitFor(() =>
      expect(
        within(row("folders.enabled")).getByText("Excluded from Auto-enroll"),
      ).toBeInTheDocument(),
    );
    expect(
      within(row("folders.enabled")).queryByText("Included via Auto-enroll"),
    ).toBeNull();
  });

  it("a feature whose parent is off is disabled with the dependency note; turning the parent on frees it", async () => {
    serve();
    mount("/settings/experimental");
    const child = await sw("Edit slides by hand");
    expect(child).toBeDisabled();
    expect(
      within(row("slides.manual_edit")).getByText("Requires Slides"),
    ).toBeInTheDocument();
    expect(row("slides.manual_edit").textContent).toContain(
      "Turn on Slides above to enable this feature.",
    );
    fireEvent.click(await sw("Slides"));
    await waitFor(() => expect(child).toBeEnabled());
    expect(row("slides.manual_edit").textContent).not.toContain(
      "Turn on Slides",
    );
  });

  it("turning a parent off cascades to what requires it, with the reassurance note", async () => {
    serve({ prefs: { enabled: ["slides.enabled", "slides.manual_edit"] } });
    const sent = patches();
    mount("/settings/experimental");
    const child = await sw("Edit slides by hand");
    expect(child).toHaveAttribute("aria-checked", "true");
    fireEvent.click(await sw("Slides"));
    await waitFor(() => expect(child).toHaveAttribute("aria-checked", "false"));
    const note = await within(row("slides.enabled")).findByRole("status");
    expect(note.textContent).toContain(
      "Turned off Slides and Edit slides by hand. Existing slide decks stay safe and readable.",
    );
    await waitFor(() =>
      expect(sent.map((c) => c.body)).toEqual([
        { flags: { "slides.enabled": false } },
      ]),
    );
    await waitFor(() => expect(child).toBeDisabled());
    // Undo restores both.
    fireEvent.click(within(note).getByRole("button", { name: "Undo" }));
    await waitFor(() =>
      expect(sent.map((c) => c.body)).toContainEqual({
        flags: { "slides.enabled": true, "slides.manual_edit": true },
      }),
    );
    await waitFor(() => expect(child).toHaveAttribute("aria-checked", "true"));
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("turning a feature off shows that existing items stay safe; turning it back on clears the note", async () => {
    serve({ prefs: { enabled: ["folders.enabled"] } });
    mount("/settings/experimental");
    const folders = await sw("Folders");
    fireEvent.click(folders);
    const note = await within(row("folders.enabled")).findByRole("status");
    expect(note.textContent).toContain(
      "Turned off for your workspace. Existing folders stay safe and readable.",
    );
    await waitFor(() => expect(folders).toBeEnabled());
    fireEvent.click(folders);
    await waitFor(() =>
      expect(within(row("folders.enabled")).queryByRole("status")).toBeNull(),
    );
  });

  it("a parent the list doesn't carry (paused) blocks its dependent with a clear note", async () => {
    serve();
    serveView({
      autoEnroll: false,
      features: [
        feature({
          key: "slides.manual_edit",
          title: "Edit slides by hand",
          stage: "preview",
          requires: ["slides.enabled"],
        }),
      ],
    });
    mount("/settings/experimental");
    const child = await sw("Edit slides by hand");
    expect(child).toBeDisabled();
    expect(
      within(row("slides.manual_edit")).getByText("Requires Slides"),
    ).toBeInTheDocument();
    expect(row("slides.manual_edit").textContent).toContain(
      "Needs Slides, which is temporarily paused.",
    );
  });

  it("a parent the list doesn't carry but /me has on (graduated) leaves its dependent free", async () => {
    serve({ flags: { "slides.enabled": true } });
    serveView({
      autoEnroll: false,
      features: [
        feature({
          key: "slides.manual_edit",
          title: "Edit slides by hand",
          requires: ["slides.enabled"],
        }),
      ],
    });
    mount("/settings/experimental");
    expect(await sw("Edit slides by hand")).toBeEnabled();
    expect(row("slides.manual_edit").textContent).not.toMatch(/paused|Turn on/);
  });

  it("a row decided above the workspace is locked with Managed by server", async () => {
    serve();
    serveView({
      autoEnroll: false,
      features: [
        feature({
          key: "memory.enabled",
          title: "Shared Memory",
          enabled: true,
          lockedBy: "operator",
        }),
        feature({
          key: "folders.enabled",
          title: "Folders",
          enabled: true,
          lockedBy: "rollout",
        }),
      ],
    });
    mount("/settings/experimental");
    const memory = await sw("Shared Memory");
    expect(memory).toBeDisabled();
    expect(
      within(row("memory.enabled")).getByText("Managed by server"),
    ).toBeInTheDocument();
    expect(row("memory.enabled").textContent).toContain(
      "Enabled by your server configuration (FLAG_OVERRIDES). Contact your operator to change.",
    );
    expect(await sw("Folders")).toBeDisabled();
    expect(screen.getByText("2 of 2 active")).toBeInTheDocument();
  });

  it("shows a loading state until the view arrives", async () => {
    serve();
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let requested!: () => void;
    const asked = new Promise<void>((r) => {
      requested = r;
    });
    server.use(
      http.get(`*${R.settingsEarlyAccess}`, async () => {
        requested();
        await gate;
        return HttpResponse.json({ autoEnroll: false, features: [] });
      }),
    );
    mount("/settings/experimental");
    await asked;
    await waitFor(() =>
      expect(document.querySelector('[aria-busy="true"]')).not.toBeNull(),
    );
    expect(screen.getByText("Loading…")).toBeInTheDocument();
    release();
    await screen.findByText("All current features are now generally available");
    expect(document.querySelector('[aria-busy="true"]')).toBeNull();
  });

  it("empty: keeps the auto-enroll card and shows the all-graduated card", async () => {
    serve();
    serveView({ autoEnroll: true, features: [] });
    mount("/settings/experimental");
    await screen.findByText("All current features are now generally available");
    expect(
      screen.getByText(
        "There are no experimental features open right now. Keep Auto-enroll on above to try the next wave automatically when it launches.",
      ),
    ).toBeInTheDocument();
    expect(
      await sw("Auto-enroll in new experimental features"),
    ).toHaveAttribute("aria-checked", "true");
    expect(screen.queryByText(/ active$/)).toBeNull();
    expect(
      screen.queryByRole("heading", { name: "Available features" }),
    ).toBeNull();
  });

  it("a load error shows a danger notice with Retry", async () => {
    serve();
    let fail = true;
    server.use(
      http.get(`*${R.settingsEarlyAccess}`, () =>
        fail
          ? HttpResponse.json(
              { error: { code: "internal", message: "boom" } },
              { status: 500 },
            )
          : HttpResponse.json({ autoEnroll: false, features: [] }),
      ),
    );
    mount("/settings/experimental");
    await screen.findByText("Couldn't load experimental features");
    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await screen.findByText("All current features are now generally available");
  });

  it("a refused save rolls back, says so, and Retry resends the same change", async () => {
    serve();
    const sent = patches();
    let fail = true;
    server.use(
      http.patch(`*${R.settingsEarlyAccess}`, () =>
        fail
          ? HttpResponse.json(
              { error: { code: "internal", message: "boom" } },
              { status: 500 },
            )
          : undefined,
      ),
    );
    mount("/settings/experimental");
    const folders = await sw("Folders");
    fireEvent.click(folders);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Couldn't save experimental setting");
    expect(alert.textContent).toContain(
      "Couldn't save your change for Folders. Your previous setting was kept.",
    );
    await waitFor(() =>
      expect(folders).toHaveAttribute("aria-checked", "false"),
    );
    expect(folders).toBeEnabled();

    fail = false;
    fireEvent.click(within(alert).getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    await waitFor(() =>
      expect(folders).toHaveAttribute("aria-checked", "true"),
    );
    expect(sent.map((c) => c.body)).toEqual([
      { flags: { "folders.enabled": true } },
      { flags: { "folders.enabled": true } },
    ]);
  });
});

describe("applyEarlyAccessLocal", () => {
  const view: EarlyAccessView = {
    autoEnroll: false,
    features: [
      feature({ key: "a" }),
      feature({ key: "b", requires: ["a"] }),
      feature({ key: "c", choice: "off" }),
      feature({ key: "d", enabled: true, lockedBy: "operator" }),
    ],
  };
  const on = (v: EarlyAccessView) =>
    Object.fromEntries(v.features.map((f) => [f.key, f.enabled]));

  it("turning one on turns on what it requires", () => {
    const out = applyEarlyAccessLocal(view, { flags: { b: true } });
    expect(on(out)).toEqual({ a: true, b: true, c: false, d: true });
    expect(out.features.find((f) => f.key === "a")?.choice).toBe("on");
  });

  it("turning one off turns off what requires it, never a locked row", () => {
    const both = applyEarlyAccessLocal(view, { flags: { b: true } });
    const out = applyEarlyAccessLocal(both, { flags: { a: false, d: false } });
    expect(on(out)).toEqual({ a: false, b: false, c: false, d: true });
  });

  it("auto-enroll moves only rows with no choice, parents first", () => {
    const out = applyEarlyAccessLocal(view, { autoEnroll: true });
    expect(out.autoEnroll).toBe(true);
    expect(on(out)).toEqual({ a: true, b: true, c: false, d: true });
  });

  it("an unlisted parent follows `outside`", () => {
    const v: EarlyAccessView = {
      autoEnroll: false,
      features: [feature({ key: "x", requires: ["gone"] })],
    };
    expect(on(applyEarlyAccessLocal(v, { autoEnroll: true }))).toEqual({
      x: false,
    });
    expect(
      on(applyEarlyAccessLocal(v, { autoEnroll: true }, (k) => k === "gone")),
    ).toEqual({ x: true });
  });
});
