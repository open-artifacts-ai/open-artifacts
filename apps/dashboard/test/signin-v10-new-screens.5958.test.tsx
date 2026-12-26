// #5958: named workspace invite and full no-access screens (DoR dq3Yp4PywsnN2wrB v8).
import { AUTH } from "@oa/shared";
import { fireEvent, screen } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { beforeEach, expect, it } from "vitest";
import { resetLayersClock } from "../src/pages/auth/Layers";
import { calls, installHarness, mount, mountHosted, server } from "./harness";

installHarness();

beforeEach(() => resetLayersClock());

it("named invite: flag off (404) renders the plain sign-in page", async () => {
  server.use(
    http.get(
      `*${AUTH.inviteInfo}`,
      () => new HttpResponse(null, { status: 404 }),
    ),
  );
  mountHosted("/sign-in?invite=u1.1700000000000.sig");
  expect(
    await screen.findByRole("heading", { name: "Log in to Acme Artifacts" }),
  ).toBeInTheDocument();
  expect(
    screen.getByRole("link", { name: "Continue with Google" }),
  ).toBeInTheDocument();
});

it("named invite: renders inviter, workspace, both buttons, sends code by invite token, and exits invite mode on 'use a different email'", async () => {
  const posts = calls("POST");
  mountHosted(
    "/sign-in?invite=u1.1700000000000.sig&next=%2Fa%2Fpage1",
    true,
    undefined,
    [
      http.get(`*${AUTH.inviteInfo}`, ({ request }) => {
        const t = new URL(request.url).searchParams.get("t");
        if (t !== "u1.1700000000000.sig")
          return new HttpResponse(null, { status: 404 });
        return HttpResponse.json({
          status: "active",
          inviter: "Maya Chen",
          workspace: "Acme",
          maskedEmail: "d\u2022\u2022\u2022@acme.com",
          methods: ["google", "email"],
        });
      }),
      http.post(`*${AUTH.codeRequest}`, async ({ request }) => {
        const body = (await request.json()) as {
          invite?: string;
          email?: string;
        };
        return HttpResponse.json(
          {
            maskedEmail: body.email
              ? "o\u2022\u2022\u2022@acme.com"
              : "d\u2022\u2022\u2022@acme.com",
            codeLength: 8,
            resendAfter: 30,
            expiresIn: 600,
          },
          { status: 202 },
        );
      }),
    ],
  );
  expect(
    await screen.findByRole("heading", {
      name: "Maya Chen invited you to Acme",
    }),
  ).toBeInTheDocument();
  expect(
    screen.getByText(
      "Join the pages, decisions and notes Acme shares with its agents.",
    ),
  ).toBeInTheDocument();
  const google = screen.getByRole("link", { name: "Join with Google" });
  expect(google).toHaveClass("b", "pri");
  expect(google).toHaveAttribute(
    "href",
    "/auth/login/google?next=%2Fa%2Fpage1",
  );
  const emailBtn = screen.getByRole("button", { name: "Email me a code" });
  expect(emailBtn).toHaveClass("b", "sec");
  expect(screen.getByText("d\u2022\u2022\u2022@acme.com")).toBeInTheDocument();
  expect(screen.queryByRole("textbox")).toBeNull();

  fireEvent.click(emailBtn);
  expect(
    await screen.findByRole("heading", { name: "Check your email" }),
  ).toBeInTheDocument();
  expect(screen.getByRole("textbox", { name: "Code" })).toBeInTheDocument();
  expect(posts.find((c) => c.path === AUTH.codeRequest)?.body).toEqual({
    invite: "u1.1700000000000.sig",
    next: "/a/page1",
  });

  // Clicking "use a different email" exits invite mode cleanly and shows the Email input.
  fireEvent.click(
    screen.getByRole("button", { name: "use a different email" }),
  );
  const emailInput = await screen.findByRole("textbox", { name: "Email" });
  expect(emailInput).toBeInTheDocument();
  fireEvent.change(emailInput, { target: { value: "other@acme.com" } });
  fireEvent.click(screen.getByRole("button", { name: "Email me a code" }));
  expect(
    await screen.findByRole("heading", { name: "Check your email" }),
  ).toBeInTheDocument();
  const codePosts = posts.filter((c) => c.path === AUTH.codeRequest);
  expect(codePosts.at(-1)?.body).toEqual({
    email: "other@acme.com",
    next: "/a/page1",
  });
});

it("named invite: email-only invite promotes the email code button to primary", async () => {
  server.use(
    http.get(`*${AUTH.inviteInfo}`, () =>
      HttpResponse.json({
        status: "active",
        inviter: "Maya Chen",
        workspace: "Acme",
        maskedEmail: "d\u2022\u2022\u2022@acme.com",
        methods: ["email"],
      }),
    ),
  );
  mountHosted("/sign-in?invite=u2.1700000000000.sig");
  expect(
    await screen.findByRole("heading", {
      name: "Maya Chen invited you to Acme",
    }),
  ).toBeInTheDocument();
  expect(screen.queryByRole("link", { name: "Join with Google" })).toBeNull();
  expect(screen.getByRole("button", { name: "Email me a code" })).toHaveClass(
    "b",
    "pri",
  );
});

