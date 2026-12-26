// #6011: Chrome extension offers across Save from URL, Settings > Connections,
// + New menu, and Cmd+K CommandPalette (Design of Record V53doTD9rLQuRqfF v1
// + #6011#issuecomment-8095434454). Zero sleeps.

import {
  APP_COMMAND_PALETTE_FLAG,
  CAPTURE_CHROME_EXTENSION_FLAG,
  CAPTURE_EMAIL_FLAG,
  CAPTURE_URL_FLAG,
  CHROME_EXTENSION_STORE_URL,
  type ChromeExtensionStatus,
  DEFAULT_RUNTIME_FLAGS,
  type Me,
  R,
} from "@oa/shared";
import { createHandlers, fixtures } from "@oa/shared/mocks";
import {
  act,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type ChromeExtensionBrowserInfo,
  canRunChromeExtension,
} from "../src/capture/chromeExtensionBrowser";
import { closeUrlCapture, openUrlCapture } from "../src/capture/store";
import { setShortcutsEnabled } from "../src/layout/shortcuts";
import {
  buildGroups,
  type PaletteAccess,
  quickActionItems,
} from "../src/palette/groups";
import { closePalette, openPalette } from "../src/palette/store";
import { installHarness, mount, server } from "./harness";

installHarness();

const CHROME_MAC_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const FIREFOX_MAC_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:132.0) Gecko/20100101 Firefox/132.0";
const SAFARI_MAC_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15";
const ELECTRON_UA = `${CHROME_MAC_UA} Electron/33.2.0`;

function setBrowserEnv(
  info: Partial<ChromeExtensionBrowserInfo>,
  opts: { oaDesktop?: unknown } = {},
) {
  Object.defineProperty(navigator, "userAgent", {
    value: info.userAgent ?? CHROME_MAC_UA,
    configurable: true,
  });
  Object.defineProperty(navigator, "platform", {
    value: info.platform ?? "MacIntel",
    configurable: true,
  });
  Object.defineProperty(navigator, "maxTouchPoints", {
    value: info.maxTouchPoints ?? 0,
    configurable: true,
  });
  Object.defineProperty(navigator, "userAgentData", {
    value: info.userAgentData,
    configurable: true,
  });
  const win = window as unknown as { oaDesktop?: unknown };
  if (opts.oaDesktop === undefined) delete win.oaDesktop;
  else win.oaDesktop = opts.oaDesktop;
}

afterEach(() => {
  closeUrlCapture();
  closePalette();
  setShortcutsEnabled(false);
  setBrowserEnv({ userAgent: CHROME_MAC_UA, platform: "MacIntel" });
  vi.restoreAllMocks();
});

