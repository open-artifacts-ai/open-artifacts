import type { Me } from "@oa/shared";
import { createHandlers, fixtures } from "@oa/shared/mocks";
import {
  cleanup,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { getResponse, HttpResponse, http } from "msw";
import { afterEach, describe, expect, it, vi } from "vitest";
import { detectDesktopDownloadTarget } from "../src/library/desktopPlatform";
import { installHarness, mount, mountHosted, page, server } from "./harness";

installHarness();

const origPlatform = Object.getOwnPropertyDescriptor(
  Object.getPrototypeOf(navigator),
  "platform",
);
const origUserAgent = Object.getOwnPropertyDescriptor(
  Object.getPrototypeOf(navigator),
  "userAgent",
);
const origMaxTouchPoints = Object.getOwnPropertyDescriptor(
  Object.getPrototypeOf(navigator),
  "maxTouchPoints",
);

function setBrowser(info: {
  platform: string;
  userAgent: string;
  maxTouchPoints?: number;
}) {
  Object.defineProperty(navigator, "platform", {
    configurable: true,
    value: info.platform,
  });
  Object.defineProperty(navigator, "userAgent", {
    configurable: true,
    value: info.userAgent,
  });
  Object.defineProperty(navigator, "maxTouchPoints", {
    configurable: true,
    value: info.maxTouchPoints ?? 0,
  });
}

afterEach(() => {
  if (origPlatform) Object.defineProperty(navigator, "platform", origPlatform);
  if (origUserAgent)
    Object.defineProperty(navigator, "userAgent", origUserAgent);
  if (origMaxTouchPoints)
    Object.defineProperty(navigator, "maxTouchPoints", origMaxTouchPoints);
  delete (window as { oaDesktop?: unknown }).oaDesktop;
  localStorage.clear();
});

const MAC_BROWSER = {
  platform: "MacIntel",
  userAgent:
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36",
  maxTouchPoints: 0,
};
const WIN_BROWSER = {
  platform: "Win32",
  userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
  maxTouchPoints: 0,
};
const LINUX_BROWSER = {
  platform: "Linux x86_64",
  userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36",
  maxTouchPoints: 0,
};
const IPHONE_BROWSER = {
  platform: "iPhone",
  userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)",
  maxTouchPoints: 5,
};

const withFlags =
  (flags: Partial<Me["flags"]>, role: Me["user"]["role"] = "owner") =>
  (m: Me): Me => ({
    ...m,
    user: { ...m.user, role },
    flags: { ...m.flags, ...flags },
  });

const openChecklistHandlers = (over: Record<string, unknown> = {}) => [
  http.get("*/api/v1/artifacts", () => page([], null)),
  http.get("*/api/v1/tokens", () => HttpResponse.json([])),
  http.get("*/api/v1/oauth-clients", () => HttpResponse.json([])),
  http.get("*/api/v1/members", () =>
    HttpResponse.json(fixtures.members.filter((m) => m.role === "owner")),
  ),
  http.get("*/api/v1/onboarding", () =>
    HttpResponse.json({
      dismissed: false,
      completed: false,
      firstArtifact: null,
      agentConnected: false,
      busConnected: true,
      desktopConnected: false,
      desktopNudgeDismissed: false,
      ...over,
    }),
  ),
];

function mountSelfHostedWithMe(
  meMod: (m: Me) => Me,
  extraHandlers: ReturnType<typeof openChecklistHandlers> = [],
) {
  const base = createHandlers();
  server.use(
    http.get("*/api/v1/me", async ({ request }) => {
      const res = await getResponse(base, request);
      if (!res?.ok) return res;
      return HttpResponse.json(meMod((await res.json()) as Me));
    }),
    ...extraHandlers,
  );
  return mount("/");
}

