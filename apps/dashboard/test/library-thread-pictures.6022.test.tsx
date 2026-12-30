// #6022: attach images in Library @Assistant composer (picker, paste, drop,
// preview strip, remove, error states, image-only send, retry, reload rendering, lightbox).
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

const shrunk = vi.hoisted(() => ({
  size: 1024,
  gate: null as null | (() => Promise<void>),
}));
vi.mock("../src/viewer/comments/pictures/shrink", async (orig) => {
  const real =
    await orig<typeof import("../src/viewer/comments/pictures/shrink")>();
  return {
    ...real,
    shrink: async (f: File) => {
      if (shrunk.gate) await shrunk.gate();
      return {
        blob: new Blob([new Uint8Array(shrunk.size)], { type: f.type }),
        w: 800,
        h: 600,
        type: f.type,
      };
    },
    sha256: async () => "a".repeat(64),
  };
});

const putCalls = vi.hoisted(
  () => [] as { url: string; headers?: Record<string, string> }[],
);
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
      putCalls.push({ url, headers });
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
  let urlCounter = 0;
  let putFailures = 0;

  beforeEach(() => {
    picCounter = 0;
    urlCounter = 0;
    putFailures = 0;
    putCalls.length = 0;
    shrunk.size = 1024;
    shrunk.gate = null;
    sessionStorage.clear();
    URL.createObjectURL = vi.fn(() => `blob:preview-${++urlCounter}`);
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
    "picks up to 5 images, sends CSRF on PUT, removes one, enforces 5/5 max limit, and sends image-only (hosted=%s)",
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

      fireEvent.change(input, {
        target: {
          files: [
            pngFile("one.png"),
            pngFile("two.png"),
            pngFile("three.png"),
            pngFile("four.png"),
            pngFile("five.png"),
          ],
        },
      });
      await waitFor(() => {
        expect(
          panel.querySelectorAll('[data-attached-picture="done"]'),
        ).toHaveLength(5);
      });
      // Every Library PUT sent X-OA-Request CSRF header
      expect(putCalls.length).toBe(5);
      expect(putCalls.every((c) => c.headers?.["X-OA-Request"] === "1")).toBe(
        true,
      );
      expect(panel.querySelector("[data-library-pic-count]")?.textContent).toBe(
        "5/5",
      );
      expect(
        panel.querySelector("[data-attach-picture]") as HTMLButtonElement,
      ).toBeDisabled();
      expect(
        within(panel).getByText(LIBRARY_PICTURE_WORDS.atMax),
      ).toBeInTheDocument();
      expect(sendBtn).not.toBeDisabled();

      for (const name of ["five.png", "four.png", "three.png", "two.png"]) {
        fireEvent.click(
          within(panel).getByRole("button", { name: `Remove picture ${name}` }),
        );
      }
      expect(
        panel.querySelectorAll('[data-attached-picture="done"]'),
      ).toHaveLength(1);
      expect(panel.querySelector("[data-library-pic-count]")?.textContent).toBe(
        "1/5",
      );
      expect(
        panel.querySelector("[data-attach-picture]") as HTMLButtonElement,
      ).not.toBeDisabled();

      fireEvent.click(sendBtn);
      await waitFor(() => {
        expect(sentPayload).toEqual({
          prompt: "",
          pictures: [{ pictureId: "libpic0000000001" }],
        });
      });

      await waitFor(() => {
        expect(
          panel.querySelectorAll("[data-library-pictures] button"),
        ).toHaveLength(1);
      });
      // Synced optimistic object URL was revoked cleanly
      expect(URL.revokeObjectURL).toHaveBeenCalled();
      expect(panel.querySelector(".oa-lib-bubble-image-only")).toBeTruthy();
      expect(
        within(panel).getByText("Reviewed your screenshot."),
      ).toBeInTheDocument();

      fireEvent.click(
        panel.querySelector("[data-library-pictures] button") as HTMLElement,
      );
      const lb = await screen.findByRole("dialog", { name: /You/ });
      expect(
        within(lb).getByRole("link", { name: "Open original" }),
      ).toHaveAttribute("href", R.assistantThreadPicture("libpic0000000001"));
    },
  );

  it("handles clipboard paste (mixed valid + unsupported) and suppresses drag overlay when bus agent is targeted", async () => {
    server.use(
      ...mockPictureEndpoints(),
      http.get(`*${R.assistantThread}`, () =>
        HttpResponse.json({
          ...emptyThread(),
          empty: false,
          entries: [
            {
              id: "agentReply1",
              seq: 1,
              role: "agent",
              agent: "Design",
              body: "Mock is ready.",
              createdAt: nowIso(),
            },
          ],
        } satisfies LibraryThread),
      ),
    );
    renderPanel(false);
    const panel = await screen.findByRole("dialog");
    const textarea = within(panel).getByLabelText("Message @Assistant");

    // Paste 1 valid PNG + 1 unsupported PDF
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

    // Drag-and-drop works normally when targeting @Assistant
    fireEvent.dragEnter(panel, { dataTransfer: { types: ["Files"] } });
    expect(panel.querySelector("[data-drop-target]")).toBeTruthy();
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

    // Switch target to bus agent "Design" -> drop overlay MUST NOT appear
    fireEvent.click(
      await within(panel).findByRole("button", { name: "Reply to Design" }),
    );
    fireEvent.dragEnter(panel, { dataTransfer: { types: ["Files"] } });
    expect(panel.querySelector("[data-drop-target]")).toBeNull();
  });

  it("cancels upload and revokes preview if removed during async preprocessing", async () => {
    let releaseShrink!: () => void;
    shrunk.gate = () =>
      new Promise<void>((r) => {
        releaseShrink = r;
      });
    let reserveCalls = 0;
    server.use(
      http.post(`*${R.assistantThreadPictures}`, () => {
        reserveCalls += 1;
        return HttpResponse.json(
          {
            pictureId: "libpicNeverSent1",
            url: "http://localhost/never",
            expiresAt: "2100-01-01T00:00:00.000Z",
          },
          { status: 201 },
        );
      }),
      http.get(`*${R.assistantThread}`, () => HttpResponse.json(emptyThread())),
    );

    renderPanel(false);
    const panel = await screen.findByRole("dialog");
    const input = panel.querySelector(
      "input[data-attach-input]",
    ) as HTMLInputElement;

    fireEvent.change(input, { target: { files: [pngFile("midflight.png")] } });
    await waitFor(() => {
      expect(
        panel.querySelectorAll('[data-attached-picture="uploading"]'),
      ).toHaveLength(1);
    });

    // Remove before shrink finishes
    fireEvent.click(
      within(panel).getByRole("button", {
        name: "Remove picture midflight.png",
      }),
    );
    expect(panel.querySelectorAll("[data-attached-picture]")).toHaveLength(0);
    expect(URL.revokeObjectURL).toHaveBeenCalled();

    // Now finish shrink -> must NOT call reserve or PUT
    releaseShrink();
    await Promise.resolve();
    await Promise.resolve();
    expect(reserveCalls).toBe(0);
    expect(putCalls).toHaveLength(0);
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

    shrunk.size = 12 * 1024 * 1024;
    fireEvent.change(input, { target: { files: [pngFile("huge.png")] } });
    await waitFor(() => {
      expect(
        within(panel).getByText(LIBRARY_PICTURE_WORDS.tooBig("huge.png", 12)),
      ).toBeInTheDocument();
    });
    expect(panel.querySelectorAll("[data-attached-picture]")).toHaveLength(0);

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

  it("retries failed image-only and text+image messages preserving attached pictures via retryEntryId (Blocker #6)", async () => {
    const scenarios = [
      {
        entry: {
          id: "failedImgOnly001",
          seq: 1,
          role: "user" as const,
          body: "",
          status: "failed" as const,
          error: "Assistant couldn’t finish. Your message is kept.",
          createdAt: nowIso(),
          pictures: [
            {
              id: "persistedPic0001",
              type: "image/png" as const,
              w: 640,
              h: 480,
              bytes: 4096,
            },
          ],
        },
        replyBody: "Analyzed image-only on retry.",
      },
      {
        entry: {
          id: "failedTextImg002",
          seq: 1,
          role: "user" as const,
          body: "Check this chart",
          status: "failed" as const,
          error: "Assistant couldn’t finish. Your message is kept.",
          createdAt: nowIso(),
          pictures: [
            {
              id: "persistedPic0002",
              type: "image/jpeg" as const,
              w: 800,
              h: 600,
              bytes: 8192,
            },
          ],
        },
        replyBody: "Analyzed text+image on retry.",
      },
    ];

    for (const { entry, replyBody } of scenarios) {
      sessionStorage.clear();
      lastClient.clear();
      const sentPayloads: Record<string, unknown>[] = [];
      let currentThread: LibraryThread = {
        ...emptyThread(),
        status: "failed",
        empty: false,
        entries: [entry],
      };

      server.use(
        http.get(`*${R.assistantThread}`, () =>
          HttpResponse.json(currentThread),
        ),
        http.post(`*${R.assistantThreadMessages}`, async ({ request }) => {
          const body = (await request.json()) as Record<string, unknown>;
          sentPayloads.push(body);
          currentThread = {
            ...currentThread,
            status: "answered",
            entries: [
              entry,
              {
                id: `retried_${entry.id}`,
                seq: 2,
                role: "user",
                body: String(body.prompt ?? ""),
                status: "answered",
                createdAt: nowIso(),
                pictures: entry.pictures,
              },
              {
                id: `reply_${entry.id}`,
                seq: 3,
                role: "assistant",
                replyTo: 2,
                body: replyBody,
                createdAt: nowIso(),
              },
            ],
          };
          return HttpResponse.json(
            { id: `retried_${entry.id}`, status: "delivered" },
            { status: 202 },
          );
        }),
      );

      const view = renderPanel(true);
      const panel = await screen.findByRole("dialog");
      const retryBtn = await within(panel).findByRole("button", {
        name: "Retry",
      });
      fireEvent.click(retryBtn);

      await waitFor(() => {
        expect(sentPayloads).toEqual([
          { prompt: entry.body, retryEntryId: entry.id },
        ]);
      });
      expect(await within(panel).findByText(replyBody)).toBeInTheDocument();
      expect(
        panel.querySelectorAll("[data-library-pictures] img"),
      ).toHaveLength(2);
      view.unmount();
    }
  });

  it("revokes blob preview URLs on Stop reconciliation and on panel reset/denial", async () => {
    let currentThread: LibraryThread = emptyThread();
    let releasePost!: () => void;
    let denyGets = false;

    server.use(
      ...mockPictureEndpoints(),
      http.get(`*${R.assistantThread}`, () => {
        if (denyGets) {
          return HttpResponse.json(
            { error: { code: "forbidden", message: "Denied" } },
            { status: 403 },
          );
        }
        return HttpResponse.json(currentThread);
      }),
      http.post(`*${R.assistantThreadMessages}`, async ({ request }) => {
        const body = (await request.json()) as {
          prompt: string;
          pictures?: { pictureId: string }[];
        };
        await new Promise<void>((r) => {
          releasePost = r;
        });
        const picId = body.pictures?.[0]?.pictureId ?? "libpic1";
        currentThread = {
          ...emptyThread(),
          status: "stopped",
          empty: false,
          entries: [
            {
              id: "matchedAfterStop1",
              seq: 1,
              role: "user",
              body: body.prompt,
              status: "stopped",
              createdAt: nowIso(),
              pictures: [
                {
                  id: picId,
                  type: "image/png",
                  w: 640,
                  h: 480,
                  bytes: 1024,
                },
              ],
            },
          ],
        };
        return HttpResponse.json(
          { id: "matchedAfterStop1", status: "stopped" },
          { status: 202 },
        );
      }),
      http.post(`*${R.assistantThreadStop}`, () => {
        currentThread = {
          ...emptyThread(),
          status: "stopped",
          empty: false,
          entries: [
            {
              id: "matchedAfterStop1",
              seq: 1,
              role: "user",
              body: "Stop mid-flight",
              status: "stopped",
              createdAt: nowIso(),
              pictures: [
                {
                  id: "libpic0000000001",
                  type: "image/png",
                  w: 640,
                  h: 480,
                  bytes: 1024,
                },
              ],
            },
          ],
        };
        return HttpResponse.json({ stopped: true });
      }),
    );

    renderPanel(false);
    const panel = await screen.findByRole("dialog");
    const input = panel.querySelector(
      "input[data-attach-input]",
    ) as HTMLInputElement;

    // 1. Stop reconciliation revokes outgoing blob preview URL when matched server entry arrives
    fireEvent.change(input, { target: { files: [pngFile("stop-check.png")] } });
    await waitFor(() => {
      expect(
        panel.querySelectorAll('[data-attached-picture="done"]'),
      ).toHaveLength(1);
    });
    const firstBlobUrl = (URL.createObjectURL as ReturnType<typeof vi.fn>).mock
      .results[0]?.value as string;
    expect(firstBlobUrl).toMatch(/^blob:preview-/);

    const textarea = within(panel).getByRole("textbox");
    fireEvent.change(textarea, { target: { value: "Stop mid-flight" } });
    fireEvent.click(within(panel).getByRole("button", { name: /^Send/ }));

    const stopBtn = await within(panel).findByRole("button", { name: "Stop" });
    fireEvent.click(stopBtn);

    await waitFor(() => {
      expect(URL.revokeObjectURL).toHaveBeenCalledWith(firstBlobUrl);
    });
    releasePost?.();

    // 2. Panel reset / 403 denial revokes attached composer blob preview URL
    fireEvent.change(input, {
      target: { files: [pngFile("reset-check.png")] },
    });
    await waitFor(() => {
      expect(
        panel.querySelectorAll('[data-attached-picture="done"]'),
      ).toHaveLength(1);
    });
    const secondBlobUrl = (
      URL.createObjectURL as ReturnType<typeof vi.fn>
    ).mock.results.at(-1)?.value as string;
    expect(secondBlobUrl).toMatch(/^blob:preview-/);
    expect(secondBlobUrl).not.toBe(firstBlobUrl);

    denyGets = true;
    // Trigger a send that returns 403 -> refusedHere -> resetPanelState()
    server.use(
      http.post(`*${R.assistantThreadMessages}`, () =>
        HttpResponse.json(
          { error: { code: "forbidden", message: "Denied" } },
          { status: 403 },
        ),
      ),
    );
    fireEvent.click(within(panel).getByRole("button", { name: /^Send/ }));

    await waitFor(() => {
      expect(URL.revokeObjectURL).toHaveBeenCalledWith(secondBlobUrl);
    });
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
