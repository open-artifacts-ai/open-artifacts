import { createHandlers, fixtures } from "@oa/shared/mocks";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";
import { isFresh } from "../src/viewer/doc/fresh";
import { calls, events, installHarness, mount, server } from "./harness";

installHarness();

const useDocs = (docs?: "on" | "needs_paid") =>
  server.use(
    ...createHandlers({
      events,
      docs,
      flags: { "docs.enabled": docs === "on" },
    }),
    ...events.handlers,
  );

async function openNewMenu() {
  const trigger = await waitFor(() => {
    const el = document.querySelector(
      '[data-create-artifact-trigger="header"]',
    ) as HTMLElement | null;
    expect(el).not.toBeNull();
    return el as HTMLElement;
  });
  fireEvent.click(trigger);
  return screen.findByRole("menu", { name: "Create artifact" });
}

describe("New doc (#1100)", () => {
  it("rollout off hides creation without suggesting an instance update", async () => {
    server.use(
      ...createHandlers({
        events,
        docs: "on",
        flags: { "docs.enabled": false },
      }),
      ...events.handlers,
    );
    mount("/");
    await screen.findByRole("link", { name: "Landing page" });
    const menu = await openNewMenu();
    expect(within(menu).queryByRole("menuitem", { name: /^Doc\b/ })).toBeNull();
    expect(
      screen.queryByText("Update this instance to enable Docs"),
    ).toBeNull();
  });

  it("is absent while docs are off", async () => {
    mount("/");
    await screen.findByRole("link", { name: "Landing page" });
    const menu = await openNewMenu();
    expect(within(menu).queryByRole("menuitem", { name: /^Doc\b/ })).toBeNull();
  });

  it("is not offered to a guest", async () => {
    useDocs("on");
    server.use(
      http.get("*/api/v1/me", () =>
        HttpResponse.json({
          ...fixtures.me,
          user: { ...fixtures.me.user, role: "guest" },
          instance: { ...fixtures.me.instance, docs: "on" },
        }),
      ),
    );
    mount("/shared");
    await screen.findByRole("link", { name: "Shared draft" });
    expect(
      document.querySelector('[data-create-artifact-trigger="header"]'),
    ).toBeNull();
  });

  it("creates a blank doc and opens it", async () => {
    useDocs("on");
    const router = mount("/");
    const posts = calls("POST");
    const menu = await openNewMenu();
    const item = within(menu).getByRole("menuitem", { name: /^Doc\b/ });
    expect(item).not.toHaveAttribute("aria-disabled");
    expect(screen.queryByText(/Your agents can make docs too/)).toBeNull();
    fireEvent.click(item);
    await waitFor(() =>
      expect(router.state.location.pathname).toMatch(/^\/a\/.+/),
    );
    // The creation toast, and the doc is marked new (its title opens selected).
    expect(
      await screen.findByText(
        "Type a title, then press Enter to start writing.",
      ),
    ).toBeVisible();
    expect(isFresh(router.state.location.pathname.slice("/a/".length))).toBe(
      true,
    );
    expect(posts[0]?.path).toBe("/api/v1/artifacts");
    expect(posts[0]?.body).toMatchObject({
      format: "doc",
      title: "Untitled",
      content: "",
    });
  });

  it.each([
    ["needs_paid", true],
    ["needs_paid", false],
    [undefined, true],
    [undefined, false],
  ] as const)(
    "hosted keeps GA Docs creation (#4843) and never pitches Workers Paid when /me reports docs=%s and docs.enabled=%s",
    async (docs, creation) => {
      server.use(
        http.get("*/api/v1/me", () =>
          HttpResponse.json({
            ...fixtures.me,
            flags: {
              ...fixtures.me.flags,
              "docs.enabled": creation,
            },
            instance: {
              ...fixtures.me.instance,
              hosted: true,
              plan: "free",
              docs,
            },
          }),
        ),
      );
      mount("/");
      await screen.findByRole("link", { name: "Landing page" });
      const menu = await openNewMenu();
      const item = within(menu).queryByRole("menuitem", { name: /^Doc\b/ });
      if (docs) {
        expect(item).toBeVisible();
        expect(item).not.toHaveAttribute("aria-disabled");
      } else expect(item).toBeNull();
      expect(screen.queryByText(/Workers Paid/)).toBeNull();
      expect(
        screen.queryByRole("link", { name: "See hosted plans" }),
      ).toBeNull();
    },
  );

  it("Workers Paid self-host keeps New doc open even when docs.enabled is off (#4843)", async () => {
    server.use(
      http.get("*/api/v1/me", () =>
        HttpResponse.json({
          ...fixtures.me,
          flags: {
            ...fixtures.me.flags,
            "docs.enabled": false,
          },
          instance: {
            ...fixtures.me.instance,
            hosted: false,
            plan: "paid",
            docs: "on",
          },
        }),
      ),
    );
    mount("/");
    await screen.findByRole("link", { name: "Landing page" });
    const menu = await openNewMenu();
    const item = within(menu).getByRole("menuitem", { name: /^Doc\b/ });
    expect(item).toBeVisible();
    expect(item).not.toHaveAttribute("aria-disabled");
  });

  it("an older server capability shows the update note and the button points to it", async () => {
    useDocs("needs_paid");
    const router = mount("/");
    const note = await screen.findByRole("region", {
      name: "Update this instance to enable Docs",
    });
    expect(
      screen.getByRole("link", { name: "How to update this instance" }),
    ).toHaveAttribute("href", "https://open-artifacts.com/llms.txt");
    expect(
      screen.getByRole("link", { name: "See hosted plans" }),
    ).toHaveAttribute("href", "https://open-artifacts.com");
    const posts = calls("POST");
    const menu = await openNewMenu();
    const item = within(menu).getByRole("menuitem", { name: /^Doc\b/ });
    // Off, but still pressable: aria-disabled with the disabled look, not disabled.
    expect(item).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(item);
    await waitFor(() => expect(note).toHaveFocus());
    expect(
      await screen.findByText(
        "New doc is off on this instance. The note says why.",
      ),
    ).toBeVisible();
    expect(posts).toHaveLength(0);
    expect(router.state.location.pathname).toBe("/");
  });
});
