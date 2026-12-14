import { DEFAULT_RUNTIME_FLAGS } from "@oa/shared";
import { createHandlers } from "@oa/shared/mocks";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { installHarness, mount, server } from "./harness";

installHarness();
afterEach(cleanup);

const enable = () =>
  server.use(
    ...createHandlers({
      hosted: false,
      flags: {
        ...DEFAULT_RUNTIME_FLAGS,
        "folders.enabled": true,
        "library.header_v2": true,
        "library.dnd_context_menu": true,
      },
    }),
  );

describe("#4507 FolderView matches Library", () => {
  it.each([
    ["Library", "/"],
    ["FolderView", "/f/FldQ4Launch00001"],
  ])(
    "%s renders the shared toolbar with inline Sort and Grid | List, and the shared card grid",
    async (_name, url) => {
      localStorage.removeItem("oa.library.view");
      enable();
      mount(url);
      const toolbar = await waitFor(() => {
        const el = document.querySelector("[data-library-toolbar-v2]");
        expect(el).not.toBeNull();
        return el as HTMLElement;
      });
      const t = within(toolbar);
      expect(t.getByRole("group", { name: "View layout" })).toBeInTheDocument();
      expect(t.getByRole("button", { name: "Grid view" })).toBeInTheDocument();
      expect(t.getByRole("button", { name: "List view" })).toBeInTheDocument();
      expect(t.getByRole("button", { name: /^Sort: / })).toBeInTheDocument();
      // The prefix is a span the phone CSS hides; the label stays.
      expect(
        toolbar.querySelector("[data-library-sort-trigger] .libv2-sort-prefix"),
      ).not.toBeNull();

      await waitFor(() =>
        expect(document.querySelectorAll(".lib-card").length).toBeGreaterThan(
          0,
        ),
      );
      const grid = document.querySelector(".lib-card")?.parentElement;
      expect(grid?.className).toContain("max-[600px]:grid-cols-2");
      expect(grid?.className).not.toContain("max-[600px]:grid-cols-1");
      // Same 38px subfolder chip markup from the shared FolderChip.
      expect(document.querySelector("[data-folder-chip]")).toBeInTheDocument();
    },
  );

  it("the creation cluster is the shared component in both surfaces", async () => {
    enable();
    mount("/f/FldQ4Launch00001");
    await screen.findByRole("heading", { level: 1, name: "Q4 Launch" });
    const cluster = document.querySelector("[data-library-creation-cluster]");
    expect(cluster).not.toBeNull();
    expect(cluster).toHaveAttribute("data-folder-actions");
    expect(
      within(cluster as HTMLElement).getByRole("button", {
        name: "New folder",
      }),
    ).toBeInTheDocument();
    expect(
      (cluster as HTMLElement).querySelector("[data-upload-trigger-v2]"),
    ).not.toBeNull();
    cleanup();
    mount("/");
    await waitFor(() =>
      expect(
        document.querySelector("[data-library-creation-cluster]"),
      ).not.toBeNull(),
    );
  });
});
