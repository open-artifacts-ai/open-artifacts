import type { ArtifactSummary } from "@oa/shared";
import { R } from "@oa/shared";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { http } from "msw";
import { describe, expect, it } from "vitest";
import { arts, calls, installHarness, mount, page, server } from "./harness";

installHarness();

describe("Library: asks for you", () => {
  it("badges artifacts with asks and links Needs your answer to /inbox", async () => {
    const [first, ...rest] = arts as [ArtifactSummary, ...ArtifactSummary[]];
    server.use(
      http.get(`*${R.artifacts}`, () =>
        page([{ ...first, asksForYou: 2 }, ...rest], null),
      ),
    );
    const router = mount("/");
    expect(await screen.findByText("2 asks for you")).toBeInTheDocument();
    const link = await screen.findByRole("link", {
      name: "Needs your answer",
    });
    expect(link).toHaveAttribute("href", "/inbox");
    fireEvent.click(link);
    await waitFor(() => expect(router.state.location.pathname).toBe("/inbox"));
  });

  it("has no Waiting on agents filter and ignores a stale one in the URL", async () => {
    const reqs = calls("GET");
    mount("/?filter=waiting_on_agents");
    await screen.findByRole("link", { name: "Needs your answer" });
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

  it("still filters when /?filter=needs_answer is opened directly", async () => {
    server.use(http.get(`*${R.artifacts}`, () => page([], null)));
    mount("/?filter=needs_answer");
    expect(
      await screen.findByText("No asks need your answer."),
    ).toBeInTheDocument();
  });
});
