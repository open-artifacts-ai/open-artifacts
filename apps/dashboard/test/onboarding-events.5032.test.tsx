import {
  DESKTOP_DOWNLOADS_PREFIX,
  type Me,
  OnboardingEventSchema,
  R,
  REPO_URL,
} from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { StrictMode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { COMMENT_STEP } from "../src/api/myOnboarding";
import {
  useDesktopDownloadClick,
  useOnboardingEvents,
} from "../src/api/onboardingEvents";
import { qk } from "../src/api/queries";
import { CopyBox } from "../src/settings/VisualOnboarding";
import {
  installHarness,
  lastClient,
  mount,
  page,
  server,
  wrapper,
} from "./harness";

installHarness();

const hosted: Me = {
  ...fixtures.me,
  user: { ...fixtures.me.user, role: "member" },
  instance: { ...fixtures.me.instance, hosted: true },
  flags: {
    ...fixtures.me.flags,
    "onboarding.inspiration_v1": true,
  },
};

function setup(
  path = "/",
  me = hosted,
  initial: object = { dismissed: true },
  items: typeof fixtures.artifacts = [],
) {
  const events: unknown[] = [];
  server.use(
    http.get("*/api/v1/me", () => HttpResponse.json(me)),
    http.get("*/api/v1/artifacts", () => page(items, null)),
    http.get("*/api/v1/folders", () => page([], null)),
    http.get("*/api/v1/onboarding", () =>
      HttpResponse.json({ dismissed: false, completed: false, ...initial }),
    ),
    http.post(`*${R.onboardingEvents}`, async ({ request }) => {
      events.push(OnboardingEventSchema.parse(await request.json()));
      return new HttpResponse(null, { status: 204 });
    }),
  );
  mount(path);
  return events;
}

const clipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
function copyStub() {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", {
    value: { writeText },
    configurable: true,
  });
  return writeText;
}
afterEach(() => {
  if (clipboard) Object.defineProperty(navigator, "clipboard", clipboard);
  else Reflect.deleteProperty(navigator, "clipboard");
});