describe("detectDesktopDownloadTarget (#5851)", () => {
  it("detects macOS (Apple Silicon, Intel, unknown chip) and Windows x64 cleanly", () => {
    expect(
      detectDesktopDownloadTarget(MAC_BROWSER, { architecture: "arm" }),
    ).toMatchObject({
      os: "mac",
      installerId: "mac-arm64",
      downloadLabel: "Download for Mac",
      downloadUrl: "https://open-artifacts.com/download/?installer=mac-arm64",
      previewNote:
        "Unsigned preview. Your Mac will ask you to confirm before it opens.",
    });

    expect(
      detectDesktopDownloadTarget(MAC_BROWSER, { architecture: "x86" }),
    ).toMatchObject({
      os: "mac",
      installerId: "mac-x64",
      downloadUrl: "https://open-artifacts.com/download/?installer=mac-x64",
    });

    expect(detectDesktopDownloadTarget(MAC_BROWSER)).toMatchObject({
      os: "mac",
      installerId: null,
      downloadUrl: "https://open-artifacts.com/download/",
    });

    const win = detectDesktopDownloadTarget(WIN_BROWSER, {
      architecture: "x86",
      bitness: "64",
    });
    expect(win).toMatchObject({
      os: "win",
      installerId: "win-x64",
      downloadLabel: "Download for Windows",
      downloadUrl: "https://open-artifacts.com/download/?installer=win-x64",
      previewNote:
        "Unsigned preview. Windows will ask you to confirm before it opens.",
    });
    expect(win?.downloadUrl).not.toContain("mac");
    expect(win?.downloadUrl).not.toContain(".dmg");
  });

  it("never offers Desktop downloads on Linux, iPhone, iPadOS, Android, Windows ARM64, or embedded Desktop", () => {
    expect(detectDesktopDownloadTarget(LINUX_BROWSER)).toBeNull();
    expect(detectDesktopDownloadTarget(IPHONE_BROWSER)).toBeNull();
    expect(
      detectDesktopDownloadTarget({
        platform: "MacIntel",
        userAgent: MAC_BROWSER.userAgent,
        maxTouchPoints: 5,
      }),
    ).toBeNull();
    expect(
      detectDesktopDownloadTarget({
        platform: "Linux armv8l",
        userAgent: "Mozilla/5.0 (Linux; Android 14; Pixel 8) Mobile",
        maxTouchPoints: 5,
      }),
    ).toBeNull();
    expect(
      detectDesktopDownloadTarget(WIN_BROWSER, {
        architecture: "arm",
        bitness: "64",
      }),
    ).toBeNull();
    expect(
      detectDesktopDownloadTarget({
        ...MAC_BROWSER,
        userAgent: `${MAC_BROWSER.userAgent} Electron/36.0`,
      }),
    ).toBeNull();
    expect(
      detectDesktopDownloadTarget(MAC_BROWSER, undefined, { oaDesktop: {} }),
    ).toBeNull();
  });
});

