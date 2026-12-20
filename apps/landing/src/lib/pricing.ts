// The prices and the words around them, in one place so Billing can adjust the
// rounding and the "billed yearly" wording without touching the page markup.
// The original home opens on Yearly: the per-month figure first, the yearly total under it.

export type Plan = {
  /** Stable conversion name. Solo is the paid individual plan. */
  key: "pro" | "team" | "business" | "self_host";
  name: string;
  blurb: string;
  detail: string;
  /** Monthly price in dollars (billed monthly), or null for a free plan. */
  monthly: number | null;
  /** Yearly total in dollars, or null for a free plan. */
  yearly: number | null;
  /** True when the plan is priced per creator. */
  perCreator: boolean;
  cta: string;
  primary: boolean;
  pop: boolean;
};

export const PLAN_LIST: Omit<Plan, "cta">[] = [
  {
    key: "pro",
    name: "Solo",
    blurb: "You and your agents",
    detail:
      "Free for 30 days. No card needed. 200 AI credits/mo, Standard GDPR DPA, $0 overage cap.",
    monthly: 5,
    yearly: 50,
    perCreator: false,
    primary: true,
    pop: false,
  },
  {
    key: "team",
    name: "Team",
    blurb: "Invite your team",
    detail:
      "Start a 30-day free trial when you invite someone. 400 AI credits/creator/mo, Standard GDPR DPA, $0 overage cap.",
    monthly: 10,
    yearly: 100,
    perCreator: true,
    primary: true,
    pop: true,
  },
  {
    key: "business",
    name: "Business",
    blurb: "Controls for your company",
    detail:
      "View and export 400 days of audit history. 1,000 AI credits/creator/mo, Standard GDPR DPA, $0 overage cap.",
    monthly: 25,
    yearly: 250,
    perCreator: true,
    primary: false,
    pop: false,
  },
  {
    key: "self_host",
    name: "Self-host",
    blurb: "In your own account",
    detail: "Run Open Artifacts on your own infrastructure.",
    monthly: null,
    yearly: null,
    perCreator: false,
    primary: false,
    pop: false,
  },
];

/** Whole dollars read "$10"; anything else reads to the cent, "$0.83". */
export const money = (n: number) =>
  Number.isInteger(n) ? `$${n}` : `$${n.toFixed(2)}`;

/** The yearly total spread over twelve months, rounded down to the cent. */
export const perMonth = (yearly: number) =>
  Math.floor((yearly * 100) / 12) / 100;

export const WORDS = {
  /** After the price. */
  unit: (perCreator: boolean) =>
    perCreator ? "per creator a month" : "a month",
  /** Under the price when billed monthly. */
  billedMonthly: "Billed monthly",
  /** Under the price when billed yearly. */
  billedYearly: (yearly: number, perCreator: boolean) =>
    perCreator
      ? `${money(yearly)} per creator, billed yearly`
      : `${money(yearly)} billed yearly`,
  selfHost: "Open source, MIT",
  soloTrial: "Solo is free for 30 days, no card needed.",
  hostedSignup:
    "Sign up with Google to get your own hosted instance right away.",
  note: "Solo is per account; Team and Business are per creator. A creator is someone who publishes or edits; viewers and commenters are free. Solo is free for 30 days, no card. Team starts with a 30-day trial when you invite someone. All paid plans include a Standard GDPR DPA and a default $0-overage hard spend cap (included credits plus optional prepaid rollover packs of $10 for 1,500 credits or $24 for 4,000 credits; model weights: DeepSeek v4.1 Flash 1214 = 1, GPT-6 Luna = 1, GPT-6.1 Terra = 4, Claude Sonnet 5.5 = 8).",
  creditsNote:
    "Prepaid rollover credit packs: $10 for 1,500 credits or $24 for 4,000 credits. Model weights: DeepSeek v4.1 Flash 1214 = 1, GPT-6 Luna = 1, GPT-6.1 Terra = 4, Claude Sonnet 5.5 = 8. All paid plans include a Standard GDPR DPA and a default $0-overage hard spend cap.",
};

/** What a paid plan shows in each billing period (the page opens on Yearly). */
export function priceStrings(
  p: Pick<Plan, "monthly" | "yearly" | "perCreator">,
) {
  const monthly = p.monthly as number;
  const yearly = p.yearly as number;
  return {
    price: { m: money(monthly), y: money(perMonth(yearly)) },
    bill: {
      m: WORDS.billedMonthly,
      y: WORDS.billedYearly(yearly, p.perCreator),
    },
    unit: WORDS.unit(p.perCreator),
  };
}

// Which plans include a row: Solo, Team, Business, Self-host. "S" is a feature
// that is not there yet and shows "Soon"; a string shows a plan-specific limit.
const Y = true,
  N = false,
  S = "soon";
type Cell = boolean | "soon" | string;
export const PLAN_GROUPS: {
  name: string;
  rows: [string, [Cell, Cell, Cell, Cell], string?][];
}[] = [
  {
    name: "Work with agents",
    rows: [
      ["Artifacts, versions and restore", [Y, Y, Y, Y]],
      ["Comments and @-mentions", [Y, Y, Y, Y]],
      [
        "Live apps, dashboards and polls",
        [Y, Y, Y, Y],
        "Live artifacts (polls, checklists, trackers)",
      ],
      [
        "Agents that work together",
        [Y, Y, Y, Y],
        "Agents that work together (the bus)",
      ],
      [
        "Asks and saved decisions",
        [Y, Y, Y, Y],
        "Asks: your agent asks, you pick",
      ],
      [
        "Decision history on each page",
        [Y, Y, Y, Y],
        "Decisions kept on every page",
      ],
      ["Teammates can weigh in", [N, Y, Y, Y], "Teammates decide and weigh in"],
      [
        "Monthly AI credits",
        ["200 / mo", "400 / creator", "1,000 / creator", "BYO provider"],
      ],
    ],
  },
  {
    name: "People",
    rows: [
      ["Share with anyone", [Y, Y, Y, Y], "Share with anyone, viewers free"],
      ["Invite members", [N, Y, Y, Y], "Invite people as members"],
      ["Shared folders", [N, Y, Y, Y]],
      ["Company login", [N, Y, Y, Y]],
    ],
  },
  {
    name: "Admin and security",
    rows: [
      ["External sharing controls", [Y, Y, Y, Y], "Outside-sharing controls"],
      ["Standard GDPR DPA", [Y, Y, Y, N]],
      ["Default $0-overage hard spend cap", [Y, Y, Y, N]],
      ["Google group sync", [N, N, S, S]],
      ["Audit log", [N, "30 days", "400 days", "400 days"]],
      ["Custom domain", [N, N, S, Y]],
    ],
  },
];
