import { describe, expect, it } from "vitest";
import {
  deriveDefaultOrgName,
  getOnboardingStarterById,
  getOnboardingStartersForRole,
  ONBOARDING_COMPANY_SIZES,
  ONBOARDING_ROLE_HANDLE_SUGGESTIONS,
  ONBOARDING_ROLES,
  ONBOARDING_STARTER_CATALOG,
  ONBOARDING_STARTERS_BY_ROLE,
  ONBOARDING_USE_CASES,
  ONBOARDING_WIZARD_V1_FLAG,
  OnboardingCloudProfileSyncPayloadSchema,
  OnboardingEventSchema,
  OnboardingStarterCreateSchema,
  OnboardingWizardPatchSchema,
  onboardingHandleSuggestionsForRole,
  validateAssistantHandleFormat,
} from "../src/index.js";

describe("onboarding wizard shared schemas & catalog (#6109)", () => {
  it("locks canonical enums matching DoR ym57BifJ9t6VBs4M v3 & cloud#1192", () => {
    expect(ONBOARDING_WIZARD_V1_FLAG).toBe("onboarding.wizard_v1");
    expect(ONBOARDING_USE_CASES).toEqual([
      "personal_notes",
      "team_docs",
      "product_engineering",
      "client_deliverables",
      "writing_kb",
    ]);
    expect(ONBOARDING_ROLES).toEqual([
      "founder_exec",
      "product",
      "engineering",
      "design",
      "operations",
      "research",
      "other",
    ]);
    expect(ONBOARDING_COMPANY_SIZES).toEqual([
      "just_me",
      "2_10",
      "11_50",
      "51_200",
      "200_plus",
    ]);
  });

  it("provides valid role-based @handle suggestions for every canonical role", () => {
    for (const role of ONBOARDING_ROLES) {
      const chips = onboardingHandleSuggestionsForRole(role);
      expect(chips.length).toBeGreaterThanOrEqual(4);
      const unique = new Set(chips.map((c) => c.toLowerCase()));
      expect(unique.size).toBe(chips.length);
      for (const handle of chips) {
        const res = validateAssistantHandleFormat(handle);
        expect(res.ok, `${role} chip ${handle}`).toBe(true);
      }
    }
    expect(onboardingHandleSuggestionsForRole(null)).toEqual(
      ONBOARDING_ROLE_HANDLE_SUGGESTIONS.other,
    );
  });

  it("provides 4 curated starter artifacts per role with clean Ask cards (no letters/numbers/em-dashes/other id)", () => {
    expect(ONBOARDING_STARTER_CATALOG).toHaveLength(
      ONBOARDING_ROLES.length * 4,
    );
    const seenIds = new Set<string>();
    for (const role of ONBOARDING_ROLES) {
      const list = ONBOARDING_STARTERS_BY_ROLE[role];
      expect(list).toHaveLength(4);
      expect(getOnboardingStartersForRole(role)).toEqual(list);
      for (const tpl of list) {
        expect(seenIds.has(tpl.id)).toBe(false);
        seenIds.add(tpl.id);
        expect(getOnboardingStarterById(tpl.id)).toBe(tpl);
        expect(tpl.role).toBe(role);
        expect(tpl.body).not.toContain("—");
        expect(tpl.description).not.toContain("—");
        expect(tpl.ask.question).not.toContain("—");
        expect(tpl.ask.options.length).toBeGreaterThanOrEqual(2);
        expect(tpl.ask.options.length).toBeLessThanOrEqual(4);
        const optIds = new Set<string>();
        for (const opt of tpl.ask.options) {
          expect(opt.id).not.toBe("other");
          expect(optIds.has(opt.id)).toBe(false);
          optIds.add(opt.id);
          expect(opt.label).not.toMatch(/^(?:[A-Z][.)]|\d+[.)]|Option\s+\d)/i);
          expect(opt.label).not.toContain("—");
        }
      }
    }
    expect(getOnboardingStarterById("unknown-template")).toBeNull();
  });

  it("validates strict PATCH, starter creation, Cloud sync, and wizard funnel events", () => {
    expect(
      OnboardingWizardPatchSchema.parse({
        orgName: "Acme Studio",
        displayName: "Leo Urbina",
        useCase: "team_docs",
        role: "engineering",
        companySize: "11_50",
        currentStep: 2,
        completedSteps: [1, 2],
        bgMemoryOptIn: true,
      }),
    ).toMatchObject({
      orgName: "Acme Studio",
      role: "engineering",
      companySize: "11_50",
    });

    expect(() => OnboardingWizardPatchSchema.parse({})).toThrow();
    expect(() => OnboardingWizardPatchSchema.parse({ role: "cto" })).toThrow();
    expect(() =>
      OnboardingWizardPatchSchema.parse({ useCase: "solo" }),
    ).toThrow();
    expect(() =>
      OnboardingWizardPatchSchema.parse({ companySize: "500+" }),
    ).toThrow();
    expect(() =>
      OnboardingWizardPatchSchema.parse({ currentStep: 6 }),
    ).toThrow();
    expect(() => OnboardingWizardPatchSchema.parse({ extra: true })).toThrow();

    expect(OnboardingStarterCreateSchema.parse({ templateId: "adr" })).toEqual({
      templateId: "adr",
    });
    expect(() =>
      OnboardingStarterCreateSchema.parse({ templateId: "not-a-template" }),
    ).toThrow();

    expect(
      OnboardingCloudProfileSyncPayloadSchema.parse({
        use_case: "team_docs",
        primary_role: "engineering",
        company_size: "11_50",
      }),
    ).toEqual({
      use_case: "team_docs",
      primary_role: "engineering",
      company_size: "11_50",
    });
    expect(() =>
      OnboardingCloudProfileSyncPayloadSchema.parse({
        install_id: "inst_1",
        use_case: "team_docs",
      }),
    ).toThrow();

    expect(
      OnboardingEventSchema.parse({
        event: "onboarding_wizard_step_completed",
        surface: "desktop",
        step: 2,
        role: "engineering",
        use_case: "team_docs",
        company_size: "11_50",
      }),
    ).toMatchObject({ event: "onboarding_wizard_step_completed", step: 2 });
  });

  it("derives clean Screen 1 default workspace name from stored name or subdomain slug", () => {
    expect(
      deriveDefaultOrgName("Acme Studio", "https://acme.open-artifacts.app"),
    ).toBe("Acme Studio");
    expect(
      deriveDefaultOrgName(
        "Open Artifacts",
        "https://acme-studio.open-artifacts.app",
      ),
    ).toBe("Acme Studio");
    expect(
      deriveDefaultOrgName("Open Artifacts", "http://localhost:8787"),
    ).toBe("Open Artifacts");
    expect(
      deriveDefaultOrgName("Open Artifacts", "https://hq.open-artifacts.app"),
    ).toBe("Open Artifacts");
  });
});
