// #2619 Way B Slice 3: Settings > Integrations (owner/admin self-hosted GitHub
// App manifest flow, Worker secrets setup copy, permissions verify, connected
// repos CRUD, private-repo ACLs excluding guests, insiderLogins) + per-agent
// and PAT GitHub repo reads opt-in switches on Settings > Connections.

import type { GithubAppView, GithubRepoView, Me, Member } from "@oa/shared";
import { createHandlers, fixtures } from "@oa/shared/mocks";
import {
  cleanup,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildPinnedGithubManifestAction,
  setGithubManifestSubmitterForTest,
} from "../src/settings/Integrations";
import {
  calls,
  findVisibleToast,
  installHarness,
  mount,
  mountHosted,
  seen,
  server,
} from "./harness";

installHarness();

afterEach(() => {
  setGithubManifestSubmitterForTest(null);
});

const asRole = (role: Me["user"]["role"]) =>
  http.get("*/api/v1/me", () =>
    HttpResponse.json({
      ...fixtures.me,
      user: { ...fixtures.me.user, role },
    }),
  );

const seedGithub = (opts: {
  app?: Partial<GithubAppView>;
  repos?: GithubRepoView[];
  members?: Member[];
}) => {
  const handlers = createHandlers({
    github: { app: opts.app, repos: opts.repos },
  });
  server.use(...handlers);
  if (opts.members) {
    server.use(
      http.get("*/api/v1/members", () => HttpResponse.json(opts.members)),
    );
  }
};

describe("buildPinnedGithubManifestAction", () => {
  it("accepts GitHub personal and organization manifest URLs and appends state", () => {
    expect(
      buildPinnedGithubManifestAction(
        "https://github.com/settings/apps/new",
        "state-123",
      ),
    ).toBe("https://github.com/settings/apps/new?state=state-123");
    expect(
      buildPinnedGithubManifestAction(
        "https://github.com/organizations/acme-inc/settings/apps/new",
        "state-456",
      ),
    ).toBe(
      "https://github.com/organizations/acme-inc/settings/apps/new?state=state-456",
    );
  });

  it("refuses non-GitHub origins, http, credentials, fragments, unexpected paths, or empty state", () => {
    expect(
      buildPinnedGithubManifestAction(
        "http://github.com/settings/apps/new",
        "s",
      ),
    ).toBeNull();
    expect(
      buildPinnedGithubManifestAction(
        "https://evil.example/settings/apps/new",
        "s",
      ),
    ).toBeNull();
    expect(
      buildPinnedGithubManifestAction("https://github.com/login/oauth", "s"),
    ).toBeNull();
    expect(
      buildPinnedGithubManifestAction(
        "https://user@github.com/settings/apps/new",
        "s",
      ),
    ).toBeNull();
    expect(
      buildPinnedGithubManifestAction(
        "https://github.com/settings/apps/new#frag",
        "s",
      ),
    ).toBeNull();
    expect(
      buildPinnedGithubManifestAction(
        "https://github.com/settings/apps/new",
        "   ",
      ),
    ).toBeNull();
  });
});

