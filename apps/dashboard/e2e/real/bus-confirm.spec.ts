// The bus confirm pages in a real browser (#1426): the link's secret is in
// the URL fragment, so the page script is what reads it, posts it in a body,
// and keeps it across the sign-in. A failure in that script would break every
// confirm, which the server tests can't see.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import {
  INBOX_SEARCH_V2_FLAG,
  InboxSchema,
  R,
  SIGN_IN_PAGE,
  SystemAskSchema,
} from "@oa/shared";
import type { Page } from "@playwright/test";
import { withDeadline } from "../staging/with-deadline";
import {
  approveMachine,
  freshSignInUrl,
  openAgent,
  proposeRole,
  spendDeviceCodes,
} from "./bus-confirm";
import { APP, expect, freshEmail, loginAs, test, uniq } from "./fixtures";

const KINDS = [
  {
    kind: "roles",
    base: "/bus/roles/confirm",
    heading: "Create this role?",
    done: "Role updated",
  },
] as const;

/**
 * Holds the approve POST's BODY until `release()`, after the browser has its
 * status and headers: the request goes to a tiny local server that asks the
 * real one, writes status and headers (flushed), and ends the body only when
 * the test lets it. `reached` resolves once the headers are out.
 */
async function holdApproveBody(page: Page, status?: number) {
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => {
    release = r;
  });
  let reached: () => void = () => {};
  const headersOut = new Promise<void>((r) => {
    reached = r;
  });
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", async () => {
      const headers: Record<string, string> = {};
      for (const k of ["content-type", "x-oa-request", "accept"])
        if (typeof req.headers[k] === "string")
          headers[k] = req.headers[k] as string;
      const cookie = req.headers["x-forward-cookie"];
      if (typeof cookie === "string") headers.cookie = cookie;
      const up = await fetch(`${APP}/bus/approve`, {
        method: "POST",
        headers,
        body: Buffer.concat(chunks),
        redirect: "manual",
      });
      const body = await up.text();
      res.writeHead(status ?? up.status, {
        "content-type": up.headers.get("content-type") ?? "application/json",
        "cache-control": "no-store",
        "access-control-allow-origin": APP,
        "access-control-allow-credentials": "true",
      });
      // Headers and the first bytes go out (a navigation commits on its first
      // bytes); the rest of the body waits for the test.
      const cut = Math.max(1, Math.floor(body.length / 2));
      res.write(body.slice(0, cut));
      reached();
      await gate;
      res.end(body.slice(cut));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  await page.route(
    (u) => u.pathname === "/bus/approve",
    async (route) => {
      // Only the decision (step "decide") is held; typing the code is not.
      if (
        route.request().method() !== "POST" ||
        !(route.request().postData() ?? "").includes("decide")
      )
        return route.continue();
      // The cookie jar, not the request's headers: WebKit's route omits it.
      const cookie = (await page.context().cookies(APP))
        .map((c) => `${c.name}=${c.value}`)
        .join("; ");
      return route.continue({
        url: `http://127.0.0.1:${port}/bus/approve`,
        headers: { ...route.request().headers(), "x-forward-cookie": cookie },
      });
    },
  );
  return {
    release,
    reached: headersOut,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

// Every code a test leaves outstanding is spent after it, bounded.
test.afterEach(async () => {
  await spendDeviceCodes();
});

test("#4730 standalone stream and link Asks show time alone in For you and legacy Inbox", async ({
  page,
}) => {
  const email = freshEmail("system-ask-context");
  await loginAs(page, email, "member");
  const token = await approveMachine(page);
  const a = `alpha-${uniq()}`;
  const agent = await openAgent(token, a);
  try {
    const headers = { authorization: `Bearer ${token}` };
    const stream = await page.request.post(R.busStreamKeyRequests, {
      headers,
      data: { stream: "metrics", label: "Metrics input" },
    });
    expect(stream.ok()).toBe(true);
    const link = await page.request.post(R.busLinkProposals, {
      headers,
      data: { action: "link", a, b: `bravo-${uniq()}` },
    });
    expect(link.ok()).toBe(true);
    // Select the legacy layout in this browser only. Both rows come from D1.
    await page.route(
      (url) => url.pathname === R.me,
      async (route) => {
        const response = await route.fetch();
        const me = await response.json();
        me.flags[INBOX_SEARCH_V2_FLAG] = false;
        await route.fulfill({ response, json: me });
      },
    );
    await page.goto(freshSignInUrl(email, "/inbox"));
    const { needsYou } = InboxSchema.parse(
      await (await page.request.get(R.meInbox)).json(),
    );
    const rows = ["stream_key_mint", "bus_reach_link"].map((kind) => {
      const item = needsYou.find((row) => row.systemAsk?.kind === kind);
      if (!item) throw new Error(`Missing ${kind} Ask`);
      expect(item.artifact).toBeNull();
      return item;
    });
    const age = /^(just now|\d+ min ago)$/;
    for (const item of rows) {
      const row = page.locator(`[data-inbox-item="${item.id}"]`);
      await expect(row.getByText(age)).toBeVisible();
      await expect(row).not.toContainText('on ""');
    }
    await page.getByRole("button", { name: /^For you/ }).click();
    const panel = page.getByRole("dialog", { name: "For you" });
    for (const item of rows) {
      const row = panel.locator(`[data-for-you-item="${item.id}"]`);
      await expect(row.getByText(age)).toBeVisible();
      await expect(row).not.toContainText('on ""');
    }
  } finally {
    agent.close();
  }
});

// An SPA redirect after pushState can spin forever on the same fragment.
// Click the actual Inbox row, let the Worker serve the form and check that
// the answer reaches the same card without exposing the machine's secret.
test("#4730 open a standalone link Ask from Inbox and reject it once", async ({
  page,
}) => {
  const email = freshEmail("system-ask");
  await loginAs(page, email, "member");
  const token = await approveMachine(page);
  const a = `alpha-${uniq()}`;
  const b = `bravo-${uniq()}`;
  const agent = await openAgent(token, a);
  try {
    const proposal = await page.request.post(R.busLinkProposals, {
      headers: { authorization: `Bearer ${token}` },
      data: { action: "link", a, b },
    });
    expect(proposal.ok()).toBe(true);
    const secret = new URL((await proposal.json()).confirmUrl).hash.slice(1);
    expect(secret).toBeTruthy();
    await page.goto(freshSignInUrl(email, "/inbox"));
    const inbox = async () =>
      InboxSchema.parse(await (await page.request.get(R.meInbox)).json());
    const items = (await inbox()).needsYou;
    expect(JSON.stringify(items)).not.toContain(secret);
    const row = items.find((item) => item.systemAsk?.kind === "bus_reach_link");
    if (!row?.systemAsk) throw new Error("Missing link Ask");
    const id = row.systemAsk.id;
    expect(row.href).toBe(`/bus/links/confirm#system:${id}`);
    await page.locator(`a[href="${row.href}"]`).first().click();
    await expect(page.getByRole("heading", { name: /^Link / })).toContainText(
      a,
    );
    await page.getByRole("button", { name: "Reject", exact: true }).click();
    await expect(
      page.getByRole("heading", { name: "Change turned down" }),
    ).toBeVisible();
    const receipt = await page.request.get(R.systemAsk(id));
    expect(
      SystemAskSchema.parse(await receipt.json()).ask.answer?.optionId,
    ).toBe("reject");
    expect(
      (await inbox()).needsYou.some((item) => item.systemAsk?.id === id),
    ).toBe(false);
  } finally {
    agent.close();
  }
});

test("a refused approval fails at once with its status, while the body and the device token are held", async ({
  page,
}, info) => {
  test.setTimeout(120_000);
  await loginAs(page, freshEmail(`refused-${info.project.name}`), "member");
  const held = await holdApproveBody(page, 403);
  // /bus/device/token never answers until released: nothing on the failure
  // path may wait for it.
  const realFetch = globalThis.fetch;
  let unhold: () => void = () => {};
  const tokenGate = new Promise<void>((r) => {
    unhold = r;
  });
  let tokenCalls = 0;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init) => {
    if (String(input).endsWith("/bus/device/token")) {
      tokenCalls++;
      await tokenGate;
    }
    return realFetch(input, init);
  }) as typeof fetch;
  try {
    const refused = approveMachine(page).then(
      () => "approved",
      (e: Error) => e.message,
    );
    await held.reached;
    // The 403's body is still out and the token call is held: the failure
    // comes from the headers alone, and the failure path made no token call.
    expect(await withDeadline(refused, 15_000, "the refused approval")).toMatch(
      /POST \/bus\/approve: 403/,
    );
    expect(tokenCalls).toBe(0);
    // The teardown's spend is the one token call; with it let go, it ends.
    // (That it ends at its bound when the call stays held is a unit test on a
    // fake clock: test/spend-codes.test.ts.)
    unhold();
    await spendDeviceCodes();
    expect(tokenCalls).toBe(1);
  } finally {
    globalThis.fetch = realFetch;
    unhold();
    held.release();
    await held.close();
  }
});

