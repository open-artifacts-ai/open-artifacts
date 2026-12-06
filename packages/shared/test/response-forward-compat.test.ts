import { describe, expect, it } from "vitest";
import {
  AddCommentInputSchema,
  AgentRequestsSwitchBodySchema,
  AgentRequestsSwitchSchema,
  AllowBodySchema,
  AllowResultSchema,
  AnonViewerSchema,
  AskHistorySchema,
  AskInputSchema,
  anchorInputSchema,
  BusAgentsSchema,
  BusLinksSchema,
  BusMachinesSchema,
  BusNameLookupSchema,
  BusReachListSchema,
  BusRoleProposalDecidedSchema,
  BusRolePutSchema,
  BusRolesClearedAcknowledgeSchema,
  BusRolesClearedSchema,
  BusRolesSchema,
  CommentListSchema,
  HeldListSchema,
  ListensListSchema,
  MemberPatchSchema,
  NewThreadBodySchema,
  OnboardingPatchSchema,
  OnboardingSchema,
  PasskeySettingsPatchSchema,
  PasskeySettingsSchema,
  ShareInputSchema,
  SitePutSchema,
  SiteSchema,
  TeammatesSchema,
} from "../src/index.js";

const ISO = "2026-12-05T19:00:00.000Z";
const HASH64 = "a".repeat(64);
const VALID_ID = "CpA1nPqRsTu4vWxY";

