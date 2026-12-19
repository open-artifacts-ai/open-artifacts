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

type Task = [task: string, owner: string];
type Slide = [heading: string, text: string];
type Deck = [Slide, Slide, ...Slide[]];
type Poll = [question: string, first: string, second: string];
type Slider = [
  label: string,
  initial: number,
  min: number,
  max: number,
  step: number,
];

export type ExampleDef = {
  title: string;
  desc: string;
} & (
  | {
      thumb: "checklist";
      id: "checklist";
      pillClass: "acc";
      tasks: Task[];
      poll?: Poll;
    }
  | {
      thumb: "doc";
      id: "proposal";
      pillClass: "ok";
      format: "doc" | "markdown";
      questions: string[];
    }
  | {
      thumb: "slides";
      id: "qbr";
      pillClass: "pur";
      format: "slides" | "html";
      slides: Deck;
    }
  | {
      thumb: "calc";
      id: "roi";
      pillClass: "teal";
      model: RoleId;
      sliders: [Slider, Slider];
      metric: string;
    }
);

export function exampleLabel(example: ExampleDef) {
  switch (example.thumb) {
    case "checklist":
      return "Interactive HTML";
    case "calc":
      return "HTML Calculator";
    case "doc":
      return example.format === "doc" ? "Collaborative Doc" : "Markdown";
    case "slides":
      return `${example.format === "html" ? "HTML " : ""}Slides (${example.slides.length})`;
  }
}

function checklist(
  title: string,
  desc: string,
  tasks: Task[],
  poll?: Poll,
): ExampleDef {
  return {
    id: "checklist",
    thumb: "checklist",
    pillClass: "acc",
    title,
    desc,
    tasks,
    poll,
  };
}

function doc(
  title: string,
  overview: string,
  ...questions: string[]
): ExampleDef {
  return {
    id: "proposal",
    thumb: "doc",
    pillClass: "ok",
    format: "doc",
    title,
    desc: overview,
    questions,
  };
}

function deck(title: string, desc: string, slides: Deck): ExampleDef {
  return {
    id: "qbr",
    thumb: "slides",
    pillClass: "pur",
    format: "slides",
    title,
    desc,
    slides,
  };
}

function calculator(
  model: RoleId,
  title: string,
  desc: string,
  metric: string,
  sliders: [Slider, Slider],
): ExampleDef {
  return {
    id: "roi",
    thumb: "calc",
    pillClass: "teal",
    model,
    title,
    desc,
    metric,
    sliders,
  };
}

export interface PromptDef {
  calculator?: boolean;
  title: string;
  text: string;
}