describe("Post-signup Desktop hero card & collapsible browser fallback (#5851)", () => {
  it("fails closed when onboarding.desktop_first is off", async () => {
    setBrowser(MAC_BROWSER);
    mountSelfHostedWithMe(
      withFlags({ "onboarding.desktop_first": false }, "owner"),
      openChecklistHandlers(),
    );

    await screen.findByRole("heading", { name: "Get started" });
    expect(document.querySelector("[data-desktop-onboarding-hero]")).toBeNull();
    expect(
      document.querySelector("[data-desktop-browser-fallback]"),
    ).toBeNull();
    expect(document.querySelector("[data-desktop-return-nudge]")).toBeNull();
  });

  it("renders OS-aware Desktop hero card + collapsed browser fallback on macOS for owner and member (hosted and self-hosted)", async () => {
    setBrowser(MAC_BROWSER);
    for (const mode of ["self-hosted", "hosted"] as const) {
      for (const role of ["owner", "member"] as const) {
        const mod = withFlags(
          { "onboarding.desktop_first": true, "desktop.app": true },
          role,
        );
        if (mode === "hosted") {
          mountHosted("/", true, mod, openChecklistHandlers());
        } else {
          mountSelfHostedWithMe(mod, openChecklistHandlers());
        }

        const hero = await screen.findByRole("heading", {
          name: "Get Open Artifacts Desktop",
        });
        const heroSection = hero.closest("section") as HTMLElement;
        expect(heroSection.querySelector("ul")).toHaveClass("list-none");
        expect(heroSection.querySelector("ul")).not.toHaveClass("list-disc");
        expect(
          within(heroSection).getByText("Connect your AI apps in one click"),
        ).toBeVisible();
        expect(
          within(heroSection).getByText("Get notified when an agent needs you"),
        ).toBeVisible();
        expect(
          within(heroSection).getByText(
            "Bring in folders and memories from this computer",
          ),
        ).toBeVisible();
        expect(
          within(heroSection).getByRole("link", { name: "Download for Mac" }),
        ).toHaveAttribute("href", "https://open-artifacts.com/download/");
        expect(
          within(heroSection).getByRole("button", { name: "Open in Desktop" }),
        ).toBeVisible();
        expect(
          within(heroSection).getByText(
            "Unsigned preview. Your Mac will ask you to confirm before it opens.",
          ),
        ).toBeVisible();
        expect(heroSection.textContent).not.toContain("—");

        // Browser checklist sits inside collapsed <details> ("Staying in the browser?").
        const details = document.querySelector(
          "details[data-desktop-browser-fallback]",
        ) as HTMLDetailsElement;
        expect(details).not.toBeNull();
        expect(details.open).toBe(false);
        expect(
          within(details).getByText("Staying in the browser?"),
        ).toBeVisible();
        expect(
          within(details).getByRole("heading", {
            name: "Get started",
            hidden: true,
          }),
        ).toBeInTheDocument();

        cleanup();
      }
    }
  });

  it("shows Windows copy on Windows and omits the card on Linux and mobile", async () => {
    setBrowser(WIN_BROWSER);
    mountSelfHostedWithMe(
      withFlags({ "onboarding.desktop_first": true }, "owner"),
      openChecklistHandlers(),
    );
    const dl = await screen.findByRole("link", {
      name: "Download for Windows",
    });
    expect(dl).toHaveAttribute(
      "href",
      "https://open-artifacts.com/download/?installer=win-x64",
    );
    expect(
      screen.getByText(
        "Unsigned preview. Windows will ask you to confirm before it opens.",
      ),
    ).toBeVisible();
    cleanup();

    for (const browser of [LINUX_BROWSER, IPHONE_BROWSER]) {
      setBrowser(browser);
      mountSelfHostedWithMe(
        withFlags({ "onboarding.desktop_first": true }, "owner"),
        openChecklistHandlers(),
      );
      await screen.findByRole("heading", { name: "Get started" });
      expect(
        document.querySelector("[data-desktop-onboarding-hero]"),
      ).toBeNull();
      cleanup();
    }
  });

  it("requests a single-use handoff code on Open in Desktop click", async () => {
    setBrowser(MAC_BROWSER);
    let handoffCalls = 0;
    const clickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(() => {});
    mountSelfHostedWithMe(
      withFlags(
        { "onboarding.desktop_first": true, "desktop.app": true },
        "owner",
      ),
      [
        ...openChecklistHandlers(),
        http.post("*/api/v1/desktop/handoff", () => {
          handoffCalls++;
          return HttpResponse.json({
            code: "c".repeat(43),
            origin: "https://hq.open-artifacts.app",
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
          });
        }),
      ],
    );

    fireEvent.click(
      await screen.findByRole("button", { name: "Open in Desktop" }),
    );
    await waitFor(() => expect(handoffCalls).toBe(1));
    expect(clickSpy).toHaveBeenCalled();
    clickSpy.mockRestore();
  });
});