test("approving a machine does not wait for the approve response's body", async ({
  page,
}, info) => {
  test.setTimeout(120_000);
  await loginAs(
    page,
    freshEmail(`approve-body-${info.project.name}`),
    "member",
  );
  const held = await holdApproveBody(page);
  try {
    // The 200's body stays out until the test releases it: the machine token
    // must still come, because only the status and the first token request count.
    const approved = approveMachine(page);
    await held.reached;
    expect(await approved).toBeTruthy();
  } finally {
    held.release();
    await held.close();
  }
});

for (const k of KINDS) {
  test(`${k.kind}: open the fragment link logged out, log in, confirm; the secret stays out of every request`, async ({
    page,
    browser,
  }, info) => {
    test.setTimeout(120_000);
    const email = freshEmail(`${k.kind}-${info.project.name}`);
    await loginAs(page, email, "member");
    const machine = await approveMachine(page);
    const ns = `e2e.local/${uniq()}`;
    const agent = await openAgent(machine, ns);
    const url = await proposeRole(page, ns, agent.name, "e2e-lead");
    const secret = new URL(url).hash.slice(1);
    expect(url).toBe(`${APP}${k.base}#${secret}`);

    // A browser with no session, as the person who got the link.
    const ctx = await browser.newContext();
    const requested: string[] = [];
    const consoleProblems: string[] = [];
    ctx.on("request", (r) => requested.push(r.url().split("#")[0] as string));
    ctx.on("console", (m) => {
      if (m.type() === "error") consoleProblems.push(m.text());
    });
    await ctx.addInitScript(() => {
      (window as unknown as { __csp: string[] }).__csp = [];
      document.addEventListener("securitypolicyviolation", (e) =>
        (window as unknown as { __csp: string[] }).__csp.push(
          e.violatedDirective,
        ),
      );
    });

    const p = await ctx.newPage();

    // The IdP is a reserved host: refuse the request at once, so the
    // browser doesn't sit on a DNS lookup (WebKit in CI did, and the next
    // navigation waited behind it). The redirect to it is all this needs.
    await ctx.route(/access\.e2e\.invalid/, (r) => r.abort());
    await p.goto(url, { timeout: 15_000 }).catch(() => {});
    // The hop keeps the secret in this tab and sends the browser to sign-in
    // without it: `next` is the page's path.
    if (process.env.OA_E2E_HOSTED === "1" || process.env.OA_E2E_FEATURES) {
      // These fixtures use direct sign-in. The same next path must survive
      // the hop to the sign-in page without leaking the fragment.
      await expect(p).toHaveURL(
        (u) =>
          u.pathname === SIGN_IN_PAGE && u.searchParams.get("next") === k.base,
      );
    } else {
      await expect
        .poll(() => requested.some((u) => u.includes("access.e2e.invalid")))
        .toBe(true);
    }
    expect(p.url()).not.toContain(secret);
    const login = requested.find((u) => u.includes("/auth/login"));
    expect(login, requested.join("\n")).toBeTruthy();
    expect(new URL(login as string).searchParams.get("next")).toBe(k.base);

    // Sign in (a fresh interactive session in dev), back to the page's path.
    // The card appearing is the proof the secret survived in sessionStorage.
    await p.goto(freshSignInUrl(email, k.base), { timeout: 15_000 });
    await expect(p.getByRole("heading", { name: k.heading })).toBeVisible();
    expect(await p.evaluate(() => location.hash)).toBe("");
    expect(p.url()).not.toContain(secret);

    await p.getByRole("button", { name: "Confirm", exact: true }).click();
    await expect(p.getByRole("heading", { name: k.done })).toBeVisible();
    expect(await p.evaluate(() => sessionStorage.length)).toBe(0);

    // It applied.
    const listed = await page.request.get(`${APP}/api/v1/bus/${k.kind}`);
    const body = await listed.text();
    expect(listed.ok(), body).toBe(true);
    expect(body).toContain("e2e-lead");

    // The same link again is refused, and an unknown one is a 404; neither
    // leaves a secret in the tab.
    // Opened from the link in a new tab (a fragment-only change in the same
    // tab never reloads the page).
    const spent = await ctx.newPage();
    await spent.goto(url);
    await expect(
      spent.getByRole("heading", { name: "Already decided" }),
    ).toBeVisible();
    expect(await spent.evaluate(() => sessionStorage.length)).toBe(0);
    const unknown = await ctx.newPage();
    await unknown.goto(`${APP}${k.base}#${"A".repeat(43)}`);
    await expect(
      unknown.getByRole("heading", { name: "This link doesn't work" }),
    ).toBeVisible();
    expect(await unknown.evaluate(() => sessionStorage.length)).toBe(0);
    expect(await unknown.evaluate(() => location.hash)).toBe("");

    for (const u of requested) expect(u, u).not.toContain(secret);
    expect(requested.some((u) => u.endsWith(`${k.base}/view`))).toBe(true);
    for (const q of [p, spent, unknown])
      expect(
        await q.evaluate(
          () => (window as unknown as { __csp: string[] }).__csp,
        ),
      ).toEqual([]);
    expect(
      consoleProblems.filter((m) => /Content Security Policy|CSP/i.test(m)),
    ).toEqual([]);
    agent.close();
    await ctx.close();
  });
}
