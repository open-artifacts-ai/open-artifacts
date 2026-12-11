export type RoleId =
  | "all"
  | "founder"
  | "marketing"
  | "product"
  | "research"
  | "eng";

export interface RoleDef {
  id: RoleId;
  label: string;
}

export const ROLES: RoleDef[] = [
  { id: "all", label: "All" },
  { id: "founder", label: "Founder / Ops" },
  { id: "marketing", label: "Marketing" },
  { id: "product", label: "Product" },
  { id: "research", label: "Research" },
  { id: "eng", label: "Engineering" },
];

export type ThumbType = "checklist" | "doc" | "slides" | "calc";
export type PillClass = "acc" | "ok" | "pur" | "teal";

export interface ExampleDef {
  id: string;
  title: string;
  format: string;
  pillClass: PillClass;
  desc: string;
  thumb: ThumbType;
}

export interface PromptDef {
  title: string;
  text: string;
}

export const EXAMPLES_BY_ROLE: Record<RoleId, ExampleDef[]> = {
  all: [
    {
      id: "checklist",
      title: "Q3 Launch Checklist & Team Poll",
      format: "Interactive HTML",
      pillClass: "acc",
      desc: "Live checkboxes, owner filters, and a 1-click team decision poll anyone can use with a link.",
      thumb: "checklist",
    },
    {
      id: "proposal",
      title: "Client Proposal Brief",
      format: "Collaborative Doc",
      pillClass: "ok",
      desc: "Real-time editing, Suggesting mode, highlight-to-comment, and @-mentioning an AI agent inline.",
      thumb: "doc",
    },
    {
      id: "qbr",
      title: "Quarterly Business Review",
      format: "Slides (5)",
      pillClass: "pur",
      desc: "Crisp visual slides with speaker notes, Presenter Mode, and slide-level team comments.",
      thumb: "slides",
    },
    {
      id: "roi",
      title: "Interactive ROI & Budget Calculator",
      format: "HTML App + PDF",
      pillClass: "teal",
      desc: "Live sliders and instant chart updates clients can tweak directly, plus 1-click PDF export.",
      thumb: "calc",
    },
  ],
  founder: [
    {
      id: "checklist",
      title: "Board Prep & Hiring Tracker",
      format: "Interactive HTML",
      pillClass: "acc",
      desc: "Track open roles, board deck owners, and exec sign-offs with a single shareable link.",
      thumb: "checklist",
    },
    {
      id: "proposal",
      title: "Monthly Investor Update Memo",
      format: "Collaborative Doc",
      pillClass: "ok",
      desc: "Draft updates collaboratively with co-founders, track revisions, and lock the final version.",
      thumb: "doc",
    },
    {
      id: "qbr",
      title: "Q4 Board Deck (6 slides)",
      format: "Slides (6)",
      pillClass: "pur",
      desc: "Clean headline KPIs, pipeline milestones, and private presenter notes for board calls.",
      thumb: "slides",
    },
    {
      id: "roi",
      title: "Runway & Hiring Scenario Model",
      format: "HTML App + PDF",
      pillClass: "teal",
      desc: "Adjust burn, headcount, and ARR growth sliders to inspect runway and export a board PDF.",
      thumb: "calc",
    },
  ],
  marketing: [
    {
      id: "checklist",
      title: "Campaign Launch Tracker & Poll",
      format: "Interactive HTML",
      pillClass: "acc",
      desc: "Coordinate creative approvals, launch dates, and let stakeholders vote on hero headlines.",
      thumb: "checklist",
    },
    {
      id: "proposal",
      title: "Product Launch Messaging Brief",
      format: "Collaborative Doc",
      pillClass: "ok",
      desc: "Align PMM, design, and leadership with inline highlight comments and version history.",
      thumb: "doc",
    },
    {
      id: "qbr",
      title: "Campaign Results Readout",
      format: "Slides (5)",
      pillClass: "pur",
      desc: "Present funnel lift, channel ROI, and creative learnings in clean presenter-ready slides.",
      thumb: "slides",
    },
    {
      id: "roi",
      title: "Paid Channel Budget Allocator",
      format: "HTML App + PDF",
      pillClass: "teal",
      desc: "Model CAC and pipeline return across channels with interactive budget sliders.",
      thumb: "calc",
    },
  ],
  product: [
    {
      id: "checklist",
      title: "Release Readiness & Go/No-Go Poll",
      format: "Interactive HTML",
      pillClass: "acc",
      desc: "Live QA checklist with a built-in Go/No-Go approval card across Product, Design, and Eng.",
      thumb: "checklist",
    },
    {
      id: "proposal",
      title: "Feature Spec & Open Decisions",
      format: "Collaborative Doc",
      pillClass: "ok",
      desc: "Write specs once, collect highlighted feedback, and @-mention agents to revise sections.",
      thumb: "doc",
    },
    {
      id: "qbr",
      title: "Q1 Roadmap Review Deck",
      format: "Slides (6)",
      pillClass: "pur",
      desc: "Walk leadership through customer bets, tradeoffs, and quarter milestones cleanly.",
      thumb: "slides",
    },
    {
      id: "roi",
      title: "Pricing Tier Impact Estimator",
      format: "HTML App + PDF",
      pillClass: "teal",
      desc: "Test seat pricing and conversion assumptions live during pricing reviews.",
      thumb: "calc",
    },
  ],
  research: [
    {
      id: "checklist",
      title: "Customer Interview Synthesis Board",
      format: "Interactive HTML",
      pillClass: "acc",
      desc: "Filter themes by segment, check off follow-ups, and vote on top user pain points.",
      thumb: "checklist",
    },
    {
      id: "proposal",
      title: "Competitor Landscape Report",
      format: "Collaborative Doc",
      pillClass: "ok",
      desc: "Share structured findings with inline citations, highlight comments, and clean snapshots.",
      thumb: "doc",
    },
    {
      id: "qbr",
      title: "User Research Readout (5 slides)",
      format: "Slides (5)",
      pillClass: "pur",
      desc: "Distill 18 interviews into memorable quotes, evidence charts, and clear next bets.",
      thumb: "slides",
    },
    {
      id: "roi",
      title: "TAM & Segment Sizing Explorer",
      format: "HTML App + PDF",
      pillClass: "teal",
      desc: "Interactive assumptions table that updates segment totals instantly for stakeholders.",
      thumb: "calc",
    },
  ],
  eng: [
    {
      id: "checklist",
      title: "Migration Rollout Runbook",
      format: "Interactive HTML",
      pillClass: "acc",
      desc: "Interactive cutover checklist with live status toggles and sign-off verification.",
      thumb: "checklist",
    },
    {
      id: "proposal",
      title: "Architecture RFC & Review Doc",
      format: "Collaborative Doc",
      pillClass: "ok",
      desc: "Collect inline technical comments and keep versioned snapshots as the design evolves.",
      thumb: "doc",
    },
    {
      id: "qbr",
      title: "Postmortem & Reliability Review",
      format: "Slides (5)",
      pillClass: "pur",
      desc: "Timeline, root cause, and action items formatted cleanly for engineering leadership.",
      thumb: "slides",
    },
    {
      id: "roi",
      title: "Cloud Capacity & Cost Estimator",
      format: "HTML App + PDF",
      pillClass: "teal",
      desc: "Adjust traffic and retention sliders to forecast monthly Workers, D1, and R2 spend.",
      thumb: "calc",
    },
  ],
};

