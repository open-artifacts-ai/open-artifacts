import {
  DEFAULT_RUNTIME_FLAGS,
  R,
  SCOPED_PATS_FLAG,
  type Token,
} from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it, vi } from "vitest";
import { installHarness, mount, server } from "./harness";

installHarness();

function useMeFlags(opts: { scopedPats: boolean; hosted?: boolean }) {
  server.use(
    http.get(`*${R.me}`, () =>
      HttpResponse.json({
        ...fixtures.me,
        instance: {
          ...fixtures.me.instance,
          hosted: opts.hosted ?? false,
        },
        flags: {
          ...DEFAULT_RUNTIME_FLAGS,
          [SCOPED_PATS_FLAG]: opts.scopedPats,
        },
      }),
    ),
  );
}

describe("Scoped PATs Settings UI (#5782)", () => {
  it("keeps the existing Tokens UI untouched when auth.scoped_pats is off", async () => {
    useMeFlags({ scopedPats: false });
    server.use(http.get(`*${R.tokens}`, () => HttpResponse.json([])));
    mount("/settings/connections");
    await screen.findByText(
      /No tokens\. Create one for a script or an agent that can't use OAuth\./,
    );
    expect(screen.queryByText("No tokens yet")).toBeNull();
  });

  it("renders empty state, load error + retry, and creates a scoped token with show-once copy", async () => {
    let failLoad = true;
    const createdTokens: Token[] = [];
    const postBodies: unknown[] = [];

    useMeFlags({ scopedPats: true, hosted: true });
    server.use(
      http.get(`*${R.tokens}`, () => {
        if (failLoad) {
          return HttpResponse.json(
            { error: { code: "internal", message: "boom" } },
            { status: 500 },
          );
        }
        return HttpResponse.json(createdTokens);
      }),
      http.post(`*${R.tokens}`, async ({ request }) => {
        const body = (await request.json()) as {
          label: string;
          scopes: Token["scopes"];
          busRecipient?: string | null;
          expiresAt?: string | null;
        };
        postBodies.push(body);
        const created = {
          id: "tok_sc_1",
          label: body.label,
          createdAt: "2026-12-25T00:00:00.000Z",
          lastUsedAt: null,
          versionsPublished: 0,
          githubReads: false,
          scope: "read" as const,
          scopes: body.scopes,
          busRecipient: body.busRecipient ?? null,
          expiresAt: body.expiresAt ?? null,
          token: "oa_pat_SECRET_ONE_TIME_VALUE_1234567890",
        };
        createdTokens.unshift({
          id: created.id,
          label: created.label,
          createdAt: created.createdAt,
          lastUsedAt: created.lastUsedAt,
          versionsPublished: created.versionsPublished,
          githubReads: created.githubReads,
          scope: created.scope,
          scopes: created.scopes,
          busRecipient: created.busRecipient,
          expiresAt: created.expiresAt,
        });
        return HttpResponse.json(created, { status: 201 });
      }),
      http.get(`*${R.busRoles}`, () =>
        HttpResponse.json({
          live: true,
          roles: [
            {
              id: "r1",
              namespace: "oa",
              name: "Design",
              agentId: "a1",
              holderName: "bear",
              vacant: false,
              lastHolderName: null,
              freedAt: null,
              setAt: "2026-12-25T00:00:00.000Z",
            },
          ],
          proposals: [],
        }),
      ),
      http.get(`*${R.busAgents}`, () => HttpResponse.json({ agents: [] })),
    );

    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    mount("/settings/connections");
    await screen.findByText("Couldn’t load tokens.");
    failLoad = false;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await screen.findByText("No tokens yet");

    const createBtn = screen.getByRole("button", { name: "Create token" });
    createBtn.focus();
    fireEvent.click(createBtn);
    const dialog = await screen.findByRole("dialog", { name: "Create token" });
    const labelInput = within(dialog).getByLabelText("Label");
    expect(document.activeElement).toBe(labelInput);
    fireEvent.change(labelInput, { target: { value: "Release updates" } });
    const submit = within(dialog).getByRole("button", { name: "Create token" });
    expect((submit as HTMLButtonElement).disabled).toBe(true);
    expect(within(dialog).getByText("0 of 6 selected")).toBeTruthy();

    fireEvent.click(within(dialog).getByLabelText(/Send messages/));
    const recipientSelect =
      await within(dialog).findByLabelText("Message recipient");
    await waitFor(() => {
      expect(
        [...(recipientSelect as HTMLSelectElement).options].some(
          (o) => o.value === "@Design",
        ),
      ).toBe(true);
    });
    fireEvent.change(recipientSelect, { target: { value: "@Design" } });
    expect(within(dialog).getByText("1 of 6 selected")).toBeTruthy();

    fireEvent.change(within(dialog).getByLabelText(/Expiration/), {
      target: { value: "7" },
    });
    expect((submit as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(submit);

    await screen.findByText("Copy this token now. You won’t see it again.");
    const copyBtn = screen.getByRole("button", { name: "Copy token" });
    expect(document.activeElement).toBe(copyBtn);
    expect(postBodies[0]).toMatchObject({
      label: "Release updates",
      scopes: ["bus:send"],
      busRecipient: "@Design",
    });
    fireEvent.click(copyBtn);
    await screen.findByText("Copied");
    expect(writeText).toHaveBeenCalledWith(
      "oa_pat_SECRET_ONE_TIME_VALUE_1234567890",
    );

    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    await waitFor(() => {
      expect(
        screen.queryByText("oa_pat_SECRET_ONE_TIME_VALUE_1234567890"),
      ).toBeNull();
    });
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Create token" }),
    );
    await screen.findByText("Release updates");
    expect(screen.getByText("Send messages to @Design")).toBeTruthy();
  });

  it("handles expiring/expired badges, missing pinned recipient on Recreate, and revoke refusal/success", async () => {
    const soon = new Date(Date.now() + 2 * 86_400_000).toISOString();
    const expired = new Date(Date.now() - 2 * 86_400_000).toISOString();
    let list: Token[] = [
      {
        id: "t1",
        label: "Alert key",
        createdAt: "2026-12-01T00:00:00.000Z",
        lastUsedAt: null,
        scope: "read",
        scopes: ["bus:send"],
        busRecipient: "@GoneRole",
        expiresAt: soon,
      },
      {
        id: "t2",
        label: "Old key",
        createdAt: "2026-11-01T00:00:00.000Z",
        lastUsedAt: null,
        scope: "read",
        scopes: ["artifacts:read"],
        expiresAt: expired,
      },
      {
        id: "t3",
        label: "Legacy full",
        createdAt: "2026-10-01T00:00:00.000Z",
        lastUsedAt: null,
        scope: "full",
        githubReads: false,
      },
    ];
    let refuseDelete = true;

    useMeFlags({ scopedPats: true, hosted: false });
    server.use(
      http.get(`*${R.tokens}`, () => HttpResponse.json(list)),
      http.delete(`*${R.tokens}/:id`, ({ params }) => {
        if (refuseDelete) {
          return HttpResponse.json(
            { error: { code: "forbidden", message: "refused" } },
            { status: 403 },
          );
        }
        list = list.filter((t) => t.id !== params.id);
        return new HttpResponse(null, { status: 204 });
      }),
      http.get(`*${R.busRoles}`, () =>
        HttpResponse.json({ live: true, roles: [], proposals: [] }),
      ),
      http.get(`*${R.busAgents}`, () => HttpResponse.json({ agents: [] })),
    );

    mount("/settings/connections");
    await screen.findByText("Alert key");
    expect(screen.getByText("Expires in 2 days")).toBeTruthy();
    expect(screen.getByText("Expired")).toBeTruthy();
    expect(
      screen.getByRole("switch", { name: "GitHub repo reads for Legacy full" }),
    ).toBeTruthy();

    const detailsBtn = screen.getByRole("button", { name: "Details" });
    detailsBtn.focus();
    fireEvent.click(detailsBtn);
    const detailsDialog = await screen.findByRole("dialog", {
      name: "Token details",
    });
    const doneBtn = within(detailsDialog).getByRole("button", { name: "Done" });
    expect(document.activeElement).toBe(doneBtn);
    fireEvent.click(doneBtn);
    expect(document.activeElement).toBe(detailsBtn);

    const recreateBtn = screen.getAllByRole("button", { name: "Recreate" })[0];
    recreateBtn.focus();
    fireEvent.click(recreateBtn);
    const recreateDialog = await screen.findByRole("dialog", {
      name: "Recreate token",
    });
    expect(document.activeElement).toBe(
      within(recreateDialog).getByLabelText("Label"),
    );
    await within(recreateDialog).findByText(
      "This recipient is no longer available. Choose another recipient.",
    );
    expect(
      (
        within(recreateDialog).getByRole("button", {
          name: "Create token",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    fireEvent.click(
      within(recreateDialog).getByRole("button", { name: "Cancel" }),
    );
    expect(document.activeElement).toBe(recreateBtn);

    const revokeBtn = screen.getByRole("button", { name: "Revoke Alert key" });
    revokeBtn.focus();
    fireEvent.click(revokeBtn);
    await screen.findByText("Revoke token?");
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Cancel" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Revoke token" }));
    await screen.findByText(
      "The server refused revocation. This token is still active.",
    );
    refuseDelete = false;
    fireEvent.click(screen.getByRole("button", { name: "Revoke token" }));
    await screen.findByText("Revoked “Alert key”. Access removed.");
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Create token" }),
    );
  });
});
