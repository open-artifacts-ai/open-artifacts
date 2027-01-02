// #5948: the lasting Library conversation in mock mode (`ai.library_thread`).
// `?thread=<state>` seeds the design's states; `?threadfail=load|send|stop|
// promote|erase` refuses that call. A turn finishes on the second read.
import { type HttpHandler, HttpResponse, http } from "msw";
import type {
  LibraryApprovalDecision,
  LibraryThread,
  LibraryThreadEntry,
} from "../ai.js";
import type { CommentPicture, CommentPictureRef } from "../comments.js";
import type { RuntimeFlags } from "../flags.js";
import { R } from "../routes.js";

export type LibraryThreadMockOptions = { state?: string; fail?: string };

type Page = { id: string; title: string };

const refuse = (status: number, code: string) =>
  HttpResponse.json({ error: { code, message: "" } }, { status });

export function libraryThreadMock(
  flags: () => Partial<RuntimeFlags>,
  pages: () => readonly Page[],
  opts: LibraryThreadMockOptions = {},
): HttpHandler[] {
  const on = () =>
    flags()["agents.hosted_ai"] === true &&
    flags()["ai.library_thread"] === true;
  let seq = 0;
  let entries: LibraryThreadEntry[] = [];
  let status: LibraryThread["status"] = "idle";
  let steps: string[] = [];
  let draft: LibraryThread["draft"] = null;
  let unread = false;
  let summarized = false;
  let hasEarlier = false;
  let pending: LibraryThread["pending"] = [];
  let picSeq = 0;
  const mockPictures = new Map<
    string,
    { pic: CommentPicture; bytes: Uint8Array }
  >();
  /** Reads left before the running turn answers. */
  let running: { reads: number; prompt: string; seq: number } | null = null;

  const at = (minutesAgo: number, daysAgo = 0) =>
    new Date(
      Date.now() - minutesAgo * 60_000 - daysAgo * 86_400_000,
    ).toISOString();
  const add = (
    e: Omit<LibraryThreadEntry, "id" | "seq" | "createdAt">,
    createdAt = new Date().toISOString(),
  ) => {
    seq += 1;
    const entry = {
      id: `mockEntry${String(seq).padStart(7, "0")}`,
      seq,
      createdAt,
      ...e,
    };
    entries.push(entry);
    return entry;
  };
  const source = (i: number, title: string) => ({
    id: pages()[i % Math.max(1, pages().length)]?.id ?? "mockSource111111",
    title,
  });
  const ask = (body: string, extra: Partial<LibraryThreadEntry> = {}) =>
    add({ role: "user", body, status: "answered", ...extra });
  const say = (body: string, extra: Partial<LibraryThreadEntry> = {}) =>
    add({ role: "assistant", body, ...extra });

  const history = () => {
    summarized = true;
    hasEarlier = true;
    const q = ask("Where did we land on pricing?");
    q.createdAt = at(0, 1);
    const a = say(
      "Solo and Team stay. The yearly discount was dropped on Tuesday.",
      {
        replyTo: q.seq,
        sources: [source(0, "Pricing decisions"), { gone: true }],
      },
    );
    a.createdAt = at(0, 1);
  };
  const draftBody = (n: number): LibraryThread["draft"] => ({
    id: "mockDraft1111111",
    revision: n,
    format: "doc",
    title: n > 1 ? "January 12: what changes" : "Launch note",
    content:
      n > 1
        ? "New sign-in, new pricing page and shared folders. Nothing to do before then."
        : "We launch on January 12. Three things change that day: sign-in gets faster, the pricing page is rewritten and shared folders open to every member. Existing pages keep their links. Nothing is needed from you before then.",
  });
  const compare = "Compare the last three launch reviews";
  const askDesign = "Ask Design if the signup screens are final";

  const seed: Record<string, () => void> = {
    resumed: () => {
      history();
      const q = ask("Does Pricing plan still match what we decided?");
      say(
        "Mostly. The plan still lists a yearly discount. You dropped it on Tuesday.",
        {
          replyTo: q.seq,
          saveable: true,
          sources: [source(0, "Pricing plan"), source(1, "Pricing decisions")],
        },
      );
      status = "answered";
    },
    delivered: () => {
      history();
      ask(compare, { status: "delivered" });
      status = "delivered";
    },
    working: () => {
      history();
      ask(compare, { status: "working" });
      ask("Keep it to five lines", { status: "queued" });
      status = "working";
      steps = [
        "Searched “launch review”",
        "Read October launch review",
        "Read November launch review",
        "Read December launch review",
      ];
    },
    answered: () => {
      history();
      const q = ask(compare);
      say(
        "October slipped on sign-in, November on copy. December shipped on time. The one repeat is late screenshots.",
        {
          replyTo: q.seq,
          saveable: true,
          steps: [
            "Searched “launch review”",
            "Read October launch review",
            "Read November launch review",
            "Read December launch review",
          ],
          sources: [
            source(0, "October launch review"),
            source(1, "November launch review"),
            source(2, "December launch review"),
          ],
        },
      );
      status = "answered";
    },
    stopped: () => {
      history();
      ask(compare, { status: "stopped" });
      status = "stopped";
    },
    draft: () => {
      history();
      const q = ask("Draft a launch note from the launch plan");
      say("Here is a draft. Ask for changes, or create it.", {
        replyTo: q.seq,
        drafted: true,
      });
      draft = draftBody(1);
      status = "answered";
    },
    draft2: () => {
      history();
      const q = ask("Draft a launch note from the launch plan");
      say("Here is a draft.", { replyTo: q.seq, drafted: true });
      const s = ask("Shorter, and lead with the date");
      say("Shortened. The date is first.", { replyTo: s.seq, drafted: true });
      draft = draftBody(2);
      status = "answered";
    },
    created: () => {
      history();
      ask("Shorter, and lead with the date");
      say("Created “January 12: what changes”.", {
        made: {
          id: pages()[0]?.id ?? "mockSource111111",
          title: "January 12: what changes",
          audience: "private",
          place: "Launch",
        },
      });
      status = "answered";
    },
    sent: () => {
      history();
      const q = ask(askDesign, {
        sentTo: [{ name: "Design", state: "queued" }],
      });
      say("Sent to Design. Their reply will show here.", { replyTo: q.seq });
      pending = [{ agent: "Design", sentAt: at(1) }];
      status = "answered";
    },
    agent: () => {
      history();
      const q = ask(askDesign, {
        status: "sent",
        sentTo: [{ name: "Design", state: "delivered" }],
      });
      q.createdAt = at(12);
      add({
        role: "agent",
        agent: "Design",
        replyTo: q.seq,
        body: "All but the invite screen. It is due today.",
        saveable: true,
      });
    },
    nomatch: () => {
      history();
      const q = ask("What was our churn forecast?");
      say("No page you can open covers a churn forecast.", {
        replyTo: q.seq,
        steps: ["Searched “churn forecast”"],
        closestPage: source(0, "Retention notes, November"),
        searchTerm: "cancellations",
      });
      status = "answered";
    },
    error: () => {
      history();
      ask(compare, {
        status: "failed",
        error: "Assistant couldn’t finish. Your message is kept.",
      });
      status = "failed";
    },
    delayed50: () => {
      hasEarlier = true;
      seq = 50;
      ask("Recent unrelated question");
      add({
        role: "agent",
        agent: "Legal",
        replyTo: 1,
        body: "Legal signed off.",
        saveable: true,
        saveTitle: "Confidential Q1 merger brief",
      });
      status = "idle";
    },
    draftworking: () => {
      seed.draft();
      ask("Revise paragraph two", { status: "working" });
      status = "working";
      steps = ["Revising draft"];
    },
    "connector-reconnect": () => {
      const q1 = ask("Find my latest Q1 board memo in Gmail.");
      say(
        "Your Gmail connection expired. Click Reconnect Gmail below and try again.",
        {
          replyTo: q1.seq,
          connectorPrompt: {
            kind: "expired",
            connectorName: "Gmail",
            connectorId: "conn-gmail-6217",
            presetId: "gmail",
          },
        },
      );
      const q2 = ask("Check Sentry for recent errors.");
      say(
        "Sentry isn't connected yet. Click Connect Sentry below to connect it.",
        {
          replyTo: q2.seq,
          connectorPrompt: {
            kind: "unconnected",
            connectorName: "Sentry",
            presetId: "sentry",
          },
        },
      );
      const q3 = ask("Sync with our custom enterprise analytics server.");
      say(
        "Your enterprise connector needs reconnection. Use the button below to reconnect.",
        {
          replyTo: q3.seq,
          connectorPrompt: {
            kind: "expired",
            connectorName:
              "Acme Enterprise Production Operations Analytics & Incident Management Connectors",
            connectorId: "conn-long-6217",
          },
        },
      );
      status = "answered";
    },
    "approval-read": () => {
      const q = ask(
        "Find the latest Q1 board memo in my Gmail and pull out the key numbers.",
      );
      say("Google Gmail asked for confirmation before searching your inbox.", {
        replyTo: q.seq,
        connectorApproval: {
          approvalId: "mock-apr-read-1",
          connectorId: "mock-conn-gmail",
          connectorName: "Google Gmail",
          presetId: "gmail",
          toolName: "search_messages",
          access: "read",
          title: "Search your inbox for 'Q1 board memo'?",
          scopeText: "Scope: messages.read · Max 10 results",
          expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
          state: "pending",
          allowScopes: ["once", "1h", "always"],
          retryPrompt: q.body,
        },
      });
      status = "answered";
    },
    "approval-write": () => {
      const q = ask(
        "Create a Calendar event for Q1 Board Review tomorrow at 10 AM with Maya and Sam.",
      );
      say(
        "This action will run in Google Calendar. Review the details before allowing it.",
        {
          replyTo: q.seq,
          connectorApproval: {
            approvalId: "mock-apr-write-1",
            connectorId: "mock-conn-gcal",
            connectorName: "Google Calendar",
            presetId: "google-calendar",
            toolName: "create_event",
            access: "write",
            title: "Create event 'Q1 Board Review'?",
            argsSummary: {
              summary: "Q1 Board Review",
              time: "Tomorrow · 10:00 – 10:30 AM",
              attendees: "Maya, Sam",
            },
            expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
            state: "pending",
            allowScopes: ["once"],
            allowLabel: "Approve & create",
            retryPrompt: q.body,
          },
        },
      );
      status = "answered";
    },
    "approval-approved": () => {
      const q = ask(
        "Find the latest Q1 board memo in my Gmail and pull out the key numbers.",
      );
      say("Google Gmail asked for confirmation before searching your inbox.", {
        replyTo: q.seq,
        connectorApproval: {
          approvalId: "mock-apr-done-1",
          connectorId: "mock-conn-gmail",
          connectorName: "Google Gmail",
          presetId: "gmail",
          toolName: "search_messages",
          access: "read",
          title: "Search your inbox for 'Q1 board memo'?",
          scopeText: "Scope: messages.read · Max 10 results",
          expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
          state: "approved",
          allowScopes: ["once", "1h", "always"],
          grantedScope: "1h",
          decidedAt: new Date().toISOString(),
          retryPrompt: q.body,
        },
      });
      say(
        "Found 2 matching emails for the Q1 board memo. The latest thread from Maya highlights:\n\n- **Revenue:** +18% quarter over quarter\n- **Net retention:** 114% across team plans\n- **Pipeline:** $4.2M entering Q2",
        {
          replyTo: q.seq,
          steps: ["Checked Google Gmail (search_messages)"],
        },
      );
      status = "answered";
    },
    "approval-denied": () => {
      const q = ask(
        "Find the latest Q1 board memo in my Gmail and pull out the key numbers.",
      );
      say("Google Gmail asked for confirmation before searching your inbox.", {
        replyTo: q.seq,
        connectorApproval: {
          approvalId: "mock-apr-denied-1",
          connectorId: "mock-conn-gmail",
          connectorName: "Google Gmail",
          presetId: "gmail",
          toolName: "search_messages",
          access: "read",
          title: "Search your inbox for 'Q1 board memo'?",
          expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
          state: "denied",
          allowScopes: ["once", "1h", "always"],
          decidedAt: new Date().toISOString(),
          retryPrompt: q.body,
        },
      });
      say(
        "Got it, I skipped Google Gmail. Ask anytime if you want to try again.",
        { replyTo: q.seq },
      );
      say("This action will run in Google Drive.", {
        replyTo: q.seq,
        connectorApproval: {
          approvalId: "mock-apr-exp-1",
          connectorId: "mock-conn-gdrive",
          connectorName: "Google Drive",
          presetId: "google-drive",
          toolName: "create_file",
          access: "write",
          title: "Create file 'Q1 Board Summary'?",
          expiresAt: new Date(Date.now() - 60_000).toISOString(),
          state: "expired",
          allowScopes: ["once"],
          retryPrompt: q.body,
        },
      });
      status = "answered";
    },
  };
  seed.closed = () => {
    seed.resumed();
    unread = true;
  };
  seed.closedbusy = () => seed.delivered();
  seed[opts.state ?? ""]?.();

  const saveTitleOf = (prompt: string | null | undefined) => {
    const line =
      (prompt ?? "Saved answer").split(/\r?\n/, 1)[0].trim() || "Saved answer";
    return line.length <= 80 ? line : `${line.slice(0, 77).trim()}...`;
  };
  const withSaveTitles = (list: readonly LibraryThreadEntry[]) =>
    list.map((e) => {
      if (!e.saveable || e.saveTitle) return e;
      const asked =
        typeof e.replyTo === "number"
          ? entries.find((a) => a.role === "user" && a.seq === e.replyTo)
          : undefined;
      return { ...e, saveTitle: saveTitleOf(asked?.body) };
    });

  const finish = () => {
    if (!running) return;
    const { prompt, seq: asked } = running;
    running = null;
    const user = entries.find((e) => e.seq === asked);
    if (!user) return;
    steps = [];
    unread = true;
    if (/mock error/i.test(prompt)) {
      user.status = "failed";
      user.error = "Assistant couldn’t finish. Your message is kept.";
      status = "failed";
      return;
    }
    user.status = "answered";
    status = "answered";
    if (/\b(make|draft|slides|shorter|redraft)\b/i.test(prompt)) {
      say("Here is a draft. Ask for changes, or create it.", {
        replyTo: asked,
        drafted: true,
      });
      draft = draftBody((draft?.revision ?? 0) + 1);
    } else
      say("This is a sample answer for the mock.", {
        replyTo: asked,
        saveable: true,
        steps: ["Searched your pages", "Read Launch plan"],
        sources: [source(0, "Launch plan")],
      });
    const next = entries.find((e) => e.status === "queued");
    if (next) start(next);
  };
  const start = (e: LibraryThreadEntry) => {
    e.status = "working";
    status = "working";
    steps = ["Searched your pages"];
    running = { reads: 2, prompt: e.body, seq: e.seq };
  };

  return [
    http.get(`*${R.assistantThread}`, ({ request }) => {
      if (!on()) return refuse(404, "not_found");
      if (opts.fail === "load") return refuse(503, "ai_unavailable");
      if (new URL(request.url).searchParams.has("before")) {
        hasEarlier = false;
        return HttpResponse.json({
          status: "idle",
          entries: [
            {
              id: "mockEarlier00001",
              seq: 0,
              role: "user",
              body: "An earlier question",
              status: "answered",
              createdAt: at(0, 3),
            },
          ],
          hasEarlier: false,
          summarized,
          draft: null,
          steps: [],
          pending: [],
          unread: false,
          empty: false,
        } satisfies LibraryThread);
      }
      if (running) {
        running.reads -= 1;
        if (running.reads <= 0) finish();
      }
      return HttpResponse.json({
        status,
        entries: withSaveTitles(entries),
        hasEarlier,
        summarized,
        draft,
        steps,
        pending,
        unread,
        empty: entries.length === 0 && !draft,
      } satisfies LibraryThread);
    }),
    http.post(`*${R.assistantThreadMessages}`, async ({ request }) => {
      if (!on()) return refuse(404, "not_found");
      if (opts.fail === "send") return refuse(503, "ai_unavailable");
      const {
        prompt = "",
        to,
        pictures,
        retryEntryId,
      } = (await request.json()) as {
        prompt?: string;
        to?: { name: string };
        pictures?: CommentPictureRef[];
        retryEntryId?: string;
      };
      const source = retryEntryId
        ? entries.find((x) => x.id === retryEntryId && x.role === "user")
        : undefined;
      const attached = retryEntryId
        ? source?.pictures
        : pictures?.flatMap((r) => {
            const stored = mockPictures.get(r.pictureId);
            return stored ? [stored.pic] : [];
          });
      const e = add({
        role: "user",
        body: prompt || source?.body || "",
        status: to ? "sent" : "queued",
        ...(to ? { sentTo: [{ name: to.name, state: "delivered" }] } : {}),
        ...(attached?.length ? { pictures: attached } : {}),
      });
      if (!to && !running) start(e);
      return HttpResponse.json(
        { id: e.id, status: to ? "sent" : "delivered" },
        { status: 202 },
      );
    }),
    http.post(`*${R.assistantThreadPictures}`, async ({ request }) => {
      if (!on()) return refuse(404, "not_found");
      const { type, bytes } = (await request.json()) as {
        type: CommentPicture["type"];
        bytes: number;
      };
      picSeq += 1;
      const pictureId = `mockLibPic${String(picSeq).padStart(6, "0")}`;
      mockPictures.set(pictureId, {
        pic: { id: pictureId, type, w: 320, h: 220, bytes },
        bytes: new Uint8Array(),
      });
      const origin = new URL(request.url).origin;
      return HttpResponse.json(
        {
          pictureId,
          url: `${origin}${R.assistantThreadPicture(pictureId)}?exp=${Math.floor(Date.now() / 1000) + 600}&sig=mocksig`,
          expiresAt: new Date(Date.now() + 600_000).toISOString(),
        },
        { status: 201 },
      );
    }),
    http.put(
      `*${R.assistantThreadPictures}/:pictureId`,
      async ({ params, request }) => {
        const id = String(params.pictureId ?? "");
        const existing = mockPictures.get(id);
        if (!existing) return refuse(404, "not_found");
        const bytes = new Uint8Array(await request.arrayBuffer());
        existing.bytes = bytes;
        existing.pic = { ...existing.pic, bytes: bytes.byteLength || 1 };
        return HttpResponse.json(existing.pic);
      },
    ),
    http.get(`*${R.assistantThreadPictures}/:pictureId`, ({ params }) => {
      if (!on()) return refuse(404, "not_found");
      const id = String(params.pictureId ?? "");
      const existing = mockPictures.get(id);
      if (!existing) return refuse(404, "not_found");
      return new HttpResponse(existing.bytes as BodyInit, {
        status: 200,
        headers: { "content-type": existing.pic.type },
      });
    }),
    http.post(`*${R.assistantThreadStop}`, () => {
      if (opts.fail === "stop") return refuse(503, "ai_unavailable");
      running = null;
      steps = [];
      for (const e of entries)
        if (["queued", "delivered", "working"].includes(e.status ?? ""))
          e.status = "stopped";
      status = "stopped";
      return HttpResponse.json({ stopped: true });
    }),
    http.post(`*${R.assistantThreadPromote}`, async ({ request }) => {
      if (opts.fail === "promote") return refuse(503, "ai_unavailable");
      const {
        draftId,
        draftRevision,
        entryId,
        title: reviewedTitle,
        audience,
      } = (await request.json()) as {
        draftId?: string;
        draftRevision?: number;
        entryId?: string;
        title?: string;
        audience: "private";
      };
      if (
        draftId &&
        draft &&
        draftRevision !== undefined &&
        (draft.id !== draftId || draft.revision !== draftRevision)
      ) {
        return HttpResponse.json(
          {
            error: {
              code: "conflict",
              message: "A newer draft arrived. Review it before creating.",
              details: { reason: "draft_changed", revision: draft.revision },
            },
          },
          { status: 409 },
        );
      }
      let title = (draftId && draft?.title) || "Saved answer";
      if (entryId) {
        const target = withSaveTitles(entries).find((e) => e.id === entryId);
        const canonical = target?.saveTitle ?? "Saved answer";
        if (reviewedTitle !== undefined && reviewedTitle !== canonical) {
          return HttpResponse.json(
            {
              error: {
                code: "conflict",
                message: "The page title changed. Review it before creating.",
                details: { reason: "title_changed", title: canonical },
              },
            },
            { status: 409 },
          );
        }
        title = canonical;
      }
      const id = pages()[0]?.id ?? "mockSource111111";
      say(`Created “${title}”.`, {
        made: { id, title, audience, place: "Library" },
      });
      if (draftId) draft = null;
      return HttpResponse.json({ id }, { status: 201 });
    }),
    http.delete(`*${R.assistantThreadDraft}`, ({ request }) => {
      const url = new URL(request.url);
      const draftId = url.searchParams.get("draftId");
      const revRaw = url.searchParams.get("revision");
      const rev = revRaw ? Number(revRaw) : undefined;
      if (
        draft &&
        ((draftId && draft.id !== draftId) ||
          (rev !== undefined && draft.revision !== rev))
      ) {
        return HttpResponse.json(
          {
            error: {
              code: "conflict",
              message: "A newer draft arrived. Review it before discarding.",
              details: { reason: "draft_changed", revision: draft.revision },
            },
          },
          { status: 409 },
        );
      }
      draft = null;
      return HttpResponse.json({ ok: true });
    }),
    http.delete(`*${R.assistantThread}`, () => {
      if (opts.fail === "erase") return refuse(503, "ai_unavailable");
      entries = [];
      draft = null;
      running = null;
      status = "idle";
      steps = [];
      pending = [];
      summarized = false;
      hasEarlier = false;
      unread = false;
      mockPictures.clear();
      return HttpResponse.json({ ok: true });
    }),
    http.post(`*${R.assistantThreadRead}`, () => {
      unread = false;
      return HttpResponse.json({ ok: true });
    }),
    http.post(`*${R.assistantThreadApprovals}`, async ({ request }) => {
      if (!on()) return refuse(404, "not_found");
      if (opts.fail === "approve") return refuse(503, "ai_unavailable");
      const body = (await request.json()) as {
        entryId: string;
        approvalId: string;
        connectorId: string;
        decision: LibraryApprovalDecision;
      };
      const entry = entries.find((e) => e.id === body.entryId);
      const apr = entry?.connectorApproval;
      if (!entry || !apr || apr.approvalId !== body.approvalId) {
        return refuse(404, "not_found");
      }
      if (apr.state !== "pending") return refuse(409, "conflict");
      if (
        apr.access === "write" &&
        body.decision !== "once" &&
        body.decision !== "deny"
      ) {
        return refuse(400, "bad_request");
      }
      const decidedAt = new Date().toISOString();
      if (body.decision === "deny") {
        entry.connectorApproval = { ...apr, state: "denied", decidedAt };
        say(
          `Got it, I skipped ${apr.connectorName}. Ask anytime if you want to try again.`,
          { replyTo: entry.replyTo },
        );
        return HttpResponse.json({
          status: "denied",
          approval: entry.connectorApproval,
        });
      }
      entry.connectorApproval = {
        ...apr,
        state: "approved",
        grantedScope: body.decision,
        decidedAt,
      };
      say(
        `Found 2 matching results in ${apr.connectorName}. The latest highlights:\n\n- **Revenue:** +18% quarter over quarter\n- **Net retention:** 114% across team plans`,
        {
          replyTo: entry.replyTo,
          steps: [`Checked ${apr.connectorName} (${apr.toolName})`],
        },
      );
      return HttpResponse.json({
        status: "approved",
        approval: entry.connectorApproval,
        resuming: false,
      });
    }),
  ];
}
