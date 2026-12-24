import { createRequire } from "node:module";
import { expect, type Page, test } from "@playwright/test";

const AXE = createRequire(import.meta.url).resolve("axe-core/axe.min.js", {
  paths: [new URL("../../../packages/ui", import.meta.url).pathname],
});

const axeRun = async (page: Page): Promise<string[]> => {
  await page.addScriptTag({ path: AXE });
  return page.evaluate(async () => {
    // @ts-expect-error injected
    const r = await axe.run(document, { resultTypes: ["violations"] });
    return r.violations
      .filter(
        (x: { impact: string }) =>
          x.impact === "serious" || x.impact === "critical",
      )
      .map(
        (x: { id: string; impact: string; nodes: { target: string[] }[] }) =>
          `${x.impact} ${x.id}: ${x.nodes
            .map((n) => n.target.join(" "))
            .slice(0, 4)
            .join(" | ")}`,
      );
  });
};

type KgHits = {
  backlinks: number;
  entities: number;
  timeline: number;
  rulePut: number;
};

async function installKnowledgeGraphMocks(
  page: Page,
  {
    withSuggestions = false,
    empty = false,
  }: { withSuggestions?: boolean; empty?: boolean } = {},
) {
  await page.addInitScript(
    ({ withSuggestions, empty }) => {
      const hits: KgHits = {
        backlinks: 0,
        entities: 0,
        timeline: 0,
        rulePut: 0,
      };
      (window as unknown as { __kgHits: KgHits }).__kgHits = hits;
      let ruleEnabled = false;
      let entitiesList: Array<{
        entityId: string;
        kind: string;
        canonicalKey: string;
        displayName: string;
        source: string;
        status: string;
        confidence: number;
        evidence: string | null;
        reviewedAt: string | null;
        updatedAt: string;
      }> = empty
        ? []
        : [
            {
              entityId: "ent_finqore",
              kind: "company",
              canonicalKey: "domain:finqore.com",
              displayName: "FinQore",
              source: "auto_domain",
              status: "confirmed",
              confidence: 1,
              evidence: null,
              reviewedAt: null,
              updatedAt: "2026-12-20T12:00:00.000Z",
            },
            {
              entityId: "ent_stuart",
              kind: "person",
              canonicalKey: "email:stuart@finqore.com",
              displayName: "Stuart Layton",
              source: "auto_member",
              status: "confirmed",
              confidence: 1,
              evidence: null,
              reviewedAt: null,
              updatedAt: "2026-12-20T12:00:00.000Z",
            },
            {
              entityId: "ent_billing",
              kind: "project",
              canonicalKey: "folder:billing",
              displayName: "Billing",
              source: "auto_folder",
              status: "confirmed",
              confidence: 1,
              evidence: null,
              reviewedAt: null,
              updatedAt: "2026-12-20T12:00:00.000Z",
            },
            ...(withSuggestions
              ? [
                  {
                    entityId: "ent_renewals",
                    kind: "project",
                    canonicalKey: "project:renewals",
                    displayName: "Renewals",
                    source: "capture_ai",
                    status: "suggested",
                    confidence: 0.85,
                    evidence: "Mentioned in brief",
                    reviewedAt: null,
                    updatedAt: "2026-12-22T12:00:00.000Z",
                  },
                ]
              : []),
          ];

      const jsonRes = (body: unknown, status = 200) =>
        new Response(JSON.stringify(body), {
          status,
          headers: { "Content-Type": "application/json" },
        });

      const origFetch = window.fetch.bind(window);
      window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
        const rawUrl =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        const url = new URL(rawUrl, window.location.origin);
        const method = (
          init?.method ?? (input instanceof Request ? input.method : "GET")
        ).toUpperCase();
        const path = url.pathname;

        const blMatch = path.match(
          /^\/api\/v1\/artifacts\/([^/]+)\/backlinks$/,
        );
        if (blMatch && method === "GET") {
          hits.backlinks++;
          const artId = blMatch[1];
          return jsonRes(
            empty
              ? {
                  artifactId: artId,
                  backlinks: [],
                  total: 0,
                  nextCursor: null,
                  supersedes: [],
                  supersededBy: [],
                }
              : {
                  artifactId: artId,
                  backlinks: [
                    {
                      id: "bl_1",
                      sourceArtifactId: artId,
                      sourceTitle: "Launch checklist",
                      sourceFormat: "html",
                      linkKind: "artifact_ref",
                      sourceThreadId: null,
                      sourceCommentId: null,
                      targetThreadId: null,
                      targetCommentId: null,
                      updatedAt: "2026-12-20T12:00:00.000Z",
                    },
                    {
                      id: "bl_2",
                      sourceArtifactId: artId,
                      sourceTitle: "Customer rollout plan",
                      sourceFormat: "html",
                      linkKind: "artifact_ref",
                      sourceThreadId: null,
                      sourceCommentId: null,
                      targetThreadId: null,
                      targetCommentId: null,
                      updatedAt: "2026-12-18T12:00:00.000Z",
                    },
                  ],
                  total: 2,
                  nextCursor: null,
                  supersedes: [
                    {
                      id: "ln_1",
                      artifactId: artId,
                      title: "Choose pricing language",
                      format: "html",
                      direction: "supersedes",
                      sourceThreadId: null,
                      sourceCommentId: null,
                      targetThreadId: null,
                      targetCommentId: null,
                      createdAt: "2026-12-12T12:00:00.000Z",
                    },
                  ],
                  supersededBy: [
                    {
                      id: "ln_2",
                      artifactId: artId,
                      title: "Approve renewal wording",
                      format: "html",
                      direction: "superseded_by",
                      sourceThreadId: null,
                      sourceCommentId: null,
                      targetThreadId: null,
                      targetCommentId: null,
                      createdAt: "2026-12-22T12:00:00.000Z",
                    },
                  ],
                },
          );
        }

        const entListMatch = path.match(
          /^\/api\/v1\/artifacts\/([^/]+)\/entities$/,
        );
        if (entListMatch && method === "GET") {
          hits.entities++;
          return jsonRes({
            artifactId: entListMatch[1],
            entities: entitiesList,
          });
        }

        const entPatchMatch = path.match(
          /^\/api\/v1\/artifacts\/[^/]+\/entities\/([^/]+)$/,
        );
        if (entPatchMatch && method === "PATCH") {
          const entityId = entPatchMatch[1];
          const body =
            typeof init?.body === "string"
              ? (JSON.parse(init.body) as { status: "confirmed" | "dismissed" })
              : { status: "confirmed" as const };
          const existing = entitiesList.find((e) => e.entityId === entityId);
          const updated = existing
            ? {
                ...existing,
                status: body.status,
                reviewedAt: "2026-12-24T07:00:00.000Z",
                updatedAt: "2026-12-24T07:00:00.000Z",
              }
            : {
                entityId,
                kind: "project",
                canonicalKey: `project:${entityId}`,
                displayName: entityId,
                source: "capture_ai",
                status: body.status,
                confidence: 0.85,
                evidence: null,
                reviewedAt: "2026-12-24T07:00:00.000Z",
                updatedAt: "2026-12-24T07:00:00.000Z",
              };
          entitiesList = entitiesList
            .map((e) => (e.entityId === entityId ? updated : e))
            .filter((e) => e.status !== "dismissed");
          return jsonRes(updated);
        }
        if (entPatchMatch && method === "DELETE") {
          entitiesList = entitiesList.filter(
            (e) => e.entityId !== entPatchMatch[1],
          );
          return new Response(null, { status: 204 });
        }

        if (
          /^\/api\/v1\/entities\/[^/]+\/timeline$/.test(path) &&
          method === "GET"
        ) {
          hits.timeline++;
          return jsonRes({
            entity: {
              id: "ent_finqore",
              kind: "company",
              canonicalKey: "domain:finqore.com",
              displayName: "FinQore",
              aliases: [],
              artifactCount: 4,
              updatedAt: "2026-12-22T12:00:00.000Z",
            },
            items: [
              {
                kind: "decision",
                artifactId: "Cd5fGhJkLm6nPqRs",
                title: "Renewal brief",
                description: null,
                format: "html",
                version: 2,
                at: "2026-12-22T12:00:00.000Z",
                source: "auto_domain",
                question: "Approve renewal wording",
              },
              {
                kind: "artifact",
                artifactId: "Cd5fGhJkLm6nPqRt",
                title: "Launch checklist",
                description: null,
                format: "html",
                version: 1,
                at: "2026-12-20T12:00:00.000Z",
                source: "auto_domain",
              },
              {
                kind: "artifact",
                artifactId: "Cd5fGhJkLm6nPqRu",
                title: "FinQore renewal call",
                description: null,
                format: "html",
                version: 1,
                at: "2026-12-18T12:00:00.000Z",
                source: "capture_ai",
              },
              {
                kind: "decision",
                artifactId: "Cd5fGhJkLm6nPqRv",
                title: "Pricing notes",
                description: null,
                format: "html",
                version: 1,
                at: "2026-12-12T12:00:00.000Z",
                source: "auto_domain",
                question: "Choose pricing language",
              },
            ],
            nextCursor: null,
          });
        }

        if (/^\/api\/v1\/graph\/rules\//.test(path)) {
          if (method === "PUT") {
            hits.rulePut++;
            const body =
              typeof init?.body === "string"
                ? (JSON.parse(init.body) as { enabled: boolean })
                : { enabled: true };
            ruleEnabled = body.enabled;
          }
          return jsonRes({
            scopeKind: "folder",
            scopeId: "fldBilling123456",
            enabled: ruleEnabled,
            updatedAt: ruleEnabled ? "2026-12-24T07:00:00.000Z" : null,
          });
        }

        const res = await origFetch(input, init);
        if (
          res.ok &&
          /^\/api\/v1\/artifacts\/[A-Za-z0-9]+$/.test(path) &&
          method === "GET"
        ) {
          const ct = res.headers.get("content-type") ?? "";
          if (ct.includes("application/json")) {
            const json = await res.clone().json();
            if (
              json &&
              typeof json === "object" &&
              "id" in json &&
              !json.folder
            ) {
              json.folder = {
                id: "fldBilling123456",
                name: "Billing",
                parentId: null,
              };
              return new Response(JSON.stringify(json), {
                status: res.status,
                statusText: res.statusText,
                headers: res.headers,
              });
            }
          }
        }
        return res;
      };
    },
    { withSuggestions, empty },
  );
}

