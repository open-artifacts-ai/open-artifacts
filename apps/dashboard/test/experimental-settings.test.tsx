// #4308 Slice 2: Settings > Experimental (Design of Record KYp9xQ6zYJd1Jscu v2).
// The tab and route (now always on after labs.early_access retired) for owners
// and admins, and the page on GET/PATCH R.settingsEarlyAccess: optimistic toggles
// that refetch /me, auto-enroll with per-feature opt-out, dependencies, the
// reassurance note, and loading, empty and error states.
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

/** The stateful mocks for Early Access. */
function serve({
  role = "owner",
  prefs,
  flags = {},
}: {
  role?: Role;
  prefs?: Partial<LabsPrefs>;
  flags?: Record<string, boolean>;
} = {}) {
  server.use(
    ...createHandlers({
      flags,
      ...(prefs && { earlyAccess: prefs }),
    }),
  );
  if (role !== "owner")
    server.use(
      http.get(`*${R.me}`, () =>
        HttpResponse.json({
          ...fixtures.me,
          user: { ...fixtures.me.user, role },
          flags: { ...DEFAULT_RUNTIME_FLAGS, ...flags },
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
    serve({ prefs: { enabled: ["artifacts.streams"] } });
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

    const streams = await sw("Live streams");
    expect(streams).toHaveAttribute("aria-checked", "true");
    expect(streams).toHaveAccessibleDescription(/live telemetry/);
    expect(
      within(row("artifacts.slug_urls")).getByText("Beta"),
    ).toBeInTheDocument();
    expect(
      within(row("design.enabled")).getByText("Preview"),
    ).toBeInTheDocument();
    const fb = within(row("artifacts.streams")).getByRole("link", {
      name: "Send feedback on Live streams",
    });
    expect(fb.getAttribute("href")).toMatch(/^mailto:.*subject=Feedback/);
  });

  it("toggling a feature PATCHes it, flips at once, and refetches /me so the flag goes live", async () => {
    serve();
    const sent = patches();
    const release = holdPatch();
    mount("/settings/experimental");
    const streams = await sw("Live streams");
    expect(streams).toHaveAttribute("aria-checked", "false");
    const gets = calls("GET");
    fireEvent.click(streams);
    // Optimistic: on, and saving, while the server holds the answer.
    await waitFor(() =>
      expect(streams).toHaveAttribute("aria-checked", "true"),
    );
    expect(
      within(row("artifacts.streams")).getByText("Saving..."),
    ).toBeInTheDocument();
    expect(streams).toBeDisabled();
    expect(gets.some((c) => c.path === R.me)).toBe(false);
    release();
    await waitFor(() =>
      expect(sent.map((c) => c.body)).toEqual([
        { flags: { "artifacts.streams": true } },
      ]),
    );
    await waitFor(() => expect(gets.some((c) => c.path === R.me)).toBe(true));
    await waitFor(() =>
      expect(
        lastClient.getQueryData<Me>(qk.me)?.flags["artifacts.streams"],
      ).toBe(true),
    );
    await waitFor(() => expect(streams).toBeEnabled());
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
    expect(await sw("Live streams")).toHaveAttribute("aria-checked", "true");
    expect(
      within(row("artifacts.streams")).getByText("Included via Auto-enroll"),
    ).toBeInTheDocument();
    expect(await sw("E-signatures")).toHaveAttribute("aria-checked", "false");
    expect(
      within(row("artifacts.esigning")).getByText("Excluded from Auto-enroll"),
    ).toBeInTheDocument();

    // Opting one more out.
    fireEvent.click(await sw("Live streams"));
    await waitFor(() =>
      expect(sent.map((c) => c.body)).toContainEqual({
        flags: { "artifacts.streams": false },
      }),
    );
    await waitFor(() =>
      expect(
        within(row("artifacts.streams")).getByText("Excluded from Auto-enroll"),
      ).toBeInTheDocument(),
    );
    expect(
      within(row("artifacts.streams")).queryByText("Included via Auto-enroll"),
    ).toBeNull();
  });

  it("a feature whose parent is off is disabled with the dependency note; turning the parent on frees it", async () => {
    serve();
    let parentOn = false;
    const view = (): EarlyAccessView => ({
      autoEnroll: false,
      features: [
        feature({
          key: "parent.demo",
          title: "Demo parent",
          stage: "beta",
          enabled: parentOn,
          choice: parentOn ? "on" : null,
        }),
        feature({
          key: "child.demo",
          title: "Demo child",
          stage: "preview",
          requires: ["parent.demo"],
          enabled: false,
          choice: null,
        }),
      ],
    });
    server.use(
      http.get(`*${R.settingsEarlyAccess}`, () => HttpResponse.json(view())),
      http.patch(`*${R.settingsEarlyAccess}`, async ({ request }) => {
        const body = (await request.json()) as {
          flags?: Record<string, boolean>;
        };
        if (body.flags && "parent.demo" in body.flags)
          parentOn = !!body.flags["parent.demo"];
        return HttpResponse.json(view());
      }),
    );
    mount("/settings/experimental");
    const child = await sw("Demo child");
    expect(child).toBeDisabled();
    expect(
      within(row("child.demo")).getByText("Requires Demo parent"),
    ).toBeInTheDocument();
    expect(row("child.demo").textContent).toContain(
      "Turn on Demo parent above to enable this feature.",
    );
    fireEvent.click(await sw("Demo parent"));
    await waitFor(() => expect(child).toBeEnabled());
    expect(row("child.demo").textContent).not.toContain("Turn on Demo parent");
  });

  it("turning a parent off cascades to what requires it, with the reassurance note", async () => {
    serve();
    let parentOn = true;
    let childOn = true;
    const view = (): EarlyAccessView => ({
      autoEnroll: false,
      features: [
        feature({
          key: "parent.demo",
          title: "Demo parent",
          stage: "beta",
          enabled: parentOn,
          choice: parentOn ? "on" : "off",
        }),
        feature({
          key: "child.demo",
          title: "Demo child",
          stage: "preview",
          requires: ["parent.demo"],
          enabled: parentOn && childOn,
          choice: childOn ? "on" : "off",
        }),
      ],
    });
    const sent = patches();
    server.use(
      http.get(`*${R.settingsEarlyAccess}`, () => HttpResponse.json(view())),
      http.patch(`*${R.settingsEarlyAccess}`, async ({ request }) => {
        const body = (await request.json()) as {
          flags?: Record<string, boolean>;
        };
        if (body.flags && "parent.demo" in body.flags) {
          parentOn = !!body.flags["parent.demo"];
          if (!parentOn) childOn = false;
        }
        if (body.flags && "child.demo" in body.flags)
          childOn = !!body.flags["child.demo"];
        return HttpResponse.json(view());
      }),
    );
    mount("/settings/experimental");
    const child = await sw("Demo child");
    expect(child).toHaveAttribute("aria-checked", "true");
    fireEvent.click(await sw("Demo parent"));
    await waitFor(() => expect(child).toHaveAttribute("aria-checked", "false"));
    const note = await within(row("parent.demo")).findByRole("status");
    expect(note.textContent).toContain(
      "Turned off Demo parent and Demo child.",
    );
    await waitFor(() =>
      expect(sent.map((c) => c.body)).toEqual([
        { flags: { "parent.demo": false } },
      ]),
    );
    await waitFor(() => expect(child).toBeDisabled());
    // Undo restores both.
    fireEvent.click(within(note).getByRole("button", { name: "Undo" }));
    await waitFor(() =>
      expect(sent.map((c) => c.body)).toContainEqual({
        flags: { "parent.demo": true, "child.demo": true },
      }),
    );
    await waitFor(() => expect(child).toHaveAttribute("aria-checked", "true"));
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("turning a feature off shows that existing items stay safe; turning it back on clears the note", async () => {
    serve({ prefs: { enabled: ["artifacts.esigning"] } });
    mount("/settings/experimental");
    const signing = await sw("E-signatures");
    fireEvent.click(signing);
    const note = await within(row("artifacts.esigning")).findByRole("status");
    expect(note.textContent).toContain(
      "Turned off for your workspace. Existing signed documents stay safe and readable.",
    );
    await waitFor(() => expect(signing).toBeEnabled());
    fireEvent.click(signing);
    await waitFor(() =>
      expect(
        within(row("artifacts.esigning")).queryByRole("status"),
      ).toBeNull(),
    );
  });

  it("a parent the list doesn't carry (paused) blocks its dependent with a clear note", async () => {
    serve();
    serveView({
      autoEnroll: false,
      features: [
        feature({
          key: "child.demo",
          title: "Demo child",
          stage: "preview",
          requires: ["parent.demo"],
        }),
      ],
    });
    mount("/settings/experimental");
    const child = await sw("Demo child");
    expect(child).toBeDisabled();
    expect(
      within(row("child.demo")).getByText("Requires parent.demo"),
    ).toBeInTheDocument();
    expect(row("child.demo").textContent).toContain(
      "Needs parent.demo, which is temporarily paused.",
    );
  });

  it("a parent the list doesn't carry but /me has on (graduated) leaves its dependent free", async () => {
    serve({ flags: { "design.enabled": true } });
    serveView({
      autoEnroll: false,
      features: [
        feature({
          key: "child.demo",
          title: "Demo child",
          requires: ["design.enabled"],
        }),
      ],
    });
    mount("/settings/experimental");
    expect(await sw("Demo child")).toBeEnabled();
    expect(row("child.demo").textContent).not.toMatch(/paused|Turn on/);
  });

  it("a row decided above the workspace is locked with Managed by server", async () => {
    serve();
    serveView({
      autoEnroll: false,
      features: [
        feature({
          key: "artifacts.streams",
          title: "Live streams",
          enabled: true,
          lockedBy: "operator",
        }),
        feature({
          key: "design.enabled",
          title: "Design canvas",
          enabled: true,
          lockedBy: "rollout",
        }),
      ],
    });
    mount("/settings/experimental");
    const streams = await sw("Live streams");
    expect(streams).toBeDisabled();
    expect(
      within(row("artifacts.streams")).getByText("Managed by server"),
    ).toBeInTheDocument();
    expect(row("artifacts.streams").textContent).toContain(
      "Enabled by your server configuration (FLAG_OVERRIDES). Contact your operator to change.",
    );
    expect(await sw("Design canvas")).toBeDisabled();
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
    const streams = await sw("Live streams");
    fireEvent.click(streams);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Couldn't save experimental setting");
    expect(alert.textContent).toContain(
      "Couldn't save your change for Live streams. Your previous setting was kept.",
    );
    await waitFor(() =>
      expect(streams).toHaveAttribute("aria-checked", "false"),
    );
    expect(streams).toBeEnabled();

    fail = false;
    fireEvent.click(within(alert).getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    await waitFor(() =>
      expect(streams).toHaveAttribute("aria-checked", "true"),
    );
    expect(sent.map((c) => c.body)).toEqual([
      { flags: { "artifacts.streams": true } },
      { flags: { "artifacts.streams": true } },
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
