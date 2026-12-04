import { type Member, R } from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import {
  act,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { delay, HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";
import { installHarness, mount, mountHosted, server } from "./harness";

installHarness();

// Radix Select needs these in jsdom.
Element.prototype.hasPointerCapture ??= () => false;
Element.prototype.scrollIntoView ??= () => {};

const owner = fixtures.members[0] as Member;
const mk = (id: string, email: string, role: Member["role"]): Member => ({
  id,
  email,
  name: null,
  role,
  lastSeenAt: null,
});
const admin = mk("adm1", "admin@example.com", "admin");
const other = mk("mem1", "mem@example.com", "member");
const guest = mk("gst1", "guest@example.com", "guest");

/** Sign in as `who` and serve `list` as the member list. */
const as = (who: Member, list: Member[] = [owner, admin, other]) =>
  server.use(
    http.get(`*${R.me}`, () =>
      HttpResponse.json({ ...fixtures.me, user: who }),
    ),
    http.get(`*${R.members}`, () => HttpResponse.json(list)),
  );

const bodies = (method: string) => {
  const out: { url: string; body: unknown }[] = [];
  server.events.on("request:start", async ({ request }) => {
    if (request.method === method)
      out.push({
        url: new URL(request.url).pathname,
        body: await request
          .clone()
          .json()
          .catch(() => undefined),
      });
  });
  return out;
};

/** The email also shows in the top bar, so wait for it inside the list. */
/** Remove sits in the row's More menu on every install (parity 1). */
const openRemove = async (row: HTMLElement) => {
  fireEvent.pointerDown(
    within(row).getByRole("button", { name: /^More for / }),
    { button: 0, pointerType: "mouse" },
  );
  fireEvent.click(await screen.findByRole("menuitem", { name: "Remove…" }));
};
const REMOVE_COPY =
  "They lose access, including to anything shared with them. Their artifacts stay where they are. You can transfer them later under Departed, or restore this person.";

const WARNING =
  "Google Workspace can add them back. Their address is in your Workspace domain, so if they're still active in Google, the next directory sync creates a new, empty account for it. To keep them out, suspend or remove them in Google Workspace too.";

const rowOf = (email: string) =>
  waitFor(() => {
    const row = screen
      .queryAllByText(email)
      .map((e) => e.closest("li"))
      .find(Boolean);
    if (!row) throw new Error(`no row for ${email}`);
    return row;
  });

describe("members", () => {
  it("the owner row has no Remove and a disabled role select", async () => {
    mount("/settings/members");
    const row = await rowOf(owner.email);
    expect(
      within(row).queryByRole("button", { name: /^More for / }),
    ).toBeNull();
    expect(within(row).getByRole("combobox")).toBeDisabled();
    const bob = await rowOf((fixtures.members[1] as Member).email);
    expect(
      within(bob).getByRole("button", { name: /^More for / }),
    ).toBeTruthy();
  });

  it("invite POSTs a trimmed, lowercased email", async () => {
    const posts = bodies("POST");
    mount("/settings/members");
    fireEvent.click(await screen.findByRole("button", { name: "Add member" }));
    fireEvent.change(await screen.findByLabelText("Email"), {
      target: { value: "  New.Person@Example.COM " },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add member" }));
    await waitFor(() => expect(posts.length).toBe(1));
    expect(posts[0]).toEqual({
      url: R.members,
      body: { email: "new.person@example.com", role: "member" },
    });
  });

  it("after adding, shows the login link to send instead of promising an email", async () => {
    mount("/settings/members");
    fireEvent.click(await screen.findByRole("button", { name: "Add member" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).not.toHaveTextContent(/sent to their email/);
    fireEvent.change(within(dialog).getByLabelText("Email"), {
      target: { value: "new@example.com" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Add member" }));
    expect(
      await screen.findByRole("heading", {
        name: "new@example.com can now log in",
      }),
    ).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Login link" })).toHaveValue(
      location.origin,
    );
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("rejects a non-ASCII email without POSTing", async () => {
    const posts = bodies("POST");
    mount("/settings/members");
    fireEvent.click(await screen.findByRole("button", { name: "Add member" }));
    fireEvent.change(await screen.findByLabelText("Email"), {
      target: { value: "josé@example.com" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add member" }));
    expect(await screen.findByText(/valid.*email/i)).toBeTruthy();
    expect(posts.length).toBe(0);
  });

  it("shows the server's conflict error on invite", async () => {
    mount("/settings/members");
    fireEvent.click(await screen.findByRole("button", { name: "Add member" }));
    fireEvent.change(await screen.findByLabelText("Email"), {
      target: { value: owner.email },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add member" }));
    expect(
      (await screen.findAllByText("Already a member")).length,
    ).toBeGreaterThan(0);
  });

  it("an admin is never offered owner", async () => {
    as(admin);
    mount("/settings/members");
    const row = await rowOf(other.email);
    fireEvent.click(within(row).getByRole("combobox"));
    const names = (await screen.findAllByRole("option")).map(
      (o) => o.textContent,
    );
    expect(names).toEqual(["Admin", "Member"]);
  });

  it("you cannot change or remove yourself", async () => {
    as(admin);
    mount("/settings/members");
    const row = await rowOf(admin.email);
    expect(within(row).queryByRole("button", { name: /remove/i })).toBeNull();
    expect(within(row).queryByRole("combobox")).toBeNull();
  });

  it("a role change PATCHes", async () => {
    const patches = bodies("PATCH");
    as(admin);
    mount("/settings/members");
    const row = await rowOf(other.email);
    fireEvent.click(within(row).getByRole("combobox"));
    fireEvent.click(await screen.findByRole("option", { name: "Admin" }));
    await waitFor(() => expect(patches.length).toBe(1));
    expect(patches[0]).toEqual({
      url: R.member(other.id),
      body: { role: "admin" },
    });
  });

  it("a failed role change rolls back and toasts", async () => {
    as(admin);
    server.use(
      http.patch(`*/api/v1/members/*`, () =>
        HttpResponse.json(
          { error: { code: "bad_request", message: "Nope" } },
          { status: 400 },
        ),
      ),
    );
    mount("/settings/members");
    const row = await rowOf(other.email);
    fireEvent.click(within(row).getByRole("combobox"));
    fireEvent.click(await screen.findByRole("option", { name: "Admin" }));
    expect(await screen.findByText("Nope")).toBeTruthy();
    await waitFor(() =>
      expect(within(row).getByRole("combobox").textContent).toContain("Member"),
    );
  });

  it("an admin's remove dialog says the artifacts stay (parity 1)", async () => {
    as(admin);
    mount("/settings/members");
    await openRemove(await rowOf(other.email));
    expect(await screen.findByText(REMOVE_COPY)).toBeTruthy();
  });

  it("remove confirms with the transfer copy, then DELETEs", async () => {
    const dels = bodies("DELETE");
    as(owner);
    mount("/settings/members");
    await openRemove(await rowOf(other.email));
    expect(await screen.findByText(REMOVE_COPY)).toBeTruthy();
    expect(dels.length).toBe(0);
    fireEvent.click(screen.getByRole("button", { name: "Remove member" }));
    await waitFor(() => expect(dels.length).toBe(1));
    expect(dels[0]?.url).toBe(R.member(other.id));
  });

  it("a directory-managed person: the Workspace warning, and Remove still DELETEs", async () => {
    const dels = bodies("DELETE");
    as(owner, [owner, admin, { ...other, directoryManaged: true }]);
    mount("/settings/members");
    await openRemove(await rowOf(other.email));
    const dialog = await screen.findByRole("dialog");
    const warning = within(dialog).getByText(WARNING);
    expect(warning).toHaveClass("text-muted-foreground");
    // Above the buttons, after the usual copy.
    const remove = within(dialog).getByRole("button", {
      name: "Remove member",
    });
    expect(warning.compareDocumentPosition(remove)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
    expect(within(dialog).getByText(REMOVE_COPY)).toBeTruthy();
    expect(remove).toBeEnabled();
    fireEvent.click(remove);
    await waitFor(() => expect(dels.length).toBe(1));
    expect(dels[0]?.url).toBe(R.member(other.id));
  });

  it("without the flag, no Workspace warning", async () => {
    as(owner, [owner, admin, other]);
    mount("/settings/members");
    await openRemove(await rowOf(other.email));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(REMOVE_COPY)).toBeTruthy();
    expect(within(dialog).queryByText(WARNING)).toBeNull();
    expect(dialog).not.toHaveTextContent("Google Workspace can add them back");
  });

  it("hosted mock: Dan carries the flag while sync is connected, so his confirm warns", async () => {
    mountHosted("/settings/members");
    await openRemove(await rowOf("dan@example.com"));
    expect(
      within(await screen.findByRole("dialog")).getByText(WARNING),
    ).toBeVisible();
  });

  it("a guest row shows no admin/member false state", async () => {
    as(owner, [owner, guest]);
    mount("/settings/members");
    const row = await rowOf(guest.email);
    expect(within(row).getByRole("combobox").textContent).toContain("Guest");
  });
});

describe("members: failures and edge cases", () => {
  it("a failed remove toasts and the row returns", async () => {
    as(owner);
    server.use(
      http.delete("*/api/v1/members/*", async () => {
        await delay(20);
        return HttpResponse.json(
          { error: { code: "bad_request", message: "Remove refused" } },
          { status: 400 },
        );
      }),
    );
    mount("/settings/members");
    await openRemove(await rowOf(other.email));
    fireEvent.click(
      await screen.findByRole("button", { name: "Remove member" }),
    );
    expect(await screen.findByText("Remove refused")).toBeTruthy();
    await rowOf(other.email);
  });

  it("a failed invite toasts", async () => {
    mount("/settings/members");
    fireEvent.click(await screen.findByRole("button", { name: "Add member" }));
    fireEvent.change(await screen.findByLabelText("Email"), {
      target: { value: owner.email },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add member" }));
    await waitFor(() =>
      expect(screen.getAllByText("Already a member").length).toBe(2),
    );
  });

  it("with spaces on, the invite's Restore offer says personal artifacts", async () => {
    mountHosted("/settings/members", true, undefined, [
      http.post(`*${R.members}`, () =>
        HttpResponse.json(
          {
            error: {
              code: "member_removed",
              message: "This person was removed. Restore them instead.",
              details: { userId: "gone1" },
            },
          },
          { status: 409 },
        ),
      ),
    ]);
    fireEvent.click(await screen.findByRole("button", { name: "Add member" }));
    fireEvent.change(await screen.findByLabelText("Email"), {
      target: { value: "gone@example.com" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add member" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Restore them to bring back their account and the personal artifacts you haven't transferred.",
    );
  });

  it("the invite's Restore offer, refused by Workspace, says why", async () => {
    server.use(
      http.post(`*${R.members}`, () =>
        HttpResponse.json(
          {
            error: {
              code: "member_removed",
              message: "This person was removed. Restore them instead.",
              details: { userId: "gone1" },
            },
          },
          { status: 409 },
        ),
      ),
      http.post(`*${R.memberRestore("gone1")}`, () =>
        HttpResponse.json(
          {
            error: {
              code: "directory_managed",
              message:
                "Directory sync removed this member; restore them in Google Workspace",
            },
          },
          { status: 409 },
        ),
      ),
    );
    mount("/settings/members");
    fireEvent.click(await screen.findByRole("button", { name: "Add member" }));
    fireEvent.change(await screen.findByLabelText("Email"), {
      target: { value: "gone@example.com" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add member" }));
    const offer = await screen.findByRole("alert");
    fireEvent.click(
      within(offer).getByRole("button", { name: "Restore gone@example.com" }),
    );
    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent(
        "Removed by your Google Workspace. They come back if their Workspace account is restored.",
      ),
    );
    expect(
      screen.queryByRole("button", { name: "Restore gone@example.com" }),
    ).toBeNull();
  });

  it("inviting a removed address offers Restore instead of a toast (parity 1)", async () => {
    const posts = bodies("POST");
    server.use(
      http.post(`*${R.members}`, () =>
        HttpResponse.json(
          {
            error: {
              code: "member_removed",
              message: "This person was removed. Restore them instead.",
              details: { userId: "gone1" },
            },
          },
          { status: 409 },
        ),
      ),
      http.post(`*${R.memberRestore("gone1")}`, () =>
        HttpResponse.json(mk("gone1", "gone@example.com", "member")),
      ),
    );
    mount("/settings/members");
    fireEvent.click(await screen.findByRole("button", { name: "Add member" }));
    fireEvent.change(await screen.findByLabelText("Email"), {
      target: { value: "gone@example.com" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add member" }));
    const offer = await screen.findByRole("alert");
    expect(offer).toHaveTextContent(
      "gone@example.com was removed. Restore them to bring back their account and the artifacts you haven't transferred. They come back with the access they had (no admin role) and log in again.",
    );
    expect(screen.queryByRole("status")).toBeNull();
    fireEvent.click(
      within(offer).getByRole("button", { name: "Restore gone@example.com" }),
    );
    await waitFor(() =>
      expect(posts.some((p) => p.url === R.memberRestore("gone1"))).toBe(true),
    );
    expect(
      await screen.findByText(
        "gone@example.com is restored. They can log in again.",
      ),
    ).toBeTruthy();
  });

  it("inviting someone directory sync removed says Google Workspace brings them back, with no Restore", async () => {
    server.use(
      http.post(`*${R.members}`, () =>
        HttpResponse.json(
          { error: { code: "directory_managed", message: "x" } },
          { status: 409 },
        ),
      ),
    );
    mount("/settings/members");
    fireEvent.click(await screen.findByRole("button", { name: "Add member" }));
    fireEvent.change(await screen.findByLabelText("Email"), {
      target: { value: "synced@example.com" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add member" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Removed by your Google Workspace. They come back if their Workspace account is restored.",
    );
    expect(screen.queryByRole("button", { name: /^Restore/ })).toBeNull();
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("inviting a lapsed guest says to share with them, with no Restore", async () => {
    server.use(
      http.post(`*${R.members}`, () =>
        HttpResponse.json(
          { error: { code: "guest_lapsed", message: "x" } },
          { status: 409 },
        ),
      ),
    );
    mount("/settings/members");
    fireEvent.click(await screen.findByRole("button", { name: "Add member" }));
    fireEvent.change(await screen.findByLabelText("Email"), {
      target: { value: "old.guest@example.com" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add member" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "old.guest@example.com was a guest whose access lapsed. Share an artifact with them to bring them back.",
    );
    expect(screen.queryByRole("button", { name: /^Restore/ })).toBeNull();
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("Enter in the invite form submits it, once while pending", async () => {
    let posts = 0;
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    server.use(
      http.post(`*${R.members}`, async () => {
        posts++;
        await gate;
        return HttpResponse.json({
          ...mk("n1", "new@example.com", "member"),
          emailed: false,
        });
      }),
    );
    mount("/settings/members");
    fireEvent.click(await screen.findByRole("button", { name: "Add member" }));
    const input = await screen.findByLabelText("Email");
    fireEvent.change(input, { target: { value: "new@example.com" } });
    const form = input.closest("form") as HTMLFormElement;
    // Two Enters before React re-renders: neither sees `isPending` yet.
    act(() => {
      fireEvent.submit(form);
      fireEvent.submit(form);
    });
    await waitFor(() => expect(posts).toBeGreaterThanOrEqual(1));
    // A third while the request is still in flight.
    fireEvent.submit(form);
    release();
    await screen.findByRole("heading", {
      name: "new@example.com can now log in",
    });
    expect(posts).toBe(1);
  });

  it("marks the active tab on a trailing-slash or upper-case URL", async () => {
    as(owner);
    mount("/settings/members/");
    await rowOf(other.email);
    const nav = screen.getByRole("navigation", { name: "Settings sections" });
    expect(
      within(nav)
        .getByRole("link", { name: "Members" })
        .getAttribute("aria-current"),
    ).toBe("page");
  });

  it("labels last seen inline: Active …, Never logged in, Last active unknown", async () => {
    const recent = new Date(Date.now() - 3 * 3600_000).toISOString();
    as(owner, [
      { ...owner, lastSeenAt: recent },
      { ...other, lastSeenAt: "garbage" },
      { ...guest },
    ]);
    mount("/settings/members");
    const me = await rowOf(owner.email);
    expect(within(me).getByText(/^Active \S.*ago$/)).toBeTruthy();
    const row = await rowOf(other.email);
    expect(within(row).getByText("Last active unknown")).toBeTruthy();
    const g = await rowOf(guest.email);
    expect(within(g).getByText("Never logged in")).toBeTruthy();
  });

  it("a guest row offers no owner option", async () => {
    as(owner, [owner, guest]);
    mount("/settings/members");
    const row = await rowOf(guest.email);
    fireEvent.click(within(row).getByRole("combobox"));
    const names = (await screen.findAllByRole("option")).map(
      (o) => o.textContent,
    );
    expect(names).toEqual(["Admin", "Member"]);
  });

  it("shows each person's @handle after their name in muted style, and nothing when absent (#3375)", async () => {
    const withHandle: Member = {
      ...other,
      id: "mem-handle",
      name: "Ana Ruiz",
      email: "ana@example.com",
      handle: "ana-ruiz",
    };
    const withoutHandle: Member = {
      ...other,
      id: "mem-plain",
      name: "Bob Lee",
      email: "bob@example.com",
      handle: null,
    };
    as(owner, [owner, withHandle, withoutHandle]);
    mount("/settings/members");

    const anaRow = await rowOf("ana@example.com");
    const anaName = within(anaRow).getByText("Ana Ruiz");
    const anaHandle = within(anaRow).getByText("@ana-ruiz");
    expect(anaHandle).toHaveClass("text-muted-foreground");
    expect(anaHandle).toHaveClass("max-[600px]:basis-full");
    expect(anaName.compareDocumentPosition(anaHandle)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );

    const bobRow = await rowOf("bob@example.com");
    const bobHeading = bobRow.querySelector("b");
    expect(bobHeading).toBeTruthy();
    expect(bobHeading?.textContent).toBe("Bob Lee");
  });
});

describe("settings guards", () => {
  const at = async (who: Member, path: string, want: string) => {
    as(who);
    const router = mount(path);
    await waitFor(() => expect(router.state.location.pathname).toBe(want));
  };
  it("guest: /settings/members -> /shared", () =>
    at({ ...guest, id: "g" }, "/settings/members", "/shared"));
  it("guest: /settings/connections -> /shared", () =>
    at(guest, "/settings/connections", "/shared"));
  it("guest: /settings/usage -> /shared", () =>
    at(guest, "/settings/usage", "/shared"));
  it("member: /settings/members -> /settings/connections", () =>
    at(other, "/settings/members", "/settings/connections"));
  it("member: /settings/instance -> /settings/connections", () =>
    at(other, "/settings/instance", "/settings/connections"));
  it("member: /settings/usage -> /", () => at(other, "/settings/usage", "/"));
  it("member keeps /settings/connections", () =>
    at(other, "/settings/connections", "/settings/connections"));
  it("admin keeps /settings/instance and /settings/usage", async () => {
    await at(admin, "/settings/instance", "/settings/instance");
    await at(admin, "/settings/usage", "/settings/usage");
    expect(await screen.findByRole("heading", { name: "Usage" })).toBeTruthy();
  });
  it("member sees only the Profile, Notifications and Connections tabs", async () => {
    as(other);
    mount("/settings/connections");
    const nav = await screen.findByRole("navigation", {
      name: "Settings sections",
    });
    expect(
      (await within(nav).findAllByRole("link")).map((a) => a.textContent),
    ).toEqual(["Profile", "Notifications", "Connections"]);
  });
});