describe("Returning web user Desktop line (#5851)", () => {
  it("shows on macOS/Windows when checklist is finished and Desktop is not connected, and permanently dismisses on Not now", async () => {
    setBrowser(MAC_BROWSER);
    const patches: unknown[] = [];
    mountSelfHostedWithMe(
      withFlags({ "onboarding.desktop_first": true }, "owner"),
      [
        ...openChecklistHandlers({
          dismissed: true,
          completed: true,
          desktopConnected: false,
          desktopNudgeDismissed: false,
        }),
        http.put("*/api/v1/onboarding", async ({ request }) => {
          const body = await request.json();
          patches.push(body);
          return HttpResponse.json({
            dismissed: true,
            completed: true,
            desktopConnected: false,
            desktopNudgeDismissed: true,
          });
        }),
      ],
    );

    const nudge = await waitFor(() => {
      const el = document.querySelector("[data-desktop-return-nudge]");
      expect(el).not.toBeNull();
      return el as HTMLElement;
    });
    expect(nudge.textContent).toContain("Get the Desktop app.");
    expect(nudge.textContent).toContain(
      "Notifications and one-click AI setup.",
    );
    expect(nudge.textContent).not.toContain("—");
    expect(
      within(nudge).getByRole("link", { name: "Get Desktop" }),
    ).toBeVisible();

    fireEvent.click(within(nudge).getByRole("button", { name: "Not now" }));
    await waitFor(() =>
      expect(document.querySelector("[data-desktop-return-nudge]")).toBeNull(),
    );
    expect(patches).toContainEqual({ desktopNudgeDismissed: true });
  });

  it("never shows after Desktop has connected or on Linux/mobile/embedded Desktop", async () => {
    setBrowser(MAC_BROWSER);
    mountSelfHostedWithMe(
      withFlags({ "onboarding.desktop_first": true }, "owner"),
      openChecklistHandlers({
        dismissed: true,
        completed: true,
        desktopConnected: true,
        desktopNudgeDismissed: false,
      }),
    );
    await screen.findByRole("heading", { name: "Library" });
    expect(document.querySelector("[data-desktop-return-nudge]")).toBeNull();
    cleanup();

    setBrowser(LINUX_BROWSER);
    mountSelfHostedWithMe(
      withFlags({ "onboarding.desktop_first": true }, "owner"),
      openChecklistHandlers({
        dismissed: true,
        completed: true,
        desktopConnected: false,
        desktopNudgeDismissed: false,
      }),
    );
    await screen.findByRole("heading", { name: "Library" });
    expect(document.querySelector("[data-desktop-return-nudge]")).toBeNull();
  });

  it("rolls back optimistic dismissal and shows visible error feedback when server refuses Not now", async () => {
    setBrowser(MAC_BROWSER);
    mountSelfHostedWithMe(
      withFlags({ "onboarding.desktop_first": true }, "owner"),
      [
        http.get("*/api/v1/onboarding", () =>
          HttpResponse.json({
            dismissed: true,
            completed: true,
            welcomeId: null,
            welcomeOpened: true,
            agentConnected: true,
            firstArtifact: null,
            commented: false,
            agentNamed: true,
            agentName: "Atlas",
            mentionReplied: true,
            mentionStalled: false,
            askAnswered: true,
            busConnected: true,
            desktopConnected: false,
            desktopNudgeDismissed: false,
          }),
        ),
        http.put("*/api/v1/onboarding", () =>
          HttpResponse.json(
            { error: { code: "internal", message: "Server unavailable" } },
            { status: 500 },
          ),
        ),
      ],
    );

    const nudge = await waitFor(() => {
      const el = document.querySelector("[data-desktop-return-nudge]");
      expect(el).not.toBeNull();
      return el as HTMLElement;
    });

    fireEvent.click(within(nudge).getByRole("button", { name: "Not now" }));

    // Server 500 triggers rollback: nudge returns, localStorage cleared, alert visible.
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Could not hide right now.");
    expect(
      document.querySelector("[data-desktop-return-nudge]"),
    ).not.toBeNull();
    expect(
      localStorage.getItem(
        `oa.onboarding.desktop-nudge-dismissed.${fixtures.me.user.id}`,
      ),
    ).toBeNull();
  });
});
