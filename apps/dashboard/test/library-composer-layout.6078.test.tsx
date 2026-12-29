// #6078: Library @Assistant composer layout v2 (DoR SBbPPp5zbvPJM4JY v2):
// folder chip on top, auto-growing textarea (168px desktop / 132px keyboard)
// with top/bottom scroll fade cues and LibraryMentionMirror sync, attachments
// underneath (5-image cap in Library, 4-image cap preserved in artifact comments),
// and inline `@Name ` insertion on "Reply to <Agent>".
import {
  type BusAgent,
  type BusRole,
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
  renderHook,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PICTURE_ROUTES } from "../src/api/commentPictures";
import { qk } from "../src/api/queries";
import type { LibraryDestination } from "../src/library/assistant/LibraryAssistant";
import { LibraryAssistant } from "../src/library/assistant/LibraryAssistantSwitch";
import {
  formatInlineMention,
  insertInlineMention,
} from "../src/library/assistant/libraryRecipients";
import { usePictureDrawer } from "../src/viewer/comments/pictures/drawer";
import {
  LIBRARY_PICTURE_WORDS,
  PICTURE_WORDS,
} from "../src/viewer/comments/pictures/words";
import { installHarness, lastClient, server, wrapper } from "./harness";

vi.mock("../src/viewer/comments/pictures/shrink", async (orig) => {
  const real =
    await orig<typeof import("../src/viewer/comments/pictures/shrink")>();
  return {
    ...real,
    shrink: async (f: File) => ({
      blob: new Blob([new Uint8Array(512)], { type: f.type }),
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
      if (!res.ok) throw new real.PictureUploadError(res.status);
      onProgress(1);
    },
  };
});

installHarness();

const nowIso = () => new Date().toISOString();
const pngFile = (name = "shot.png") =>
  new File([new Uint8Array(32)], name, { type: "image/png" });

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

const folderDest: LibraryDestination = {
  label: "Bug Screenshots",
  folderId: "fldBugShots00001",
  readOnly: false,
};

const makeMe = (hosted: boolean, threadFlag = true) => ({
  ...fixtures.me,
  busOn: true,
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
    [LIBRARY_THREAD_FLAG]: threadFlag,
  },
});

const realVisualViewport = window.visualViewport;
function mockVisualViewport(initialHeight: number) {
  const vv = Object.assign(new EventTarget(), {
    height: initialHeight,
    offsetTop: 0,
    scale: 1,
  });
  Object.defineProperty(window, "visualViewport", {
    configurable: true,
    value: vv,
  });
  return (nextHeight: number) =>
    act(() => {
      Object.assign(vv, { height: nextHeight });
      vv.dispatchEvent(new Event("resize"));
    });
}

function setTextareaMetrics(
  ta: HTMLTextAreaElement,
  metrics: { scrollHeight: number; clientHeight?: number; scrollTop?: number },
) {
  Object.defineProperty(ta, "scrollHeight", {
    configurable: true,
    value: metrics.scrollHeight,
  });
  if (metrics.clientHeight !== undefined) {
    Object.defineProperty(ta, "clientHeight", {
      configurable: true,
      value: metrics.clientHeight,
    });
  }
  if (metrics.scrollTop !== undefined) {
    ta.scrollTop = metrics.scrollTop;
  }
}

describe("insertInlineMention & formatInlineMention (#6078)", () => {
  it("inserts @Name cleanly, quotes multi-word names, and avoids duplicates", () => {
    expect(formatInlineMention("Product")).toBe("@Product");
    expect(formatInlineMention("OA Design")).toBe('@"OA Design"');

    expect(insertInlineMention("", "Product")).toEqual({
      next: "@Product ",
      caret: 9,
      inserted: true,
    });
    expect(insertInlineMention("   check alignment", "Product")).toEqual({
      next: "@Product check alignment",
      caret: 9,
      inserted: true,
    });
    expect(insertInlineMention("@Product check alignment", "Product")).toEqual({
      next: "@Product check alignment",
      caret: 9,
      inserted: false,
    });
    expect(insertInlineMention("Hey @Product, check this", "Product")).toEqual({
      next: "Hey @Product, check this",
      caret: 12,
      inserted: false,
    });
    expect(insertInlineMention("", "OA Design")).toEqual({
      next: '@"OA Design" ',
      caret: 13,
      inserted: true,
    });
    expect(insertInlineMention('@"OA Design" hi', "OA Design")).toEqual({
      next: '@"OA Design" hi',
      caret: 13,
      inserted: false,
    });
  });
});

