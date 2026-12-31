import { z } from "zod";

/**
 * #6109: 5-Screen New-User Onboarding Wizard schemas, canonical allowlisted
 * enums (locked with DoR ym57BifJ9t6VBs4M v3 & cloud#1192), role-based
 * Assistant @handle suggestions, and curated role-matched starter artifacts.
 */

export const ONBOARDING_USE_CASES = [
  "personal_notes",
  "team_docs",
  "product_engineering",
  "client_deliverables",
  "writing_kb",
] as const;
export type OnboardingUseCase = (typeof ONBOARDING_USE_CASES)[number];
export const OnboardingUseCaseSchema = z.enum(ONBOARDING_USE_CASES);

export const ONBOARDING_USE_CASE_LABELS: Readonly<
  Record<OnboardingUseCase, string>
> = {
  personal_notes: "Personal notes & research",
  team_docs: "Team docs & decisions",
  product_engineering: "Product & engineering",
  client_deliverables: "Client deliverables",
  writing_kb: "Writing & knowledge base",
};

export const ONBOARDING_ROLES = [
  "founder_exec",
  "product",
  "engineering",
  "design",
  "operations",
  "research",
  "other",
] as const;
export type OnboardingRole = (typeof ONBOARDING_ROLES)[number];
export const OnboardingRoleSchema = z.enum(ONBOARDING_ROLES);

export const ONBOARDING_ROLE_LABELS: Readonly<Record<OnboardingRole, string>> =
  {
    founder_exec: "Founder / Exec",
    product: "Product",
    engineering: "Engineering",
    design: "Design",
    operations: "Operations",
    research: "Research",
    other: "Other",
  };

export const ONBOARDING_COMPANY_SIZES = [
  "just_me",
  "2_10",
  "11_50",
  "51_200",
  "200_plus",
] as const;
export type OnboardingCompanySize = (typeof ONBOARDING_COMPANY_SIZES)[number];
export const OnboardingCompanySizeSchema = z.enum(ONBOARDING_COMPANY_SIZES);

export const ONBOARDING_COMPANY_SIZE_LABELS: Readonly<
  Record<OnboardingCompanySize, string>
> = {
  just_me: "Just me",
  "2_10": "2-10",
  "11_50": "11-50",
  "51_200": "51-200",
  "200_plus": "200+",
};

export const ONBOARDING_WIZARD_STEP_MIN = 1;
export const ONBOARDING_WIZARD_STEP_MAX = 5;
export const OnboardingWizardStepSchema = z
  .number()
  .int()
  .min(ONBOARDING_WIZARD_STEP_MIN)
  .max(ONBOARDING_WIZARD_STEP_MAX);
export type OnboardingWizardStep = z.infer<typeof OnboardingWizardStepSchema>;

export const ONBOARDING_WIZARD_STATUSES = [
  "not_started",
  "in_progress",
  "completed",
  "dismissed",
] as const;
export type OnboardingWizardStatus =
  (typeof ONBOARDING_WIZARD_STATUSES)[number];
export const OnboardingWizardStatusSchema = z.enum(ONBOARDING_WIZARD_STATUSES);

/**
 * Deterministic role-based Assistant @handle suggestion chips for Screen 3
 * (per Leo's 2026-12-30 directive on DoR ym57BifJ9t6VBs4M). Every entry is a
 * valid 2-24 char handle (`^[A-Za-z0-9_]+$`) and excludes `@Assistant` and
 * reserved workspace keywords.
 */
export const ONBOARDING_ROLE_HANDLE_SUGGESTIONS: Readonly<
  Record<OnboardingRole, readonly string[]>