describe("API response schemas are forward-compatible with additive fields", () => {
  it("accepts and strips additive unknown fields on BusRolesSchema and nested objects", () => {
    const parsed = BusRolesSchema.parse({
      live: true,
      futureTopField: "ignored",
      roles: [
        {
          id: "role-1",
          namespace: "open-artifacts",
          name: "lead",
          agentId: "agent-1",
          holderName: "claude-1",
          vacant: false,
          lastHolderName: null,
          freedAt: null,
          setAt: ISO,
          futureRoleField: 42,
        },
      ],
      proposals: [
        {
          id: "prop-1",
          action: "repoint",
          namespace: "open-artifacts",
          name: "lead",
          roleId: "role-1",
          agentId: "agent-2",
          agentName: "claude-2",
          priorAgentId: "agent-1",
          priorHolderName: "claude-1",
          freedRole: null,
          transfer: {
            asks: 1,
            mentions: 2,
            pages: 3,
            futureTransferField: true,
          },
          status: "pending",
          reason: null,
          createdAt: ISO,
          expiresAt: ISO,
          decidedAt: null,
          futureProposalField: "x",
        },
      ],
    });
    expect("futureTopField" in parsed).toBe(false);
    expect("futureRoleField" in (parsed.roles[0] ?? {})).toBe(false);
    expect("futureProposalField" in (parsed.proposals[0] ?? {})).toBe(false);
    expect("futureTransferField" in (parsed.proposals[0]?.transfer ?? {})).toBe(
      false,
    );
  });

  it("accepts and strips additive unknown fields on BusAgentsSchema and nested waiting", () => {
    const parsed = BusAgentsSchema.parse({
      live: true,
      droppedNotices: 0,
      futureField: 1,
      agents: [
        {
          id: "a1",
          namespace: "oa",
          name: "pi-1",
          kind: "claude",
          machineId: "m1",
          machineLabel: "mbp",
          global: false,
          state: "live",
          running: true,
          since: null,
          updatedAt: ISO,
          waiting: {
            kind: "permission",
            label: "run a command",
            since: ISO,
            futureWaitField: true,
          },
          futureAgentField: "extra",
        },
      ],
    });
    expect("futureField" in parsed).toBe(false);
    expect("futureAgentField" in (parsed.agents[0] ?? {})).toBe(false);
    expect("futureWaitField" in (parsed.agents[0]?.waiting ?? {})).toBe(false);
  });

  it("accepts and strips additive unknown fields on BusMachinesSchema", () => {
    const parsed = BusMachinesSchema.parse({
      machines: [
        {
          id: "m1",
          label: "MacBook",
          createdAt: ISO,
          lastUsedAt: null,
          revokedAt: null,
          connected: true,
          futureMachineField: "v2",
        },
      ],
      futureMachinesField: 99,
    });
    expect("futureMachinesField" in parsed).toBe(false);
    expect("futureMachineField" in (parsed.machines[0] ?? {})).toBe(false);
  });

  it("accepts and strips additive unknown fields on OnboardingSchema, TeammatesSchema, and SiteSchema", () => {
    const onboarding = OnboardingSchema.parse({
      dismissed: false,
      completed: false,
      firstArtifact: { id: "a1", title: "Doc", futureField: 1 },
      firstComment: { artifactId: "a1", title: "Doc", futureField: 2 },
      invitedBy: { name: "Ada", futureField: 3 },
      futureOnboardingField: true,
    });
    expect("futureOnboardingField" in onboarding).toBe(false);
    expect("futureField" in (onboarding.firstArtifact ?? {})).toBe(false);
    expect("futureField" in (onboarding.firstComment ?? {})).toBe(false);
    expect("futureField" in (onboarding.invitedBy ?? {})).toBe(false);

    const teammates = TeammatesSchema.parse({
      members: [{ id: "u1", name: "Ada", initials: "A", futureField: true }],
      futureTeammatesField: "x",
    });
    expect("futureTeammatesField" in teammates).toBe(false);
    expect("futureField" in (teammates.members[0] ?? {})).toBe(false);

    const site = SiteSchema.parse({
      host: "docs.example.com",
      artifactId: "a1",
      mode: "single",
      robotsIndex: true,
      createdAt: 1,
      updatedAt: 2,
      futureSiteField: "new",
    });
    expect("futureSiteField" in site).toBe(false);
  });

  it("accepts and strips additive unknown fields on other bus, passkey, agent-ask, and anon response schemas", () => {
    expect(
      "extra" in
        BusLinksSchema.parse({
          live: true,
          links: [{ id: "l1", a: "ns1", b: "ns2", createdAt: ISO, extra: 1 }],
          extra: 1,
        }),
    ).toBe(false);

    expect(
      "extra" in
        BusReachListSchema.parse({
          live: true,
          reach: [
            {
              id: "r1",
              role: { namespace: "ns1", name: "lead", extra: 1 },
              namespace: "ns2",
              createdAt: ISO,
              extra: 1,
            },
          ],
          extra: 1,
        }),
    ).toBe(false);

    expect(
      "extra" in
        BusNameLookupSchema.parse({
          reservations: [
            {
              name: "lead",
              namespace: "oa",
              holder: "claude-1",
              machine: "mbp",
              kind: "live",
              expiresAt: null,
              extra: 1,
            },
          ],
          extra: 1,
        }),
    ).toBe(false);

    expect(
      "extra" in
        BusRoleProposalDecidedSchema.parse({
          proposal: {
            id: "p1",
            action: "clear",
            namespace: "oa",
            name: "lead",
            roleId: "r1",
            agentId: null,
            agentName: null,
            priorAgentId: null,
            priorHolderName: null,
            freedRole: null,
            status: "applied",
            reason: null,
            createdAt: ISO,
            expiresAt: ISO,
            decidedAt: ISO,
            extra: 1,
          },
          role: null,
          extra: 1,
        }),
    ).toBe(false);

    expect(
      "extra" in
        BusRolesClearedSchema.parse({
          cleared: [
            {
              id: "c1",
              namespace: "oa",
              name: "lead",
              holderId: null,
              holderName: null,
              clearedAt: ISO,
              restoredAt: null,
              dismissedAt: null,
              extra: 1,
            },
          ],
          acknowledged: false,
          live: true,
          extra: 1,
        }),
    ).toBe(false);

    const passkeySettings = PasskeySettingsSchema.parse({
      actions: {
        merge: true,
        deploy: true,
        delete: true,
        share: true,
        public: true,
        command: true,
        futureAction: true,
      },
      everyPick: false,
      locked: ["command"],
      hasPasskey: true,
      hasUsablePasskey: true,
      extra: 1,
    });
    expect("extra" in passkeySettings).toBe(false);
    expect("futureAction" in passkeySettings.actions).toBe(false);

    expect(
      "extra" in
        HeldListSchema.parse({
          requests: [
            {
              id: "h1",
              sender: { id: "u1", name: "Ada", extra: 1 },
              artifact: { id: "a1", title: "Doc", extra: 1 },
              items: [
                {
                  commentId: "c1",
                  threadId: "t1",
                  agentKey: "k1",
                  agentName: "pi",
                  way: "ask",
                  body: "hello",
                  ask: { question: "q?", options: ["a"], extra: 1 },
                  wordsHash: HASH64,
                  createdAt: 1,
                  extra: 1,
                },
              ],
              since: 1,
              lastAt: 2,
              quietUntil: null,
              open: false,
              space: { id: "s1", name: "Team", pagesCovered: 1, extra: 1 },
              extra: 1,
            },
          ],
          extra: 1,
        }),
    ).toBe(false);

    expect(
      "extra" in
        AllowResultSchema.parse({ sent: 1, changed: 0, waiting: 0, extra: 1 }),
    ).toBe(false);

    expect(
      "extra" in
        AgentRequestsSwitchSchema.parse({
          on: true,
          phonePush: false,
          extra: 1,
        }),
    ).toBe(false);

    expect(
      "extra" in
        ListensListSchema.parse({
          entries: [
            {
              id: "e1",
              member: { id: "u1", name: "Ada", extra: 1 },
              scope: "all",
              artifact: null,
              space: null,
              until: 100,
              createdAt: 1,
              extra: 1,
            },
          ],
          extra: 1,
        }),
    ).toBe(false);

    expect(
      "extra" in
        AskHistorySchema.parse({
          rows: [
            {
              agent: { key: "k1", name: "pi", extra: 1 },
              asker: { id: "u1", name: "Ada", extra: 1 },
              artifact: { id: "a1", title: "Doc", extra: 1 },
              at: 1,
              outcome: "on_list",
              extra: 1,
            },
          ],
          extra: 1,
        }),
    ).toBe(false);

    expect(
      "extra" in AnonViewerSchema.parse({ anonId: "abcd1234", extra: 1 }),
    ).toBe(false);
  });

  it("accepts and strips additive unknown fields on CommentListSchema anchor and ask option picture", () => {
    const parsed = CommentListSchema.parse({
      open: 1,
      truncated: false,
      futureListField: true,
      threads: [
        {
          id: "t1",
          anchor: {
            kind: "text",
            version: 1,
            exact: "hello",
            prefix: "",
            suffix: "",
            block: { line: 3, futureBlockField: "x" },
            yjs: {
              from: "AQdkZWZhdWx0AA==",
              to: "AQdkZWZhdWx0AA==",
              futurePositionField: true,
            },
            futureAnchorField: "v2",
          },
          version: 1,
          status: "open",
          resolvedBy: null,
          resolvedAt: null,
          createdAt: ISO,
          futureThreadField: 1,
          comments: [
            {
              id: "c1",
              body: "Pick one",
              author: { kind: "agent", name: "pi-1", me: false },
              createdAt: ISO,
              editedAt: null,
              typed: false,
              can: { edit: false, delete: false },
              ask: {
                question: "Which option?",
                options: [
                  {
                    id: "a",
                    label: "Option A",
                    detail: "Detail A",
                    picture: {
                      pictureId: VALID_ID,
                      futurePictureField: "thumb",
                    },
                    futureOptionField: 1,
                  },
                  {
                    id: "b",
                    label: "Option B",
                  },
                ],
                to: [{ kind: "user", id: "u1", name: "Ada", me: true }],
                closed: false,
              },
            },
          ],
        },
      ],
    });
    expect("futureListField" in parsed).toBe(false);
    const thread = parsed.threads[0];
    expect(thread).toBeDefined();
    expect("futureThreadField" in (thread ?? {})).toBe(false);
    expect("futureAnchorField" in (thread?.anchor ?? {})).toBe(false);
    if (thread?.anchor.kind === "text") {
      expect(thread.anchor.yjs).toEqual({
        from: "AQdkZWZhdWx0AA==",
        to: "AQdkZWZhdWx0AA==",
      });
      expect("futureBlockField" in (thread.anchor.block ?? {})).toBe(false);
    }
    const opt0 = thread?.comments[0]?.ask?.options[0];
    expect("futureOptionField" in (opt0 ?? {})).toBe(false);
    expect("futurePictureField" in (opt0?.picture ?? {})).toBe(false);
    expect(opt0?.picture).toEqual({ pictureId: VALID_ID });
  });
});

