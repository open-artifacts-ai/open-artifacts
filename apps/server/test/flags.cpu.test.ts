// Cached flag evaluation: evaluating an in-memory snapshot of all four runtime
// flags is the hot path behind every /me call. Wall clock in local workerd is
// reported against the 1 ms bound and asserted only in strict mode. Runs
// serially via vitest.cpu.config.ts.
import { describe, expect, it } from "vitest";
import {
  evaluateSnapshot,
  type FlagContexts,
  type FlagSnapshot,
} from "../src/flags/evaluator.js";
import { budget, medianMs } from "./cpu-time.js";

// A representative snapshot: environment rules, attribute matching and a
// weighted percentage rollout (the murmur hash runs).
const snapshot: FlagSnapshot = {
  configs: [
    {
      key: "folders.enabled",
      default: {
        rules: [
          {
            criteria: [
              {
                propertyName: "user.role",
                operator: "PROP_IS_ONE_OF",
                valueToMatch: {
                  type: "string_list",
                  value: ["owner", "admin"],
                },
              },
            ],
            value: { type: "bool", value: true },
          },
        ],
      },
    },
    {
      key: "comments.page_chat",
      default: {
        rules: [
          {
            criteria: [],
            value: {
              type: "weighted_values",
              value: {
                hashByPropertyName: "install.key",
                weightedValues: [
                  { weight: 50, value: { type: "bool", value: false } },
                  { weight: 50, value: { type: "bool", value: true } },
                ],
              },
            },
          },
        ],
      },
    },
    {
      key: "comments.ask_cards_v2",
      default: {
        rules: [
          {
            criteria: [
              {
                propertyName: "user.emailDomain",
                operator: "PROP_IS_ONE_OF",
                valueToMatch: { type: "string_list", value: ["example.com"] },
              },
            ],
            value: { type: "bool", value: false },
          },
        ],
      },
    },
    {
      key: "agents.consolidated_view",
      default: {
        rules: [
          {
            criteria: [
              {
                propertyName: "install.plan",
                operator: "PROP_IS_ONE_OF",
                valueToMatch: { type: "string_list", value: ["paid"] },
              },
            ],
            value: { type: "bool", value: true },
          },
        ],
      },
    },
  ],
};

const contexts: FlagContexts = {
  install: {
    key: "install-1",
    host: "app.example.com",
    hosted: true,
    plan: "paid",
    environment: "production",
  },
  user: {
    key: "user-1",
    role: "owner",
    emailDomain: "example.com",
  },
};

describe("cached flag evaluation CPU", () => {
  it("evaluates all four flags from a cached snapshot in <= 1 ms", async ({
    annotate,
  }) => {
    const one = evaluateSnapshot(snapshot, "production", contexts);
    expect(one["folders.enabled"]).toBe(true);
    expect(one["agents.consolidated_view"]).toBe(true);
    const ms = await medianMs(async () =>
      evaluateSnapshot(snapshot, "production", contexts),
    );
    await budget(annotate, "flag evaluation (4 flags)", ms, 1);
  });
});
