import type { ArtifactSummary } from "@oa/shared";
import { LIBRARY_HEADER_V2_FLAG, R } from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { arts, calls, installHarness, mount, page, server } from "./harness";

installHarness();

const origMatchMedia = window.matchMedia;
afterEach(() => {
  window.matchMedia = origMatchMedia;
});

function setViewport(width: number) {
  window.matchMedia = vi.fn((query: string) => {
    const max = query.match(/max-width:\s*(\d+)px/);
    const min = query.match(/min-width:\s*(\d+)px/);
    const matches =
      (max ? width <= Number(max[1]) : true) &&
      (min ? width >= Number(min[1]) : true);
    return {
      matches,
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    } as MediaQueryList;
  });
}

describe("Library: asks for you (kill-switch: library.header_v2 off)", () => {
  // library.header_v2 is GA; its Needs your answer toggle lives in the Filter
  // popover (library-header-v2.test.tsx). These cover the legacy filter bar.
  beforeEach(() => {
    server.use(
      http.get(`*${R.me}`, () =>
        HttpResponse.json({
          ...fixtures.me,
          flags: { ...fixtures.me.flags, [LIBRARY_HEADER_V2_FLAG]: false },
        }),
      ),
    );
  });
  it.each([
    ["desktop", 1280],
    ["phone", 390],
  ])(
    "filters in place on %s without navigating to /inbox (#3467)",
    async (_label, width) => {
      setViewport(width);
      const [first, ...rest] = arts as [ArtifactSummary, ...ArtifactSummary[]];
      const waiting = { ...first, asksForYou: 2 };
      const reqs = calls("GET");
      server.use(
        http.get(`*${R.artifacts}`, ({ request }) => {
          const filter = new URL(request.url).searchParams.get("filter");
          return page(
            filter === "needs_answer" ? [waiting] : [waiting, ...rest],
            null,
          );
        }),
      );
      const router = mount("/");
      expect(await screen.findByText("2 asks for you")).toBeInTheDocument();
      expect(
        screen.queryByRole("link", { name: "Needs your answer" }),
      ).toBeNull();
      const btn = await screen.findByRole("button", {
        name: "Needs your answer",
      });
      expect(btn).toHaveAttribute("aria-pressed", "false");

      fireEvent.click(btn);
      await waitFor(() => expect(btn).toHaveAttribute("aria-pressed", "true"));
      expect(router.state.location.pathname).toBe("/");
      expect(router.state.location.search).toMatchObject({
        filter: "needs_answer",
      });
      expect(reqs.some((u) => u.search.get("filter") === "needs_answer")).toBe(
        true,
      );
      const main = within(screen.getByRole("main"));
      await waitFor(() =>
        expect(main.queryByText(rest[0]?.title ?? "")).toBeNull(),
      );
      expect(main.getAllByText(waiting.title).length).toBeGreaterThan(0);

      fireEvent.click(screen.getByRole("button", { name: "All" }));
      await waitFor(() => expect(btn).toHaveAttribute("aria-pressed", "false"));
      expect(router.state.location.pathname).toBe("/");
      await waitFor(() =>
        expect(main.getAllByText(rest[0]?.title ?? "").length).toBeGreaterThan(
          0,
        ),
      );
    },
  );

  it("has no Waiting on agents filter and ignores a stale one in the URL", async () => {
    const reqs = calls("GET");
    mount("/?filter=waiting_on_agents");
    await screen.findByRole("button", { name: "Needs your answer" });
    expect(
      screen.queryByRole("button", { name: "Waiting on agents" }),
    ).toBeNull();
    expect(screen.getByRole("button", { name: "All" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(
      reqs.some((u) => u.search.get("filter") === "waiting_on_agents"),
    ).toBe(false);
  });

  it("shows empty state when /?filter=needs_answer has no matching pages", async () => {
    server.use(http.get(`*${R.artifacts}`, () => page([], null)));
    mount("/?filter=needs_answer");
    expect(
      await screen.findByText("No asks need your answer."),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Needs your answer" }),
    ).toHaveAttribute("aria-pressed", "true");
  });
});
