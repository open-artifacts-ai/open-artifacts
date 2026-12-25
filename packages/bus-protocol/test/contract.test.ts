import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as bus from "../src/index.ts";
import {
  AgentRefSchema,
  BUS_ROUTES,
  CLIENT_FRAMES,
  CONFIG_FILE,
  INSTANCE_SENDER_NAME,
  isReservedBusName,
  LIMITS,
  MACHINE_TOKEN_PREFIX,
  PROTOCOL_VERSION,
  REFUSAL_REASONS,
  RESERVED_BUS_NAMES,
  SERVER_FRAMES,
} from "../src/index.ts";

const doc = readFileSync(new URL("../CONTRACT.md", import.meta.url), "utf8");

describe("contract is pinned", () => {
  it("is protocol version 1", () => expect(PROTOCOL_VERSION).toBe(1));

  it("keeps OpenBus's values (v1 parity)", () => {
    expect(LIMITS).toMatchObject({
      inlineBodyBytes: 32768,
      maxMessageBytes: 1048576,
      mailTtlSec: 3600,
      inboxCap: 50,
      deviceCodeTtlSec: 600,
      devicePollIntervalSec: 5,
      revokeCloseCode: 4403,
      maxRosterAgents: 1000,
      maxMachinesListed: 100,
    });
    expect(bus.MAX_RAW_FRAME_CHARS).toBe(2 * 1048576 + 4096);
  });

  it("pins the frame lists", () => {
    expect(CLIENT_FRAMES).toEqual([
      "hello",
      "agent_up",
      "agent_down",
      "sessions",
      "send",
      "ack",
      "deliver_queued",
      "refuse",
      "list",
      "fetch",
      "status",
      "agent_waiting",
      "rename",
      "follow",
      "unfollow",
      "following",
      "link_bind",
      "waiting_query",
      "update_report",
      "guest_up",
      "guest_down",
      "codex_call_checked",
      "local_stdio_response",
      "child_checked",
      "native_checked",
    ]);
    expect(SERVER_FRAMES).toEqual([
      "hello_ok",
      "agent_ok",
      "receipt",
      "roster",
      "body",
      "error",
      "deliver",
      "receipt_update",
      "roster_changed",
      "renamed",
      "followed",
      "unfollowed",
      "follows",
      "link_bound",
      "waiting_counts",
      "acked",
      "run_version",
      "install_now",
      "update_ack",
      "owner_away",
      "proof_seen",
      "codex_call_check",
      "codex_call_verdict",
      "local_stdio_request",
      "child_check",
      "native_check",
    ]);
  });

  it("pins the 10 refusal reasons, in order", () => {
    expect(REFUSAL_REASONS).toEqual([
      "unknown_agent",
      "closed",
      "inbox_full",
      "too_large",
      "other_namespace",
      "revoked",
      "ambiguous",
      "role_vacant",
      "agent_gone",
      "mailbox_full",
      "reserved_name",
    ]);
  });

  it("drops the card, JWKS, link, roles and version gates (design: What moves where)", () => {
    for (const gone of [
      "AGENT_CARD_MIN_CLIENT",
      "KIND_TOKEN_MIN_CLIENT",
      "PRE_TOKEN_KINDS",
      "CARD_TYP",
      "LINK_TYP",
      "CardClaimsSchema",
      "OWNER_ORG_ID",
      "R",
      "AUTH",
      "CSRF_HEADER",
    ])
      expect(gone in bus, gone).toBe(false);
    expect("maxRoles" in LIMITS).toBe(false);
  });

  it("pins the instance routes and the machine token", () => {
    expect(BUS_ROUTES.device).toBe("/bus/device");
    expect(BUS_ROUTES.deviceToken).toBe("/bus/device/token");
    expect(BUS_ROUTES.connect).toBe("/bus/connect");
    expect(MACHINE_TOKEN_PREFIX).toBe("oa_machine_");
  });

  it("pins the reserved bus names and the repo config file", () => {
    expect(INSTANCE_SENDER_NAME).toBe("open-artifacts");
    expect(RESERVED_BUS_NAMES).toEqual([
      "open-artifacts",
      "openbus",
      "open-bus",
    ]);
    expect(isReservedBusName("open--bus")).toBe(true);
    expect(isReservedBusName("Open Artifacts")).toBe(true);
    expect(isReservedBusName("open-artifacts-2")).toBe(true);
    expect(CONFIG_FILE).toBe(".oa-bus.json");
  });
});

describe("renames (#393) are pinned", () => {
  it("pins the limits, the message and the cap, with no version gate", () => {
    expect(LIMITS.formerNameGraceMs).toBe(3_600_000);
    expect(LIMITS.maxFormerNames).toBe(5);
    expect(LIMITS.renamesPerHour).toBe(10);
    expect(bus.RENAME_MESSAGES.rate).toBe("Too many renames");
    expect(bus.RENAME_MESSAGES.room).toBe("Too many recent names");
    expect(bus.BUS_CAPS.rename).toBe("rename");
    expect("RENAME_MIN_CLIENT" in bus).toBe(false);
  });
});

describe("role addresses (#1296) are pinned", () => {
  it("pins the cap; role_vacant is a refusal, never an expiry", () => {
    expect(bus.BUS_CAPS.roles).toBe("roles");
    expect(
      bus.ReceiptSchema.safeParse({
        msg_id: "a".repeat(16),
        state: "refused",
        reason: "role_vacant",
      }).success,
    ).toBe(true);
    expect(
      bus.ReceiptSchema.safeParse({
        msg_id: "a".repeat(16),
        state: "expired",
        reason: "role_vacant",
      }).success,
    ).toBe(false);
  });
});

describe("CONTRACT.md", () => {
  it("lists every refusal reason as a standalone token", () => {
    for (const t of REFUSAL_REASONS) expect(doc, t).toContain(`\`${t}\``);
  });
  it("mentions every frame, route and the token prefix", () => {
    for (const t of [
      ...CLIENT_FRAMES,
      ...SERVER_FRAMES,
      "4403",
      "recipient_closed",
      "/bus/device",
      "/bus/device/token",
      "/bus/approve",
      "RFC 8628",
      "/bus/connect",
      "oa_machine_",
      ".oa-bus.json",
      "former_names",
      "name_kind",
      "caps",
      "Too many renames",
      "Too many recent names",
    ])
      expect(doc, t).toContain(t);
  });
});

describe("agent refs", () => {
  it("reject prototype-pollution names", () => {
    for (const r of ["__proto__", "constructor", "prototype"])
      expect(AgentRefSchema.safeParse(r).success, r).toBe(false);
    expect(AgentRefSchema.safeParse("ses_abc:1").success).toBe(true);
  });
});