describe("Settings > Integrations access and hosted gating", () => {
  it("shows Integrations tab to self-hosted owners and admins", async () => {
    mount("/settings/integrations");
    const nav = await screen.findByRole("navigation", {
      name: "Settings sections",
    });
    expect(
      await within(nav).findByRole("link", { name: "Integrations" }),
    ).toHaveAttribute("aria-current", "page");
    expect(
      await screen.findByRole("button", { name: "Connect GitHub" }),
    ).toBeVisible();
  });

  it("allows self-hosted admins onto Settings > Integrations", async () => {
    server.use(asRole("admin"));
    mount("/settings/integrations");
    expect(
      await screen.findByRole("heading", { name: "GitHub App" }),
    ).toBeVisible();
  });

  it("hides Integrations tab and redirects members away without calling GitHub routes", async () => {
    server.use(asRole("member"));
    const router = mount("/settings/integrations");
    await waitFor(() =>
      expect(router.state.location.pathname).toBe("/settings/connections"),
    );
    const nav = await screen.findByRole("navigation", {
      name: "Settings sections",
    });
    expect(
      within(nav).queryByRole("link", { name: "Integrations" }),
    ).toBeNull();
    expect(
      seen.some((u) => u.pathname.startsWith("/api/v1/integrations/github")),
    ).toBe(false);
  });

  it("redirects guests from /settings/integrations to /shared", async () => {
    server.use(asRole("guest"));
    const router = mount("/settings/integrations");
    await waitFor(() => expect(router.state.location.pathname).toBe("/shared"));
  });

  it("hides Integrations tab on hosted instances and renders self-hosted notice with zero GitHub API calls", async () => {
    mountHosted("/settings/integrations");
    expect(
      await screen.findByText(/available on self-hosted instances/i),
    ).toBeVisible();
    const nav = await screen.findByRole("navigation", {
      name: "Settings sections",
    });
    expect(
      within(nav).queryByRole("link", { name: "Integrations" }),
    ).toBeNull();
    expect(
      seen.some((u) => u.pathname.startsWith("/api/v1/integrations/github")),
    ).toBe(false);
  });
});

