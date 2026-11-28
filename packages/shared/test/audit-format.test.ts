import { describe, expect, it } from "vitest";
import {
  AUDIT_ACTION_CATEGORY,
  AUDIT_CATEGORIES,
  AUDIT_CATEGORY_LABELS,
  AUDIT_CSV_COLUMNS,
  type AuditAction,
  AuditActionSchema,
  type AuditEvent,
  formatAuditActor,
  formatAuditCsvHeader,
  formatAuditCsvRow,
  formatAuditDoneBy,
  formatAuditHow,
  formatAuditSentence,
  formatAuditTarget,
  formatAuditUtc,
} from "../src/index.js";

const baseEvent = (overrides: Partial<AuditEvent> = {}): AuditEvent => ({
  id: "evt_8Kd3mXc7",
  at: "2026-11-13T13:40:12.000Z",
  actor: {
    kind: "user",
    id: "UsrRawId12345678",
    email: "maya@acme.com",
    cred: { kind: "session", id: "google:1700000000000" },
  },
  action: "artifact.visibility",
  target: { type: "artifact", id: "ArtRawId12345678" },
  spaceId: "SpcRawId12345678",
  reason: null,
  detail: { from: "private", to: "public" },
  display: {
    actorName: "Maya Chen",
    targetName: "Q4 launch plan",
    spaceName: "Engineering",
  },
  ...overrides,
});

describe("audit categories and sentence exhaustiveness (#2458)", () => {
  it("maps every AuditAction to one of the 9 categories", () => {
    const valid = new Set(AUDIT_CATEGORIES);
    expect(AUDIT_CATEGORIES).toHaveLength(9);
    expect(AUDIT_CATEGORIES.map((c) => AUDIT_CATEGORY_LABELS[c])).toEqual([
      "Logins",
      "Members and roles",
      "Sharing and visibility",
      "Pages",
      "Spaces",
      "Agents and machines",
      "Directory",
      "Security",
      "Plan",
    ]);
    for (const action of AuditActionSchema.options) {
      const cat = AUDIT_ACTION_CATEGORY[action];
      expect(valid.has(cat), `missing category for ${action}`).toBe(true);
    }
  });

  it("produces a plain past-tense sentence with no raw IDs for every AuditAction", () => {
    const rawIds = [
      "UsrRawId12345678",
      "ArtRawId12345678",
      "SpcRawId12345678",
      "TgtRawId12345678",
    ];
    for (const action of AuditActionSchema.options as AuditAction[]) {
      const e = baseEvent({
        action,
        target: { type: "user", id: "TgtRawId12345678" },
        detail: null,
        display: {
          actorName: "Maya Chen",
          targetName: null,
          spaceName: null,
        },
      });
      const s = formatAuditSentence(e);
      expect(s.length, `empty sentence for ${action}`).toBeGreaterThan(4);
      expect(s[0], `sentence should start capitalized for ${action}`).toBe(
        s[0]?.toUpperCase(),
      );
      for (const raw of rawIds) {
        expect(s, `raw id leaked for ${action}`).not.toContain(raw);
      }
      expect(s, `actor email leaked for ${action}`).not.toContain(
        "maya@acme.com",
      );
    }
  });
});

describe("verbatim sample sentences from #2458 brief", () => {
  it("formats visibility changes", () => {
    expect(
      formatAuditSentence(
        baseEvent({
          action: "artifact.visibility",
          detail: { from: "private", to: "public" },
          display: { targetName: "Q4 launch plan" },
        }),
      ),
    ).toBe("Made Q4 launch plan public");

    expect(
      formatAuditSentence(
        baseEvent({
          action: "artifact.visibility",
          detail: { from: "private", to: "team" },
          display: { targetName: "Launch checklist" },
        }),
      ),
    ).toBe("Made Launch checklist visible to the team");
  });

  it("formats shares with and without typed recipient address", () => {
    expect(
      formatAuditSentence(
        baseEvent({
          action: "artifact.share",
          detail: { role: "editor", email: "sam@acme.com" },
          display: { targetName: "Pricing table" },
        }),
      ),
    ).toBe("Shared Pricing table with sam@acme.com as an editor");

    expect(
      formatAuditSentence(
        baseEvent({
          action: "artifact.share",
          detail: { role: "viewer" },
          display: { targetName: "Pricing table" },
        }),
      ),
    ).toBe("Shared Pricing table as a viewer");
  });

  it("formats machine approval", () => {
    expect(
      formatAuditSentence(
        baseEvent({
          action: "machine.approve",
          target: { type: "bus_machine", id: "m1" },
          detail: { label: "Sam-Workstation" },
        }),
      ),
    ).toBe("Approved the machine Sam-Workstation to connect agents");
  });

  it("formats user removal and role change", () => {
    expect(
      formatAuditSentence(
        baseEvent({
          action: "user.status",
          actor: { kind: "sync", id: null, email: null },
          target: { type: "user", id: "u2" },
          reason: "directory_delete",
          detail: { status: "removed", groupName: "eng" },
          display: { targetName: "Priya Shah" },
        }),
      ),
    ).toBe('Removed Priya Shah: no longer in the Google group "eng"');

    expect(
      formatAuditSentence(
        baseEvent({
          action: "user.role",
          target: { type: "user", id: "u3" },
          detail: { from: "member", to: "admin" },
          display: { targetName: "Dana Lee" },
        }),
      ),
    ).toBe("Changed Dana Lee from member to admin");
  });

  it("formats delete and audit export", () => {
    expect(
      formatAuditSentence(
        baseEvent({
          action: "artifact.delete",
          detail: null,
          display: { targetName: "Old roadmap" },
        }),
      ),
    ).toBe("Deleted Old roadmap (in Trash for 30 days)");

    expect(
      formatAuditSentence(
        baseEvent({
          action: "audit.export",
          target: { type: "audit", id: "log" },
          detail: { rows: 214 },
        }),
      ),
    ).toBe("Exported the audit log (214 rows)");

    expect(
      formatAuditSentence(
        baseEvent({
          action: "audit.export",
          target: { type: "audit", id: "log" },
          detail: { rows: 1 },
        }),
      ),
    ).toBe("Exported the audit log (1 row)");
  });

  it("marks removed people and erased accounts", () => {
    expect(
      formatAuditActor(
        baseEvent({
          display: { actorName: "Carol Departed", actorRemoved: true },
        }),
      ),
    ).toBe("Carol Departed (removed)");

    expect(
      formatAuditActor(
        baseEvent({
          actor: { kind: "user", id: "u9", email: null },
          display: { actorName: null, actorErased: true },
        }),
      ),
    ).toBe("An erased person");

    expect(
      formatAuditSentence(
        baseEvent({
          action: "user.role",
          target: { type: "user", id: "u9" },
          detail: { from: "member", to: "admin" },
          display: { targetName: null, targetErased: true },
        }),
      ),
    ).toBe("Changed an erased person from member to admin");
  });
});