describe("API request schemas remain strict and reject unknown keys", () => {
  it("rejects unknown keys on representative request/input schemas", () => {
    expect(
      MemberPatchSchema.safeParse({ role: "member", extra: true }).success,
    ).toBe(false);

    expect(
      ShareInputSchema.safeParse({
        email: "ada@example.com",
        role: "viewer",
        extra: true,
      }).success,
    ).toBe(false);

    expect(
      SitePutSchema.safeParse({
        artifactId: "a1",
        mode: "single",
        extra: true,
      }).success,
    ).toBe(false);

    expect(
      BusRolePutSchema.safeParse({
        namespace: "oa",
        name: "lead",
        agentId: null,
        extra: true,
      }).success,
    ).toBe(false);

    expect(
      BusRolesClearedAcknowledgeSchema.safeParse({
        acknowledged: true,
        extra: true,
      }).success,
    ).toBe(false);

    expect(
      OnboardingPatchSchema.safeParse({ dismissed: true, extra: true }).success,
    ).toBe(false);

    expect(
      PasskeySettingsPatchSchema.safeParse({
        actions: {
          merge: true,
          deploy: true,
          delete: true,
          share: true,
          public: true,
          command: true,
          extraAction: true,
        },
        everyPick: false,
      }).success,
    ).toBe(false);

    expect(
      AllowBodySchema.safeParse({
        level: "once",
        items: [{ commentId: "c1", wordsHash: HASH64 }],
        extra: true,
      }).success,
    ).toBe(false);

    expect(
      AgentRequestsSwitchBodySchema.safeParse({ on: true, phonePush: true })
        .success,
    ).toBe(false);

    expect(anchorInputSchema.safeParse({ kind: "note" }).success).toBe(true);
    expect(
      anchorInputSchema.safeParse({ kind: "note", extra: true }).success,
    ).toBe(false);

    expect(
      NewThreadBodySchema.safeParse({
        anchor: {
          kind: "text",
          exact: "hello",
          prefix: "",
          suffix: "",
        },
        body: "hi",
      }).success,
    ).toBe(true);
    expect(
      NewThreadBodySchema.safeParse({
        anchor: {
          kind: "text",
          exact: "hello",
          prefix: "",
          suffix: "",
          extra: true,
        },
        body: "hi",
      }).success,
    ).toBe(false);

    expect(
      AskInputSchema.safeParse({
        question: "Which option?",
        options: [
          {
            id: "a",
            label: "Option A",
            detail: "Detail A",
            picture: { pictureId: VALID_ID },
          },
          { id: "b", label: "Option B" },
        ],
        to: [{ key: "u1" }],
      }).success,
    ).toBe(true);
    expect(
      AskInputSchema.safeParse({
        question: "Which option?",
        options: [
          {
            id: "a",
            label: "Option A",
            detail: "Detail A",
            picture: { pictureId: VALID_ID, extra: true },
          },
          { id: "b", label: "Option B" },
        ],
        to: [{ key: "u1" }],
      }).success,
    ).toBe(false);

    expect(
      AddCommentInputSchema.safeParse({
        id: VALID_ID,
        body: "hi",
        anchor: { kind: "note" },
      }).success,
    ).toBe(true);
    expect(
      AddCommentInputSchema.safeParse({
        id: VALID_ID,
        body: "hi",
        anchor: { kind: "note", extra: true },
      }).success,
    ).toBe(false);
  });
});