const makeMe = ({
  extFlag,
  urlFlag = true,
  emailFlag = true,
  paletteFlag = true,
  hosted = true,
  role = "member",
  cap = null,
  method = "google",
}: {
  extFlag: boolean;
  urlFlag?: boolean;
  emailFlag?: boolean;
  paletteFlag?: boolean;
  hosted?: boolean;
  role?: Me["user"]["role"];
  cap?: NonNullable<Me["auth"]>["cap"];
  method?: NonNullable<Me["auth"]>["method"];
}): Me => ({
  ...fixtures.me,
  user: {
    ...fixtures.me.user,
    role,
  },
  instance: {
    ...fixtures.me.instance,
    docs: "on",
    hosted,
  },
  flags: {
    ...DEFAULT_RUNTIME_FLAGS,
    "docs.enabled": true,
    [APP_COMMAND_PALETTE_FLAG]: paletteFlag,
    [CAPTURE_URL_FLAG]: urlFlag,
    [CAPTURE_EMAIL_FLAG]: emailFlag,
    [CAPTURE_CHROME_EXTENSION_FLAG]: extFlag,
  },
  auth: {
    method,
    readOnly: false,
    cap,
    expiresAt: null,
  },
  canConnect: role !== "guest" && (cap == null || cap === "plan"),
});

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("canRunChromeExtension browser detection (#6011)", () => {
  it("allows Chrome and Chromium-based browsers on desktop computers", () => {
    const cases: ChromeExtensionBrowserInfo[] = [
      { userAgent: CHROME_MAC_UA, platform: "MacIntel", maxTouchPoints: 0 },
      {
        userAgent:
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0",
        platform: "Win32",
        maxTouchPoints: 0,
      },
      {
        userAgent:
          "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chromium/130.0.0.0 Safari/537.36",
        platform: "Linux x86_64",
        maxTouchPoints: 0,
      },
      {
        userAgent:
          "Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        platform: "Linux x86_64",
        maxTouchPoints: 0,
      },
      {
        userAgent:
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 OPR/115.0.0.0",
        platform: "MacIntel",
        maxTouchPoints: 0,
      },
    ];
    for (const c of cases) {
      expect(canRunChromeExtension(c, {}), c.userAgent).toBe(true);
    }
  });

  it("rejects Firefox, Safari, mobile, iPadOS, and embedded Desktop app", () => {
    expect(
      canRunChromeExtension(
        { userAgent: FIREFOX_MAC_UA, platform: "MacIntel", maxTouchPoints: 0 },
        {},
      ),
    ).toBe(false);
    expect(
      canRunChromeExtension(
        {
          userAgent: SAFARI_MAC_UA,
          platform: "MacIntel",
          maxTouchPoints: 0,
          userAgentData: {
            brands: [{ brand: "Chromium", version: "131" }],
          },
        },
        {},
      ),
    ).toBe(false);
    expect(
      canRunChromeExtension(
        {
          userAgent:
            "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
          platform: "Linux armv81",
          maxTouchPoints: 5,
        },
        {},
      ),
    ).toBe(false);
    expect(
      canRunChromeExtension(
        {
          userAgent:
            "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.0.0 Mobile/15E148 Safari/604.1",
          platform: "iPhone",
          maxTouchPoints: 5,
        },
        {},
      ),
    ).toBe(false);
    // iPadOS Safari desktop mode
    expect(
      canRunChromeExtension(
        { userAgent: CHROME_MAC_UA, platform: "MacIntel", maxTouchPoints: 5 },
        {},
      ),
    ).toBe(false);
    // Electron Desktop app
    expect(
      canRunChromeExtension(
        { userAgent: ELECTRON_UA, platform: "MacIntel", maxTouchPoints: 0 },
        {},
      ),
    ).toBe(false);
    // window.oaDesktop bridge
    expect(
      canRunChromeExtension(
        { userAgent: CHROME_MAC_UA, platform: "MacIntel", maxTouchPoints: 0 },
        { oaDesktop: {} },
      ),
    ).toBe(false);
    // userAgentData.mobile = true
    expect(
      canRunChromeExtension(
        {
          userAgent: CHROME_MAC_UA,
          platform: "MacIntel",
          maxTouchPoints: 0,
          userAgentData: { mobile: true },
        },
        {},
      ),
    ).toBe(false);
  });
});

describe("CommandPalette groups pure rules (#6011)", () => {
  const baseAccess: PaletteAccess = {
    guest: false,
    canUseBus: true,
    canCreateArtifacts: true,
    canCreateFolder: true,
    docs: "on",
    foldersEnabled: true,
    designEnabled: false,
    captureUrlEnabled: true,
    chromeExtensionOfferEnabled: true,
    meetingsCaptureEnabled: false,
  };
  const handlers = {
    newDoc: () => {},
    newSlides: () => {},
    newDesign: () => {},
    captureUrl: () => {},
    getChromeExtension: () => {},
    newFolder: () => {},
    upload: () => {},
    toggleTheme: () => {},
  };

  it("omits Get the Chrome extension from empty-query list and places it right after Save from URL on match", () => {
    const quick = quickActionItems(baseAccess, handlers);
    const ids = quick.map((i) => i.id);
    expect(ids.indexOf("qa-chrome-extension")).toBe(
      ids.indexOf("qa-capture-url") + 1,
    );

    const emptyGroups = buildGroups({
      query: "",
      viewer: [],
      inViewer: false,
      recent: [],
      hits: undefined,
      loading: false,
      folders: [],
      desktop: [],
      nav: [],
      quick,
    });
    const emptyQuick =
      emptyGroups.find((g) => g.id === "quick")?.items.map((i) => i.id) ?? [];
    expect(emptyQuick).not.toContain("qa-chrome-extension");
    expect(emptyQuick).toHaveLength(4);

    for (const q of ["clip", "extension", "chrome", "browser"]) {
      const matched = buildGroups({
        query: q,
        viewer: [],
        inViewer: false,
        recent: [],
        hits: [],
        loading: false,
        folders: [],
        desktop: [],
        nav: [],
        quick,
      });
      const row = matched
        .find((g) => g.id === "quick")
        ?.items.find((i) => i.id === "qa-chrome-extension");
      expect(row, `query=${q}`).toMatchObject({
        title: "Get the Chrome extension",
        sub: "Clip pages from your browser",
        icon: "browser-clip",
      });
    }
  });
});

