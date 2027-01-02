// #6221: dragging/dropping a file onto the open Library Assistant panel must
// attach to the Assistant composer and never trigger the page-level DropZone
// overlay (.up-drop) or UploadDialog.
import {
  HOSTED_AI_FLAG,
  LIBRARY_THREAD_FLAG,
  type LibraryThread,
  R,
} from "@oa/shared";
import { fixtures } from "@oa/shared/mocks/fixtures";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { qk } from "../src/api/queries";
import type { LibraryDestination } from "../src/library/assistant/LibraryAssistant";
import { LibraryAssistant } from "../src/library/assistant/LibraryAssistantSwitch";
import { DropZone } from "../src/upload/DropZone";
import { installHarness, lastClient, server, wrapper } from "./harness";

vi.mock("../src/viewer/comments/pictures/shrink", async (orig) => {
  const real =
    await orig<typeof import("../src/viewer/comments/pictures/shrink")>();
  return {
    ...real,
    shrink: async (f: File) => ({
      blob: new Blob([new Uint8Array(1024)], { type: f.type }),
      w: 800,
      h: 600,
      type: f.type,
    }),
    sha256: async () => "b".repeat(64),
  };
});

vi.mock("../src/api/commentPictures", async (orig) => {
  const real = await orig<typeof import("../src/api/commentPictures")>();
  return {
    ...real,
    putBytes: async (
      url: string,
      blob: Blob,
      onProgress: (p: number) => void,
      _signal?: AbortSignal,
      headers?: Record<string, string>,
    ) => {
      const res = await fetch(url, {
        method: "PUT",
        headers,
        body: new Uint8Array(await blob.arrayBuffer()),
      });
      if (!res.ok) {
        const e = (await res.json().catch(() => null))?.error ?? {};
        throw new real.PictureUploadError(
          res.status,
          e.code,
          e.details?.reason,
        );
      }
      onProgress(1);
    },
  };
});

installHarness();

type Dt = Partial<Record<"types" | "items" | "files", unknown>>;

const pngFile = (name = "screenshot.png", type = "image/png") =>
  new File([new Uint8Array(32)], name, { type });

const fireDrag = (
  target: EventTarget,
  type: string,
  transfer: Dt = { types: ["Files"], items: [], files: [] },
) => {
  const e = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(e, "dataTransfer", { value: transfer });
  act(() => {
    target.dispatchEvent(e);
  });
  return e;
};

const overlay = () => document.querySelector<HTMLElement>(".up-drop");

const emptyThread = (): LibraryThread => ({
  status: "idle",
  entries: [],
  hasEarlier: false,
  summarized: false,
  draft: null,
  steps: [],
  pending: [],
  unread: false,
  empty: true,
});

const libraryDest: LibraryDestination = {
  label: "Library",
  readOnly: false,
};

const makeMe = (hosted: boolean) => ({
  ...fixtures.me,
  canConnect: true,
  user: { ...fixtures.me.user, role: "owner" as const },
  instance: {
    ...fixtures.me.instance,
    hosted,
    ...(hosted
      ? { billing: { tier: "solo" as const, status: "active" as const } }
      : {}),
  },
  flags: {
    ...fixtures.me.flags,
    [HOSTED_AI_FLAG]: true,
    [LIBRARY_THREAD_FLAG]: true,
  },
});

function Harness({ initialOpen }: { initialOpen: boolean }) {
  const [open, setOpen] = useState(initialOpen);
  return (
    <>
      <button
        type="button"
        data-testid="toggle-assistant"
        onClick={() => setOpen((v) => !v)}
      >
        Toggle
      </button>
      <DropZone allowed />
      <LibraryAssistant
        destination={libraryDest}
        docs
        slides
        open={open}
        onOpenChange={setOpen}
        hidden={false}
        onCreated={vi.fn()}
      />
    </>
  );
}

