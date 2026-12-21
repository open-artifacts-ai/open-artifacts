import type { ArtifactSummary } from "@oa/shared";
import { R } from "@oa/shared";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { http } from "msw";
import { afterEach, describe, expect, it, vi } from "vitest";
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

async function openFilterPopover() {
  const trigger = await waitFor(() => {
    const el = document.querySelector<HTMLElement>(
      "[data-library-filter-trigger]",
    );
    expect(el).not.toBeNull();
    return el as HTMLElement;
  });
  if (!document.querySelector("[data-library-filter-popover]")) {
    fireEvent.click(trigger);
  }
  return waitFor(() => {
    const el = document.querySelector<HTMLElement>(
      "[data-library-filter-popover]",
    );
    expect(el).not.toBeNull();
    return el as HTMLElement;
  });
}

describe("Library: asks for you", () => {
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
          const asks = new URL(request.url).searchParams.get("asks");
          return page(asks === "for_me" ? [waiting] : [waiting, ...rest], null);
        }),
      );
      const router = mount("/");
      expect(await screen.findByText("2 asks for you")).toBeInTheDocument();
      expect(
        screen.queryByRole("link", { name: "Needs your answer" }),
      ).toBeNull();
      const pop = await openFilterPopover();
      const toggle = pop.querySelector<HTMLElement>(
        "[data-needs-answer-toggle]",
      ) as HTMLElement;
      expect(toggle).toHaveAttribute("aria-pressed", "false");

      fireEvent.click(toggle);
      await waitFor(() =>
        expect(router.state.location.search).toMatchObject({
          asks: "for_me",
        }),
      );
      expect(router.state.location.pathname).toBe("/");
      expect(reqs.some((u) => u.search.get("asks") === "for_me")).toBe(true);
      if (width <= 600) {
        fireEvent.click(within(pop).getByRole("button", { name: /^Show / }));
      }
      const main = within(screen.getByRole("main"));
      await waitFor(() =>
        expect(main.queryByText(rest[0]?.title ?? "")).toBeNull(),
      );
      expect(main.getAllByText(waiting.title).length).toBeGreaterThan(0);

      const pop2 = await openFilterPopover();
      fireEvent.click(
        within(pop2).getByRole("button", { name: "Remove Needs my answer" }),
      );
      await waitFor(() =>
        expect(
          (router.state.location.search as Record<string, unknown>).asks,
        ).toBeUndefined(),
      );
      if (width <= 600) {
        fireEvent.click(within(pop2).getByRole("button", { name: /^Show / }));
      }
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
    const pop = await openFilterPopover();
    expect(
      within(pop).queryByRole("button", { name: /Waiting on agents/ }),
    ).toBeNull();
    expect(
      within(pop).getByRole("button", { name: /Needs my answer/ }),
    ).toHaveAttribute("aria-pressed", "false");
    expect(
      reqs.some((u) => u.search.get("filter") === "waiting_on_agents"),
    ).toBe(false);
  });

  it("shows empty state when /?filter=needs_answer has no matching pages", async () => {
    server.use(http.get(`*${R.artifacts}`, () => page([], null)));
    mount("/?filter=needs_answer");
    expect(
      await screen.findByText(/Nothing needs your answer/),
    ).toBeInTheDocument();
    const pop = await openFilterPopover();
    expect(pop.querySelector("[data-needs-answer-toggle]")).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  });
});
