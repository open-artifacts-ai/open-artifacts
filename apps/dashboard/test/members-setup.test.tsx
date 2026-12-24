// #2632 slice 2: the Setup column on Settings, Members (MemberSchema
// `setup`, #2639) and "Copy the setup line".
import { type Me, MemberSchema, R } from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it, vi } from "vitest";
import { shortDate } from "../src/api/memberSetup";
import { installClock, settle } from "./clock";
import { findVisibleToast, installHarness, mountHosted } from "./harness";

installHarness();
installClock();

const me = fixtures.me.user;
const ROWS = [
  {
    id: me.id,
    email: me.email,
    name: me.name,
    role: "owner",
    lastSeenAt: null,
    setup: { state: "set", done: 5 },
  },
  {
    id: "m_sam",
    email: "sam@example.com",
    name: "Sam Ortiz",
    role: "member",
    lastSeenAt: null,
    setup: { state: "partial", done: 3, stalled: "mention" },
  },
  {
    id: "m_priya",
    email: "priya@example.com",
    name: "Priya Shah",
    role: "member",
    lastSeenAt: null,
    setup: {
      state: "partial",
      done: 0,
      stalled: "agent",
      remindedAt: "2026-11-15T10:00:00.000Z",
    },
  },
  {
    id: "m_jon",
    email: "jon@example.com",
    name: "Jon Lee",
    role: "admin",
    lastSeenAt: null,
    setup: { state: "set", done: 5 },
  },
  {
    id: "m_chat",
    email: "chat@example.com",
    name: "Chet Chat",
    role: "member",
    lastSeenAt: null,
    // #2890: never connected the bus: of 3, never held up on named or mention.
    setup: { state: "partial", done: 2, total: 3, stalled: "ask" },
  },
  {
    id: "m_dana",
    email: "dana@example.com",
    name: null,
    role: "member",
    lastSeenAt: null,
    setup: { state: "invited", done: 0 },
  },
  {
    id: "m_ana",
    email: "ana@venue.example",
    name: null,
    role: "guest",
    lastSeenAt: null,
  },
];
const members = () =>
  http.get(`*${R.members}`, ({ request }) =>
    HttpResponse.json(
      new URL(request.url).searchParams.get("status") ? [] : ROWS,
    ),
  );
const as =
  (role: Me["user"]["role"]) =>
  (m: Me): Me => ({ ...m, user: { ...m.user, role } });
const row = async (who: string) =>
  (await screen.findByText(who)).closest("li") as HTMLElement;
const activityCell = (li: HTMLElement) =>
  li.querySelector("[data-activity]") as HTMLElement | null;