describe("Connect GitHub manifest flow & callback banners", () => {
  it("submits a pinned POST form with hidden manifest payload for organization setup", async () => {
    const submitted: { action: string; method: string; manifest: string }[] =
      [];
    setGithubManifestSubmitterForTest((form) => {
      const input = form.querySelector<HTMLInputElement>(
        'input[name="manifest"]',
      );
      submitted.push({
        action: form.action,
        method: form.method.toUpperCase(),
        manifest: input?.value ?? "",
      });
    });

    const posts = calls("POST");
    mount("/settings/integrations");
    const org = await screen.findByLabelText(/GitHub organization/i);
    const name = screen.getByLabelText(/App name/i);
    fireEvent.change(org, { target: { value: "acme-inc" } });
    fireEvent.change(name, { target: { value: "Acme Reader" } });
    fireEvent.click(screen.getByRole("button", { name: "Connect GitHub" }));

    await waitFor(() => expect(submitted).toHaveLength(1));
    expect(
      posts.some((c) => c.path === "/api/v1/integrations/github/app/manifest"),
    ).toBe(true);
    expect(submitted[0]?.method).toBe("POST");
    expect(submitted[0]?.action).toBe(
      "https://github.com/organizations/acme-inc/settings/apps/new?state=mock-manifest-state-12345",
    );
    const manifest = JSON.parse(submitted[0]?.manifest ?? "{}") as {
      name: string;
      default_permissions: Record<string, string>;
    };
    expect(manifest.name).toBe("Acme Reader");
    expect(
      Object.values(manifest.default_permissions).every((v) => v === "read"),
    ).toBe(true);
  });

  it("validates bad GitHub organization names inline without posting", async () => {
    const posts = calls("POST");
    mount("/settings/integrations");
    const org = await screen.findByLabelText(/GitHub organization/i);
    fireEvent.change(org, { target: { value: "dependabot[bot]" } });
    fireEvent.click(screen.getByRole("button", { name: "Connect GitHub" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      /valid GitHub organization/i,
    );
    expect(posts).toHaveLength(0);
  });

  it("refuses to submit a form if the server returns an unpinned actionUrl", async () => {
    const submitSpy = vi.fn();
    setGithubManifestSubmitterForTest(submitSpy);
    server.use(
      http.post("*/api/v1/integrations/github/app/manifest", () =>
        HttpResponse.json({
          actionUrl: "https://evil.example/settings/apps/new",
          manifest: "{}",
          state: "s123",
        }),
      ),
    );
    mount("/settings/integrations");
    fireEvent.click(
      await screen.findByRole("button", { name: "Connect GitHub" }),
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(
      /unexpected GitHub setup redirect URL/i,
    );
    expect(submitSpy).not.toHaveBeenCalled();
  });

  it("shows connected callback notice and expanded owner-only Worker secrets guide", async () => {
    seedGithub({
      app: {
        configured: true,
        readReady: false,
        appId: "421098",
        slug: "acme-oa-reader",
        permissionsOk: true,
        permissionsError: null,
        permissionsCheckedAt: "2026-11-30T09:00:00.000Z",
        hasPrivateKey: false,
      },
    });
    mount(
      "/settings/integrations?github=connected&app_id=421098&slug=acme-oa-reader",
    );
    expect(await screen.findByText("GitHub App created")).toBeVisible();
    expect(
      screen.getByText(
        /discarded GitHub's generated private key and webhook secret right away/i,
      ),
    ).toBeVisible();
    expect(
      await screen.findByText(/Finish owner-only Worker secrets setup/i),
    ).toBeVisible();
    expect(screen.getByText("GITHUB_APP_PRIVATE_KEY")).toBeVisible();
    expect(screen.getByText("GITHUB_WEBHOOK_SECRET")).toBeVisible();
    expect(screen.getByText("GITHUB_APP_PRIVATE_KEY_NEXT")).toBeVisible();
    expect(screen.getByText("GITHUB_WEBHOOK_SECRET_NEXT")).toBeVisible();
    expect(
      screen.getByText(/Never paste them into chat or hand them to an agent/i),
    ).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Verify permissions" }),
    ).toBeDisabled();
  });

  it("maps known github_error codes and never echoes unrecognized query strings", async () => {
    mount("/settings/integrations?github_error=writable_permissions");
    expect(await screen.findByText("GitHub setup didn't finish")).toBeVisible();
    expect(
      screen.getByText(/has write permissions, which Open Artifacts refuses/i),
    ).toBeVisible();

    mount("/settings/integrations?github_error=INJECTED_PAYLOAD_DO_NOT_ECHO");
    expect(
      await screen.findByText(
        "Couldn't finish connecting GitHub. Start Connect GitHub again.",
      ),
    ).toBeVisible();
    expect(screen.queryByText(/INJECTED_PAYLOAD_DO_NOT_ECHO/)).toBeNull();
  });

  it("handles prototype-key github_error values (__proto__, constructor) safely with generic copy", async () => {
    for (const key of ["__proto__", "constructor", "toString"]) {
      mount(`/settings/integrations?github_error=${key}`);
      expect(
        await screen.findByText(
          "Couldn't finish connecting GitHub. Start Connect GitHub again.",
        ),
      ).toBeVisible();
      cleanup();
    }
  });
});

describe("Configured GitHub App verify & disconnect", () => {
  it("verifies permissions and transitions status, then disconnects after confirmation", async () => {
    seedGithub({
      app: {
        configured: true,
        readReady: false,
        appId: "421098",
        slug: "acme-oa-reader",
        permissionsOk: false,
        permissionsError: "writable_permissions",
        permissionsCheckedAt: "2026-11-30T09:00:00.000Z",
        hasPrivateKey: true,
      },
    });
    mount("/settings/integrations");
    expect(await screen.findByText("Shared GitHub reads paused")).toBeVisible();
    // Secrets are already configured in writable state: keep guide collapsed.
    expect(
      screen.queryByText(/Finish owner-only Worker secrets setup/i),
    ).toBeNull();
    expect(screen.getByText(/Worker secrets & key rotation/i)).toBeVisible();

    const verifyBtn = screen.getByRole("button", {
      name: "Verify permissions",
    });
    expect(verifyBtn).toBeEnabled();
    fireEvent.click(verifyBtn);
    await screen.findByText("Read-only permissions confirmed with GitHub.");
    expect(await screen.findByText("Ready")).toBeVisible();

    fireEvent.click(
      screen.getByRole("button", { name: "Disconnect GitHub App" }),
    );
    const dlg = await screen.findByRole("alertdialog", {
      name: "Disconnect GitHub App?",
    });
    fireEvent.click(within(dlg).getByRole("button", { name: "Disconnect" }));
    expect(
      await screen.findByRole("button", { name: "Connect GitHub" }),
    ).toBeVisible();
  });
});

describe("Connected repositories CRUD, private-repo ACLs, and insiderLogins", () => {
  const members: Member[] = [
    ...fixtures.members,
    {
      id: "u_guest",
      email: "guest@partner.org",
      name: "External Guest",
      role: "guest",
      lastSeenAt: "2026-11-30T08:00:00.000Z",
    },
  ];

  it("adds a private repo with insiders and member ACLs (excluding guests), edits it, and removes it", async () => {
    seedGithub({
      app: {
        configured: true,
        readReady: true,
        appId: "421098",
        slug: "acme-oa-reader",
        permissionsOk: true,
        hasPrivateKey: true,
      },
      repos: [],
      members,
    });
    mount("/settings/integrations");
    expect(
      await screen.findByText("No repositories connected yet."),
    ).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Add repository" }));
    const dialog = await screen.findByRole("dialog", {
      name: "Add GitHub repository",
    });

    // Guests must NEVER be offered in private-repo access list.
    expect(await within(dialog).findByText(/Ada Lovelace/)).toBeVisible();
    expect(within(dialog).getByText(/Bob Builder/)).toBeVisible();
    expect(within(dialog).queryByText(/External Guest/)).toBeNull();
    expect(within(dialog).queryByText(/guest@partner\.org/)).toBeNull();

    // Bad GitHub login rejected inline.
    fireEvent.change(
      within(dialog).getByLabelText(/GitHub accounts that can wake agents/i),
      {
        target: { value: "bad login!" },
      },
    );
    fireEvent.click(within(dialog).getByRole("button", { name: "Add" }));
    expect(within(dialog).getByRole("alert")).toHaveTextContent(
      /isn't a valid GitHub login/i,
    );

    // Valid repo, installation ID, wake accounts, and allowed member.
    fireEvent.change(within(dialog).getByLabelText(/^Repository$/i), {
      target: { value: "Acme/Core" },
    });
    fireEvent.change(within(dialog).getByLabelText(/Installation ID/i), {
      target: { value: "77001122" },
    });
    fireEvent.change(
      within(dialog).getByLabelText(/GitHub accounts that can wake agents/i),
      {
        target: { value: "ada-dev, dependabot[bot]" },
      },
    );
    fireEvent.click(within(dialog).getByRole("button", { name: "Add" }));
    expect(within(dialog).getByText("ada-dev")).toBeVisible();
    expect(within(dialog).getByText("dependabot[bot]")).toBeVisible();

    fireEvent.click(within(dialog).getByLabelText(/Bob Builder/));
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Add repository" }),
    );

    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "Add GitHub repository" }),
      ).toBeNull(),
    );
    expect(
      await screen.findByRole("link", { name: "acme/core" }),
    ).toBeVisible();
    expect(screen.getByText(/1 member allowed \(Bob Builder\)/)).toBeVisible();
    expect(screen.getByText("Wakes agents:")).toBeVisible();
    expect(screen.getByText("dependabot[bot]")).toBeVisible();

    // Manage repo: switch to public and remove an account.
    fireEvent.click(screen.getByRole("button", { name: "Manage acme/core" }));
    const editDlg = await screen.findByRole("dialog", {
      name: "Manage acme/core",
    });
    fireEvent.click(
      within(editDlg).getByRole("button", {
        name: "Remove account dependabot[bot]",
      }),
    );
    fireEvent.click(within(editDlg).getByRole("radio", { name: "Public" }));
    fireEvent.click(
      within(editDlg).getByRole("button", { name: "Save changes" }),
    );

    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "Manage acme/core" }),
      ).toBeNull(),
    );
    expect(await screen.findByText("All active team members")).toBeVisible();
    expect(screen.queryByText("dependabot[bot]")).toBeNull();

    // Remove repo via confirm dialog.
    fireEvent.click(screen.getByRole("button", { name: "Remove acme/core" }));
    const confirm = await screen.findByRole("alertdialog", {
      name: 'Remove "acme/core"?',
    });
    fireEvent.click(within(confirm).getByRole("button", { name: "Remove" }));
    expect(
      await screen.findByText("No repositories connected yet."),
    ).toBeVisible();
  });
});