> = {
  founder_exec: ["Jarvis", "Chief", "Brief", "Vanguard", "Atlas"],
  product: ["Compass", "Scout", "Spec", "Nova", "Jarvis"],
  engineering: ["Jarvis", "Atlas", "Bolt", "Kernel", "Forge"],
  design: ["Pixel", "Studio", "Prism", "Muse", "Nova"],
  operations: ["Relay", "Cadence", "Pilot", "Ledger", "Sage"],
  research: ["Sage", "Index", "Quill", "Lumen", "Echo"],
  other: ["Jarvis", "Atlas", "Nova", "Sage", "Echo"],
};

export function onboardingHandleSuggestionsForRole(
  role: OnboardingRole | null | undefined,
): readonly string[] {
  return ONBOARDING_ROLE_HANDLE_SUGGESTIONS[role ?? "other"];
}

export interface OnboardingStarterAskOption {
  readonly id: string;
  readonly label: string;
}

export interface OnboardingStarterAsk {
  readonly question: string;
  readonly options: readonly OnboardingStarterAskOption[];
}

export interface OnboardingStarterTemplate {
  readonly id: string;
  readonly role: OnboardingRole;
  readonly title: string;
  readonly description: string;
  readonly format: "markdown" | "doc";
  readonly bullets: readonly string[];
  readonly body: string;
  readonly ask: OnboardingStarterAsk;
}

function buildStarterBody(
  title: string,
  description: string,
  bullets: readonly string[],
  askQuestion: string,
): string {
  const checklist = bullets.map((b) => `- [ ] ${b}`).join("\n");
  return [
    `# ${title}`,
    "",
    description,
    "",
    "## Working Checklist",
    "",
    checklist,
    "",
    "## Open Decision",
    "",
    askQuestion,
    "",
    "Pick an option in the Ask card to record the decision and get a tailored follow-up from your Assistant.",
  ].join("\n");
}

function defineStarter(input: {
  id: string;
  role: OnboardingRole;
  title: string;
  description: string;
  bullets: readonly [string, string, string];
  askQuestion: string;
  askOptions: readonly [
    readonly [string, string],
    readonly [string, string],
    readonly [string, string],
  ];
}): OnboardingStarterTemplate {
  return {
    id: input.id,
    role: input.role,
    title: input.title,
    description: input.description,
    format: "markdown",
    bullets: input.bullets,
    body: buildStarterBody(
      input.title,
      input.description,
      input.bullets,
      input.askQuestion,
    ),
    ask: {
      question: input.askQuestion,
      options: input.askOptions.map(([id, label]) => ({ id, label })),
    },
  };
}

/**
 * Curated, role-matched starter artifacts across all 7 canonical roles,
 * matching approved DoR ym57BifJ9t6VBs4M v3 `TEMPLATES_BY_ROLE`.
 */
export const ONBOARDING_STARTERS_BY_ROLE: Readonly<
  Record<OnboardingRole, readonly OnboardingStarterTemplate[]>