describe("activity-only Members status (DoR 9dWcLuQjMfNUJcwh Option A)", () => {
  it("removes the Setup column, fractions, and amber agent warnings", async () => {
    const recent = new Date(Date.now() - 2 * 3600_000).toISOString();
    const rows = http.get(`*${R.members}`, ({ request }) =>
      HttpResponse.json(
        new URL(request.url).searchParams.get("status")
          ? []
          : [
              { ...ROWS[0], lastSeenAt: recent },
              {
                ...ROWS[1],
                lastSeenAt: recent,
                setup: {
                  state: "partial",
                  done: 2,
                  total: 6,
                  stalled: "mention",
                },
              },
              {
                ...ROWS[2],
                lastSeenAt: recent,
                setup: {
                  state: "partial",
                  done: 0,
                  total: 4,
                  stalled: "agent",
                  remindedAt: "2026-11-15T10:00:00.000Z",
                },
              },
              { ...ROWS[3], lastSeenAt: recent },
              {
                ...ROWS[4],
                lastSeenAt: recent,
                setup: {
                  state: "partial",
                  done: 2,
                  total: 3,
                  stalled: "ask",
                },
              },
              ROWS[5],
              ROWS[6],
            ],
      ),
    );
    mountHosted("/settings/members", true, as("owner"), [rows]);
    const sam = await row("Sam Ortiz");
    expect(document.querySelector("[data-setup]")).toBeNull();
    expect(document.body.textContent).not.toMatch(
      /\bof [3456]\b|no agent connected yet|no agent reply yet|nothing published yet|ask not answered yet|no comment yet|Reminded 15 Nov/,
    );
    expect(activityCell(sam)?.textContent).toMatch(/^Active \S.*ago$/);
    expect(activityCell(await row("Priya Shah"))?.textContent).toMatch(
      /^Active \S.*ago$/,
    );
    expect(activityCell(await row("Chet Chat"))?.textContent).toMatch(
      /^Active \S.*ago$/,
    );
    expect(activityCell(await row("Jon Lee"))?.textContent).toMatch(
      /^Active \S.*ago$/,
    );
    const dana = activityCell(await row("dana@example.com"));
    expect(dana?.textContent).toBe("Invited");
    expect(dana?.getAttribute("data-activity")).toBe("invited");
    expect(dana?.className).toContain("text-[var(--oa-accent-fg)]");
    // Guests without lastSeenAt keep "Never logged in", never "Invited".
    const ana = activityCell(await row("ana@venue.example"));
    expect(ana?.textContent).toBe("Never logged in");
    expect(ana?.getAttribute("data-activity")).toBe("activity");
  });

  it("shows Invited before first sign-in and recent activity after sign-in", async () => {
    let signedIn = false;
    const recent = new Date(Date.now() - 48 * 60_000).toISOString();
    const rows = http.get(`*${R.members}`, ({ request }) =>
      HttpResponse.json(
        new URL(request.url).searchParams.get("status")
          ? []
          : [
              { ...ROWS[0], lastSeenAt: recent },
              signedIn
                ? {
                    ...ROWS[5],
                    name: "Dana Kim",
                    lastSeenAt: recent,
                    setup: {
                      state: "partial",
                      done: 0,
                      total: 6,
                      stalled: "agent",
                    },
                  }
                : { ...ROWS[5], name: "Dana Kim" },
            ],
      ),
    );
    mountHosted("/settings/members", true, as("owner"), [rows]);
    const before = activityCell(await row("Dana Kim"));
    expect(before?.textContent).toBe("Invited");
    expect(before?.getAttribute("data-activity")).toBe("invited");

    signedIn = true;
    cleanup();
    mountHosted("/settings/members", true, as("owner"), [rows]);
    const after = activityCell(await row("Dana Kim"));
    expect(after?.textContent).toMatch(/^Active \S.*ago$/);
    expect(after?.getAttribute("data-activity")).toBe("activity");
    expect(document.body.textContent).not.toContain("Invited");
  });

  it("an admin sees activity-only status with no Setup column", async () => {
    mountHosted("/settings/members", true, as("admin"), [members()]);
    expect(activityCell(await row("Sam Ortiz"))).not.toBeNull();
    expect(document.querySelector("[data-setup]")).toBeNull();
  });

  it("a member doesn't see anyone's progress", async () => {
    mountHosted("/settings/members", true, as("member"), [members()]);
    await screen.findByRole("heading", { name: "Settings" });
    await settle(300);
    expect(document.querySelector("[data-setup]")).toBeNull();
    expect(document.body.textContent).not.toContain("no agent reply yet");
  });

  it("shows empty state when there are no members", async () => {
    const empty = http.get(`*${R.members}`, () => HttpResponse.json([]));
    mountHosted("/settings/members", true, as("owner"), [empty]);
    expect(await screen.findByText("No members yet.")).toBeVisible();
    expect(screen.getByText("0 people")).toBeVisible();
  });
});

describe("Copy the setup line", () => {
  const open = async (who: string) => {
    const btn = await screen.findByRole("button", { name: `More for ${who}` });
    fireEvent.pointerDown(btn, { button: 0, ctrlKey: false });
  };

  it("copies the line for someone not set up and says who to send it to", async () => {
    const writeText = vi.fn(async () => {});
    Object.assign(navigator, { clipboard: { writeText } });
    mountHosted("/settings/members", true, as("owner"), [members()]);
    await open("Sam Ortiz");
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "Copy the setup line" }),
    );
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith(
        `Set up Open Artifacts for me: follow ${location.origin}/llms.txt`,
      ),
    );
    await findVisibleToast("Copied. Send it to Sam.");
  });

  it("is on an invited row, not on a set-up one", async () => {
    mountHosted("/settings/members", true, as("owner"), [members()]);
    await open("dana@example.com");
    expect(
      await screen.findByRole("menuitem", { name: "Copy the setup line" }),
    ).toBeTruthy();
    fireEvent.keyDown(document.activeElement ?? document.body, {
      key: "Escape",
    });
    await open("Jon Lee");
    await screen.findByRole("menuitem", { name: "Remove…" });
    expect(
      screen.queryByRole("menuitem", { name: "Copy the setup line" }),
    ).toBeNull();
  });
});

describe("memberSetup (#2639's MemberSchema)", () => {
  it("parses a row with and without setup", () => {
    expect(MemberSchema.parse(ROWS[1]).setup?.stalled).toBe("mention");
    expect(
      MemberSchema.parse(ROWS.find((r) => r.role === "guest")).setup,
    ).toBeUndefined();
    expect(
      MemberSchema.parse(ROWS.find((r) => r.id === "m_chat")).setup?.total,
    ).toBe(3);
  });
  it("dates read as the screens do", () => {
    expect(shortDate("2026-11-15T10:00:00.000Z")).toBe("15 Nov");
    expect(shortDate("nope")).toBeNull();
  });
});
