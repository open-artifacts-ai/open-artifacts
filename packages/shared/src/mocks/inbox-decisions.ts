// #4358: seeded decisions for Inbox > Decisions under VITE_MOCK=1, so the
// running app can be compared with the design of record (fLCuN8YEirGdSwqj).
// `?mock=inbox-decisions` seeds 84 rows (two open asks, changed decisions with
// their prior pick, own-words answers); `?mock=inbox-decisions-503` fails the
// list call to show the retry state.
import type {
  InboxFacetItem,
  InboxFacetsQuery,
  InboxFacetsResponse,
  InboxSearchItem,
  InboxSearchQuery,
  InboxSearchResponse,
} from "../inbox-query.js";
import { INBOX_FACETS_LIMIT, parseInboxQuery } from "../inbox-query.js";

export type InboxDecisionsMockMode = "seed" | "fail";

type Seed = {
  question: string;
  answer?: string;
  was?: { label: string; at: string };
  ownWords?: boolean;
  byMe?: boolean;
  actor: { name: string; kind: "user" | "agent" };
  page: { id: string; title: string; folder: string | null };
  minsAgo: number;
};

const PAGES = {
  attach: {
    id: "a_attach",
    title: "Document Attachments: Access Model & Right Panel Load-Test",
    folder: "Design Reviews",
  },
  needs: {
    id: "a_needs",
    title: "Needs My Answer Filter (#4339)",
    folder: "Design Reviews",
  },
  exp: {
    id: "a_exp",
    title: "Settings > Experimental (#4308)",
    folder: "Product Specs",
  },
  spec: {
    id: "a_spec",
    title: "Global Decisions Consolidation Spec (oSCKEDF2dYM5sSdC)",
    folder: "Product Specs",
  },
  picker: {
    id: "a_picker",
    title: "Create Artifact Dialog Folder Picker (#4329)",
    folder: "Infra & Releases",
  },
  docs: {
    id: "a_docs",
    title: "Docs Loading State & Skeletons",
    folder: "Design Reviews",
  },
  desk: {
    id: "a_desk",
    title: "Desktop Architecture & Local Doc Sync",
    folder: "Product Specs",
  },
} as const;

const HEAD: Seed[] = [
  {
    question:
      "Where should document attachments live in the viewer chrome across desktop (1440px/1280px/1024px) and 390px mobile?",
    actor: { name: "Product", kind: "agent" },
    page: PAGES.attach,
    minsAgo: 18,
  },
  {
    question:
      'Pick the placement for the one-click "Needs my answer" filter across Library, Folders, and Search',
    actor: { name: "Design", kind: "agent" },
    page: PAGES.needs,
    minsAgo: 60,
  },
  {
    question:
      "Tab name and icon for experimental toggles in Workspace Settings",
    answer: "Experimental (FlaskConical lab icon, /settings/experimental)",
    was: { label: "Labs (Sparkles icon)", at: "2026-12-09T10:00:00.000Z" },
    byMe: true,
    actor: { name: "Leo", kind: "user" },
    page: PAGES.exp,
    minsAgo: 180,
  },
  {
    question:
      "Should Global Decisions remain a top-level left-nav item or fold into Inbox + search_v2?",
    answer: "Fold into Inbox Decisions tab and power with inbox.search_v2",
    ownWords: true,
    byMe: true,
    actor: { name: "Leo", kind: "user" },
    page: PAGES.spec,
    minsAgo: 300,
  },
  {
    question:
      "Default character budget for Shared Memory always-on context block in Settings > Experimental",
    answer: "2,000 chars default with 500-8,000 validation bounds",
    was: {
      label: "4,000 chars fixed (no user control)",
      at: "2026-12-08T10:00:00.000Z",
    },
    byMe: true,
    actor: { name: "Leo", kind: "user" },
    page: PAGES.exp,
    minsAgo: 60 * 26,
  },
  {
    question:
      "Staging verification gate before merging PR #4337 (Create Artifact folder picker)",
    answer: "Merge on cross-model review + green CI, verify on staging",
    actor: { name: "Manager", kind: "agent" },
    page: PAGES.picker,
    minsAgo: 60 * 48,
  },
];

const FILLER_PAGES = [PAGES.docs, PAGES.desk, PAGES.exp, PAGES.picker];

function seeds(): Seed[] {
  const out = [...HEAD];
  for (let i = 0; out.length < 84; i += 1) {
    const page = FILLER_PAGES[i % FILLER_PAGES.length] ?? PAGES.docs;
    const changed = i % 6 === 0;
    out.push({
      question: `Ship option ${String.fromCharCode(65 + (i % 3))} for ${page.title.split(" ")[0]} step ${i + 1}?`,
      answer: i % 2 === 0 ? "Yes, ship it" : "Not yet",
      ...(changed && {
        was: { label: "Hold", at: "2026-12-01T10:00:00.000Z" },
      }),
      byMe: true,
      actor: { name: "Leo", kind: "user" },
      page,
      minsAgo: 60 * 72 + i * 90,
    });
  }
  return out;
}