describe("Library @Assistant composer layout v2 (#6078)", () => {
  let picSeq = 0;

  beforeEach(() => {
    picSeq = 0;
    sessionStorage.clear();
    URL.createObjectURL = vi.fn(() => `blob:preview-${++picSeq}`);
    URL.revokeObjectURL = vi.fn();
  });

  afterEach(() => {
    Object.defineProperty(window, "visualViewport", {
      configurable: true,
      value: realVisualViewport,
    });
  });

  const mockLibraryPictures = () => [
    http.post(`*${R.assistantThreadPictures}`, async ({ request }) => {
      await request.json();
      const pictureId = `libpic${String(++picSeq).padStart(10, "0")}`;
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
        bytes: 512,
      }),
    ),
  ];

  it.each([false, true])(
    "keeps folder chip on top, places AttachedThumbs + PictureNotes below textarea, and enforces 5-image cap in Library (hosted=%s)",
    async (hosted) => {
      server.use(
        ...mockLibraryPictures(),
        http.get(`*${R.assistantThread}`, () =>
          HttpResponse.json(emptyThread()),
        ),
        http.get("*/api/v1/bus/roles", () =>
          HttpResponse.json({ roles: [], proposals: [], live: true }),
        ),
        http.get("*/api/v1/bus/agents", () =>
          HttpResponse.json({ agents: [], live: true, droppedNotices: 0 }),
        ),
      );
      lastClient.setQueryData(qk.me, makeMe(hosted));
      render(
        <LibraryAssistant
          destination={folderDest}
          docs
          slides
          open
          onOpenChange={vi.fn()}
          hidden={false}
          onCreated={vi.fn()}
        />,
        { wrapper },
      );

      const panel = await screen.findByRole("dialog");
      const form = panel.querySelector("form.oa-lib-compose") as HTMLElement;
      const chips = form.querySelector(".oa-lib-chips") as HTMLElement;
      const fieldWrap = form.querySelector(".oa-lib-field-wrap") as HTMLElement;
      const footer = form.querySelector("footer") as HTMLElement;
      expect(chips).toBeTruthy();
      expect(within(chips).getByText("Bug Screenshots folder")).toBeTruthy();

      // Folder chip sits BEFORE textarea wrapper.
      expect(
        chips.compareDocumentPosition(fieldWrap) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();

      // Attach 6 files at once -> caps at 5, shows tooMany note, disables attach button at 5/5.
      const input = form.querySelector(
        "input[data-attach-input]",
      ) as HTMLInputElement;
      fireEvent.change(input, {
        target: {
          files: [
            pngFile("1.png"),
            pngFile("2.png"),
            pngFile("3.png"),
            pngFile("4.png"),
            pngFile("5.png"),
            pngFile("6.png"),
          ],
        },
      });
      await waitFor(() => {
        expect(
          form.querySelectorAll('[data-attached-picture="done"]'),
        ).toHaveLength(5);
      });
      expect(
        within(form).getByText(LIBRARY_PICTURE_WORDS.tooMany),
      ).toBeInTheDocument();
      expect(form.querySelector("[data-library-pic-count]")?.textContent).toBe(
        "5/5",
      );
      const attachBtn = form.querySelector(
        "[data-attach-picture]",
      ) as HTMLButtonElement;
      expect(attachBtn).toBeDisabled();
      expect(attachBtn).toHaveAttribute(
        "title",
        LIBRARY_PICTURE_WORDS.atMaxTitle,
      );

      // Picture strip and notes sit AFTER fieldWrap and BEFORE footer!
      const picStrip = form.querySelector(".oa-lib-pic-strip") as HTMLElement;
      const picNotes = form.querySelector(".oa-lib-pic-notes") as HTMLElement;
      expect(picStrip).toBeTruthy();
      expect(picNotes).toBeTruthy();
      expect(
        fieldWrap.compareDocumentPosition(picStrip) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(
        picStrip.compareDocumentPosition(picNotes) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(
        picNotes.compareDocumentPosition(footer) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();

      // Removing 1 picture drops to 4/5 and re-enables attach button.
      fireEvent.click(
        within(form).getByRole("button", { name: "Remove picture 5.png" }),
      );
      expect(form.querySelector("[data-library-pic-count]")?.textContent).toBe(
        "4/5",
      );
      expect(attachBtn).not.toBeDisabled();
    },
  );

  it("keeps artifact comments strictly capped at 4 pictures", async () => {
    const artifactId = fixtures.artifacts[0]?.id ?? "art0000000000001";
    let commentPicSeq = 0;
    server.use(
      http.post(`*${PICTURE_ROUTES.upload(artifactId)}`, () =>
        HttpResponse.json(
          {
            pictureId: `cpic-${++commentPicSeq}`,
            url: "http://localhost/__comment-upload/x",
            expiresAt: "2030-01-01T00:00:00.000Z",
          },
          { status: 201 },
        ),
      ),
      http.put("http://localhost/__comment-upload/x", () =>
        HttpResponse.json({
          id: "cpic",
          type: "image/png",
          w: 800,
          h: 600,
          bytes: 512,
        }),
      ),
    );

    const { result } = renderHook(() => usePictureDrawer(artifactId));
    await act(() =>
      result.current.add([
        pngFile("c1.png"),
        pngFile("c2.png"),
        pngFile("c3.png"),
        pngFile("c4.png"),
        pngFile("c5.png"),
      ]),
    );
    await waitFor(() => expect(result.current.refs).toHaveLength(4));
    expect(result.current.notes).toEqual([PICTURE_WORDS.tooMany]);
  });

  it("auto-grows textarea up to 168px desktop / 132px keyboard, updates fade cues, syncs LibraryMentionMirror scrollTop, and resets on send", async () => {
    const resizeViewport = mockVisualViewport(window.innerHeight);
    const roles: BusRole[] = [
      {
        id: "role-product",
        namespace: "project",
        name: "Product",
        agentId: "agent-product",
        holderName: "Product",
        holderLinked: true,
        vacant: false,
        lastHolderName: null,
        freedAt: null,
        setAt: nowIso(),
      },
    ];
    const agents: BusAgent[] = [
      {
        id: "agent-product",
        namespace: "project",
        name: "Product",
        kind: "opencode",
        machineId: "mach-1",
        machineLabel: "MacBook",
        global: false,
        state: "live",
        running: true,
        since: null,
        startedAt: nowIso(),
        updatedAt: nowIso(),
      },
    ];
    server.use(
      http.get(`*${R.assistantThread}`, () => HttpResponse.json(emptyThread())),
      http.get("*/api/v1/bus/roles", () =>
        HttpResponse.json({ roles, proposals: [], live: true }),
      ),
      http.get("*/api/v1/bus/agents", () =>
        HttpResponse.json({ agents, live: true, droppedNotices: 0 }),
      ),
      http.post(`*${R.assistantThreadMessages}`, () =>
        HttpResponse.json(
          { id: "sent-grow-1", status: "sent" },
          { status: 202 },
        ),
      ),
    );

    lastClient.setQueryData(qk.me, makeMe(true));
    render(
      <LibraryAssistant
        destination={folderDest}
        docs
        slides
        open
        onOpenChange={vi.fn()}
        hidden={false}
        onCreated={vi.fn()}
      />,
      { wrapper },
    );

    const panel = await screen.findByRole("dialog");
    const wrap = panel.querySelector(".oa-lib-field-wrap") as HTMLElement;
    const ta = within(panel).getByLabelText(
      "Message @Assistant",
    ) as HTMLTextAreaElement;
    const mirrorInner = panel.querySelector(
      "[data-oa-mirror-inner]",
    ) as HTMLElement;

    // 1. Resting state: 44px height, no overflow fades.
    expect(ta.style.height).toBe("44px");
    expect(wrap.dataset.overflowing).toBe("0");
    expect(wrap.dataset.scrollTop).toBe("0");
    expect(wrap.dataset.scrollBottom).toBe("0");

    // 2. Multi-line draft within cap (112px) grows without fade cues.
    setTextareaMetrics(ta, { scrollHeight: 112, clientHeight: 112 });
    fireEvent.change(ta, {
      target: { value: "Hey @Product\nLine 2\nLine 3\nLine 4" },
    });
    expect(ta.style.height).toBe("112px");
    expect(wrap.dataset.overflowing).toBe("0");

    // 3. Long draft overflowing desktop cap (280px) caps at 168px with bottom fade.
    setTextareaMetrics(ta, {
      scrollHeight: 280,
      clientHeight: 168,
      scrollTop: 0,
    });
    fireEvent.change(ta, {
      target: { value: `Hey @Product\n${"long line\n".repeat(12)}` },
    });
    expect(ta.style.height).toBe("168px");
    expect(wrap.dataset.overflowing).toBe("1");
    expect(wrap.dataset.scrollTop).toBe("0");
    expect(wrap.dataset.scrollBottom).toBe("1");
    expect(within(panel).getByText("Scroll down for more")).toBeInTheDocument();

    // 4. Mid-scroll shows both top & bottom fades and syncs LibraryMentionMirror translateY.
    ta.scrollTop = 60;
    fireEvent.scroll(ta);
    expect(wrap.dataset.scrollTop).toBe("1");
    expect(wrap.dataset.scrollBottom).toBe("1");
    expect(
      within(panel).getByText("Scroll up or down for full message"),
    ).toBeInTheDocument();
    expect(mirrorInner.style.transform).toBe("translateY(-60px)");

    // 5. Scrolled to bottom shows only top fade.
    ta.scrollTop = 112;
    fireEvent.scroll(ta);
    expect(wrap.dataset.scrollTop).toBe("1");
    expect(wrap.dataset.scrollBottom).toBe("0");
    expect(
      within(panel).getByText("Scroll up for earlier lines"),
    ).toBeInTheDocument();
    expect(mirrorInner.style.transform).toBe("translateY(-112px)");

    // 6. Opening mobile keyboard drops cap to 132px.
    setTextareaMetrics(ta, { scrollHeight: 280, clientHeight: 132 });
    resizeViewport(window.innerHeight - 300);
    expect(panel.hasAttribute("data-keyboard")).toBe(true);
    expect(ta.style.height).toBe("132px");

    // 7. Sending resets height to 44px, scrollTop to 0, clears fades, and resets mirror translateY.
    setTextareaMetrics(ta, { scrollHeight: 24, clientHeight: 44 });
    fireEvent.click(within(panel).getByRole("button", { name: /^Send/ }));
    await waitFor(() => expect(ta.value).toBe(""));
    expect(ta.style.height).toBe("44px");
    expect(ta.scrollTop).toBe(0);
    expect(wrap.dataset.overflowing).toBe("0");
    expect(wrap.dataset.scrollTop).toBe("0");
    expect(wrap.dataset.scrollBottom).toBe("0");
    expect(mirrorInner.style.transform).toBe("translateY(0px)");
  });

  it("inserts @Name inline on Reply to <Agent>, avoids duplicate, and cancels peer targeting when @Name is deleted", async () => {
    const roles: BusRole[] = [
      {
        id: "role-product",
        namespace: "ns-prod",
        name: "Product",
        agentId: "prod-1",
        holderName: "Product",
        holderLinked: true,
        vacant: false,
        lastHolderName: null,
        freedAt: null,
        setAt: nowIso(),
      },
      {
        id: "role-oa-design",
        namespace: "ns-des",
        name: "OA Design",
        agentId: "des-1",
        holderName: "OA Design",
        holderLinked: true,
        vacant: false,
        lastHolderName: null,
        freedAt: null,
        setAt: nowIso(),
      },
    ];
    const agents: BusAgent[] = [
      {
        id: "prod-1",
        namespace: "ns-prod",
        name: "Product",
        kind: "opencode",
        machineId: "mach-1",
        machineLabel: "MacBook",
        global: false,
        state: "live",
        running: true,
        since: null,
        startedAt: nowIso(),
        updatedAt: nowIso(),
      },
      {
        id: "des-1",
        namespace: "ns-des",
        name: "OA Design",
        kind: "opencode",
        machineId: "mach-1",
        machineLabel: "MacBook",
        global: false,
        state: "live",
        running: true,
        since: null,
        startedAt: nowIso(),
        updatedAt: nowIso(),
      },
    ];
    const threadWithAgents: LibraryThread = {
      ...emptyThread(),
      empty: false,
      entries: [
        {
          id: "ag-prod",
          seq: 1,
          role: "agent",
          agent: "Product",
          agentNamespace: "ns-prod",
          body: "Ready for composer v2.",
          createdAt: nowIso(),
        },
        {
          id: "ag-des",
          seq: 2,
          role: "agent",
          agent: "OA Design",
          agentNamespace: "ns-des",
          body: "Mock updated.",
          createdAt: nowIso(),
        },
      ],
    };
    server.use(
      ...mockLibraryPictures(),
      http.get(`*${R.assistantThread}`, () =>
        HttpResponse.json(threadWithAgents),
      ),
      http.get("*/api/v1/bus/roles", () =>
        HttpResponse.json({ roles, proposals: [], live: true }),
      ),
      http.get("*/api/v1/bus/agents", () =>
        HttpResponse.json({ agents, live: true, droppedNotices: 0 }),
      ),
    );

    lastClient.setQueryData(qk.me, makeMe(false));
    render(
      <LibraryAssistant
        destination={folderDest}
        docs
        slides
        open
        onOpenChange={vi.fn()}
        hidden={false}
        onCreated={vi.fn()}
      />,
      { wrapper },
    );

    const panel = await screen.findByRole("dialog");
    const ta = (await within(panel).findByLabelText(
      "Message @Assistant",
    )) as HTMLTextAreaElement;
    await waitFor(() =>
      expect(lastClient.getQueryData(qk.busRoles)).toBeTruthy(),
    );

    // 1. Clicking Reply to Product inserts `@Product ` inline, places caret right after, highlights mirror pill, activates WhoIsNotified.
    const replyProduct = await within(panel).findByRole("button", {
      name: "Reply to Product",
    });
    expect(replyProduct).toHaveAttribute(
      "title",
      "Insert @Product directly into the composer",
    );
    fireEvent.click(replyProduct);
    expect(ta.value).toBe("@Product ");
    expect(ta.selectionStart).toBe(9);
    expect(ta.selectionEnd).toBe(9);
    expect(
      panel.querySelector("[data-oa-mirror] [data-oa-pill='']")?.textContent,
    ).toBe("@Product");
    const trigger = within(panel).getByRole("button", {
      name: "Who is notified",
    });
    expect(trigger.querySelector("[data-avatar='agent']")).toBeTruthy();

    // 2. Clicking Reply to Product again does NOT duplicate `@Product `.
    fireEvent.click(replyProduct);
    expect(ta.value).toBe("@Product ");

    // 3. Clicking Reply to OA Design prepends quoted `@"OA Design" ` cleanly without losing `@Product `.
    const replyDesign = within(panel).getByRole("button", {
      name: "Reply to OA Design",
    });
    fireEvent.click(replyDesign);
    expect(ta.value).toBe('@"OA Design" @Product ');

    // 4. Deleting the inline mentions immediately returns WhoIsNotified to resting @Assistant (no hidden agentTo mode!).
    fireEvent.change(ta, { target: { value: "Just ask assistant" } });
    expect(trigger.querySelector("[data-avatar='agent']")).toBeNull();
    expect(
      panel.querySelectorAll("[data-oa-mirror] [data-oa-pill]"),
    ).toHaveLength(0);
  });

  it("preserves unrelated WhoIsNotified exclusions when clicking Reply to another agent and only re-enables the clicked agent", async () => {
    const roles: BusRole[] = [
      {
        id: "role-product",
        namespace: "ns-prod",
        name: "Product",
        agentId: "prod-1",
        holderName: "Product",
        holderLinked: true,
        vacant: false,
        lastHolderName: null,
        freedAt: null,
        setAt: nowIso(),
      },
      {
        id: "role-oa-design",
        namespace: "ns-des",
        name: "OA Design",
        agentId: "des-1",
        holderName: "OA Design",
        holderLinked: true,
        vacant: false,
        lastHolderName: null,
        freedAt: null,
        setAt: nowIso(),
      },
    ];
    const agents: BusAgent[] = [
      {
        id: "prod-1",
        namespace: "ns-prod",
        name: "Product",
        kind: "opencode",
        machineId: "mach-1",
        machineLabel: "MacBook",
        global: false,
        state: "live",
        running: true,
        since: null,
        startedAt: nowIso(),
        updatedAt: nowIso(),
      },
      {
        id: "des-1",
        namespace: "ns-des",
        name: "OA Design",
        kind: "opencode",
        machineId: "mach-1",
        machineLabel: "MacBook",
        global: false,
        state: "live",
        running: true,
        since: null,
        startedAt: nowIso(),
        updatedAt: nowIso(),
      },
    ];
    const threadWithAgents: LibraryThread = {
      ...emptyThread(),
      empty: false,
      entries: [
        {
          id: "ag-prod",
          seq: 1,
          role: "agent",
          agent: "Product",
          agentNamespace: "ns-prod",
          body: "Ready for review.",
          createdAt: nowIso(),
        },
        {
          id: "ag-des",
          seq: 2,
          role: "agent",
          agent: "OA Design",
          agentNamespace: "ns-des",
          body: "Layout updated.",
          createdAt: nowIso(),
        },
      ],
    };
    const payloads: Record<string, unknown>[] = [];
    server.use(
      http.get(`*${R.assistantThread}`, () =>
        HttpResponse.json(threadWithAgents),
      ),
      http.get("*/api/v1/bus/roles", () =>
        HttpResponse.json({ roles, proposals: [], live: true }),
      ),
      http.get("*/api/v1/bus/agents", () =>
        HttpResponse.json({ agents, live: true, droppedNotices: 0 }),
      ),
      http.post(`*${R.assistantThreadMessages}`, async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        payloads.push(body);
        return HttpResponse.json(
          { id: `sent-excl-${payloads.length}`, status: "sent" },
          { status: 202 },
        );
      }),
    );

    lastClient.setQueryData(qk.me, makeMe(false));
    render(
      <LibraryAssistant
        destination={folderDest}
        docs
        slides
        open
        onOpenChange={vi.fn()}
        hidden={false}
        onCreated={vi.fn()}
      />,
      { wrapper },
    );

    const panel = await screen.findByRole("dialog");
    const ta = (await within(panel).findByLabelText(
      "Message @Assistant",
    )) as HTMLTextAreaElement;
    await waitFor(() =>
      expect(lastClient.getQueryData(qk.busRoles)).toBeTruthy(),
    );

    const replyProduct = await within(panel).findByRole("button", {
      name: "Reply to Product",
    });
    const replyDesign = within(panel).getByRole("button", {
      name: "Reply to OA Design",
    });
    const trigger = within(panel).getByRole("button", {
      name: "Who is notified",
    });
    const sendBtn = within(panel).getByRole("button", { name: /^Send/ });

    // 1. Reply to Product, then untick Product in WhoIsNotified -> Send disables.
    fireEvent.click(replyProduct);
    fireEvent.pointerDown(trigger);
    fireEvent.click(trigger);
    fireEvent.click(
      await screen.findByRole("menuitemcheckbox", { name: /Product/ }),
    );
    fireEvent.keyDown(document, { key: "Escape" });
    expect(sendBtn).toBeDisabled();

    // 2. Click Reply to OA Design, add text, and send -> targets MUST contain ONLY OA Design and excluded MUST still retain Product.
    fireEvent.click(replyDesign);
    expect(sendBtn).not.toBeDisabled();
    fireEvent.change(ta, { target: { value: `${ta.value}Check spacing` } });
    fireEvent.click(sendBtn);

    await waitFor(() => expect(payloads).toHaveLength(1));
    expect(payloads[0]).toEqual(
      expect.objectContaining({
        targets: [{ name: "OA Design", namespace: "ns-des" }],
        excluded: [{ name: "Product", namespace: "ns-prod" }],
      }),
    );
    await waitFor(() => expect(ta.value).toBe(""));

    // 3. Re-clicking Reply to Product re-enables ONLY Product without clearing OA Design's exclusion.
    fireEvent.click(replyProduct);
    fireEvent.click(replyDesign);
    fireEvent.pointerDown(trigger);
    fireEvent.click(trigger);
    fireEvent.click(
      await screen.findByRole("menuitemcheckbox", { name: /Product/ }),
    );
    fireEvent.click(
      await screen.findByRole("menuitemcheckbox", { name: /OA Design/ }),
    );
    fireEvent.keyDown(document, { key: "Escape" });
    expect(sendBtn).toBeDisabled();

    fireEvent.click(replyProduct);
    expect(sendBtn).not.toBeDisabled();
    fireEvent.click(sendBtn);

    await waitFor(() => expect(payloads).toHaveLength(2));
    expect(payloads[1]).toEqual(
      expect.objectContaining({
        targets: [{ name: "Product", namespace: "ns-prod" }],
        excluded: [{ name: "OA Design", namespace: "ns-des" }],
      }),
    );
  });

  it("keeps an unticked peer excluded when roster polling transitions its key (role -> agent -> reply)", async () => {
    const roles: BusRole[] = [
      {
        id: "role-product",
        namespace: "ns-prod",
        name: "Product",
        agentId: "prod-1",
        holderName: "Product",
        holderLinked: true,
        vacant: false,
        lastHolderName: null,
        freedAt: null,
        setAt: nowIso(),
      },
      {
        id: "role-oa-design",
        namespace: "ns-des",
        name: "OA Design",
        agentId: "des-1",
        holderName: "OA Design",
        holderLinked: true,
        vacant: false,
        lastHolderName: null,
        freedAt: null,
        setAt: nowIso(),
      },
    ];
    const agents: BusAgent[] = [
      {
        id: "prod-1",
        namespace: "ns-prod",
        name: "Product",
        kind: "opencode",
        machineId: "mach-1",
        machineLabel: "MacBook",
        global: false,
        state: "live",
        running: true,
        since: null,
        startedAt: nowIso(),
        updatedAt: nowIso(),
      },
      {
        id: "des-1",
        namespace: "ns-des",
        name: "OA Design",
        kind: "opencode",
        machineId: "mach-1",
        machineLabel: "MacBook",
        global: false,
        state: "live",
        running: true,
        since: null,
        startedAt: nowIso(),
        updatedAt: nowIso(),
      },
    ];
    const threadWithAgents: LibraryThread = {
      ...emptyThread(),
      empty: false,
      entries: [
        {
          id: "ag-prod",
          seq: 1,
          role: "agent",
          agent: "Product",
          agentNamespace: "ns-prod",
          body: "Ready for review.",
          createdAt: nowIso(),
        },
        {
          id: "ag-des",
          seq: 2,
          role: "agent",
          agent: "OA Design",
          agentNamespace: "ns-des",
          body: "Layout updated.",
          createdAt: nowIso(),
        },
      ],
    };
    const payloads: Record<string, unknown>[] = [];
    server.use(
      http.get(`*${R.assistantThread}`, () =>
        HttpResponse.json(threadWithAgents),
      ),
      http.get("*/api/v1/bus/roles", () =>
        HttpResponse.json({ roles, proposals: [], live: true }),
      ),
      http.get("*/api/v1/bus/agents", () =>
        HttpResponse.json({ agents, live: true, droppedNotices: 0 }),
      ),
      http.post(`*${R.assistantThreadMessages}`, async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        payloads.push(body);
        return HttpResponse.json(
          { id: `sent-poll-${payloads.length}`, status: "sent" },
          { status: 202 },
        );
      }),
    );

    lastClient.setQueryData(qk.me, makeMe(false));
    render(
      <LibraryAssistant
        destination={folderDest}
        docs
        slides
        open
        onOpenChange={vi.fn()}
        hidden={false}
        onCreated={vi.fn()}
      />,
      { wrapper },
    );

    const panel = await screen.findByRole("dialog");
    const ta = (await within(panel).findByLabelText(
      "Message @Assistant",
    )) as HTMLTextAreaElement;
    await waitFor(() =>
      expect(lastClient.getQueryData(qk.busRoles)).toBeTruthy(),
    );

    const replyProduct = await within(panel).findByRole("button", {
      name: "Reply to Product",
    });
    const replyDesign = within(panel).getByRole("button", {
      name: "Reply to OA Design",
    });
    const trigger = within(panel).getByRole("button", {
      name: "Who is notified",
    });
    const sendBtn = within(panel).getByRole("button", { name: /^Send/ });

    // 1. Reply to Product, then untick Product while its key is `role:role-product`.
    fireEvent.click(replyProduct);
    fireEvent.pointerDown(trigger);
    fireEvent.click(trigger);
    fireEvent.click(
      await screen.findByRole("menuitemcheckbox", { name: /Product/ }),
    );
    fireEvent.keyDown(document, { key: "Escape" });
    expect(sendBtn).toBeDisabled();

    // 2. Simulate polled roles dropping Product's role while live agent `prod-1` remains (`role:role-product` -> `agent:prod-1`).
    await act(async () => {
      lastClient.setQueryData(qk.busRoles, {
        roles: roles.slice(1),
        proposals: [],
        live: true,
      });
    });
    expect(sendBtn).toBeDisabled();

    // 3. Click Reply to OA Design, add text, and send -> Product MUST remain excluded and ONLY OA Design goes in targets.
    fireEvent.click(replyDesign);
    expect(sendBtn).not.toBeDisabled();
    fireEvent.change(ta, { target: { value: `${ta.value}Check spacing` } });
    fireEvent.click(sendBtn);

    await waitFor(() => expect(payloads).toHaveLength(1));
    expect(payloads[0]).toEqual(
      expect.objectContaining({
        targets: [{ name: "OA Design", namespace: "ns-des" }],
        excluded: [{ name: "Product", namespace: "ns-prod" }],
      }),
    );
    await waitFor(() => expect(ta.value).toBe(""));

    // 4. Also verify `agent:prod-1` -> synthetic `reply:ns-prod\0product` transition keeps Product excluded,
    //    and re-clicking Reply to Product re-enables Product cleanly.
    fireEvent.click(replyProduct);
    fireEvent.pointerDown(trigger);
    fireEvent.click(trigger);
    fireEvent.click(
      await screen.findByRole("menuitemcheckbox", { name: /Product/ }),
    );
    fireEvent.keyDown(document, { key: "Escape" });
    expect(sendBtn).toBeDisabled();

    await act(async () => {
      lastClient.setQueryData(qk.busAgents, {
        agents: agents.slice(1),
        live: true,
        droppedNotices: 0,
      });
    });
    expect(sendBtn).toBeDisabled();

    fireEvent.click(replyProduct);
    expect(sendBtn).not.toBeDisabled();
    fireEvent.click(sendBtn);

    await waitFor(() => expect(payloads).toHaveLength(2));
    expect(payloads[1]).toEqual(
      expect.objectContaining({
        targets: [{ name: "Product", namespace: "ns-prod" }],
      }),
    );
  });

  it("also auto-grows the fallback LibraryAssistant composer when thread flag is off", async () => {
    const resizeViewport = mockVisualViewport(window.innerHeight);
    lastClient.setQueryData(qk.me, makeMe(false, false));
    render(
      <LibraryAssistant
        destination={folderDest}
        docs
        slides
        open
        onOpenChange={vi.fn()}
        hidden={false}
        onCreated={vi.fn()}
      />,
      { wrapper },
    );

    const panel = await screen.findByRole("dialog");
    const wrap = panel.querySelector(".oa-lib-field-wrap") as HTMLElement;
    const ta = within(panel).getByLabelText("Prompt") as HTMLTextAreaElement;
    expect(ta.style.height).toBe("44px");

    setTextareaMetrics(ta, {
      scrollHeight: 240,
      clientHeight: 168,
      scrollTop: 0,
    });
    fireEvent.change(ta, { target: { value: "line\n".repeat(12) } });
    expect(ta.style.height).toBe("168px");
    expect(wrap.dataset.overflowing).toBe("1");
    expect(wrap.dataset.scrollBottom).toBe("1");

    setTextareaMetrics(ta, { scrollHeight: 240, clientHeight: 132 });
    resizeViewport(window.innerHeight - 300);
    expect(ta.style.height).toBe("132px");
  });
});
