// Referral invite fixtures (open-artifacts-cloud#862 Slice 3), the states the
// Design of Record zM5vcdAGCiDCTQP8 draws: partial (its "Active" toggle),
// empty, all six used, and earned months both banked and used.
import type { ReferralInvite, ReferralsView } from "../referrals.js";

const day = (d: number) => new Date(Date.UTC(2026, 11, d)).toISOString();
const link = (code: string) => `https://open-artifacts.com/i/${code}`;

const invite = (
  code: string,
  over: Partial<ReferralInvite>,
): ReferralInvite => ({
  code,
  sentTo: null,
  joinedAs: null,
  state: "unused",
  event: null,
  createdAt: day(1),
  joinedAt: null,
  earnedAt: null,
  link: link(code),
  ...over,
});

/** 0 of 6: nothing sent yet. */
export const REFERRALS_EMPTY: ReferralsView = {
  quota: { max: 6, used: 0, left: 6 },
  invites: [],
  credits: [],
};

/** The DoR's "Active" state: two earned, one pending first step, one emailed and unused, one link, one revoked. */
export const REFERRALS_PARTIAL: ReferralsView = {
  quota: { max: 6, used: 5, left: 1 },
  invites: [
    invite("OA-7K4M-9P2Q", { createdAt: day(6) }),
    invite("OA-3HD2-QQ81", { sentTo: "ana@studio.io", createdAt: day(3) }),
    invite("OA-KC88-2LMN", {
      joinedAs: "kai.chen@hey.com",
      state: "joined",
      createdAt: day(2),
      joinedAt: day(5),
    }),
    invite("OA-SR42-7XYB", {
      sentTo: "sam@rivera.dev",
      joinedAs: "sam@rivera.dev",
      state: "earned",
      event: "published_artifact",
      createdAt: day(1),
      joinedAt: day(4),
      earnedAt: day(4),
    }),
    invite("OA-ML19-4TTW", {
      joinedAs: "maya.lin@gmail.com",
      state: "earned",
      event: "connected_agent",
      createdAt: new Date(Date.UTC(2026, 10, 25)).toISOString(),
      joinedAt: new Date(Date.UTC(2026, 10, 28)).toISOString(),
      earnedAt: new Date(Date.UTC(2026, 10, 28)).toISOString(),
    }),
    invite("OA-OLD0-0000", {
      sentTo: "old@example.com",
      state: "revoked",
      createdAt: new Date(Date.UTC(2026, 10, 20)).toISOString(),
    }),
  ],
  credits: [
    {
      id: "2",
      status: "banked",
      amountCents: 100,
      earnedAt: day(4),
      who: "sam@rivera.dev",
      event: "published_artifact",
    },
    {
      id: "1",
      status: "banked",
      amountCents: 100,
      earnedAt: new Date(Date.UTC(2026, 10, 28)).toISOString(),
      who: "maya.lin@gmail.com",
      event: "connected_agent",
    },
  ],
};

/** The DoR's "All 6 used": five earned (one already applied), one pending. */
export const REFERRALS_MAXED: ReferralsView = {
  quota: { max: 6, used: 6, left: 0 },
  invites: [
    ["OA-PN66-0006", "priya.nair@hey.com", "joined", 8],
    ["OA-DP55-0005", "devon@park.io", "earned", 7],
    ["OA-AM44-0004", "ana@studio.io", "earned", 6],
    ["OA-KC33-0003", "kai.chen@hey.com", "earned", 5],
    ["OA-SR22-0002", "sam@rivera.dev", "earned", 4],
    ["OA-ML11-0001", "maya.lin@gmail.com", "earned", 3],
  ].map(([code, who, state, d]) =>
    invite(code as string, {
      joinedAs: who as string,
      state: state as "joined" | "earned",
      event:
        state === "earned"
          ? (d as number) % 2
            ? "published_artifact"
            : "connected_agent"
          : null,
      createdAt: day(1),
      joinedAt: day(d as number),
      earnedAt: state === "earned" ? day(d as number) : null,
    }),
  ),
  credits: [7, 6, 5, 4, 3].map((d, i) => ({
    id: String(10 - i),
    status: d === 3 ? ("applied" as const) : ("banked" as const),
    amountCents: 100,
    earnedAt: day(d),
    who:
      [
        "devon@park.io",
        "ana@studio.io",
        "kai.chen@hey.com",
        "sam@rivera.dev",
        "maya.lin@gmail.com",
      ][i] ?? null,
    event: d % 2 ? "published_artifact" : "connected_agent",
  })),
};