function toItem(s: Seed, idx: number, now: number): InboxSearchItem {
  const open = s.answer === undefined;
  const at = new Date(now - s.minsAgo * 60_000).toISOString();
  const id = open ? `ask:mock_dec_${idx}` : `dec:mock_dec_${idx}`;
  return {
    id,
    level: open ? "needs_you" : "update",
    kind: open ? "ask" : "decision",
    urgency: "plain",
    artifact: { id: s.page.id, title: s.page.title },
    actor:
      s.actor.kind === "agent"
        ? { kind: "agent", name: s.actor.name, me: false }
        : {
            kind: "user",
            id: "u_mock_me",
            name: s.actor.name,
            me: s.byMe === true,
          },
    text: s.question,
    href: `/a/${s.page.id}?thread=t_mock_${idx}`,
    createdAt: at,
    readAt: open ? null : at,
    scope: "decisions",
    folder: s.page.folder
      ? { id: `f_${s.page.id}`, name: s.page.folder }
      : null,
    project: null,
    snoozed: false,
    agentState: null,
    agentHarness: null,
    decision: {
      status: open ? "open" : "decided",
      threadId: `t_mock_${idx}`,
      commentId: `c_mock_${idx}`,
      question: s.question,
      answer: s.answer ?? null,
      ...(s.ownWords && { ownWords: true }),
      decidedByMe: s.byMe === true,
      changed: s.was !== undefined,
      ...(s.was && { was: { optionId: "prior", ...s.was } }),
    },
  };
}

function matches(item: InboxSearchItem, q: string): boolean {
  const d = item.decision;
  for (const tok of parseInboxQuery(q).tokens) {
    let ok = true;
    const v = tok.value.toLowerCase();
    if (tok.kind === "text") {
      const hay =
        `${d?.question ?? ""} ${d?.answer ?? ""} ${item.artifact?.title ?? ""}`.toLowerCase();
      ok = hay.includes(v);
    } else if (tok.qualifier === "is") {
      ok =
        v === "open"
          ? d?.status === "open"
          : v === "decided"
            ? d?.status === "decided"
            : v === "changed"
              ? d?.changed === true
              : true;
    } else if (tok.qualifier === "page") {
      ok =
        (item.artifact?.title.toLowerCase().includes(v) ?? false) ||
        item.artifact?.id.toLowerCase() === v;
    } else if (tok.qualifier === "from") {
      ok =
        v === "me"
          ? d?.decidedByMe === true
          : (item.actor?.name.toLowerCase().includes(v) ?? false);
    } else if (tok.qualifier === "folder") {
      ok =
        v === "none"
          ? item.folder === null
          : (item.folder?.name.toLowerCase().includes(v) ?? false);
    }
    if (tok.negated ? ok : !ok) return false;
  }
  return true;
}

export function createInboxDecisionsMock(mode: InboxDecisionsMockMode) {
  const now = Date.now();
  const items = seeds().map((s, i) => toItem(s, i, now));

  /** Null when the call is not ours (another scope), so the caller falls back. */
  const search = (q: InboxSearchQuery): InboxSearchResponse | "fail" | null => {
    if (q.scope !== "decisions") return null;
    if (mode === "fail" && q.limit !== 1) return "fail";
    const hits = items.filter((it) => matches(it, q.q));
    const start = (q.page - 1) * q.limit;
    return {
      items: hits.slice(start, start + q.limit),
      total: hits.length,
      page: q.page,
      pageSize: q.limit,
      hasMore: start + q.limit < hits.length,
      scope: q.scope,
      group: q.group,
      parsed: parseInboxQuery(q.q),
    };
  };

  const facets = (q: InboxFacetsQuery): InboxFacetsResponse | null => {
    if (q.scope !== "decisions") return null;
    const needle = q.q.trim().toLowerCase();
    const map = new Map<string, InboxFacetItem>();
    for (const it of items) {
      if (q.kind === "page" && it.artifact) {
        const cur = map.get(it.artifact.id);
        if (cur) {
          cur.count += 1;
          if (!cur.latestAt || it.createdAt > cur.latestAt)
            cur.latestAt = it.createdAt;
        } else {
          map.set(it.artifact.id, {
            value: it.artifact.title,
            label: it.artifact.title,
            id: it.artifact.id,
            count: 1,
            folder: it.folder?.name ?? null,
            latestAt: it.createdAt,
          });
        }
      } else if (q.kind === "from" && it.actor) {
        const key = it.actor.name;
        const cur = map.get(key);
        if (cur) cur.count += 1;
        else
          map.set(key, {
            value: key,
            label: key,
            count: 1,
            actorKind: it.actor.kind,
          });
      }
    }
    const all = [...map.values()];
    return {
      kind: q.kind,
      q: q.q,
      facets: all
        .filter((f) => !needle || f.label.toLowerCase().includes(needle))
        .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label))
        .slice(0, INBOX_FACETS_LIMIT),
      ...(q.kind === "page" && { indexed: all.length }),
    };
  };

  return { search, facets };
}
