import {
  CONTEXT_BOOTSTRAP_FLAG,
  DEFAULT_RUNTIME_FLAGS,
  type MemoryProposal,
  type MemoryProposalsOutput,
  R,
} from "@oa/shared";
import { createHandlers, fixtures } from "@oa/shared/mocks";
import { expect, type Page, test } from "@playwright/test";
import { getResponse } from "msw";

const LONG_RULE = [
  "Lead with the change someone can use. Put the feature name in the first sentence only if it helps them find it. Never open with a ticket number or a list of internal changes.",
  "Audience and access",
  "For a new control, name the screen, the action and the result. For a fix, explain which behavior changed and who was affected. If someone must update a setting, give the steps in the order they appear.",
  "Example: “In Library, select a page and choose Move to keep its comments and history together.” Use the same labels as the interface, including capitalization.",
  "Evidence before publishing",
  "Before publishing, check the instructions with a member account as well as an owner. If access differs, say which role can complete the action. Remove internal links, names from test data and dates that have not been confirmed.",
  "Final handoff",
  "Read the notes aloud once. If a sentence requires two breaths, split the instructions into a short guide and keep the release note focused on the outcome. Send the owner a separate list of unresolved questions with one supporting link for each.",
].join("\n\n");

const LONG_SOURCE = [
  "Write shorter release notes",
  "Please lead with what changed for the user and keep each note to one sentence. Last week the first three lines were internal build fixes. Start from the change someone can actually see.",
  "Audience and access: check who gets the change. If an owner can set a rule but a member can only see the result, write two short notes under the appropriate headings using the exact labels on the screen.",
  "Evidence before publishing: verify in a running build using a fresh workspace and an existing workspace. Keep internal ticket numbers and real emails like sample@example.org out of public copy.",
  "Writing and review: keep one action per note. Lead with the outcome, then tell the reader how to get there. Put limitations next to the instructions they affect.",
  "Final handoff: compare every note with the review checklist. Remove duplicates, unshipped previews, and internal links. Leave announcements in draft until audience and dates are confirmed.",
].join("\n\n");

function buildProposals(count = 15): MemoryProposalsOutput {
  const titles = [
    "Write release notes for the reader",
    "Use semantic colors in Atlas",
    "Review small screens before shipping",
    "Keep real customer details out of examples",
    "Define unfamiliar terms once",
  ];
  const proposals: MemoryProposal[] = Array.from({ length: count }, (_, i) => ({
    id: `prop-${i + 1}`,
    batchId: "batch-e2e",
    source: "distill",
    title:
      i < 5
        ? (titles[i] as string)
        : `Standing rule ${i + 1} for project workflows`,
    summary: `Summary for rule ${i + 1}.`,
    body:
      i === 0
        ? LONG_RULE
        : `Detailed guidance for rule ${i + 1}. Follow this preference across future sessions.`,
    scope: i % 3 === 0 ? "global" : "project",
    project: i % 3 === 0 ? null : "atlas",
    cadence: "onDemand",
    provenance: {
      harnesses: [i % 2 === 0 ? "Claude Code" : "Codex"],
      occurrences: (i % 3) + 1,
    },
    redactionCount: i === 1 ? 1 : 0,
    status: "pending",
    createdAt: "2026-12-24T00:00:00.000Z",
    updatedAt: `2026-12-24T00:${String(i).padStart(2, "0")}:00.000Z`,
  }));
  return {
    batches: [
      {
        id: "batch-e2e",
        createdAt: "2026-12-24T00:00:00.000Z",
        updatedAt: "2026-12-24T00:00:00.000Z",
        proposals,
      },
    ],
  };
}

async function setupRoutes(
  page: Page,
  {
    bootstrap = true,
    hosted = true,
    proposals = buildProposals(15),
    theme = "light",
  }: {
    bootstrap?: boolean;
    hosted?: boolean;
    proposals?: MemoryProposalsOutput;
    theme?: "light" | "dark";
  } = {},
) {
  await page.addInitScript((t) => {
    document.documentElement.dataset.theme = t;
    window.localStorage.setItem("oa-theme", t);
  }, theme);

  const handlers = createHandlers({
    hosted,
    seedFolders: true,
    flags: {
      ...DEFAULT_RUNTIME_FLAGS,
      "memory.enabled": true,
      [CONTEXT_BOOTSTRAP_FLAG]: bootstrap,
      "agents.hosted_ai": true,
    },
  });

  await page.route("**/api/v1/**", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.pathname === R.me) {
      return route.fulfill({
        json: {
          ...fixtures.me,
          instance: { ...fixtures.me.instance, hosted },
          flags: {
            ...DEFAULT_RUNTIME_FLAGS,
            "memory.enabled": true,
            [CONTEXT_BOOTSTRAP_FLAG]: bootstrap,
            "agents.hosted_ai": true,
          },
          auth: {
            method: "access",
            readOnly: false,
            cap: null,
            expiresAt: null,
          },
          canConnect: true,
        },
      });
    }
    if (url.pathname === R.folders) {
      return route.fulfill({ json: { items: [], nextCursor: null } });
    }
    if (url.pathname === R.memoryProposals && req.method() === "GET") {
      return route.fulfill({ json: proposals });
    }
    if (url.pathname === R.memoryProposalsReview && req.method() === "POST") {
      const body = req.postDataJSON() as {
        action: string;
        items?: { id: string }[];
        ids?: string[];
      };
      const ids =
        body.action === "approve"
          ? (body.items ?? []).map((i) => i.id)
          : (body.ids ?? []);
      return route.fulfill({
        json: {
          results: ids.map((id) =>
            body.action === "approve"
              ? {
                  id,
                  outcome: "saved",
                  status: "approved",
                  artifactId: `art-${id}`,
                  alwaysOn: false,
                }
              : { id, outcome: "dismissed", status: "dismissed" },
          ),
          pending:
            Math.max(0, proposals.batches[0]?.proposals.length ?? 0) -
            ids.length,
        },
      });
    }
    const res = await getResponse(
      handlers,
      new Request(url, {
        method: req.method(),
        headers: { ...req.headers(), Authorization: "Bearer mock" },
      }),
    );
    if (res) {
      return route.fulfill({
        status: res.status,
        body: await res.text(),
        contentType: res.headers.get("content-type") ?? "application/json",
      });
    }
    return route.continue();
  });
}

