// #2287: the first open of Welcome (once, 404-safe).
import type { Me } from "@oa/shared";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { beforeEach, describe, expect, it } from "vitest";
import { qk } from "../src/api/queries";
import { resetWelcomeRedirect } from "../src/library/useWelcomeRedirect";
import { installClock } from "./clock";
import {
  calls,
  installHarness,
  lastClient,
  mount,
  mountHosted,
  server,
  wait,
} from "./harness";

installHarness();
installClock();
beforeEach(resetWelcomeRedirect);

const WELCOME = "WmCnEfGhJk4mNpQr";
const state = (over: object = {}) =>
  http.get("*/api/v1/onboarding", () =>
    HttpResponse.json({
      dismissed: true,
      completed: false,
      welcomeId: WELCOME,
      welcomeOpened: false,
      ...over,
    }),
  );
const welcomeArtifact = (over: object = {}) =>
  http.get(`*/api/v1/artifacts/${WELCOME}`, async () => {
    const { fixtures } = await import("@oa/shared/mocks");
    return HttpResponse.json({
      ...fixtures.artifacts[0],
      id: WELCOME,
      title: "Welcome",
      ...over,
    });
  });
const putOnboarding = () =>
  http.put("*/api/v1/onboarding", async ({ request }) =>
    HttpResponse.json({
      dismissed: true,
      completed: false,
      welcomeId: WELCOME,
      welcomeOpened: true,
      ...((await request.json()) as object),
    }),
  );

