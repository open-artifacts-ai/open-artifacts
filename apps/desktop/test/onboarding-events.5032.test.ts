import { CONNECTOR_IDS } from "@oa/desktop-core";
import { type OnboardingEvent, OnboardingEventSchema } from "@oa/shared";
import { describe, expect, it } from "vitest";
import {
  createConnectorVerifier,
  type Launch,
  type ProbeFailure,
} from "../src/main/connector-self-test.ts";
import {
  connectorAttempts,
  connectorFailure,
  desktopOs,
} from "../src/main/onboarding-events.ts";

describe("Desktop setup event properties (#5032)", () => {
  it("reports only known OS and app values, never local identifiers", () => {
    expect(
      (["darwin", "win32", "linux", "freebsd"] as const).map(desktopOs),
    ).toEqual(["macos", "windows", "linux", "unknown"]);
    const events: OnboardingEvent[] = [];
    const start = connectorAttempts("linux", (event) => events.push(event));
    for (const id of CONNECTOR_IDS) start(id)?.();
    expect(events).toHaveLength(CONNECTOR_IDS.length * 2);
    for (const event of events)
      expect(OnboardingEventSchema.parse(event)).toEqual(event);
    expect(events[0]).toEqual({
      event: "onboarding_connector_attempted",
      os: "linux",
      client: "claude_desktop",
      retried: false,
    });
    expect(events.at(-1)).toEqual({
      event: "onboarding_connector_succeeded",
      os: "linux",
      client: "other",
      retried: false,
    });
    expect(
      connectorAttempts("freebsd", (event) => events.push(event))("codex"),
    ).toBeUndefined();
    expect(events).toHaveLength(CONNECTOR_IDS.length * 2);
  });

  it("marks a retry only for the failed app in this session and resets it on success", () => {
    const events: OnboardingEvent[] = [];
    const start = connectorAttempts("win32", (event) => events.push(event));
    start("claude-code")?.("mcp_timeout");
    start("codex")?.();
    start("claude-code")?.();
    start("claude-code")?.();
    expect(events[1]).toEqual({
      event: "onboarding_connector_failed",
      client: "claude_code",
      os: "windows",
      failure_stage: "mcp_timeout",
      retried: false,
    });
    expect(events[3]).toMatchObject({ client: "codex", retried: false });
    expect(events[4]).toMatchObject({
      event: "onboarding_connector_attempted",
      retried: true,
    });
    expect(events[5]).toMatchObject({
      event: "onboarding_connector_succeeded",
      retried: true,
    });
    expect(events[6]).toMatchObject({ retried: false });
  });

  it.each([
    ["main", true, "mcp_timeout"],
    ["main", false, "mcp_error"],
    ["memory", true, "memory_timeout"],
    ["memory", false, "memory_error"],
  ] as const)(
    "classifies the final %s probe with timedOut=%s, ignoring the diagnostic",
    async (which, timedOut, stage) => {
      const main: Launch = { command: "/private/mcp", args: [], env: {} };
      const memory = { ...main, command: "/private/memory" };
      const failure: ProbeFailure = {
        ok: false,
        stage: "initialize",
        error: "timeout at private.example",
        ...(timedOut ? { timedOut: true } : {}),
      };
      let failures = 0;
      const verify = createConnectorVerifier(async (target) => {
        if (which === "memory" && target === main) return { ok: true };
        failures++;
        return failure;
      });
      const result = await verify(
        main,
        memory,
        "https://private.example",
        () => true,
      );
      if (result.ok || !("services" in result))
        throw new Error("Missing failed probe");
      expect(failures).toBe(timedOut ? 2 : 1);
      const events: OnboardingEvent[] = [];
      const start = connectorAttempts("win32", (event) => events.push(event));
      start("cursor")?.(
        connectorFailure({
          ...result,
          id: "cursor",
          status: "failed",
          configPath: "/private/config",
          manualSnippet: "",
        }),
      );
      expect(events).toHaveLength(2);
      expect(events[1]).toEqual({
        event: "onboarding_connector_failed",
        client: "cursor",
        retried: false,
        os: "windows",
        failure_stage: stage,
      });
      expect(JSON.stringify(events)).not.toContain("private");
    },
  );

  it("never treats a configuration write, partial Memory setup, or required restart as a successful connection", () => {
    const ok = {
      ok: true,
      id: "codex",
      status: "connected",
      configPath: "sensitive",
      changed: true,
    } as const;
    const bad = {
      ok: false,
      id: "codex",
      status: "failed",
      configPath: "/secret",
      error: "timeout at secret.example",
      manualSnippet: "sensitive",
    } as const;
    expect(connectorFailure(ok)).toBeUndefined();
    expect(connectorFailure(bad)).toBe("config_write");
    expect(connectorFailure({ ...ok, status: "restart_needed" })).toBe(
      "restart_required",
    );
    expect(connectorFailure({ ...ok, memoryFailed: true })).toBe(
      "memory_error",
    );
    expect(connectorFailure({ ...ok, status: "settings_added" })).toBe("other");
    for (const failureStage of [
      "bus_register",
      "mcp_error",
      "mcp_timeout",
      "memory_error",
      "memory_timeout",
    ] as const)
      expect(connectorFailure({ ...bad, failureStage })).toBe(failureStage);
  });
});
