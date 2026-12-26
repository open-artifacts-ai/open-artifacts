// #6022: attach images in Library @Assistant composer (picker, paste, drop,
// preview strip, remove, error states, image-only send, reload rendering, lightbox).
import {
  HOSTED_AI_FLAG,
  LIBRARY_THREAD_FLAG,
  type LibraryThread,
  R,
} from "@oa/shared";
import { fixtures } from "@oa/shared/mocks/fixtures";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { qk } from "../src/api/queries";
import type { LibraryDestination } from "../src/library/assistant/LibraryAssistant";
import { LibraryAssistant } from "../src/library/assistant/LibraryAssistantSwitch";
import { LIBRARY_PICTURE_WORDS } from "../src/viewer/comments/pictures/words";
import { installHarness, lastClient, server, wrapper } from "./harness";

const shrunk = vi.hoisted(() => ({ size: 1024 }));
vi.mock("../src/viewer/comments/pictures/shrink", async (orig) => {
  const real =
    await orig<typeof import("../src/viewer/comments/pictures/shrink")>();
  return {
    ...real,
    shrink: async (f: File) => ({
      blob: new Blob([new Uint8Array(shrunk.size)], { type: f.type }),
      w: 800,
      h: 600,
      type: f.type,
    }),
    sha256: async () => "a".repeat(64),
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
    ) => {
      const res = await fetch(url, {
        method: "PUT",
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

const nowIso = () => new Date().toISOString();
const pngFile = (name = "shot.png", type = "image/png") =>
  new File([new Uint8Array(32)], name, { type });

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

function renderPanel(hosted = false) {
  lastClient.setQueryData(qk.me, makeMe(hosted));
  return render(
    <LibraryAssistant
      destination={libraryDest}
      docs
      slides
      open
      onOpenChange={vi.fn()}
      hidden={false}
      onCreated={vi.fn()}
    />,
    { wrapper },
  );
}

describe("Library @Assistant composer image attachments (#6022)", () => {
  let picCounter = 0;
  let putFailures = 0;

  beforeEach(() => {
    picCounter = 0;
    putFailures = 0;
    shrunk.size = 1024;
    URL.createObjectURL = vi.fn(() => `blob:preview-${picCounter}`);
    URL.revokeObjectURL = vi.fn();
  });

  const mockPictureEndpoints = () => [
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
    http.put(`*${R.assistantThreadPictures}/:pictureId`, ({ params }) => {
      if (putFailures > 0) {
        putFailures -= 1;
        return new HttpResponse(null, { status: 500 });
      }
      return HttpResponse.json({
        id: String(params.pictureId),
        type: "image/png",
        w: 800,
        h: 600,
        bytes: shrunk.size,
      });
    }),
  ];

  it.each([false, true])(
    "picks up to 4 images, removes one, enforces 4/4 max limit, and sends image-only (hosted=%s)",
    async (hosted) => {
      let sentPayload: Record<string, unknown> | null = null;
      let threadData: LibraryThread = emptyThread();
      server.use(
        ...mockPictureEndpoints(),
        http.get(`*${R.assistantThread}`, () => HttpResponse.json(threadData)),
        http.post(`*${R.assistantThreadMessages}`, async ({ request }) => {
          sentPayload = (await request.json()) as Record<string, unknown>;
          const pics = (sentPayload.pictures as { pictureId: string }[]) ?? [];
          threadData = {
            ...emptyThread(),
            status: "answered",
            empty: false,
            entries: [
              {
                id: "entryImgOnly1",
                seq: 1,
                role: "user",
                body: String(sentPayload.prompt ?? ""),
                status: "answered",
                createdAt: nowIso(),
                pictures: pics.map((p) => ({
                  id: p.pictureId,
                  type: "image/png" as const,
                  w: 800,
                  h: 600,
                  bytes: 1024,
                })),
              },
              {
                id: "entryReply1",
                seq: 2,
                role: "assistant",
                replyTo: 1,
                body: "Reviewed your screenshot.",
                createdAt: nowIso(),
              },
            ],
          };
          return HttpResponse.json(
            { id: "entryImgOnly1", status: "delivered" },
            { status: 202 },
          );
        }),
      );

      renderPanel(hosted);
      const panel = await screen.findByRole("dialog");
      const sendBtn = within(panel).getByRole("button", { name: /^Send/ });
      expect(sendBtn).toBeDisabled();

      const input = panel.querySelector(
        "input[data-attach-input]",
      ) as HTMLInputElement;
      expect(input).toBeTruthy();

      // Attach 4 images at once -> 4/4 max limit note & AttachButton disabled
      fireEvent.change(input, {
        target: {
          files: [
            pngFile("one.png"),
            pngFile("two.png"),
            pngFile("three.png"),
            pngFile("four.png"),
          ],
        },
      });
      await waitFor(() => {
        expect(
          panel.querySelectorAll('[data-attached-picture="done"]'),
        ).toHaveLength(4);
      });
      expect(panel.querySelector("[data-library-pic-count]")?.textContent).toBe(
        "4/4",
      );
      expect(
        panel.querySelector("[data-attach-picture]") as HTMLButtonElement,
      ).toBeDisabled();
      expect(
        within(panel).getByText(LIBRARY_PICTURE_WORDS.atMax),
      ).toBeInTheDocument();
      expect(sendBtn).not.toBeDisabled();

      // Remove 3 images -> 1/4 left, AttachButton re-enabled, max note cleared
      for (const name of ["four.png", "three.png", "two.png"]) {
        fireEvent.click(
          within(panel).getByRole("button", { name: `Remove picture ${name}` }),
        );
      }
      expect(
        panel.querySelectorAll('[data-attached-picture="done"]'),
      ).toHaveLength(1);
      expect(panel.querySelector("[data-library-pic-count]")?.textContent).toBe(
        "1/4",
      );
      expect(
        panel.querySelector("[data-attach-picture]") as HTMLButtonElement,
      ).not.toBeDisabled();

      // Send image-only (empty textarea)
      fireEvent.click(sendBtn);
      await waitFor(() => {
        expect(sentPayload).toEqual({
          prompt: "",
          pictures: [{ pictureId: "libpic0000000001" }],
        });
      });

      // Thread renders image-only bubble with thumbnail and assistant reply
      await waitFor(() => {
        expect(
          panel.querySelectorAll("[data-library-pictures] button"),
        ).toHaveLength(1);
      });
      expect(panel.querySelector(".oa-lib-bubble-image-only")).toBeTruthy();
      expect(
        within(panel).getByText("Reviewed your screenshot."),
      ).toBeInTheDocument();

      // Clicking the sent thumbnail opens the Lightbox modal
      fireEvent.click(
        panel.querySelector("[data-library-pictures] button") as HTMLElement,
      );
      const lb = await screen.findByRole("dialog", { name: /You/ });
      expect(
        within(lb).getByRole("link", { name: "Open original" }),
      ).toHaveAttribute("href", R.assistantThreadPicture("libpic0000000001"));
    },
  );

  it("handles clipboard paste (mixed valid + unsupported) and drag-and-drop with overlay", async () => {
    server.use(
      ...mockPictureEndpoints(),
      http.get(`*${R.assistantThread}`, () => HttpResponse.json(emptyThread())),
    );
    renderPanel(false);
    const panel = await screen.findByRole("dialog");
    const textarea = within(panel).getByLabelText("Message @Assistant");

    // Paste 1 valid PNG + 1 unsupported PDF -> attaches PNG and shows note for PDF
    fireEvent.paste(textarea, {
      clipboardData: {
        files: [
          pngFile("pasted.png"),
          new File([new Uint8Array(10)], "notes.pdf", {
            type: "application/pdf",
          }),
        ],
      },
    });
    await waitFor(() => {
      expect(
        panel.querySelectorAll('[data-attached-picture="done"]'),
      ).toHaveLength(1);
    });
    expect(
      within(panel).getByText(LIBRARY_PICTURE_WORDS.notPicture),
    ).toBeInTheDocument();

    // Drag-and-drop onto panel shows overlay then attaches dropped file
    fireEvent.dragEnter(panel, { dataTransfer: { types: ["Files"] } });
    expect(panel.querySelector("[data-drop-target]")).toBeTruthy();
    expect(
      within(panel).getByText(LIBRARY_PICTURE_WORDS.drop),
    ).toBeInTheDocument();

    fireEvent.drop(panel, {
      dataTransfer: {
        types: ["Files"],
        files: [pngFile("dropped.png")],
      },
    });
    expect(panel.querySelector("[data-drop-target]")).toBeNull();
    await waitFor(() => {
      expect(
        panel.querySelectorAll('[data-attached-picture="done"]'),
      ).toHaveLength(2);
    });
    expect(panel.querySelector("[data-library-pic-count]")?.textContent).toBe(
      "2/4",
    );
  });

  it("shows error feedback for >10 MB files and retries failed uploads cleanly", async () => {
    server.use(
      ...mockPictureEndpoints(),
      http.get(`*${R.assistantThread}`, () => HttpResponse.json(emptyThread())),
    );
    renderPanel(true);
    const panel = await screen.findByRole("dialog");
    const input = panel.querySelector(
      "input[data-attach-input]",
    ) as HTMLInputElement;

    // Oversized (> 10 MB) rejected with clear size note
    shrunk.size = 12 * 1024 * 1024;
    fireEvent.change(input, { target: { files: [pngFile("huge.png")] } });
    await waitFor(() => {
      expect(
        within(panel).getByText(LIBRARY_PICTURE_WORDS.tooBig("huge.png", 12)),
      ).toBeInTheDocument();
    });
    expect(panel.querySelectorAll("[data-attached-picture]")).toHaveLength(0);

    // Failed upload shows failed tile, disables Send, and recovers on Try again
    shrunk.size = 1024;
    putFailures = 1;
    fireEvent.change(input, { target: { files: [pngFile("flaky.png")] } });
    await waitFor(() => {
      expect(
        panel.querySelectorAll('[data-attached-picture="failed"]'),
      ).toHaveLength(1);
    });
    const sendBtn = within(panel).getByRole("button", { name: /^Send/ });
    expect(sendBtn).toBeDisabled();

    fireEvent.click(within(panel).getByRole("button", { name: "Try again" }));
    await waitFor(() => {
      expect(
        panel.querySelectorAll('[data-attached-picture="done"]'),
      ).toHaveLength(1);
    });
    expect(sendBtn).not.toBeDisabled();
  });

  it("renders persisted text+image thread messages on initial load (reload)", async () => {
    server.use(
      http.get(`*${R.assistantThread}`, () =>
        HttpResponse.json({
          ...emptyThread(),
          status: "answered",
          empty: false,
          entries: [
            {
              id: "entrySaved1",
              seq: 1,
              role: "user",
              body: "Does this chart match our launch doc?",
              status: "answered",
              createdAt: nowIso(),
              pictures: [
                {
                  id: "persistedPic0001",
                  type: "image/png",
                  w: 640,
                  h: 480,
                  bytes: 4096,
                  alt: "Weekly activation chart",
                },
              ],
            },
            {
              id: "entrySaved2",
              seq: 2,
              role: "assistant",
              replyTo: 1,
              body: "Yes, week 3 peaks highest.",
              createdAt: nowIso(),
            },
          ],
        } satisfies LibraryThread),
      ),
    );

    renderPanel(true);
    const panel = await screen.findByRole("dialog");
    expect(
      await within(panel).findByText("Does this chart match our launch doc?"),
    ).toBeInTheDocument();
    const thumbImg = panel.querySelector(
      "[data-library-pictures] img",
    ) as HTMLImageElement;
    expect(thumbImg).toBeTruthy();
    expect(thumbImg.getAttribute("src")).toBe(
      R.assistantThreadPicture("persistedPic0001"),
    );
    expect(panel.querySelector(".oa-lib-bubble-with-pics")).toBeTruthy();
  });
});
