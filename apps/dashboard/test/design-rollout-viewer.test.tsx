import {
  DEFAULT_RUNTIME_FLAGS,
  DESIGN_SOURCE,
  designPath,
  type Me,
  R,
  type VersionInfo,
} from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { useState } from "react";
import { expect, it, vi } from "vitest";
import { qk } from "../src/api/queries";
import { Filters } from "../src/library/Filters";
import { DesignLayers } from "../src/viewer/DesignLayers";
import { Diff } from "../src/viewer/Diff";
import { calls, installHarness, lastClient, server, wrapper } from "./harness";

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

it("gates Design diff picker and snapshot fetches behind design.enabled", async () => {
  const id = "designDiff123456";
  const designArtifact = {
    ...fixtures.artifacts[0],
    id,
    title: "Flagged Design",
    format: "design" as const,
    currentVersion: 2,
  };
  const makeVersion = (version: number): VersionInfo => ({
    version,
    message: `v${version}`,
    agent: null,
    createdBy: fixtures.me.user,
    createdAt: "2026-12-09T00:00:00.000Z",
    entry: DESIGN_SOURCE,
    files: [
      {
        path: DESIGN_SOURCE,
        size: 16,
        contentType: "application/json",
      },
    ],
    language: null,
    textIndexed: true,
    format: "design",
    contentHash: null,
  });

  const designCalls = calls("GET");
  server.use(
    http.get(`*${R.artifact(id)}`, () => HttpResponse.json(designArtifact)),
    http.get(`*${R.versions(id)}`, () =>
      HttpResponse.json([makeVersion(2), makeVersion(1)]),
    ),
    http.get(`*${R.versionFile(id, 1, DESIGN_SOURCE)}`, () =>
      HttpResponse.text('{"v":1}'),
    ),
    http.get(`*${R.versionFile(id, 2, DESIGN_SOURCE)}`, () =>
      HttpResponse.text('{"v":2}'),
    ),
    http.get(`*${designPath(id)}`, () =>
      HttpResponse.json({ error: { code: "not_found" } }, { status: 404 }),
    ),
  );

  lastClient.setQueryData<Me>(qk.me, {
    ...fixtures.me,
    flags: { ...DEFAULT_RUNTIME_FLAGS, "design.enabled": false },
  });

  render(<Diff id={id} from={1} to={2} />, { wrapper });

  expect(
    await screen.findByRole("heading", { name: "Compare v1 → v2" }),
  ).toBeInTheDocument();
  await waitFor(() => expect(screen.getByText('{"v":2}')).toBeInTheDocument());
  // Flag OFF must never request /design snapshots or show Design diff UI.
  expect(designCalls.filter((c) => c.path === designPath(id))).toHaveLength(0);
  expect(screen.queryByRole("tab", { name: "Preview" })).toBeNull();
  expect(screen.queryByLabelText("From version")).toBeNull();
});