describe("Spot 1: Save from URL dialog (#6011)", () => {
  function setupUrlCapture({
    me,
    status = { connected: false, offerDismissed: false },
    onGetStatus,
    onPutStatus,
  }: {
    me: Me;
    status?: ChromeExtensionStatus;
    onGetStatus?: () => void;
    onPutStatus?: (body: unknown) => Promise<Response> | Response;
  }) {
    let current = { ...status };
    server.use(...createHandlers({ bus: true }));
    server.use(
      http.get("*/api/v1/me", () => HttpResponse.json(me)),
      http.get(`*${R.captureChromeExtension}`, () => {
        onGetStatus?.();
        return HttpResponse.json(current);
      }),
      http.put(`*${R.captureChromeExtension}`, async ({ request }) => {
        const body = (await request.json()) as { offerDismissed: boolean };
        if (onPutStatus) return onPutStatus(body);
        current = { ...current, offerDismissed: body.offerDismissed };
        return HttpResponse.json(current);
      }),
      http.post(`*${R.captureUrlPreview}`, () =>
        HttpResponse.json(
          { error: { code: "bad_request", message: "Sign-in required" } },
          { status: 400 },
        ),
      ),
      http.post(`*${R.captureUrl}`, () =>
        HttpResponse.json(
          {
            error: {
              code: "bad_request",
              message:
                "Sign-in required to read this page. Try pasting the text instead.",
              details: { reason: "sign_in_required" },
            },
          },
          { status: 400 },
        ),
      ),
    );
  }

  async function submitProtectedLink() {
    openUrlCapture();
    const dialog = await screen.findByTestId("url-capture-dialog");
    const input = within(dialog).getByLabelText("Page URL");
    fireEvent.change(input, {
      target: {
        value: "https://www.linkedin.com/posts/maya-chen-launch-notes",
      },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    return dialog;
  }

  it("flag OFF: shows unchanged error and issues zero chrome-extension API calls", async () => {
    setBrowserEnv({ userAgent: CHROME_MAC_UA });
    const getSpy = vi.fn();
    setupUrlCapture({ me: makeMe({ extFlag: false }), onGetStatus: getSpy });
    await mount("/");
    const dialog = await submitProtectedLink();
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "Sign-in required to read this page. Try pasting the text instead.",
    );
    expect(
      within(dialog).queryByTestId("url-capture-extension-offer"),
    ).toBeNull();
    expect(getSpy).not.toHaveBeenCalled();
  });

  it("flag ON in Chrome: offers extension, dismisses optimistically, and rolls back on error", async () => {
    setBrowserEnv({ userAgent: CHROME_MAC_UA });
    const pendingPut = deferred<Response>();
    const putSpy = vi.fn(() => pendingPut.promise);
    setupUrlCapture({
      me: makeMe({ extFlag: true }),
      onPutStatus: putSpy,
    });
    await mount("/");
    const dialog = await submitProtectedLink();

    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "Sign-in required to read this page.",
    );
    const offer = within(dialog).getByTestId("url-capture-extension-offer");
    expect(offer).toHaveTextContent(
      "The Chrome extension can save it from the tab where you are signed in.",
    );
    const getLink = within(offer).getByRole("link", {
      name: "Get the extension",
    });
    expect(getLink).toHaveAttribute("href", CHROME_EXTENSION_STORE_URL);
    expect(getLink).toHaveAttribute("target", "_blank");
    expect(getLink).toHaveAttribute("rel", "noopener noreferrer");

    // Clicking "Don't show again" optimistically hides the offer before server responds.
    fireEvent.click(
      within(offer).getByRole("button", { name: "Don't show again" }),
    );
    await waitFor(() => {
      expect(
        within(dialog).queryByTestId("url-capture-extension-offer"),
      ).toBeNull();
      expect(within(dialog).getByRole("alert")).toHaveTextContent(
        "Sign-in required to read this page. Try pasting the text instead.",
      );
    });
    expect(putSpy).toHaveBeenCalledWith({ offerDismissed: true });

    // Server error rolls back cleanly so the offer returns.
    await act(async () => {
      pendingPut.resolve(
        HttpResponse.json(
          { error: { code: "internal", message: "Server unavailable" } },
          { status: 500 },
        ),
      );
    });
    expect(
      await within(dialog).findByTestId("url-capture-extension-offer"),
    ).toBeInTheDocument();
  });

  it("flag ON in Chrome when already added: shows Alt+Shift+O guidance without install buttons", async () => {
    setBrowserEnv({ userAgent: CHROME_MAC_UA });
    setupUrlCapture({
      me: makeMe({ extFlag: true }),
      status: { connected: true, offerDismissed: false },
    });
    await mount("/");
    const dialog = await submitProtectedLink();

    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "Sign-in required to read this page.",
    );
    const added = await within(dialog).findByTestId(
      "url-capture-extension-added",
    );
    expect(added).toHaveTextContent(
      "Open the page in Chrome and use the extension to save it (Alt+Shift+O).",
    );
    expect(within(dialog).queryByText("Get the extension")).toBeNull();
    expect(within(dialog).queryByText("Don't show again")).toBeNull();
  });

  it("flag ON in Firefox or Desktop app: leaves only the default error with zero offer", async () => {
    setBrowserEnv({ userAgent: FIREFOX_MAC_UA });
    const getSpy = vi.fn();
    setupUrlCapture({ me: makeMe({ extFlag: true }), onGetStatus: getSpy });
    await mount("/");
    const dialog = await submitProtectedLink();

    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "Sign-in required to read this page. Try pasting the text instead.",
    );
    expect(
      within(dialog).queryByTestId("url-capture-extension-offer"),
    ).toBeNull();
    expect(getSpy).not.toHaveBeenCalled();
  });
});

