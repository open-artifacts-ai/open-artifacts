import "./zod-config";
import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { installAssistantIdentitySync } from "./api/assistantIdentity";
import { dashboardBuild } from "./api/dashboardBuild";
import { makeQueryClient } from "./api/queryClient";
import { isEmbed, lockToPath } from "./embed";
import { parseHostedParam } from "./hostedParam";
import { StaleTabNotice } from "./layout/StaleTabNotice";
import { agentAsksOn, forYouVariant } from "./mockForYou";
import { router } from "./router";
import { installThemeSync } from "./theme";
import { installFileDropGuard } from "./upload/fileDrag";
import "./styles.css";
import "./shadcn.css";

// #4332: before anything renders or awaits, so no moment of the app's life
// (boot, /me hydration, a route without a DropZone) lets Chrome open a
// dropped file in the tab.
installFileDropGuard();
installThemeSync();
// The first route chunk can fail before React mounts or /me supplies flags.
// Let Vite propagate the error normally. The gated notice lives outside the router.
window.addEventListener("vite:preloadError", dashboardBuild.preloadFailed);

/** Dev-only: serve the API from in-browser MSW handlers. Dead-code-eliminated from production builds. */
async function startMocks() {
  if (
    import.meta.env.VITE_MOCK !== "1" ||
    new URLSearchParams(location.search).get("mock") === "off"
  )
    return;
  const [
    { setupWorker },
    { createArtifactEvents, createHandlers, fixtures },
    { parseFlagOverrides },
    { HttpResponse, getResponse, http, ws },
  ] = await Promise.all([
    import("msw/browser"),
    import("@oa/shared/mocks"),
    import("@oa/shared"),
    import("msw"),
  ]);
  const params = new URLSearchParams(location.search);
  const quotaExceeded =
    import.meta.env.VITE_MOCK_QUOTA === "1" || params.get("mock") === "quota";
  const extra = [];
  // ?mock=doc: the "Landing page" mock is a collaborative doc (#1100), served by
  // e2e/doc-room.mjs at VITE_DOC_WS; ?mock=doc-readonly / doc-commenter / doc-viewer.
  const docMock = params.get("mock");
  const isDocMock =
    docMock === "doc" ||
    docMock === "doc-readonly" ||
    docMock === "doc-commenter" ||
    docMock === "doc-viewer";
  if (isDocMock) {
    const { setMockDoc } = await import("./viewer/doc/docMock");
    setMockDoc(fixtures.artifacts[0]?.id ?? null, docMock !== "doc", {
      commenter: docMock === "doc-commenter",
      noComment: docMock === "doc-viewer",
    });
    // &versions=doc (#1100): the doc's history as the room saves it, one of
    // each kind: named, automatic (a person's, an agent's), the save before
    // an agent's edit, and a restore.
    const docId = fixtures.artifacts[0]?.id;
    const base = docId ? fixtures.versions[docId]?.[0] : undefined;
    if (params.get("versions") === "doc" && docId && base) {
      const ada = {
        id: base.createdBy.id,
        name: base.createdBy.name,
        email: base.createdBy.email,
      };
      const maya = {
        ...ada,
        id: "MayaChenUser0001",
        name: "Maya Chen",
        email: "maya@example.com",
      };
      const duck = {
        name: "OA Product",
        version: "1.0",
        linked: true,
        product: "Claude Code",
        animal: { id: "duck", color: 6 },
      };
      const at = (h: number) =>
        new Date(Date.UTC(2026, 10, 10, 9 + h, 2)).toISOString();
      const v = (
        version: number,
        message: string | null,
        kind: "auto" | "before_agent" | "named" | "restore",
        by: typeof ada,
        agent: typeof duck | null,
      ) => ({
        ...structuredClone(base),
        version,
        message,
        docSave: {
          kind,
          // Who: the agent about to edit (before_agent), else the author.
          by: kind === "before_agent" ? duck : (agent ?? by),
        },
        createdBy: by,
        agent,
        createdAt: at(version),
      });
      fixtures.versions[docId] = [
        v(6, "Restored v2", "restore", maya, null),
        v(5, null, "auto", ada, duck),
        v(4, null, "before_agent", maya, null),
        v(3, "After review", "named", maya, null),
        v(2, null, "auto", ada, null),
        v(1, "First draft", "named", ada, duck),
      ];
      const a = fixtures.artifacts[0];
      if (a) a.currentVersion = 6;
    }
  }
  // ?cap=plan: a capped (read-only) member, as a plan lock reports it.
  if (params.get("cap") === "plan")
    extra.push(
      http.get("*/api/v1/me", () =>
        HttpResponse.json({
          ...fixtures.me,
          instance: { ...fixtures.me.instance, docs: "on" },
          auth: {
            method: "google",
            readOnly: true,
            cap: "plan",
            expiresAt: null,
          },
        }),
      ),
    );
  // &publisher=person (#2610): every version was published by a person (no agent).
  if (params.get("publisher") === "person")
    extra.push(
      http.get("*/api/v1/artifacts/:id/versions", async ({ request }) => {
        const res = await getResponse(mainHandlers, request);
        if (!res?.ok) return res;
        const list = (await res.json()) as object[];
        return HttpResponse.json(list.map((v) => ({ ...v, agent: null })));
      }),
    );
  // &publisher=linked (#2610): a bus-linked agent with its animal picture and product.
  if (params.get("publisher") === "linked")
    extra.push(
      http.get("*/api/v1/artifacts/:id/versions", async ({ request }) => {
        const res = await getResponse(mainHandlers, request);
        if (!res?.ok) return res;
        const list = (await res.json()) as object[];
        return HttpResponse.json(
          list.map((v) => ({
            ...v,
            agent: {
              name: "OA Design",
              version: null,
              linked: true,
              product: "Claude Code",
              animal: { id: "fox", color: 1 },
            },
          })),
        );
      }),
    );
  // &publisher=noname (#2610, OA Axe): the publisher has no name, only an email.
  if (params.get("publisher") === "noname")
    extra.push(
      http.get("*/api/v1/artifacts/:id/versions", async ({ request }) => {
        const res = await getResponse(mainHandlers, request);
        if (!res?.ok) return res;
        const list = (await res.json()) as { createdBy: object }[];
        return HttpResponse.json(
          list.map((v) => ({
            ...v,
            createdBy: {
              ...v.createdBy,
              name: null,
              email: "ada@example.com",
            },
          })),
        );
      }),
    );
  // &push=off (#2512 slice 3): the server has no push key (404 push_unavailable).
  if (params.get("push") === "off")
    extra.push(
      http.get("*/api/v1/me/push/key", () =>
        HttpResponse.json(
          { error: { code: "push_unavailable", message: "No push key" } },
          { status: 404 },
        ),
      ),
    );
  // ?role=admin|member|guest: sign in as that role.
  const role = params.get("role");
  // #2622 (with ?mock=asks): the widest phone page bar. A long title, a Manager
  // (member) or a "Can comment" guest, the page at v115 of 200, and 12 asks
  // waiting, so the bar's second row is as full as it gets.
  if (params.get("widest") === "1") {
    extra.push(
      http.get("*/api/v1/artifacts/:id", async ({ request }) => {
        const res = await getResponse(mainHandlers, request);
        if (!res?.ok) return res;
        const body = (await res.json()) as object;
        return HttpResponse.json({
          ...body,
          title:
            "Quarterly planning notes: calibration study, harness results and the follow-ups nobody owns yet",
          currentVersion: 200,
          ...(role === "guest"
            ? {
                access: "viewer",
                can: {
                  edit: false,
                  share: false,
                  setVisibility: false,
                  delete: false,
                  transfer: false,
                  move: false,
                  dataWrite: false,
                  comment: true,
                },
                sharedBy: { name: "Ada Lovelace" },
              }
            : { access: "manager" }),
        });
      }),
      http.get("*/api/v1/artifacts/:id/comments", async ({ request }) => {
        const res = await getResponse(mainHandlers, request);
        if (!res?.ok) return res;
        const body = (await res.json()) as {
          threads: { id: string; comments: { id: string; ask?: unknown }[] }[];
        };
        const base = body.threads.find((t) => t.comments.some((c) => c.ask));
        if (!base) return HttpResponse.json(body);
        const asks = Array.from({ length: 12 }, (_, i) => ({
          ...base,
          id: `${base.id}-w${i}`,
          comments: base.comments.map((c) => ({ ...c, id: `${c.id}-w${i}` })),
        }));
        return HttpResponse.json({
          ...body,
          threads: asks,
          open: asks.length,
        });
      }),
    );
  }
  // #2590/#3619: a guest's artifact says who shared it (`sharedBy`, now a
  // real @oa/shared field); &sharedBy=none answers without it, as the server
  // does for a guest who reached the page another way. #2702: as the server does, the guest's own
  // share decides can.comment (&share=viewer: View only; else Can comment).
  if (role === "guest")
    extra.push(
      http.get("*/api/v1/artifacts/:id", async ({ request }) => {
        const res = await getResponse(mainHandlers, request);
        if (!res?.ok) return res;
        const body = (await res.json()) as object;
        return HttpResponse.json({
          ...body,
          can: {
            edit: false,
            share: false,
            setVisibility: false,
            delete: false,
            transfer: false,
            move: false,
            dataWrite: false,
            comment: params.get("share") !== "viewer",
          },
          ...(params.get("sharedBy") === "none"
            ? {}
            : { sharedBy: { name: "Ada Lovelace" } }),
        });
      }),
    );
  // ?pageagent=own|teammate (#2610): the page was published by the caller's
  // own agent or a teammate's. Members only: a guest never gets it, as on the server.
  const pageAgent = params.get("pageagent");
  if ((pageAgent === "own" || pageAgent === "teammate") && role !== "guest")
    extra.push(
      http.get("*/api/v1/artifacts/:id", async ({ request }) => {
        const res = await getResponse(mainHandlers, request);
        if (!res?.ok) return res;
        const body = (await res.json()) as object;
        return HttpResponse.json({
          ...body,
          pageAgent: {
            key: "role:EfjbhAUGRURazbuj:0123456789abcdef0123456789abcdef",
            name: "OA Design",
            for: pageAgent === "own" ? "Ada Lovelace" : "Leo Urbina",
            me: pageAgent === "own",
            linked: true,
            product: "Claude Code",
            animal: { id: "fox", color: 1 },
          },
        });
      }),
    );
  if (role === "admin" || role === "member" || role === "guest")
    extra.push(
      http.get("*/api/v1/me", async ({ request }) => {
        // The mock's own Me (with its `inbox` when For you is on), as this role.
        const res = await getResponse(mainHandlers, request);
        const base = (
          res?.ok ? await res.json() : fixtures.me
        ) as typeof fixtures.me;
        return HttpResponse.json({
          ...base,
          user: { ...base.user, role },
          // #2702: a guest is capped, so read-only, as the server says.
          ...(role === "guest"
            ? {
                auth: {
                  method: "access",
                  readOnly: true,
                  cap: "guest",
                  expiresAt: null,
                },
              }
            : {}),
          // #2632: the owner's name (MeSchema instanceOwner).
          instanceOwner: { name: "Bob Builder" },
        });
      }),
    );
  // ?mock=members-setup (#2632 slice 2, MemberSchema `setup`): the
  // Members list in every Setup state, as Design's screen shows it.
  if (params.get("mock") === "members-setup")
    extra.push(
      http.get("*/api/v1/members", ({ request }) => {
        const status = new URL(request.url).searchParams.get("status");
        if (status && status !== "active") return HttpResponse.json([]);
        const day = (n: number) =>
          new Date(Date.UTC(2026, 10, 16 - n, 10)).toISOString();
        const me = fixtures.me.user;
        return HttpResponse.json([
          {
            id: me.id,
            email: me.email,
            name: me.name,
            role: "owner",
            lastSeenAt: day(0),
            setup: { state: "set", done: 5 },
          },
          {
            id: "m_sam",
            email: "sam@example.com",
            name: "Sam Ortiz",
            role: "member",
            lastSeenAt: day(0),
            setup: { state: "partial", done: 3, stalled: "mention" },
          },
          {
            id: "m_priya",
            email: "priya@example.com",
            name: "Priya Shah",
            role: "member",
            lastSeenAt: day(4),
            setup: {
              state: "partial",
              done: 0,
              stalled: "agent",
              remindedAt: day(1),
            },
          },
          {
            id: "m_jon",
            email: "jon@example.com",
            name: "Jon Lee",
            role: "admin",
            lastSeenAt: day(1),
            setup: { state: "set", done: 5 },
          },
          {
            id: "m_dana",
            email: "dana@example.com",
            name: null,
            role: "member",
            lastSeenAt: null,
            setup: { state: "invited", done: 0 },
          },
          {
            id: "m_ana",
            email: "ana@venue.example",
            name: null,
            role: "guest",
            lastSeenAt: day(3),
          },
        ]);
      }),
    );
  // #2632: R.onboarding refuses a guest.
  if (role === "guest")
    extra.push(
      http.get("*/api/v1/onboarding", () =>
        HttpResponse.json(
          { error: { code: "forbidden", message: "Forbidden" } },
          { status: 403 },
        ),
      ),
    );
  // ?mock=space-manager (with ?hosted=1): the caller is a plain member who manages
  // Engineering, and its People list has two other managers (manual, synced).
  if (params.get("mock") === "space-manager") {
    const hostedHandlers = createHandlers({
      hosted: parseHostedParam(params.get("hosted")) ?? {},
    });
    const row = (id: string, name: string, o: object) => ({
      userId: id,
      user: {
        id,
        name,
        email: `${name.split(" ")[0]?.toLowerCase()}@example.com`,
      },
      status: "active",
      source: "manual",
      manualRole: null,
      syncRole: null,
      groups: [],
      cap: null,
      allMembers: null,
      ...o,
    });
    extra.push(
      http.get("*/api/v1/me", async ({ request }) => {
        const res = await getResponse(hostedHandlers, request);
        const me = (await res?.json()) as { user: { role: string } };
        return HttpResponse.json({
          ...me,
          user: { ...me.user, role: "member" },
        });
      }),
      http.get("*/api/v1/spaces/SpEngNpQrSt2uVwX/members", () => {
        const items = [
          row("r1", "Rina Patel", { role: "manager", manualRole: "manager" }),
          row("m2", "Max Weber", {
            role: "manager",
            source: "sync",
            syncRole: "manager",
            groups: [
              {
                groupId: "gEng01",
                email: "eng@example.com",
                name: "Engineering",
                role: "manager",
                via: "space",
              },
            ],
          }),
          row("b1", "Bob Builder", { role: "editor", manualRole: "editor" }),
        ];
        return HttpResponse.json({
          items,
          nextCursor: null,
          total: items.length,
        });
      }),
    );
  }
  // ?mock=login&login=<scenario> (with ?hosted=1): #2520's login settings, see
  // mockLogin.ts. Any other mock: a server without them (the Login tab hides).
  {
    const { LOGIN_SCENARIOS, loginAbsentHandlers, loginHandlers } =
      await import("./mockLogin");
    const pick = params.get("login") as (typeof LOGIN_SCENARIOS)[number] | null;
    extra.push(
      ...(params.get("mock") === "login"
        ? loginHandlers(
            pick && LOGIN_SCENARIOS.includes(pick) ? pick : "owner-off",
            createHandlers({
              hosted: parseHostedParam(params.get("hosted")) ?? {},
            }),
            () => new URLSearchParams(location.search).get("reauthed") === "1",
          )
        : loginAbsentHandlers()),
    );
  }
  // ?mock=restricted and ?mock=restricted-rows (with ?hosted=1): see mockRestricted.ts.
  const restricted = params.get("mock");
  if (restricted === "restricted" || restricted === "restricted-rows") {
    const { restrictedHandlers } = await import("./mockRestricted");
    extra.push(
      ...restrictedHandlers(
        createHandlers({
          hosted: parseHostedParam(params.get("hosted")) ?? {},
        }),
        restricted === "restricted-rows",
      ),
    );
  }
  // ?mock=plan-locked or solo-paused-member (with ?hosted=1): a plan-locked admin, or a member of a paused Solo; see mockRestricted.ts.
  if (restricted === "plan-locked" || restricted === "solo-paused-member") {
    const { planLockedHandlers } = await import("./mockRestricted");
    extra.push(
      ...planLockedHandlers(
        createHandlers({
          hosted: parseHostedParam(params.get("hosted")) ?? {},
        }),
        restricted === "solo-paused-member",
      ),
    );
  }
  // ?mock=streams[&streams=empty] (with &flags=artifacts.streams): Settings › AI Apps & Tokens with the live telemetry streams card; see mockStreams.ts.
  if (params.get("mock") === "streams") {
    const { streamsHandlers } = await import("./mockStreams");
    extra.push(...streamsHandlers(params.get("streams") === "empty"));
  }
  // ?mock=ai-apps[&aiapps=empty|error|long] (with &hosted=1&flags=auth.scoped_pats,artifacts.streams): unified Settings › AI Apps & Tokens; see mockAiApps.ts.
  if (params.get("mock") === "ai-apps") {
    const { aiAppsHandlers } = await import("./mockAiApps");
    extra.push(
      ...aiAppsHandlers({
        hosted: Boolean(parseHostedParam(params.get("hosted"))),
        variant: params.get("aiapps"),
      }),
    );
  }
  // ?mock=transfer-error (with ?hosted=1): a transfer's counts fail to load.
  if (params.get("mock") === "transfer-error")
    extra.push(
      http.get("*/api/v1/members/:id/transfer", () =>
        HttpResponse.json(
          { error: { code: "internal", message: "Something went wrong" } },
          { status: 503 },
        ),
      ),
    );
  // ?mock=group-race (with ?hosted=1): changing a group's role on a space is refused as a race
  // (403 space_forbidden { target: "mapping" }).
  if (params.get("mock") === "group-race")
    extra.push(
      http.put("*/api/v1/spaces/:id/mappings/:g", () =>
        HttpResponse.json(
          {
            error: {
              code: "space_forbidden",
              message: "Only an admin can change a manager mapping",
              details: { target: "mapping" },
            },
          },
          { status: 403 },
        ),
      ),
    );

  // ?mock=conflict (with ?hosted=1): every artifact edit and move is refused as a
  // compare-and-set conflict (409 conflict), as when it changed under the editor.
  if (params.get("mock") === "conflict") {
    const conflict = () =>
      HttpResponse.json(
        { error: { code: "conflict", message: "The artifact changed" } },
        { status: 409 },
      );
    extra.push(
      http.patch("*/api/v1/artifacts/:id", conflict),
      http.post("*/api/v1/artifacts/:id/move", conflict),
    );
  }
  // ?mock=empty-library (#5425): a Library with no pages yet.
  if (params.get("mock") === "empty-library")
    extra.push(
      http.get("*/api/v1/artifacts", () =>
        HttpResponse.json({ items: [], nextCursor: null }),
      ),
    );
  // ?mock=create-503: creating an artifact answers 503 temporarily_unavailable (the upload itself works).
  if (params.get("mock") === "create-503")
    extra.push(
      http.post("*/api/v1/artifacts", () =>
        HttpResponse.json(
          {
            error: {
              code: "temporarily_unavailable",
              message: "Try again shortly",
            },
          },
          { status: 503, headers: { "Retry-After": "5" } },
        ),
      ),
    );
  // ?mock=name: no display name yet (suggested "Ada Lovelace"); after a PATCH the shared mock answers.
  if (params.get("mock") === "name") {
    let named = false;
    extra.push(
      http.get("*/api/v1/me", () =>
        named
          ? undefined
          : HttpResponse.json({
              ...fixtures.me,
              displayName: null,
              suggestedName: "Ada Lovelace",
              needsDisplayName: true,
            }),
      ),
      http.patch("*/api/v1/me", () => {
        named = true;
        return undefined;
      }),
    );
  }
  // ?mock=agent-name (#2277): a stored name that reads as an agent's, so others see the email; after a PATCH the shared mock answers.
  if (params.get("mock") === "agent-name") {
    let saved = false;
    extra.push(
      http.get("*/api/v1/me", () =>
        saved
          ? undefined
          : HttpResponse.json({
              ...fixtures.me,
              displayName: "Ada's agent",
              nameHiddenAs: "email",
            }),
      ),
      http.patch("*/api/v1/me", () => {
        saved = true;
        return undefined;
      }),
    );
  }
  // ?mock=email: the instance sends invite/share emails; ?mock=email-fail: it
  // does, but every send fails (the shared mocks always answer emailed:false).
  const mail = params.get("mock");
  const emailEnabled = mail === "email" || mail === "email-fail";
  if (mail === "email")
    extra.push(
      http.post("*/api/v1/members", async ({ request }) => {
        const { email, role } = (await request.json()) as {
          email: string;
          role: string;
        };
        return HttpResponse.json(
          {
            id: `u_${Date.now()}`,
            email,
            name: null,
            role,
            lastSeenAt: null,
            emailed: true,
          },
          { status: 201 },
        );
      }),
      http.put("*/api/v1/artifacts/:id/shares", async ({ request }) => {
        const { email, role } = (await request.json()) as {
          email: string;
          role: string;
        };
        return HttpResponse.json({
          email,
          role,
          createdAt: new Date().toISOString(),
          emailed: true,
        });
      }),
    );
  // ?mock=update: v0.14.2 with v0.15.0 out; ?mock=uptodate and ?mock=custom
  // (a -dev build): a check with nothing to upgrade to. The upgrade notice's
  // states (#1628): update-breaking, update-stale (released 20 days ago),
  // update-custom-older (a custom build behind the latest release) and
  // update-custom-current (a -dev build of the latest version: no notice).
  const checkedAt = new Date(Date.now() - 5 * 60_000).toISOString();
  const published = (days: number) =>
    new Date(Date.now() - days * 86_400_000).toISOString();
  const updates = {
    update: { current: "0.14.2", custom: false, updateAvailable: true },
    uptodate: { current: "0.15.0", custom: false, updateAvailable: false },
    custom: { current: "0.15.0-dev", custom: true, updateAvailable: false },
    "update-breaking": {
      current: "0.14.2",
      custom: false,
      updateAvailable: true,
      breaking: true,
    },
    "update-stale": {
      current: "0.14.2",
      custom: false,
      updateAvailable: true,
      latestPublishedAt: published(20),
    },
    "update-custom-older": {
      current: "0.14.0-dev+4f2a9c1",
      custom: true,
      updateAvailable: false,
      breaking: null,
    },
    "update-custom-breaking": {
      current: "0.14.0-dev+4f2a9c1",
      custom: true,
      updateAvailable: false,
      breaking: true,
    },
    "update-custom-current": {
      current: "0.15.0-dev+4f2a9c1",
      custom: true,
      updateAvailable: false,
      breaking: null,
    },
  } as const;
  const u = updates[params.get("mock") as keyof typeof updates];
  const update = u && {
    latestVersion: "0.15.0",
    breaking: false,
    latestPublishedAt: published(2),
    ...u,
    notesUrl:
      "https://github.com/open-artifacts-ai/open-artifacts/releases/tag/v0.15.0",
    checkedAt,
  };
  // ?mock=guest-live (with ?hosted=1): every artifact is a live-data (db) viewer share the
  // caller can't write; ?mock=viewer-live: the same for an employee viewer (data writes allowed);
  // ?mock=contractor-live: a restricted member (chip); ?mock=guest-static: a guest on an artifact without live data.
  const live = params.get("mock");
  if (
    live === "guest-live" ||
    live === "viewer-live" ||
    live === "contractor-live" ||
    live === "guest-static"
  )
    extra.push(
      http.get("*/api/v1/artifacts/:id", ({ params: p }) => {
        const a = fixtures.artifacts.find((x) => x.id === p.id);
        if (!a) return;
        return HttpResponse.json({
          ...a,
          access: "viewer",
          // Employees and contractors see it through a space; a guest, by link.
          space:
            live === "viewer-live" || live === "contractor-live"
              ? {
                  id: "SpEngNpQrSt2uVwX",
                  kind: "shared",
                  name: "Engineering",
                  publicLinks: true,
                }
              : undefined,
          can: {
            edit: false,
            share: false,
            setVisibility: false,
            delete: false,
            transfer: false,
            move: false,
            dataWrite: live === "viewer-live",
          },
          capabilities: {
            db: live !== "guest-static",
            viewer: false,
            storage: false,
          },
        });
      }),
    );
  // ?mock=cpu: 4 CPU-limit hits today, and the first two library requests get a 1102 (the first may be aborted).
  if (params.get("mock") === "cpu") {
    let hits = 0;
    extra.push(
      http.get("*/api/v1/usage", () =>
        HttpResponse.json({
          available: true,
          plan: "free",
          date: new Date().toISOString().slice(0, 10),
          metrics: [
            { key: "requests", used: 1200, limit: 100000 },
            { key: "d1_reads", used: 3400, limit: 5000000 },
            { key: "d1_writes", used: 120, limit: 100000 },
            { key: "do_requests", used: 80, limit: 100000 },
            { key: "cpu_limit_hits", used: 4, limit: 0 },
            { key: "cpu_p99_ms", used: 9.6, limit: 10 },
          ],
        }),
      ),
      http.get("*/api/v1/artifacts", () => {
        if (hits++ >= 2) return undefined;
        return new HttpResponse(
          "<!DOCTYPE html><title>Worker exceeded resource limits</title><h1>Error 1102</h1><p>Worker exceeded resource limits</p>",
          { status: 503, headers: { "content-type": "text/html" } },
        );
      }),
    );
  }
  // ?mock=trash: four deleted artifacts, 0 to 29 days old (two in Engineering
  // when hosted); ?mock=trash-empty: none. Fixed rows for screenshots; the
  // shared mock's own R.trash answers otherwise.
  const trash = params.get("mock");
  if (trash === "trash" || trash === "trash-empty") {
    const day = 86_400_000;
    const personal = {
      id: "Ab3dEfGhJk4mNpQr",
      name: "Personal",
      personal: true,
    };
    const eng =
      params.get("hosted") !== null
        ? { id: "SpEngNpQrSt2uVwX", name: "Engineering", personal: false }
        : personal;
    const row = (id: string, title: string, ago: number, space: object) => {
      const deleted = Date.now() - ago * day;
      return {
        id,
        title,
        description: null,
        format: "html",
        visibility: "private",
        owner: { id: personal.id, name: "Ada", email: "ada@example.com" },
        currentVersion: 1,
        createdAt: new Date(deleted - day).toISOString(),
        updatedAt: new Date(deleted).toISOString(),
        deletedAt: new Date(deleted).toISOString(),
        lastAgent: null,
        thumbnailUrl: null,
        thumbnailVersion: null,
        access: "owner",
        capabilities: { db: false, viewer: false, storage: false },
        dataWriters: "editors",
        allowAnonymousWrites: false,
        purgeAt: new Date(deleted + 30 * day).toISOString(),
        space,
      };
    };
    const items =
      trash === "trash-empty"
        ? []
        : [
            row("TrA1aaaaaaaaaaaa", "Q3 planning board", 0, personal),
            row(
              "TrA2aaaaaaaaaaaa",
              "Launch checklist with a long title that wraps",
              3,
              eng,
            ),
            row("TrA3aaaaaaaaaaaa", "Poll: offsite dates", 25, personal),
            row("TrA4aaaaaaaaaaaa", "Old pricing draft", 29, eng),
          ];
    extra.push(
      http.get("*/api/v1/trash", () =>
        HttpResponse.json({ items, nextCursor: null }),
      ),
    );
  }
  // ?mock=paid: a Workers Paid instance (#279): no daily caps, 30 s of CPU.
  // ?mock=paid-cpu adds 4 CPU-limit hits today.
  const paidCpu = params.get("mock") === "paid-cpu";
  if (params.get("mock") === "paid" || paidCpu)
    extra.push(
      http.get("*/api/v1/usage", () =>
        HttpResponse.json({
          available: true,
          plan: "paid",
          date: new Date().toISOString().slice(0, 10),
          metrics: [
            { key: "requests", used: 182400, limit: 0 },
            { key: "d1_reads", used: 3400, limit: 0 },
            { key: "d1_writes", used: 120, limit: 0 },
            { key: "do_requests", used: 80, limit: 0 },
            { key: "kv_writes", used: 2300, limit: 0 },
            { key: "cpu_limit_hits", used: paidCpu ? 4 : 0, limit: 0 },
            { key: "cpu_p99_ms", used: 18.2, limit: 30000 },
          ],
        }),
      ),
    );
  // Mock-only: MSW's own beforeunload listener posts CLIENT_CLOSED and drops
  // this client from mockServiceWorker.js before Blink cancels in-flight
  // requests, letting them bypass MSW and hit Vite's dev proxy (502
  // ECONNREFUSED). Register before setupWorker().start() so in-flight mock
  // fetches and pending API images abort first (listeners run in registration
  // order). If another beforeunload listener (such as DocEditor's unsaved-edit
  // guard) prompts and the user cancels, restore a fresh controller and
  // re-activate MSW with mockServiceWorker.js (holding fetches until
  // MOCKING_ENABLED) so subsequent /api requests stay intercepted instead of
  // bypassing MSW to Vite's dev proxy.
  const startOptions = { onUnhandledRequest: "bypass" } as const;
  let worker: ReturnType<typeof setupWorker> | null = null;
  let workerStarted = false;
  let mswReady: Promise<void> | null = null;
  let unload = new AbortController();
  let pageHidden = false;
  let pendingBeforeUnload: BeforeUnloadEvent | null = null;
  const beforeUnloadPrompted = (event: BeforeUnloadEvent) =>
    event.defaultPrevented ||
    (typeof event.returnValue === "string" && event.returnValue !== "");
  const resetUnload = () => {
    pendingBeforeUnload = null;
    const current = new AbortController();
    unload = current;
    if (!worker || !workerStarted) return;
    const activeWorker = worker;
    const prev = mswReady;
    const next = (async () => {
      await prev?.catch(() => {});
      if (pageHidden || unload !== current || current.signal.aborted) return;
      activeWorker.stop();
      await activeWorker.start(startOptions);
    })();
    const p = next.then(() => {
      if (mswReady === p) mswReady = null;
    });
    // Prevent unhandled rejections if recovery fails or the page tears down,
    // while keeping the rejected promise in mswReady so fetches stay gated.
    p.catch(() => {});
    mswReady = p;
  };
  window.addEventListener("pagehide", () => {
    pageHidden = true;
    pendingBeforeUnload = null;
    unload.abort();
  });
  window.addEventListener("pageshow", (event) => {
    if (event.persisted) {
      pageHidden = false;
      resetUnload();
    }
  });
  window.addEventListener("beforeunload", (event) => {
    const current = unload;
    pendingBeforeUnload = event;
    current.abort();
    for (const img of document.querySelectorAll<HTMLImageElement>(
      'img[src^="/api/"]',
    )) {
      if (!img.complete) img.removeAttribute("src");
    }
    window.setTimeout(() => {
      if (!pageHidden && unload === current && beforeUnloadPrompted(event)) {
        resetUnload();
      }
    }, 0);
  });
  // Mock-only: the mocks treat unauthenticated requests as anonymous, and a service worker
  // can't see the cookie header, so authenticate with a bearer token instead.
  // Like the cookie it stands in for, it never rides on a credentials:"omit" request.
  const realFetch = window.fetch.bind(window);
  // ?mock=signed-out (#2080): no token, so every request is anonymous.
  const signedOut =
    params.get("mock") === "signed-out" || params.get("as") === "signed-out";
  window.fetch = (input, init) => {
    if (
      !pageHidden &&
      unload.signal.aborted &&
      pendingBeforeUnload &&
      pendingBeforeUnload.eventPhase === Event.NONE &&
      beforeUnloadPrompted(pendingBeforeUnload)
    ) {
      resetUnload();
    }
    if (unload.signal.aborted) {
      return Promise.reject(
        new DOMException("The operation was aborted.", "AbortError"),
      );
    }
    // Explicit { signal: null } clears input.signal per Fetch/WebIDL;
    // omitted or undefined inherits input.signal when input is a Request.
    const callerSignal =
      init?.signal === null
        ? undefined
        : (init?.signal ??
          (input instanceof Request ? input.signal : undefined));
    const signal = callerSignal
      ? AbortSignal.any([callerSignal, unload.signal])
      : unload.signal;
    const req = new Request(input, { ...init, signal });
    if (!signedOut && req.credentials !== "omit")
      req.headers.set("Authorization", "Bearer mock");
    const ready = mswReady;
    if (!ready) return realFetch(req);
    return new Promise<Response>((resolve, reject) => {
      const abort = () =>
        reject(
          signal.reason !== undefined
            ? signal.reason
            : new DOMException("The operation was aborted.", "AbortError"),
        );
      if (signal.aborted) {
        abort();
        return;
      }
      signal.addEventListener("abort", abort, { once: true });
      ready.then(
        () => {
          signal.removeEventListener("abort", abort);
          if (signal.aborted) {
            abort();
            return;
          }
          realFetch(req).then(resolve, reject);
        },
        (err) => {
          signal.removeEventListener("abort", abort);
          reject(err);
        },
      );
    });
  };
  // The R.events socket; e2e drives it through window.__oaEvents.
  const events = createArtifactEvents();
  const urls: string[] = [];
  Object.assign(window, { __oaEvents: events, __oaEventsUrls: urls });
  // e2e: which URL each events socket used (embed must say embed=1).
  const seenUrls = ws
    .link("*/api/v1/artifacts/:id/events")
    .addEventListener("connection", ({ client }) => {
      urls.push(client.url.href);
    });
  const { copiedHostedParam, copyMockHandlers } = await import("./mockCopy");
  const hostedRaw =
    params.get("hosted") ?? copiedHostedParam(location.pathname);
  const mainHandlers = createHandlers({
    commentGuestShare:
      role === "guest"
        ? params.get("share") === "viewer"
          ? "viewer"
          : "commenter"
        : undefined,
    quotaExceeded,
    emailEnabled,
    plan: params.get("mock")?.startsWith("paid") ? "paid" : "free",
    // ?mock=newdoc (#1100): docs are on (New doc); ?mock=newdoc-gate: a free self-host.
    docs:
      params.get("docs") === "needs_paid"
        ? "needs_paid"
        : params.get("mock") === "newdoc" || params.get("mock") === "doc"
          ? "on"
          : params.get("mock") === "newdoc-gate"
            ? "needs_paid"
            : undefined,
    update,
    // ?hosted=1 (or tokens, see hostedParam.ts): the hosted M1 mocks.
    hosted: parseHostedParam(hostedRaw),
    // ?byok=connected|inactive|nostorage|fallback (#5711): initial BYOK mock state.
    byok: (() => {
      const b = params.get("byok");
      if (!b) return undefined;
      if (b === "connected" || b === "fallback") {
        return {
          configured: true,
          revision: 1,
          provider: "anthropic" as const,
          endpoint: "https://api.anthropic.com/v1",
          model: "claude-sonnet-5-6",
          keyLast4: "7K2M",
          fallbackToOaCredits: b === "fallback",
          updatedAt: new Date().toISOString(),
          storageReady: true,
        };
      }
      if (b === "inactive") {
        return {
          configured: true,
          revision: 1,
          provider: "anthropic" as const,
          endpoint: "https://api.anthropic.com/v1",
          model: "claude-sonnet-5-6",
          keyLast4: "7K2M",
          fallbackToOaCredits: false,
          updatedAt: new Date().toISOString(),
          storageReady: true,
          eligibilityOverride: "plan_inactive" as const,
        };
      }
      if (b === "nostorage") {
        return { storageReady: false };
      }
      if (b === "conflict") {
        return {
          configured: true,
          revision: 1,
          provider: "anthropic" as const,
          endpoint: "https://api.anthropic.com/v1",
          model: "claude-sonnet-5-6",
          keyLast4: "7K2M",
          fallbackToOaCredits: false,
          updatedAt: new Date().toISOString(),
          storageReady: true,
          failNext: "conflict" as const,
        };
      }
      return undefined;
    })(),
    events,
    // ?mock=welcome (#2287): Welcome is seeded and named by the onboarding state.
    // &ticks=connect,name,publish,mention,ask (or stalled) sets how far it is; &opened=1 skips the first-open redirect; &bus=0 hides name and mention (never connected the bus).
    welcome:
      params.get("mock") === "welcome"
        ? {
            agentConnected: params.get("ticks")?.includes("connect"),
            published: params.get("ticks")?.includes("publish"),
            commented: params.get("ticks")?.includes("comment"),
            named: params.get("ticks")?.includes("name"),
            mentionReplied: params.get("ticks")?.includes("mention"),
            mentionStalled: params.get("ticks")?.includes("stalled"),
            askAnswered: params.get("ticks")?.includes("ask"),
            opened: params.get("opened") === "1",
            // #2632: &teammate=1 ticks the optional sixth step.
            teamStep: params.get("teammate") === "1",
            invitedBy: "Bob Builder",
            // #2890: &bus=0 is a chat-only person (never connected the bus): three steps.
            bus: params.get("bus") !== "0",
            // #2953: &commentstep=1: the server sends firstComment, so "Comment on a page" shows (done with ticks=comment).
            commentStep: params.get("commentstep") === "1",
          }
        : false,
    // ?mock=asks (#1535): the "Landing page" artifact carries two asks.
    // &asks=1: the same asks with another mock (e.g. ?mock=doc, #1100).
    optionPicture: params.get("optionPicture") === "1",
    // ?mock=asks&pictured=1 (#3804): the pictured ask cards of the Pictures in Comments mock.
    picturedAsks: params.get("pictured") === "1",
    picturedViewer: params.get("pv") ?? undefined,
    commentAsks:
      params.get("mock") === "asks" ||
      params.get("mock") === "own-words" ||
      params.get("mock") === "askslots" ||
      params.get("asks") === "1",
    // ?mock=askslots (#2426 B): asks in the page's data-oa-ask slots (the page is dev/mock-askslots.html).
    askSlots: params.get("mock") === "askslots",
    // ?mock=deciders (#2381): asks in each decider state.
    commentDeciders:
      params.get("mock") === "deciders" ||
      params.get("matrix") === "1" ||
      params.get("deciders") === "1",
    commentPass:
      params.get("mock") === "pass-on"
        ? params.has("overflow")
          ? "overflow"
          : "short"
        : undefined,
    commentMatrix: params.get("matrix") === "1",
    commentBarsAs: params.get("barsas") ?? undefined,
    // &signoff=waiting (#3798): also the "everyone signs off: waiting" card.
    commentSignoffWaiting:
      params.get("signoff") === "waiting" ||
      params.get("signoff") === "viewers",
    // &signoff=viewers (#3798 audit): the sign-off card as each viewer sees it.
    commentSignoffViewers: params.get("signoff") === "viewers",
    // &flags=design.enabled (#3947): runtime feature flags in Me.flags.
    flags: parseFlagOverrides(params.get("flags") ?? undefined),
    // &folders=1 (#1499): seed demo folders in mock mode (demo data stays opt-in).
    seedFolders: params.get("folders") === "1",
    // #5948 (with &flags=agents.hosted_ai,ai.library_thread): the thread's states.
    libraryThread: {
      state: params.get("thread") ?? undefined,
      fail: params.get("threadfail") ?? undefined,
    },
    // #4336: Settings > Experimental's Always-on limit; &memlimit=10000 a
    // stored override, &memusage=14200 the usage, &memceiling=150000 the
    // install ceiling, &memfail=1 every limit save refused, &memhold=1 every
    // save held.
    // &ea=design.enabled (#4308): the workspace's own Early Access opt-ins.
    ...(params.has("ea") && {
      earlyAccess: { enabled: (params.get("ea") ?? "").split(",") as never },
    }),
    memoryAlwaysOn: {
      ...(params.has("memlimit") && {
        override: Number(params.get("memlimit")),
      }),
      ...(params.has("memusage") && {
        usageChars: Number(params.get("memusage")),
      }),
      ...(params.has("memceiling") && {
        ceiling: Number(params.get("memceiling")),
      }),
      failPatch: params.get("memfail") === "1",
      holdPatch: params.get("memhold") === "1",
    },
    // ?mock=decisions (#2381 S2): decided asks for the Decisions tab.
    commentDecisions: params.get("mock") === "decisions",
    // ?mock=inbox-decisions (#4358): 84 seeded rows for past decision searches;
    // ?mock=inbox-decisions-503 fails its list call to show the retry state.
    ...(params.get("mock") === "inbox-decisions" && {
      inboxDecisions: "seed" as const,
    }),
    ...(params.get("mock") === "inbox-decisions-503" && {
      inboxDecisions: "fail" as const,
    }),
    // ?mock=withdrawn (#2511): asks in each withdrawn state.
    commentWithdrawn: params.get("mock") === "withdrawn",
    // ?mock=agents (#1822): agent-authored comments, linked and not.
    commentAgents: params.get("mock") === "agents",
    // ?mock=pins and ?mock=pins-pdf (#2019): the "Landing page" is an image (or a pdf) with pins on it.
    commentPins:
      params.get("mock") === "pins"
        ? "image"
        : params.get("mock") === "pins-pdf"
          ? "pdf"
          : undefined,
    // ?mock=markdown (#2338): agent comments with markdown and a hostile one.
    commentMarkdown: params.get("mock") === "markdown",
    // ?mock=signed-out (#2080): a signed-out viewer on the public "Landing page", where only signed-in people may comment.
    commentersSignedIn:
      params.get("mock") === "signed-out" || params.get("as") === "signed-out",
    // ?mock=bus (#1293): the bus is on, with machines and agents.
    bus: params.get("mock") === "bus" || forYouVariant(params) === "handover",
    awayName: params.get("mock") === "bus" && params.has("awayName"),
    handoverAfter:
      params.get("mock") === "bus" && params.get("handover") === "after",
    // ?mock=foryou (#2512, PROVISIONAL contract): the bell and For you, with Design's
    // examples; &foryou=calm (nothing needs you), empty (first time), back (back from Later) or error (the list fails).
    forYou: forYouVariant(params),
    // ?mock=foryou&foryou=held or ?mock=agent-asks (#2577): a held request, the switch and the "listens to" list.
    agentAsks: agentAsksOn(params),
    // ?mock=github | github-ready | github-writable (#2619): Settings > Integrations preview states.
    github:
      params.get("mock") === "github"
        ? {
            app: {
              configured: true,
              readReady: false,
              appId: "421098",
              slug: "acme-oa-reader",
              permissionsOk: false,
              permissionsError: null,
              permissionsCheckedAt: null,
              hasPrivateKey: false,
            },
            repos: [
              {
                repo: "acme/core",
                visibility: "private",
                installationId: 77001122,
                suspendedAt: null,
                allowedUserIds: [fixtures.me.user.id],
                insiderLogins: ["ada-dev", "dependabot[bot]"],
                createdAt: new Date(Date.now() - 2 * 86_400_000).toISOString(),
                updatedAt: new Date(Date.now() - 3600_000).toISOString(),
              },
            ],
          }
        : params.get("mock") === "github-ready"
          ? {
              app: {
                configured: true,
                readReady: true,
                appId: "421098",
                slug: "acme-oa-reader",
                permissionsOk: true,
                permissionsError: null,
                permissionsCheckedAt: new Date(
                  Date.now() - 12 * 60_000,
                ).toISOString(),
                hasPrivateKey: true,
              },
              repos: [
                {
                  repo: "acme/core",
                  visibility: "private",
                  installationId: 77001122,
                  suspendedAt: null,
                  allowedUserIds: [fixtures.me.user.id],
                  insiderLogins: ["ada-dev", "dependabot[bot]"],
                  createdAt: new Date(
                    Date.now() - 5 * 86_400_000,
                  ).toISOString(),
                  updatedAt: new Date(Date.now() - 3600_000).toISOString(),
                },
                {
                  repo: "acme/docs",
                  visibility: "public",
                  installationId: 77001122,
                  suspendedAt: null,
                  allowedUserIds: [],
                  insiderLogins: [],
                  createdAt: new Date(
                    Date.now() - 3 * 86_400_000,
                  ).toISOString(),
                  updatedAt: new Date(Date.now() - 7200_000).toISOString(),
                },
              ],
            }
          : params.get("mock") === "github-writable"
            ? {
                app: {
                  configured: true,
                  readReady: false,
                  appId: "421098",
                  slug: "acme-oa-reader",
                  permissionsOk: false,
                  permissionsError: "writable_permissions",
                  permissionsCheckedAt: new Date(
                    Date.now() - 60_000,
                  ).toISOString(),
                  hasPrivateKey: true,
                },
                repos: [],
              }
            : undefined,
  });
  // e2e (#1100): window.__oaDocVersion makes the doc's GET answer that
  // currentVersion, so a test can watch the version pill tick after the room
  // says a version was saved.
  if (isDocMock) {
    const docId = fixtures.artifacts[0]?.id;
    extra.push(
      http.get(`*/api/v1/artifacts/${docId}`, async ({ request }) => {
        const res = await getResponse(mainHandlers, request);
        if (!res) return undefined;
        const body = (await res.json()) as {
          currentVersion: number;
          access?: string;
          shareRole?: string;
          can?: Record<string, boolean>;
        };
        const v = (window as unknown as { __oaDocVersion?: number })
          .__oaDocVersion;
        const next = {
          ...body,
          ...(v ? { currentVersion: v } : {}),
          ...(docMock === "doc-commenter"
            ? {
                access: "viewer",
                shareRole: "commenter",
                can: { ...(body.can ?? {}), edit: false, comment: true },
              }
            : docMock === "doc-viewer"
              ? {
                  access: "viewer",
                  shareRole: "viewer",
                  can: { ...(body.can ?? {}), edit: false, comment: false },
                }
              : {}),
        };
        return HttpResponse.json(next);
      }),
      // e2e (#1100): a doc restore also reaches the local doc room, which
      // applies it for every open editor, as the real room does.
      http.post(
        "*/api/v1/artifacts/:id/doc/versions/:v/restore",
        async ({ request, params }) => {
          const res = await getResponse(mainHandlers, request);
          if (!res?.ok) return res;
          const { version } = (await res.clone().json()) as {
            version: number;
          };
          const ws =
            (window as unknown as { __OA_DOC_WS?: string }).__OA_DOC_WS ||
            import.meta.env.VITE_DOC_WS ||
            "ws://localhost:1235";
          await fetch(
            `${ws.replace(/^ws/, "http")}/restore/${params.v}?version=${version}`,
            { method: "POST" },
          ).catch(() => {});
          return res;
        },
      ),
      // e2e (#4142): &agents=none simulates empty-bus state (zero live oa-bus agents).
      ...(params.get("agents") === "none"
        ? [
            http.get("*/api/v1/artifacts/:id/agents", () =>
              HttpResponse.json([]),
            ),
          ]
        : []),
      // e2e (#1100): window.__oaMe401 makes /me answer 401, as once the
      // session has ended, so the doc room's sign-in check sees it.
      http.get("*/api/v1/me", () =>
        (window as unknown as { __oaMe401?: boolean }).__oaMe401
          ? HttpResponse.json(
              { error: { code: "unauthorized", message: "Sign in" } },
              { status: 401 },
            )
          : undefined,
      ),
    );
  }
  // &share=workspace-only (#2590): every share answers that the
  // address can open it only if it's a Google account.
  if (params.get("share") === "workspace-only")
    extra.push(
      http.put("*/api/v1/artifacts/:id/shares", async ({ request }) => {
        const res = await getResponse(mainHandlers, request);
        if (!res?.ok) return res;
        const body = (await res.json()) as Record<string, unknown>;
        return HttpResponse.json({
          ...body,
          recipient: { canSignIn: false, reason: "workspace_only" },
        });
      }),
    );
  // &notEmailed=member_limit|instance_limit|limit|skipped|sender_paused
  // (#2620, #2649, #2741): every share is saved without an email, for that
  // reason. &pausedUntil=<ISO> goes with sender_paused.
  const notEmailed = params.get("notEmailed");
  const pausedUntil = params.get("pausedUntil");
  if (notEmailed)
    extra.push(
      http.put("*/api/v1/artifacts/:id/shares", async ({ request }) => {
        const res = await getResponse(mainHandlers, request);
        if (!res?.ok) return res;
        const body = (await res.json()) as Record<string, unknown>;
        return HttpResponse.json({
          ...body,
          emailed: false,
          notEmailed,
          ...(pausedUntil ? { pausedUntil } : {}),
        });
      }),
    );
  // #2590 G2 (PROVISIONAL): ?glink=1 stands for the oa_glink cookie of a
  // guest Google turned away (sam@partner.org); without it, /auth/code/link
  // answers 404.
  const { codeLinkHandlers } = await import("./mockCodeLink");
  extra.push(
    ...codeLinkHandlers(
      params.get("glink") === "1" ? "sam@partner.org" : null,
      () => mainHandlers,
    ),
  );
  if (params.get("mock") === "foryou") {
    const { pushSwitchHandlers } = await import("./mockPushSwitches");
    extra.push(...pushSwitchHandlers(() => mainHandlers));
  }
  // #2508: pictures in comments.
  const pics = (await import("./mockPictures")).pictureHandlers(
    mainHandlers,
    params,
  );
  // Person @mentions (mock only), in front of the picture handlers.
  extra.push(
    ...(await import("./mockMentionPeople")).mentionPeopleHandlers([
      ...pics,
      ...mainHandlers,
    ]),
    ...pics,
  );
  // ?mock=own-words, "Something else" with a typed answer.
  if (params.get("mock") === "own-words" || params.get("ownwords") === "1")
    extra.unshift(
      ...(await import("./mockOwnWords")).ownWordsHandlers([
        ...pics,
        ...mainHandlers,
      ]),
    );
  // ?viewers=1 (#3796 viewer matrix): one ask per viewer and state, read-only.
  if (params.get("viewers") === "1")
    extra.unshift(
      ...(await import("./mockViewers")).viewersHandlers([
        ...extra,
        ...mainHandlers,
      ]),
    );
  // The default team: none (the agent-asks mock below, unshifted ahead of it, lists them).
  extra.unshift((await import("./mockTeammates")).emptyTeammatesHandler());
  // #2577 s2 (mock): teammates, memberId on shares, the first-setup question (&asked=1: already answered).
  if (agentAsksOn(params))
    extra.unshift(
      ...(await import("./mockTeammates")).teammatesHandlers(mainHandlers, {
        asked: params.get("asked") === "1",
      }),
    );
  extra.unshift(...copyMockHandlers(mainHandlers, hostedRaw));
  // #1910: &waiting=1 carries the waiting fields.
  extra.unshift(
    ...(await import("./mockWaiting")).waitingHandlers(mainHandlers, params),
  );
  // #3095: &hold=comments holds the first comments fetch until the test releases it.
  extra.unshift(
    ...(await import("./mockHold")).holdHandlers(
      [...extra, ...mainHandlers],
      params,
    ),
  );
  // ?mock=askslots (#2426 B): the Landing page loads a real page from this dev server, with the runtime and three data-oa-ask slots.
  // A frame must be on another origin, so the page is served from the other loopback name (localhost <-> 127.0.0.1).
  if (params.get("mock") === "askslots") {
    const other = location.origin.includes("localhost")
      ? location.origin.replace("localhost", "127.0.0.1")
      : location.origin.replace("127.0.0.1", "localhost");
    extra.push(
      http.get("*/api/v1/artifacts/:id/content-url", ({ params: p }) =>
        HttpResponse.json({
          url: `${other}/mock-askslots.html?id=${String(p.id)}`,
          version: 1,
          expiresAt: null,
        }),
      ),
    );
  }
  // Native <img> requests (such as artifact thumbnails) bypass window.fetch,
  // so attach the mock bearer token here when signed in (never on credentials:"omit").
  extra.push(
    ...(await import("./mockThumbnail")).thumbnailAuthHandlers(
      mainHandlers,
      signedOut,
    ),
  );
  // #6108: per-member Assistant personalization mock handlers (404 when flag off).
  extra.unshift(
    ...(
      await import("./mockAssistantPersonalization")
    ).assistantPersonalizationHandlers(
      mainHandlers,
      params,
      parseFlagOverrides(params.get("flags") ?? undefined) as Record<
        string,
        boolean
      >,
    ),
  );
  worker = setupWorker(...extra, ...mainHandlers, ...events.handlers, seenUrls);
  await worker.start(startOptions);
  workerStarted = true;
}

await startMocks();
const queryClient = makeQueryClient();
// Framed: stay on the /a/<id>/full we booted on (any other route renders the
// not-public panel, and stays there).
if (isEmbed()) lockToPath(router, location.pathname);
else installAssistantIdentitySync(queryClient);

const el = document.getElementById("root");
if (!el) throw new Error("missing #root");
const app = (
  <QueryClientProvider client={queryClient}>
    <RouterProvider router={router} />
    {/* Keep the recovery action available even if a lazy route fails. */}
    <StaleTabNotice history={router.history} />
  </QueryClientProvider>
);
// ?strict=off (mock mode only): render without StrictMode, so an e2e can tell
// what the dev build's double mount does from what a production build does.
const strictOff =
  import.meta.env.VITE_MOCK === "1" &&
  new URLSearchParams(location.search).get("strict") === "off";
createRoot(el).render(strictOff ? app : <StrictMode>{app}</StrictMode>);