> = {
  engineering: [
    defineStarter({
      id: "adr",
      role: "engineering",
      title: "Architecture Decision Record",
      description:
        "Capture context, options considered, and lock one decision with owner sign-off.",
      bullets: [
        "Context: define the problem and constraints in 3 lines.",
        "Options: compare at least two approaches side by side.",
        "Decision owner and review date.",
      ],
      askQuestion: "Which rollout strategy should we lock for v1?",
      askOptions: [
        ["flag_internal", "Behind a feature flag for internal testing first"],
        ["gradual_10", "Gradual 10% staged rollout with rollback plan"],
        ["direct_staging", "Direct launch after staging sign-off"],
      ],
    }),
    defineStarter({
      id: "postmortem",
      role: "engineering",
      title: "Incident Postmortem",
      description:
        "Structured timeline, root cause, and concrete prevention actions.",
      bullets: [
        "Timeline of detection, mitigation, and recovery.",
        "Root cause summary without blame.",
        "Action items with clear owners and dates.",
      ],
      askQuestion: "How should we prioritize the follow-up reliability items?",
      askOptions: [
        ["regression_test", "Ship automated regression test this sprint"],
        ["alert_threshold", "Add alert threshold before next release"],
        ["arch_review", "Schedule deeper architecture review"],
      ],
    }),
    defineStarter({
      id: "tech-brief",
      role: "engineering",
      title: "Weekly Tech Brief",
      description:
        "Keep engineering and product aligned on shipped work and risks.",
      bullets: [
        "Shipped highlights from the past 7 days.",
        "Active blockers and decisions needed.",
        "Next week priorities.",
      ],
      askQuestion: "What tone should this weekly brief use?",
      askOptions: [
        ["exec_bullets", "Executive summary in 5 crisp bullets"],
        ["eng_log", "Detailed engineering log with links"],
        ["risk_first", "Risk-first view highlighting blockers"],
      ],
    }),
    defineStarter({
      id: "rfc",
      role: "engineering",
      title: "API Design RFC",
      description:
        "Propose endpoint contracts, error handling, and migration steps.",
      bullets: [
        "Proposed request and response shapes.",
        "Auth, validation, and rate limits.",
        "Rollout and fallback behavior.",
      ],
      askQuestion: "Which compatibility mode should we default to?",
      askOptions: [
        ["strict_additive", "Strict additive changes only"],
        ["versioned_window", "Versioned endpoint with deprecation window"],
        ["header_preview", "Opt-in header preview first"],
      ],
    }),
  ],
  product: [
    defineStarter({
      id: "spec",
      role: "product",
      title: "Feature Spec & Launch Checklist",
      description:
        "One clear page from problem statement to rollout readiness.",
      bullets: [
        "Problem statement and target user outcome.",
        "In-scope vs explicitly out-of-scope.",
        "Launch checklist and success metric.",
      ],
      askQuestion: "Which launch scope should we target for this sprint?",
      askOptions: [
        ["core_flagged", "Core happy path behind a feature flag"],
        ["full_v1", "Full v1 with analytics and docs"],
        ["private_beta", "Private beta with 5 design partners"],
      ],
    }),
    defineStarter({
      id: "tradeoff",
      role: "product",
      title: "Roadmap Trade-off Brief",
      description: "Compare competing bets across impact, effort, and timing.",
      bullets: [
        "Side-by-side bet summary table.",
        "Key risks and unknowns per option.",
        "Recommended sequence.",
      ],
      askQuestion: "Which criterion should carry the most weight?",
      askOptions: [
        ["speed_to_value", "Speed to first user value"],
        ["platform_flex", "Long-term platform flexibility"],
        ["team_retention", "Retention impact for existing teams"],
      ],
    }),
    defineStarter({
      id: "matrix",
      role: "product",
      title: "Competitive Matrix",
      description:
        "Map capabilities, pricing, and clear gaps from public sources.",
      bullets: [
        "Key competitor capabilities compared.",
        "Observed buyer complaints and friction.",
        "Differentiation opportunity.",
      ],
      askQuestion: "Where should we focus our next comparison pass?",
      askOptions: [
        ["onboarding_speed", "Onboarding speed and time to value"],
        ["team_collab", "Team collaboration and permissions"],
        ["pricing_selfhost", "Pricing and self-hosted flexibility"],
      ],
    }),
    defineStarter({
      id: "release",
      role: "product",
      title: "Customer Release Notes",
      description:
        "Turn shipped milestones into a crisp, user-friendly update.",
      bullets: [
        "Headline improvement in plain language.",
        "What changed and how to try it.",
        "Known limitations or next steps.",
      ],
      askQuestion: "Who is the primary audience for this release note?",
      askOptions: [
        ["admins_power", "Workspace admins and power users"],
        ["all_members", "All signed-in members"],
        ["evaluators", "Prospective evaluators"],
      ],
    }),
  ],
  design: [
    defineStarter({
      id: "dor",
      role: "design",
      title: "Design of Record",
      description:
        "Lock visual tokens, layouts, and interactive states before building.",
      bullets: [
        "Desktop (1280px) and mobile (390px) parity.",
        "Light and dark theme tokens verified.",
        "Empty, loading, and error states defined.",
      ],
      askQuestion: "Which visual direction should become the Design of Record?",
      askOptions: [
        ["minimal_matte", "Minimal matte cards with inline chips"],
        ["compact_split", "Compact split layout with live preview"],
        ["progressive_summary", "Progressive disclosure with step summary"],
      ],
    }),
    defineStarter({
      id: "critique",
      role: "design",
      title: "Design Critique Brief",
      description:
        "Frame goals, open questions, and feedback focus areas clearly.",
      bullets: [
        "What problem this flow solves.",
        "Specific questions for reviewers.",
        "Decisions already locked.",
      ],
      askQuestion: "What kind of feedback do you need most today?",
      askOptions: [
        ["visual_hierarchy", "Visual hierarchy and scanability"],
        ["interaction_flow", "Interaction flow and edge cases"],
        ["copy_tone", "Copy clarity and tone"],
      ],
    }),
    defineStarter({
      id: "research-syn",
      role: "design",
      title: "User Research Synthesis",
      description:
        "Turn interview notes into crisp themes and actionable quotes.",
      bullets: [
        "Top 3 validated patterns.",
        "Direct quotes from sessions.",
        "Recommended next experiment.",
      ],
      askQuestion: "How should we group the top findings?",
      askOptions: [
        ["workflow_stage", "By workflow stage from signup to share"],
        ["persona", "By persona: owner vs invited teammate"],
        ["severity_freq", "By severity and frequency"],
      ],
    }),
    defineStarter({
      id: "ui-check",
      role: "design",
      title: "UI Spec Checklist",
      description:
        "Pre-merge quality bar covering spacing, contrast, and states.",
      bullets: [
        "Token alignment and typography scale.",
        "Responsive breakpoints verified.",
        "Motion and optimistic updates.",
      ],
      askQuestion: "Which state needs the closest review pass?",
      askOptions: [
        ["mobile_390", "Mobile 390px overflow and touch targets"],
        ["dark_contrast", "Dark mode surface contrast"],
        ["keyboard_a11y", "Keyboard focus and accessibility"],
      ],
    }),
  ],
  founder_exec: [
    defineStarter({
      id: "weekly-upd",
      role: "founder_exec",
      title: "Weekly Team Update",
      description:
        "Share momentum, top metrics, and decisions needed in one page.",
      bullets: [
        "Key wins and progress this week.",
        "Top blockers requiring decisions.",
        "Next week milestones and owners.",
      ],
      askQuestion: "Approve these top priorities before sharing with the team?",
      askOptions: [
        ["approve_highlight", "Approve and highlight Q1 activation target"],
        ["hold_design", "Hold one item pending design review"],
        ["trim_top_three", "Trim to top 3 focus areas only"],
      ],
    }),
    defineStarter({
      id: "q1-plan",
      role: "founder_exec",
      title: "Q1 Operating Plan",
      description:
        "Align goals, owners, and guardrails across the whole workspace.",
      bullets: [
        "Company objectives and key results.",
        "Owner matrix across teams.",
        "Budget and risk guardrails.",
      ],
      askQuestion: "Which goal should anchor the Q1 scorecard?",
      askOptions: [
        ["activation_2m", "New-user activation in under 2 minutes"],
        ["weekly_teams", "Weekly active teams collaborating"],
        ["selfhost_reliability", "Enterprise self-hosted reliability"],
      ],
    }),
    defineStarter({
      id: "scorecard",
      role: "founder_exec",
      title: "Hiring Scorecard",
      description:
        "Define role outcomes, evaluation signals, and interview focus.",
      bullets: [
        "Must-have outcomes in first 90 days.",
        "Structured interview rubric.",
        "Final debrief checklist.",
      ],
      askQuestion: "What signal matters most for this hire?",
      askOptions: [
        ["high_agency", "High-agency execution in ambiguity"],
        ["domain_craft", "Deep domain craftsmanship"],
        ["cross_func_comms", "Strong cross-functional communication"],
      ],
    }),
    defineStarter({
      id: "board-memo",
      role: "founder_exec",
      title: "Board & Investor Memo",
      description: "Concise narrative covering traction, learnings, and asks.",
      bullets: [
        "Headline metrics summary.",
        "What surprised us this month.",
        "Specific asks for advisors.",
      ],
      askQuestion: "Which section should lead the memo?",
      askOptions: [
        ["traction_retention", "Customer traction and retention"],
        ["roadmap_milestones", "Product roadmap milestones"],
        ["risks_hiring", "Key risks and hiring asks"],
      ],
    }),
  ],
  operations: [
    defineStarter({
      id: "sop",
      role: "operations",
      title: "Standard Operating Procedure",
      description:
        "Step-by-step runbook anyone on the team can execute reliably.",
      bullets: [
        "Prerequisites and tool access.",
        "Numbered execution checklist.",
        "Escalation path and verification.",
      ],
      askQuestion: "How should exceptions be escalated in this SOP?",
      askOptions: [
        ["flag_thread", "Flag directly in the shared artifact thread"],
        ["assign_oncall", "Assign to the on-call ops lead"],
        ["pause_weekly", "Pause step and log in weekly review"],
      ],
    }),
    defineStarter({
      id: "vendor-eval",
      role: "operations",
      title: "Vendor Evaluation Brief",
      description:
        "Compare options on reliability, total cost, and onboarding effort.",
      bullets: [
        "Evaluation criteria matrix.",
        "Pilot findings and caveats.",
        "Recommended next step.",
      ],
      askQuestion: "Which factor is the primary tie-breaker?",
      askOptions: [
        ["security_residency", "Security and data residency"],
        ["impl_speed", "Implementation speed"],
        ["predictable_pricing", "Predictable annual pricing"],
      ],
    }),
    defineStarter({
      id: "kickoff",
      role: "operations",
      title: "Client Kickoff Plan",
      description:
        "Align scope, milestones, and communication rhythm on day one.",
      bullets: [
        "Goals and deliverables.",
        "Shared timeline and owners.",
        "Communication channels.",
      ],
      askQuestion: "Which cadence works best for status updates?",
      askOptions: [
        ["weekly_digest", "Weekly async artifact digest"],
        ["twice_weekly", "Twice-weekly checkpoint note"],
        ["milestone_gates", "Milestone-driven review gates"],
      ],
    }),
    defineStarter({
      id: "risk-reg",
      role: "operations",
      title: "Operational Risk Register",
      description: "Track likelihood, impact, and clear mitigation owners.",
      bullets: [
        "Risk description and owner.",
        "Likelihood and impact score.",
        "Mitigation plan.",
      ],
      askQuestion: "Which risk tier should we review first?",
      askOptions: [
        ["launch_deps", "High-impact launch dependencies"],
        ["knowledge_silos", "Single-person knowledge bottlenecks"],
        ["compliance_access", "Compliance and access controls"],
      ],
    }),
  ],
  research: [
    defineStarter({
      id: "res-brief",
      role: "research",
      title: "Research Synthesis Brief",
      description:
        "Distill sources, hypotheses, and confidence levels clearly.",
      bullets: [
        "Research question and scope.",
        "Key evidence with source links.",
        "Confidence rating and gaps.",
      ],
      askQuestion: "How should we organize the final takeaway?",
      askOptions: [
        ["top_findings", "Lead with 3 high-confidence findings"],
        ["chronological_log", "Chronological evidence log"],
        ["pros_cons_open", "Pros, cons, and open questions"],
      ],
    }),
    defineStarter({
      id: "lit-review",
      role: "research",
      title: "Literature & Market Scan",
      description: "Structured digest comparing public findings and citations.",
      bullets: [
        "Scope and search criteria.",
        "Core findings across sources.",
        "Contradictions worth investigating.",
      ],
      askQuestion: "What depth should the summary target?",
      askOptions: [
        ["one_page_brief", "1-page executive brief"],
        ["annotated_bib", "Detailed annotated bibliography"],
        ["theme_table", "Theme-by-theme comparison table"],
      ],
    }),
    defineStarter({
      id: "exp-log",
      role: "research",
      title: "Experiment Log",
      description: "Track hypothesis, setup, raw observations, and decision.",
      bullets: [
        "Hypothesis and success metric.",
        "Method and sample size.",
        "Observed result and next step.",
      ],
      askQuestion: "What counts as a passing result here?",
      askOptions: [
        ["directional_lift", "Clear directional lift over baseline"],
        ["qual_confirmed", "Qualitatively confirmed by 5+ users"],
        ["no_regressions", "No regressions with lower effort"],
      ],
    }),
    defineStarter({
      id: "notes-os",
      role: "research",
      title: "Personal Research Hub",
      description:
        "One home for active questions, readings, and follow-up tasks.",
      bullets: [
        "Active questions on your radar.",
        "Recent highlights to synthesize.",
        "Next follow-up reads.",
      ],
      askQuestion: "How should incoming notes be grouped?",
      askOptions: [
        ["by_topic", "By active project topic"],
        ["by_status", "By status: reading, synthesized, archived"],
        ["by_priority", "By priority for this week"],
      ],
    }),
  ],
  other: [
    defineStarter({
      id: "personal-os",
      role: "other",
      title: "Personal Operating System",
      description:
        "Organize priorities, notes, and decisions in one calm workspace.",
      bullets: [
        "This week's top 3 priorities.",
        "Active project notes and links.",
        "Quick capture inbox.",
      ],
      askQuestion: "How should incoming notes and tasks be organized?",
      askOptions: [
        ["weekly_focus", "By weekly focus and active projects"],
        ["daily_triage", "Simple inbox with daily triage"],
        ["personal_vs_work", "Grouped by personal vs work spaces"],
      ],
    }),
    defineStarter({
      id: "proj-plan",
      role: "other",
      title: "Project Plan & Decisions",
      description:
        "Keep scope, milestones, and key calls easy for anyone to scan.",
      bullets: [
        "Project goal and owner.",
        "Key milestones and dates.",
        "Decision log.",
      ],
      askQuestion: "Which section should appear at the top?",
      askOptions: [
        ["open_decisions", "Open decisions needing input"],
        ["milestone_timeline", "Upcoming milestone timeline"],
        ["goals_scope", "Key project goals and scope"],
      ],
    }),
    defineStarter({
      id: "meeting",
      role: "other",
      title: "Meeting Notes & Actions",
      description: "Capture decisions and follow-ups cleanly without clutter.",
      bullets: [
        "Key decisions locked.",
        "Action items and owners.",
        "Open questions for next sync.",
      ],
      askQuestion: "How should action items be tracked?",
      askOptions: [
        ["owner_due_checklist", "Checklist with owner and due date"],
        ["grouped_topic", "Grouped by team or topic"],
        ["pinned_summary", "Short summary pinned at the top"],
      ],
    }),
    defineStarter({
      id: "brief-gen",
      role: "other",
      title: "Quick Proposal Brief",
      description: "Turn a rough idea into a clean, shareable 1-page proposal.",
      bullets: [
        "Opportunity and proposed approach.",
        "Expected effort and timeline.",
        "Requested next step.",
      ],
      askQuestion: "Who will read this proposal first?",
      askOptions: [
        ["teammate_collab", "A teammate or collaborator"],
        ["leadership_approval", "Leadership for quick approval"],
        ["external_client", "External partner or client"],
      ],
    }),
  ],
};

