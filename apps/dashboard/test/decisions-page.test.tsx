import { R } from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import { screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";
import { installHarness, mount, server } from "./harness";

installHarness();

describe("Decisions folded into Inbox (#4358)", () => {
  it.each([true, false])(
    "shows no Decisions sidebar link with asks.phase2=%s",
    async (on) => {
      server.use(
        http.get(`*${R.me}`, () => {
          const me = structuredClone(fixtures.me);
          me.flags = { ...me.flags, "asks.phase2": on };
          return HttpResponse.json(me);
        }),
      );
      mount("/");
      await screen.findByRole("link", { name: /Inbox/ });
      const primary = screen.getByRole("navigation", { name: "Primary" });
      expect(
        within(primary).queryByRole("link", { name: /Decisions/ }),
      ).toBeNull();
      expect(document.querySelector('a[href="/decisions"]')).toBeNull();
    },
  );

  it.each(["/decisions", "/inbox?tab=decisions", "/inbox?scope=decisions"])(
    "replaces %s with a past decision search",
    async (path) => {
      const router = mount(path);
      await waitFor(() =>
        expect(router.state.location.href).toBe("/inbox?q=is%3Adecided"),
      );
    },
  );
  it.each(["/decisions?", "/inbox?tab=decisions&"])(
    "merges existing qualifiers once for %s",
    async (path) => {
      const router = mount(
        path +
          "q=" +
          encodeURIComponent(
            'from:Planner is:changed is:decided page:"Q4 plan" is:decided board',
          ),
      );
      await waitFor(() =>
        expect(router.state.location.search).toEqual({
          q: 'is:decided from:Planner is:changed page:"Q4 plan" board',
        }),
      );
    },
  );
  it("merges an old page and changed filter, preserving quoted prose", async () => {
    const router = mount(
      "/decisions?q=%22is%3Adecided%22&filter=changed&page=Release%20plan",
    );
    await waitFor(() =>
      expect(router.state.location.search).toEqual({
        q: 'is:decided is:changed "is:decided" page:"Release plan"',
      }),
    );
  });

  it("redirects guests at /decisions to /shared", async () => {
    server.use(
      http.get(`*${R.me}`, () => {
        const me = structuredClone(fixtures.me);
        me.user.role = "guest";
        me.flags = { ...me.flags, "asks.phase2": true };
        return HttpResponse.json(me);
      }),
    );
    const router = mount("/decisions");
    await waitFor(() => expect(router.state.location.pathname).toBe("/shared"));
  });
});