export const EXAMPLES_BY_ROLE: Record<RoleId, ExampleDef[]> = {
  all: [
    checklist(
      "Q3 Launch Checklist & Team Poll",
      "Check off launch tasks by owner and try a sample vote on the announcement date.",
      [
        ["Draft launch announcement", "Maya"],
        ["Verify pricing FAQ links", "Leo"],
        ["Approve hero visual", "Design"],
        ["Schedule announcement", "Comms"],
      ],
      [
        "When should we announce?",
        "Tuesday at 9 am",
        "Thursday after the partner quote",
      ],
    ),
    doc(
      "Client Proposal Brief",
      "Plan a six-week onboarding rollout with weekly reviews and a client sign-off.",
      "Which teams should join the pilot?",
      "What would count as a successful rollout?",
    ),
    deck(
      "Quarterly Business Review",
      "Review revenue, customer retention and the next quarter’s priorities.",
      [
        [
          "Quarter in review",
          "Expansion revenue offset slower new business. We finished the quarter ahead of plan.",
        ],
        [
          "Net retention reached 124%",
          "Annual recurring revenue grew from $3.1M to $4.2M as existing teams added seats.",
        ],
        [
          "Faster activation",
          "Guided setup cut time to first share from five minutes to one.",
        ],
        [
          "Where deals stall",
          "Six of ten delayed renewals are waiting for security reviews.",
        ],
        [
          "Decision for next quarter",
          "Assign an engineer to the review queue and track time to renewal each Friday.",
        ],
      ],
    ),
    calculator(
      "all",
      "Interactive ROI & Budget Calculator",
      "Adjust team size and hours saved to estimate monthly value at $75 per hour.",
      "Estimated monthly value",
      [
        ["Team seats", 25, 5, 200, 5],
        ["Hours saved per seat per month", 6, 1, 20, 1],
      ],
    ),
  ],
  founder: [
    checklist(
      "Board Prep & Hiring Tracker",
      "Track open roles, board deck owners and executive sign-off.",
      [
        ["Confirm open roles", "People"],
        ["Update hiring budget", "Finance"],
        ["Review board deck", "CEO"],
        ["Record sign-off", "Board"],
      ],
    ),
    doc(
      "Monthly Investor Update Memo",
      "Share the month’s growth, hiring plans and key requests with investors.",
      "Which metric changed most this month?",
      "Who could introduce us to our next design partner?",
    ),
    deck(
      "Q4 Board Deck (6 slides)",
      "Walk through bookings, pipeline milestones and next quarter’s hiring plan.",
      [
        [
          "Q4 in brief",
          "A strong enterprise quarter brought us within reach of our annual bookings target.",
        ],
        [
          "Bookings reached $1.2M",
          "Three large renewals made up $450K of the total.",
        ],
        [
          "Pipeline coverage",
          "The team has $3.6M of qualified deals against a $1.2M target.",
        ],
        [
          "Hiring plan",
          "Prioritize two implementation leads before adding another sales team.",
        ],
        [
          "Cash outlook",
          "We have 18 months of runway at the current burn rate.",
        ],
        [
          "Board decision",
          "Approve the two hires and review onboarding capacity in March.",
        ],
      ],
    ),
    calculator(
      "founder",
      "Runway & Hiring Scenario Model",
      "Estimate runway from $2.4M in cash, monthly net burn and new hires at $10k per month each.",
      "Runway in months",
      [
        ["Monthly net burn ($k)", 100, 20, 300, 10],
        ["New hires", 2, 0, 20, 1],
      ],
    ),
  ],
  marketing: [
    checklist(
      "Campaign Launch Tracker & Poll",
      "Check creative approvals and try a sample vote on two headlines.",
      [
        ["Draft landing page", "Copy"],
        ["Approve creative", "Design"],
        ["Test campaign links", "Growth"],
        ["Schedule launch", "PMM"],
      ],
      [
        "Which headline should we test first?",
        "Launch in a day",
        "Bring your team together",
      ],
    ),
    doc(
      "Product Launch Messaging Brief",
      "Align product, design and marketing on who the launch is for and what to show.",
      "What problem does the headline solve?",
      "Which customer story supports the claim?",
    ),
    deck(
      "Campaign Results Readout",
      "Present funnel lift, channel returns and creative learnings.",
      [
        [
          "Campaign goal",
          "Bring 400 qualified teams into the trial funnel in four weeks.",
        ],
        [
          "438 teams started trials",
          "Search supplied 290 trials and partner referrals supplied 148.",
        ],
        [
          "Channel returns",
          "Partner leads converted at 18%, twice the search conversion rate.",
        ],
        [
          "Creative test",
          "A product walkthrough beat the static hero by 12% on trial starts.",
        ],
        [
          "Next experiment",
          "Move a quarter of the search budget into a joint partner webinar.",
        ],
      ],
    ),
    calculator(
      "marketing",
      "Paid Channel Budget Allocator",
      "Split spend between search and social to estimate new customers at $100 and $200 per acquisition.",
      "Estimated customers",
      [
        ["Budget ($)", 10000, 1000, 50000, 1000],
        ["Search share (%)", 60, 0, 100, 5],
      ],
    ),
  ],
  product: [
    checklist(
      "Release Readiness & Go/No-Go Poll",
      "Review the release checklist and try a sample go or no-go vote.",
      [
        ["Run regression tests", "QA"],
        ["Review final states", "Design"],
        ["Test rollback", "Eng"],
        ["Publish release notes", "Product"],
      ],
      ["Ready to ship?", "Go", "No-go"],
    ),
    doc(
      "Feature Spec & Open Decisions",
      "Define a shared inbox that gives every open request one owner and a clear next step.",
      "Who can reassign an item?",
      "How should the inbox handle a deleted account?",
    ),
    deck(
      "Q1 Roadmap Review Deck",
      "Walk leadership through customer needs, tradeoffs and quarterly milestones.",
      [
        ["Q1 goal", "Help a new team finish its first review in a day."],
        [
          "Teams wait for a reviewer",
          "Eight of twelve teams lost time finding the right person.",
        ],
        [
          "January · Ownership",
          "Let an author assign a reviewer before sharing a draft.",
        ],
        [
          "February · Reminders",
          "Send a single reminder for reviews that are still open after a day.",
        ],
        [
          "March · Measurement",
          "Compare the median review time with the previous quarter.",
        ],
        [
          "Tradeoff",
          "Defer custom inbox views so the team can ship assignments first.",
        ],
      ],
    ),
    calculator(
      "product",
      "Pricing Tier Impact Estimator",
      "Adjust seat price and trial conversion to estimate monthly revenue from 1,000 trial seats.",
      "Monthly revenue",
      [
        ["Monthly seat price ($)", 25, 5, 100, 5],
        ["Trial conversion (%)", 15, 1, 100, 1],
      ],
    ),
  ],
  research: [
    checklist(
      "Customer Interview Synthesis Board",
      "Track interview follow-ups and try a sample vote on the top pain point.",
      [
        ["Tag interview notes", "Research"],
        ["Group themes", "Design"],
        ["Verify quotes", "Research"],
        ["Plan follow-ups", "Product"],
      ],
      [
        "Which problem should we study next?",
        "Slow setup",
        "Unclear ownership",
      ],
    ),
    doc(
      "Competitor Landscape Report",
      "Compare how three competing products handle setup, pricing and team collaboration.",
      "Which workflow needs the fewest steps?",
      "What evidence supports each comparison?",
    ),
    deck(
      "User Research Readout (5 slides)",
      "Distill 18 interviews into a finding, supporting evidence and a next step.",
      [
        [
          "Who we interviewed",
          "We spoke to twelve team leads and six individual contributors.",
        ],
        [
          "11 of 18 lost track of feedback",
          "Participants switched between email, chat and a shared document.",
        ],
        [
          "A team lead’s experience",
          "“I spent longer finding the latest draft than reviewing it.”",
        ],
        [
          "What worked",
          "Teams with one shared review link reported fewer duplicate comments.",
        ],
        [
          "Next study",
          "Test a shared inbox with five teams and measure time to find the latest feedback.",
        ],
      ],
    ),
    calculator(
      "research",
      "TAM & Segment Sizing Explorer",
      "Estimate an addressable market from account count and annual contract value.",
      "Annual market size",
      [
        ["Target accounts", 10000, 1000, 50000, 1000],
        ["Annual contract value ($)", 1200, 100, 10000, 100],
      ],
    ),
  ],
  eng: [
    checklist(
      "Migration Rollout Runbook",
      "Track each cutover step from the backup check through sign-off.",
      [
        ["Verify the latest backup", "DBA"],
        ["Run the schema migration", "Eng"],
        ["Check errors and latency", "SRE"],
        ["Sign off on the cutover", "Lead"],
      ],
    ),
    doc(
      "Architecture RFC & Review Doc",
      "Move background jobs to a queue so a slow dependency cannot block API requests.",
      "How will retries avoid duplicate writes?",
      "Which error rate should trigger a rollback?",
    ),
    deck(
      "Postmortem & Reliability Review",
      "Review the incident timeline, root cause and follow-up work with engineering leads.",
      [
        [
          "Incident summary",
          "For 24 minutes, 8% of requests to the checkout API timed out.",
        ],
        [
          "Timeline · 10:12–10:36 UTC",
          "A release went live at 10:12. Latency alerts fired at 10:15. Rollback restored service at 10:36.",
        ],
        [
          "Root cause",
          "Unbounded retries exhausted the database connection pool during a traffic spike.",
        ],
        [
          "What helped",
          "The on-call engineer isolated the release using a chart of timeouts by version.",
        ],
        [
          "Follow-up owners",
          "API will cap retries by Friday. SRE will add a connection saturation alert before the next release.",
        ],
      ],
    ),
    calculator(
      "eng",
      "Cloud Capacity & Cost Estimator",
      "Adjust traffic and retention to forecast monthly compute, database and object storage costs.",
      "Estimated monthly spend",
      [
        ["Traffic (million requests/month)", 60, 10, 200, 10],
        ["Retention (days)", 30, 1, 90, 1],
      ],
    ),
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
      calculator: true,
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
      calculator: true,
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
      calculator: true,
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
      calculator: true,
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
      calculator: true,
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
      calculator: true,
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
