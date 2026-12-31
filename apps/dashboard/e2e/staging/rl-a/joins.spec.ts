import {
  type Me,
  type Member,
  type MemberInviteResult,
  ONBOARDING_INSPIRATION_FLAG,
  ONBOARDING_WIZARD_V1_FLAG,
  R,
  type ShareResult,
  TEST_HOOKS,
  type TestOtpOutcome,
} from "@oa/shared";
import type { Browser, Page } from "@playwright/test";
import { hookFailure } from "../hook-pace";
import { untilSettled } from "../poll";
import { stubTurnstile, TURNSTILE_DUMMY_TOKEN } from "../turnstile";
import {
  A,
  api,
  cleanup,
  email,
  expect,
  hook,
  hookRes,
  json,
  liveHtml,
  type Person,
  person,
  publish,
  RUN,
  test,
} from "./fixtures";
import { expectReadOnlyDetails } from "./viewer";

// T19 step 2: how people join rl-a. rl-a signs its domain in with Google
// (domainCodes off) and admits guests by emailed code. TEST_DOMAIN is outside
// that domain, so a TEST_DOMAIN address can be an invited member (Google or
// a code, #3082), a guest someone shared with (codes), or nobody (no code, no
// account).
// Every code request goes through the real sign-in UI; the code comes from
// the otp/latest hook. Each address asks once a run: a second request inside
// the 60 s resend window would null the first code.

/** How long one otp/latest call asks the host to hold it. */
const OTP_HOLD_MS = 8_000;

test.beforeAll(async () => {
  // Earlier runs from this IP count against the per-IP code caps.
  await hook(TEST_HOOKS.codeCapsReset, {});
});
test.afterAll(cleanup);

/**
 * The otp/latest hook for `address`: each call is held by the host while the
 * send is "pending" (it runs after the 202), up to OTP_HOLD_MS (the host caps a hold at 8 s), and a call
 * that ends still pending is asked again. The code, or the final no_code
 * outcome (TestOtpOutcome). No budget of its own: the test's timeout bounds
 * it, and a refusal (readOtp throws with the status) fails at once.
 */
const otp = (
  address: string,
): Promise<{ code: string } | { outcome: TestOtpOutcome }> =>
  untilSettled(
    () => readOtp(address),
    (r) => !("code" in r) && r.outcome === "pending",
  );

/** One otp/latest answer: the code, or the no_code 404's outcome. */
async function readOtp(
  address: string,
): Promise<{ code: string } | { outcome: TestOtpOutcome }> {
  const res = await hookRes(TEST_HOOKS.otpLatest, {
    email: address,
    wait: OTP_HOLD_MS,
  });
  const body = (await res.json().catch(() => ({}))) as {
    code?: string;
    error?: { details?: { reason?: string; outcome?: TestOtpOutcome } };
  };
  if (res.ok && body.code) return { code: body.code };
  const d = body.error?.details;
  // Anything else (hooks off, a wrong key, the rate limit) is the bare 404.
  if (res.status !== 404 || d?.reason !== "no_code" || !d.outcome)
    throw hookFailure(A.app, "rl-a otp hook", res.status);
  return { outcome: d.outcome };
}

/** An anonymous browser on the guest code page, asking for a code for `address`. */
async function askForCode(browser: Browser, address: string): Promise<Page> {
  const ctx = await browser.newContext({ baseURL: A.app });
  // Cloudflare's dummy token instead of its widget, as the live suite sends it
  // (turnstile.ts): the code request below is still the real one.
  await ctx.addInitScript(stubTurnstile, TURNSTILE_DUMMY_TOKEN);
  const page = await ctx.newPage();
  await page.goto("/sign-in?method=code");
  await expect(
    page.getByRole("heading", { level: 1, name: "Get a login code" }),
  ).toBeVisible();
  await page.getByRole("textbox", { name: "Email" }).fill(address);
  // The slot is rendered, so the page has a site key and asks for a token.
  await expect(page.getByTestId("turnstile")).toBeAttached();
  const sent = page.waitForResponse(
    (r) =>
      r.url().endsWith("/auth/code/request") && r.request().method() === "POST",
  );
  await page.getByRole("button", { name: "Email me a code" }).click();
  const res = await sent;
  expect(res.request().postDataJSON()).toMatchObject({
    turnstileToken: TURNSTILE_DUMMY_TOKEN,
  });
  // The same 202 for every address: the page never says who can sign in.
  expect(res.status()).toBe(202);
  await expect(
    page.getByRole("heading", { name: "Check your email" }),
  ).toBeVisible();
  await expect(
    page.getByText(/can log in here, we sent it an? (?:\d+-digit )?code\./),
  ).toBeVisible();
  return page;
}

/**
 * Every member row for `address`, whatever its status. The list must hold the
 * admin who asked, so an empty answer fails instead of reading as "no rows".
 */
async function rowsFor(admin: Person, address: string): Promise<Member[]> {
  const all = await json<Member[]>(
    await api(admin, `${R.members}?status=active,suspended,removed`),
  );
  expect(all.map((m) => m.email)).toContain(admin.email);
  return all.filter((m) => m.email === address);
}

