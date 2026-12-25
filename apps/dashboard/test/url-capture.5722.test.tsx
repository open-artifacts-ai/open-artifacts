// @vitest-environment jsdom
// #5722: URL Quick Capture UI tests (behind Quonfig flag `capture.url`).
import {
  APP_COMMAND_PALETTE_FLAG,
  CAPTURE_URL_FLAG,
  DEFAULT_RUNTIME_FLAGS,
  type Me,
  R,
} from "@oa/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeUrlCapture, openUrlCapture } from "../src/capture/store";
import { UrlCaptureModalHost } from "../src/capture/UrlCaptureModal";
import { CreateArtifactMenu } from "../src/library/CreateArtifactMenu";
import { PaletteHost } from "../src/palette/CommandPalette";
import { closePalette, openPalette } from "../src/palette/store";

function makeMe(captureUrlOn: boolean, paletteOn = true): Me {
  return {
    user: {
      id: "u1",
      email: "member@example.org",
      name: "Member",
      role: "member",
      lastSeenAt: null,
    },
    instance: {
      name: "Open Artifacts",
      defaultVisibility: "private",
      appUrl: "http://app.localhost",
      mcpUrl: "http://app.localhost/mcp",
      emailEnabled: false,
      plan: "paid",
      docs: "on",
      update: null,
      features: [],
      hosted: false,
      tier: null,
      signIn: { mode: "access", providers: ["access"] },
    },
    displayName: "Member",
    handle: "member",
    suggestedName: null,
    needsDisplayName: false,
    commentEmail: true,
    nameHiddenAs: null,
    flags: {
      ...DEFAULT_RUNTIME_FLAGS,
      "docs.enabled": true,
      [APP_COMMAND_PALETTE_FLAG]: paletteOn,
      [CAPTURE_URL_FLAG]: captureUrlOn,
    },
    inbox: { needsYou: 0, unreadUpdates: 0, openDecisions: 0 },
    auth: {
      method: "access",
      readOnly: false,
      cap: null,
      expiresAt: null,
    },
    canConnect: true,
    busOn: true,
  };
}