describe("Settings > Connections per-agent & PAT GitHub repo reads opt-in", () => {
  it("defaults OFF and toggles OAuth grant and PAT githubReads via PATCH", async () => {
    const patches = calls("PATCH");
    mount("/settings/connections");

    const oauthSwitch = await screen.findByRole("switch", {
      name: "GitHub repo reads for Example MCP client",
    });
    const patSwitch = await screen.findByRole("switch", {
      name: "GitHub repo reads for laptop",
    });
    expect(oauthSwitch).toHaveAttribute("aria-checked", "false");
    expect(oauthSwitch).toHaveAccessibleDescription(
      "Lets this app read pull requests, checks, files and diffs in the connected GitHub repositories you can read.",
    );
    expect(patSwitch).toHaveAttribute("aria-checked", "false");
    expect(patSwitch).toHaveAccessibleDescription(
      "Lets this token read pull requests, checks, files and diffs in the connected GitHub repositories you can read.",
    );

    fireEvent.click(oauthSwitch);
    await waitFor(() =>
      expect(oauthSwitch).toHaveAttribute("aria-checked", "true"),
    );
    expect(
      patches.some(
        (c) =>
          c.path.startsWith("/api/v1/oauth-clients/") &&
          (c.body as { githubReads?: boolean })?.githubReads === true,
      ),
    ).toBe(true);

    fireEvent.click(patSwitch);
    await waitFor(() =>
      expect(patSwitch).toHaveAttribute("aria-checked", "true"),
    );
    expect(
      patches.some(
        (c) =>
          c.path.startsWith("/api/v1/tokens/") &&
          (c.body as { githubReads?: boolean })?.githubReads === true,
      ),
    ).toBe(true);

    // Toggle both back OFF.
    fireEvent.click(oauthSwitch);
    await waitFor(() =>
      expect(oauthSwitch).toHaveAttribute("aria-checked", "false"),
    );
    fireEvent.click(patSwitch);
    await waitFor(() =>
      expect(patSwitch).toHaveAttribute("aria-checked", "false"),
    );
  });

  it("rolls back and toasts danger when PATCH githubReads fails", async () => {
    server.use(
      http.patch("*/api/v1/oauth-clients/:grantId", () =>
        HttpResponse.json(
          { error: { code: "forbidden", message: "Browser session required" } },
          { status: 403 },
        ),
      ),
    );
    mount("/settings/connections");
    const oauthSwitch = await screen.findByRole("switch", {
      name: "GitHub repo reads for Example MCP client",
    });
    fireEvent.click(oauthSwitch);
    await findVisibleToast("Browser session required");
    expect(oauthSwitch).toHaveAttribute("aria-checked", "false");
  });

  it("hides GitHub repo reads switches on hosted instances", async () => {
    mountHosted("/settings/connections");
    await screen.findByRole("region", { name: "Connected apps" });
    await screen.findByRole("region", { name: "Personal access tokens" });
    expect(
      screen.queryByRole("switch", { name: /GitHub repo reads/i }),
    ).toBeNull();
  });

  it("hides GitHub repo reads switches for revoke-only (restricted) callers", async () => {
    server.use(
      http.get("*/api/v1/me", () =>
        HttpResponse.json({
          ...fixtures.me,
          auth: {
            method: "google",
            readOnly: false,
            cap: "restricted",
            expiresAt: null,
          },
        }),
      ),
    );
    mount("/settings/connections");
    await screen.findByRole("region", { name: "Connected apps" });
    expect(
      screen.queryByRole("switch", { name: /GitHub repo reads/i }),
    ).toBeNull();
  });
});
