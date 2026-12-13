import {
  DEFAULT_RUNTIME_FLAGS,
  R,
  type StreamListItem,
  type Token,
} from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";
import { installHarness, mount, server } from "./harness";

installHarness();

/** A wrapped Code block splits its words into spans: match the whole line. */
const codeLine = (text: string) =>
  screen.getByText(
    (_, el) => el?.tagName === "CODE" && el.textContent === text,
  );

const flagsOn = (on: boolean) =>
  http.get(`*${R.me}`, () =>
    HttpResponse.json({
      ...fixtures.me,
      flags: { ...DEFAULT_RUNTIME_FLAGS, "artifacts.streams": on },
    }),
  );

const health = (
  stream: string,
  o: Partial<NonNullable<StreamListItem["health"]>> = {},
): NonNullable<StreamListItem["health"]> => ({
  stream,
  producerConnected: true,
  lastFrameAt: Date.now() - 2_000,
  acceptedFrames: 9,
  refusedFrames: 0,
  activeViewers: 4,
  bufferedFrames: 9,
  allowedActions: [],
  ...o,
});

const streamKey: Token = {
  id: "sk1",
  label: "MacBook Pro · ci-build-logs",
  createdAt: new Date().toISOString(),
  lastUsedAt: null,
  versionsPublished: 0,
  githubReads: false,
  scope: "stream",
  streamName: "ci-build-logs",
};

function listStreams(list: StreamListItem[], hits?: { n: number }) {
  server.use(
    http.get(`*${R.streams}`, () => {
      if (hits) hits.n++;
      return HttpResponse.json(list);
    }),
  );
}