function renderHarness(me: Me, fetchImpl: typeof fetch) {
  vi.stubGlobal(
    "fetch",
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/api/v1/me")) {
        return new Response(JSON.stringify(me), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return fetchImpl(input, init);
    },
  );
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  qc.setQueryData(["me"], me);
  const rootRoute = createRootRoute({
    component: () => (
      <>
        <CreateArtifactMenu
          trigger="header"
          docs="on"
          canCreateArtifacts
          canCreateFolder
          onUploadFiles={() => {}}
          onNewFolder={() => {}}
        />
        <PaletteHost />
        <UrlCaptureModalHost />
      </>
    ),
  });
  const router = createRouter({
    routeTree: rootRoute,
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  return render(
    <QueryClientProvider client={qc}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  localStorage.setItem("oa:shortcuts", "on");
});

afterEach(() => {
  localStorage.removeItem("oa:shortcuts");
  closeUrlCapture();
  closePalette();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("URL Quick Capture UI (#5722)", () => {
  it("hides From URL from + New and Cmd+K and makes zero capture API calls when capture.url is off", async () => {
    const fetchSpy = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/api/v1/artifacts")) {
        return new Response(JSON.stringify({ items: [], nextCursor: null }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/api/v1/folders")) {
        return new Response(JSON.stringify({ items: [], nextCursor: null }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("{}", {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    renderHarness(makeMe(false, true), fetchSpy);

    const newBtn = await screen.findByRole("button", { name: /New/i });
    fireEvent.click(newBtn);
    expect(await screen.findByText("Slides")).toBeTruthy();
    expect(screen.queryByText("From URL")).toBeNull();
    expect(screen.queryByText("Capture")).toBeNull();

    await waitFor(() => {
      act(() => {
        expect(openPalette()).toBe(true);
      });
    });
    expect(
      await screen.findByRole("dialog", { name: "Command palette" }),
    ).toBeTruthy();
    expect(screen.queryByText("Save from URL")).toBeNull();

    // Even if someone calls openUrlCapture programmatically, modal stays closed.
    act(() => openUrlCapture());
    expect(screen.queryByTestId("url-capture-dialog")).toBeNull();

    const captureCalls = fetchSpy.mock.calls.filter(([u]) =>
      String(u).includes(R.captureUrl),
    );
    expect(captureCalls).toHaveLength(0);
  });

  it("opens from + New -> From URL, validates input, saves privately, and shows saved state", async () => {
    let savedBody: unknown = null;
    const fetchSpy = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes(R.captureUrlPreview) && init?.method === "POST") {
          return new Response(
            JSON.stringify({
              sourceUrl: "https://example.org/field-notes",
              sourceDomain: "example.org",
              title: "A quieter way to launch",
              author: "Maya Chen",
              kind: "page",
            }),
            {
              status: 200,
              headers: { "content-type": "application/json" },
            },
          );
        }
        if (url.includes(R.captureUrl) && init?.method === "POST") {
          savedBody = JSON.parse(String(init.body ?? "{}"));
          return new Response(
            JSON.stringify({
              id: "art_12345",
              url: "http://app.localhost/a/art_12345",
              title: "A quieter way to launch",
              sourceUrl: "https://example.org/field-notes",
              sourceDomain: "example.org",
              author: "Maya Chen",
              publishedAt: "2026-12-15",
              capturedAt: "2026-12-25T05:00:00.000Z",
              folderId: "fld_cap",
              folderName: "Captures",
              visibility: "private",
            }),
            {
              status: 201,
              headers: { "content-type": "application/json" },
            },
          );
        }
        if (url.includes("/api/v1/folders")) {
          return new Response(JSON.stringify({ items: [], nextCursor: null }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ items: [], nextCursor: null }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    );

    renderHarness(makeMe(true, true), fetchSpy);

    fireEvent.click(await screen.findByRole("button", { name: /New/i }));
    const captureItem = await screen.findByText("From URL");
    expect(screen.getByText("Save an article or PDF")).toBeTruthy();
    fireEvent.click(captureItem);

    const dialog = await screen.findByTestId("url-capture-dialog");
    expect(dialog).toBeTruthy();

    const input = screen.getByLabelText("Page URL") as HTMLInputElement;
    // Client-side validation rejects non-HTTP schemes.
    fireEvent.change(input, { target: { value: "javascript:alert(1)" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(
      await screen.findByText("Enter a complete public HTTP or HTTPS link."),
    ).toBeTruthy();

    // Valid URL fetches preview card and saves cleanly with Captures default (folderId omitted).
    fireEvent.change(input, {
      target: { value: "https://example.org/field-notes" },
    });
    const previewCard = await screen.findByTestId("url-capture-preview");
    expect(previewCard.textContent).toContain("A quieter way to launch");
    expect(previewCard.textContent).toContain("example.org · Maya Chen");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    expect(await screen.findByTestId("url-capture-saved")).toBeTruthy();
    expect(screen.getByText("Saved to Captures")).toBeTruthy();
    expect(screen.getByText("A quieter way to launch")).toBeTruthy();
    expect(savedBody).toEqual({ url: "https://example.org/field-notes" });
  });

  it("opens from Cmd+K palette and surfaces SSRF errors cleanly", async () => {
    const fetchSpy = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes(R.captureUrlPreview) && init?.method === "POST") {
          return new Response(
            JSON.stringify({
              sourceUrl: "https://example.org/field-notes",
              sourceDomain: "example.org",
              title: "A quieter way to launch",
              author: "Maya Chen",
              kind: "page",
            }),
            {
              status: 200,
              headers: { "content-type": "application/json" },
            },
          );
        }
        if (url.includes(R.captureUrl) && init?.method === "POST") {
          return new Response(
            JSON.stringify({
              error: {
                code: "ssrf_blocked",
                message: "This network address is not allowed.",
              },
            }),
            {
              status: 400,
              headers: { "content-type": "application/json" },
            },
          );
        }
        return new Response(JSON.stringify({ items: [], nextCursor: null }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    );

    renderHarness(makeMe(true, true), fetchSpy);

    await waitFor(() => {
      act(() => {
        expect(openPalette()).toBe(true);
      });
    });
    const cmdOption = await screen.findByText("Save from URL");
    fireEvent.click(cmdOption);

    const input = (await screen.findByLabelText(
      "Page URL",
    )) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "http://127.0.0.1/admin" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain(
        "This address cannot be fetched.",
      );
    });
  });
});