export const ONBOARDING_STARTER_CATALOG: readonly OnboardingStarterTemplate[] =
  ONBOARDING_ROLES.flatMap((role) => ONBOARDING_STARTERS_BY_ROLE[role]);

export const ONBOARDING_STARTER_IDS = ONBOARDING_STARTER_CATALOG.map(
  (t) => t.id,
) as readonly string[];

const STARTER_BY_ID = new Map<string, OnboardingStarterTemplate>(
  ONBOARDING_STARTER_CATALOG.map((t) => [t.id, t]),
);

export function getOnboardingStarterById(
  id: string,
): OnboardingStarterTemplate | null {
  return STARTER_BY_ID.get(id) ?? null;
}

export function getOnboardingStartersForRole(
  role: OnboardingRole | null | undefined,
): readonly OnboardingStarterTemplate[] {
  return ONBOARDING_STARTERS_BY_ROLE[role ?? "other"];
}

export const OnboardingStarterAskOptionSchema = z.object({
  id: z.string().min(1).max(64),
  label: z.string().min(1).max(200),
});

export const OnboardingStarterSummarySchema = z.object({
  id: z.string().min(1).max(64),
  role: OnboardingRoleSchema,
  title: z.string().min(1).max(160),
  description: z.string().min(1).max(400),
  format: z.enum(["markdown", "doc"]),
  bullets: z.array(z.string().min(1).max(240)),
  ask: z.object({
    question: z.string().min(1).max(280),
    options: z.array(OnboardingStarterAskOptionSchema).min(2).max(4),
  }),
});
export type OnboardingStarterSummary = z.infer<
  typeof OnboardingStarterSummarySchema