describe("actor how line and Done by", () => {
  it("formats browser, passkey, agent, token, sync, and system", () => {
    expect(formatAuditHow(baseEvent())).toBe("in the browser");
    expect(
      formatAuditHow(
        baseEvent({
          action: "ask.approve",
          detail: { artifactId: "a1", passkey: true },
        }),
      ),
    ).toBe("in the browser · passkey");

    const agentEvt = baseEvent({
      actor: {
        kind: "user",
        id: "u1",
        email: "maya@acme.com",
        cred: { kind: "oauth_grant", id: "g1" },
      },
      display: {
        actorName: "Maya Chen",
        credLabel: "OA Design",
        credClient: "Claude Code",
      },
    });
    expect(formatAuditHow(agentEvt)).toBe("through their agent OA Design");
    expect(formatAuditDoneBy(agentEvt)).toBe(
      "OA Design, an agent of Maya Chen, on Claude Code",
    );

    const tokenEvt = baseEvent({
      actor: {
        kind: "user",
        id: "u1",
        email: "maya@acme.com",
        cred: { kind: "pat", id: "t1" },
      },
      display: { actorName: "Maya Chen", credLabel: "ci box" },
    });
    expect(formatAuditHow(tokenEvt)).toBe("through token ci box");
    expect(formatAuditDoneBy(tokenEvt)).toBe("Maya Chen, through token ci box");

    const syncEvt = baseEvent({
      actor: {
        kind: "sync",
        id: null,
        email: null,
        cred: { kind: "system", id: null },
      },
    });
    expect(formatAuditActor(syncEvt)).toBe("Directory sync");
    expect(formatAuditHow(syncEvt)).toBe("");

    const sysEvt = baseEvent({
      actor: {
        kind: "system",
        id: null,
        email: null,
        cred: { kind: "system", id: null },
      },
    });
    expect(formatAuditActor(sysEvt)).toBe("System");
    expect(formatAuditHow(sysEvt)).toBe("");
  });
});

describe("CSV export formatting and formula safety", () => {
  it("formats exact header, UTC timestamp, target, and matching sentence", () => {
    expect(AUDIT_CSV_COLUMNS).toEqual([
      "when",
      "who",
      "through",
      "activity",
      "sentence",
      "page or person",
      "event id",
    ]);
    expect(formatAuditCsvHeader()).toBe(
      "when,who,through,activity,sentence,page or person,event id\n",
    );
    expect(formatAuditUtc("2026-11-13T13:40:12.000Z")).toBe(
      "2026-11-13 13:40:12 UTC",
    );
    const e = baseEvent();
    expect(formatAuditTarget(e)).toBe("Q4 launch plan");
    expect(formatAuditCsvRow(e)).toBe(
      "2026-11-13 13:40:12 UTC,Maya Chen,in the browser,Sharing and visibility,Made Q4 launch plan public,Q4 launch plan,evt_8Kd3mXc7\n",
    );
  });

  it("neutralizes spreadsheet formulas and quotes commas/quotes/newlines", () => {
    const evil = baseEvent({
      display: {
        actorName: '=HYPERLINK("http://evil","x")',
        targetName: '+1+1, "quoted"\nline2',
      },
    });
    const row = formatAuditCsvRow(evil);
    // Formula-leading cells must start with a single quote (inside CSV quotes).
    expect(row).toContain(`"'=HYPERLINK(""http://evil"",""x"")"`);
    expect(row).toContain(`"'+1+1, ""quoted""\nline2"`);
  });
});