test("flag OFF fails closed on /memory/import and /memory/review", async ({
  page,
}) => {
  await setupRoutes(page, { bootstrap: false });
  await page.goto("/memory/review?mock=off");
  await expect(
    page.getByRole("heading", { name: "Page not found" }),
  ).toBeVisible();
  await page.goto("/memory/import?mock=off");
  await expect(
    page.getByRole("heading", { name: "Page not found" }),
  ).toBeVisible();
});

test("review UI paginates 5 per page, retains selection across pages, and fits desktop and 390px without overflow", async ({
  page,
}) => {
  await setupRoutes(page, { bootstrap: true, hosted: true, theme: "light" });
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto("/memory/review?mock=off");

  await expect(
    page.getByRole("heading", { name: "Suggested memories" }),
  ).toBeVisible();
  await expect(page.getByText("1–5 of 15")).toBeVisible();
  await expect(page.getByLabel("Full rule")).toContainText(
    "Lead with the change someone can use.",
  );
  // Long multi-paragraph rule shows scroll progress and "End of rule" at bottom.
  await expect(page.getByText(/Scroll for more · \d+% shown/)).toBeVisible();
  await page.getByLabel("Full rule").evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
  await expect(page.getByText("End of rule")).toBeVisible();

  // Select item 1 on page 1, navigate to page 2, confirm selection count retained.
  await page.getByLabel("Select Write release notes for the reader").check();
  await expect(
    page.getByRole("button", { name: /Import selected \(1\)/ }),
  ).toBeEnabled();
  await page
    .locator("[data-memory-review-pagination]")
    .getByRole("button", { name: "Next" })
    .click();
  await expect(page.getByText("6–10 of 15")).toBeVisible();
  await expect(
    page.getByRole("button", { name: /Import selected \(1\)/ }),
  ).toBeVisible();

  // Confirm no horizontal overflow on desktop.
  const desktopOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth > window.innerWidth + 1,
  );
  expect(desktopOverflow).toBe(false);

  // Switch to 390px mobile and verify Show list toggle + zero overflow.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByRole("button", { name: "Show list" })).toBeVisible();
  await page.getByRole("button", { name: "Show list" }).click();
  await expect(page.getByRole("button", { name: "Hide list" })).toBeVisible();
  const mobileOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth > window.innerWidth + 1,
  );
  expect(mobileOverflow).toBe(false);
});

test("web import flow masks multi-paragraph source, shows end marker, and displays honest hosted/self-hosted copy", async ({
  page,
}) => {
  await setupRoutes(page, {
    bootstrap: true,
    hosted: false,
    proposals: { batches: [] },
  });
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto("/memory/import?mock=off");

  await expect(
    page.getByRole("heading", { name: "Import from a web app" }),
  ).toBeVisible();
  await page.getByLabel("Paste a summary").fill(LONG_SOURCE);
  await page.getByRole("button", { name: "Mask & preview" }).click();

  await expect(
    page.getByRole("heading", { name: "Review what leaves this device" }),
  ).toBeVisible();
  await expect(
    page.getByText(
      /Only the selected excerpts and their labels will be sent to .*Subject to workspace usage limits\./,
    ),
  ).toBeVisible();
  await expect(
    page.getByText(
      "Check for sensitive details before sending. You'll review each suggestion before saving it.",
    ),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Suggest memories" }),
  ).toBeEnabled();
  await expect(page.getByText(/sample@example\.org/)).toHaveCount(0);
  await expect(
    page.getByText(/characters · \d+ excerpts sent together/),
  ).toBeVisible();

  const sourceRegion = page.getByRole("region", { name: "Full source text" });
  await expect(sourceRegion).toBeVisible();
  await sourceRegion.evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
  await expect(page.getByText("End of source")).toBeVisible();

  // Verify hosted billing wording as well.
  await setupRoutes(page, {
    bootstrap: true,
    hosted: true,
    proposals: { batches: [] },
  });
  await page.goto("/memory/import?mock=off");
  await page.getByRole("button", { name: "Try sample" }).click();
  await page.getByRole("button", { name: "Mask & preview" }).click();
  await expect(
    page.getByText(
      /Only the selected excerpts and their labels will be sent to .*Uses your Assistant credits\./,
    ),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Suggest memories" }),
  ).toBeEnabled();
});
