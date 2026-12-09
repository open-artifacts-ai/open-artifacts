// Mock-only (#3796 viewer matrix): ?viewers=1 appends, on "Landing page", one ask per
// viewer x state the deciders mock does not seed: an unaddressed reader (role absent),
// the asker's user who is not the decider, and decided asks (an option, and own words)
// for the decider, an invited weigher and a reader. Read-only fixtures: no answer route.
import type { Comment, CommentAuthor, CommentThread } from "@oa/shared";
import {
  getResponse,
  type HttpHandler,
  HttpResponse,
  http,
  type RequestHandler,
} from "msw";

export function viewersHandlers(next: RequestHandler[]): HttpHandler[] {
  const A = "*/api/v1/artifacts/:id/comments";
  const user = (id: string, name: string, me = false): CommentAuthor => ({
    kind: "user",
    id,
    name,
    me,
  });
  const maya = user("maya", "Maya Chen");
  const priya = user("priya", "Priya Nair");
  const sam = user("someone", "Sam Rivera");
  const mine = (name: string): CommentAuthor => ({
    kind: "user",
    id: "ada",
    name,
    me: true,
  });
  const agent = (who: string): CommentAuthor => ({
    kind: "agent",
    name: `${who}'s Claude`,
    for: who,
    linked: true,
    product: "Claude Code",
    animal: { id: "fox", color: 2 },
    me: false,
  });
  const at = (m: number) => new Date(Date.now() - m * 60_000).toISOString();
  const OPTS = [
    {
      id: "a",
      label: "A: three columns",
      detail: "Solo, Team and Business side by side.",
    },
    {
      id: "b",
      label: "B: two columns",
      detail: "Solo and Team; Business as a line under them.",
    },
  ];
  const build = (
    n: number,
    q: string,
    by: CommentAuthor,
    ask: Record<string, unknown>,
  ): CommentThread => {
    const c = {
      id: `vwc${n}`,
      body: q,
      author: by,
      createdAt: at(120),
      editedAt: null,
      typed: by.kind === "user",
      can: { edit: false, delete: false },
      ask: {
        question: q,
        options: OPTS,
        recommended: { optionId: "b", why: "It reads faster on a phone." },
        closed: false,
        picks: [],
        ...ask,
      },
    } as unknown as Comment;
    return {
      id: `vwt${n}`,
      anchor: { kind: "note" },
      version: 1,
      status: "open",
      resolvedBy: null,
      resolvedAt: null,
      createdAt: c.createdAt,
      comments: [c],
    } as CommentThread;
  };
  const optionAnswer = (by: CommentAuthor) => ({
    optionId: "b",
    by,
    at: at(60),
    typed: true,
    yes: false,
  });
  const wordsAnswer = (by: CommentAuthor) => ({
    by,
    at: at(60),
    typed: true,
    yes: false,
    ownWords: { text: "Ship B, with Business as a line." },
  });
  const me = mine("Ada");
  const threads = (): CommentThread[] => [
    // Unaddressed reader: Maya decides, Priya weighs; you were not asked (role absent).
    build(1, "Reader open: which pricing table?", agent("Maya"), {
      to: [maya, priya],
      decider: maya,
    }),
    build(2, "Reader decided: which pricing table?", agent("Maya"), {
      to: [maya, priya],
      decider: maya,
      closed: true,
      answer: optionAnswer(maya),
      picks: [{ by: priya, optionId: "a", at: at(90), typed: true }],
    }),
    build(
      3,
      "Reader decided in own words: which pricing table?",
      agent("Maya"),
      {
        to: [maya, priya],
        decider: maya,
        closed: true,
        answer: wordsAnswer(maya),
        picks: [
          {
            by: priya,
            at: at(30),
            typed: true,
            ownWords: { text: "Keep the monthly price." },
          },
        ],
      },
    ),
    // Asker's user, not the decider: your agent asked Sam.
    build(4, "Asker decided: monthly or yearly first?", agent("Ada"), {
      to: [sam, me],
      decider: sam,
      role: "weigh",
      closed: true,
      answer: optionAnswer(sam),
      picks: [],
    }),
    build(
      11,
      "Asker decided in own words: monthly or yearly first?",
      agent("Ada"),
      {
        to: [sam, me],
        decider: sam,
        role: "weigh",
        closed: true,
        answer: wordsAnswer(sam),
        picks: [],
      },
    ),
    // Decider decided.
    build(5, "Decider decided: which hero image?", agent("Ada"), {
      to: [me, sam, priya],
      decider: me,
      role: "decide",
      closed: true,
      answer: optionAnswer(me),
      picks: [{ by: sam, optionId: "a", at: at(90), typed: true }],
    }),
    build(6, "Decider decided in own words: which hero image?", agent("Ada"), {
      to: [me, sam, priya],
      decider: me,
      role: "decide",
      closed: true,
      answer: { ...wordsAnswer(me), yes: true },
      picks: [
        {
          by: priya,
          at: at(30),
          typed: true,
          ownWords: { text: "Keep the monthly price." },
        },
      ],
    }),
    // Weigher decided in own words.
    build(
      7,
      "Weigher decided in own words: which pricing table?",
      agent("Maya"),
      {
        to: [maya, priya, me],
        decider: maya,
        role: "weigh",
        closed: true,
        answer: wordsAnswer(maya),
        picks: [
          {
            by: priya,
            at: at(30),
            typed: true,
            ownWords: { text: "Keep the monthly price." },
          },
        ],
      },
    ),
    // Asker and decider are the same person: your agent asked you.
    build(9, "Asker-decider open: which hero image?", agent("Ada"), {
      to: [me, sam, priya],
      decider: me,
      role: "decide",
      picks: [],
    }),
    // Asker's user, not the decider, still open.
    build(10, "Asker open: monthly or yearly first?", agent("Ada"), {
      to: [sam, me],
      decider: sam,
      role: "weigh",
      picks: [],
    }),
    // Risky ask for its decider: the mock draws no Something else row.
    build(8, "Risky open: deploy v0.171.0 to production?", agent("Ada"), {
      to: [me],
      decider: me,
      role: "decide",
      confirm: "passkey",
      options: [
        { id: "deploy", label: "Deploy", action: "deploy" },
        { id: "hold", label: "Hold" },
      ],
      recommended: undefined,
    }),
  ];
  // ?longquote=1 (#3796): two more asks whose written weigh-in is one unbroken
  // 250-character link, to prove the quote wraps inside the card.
  const LONG = `https://example.org/${"a".repeat(250)}`;
  const LONG_NAME = "Maria Fernanda Alexandra Valentina de la Cruz Santiago";
  const maria = user("maria", LONG_NAME);
  const longThreads = (): CommentThread[] => [
    build(
      11,
      "Long link, weigher decided in own words: which pricing table?",
      agent("Maya"),
      {
        to: [maya, priya, me],
        decider: maya,
        role: "weigh",
        closed: true,
        answer: wordsAnswer(maya),
        picks: [
          { by: priya, at: at(30), typed: true, ownWords: { text: LONG } },
        ],
      },
    ),
    build(12, "Long link, open: which pricing table?", agent("Maya"), {
      to: [maya, priya, me],
      decider: maya,
      role: "weigh",
      picks: [{ by: priya, at: at(30), typed: true, ownWords: { text: LONG } }],
    }),
    build(
      23,
      "Long name, weigher decided in own words: which pricing table?",
      agent("Maya"),
      {
        to: [maya, maria, me],
        decider: maya,
        role: "weigh",
        closed: true,
        answer: wordsAnswer(maya),
        picks: [
          {
            by: maria,
            at: at(30),
            typed: true,
            ownWords: { text: "Two columns, and keep Business as a line." },
          },
        ],
      },
    ),
    build(24, "Long name, open: which pricing table?", agent("Maya"), {
      to: [maya, maria, me],
      decider: maya,
      role: "weigh",
      picks: [
        {
          by: maria,
          at: at(30),
          typed: true,
          ownWords: { text: "Two columns, and keep Business as a line." },
        },
      ],
    }),
    build(
      25,
      "Long name, picked an option, open: which pricing table?",
      agent("Maya"),
      {
        to: [maya, maria, me],
        decider: maya,
        role: "weigh",
        picks: [{ by: maria, optionId: "a", at: at(30), typed: true }],
      },
    ),
    build(
      26,
      "Long name, picked an option, decided: which pricing table?",
      agent("Maya"),
      {
        to: [maya, maria, me],
        decider: maya,
        role: "weigh",
        closed: true,
        answer: optionAnswer(maya),
        picks: [{ by: maria, optionId: "a", at: at(30), typed: true }],
      },
    ),
  ];
  return [
    http.get(A, async ({ request }) => {
      const res = await getResponse(next, request);
      if (!res?.ok) return res;
      const list = (await res.json()) as { threads: CommentThread[] };
      if (
        !new URL(request.url).pathname.includes("/artifacts/Cd5fGhJkLm6nPqRs/")
      )
        return HttpResponse.json(list);
      list.threads = [
        ...list.threads,
        ...threads(),
        ...(globalThis.location?.search.includes("longquote=1")
          ? longThreads()
          : []),
      ];
      return HttpResponse.json(list);
    }),
  ];
}