describe("Library Assistant panel vs page-level DropZone (#6221)", () => {
  let picCounter = 0;
  let urlCounter = 0;
  let artifactUploadCalls = 0;

  beforeEach(() => {
    picCounter = 0;
    urlCounter = 0;
    artifactUploadCalls = 0;
    sessionStorage.clear();
    URL.createObjectURL = vi.fn(() => `blob:preview-${++urlCounter}`);
    URL.revokeObjectURL = vi.fn();
  });

  const installEndpoints = (thread: LibraryThread = emptyThread()) => {
    server.use(
      http.get(`*${R.assistantThread}`, () => HttpResponse.json(thread)),
      http.post(`*${R.assistantThreadPictures}`, async ({ request }) => {
        await request.json();
        const pictureId = `libpic${String(++picCounter).padStart(10, "0")}`;
        return HttpResponse.json(
          {
            pictureId,
            url: `http://localhost${R.assistantThreadPicture(pictureId)}?exp=4102444800&sig=test`,
            expiresAt: "2100-01-01T00:00:00.000Z",
          },
          { status: 201 },
        );
      }),
      http.put(`*${R.assistantThreadPictures}/:pictureId`, ({ params }) =>
        HttpResponse.json({
          id: String(params.pictureId),
          type: "image/png",
          w: 800,
          h: 600,
          bytes: 1024,
        }),
      ),
      http.post("*/api/v1/artifacts", () => {
        artifactUploadCalls += 1;
        return HttpResponse.json({ id: "unexpected" }, { status: 201 });
      }),
    );
  };

  it.each([false, true])(
    "dropping a file directly onto the open Assistant panel attaches it to the composer and never shows .up-drop or opens UploadDialog (hosted=%s)",
    async (hosted) => {
      installEndpoints();
      lastClient.setQueryData(qk.me, makeMe(hosted));
      render(<Harness initialOpen />, { wrapper });

      const panel = await screen.findByRole("dialog");
      expect(panel).toHaveAttribute("data-library-assistant-drop", "true");
      expect(overlay()?.hidden).toBe(true);

      const textarea = within(panel).getByLabelText("Message @Assistant");

      // Drag enters and moves over the Assistant composer
      const enterEvt = fireDrag(textarea, "dragenter");
      const overEvt = fireDrag(textarea, "dragover");
      expect(enterEvt.defaultPrevented).toBe(true);
      expect(overEvt.defaultPrevented).toBe(true);

      // Assistant's own drop target is shown; DropZone overlay stays hidden
      expect(panel.querySelector("[data-drop-target]")).toBeTruthy();
      expect(overlay()?.hidden).toBe(true);
      expect(document.documentElement).not.toHaveClass("oa-file-drag");

      // Drop file onto the Assistant composer
      const dropEvt = fireDrag(textarea, "drop", {
        types: ["Files"],
        items: [],
        files: [pngFile("dropped-in-assistant.png")],
      });
      expect(dropEvt.defaultPrevented).toBe(true);

      // File attaches to the Assistant composer
      await waitFor(() => {
        expect(
          panel.querySelectorAll('[data-attached-picture="done"]'),
        ).toHaveLength(1);
      });
      expect(panel.querySelector("[data-drop-target]")).toBeNull();

      // Page-level DropZone and UploadDialog never trigger
      expect(overlay()?.hidden).toBe(true);
      expect(document.documentElement).not.toHaveClass("oa-file-drag");
      expect(
        screen.queryByRole("dialog", { name: "Create artifact" }),
      ).toBeNull();
      expect(artifactUploadCalls).toBe(0);
    },
  );

  it.each([false, true])(
    "dragging first over background/veil then onto the open Assistant panel keeps .up-drop hidden and attaches to Assistant (hosted=%s)",
    async (hosted) => {
      installEndpoints();
      lastClient.setQueryData(qk.me, makeMe(hosted));
      render(<Harness initialOpen />, { wrapper });

      const panel = await screen.findByRole("dialog");
      const veil = document.querySelector<HTMLElement>(".oa-lib-veil");
      expect(veil).not.toBeNull();

      // Cursor crosses viewport edge over background / modal veil first
      expect(fireDrag(document.body, "dragenter").defaultPrevented).toBe(true);
      expect(fireDrag(veil as HTMLElement, "dragover").defaultPrevented).toBe(
        true,
      );
      expect(overlay()?.hidden).toBe(true);
      expect(document.documentElement).not.toHaveClass("oa-file-drag");

      // Cursor moves onto the open Assistant panel and drops
      expect(fireDrag(panel, "dragenter").defaultPrevented).toBe(true);
      expect(panel.querySelector("[data-drop-target]")).toBeTruthy();
      expect(overlay()?.hidden).toBe(true);

      expect(
        fireDrag(panel, "drop", {
          types: ["Files"],
          items: [],
          files: [pngFile("from-desktop.png")],
        }).defaultPrevented,
      ).toBe(true);

      await waitFor(() => {
        expect(
          panel.querySelectorAll('[data-attached-picture="done"]'),
        ).toHaveLength(1);
      });
      expect(overlay()?.hidden).toBe(true);
      expect(
        screen.queryByRole("dialog", { name: "Create artifact" }),
      ).toBeNull();
      expect(artifactUploadCalls).toBe(0);
    },
  );

  it("clears an already-visible .up-drop if the Assistant panel opens and receives a file drag/drop", async () => {
    installEndpoints();
    lastClient.setQueryData(qk.me, makeMe(false));
    render(<Harness initialOpen={false} />, { wrapper });

    // Start a drag on the page while Assistant is closed -> .up-drop shows
    fireDrag(document.body, "dragenter");
    expect(overlay()?.hidden).toBe(false);
    expect(document.documentElement).toHaveClass("oa-file-drag");

    // Open Assistant panel and drag/drop onto it -> capture guard clears .up-drop
    fireEvent.click(screen.getByTestId("toggle-assistant"));
    const panel = await screen.findByRole("dialog");
    fireDrag(panel, "dragenter");
    expect(overlay()?.hidden).toBe(true);
    expect(document.documentElement).not.toHaveClass("oa-file-drag");
    expect(panel.querySelector("[data-drop-target]")).toBeTruthy();

    fireDrag(panel, "drop", {
      types: ["Files"],
      items: [],
      files: [pngFile("handoff.png")],
    });
    await waitFor(() => {
      expect(
        panel.querySelectorAll('[data-attached-picture="done"]'),
      ).toHaveLength(1);
    });
    expect(
      screen.queryByRole("dialog", { name: "Create artifact" }),
    ).toBeNull();
  });

  it("when targeting a bus peer inside the open Assistant panel, neither drop overlay nor UploadDialog triggers", async () => {
    installEndpoints({
      ...emptyThread(),
      empty: false,
      entries: [
        {
          id: "agentReply1",
          seq: 1,
          role: "agent",
          agent: "Design",
          body: "Ready for review.",
          createdAt: new Date().toISOString(),
        },
      ],
    });
    lastClient.setQueryData(qk.me, makeMe(true));
    render(<Harness initialOpen />, { wrapper });

    const panel = await screen.findByRole("dialog");
    fireEvent.click(
      await within(panel).findByRole("button", { name: "Reply to Design" }),
    );

    expect(fireDrag(panel, "dragenter").defaultPrevented).toBe(true);
    expect(fireDrag(panel, "dragover").defaultPrevented).toBe(true);
    expect(panel.querySelector("[data-drop-target]")).toBeNull();
    expect(overlay()?.hidden).toBe(true);

    expect(
      fireDrag(panel, "drop", {
        types: ["Files"],
        items: [],
        files: [pngFile("peer.png")],
      }).defaultPrevented,
    ).toBe(true);

    expect(overlay()?.hidden).toBe(true);
    expect(
      screen.queryByRole("dialog", { name: "Create artifact" }),
    ).toBeNull();
    expect(panel.querySelectorAll("[data-attached-picture]")).toHaveLength(0);
  });

  it.each([false, true])(
    "when the Assistant panel is closed, page-level DropZone still shows .up-drop and opens UploadDialog (hosted=%s)",
    async (hosted) => {
      installEndpoints();
      lastClient.setQueryData(qk.me, makeMe(hosted));
      render(<Harness initialOpen />, { wrapper });

      // Close the Assistant panel first
      const panel = await screen.findByRole("dialog");
      fireEvent.click(within(panel).getByRole("button", { name: "Close" }));
      await waitFor(() => {
        expect(
          document.querySelector("[data-library-assistant-drop]"),
        ).toBeNull();
      });

      // Dragging onto the page now activates DropZone normally
      expect(fireDrag(document.body, "dragenter").defaultPrevented).toBe(true);
      expect(overlay()?.hidden).toBe(false);
      expect(document.documentElement).toHaveClass("oa-file-drag");

      expect(
        fireDrag(document.body, "drop", {
          types: ["Files"],
          items: [],
          files: [new File(["# notes"], "notes.md", { type: "text/markdown" })],
        }).defaultPrevented,
      ).toBe(true);

      expect(overlay()?.hidden).toBe(true);
      expect(
        await screen.findByRole("dialog", { name: "Create artifact" }),
      ).toBeInTheDocument();
    },
  );
});
