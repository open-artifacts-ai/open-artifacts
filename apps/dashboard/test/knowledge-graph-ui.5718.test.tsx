import {
  type ArtifactBacklinksResponse,
  type ArtifactEntitiesResponse,
  type ArtifactEntityItem,
  type EntityTimelineResponse,
  type KgAutoExtractRule,
  KNOWLEDGE_GRAPH_FLAG,
  viewerPath,
} from "@oa/shared";
import { createHandlers, fixtures } from "@oa/shared/mocks";
import {
  cleanup,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it, vi } from "vitest";
import { arts, installHarness, mount, server } from "./harness";

installHarness();

const art = arts.find((a) => a.title === "Landing page") ?? arts[0];
if (!art) throw new Error("Missing artifact fixture");
const otherArt = arts.find((a) => a.id !== art.id) ?? art;

function mustEl<T extends Element>(el: T | null, label: string): T {
  if (!el) throw new Error(`Expected element: ${label}`);
  return el;
}

const sampleBacklinks: ArtifactBacklinksResponse = {
  artifactId: art.id,
  backlinks: [
    {
      id: "bl_1",
      sourceArtifactId: otherArt.id,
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
      sourceArtifactId: otherArt.id,
      sourceTitle: "Customer rollout plan",
      sourceFormat: "doc",
      linkKind: "comment_ref",
      sourceThreadId: "thr_1",
      sourceCommentId: "cmt_1",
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
      artifactId: otherArt.id,
      title: "Choose pricing language",
      format: "html",
      direction: "supersedes",
      sourceThreadId: null,
      sourceCommentId: null,
      targetThreadId: "thr_old",
      targetCommentId: "cmt_old",
      createdAt: "2026-12-12T12:00:00.000Z",
    },
  ],
  supersededBy: [
    {
      id: "ln_2",
      artifactId: otherArt.id,
      title: "Approve renewal wording",
      format: "html",
      direction: "superseded_by",
      sourceThreadId: "thr_new",
      sourceCommentId: "cmt_new",
      targetThreadId: null,
      targetCommentId: null,
      createdAt: "2026-12-22T12:00:00.000Z",
    },
  ],
};

const sampleEntities: ArtifactEntitiesResponse = {
  artifactId: art.id,
  entities: [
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
  ],
};

const sampleTimelinePage1: EntityTimelineResponse = {
  entity: {
    id: "ent_finqore",
    kind: "company",
    canonicalKey: "domain:finqore.com",
    displayName: "FinQore",
    aliases: [],
    artifactCount: 3,
    updatedAt: "2026-12-22T12:00:00.000Z",
  },
  items: [
    {
      kind: "decision",
      artifactId: art.id,
      title: "Renewal brief",
      description: null,
      format: "html",
      version: 2,
      at: "2026-12-22T12:00:00.000Z",
      source: "auto_domain",
      threadId: "thr_1",
      commentId: "cmt_1",
      question: "Approve renewal wording",
      optionLabel: "Approve",
    },
    {
      kind: "artifact",
      artifactId: otherArt.id,
      title: "Launch checklist",
      description: null,
      format: "html",
      version: 1,
      at: "2026-12-20T12:00:00.000Z",
      source: "auto_domain",
    },
  ],
  nextCursor: "cursor_page_2",
};

const sampleTimelinePage2: EntityTimelineResponse = {
  entity: sampleTimelinePage1.entity,
  items: [
    {
      kind: "artifact",
      artifactId: otherArt.id,
      title: "FinQore renewal call",
      description: null,
      format: "html",
      version: 1,
      at: "2026-12-18T12:00:00.000Z",
      source: "capture_ai",
    },
  ],
  nextCursor: null,
};

