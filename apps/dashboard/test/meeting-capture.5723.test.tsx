// #5723: Zero-Bot Meeting Transcript Capture UI tests (behind `capture.meetings`).
// Covers flag off (hidden from + New and Cmd+K, zero API calls), flag on
// (+ New -> Meeting transcript, Cmd+K -> Meeting transcript, paste, Try sample,
// file upload validation, folder picker, save success & error states, copy hygiene).
// Zero sleeps.

import {
  APP_COMMAND_PALETTE_FLAG,
  CAPTURE_MEETINGS_FLAG,
  DEFAULT_RUNTIME_FLAGS,
  type Me,
  type MeetingCaptureResult,
  R,
  SAMPLE_MEETING_FILENAME,
  SAMPLE_MEETING_TRANSCRIPT,
} from "@oa/shared";
import { createHandlers, fixtures } from "@oa/shared/mocks";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { installHarness, mount, server } from "./harness";

installHarness();

const makeMe = ({
  flagOn,
  hosted = true,
  paletteOn = true,
}: {
  flagOn: boolean;
  hosted?: boolean;
  paletteOn?: boolean;
}): Me => ({
  ...fixtures.me,
  instance: {
    ...fixtures.me.instance,
    hosted,
  },
  flags: {
    ...DEFAULT_RUNTIME_FLAGS,
    [APP_COMMAND_PALETTE_FLAG]: paletteOn,
    [CAPTURE_MEETINGS_FLAG]: flagOn,
  },
});

const CREATED: MeetingCaptureResult = {
  id: "mtg_1234567890",
  title: "Launch planning",
  format: "markdown",
  meetingFormat: "txt",
  folderId: "fld_meetings",
  folderName: "Meetings",
  visibility: "private",
  meetingDate: null,
  participants: ["Maya Chen", "Sam Lee"],
  lineCount: 3,
  turnCount: 3,
  aiUsed: false,
};