test("an uninvited TEST_DOMAIN address gets no code and no account", {
  tag: "@gate",
}, async ({ browser }) => {
  const admin = await person(browser, "admin", "admin");
  const stranger = email("stranger");
  await askForCode(browser, stranger);
  // Outside the Google domain, with no invite and no share: nothing is sent.
  expect(await otp(stranger)).toEqual({ outcome: "ineligible" });
  expect(await rowsFor(admin, stranger)).toEqual([]);
});

test("an invited member outside the domain signs in by code and lands on Library or Welcome", {
  tag: "@gate",
}, async ({ browser }) => {
  const admin = await person(browser, "admin", "admin");
  const invited = email("invited");
  const r = await json<MemberInviteResult>(
    await api(admin, R.members, {
      method: "POST",
      body: JSON.stringify({ email: invited, role: "member" }),
    }),
  );
  expect(r).toMatchObject({ email: invited, role: "member" });
  // TEST_DOMAIN is outside rl-a's Google domain, but codes are on: an invited
  // member there may sign in by code (#3082), so the invite isn't flagged.
  expect(r.signIn).toBeUndefined();
  expect(r.signInMethods).toEqual(["google", "email"]);

  const page = await askForCode(browser, invited);
  const got = await otp(invited);
  if (!("code" in got))
    throw new Error(`no code for the invited member (${got.outcome})`);
  // The code itself signs them in, in the browser (#3096): the session it
  // makes must be a working member session, not a capped guest one.
  const verified = page.waitForResponse(
    (res) =>
      res.url().endsWith("/auth/code/verify") &&
      res.request().method() === "POST",
  );
  await page.getByRole("textbox", { name: "Code" }).fill(got.code);
  await page.getByRole("button", { name: "Log in", exact: true }).click();
  // Only the status: the page does a full load to `next` at once, so the
  // response body is gone by the time it could be read. /me below checks
  // the identity and that the session is not capped.
  expect((await verified).status()).toBe(200);
  // Verify answers, then the page does a full load to `next`: wait for it.
  await page.waitForURL((u) => !u.pathname.startsWith("/sign-in"), {
    waitUntil: "load",
  });

  // The API agrees on the code session: the invited row, a member, uncapped.
  const meRes = await page.request.get(`${A.app}${R.me}`, {
    headers: { "x-oa-request": "1" },
  });
  expect(meRes.status()).toBe(200);
  const me = (await meRes.json()) as Me;
  expect(me.user).toMatchObject({ id: r.id, email: invited, role: "member" });
  expect(me.auth).toMatchObject({ method: "code", readOnly: false, cap: null });

  if (me.flags[ONBOARDING_WIZARD_V1_FLAG]) {
    // #6109 / #6165: when onboarding.wizard_v1 is on, a newly invited member
    // lands on Screen 1 ("Confirm your name") instead of DisplayNamePrompt or
    // Welcome. Complete Step 1 and skip to Library.
    await expect(
      page.getByRole("heading", { level: 1, name: "Confirm your name" }),
    ).toBeVisible();
    await expect(
      page.getByRole("dialog", { name: "What do you like to be called?" }),
    ).toHaveCount(0);
    const name = page.getByRole("textbox", { name: "Your name" });
    await name.fill(`T19 ${RUN} invited`);
    await expect(name).toHaveValue(`T19 ${RUN} invited`);
    await page.getByRole("button", { name: "Continue →" }).click();
    await expect(
      page.getByRole("heading", {
        level: 1,
        name: "Tell us what brings you here",
      }),
    ).toBeVisible();
    await page
      .getByRole("button", { name: "Go to step 5: First Artifact" })
      .click();
    const dismissed = page.waitForResponse(
      (res) =>
        new URL(res.url()).pathname === R.onboarding &&
        res.request().method() === "PATCH",
    );
    await page
      .getByRole("button", { name: "Skip straight to team Library" })
      .click();
    expect((await dismissed).status()).toBe(200);
    await expect(
      page.getByRole("heading", { level: 1, name: "Library" }),
    ).toBeVisible();
    await expect(
      page.getByRole("dialog", { name: "What do you like to be called?" }),
    ).toHaveCount(0);
    const onboarding = await page.request.get(`${A.app}${R.onboarding}`, {
      headers: { "x-oa-request": "1" },
    });
    expect(onboarding.status()).toBe(200);
    expect(await onboarding.json()).toMatchObject({
      hasArtifacts: false,
      wizard: {
        status: "dismissed",
        shouldShow: false,
        displayName: `T19 ${RUN} invited`,
      },
    });
    await expect(page).toHaveURL(`${A.app}/`);
    return;
  }

  // The name prompt shows only when the server says a name is needed (an
  // invite may already carry one); /me decides, so the test never races it.
  // It comes first on the Library: the Welcome redirect waits for it (#3130).
  if (me.needsDisplayName) {
    const ask = page.getByRole("dialog", {
      name: "What do you like to be called?",
    });
    const name = ask.getByRole("textbox", { name: "Your name" });
    await name.fill(`T19 ${RUN} invited`);
    await expect(name).toHaveValue(`T19 ${RUN} invited`);
    await ask.getByRole("button", { name: "Save" }).click();
    await expect(ask).toHaveCount(0);
  }
  if (me.flags[ONBOARDING_INSPIRATION_FLAG]) {
    // #5055 skips Welcome. Shared pages or folders can hide Quick start,
    // but the new member's onboarding still appears on Library. When
    // onboarding.desktop_first (#5851) is on and a supported desktop OS is
    // detected, Get started sits inside the "Staying in the browser?" details
    // disclosure underneath the "Get Open Artifacts Desktop" hero card.
    await expect(
      page.getByRole("heading", { level: 1, name: "Library" }),
    ).toBeVisible();
    const desktopFirst = Boolean(me.flags["onboarding.desktop_first"]);
    await expect(
      page.getByRole("region", {
        name: desktopFirst
          ? /^(Get started|Get Open Artifacts Desktop)$/
          : "Get started",
      }),
    ).toBeVisible();
    if (
      desktopFirst &&
      (await page
        .getByRole("region", { name: "Get Open Artifacts Desktop" })
        .isVisible())
    ) {
      await page.getByText("Staying in the browser?").click();
      await expect(
        page.getByRole("region", { name: "Get started" }),
      ).toBeVisible();
    }
    const onboarding = await page.request.get(`${A.app}${R.onboarding}`, {
      headers: { "x-oa-request": "1" },
    });
    expect(onboarding.status()).toBe(200);
    expect(await onboarding.json()).toMatchObject({
      welcomeId: null,
      hasArtifacts: false,
    });
    await expect(page).toHaveURL(`${A.app}/`);
    return;
  }

  // A new member's first Library opens their own Welcome (#2632).
  await page.waitForURL(/\/a\//);
  await expect(
    page.getByRole("heading", { level: 1, name: "Welcome" }),
  ).toBeVisible();
});

test("an outside guest logs in by code, sees only Shared with me, and is read-only", {
  tag: "@gate",
}, async ({ browser }) => {
  const admin = await person(browser, "admin", "admin");
  const guest = email("guest");
  const title = `T19 ${RUN} guest page`;
  const { id } = await publish(admin, liveHtml(title));
  const share = await json<ShareResult>(
    await api(admin, R.shares(id), {
      method: "PUT",
      body: JSON.stringify({ email: guest, role: "viewer" }),
    }),
  );
  expect(share.recipient).toBeUndefined();
  expect(share.signInMethods).toEqual(["email"]);

  const page = await askForCode(browser, guest);
  const got = await otp(guest);
  if (!("code" in got))
    throw new Error(`no code for the guest (${got.outcome})`);
  await page.getByRole("textbox", { name: "Code" }).fill(got.code);
  await page.getByRole("button", { name: "Log in", exact: true }).click();

  // A guest's home is Shared with you (#2590), and it's the only place they can go.
  await expect(page).toHaveURL(/\/shared$/);
  // A new code account has no name yet: the first page asks for one.
  const ask = page.getByRole("dialog", {
    name: "What do you like to be called?",
  });
  await ask
    .getByRole("textbox", { name: "Your name" })
    .fill(`T19 ${RUN} guest`);
  await ask.getByRole("button", { name: "Save" }).click();
  await expect(ask).toHaveCount(0);
  const primary = page.getByRole("navigation", { name: "Primary" });
  await expect(
    // #2590 renamed it for guests; either name passes on an older release.
    primary.getByRole("link", { name: /^Shared with (you|me)$/ }),
  ).toBeVisible();
  await expect(primary.getByRole("link", { name: "Library" })).toHaveCount(0);
  // No spaces or folder rail for guests.
  for (const name of ["Spaces", "My Artifacts", "Shared folders"])
    await expect(page.getByRole("navigation", { name })).toHaveCount(0);

  await page.getByRole("link", { name: title }).first().click();
  await expect(page).toHaveURL(new RegExp(`/a/${id}`));
  await expect(
    page.getByRole("heading", { level: 1, name: title }),
  ).toBeVisible();
  const req = page.request;
  const me = (await (
    await req.get(`${A.app}${R.me}`, { headers: { "x-oa-request": "1" } })
  ).json()) as Me;
  expect(me.user).toMatchObject({ email: guest, role: "guest" });
  await expect(page.locator("[data-guest-bar]")).toBeVisible();
  await expectReadOnlyDetails(page);
  await expect(
    page.getByRole("button", { name: "Share", exact: true }),
  ).toHaveCount(0);

  const write = await req.put(`${A.app}${R.dataDoc(id, "t19", "x")}`, {
    headers: { "x-oa-request": "1" },
    data: { v: 1 },
  });
  // A guest is capped, so data.write fails for them whatever dataWriters
  // says; that isn't an editors-only refusal, so it's 404, not 403
  // data_editors_only (apps/server/src/auth/policy.ts can "data.write" and
  // editorsOnlyRefusal; apps/server/src/runtime/routes.ts).
  expect(write.status()).toBe(404);
});