function setupMock({
  flagOn,
  hosted = true,
  role = "owner",
  canEdit = true,
  readOnly = false,
  cap = null,
  billingStatus,
  billingReason,
  folder = { id: "fldBilling123456", name: "Billing", parentId: null },
  entities = sampleEntities,
  backlinks = sampleBacklinks,
}: {
  flagOn: boolean;
  hosted?: boolean;
  role?: "owner" | "admin" | "member" | "guest";
  canEdit?: boolean;
  readOnly?: boolean;
  cap?: "restricted" | "guest" | "plan" | null;
  billingStatus?: "active" | "suspended";
  billingReason?: string;
  folder?: { id: string; name: string; parentId: string | null } | null;
  entities?: ArtifactEntitiesResponse;
  backlinks?: ArtifactBacklinksResponse;
}) {
  const hits = {
    backlinks: 0,
    entities: 0,
    includeSuggested: null as string | null,
    timeline: 0,
    timelineRefs: [] as string[],
    ruleGet: 0,
    rulePut: 0,
  };
  let entityState: ArtifactEntitiesResponse = {
    artifactId: entities.artifactId,
    entities: entities.entities.map((e) => ({ ...e })),
  };
  let ruleState: KgAutoExtractRule = {
    scopeKind: "folder",
    scopeId: folder?.id ?? "fldBilling123456",
    enabled: false,
    updatedAt: null,
  };
  const billing =
    billingStatus || billingReason
      ? {
          tier: "team",
          status: billingStatus ?? "active",
          trialEndsAt: null,
          graceUntil: null,
          creatorsThisMonth: 4,
          readOnly:
            billingReason === "solo_unpaid" || billingStatus === "suspended",
          reason: billingReason ?? null,
        }
      : fixtures.me.instance.billing;

  // Register specific overrides BEFORE createHandlers so MSW matches them first.
  server.use(
    http.get("*/api/v1/me", () =>
      HttpResponse.json({
        ...fixtures.me,
        user: { ...fixtures.me.user, role },
        auth: {
          method: "test",
          readOnly,
          cap: cap ?? null,
          expiresAt: null,
        },
        instance: {
          ...fixtures.me.instance,
          hosted,
          ...(billing ? { billing } : {}),
        },
        flags: {
          ...fixtures.me.flags,
          "viewer.top_nav_v2": true,
          [KNOWLEDGE_GRAPH_FLAG]: flagOn,
        },
      }),
    ),
    http.get(`*/api/v1/artifacts/${art.id}`, () =>
      HttpResponse.json({
        ...art,
        folder,
        can: {
          edit: canEdit,
          share: canEdit,
          setVisibility: canEdit,
          delete: canEdit,
          transfer: canEdit,
          move: canEdit,
          dataWrite: canEdit,
          readComments: true,
          comment: true,
        },
      }),
    ),
    http.get(`*/api/v1/artifacts/${art.id}/backlinks`, () => {
      hits.backlinks++;
      return HttpResponse.json(backlinks);
    }),
    http.get(`*/api/v1/artifacts/${art.id}/entities`, ({ request }) => {
      hits.entities++;
      hits.includeSuggested = new URL(request.url).searchParams.get(
        "includeSuggested",
      );
      return HttpResponse.json(entityState);
    }),
    http.post(`*/api/v1/artifacts/${art.id}/entities`, async ({ request }) => {
      const body = (await request.json()) as {
        kind: "person" | "company" | "project";
        displayName: string;
        source?: "explicit" | "capture_ai";
        status?: "confirmed" | "suggested";
      };
      const created: ArtifactEntityItem = {
        entityId: `ent_${body.displayName.toLowerCase().replace(/\W+/g, "_")}`,
        kind: body.kind,
        canonicalKey: `${body.kind}:${body.displayName.toLowerCase()}`,
        displayName: body.displayName,
        source: body.source ?? "explicit",
        status: body.status ?? "confirmed",
        confidence: 1,
        evidence: null,
        reviewedAt: null,
        updatedAt: "2026-12-24T07:00:00.000Z",
      };
      entityState = {
        ...entityState,
        entities: [...entityState.entities, created],
      };
      return HttpResponse.json(created, { status: 201 });
    }),
    http.patch(
      `*/api/v1/artifacts/${art.id}/entities/:entityId`,
      async ({ params, request }) => {
        const body = (await request.json()) as {
          status: "confirmed" | "dismissed";
        };
        const id = String(params.entityId);
        const existing = entityState.entities.find((e) => e.entityId === id);
        if (!existing) {
          return HttpResponse.json(
            { error: { code: "not_found", message: "Not found" } },
            { status: 404 },
          );
        }
        const updated: ArtifactEntityItem = {
          ...existing,
          status: body.status,
          reviewedAt: "2026-12-24T07:00:00.000Z",
          updatedAt: "2026-12-24T07:00:00.000Z",
        };
        entityState = {
          ...entityState,
          entities: entityState.entities
            .map((e) => (e.entityId === id ? updated : e))
            .filter((e) => e.status !== "dismissed"),
        };
        return HttpResponse.json(updated);
      },
    ),
    http.get("*/api/v1/entities/:id/timeline", ({ params, request }) => {
      hits.timeline++;
      const id = String(params.id);
      hits.timelineRefs.push(id);
      const url = new URL(request.url);
      if (url.searchParams.get("cursor") === "cursor_page_2") {
        return HttpResponse.json(sampleTimelinePage2);
      }
      return HttpResponse.json({
        ...sampleTimelinePage1,
        entity: {
          ...sampleTimelinePage1.entity,
          id,
          canonicalKey:
            id === "ent_finqore_org"
              ? "domain:finqore.org"
              : "domain:finqore.com",
        },
      });
    }),
    http.get("*/api/v1/graph/rules/:scopeKind/:scopeId", () => {
      hits.ruleGet++;
      return HttpResponse.json(ruleState);
    }),
    http.put(
      "*/api/v1/graph/rules/:scopeKind/:scopeId",
      async ({ request }) => {
        hits.rulePut++;
        const body = (await request.json()) as { enabled: boolean };
        ruleState = {
          ...ruleState,
          enabled: body.enabled,
          updatedAt: "2026-12-24T07:00:00.000Z",
        };
        return HttpResponse.json(ruleState);
      },
    ),
    ...createHandlers({
      flags: {
        "viewer.top_nav_v2": true,
        [KNOWLEDGE_GRAPH_FLAG]: flagOn,
      },
    }),
  );
  return hits;
}