>;

export function toStarterSummary(
  t: OnboardingStarterTemplate,
): OnboardingStarterSummary {
  return {
    id: t.id,
    role: t.role,
    title: t.title,
    description: t.description,
    format: t.format,
    bullets: [...t.bullets],
    ask: {
      question: t.ask.question,
      options: t.ask.options.map((o) => ({ id: o.id, label: o.label })),
    },
  };
}

export const ONBOARDING_FINISH_SETUP_IDS = [
  "personalize_assistant",
  "connect_ai_apps",
  "import_memory",
  "publish_starter",
] as const;
export type OnboardingFinishSetupId =
  (typeof ONBOARDING_FINISH_SETUP_IDS)[number];

export const OnboardingFinishSetupItemSchema = z.object({
  id: z.enum(ONBOARDING_FINISH_SETUP_IDS),
  done: z.boolean(),
});
export type OnboardingFinishSetupItem = z.infer<
  typeof OnboardingFinishSetupItemSchema
>;

export const OnboardingWizardStateSchema = z.object({
  status: OnboardingWizardStatusSchema,
  shouldShow: z.boolean(),
  isOwner: z.boolean(),
  currentStep: OnboardingWizardStepSchema,
  completedSteps: z.array(OnboardingWizardStepSchema),
  orgName: z.string(),
  displayName: z.string(),
  role: OnboardingRoleSchema.nullable(),
  useCase: OnboardingUseCaseSchema.nullable(),
  companySize: OnboardingCompanySizeSchema.nullable(),
  starterArtifactId: z.string().nullable(),
  bgMemoryOptIn: z.boolean(),
  completedAt: z.string().nullable(),
  dismissedAt: z.string().nullable(),
  updatedAt: z.string().nullable(),
  handleSuggestions: z.array(z.string()),
  recommendedStarters: z.array(OnboardingStarterSummarySchema),
  allStarters: z.array(OnboardingStarterSummarySchema),
  finishSetup: z.array(OnboardingFinishSetupItemSchema),
});
export type OnboardingWizardState = z.infer<typeof OnboardingWizardStateSchema>;