const getHits = (page: Page) =>
  page.evaluate(() => (window as unknown as { __kgHits: KgHits }).__kgHits);

test.describe("Knowledge Graph Slice 2 UI (#5718)", () => {
  test("flag off: hides entry button, blocks /entities/:id, zero requests", async ({
    page,
  }) => {
    await installKnowledgeGraphMocks(page);
    await page.setViewportSize({ width: 1280, height: 844 });
    await page.goto("/?flags=viewer.top_nav_v2");
    await page.getByRole("link", { name: "Landing page" }).first().click();
    await page.waitForURL(/\/a\//);
    await expect(page.locator("[data-connections-btn]")).toHaveCount(0);
    const hits1 = await getHits(page);
    expect(hits1.backlinks).toBe(0);
    expect(hits1.entities).toBe(0);

    await page.goto("/entities/ent_finqore?flags=viewer.top_nav_v2");
    await expect(page.getByText(/not found/i)).toBeVisible();
    const hits2 = await getHits(page);
    expect(hits2.timeline).toBe(0);
  });

  test("flag on: desktop connections, timeline, folder rule, and zero serious axe violations", async ({
    page,
  }) => {
    await installKnowledgeGraphMocks(page, { withSuggestions: true });
    await page.setViewportSize({ width: 1280, height: 844 });
    await page.emulateMedia({ colorScheme: "light" });
    await page.goto(
      "/a/Cd5fGhJkLm6nPqRs?flags=knowledge.graph,viewer.top_nav_v2",
    );

    await page.locator("[data-connections-btn]").click();
    const panel = page.locator("[data-connections-panel]");
    await expect(panel).toBeVisible();
    await expect(panel.getByText("Exact matches · Free")).toBeVisible();
    await expect(panel.getByText("FinQore")).toBeVisible();
    await expect(panel.getByText("Review suggestions")).toBeVisible();
    await expect(panel.getByText("Referenced by 2 pages")).toBeVisible();

    const violations = await axeRun(page);
    expect(violations, violations.join("\n")).toEqual([]);

    // Confirm suggestion
    await panel.locator("[data-confirm-suggestions]").click();
    await expect(panel.locator("[data-suggestions-card]")).toHaveCount(0);

    // Open Entity timeline
    await panel.getByRole("button", { name: "FinQore", exact: true }).click();
    await expect(panel.getByText("Company · finqore.com")).toBeVisible();
    await expect(panel.getByText("Approve renewal wording")).toBeVisible();
    await expect(panel.getByText("FinQore renewal call")).toBeVisible();

    // Back to Connections -> Folder rule
    await panel.locator("[data-conn-back]").click();
    await panel.locator("[data-folder-rule-btn]").click();
    await expect(panel.getByText("Folder settings")).toBeVisible();
    await panel.locator("[data-kg-rule-switch]").click();
    await expect(panel.getByText("Turn on for Billing?")).toBeVisible();
    await panel.locator("[data-kg-rule-confirm-yes]").click();
    await expect(panel.getByText("On · New items only")).toBeVisible();
    expect((await getHits(page)).rulePut).toBe(1);
  });

  test("flag on: mobile 390px layout and axe check", async ({ page }) => {
    await installKnowledgeGraphMocks(page);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.emulateMedia({ colorScheme: "dark" });
    await page.goto(
      "/a/Cd5fGhJkLm6nPqRs?flags=knowledge.graph,viewer.top_nav_v2",
    );

    await page.locator("[data-connections-btn]").click();
    const panel = page.locator("[data-connections-panel]");
    await expect(panel).toBeVisible();
    await expect(page.locator("aside[data-conn-sheet]")).toBeVisible();
    await expect(panel.locator(".oa-conn-grabber")).toBeVisible();
    await expect(panel.getByText("FinQore")).toBeVisible();
    // Verify the sheet sits above SheetBackdrop and is interactive.
    await panel.getByRole("button", { name: "FinQore", exact: true }).click();
    await expect(panel.getByText("Company · finqore.com")).toBeVisible();
    await panel.locator("[data-conn-back]").click();
    await expect(panel.getByText("Exact matches · Free")).toBeVisible();
    const overflow = await page.evaluate(
      () =>
        document.documentElement.scrollWidth >
        document.documentElement.clientWidth,
    );
    expect(overflow).toBe(false);

    const violations = await axeRun(page);
    expect(violations, violations.join("\n")).toEqual([]);
  });
});
