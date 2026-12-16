/**
 * MSW mock of the comments REST contract (#682), in memory per createHandlers.
 * Seeded with one open text thread and one resolved note on the "Landing page"
 * fixture, so a test or the mock app has something to show.
 */
import { delay, type HttpHandler, HttpResponse, http } from "msw";
import type { Anchor } from "../anchor.js";
import {
  AnswerBodySchema,
  type ArtifactAgent,
  ASK_RETRACT_MS,
  anchorInputSchema,
  type Comment,
  type CommentAuthor,
  type CommentThread,
  deletedComment,
  isImmediateAsk,
  ReplyBodySchema,
  type ThreadAgent,
} from "../comments.js";
import type { ErrorCode } from "../errors.js";
import { newId } from "../ids.js";
import { COMMENT_STATUS_CHANGED_HEADER } from "../protocol.js";
import type { ArtifactSummary } from "../schemas.js";

/** The agents the mock lists for every artifact (R.artifactAgents). */
export const MOCK_AGENTS: ArtifactAgent[] = [
  {
    key: "agent:claude-code",
    name: "Claude Code",
    online: true,
    state: "online",
    lastActiveAt: null,
    machine: "laptop",
    product: "Claude Code",
    folder: "open-artifacts",
    startedAt: new Date(Date.now() - 3 * 3600_000).toISOString(),
    // #3942: linked with an animal so the picker and menu draw the tile.
    linked: true,
    animal: { id: "fox", color: 2 },
  },
  {
    key: "agent:manager-2",
    name: "OA Manager-2",
    online: true,
    state: "online",
    lastActiveAt: null,
    machine: "laptop",
    product: "Claude Code",
    folder: "open-artifacts",
    startedAt: new Date(Date.now() - 5 * 3600_000).toISOString(),
    linked: true,
    animal: { id: "parrot", color: 3 },
  },
  {
    key: "agent:codex",
    name: "Codex",
    online: false,
    state: "away",
    lastActiveAt: new Date(Date.now() - 2 * 3600_000).toISOString(),
    machine: "laptop",
    product: "Codex",
    folder: "open-artifacts",
    linked: true,
    animal: { id: "owl", color: 4 },
  },
  {
    key: "agent:sam-bot",
    name: "OA Manager (Sam)",
    online: true,
    state: "online",
    lastActiveAt: null,
    machine: null,
    product: "Codex",
    folder: null,
    startedAt: null,
    owner: "Sam",
    askState: "held",
    // Unlinked: the dashed robot face (#3942).
    linked: false,
  },
  {
    key: "agent:manager",
    name: "OA Manager",
    online: false,
    state: "away",
    lastActiveAt: new Date(Date.now() - 19 * 3600_000).toISOString(),
    machine: "workstation",
    product: "Claude Code",
    folder: "open-artifacts",
    linked: true,
    animal: { id: "otter", color: 5 },
  },
];

/** #2035: the agents the seeded agents thread notifies. The first two the caller may remove; the others are another member's. */
const THREAD_AGENTS: ThreadAgent[] = [
  {
    key: "agent:product",
    name: "OA Product",
    for: "Leo Urbina",
    linked: true,
    product: "Claude Code",
    animal: { id: "fox", color: 2 },
    canRemove: true,
  },
  {
    key: "agent:claude-code",
    name: "Claude Code",
    for: "Leo Urbina",
    linked: false,
    canRemove: true,
  },
  {
    key: "agent:bus",
    name: "OA Bus",
    for: "Sam Rivera",
    linked: true,
    product: "Codex",
    animal: { id: "owl", color: 4 },
    canRemove: false,
  },
  {
    key: "agent:polish",
    name: "OA Polish",
    for: "Sam Rivera",
    linked: true,
    product: "Codex",
    animal: { id: "otter", color: 5 },
    canRemove: false,
  },
];

type Deps = {
  artifacts: ArtifactSummary[];
  me: {
    flags?: { "asks.undo_send"?: boolean };
    user: { id: string; name: string | null; email: string };
  };
  err: (code: ErrorCode, message: string) => Response;
  emit: (id: string, open: number) => void;
  /** Every write answers 429 with this Retry-After (seconds). */
  rateLimit?: number;
  guestShare?: "viewer" | "commenter";
  /** #4201: mirrors policy.ts comments.read; returns false to deny reads/writes as 404. */
  mayRead?: (a: ArtifactSummary) => boolean;
  /** The hash of a version's content, which the server stamps on a pin (#1490). */
  contentHash?: (id: string, version: number) => string | null | undefined;
  /** Also seed an open ask addressed to the caller on "Landing page" (default off: list responses stay byte-identical to the fixtures). */
  seedAsk?: boolean;
  seedOptionPicture?: boolean;
  /** #3804: also seed the "Asked" and "Answered" ask cards of the Pictures in Comments mock (a picture on each option). */
  seedPicturedAsks?: boolean;
  /** #3804 audit: one pictured ask per viewer and state (key = "<viewer>-<state>"), seeded alone. */
  seedPicturedViewer?: string;
  /** #2381: also seed asks in each decider state on "Landing page" (Weigh in, Decide, decided, bars, take back). */
  seedDeciders?: boolean;
  /** #3788: seed the Pass it on ask card ("short" or "overflow"). */
  seedPass?: "overflow" | "short";
  /** #3797 audit: with seedDeciders, also decided and open asks for every viewer (decider, weigher, unaddressed reader, asker). */
  seedMatrix?: boolean;
  /**
   * #3800 (with seedDeciders): replace the 4+ people "weekly email" card with one drawn for a viewer:
   * decider | weigher | reader | asker, each `-open` or `-decided` (e.g. "reader-decided").
   */
  seedBarsAs?: string;
  /** #3798: with `seedDeciders`, also seed the "everyone signs off: waiting" card. */
  seedSignoffWaiting?: boolean;
  /** #3798: with `seedDeciders`, seed every viewer's sign-off card (waiting and split). */
  seedSignoffViewers?: boolean;
  /** #2381 S2: also seed decided asks on "Landing page" (resolved, replaced, passkey-verified, changed) for the Decisions tab. */
  seedDecisions?: boolean;
  /** #2511: also seed asks in each withdrawn state on "Landing page" (open, withdrawn, replaced below, replaced on another page). */
  seedWithdrawn?: boolean;
  /** Also seed a thread with a linked agent, an unlinked agent of the same name and a person (#1822). */
  seedAgents?: boolean;
  /**
   * #2263: with seedAsk, also seed a `confirm: "passkey"` ask. The mode picks what the
   * server says to a pick: "ok" verifies, "none" 409 no_passkey, "cooling" 409
   * passkey_cooling, "expired" 410 on the answer, "many" 429 on the challenge. Also seeds
   * two answered dangerous asks: one the server marks verified, one for a viewer who gets no mark.
   */
  passkeyMode?: "ok" | "none" | "cooling" | "expired" | "many";
  /** #2338: also seed an agent comment with every markdown feature, a hostile one and an ask with markdown. */
  seedMarkdown?: boolean;
  /** #2019: pins on the "Landing page" image (or pdf): a person, a linked agent, an unlinked agent and a resolved one. */
  seedPins?: "image" | "pdf";
  /** #2512: seed For you's waiting ask (FOR_YOU_ASK) on "Landing page", from OA Manager to the caller. */
  seedForYou?: boolean;
  /** #2426 B (?mock=askslots): GET ask-slots on "Landing page": one ask on this page, one placed from "Meeting notes" with a note. */
  seedSlots?: boolean;
};

/** #2512: the ids of the ask For you's mock opens in its panel. */
export const FOR_YOU_ASK = { thread: "fyAskThread1", comment: "fyAskComment1" };

const iso = () => new Date().toISOString();

export function createCommentHandlers(d: Deps): HttpHandler[] {
  return createCommentMock(d).handlers;
}

