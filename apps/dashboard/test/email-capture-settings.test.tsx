// #5725 Slice 2: Email-to-Artifact Settings UI tests (behind `capture.email`).
// Covers flag off/on, guest/capped gating, loading/error/retry, unprovisioned
// state, enable/disable optimistic toggle + rollback, copy + clipboard failure,
// rotate confirmation (no spoofed address while pending + error handling),
// sender policy confirmation + optimistic toggle + rollback, copy hygiene, and
// hosted vs self-hosted rendering. Zero sleeps.

import {
  CAPTURE_EMAIL_FLAG,
  DEFAULT_RUNTIME_FLAGS,
  type EmailCaptureConfig,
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
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CONNECTIONS_INTRO } from "../src/settings/Agents";
import { installHarness, mount, server } from "./harness";

installHarness();

const ADDR_1 = "capture+a2b3c4d5e6f7g2h3i4j5k6l7m2n3o4p5@hq.open-artifacts.app";
const ADDR_2 = "capture+z7y6x5w4v3u2t7s6r5q4p3o2n7m6l5k4@hq.open-artifacts.app";

const makeMe = ({
  flagOn,
  hosted = true,
  role = "member",
  cap = null,
  method = "google",
}: {
  flagOn: boolean;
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
    hosted,
  },
  flags: {
    ...DEFAULT_RUNTIME_FLAGS,
    [CAPTURE_EMAIL_FLAG]: flagOn,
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

function setupServer({
  me,
  initial,
  onGet,
  onPut,
  onRotate,
}: {
  me: Me;
  initial?: EmailCaptureConfig;
  onGet?: () => Promise<Response> | Response;
  onPut?: (body: unknown) => Promise<Response> | Response;
  onRotate?: () => Promise<Response> | Response;
}) {
  server.use(...createHandlers({ bus: true }));
  server.use(
    http.get("*/api/v1/me", () => HttpResponse.json(me)),
    http.get(`*${R.captureEmail}`, async () => {
      if (onGet) return onGet();
      return HttpResponse.json(
        initial ?? {
          enabled: true,
          address: ADDR_1,
          senderPolicy: "own_email_only",
          rotatedAt: "2026-12-24T12:00:00.000Z",
        },
      );
    }),
    http.put(`*${R.captureEmail}`, async ({ request }) => {
      const body = await request.json();
      if (onPut) return onPut(body);
      return HttpResponse.json({
        enabled: true,
        address: ADDR_1,
        senderPolicy: "own_email_only",
        rotatedAt: "2026-12-24T12:00:00.000Z",
        ...(body as Partial<EmailCaptureConfig>),
      });
    }),
    http.post(`*${R.captureEmailRotate}`, async () => {
      if (onRotate) return onRotate();
      return HttpResponse.json({
        enabled: true,
        address: ADDR_2,
        senderPolicy: "own_email_only",
        rotatedAt: "2026-12-25T00:00:00.000Z",
      });
    }),
  );
}

beforeEach(() => {
  vi.restoreAllMocks();
});

describe("EmailCaptureCard (#5725 Slice 2)", () => {
  it("renders nothing and makes zero API calls when capture.email flag is off", async () => {
    const getSpy = vi.fn(() =>
      HttpResponse.json({
        enabled: true,
        address: ADDR_1,
        senderPolicy: "own_email_only",
        rotatedAt: "2026-12-24T12:00:00.000Z",
      }),
    );
    setupServer({
      me: makeMe({ flagOn: false }),
      onGet: getSpy,
    });

    mount("/settings/connections");
    expect(await screen.findByText(CONNECTIONS_INTRO)).toBeInTheDocument();
    expect(
      screen.queryByRole("heading", { name: "Email capture" }),
    ).not.toBeInTheDocument();
    expect(screen.queryByText(ADDR_1)).not.toBeInTheDocument();
    expect(getSpy).not.toHaveBeenCalled();
  });

  it("renders nothing and makes zero API calls for capped callers even when flag is on", async () => {
    const getSpy = vi.fn(() =>
      HttpResponse.json({
        enabled: true,
        address: ADDR_1,
        senderPolicy: "own_email_only",
        rotatedAt: "2026-12-24T12:00:00.000Z",
      }),
    );
    setupServer({
      me: makeMe({ flagOn: true, cap: "plan" }),
      onGet: getSpy,
    });

    mount("/settings/connections");
    expect(await screen.findByText(CONNECTIONS_INTRO)).toBeInTheDocument();
    expect(
      screen.queryByRole("heading", { name: "Email capture" }),
    ).not.toBeInTheDocument();
    expect(getSpy).not.toHaveBeenCalled();
  });

  it("renders nothing and makes zero API calls for guests even when flag is on", async () => {
    const getSpy = vi.fn(() =>
      HttpResponse.json({
        enabled: true,
        address: ADDR_1,
        senderPolicy: "own_email_only",
        rotatedAt: "2026-12-24T12:00:00.000Z",
      }),
    );
    setupServer({
      me: makeMe({ flagOn: true, role: "guest" }),
      onGet: getSpy,
    });

    mount("/settings/connections");
    await waitFor(() =>
      expect(
        screen.queryByRole("heading", { name: "Email capture" }),
      ).not.toBeInTheDocument(),
    );
    expect(getSpy).not.toHaveBeenCalled();
  });

  it("renders nothing and makes zero API calls for PAT callers even when flag is on", async () => {
    const getSpy = vi.fn(() =>
      HttpResponse.json({
        enabled: true,
        address: ADDR_1,
        senderPolicy: "own_email_only",
        rotatedAt: "2026-12-24T12:00:00.000Z",
      }),
    );
    setupServer({
      me: makeMe({ flagOn: true, method: "pat" }),
      onGet: getSpy,
    });

    mount("/settings/connections");
    expect(await screen.findByText(CONNECTIONS_INTRO)).toBeInTheDocument();
    expect(
      screen.queryByRole("heading", { name: "Email capture" }),
    ).not.toBeInTheDocument();
    expect(getSpy).not.toHaveBeenCalled();
  });

  it.each([403, 404] as const)(
    "fails closed and hides the card when GET returns %s",
    async (status) => {
      setupServer({
        me: makeMe({ flagOn: true }),
        onGet: () =>
          HttpResponse.json(
            {
              error: {
                code: status === 404 ? "not_found" : "forbidden",
                message: "Unavailable",
              },
            },
            { status },
          ),
      });

      mount("/settings/connections");
      expect(await screen.findByText(CONNECTIONS_INTRO)).toBeInTheDocument();
      await waitFor(() =>
        expect(
          screen.queryByRole("region", { name: "Email capture" }),
        ).not.toBeInTheDocument(),
      );
      expect(
        screen.queryByRole("button", { name: "Retry" }),
      ).not.toBeInTheDocument();
    },
  );

  it("renders loading state then error with working Retry", async () => {
    const gate = deferred<Response>();
    let attempt = 0;
    setupServer({
      me: makeMe({ flagOn: true }),
      onGet: () => {
        attempt += 1;
        if (attempt === 1) return gate.promise;
        return HttpResponse.json({
          enabled: true,
          address: ADDR_1,
          senderPolicy: "own_email_only",
          rotatedAt: "2026-12-24T12:00:00.000Z",
        });
      },
    });

    mount("/settings/connections");
    const section = await screen.findByRole("region", {
      name: "Email capture",
    });
    expect(
      within(section).getByText("Loading email capture settings..."),
    ).toBeInTheDocument();

    gate.resolve(
      HttpResponse.json(
        { error: { code: "internal", message: "Boom" } },
        { status: 500 },
      ),
    );
    expect(
      await within(section).findByText("Couldn't load email capture settings."),
    ).toBeInTheDocument();

    fireEvent.click(within(section).getByRole("button", { name: "Retry" }));
    expect(await within(section).findByText(ADDR_1)).toBeInTheDocument();
    expect(attempt).toBe(2);
  });

  it.each([
    ["hosted", true],
    ["self-hosted", false],
  ] as const)(
    "renders cleanly with identical copy hygiene in %s mode",
    async (_label, hosted) => {
      setupServer({
        me: makeMe({ flagOn: true, hosted }),
        initial: {
          enabled: true,
          address: ADDR_1,
          senderPolicy: "own_email_only",
          rotatedAt: "2026-12-24T12:00:00.000Z",
        },
      });

      mount("/settings/connections");
      const section = await screen.findByRole("region", {
        name: "Email capture",
      });
      expect(await within(section).findByText(ADDR_1)).toBeInTheDocument();
      expect(
        within(section).getByRole("switch", { name: "Receive email" }),
      ).toHaveAttribute("aria-checked", "true");
      expect(
        within(section).getByRole("switch", { name: "Allow any sender" }),
      ).toHaveAttribute("aria-checked", "false");
      expect(
        within(section).getByText(
          "Messages and attachments save to Captures by default. Only you can read them. No AI credits used.",
        ),
      ).toBeInTheDocument();
      expect(
        within(section).getByText(
          "Only mail from your verified address is accepted.",
        ),
      ).toBeInTheDocument();

      // Copy hygiene: zero em dashes, zero infra vendor names.
      const text = section.textContent ?? "";
      expect(text).not.toContain("—");
      expect(text).not.toMatch(/cloudflare|email routing|workers|d1|r2/i);
    },
  );

  it("handles unprovisioned state and enables without spoofing an address", async () => {
    const putGate = deferred<Response>();
    setupServer({
      me: makeMe({ flagOn: true }),
      initial: {
        enabled: false,
        address: null,
        senderPolicy: "own_email_only",
        rotatedAt: null,
      },
      onPut: () => putGate.promise,
    });

    mount("/settings/connections");
    const section = await screen.findByRole("region", {
      name: "Email capture",
    });
    const toggle = await within(section).findByRole("switch", {
      name: "Receive email",
    });
    expect(toggle).toHaveAttribute("aria-checked", "false");
    expect(
      within(section).queryByText("Personal capture address"),
    ).not.toBeInTheDocument();

    fireEvent.click(toggle);
    // Optimistically flips ON, never fabricates a capture address.
    await waitFor(() => expect(toggle).toHaveAttribute("aria-checked", "true"));
    expect(
      within(section).getByText("Creating your capture address..."),
    ).toBeInTheDocument();
    expect(
      within(section).queryByTestId("email-capture-address"),
    ).not.toBeInTheDocument();
    expect(
      within(section).getByRole("switch", { name: "Allow any sender" }),
    ).toBeDisabled();

    putGate.resolve(
      HttpResponse.json({
        enabled: true,
        address: ADDR_1,
        senderPolicy: "own_email_only",
        rotatedAt: "2026-12-25T00:00:00.000Z",
      }),
    );
    expect(await within(section).findByText(ADDR_1)).toBeInTheDocument();
  });

  it("copies capture address and handles clipboard rejection cleanly", async () => {
    const writeText = vi.fn().mockResolvedValueOnce(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    setupServer({ me: makeMe({ flagOn: true }) });

    mount("/settings/connections");
    const section = await screen.findByRole("region", {
      name: "Email capture",
    });
    await within(section).findByText(ADDR_1);

    fireEvent.click(
      within(section).getByRole("button", { name: "Copy address" }),
    );
    expect(writeText).toHaveBeenCalledWith(ADDR_1);
    expect(
      await within(section).findByText("Address copied."),
    ).toBeInTheDocument();
    expect(
      within(section).getByRole("button", { name: "Copied" }),
    ).toBeInTheDocument();

    writeText.mockRejectedValueOnce(new Error("denied"));
    fireEvent.click(within(section).getByRole("button", { name: "Copied" }));
    expect(
      await within(section).findByText("Select the address above to copy it."),
    ).toBeInTheDocument();
  });

  it("confirms rotation without spoofing the new address and handles errors", async () => {
    const rotateGate = deferred<Response>();
    let callsCount = 0;
    setupServer({
      me: makeMe({ flagOn: true }),
      onRotate: () => {
        callsCount += 1;
        return rotateGate.promise;
      },
    });

    mount("/settings/connections");
    const section = await screen.findByRole("region", {
      name: "Email capture",
    });
    await within(section).findByText(ADDR_1);

    // Open confirm box and Cancel: no API request.
    fireEvent.click(
      within(section).getByRole("button", { name: "Rotate address" }),
    );
    const confirm = within(section).getByRole("group", {
      name: "Confirm address rotation",
    });
    expect(
      within(confirm).getByText("Replace this address?"),
    ).toBeInTheDocument();
    fireEvent.click(within(confirm).getByRole("button", { name: "Cancel" }));
    expect(callsCount).toBe(0);
    expect(
      within(section).queryByText("Replace this address?"),
    ).not.toBeInTheDocument();

    // Open confirm box and confirm: old address remains visible until server responds.
    fireEvent.click(
      within(section).getByRole("button", { name: "Rotate address" }),
    );
    const confirm2 = within(section).getByRole("group", {
      name: "Confirm address rotation",
    });
    fireEvent.click(
      within(confirm2).getByRole("button", { name: "Rotate address" }),
    );
    expect(
      await within(confirm2).findByRole("button", { name: "Replacing..." }),
    ).toBeDisabled();
    expect(
      within(section).getByTestId("email-capture-address"),
    ).toHaveTextContent(ADDR_1);

    rotateGate.resolve(
      HttpResponse.json({
        enabled: true,
        address: ADDR_2,
        senderPolicy: "own_email_only",
        rotatedAt: "2026-12-25T01:00:00.000Z",
      }),
    );
    expect(await within(section).findByText(ADDR_2)).toBeInTheDocument();
    expect(within(section).getByText("Address replaced.")).toBeInTheDocument();
    expect(callsCount).toBe(1);
  });

  it("disables copy and policy controls during rotation and discards stale clipboard writes", async () => {
    const clipboardGate = deferred<void>();
    const rotateGate = deferred<Response>();
    const writeText = vi.fn().mockReturnValueOnce(clipboardGate.promise);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    setupServer({
      me: makeMe({ flagOn: true }),
      onRotate: () => rotateGate.promise,
    });

    mount("/settings/connections");
    const section = await screen.findByRole("region", {
      name: "Email capture",
    });
    await within(section).findByText(ADDR_1);

    fireEvent.click(
      within(section).getByRole("button", { name: "Copy address" }),
    );
    expect(writeText).toHaveBeenCalledWith(ADDR_1);

    fireEvent.click(
      within(section).getByRole("button", { name: "Rotate address" }),
    );
    const confirm = within(section).getByRole("group", {
      name: "Confirm address rotation",
    });
    fireEvent.click(
      within(confirm).getByRole("button", { name: "Rotate address" }),
    );

    expect(
      await within(confirm).findByRole("button", { name: "Replacing..." }),
    ).toBeDisabled();
    expect(
      within(section).getByRole("button", { name: "Copy address" }),
    ).toBeDisabled();
    expect(
      within(section).getByRole("switch", { name: "Allow any sender" }),
    ).toBeDisabled();

    rotateGate.resolve(
      HttpResponse.json({
        enabled: true,
        address: ADDR_2,
        senderPolicy: "own_email_only",
        rotatedAt: "2026-12-25T01:00:00.000Z",
      }),
    );
    expect(await within(section).findByText(ADDR_2)).toBeInTheDocument();
    expect(within(section).getByText("Address replaced.")).toBeInTheDocument();

    await act(async () => {
      clipboardGate.resolve();
      await clipboardGate.promise;
    });
    expect(
      within(section).getByRole("button", { name: "Copy address" }),
    ).toBeInTheDocument();
    expect(
      within(section).queryByRole("button", { name: "Copied" }),
    ).not.toBeInTheDocument();
    expect(
      within(section).queryByText("Address copied."),
    ).not.toBeInTheDocument();
    expect(within(section).getByText("Address replaced.")).toBeInTheDocument();
  });

  it("disables Rotate address while a policy update is pending", async () => {
    const putGate = deferred<Response>();
    setupServer({
      me: makeMe({ flagOn: true }),
      onPut: () => putGate.promise,
    });

    mount("/settings/connections");
    const section = await screen.findByRole("region", {
      name: "Email capture",
    });
    await within(section).findByText(ADDR_1);

    fireEvent.click(
      within(section).getByRole("switch", { name: "Allow any sender" }),
    );
    const confirm = within(section).getByRole("group", {
      name: "Confirm sender policy change",
    });
    fireEvent.click(
      within(confirm).getByRole("button", { name: "Allow any sender" }),
    );

    expect(
      await within(section).findByRole("button", { name: "Rotate address" }),
    ).toBeDisabled();

    putGate.resolve(
      HttpResponse.json({
        enabled: true,
        address: ADDR_1,
        senderPolicy: "any_verified",
        rotatedAt: "2026-12-24T12:00:00.000Z",
      }),
    );
    await waitFor(() =>
      expect(
        within(section).getByRole("button", { name: "Rotate address" }),
      ).not.toBeDisabled(),
    );
  });

  it("keeps the existing address and shows error when rotation fails", async () => {
    setupServer({
      me: makeMe({ flagOn: true }),
      onRotate: () =>
        HttpResponse.json(
          { error: { code: "internal", message: "Rotation failed." } },
          { status: 500 },
        ),
    });

    mount("/settings/connections");
    const section = await screen.findByRole("region", {
      name: "Email capture",
    });
    await within(section).findByText(ADDR_1);

    fireEvent.click(
      within(section).getByRole("button", { name: "Rotate address" }),
    );
    const confirm = within(section).getByRole("group", {
      name: "Confirm address rotation",
    });
    fireEvent.click(
      within(confirm).getByRole("button", { name: "Rotate address" }),
    );

    expect(await within(section).findByRole("alert")).toHaveTextContent(
      "Rotation failed.",
    );
    expect(
      within(section).getByTestId("email-capture-address"),
    ).toHaveTextContent(ADDR_1);
  });

  it("confirms enabling any sender, rolls back on server error, and toggles back off", async () => {
    const failGate = deferred<Response>();
    const payloads: unknown[] = [];
    let attempt = 0;
    setupServer({
      me: makeMe({ flagOn: true }),
      onPut: (body) => {
        payloads.push(body);
        attempt += 1;
        if (attempt === 1) return failGate.promise;
        return HttpResponse.json({
          enabled: true,
          address: ADDR_1,
          senderPolicy:
            (body as { senderPolicy?: string }).senderPolicy ??
            "own_email_only",
          rotatedAt: "2026-12-24T12:00:00.000Z",
        });
      },
    });

    mount("/settings/connections");
    const section = await screen.findByRole("region", {
      name: "Email capture",
    });
    await within(section).findByText(ADDR_1);
    const anyToggle = within(section).getByRole("switch", {
      name: "Allow any sender",
    });

    // Clicking ON opens confirmation, no API request yet.
    fireEvent.click(anyToggle);
    const confirm = within(section).getByRole("group", {
      name: "Confirm sender policy change",
    });
    expect(
      within(confirm).getByText("Allow other senders?"),
    ).toBeInTheDocument();
    expect(payloads).toHaveLength(0);

    // Cancel dismisses without sending a request.
    fireEvent.click(within(confirm).getByRole("button", { name: "Cancel" }));
    expect(payloads).toHaveLength(0);
    expect(anyToggle).toHaveAttribute("aria-checked", "false");

    // Confirm updates optimistically, then rolls back on server error.
    fireEvent.click(anyToggle);
    const confirm2 = within(section).getByRole("group", {
      name: "Confirm sender policy change",
    });
    fireEvent.click(
      within(confirm2).getByRole("button", { name: "Allow any sender" }),
    );
    await waitFor(() =>
      expect(anyToggle).toHaveAttribute("aria-checked", "true"),
    );
    expect(
      within(section).getByText(
        "Anyone with this address can send you captures.",
      ),
    ).toBeInTheDocument();

    failGate.resolve(
      HttpResponse.json(
        { error: { code: "internal", message: "Policy update refused." } },
        { status: 500 },
      ),
    );
    expect(await within(section).findByRole("alert")).toHaveTextContent(
      "Policy update refused.",
    );
    expect(anyToggle).toHaveAttribute("aria-checked", "false");
    expect(
      within(section).getByText(
        "Only mail from your verified address is accepted.",
      ),
    ).toBeInTheDocument();

    // Retry succeeds, then turning OFF sends own_email_only directly.
    fireEvent.click(anyToggle);
    const confirm3 = within(section).getByRole("group", {
      name: "Confirm sender policy change",
    });
    fireEvent.click(
      within(confirm3).getByRole("button", { name: "Allow any sender" }),
    );
    await waitFor(() =>
      expect(anyToggle).toHaveAttribute("aria-checked", "true"),
    );
    fireEvent.click(anyToggle);
    await waitFor(() =>
      expect(anyToggle).toHaveAttribute("aria-checked", "false"),
    );
    expect(payloads).toEqual([
      { senderPolicy: "any_verified" },
      { senderPolicy: "any_verified" },
      { senderPolicy: "own_email_only" },
    ]);
  });

  it("rolls back disable toggle on server error", async () => {
    const putGate = deferred<Response>();
    setupServer({
      me: makeMe({ flagOn: true }),
      onPut: () => putGate.promise,
    });

    mount("/settings/connections");
    const section = await screen.findByRole("region", {
      name: "Email capture",
    });
    await within(section).findByText(ADDR_1);
    const toggle = within(section).getByRole("switch", {
      name: "Receive email",
    });

    fireEvent.click(toggle);
    await waitFor(() =>
      expect(toggle).toHaveAttribute("aria-checked", "false"),
    );
    expect(
      within(section).queryByTestId("email-capture-address"),
    ).not.toBeInTheDocument();

    putGate.resolve(
      HttpResponse.json(
        { error: { code: "internal", message: "Disable failed." } },
        { status: 500 },
      ),
    );
    expect(await within(section).findByRole("alert")).toHaveTextContent(
      "Disable failed.",
    );
    expect(toggle).toHaveAttribute("aria-checked", "true");
    expect(within(section).getByText(ADDR_1)).toBeInTheDocument();
  });
});