describe("Live telemetry streams in Settings > Connections (#3998 S3a)", () => {
  it("flag off: no card, no Stream scope, and no stream request", async () => {
    const hits = { n: 0 };
    server.use(flagsOn(false));
    listStreams([], hits);
    mount("/settings/connections");
    fireEvent.click(
      await screen.findByRole("button", { name: "Create token" }),
    );
    await screen.findByRole("dialog", { name: "Create token" });
    expect(
      screen.queryByRole("radio", { name: "Stream write-only" }),
    ).toBeNull();
    expect(screen.queryByText("Live telemetry streams")).toBeNull();
    expect(hits.n).toBe(0);
  });

  it("empty: the explanation, the empty state and the CLI command to copy", async () => {
    server.use(flagsOn(true));
    listStreams([]);
    mount("/settings/connections");
    await screen.findByRole("heading", { name: "Live telemetry streams" });
    expect(
      await screen.findByText("No live telemetry streams yet"),
    ).toBeTruthy();
    expect(
      screen.getByText(/Push real-time output from scripts, CI builds/),
    ).toBeTruthy();
    expect(screen.getByText("stream_health")).toBeTruthy();
    expect(
      codeLine("oa-bus keys create --scope stream --name ci-build-logs"),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Copy CLI" })).toBeTruthy();
  });

  it("live, idle and refused > 0 rows", async () => {
    server.use(flagsOn(true));
    listStreams([
      { name: "ci-build-logs", keys: 1, health: health("ci-build-logs") },
      {
        name: "deploy-canary",
        keys: 2,
        health: health("deploy-canary", {
          refusedFrames: 14,
          activeViewers: 2,
        }),
      },
      {
        name: "gpu-train-01",
        keys: 1,
        health: health("gpu-train-01", {
          producerConnected: false,
          activeViewers: 0,
        }),
      },
    ]);
    mount("/settings/connections");
    const live = await screen.findByRole("listitem", {
      name: "Stream ci-build-logs",
    });
    expect(within(live).getByText("Producer live")).toBeTruthy();
    expect(within(live).getByText("4")).toBeTruthy();
    expect(within(live).getByText("1 write-only key")).toBeTruthy();
    const refusedBox = (row: HTMLElement) =>
      within(row).getByText("refused").closest("span") as HTMLElement;
    expect(refusedBox(live).getAttribute("data-refused")).toBe("false");

    const bad = screen.getByRole("listitem", { name: "Stream deploy-canary" });
    expect(within(bad).getByText("14")).toBeTruthy();
    expect(refusedBox(bad).getAttribute("data-refused")).toBe("true");
    expect(within(bad).getByText("2 write-only keys")).toBeTruthy();

    const idle = screen.getByRole("listitem", { name: "Stream gpu-train-01" });
    expect(within(idle).getByText("Idle")).toBeTruthy();
    expect(within(idle).queryByText("Producer live")).toBeNull();
  });

  it("a stream key row shows its pills and no GitHub toggle", async () => {
    server.use(flagsOn(true));
    listStreams([]);
    server.use(
      http.get(`*${R.tokens}`, () =>
        HttpResponse.json([
          streamKey,
          {
            ...streamKey,
            id: "t2",
            label: "Plain",
            scope: "full",
            streamName: null,
          },
        ]),
      ),
    );
    mount("/settings/connections");
    await screen.findByText("MacBook Pro · ci-build-logs");
    expect(screen.getByText("Stream: ci-build-logs")).toBeTruthy();
    expect(screen.getByText("Write-only")).toBeTruthy();
    expect(
      screen.queryByRole("switch", { name: /GitHub repo reads for MacBook/ }),
    ).toBeNull();
  });

  it("validates the stream name live, then creates the key and offers the command", async () => {
    server.use(flagsOn(true));
    listStreams([]);
    const bodies: unknown[] = [];
    server.use(
      http.post(`*${R.tokens}`, async ({ request }) => {
        const b = (await request.json()) as Record<string, unknown>;
        bodies.push(b);
        return HttpResponse.json(
          {
            ...streamKey,
            label: b.label,
            streamName: b.streamName,
            token: "oa_pat_stream_secret_1234567890",
          },
          { status: 201 },
        );
      }),
    );
    mount("/settings/connections");
    fireEvent.click(
      await screen.findByRole("button", { name: "Create stream key" }),
    );
    const dialog = await screen.findByRole("dialog", { name: "Create token" });
    expect(
      within(dialog)
        .getByRole("radio", { name: "Stream write-only" })
        .getAttribute("aria-checked"),
    ).toBe("true");
    const create = within(dialog).getByRole("button", { name: "Create" });
    expect((create as HTMLButtonElement).disabled).toBe(true);
    expect(
      within(dialog).getByText("Enter a stream name (e.g. ci-build-logs)."),
    ).toBeTruthy();

    const name = within(dialog).getByLabelText("Stream name");
    fireEvent.change(name, { target: { value: "Bad Name" } });
    expect(
      within(dialog).getByText(/Use 1 to 64 lowercase letters/),
    ).toBeTruthy();
    expect((create as HTMLButtonElement).disabled).toBe(true);

    fireEvent.change(name, { target: { value: "ci-build-logs" } });
    expect((create as HTMLButtonElement).disabled).toBe(false);
    fireEvent.change(within(dialog).getByLabelText("Label"), {
      target: { value: "My laptop" },
    });
    fireEvent.click(create);

    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(bodies[0]).toEqual({
      label: "My laptop",
      scope: "stream",
      streamName: "ci-build-logs",
    });
    await screen.findByRole("dialog", { name: "Stream key created" });
    expect(screen.getByText("You will not see this key again.")).toBeTruthy();
    expect(screen.getByText("oa_pat_stream_secret_1234567890")).toBeTruthy();
    // The command carries no key: the CLI reads OA_STREAM_KEY.
    const cmd = codeLine(
      'oa-bus stream ci-build-logs --run "npm test -- --json"',
    );
    expect(cmd.textContent).not.toContain("oa_pat_");
    expect(screen.getByRole("button", { name: "Copy key" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Copy command" })).toBeTruthy();
  });

  it("a stream's New key opens the dialog on that stream", async () => {
    server.use(flagsOn(true));
    listStreams([
      { name: "ci-build-logs", keys: 1, health: health("ci-build-logs") },
    ]);
    mount("/settings/connections");
    fireEvent.click(
      await screen.findByRole("button", { name: "New key for ci-build-logs" }),
    );
    const dialog = await screen.findByRole("dialog", { name: "Create token" });
    expect(
      (within(dialog).getByLabelText("Stream name") as HTMLInputElement).value,
    ).toBe("ci-build-logs");
  });
});