it("named invite: expired invite shows the expired screen in direct mode", async () => {
  server.use(
    http.get(`*${AUTH.inviteInfo}`, () =>
      HttpResponse.json({ status: "expired", workspace: "Acme" }),
    ),
  );
  mountHosted("/sign-in?invite=u1.1700000000000.old");
  expect(
    await screen.findByRole("heading", { name: "This invite has expired" }),
  ).toBeInTheDocument();
  expect(
    screen.getByText("Ask whoever invited you to Acme to send a new one."),
  ).toBeInTheDocument();
  expect(
    screen.getByRole("link", { name: "Log in with another account" }),
  ).toHaveClass("b", "sec");
});

it("named invite: expired invite shows the expired screen in self-hosted Access mode", async () => {
  server.use(
    http.get("*/auth/providers", () =>
      HttpResponse.json({
        mode: "access",
        hosted: false,
        providers: [{ id: "access", start: "/auth/login" }],
      }),
    ),
    http.get(`*${AUTH.inviteInfo}`, () =>
      HttpResponse.json({ status: "expired", workspace: "Acme" }),
    ),
  );
  mount("/sign-in?invite=u1.1700000000000.old");
  expect(
    await screen.findByRole("heading", { name: "This invite has expired" }),
  ).toBeInTheDocument();
  expect(
    screen.getByText("Ask whoever invited you to Acme to send a new one."),
  ).toBeInTheDocument();
  expect(
    screen.getByRole("link", { name: "Log in with another account" }),
  ).toHaveClass("b", "sec");
});

it("full no-access on /sign-in?error=no_access: flag off keeps the inline alert, flag on shows the quiet dead end", async () => {
  server.use(
    http.get(`*${AUTH.refused}`, () => new HttpResponse(null, { status: 404 })),
  );
  mountHosted("/sign-in?error=no_access&via=google");
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "This Google account doesn't have access here yet.",
  );
});

it("full no-access on /sign-in?error=no_access: renders the refused email when present", async () => {
  server.use(
    http.get(`*${AUTH.refused}`, () =>
      HttpResponse.json({ email: "maya@gmail.com" }),
    ),
  );
  mountHosted("/sign-in?error=no_access&via=google");
  expect(
    await screen.findByRole("heading", {
      name: "This account can't open Acme Artifacts",
    }),
  ).toBeInTheDocument();
  expect(screen.getByText("maya@gmail.com")).toBeInTheDocument();
  expect(screen.getByRole("link", { name: "Try another account" })).toHaveClass(
    "b",
    "pri",
  );
  expect(document.querySelector(".oa-auth .tiles.quiet")).not.toBeNull();
  expect(document.querySelector(".oa-auth .big")).not.toBeNull();
});

it("full no-access on /sign-in?error=no_access: omits the email sentence when cookie is absent", async () => {
  server.use(http.get(`*${AUTH.refused}`, () => HttpResponse.json({})));
  mountHosted("/sign-in?error=no_access&via=google");
  expect(
    await screen.findByRole("heading", {
      name: "This account can't open Acme Artifacts",
    }),
  ).toBeInTheDocument();
  expect(screen.queryByText(/You logged in as/)).toBeNull();
  expect(
    screen.getByText(
      "Ask an admin to invite you, or use the account your invite went to.",
    ),
  ).toBeInTheDocument();
});

it("full no-access preserves the share-link refusal code flow", async () => {
  server.use(
    http.get(`*${AUTH.refused}`, () =>
      HttpResponse.json({ email: "maya@gmail.com" }),
    ),
  );
  mountHosted("/sign-in?error=no_access&via=google&next=%2Fa%2Fpage1");
  expect(
    await screen.findByRole("heading", { name: "Log in to Acme Artifacts" }),
  ).toBeInTheDocument();
  expect(
    screen.getByRole("button", { name: "Email me a code" }),
  ).toBeInTheDocument();
});

it("full no-access on /no-access (self-hosted Access mode): renders refused email and reauth link", async () => {
  server.use(
    http.get("*/auth/providers", () =>
      HttpResponse.json({
        mode: "access",
        hosted: false,
        providers: [{ id: "access", start: "/auth/login" }],
      }),
    ),
    http.get("*/api/v1/me", () => new HttpResponse(null, { status: 401 })),
    http.get(`*${AUTH.refused}`, () =>
      HttpResponse.json({ email: "stranger@gmail.com" }),
    ),
  );
  mount("/no-access");
  expect(
    await screen.findByRole("heading", {
      name: "This account can't open Open Artifacts",
    }),
  ).toBeInTheDocument();
  expect(screen.getByText("stranger@gmail.com")).toBeInTheDocument();
  expect(
    screen.getByRole("link", { name: "Try another account" }),
  ).toHaveAttribute("href", `${AUTH.login}?reauth=1`);
});