describe("first open of Welcome", () => {
  it("goes to Welcome once and records it", async () => {
    const puts = calls("PUT");
    server.use(state(), welcomeArtifact(), putOnboarding());
    const router = mount("/");
    await waitFor(() =>
      expect(router.state.location.pathname).toBe(`/a/${WELCOME}`),
    );
    await waitFor(() =>
      expect(puts.find((c) => c.path === "/api/v1/onboarding")?.body).toEqual({
        welcomeOpened: true,
      }),
    );
  });

  it("does not send the Library back to Welcome in the same session", async () => {
    server.use(state(), welcomeArtifact(), putOnboarding());
    const first = mount("/");
    await waitFor(() =>
      expect(first.state.location.pathname).toBe(`/a/${WELCOME}`),
    );
    // The server's answer has not landed anywhere yet: still unopened.
    const second = mount("/");
    await screen.findByRole("link", { name: "Landing page" });
    expect(second.state.location.pathname).toBe("/");
  });

  it("does not pull them off a page they moved to while Welcome loaded", async () => {
    let release = () => {};
    const held = new Promise<void>((r) => {
      release = r;
    });
    server.use(
      state(),
      putOnboarding(),
      http.get(`*/api/v1/artifacts/${WELCOME}`, async () => {
        await held;
        const { fixtures } = await import("@oa/shared/mocks");
        return HttpResponse.json({
          ...fixtures.artifacts[0],
          id: WELCOME,
          title: "Welcome",
        });
      }),
    );
    const router = mount("/");
    await screen.findByRole("link", { name: "Landing page" });
    await router.navigate({ to: "/mine" });
    release();
    await wait(300);
    expect(router.state.location.pathname).toBe("/mine");
  });

  it("leaves the Library alone once it has been opened", async () => {
    const puts = calls("PUT");
    server.use(state({ welcomeOpened: true }), welcomeArtifact());
    const router = mount("/");
    await screen.findByRole("link", { name: "Landing page" });
    expect(router.state.location.pathname).toBe("/");
    expect(puts.filter((c) => c.path === "/api/v1/onboarding")).toHaveLength(0);
  });

  it("leaves the Library alone when no Welcome was seeded", async () => {
    server.use(state({ welcomeId: null }));
    const router = mount("/");
    await screen.findByRole("link", { name: "Landing page" });
    expect(router.state.location.pathname).toBe("/");
  });

  it("falls back to the Library when Welcome was deleted (404)", async () => {
    const puts = calls("PUT");
    server.use(
      state(),
      putOnboarding(),
      http.get(`*/api/v1/artifacts/${WELCOME}`, () =>
        HttpResponse.json(
          { error: { code: "not_found", message: "Not found" } },
          { status: 404 },
        ),
      ),
    );
    const router = mount("/");
    await screen.findByRole("link", { name: "Landing page" });
    await waitFor(() =>
      expect(puts.some((c) => c.path === "/api/v1/onboarding")).toBe(true),
    );
    expect(router.state.location.pathname).toBe("/");
  });

  it("falls back to the Library when Welcome is in the trash", async () => {
    server.use(
      state(),
      putOnboarding(),
      welcomeArtifact({ deletedAt: "2026-01-04T10:00:00.000Z" }),
    );
    const router = mount("/");
    await screen.findByRole("link", { name: "Landing page" });
    expect(router.state.location.pathname).toBe("/");
  });

  // #2632: every member gets their own Welcome, as the owner does.
  it("redirects a member to their own Welcome, once", async () => {
    const puts = calls("PUT");
    const router = mountHosted(
      "/",
      true,
      (m) => ({ ...m, user: { ...m.user, role: "member" } }),
      [state(), welcomeArtifact(), putOnboarding()],
    );
    await waitFor(() =>
      expect(router.state.location.pathname).toBe(`/a/${WELCOME}`),
    );
    expect(
      puts.filter((c) => c.path === "/api/v1/onboarding").map((c) => c.body),
    ).toEqual([{ welcomeOpened: true }]);
  });

  // #3130: /a/* has no app shell, so the name prompt goes first.
  describe("a member with no name yet", () => {
    // The server's row: no name until the PATCH saves one.
    let saved: string | null = null;
    beforeEach(() => {
      sessionStorage.clear();
      saved = null;
    });
    const unnamed = (m: Me): Me => ({
      ...m,
      user: { ...m.user, role: "member" },
      displayName: saved,
      suggestedName: null,
      needsDisplayName: saved === null,
    });
    const named = http.patch("*/api/v1/me", async ({ request }) => {
      saved = ((await request.json()) as { displayName: string }).displayName;
      // The GET's answer, now named (through the same mocks).
      return HttpResponse.json(
        await (await fetch(new URL("/api/v1/me", request.url))).json(),
      );
    });
    const ask = () =>
      screen.findByRole("dialog", { name: "What do you like to be called?" });
    /**
     * The Library has rendered with the onboarding answer (the Get started
     * card comes from it, in the same commit as the redirect's effect), and
     * that effect started nothing: it would fetch the Welcome and save
     * welcomeOpened synchronously.
     */
    const heldOnLibrary = async (router: {
      state: { location: { pathname: string } };
    }) => {
      // hidden: the modal name prompt makes the page behind it aria-hidden.
      await screen.findByRole("heading", { name: "Get started", hidden: true });
      expect(lastClient.getQueryState(qk.artifact(WELCOME))).toBeUndefined();
      expect(lastClient.getMutationCache().getAll()).toHaveLength(0);
      expect(router.state.location.pathname).toBe("/");
    };

    it("names themselves on the Library, then goes to Welcome", async () => {
      const router = mountHosted("/", true, unnamed, [
        state({ dismissed: false }),
        welcomeArtifact(),
        putOnboarding(),
        named,
      ]);
      const dialog = await ask();
      await heldOnLibrary(router);
      fireEvent.change(within(dialog).getByLabelText("Your name"), {
        target: { value: "Ada" },
      });
      fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
      await waitFor(() =>
        expect(router.state.location.pathname).toBe(`/a/${WELCOME}`),
      );
    });

    it("goes to Welcome after Not now", async () => {
      const router = mountHosted("/", true, unnamed, [
        state({ dismissed: false }),
        welcomeArtifact(),
        putOnboarding(),
      ]);
      const dialog = await ask();
      await heldOnLibrary(router);
      fireEvent.click(within(dialog).getByRole("button", { name: "Not now" }));
      await waitFor(() =>
        expect(router.state.location.pathname).toBe(`/a/${WELCOME}`),
      );
    });
  });

  it("does not redirect a guest (a guest has no steps)", async () => {
    const gets = calls("GET");
    const router = mountHosted(
      "/",
      true,
      (m) => ({ ...m, user: { ...m.user, role: "guest" } }),
      [state(), welcomeArtifact(), putOnboarding()],
    );
    await wait(400);
    expect(router.state.location.pathname).not.toBe(`/a/${WELCOME}`);
    expect(gets.filter((c) => c.path === "/api/v1/onboarding")).toHaveLength(0);
  });
});