/**
 * PATCH /api/v1/onboarding payload (#6109): updates any subset of Screen 1-5
 * fields and wizard progress. Strict object; unknown keys are rejected.
 */
export const OnboardingWizardPatchSchema = z
  .strictObject({
    orgName: z.string().trim().min(1).max(80).optional(),
    displayName: z.string().trim().min(1).max(120).optional(),
    useCase: OnboardingUseCaseSchema.nullable().optional(),
    role: OnboardingRoleSchema.nullable().optional(),
    companySize: OnboardingCompanySizeSchema.nullable().optional(),
    currentStep: OnboardingWizardStepSchema.optional(),
    completedSteps: z.array(OnboardingWizardStepSchema).max(5).optional(),
    bgMemoryOptIn: z.boolean().optional(),
    dismissed: z.boolean().optional(),
    completed: z.boolean().optional(),
  })
  .refine(
    (v) => Object.keys(v).length > 0,
    "Provide at least one onboarding field to update.",
  );
export type OnboardingWizardPatch = z.infer<typeof OnboardingWizardPatchSchema>;

/** POST /api/v1/onboarding/starter payload (#6109). */
export const OnboardingStarterCreateSchema = z.strictObject({
  templateId: z
    .string()
    .min(1)
    .max(64)
    .refine(
      (id) => STARTER_BY_ID.has(id),
      "Unknown onboarding starter template.",
    ),
  forceNew: z.boolean().optional(),
});
export type OnboardingStarterCreate = z.infer<
  typeof OnboardingStarterCreateSchema