export const PROMPTS_BY_ROLE: Record<RoleId, PromptDef[]> = {
  all: [
    {
      title: "Meeting Notes → Live Action Tracker",
      text: "Turn these meeting notes into an interactive action tracker in Open Artifacts where my team can filter by owner and check off items.",
    },
    {
      title: "Update Memo → Executive Slide Deck",
      text: "Turn this weekly update into a clean 6-slide presentation in Open Artifacts with concise headlines and speaker notes.",
    },
    {
      title: "Vendor Comparison + Team Vote",
      text: "Compare these 3 options side by side in Open Artifacts with a pros/cons table and a quick decision card so my team can vote.",
    },
    {
      title: "Client-Ready Interactive Calculator",
      text: "Build a clean interactive pricing & ROI calculator in Open Artifacts that I can share with a client via a single link.",
    },
  ],
  founder: [
    {
      title: "Monthly Metrics → Board Update Deck",
      text: "Turn these monthly KPIs into a crisp 6-slide investor update in Open Artifacts with a revenue trend chart and speaker notes.",
    },
    {
      title: "Hiring Plan → Interactive Runway Model",
      text: "Build an interactive hiring and cash runway calculator in Open Artifacts with sliders for monthly burn and new ARR.",
    },
    {
      title: "Leadership Offsite → Action Tracker",
      text: "Turn these offsite notes into a filterable OKR and action tracker in Open Artifacts grouped by owner.",
    },
    {
      title: "Partnership Proposal Doc",
      text: "Draft a clean 1-page partnership proposal doc in Open Artifacts that our team can highlight and comment on before sending.",
    },
  ],
  marketing: [
    {
      title: "Launch Plan → Campaign Tracker",
      text: "Turn this campaign plan into an interactive launch checklist in Open Artifacts with status filters and owner tags.",
    },
    {
      title: "Headline Options → Team Poll",
      text: "Create a visual side-by-side comparison of these 4 landing page headlines in Open Artifacts with a quick team vote.",
    },
    {
      title: "Channel Metrics → QBR Slides",
      text: "Turn this quarterly marketing spreadsheet into a 5-slide campaign readout in Open Artifacts with headline callouts.",
    },
    {
      title: "Interactive Campaign ROI Calculator",
      text: "Build an interactive paid-channel ROI calculator in Open Artifacts where stakeholders can adjust spend and conversion rate.",
    },
  ],
  product: [
    {
      title: "Rough Notes → Structured Feature Spec",
      text: "Turn these rough product notes into a clean collaborative spec doc in Open Artifacts with open questions highlighted.",
    },
    {
      title: "Customer Feedback → Priority Matrix",
      text: "Organize these customer quotes into an interactive priority board in Open Artifacts that PMs can filter by impact.",
    },
    {
      title: "Roadmap Update → 6-Slide Review",
      text: "Turn our Q1 priorities into a 6-slide roadmap review deck in Open Artifacts with clear tradeoffs and speaker notes.",
    },
    {
      title: "Pricing Model → Interactive Estimator",
      text: "Build an interactive pricing tier estimator in Open Artifacts so leadership can test seat and usage assumptions live.",
    },
  ],
  research: [
    {
      title: "Interview Transcripts → Theme Explorer",
      text: "Synthesize these user interview notes into an interactive findings page in Open Artifacts filterable by persona and theme.",
    },
    {
      title: "3 Competitors → Side-by-Side Matrix",
      text: "Build a clean competitor comparison page in Open Artifacts with feature coverage, pricing notes, and key takeaways.",
    },
    {
      title: "Survey Data → Visual Readout Deck",
      text: "Turn these survey results into a 5-slide research readout in Open Artifacts with clear headline charts and quotes.",
    },
    {
      title: "Market Sizing → Interactive Assumptions",
      text: "Create an interactive market sizing calculator in Open Artifacts where readers can adjust adoption rate and ACV.",
    },
  ],
  eng: [
    {
      title: "Design Notes → Reviewable RFC Doc",
      text: "Turn these architecture notes into a clean collaborative RFC doc in Open Artifacts with alternatives and open risks.",
    },
    {
      title: "Cutover Plan → Interactive Runbook",
      text: "Turn this migration plan into a live interactive checklist in Open Artifacts with phase filters and rollback steps.",
    },
    {
      title: "Incident Timeline → Postmortem Slides",
      text: "Format this incident timeline into a 5-slide reliability review in Open Artifacts with root cause and follow-up owners.",
    },
    {
      title: "Infra Usage → Cost Forecast Calculator",
      text: "Build an interactive cloud cost estimator in Open Artifacts with sliders for requests, storage GB, and growth rate.",
    },
  ],
};

export const MIGRATION_PROMPT =
  "Take the artifact we built in this chat and publish it to my Open Artifacts library, preserving all styles, charts, and interactivity.";

export const QUEST_STORAGE_KEY = "oa-inspiration-quest";

export interface QuestState {
  connect: boolean;
  create: boolean;
  share: boolean;
  dismissed: boolean;
}

export const INITIAL_QUEST_STATE: QuestState = {
  connect: false,
  create: false,
  share: false,
  dismissed: false,
};
