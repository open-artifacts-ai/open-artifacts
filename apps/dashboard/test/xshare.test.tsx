import { R, viewerPath } from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { qk } from "../src/api/queries";
import {
  afterAction,
  base,
  type Incoming,
  uniqueShares,
} from "../src/sharing/api";
import { readMove } from "../src/sharing/SharingSettings";
import {
  installHarness,
  lastClient,
  lastRedirect,
  mount,
  page,
  seen,
  server,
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
Element.prototype.hasPointerCapture ??= () => false;
Element.prototype.scrollIntoView ??= () => {};
HTMLDialogElement.prototype.showModal ??= function () {
  this.open = true;
};
HTMLDialogElement.prototype.close ??= function () {
  this.open = false;
};

const row: Incoming = {
  id: "RSTUVWXYZ2345678",
  sender: "alice@example.org",
  issuer: "https://alice.example.org",
  title: "Research <img src=x>",
  role: "editor",
  updatedAt: "2026-12-01T10:00:00Z",
  network: false,
  state: "pending",
};
const accepted: Incoming = { ...row, state: "accepted" };
const other = {
  ...row,
  id: "123456789ABCDEFG",
  title: "Other",
  sender: "bob@example.org",
};
const path = `*${base}/inbox`;
const target = `${path}/${row.id}`;
const network = `*${base}/network`;
const frame = "https://content.example.org/xv1/token.sig";
const error = (status = 503) =>
  HttpResponse.json(
    {
      error: {
        code: status === 404 ? "not_found" : "internal",
        message: "error",
      },
    },
    { status },
  );
const ok = () => new HttpResponse(null, { status: 204 });
const list = (...items: Incoming[]) =>
  HttpResponse.json({ items, cursor: null });
const click = async (name: string) =>
  fireEvent.click(await screen.findByRole("button", { name }));
const homeUrl = "https://signup.open-artifacts-staging.app/sharing";
function flags(
  on = true,
  outside = true,
  home: { hosted: boolean; sharingHomeUrl?: string } = {
    hosted: true,
    sharingHomeUrl: homeUrl,
  },
) {
  server.use(
    http.get(`*${R.me}`, () =>
      HttpResponse.json({
        ...fixtures.me,
        instance: { ...fixtures.me.instance, outsideSharing: outside, ...home },
        flags: {
          ...fixtures.me.flags,
          "sharing.cross_instance": on,
        },
      }),
    ),
  );
}
beforeEach(() => {
  flags();
  server.use(
    http.get("*/api/v1/artifacts", () => page([], null)),
    http.get(path, () => list(row)),
    http.get(network, () => HttpResponse.json({ items: [] })),
  );
});
afterEach(() => {
  sessionStorage.clear();
  history.replaceState(null, "", "/");
});

it.each([
  [false, true],
  [true, false],
])(
  "keeps local shares without inbox requests (flag %s, policy %s)",
  async (enabled, outside) => {
    flags(enabled, outside);
    server.use(
      http.get("*/api/v1/artifacts", () => page([fixtures.artifacts[0]], null)),
    );
    mount("/shared?view=list");
    await screen.findByText(fixtures.artifacts[0]!.title);
    expect(seen.some((u) => u.pathname.startsWith(base))).toBe(false);
    expect(screen.queryByText(row.title)).toBeNull();
  },
);
it("handles an empty first batch, cursor retry and overlapping pages", async () => {
  let failed = false;
  server.use(
    http.get(path, ({ request }) => {
      const cursor = new URL(request.url).searchParams.get("cursor");
      if (!cursor) return HttpResponse.json({ items: [], cursor: "1.abc" });
      if (!failed) {
        failed = true;
        return error();
      }
      if (cursor === "1.abc")
        return HttpResponse.json({ items: [row], cursor: "2.xyz" });
      return list(accepted, other);
    }),
  );
  mount("/shared?view=list");
  await screen.findByText("No visible shares in this batch.");
  await click("Load more");
  await screen.findByText("Couldn’t load more shares.");
  await click("Retry");
  await screen.findByText(row.title);
  await click("Load more");
  await screen.findByText("All 2 shares shown");
  expect(screen.getAllByText(row.title)).toHaveLength(1);
  expect(screen.getByText("Other")).toBeVisible();
});
it("retries the first page and shows the shared empty state", async () => {
  const load = vi
    .fn()
    .mockImplementationOnce(() => error())
    .mockImplementation(() => list());
  server.use(http.get(path, load));
  mount("/shared");
  await screen.findByText("Couldn’t load shared pages.");
  expect(load).toHaveBeenCalledTimes(1);
  await click("Retry");
  await screen.findByText("Nothing shared with you yet");
});
it.each(["Accept", "Hide", "Block"])(
  "preserves plain text on failed %s, retries only that action",
  async (action) => {
    let attempts = 0;
    server.use(
      http.post(`${target}/${action.toLowerCase()}`, () =>
        ++attempts === 1 ? error() : ok(),
      ),
    );
    mount("/shared?view=list");
    await screen.findByText(row.title);
    expect(document.querySelector("img[src=x],iframe")).toBeNull();
    expect(screen.queryByRole("button", { name: "Open" })).toBeNull();
    await click(action);
    await screen.findByText("The share is still pending.", { exact: false });
    expect(screen.getByText(row.title)).toBeVisible();
    await click("Retry");
    if (action === "Accept")
      await screen.findByRole("button", { name: "Open" });
    else await screen.findByText("Nothing shared with you yet");
    expect(attempts).toBe(2);
    expect(seen.some((u) => u.pathname.endsWith("/open"))).toBe(false);
  },
);
it("requires confirmation for an unknown sender and removes only that instance", async () => {
  const elsewhere = { ...other, issuer: "https://else.example.com" };
  server.use(
    http.get(path, () => list({ ...row, sender: null }, elsewhere)),
    http.post(`${target}/block`, ok),
  );
  mount("/shared");
  await click("Block instance");
  await screen.findByText("Block all shares from alice.example.org?");
  expect(seen.some((u) => u.pathname.endsWith("/block"))).toBe(false);
  await click("Block instance");
  await waitFor(() => expect(screen.queryByText(row.title)).toBeNull());
  expect(screen.getByText("Other")).toBeVisible();
});
it("scopes blocks and coalesces updates without mutating earlier pages", () => {
  expect(afterAction([row, other], row, "block")).toEqual([other]);
  expect(afterAction([row, other], { ...row, sender: null }, "block")).toEqual(
    [],
  );
  expect(
    uniqueShares([
      { items: [row, other], cursor: "1" },
      { items: [accepted], cursor: null },
    ]),
  ).toEqual([accepted, other]);
  expect(row.state).toBe("pending");
});
it("opens only a sandboxed ticket, retries consent and reloads after save", async () => {
  let opens = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const writes: unknown[] = [];
  server.use(
    http.get(path, () => list(accepted)),
    http.post(`${target}/open`, () =>
      HttpResponse.json({ url: frame + ++opens, version: 4 }),
    ),
    http.put(`${target}/network`, async ({ request }) => {
      writes.push(await request.json());
      await gate;
      return writes.length === 1 ? error() : ok();
    }),
  );
  mount("/shared?view=grid");
  expect(await screen.findAllByText(row.title)).toHaveLength(1);
  await click("Open");
  const el = await screen.findByTitle(row.title);
  expect(el).toHaveAttribute("sandbox", "");
  expect(el).toHaveAttribute("referrerpolicy", "no-referrer");
  expect(el).toHaveAttribute("src", `${frame}1`);
  await click("Save consent");
  await screen.findByText("Enabling consent…");
  expect(screen.queryByText("Consent saved")).toBeNull();
  expect(el).toHaveAttribute("src", `${frame}1`);
  release();
  await screen.findByText("Couldn’t save consent.");
  expect(opens).toBe(1);
  await click("Retry");
  await click("Turn off consent");
  await waitFor(() =>
    expect(document.querySelector("iframe")).toHaveAttribute(
      "src",
      `${frame}3`,
    ),
  );
  expect(writes).toEqual([{ allow: true }, { allow: true }, { allow: false }]);
});
it("rejects malformed frame URLs and treats a live 404 as revoked", async () => {
  let tries = 0;
  server.use(
    http.get(path, () => list(accepted)),
    http.post(`${target}/open`, () =>
      ++tries === 1
        ? HttpResponse.json({ url: "javascript:alert(1)" })
        : error(404),
    ),
    http.post(`${target}/hide`, ok),
  );
  mount("/shared?view=list");
  await click("Open");
  await screen.findByText("Couldn’t open this page");
  await click("Retry");
  await screen.findByText("alice@example.org removed your access");
  expect(screen.getByRole("alert")).toHaveTextContent(
    `You no longer have permission to open ${row.title} on alice.example.org.`,
  );
  expect(document.querySelector("iframe")).toBeNull();
  await click("Hide from Shared with me");
  await screen.findByText("Nothing shared with you yet");
});
it("renders the preserved title for a revoked share in the inbox list", async () => {
  const revokedRow: Incoming = {
    ...accepted,
    title: "Q4 Architecture Review",
    state: "revoked",
  };
  server.use(
    http.get(path, () => list(revokedRow)),
    http.post(`${target}/hide`, ok),
  );
  mount("/shared?view=list");
  expect(await screen.findByText("Q4 Architecture Review")).toBeVisible();
  expect(
    screen.getByText("alice@example.org removed your access"),
  ).toBeVisible();
  await click("Hide");
  await screen.findByText("Nothing shared with you yet");
});
it("does not offer consent when the sender is unavailable", async () => {
  server.use(
    http.get(path, () => list({ ...accepted, sender: null })),
    http.post(`${target}/open`, () => HttpResponse.json({ url: frame })),
  );
  mount("/shared");
  await click("Open");
  await screen.findByTitle(row.title);
  expect(screen.queryByText("Save consent")).toBeNull();
});
it("revokes a saved preference after retry", async () => {
  let tries = 0;
  server.use(
    http.get(network, () => HttpResponse.json({ items: [row] })),
    http.delete(`${network}/${row.id}`, () => (++tries === 1 ? error() : ok())),
  );
  mount("/settings/profile");
  await click("Revoke");
  await screen.findByText("Couldn’t revoke permission.");
  await click("Retry");
  await screen.findByText(/No remote sharers/);
});
const move = {
  installId: "iaaaaaaaaaaa",
  appHost: "acme.open-artifacts.app",
  generation: 1,
};
const hash =
  "#installId=iaaaaaaaaaaa&generation=1&appHost=acme.open-artifacts.app";
it("uses the advertised sharing home URL even when the instance host differs", async () => {
  mount("/settings/profile");
  expect(
    await screen.findByRole("link", { name: "Manage sharing home" }),
  ).toHaveAttribute("href", homeUrl);
});
it("withdraws a pending confirmation when the next /me loses the capability", async () => {
  history.replaceState(null, "", `/settings/profile${hash}`);
  mount(`/settings/profile${hash}`);
  await screen.findByRole("button", { name: "Confirm move" });
  flags(true, true, { hosted: true });
  await lastClient.invalidateQueries({ queryKey: qk.me, exact: true });
  await screen.findByText(/No remote sharers/);
  expect(screen.queryByText("Confirm move")).toBeNull();
  expect(screen.queryByText("Manage sharing home")).toBeNull();
  expect(seen.some((u) => u.pathname === `${base}/home/confirm`)).toBe(false);
});
it.each([{ hosted: true }, { hosted: false, sharingHomeUrl: homeUrl }])(
  "hides the home card without a hosted capability and keeps network settings (hosted $hosted)",
  async (home) => {
    flags(true, true, home);
    mount("/settings/profile");
    await screen.findByText(/No remote sharers/);
    expect(
      screen.queryByText("Where shares from other instances land"),
    ).toBeNull();
    expect(screen.queryByText("Manage sharing home")).toBeNull();
  },
);
it.each(["fragment", "reauth"])(
  "ignores a pending %s move without a home endpoint",
  async (source) => {
    flags(true, true, { hosted: true });
    const path = `/settings/profile${source === "fragment" ? hash : ""}`;
    if (source === "reauth")
      sessionStorage.setItem(
        "oa.sharing.confirm",
        JSON.stringify({
          move,
          uid: fixtures.me.user.id,
          until: Date.now() + 60000,
        }),
      );
    history.replaceState(null, "", path);
    mount(path);
    await screen.findByText(/No remote sharers/);
    expect(screen.queryByText("Confirm move")).toBeNull();
    expect(screen.queryByText("Manage sharing home")).toBeNull();
    expect(seen.some((u) => u.pathname === `${base}/home/confirm`)).toBe(false);
  },
);
it("validates the requested destination and binds reauthentication to a user and expiry", () => {
  expect(readMove("a", hash)).toEqual(move);
  expect(readMove("a", `${hash}/other`)).toBeNull();
  sessionStorage.setItem(
    "oa.sharing.confirm",
    JSON.stringify({ move, uid: "a", until: Date.now() + 60000 }),
  );
  expect(readMove("b", "")).toBeNull();
  expect(readMove("a", "")).toEqual(move);
  sessionStorage.setItem(
    "oa.sharing.confirm",
    JSON.stringify({ move, uid: "a", until: 1 }),
  );
  expect(readMove("a", "")).toBeNull();
});
it("does not confirm on navigation, and returns to signup only after acknowledgement", async () => {
  history.replaceState(null, "", `/settings/profile${hash}`);
  const posts: unknown[] = [];
  server.use(
    http.post(`*${base}/home/confirm`, async ({ request }) => {
      posts.push(await request.json());
      return posts.length === 1 ? error() : ok();
    }),
  );
  mount(`/settings/profile${hash}`);
  await screen.findByText(move.appHost);
  expect(posts).toHaveLength(0);
  await click("Confirm move");
  await screen.findByText(/Couldn’t send confirmation/);
  await click("Retry");
  expect(await screen.findByText("Return to signup")).toHaveAttribute(
    "href",
    `${homeUrl}#finish`,
  );
  expect(posts).toEqual([move, move]);
  expect(location.hash).toBe("");
});
it.each([false, true])(
  "shows delivery only when enabled (%s)",
  async (enabled) => {
    flags(enabled, true);
    const id = fixtures.artifacts.find((a) => a.title === "Landing page")!.id;
    server.use(
      http.get(`*${R.shares(id)}`, () =>
        HttpResponse.json(
          ["sent", "waiting", "accepted"].map((state, i) => ({
            email: `friend${i}@example.org`,
            createdAt: row.updatedAt,
            role: "viewer",
            delivery: { state, origin: `https://example${i}.org` },
          })),
        ),
      ),
    );
    mount(`${viewerPath(id)}?panel=open&tab=share`);
    fireEvent.click(
      await screen.findByRole("button", { name: /Manage access/ }),
    );
    await screen.findByText("friend0@example.org");
    if (enabled) {
      await screen.findByText("via example2.org");
      expect(
        screen.getByText(
          "People on other instances can accept in Shared with me.",
        ),
      ).toBeVisible();
      expect(screen.queryByText(/send it yourself|invite emailed/i)).toBeNull();
      expect(screen.getAllByText(/Instance stays hidden/)).toHaveLength(2);
      expect(screen.getByText("Waiting for friend1 to join")).toBeVisible();
    }
    expect(screen.queryByText(/example0.org|example1.org/)).toBeNull();
    expect(!!screen.queryByText(/via example2/)).toBe(enabled);
  },
);

it("keeps the profile unchanged with the flag off even on a confirmation URL", async () => {
  flags(false);
  history.replaceState(null, "", `/settings/profile${hash}`);
  mount(`/settings/profile${hash}`);
  await waitFor(() =>
    expect(seen.some((u) => u.pathname.endsWith("/sign-in-methods"))).toBe(
      true,
    ),
  );
  expect(screen.queryByText("Confirm move")).toBeNull();
  expect(screen.queryByText("Manage sharing home")).toBeNull();
  expect(seen.some((u) => u.pathname.startsWith(base))).toBe(false);
});

it.each(["/auth/login?reauth=1", "https://other.example/auth/login"])(
  "keeps reauthentication local (%s)",
  async (reauthUrl) => {
    history.replaceState(null, "", `/settings/profile${hash}`);
    server.use(
      http.post(`*${base}/home/confirm`, () =>
        HttpResponse.json(
          {
            error: {
              code: "reauth_required",
              message: "Confirm",
              details: { reauthUrl },
            },
          },
          { status: 401 },
        ),
      ),
    );
    mount(`/settings/profile${hash}`);
    await click("Confirm move");
    await screen.findByText(/Couldn’t send confirmation/);
    if (reauthUrl.startsWith("/")) {
      expect(lastRedirect).toHaveBeenCalledWith(location.origin + reauthUrl);
      expect(readMove(fixtures.me.user.id, "")).toEqual(move);
    } else {
      expect(lastRedirect).not.toHaveBeenCalled();
      expect(readMove(fixtures.me.user.id, "")).toBeNull();
    }
  },
);

it("shows the outside-sharing policy in the share panel", async () => {
  flags(true, false);
  const artifact = fixtures.artifacts.find((a) => a.title === "Landing page");
  if (!artifact) throw Error("Missing fixture");
  mount(`${viewerPath(artifact.id)}?panel=open&tab=share`);
  fireEvent.click(await screen.findByRole("button", { name: /Manage access/ }));
  await screen.findByText(/Sharing outside .* is off/);
  expect(
    screen.getByText("Only workspace members can be added."),
  ).toBeVisible();
  expect(
    screen.queryByText(/send it yourself|can accept in Shared with me/),
  ).toBeNull();
  expect(screen.getByText("Add people")).toBeVisible();
  expect(screen.queryByText("Sent")).toBeNull();
});

it("falls back to the local library when the server gate is closed", async () => {
  server.use(
    http.get(path, () => error(404)),
    http.get("*/api/v1/artifacts", () => page([fixtures.artifacts[0]], null)),
  );
  mount("/shared?view=list");
  await screen.findByText(fixtures.artifacts[0]!.title);
  await waitFor(() =>
    expect(screen.queryByLabelText("Loading shares")).toBeNull(),
  );
  expect(screen.queryByText("Couldn’t load shared pages.")).toBeNull();
});

it("shows the desktop Library count even outside the Shared tab", async () => {
  server.use(http.get(path, () => list(row, other)));
  mount("/");
  const badge = await screen.findByTitle("2 pending cross-instance shares");
  expect(badge.closest("a")).toHaveTextContent("Library");
  expect(screen.queryByText(row.title)).toBeNull();
});
it("keeps the sidebar and Shared tab in sync after accepting", async () => {
  const getInbox = vi.fn(() => list(row));
  server.use(http.get(path, getInbox), http.post(`${target}/accept`, ok));
  mount("/shared?view=list");
  await screen.findByText("1 pending");
  expect(screen.getByTitle("1 pending cross-instance shares")).toBeVisible();
  expect(getInbox).toHaveBeenCalledTimes(1);
  await click("Accept");
  await screen.findByRole("button", { name: "Open" });
  expect(screen.queryByTitle(/pending cross-instance shares/)).toBeNull();
  expect(screen.queryByText("1 pending")).toBeNull();
});
