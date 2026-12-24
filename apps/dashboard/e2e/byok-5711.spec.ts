import { expect, test } from "@playwright/test";

// #5711 Slice 3: BYOK Settings & Library composer UX in mock mode.
const FLAGS_ON = "flags=agents.hosted_ai,ai.byok";

test.describe("BYOK (#5711)", () => {
  test("flag off renders zero BYOK UI in hosted and self-hosted", async ({
    page,
  }) => {
    for (const q of ["", "&hosted=plan-team"]) {
      await page.goto(`/settings/agents?flags=agents.hosted_ai${q}`);
      await expect(page.getByText(/Summon with/)).toBeVisible();
      await expect(page.locator("[data-byok-settings]")).toHaveCount(0);
    }
  });

  test("hosted paid: setup, test connection, fallback toggle, and self-hosted omits fallback", async ({
    page,
  }) => {
    await page.goto(`/settings/agents?${FLAGS_ON}&hosted=plan-team`);
    await expect(page.getByText("Open Artifacts credits")).toBeVisible();
    await page.getByRole("button", { name: "Bring your own key" }).click();
    await expect(page.getByText("One key for everyone")).toBeVisible();
    await expect(page.getByRole("switch")).toBeVisible();
    await page.getByLabel("API key").fill("sk-ant-valid-key-7K2M");
    await page.getByRole("button", { name: "Test connection" }).click();
    await expect(
      page.getByText("Connection successful. The model responded."),
    ).toBeVisible();

    // Self-hosted: no fallback toggle.
    await page.goto(`/settings/agents?${FLAGS_ON}`);
    await expect(page.getByText("Installation default")).toBeVisible();
    await page.getByRole("button", { name: "Bring your own key" }).click();
    await expect(page.getByRole("switch")).toHaveCount(0);
  });

  test("hosted free/trial shows Compare plans and inactive allows remove", async ({
    page,
  }) => {
    await page.goto(`/settings/agents?${FLAGS_ON}&hosted=plan-trial`);
    await expect(
      page.getByText(
        "Keep using your included credits. A workspace key is available on Solo, Team and Business.",
      ),
    ).toBeVisible();
    await expect(
      page.getByRole("link", { name: "Compare plans", exact: true }),
    ).toBeVisible();

    await page.goto(
      `/settings/agents?${FLAGS_ON}&hosted=plan-team&byok=inactive`,
    );
    await expect(
      page.getByText(
        "Using your own model key is paused until the plan is paid.",
      ),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Remove key" }),
    ).toBeVisible();
  });

  test("member sees non-admin summary without admin controls", async ({
    page,
  }) => {
    await page.goto(
      `/settings/agents?${FLAGS_ON}&hosted=plan-team&byok=connected&role=member`,
    );
    await expect(
      page.getByText("Workspace Anthropic key active"),
    ).toBeVisible();
    await expect(page.getByText(/Paid tier · DeepSeek active/)).toHaveCount(0);
    await expect(
      page.getByRole("radiogroup", { name: "Assistant model" }),
    ).toHaveCount(0);
    await expect(
      page.getByText("Powered by workspace Anthropic key"),
    ).toBeVisible();
    await expect(
      page.getByText("Claude Sonnet 5.6 · Managed by your workspace admin"),
    ).toBeVisible();
    await expect(page.getByRole("button", { name: "Remove key" })).toHaveCount(
      0,
    );

    // Owner with connected key + fallback off vs fallback on.
    await page.goto(
      `/settings/agents?${FLAGS_ON}&hosted=plan-team&byok=connected`,
    );
    await expect(
      page.getByText("Workspace Anthropic key active"),
    ).toBeVisible();
    await expect(page.getByText(/Paid tier · DeepSeek active/)).toHaveCount(0);
    await expect(
      page.getByRole("radiogroup", { name: "Assistant model" }),
    ).toHaveCount(0);

    await page.goto(
      `/settings/agents?${FLAGS_ON}&hosted=plan-team&byok=fallback`,
    );
    await expect(
      page.getByText("Workspace Anthropic key active"),
    ).toBeVisible();
    await expect(
      page.getByText(/Fallback · Open Artifacts credits/),
    ).toBeVisible();
    await expect(
      page.getByRole("radiogroup", { name: "Assistant model" }),
    ).toHaveCount(0);
  });

  test("Library composer shows private payer cue and post-turn fallback notice", async ({
    page,
  }) => {
    await page.goto(`/?${FLAGS_ON}&hosted=plan-team&byok=connected`);
    await page.getByRole("button", { name: "Open Assistant" }).first().click();
    const dialog = page.getByRole("dialog");
    await expect(
      dialog.getByText("Workspace Anthropic key · Claude Sonnet 5.6"),
    ).toBeVisible();
    await dialog.getByLabel("Prompt").fill("mock fallback 429");
    await dialog.getByRole("button", { name: "Send" }).click();
    await expect(
      dialog.getByText(
        "Used Open Artifacts credits for this reply because the provider reached its rate limit.",
      ),
    ).toBeVisible();
    await expect(
      dialog.getByText("Open Artifacts credits · DeepSeek v4.1 Flash"),
    ).toBeVisible();
  });
});