describe("dashboard onboarding signals (#5032)", () => {
  it("observes only already cached hosted, writable, non-guest members and never fetches /me", () => {
    const send = vi.fn();
    vi.stubGlobal("fetch", send);
    for (const me of [
      undefined,
      { ...hosted, instance: { ...hosted.instance, hosted: false } },
      { ...hosted, user: { ...hosted.user, role: "guest" } },
      { ...hosted, auth: { readOnly: true } },
    ]) {
      lastClient.setQueryData(qk.me, me);
      const hook = renderHook(() => useOnboardingEvents("signup"), { wrapper });
      expect(hook.result.current).toBeUndefined();
      hook.unmount();
    }
    expect(send).not.toHaveBeenCalled();
  });

  it("sends a single CSRF-protected same-origin view across StrictMode renders, with no referrer or retry", async () => {
    lastClient.setQueryData(qk.me, hosted);
    vi.stubGlobal("matchMedia", () => ({ matches: true }));
    const send = vi
      .fn()
      .mockRejectedValueOnce(new Error("offline"))
      .mockImplementation(() => {
        throw new Error("blocked");
      });
    vi.stubGlobal("fetch", send);
    const Mounted = () => {
      useOnboardingEvents("signup");
      return null;
    };
    const tree = (
      <StrictMode>
        <Mounted />
      </StrictMode>
    );
    const { rerender } = render(tree, { wrapper });
    rerender(tree);
    expect(send).toHaveBeenCalledExactlyOnceWith(R.onboardingEvents, {
      method: "POST",
      credentials: "same-origin",
      redirect: "error",
      referrerPolicy: "no-referrer",
      keepalive: true,
      headers: { "X-OA-Request": "1", "Content-Type": "application/json" },
      body: expect.any(String),
    });
    expect(JSON.parse(send.mock.calls[0][1].body)).toEqual({
      event: "onboarding_step_viewed",
      stage: "signup",
      surface: "mobile",
    });
    vi.stubGlobal("oaDesktop", { isDesktop: true });
    const { result } = renderHook(() => useOnboardingEvents(), { wrapper });
    expect(() =>
      result.current?.({ event: "onboarding_example_saved" }),
    ).not.toThrow();
    expect(JSON.parse(send.mock.calls[1][1].body)).toEqual({
      event: "onboarding_example_saved",
      surface: "desktop",
    });
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("recognizes only official Desktop distribution links and never sends the target or asset version", () => {
    lastClient.setQueryData(qk.me, hosted);
    const send = vi.fn().mockResolvedValue(new Response(null, { status: 503 }));
    vi.stubGlobal("fetch", send);
    const base = `${REPO_URL}/releases/download/v1.2.3-desktop/Open-Artifacts-1.2.3-`;
    const retryBase = `${REPO_URL}/releases/download/v1.2.3-desktop.1/Open-Artifacts-1.2.3-`;
    const r2Base = `${DESKTOP_DOWNLOADS_PREFIX}v1.2.3-desktop/Open-Artifacts-1.2.3-`;
    const r2RetryBase = `${DESKTOP_DOWNLOADS_PREFIX}v1.2.3-desktop.2/Open-Artifacts-1.2.3-`;
    const targets = [
      "https://open-artifacts.com/download/",
      `${base}mac-arm64.dmg`,
      `${base}mac-x64.dmg`,
      `${retryBase}win-x64-setup.exe`,
      `${r2Base}mac-arm64.dmg`,
      `${r2Base}mac-x64.dmg`,
      `${r2RetryBase}win-x64-setup.exe`,
      "https://private.example/download/",
      "https://downloads.open-artifacts.com.evil.example/desktop/v1.2.3-desktop/Open-Artifacts-1.2.3-mac-arm64.dmg",
      `${base}secret-path.dmg`,
      `${base}mac-x64.dmg?private=true`,
      `${r2Base}secret-path.dmg`,
      `${r2Base}mac-x64.dmg?private=true`,
      `${DESKTOP_DOWNLOADS_PREFIX}desktop-stable/Open-Artifacts-1.2.3-mac-arm64.dmg`,
      `${DESKTOP_DOWNLOADS_PREFIX}v1.2.4-desktop/Open-Artifacts-1.2.3-mac-arm64.dmg`,
      `${DESKTOP_DOWNLOADS_PREFIX}v1.2.3-desktop/../v1.2.3-desktop/Open-Artifacts-1.2.3-mac-arm64.dmg`,
      `${REPO_URL}/releases/download/desktop-stable/Open-Artifacts-1.2.3-mac-arm64.dmg`,
      `${REPO_URL}/releases/download/v1.2.4-desktop/Open-Artifacts-1.2.3-mac-arm64.dmg`,
      `${REPO_URL}/releases/download/v1.2.3-desktop/../v1.2.3-desktop/Open-Artifacts-1.2.3-mac-arm64.dmg`,
    ];
    function Links() {
      const click = useDesktopDownloadClick();
      return (
        <main onClickCapture={click}>
          {targets.map((href) => (
            <a href={href} key={href} onClick={(e) => e.preventDefault()}>
              <span>Download</span>
            </a>
          ))}
        </main>
      );
    }
    render(<Links />, { wrapper });
    for (const link of screen.getAllByText("Download")) fireEvent.click(link);
    expect(send.mock.calls.map(([, init]) => JSON.parse(init.body))).toEqual([
      {
        event: "onboarding_step_viewed",
        stage: "desktop_download",
        surface: "web",
      },
      ...[
        "other",
        "macos_arm64",
        "macos_x64",
        "windows",
        "macos_arm64",
        "macos_x64",
        "windows",
      ].map((os) => ({
        event: "onboarding_desktop_download_clicked",
        surface: "web",
        os,
      })),
    ]);
  });

  it("tracks the empty Library, Quick start, previews, successful prompt copies and the comment hint with fixed choices only", async () => {
    const copy = copyStub();
    const events = setup();
    await screen.findByTestId("first-run-quest");
    const previews = screen.getAllByRole("button", { name: "Preview" });
    fireEvent.click(previews[0]);
    const tabs = await screen.findAllByRole("tab");
    const calculator = tabs.find(
      (t) =>
        t.classList.contains("preview-tab") &&
        t.textContent?.includes("Calculator"),
    );
    const previewTabs = tabs.filter((t) => t.classList.contains("preview-tab"));
    fireEvent.click(calculator ?? previewTabs[previewTabs.length - 1]);
    fireEvent.click(screen.getByRole("button", { name: "Close preview" }));
    fireEvent.click(screen.getByText("Share a link or highlight to comment"));
    const prompts = screen.getAllByRole("button", { name: "Copy prompt" });
    fireEvent.click(prompts[0]);
    fireEvent.click(prompts[prompts.length - 1]);
    await waitFor(() => expect(events).toHaveLength(7));
    expect(events).toEqual(
      expect.arrayContaining([
        {
          event: "onboarding_step_viewed",
          stage: "empty_library",
          surface: "web",
        },
        {
          event: "onboarding_step_viewed",
          stage: "connect_apps",
          surface: "web",
        },
        {
          event: "onboarding_demo_interacted",
          demo: "example_preview",
          surface: "web",
        },
        {
          event: "onboarding_demo_interacted",
          demo: "calculator",
          surface: "web",
        },
        { event: "onboarding_first_comment_nudge_clicked", surface: "web" },
        {
          event: "onboarding_prompt_copied",
          source: "starter_card",
          surface: "web",
        },
        {
          event: "onboarding_prompt_copied",
          source: "calculator",
          surface: "web",
        },
      ]),
    );
    expect(copy).toHaveBeenCalledTimes(2);
  });

  it("counts Quick start beside a seeded Welcome and uses the server connection status", async () => {
    const welcome = { ...fixtures.artifacts[0], title: "Renamed tour" };
    const events = setup(
      "/",
      hosted,
      { dismissed: true, welcomeId: welcome.id, agentConnected: true },
      [welcome],
    );
    await screen.findByTestId("first-run-quest");
    await screen.findByRole("link", { name: welcome.title });
    await waitFor(() => expect(events).toHaveLength(2));
    expect(events).toEqual(
      expect.arrayContaining(
        ["empty_library", "first_artifact"].map((stage) => ({
          event: "onboarding_step_viewed",
          stage,
          surface: "web",
        })),
      ),
    );
  });

  it("does not count an ordinary page titled Welcome as an empty Library", async () => {
    const [seed, mine] = fixtures.artifacts;
    const events = setup(
      "/",
      hosted,
      { welcomeId: seed.id, welcomeOpened: true, agentConnected: false },
      [{ ...mine, title: "Welcome" }],
    );
    await screen.findByRole("link", { name: "Welcome" });
    await waitFor(() =>
      expect(events).toContainEqual({
        event: "onboarding_step_viewed",
        stage: "connect_apps",
        surface: "web",
      }),
    );
    expect(events).not.toContainEqual(
      expect.objectContaining({ stage: "empty_library" }),
    );
  });

  it("only credits a saved example once publishing succeeds", async () => {
    let first = true;
    server.use(
      http.post("*/api/v1/artifacts", () => {
        if (first) {
          first = false;
          return HttpResponse.json(
            { error: { code: "forbidden", message: "blocked" } },
            { status: 403 },
          );
        }
        return HttpResponse.json({
          id: fixtures.artifacts[0].id,
          version: 1,
          url: "https://private.example/artifact",
        });
      }),
    );
    const events = setup();
    const button = await screen.findByRole("button", {
      name: "Copy an example",
    });
    fireEvent.click(button);
    await screen.findByText("Couldn't create artifact.");
    expect(events).not.toContainEqual({
      event: "onboarding_example_saved",
      surface: "web",
    });
    fireEvent.click(button);
    await waitFor(() =>
      expect(events).toContainEqual({
        event: "onboarding_example_saved",
        surface: "web",
      }),
    );
  });

  it.each(["member", "owner"] as const)(
    "counts the publish step only when it becomes current for the %s",
    async (role) => {
      const current = {
        agentConnected: true,
        busConnected: true,
        agentNamed: false,
        firstArtifact: null,
        firstComment: null,
      };
      const events = setup(
        "/",
        {
          ...hosted,
          user: { ...hosted.user, role },
          flags: { ...hosted.flags, "onboarding.inspiration_v1": false },
        },
        current,
      );
      await screen.findByText("Name your agent");
      const publish = {
        event: "onboarding_step_viewed",
        stage: "first_artifact",
        surface: "web",
      };
      expect(events).not.toContainEqual(publish);
      act(() => {
        lastClient.setQueryData(qk.onboarding, {
          ...current,
          agentNamed: true,
        });
      });
      await waitFor(() => expect(events).toContainEqual(publish));
    },
  );

  it("counts the current first-comment hint without sending the first artifact title", async () => {
    const events = setup(
      "/",
      {
        ...hosted,
        flags: { ...hosted.flags, "onboarding.inspiration_v1": false },
      },
      {
        agentConnected: true,
        busConnected: false,
        firstArtifact: { id: "a", title: "Secret" },
        firstComment: null,
      },
    );
    fireEvent.click(await screen.findByText(COMMENT_STEP.line));
    await waitFor(() =>
      expect(events).toContainEqual({
        event: "onboarding_first_comment_nudge_clicked",
        surface: "web",
      }),
    );
    expect(events).toContainEqual({
      event: "onboarding_step_viewed",
      stage: "first_comment",
      surface: "web",
    });
    expect(JSON.stringify(events)).not.toContain("Secret");
  });

  it("counts both Memory prompts and excludes the manual MCP URL", async () => {
    const copy = copyStub();
    const events = setup("/memory");
    fireEvent.click(await screen.findByText("Set up manually"));
    fireEvent.click(screen.getByRole("button", { name: "Copy URL" }));
    fireEvent.click(screen.getByText("2. Save your first memory"));
    for (const button of screen.getAllByRole("button", {
      name: "Copy prompt",
    })) {
      fireEvent.click(button);
    }
    await waitFor(() =>
      expect(events).toEqual([
        { event: "onboarding_prompt_copied", source: "memory", surface: "web" },
        { event: "onboarding_prompt_copied", source: "memory", surface: "web" },
      ]),
    );
    expect(copy).toHaveBeenCalledTimes(3);
  });

  it("counts a connection prompt after clipboard success, and ignores a failed copy", async () => {
    lastClient.setQueryData(qk.me, hosted);
    const send = vi.fn().mockRejectedValue(new Error("offline"));
    vi.stubGlobal("fetch", send);
    copyStub().mockRejectedValueOnce(new Error("denied"));
    render(
      <CopyBox
        value="private prompt"
        fieldLabel="Prompt"
        buttonText="Copy"
        buttonLabel="Copy prompt"
        prompt
      />,
      { wrapper },
    );
    const button = screen.getByRole("button", { name: "Copy prompt" });
    await act(async () => {
      fireEvent.click(button);
    });
    expect(send).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(button);
    });
    expect(send).toHaveBeenCalledTimes(1);
    expect(JSON.parse(send.mock.calls[0][1].body)).toEqual({
      event: "onboarding_prompt_copied",
      source: "connections",
      surface: "web",
    });
  });
});