>;

/** POST /api/v1/onboarding/starter response (#6109). */
export const OnboardingStarterResponseSchema = z.object({
  artifactId: z.string().min(1),
  url: z.string().min(1),
  threadId: z.string().nullable(),
  commentId: z.string().nullable(),
  created: z.boolean(),
  onboarding: OnboardingWizardStateSchema,
});
export type OnboardingStarterResponse = z.infer<
  typeof OnboardingStarterResponseSchema
>;

/**
 * Locked Cloud Admin sync wire contract (`POST https://login.oa.internal/onboarding/profile`,
 * companion to cloud#1192): zero install ID in body; signed via LoginGate (`ts`, `nonce`,
 * `x-oa-kid`, `x-oa-sig`).
 */
export const OnboardingCloudProfileSyncPayloadSchema = z.strictObject({
  use_case: OnboardingUseCaseSchema.nullable().optional(),
  primary_role: OnboardingRoleSchema.nullable().optional(),
  company_size: OnboardingCompanySizeSchema.nullable().optional(),
});
export type OnboardingCloudProfileSyncPayload = z.infer<
  typeof OnboardingCloudProfileSyncPayloadSchema
>;

const GENERIC_SLUGS = new Set([
  "localhost",
  "app",
  "www",
  "staging",
  "dev",
  "test",
  "demo",
  "hq",
  "open-artifacts",
  "openartifacts",
]);

/**
 * Pre-fills the Screen 1 Workspace / Organization name from `instance.name`,
 * falling back to a title-cased workspace subdomain/slug when `instance.name`
 * is still the generic default (`"Open Artifacts"`).
 */
export function deriveDefaultOrgName(
  storedName: string | null | undefined,
  appOriginUrl: string | null | undefined,
): string {
  const trimmed = storedName?.trim();
  if (trimmed && trimmed !== "Open Artifacts") return trimmed;
  if (appOriginUrl) {
    try {
      const host = new URL(appOriginUrl).hostname.toLowerCase();
      if (host && !/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) {
        const firstLabel = host.split(".")[0] ?? "";
        if (firstLabel && !GENERIC_SLUGS.has(firstLabel)) {
          const title = firstLabel
            .split(/[-_]+/)
            .filter(Boolean)
            .map((p) => p.charAt(0).toUpperCase() + p.slice(1))
            .join(" ");
          if (title.length >= 2 && title.length <= 80) return title;
        }
      }
    } catch {
      // Ignore malformed origin; keep default below.
    }
  }
  return trimmed || "Open Artifacts";
}