describe("Meeting transcript capture UI (#5723)", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    localStorage.setItem("oa:shortcuts", "on");
  });

  it("hides Meeting transcript from + New and Cmd+K when capture.meetings is off", async () => {
    let captureCalls = 0;
    server.use(
      http.get(`*${R.me}`, () => HttpResponse.json(makeMe({ flagOn: false }))),
      http.post(`*${R.captureMeeting}`, () => {
        captureCalls++;
        return HttpResponse.json(CREATED, { status: 201 });
      }),
      ...createHandlers(),
    );

    await mount("/");
    const newBtn = await screen.findByRole("button", { name: /^New$/i });
    fireEvent.click(newBtn);

    const menu = await screen.findByRole("menu", { name: /Create artifact/i });
    expect(within(menu).queryByText("Meeting transcript")).toBeNull();
    expect(within(menu).queryByText("Capture")).toBeNull();

    fireEvent.keyDown(menu, { key: "Escape" });

    // Open Cmd+K palette and verify Meeting transcript is absent.
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    const palette = await screen.findByRole("dialog", {
      name: /Command palette/i,
    });
    expect(within(palette).queryByText("Meeting transcript")).toBeNull();
    expect(captureCalls).toBe(0);
  });

  it("opens from + New, loads sample transcript, saves privately into Meetings, and navigates on Open page", async () => {
    let receivedBody: Record<string, unknown> | null = null;
    server.use(
      http.get(`*${R.me}`, () =>
        HttpResponse.json(makeMe({ flagOn: true, hosted: true })),
      ),
      http.post(`*${R.captureMeeting}`, async ({ request }) => {
        receivedBody = (await request.json()) as Record<string, unknown>;
        return HttpResponse.json(CREATED, { status: 201 });
      }),
      ...createHandlers(),
    );

    await mount("/");
    const newBtn = await screen.findByRole("button", { name: /^New$/i });
    fireEvent.click(newBtn);

    const menu = await screen.findByRole("menu", { name: /Create artifact/i });
    expect(within(menu).getByText("Capture")).toBeTruthy();
    fireEvent.click(
      within(menu).getByRole("menuitem", { name: /Meeting transcript/i }),
    );

    const dialog = await screen.findByRole("dialog", {
      name: /Save meeting transcript/i,
    });
    // Copy hygiene: zero em dashes.
    expect(dialog.textContent).not.toContain("\u2014");
    expect(within(dialog).getByText("Only me")).toBeTruthy();
    expect(within(dialog).getByText("Saving uses no AI credits.")).toBeTruthy();

    fireEvent.click(within(dialog).getByRole("button", { name: "Try sample" }));
    expect(within(dialog).getByText(SAMPLE_MEETING_FILENAME)).toBeTruthy();
    const textarea = within(dialog).getByLabelText(
      "Transcript",
    ) as HTMLTextAreaElement;
    expect(textarea.value).toBe(SAMPLE_MEETING_TRANSCRIPT);

    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));

    await screen.findByRole("heading", { name: /Saved to Meetings/i });
    expect(receivedBody).toMatchObject({
      transcript: SAMPLE_MEETING_TRANSCRIPT,
      filename: SAMPLE_MEETING_FILENAME,
    });
    expect(
      within(dialog).getByRole("button", { name: "Open page" }),
    ).toBeTruthy();
  });

  it("opens from Cmd+K palette and validates empty text, bad extensions, and server errors", async () => {
    let shouldFail = true;
    server.use(
      http.get(`*${R.me}`, () =>
        HttpResponse.json(makeMe({ flagOn: true, hosted: false })),
      ),
      http.post(`*${R.captureMeeting}`, async () => {
        if (shouldFail) {
          return HttpResponse.json(
            { error: { code: "internal", message: "boom" } },
            { status: 500 },
          );
        }
        return HttpResponse.json(
          { ...CREATED, folderId: null, folderName: null },
          { status: 201 },
        );
      }),
      ...createHandlers(),
    );

    await mount("/");
    await screen.findByRole("button", { name: /^New$/i });

    fireEvent.keyDown(window, { key: "k", metaKey: true });
    const palette = await screen.findByRole("dialog", {
      name: /Command palette/i,
    });
    fireEvent.click(within(palette).getByText("Meeting transcript"));

    const dialog = await screen.findByRole("dialog", {
      name: /Save meeting transcript/i,
    });

    // Empty validation
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    expect(within(dialog).getByRole("alert").textContent).toBe(
      "Add some text before saving.",
    );

    // Unsupported file extension
    const fileInput = within(dialog).getByLabelText(
      "Transcript file",
    ) as HTMLInputElement;
    const badFile = new File(["hello"], "notes.pdf", {
      type: "application/pdf",
    });
    fireEvent.change(fileInput, { target: { files: [badFile] } });
    await waitFor(() => {
      expect(within(dialog).getByRole("alert").textContent).toBe(
        "Choose a .vtt, .srt, .md or .txt transcript.",
      );
    });

    const textarea = within(dialog).getByLabelText(
      "Transcript",
    ) as HTMLTextAreaElement;

    // Over 500,000 chars rejected client-side before request
    fireEvent.change(textarea, {
      target: { value: "a".repeat(500_001) },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    expect(within(dialog).getByRole("alert").textContent).toBe(
      "Transcript is too long. Choose up to 500,000 characters.",
    );

    // Paste transcript, hit server failure, confirm draft preserved
    fireEvent.change(textarea, {
      target: { value: "09:14 Maya Chen: Keep draft on failure." },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));

    await waitFor(() => {
      expect(within(dialog).getByRole("alert").textContent).toBe(
        "Couldn't save. Check the destination and try again.",
      );
    });
    expect(
      (within(dialog).getByLabelText("Transcript") as HTMLTextAreaElement)
        .value,
    ).toBe("09:14 Maya Chen: Keep draft on failure.");

    // Switch folder to Library root and retry save
    fireEvent.click(within(dialog).getByRole("button", { name: /Meetings/i }));
    const listbox = within(dialog).getByRole("listbox", { name: "Folder" });
    fireEvent.click(
      within(listbox).getByRole("option", { name: /None \(Library root\)/i }),
    );

    shouldFail = false;
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await screen.findByRole("heading", { name: /Saved to Library/i });
  });
});
