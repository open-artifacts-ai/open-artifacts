// open-artifacts-cloud#862 Slice 3: Settings > Plan & Invites and the Library
// invite strip, behind billing.referral_invites, for the hosted owner only.
// Design of Record zM5vcdAGCiDCTQP8 v1.
import { type Me, REFERRAL_INVITES_FLAG, type ReferralsView } from "@oa/shared";
import {
  REFERRALS_EMPTY,
  REFERRALS_MAXED,
  REFERRALS_PARTIAL,
} from "@oa/shared/mocks";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { statLine, stepText } from "../src/settings/Invites";
import {
  calls,
  findVisibleToast,
  installHarness,
  mountHosted,
} from "./harness";

vi.mock("../src/viewer/bridge", () => ({
  createBridge: () => ({
    dispose: vi.fn(),
    requestThumbnail: vi.fn(),
    setTheme: vi.fn(),
    setArtifact: vi.fn(),
  }),
}));

installHarness();

globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as unknown as typeof ResizeObserver;

const writeText = vi.fn(async (_: string) => {});
Object.defineProperty(navigator, "clipboard", {
  value: { writeText },
  configurable: true,
});

const flagOn =
  (role: Me["user"]["role"] = "owner") =>
  (m: Me) => ({
    ...m,
    user: { ...m.user, role },
    flags: { ...m.flags, [REFERRAL_INVITES_FLAG]: true },
  });

const plan = (
  referrals: ReferralsView | "down" | undefined,
  me: (m: Me) => Me = flagOn(),
  extra: Record<string, unknown> = {},
) => mountHosted("/settings/plan", { referrals, ...extra }, me);

/** The hero once the list (or its error) answered, not the loading state. */
const hero = async () => {
  const h = (
    await screen.findByText("Invite friends to Open Artifacts")
  ).closest(".oa-ref-hero") as HTMLElement;
  await waitFor(() => expect(h.closest("[aria-busy]")).toBeNull());
  return h;
};

const dots = (root: ParentNode) =>
  [...root.querySelectorAll(".oa-ref-dot")].map((d) =>
    d.getAttribute("data-state"),
  );

describe("helpers", () => {
  it("stat line counts the platform's slots, joins and earned months", () => {
    expect(statLine(REFERRALS_PARTIAL)).toBe(
      "1 of 6 invites left · 3 joined · 2 free months earned",
    );
    expect(statLine(REFERRALS_EMPTY)).toBe(
      "6 of 6 invites left · 0 joined · 0 free months earned",
    );
    expect(statLine(REFERRALS_MAXED)).toBe(
      "0 of 6 invites left · 6 joined · 5 free months earned",
    );
  });
  it("words the first step", () => {
    expect(stepText("published_artifact")).toBe("published first artifact");
    expect(stepText("connected_agent")).toBe("connected an agent");
    expect(stepText("publish")).toBe("published first artifact");
    expect(stepText("agent")).toBe("connected an agent");
    expect(stepText(null)).toBe("took a first step");
  });
});

describe("flag off", () => {
  it("shows the plain Plan and billing page and tab, no invites, and never asks for them", async () => {
    const seen = calls();
    mountHosted("/settings/plan", { referrals: REFERRALS_PARTIAL });
    await screen.findByText("Plan and billing", {
      selector: "[data-slot=card-title], h2, h3, div",
    });
    const nav = screen.getByRole("navigation", { name: "Settings sections" });
    expect(
      within(nav).getByRole("link", { name: "Plan and billing" }),
    ).toBeTruthy();
    expect(screen.queryByText("Invite friends to Open Artifacts")).toBeNull();
    expect(seen.some((c) => c.path.includes("/api/v1/referrals"))).toBe(false);
  });

  it("shows no Library strip", async () => {
    const seen = calls();
    mountHosted("/", { referrals: REFERRALS_PARTIAL });
    await screen.findByRole("heading", { name: "Library" });
    expect(screen.queryByText("Invite friends, earn free months")).toBeNull();
    expect(seen.some((c) => c.path.includes("/api/v1/referrals"))).toBe(false);
  });
});

