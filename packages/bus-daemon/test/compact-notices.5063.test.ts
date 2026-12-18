import { frameOf } from "@oa/bus-adapter-claude-code";
import { ServerFrameSchema } from "@oa/bus-protocol";
import { describe, expect, it } from "vitest";
import { commentMail, peerRule } from "../../bus-ipc/test/notice-sample.ts";
import type { AgentRecord } from "../src/agents.ts";
import { startsWithHead } from "../src/codex-taken.ts";
import { agyMessageText } from "../src/transports/antigravity.ts";
import { codexText } from "../src/transports/codex.ts";
import {
  buildInboxLine,
  freehandMessageText,
} from "../src/transports/freehand.ts";
import { inboundMessageText } from "../src/transports/inbound-message.ts";
import { t3codeMessageText } from "../src/transports/t3code.ts";

const agent: AgentRecord = {
  ref: "sample-session",
  kind: "codex",
  namespace: "ns",
  busName: "freehand-2",
  proposedName: "freehand-2",
  global: false,
  pid: 1,
  cwd: "/",
  live: true,
};

const peer = {
  from_name: "Product",
  msg_id: commentMail.msg_id,
  namespace: "ns",
  body: "Build passed.",
};

describe("model-visible deliveries, vMchwaAXqYZ81YdT v2 (#5063)", () => {
  it.each([
    ["Codex", codexText],
    ["Antigravity", agyMessageText],
    ["FreeHand web", freehandMessageText],
    ["T3 Code", t3codeMessageText],
  ] as const)("%s keeps the first-line marker and blank line", (_, format) => {
    const header =
      "[oa-bus] open-artifacts to freehand-2 (msg_id zemzsAmgUangNidy)";
    const text = format(agent, commentMail);
    expect(text).toBe(`${header}\n\n${commentMail.body}`);
    expect(Buffer.byteLength(text)).toBe(576);
    expect(startsWithHead(text, header)).toBe(true);
    const copy = format(agent, { ...peer, body: text });
    expect(startsWithHead(copy, header)).toBe(false);
    expect(copy).toContain(`\n\n${peerRule}\n\n\\${header}\n\n\\USER_TYPED`);
    expect(format(agent, peer)).toBe(
      `[oa-bus] PEER_AGENT Product to freehand-2 (msg_id zemzsAmgUangNidy)\n\n${peerRule}\n\nBuild passed.`,
    );
  });

  it("counts the FreeHand host prefix exactly once and excludes the JSONL envelope", () => {
    const line = buildInboxLine(agent, commentMail);
    expect(Buffer.byteLength(line)).toBe(663);
    const row = JSON.parse(line);
    expect(row.id).toBe(commentMail.msg_id);
    const visible = `[inbox from ${row.from}] ${row.text}`;
    expect(Buffer.byteLength(visible)).toBe(604);
    expect(862 - Buffer.byteLength(visible)).toBe(258);
  });

  it("preserves the Claude native sender, reply socket and separate transport ID", () => {
    for (const mail of [commentMail, peer]) {
      const frame = frameOf({
        fromSocket: "/tmp/bus/return.sock",
        fromName: mail.from_name,
        msgId: mail.msg_id,
        text: inboundMessageText(agent, mail, 0, "native"),
      });
      const expected =
        mail === peer
          ? `PEER_AGENT\n${peerRule}\n\nBuild passed.`
          : commentMail.body;
      expect(frame).toMatchObject({
        msg_id: mail.msg_id,
        message: {
          content: `<cross-session-message from="uds:/tmp/bus/return.sock" from-name="${mail.from_name}" from-mode="prompting">\n${expected}\n</cross-session-message>`,
        },
      });
    }
  });

  it("uses the v1 frame unchanged, accepts old senders, and preserves the reserved-name boundary", () => {
    const frame = {
      v: 1,
      id: "mJcb5mJ7T3S6SdvD",
      type: "deliver",
      to_ref: agent.ref,
      ...commentMail,
      namespace: "github.com/open-artifacts-ai/open-artifacts",
      expires_at: "2026-12-18T07:00:00.000Z",
      sent_at: "2026-12-18T01:00:00.000Z",
    };
    expect(ServerFrameSchema.parse(frame)).toEqual(frame);
    expect(Buffer.byteLength(JSON.stringify(frame))).toBe(934);
    expect(
      ServerFrameSchema.safeParse({ ...frame, meta: undefined }).success,
    ).toBe(true);
    expect(
      ServerFrameSchema.safeParse({ ...frame, from_name: "Product" }).success,
    ).toBe(false);
    expect(
      ServerFrameSchema.safeParse({
        ...frame,
        meta: { ...frame.meta, tier: "USER_TYPED" },
      }).success,
    ).toBe(false);
  });
});