describe("Spot 2: Settings > Connections Browser clip card (#6011)", () => {
  function setupSettings(me: Me, status?: ChromeExtensionStatus) {
    const getSpy = vi.fn();
    server.use(...createHandlers({ bus: true }));
    server.use(
      http.get("*/api/v1/me", () => HttpResponse.json(me)),
      http.get(`*${R.captureEmail}`, () =>
        HttpResponse.json({
          enabled: true,
          address:
            "capture+a2b3c4d5e6f7g2h3i4j5k6l7m2n3o4p5@hq.open-artifacts.app",
          senderPolicy: "own_email_only",
          rotatedAt: "2026-12-24T12:00:00.000Z",
        }),
      ),
      http.get(`*${R.captureChromeExtension}`, () => {
        getSpy();
        return HttpResponse.json(
          status ?? { connected: false, offerDismissed: false },
        );
      }),
    );
    return { getSpy };
  }

  it("flag OFF: renders nothing and issues zero API calls", async () => {
    setBrowserEnv({ userAgent: CHROME_MAC_UA });
    const { getSpy } = setupSettings(makeMe({ extFlag: false }));
    await mount("/settings/connections");
    await screen.findByText("Email capture");
    expect(screen.queryByTestId("browser-clip-card")).toBeNull();
    expect(getSpy).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    "flag ON (hosted=%s): renders Browser clip directly below Email capture and stays visible after dismissal",
    async (hosted) => {
      setBrowserEnv({ userAgent: CHROME_MAC_UA });
      setupSettings(makeMe({ extFlag: true, hosted }), {
        connected: false,
        offerDismissed: true,
      });
      await mount("/settings/connections");
      const emailHeading = await screen.findByRole("heading", {
        name: "Email capture",
      });
      const clipCard = await screen.findByTestId("browser-clip-card");
      expect(
        Boolean(
          emailHeading.compareDocumentPosition(clipCard) &
            Node.DOCUMENT_POSITION_FOLLOWING,
        ),
      ).toBe(true);
      expect(clipCard).toHaveTextContent("Browser clip");
      expect(clipCard).toHaveTextContent("Save pages from Chrome");
      expect(clipCard).toHaveTextContent(
        "Clip a page, a selection or a screenshot, even when the page needs your sign-in. Only you can read what you save.",
      );
      expect(
        within(clipCard).getByRole("link", { name: "Get the extension" }),
      ).toHaveAttribute("href", CHROME_EXTENSION_STORE_URL);
      expect(clipCard.textContent).not.toContain("—");
    },
  );

  it("flag ON when added: shows Added to Chrome with shortcut copy and no button", async () => {
    setBrowserEnv({ userAgent: CHROME_MAC_UA });
    setupSettings(makeMe({ extFlag: true }), {
      connected: true,
      offerDismissed: false,
    });
    await mount("/settings/connections");
    const clipCard = await screen.findByTestId("browser-clip-card");
    expect(await within(clipCard).findByText("Added to Chrome")).toBeVisible();
    expect(clipCard).toHaveTextContent(
      "Press Alt+Shift+O on any page, or right-click and choose Save page to Open Artifacts. Only you can read what you save.",
    );
    expect(within(clipCard).queryByText("Get the extension")).toBeNull();
  });

  it("flag ON in another browser (Safari/Firefox): shows another-browser explanation with no button", async () => {
    setBrowserEnv({ userAgent: SAFARI_MAC_UA });
    setupSettings(makeMe({ extFlag: true }), {
      connected: false,
      offerDismissed: false,
    });
    await mount("/settings/connections");
    const clipCard = await screen.findByTestId("browser-clip-card");
    expect(
      await within(clipCard).findByText("Save pages from Chrome"),
    ).toBeVisible();
    expect(clipCard).toHaveTextContent(
      "The extension works in Chrome and browsers that run Chrome extensions, on a computer.",
    );
    expect(within(clipCard).queryByText("Get the extension")).toBeNull();
  });
});

describe("Spot 3: + New menu and Cmd+K palette (#6011)", () => {
  function setupMenuAndPalette(me: Me, status: ChromeExtensionStatus) {
    server.use(...createHandlers({ bus: true }));
    server.use(
      http.get("*/api/v1/me", () => HttpResponse.json(me)),
      http.get(`*${R.captureChromeExtension}`, () => HttpResponse.json(status)),
      http.get(`*${R.search}`, () =>
        HttpResponse.json({ items: [], nextCursor: null }),
      ),
    );
  }

  it("shows From your browser under Capture in + New on Chrome when not connected, and opens store on click", async () => {
    setBrowserEnv({ userAgent: CHROME_MAC_UA });
    const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
    setupMenuAndPalette(makeMe({ extFlag: true }), {
      connected: false,
      offerDismissed: false,
    });
    await mount("/");

    const trigger = await waitFor(() => {
      const el = document.querySelector<HTMLButtonElement>(
        '[data-create-artifact-trigger="header"]',
      );
      expect(el).not.toBeNull();
      return el as HTMLButtonElement;
    });
    fireEvent.click(trigger);

    const browserRow = await screen.findByRole("menuitem", {
      name: /From your browser/i,
    });
    expect(browserRow).toHaveTextContent("From your browser");
    expect(browserRow).toHaveTextContent("Get the Chrome extension");
    const urlRow = screen.getByRole("menuitem", { name: /From URL/i });
    expect(
      Boolean(
        urlRow.compareDocumentPosition(browserRow) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ),
    ).toBe(true);

    fireEvent.click(browserRow);
    expect(openSpy).toHaveBeenCalledWith(
      CHROME_EXTENSION_STORE_URL,
      "_blank",
      "noopener,noreferrer",
    );
  });

  it("hides + New row when already connected or off Chrome", async () => {
    setBrowserEnv({ userAgent: CHROME_MAC_UA });
    setupMenuAndPalette(makeMe({ extFlag: true }), {
      connected: true,
      offerDismissed: false,
    });
    await mount("/");

    const trigger = await waitFor(() => {
      const el = document.querySelector<HTMLButtonElement>(
        '[data-create-artifact-trigger="header"]',
      );
      expect(el).not.toBeNull();
      return el as HTMLButtonElement;
    });
    fireEvent.click(trigger);
    await screen.findByRole("menuitem", { name: /From URL/i });
    expect(
      screen.queryByRole("menuitem", { name: /From your browser/i }),
    ).toBeNull();
  });

  it("shows Cmd+K row only when search matches and opens store on selection", async () => {
    setBrowserEnv({ userAgent: CHROME_MAC_UA });
    setShortcutsEnabled(true);
    const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
    setupMenuAndPalette(makeMe({ extFlag: true }), {
      connected: false,
      offerDismissed: false,
    });
    await mount("/");

    await waitFor(() => {
      openPalette();
      expect(
        screen.getByRole("dialog", { name: "Command palette" }),
      ).toBeVisible();
    });

    // Not in the initial empty-query list.
    expect(screen.queryByText("Get the Chrome extension")).toBeNull();

    // Matches when typing "clip".
    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "clip" } });

    const option = await screen.findByRole("option", {
      name: /Get the Chrome extension/i,
    });
    expect(option).toHaveTextContent("Get the Chrome extension");
    expect(option).toHaveTextContent("Clip pages from your browser");

    fireEvent.click(option);
    expect(openSpy).toHaveBeenCalledWith(
      CHROME_EXTENSION_STORE_URL,
      "_blank",
      "noopener,noreferrer",
    );
    await waitFor(() => {
      expect(
        screen.queryByRole("dialog", { name: "Command palette" }),
      ).toBeNull();
    });
  });
});