export function createCommentMock({
  artifacts,
  me,
  err,
  emit,
  rateLimit,
  guestShare,
  mayRead,
  contentHash,
  seedAsk,
  seedOptionPicture,
  seedPicturedAsks,
  seedPicturedViewer,
  seedDeciders,
  seedPass,
  seedMatrix,
  seedBarsAs,
  seedSignoffWaiting,
  seedSignoffViewers,
  seedDecisions,
  seedWithdrawn,
  seedAgents,
  passkeyMode,
  seedMarkdown,
  seedPins,
  seedForYou,
  seedSlots,
}: Deps): {
  handlers: HttpHandler[];
  /** Open asks addressed to the caller on this artifact. */
  asksForYou: (id: string) => number;
  /** Whether that thread's ask still waits for the caller's answer. */
  askOpen: (id: string, thread: string) => boolean;
  /** #3461: copy open and resolved threads to a newly created copy (fresh ids/timestamps, authors kept). */
  copyThreads: (fromId: string, toId: string) => void;
} {
  const threads = new Map<string, CommentThread[]>();
  /** Comment ids of asks with no `confirm` whose decider's switches ask for a passkey at pick time (#2381). */
  const pickTimePasskey = new Set<string>();
  const mine = (): CommentAuthor => ({
    kind: "user",
    id: me.user.id,
    name: seedPass ? "Maya" : (me.user.name ?? me.user.email),
    me: true,
  });
  const other: CommentAuthor = {
    kind: "user",
    id: "someone",
    name: seedPass ? "Sam" : "Sam Rivera",
    me: false,
  };
  const passPeople = [
    other,
    { kind: "user" as const, id: "priya", name: "Priya", me: false },
    { kind: "user" as const, id: "dana", name: "Dana", me: false, guest: true },
    ...(seedPass === "overflow"
      ? [
          "Aisha Alexandra Fernández de la Cruz-Sutherland",
          "Bea",
          "Cora",
          "Eli",
          "Farah",
          "Jo",
          "Kai",
          "Zoe",
        ].map((name) => ({ kind: "user" as const, id: name, name, me: false }))
      : []),
  ];
  /** Per #1496: edit is the author's; delete is the author's or a moderator's (owner, manager or editor). */
  const comment = (
    body: string,
    by: CommentAuthor,
    moderator = false,
  ): Comment => ({
    id: newId(),
    body,
    author: by,
    createdAt: iso(),
    editedAt: null,
    typed: by.kind === "user",
    can: { edit: by.me, delete: by.me || moderator },
  });
  const moderates = (id: string) => {
    const a = artifacts.find((x) => x.id === id);
    return !guestShare && (a?.owner.id === me.user.id || a?.can?.edit === true);
  };
  const seed = (id: string): CommentThread[] => {
    const m = moderates(id);
    const a = comment("Can we tighten this headline?", other, m);
    const b = comment("Agreed, shorter is better.", mine());
    const c = comment("Looks good overall.", other, m);
    // #2344: the steps an agent puts in the body, shown above the question.
    const d = comment(
      seedAsk
        ? "Steps to compare:\n1. Open the Landing page\n2. Resize to 390 px wide\n3. Check the hero in both layouts"
        : "Which layout do we ship?",
      other,
      m,
    );
    d.ask = {
      question: "Which layout do we ship?",
      options: [
        {
          id: "wide",
          label: "Wide hero",
          detail: "Full-bleed image",
          ...(seedOptionPicture
            ? { picture: { pictureId: "Pc5mXc7KpR4tWbZ2" } }
            : {}),
        },
        { id: "compact", label: "Compact hero" },
      ],
      recommended: { optionId: "compact", why: "Loads faster on mobile." },
      to: [mine()],
      closed: false,
    };
    const e = comment("Ship the banner?", mine());
    e.ask = {
      question: "Ship the banner?",
      options: [
        { id: "yes", label: "Yes" },
        { id: "no", label: "No" },
      ],
      to: [other],
      closed: false,
    };
    const f = comment("Merge the release PR?", mine());
    f.ask = {
      question: "Merge the release PR?",
      options: [
        { id: "merge", label: "Merge it" },
        { id: "hold", label: "Hold" },
      ],
      to: [mine()],
      confirm: "passkey",
      // As the server sends every ask (#2381): the card shows none of it on a risky ask.
      decider: mine(),
      role: "decide",
      picks: [],
      closed: false,
    };
    const answered = (q: string, verified: boolean) => {
      const x = comment(q, mine());
      x.ask = {
        question: q,
        options: [
          { id: "go", label: "Go" },
          { id: "stop", label: "Stop" },
        ],
        to: [mine()],
        ...(verified
          ? {
              confirm: "passkey" as const,
              decider: mine(),
              role: "decide" as const,
              picks: [],
            }
          : {}),
        answer: {
          optionId: "go",
          by: mine(),
          at: iso(),
          typed: true,
          yes: true,
          ...(verified ? { verified: "passkey" as const } : {}),
        },
        closed: false,
      };
      return x;
    };
    // #2381: no `confirm` mark, but the decider's own switches ask for a passkey at pick time.
    const late = comment("Ship the changelog?", mine());
    late.ask = {
      question: "Ship the changelog?",
      options: [
        { id: "ship", label: "Ship it" },
        { id: "wait", label: "Wait" },
      ],
      to: [mine()],
      closed: false,
    };
    pickTimePasskey.add(late.id);
    const g = answered("Deploy to production?", true);
    const h = answered("Delete the old build?", false);
    const asked: CommentThread[] = seedAsk
      ? [
          ...(passkeyMode
            ? [
                {
                  id: newId(),
                  anchor: { kind: "note" as const },
                  version: 1,
                  status: "open" as const,
                  resolvedBy: null,
                  resolvedAt: null,
                  createdAt: f.createdAt,
                  comments: [f],
                },
                ...[g, h, late].map((x) => ({
                  id: newId(),
                  anchor: { kind: "note" as const },
                  version: 1,
                  status: "open" as const,
                  resolvedBy: null,
                  resolvedAt: null,
                  createdAt: x.createdAt,
                  comments: [x],
                })),
              ]
            : []),
          {
            id: newId(),
            anchor: { kind: "note" },
            version: 1,
            status: "open",
            resolvedBy: null,
            resolvedAt: null,
            createdAt: d.createdAt,
            comments: [d],
          },
          {
            id: newId(),
            anchor: { kind: "note" },
            version: 1,
            status: "open",
            resolvedBy: null,
            resolvedAt: null,
            createdAt: e.createdAt,
            comments: [e],
          },
        ]
      : [];
    // #2381: one ask per decider state, as the viewer ("You") sees it.
    const deciderAsks: CommentThread[] = [];
    if (seedPass) {
      const c = comment("Monthly or yearly shown first on the pricing table?", {
        kind: "agent",
        name: "Priya's Claude",
        me: false,
      });
      c.ask = {
        question: c.body,
        options: [
          { id: "yearly", label: "Yearly first" },
          { id: "monthly", label: "Monthly first" },
        ],
        recommended: { optionId: "yearly", why: "" },
        to: [mine(), ...passPeople.slice(0, 3)],
        decider: mine(),
        role: "decide",
        closed: false,
        canPass: true,
      };
      deciderAsks.push({
        id: newId(),
        anchor: { kind: "note" },
        version: 1,
        status: "open",
        resolvedBy: null,
        resolvedAt: null,
        createdAt: c.createdAt,
        comments: [c],
      });
    }
    if (seedDeciders) {
      const person = (id: string, name: string): CommentAuthor => ({
        kind: "user",
        id,
        name,
        me: false,
      });
      const maya = person("maya", "Maya Chen");
      const priya = person("priya", "Priya Nair");
      const lee = person("lee", "Lee Park");
      const dana = person("dana", "Dana Ortiz");
      const agentOf = (who: string): CommentAuthor => ({
        kind: "agent",
        name: `${who}'s Claude`,
        for: who,
        linked: true,
        product: "Claude Code",
        animal: { id: "fox", color: 2 },
        me: false,
      });
      const at = (m: number) => new Date(Date.now() - m * 60_000).toISOString();
      const OPTS2 = [
        {
          id: "a",
          label: "three columns",
          detail: "Solo, Team and Business side by side.",
        },
        {
          id: "b",
          label: "two columns",
          detail: "Solo and Team; Business as a line under them.",
        },
      ];
      const add = (
        q: string,
        author: CommentAuthor,
        ask: Partial<NonNullable<Comment["ask"]>>,
      ) => {
        const c = comment(q, author);
        c.ask = {
          question: q,
          options: OPTS2,
          recommended: { optionId: "b", why: "It reads faster on a phone." },
          to: [maya, mine()],
          decider: maya,
          closed: false,
          picks: [],
          ...ask,
        };
        deciderAsks.push({
          id: newId(),
          anchor: { kind: "note" },
          version: 1,
          status: "open",
          resolvedBy: null,
          resolvedAt: null,
          createdAt: c.createdAt,
          comments: [c],
        });
      };
      add("Is the waitlist ready to open?", mine(), {
        shape: "signoff",
        canSignOff: true,
        canReask: true,
        signoffState: "split",
        recommended: undefined,
        decider: undefined,
        to: [maya, other, mine()],
        options: [
          { id: "ready", label: "Ready" },
          { id: "not_yet", label: "Not yet" },
        ],
        picks: [
          { by: maya, optionId: "ready", at: at(12), typed: true },
          { by: other, optionId: "ready", at: at(8), typed: true },
          {
            by: mine(),
            optionId: "not_yet",
            reason: "Check the approval email in Apple Mail.",
            at: at(3),
            typed: true,
          },
        ],
      });
      if (seedSignoffWaiting)
        add("Is the waitlist ready to open?", agentOf("Maya"), {
          shape: "signoff",
          canSignOff: true,
          signoffState: "waiting",
          recommended: undefined,
          decider: undefined,
          to: [maya, other, mine()],
          options: [
            { id: "ready", label: "Ready" },
            { id: "not_yet", label: "Not yet" },
          ],
          picks: [
            { by: maya, optionId: "ready", at: at(12), typed: true },
            { by: other, optionId: "ready", at: at(8), typed: true },
          ],
        });
      if (seedSignoffViewers) {
        const so = {
          shape: "signoff" as const,
          recommended: undefined,
          decider: undefined,
          options: [
            { id: "ready", label: "Ready" },
            { id: "not_yet", label: "Not yet" },
          ],
        };
        const rdy = (by: CommentAuthor, m: number) => ({
          by,
          optionId: "ready",
          at: at(m),
          typed: true,
        });
        const no = (by: CommentAuthor, m: number) => ({
          by,
          optionId: "not_yet",
          reason: "Check the approval email in Apple Mail.",
          at: at(m),
          typed: true,
        });
        const Q = "Is the waitlist ready to open?";
        // Addressed, I signed Ready; Sam has not: waiting.
        add(Q, agentOf("Maya"), {
          ...so,
          canSignOff: true,
          signoffState: "waiting",
          to: [maya, other, mine()],
          picks: [rdy(maya, 12), rdy(mine(), 3)],
        });
        // Addressed, Not yet from me, asked by Maya's agent: split, I am not the asker.
        add(Q, agentOf("Maya"), {
          ...so,
          canSignOff: true,
          signoffState: "split",
          to: [maya, other, mine()],
          picks: [rdy(maya, 12), rdy(other, 8), no(mine(), 3)],
        });
        // Addressed, Ready from me, Sam says Not yet: split, I am not the asker.
        add(Q, agentOf("Maya"), {
          ...so,
          canSignOff: true,
          signoffState: "split",
          to: [maya, other, mine()],
          picks: [rdy(maya, 12), rdy(mine(), 8), { ...no(other, 3) }],
        });
        // Unaddressed reader: waiting, then split.
        add(Q, agentOf("Maya"), {
          ...so,
          signoffState: "waiting",
          to: [maya, other, priya],
          picks: [rdy(maya, 12), rdy(other, 8)],
        });
        add(Q, agentOf("Maya"), {
          ...so,
          signoffState: "split",
          to: [maya, other, priya],
          picks: [rdy(maya, 12), rdy(other, 8), no(priya, 3)],
        });
        // The asker's own user, not asked: waiting, then split (can close and ask one person).
        add(Q, mine(), {
          ...so,
          signoffState: "waiting",
          to: [maya, other, priya],
          picks: [rdy(maya, 12), rdy(other, 8)],
        });
        add(Q, mine(), {
          ...so,
          signoffState: "split",
          canReask: true,
          to: [maya, other, priya],
          picks: [rdy(maya, 12), rdy(other, 8), no(priya, 3)],
        });
        // The asker's own user, not asked: Not yet from one signer, one has not answered (#3798 review).
        add(Q, mine(), {
          ...so,
          signoffState: "split",
          canReask: true,
          to: [maya, other, priya],
          picks: [rdy(maya, 12), no(priya, 3)],
        });
      }
      // You weigh in; Maya decides; Priya has weighed in.
      add("Which pricing table goes on the landing page?", agentOf("Maya"), {
        to: [maya, priya, mine()],
        role: "weigh",
        picks: [{ by: priya, optionId: "a", at: at(20), typed: true }],
      });
      // You decide; Sam and Priya weighed in.
      add("Which hero image goes on the launch post?", agentOf("Leo"), {
        to: [mine(), other, priya],
        decider: mine(),
        role: "decide",
        picks: [
          { by: other, optionId: "a", at: at(30), typed: true },
          { by: priya, optionId: "b", at: at(25), typed: true },
        ],
      });
      // Decided by Maya; Priya differed; a guest weighed in.
      add("Which plan card is shown first?", agentOf("Maya"), {
        to: [maya, priya, dana, mine()],
        role: "weigh",
        closed: true,
        answer: {
          optionId: "b",
          by: maya,
          at: at(60),
          typed: true,
          yes: false,
        },
        picks: [
          { by: priya, optionId: "a", at: at(90), typed: true },
          { by: dana, optionId: "b", at: at(80), typed: true, guest: true },
          { by: maya, optionId: "b", at: at(60), typed: true },
        ],
      });
      // You decide, six asked, four weighed in: bars.
      if (!seedBarsAs)
        add("What do we call the weekly email?", agentOf("Maya"), {
          options: [
            { id: "a", label: "The Changelog" },
            { id: "b", label: "Shipped" },
            { id: "c", label: "What's new" },
          ],
          recommended: undefined,
          to: [mine(), maya, other, priya, lee, dana],
          decider: mine(),
          role: "decide",
          canPass: true,
          picks: [
            { by: maya, optionId: "a", at: at(50), typed: true },
            { by: other, optionId: "a", at: at(45), typed: true },
            { by: priya, optionId: "a", at: at(40), typed: true },
            { by: lee, optionId: "b", at: at(35), typed: true },
          ],
        });
      if (seedBarsAs) {
        // #3800: the same 4+ card as each viewer. Maya decides unless the viewer does.
        const [who, state] = seedBarsAs.split("-");
        const decided = state === "decided";
        const youDecide = who === "decider";
        const decider = youDecide ? mine() : maya;
        const picks = [
          { by: other, optionId: "a", at: at(45), typed: true },
          { by: priya, optionId: "a", at: at(40), typed: true },
          { by: lee, optionId: "a", at: at(35), typed: true },
          { by: dana, optionId: "b", at: at(30), typed: true, guest: true },
        ];
        const decision = {
          optionId: "b",
          by: decider,
          at: at(10),
          typed: true,
          yes: false,
        };
        const to = [maya, other, priya, lee, dana];
        const author =
          who === "asker"
            ? { ...agentOf("Ada"), for: mine().name }
            : agentOf("Maya");
        add("What do we call the weekly email?", author, {
          options: [
            { id: "a", label: "The Changelog" },
            { id: "b", label: "Shipped" },
            { id: "c", label: "What's new" },
          ],
          recommended: undefined,
          decider,
          to:
            who === "reader" || who === "asker"
              ? to
              : [mine(), ...to.filter((p) => p !== decider)],
          ...(who === "reader" || who === "asker"
            ? {}
            : { role: youDecide ? ("decide" as const) : ("weigh" as const) }),
          ...(youDecide && !decided ? { canPass: true } : {}),
          ...(who === "asker" ? { canTakeBack: !decided } : {}),
          closed: decided,
          ...(decided ? { answer: decision } : {}),
          picks: decided
            ? [
                ...picks,
                { by: decider, optionId: "b", at: at(10), typed: true },
              ]
            : picks,
        });
      }
      // Your agent asked Sam to decide: take it back.
      const yearlyOpts = [
        {
          id: "yearly",
          label: "Yearly first",
          detail: "The lower monthly figure leads.",
        },
        {
          id: "monthly",
          label: "Monthly first",
          detail: "The simpler number leads.",
        },
      ];
      // #3801: your own agent chose Sam: the asker is your Claude, so take it back.
      const myClaude: CommentAuthor = {
        ...agentOf(mine().name),
        me: true,
      };
      add("Monthly or yearly shown first?", myClaude, {
        options: yearlyOpts,
        recommended: { optionId: "yearly", why: "" },
        to: [other, mine()],
        decider: other,
        chosenBy: myClaude,
        chosenReason: "Sam owns pricing.",
        role: "weigh",
        canTakeBack: true,
        picks: [],
      });
      if (seedMatrix) {
        const sam = other;
        // DECIDED, you decide (closed).
        add("Which footer goes on the docs?", agentOf("Maya"), {
          to: [mine(), maya, priya],
          decider: mine(),
          role: "decide",
          closed: true,
          answer: {
            optionId: "b",
            by: mine(),
            at: at(60),
            typed: true,
            yes: false,
          },
          picks: [
            { by: priya, optionId: "a", at: at(90), typed: true },
            { by: mine(), optionId: "b", at: at(60), typed: true },
          ],
        });
        // DECIDED by Maya, you are not asked (role absent).
        add("Which badge goes on the docs?", agentOf("Maya"), {
          to: [maya, priya],
          role: undefined,
          closed: true,
          answer: {
            optionId: "b",
            by: maya,
            at: at(60),
            typed: true,
            yes: false,
          },
          picks: [
            { by: priya, optionId: "a", at: at(90), typed: true },
            { by: maya, optionId: "b", at: at(60), typed: true },
          ],
        });
        // OPEN, you are not asked.
        add("Which logo goes on the docs?", agentOf("Maya"), {
          to: [maya, priya],
          role: undefined,
          picks: [{ by: priya, optionId: "a", at: at(20), typed: true }],
        });
        // DECIDED by Sam; your own agent asked, Sam decides (asker, not decider).
        add("Monthly or yearly on the invoice?", mine(), {
          to: [sam, mine()],
          decider: sam,
          chosenBy: mine(),
          role: "weigh",
          closed: true,
          answer: {
            optionId: "a",
            by: sam,
            at: at(60),
            typed: true,
            yes: false,
          },
          picks: [{ by: sam, optionId: "a", at: at(60), typed: true }],
        });
        // OPEN, your agent asked you (asker and decider).
        add("Which sidebar order?", mine(), {
          to: [mine(), priya],
          decider: mine(),
          role: "decide",
          picks: [{ by: priya, optionId: "a", at: at(20), typed: true }],
        });
        // DECIDED, your agent asked you and you decided (asker and decider).
        add("Which sidebar icon set?", mine(), {
          to: [mine(), priya],
          decider: mine(),
          role: "decide",
          closed: true,
          answer: {
            optionId: "b",
            by: mine(),
            at: at(60),
            typed: true,
            yes: false,
          },
          picks: [
            { by: priya, optionId: "a", at: at(90), typed: true },
            { by: mine(), optionId: "b", at: at(60), typed: true },
          ],
        });
        // DECIDED in Maya's own words; you weigh.
        add("Which tagline goes on the page?", agentOf("Maya"), {
          to: [maya, priya, mine()],
          role: "weigh",
          closed: true,
          answer: {
            optionId: undefined,
            by: maya,
            at: at(60),
            typed: true,
            yes: false,
            ownWords: {
              text: "Ship it in two columns, with Business as a line.",
            },
          } as never,
          picks: [{ by: priya, optionId: "a", at: at(90), typed: true }],
        });
      }
      // #3801: your own Codex agent (not Claude) chose Sam.
      const myCodex: CommentAuthor = {
        ...agentOf(mine().name),
        name: "Atlas",
        product: "Codex",
        me: true,
      };
      add("Monthly or yearly on the team page?", myCodex, {
        options: yearlyOpts,
        recommended: undefined,
        to: [other, mine()],
        decider: other,
        chosenBy: myCodex,
        role: "weigh",
        canTakeBack: true,
        picks: [],
      });
      // #3801: the server's owner-facing shape for an unlinked Codex: no product, no appKind.
      const myUnlinkedCodex: CommentAuthor = {
        ...agentOf(mine().name),
        name: "Codex",
        product: undefined,
        appKind: undefined,
        linked: false,
        me: true,
      };
      add("Monthly or yearly on the settings page?", myUnlinkedCodex, {
        options: yearlyOpts,
        recommended: undefined,
        to: [other, mine()],
        decider: other,
        chosenBy: myUnlinkedCodex,
        role: "weigh",
        canTakeBack: true,
        picks: [],
      });
      // #3801: an agent the server could not name (neutral "Agent").
      const myUnknownAgent: CommentAuthor = {
        ...agentOf(mine().name),
        name: "Agent",
        product: undefined,
        appKind: undefined,
        linked: false,
        me: true,
      };
      add("Monthly or yearly on the status page?", myUnknownAgent, {
        options: yearlyOpts,
        recommended: undefined,
        to: [other, mine()],
        decider: other,
        chosenBy: myUnknownAgent,
        role: "weigh",
        canTakeBack: true,
        picks: [],
      });
      // #3801: someone else's agent chose Sam, and you weigh in.
      add("Monthly or yearly on the annual plan page?", agentOf("Maya"), {
        options: yearlyOpts,
        recommended: undefined,
        to: [other, mine()],
        decider: other,
        chosenBy: agentOf("Maya"),
        chosenReason: "Maya said Sam owns pricing.",
        role: "weigh",
        picks: [],
      });
      // #3801: someone else's agent chose you to decide.
      add("Monthly or yearly on the pricing table?", agentOf("Maya"), {
        options: yearlyOpts,
        recommended: undefined,
        to: [mine(), other, priya],
        decider: mine(),
        chosenBy: agentOf("Maya"),
        chosenReason: "Maya said you own pricing.",
        role: "decide",
        picks: [],
      });
      // #3801 viewer matrix: each viewer of a chosen decider, open and decided.
      const decidedBy = (by: CommentAuthor, at0: number) => ({
        closed: true,
        canTakeBack: false,
        answer: {
          optionId: "yearly",
          by,
          at: at(at0),
          typed: true,
          yes: false,
        },
        picks: [{ by, optionId: "yearly", at: at(at0), typed: true }],
      });
      // The asker's own user (a chosen decider), decided.
      add("Yearly or monthly on the checkout page?", myClaude, {
        options: yearlyOpts,
        recommended: undefined,
        to: [other, mine()],
        decider: other,
        chosenBy: myClaude,
        role: "weigh",
        ...decidedBy(other, 15),
      });
      // The decider, decided.
      add("Monthly or yearly on the invoice?", agentOf("Maya"), {
        options: yearlyOpts,
        recommended: undefined,
        to: [mine(), other, priya],
        decider: mine(),
        chosenBy: agentOf("Maya"),
        role: "decide",
        ...decidedBy(mine(), 15),
      });
      // An invited weigher, decided.
      add("Monthly or yearly in the footer?", agentOf("Maya"), {
        options: yearlyOpts,
        recommended: undefined,
        to: [other, mine()],
        decider: other,
        chosenBy: agentOf("Maya"),
        role: "weigh",
        ...decidedBy(other, 15),
      });
      // An unaddressed reader (not asked, role absent), open and decided.
      add("Monthly or yearly on the enterprise page?", agentOf("Maya"), {
        options: yearlyOpts,
        recommended: undefined,
        to: [other, priya],
        decider: other,
        chosenBy: agentOf("Maya"),
        picks: [],
      });
      add("Monthly or yearly on the blog?", agentOf("Maya"), {
        options: yearlyOpts,
        recommended: undefined,
        to: [other, priya],
        decider: other,
        chosenBy: agentOf("Maya"),
        ...decidedBy(other, 15),
      });
      // The default decider (the asker's own user): no chosenBy, no take back.
      add("Which sidebar goes in the app?", myClaude, {
        options: yearlyOpts,
        recommended: undefined,
        to: [mine(), other, priya],
        decider: mine(),
        role: "decide",
        picks: [],
      });
      add("Which sidebar goes in the mobile app?", myClaude, {
        options: yearlyOpts,
        recommended: undefined,
        to: [mine(), other, priya],
        decider: mine(),
        role: "decide",
        ...decidedBy(mine(), 15),
      });
      add("Which sidebar goes in the docs?", agentOf("Maya"), {
        options: yearlyOpts,
        recommended: undefined,
        to: [maya, priya],
        decider: maya,
        picks: [],
      });
      // #3794 viewer matrix. A reader: can read the page, was not asked, no role.
      const sam = other;
      add("Which footer goes on the docs?", agentOf("Maya"), {
        to: [maya, priya],
        picks: [{ by: priya, optionId: "a", at: at(20), typed: true }],
      });
      add("Which sidebar goes on the docs?", agentOf("Maya"), {
        to: [maya, priya, sam],
        closed: true,
        answer: {
          optionId: "b",
          by: maya,
          at: at(60),
          typed: true,
          yes: false,
        },
        picks: [
          { by: sam, optionId: "b", at: at(90), typed: true },
          { by: maya, optionId: "b", at: at(60), typed: true },
        ],
      });
      // You decided: the tick reads "You decided" inside the chosen option.
      add("Which empty state do we draw?", agentOf("Leo"), {
        to: [mine(), priya],
        decider: mine(),
        role: "decide",
        closed: true,
        answer: {
          optionId: "a",
          by: mine(),
          at: at(15),
          typed: true,
          yes: true,
        },
        picks: [
          { by: priya, optionId: "a", at: at(40), typed: true },
          { by: mine(), optionId: "a", at: at(15), typed: true },
        ],
      });
      // Your own agent asked, Sam decided: you are the asker, not the decider.
      add("Which badge colour do we ship?", mine(), {
        to: [sam, priya, mine()],
        decider: sam,
        closed: true,
        answer: {
          optionId: "b",
          by: sam,
          at: at(10),
          typed: true,
          yes: false,
        },
        picks: [
          { by: priya, optionId: "b", at: at(30), typed: true },
          { by: sam, optionId: "b", at: at(10), typed: true },
        ],
      });
      // #3794 viewer matrix: your own agent asked Sam, still open; Priya weighed in.
      add("Which badge shape do we ship?", mine(), {
        to: [sam, priya, mine()],
        decider: sam,
        role: "weigh",
        canTakeBack: true,
        picks: [{ by: priya, optionId: "a", at: at(30), typed: true }],
      });
      // #3794: two different people weigh in with their own words on "Something
      // else". The mock draws no such row; each keeps their name with their words.
      add("Which billing note goes on the pricing page?", agentOf("Maya"), {
        to: [maya, priya, sam, mine()],
        decider: maya,
        role: "weigh",
        picks: [
          {
            by: priya,
            at: at(30),
            typed: true,
            ownWords: { text: "Keep the monthly price." },
          },
          {
            by: sam,
            at: at(20),
            typed: true,
            ownWords: { text: "Show the annual discount." },
          },
        ],
      });
      // #3794: two people weigh in on the same option, open and decided, for each
      // kind of viewer. The mock draws both faces on one line, then "Priya Nair,
      // Sam Rivera" (or "You" for the viewer).
      const two = (
        word: string,
        who: "weigher" | "decider" | "reader" | "asker",
      ) => {
        const open = word === "goes";
        const q = `Which ${who} layout ${open ? "goes" : "shipped"} on the dashboard?`;
        const decider = who === "decider" ? mine() : maya;
        const decided = open
          ? {}
          : {
              closed: true,
              answer: {
                optionId: "b",
                by: decider,
                at: at(10),
                typed: true,
                yes: false,
              },
            };
        add(q, who === "asker" ? mine() : agentOf("Maya"), {
          to:
            who === "reader"
              ? [maya, priya, sam]
              : who === "decider"
                ? [mine(), priya, sam]
                : [maya, priya, sam, mine()],
          decider,
          role:
            who === "decider"
              ? "decide"
              : who === "weigher"
                ? "weigh"
                : undefined,
          ...decided,
          picks: [
            { by: priya, optionId: "a", at: at(30), typed: true },
            { by: sam, optionId: "a", at: at(20), typed: true },
            ...(open
              ? []
              : [{ by: decider, optionId: "b", at: at(10), typed: true }]),
          ],
        });
      };
      for (const who of ["weigher", "decider", "reader", "asker"] as const) {
        two("goes", who);
        two("shipped", who);
      }
      // Your own agent asked you to decide (asker and decider are one person), open.
      add("Which toast position do we ship?", mine(), {
        to: [mine(), priya, sam],
        decider: mine(),
        role: "decide",
        picks: [
          { by: priya, optionId: "a", at: at(30), typed: true },
          { by: sam, optionId: "b", at: at(20), typed: true },
        ],
      });
      // The same, decided by you.
      add("Which tooltip delay do we ship?", mine(), {
        to: [mine(), priya, sam],
        decider: mine(),
        role: "decide",
        closed: true,
        answer: {
          optionId: "b",
          by: mine(),
          at: at(10),
          typed: true,
          yes: true,
        },
        picks: [
          { by: priya, optionId: "a", at: at(30), typed: true },
          { by: sam, optionId: "b", at: at(20), typed: true },
          { by: mine(), optionId: "b", at: at(10), typed: true },
        ],
      });
    }
    // #3804: the two cards of the "Pictures in Comments" mock, tab "2 Ask options".
    const picturedAsks: CommentThread[] = [];
    if (seedPicturedAsks) {
      const designer: CommentAuthor = {
        kind: "agent",
        name: "OA Design",
        for: "Leo",
        linked: true,
        product: "Claude Code",
        animal: { id: "fox", color: 2 },
        me: false,
      };
      const HERO = "Which hero goes on the landing page?";
      const heroOptions = [
        {
          id: "split",
          label: "Split",
          detail: "Headline on the left, the artifact on the right.",
          picture: { pictureId: "HeroPicA11111111" },
        },
        {
          id: "centred",
          label: "Centred",
          detail: "Headline on top, the artifact below it.",
          picture: { pictureId: "HeroPicB11111111" },
        },
        {
          id: "first",
          label: "Picture first",
          detail: "The artifact fills the top; words under it.",
          picture: { pictureId: "HeroPicC11111111" },
        },
        { id: "none", label: "None of these, changes first" },
      ];
      for (const answeredByMe of [false, true]) {
        const c = comment(HERO, designer);
        c.createdAt = new Date(Date.now() - 10 * 60_000).toISOString();
        c.ask = {
          question: HERO,
          options: heroOptions,
          ...(answeredByMe
            ? {}
            : {
                recommended: {
                  optionId: "split",
                  why: "It leads with the words.",
                },
              }),
          to: [mine()],
          ...(answeredByMe
            ? {
                answer: {
                  optionId: "split",
                  by: mine(),
                  at: iso(),
                  typed: true,
                  yes: true,
                },
              }
            : {}),
          closed: false,
        };
        picturedAsks.push({
          id: newId(),
          anchor: { kind: "note" },
          version: 1,
          status: "open",
          resolvedBy: null,
          resolvedAt: null,
          createdAt: c.createdAt,
          comments: [c],
        });
      }
    }
    // #3804 audit: the pictured card as each viewer sees it.
    if (seedPicturedViewer) {
      const person = (id: string, name: string): CommentAuthor => ({
        kind: "user",
        id,
        name,
        me: false,
      });
      const maya = person("maya", "Maya Chen");
      const priya = person("priya", "Priya Nair");
      const agent: CommentAuthor = {
        kind: "agent",
        name: "OA Design",
        for: "Leo",
        linked: true,
        product: "Claude Code",
        animal: { id: "fox", color: 2 },
        me: false,
      };
      const myAgent: CommentAuthor = {
        ...agent,
        name: "Ada's Claude",
        for: "Ada",
        me: true,
      };
      const HERO = "Which hero goes on the landing page?";
      const opts = [
        {
          id: "split",
          label: "Split",
          detail: "Headline on the left, the artifact on the right.",
          picture: { pictureId: "HeroPicA11111111" },
        },
        {
          id: "centred",
          label: "Centred",
          detail: "Headline on top, the artifact below it.",
          picture: { pictureId: "HeroPicB11111111" },
        },
        {
          id: "first",
          label: "Picture first",
          detail: "The artifact fills the top; words under it.",
          picture: { pictureId: "HeroPicC11111111" },
        },
        { id: "none", label: "None of these, changes first" },
      ];
      const [viewer, state] = seedPicturedViewer.split("-");
      const done = state === "decided" || state === "answered";
      const mineAt = new Date(Date.now() - 5 * 60_000).toISOString();
      const base = {
        question: HERO,
        options: opts,
        closed: state === "decided",
      } as const;
      let ask: NonNullable<Comment["ask"]>;
      let by = agent;
      if (viewer === "decider")
        ask = {
          ...base,
          to: [mine(), maya],
          decider: mine(),
          role: "decide",
          // #3794: "weighed" is a decider-open card with Maya's weigh-in already on Split.
          picks:
            state === "weighed"
              ? [{ by: maya, optionId: "split", at: mineAt, typed: true }]
              : [],
          recommended: { optionId: "split", why: "It leads with the words." },
          ...(done
            ? {
                answer: {
                  optionId: "split",
                  by: mine(),
                  at: mineAt,
                  typed: true,
                  yes: true,
                },
              }
            : {}),
        };
      else if (viewer === "weigher" || viewer === "weigherpicked")
        ask = {
          ...base,
          to: [maya, priya, mine()],
          decider: maya,
          role: "weigh",
          recommended: { optionId: "split", why: "It leads with the words." },
          picks:
            viewer === "weigherpicked" || done
              ? [{ by: mine(), optionId: "centred", at: mineAt, typed: true }]
              : [],
          ...(done
            ? {
                answer: {
                  optionId: "split",
                  by: maya,
                  at: mineAt,
                  typed: true,
                  yes: false,
                },
              }
            : {}),
        };
      else if (viewer === "asker") {
        by = myAgent;
        ask = {
          ...base,
          to: [maya, priya],
          decider: maya,
          picks: [],
          recommended: { optionId: "split", why: "It leads with the words." },
          ...(done
            ? {
                answer: {
                  optionId: "split",
                  by: maya,
                  at: mineAt,
                  typed: true,
                  yes: false,
                },
              }
            : {}),
        };
      } else
        ask = {
          ...base,
          to: [maya, priya],
          decider: maya,
          picks: [],
          recommended: { optionId: "split", why: "It leads with the words." },
          ...(done
            ? {
                answer: {
                  optionId: "split",
                  by: maya,
                  at: mineAt,
                  typed: true,
                  yes: false,
                },
              }
            : {}),
        };
      const c = comment(HERO, by);
      c.createdAt = new Date(Date.now() - 10 * 60_000).toISOString();
      c.ask = ask;
      picturedAsks.push({
        id: newId(),
        anchor: { kind: "note" },
        version: 1,
        status: "open",
        resolvedBy: null,
        resolvedAt: null,
        createdAt: c.createdAt,
        comments: [c],
      });
    }
    // #2511: one card per withdrawn state, as the viewer sees it.
    const withdrawnAsks: CommentThread[] = [];
    if (seedWithdrawn) {
      const agent: CommentAuthor = {
        kind: "agent",
        name: "Maya's Claude",
        for: "Maya Chen",
        linked: true,
        product: "Claude Code",
        animal: { id: "fox", color: 2 },
        me: false,
      };
      const ago = (m: number) =>
        new Date(Date.now() - m * 60_000).toISOString();
      const OPTS3 = [
        { id: "a", label: "three columns" },
        { id: "b", label: "two columns" },
      ];
      const add = (
        q: string,
        minutes: number,
        ask: Partial<NonNullable<Comment["ask"]>> = {},
      ) => {
        const c = comment(q, agent);
        c.createdAt = ago(minutes);
        c.ask = {
          question: q,
          options: OPTS3,
          to: [mine()],
          closed: false,
          picks: [],
          ...ask,
        };
        withdrawnAsks.push({
          id: newId(),
          anchor: { kind: "note" },
          version: 1,
          status: "open",
          resolvedBy: null,
          resolvedAt: null,
          createdAt: c.createdAt,
          comments: [c],
        });
        return c;
      };
      // Sorted by time, so the live card (28 minutes ago) sits right after the draft it replaced (30).
      const fresh = add("Which pricing table goes on the page?", 28);
      add("Which pricing table? (first draft)", 40, {
        withdrawn: { at: ago(35) },
      });
      add("Which pricing table? (second draft)", 30, {
        withdrawn: { at: ago(12) },
        replacedBy: fresh.id,
      });
      add("Which hero image goes on the launch post?", 20, {
        withdrawn: {
          at: ago(15),
          replacedBy: {
            artifactId: "Ab3dEfGhJk4mNpQr",
            threadId: "Th4dEfGhJk4mNpQr",
            commentId: "Cm4dEfGhJk4mNpQr",
            title: "Launch post",
          },
        },
      });
      // Replaced on a page this viewer can't open: no title.
      add("Which footer goes on the docs?", 25, {
        withdrawn: {
          at: ago(18),
          replacedBy: {
            artifactId: "Zz9dEfGhJk4mNpQr",
            threadId: "Th9dEfGhJk4mNpQr",
            commentId: "Cm9dEfGhJk4mNpQr",
          },
        },
      });
    }
    // #2381 S2: decided asks for the Decisions tab.
    const decided: CommentThread[] = [];
    if (seedDecisions) {
      const person = (id: string, name: string): CommentAuthor => ({
        kind: "user",
        id,
        name,
        me: false,
      });
      const maya = person("maya", "Maya Chen");
      const priya = person("priya", "Priya Nair");
      const sam = person("sam", "Sam Rivera");
      const agent: CommentAuthor = {
        kind: "agent",
        name: "Maya's Claude",
        for: "Maya Chen",
        linked: true,
        product: "Claude Code",
        animal: { id: "fox", color: 2 },
        me: false,
      };
      const ago = (h: number) =>
        new Date(Date.now() - h * 3_600_000).toISOString();
      const thread = (
        c: Comment,
        status: "open" | "resolved" = "open",
      ): CommentThread => ({
        id: newId(),
        anchor: { kind: "note" },
        version: 1,
        status,
        resolvedBy: status === "resolved" ? maya : null,
        resolvedAt: status === "resolved" ? ago(1) : null,
        createdAt: c.createdAt,
        comments: [c],
      });
      const decide = (
        q: string,
        options: { id: string; label: string }[],
        pick: string,
        hoursAgo: number,
        extra: Partial<NonNullable<Comment["ask"]>> = {},
        by: CommentAuthor = maya,
        weigh: { by: CommentAuthor; optionId: string }[] = [],
      ) => {
        const c = comment(q, agent);
        c.ask = {
          question: q,
          options,
          to: [maya, priya, sam],
          decider: by,
          closed: false,
          answer: {
            optionId: pick,
            by,
            at: ago(hoursAgo),
            typed: true,
            yes: false,
          },
          picks: [
            ...weigh.map((w) => ({
              by: w.by,
              optionId: w.optionId,
              at: ago(hoursAgo + 1),
              typed: true,
            })),
            { by, optionId: pick, at: ago(hoursAgo), typed: true },
          ],
          ...extra,
        };
        return c;
      };
      const PRICE = [
        { id: "a", label: "three columns" },
        { id: "b", label: "two columns" },
      ];
      const price = decide(
        "Which pricing table goes on the landing page?",
        PRICE,
        "b",
        2,
        {},
        maya,
        [
          { by: sam, optionId: "b" },
          { by: priya, optionId: "a" },
        ],
      );
      const email = decide(
        "What do we call the weekly email?",
        [
          { id: "a", label: "The Changelog" },
          { id: "b", label: "Shipped" },
        ],
        "a",
        30,
        {},
        maya,
        [{ by: sam, optionId: "a" }],
      );
      const hero = decide(
        "Which hero image goes on the launch post?",
        [
          { id: "a", label: "The dashboard" },
          { id: "b", label: "The comment thread" },
        ],
        "b",
        50,
      );
      const oldPlan = decide(
        "Monthly or yearly shown first on the pricing table?",
        [
          { id: "m", label: "Monthly first" },
          { id: "y", label: "Yearly first" },
        ],
        "m",
        80,
      );
      const newPlan = decide(
        "Yearly or monthly first, now that the discount is live?",
        [
          { id: "m", label: "Monthly first" },
          { id: "y", label: "Yearly first" },
        ],
        "y",
        4,
        { replaces: oldPlan.id },
      );
      oldPlan.ask = {
        ...(oldPlan.ask as NonNullable<Comment["ask"]>),
        replacedBy: newPlan.id,
      };
      const verified = decide(
        "Deploy v0.171 to production?",
        [
          { id: "go", label: "Deploy it" },
          { id: "hold", label: "Hold" },
        ],
        "go",
        6,
        { confirm: "passkey" },
        mine(),
      );
      (verified.ask as NonNullable<Comment["ask"]>).answer = {
        ...(verified.ask?.answer as NonNullable<
          NonNullable<Comment["ask"]>["answer"]
        >),
        verified: "passkey",
        yes: true,
      };
      const changed = decide(
        "Welcome artifact or checklist for new members?",
        [
          { id: "w", label: "Welcome artifact" },
          { id: "c", label: "Checklist" },
        ],
        "w",
        3,
        {},
        maya,
        [{ by: priya, optionId: "c" }],
      );
      (changed.ask as NonNullable<Comment["ask"]>).answer = {
        ...(changed.ask?.answer as NonNullable<
          NonNullable<Comment["ask"]>["answer"]
        >),
        was: { optionId: "c", at: ago(40) },
      };
      const own = decide(
        "Which team case should we design first?",
        [
          { id: "a", label: "A teammate's answer counts" },
          { id: "b", label: "Sign-off" },
        ],
        "a",
        3,
      );
      if (own.ask?.answer) {
        delete own.ask.answer.optionId;
        own.ask.answer.ownWords = { text: "Ideas 1 + 3 + 5" };
        own.ask.answer.startedFromOptionId = "a";
      }
      const waiting = comment("Monthly or yearly shown first?", agent);
      waiting.ask = {
        question: waiting.body,
        options: [
          { id: "m", label: "Monthly" },
          { id: "y", label: "Yearly" },
        ],
        to: [mine(), maya],
        decider: mine(),
        role: "decide",
        closed: false,
        handoffs: [{ from: maya, to: mine(), at: ago(1) }],
      };
      const split = comment("Is the waitlist ready to open?", maya);
      split.ask = {
        question: split.body,
        shape: "signoff",
        signoffState: "split",
        options: [
          { id: "ready", label: "Ready" },
          { id: "not_yet", label: "Not yet" },
        ],
        to: [maya, sam, priya],
        closed: false,
        picks: [
          { by: maya, optionId: "ready", at: ago(2), typed: true },
          { by: sam, optionId: "ready", at: ago(2), typed: true },
          {
            by: priya,
            optionId: "not_yet",
            reason: "Review the email",
            at: ago(2),
            typed: true,
          },
        ],
      };
      decided.push(
        thread(waiting),
        thread(split),
        thread(price),
        thread(own),
        thread(email, "resolved"),
        thread(hero),
        thread(oldPlan),
        thread(newPlan),
        thread(verified),
        thread(changed),
      );
    }
    const faces: CommentThread[] = [];
    if (seedAgents) {
      const agent = (linked: boolean): CommentAuthor => ({
        kind: "agent",
        // An unlinked agent is named by its product (server rule).
        name: linked ? "OA Product" : "Claude Code",
        for: "Leo Urbina",
        linked,
        ...(linked
          ? { product: "Claude Code", animal: { id: "fox", color: 2 } }
          : {}),
        me: false,
      });
      const fox = {
        linked: true,
        product: "Claude Code",
        animal: { id: "fox", color: 2 },
      };
      const ask = comment("Which layout should the Agents page use?", other, m);
      ask.ask = {
        question: "Which layout should the Agents page use?",
        options: [
          { id: "list", label: "List only" },
          { id: "detail", label: "List and detail" },
        ],
        to: [
          { ...agent(true), id: "agent:product", name: "OA Product" },
          { ...agent(false), id: "agent:claude", name: "Claude Code" },
        ],
        closed: false,
      };
      const mention = comment(
        "Looping in @OA Product and @Claude Code on this, and @OA Bus is off it.",
        other,
        m,
      );
      mention.mentions = [
        {
          key: "agent:product",
          name: "OA Product",
          ...fox,
          for: "Leo Urbina",
          delivery: "delivered",
        },
        {
          key: "agent:claude",
          name: "Claude Code",
          linked: false,
          for: "Leo Urbina",
          delivery: "queued",
        },
        {
          key: "agent:bus",
          name: "OA Bus",
          linked: true,
          product: "Codex",
          animal: { id: "owl", color: 4 },
          for: "Sam Rivera",
          delivery: "withdrawn",
        },
      ];
      // A comment can notify both: the mentions above, then thread agents told by it
      // (one is also mentioned, and counts once in the header).
      mention.notified = (
        [
          ["agent:product", "OA Product", 2],
          ["agent:design", "OA Design", 1],
          ["agent:release", "OA Release", 0],
        ] as const
      ).map(([key, name, color]) => ({
        key,
        name,
        linked: true,
        product: "Claude Code",
        animal: { id: "fox", color },
        delivery: "delivered" as const,
      }));
      // #2229: a reply that told six agents without mentioning any.
      const six = comment(
        "Everyone: please confirm your part is ready.",
        other,
        m,
      );
      six.notified = (
        [
          ["agent:product", "OA Product", 2, "delivered"],
          ["agent:bus", "OA Bus", 4, "delivered"],
          ["agent:polish", "OA Polish", 5, "queued"],
          ["agent:design", "OA Design", 1, "delivered"],
          ["agent:billing", "OA Billing", 3, "gone"],
          ["agent:release", "OA Release", 0, "delivered"],
        ] as const
      ).map(([key, name, color, delivery]) => ({
        key,
        name,
        linked: true,
        product: "Claude Code",
        animal: { id: "fox", color },
        delivery,
      }));
      const f = [
        comment("Can the pricing section be shorter?", other, m),
        comment("Shortened to three sentences.", agent(true)),
        comment("Also fixed the footer typo.", agent(false)),
        mention,
        six,
        ask,
        // #2172: a long run of linked-agent replies (each has an sr-only "linked, " span).
        ...Array.from({ length: 8 }, (_, i) =>
          comment(`Follow-up ${i + 1}: checked and done.`, agent(true)),
        ),
      ];
      faces.push({
        id: newId(),
        anchor: { kind: "note" },
        version: 1,
        status: "open",
        resolvedBy: null,
        resolvedAt: null,
        createdAt: f[0]?.createdAt ?? iso(),
        comments: f,
        agents: THREAD_AGENTS.map((x) => ({ ...x })),
      });
      // #2035: a thread with one agent, which fits on one line.
      const one = [
        comment("Can you check the footer link?", other, m),
        comment("Fixed, it points at /pricing now.", agent(true)),
      ];
      faces.push({
        id: newId(),
        anchor: { kind: "note" },
        version: 1,
        status: "open",
        resolvedBy: null,
        resolvedAt: null,
        createdAt: one[0]?.createdAt ?? iso(),
        comments: one,
        agents: THREAD_AGENTS.slice(0, 1).map((x) => ({ ...x })),
      });
      // #2174: a thread of one person and one agent, and one of nine participants (five people, four agents: Sam, Maya, Noor, Ben, you).
      const solo = [
        comment("Solo note: is the footer link right?", mine()),
        comment("Yes, it points at /pricing.", agent(true)),
      ];
      faces.push({
        id: newId(),
        anchor: { kind: "note" },
        version: 1,
        status: "open",
        resolvedBy: null,
        resolvedAt: null,
        createdAt: solo[0]?.createdAt ?? iso(),
        comments: solo,
        agents: THREAD_AGENTS.slice(0, 1).map((x) => ({ ...x })),
      });
      const crowd = ["Maya Chen", "Noor Ali", "Ben Ortiz"].map((name, i) =>
        comment(`Nine-person review: my part is ready (${i + 1}).`, {
          kind: "user",
          id: `crowd-${i}`,
          name,
          me: false,
        }),
      );
      const nine = [
        comment("Nine-person review: is everyone ready for launch?", other),
        ...crowd,
        comment("I am ready too.", mine()),
        comment("Checked the release notes.", agent(true)),
      ];
      faces.push({
        id: newId(),
        anchor: { kind: "note" },
        version: 1,
        status: "open",
        resolvedBy: null,
        resolvedAt: null,
        createdAt: nine[0]?.createdAt ?? iso(),
        comments: nine,
        agents: THREAD_AGENTS.map((x) => ({ ...x })),
      });
    }
    if (seedPins) {
      const fox: CommentAuthor = {
        kind: "agent",
        name: "OA Product",
        for: "Leo Urbina",
        linked: true,
        product: "Claude Code",
        animal: { id: "fox", color: 2 },
        me: false,
      };
      const cur = artifacts.find((x) => x.id === id)?.currentVersion ?? 1;
      let n = 0;
      const pin = (
        x: number,
        y: number,
        by: CommentAuthor,
        text: string,
        status: "open" | "resolved" = "open",
      ): CommentThread => {
        const c = comment(text, by);
        return {
          id: newId(),
          anchor: {
            kind: "pin",
            version: cur,
            x,
            y,
            ...(seedPins === "pdf" ? { page: 1 } : {}),
            contentHash: contentHash?.(id, cur) ?? null,
          },
          version: cur,
          status,
          resolvedBy: null,
          resolvedAt: null,
          // In order, so the pins number 1 to 4 as listed.
          createdAt: new Date(Date.now() - (4 - n++) * 60_000).toISOString(),
          comments: [c],
        };
      };
      faces.push(
        pin(0.22, 0.34, other, "Is this Q4 or year to date?"),
        pin(0.7, 0.62, fox, "The December bar includes the pre-orders."),
        pin(
          0.5,
          0.2,
          { kind: "agent", name: "Claude Code", linked: false, me: false },
          "Title is cut off on narrow screens.",
        ),
        pin(0.4, 0.8, mine(), "Axis label looks wrong.", "resolved"),
      );
      // #3048: an ask pin as an agent posts it, unanswered and addressed to the
      // viewer. Its face is the dashed robot's grey; the pin reads amber, not grey.
      const asking = pin(
        0.86,
        0.24,
        { kind: "agent", name: "Claude Code", linked: false, me: false },
        "Steps: check the December bar.",
      );
      const askComment = asking.comments[0];
      if (askComment)
        askComment.ask = {
          question: "Which bar is Q4?",
          options: [
            { id: "q4", label: "Q4" },
            { id: "ytd", label: "Year to date" },
          ],
          to: [mine()],
          closed: false,
        };
      faces.push(asking);
    }
    if (seedMarkdown) {
      const bot: CommentAuthor = {
        kind: "agent",
        name: "OA Product",
        for: "Leo Urbina",
        linked: true,
        product: "Claude Code",
        animal: { id: "fox", color: 2 },
        me: false,
      };
      const rich = comment(
        [
          "## Review notes",
          "I **checked** the *pricing* page with `pnpm test`. See https://example.com/docs or [the guide](https://example.com/guide).",
          "- first point with **bold**",
          "- second point with `code`",
          "1. step one",
          "2. step two",
          "> A quoted line from the brief.",
          '```ts\nconst total = items.reduce((a, b) => a + b, 0); // **not bold**\nconst long = [1, 2, 3].map((n) => n * 2).join(", "); // a long line that scrolls\n```',
          "Raw HTML stays text: <img src=x onerror=alert(1)> and [x](javascript:alert(1)).",
        ].join("\n\n"),
        bot,
      );
      const hostile = comment(
        '<script>alert(1)</script> <img src=x onerror="alert(1)"> ![pic](https://example.com/p.png) &lt;b&gt;',
        bot,
      );
      const ask = comment(
        "Steps:\n\n- Open the **pricing** page\n- Compare with [the spec](https://example.com/spec)\n\nThen pick below. Raw <b>html</b> stays text.",
        bot,
      );
      ask.ask = {
        question:
          "Which `layout` should we **ship**? See https://example.com/spec",
        options: [
          {
            id: "a",
            label: "Wide",
            detail: "Uses *full-bleed* image, see `hero.css`",
          },
          {
            id: "b",
            label: "Compact",
            detail: "Loads faster; [details](https://example.com/b)",
          },
        ],
        to: [mine()],
        closed: false,
      };
      for (const c of [rich, hostile, ask])
        faces.push({
          id: newId(),
          anchor: { kind: "note" },
          version: 1,
          status: "open",
          resolvedBy: null,
          resolvedAt: null,
          createdAt: c.createdAt,
          comments: [c],
        });
    }
    const forYou: CommentThread[] = [];
    if (seedForYou) {
      const manager: CommentAuthor = {
        kind: "agent",
        name: "OA Manager",
        for: me.user.name ?? me.user.email,
        linked: true,
        product: "Claude Code",
        animal: { id: "owl", color: 4 },
        me: false,
      };
      const c = comment(
        "The build matches the reference. The bus section isn't in it yet.",
        manager,
      );
      c.id = FOR_YOU_ASK.comment;
      c.createdAt = new Date(Date.now() - 4 * 60_000).toISOString();
      c.ask = {
        question: "Ship the landing with the waitlist?",
        recommended: { optionId: "ship", why: "The landing page is ready." },
        options: [
          {
            id: "ship",
            label: "Yes, ship it",
            detail: "It goes live today; the bus section follows.",
          },
          { id: "hold", label: "Hold until the bus section is in" },
        ],
        to: [mine()],
        closed: false,
      };
      forYou.push({
        id: FOR_YOU_ASK.thread,
        anchor: { kind: "note" },
        version: 1,
        status: "open",
        resolvedBy: null,
        resolvedAt: null,
        createdAt: c.createdAt,
        comments: [c],
      });
    }
    return [
      ...forYou,
      {
        id: newId(),
        anchor: {
          kind: "text",
          version: 1,
          exact: "Landing page",
          prefix: "",
          suffix: "",
        },
        version: 1,
        status: "open",
        resolvedBy: null,
        resolvedAt: null,
        createdAt: a.createdAt,
        comments: [a, b],
      },
      {
        id: newId(),
        anchor: { kind: "note" },
        version: 1,
        status: "resolved",
        resolvedBy: other,
        resolvedAt: iso(),
        createdAt: c.createdAt,
        comments: [c],
      },
      ...asked,
      ...deciderAsks,
      ...picturedAsks,
      ...withdrawnAsks,
      ...decided,
      ...faces,
    ];
  };
  const list = (id: string) => {
    let l = threads.get(id);
    if (!l) {
      l =
        artifacts.find((x) => x.id === id)?.title === "Landing page"
          ? seed(id)
          : [];
      threads.set(id, l);
    }
    return l;
  };
  const open = (id: string) =>
    list(id).filter((t) => t.status === "open").length;
  const art = (id: unknown) =>
    artifacts.find((x) => x.id === id && x.deletedAt === null);
  const ID = /^[A-Za-z0-9_-]{1,64}$/;
  const badIds = (...ids: unknown[]): Response | null =>
    ids.every((x) => typeof x === "string" && ID.test(x))
      ? null
      : err("bad_request", "Malformed id");
  const MAX_REPLIES = 200;
  const guard = (id: unknown, write = false): Response | null => {
    const a = art(id);
    if (!a) return err("not_found", "Not found");
    if (a.comments === false) return err("comments_off", "Comments are off");
    if (mayRead && !mayRead(a)) return err("not_found", "Not found");
    if (write && guestShare === "viewer") return err("not_found", "Not found");
    if (write && rateLimit !== undefined)
      return HttpResponse.json(
        { error: { code: "rate_limited", message: "Too many comments" } },
        { status: 429, headers: { "Retry-After": String(rateLimit) } },
      );
    return null;
  };
  /** The body fields (ReplyBodySchema); null is invalid_body. The raw JSON rides along for the anchor. */
  const parseBody = async (req: Request) => {
    const raw = (await req.json().catch(() => null)) as {
      anchor?: unknown;
    } | null;
    const r = ReplyBodySchema.safeParse(raw);
    return r.success ? { ...r.data, anchor: raw?.anchor } : null;
  };
  const agentOf = (k: string) => MOCK_AGENTS.find((x) => x.key === k);
  const person = (k: string): CommentAuthor =>
    k === me.user.id
      ? mine()
      : agentOf(k)
        ? { kind: "agent", id: k, name: agentOf(k)?.name ?? k, me: false }
        : { ...other, id: k };
  /**
   * Ask and mentions from a parsed body onto a new comment. mentions
   * are owner and editors only: a Response is the 403.
   */
  const decorate = (
    c: Comment,
    j: {
      mentions?: { key: string }[];
    },
    id: string,
  ): Response | null => {
    if (j.mentions && !moderates(id))
      return err("forbidden", "Only the owner and editors can mention");
    if (j.mentions)
      c.mentions = j.mentions.map((m) => ({
        key: m.key,
        name: agentOf(m.key)?.name ?? m.key,
        delivery: agentOf(m.key)?.online === false ? "queued" : "delivered",
      }));
    return null;
  };
  const closeAsks = (t: CommentThread) => {
    for (const c of t.comments)
      if (c.ask)
        c.ask.closed =
          t.status === "resolved" || c.ask.signoffState === "ready";
  };
  const A = "*/api/v1/artifacts/:id/comments";
  const base = A;
  const thr = `${A}/:tid`;
  const rep = `${A}/:tid/replies`;
  const one = `${A}/:tid/comments/:cid`;
  const answer = `${A}/:tid/comments/:cid/answer`;
  const challenge = `${A}/:tid/comments/:cid/answer/challenge`;
  const handlers = [
    ...(seedDeciders || seedPass
      ? [
          http.post(
            "*/api/v1/artifacts/:id/mention-candidates",
            async ({ request }) => {
              const { q } = (await request.json()) as { q: string };
              if (seedPass) return HttpResponse.json({ items: passPeople });
              return HttpResponse.json({
                items: other.name.toLowerCase().includes(q.toLowerCase())
                  ? [other]
                  : [],
              });
            },
          ),
        ]
      : []),
    http.post(challenge, async ({ params }) => {
      const bad = guard(params.id, true) ?? badIds(params.tid, params.cid);
      if (bad) return bad;
      // #2864: no ask needs a passkey, so there is no pick challenge.
      return err("bad_request", "This ask does not need a passkey");
    }),
    // #2426 B (PROVISIONAL contract jp3RtzkygV1sijvM section 2): the asks in this page's slots, as live views.
    ...(seedSlots
      ? [
          http.get("*/api/v1/artifacts/:id/ask-slots", ({ params }) => {
            const here = art(params.id);
            if (!here) return err("not_found", "Not found");
            const home = artifacts.find((x) => x.title === "Meeting notes");
            const withAsk = (id: string) =>
              list(id).find((t) => t.comments.some((c) => c.ask));
            if (home && !withAsk(home.id)) {
              const c = comment(
                "The runbook changed. Can we use the new one?",
                {
                  kind: "agent",
                  name: "Atlas",
                  for: "Sam Rivera",
                  me: false,
                },
              );
              c.ask = {
                question: "Use the new opening runbook?",
                options: [
                  { id: "yes", label: "Yes, switch" },
                  { id: "no", label: "Keep the old one" },
                ],
                to: [mine()],
                closed: false,
              };
              list(home.id).push({
                id: newId(),
                anchor: { kind: "note" },
                version: 1,
                status: "open",
                resolvedBy: null,
                resolvedAt: null,
                createdAt: c.createdAt,
                comments: [c],
              });
            }
            const view = (
              key: string,
              page: { id: string; title: string },
              extra: object = {},
            ) => {
              const t = withAsk(page.id);
              const c = t?.comments.find((x) => x.ask);
              return t && c?.ask
                ? [
                    {
                      key,
                      home: { artifactId: page.id, title: page.title },
                      threadId: t.id,
                      commentId: c.id,
                      ask: c.ask,
                      author: c.author,
                      ...extra,
                    },
                  ]
                : [];
            };
            return HttpResponse.json([
              ...view("launch-day", here),
              ...(home
                ? view("runbook", home, {
                    note: "I put this here so you see it before you sign off.",
                    placer: { name: "Sam Rivera" },
                  })
                : []),
            ]);
          }),
        ]
      : []),
    http.get("*/api/v1/artifacts/:id/agents", ({ params }) => {
      if (!art(params.id)) return err("not_found", "Not found");
      return HttpResponse.json(MOCK_AGENTS);
    }),
    http.delete(answer, ({ params, request }) => {
      if (!me.flags?.["asks.undo_send"]) return err("not_found", "Not found");
      const bad = guard(params.id, true) ?? badIds(params.tid, params.cid);
      if (bad) return bad;
      const c = list(String(params.id))
        .find((t) => t.id === params.tid)
        ?.comments.find((x) => x.id === params.cid);
      if (!c?.ask) return err("not_found", "Not found");
      const a = c.ask;
      const mine = a.answer ?? a.picks?.find((p) => p.by.me);
      if (!mine?.by.me || !mine.typed)
        return err("forbidden", "Only the person who picked can unsend.");
      if (
        a.closed ||
        a.withdrawn ||
        a.replacedBy ||
        a.confirm ||
        isImmediateAsk(a) ||
        a.options.some((o) => o.action) ||
        new URL(request.url).searchParams.get("at") !== mine.at
      )
        return err("conflict", "Cannot unsend");
      if (Date.now() - Date.parse(mine.at) > ASK_RETRACT_MS)
        return err("retract_window_expired", "Too late to unsend");
      a.answer = undefined;
      a.answerDelivery = undefined;
      a.canAddToAnswer = undefined;
      a.picks = a.picks?.filter((p) => !p.by.me);
      emit(String(params.id), open(String(params.id)));
      return HttpResponse.json(c);
    }),
    http.post(answer, async ({ params, request }) => {
      const bad = guard(params.id, true) ?? badIds(params.tid, params.cid);
      if (bad) return bad;
      const c = list(String(params.id))
        .find((x) => x.id === params.tid)
        ?.comments.find((x) => x.id === params.cid);
      if (!c?.ask) return err("not_found", "Not found");
      if (!c.ask.role && !c.ask.to.some((a) => a.me))
        return err("forbidden", "Only the people asked can answer");
      if (c.ask.closed) return err("conflict", "This ask is closed");
      const j = AnswerBodySchema.safeParse(
        await request.json().catch(() => null),
      );
      if (j.success && j.data.addToAnswer && j.data.ownWords) {
        const a = c.ask;
        if (!a.canAddToAnswer || a.answer?.at !== j.data.addToAnswer)
          return err("conflict", "This answer changed");
        const prior = a.answer;
        a.answer = {
          ...prior,
          yes: false,
          at: iso(),
          startedFromOptionId: prior.startedFromOptionId ?? prior.optionId,
          optionId: undefined,
          ownWords: {
            text: [prior.ownWords?.text, j.data.ownWords.text]
              .filter(Boolean)
              .join("\n"),
          },
        };
        emit(String(params.id), open(String(params.id)));
        return HttpResponse.json(c);
      }
      if (!j.success || !c.ask.options.some((o) => o.id === j.data.optionId))
        return err("bad_request", "Unknown option");
      // #2864: no ask needs a passkey; a typed pick is the answer.
      const pick = {
        by: mine(),
        optionId: j.data.optionId,
        at: iso(),
        typed: true,
      };
      if (c.ask.shape === "signoff") {
        if (
          !c.ask.canSignOff ||
          (pick.optionId === "not_yet") !== !!j.data.reason
        )
          return err("bad_request", "Pick Ready or give a reason for Not yet");
        c.ask.picks = [
          ...(c.ask.picks ?? []).filter((p) => !p.by.me),
          { ...pick, reason: j.data.reason },
        ];
        const ready = c.ask.picks.filter((p) => p.optionId === "ready").length;
        c.ask.signoffState =
          ready === c.ask.to.length
            ? "ready"
            : ready && c.ask.picks.some((p) => p.optionId === "not_yet")
              ? "split"
              : "waiting";
        c.ask.canReask = c.ask.signoffState === "split" && c.author.me;
        if (c.ask.signoffState === "ready") {
          c.ask.closed = true;
          c.ask.canSignOff = false;
          c.ask.answer = { ...pick, yes: false };
        }
        emit(String(params.id), open(String(params.id)));
        return HttpResponse.json(c);
      }
      // #2381: a weigh-in is kept beside the decision, never the decision.
      c.ask.picks = [...(c.ask.picks ?? []).filter((p) => !p.by.me), pick];
      if (c.ask.role !== "weigh") {
        c.ask.answer = { ...pick, yes: c.author.me };
        if (
          me.flags?.["asks.undo_send"] &&
          !isImmediateAsk(c.ask) &&
          !c.ask.confirm &&
          !c.ask.options.some((o) => o.action)
        )
          c.ask.canAddToAnswer = true;
      }
      emit(String(params.id), open(String(params.id)));
      return HttpResponse.json(c);
    }),
    http.post(
      `${A}/:tid/comments/:cid/ask/decider`,
      async ({ params, request }) => {
        const bad = guard(params.id, true) ?? badIds(params.tid, params.cid);
        if (bad) return bad;
        const c = list(String(params.id))
          .find((x) => x.id === params.tid)
          ?.comments.find((x) => x.id === params.cid);
        if (!c?.ask) return err("not_found", "Not found");
        const body = (await request.json()) as {
          reaskTo?: string;
          passTo?: string;
          reason?: string;
          expectedMoves?: number;
        };
        if (body.reaskTo) {
          if (!c.ask.canReask || body.reaskTo !== other.id)
            return err("conflict", "Open the ask again");
          const next = comment(c.ask.question, mine());
          next.ask = {
            question: c.ask.question,
            options: c.ask.options,
            to: [mine(), other],
            decider: other,
            role: "weigh",
            closed: false,
            replaces: c.id,
          };
          c.ask.replacedBy = next.id;
          c.ask.canReask = false;
          c.ask.canSignOff = false;
          list(String(params.id))
            .find((t) => t.id === params.tid)
            ?.comments.push(next);
          emit(String(params.id), open(String(params.id)));
          return HttpResponse.json(next);
        }
        if (body.passTo) {
          if (
            !c.ask.canPass ||
            !(seedPass
              ? passPeople.some((p) => p.id === body.passTo && !("guest" in p))
              : body.passTo === other.id) ||
            body.expectedMoves !== (c.ask.handoffs?.length ?? 0)
          )
            return err("conflict", "Open the ask again");
          const target = passPeople.find((p) => p.id === body.passTo) ?? other;
          c.ask.handoffs = [
            ...(c.ask.handoffs ?? []),
            {
              from: mine(),
              to: target,
              at: new Date().toISOString(),
              reason: body.reason,
            },
          ];
          c.ask.decider = target;
          c.ask.role = "weigh";
          c.ask.canPass = undefined;
          c.ask.chosenBy = undefined;
          c.ask.chosenReason = undefined;
          emit(String(params.id), open(String(params.id)));
          return HttpResponse.json(c);
        }
        if (!c.ask.canTakeBack)
          return err("forbidden", "Only the person who asked can take it back");
        c.ask.decider = mine();
        c.ask.role = "decide";
        c.ask.chosenBy = undefined;
        c.ask.chosenReason = undefined;
        c.ask.canTakeBack = undefined;
        emit(String(params.id), open(String(params.id)));
        return HttpResponse.json(c);
      },
    ),
    http.post(`${A}/:tid/comments/:cid/withdraw`, async ({ params }) => {
      const bad = guard(params.id, true) ?? badIds(params.tid, params.cid);
      if (bad) return bad;
      const t = list(String(params.id)).find((x) => x.id === params.tid);
      const c = t?.comments.find((x) => x.id === params.cid);
      if (!c?.ask) return err("not_found", "Not found");
      if (!c.author.me)
        return err("forbidden", "Only the person who asked can withdraw it");
      if (c.ask.answer) return err("conflict", "That ask is answered");
      if (c.ask.withdrawn) return HttpResponse.json(c);
      c.ask.withdrawn = { at: iso() };
      c.ask.closed = true;
      emit(String(params.id), open(String(params.id)));
      return HttpResponse.json(c);
    }),
    http.get(base, async ({ params, request }) => {
      await delay(0);
      const bad = guard(params.id);
      if (bad) return bad;
      const s = new URL(request.url).searchParams.get("status") ?? "all";
      // A signed-out caller (no session, no guest token) has no viewer identity or permissions (#2080, #3798).
      const anon =
        !request.headers.has("cookie") &&
        !/^bearer\s/i.test(request.headers.get("authorization") ?? "");
      const stripMe = <T extends CommentAuthor>(a: T): T => ({
        ...a,
        me: false,
      });
      const all = list(String(params.id)).map((t) =>
        anon
          ? {
              ...t,
              resolvedBy: t.resolvedBy ? stripMe(t.resolvedBy) : null,
              agents: t.agents?.map((a) => ({ ...a, canRemove: false })),
              comments: t.comments.map((c) => ({
                ...c,
                author: stripMe(c.author),
                people: c.people?.map(stripMe),
                can: { edit: false, delete: false },
                ask: c.ask
                  ? {
                      ...c.ask,
                      to: c.ask.to.map(stripMe),
                      decider: c.ask.decider
                        ? stripMe(c.ask.decider)
                        : undefined,
                      chosenBy: c.ask.chosenBy
                        ? stripMe(c.ask.chosenBy)
                        : undefined,
                      picks: c.ask.picks?.map((p) => ({
                        ...p,
                        by: stripMe(p.by),
                      })),
                      answer: c.ask.answer
                        ? {
                            ...c.ask.answer,
                            by: stripMe(c.ask.answer.by),
                            yes: false,
                          }
                        : undefined,
                      handoffs: c.ask.handoffs?.map((h) => ({
                        ...h,
                        from: stripMe(h.from),
                        to: stripMe(h.to),
                      })),
                      role: undefined,
                      canSignOff: false,
                      canReask: false,
                      canPass: false,
                      canTakeBack: false,
                      canAddToAnswer: false,
                    }
                  : undefined,
              })),
            }
          : t,
      );
      return HttpResponse.json({
        threads: all.filter((t) => s === "all" || t.status === s),
        open: open(String(params.id)),
        truncated: false,
      });
    }),
    http.post(base, async ({ params, request }) => {
      const bad = guard(params.id, true);
      if (bad) return bad;
      const j = await parseBody(request);
      if (!j) return err("invalid_body", "Invalid comment");
      const a = art(params.id) as ArtifactSummary;
      const parsed = anchorInputSchema.safeParse(j.anchor);
      if (!parsed.success) return err("invalid_anchor", "Invalid anchor");
      const d = parsed.data;
      const anchor: Anchor =
        d.kind === "note"
          ? d
          : d.kind === "pin"
            ? {
                ...d,
                version: d.version ?? a.currentVersion,
                // The server stamps a pin's hash; null when the version has none.
                contentHash:
                  contentHash?.(a.id, d.version ?? a.currentVersion) ?? null,
              }
            : { ...d, version: d.version ?? a.currentVersion };
      const c = comment(j.body, mine());
      const bad2 = decorate(c, j, a.id);
      if (bad2) return bad2;
      const t: CommentThread = {
        id: newId(),
        anchor,
        version: "version" in anchor ? anchor.version : a.currentVersion,
        status: "open",
        resolvedBy: null,
        resolvedAt: null,
        createdAt: c.createdAt,
        comments: [c],
      };
      list(a.id).push(t);
      emit(a.id, open(a.id));
      return HttpResponse.json(t, { status: 201 });
    }),
    http.post(rep, async ({ params, request }) => {
      const bad = guard(params.id, true) ?? badIds(params.tid);
      if (bad) return bad;
      const t = list(String(params.id)).find((x) => x.id === params.tid);
      if (!t) return err("not_found", "Not found");
      const j = await parseBody(request);
      if (!j) return err("invalid_body", "Invalid comment");
      // The root plus MAX_REPLIES replies: the next one is a conflict.
      if (t.comments.length > MAX_REPLIES)
        return err("conflict", "This thread has too many replies");
      // #2179: a test or shot can reply as someone else (x-mock-as: other |
      // agent), so the page sees another person's or an agent's live reply.
      const as = request.headers.get("x-mock-as");
      const by: CommentAuthor =
        as === "other"
          ? other
          : as === "agent"
            ? {
                kind: "agent",
                name: "OA Product",
                for: "Sam Rivera",
                linked: true,
                product: "Claude Code",
                animal: { id: "fox", color: 2 },
                me: false,
              }
            : mine();
      const c = comment(j.body, by);
      const bad2 = decorate(c, j, String(params.id));
      if (bad2) return bad2;
      // #2035: a reply also tells the thread's agents; the mock varies the outcome.
      if (t.agents?.some((x) => !x.removed))
        c.notified = t.agents
          .filter((x) => !x.removed)
          .map((x, i) => ({
            key: x.key,
            name: x.name,
            ...(x.for ? { for: x.for } : {}),
            ...(x.linked !== undefined ? { linked: x.linked } : {}),
            ...(x.product ? { product: x.product } : {}),
            ...(x.animal ? { animal: x.animal } : {}),
            delivery:
              i % 3 === 0 ? "delivered" : i % 3 === 1 ? "queued" : "gone",
          }));
      t.comments.push(c);
      emit(String(params.id), open(String(params.id)));
      return HttpResponse.json(c, { status: 201 });
    }),
    // #2035: stop (DELETE) or resume (PUT) a thread's agent; the caller's own agents and the owner's.
    ...(["delete", "put"] as const).map((method) =>
      http[method](`${A}/:tid/agents/:key`, ({ params }) => {
        const bad = guard(params.id, true) ?? badIds(params.tid);
        if (bad) return bad;
        const t = list(String(params.id)).find((x) => x.id === params.tid);
        const key = String(params.key);
        const known = THREAD_AGENTS.find((x) => x.key === key);
        if (!t || !known) return err("not_found", "Not found");
        if (!known.canRemove)
          return err(
            "forbidden",
            "Only the person whose agent it is, or the owner, can change this",
          );
        // #2174: a removed agent stays in the list, marked.
        const base = t.agents ?? THREAD_AGENTS.map((x) => ({ ...x }));
        t.agents = base.map((x) =>
          x.key !== key
            ? x
            : method === "delete"
              ? { ...x, removed: true }
              : { ...x, removed: undefined },
        );
        emit(String(params.id), open(String(params.id)));
        return new HttpResponse(null, { status: 204 });
      }),
    ),
    http.patch(thr, async ({ params, request }) => {
      const bad = guard(params.id, true) ?? badIds(params.tid);
      if (bad) return bad;
      const t = list(String(params.id)).find((x) => x.id === params.tid);
      if (!t) return err("not_found", "Not found");
      const j = (await request.json().catch(() => null)) as {
        status?: string;
      } | null;
      if (j?.status !== "open" && j?.status !== "resolved")
        return err("bad_request", "Invalid status");
      const changed = t.status !== j.status;
      t.status = j.status;
      t.resolvedBy = j.status === "resolved" ? mine() : null;
      t.resolvedAt = j.status === "resolved" ? iso() : null;
      closeAsks(t);
      emit(String(params.id), open(String(params.id)));
      return HttpResponse.json(t, {
        headers: { [COMMENT_STATUS_CHANGED_HEADER]: changed ? "1" : "0" },
      });
    }),
    http.patch(one, async ({ params, request }) => {
      const bad = guard(params.id, true) ?? badIds(params.tid, params.cid);
      if (bad) return bad;
      const c = list(String(params.id))
        .find((x) => x.id === params.tid)
        ?.comments.find((x) => x.id === params.cid);
      if (!c) return err("not_found", "Not found");
      if (!c.can.edit) return err("forbidden", "Not yours to edit");
      const j = await parseBody(request);
      if (!j) return err("invalid_body", "Invalid comment");
      c.body = j.body;
      c.editedAt = iso();
      return HttpResponse.json(c);
    }),
    http.delete(one, ({ params }) => {
      const bad = guard(params.id, true) ?? badIds(params.tid, params.cid);
      if (bad) return bad;
      const l = list(String(params.id));
      const t = l.find((x) => x.id === params.tid);
      const c = t?.comments.find((x) => x.id === params.cid);
      if (!t || !c) return err("not_found", "Not found");
      if (!c.can.delete) return err("forbidden", "Not yours to delete");
      if (c.author.me && (c.ask?.answer || c.ask?.picks?.length))
        return err(
          "already_answered",
          "A card with recorded picks can't be deleted.",
        );
      if (
        c.author.me &&
        (c.ask?.replaces || c.ask?.replacedBy || c.ask?.withdrawn?.replacedBy)
      )
        return err(
          "already_replaced",
          "A card linked to a replacement can't be deleted.",
        );
      if (c.author.me && t.comments[0] === c && t.comments.length > 1)
        t.comments[0] = deletedComment(c);
      else if (t.comments[0] === c) l.splice(l.indexOf(t), 1);
      else t.comments.splice(t.comments.indexOf(c), 1);
      emit(String(params.id), open(String(params.id)));
      return new HttpResponse(null, { status: 204 });
    }),
  ];
  const comments = (id: string) => list(id).flatMap((t) => t.comments);
  const waits = (t: CommentThread) =>
    t.status === "open" &&
    t.comments.some(
      (c) => c.ask && !c.ask.answer && c.ask.to.some((a) => a.me),
    );
  return {
    handlers,
    askOpen: (id, thread) => list(id).some((t) => t.id === thread && waits(t)),
    asksForYou: (id) =>
      list(id).filter(
        (t) =>
          t.status === "open" &&
          t.comments.some(
            (c) => c.ask && !c.ask.answer && c.ask.to.some((a) => a.me),
          ),
      ).length,
    copyThreads: (fromId, toId) => {
      const src = list(fromId);
      if (src.length === 0) return;
      const now = iso();
      threads.set(
        toId,
        src.map((t) => {
          const tid = newId();
          const anchor =
            t.anchor.kind === "note"
              ? { kind: "note" as const }
              : { ...t.anchor, version: 1 };
          return {
            ...t,
            id: tid,
            anchor,
            version: 1,
            createdAt: now,
            resolvedAt: t.status === "resolved" ? now : null,
            comments: t.comments.map((c) => ({
              ...c,
              id: newId(),
              body: c.body || c.ask?.question || "",
              createdAt: now,
              editedAt: null,
              ask: undefined,
              mentions: undefined,
              notified: undefined,
              people: undefined,
              can: { edit: c.author.me, delete: true },
            })),
          };
        }),
      );
    },
  };
}
