import { DEFAULT_RUNTIME_FLAGS, R } from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";
import { installHarness, mount, server } from "./harness";

installHarness();

describe("Read-only API keys in Settings > Connections (#3997)", () => {
  it("hides the scope picker when auth.readonly_tokens is off", async () => {
    mount("/settings/connections");
    fireEvent.click(
      await screen.findByRole("button", { name: "Create token" }),
    );
    await screen.findByRole("dialog", { name: "Create token" });
    expect(screen.queryByRole("radio", { name: "Read only" })).toBeNull();
    expect(screen.queryByRole("radio", { name: "Full access" })).toBeNull();
  });

  it("shows scope picker when auth.readonly_tokens is on, creates a read-only token, and displays a Read only badge", async () => {
    server.use(
      http.get(`*${R.me}`, () =>
        HttpResponse.json({
          ...fixtures.me,
          flags: { ...DEFAULT_RUNTIME_FLAGS, "auth.readonly_tokens": true },
        }),
      ),
    );
    const bodies: unknown[] = [];
    server.use(
      http.post(`*${R.tokens}`, async ({ request }) => {
        const b = (await request.json()) as { label: string; scope?: string };
        bodies.push(b);
        return HttpResponse.json(
          {
            id: "tok_ro_1",
            label: b.label,
            createdAt: new Date().toISOString(),
            lastUsedAt: null,
            versionsPublished: 0,
            githubReads: false,
            scope: b.scope ?? "full",
            token: "oa_pat_readonly_test_secret_1234567890",
          },
          { status: 201 },
        );
      }),
      http.get(`*${R.tokens}`, () =>
        HttpResponse.json([
          {
            id: "tok_ro_1",
            label: "CI reader",
            createdAt: new Date().toISOString(),
            lastUsedAt: null,
            versionsPublished: 0,
            githubReads: false,
            scope: "read",
          },
        ]),
      ),
    );

    mount("/settings/connections");
    fireEvent.click(
      await screen.findByRole("button", { name: "Create token" }),
    );
    await screen.findByRole("dialog", { name: "Create token" });

    const fullRadio = screen.getByRole("radio", { name: "Full access" });
    const roRadio = screen.getByRole("radio", { name: "Read only" });
    expect(fullRadio.getAttribute("aria-checked")).toBe("true");
    expect(roRadio.getAttribute("aria-checked")).toBe("false");

    fireEvent.click(roRadio);
    expect(roRadio.getAttribute("aria-checked")).toBe("true");

    fireEvent.change(screen.getByLabelText("Label"), {
      target: { value: "CI reader" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create" }));

    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(bodies[0]).toEqual({ label: "CI reader", scope: "read" });

    await screen.findByText("Token created");
    fireEvent.click(screen.getByRole("button", { name: "Done" }));

    await screen.findByText("CI reader");
    expect(screen.getByText("Read only")).toBeTruthy();
    expect(
      screen.queryByRole("switch", {
        name: /GitHub repo reads for CI reader/i,
      }),
    ).toBeNull();
  });
});