describe("Knowledge Graph Slice 2 UI (#5718)", () => {
  it("fails closed when knowledge.graph is false (no entry button, zero graph requests)", async () => {
    const hits = setupMock({ flagOn: false });
    mount(`${viewerPath(art.id)}?panel=open&tab=connections`);

    await screen.findByRole("complementary", { name: "Side panel" });
    expect(document.querySelector("[data-connections-btn]")).toBeNull();
    expect(document.querySelector("[data-connections-panel]")).toBeNull();
    expect(hits.backlinks).toBe(0);
    expect(hits.entities).toBe(0);
    expect(hits.ruleGet).toBe(0);
  });

  it("gates /entities/:id route behind knowledge.graph (NotFound when off, zero requests)", async () => {
    const hits = setupMock({ flagOn: false });
    mount("/entities/ent_finqore");

    await screen.findByText(/not found/i);
    expect(hits.timeline).toBe(0);
  });

  it("renders hosted Connections panel with exact tags, backlinks, decision lineage, and payer copy", async () => {
    setupMock({ flagOn: true, hosted: true });
    mount(viewerPath(art.id));

    const entry = await waitFor(() =>
      mustEl(
        document.querySelector<HTMLButtonElement>("[data-connections-btn]"),
        "connections button",
      ),
    );
    fireEvent.click(entry);

    const panel = await waitFor(() =>
      mustEl(
        document.querySelector<HTMLElement>("[data-connections-panel]"),
        "connections panel",
      ),
    );
    await within(panel).findByText("FinQore");
    expect(within(panel).getByText("Exact matches · Free")).toBeTruthy();
    expect(within(panel).getByText(/Uses workspace AI credits\./)).toBeTruthy();
    expect(within(panel).getByText("Stuart Layton")).toBeTruthy();
    expect(within(panel).getByText("Billing")).toBeTruthy();
    expect(within(panel).getByText("Referenced by 2 pages")).toBeTruthy();
    expect(within(panel).getByText("Launch checklist")).toBeTruthy();
    expect(within(panel).getByText("Customer rollout plan")).toBeTruthy();
    expect(within(panel).getByText("Approve renewal wording")).toBeTruthy();
    expect(within(panel).getByText("Choose pricing language")).toBeTruthy();
  });

  it("uses self-hosted payer copy when hosted is false", async () => {
    setupMock({ flagOn: true, hosted: false });
    mount(`${viewerPath(art.id)}?panel=open&tab=connections`);

    const panel = await waitFor(() =>
      mustEl(
        document.querySelector<HTMLElement>("[data-connections-panel]"),
        "connections panel",
      ),
    );
    await within(panel).findByText("FinQore");
    expect(
      within(panel).getByText(
        /Uses your configured AI connection\. Provider limits apply\./,
      ),
    ).toBeTruthy();
  });

  it("supports reviewing opt-in suggestions (confirm) with full ArtifactEntityItem response and keeps rule links visible", async () => {
    const patchSpy = vi.fn();
    setupMock({
      flagOn: true,
      entities: {
        artifactId: art.id,
        entities: [
          ...sampleEntities.entities,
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
        ],
      },
    });
    let current: "suggested" | "confirmed" = "suggested";
    server.use(
      http.patch(
        `*/api/v1/artifacts/${art.id}/entities/:entityId`,
        async ({ params, request }) => {
          const body = (await request.json()) as {
            status: "confirmed" | "dismissed";
          };
          if (body.status === "confirmed") current = "confirmed";
          patchSpy(params.entityId, body.status);
          const full: ArtifactEntityItem = {
            entityId: String(params.entityId),
            kind: "project",
            canonicalKey: "project:renewals",
            displayName: "Renewals",
            source: "capture_ai",
            status: body.status,
            confidence: 0.85,
            evidence: "Mentioned in brief",
            reviewedAt: "2026-12-24T07:00:00.000Z",
            updatedAt: "2026-12-24T07:00:00.000Z",
          };
          return HttpResponse.json(full);
        },
      ),
      http.get(`*/api/v1/artifacts/${art.id}/entities`, () =>
        HttpResponse.json({
          artifactId: art.id,
          entities: [
            ...sampleEntities.entities,
            {
              entityId: "ent_renewals",
              kind: "project",
              canonicalKey: "project:renewals",
              displayName: "Renewals",
              source: "capture_ai",
              status: current,
              confidence: 0.85,
              evidence: "Mentioned in brief",
              reviewedAt:
                current === "confirmed" ? "2026-12-24T07:00:00.000Z" : null,
              updatedAt: "2026-12-24T07:00:00.000Z",
            },
          ],
        }),
      ),
    );
    mount(`${viewerPath(art.id)}?panel=open&tab=connections`);

    await screen.findByText("Review suggestions");
    expect(screen.getByText("Renewals")).toBeTruthy();
    // Folder rule and Channel rule stay reachable while suggestions are open.
    expect(document.querySelector("[data-folder-rule-btn]")).not.toBeNull();
    expect(document.querySelector("[data-channel-rule-btn]")).not.toBeNull();

    fireEvent.click(
      mustEl(
        document.querySelector("[data-confirm-suggestions]"),
        "confirm suggestions",
      ),
    );

    await waitFor(() =>
      expect(patchSpy).toHaveBeenCalledWith("ent_renewals", "confirmed"),
    );
    await waitFor(() =>
      expect(document.querySelector("[data-suggestions-card]")).toBeNull(),
    );
    expect(screen.getByText("Links confirmed on this page.")).toBeTruthy();
  });

  it("blocks ambiguous FinQore collision until resolved: Link to existing keeps existing timeline", async () => {
    const hits = setupMock({
      flagOn: true,
      entities: {
        artifactId: art.id,
        entities: [
          ...sampleEntities.entities,
          {
            entityId: "ent_finqore_org",
            kind: "company",
            canonicalKey: "domain:finqore.org",
            displayName: "FinQore",
            source: "capture_ai",
            status: "suggested",
            confidence: 0.82,
            evidence: "Mentioned finqore.org",
            reviewedAt: null,
            updatedAt: "2026-12-22T12:00:00.000Z",
          },
        ],
      },
    });
    mount(`${viewerPath(art.id)}?panel=open&tab=connections`);

    await screen.findByText("Which FinQore?");
    expect(screen.getByText(/Existing Company · finqore\.com/)).toBeTruthy();
    expect(document.querySelector("[data-confirm-suggestions]")).toBeNull();

    fireEvent.click(
      mustEl(
        document.querySelector("[data-collision-existing='ent_finqore_org']"),
        "Link to existing",
      ),
    );
    const confirmBtn = await waitFor(() =>
      mustEl(
        document.querySelector("[data-confirm-suggestions]"),
        "confirm suggestions",
      ),
    );
    fireEvent.click(confirmBtn);

    await waitFor(() =>
      expect(document.querySelector("[data-suggestions-card]")).toBeNull(),
    );
    // Only the original confirmed FinQore remains, and clicking opens its timeline.
    const chips = document.querySelectorAll("[data-entity-chip]");
    expect(chips.length).toBe(3);
    fireEvent.click(screen.getByRole("button", { name: "FinQore" }));
    await screen.findByText("Company · finqore.com");
    expect(hits.timelineRefs).toEqual(["ent_finqore"]);
  });

  it("blocks ambiguous FinQore collision until resolved: Create new creates distinct chip with identity hint", async () => {
    const hits = setupMock({
      flagOn: true,
      entities: {
        artifactId: art.id,
        entities: [
          ...sampleEntities.entities,
          {
            entityId: "ent_finqore_org",
            kind: "company",
            canonicalKey: "domain:finqore.org",
            displayName: "FinQore",
            source: "capture_ai",
            status: "suggested",
            confidence: 0.82,
            evidence: "Mentioned finqore.org",
            reviewedAt: null,
            updatedAt: "2026-12-22T12:00:00.000Z",
          },
        ],
      },
    });
    mount(`${viewerPath(art.id)}?panel=open&tab=connections`);

    await screen.findByText("Which FinQore?");
    fireEvent.click(
      mustEl(
        document.querySelector("[data-collision-new='ent_finqore_org']"),
        "Create new",
      ),
    );
    const confirmBtn = await waitFor(() =>
      mustEl(
        document.querySelector("[data-confirm-suggestions]"),
        "confirm suggestions",
      ),
    );
    fireEvent.click(confirmBtn);

    await waitFor(() =>
      expect(document.querySelector("[data-suggestions-card]")).toBeNull(),
    );
    // Both FinQore chips are distinguishable by domain hint.
    await screen.findByRole("button", { name: "FinQore (finqore.com)" });
    const newChip = await screen.findByRole("button", {
      name: "FinQore (finqore.org)",
    });
    fireEvent.click(newChip);
    await screen.findByText("Company · finqore.org");
    expect(hits.timelineRefs).toEqual(["ent_finqore_org"]);
  });

  it("handles two pending same-name suggestions without a confirmed match (Keep A, Keep B, Keep both distinct, Dismiss all)", async () => {
    const peerEntities = (): ArtifactEntitiesResponse => ({
      artifactId: art.id,
      entities: [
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
          entityId: "ent_finqore_com",
          kind: "company",
          canonicalKey: "domain:finqore.com",
          displayName: "FinQore",
          source: "capture_ai",
          status: "suggested",
          confidence: 0.88,
          evidence: "Mentioned finqore.com",
          reviewedAt: null,
          updatedAt: "2026-12-22T12:00:00.000Z",
        },
        {
          entityId: "ent_finqore_org",
          kind: "company",
          canonicalKey: "domain:finqore.org",
          displayName: "FinQore",
          source: "capture_ai",
          status: "suggested",
          confidence: 0.82,
          evidence: "Mentioned finqore.org",
          reviewedAt: null,
          updatedAt: "2026-12-22T12:00:00.000Z",
        },
      ],
    });

    // 1) Keep finqore.com (confirms A, dismisses B)
    const hitsA = setupMock({ flagOn: true, entities: peerEntities() });
    mount(`${viewerPath(art.id)}?panel=open&tab=connections`);
    await screen.findByText("Which FinQore?");
    expect(screen.queryByText("Link to existing")).toBeNull();
    expect(screen.queryByText(/Existing /)).toBeNull();
    expect(document.querySelector("[data-confirm-suggestions]")).toBeNull();
    fireEvent.click(
      mustEl(
        document.querySelector("[data-peer-keep='ent_finqore_com']"),
        "Keep finqore.com",
      ),
    );
    fireEvent.click(
      mustEl(
        document.querySelector("[data-confirm-suggestions]"),
        "Confirm links",
      ),
    );
    await waitFor(() =>
      expect(document.querySelector("[data-suggestions-card]")).toBeNull(),
    );
    expect(screen.getByText("Links confirmed on this page.")).toBeTruthy();
    const chipA = await screen.findByRole("button", { name: "FinQore" });
    fireEvent.click(chipA);
    await screen.findByText("Company · finqore.com");
    expect(hitsA.timelineRefs).toEqual(["ent_finqore_com"]);
    cleanup();

    // 2) Keep finqore.org (confirms B, dismisses A)
    const hitsB = setupMock({ flagOn: true, entities: peerEntities() });
    mount(`${viewerPath(art.id)}?panel=open&tab=connections`);
    await screen.findByText("Which FinQore?");
    fireEvent.click(
      mustEl(
        document.querySelector("[data-peer-keep='ent_finqore_org']"),
        "Keep finqore.org",
      ),
    );
    fireEvent.click(
      mustEl(
        document.querySelector("[data-confirm-suggestions]"),
        "Confirm links",
      ),
    );
    await waitFor(() =>
      expect(document.querySelector("[data-suggestions-card]")).toBeNull(),
    );
    expect(screen.getByText("Links confirmed on this page.")).toBeTruthy();
    const chipB = await screen.findByRole("button", { name: "FinQore" });
    fireEvent.click(chipB);
    await screen.findByText("Company · finqore.org");
    expect(hitsB.timelineRefs).toEqual(["ent_finqore_org"]);
    cleanup();

    // 3) Keep both distinct (confirms both with domain hints)
    const hitsBoth = setupMock({ flagOn: true, entities: peerEntities() });
    mount(`${viewerPath(art.id)}?panel=open&tab=connections`);
    await screen.findByText("Which FinQore?");
    fireEvent.click(
      mustEl(
        document.querySelector("[data-peer-keep-both='finqore']"),
        "Keep both distinct",
      ),
    );
    fireEvent.click(
      mustEl(
        document.querySelector("[data-confirm-suggestions]"),
        "Confirm links",
      ),
    );
    await waitFor(() =>
      expect(document.querySelector("[data-suggestions-card]")).toBeNull(),
    );
    expect(screen.getByText("Links confirmed on this page.")).toBeTruthy();
    await screen.findByRole("button", { name: "FinQore (finqore.com)" });
    const orgChip = await screen.findByRole("button", {
      name: "FinQore (finqore.org)",
    });
    fireEvent.click(orgChip);
    await screen.findByText("Company · finqore.org");
    expect(hitsBoth.timelineRefs).toEqual(["ent_finqore_org"]);
    cleanup();

    // 4) Dismiss all (dismisses both, reports "Suggestions dismissed.")
    setupMock({ flagOn: true, entities: peerEntities() });
    mount(`${viewerPath(art.id)}?panel=open&tab=connections`);
    await screen.findByText("Which FinQore?");
    fireEvent.click(
      mustEl(
        document.querySelector("[data-peer-dismiss-all='finqore']"),
        "Dismiss all",
      ),
    );
    fireEvent.click(
      mustEl(
        document.querySelector("[data-confirm-suggestions]"),
        "Confirm links",
      ),
    );
    await waitFor(() =>
      expect(document.querySelector("[data-suggestions-card]")).toBeNull(),
    );
    expect(screen.getByText("Suggestions dismissed.")).toBeTruthy();
    expect(screen.queryByText("Links confirmed on this page.")).toBeNull();
    expect(screen.queryByRole("button", { name: /FinQore/ })).toBeNull();
  });

  it("rolls back optimistic tag removal and shows error feedback on server refusal", async () => {
    setupMock({ flagOn: true });
    server.use(
      http.delete(`*/api/v1/artifacts/${art.id}/entities/ent_finqore`, () =>
        HttpResponse.json(
          { error: { code: "internal", message: "Server refused removal." } },
          { status: 500 },
        ),
      ),
    );
    mount(`${viewerPath(art.id)}?panel=open&tab=connections`);

    await screen.findByText("FinQore");
    fireEvent.click(screen.getByRole("button", { name: "Remove FinQore" }));

    await screen.findByText("Server refused removal.");
    expect(screen.getByText("FinQore")).toBeTruthy();
  });

  it("adds a manual tag optimistically via Add tag form", async () => {
    const postSpy = vi.fn();
    setupMock({ flagOn: true });
    server.use(
      http.post(
        `*/api/v1/artifacts/${art.id}/entities`,
        async ({ request }) => {
          const body = (await request.json()) as Record<string, unknown>;
          postSpy(body);
          const created: ArtifactEntityItem = {
            entityId: "ent_acme",
            kind: "company",
            canonicalKey: "company:acme",
            displayName: "Acme Corp",
            source: "explicit",
            status: "confirmed",
            confidence: 1,
            evidence: null,
            reviewedAt: null,
            updatedAt: "2026-12-24T07:00:00.000Z",
          };
          return HttpResponse.json(created, { status: 201 });
        },
      ),
      http.get(`*/api/v1/artifacts/${art.id}/entities`, () =>
        HttpResponse.json({
          artifactId: art.id,
          entities: postSpy.mock.calls.length
            ? [
                ...sampleEntities.entities,
                {
                  entityId: "ent_acme",
                  kind: "company",
                  canonicalKey: "company:acme",
                  displayName: "Acme Corp",
                  source: "explicit",
                  status: "confirmed",
                  confidence: 1,
                  evidence: null,
                  reviewedAt: null,
                  updatedAt: "2026-12-24T07:00:00.000Z",
                },
              ]
            : sampleEntities.entities,
        }),
      ),
    );
    mount(`${viewerPath(art.id)}?panel=open&tab=connections`);

    await screen.findByText("FinQore");
    fireEvent.click(
      mustEl(document.querySelector("[data-add-tag-btn]"), "Add tag"),
    );
    fireEvent.change(
      mustEl(document.querySelector("[data-add-tag-input]"), "tag input"),
      { target: { value: "Acme Corp" } },
    );
    fireEvent.click(
      mustEl(document.querySelector("[data-add-tag-submit]"), "tag submit"),
    );

    await waitFor(() =>
      expect(postSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: "company",
          displayName: "Acme Corp",
          source: "explicit",
          status: "confirmed",
        }),
      ),
    );
    await screen.findByText("Acme Corp");
  });

  it("renders Decision history unlink error alert inside Decision history section", async () => {
    setupMock({ flagOn: true });
    server.use(
      http.delete(`*/api/v1/artifacts/${art.id}/links/${otherArt.id}`, () =>
        HttpResponse.json(
          {
            error: {
              code: "internal",
              message: "Couldn't remove link right now.",
            },
          },
          { status: 500 },
        ),
      ),
    );
    mount(`${viewerPath(art.id)}?panel=open&tab=connections`);

    const section = await waitFor(() =>
      mustEl(
        document.querySelector<HTMLElement>("[data-decisions-section]"),
        "decisions section",
      ),
    );
    await within(section).findByText("Choose pricing language");
    fireEvent.click(
      mustEl(
        section.querySelector("[data-unlink-decision]"),
        "unlink decision",
      ),
    );

    const alert = await within(section).findByRole("alert");
    expect(alert.textContent).toContain("Couldn't remove link right now.");
    expect(within(section).getByText("Choose pricing language")).toBeTruthy();
  });

  it("opens Entity timeline from a chip and paginates with Load more", async () => {
    const hits = setupMock({ flagOn: true });
    mount(`${viewerPath(art.id)}?panel=open&tab=connections`);

    const chip = await screen.findByRole("button", { name: "FinQore" });
    fireEvent.click(chip);

    await screen.findByText("Company · finqore.com");
    expect(screen.getByText("Approve renewal wording")).toBeTruthy();
    expect(screen.getByText("Launch checklist")).toBeTruthy();
    expect(hits.timeline).toBe(1);

    fireEvent.click(
      mustEl(document.querySelector("[data-timeline-load-more]"), "Load more"),
    );
    await screen.findByText("FinQore renewal call");
    expect(hits.timeline).toBe(2);
  });

  it("renders standalone /entities/:id route when knowledge.graph is true", async () => {
    setupMock({ flagOn: true });
    mount("/entities/ent_finqore");

    await screen.findByText("Company · finqore.com");
    expect(screen.getByText("FinQore")).toBeTruthy();
    expect(screen.getByText("Approve renewal wording")).toBeTruthy();
  });

  it("toggles Folder auto-extract rule with confirmation card and rollback on 403", async () => {
    const hits = setupMock({ flagOn: true, hosted: true });
    mount(`${viewerPath(art.id)}?panel=open&tab=connections`);

    await screen.findByText("FinQore");
    fireEvent.click(
      mustEl(document.querySelector("[data-folder-rule-btn]"), "Folder rule"),
    );

    await screen.findByText("Folder settings");
    await screen.findByText("Off · Extract manually on any item");
    fireEvent.click(
      mustEl(document.querySelector("[data-kg-rule-switch]"), "rule switch"),
    );
    await screen.findByText("Turn on for Billing?");
    fireEvent.click(
      mustEl(
        document.querySelector("[data-kg-rule-confirm-yes]"),
        "confirm yes",
      ),
    );

    await waitFor(() => expect(hits.rulePut).toBe(1));
    await screen.findByText("On · New items only");

    server.use(
      http.put("*/api/v1/graph/rules/:scopeKind/:scopeId", () =>
        HttpResponse.json(
          { error: { code: "forbidden", message: "Forbidden" } },
          { status: 403 },
        ),
      ),
    );
    fireEvent.click(
      mustEl(document.querySelector("[data-kg-rule-switch]"), "rule switch"),
    );
    await screen.findByText("You do not have permission for this action.");
    expect(
      document
        .querySelector("[data-kg-rule-switch]")
        ?.getAttribute("aria-checked"),
    ).toBe("true");
  });

  it("enforces permission isolation for readOnly, restricted, soloPaused, suspended, read-only member, and guest", async () => {
    // Read-only member: no mutation controls, includeSuggested=false
    const roHits = setupMock({
      flagOn: true,
      role: "member",
      canEdit: false,
    });
    mount(`${viewerPath(art.id)}?panel=open&tab=connections`);
    await screen.findByText("FinQore");
    expect(roHits.includeSuggested).toBe("false");
    expect(document.querySelector("[data-entity-remove]")).toBeNull();
    expect(document.querySelector("[data-add-tag-btn]")).toBeNull();
    expect(document.querySelector("[data-extract-entities-btn]")).toBeNull();
    expect(document.querySelector("[data-link-decision-btn]")).toBeNull();
    cleanup();

    // readOnly session token (even with owner role & canEdit true)
    setupMock({ flagOn: true, role: "owner", canEdit: true, readOnly: true });
    mount(`${viewerPath(art.id)}?panel=open&tab=connections`);
    await screen.findByText("FinQore");
    expect(document.querySelector("[data-entity-remove]")).toBeNull();
    expect(document.querySelector("[data-add-tag-btn]")).toBeNull();
    fireEvent.click(
      mustEl(document.querySelector("[data-channel-rule-btn]"), "Channel rule"),
    );
    await screen.findByText("Capture settings");
    expect(
      document
        .querySelector<HTMLButtonElement>("[data-kg-rule-switch]")
        ?.hasAttribute("disabled"),
    ).toBe(true);
    cleanup();

    // Restricted cap hides Channel rule entirely
    setupMock({
      flagOn: true,
      role: "member",
      canEdit: false,
      cap: "restricted",
    });
    mount(`${viewerPath(art.id)}?panel=open&tab=connections`);
    await screen.findByText("FinQore");
    expect(document.querySelector("[data-channel-rule-btn]")).toBeNull();
    cleanup();

    // Suspended billing blocks mutations and disables channel rule switch
    setupMock({
      flagOn: true,
      role: "owner",
      canEdit: true,
      billingStatus: "suspended",
      billingReason: "suspended",
    });
    mount(`${viewerPath(art.id)}?panel=open&tab=connections`);
    await screen.findByText("FinQore");
    expect(document.querySelector("[data-entity-remove]")).toBeNull();
    expect(document.querySelector("[data-add-tag-btn]")).toBeNull();
    fireEvent.click(
      mustEl(document.querySelector("[data-channel-rule-btn]"), "Channel rule"),
    );
    await screen.findByText("Capture settings");
    expect(
      document
        .querySelector<HTMLButtonElement>("[data-kg-rule-switch]")
        ?.hasAttribute("disabled"),
    ).toBe(true);
    cleanup();

    // Guest: sees ONLY backlinks, ZERO fetches to /entities
    const guestHits = setupMock({
      flagOn: true,
      role: "guest",
      canEdit: false,
    });
    mount(`${viewerPath(art.id)}?panel=open&tab=connections`);
    await screen.findByText("Referenced by 2 pages");
    expect(document.querySelector("[data-entities-section]")).toBeNull();
    expect(document.querySelector("[data-decisions-section]")).toBeNull();
    expect(guestHits.entities).toBe(0);
  });

  it("shows honest empty state and access-lost state", async () => {
    setupMock({
      flagOn: true,
      entities: { artifactId: art.id, entities: [] },
      backlinks: {
        artifactId: art.id,
        backlinks: [],
        total: 0,
        nextCursor: null,
        supersedes: [],
        supersededBy: [],
      },
    });
    mount(`${viewerPath(art.id)}?panel=open&tab=connections`);
    await screen.findByText("No tags yet.");
    expect(screen.getByText("No pages link here yet.")).toBeTruthy();
    expect(screen.getByText("No linked decisions yet.")).toBeTruthy();
    cleanup();

    server.use(
      http.get(`*/api/v1/artifacts/${art.id}/backlinks`, () =>
        HttpResponse.json(
          { error: { code: "not_found", message: "Not found" } },
          { status: 404 },
        ),
      ),
    );
    mount(`${viewerPath(art.id)}?panel=open&tab=connections`);
    await screen.findByText("Page unavailable");
    expect(
      screen.getByText("Check your access and reopen the page."),
    ).toBeTruthy();
  });
});
