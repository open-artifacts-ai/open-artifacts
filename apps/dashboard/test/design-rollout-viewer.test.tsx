import { DEFAULT_RUNTIME_FLAGS, type Me } from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { expect, it, vi } from "vitest";
import { qk } from "../src/api/queries";
import { Filters } from "../src/library/Filters";
import { DesignLayers } from "../src/viewer/DesignLayers";
import { installHarness, lastClient, wrapper } from "./harness";

installHarness();

it.each([false, true])(
  "shows the Design filter only with the runtime flag enabled: %s",
  (enabled) => {
    lastClient.setQueryData<Me>(qk.me, {
      ...fixtures.me,
      flags: { ...DEFAULT_RUNTIME_FLAGS, "design.enabled": enabled },
    });
    render(
      <Filters
        format={undefined}
        agent={undefined}
        agents={[]}
        onWaiting={vi.fn()}
        view="grid"
        onFormat={vi.fn()}
        onAgent={vi.fn()}
        onClear={vi.fn()}
        onView={vi.fn()}
      />,
      { wrapper },
    );
    expect(screen.queryByRole("radio", { name: "Design" }) !== null).toBe(
      enabled,
    );
    expect(screen.getByRole("radio", { name: "HTML" })).toBeInTheDocument();
  },
);

it("keeps a failed layer removal open and allows its normal retry", async () => {
  const layer = {
    id: "00000000-0000-4000-8000-000000000003",
    kind: "text" as const,
  };
  const remove = vi
    .fn<() => Promise<boolean>>()
    .mockResolvedValueOnce(false)
    .mockResolvedValueOnce(true);
  function Layers() {
    const [confirm, setConfirm] = useState(true);
    return (
      <DesignLayers
        board={{
          id: "00000000-0000-4000-8000-000000000002",
          name: "Board",
          device: "mobile",
          elements: [layer],
        }}
        labelOf={() => "Message"}
        selected={layer}
        selectedIds={[layer.id]}
        select={vi.fn()}
        remove={remove}
        confirm={confirm}
        setConfirm={setConfirm}
        restoreKeyboardFocus={() => false}
      />
    );
  }
  render(<Layers />);
  fireEvent.click(screen.getByRole("button", { name: "Remove layers" }));
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Remove layers" })).toBeEnabled(),
  );
  expect(remove).toHaveBeenCalledTimes(1);
  expect(screen.getByRole("dialog")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Remove layers" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(remove).toHaveBeenCalledTimes(2);
});