describe("flag on, owner", () => {
  it("renames the tab and draws the partial state: banked pill, dots, rows and ledger", async () => {
    plan(REFERRALS_PARTIAL);
    const h = await hero();
    const nav = screen.getByRole("navigation", { name: "Settings sections" });
    expect(
      within(nav).getByRole("link", { name: "Plan & Invites" }),
    ).toBeTruthy();
    expect(await screen.findByText("2 free months banked")).toBeTruthy();
    // Earned (green) first, then joined (pending), then open slots.
    expect(dots(h)).toEqual([
      "earned",
      "earned",
      "joined",
      "open",
      "open",
      "open",
    ]);
    expect(
      within(h).getByText(
        "1 of 6 invites left · 3 joined · 2 free months earned",
      ),
    ).toBeTruthy();
    // The newest unused link invite is the one shown and copied.
    expect(
      within(h).getByText("open-artifacts.com/i/OA-7K4M-9P2Q"),
    ).toBeTruthy();
    const list = screen.getByRole("list", { name: "Your invites" });
    const rows = within(list).getAllByRole("listitem");
    expect(rows.map((r) => r.getAttribute("data-state"))).toEqual([
      "unused",
      "unused",
      "joined",
      "earned",
      "earned",
      "revoked",
    ]);
    expect(rows[1]?.textContent).toContain("ana@studio.io");
    expect(rows[1]?.textContent).toContain("invited Dec 3 · link not used yet");
    expect(rows[2]?.textContent).toContain("Pending first step");
    expect(rows[3]?.textContent).toContain(
      "joined Dec 4 · published first artifact",
    );
    expect(rows[3]?.textContent).toContain("+1 month");
    expect(rows[4]?.textContent).toContain("connected an agent");
    expect(rows[5]?.textContent).toContain("Revoked");
    // Revoke only on unused rows.
    expect(
      within(list).getAllByRole("button", { name: /Revoke invite/ }),
    ).toHaveLength(2);
    const ledger = screen.getByRole("list", { name: "Earned free months" });
    expect(within(ledger).getAllByRole("listitem")).toHaveLength(2);
    expect(ledger.textContent).toContain(
      "+1 free month · sam@rivera.dev qualified",
    );
    expect(ledger.textContent).toContain("Banked · next bill");
    // With billing present there is no "payments aren't open" line.
    expect(screen.queryByText(/Payments are not open yet/)).toBeNull();
  });

  it("puts invites under the plan card and above the plan comparison", async () => {
    plan(REFERRALS_PARTIAL);
    const h = await hero();
    const card = document.getElementById("plan-card") as HTMLElement;
    expect(card).toBeTruthy();
    expect(
      card.compareDocumentPosition(h) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    const compare = screen.getByRole("region", { name: "Compare plans" });
    expect(
      h.compareDocumentPosition(compare) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("the empty state: six open dots, no link yet, empty lists", async () => {
    plan(REFERRALS_EMPTY);
    const h = await hero();
    expect(dots(h)).toEqual(Array(6).fill("open"));
    expect(h.querySelector(".oa-ref-link")).toBeNull();
    expect(
      screen.getByText(
        "No invites yet. Copy your link or invite someone by email.",
      ),
    ).toBeTruthy();
    expect(screen.getByText(/None yet\. You earn one/)).toBeTruthy();
    expect(screen.getByText("0 free months banked")).toBeTruthy();
  });

  it("copy makes a link invite when there is none, then copies its link", async () => {
    const seen = calls("POST");
    writeText.mockClear();
    plan(REFERRALS_EMPTY);
    const h = await hero();
    fireEvent.click(
      within(h).getByRole("button", { name: "Copy your invite link" }),
    );
    await findVisibleToast("Invite link copied");
    expect(writeText).toHaveBeenCalledWith(
      expect.stringMatching(/^https:\/\/open-artifacts\.com\/i\/OA-/),
    );
    expect(
      seen.filter((c) => c.path.endsWith("/api/v1/referrals/invites")),
    ).toHaveLength(1);
    await waitFor(() =>
      expect(within(h).getByText(/5 of 6 invites left/)).toBeTruthy(),
    );
    // A second copy reuses it: no second invite.
    fireEvent.click(
      within(h).getByRole("button", { name: "Copy your invite link" }),
    );
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(2));
    expect(
      seen.filter((c) => c.path.endsWith("/api/v1/referrals/invites")),
    ).toHaveLength(1);
  });

  it("copy reuses the existing link invite without asking the server", async () => {
    const seen = calls("POST");
    writeText.mockClear();
    plan(REFERRALS_PARTIAL);
    const h = await hero();
    fireEvent.click(
      within(h).getByRole("button", { name: "Copy your invite link" }),
    );
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith(
        "https://open-artifacts.com/i/OA-7K4M-9P2Q",
      ),
    );
    expect(seen.some((c) => c.path.includes("/referrals"))).toBe(false);
  });

  it("invites by email, then shows the row and clears the field", async () => {
    plan(REFERRALS_EMPTY);
    const h = await hero();
    const box = within(h).getByRole("textbox", {
      name: "Friend email address",
    });
    fireEvent.change(box, { target: { value: "alex@company.com" } });
    fireEvent.click(within(h).getByRole("button", { name: "Invite by email" }));
    await findVisibleToast("Invite sent to alex@company.com");
    const list = screen.getByRole("list", { name: "Your invites" });
    expect(await within(list).findByText("alex@company.com")).toBeTruthy();
    expect((box as HTMLInputElement).value).toBe("");
  });

  it("shows the owner's own mistakes under the field", async () => {
    plan(REFERRALS_PARTIAL);
    const h = await hero();
    const box = within(h).getByRole("textbox", {
      name: "Friend email address",
    });
    fireEvent.change(box, { target: { value: "ana@studio.io" } });
    fireEvent.click(within(h).getByRole("button", { name: "Invite by email" }));
    expect((await within(h).findByRole("alert")).textContent).toBe(
      "You already invited that address.",
    );
    expect(box.getAttribute("aria-invalid")).toBe("true");
    fireEvent.change(box, { target: { value: "not-an-email" } });
    expect(within(h).queryByRole("alert")).toBeNull();
  });

  it("an empty email asks for one and sends nothing", async () => {
    const seen = calls("POST");
    plan(REFERRALS_EMPTY);
    const h = await hero();
    fireEvent.click(within(h).getByRole("button", { name: "Invite by email" }));
    expect((await within(h).findByRole("alert")).textContent).toBe(
      "Enter your friend's email address.",
    );
    expect(seen).toHaveLength(0);
  });

  it("revokes an unused invite and frees its slot", async () => {
    plan(REFERRALS_PARTIAL);
    await hero();
    const list = screen.getByRole("list", { name: "Your invites" });
    fireEvent.click(
      within(list).getByRole("button", { name: "Revoke invite ana@studio.io" }),
    );
    await findVisibleToast("Invite revoked");
    await waitFor(() =>
      expect(screen.getByText(/2 of 6 invites left/)).toBeTruthy(),
    );
    expect(
      within(list).getAllByRole("button", { name: /Revoke invite/ }),
    ).toHaveLength(1);
  });

  it("all six used: copy disabled, no email form, the note says how to free one", async () => {
    plan(REFERRALS_MAXED);
    const h = await hero();
    expect(dots(h)).toEqual([
      "earned",
      "earned",
      "earned",
      "earned",
      "earned",
      "joined",
    ]);
    expect(
      (
        within(h).getByRole("button", {
          name: "Copy your invite link",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    expect(within(h).queryByRole("textbox")).toBeNull();
    expect(
      within(h).getByText(
        "All 6 invites are used. Revoke an unused one to free a slot.",
      ),
    ).toBeTruthy();
    const ledger = screen.getByRole("list", { name: "Earned free months" });
    expect(ledger.textContent).toContain("Used");
    expect(ledger.textContent).toContain("Applied to a bill");
    expect(screen.getByText("4 free months banked")).toBeTruthy();
  });

  it("platform down: the hero says so, offers Try again, and the Library strip stays away", async () => {
    plan("down");
    const h = await hero();
    expect(
      await within(h).findByText(
        "Invites aren't available right now. Try again in a minute.",
      ),
    ).toBeTruthy();
    expect(within(h).getByRole("button", { name: "Try again" })).toBeTruthy();
  });

  it("no billing answer: invites lead and the payments line shows", async () => {
    mountHosted("/settings/plan", { referrals: REFERRALS_PARTIAL }, (m) => ({
      ...flagOn()(m),
      instance: { ...m.instance, billing: undefined },
    }));
    await hero();
    expect(
      screen.getByText("Beta workspace · Payments are not open yet"),
    ).toBeTruthy();
  });

  it("the Library strip: dots, counts, copy and Manage to #invites", async () => {
    writeText.mockClear();
    mountHosted("/", { referrals: REFERRALS_PARTIAL }, flagOn());
    const strip = (
      await screen.findByText("Invite friends, earn free months")
    ).closest(".oa-ref-strip") as HTMLElement;
    expect(dots(strip)).toHaveLength(6);
    expect(strip.textContent).toContain(
      "1 of 6 invites left · 3 joined · 2 free months banked (skip the waitlist + 2 months free for friends)",
    );
    expect(
      within(strip).getByRole("link", { name: "Manage" }).getAttribute("href"),
    ).toBe("/settings/plan#invites");
    fireEvent.click(
      within(strip).getByRole("button", { name: "Copy invite link" }),
    );
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith(
        "https://open-artifacts.com/i/OA-7K4M-9P2Q",
      ),
    );
  });

  it("the Library strip hides while the platform is down", async () => {
    const seen = calls();
    mountHosted("/", { referrals: "down" }, flagOn());
    await screen.findByRole("heading", { name: "Library" });
    await waitFor(() =>
      expect(seen.some((c) => c.path.endsWith("/api/v1/referrals"))).toBe(true),
    );
    expect(screen.queryByText("Invite friends, earn free months")).toBeNull();
  });
});

describe("flag on, not the owner", () => {
  it("an admin sees Plan and billing with no invites and no request", async () => {
    const seen = calls();
    plan(REFERRALS_PARTIAL, flagOn("admin"));
    await screen.findByText("Plan and billing", {
      selector: "[data-slot=card-title], h2, h3, div",
    });
    const nav = screen.getByRole("navigation", { name: "Settings sections" });
    expect(
      within(nav).getByRole("link", { name: "Plan and billing" }),
    ).toBeTruthy();
    expect(screen.queryByText("Invite friends to Open Artifacts")).toBeNull();
    expect(seen.some((c) => c.path.includes("/api/v1/referrals"))).toBe(false);
  });

  it("self-hosted: no invites, even for the owner", async () => {
    const seen = calls();
    mountHosted(
      "/",
      { referrals: REFERRALS_PARTIAL, selfHosted: true },
      flagOn(),
    );
    await screen.findByRole("heading", { name: "Library" });
    expect(screen.queryByText("Invite friends, earn free months")).toBeNull();
    expect(seen.some((c) => c.path.includes("/api/v1/referrals"))).toBe(false);
  });
});
