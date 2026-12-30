// The synthetic database migration-timing.ts times new migrations against
// (#1213): the schema at the last release, filled to a fixed shape that
// resembles a large install. Migration 0021 took 278 s per 1M audit rows
// before its index fix (#1175); staging's small databases can't show that.
//
// SHAPE is the row count of each table at scale 1. A rule per table says how
// its rows look, with the value mixes the app's queries care about (user
// status and role, the audit log's action, target and reason, live and
// trashed artifacts, personal and shared spaces). Every table needs a rule:
// a table with none fails the seed, naming it, so the seeder grows with the
// schema. A rule for a table the schema doesn't have yet is skipped, and so
// is a key that isn't a column yet, so a rule can be written ahead of the
// migration that adds its table or column. A NOT NULL column with no default
// that the rule doesn't fill fails the seed, naming the table and column.
//
// Deterministic: a fixed PRNG seed, so the same schema seeds the same rows.
// No Node imports but node:sqlite: the timing CLI and the node test share it.
import type { DatabaseSync } from "node:sqlite";

// The server's @types/node (20.x) predates these parts of node:sqlite.
type SQLInputValue = null | number | bigint | string | Uint8Array;
/** DatabaseSync.close(), which the server's @types/node doesn't declare. */
export const closeDb = (d: DatabaseSync) =>
  (d as unknown as { close(): void }).close();

/** Row counts at scale 1 (the CI shape). */
export const SHAPE = {
  users: 100_000,
  spaces: 2_000, // shared spaces; each user's personal space comes from a trigger
  space_members: 60_000,
  group_mappings: 4_000,
  directory_groups: 1_000,
  directory_members: 50_000,
  directory_state: 10,
  org_group_mappings: 20,
  restricted_groups: 10,
  frozen_edits: 500,
  identities: 100_000,
  artifacts: 300_000,
  artifact_slug_redirects: 5_000, // #3997: renamed page slug redirects
  user_handle_redirects: 1_000, // #4296: changed @handle redirects
  user_artifact_pins: 20_000, // #3929: Library pins, a few per person
  artifact_attachments: 5_000, // #4363: attachments, on a few pages
  versions: 750_000, // 1 to 4 per artifact, 2.5 on average
  version_contributors: 300_000, // #1100: docs' versions; the owner on 1 in 3
  shares: 200_000,
  xshare_out: 20_000,
  xshare_in: 20_000,
  xshare_policy: 5_000,
  xshare_seen: 50_000,
  follows: 50_000,
  assistant_prefs: 500,
  assistant_threads: 500,
  assistant_thread_messages: 50_000,
  assistant_thread_sends: 5_000,
  assistant_thread_pictures: 5_000,
  assistant_thread_message_pictures: 5_000,
  connector_handoffs: 500,
  ask_follows: 10_000,
  share_notice_agents: 5_000,
  artifact_search: 300_000, // one per live artifact (rowid = the artifact's)
  reserved_artifacts: 1_000,
  uploads: 100_000,
  upload_chunks: 300, // #4263: chunks of the few uploads still being sent
  user_words: 12_000,
  user_word_vectors: 6_000,
  artifact_asks: 3_000, // asks are rare: about one live artifact in a hundred
  ask_effects: 600, // #4730: page Ask bindings and receipts
  artifact_ask_slots: 3_000, // #2426 B, #2536: a slot for most asks
  held_requests: 500, // #2577: requests to someone else's agent, held for their person
  held_request_items: 800,
  agent_listens: 300,
  listed_deliveries: 1_000, // #2577: requests that went straight to a listed sender's receiver
  inbox_later: 2_000, // #2762: needs-you items put off once
  agent_comment_activity: 4_000,
  inbox_agent_threads: 4_000, // #4935: threads with only agent authors
  inbox_items: 20_000, // #2512 S2: mentions and updates, a few per active member
  folders: 8_000, // #1499: chains of up to 4 levels, one chain per 4 folders
  folder_paths: 32_000, // 4 slots per folder; a folder at depth d fills d of them
  share_rows: 10_000, // email rows on folders
  memory_projects: 2_000, // #1218: a project key bound to a folder, one per folder up to the count
  memory_scopes: 2_000, // #1218: the byte total of each bound folder, one per memory_projects row
  memory_forgets: 500, // #1218: a member's reason for a forgotten item, about one per four projects
  memory_meta: 2_000, // #1218: L0/L1/L2 provenance, hit/TTL and always-on metadata per memory page
  memory_always_on_proposals: 500, // #1218: pending/decided always-on confirmation ask-card bindings
  member_index_outbox: 200, // #849: addresses a users change queued; drained within minutes
  gateway_grants: 500, // #849: MCP gateway grants an install has seen
  apns_devices: 1_000, // #4453: an iPhone for some members who signed the iOS app in
  revoke_outbox: 100, // drained after each write; a few left by a lost drain
  confirm_effects: 50, // swept 10 minutes after a preview
  confirm_effect_members: 50,
  folder_move_confirms: 50, // #1499: MCP move confirmation Ask card bindings
  inline_edit_superseded_keys: 200, // #4143: deferred R2 GC keys from coalesced inline edits
  data_writes_total: 1, // the install-wide write counter: one row
  tokens: 30_000,
  stream_key_requests: 500, // #3998 Slice 3b: short-lived, swept after an hour
  folder_project_links: 1_000, // #4591: a linked project namespace on some depth-1 folders
  stream_keys: 500, // #3998: write-only stream keys, a few members at most
  passkeys: 2_000, // #2263
  pick_assertions: 1_000,
  passkey_settings: 1_000,
  inbox_mutes: 3_000, // #2512 S4: a few mutes for members who muted
  inbox_saved_filters: 5_000, // #4145 Slice 2: per-user saved inbox filter queries
  push_subscriptions: 3_000, // #2512 S5: a browser or two per member who turned notifications on
  push_pending: 200, // #2512 S5: items waiting to be pushed
  notification_prefs: 5_000, // #2512 S4: members who changed a notification choice
  agent_grants: 50_000,
  bus_machines: 20_000,
  bus_machine_updates: 10_000,
  workspace_bus_roles: 5_000, // #6108: explicit workspace bus roles indexed for handle uniqueness
  workspace_bus_role_sync: 5_000, // #6108: per-owner bus role sync timestamps
  bus_device_codes: 500,
  desktop_auth_codes: 500,
  desktop_connections: 2_000, // #4746: one configured app per sampled token
  login_codes: 2_000,
  revoked_sessions: 5_000, // #3874: revoked browser session tombstones (30-day TTL)
  oauth_kv: 100_000,
  counters: 5_000,
  creator_months: 5_000, // hosted only: one per creator and UTC month
  settings: 20,
  share_email_messages: 20_000, // #2650: outside share emails of the last 30 days
  share_email_events_seen: 20_000, // #2650: processed platform event ids of the last 30 days
  share_email_pauses: 20, // #2650: members paused after a bounce or complaint
  comment_pictures: 20_000, // #2508: one comment in a few carries a picture
  email_optouts: 2_000, // #2590: an address that chose "Don't email me again"
  audit_events: 1_000_000,
  ai_credit_accounts: 1, // #5212: workspace prepaid AI credit account
  ai_credit_allowances: 12, // #5212: monthly non-rollover allowance grants
  ai_credit_reservations: 200, // #5212: recent in-flight/settled AI turn reservations
  ai_turn_admissions: 200, // #5711: recent turns on the workspace's own key
  ai_credit_ledger: 5_000, // #5212: immutable AI usage & top-up ledger rows
  github_repos: 100,
  github_repo_access: 500,
  github_follows: 5_000,
  github_prs: 2_000,
  github_branch_heads: 500,
  github_deliveries: 2_000,
  github_events: 5_000,
  github_app_config: 1,
  github_read_cache: 1_000,
  signature_requests: 1_000,
  signature_parties: 2_000,
  signature_events: 5_000,
  signing_public_keys: 5,
  support_access_grants: 20, // cloud #1132: customer-consented support access grants
  api_error_counts: 200, // cloud #1132: hourly error-code buckets (14-day retention)
  user_onboarding: 5_000, // #6109: per-member 5-screen onboarding wizard state
} as const;

type Row = Record<string, SQLInputValue>;

/** State the rules share: ids already written, the PRNG, the clock. */
export interface Ctx {
  rand: () => number;
  /** Uniform integer in [0, n). */
  int: (n: number) => number;
  pick: <T>(xs: readonly T[]) => T;
  /** Picks a key of weights with probability proportional to its weight. */
  weighted: <K extends string>(w: Readonly<Record<K, number>>) => K;
  id: (prefix: string) => string;
  /** A time in the install's two-year life, in ms. */
  time: () => number;
  scale: number;
  nativeDesign: boolean;
  count: (table: keyof typeof SHAPE) => number;
  users: { id: string; email: string; status: string; reason: string }[];
  /** The users that aren't active (filled on first use). */
  changed?: Ctx["users"];
  sharedSpaces: string[];
  artifacts: { id: string; owner: string; deleted: boolean }[];
  groups: { id: string; email: string }[];
  /** Bus machine ids already written (bus_machine_updates points at them). */
  busMachines: { id: string; userId: string }[];
  tokens: { id: string; userId: string }[];
  /** Ids of uploads written and not yet received (upload_chunks point at them). */
  openUploads: string[];
  /** Signature request ids already written (signature_parties/events point at them). */
  signatureRequests: string[];
  /** Signature party ids already written (signature_events may point at them). */
  signatureParties: { id: string; requestId: string }[];
  /** Attached Library thread pictures already written (assistant_thread_message_pictures points at them). */
  assistantThreadPictures: {
    id: string;
    userId: string;
    entryId: string;
    position: number;
  }[];
}

export interface Rule {
  /** Rows to write; row(i) runs for i in [0, rows). */
  rows: (c: Ctx) => number;
  /** One row's values by column; null skips the row. `rowid` is allowed. */
  row: (i: number, c: Ctx) => Row | null;
}

const START = Date.UTC(2024, 10, 1);
const SPAN = 2 * 365 * 86_400_000;
const ROLES = ["viewer", "editor", "manager"] as const;
const FORMATS = ["html", "markdown", "code", "pdf", "image"] as const;
const DESIGN_ARTIFACT_INTERVAL = 100;
const WORDS =
  "plan report launch budget roadmap draft notes review design spec chart weekly metrics onboarding migration release audit summary sales hiring".split(
    " ",
  );
const words = (c: Ctx, n: number) =>
  Array.from({ length: n }, () => c.pick(WORDS)).join(" ");

/**
 * The audit log's mix (actions the app writes, roughly by how often). The
 * user.status rows that explain every removed or suspended user come on top,
 * written first (see audit_events).
 */
const AUDIT_ACTIONS = {
  "artifact.create": 20,
  "version.file": 18,
  "version.text": 10,
  "data.write": 12,
  "data.read": 6,
  "artifact.share": 8,
  "artifact.unshare": 2,
  "artifact.visibility": 3,
  "artifact.delete": 3,
  "artifact.undelete": 1,
  "artifact.purge": 2,
  "artifact.move": 1,
  "artifact.transfer": 1,
  "auth.signin": 6,
  "space.member.add": 2,
  "space.member.remove": 1,
  "space.member.role": 1,
  "user.status": 1,
  "user.role": 1,
  "directory.sync": 1,
} as const;

const TARGET: Record<string, string> = {
  auth: "user",
  user: "user",
  space: "space",
  directory: "directory",
};

/** A rule per table. Order matters: later rules read ids earlier ones wrote. */
export const RULES: Record<string, Rule> = {
  users: {
    rows: (c) => c.count("users"),
    row(i, c) {
      const id = c.id("u");
      const email = `user${i}@example${i % 7}.com`;
      const status =
        i === 0
          ? "active"
          : c.weighted({ active: 94, suspended: 3, removed: 3 });
      // Most removals come from directory sync (0021's backfill marks them).
      const reason =
        status === "active"
          ? ""
          : c.weighted({ directory_delete: 6, directory_suspend: 1, admin: 3 });
      c.users.push({ id, email, status, reason });
      const created = c.time();
      return {
        id,
        email,
        name: `User ${i}`,
        role:
          i === 0 ? "owner" : c.weighted({ admin: 1, member: 85, guest: 14 }),
        created_at: created,
        last_seen_at: c.rand() < 0.9 ? created + c.int(SPAN / 2) : null,
        display_name: c.rand() < 0.3 ? `Display ${i}` : null,
        session_epoch: c.int(3),
        status,
        restricted_manual: c.rand() < 0.01 ? 1 : 0,
        restricted_sync: c.rand() < 0.02 ? 1 : 0,
        guest_lapsed: c.rand() < 0.01 ? 1 : 0,
        status_changed_at: status === "active" ? null : created + c.int(SPAN),
        google_relink: 0,
        removed_by_sync:
          status === "removed" && reason.startsWith("directory_") ? 1 : 0,
      };
    },
  },
  spaces: {
    rows: (c) => c.count("spaces"),
    row(i, c) {
      const id = c.id("s");
      c.sharedSpaces.push(id);
      return {
        id,
        kind: "shared",
        name: `Space ${i} ${c.pick(WORDS)}`,
        owner_user_id: null,
        all_members_role: c.rand() < 0.3 ? c.pick(ROLES) : null,
        public_links: c.rand() < 0.5 ? 1 : 0,
        created_at: c.time(),
        deleted_at: c.rand() < 0.03 ? c.time() : null,
      };
    },
  },
  directory_groups: {
    rows: (c) => c.count("directory_groups"),
    row(i, c) {
      const g = { id: c.id("g"), email: `group${i}@example.com` };
      c.groups.push(g);
      return {
        group_id: g.id,
        email: g.email,
        parent_ids:
          i > 10 && c.rand() < 0.2 ? `["${c.groups[c.int(10)]?.id}"]` : "[]",
        gen: c.int(50),
      };
    },
  },
  directory_members: {
    rows: (c) => c.count("directory_members"),
    row(i, c) {
      const g = c.groups[i % c.groups.length];
      const u = c.users[(i * 7919) % c.users.length];
      if (!g || !u) return null;
      return { group_id: g.id, user_id: u.id, gen: c.int(50) };
    },
  },
  directory_state: {
    rows: (c) => Math.min(c.count("directory_state"), 10),
    row: (i, c) => ({ key: `state_${i}`, value: `{"gen":${c.int(50)}}` }),
  },
  space_members: {
    rows: (c) => c.count("space_members"),
    row(i, c) {
      const s = c.sharedSpaces[i % c.sharedSpaces.length];
      const u = c.users[(i * 104729) % c.users.length];
      if (!s || !u) return null;
      return {
        space_id: s,
        user_id: u.id,
        role: c.weighted({ viewer: 5, editor: 4, manager: 1 }),
        source: c.rand() < 0.4 ? "sync" : "manual",
        created_at: c.time(),
      };
    },
  },
  group_mappings: {
    rows: (c) =>
      Math.min(
        c.count("group_mappings"),
        c.sharedSpaces.length * c.groups.length,
      ),
    row(i, c) {
      // Distinct (space, group) pairs: the k-th lap over the spaces shifts
      // the group by k.
      const lap = Math.floor(i / c.sharedSpaces.length);
      const s = c.sharedSpaces[i % c.sharedSpaces.length];
      const g = c.groups[(i + lap) % c.groups.length];
      if (!s || !g) return null;
      return {
        space_id: s,
        group_id: g.id,
        group_email: g.email,
        role: c.pick(ROLES),
      };
    },
  },
  org_group_mappings: {
    rows: (c) => Math.min(c.count("org_group_mappings"), c.groups.length),
    row(i, c) {
      const g = c.groups[i];
      if (!g) return null;
      return { group_id: g.id, group_email: g.email, role: c.pick(ROLES) };
    },
  },
  restricted_groups: {
    rows: (c) => Math.min(c.count("restricted_groups"), c.groups.length),
    row(i, c) {
      const g = c.groups[c.groups.length - 1 - i];
      if (!g) return null;
      return { group_id: g.id, group_email: g.email, created_at: c.time() };
    },
  },
  frozen_edits: {
    rows: (c) => c.count("frozen_edits"),
    row(i, c) {
      const s = c.sharedSpaces[i % c.sharedSpaces.length];
      const u = c.users[(i * 15485863) % c.users.length];
      if (!s || !u) return null;
      const kind = c.weighted({ override: 6, delete: 2, manual: 2 });
      return {
        space_id: s,
        user_id: u.id,
        at: c.time(),
        manual_role: kind === "delete" ? null : c.pick(ROLES),
        kind,
      };
    },
  },
  identities: {
    rows: (c) => Math.min(c.count("identities"), c.users.length),
    row(i, c) {
      const u = c.users[i];
      if (!u) return null;
      return {
        provider: "google",
        subject: `${100_000_000_000 + i}`,
        tenant: `tenant${i % 3}`,
        user_id: u.id,
        created_at: c.time(),
        directory_bound: c.rand() < 0.6 ? 1 : 0,
      };
    },
  },
  artifacts: {
    rows: (c) => c.count("artifacts"),
    row(i, c) {
      // Owners skew: a tenth of the users own most artifacts.
      const owner =
        c.users[
          c.rand() < 0.7
            ? c.int(Math.ceil(c.users.length / 10))
            : c.int(c.users.length)
        ];
      if (!owner) return null;
      const id = c.id("a");
      const deleted = c.rand() < 0.05;
      c.artifacts.push({ id, owner: owner.id, deleted });
      const created = c.time();
      const shared = c.sharedSpaces.length > 0 && c.rand() < 0.15;
      return {
        id,
        owner_id: owner.id,
        title: `${words(c, 3)} ${i}`,
        description: c.rand() < 0.5 ? words(c, 8) : null,
        native_design:
          c.nativeDesign && i % DESIGN_ARTIFACT_INTERVAL === 0 ? 1 : 0,
        format:
          c.nativeDesign && i % DESIGN_ARTIFACT_INTERVAL === 0
            ? "html"
            : c.weighted({
                html: 6,
                markdown: 2,
                code: 1,
                pdf: 0.5,
                image: 0.5,
              }),
        visibility: c.weighted({ private: 6, team: 3, public: 1 }),
        current_version: 1 + (i % 4),
        capabilities: '{"db":false,"viewer":false,"storage":false}',
        allow_anonymous_writes: 0,
        has_thumbnail: c.rand() < 0.8 ? 1 : 0,
        last_agent_name: c.rand() < 0.7 ? "claude-code" : null,
        last_agent_version: c.rand() < 0.7 ? "2.1.0" : null,
        created_at: created,
        updated_at: created + c.int(SPAN / 4),
        deleted_at: deleted ? created + c.int(SPAN / 4) : null,
        purge_attempts: 0,
        purge_after: null,
        thumbnail_version: c.rand() < 0.8 ? 1 + (i % 4) : null,
        space_id: shared ? c.pick(c.sharedSpaces) : owner.id,
        data_writers: c.rand() < 0.9 ? "viewers" : "editors",
      };
    },
  },
  // #3313: a custom-domain site points at an existing artifact and its owner.
  sites: {
    rows: (c) => Math.min(4, c.count("artifacts")),
    row(i, c) {
      const a = c.artifacts[i % c.artifacts.length];
      if (!a) return null;
      const at = c.time();
      return {
        host: `site${i}.example.com`,
        artifact_id: a.id,
        mode: i % 3 === 0 ? "hub" : "single",
        robots_index: i % 2 === 0 ? 1 : 0,
        created_by: a.owner,
        created_at: at,
        updated_at: at,
      };
    },
  },
  versions: {
    // 1 to 4 versions per artifact (i % 4 + 1), matching current_version.
    rows: (c) => c.artifacts.length * 4,
    row(i, c) {
      const a = c.artifacts[Math.floor(i / 4)];
      const v = (i % 4) + 1;
      if (!a || v > (Math.floor(i / 4) % 4) + 1) return null;
      return {
        artifact_id: a.id,
        version: v,
        entry: "index.html",
        manifest: '[{"path":"index.html","size":4096}]',
        language: null,
        message: c.rand() < 0.5 ? words(c, 4) : null,
        agent_name: "claude-code",
        agent_version: "2.1.0",
        created_by: a.owner,
        created_at: c.time(),
        text_indexed: 1,
        native_design:
          c.nativeDesign && Math.floor(i / 4) % DESIGN_ARTIFACT_INTERVAL === 0
            ? 1
            : 0,
        format:
          c.nativeDesign && Math.floor(i / 4) % DESIGN_ARTIFACT_INTERVAL === 0
            ? "html"
            : c.pick(FORMATS),
        agent_via: c.rand() < 0.5 ? "mcp" : null,
        index_failed: 0,
        thumb_failed: 0,
      };
    },
  },
  design_requests: {
    rows: (c) => Math.ceil(c.artifacts.length / DESIGN_ARTIFACT_INTERVAL),
    row(i, c) {
      const artifact = c.artifacts[i * DESIGN_ARTIFACT_INTERVAL];
      if (!artifact) return null;
      return {
        artifact_id: artifact.id,
        actor: artifact.owner,
        request_id: `seed-design-${i}`,
        version: 1,
        fingerprint: "seed",
        inverse: "[]",
      };
    },
  },
  version_contributors: {
    // One person per sampled version: same mapping as versions (i % 4 + 1).
    rows: (c) =>
      Math.min(c.count("version_contributors"), c.artifacts.length * 4),
    row(i, c) {
      const a = c.artifacts[Math.floor(i / 4)];
      const v = (i % 4) + 1;
      if (!a || v > (Math.floor(i / 4) % 4) + 1) return null;
      return {
        artifact_id: a.id,
        version: v,
        kind: "person",
        key: a.owner,
        user_id: a.owner,
        agent_name: null,
        agent_version: null,
        agent_via: null,
      };
    },
  },
  shares: {
    rows: (c) => c.count("shares"),
    row(i, c) {
      const a = c.artifacts[(i * 7) % c.artifacts.length];
      if (!a) return null;
      // Mostly members' addresses, some outside guests.
      const u = c.users[(i * 48271) % c.users.length];
      return {
        artifact_id: a.id,
        email: c.rand() < 0.8 && u ? u.email : `ext${i}@outside${i % 13}.org`,
        role: c.rand() < 0.7 ? "viewer" : "editor",
        created_by: a.owner,
        created_at: c.time(),
      };
    },
  },
  // #1292: an agent address follows an artifact; i keeps the key unique.
  follows: {
    rows: (c) => c.count("follows"),
    row(i, c) {
      const a = c.artifacts[(i * 13) % c.artifacts.length];
      const u = c.users[(i * 48271) % c.users.length];
      if (!a || !u) return null;
      return {
        user_id: u.id,
        artifact_id: a.id,
        namespace: `github.com/org${i % 17}/repo${i % 5}`,
        agent_name: `agent-${i}`,
        created_at: c.time(),
        last_notice_at: c.rand() < 0.5 ? c.time() : null,
      };
    },
  },
  share_notice_agents: {
    rows: (c) => c.count("share_notice_agents"),
    row(i, c) {
      const u = c.users[(i * 104729) % c.users.length];
      if (!u) return null;
      return {
        user_id: u.id,
        namespace: `github.com/org${i % 17}/repo${i % 5}`,
        agent_name: `agent-${i}`,
        created_at: c.time(),
      };
    },
  },
  artifact_search: {
    rows: (c) => c.artifacts.length,
    row(i, c) {
      const a = c.artifacts[i];
      if (!a || a.deleted) return null;
      return {
        rowid: i + 1,
        artifact_id: a.id,
        title: words(c, 3),
        description: words(c, 8),
        body: words(c, 60),
      };
    },
  },
  reserved_artifacts: {
    rows: (c) => c.count("reserved_artifacts"),
    row(i, c) {
      const u = c.users[i % c.users.length];
      if (!u) return null;
      return { id: c.id("a"), user_id: u.id, created_at: c.time() };
    },
  },
  uploads: {
    rows: (c) => c.count("uploads"),
    row(i, c) {
      const a = c.artifacts[i % c.artifacts.length];
      if (!a) return null;
      const id = c.id("up");
      const consumed = c.rand() < 0.95 ? 1 : 0;
      const receivedAt = c.rand() < 0.97 ? c.time() : null;
      if (!consumed && receivedAt === null) c.openUploads.push(id);
      return {
        id,
        artifact_id: a.id,
        user_id: a.owner,
        r2_key: `uploads/${id}`,
        size: 1024 + c.int(5_000_000),
        content_type: c.pick(["text/html", "image/png", "application/pdf"]),
        path: c.pick(["index.html", "img/a.png", "doc.pdf"]),
        created_at: c.time(),
        consumed,
        received_at: receivedAt,
      };
    },
  },
  upload_chunks: {
    rows: (c) => Math.min(c.count("upload_chunks"), c.openUploads.length),
    // One chunk 0 per open upload (distinct primary keys).
    row(i, c) {
      const id = c.openUploads[i];
      if (!id) return null;
      return {
        upload_id: id,
        idx: 0,
        r2_key: `uploads/${id}.parts/0`,
        size: 1 + c.int(98_304),
        created_at: c.time(),
      };
    },
  },
  comment_pictures: {
    rows: (c) => c.count("comment_pictures"),
    row(i, c) {
      const a = c.artifacts[i % c.artifacts.length];
      if (!a) return null;
      const id = c.id("cp");
      const attached = c.rand() < 0.97;
      return {
        id,
        artifact_id: a.id,
        user_id: a.owner,
        type: c.pick(["image/png", "image/jpeg", "image/webp", "image/gif"]),
        r2_key: `comment-pictures/${a.id}/${id}`,
        bytes: 10_000 + c.int(2_000_000),
        w: 100 + c.int(2_400),
        h: 100 + c.int(2_400),
        expected_sha256: null,
        alt: null,
        comment_id: attached ? `c${i}` : null,
        thread_id: attached ? `t${i}` : null,
        created_at: c.time(),
        received_at: c.time(),
      };
    },
  },
  share_email_messages: {
    rows: (c) => c.count("share_email_messages"),
    row(i, c) {
      const u = c.users[i % c.users.length];
      if (!u) return null;
      return {
        message_id: c.id("msg"),
        user_id: u.id,
        created_at: c.time(),
        bounced_at: c.rand() < 0.01 ? c.time() : null,
      };
    },
  },
  share_email_events_seen: {
    rows: (c) => c.count("share_email_events_seen"),
    row: (_i, c) => ({ event_id: c.id("ev"), created_at: c.time() }),
  },
  share_email_pauses: {
    rows: (c) => Math.min(c.count("share_email_pauses"), c.users.length),
    row(i, c) {
      const u = c.users[i];
      if (!u) return null;
      return {
        user_id: u.id,
        until_at: c.time(),
        reason: c.pick(["bounced", "failed", "complained"]),
        created_at: c.time(),
      };
    },
  },
  // FREE_DATA_DAILY_WRITES_TOTAL: the install's single counter row.
  data_writes_total: {
    rows: (c) => c.count("data_writes_total"),
    row: (i, c) => ({
      id: i + 1,
      day: Math.floor(Date.now() / 86_400_000),
      n: c.int(5_000),
    }),
  },
  // #1623: the open-asks index. An ask names one or two people; most are
  // still open.
  // #2426 B, #2536: an ask shown in one of a page's [data-oa-ask] slots.
  artifact_ask_slots: {
    rows: (c) => c.count("artifact_ask_slots"),
    row(i, c) {
      const page = c.artifacts[(i * 89) % c.artifacts.length];
      const home = c.artifacts[(i * 971) % c.artifacts.length];
      const u = c.users[(i * 48271) % c.users.length];
      if (!page || !home || !u) return null;
      return {
        artifact_id: page.id,
        slot_key: `slot-${i}`,
        home_artifact_id: home.id,
        thread_id: c.id("th"),
        comment_id: c.id("cm"),
        note: c.rand() < 0.3 ? "Gates the landing." : null,
        placed_by: u.id,
        placed_agent: c.rand() < 0.5 ? "OA Manager" : null,
        created_at: c.time(),
      };
    },
  },
  user_words_copy_origins: {
    rows: (c) => Math.min(1, c.artifacts.length),
    row(i, c) {
      const page = c.artifacts[i];
      return page ? { artifact_id: page.id, imported_through: null } : null;
    },
  },
  user_words: {
    rows: (c) => c.count("user_words"),
    row(i, c) {
      const a = c.artifacts[i % c.artifacts.length];
      const u = c.users[i % c.users.length];
      if (!a || !u) return null;
      const body = words(c, 12);
      return {
        artifact_id: a.id,
        thread_id: c.id("th"),
        comment_id: c.id("cm"),
        kind: "typed_comment",
        user_id: u.id,
        at: new Date(c.time()).toISOString(),
        text: body,
        guest_text: body,
        keywords: JSON.stringify([...new Set(body.split(" "))]),
        guest_keywords: JSON.stringify([...new Set(body.split(" "))]),
        eligible: 0,
      };
    },
  },
  user_word_vectors: {
    rows: (c) => c.count("user_word_vectors"),
    row(i, c) {
      const a = c.artifacts[i % c.artifacts.length];
      const u = c.users[i % c.users.length];
      if (!a || !u) return null;
      return {
        vector_id: `w:${c.id("vec")}`,
        artifact_id: a.id,
        comment_id: c.id("cm"),
        kind: "typed_comment",
        user_id: u.id,
        at: new Date(c.time()).toISOString(),
        model: "seed",
      };
    },
  },
  artifact_asks: {
    rows: (c) => c.count("artifact_asks"),
    row(i, c) {
      const a = c.artifacts[(i * 97) % c.artifacts.length];
      const u = c.users[(i * 48271) % c.users.length];
      if (!a || !u) return null;
      const answered = c.rand() < 0.3 ? 1 : 0;
      return {
        artifact_id: a.id,
        thread_id: c.id("th"),
        comment_id: c.id("cm"),
        addressee: u.id,
        open: answered || c.rand() < 0.2 ? 0 : 1,
        answered,
      };
    },
  },
  // #2577: held requests to someone else's agent, their items and the "listens to" list.
  held_requests: {
    rows: (c) => c.count("held_requests"),
    row(i, c) {
      const a = c.artifacts[(i * 83) % c.artifacts.length];
      const r = c.users[(i * 6007) % c.users.length];
      const u = c.users[(i * 4021 + 1) % c.users.length];
      if (!a || !r || !u || r.id === u.id) return null;
      const t = Date.now() - c.int(7 * 86_400_000);
      return {
        id: `hrq_${i}`,
        receiver_id: r.id,
        sender_id: u.id,
        artifact_id: a.id,
        created_at: t,
        last_at: t,
        quiet_until: null,
      };
    },
  },
  held_request_items: {
    rows: (c) => c.count("held_request_items"),
    row(i, c) {
      const n = c.count("held_requests");
      return {
        id: c.id("hi"),
        request_id: `hrq_${i % n}`,
        thread_id: c.id("th"),
        comment_id: c.id("cm"),
        agent_key: `agent:seed${i}`,
        way: c.pick(["mention", "reply", "ask"]),
        state: "held",
        created_at: Date.now(),
        expires_at: Date.now() + 7 * 86_400_000,
      };
    },
  },
  agent_listens: {
    rows: (c) => c.count("agent_listens"),
    row(i, c) {
      const a = c.artifacts[(i * 71) % c.artifacts.length];
      const o = c.users[(i * 5003) % c.users.length];
      const m = c.users[(i * 3989 + 1) % c.users.length];
      if (!a || !o || !m || o.id === m.id) return null;
      const all = i % 3 === 0;
      return {
        id: c.id("al"),
        owner_id: o.id,
        member_id: m.id,
        scope: all ? "all" : "page",
        artifact_id: all ? null : a.id,
        until: Date.now() + 30 * 86_400_000,
        created_via: "allow_page",
        created_at: Date.now(),
        removed_at: null,
      };
    },
  },
  listed_deliveries: {
    rows: (c) => c.count("listed_deliveries"),
    row(i, c) {
      const a = c.artifacts[(i * 61) % c.artifacts.length];
      const r = c.users[(i * 5009) % c.users.length];
      const u = c.users[(i * 3989 + 1) % c.users.length];
      if (!a || !r || !u || r.id === u.id) return null;
      return {
        id: c.id("ld"),
        receiver_id: r.id,
        sender_id: u.id,
        artifact_id: a.id,
        comment_id: c.id("cm"),
        agent_key: `agent:seed${i}`,
        created_at: Date.now() - c.int(30 * 86_400_000),
      };
    },
  },
  // #2512 S2: the For you inbox's stored items; a third already read.
  inbox_later: {
    rows: (c) => c.count("inbox_later"),
    row(i, c) {
      const u = c.users[(i * 4003) % c.users.length];
      if (!u) return null;
      return {
        user_id: u.id,
        item_id: `ask:${c.id("cm")}`,
        until: Date.now() + c.int(24 * 3_600_000),
        used: 1,
        created_at: Date.now() - c.int(3_600_000),
      };
    },
  },
  agent_comment_activity: {
    rows: (c) => c.count("agent_comment_activity"),
    row(i, c) {
      const a = c.artifacts[i % c.artifacts.length];
      const u = c.users[i % c.users.length];
      return a && u
        ? {
            artifact_id: a.id,
            thread_id: c.id("th"),
            comment_id: c.id("cm"),
            owner_id: u.id,
            identity_id: c.id("ag"),
            created_at: Date.now() - i,
          }
        : null;
    },
  },
  inbox_agent_threads: {
    rows: (c) => c.count("inbox_agent_threads"),
    row(i, c) {
      const a = c.artifacts[i % c.artifacts.length];
      return a
        ? { artifact_id: a.id, thread_id: c.id("th"), people: "[]" }
        : null;
    },
  },
  inbox_items: {
    rows: (c) => c.count("inbox_items"),
    row(i, c) {
      const a = c.artifacts[(i * 89) % c.artifacts.length];
      const u = c.users[(i * 7919) % c.users.length];
      if (!a || !u) return null;
      const kind = c.pick(["reply", "comment", "share", "decision", "mention"]);
      return {
        id: c.id("ib"),
        user_id: u.id,
        kind,
        level: "update",
        key: `${kind}:${c.id("cm")}`,
        artifact_id: a.id,
        thread_id: c.id("th"),
        comment_id: c.id("cm"),
        actor: '{"kind":"user","ref":"seed","name":"Seed"}',
        excerpt: `seed item ${i}`,
        agent_name: kind === "mention" ? "Scout" : null,
        created_at: Date.now() - c.int(30 * 86_400_000),
        read_at: c.rand() < 0.33 ? Date.now() : null,
      };
    },
  },
  // #1499: folders come in chains of 4 (depth 1 to 4), each chain in one
  // personal space. Ids are derived from i so folder_paths and share_rows
  // can name them without a lookup.
  folders: {
    rows: (c) => c.count("folders"),
    row(i, c) {
      const u = c.users[Math.floor(i / 4) % c.users.length];
      if (!u) return null;
      const depth = (i % 4) + 1;
      const at = c.time();
      return {
        id: `fld-${i}`,
        space_id: u.id,
        parent_id: depth > 1 ? `fld-${i - 1}` : null,
        name: `folder ${i}`,
        // The depth-2 folder of each chain is sealed, as memory_projects binds only those (#1218).
        kind: depth === 2 ? "sealed" : "normal",
        depth,
        created_by: u.id,
        created_at: at,
        updated_at: at,
        deleted_at: c.rand() < 0.05 ? at : null,
        deleted_via: null,
      };
    },
  },
  assistant_github_grants: {
    rows: (c) => c.users.length,
    row(i, c) {
      const owner = c.users[i];
      return owner
        ? {
            owner: owner.id,
            revision: `grant-${i}`,
            app_id: null,
            updated_at: c.time(),
          }
        : null;
    },
  },
  assistant_prefs: {
    rows: (c) => Math.min(c.count("assistant_prefs"), c.users.length),
    row(i, c) {
      const u = c.users[i];
      if (!u) return null;
      return {
        user_id: u.id,
        model: null,
        custom_instructions: "",
        updated_at: c.time(),
      };
    },
  },
  connector_handoffs: {
    rows: (c) => c.count("connector_handoffs"),
    row(i, c) {
      const u = c.users[i % c.users.length];
      if (!u) return null;
      const created = c.time();
      return {
        token_hash: `handoff-hash-${i}`,
        user_id: u.id,
        name: `Connector ${i}`,
        server_url: `https://mcp-${i}.example.com/mcp`,
        auth_type: i % 2 === 0 ? "bearer" : "none",
        header_name: i % 4 === 1 ? "X-API-Key" : null,
        write_policy: i % 2 === 0 ? "ask_to_write" : "read_only",
        attach_to_assistants_json: '["hosted:assistant"]',
        state: "pending",
        expires_at: created + 900_000,
        created_at: created,
        completed_at: null,
      };
    },
  },
  // #5062. Seed one scope per subscriber, including personal spaces.
  ask_follows: {
    rows: (c) => c.count("ask_follows"),
    row(i, c) {
      const a = c.artifacts[i % c.artifacts.length];
      const u = c.users[i % c.users.length];
      if (!a || !u) return null;
      return {
        user_id: u.id,
        subscriber: `role:${c.id("r")}`,
        artifact_id: i % 3 === 0 ? a.id : null,
        folder_id: i % 3 === 1 ? `fld-${i % c.count("folders")}` : null,
        space_id: i % 3 === 2 ? u.id : null,
        created_at: c.time(),
      };
    },
  },
  folder_paths: {
    rows: (c) => c.count("folder_paths"),
    row(i, c) {
      const f = Math.floor(i / 4);
      const k = i % 4;
      if (f >= c.count("folders") || k > f % 4) return null;
      return {
        folder_id: `fld-${f}`,
        ancestor_id: `fld-${f - k}`,
        distance: k,
      };
    },
  },
  // #1218: a project key per sealed folder (the depth-2 folder of each chain),
  // bound to the folder's own owner.
  memory_projects: {
    rows: (c) =>
      Math.min(c.count("memory_projects"), Math.floor(c.count("folders") / 4)),
    row(i, c) {
      const f = i * 4 + 1;
      const u = c.users[Math.floor(f / 4) % c.users.length];
      if (!u || f >= c.count("folders")) return null;
      return {
        user_id: u.id,
        key: `github.com/seed/project-${i}`,
        folder_id: `fld-${f}`,
        created_at: c.time(),
      };
    },
  },
  // #4591: a namespace linked to a depth-1 normal folder of the same user.
  folder_project_links: {
    rows: (c) =>
      Math.min(
        c.count("folder_project_links"),
        Math.floor(c.count("folders") / 4),
      ),
    row(i, c) {
      const f = i * 4;
      const u = c.users[Math.floor(f / 4) % c.users.length];
      if (!u || f >= c.count("folders")) return null;
      return {
        user_id: u.id,
        namespace: `github.com/seed/link-${i}`,
        folder_id: `fld-${f}`,
        created_at: c.time(),
      };
    },
  },
  // #1218: the byte total of each bound folder, under the cap.
  memory_scopes: {
    rows: (c) => Math.min(c.count("memory_scopes"), c.count("memory_projects")),
    row(i, c) {
      const f = i * 4 + 1;
      if (f >= c.count("folders")) return null;
      return { folder_id: `fld-${f}`, bytes: (i * 97) % 25_600 };
    },
  },
  // #1218: a forget reason per member; the artifact id has no foreign key.
  memory_forgets: {
    rows: (c) => c.count("memory_forgets"),
    row(i, c) {
      const u = c.users[i % c.users.length];
      if (!u) return null;
      return {
        artifact_id: `forgot-${i}`,
        user_id: u.id,
        reason: `seed reason ${i}`,
        at: c.time(),
      };
    },
  },
  // #1218: L0/L1/L2 memory metadata per seeded artifact.
  memory_meta: {
    rows: (c) => Math.min(c.count("memory_meta"), c.artifacts.length),
    row(i, c) {
      const a = c.artifacts[i];
      if (!a) return null;
      const alwaysOn = i % 5 === 0 ? 1 : 0;
      return {
        artifact_id: a.id,
        user_id: a.owner,
        always_on: alwaysOn,
        always_on_version: alwaysOn ? 1 : null,
        always_on_title: alwaysOn ? `Seed memory ${i}` : null,
        always_on_chars: alwaysOn ? 32 : null,
        sources:
          i % 2 === 0
            ? JSON.stringify([{ kind: "artifact", id: a.id, version: 1 }])
            : null,
        last_used_at: c.time(),
        hit_count: i % 10,
        expires_at: null,
      };
    },
  },
  // #1218: always-on confirmation Ask card proposals.
  memory_always_on_proposals: {
    rows: (c) =>
      Math.min(c.count("memory_always_on_proposals"), c.artifacts.length),
    row(i, c) {
      const a = c.artifacts[i];
      if (!a) return null;
      return {
        id: `maop-${i}`,
        user_id: a.owner,
        artifact_id: a.id,
        version: 1,
        title: `Seed proposal ${i}`,
        ask_artifact_id: a.id,
        thread_id: `thr-mem-${i}`,
        comment_id: `cmt-mem-${i}`,
        status:
          i % 3 === 0 ? "pending" : i % 3 === 1 ? "confirmed" : "rejected",
        created_at: c.time(),
        decided_at: i % 3 === 0 ? null : c.time(),
      };
    },
  },
  share_rows: {
    rows: (c) => c.count("share_rows"),
    row(i, c) {
      const u = c.users[(i * 48271) % c.users.length];
      if (!u || i >= c.count("folders")) return null;
      const f = c.users[Math.floor(i / 4) % c.users.length];
      return {
        id: `shr-${i}`,
        resource_kind: "folder",
        resource_id: `fld-${i}`,
        grantee_kind: "email",
        grantee_id: u.email.toLowerCase(),
        role: ["viewer", "commenter", "editor"][i % 3],
        created_by: f ? f.id : u.id,
        created_at: c.time(),
      };
    },
  },
  confirm_effects: {
    rows: (c) => c.count("confirm_effects"),
    row(i, c) {
      const u = c.users[i % c.users.length];
      if (!u) return null;
      return {
        token_id: `tok-${Math.floor(i / 5)}`,
        principal: u.id,
        resource_kind: "artifact",
        resource_id: `art-${i}`,
        before: "{}",
        after: '{"view":true}',
        created_at: c.time(),
      };
    },
  },
  confirm_effect_members: {
    rows: (c) => c.count("confirm_effect_members"),
    row(i, c) {
      const u = c.users[i % c.users.length];
      if (!u) return null;
      return {
        token_id: `tok-${Math.floor(i / 5)}`,
        class_key: "class:member",
        user_id: u.id,
        created_at: c.time(),
      };
    },
  },
  // #1499: a few undrained entries, as after a lost drain.
  member_index_outbox: {
    rows: (c) => c.count("member_index_outbox"),
    row(i, c) {
      const u = c.users[i % c.users.length];
      return u ? { email: u.email } : null;
    },
  },
  gateway_grants: {
    rows: (c) => Math.min(c.count("gateway_grants"), c.users.length),
    row(i, c) {
      const u = c.users[i];
      if (!u) return null;
      const t = c.time();
      return {
        grant_id: `gwg-${i}`,
        user_id: u.id,
        first_seen_at: t,
        last_seen_at: t,
        revoked_at: i % 10 === 0 ? t : null,
      };
    },
  },
  revoke_outbox: {
    rows: (c) => c.count("revoke_outbox"),
    row(i, c) {
      const u = c.users[i % c.users.length];
      if (!u) return null;
      return {
        id: `rvk-${i}`,
        kind: "user",
        target_id: u.id,
        reason: "folder_unshare",
        created_at: c.time(),
        attempts: 0,
      };
    },
  },
  tokens: {
    rows: (c) => c.count("tokens"),
    row(i, c) {
      const u = c.users[(i * 3) % c.users.length];
      if (!u) return null;
      const id = c.id("t");
      c.tokens.push({ id, userId: u.id });
      return {
        id,
        user_id: u.id,
        label: `token ${i}`,
        token_hash: `${c.id("h")}${i}`,
        created_at: c.time(),
        last_used_at: c.rand() < 0.7 ? c.time() : null,
        revoked_at: c.rand() < 0.2 ? c.time() : null,
        versions_published: c.int(500),
      };
    },
  },
  // #2263: passkeys, single-use pick challenges, and the per-member switches.
  passkeys: {
    rows: (c) => c.count("passkeys"),
    row(i, c) {
      const u = c.users[(i * 5) % c.users.length];
      if (!u) return null;
      return {
        id: c.id("pk"),
        user_id: u.id,
        credential_id: `${c.id("cr")}${i}`,
        public_key: c.id("k"),
        alg: -7,
        sign_count: c.int(50),
        label: `Passkey ${i}`,
        created_at: c.time(),
        last_used_at: c.rand() < 0.5 ? c.time() : null,
        removal_at: c.rand() < 0.05 ? c.time() : null,
      };
    },
  },
  pick_assertions: {
    rows: (c) => c.count("pick_assertions"),
    row(i, c) {
      const u = c.users[(i * 11) % c.users.length];
      if (!u) return null;
      const at = c.time();
      return {
        id: c.id("pa"),
        user_id: u.id,
        kind: c.pick(["pick", "settings", "remove", "register"] as const),
        scope: `${c.id("sc")}${i}`,
        binding: c.id("b"),
        challenge: c.id("ch"),
        expires_at: at + 120_000,
        used_at: c.rand() < 0.5 ? at + 1000 : null,
        created_at: at,
      };
    },
  },
  inbox_mutes: {
    rows: (c) => Math.min(c.count("inbox_mutes"), c.users.length),
    row(i, c) {
      const u = c.users[i];
      if (!u) return null;
      return {
        user_id: u.id,
        kind: "agent",
        target_id: c.id("idn"),
        name: "Agent",
        created_at: c.time(),
      };
    },
  },
  push_subscriptions: {
    rows: (c) => Math.min(c.count("push_subscriptions"), c.users.length),
    row(i, c) {
      const u = c.users[i];
      if (!u) return null;
      return {
        id: c.id("ps"),
        user_id: u.id,
        endpoint: `https://fcm.googleapis.com/fcm/send/${c.id("ep")}`,
        p256dh: c.id("k"),
        auth: c.id("a"),
        label: null,
        needs_you: 1,
        updates: c.int(2),
        created_at: c.time(),
        last_sent_at: null,
      };
    },
  },
  stream_keys: {
    rows: (c) => Math.min(c.count("stream_keys"), c.users.length),
    row(i, c) {
      const u = c.users[i];
      if (!u) return null;
      return {
        id: c.id("sk"),
        user_id: u.id,
        label: `stream key ${i}`,
        token_hash: `${c.id("h")}sk${i}`,
        stream_name: "metrics",
        epoch: 0,
        created_at: c.time(),
        last_used_at: null,
        revoked_at: null,
      };
    },
  },
  stream_key_requests: {
    rows: (c) => Math.min(c.count("stream_key_requests"), c.users.length),
    row(i, c) {
      const u = c.users[i];
      if (!u) return null;
      return {
        id: c.id("sr"),
        user_id: u.id,
        machine_id: c.id("m"),
        stream_name: "metrics",
        label: `stream key request ${i}`,
        user_code: `K${String(i).padStart(3, "0")}-9Q2P`,
        poll_hash: `${c.id("h")}sr${i}`,
        outcome: "pending",
        created_at: c.time(),
        expires_at: c.time(),
        last_poll_at: null,
        decided_at: null,
        key_id: null,
        sealed_key: null,
        claimed_at: null,
      };
    },
  },
  apns_devices: {
    rows: (c) => Math.min(c.count("apns_devices"), c.users.length),
    row(i, c) {
      const u = c.users[i];
      if (!u) return null;
      return {
        id: c.id("ad"),
        user_id: u.id,
        device_token: c.id("tok").padEnd(64, "a"),
        environment: "production",
        bundle_id: "ai.openartifacts.app",
        label: null,
        installation_id: null,
        created_at: c.time(),
        last_sent_at: null,
      };
    },
  },
  push_pending: {
    rows: (c) => Math.min(c.count("push_pending"), c.users.length),
    row(i, c) {
      const u = c.users[i];
      if (!u) return null;
      const at = c.time();
      return {
        id: c.id("pp"),
        user_id: u.id,
        key: `ask:${c.id("c")}`,
        kind: "ask",
        artifact_id: c.id("art"),
        thread_id: c.id("t"),
        asker_name: "Agent",
        excerpt: "A question",
        send_after: at,
        created_at: at,
      };
    },
  },
  notification_prefs: {
    rows: (c) => Math.min(c.count("notification_prefs"), c.users.length),
    row(i, c) {
      const u = c.users[i];
      if (!u) return null;
      const quiet = c.rand() < 0.4;
      return {
        user_id: u.id,
        needs_you_browser: c.int(2),
        updates_browser: c.int(2),
        browser_all_asks: c.int(2),
        quiet_start: quiet ? "22:00" : null,
        quiet_end: quiet ? "07:00" : null,
        time_zone: "UTC",
        lock_detail: c.int(2),
        agent_requests_off: c.int(2),
        updated_at: c.time(),
      };
    },
  },
  passkey_settings: {
    rows: (c) => Math.min(c.count("passkey_settings"), c.users.length),
    row(i, c) {
      const u = c.users[i];
      if (!u) return null;
      return {
        user_id: u.id,
        ask_merge: c.int(2),
        ask_deploy: c.int(2),
        ask_delete: c.int(2),
        ask_share: c.int(2),
        ask_public: c.int(2),
        ask_command: 1,
        every_pick: c.int(2),
        updated_at: c.time(),
      };
    },
  },
  // #1291: approved bus machines (token hashes only) and pending device codes.
  bus_machines: {
    rows: (c) => c.count("bus_machines"),
    row(i, c) {
      const u = c.users[(i * 7) % c.users.length];
      if (!u) return null;
      const id = c.id("bm");
      c.busMachines.push({ id, userId: u.id });
      return {
        id,
        user_id: u.id,
        label: `machine ${i}`,
        token_hash: `${c.id("bh")}${i}`,
        created_at: c.time(),
        last_used_at: c.rand() < 0.7 ? c.time() : null,
        revoked_at: c.rand() < 0.2 ? c.time() : null,
      };
    },
  },
  // #6108: workspace-wide explicit bus role cache and per-owner sync watermarks.
  workspace_bus_roles: {
    rows: (c) => c.count("workspace_bus_roles"),
    row(i, c) {
      const u = c.users[(i * 11) % c.users.length];
      if (!u) return null;
      const name = `Role_${i}`;
      return {
        user_id: u.id,
        role_id: c.id("br"),
        role_name: name,
        role_name_lower: name.toLowerCase(),
        updated_at: c.time(),
      };
    },
  },
  workspace_bus_role_sync: {
    rows: (c) => Math.min(c.count("workspace_bus_role_sync"), c.users.length),
    row(i, c) {
      const u = c.users[i];
      if (!u) return null;
      return {
        user_id: u.id,
        synced_at: c.time(),
      };
    },
  },
  // #6109: per-member 5-screen onboarding wizard progress & profile.
  user_onboarding: {
    rows: (c) => Math.min(c.count("user_onboarding"), c.users.length),
    row(i, c) {
      const u = c.users[i];
      if (!u) return null;
      const roles = [
        "founder_exec",
        "product",
        "engineering",
        "design",
        "operations",
        "research",
        "other",
      ] as const;
      const useCases = [
        "personal_notes",
        "team_docs",
        "product_engineering",
        "client_deliverables",
        "writing_kb",
      ] as const;
      const sizes = ["just_me", "2_10", "11_50", "51_200", "200_plus"] as const;
      const useCase = useCases[i % useCases.length];
      const t = c.time();
      return {
        user_id: u.id,
        role: roles[i % roles.length],
        use_case: useCase,
        company_size: useCase === "team_docs" ? sizes[i % sizes.length] : null,
        current_step: (i % 5) + 1,
        completed_steps_json: "[1,2]",
        starter_artifact_id: null,
        bg_memory_opt_in: i % 2,
        completed_at: i % 3 === 0 ? t : null,
        dismissed_at: null,
        updated_at: t,
      };
    },
  },
  // #2552: the latest update report of some machines (one row each).
  bus_machine_updates: {
    rows: (c) => Math.min(c.count("bus_machine_updates"), c.busMachines.length),
    row(i, c) {
      const id = c.busMachines[i]?.id;
      if (id === undefined) return null;
      const at = c.time();
      const switching = c.rand() < 0.1;
      return {
        machine_id: id,
        event: switching ? "switching" : "updated",
        from_version: "0.186.0",
        to_version: "0.187.0",
        reason: "ok",
        detail: null,
        rescue_version: 1,
        reported_at: at,
        switching_at: switching ? at : null,
        last_hello_at: at,
        stopped_at: null,
      };
    },
  },
  bus_device_codes: {
    rows: (c) => c.count("bus_device_codes"),
    row(i, c) {
      const u = c.users[(i * 11) % c.users.length];
      const approved = c.rand() < 0.5;
      return {
        id: c.id("dc"),
        device_code_hash: `${c.id("dh")}${i}`,
        user_code: `${c.id("uc")}${i}`,
        label: `machine ${i}`,
        ip_tag: c.id("ip"),
        created_at: c.time(),
        expires_at: c.time(),
        last_poll_at: c.rand() < 0.5 ? c.time() : null,
        user_id: approved && u ? u.id : null,
        approved_at: approved ? c.time() : null,
        denied_at: null,
      };
    },
  },
  desktop_connections: {
    rows: (c) => Math.min(c.count("desktop_connections"), c.tokens.length),
    row(i, c) {
      const token = c.tokens[i];
      if (!token) return null;
      const state = c.weighted({
        added: 25,
        checking: 5,
        verified: 65,
        auth: 5,
      });
      return {
        token_id: token.id,
        user_id: token.userId,
        origin: "https://workspace.example.com",
        client: c.pick(["cursor", "vscode", "claude-desktop", "codex"]),
        attempt: c.id("setup"),
        state,
        request_id: state === "added" || state === "auth" ? null : c.id("req"),
        updated_at: c.time(),
      };
    },
  },
  desktop_auth_codes: {
    rows: (c) => c.count("desktop_auth_codes"),
    row(i, c) {
      const u = c.users[(i * 7) % c.users.length];
      if (!u) return null;
      const at = c.time();
      return {
        token_hash: `${c.id("da")}${i}`,
        kind: i % 2 === 0 ? "consent" : "code",
        user_id: u.id,
        redirect_uri: `http://127.0.0.1:${40000 + (i % 10000)}/auth/callback`,
        code_challenge: `${c.id("cc")}${i}`.padEnd(43, "a").slice(0, 43),
        state: `${c.id("st")}${i}`.padEnd(24, "b").slice(0, 24),
        created_at: at,
        expires_at: at + 300_000,
      };
    },
  },
  agent_grants: {
    rows: (c) => c.count("agent_grants"),
    row(i, c) {
      const u = c.users[(i * 5) % c.users.length];
      if (!u) return null;
      return {
        grant_id: c.id("gr"),
        user_id: u.id,
        label: c.rand() < 0.5 ? "Claude Code" : null,
        last_used_at: c.rand() < 0.8 ? c.time() : null,
        client_version: "2.1.0",
        versions_published: c.int(500),
      };
    },
  },
  login_codes: {
    rows: (c) => c.count("login_codes"),
    row(i, c) {
      const at = c.time();
      return {
        email_key: `k${i % 1000}`,
        request_id: c.id("r"),
        code_hash: c.id("h"),
        expires_at: at + 600_000,
        attempts: c.int(3),
        created_at: at,
      };
    },
  },
  oauth_kv: {
    rows: (c) => c.count("oauth_kv"),
    row(i, c) {
      const kind = c.pick(["grant", "token", "client"]);
      return {
        key: `${kind}:${c.id("k")}${i}`,
        value: `{"kind":"${kind}","data":"${c.id("v")}"}`,
        expires_at: kind === "client" ? null : c.time(),
        metadata: kind === "grant" ? '{"label":"Claude Code"}' : null,
      };
    },
  },
  counters: {
    rows: (c) => c.count("counters"),
    row: (i, c) => ({
      key: `rate:${i}`,
      n: c.int(1000),
      day: `2026-${String(1 + (i % 12)).padStart(2, "0")}-01`,
    }),
  },
  creator_months: {
    rows: (c) => c.count("creator_months"),
    // (month, user_id) is the key: i walks the twelve months, then the next user.
    row: (i, c) => ({
      month: `2026-${String(1 + (i % 12)).padStart(2, "0")}`,
      user_id: `u${Math.floor(i / 12)}`,
      source: c.pick(["version", "data"]),
      first_at: c.time(),
    }),
  },
  email_optouts: {
    rows: (c) => c.count("email_optouts"),
    row: (i, c) => ({
      address_hash: `${i.toString(16).padStart(64, "0")}`,
      created_at: c.time(),
    }),
  },
  settings: {
    rows: (c) => Math.min(c.count("settings"), 20),
    row: (i) => ({ key: `setting_${i}`, value: '{"on":true}' }),
  },
  audit_events: {
    // First a user.status row for every removed or suspended user (its
    // latest, which is what 0021's backfill reads), then the general mix.
    rows: (c) => c.count("audit_events"),
    row(i, c) {
      c.changed ??= c.users.filter((u) => u.status !== "active");
      const changed = c.changed;
      const at = START + Math.floor((SPAN * i) / c.count("audit_events"));
      const actor = c.users[c.int(Math.ceil(c.users.length / 50))];
      const base = {
        id: c.id("ev"),
        at,
        actor_kind: "user",
        actor_id: actor?.id ?? null,
        space_id: null,
        actor_cred_kind: c.rand() < 0.5 ? "session" : "token",
        actor_cred_id: null,
      };
      // The changed users' rows go at the end of the log (the latest).
      const tail = c.count("audit_events") - changed.length;
      if (i >= tail) {
        const u = changed[i - tail];
        if (u) {
          return {
            ...base,
            action: "user.status",
            target_type: "user",
            target_id: u.id,
            detail: JSON.stringify({ status: u.status, reason: u.reason }),
          };
        }
      }
      const action = c.weighted(AUDIT_ACTIONS);
      const target = TARGET[action.split(".")[0] ?? ""] ?? "artifact";
      const targetId =
        target === "user"
          ? c.pick(c.users).id
          : target === "space"
            ? c.sharedSpaces.length
              ? c.pick(c.sharedSpaces)
              : null
            : target === "directory"
              ? null
              : c.artifacts.length
                ? c.pick(c.artifacts).id
                : null;
      const detail =
        action === "user.status"
          ? JSON.stringify({ status: "active", reason: "admin" })
          : action.startsWith("version.")
            ? JSON.stringify({ version: 1 + c.int(4), bytes: c.int(100_000) })
            : "{}";
      return {
        ...base,
        action,
        target_type: target,
        target_id: targetId,
        detail,
      };
    },
  },
  github_repos: {
    rows: (c) => c.count("github_repos"),
    row: (i, c) => {
      const t = c.time();
      const admin = c.users[0]?.id ?? null;
      return {
        repo: `org/repo-${i}`,
        visibility: i % 2 === 0 ? "private" : "public",
        installation_id: 1000 + i,
        insider_logins: '["octocat"]',
        added_by: admin,
        suspended_at: null,
        created_at: t,
        updated_at: t,
      };
    },
  },
  github_repo_access: {
    rows: (c) => c.count("github_repo_access"),
    row(i, c) {
      const nRepos = Math.max(1, c.count("github_repos"));
      const uIdx = Math.floor(i / nRepos);
      const u = c.users[uIdx];
      if (!u) return null;
      return {
        repo: `org/repo-${i % nRepos}`,
        user_id: u.id,
        granted_by: c.users[0]?.id ?? null,
        created_at: c.time(),
      };
    },
  },
  github_follows: {
    rows: (c) => c.count("github_follows"),
    row(i, c) {
      const u = c.users[(i * 7) % c.users.length];
      if (!u) return null;
      const nRepos = Math.max(1, c.count("github_repos"));
      const repo = `org/repo-${i % nRepos}`;
      const pr = 1 + i;
      return {
        user_id: u.id,
        repo,
        target_kind: "pr",
        pr_number: pr,
        target_id: `github:${repo}#${pr}`,
        namespace: "github.com/open-artifacts-ai/open-artifacts",
        agent_name: `agent-${i % 5}`,
        created_at: c.time(),
        last_notice_at: null,
      };
    },
  },
  github_prs: {
    rows: (c) => c.count("github_prs"),
    row: (i, c) => {
      const nRepos = Math.max(1, c.count("github_repos"));
      return {
        repo: `org/repo-${i % nRepos}`,
        pr_number: 1 + i,
        head_sha: `${i.toString(16).padStart(40, "0")}`,
        is_same_repo: 1,
        closed: 0,
        updated_at: c.time(),
      };
    },
  },
  github_branch_heads: {
    rows: (c) => c.count("github_branch_heads"),
    row: (i, c) => {
      const nRepos = Math.max(1, c.count("github_repos"));
      return {
        repo: `org/repo-${i % nRepos}`,
        ref_hash: `${i.toString(16).padStart(64, "0")}`,
        head_sha: `${(i + 1).toString(16).padStart(40, "0")}`,
        updated_at: c.time(),
      };
    },
  },
  github_deliveries: {
    rows: (c) => c.count("github_deliveries"),
    row: (i, c) => ({
      delivery_id: `del_${i}`,
      body_sha256: `${i.toString(16).padStart(64, "0")}`,
      received_at: c.time(),
    }),
  },
  github_events: {
    rows: (c) => c.count("github_events"),
    row: (i, c) => {
      const nRepos = Math.max(1, c.count("github_repos"));
      return {
        id: `ge_${i}`,
        delivery_id: `del_${i}`,
        repo: `org/repo-${i % nRepos}`,
        kind: "pr_opened",
        pr_number: 1 + i,
        commit_sha: `${i.toString(16).padStart(40, "0")}`,
        result: null,
        insider: 1,
        pushed: 1,
        received_at: c.time(),
      };
    },
  },
  github_app_config: {
    rows: (c) => Math.min(c.count("github_app_config"), 1),
    row: (_i, c) => {
      const t = c.time();
      return {
        id: "default",
        app_id: "123456",
        app_slug: "oa-github-app",
        permissions_ok: 1,
        permissions_error: null,
        permissions_checked_at: t,
        connected_by: c.users[0]?.id ?? null,
        created_at: t,
        updated_at: t,
      };
    },
  },
  github_read_cache: {
    rows: (c) => c.count("github_read_cache"),
    row: (i, c) => {
      const nRepos = Math.max(1, c.count("github_repos"));
      const t = c.time();
      return {
        cache_key: `${i.toString(16).padStart(64, "0")}`,
        repo: `org/repo-${i % nRepos}`,
        kind: "pr",
        etag: `"etag-${i}"`,
        payload_json: "{}",
        fetched_at: t,
        expires_at: t + 30_000,
      };
    },
  },
  artifact_slug_redirects: {
    rows: (c) =>
      Math.min(c.count("artifact_slug_redirects"), c.artifacts.length),
    row: (i, c) => {
      const a = c.artifacts[i] ?? c.pick(c.artifacts);
      return {
        owner_id: a.owner,
        old_slug: `old-slug-${i}`,
        artifact_id: a.id,
        created_at: c.time(),
      };
    },
  },
  user_artifact_pins: {
    rows: (c) =>
      Math.min(
        c.count("user_artifact_pins"),
        c.users.length * c.artifacts.length,
      ),
    // One distinct (user, page) pair per row: user i mod U, page i div U.
    row(i, c) {
      const u = c.users[i % c.users.length];
      const a = c.artifacts[Math.floor(i / c.users.length)];
      if (!u || !a) return null;
      return { user_id: u.id, artifact_id: a.id, created_at: c.time() };
    },
  },
  artifact_attachments: {
    rows: (c) =>
      Math.min(
        c.count("artifact_attachments"),
        Math.max(0, c.artifacts.length - 1),
      ),
    // A chain of distinct pairs: page i holds page i + 1 (never itself).
    row(i, c) {
      const p = c.artifacts[i];
      const a = c.artifacts[i + 1];
      if (!p || !a || p.id === a.id) return null;
      return {
        id: c.id("att"),
        parent_artifact_id: p.id,
        attached_artifact_id: a.id,
        label: null,
        position: 0,
        attached_by: null,
        created_at: new Date(c.time()).toISOString(),
      };
    },
  },
  user_handle_redirects: {
    rows: (c) => Math.min(c.count("user_handle_redirects"), c.users.length),
    row: (i, c) => ({
      old_handle: `old-handle-${i}`,
      user_id: c.users[i].id,
      created_at: c.time(),
    }),
  },
  signature_requests: {
    rows: (c) => c.count("signature_requests"),
    row(i, c) {
      const a = c.artifacts[i % c.artifacts.length];
      if (!a) return null;
      const id = c.id("sr");
      const t = c.time();
      c.signatureRequests.push(id);
      return {
        id,
        artifact_id: a.id,
        owner_id: a.owner,
        version: 1,
        content_hash: i.toString(16).padStart(64, "0"),
        status: "pending",
        supersedes_id: null,
        title: `Agreement ${i}`,
        message: null,
        consent_text_version: "2026-12-06-v1",
        certificate_json: null,
        certificate_sig: null,
        certificate_kid: null,
        created_at: t,
        completed_at: null,
        updated_at: t,
      };
    },
  },
  signature_parties: {
    rows: (c) => c.count("signature_parties"),
    row(i, c) {
      const reqId = c.signatureRequests[i % c.signatureRequests.length];
      if (!reqId) return null;
      const id = c.id("sp");
      c.signatureParties.push({ id, requestId: reqId });
      return {
        id,
        request_id: reqId,
        name: `Signer ${i}`,
        email: `signer${i}@example.com`,
        role: "signer",
        org: null,
        status: "pending",
        signed_at: null,
        signed_user_id: null,
        auth_method: null,
        typed_legal_name: null,
        consent_accepted_at: null,
        consent_ip_hash: null,
        user_agent_hash: null,
        created_at: c.time(),
      };
    },
  },
  signature_events: {
    rows: (c) => c.count("signature_events"),
    row(i, c) {
      const party = c.signatureParties[i % c.signatureParties.length];
      if (!party) return null;
      const u = c.users[i % c.users.length];
      return {
        id: c.id("se"),
        request_id: party.requestId,
        party_id: party.id,
        event_type: "request.created",
        actor_id: u?.id ?? null,
        actor_kind: "user",
        metadata_json: null,
        created_at: c.time(),
      };
    },
  },
  revoked_sessions: {
    rows: (c) => c.count("revoked_sessions"),
    row(i, c) {
      return {
        sid: `${c.id("sid")}_${i}`,
        expires_at: c.time() + 30 * 86_400_000,
      };
    },
  },
  signing_public_keys: {
    rows: (c) => c.count("signing_public_keys"),
    row(i, c) {
      return {
        kid: `oa-ed25519-${i.toString(16).padStart(16, "0")}`,
        x: `${i.toString(16).padStart(16, "0")}${"A".repeat(27)}`,
        created_at: c.time(),
      };
    },
  },
  ask_effects: {
    rows: (c) => c.count("ask_effects"),
    row(i, c) {
      const page = c.artifacts[i % c.artifacts.length];
      const user = c.users[i % c.users.length];
      if (!page || !user) return null;
      const id = c.id("effect");
      const created = c.time();
      const threadId = `effect_thread_${i}`;
      const commentId = `effect_comment_${i}`;
      const optionId = `confirm_folder_move_${id}`;
      const committed = i % 2 === 0;
      return {
        id,
        ask_ref: `artifact:${page.id}:${threadId}:${commentId}`,
        kind: "folder_move",
        actor_id: user.id,
        ask_artifact_id: page.id,
        target_artifact_id: page.id,
        confirm_option_id: optionId,
        cancel_option_id: "cancel_folder_move",
        payload_json: JSON.stringify({
          askArtifactId: page.id,
          threadId,
          commentId,
          action: "artifact.move_folder",
          itemId: page.id,
          destinationId: null,
          confirmToken: `tok_${i}.sig`,
          previewBody: "Move preview",
          previewQuestion: "Confirm move?",
        }),
        status: committed ? "committed" : "pending",
        result_json: committed
          ? JSON.stringify({
              optionId,
              result: { move: { kind: "artifact", alreadyCompleted: true } },
            })
          : null,
        created_at: created,
        expires_at: created + 600_000,
        decided_at: committed ? created + 1000 : null,
      };
    },
  },
  folder_move_confirms: {
    rows: (c) => c.count("folder_move_confirms"),
    row(i, c) {
      const a = c.artifacts[i % c.artifacts.length];
      const u = c.users[i % c.users.length];
      if (!a || !u) return null;
      const now = c.time();
      return {
        id: c.id("fmc"),
        comment_id: `cm_${c.id("fmc")}_${i}`,
        ask_artifact_id: a.id,
        thread_id: `th_${i}`,
        actor_id: u.id,
        action: i % 2 === 0 ? "artifact.move_folder" : "folder.move",
        item_id: a.id,
        destination_id: null,
        confirm_token: `tok_${i}.sig`,
        preview_body: `Move preview ${i}`,
        preview_question: `Confirm move ${i}?`,
        status: "pending",
        created_at: now,
        expires_at: now + 10 * 60_000,
      };
    },
  },
  inline_edit_superseded_keys: {
    rows: (c) => c.count("inline_edit_superseded_keys"),
    row(i, c) {
      const a = c.artifacts[i % c.artifacts.length];
      if (!a) return null;
      return {
        r2_key: `files/${a.id}/${c.id("ie")}`,
        artifact_id: a.id,
        superseded_at: c.time(),
      };
    },
  },
  inbox_saved_filters: {
    rows: (c) => c.count("inbox_saved_filters"),
    row(i, c) {
      const u = c.users[(i * 4003) % c.users.length];
      if (!u) return null;
      const at = new Date(c.time()).toISOString();
      return {
        id: c.id("isf"),
        user_id: u.id,
        name: `Filter ${i}`,
        query: i % 2 === 0 ? "is:unread" : "type:ask is:open",
        position: i % 10,
        created_at: at,
        updated_at: at,
      };
    },
  },
  xshare_out: {
    rows: (c) => c.count("xshare_out"),
    row(i, c) {
      const a = c.artifacts[i % c.artifacts.length];
      if (!a) return null;
      return {
        grant_id: c.id("out"),
        artifact: a.id,
        recipient: `reader${i}@remote.example`,
        sender: a.owner,
        rev: 1,
        event: "grant",
        since_s: Math.floor(c.time() / 1000),
        next_s: 0,
      };
    },
  },
  xshare_in: {
    rows: (c) => c.count("xshare_in"),
    row(i, c) {
      const u = c.users[i % c.users.length];
      if (!u) return null;
      return {
        id: c.id("in"),
        uid: u.id,
        issuer: `https://home${i % 20}.example`,
        grant_id: c.id("grant"),
        artifact: c.id("remote"),
        recipient: u.email,
        sender: `sender${i}@remote.example`,
        title: `Page ${i}`,
        rev: 1,
        role: "viewer",
        state: i % 2 ? "accepted" : "pending",
        updated_s: Math.floor(c.time() / 1000),
      };
    },
  },
  xshare_policy: {
    rows: (c) => c.count("xshare_policy"),
    row(i, c) {
      const u = c.users[i % c.users.length];
      if (!u) return null;
      return {
        scope: u.id,
        kind: "person",
        subject: `sender${i}@remote.example`,
        decision: "block",
      };
    },
  },
  xshare_seen: {
    rows: (c) => c.count("xshare_seen"),
    row(i, c) {
      return {
        issuer: `https://home${i % 20}.example`,
        nonce: c.id("nonce"),
        expires_s: Math.floor(c.time() / 1000) + 300,
      };
    },
  },
  ai_credit_accounts: {
    rows: (c) => c.count("ai_credit_accounts"),
    row(i, c) {
      return {
        scope_id: i === 0 ? "workspace" : `scope_${i}`,
        prepaid_balance_micro_usd: 5_000_000,
        auto_reload_enabled: 0,
        auto_reload_threshold_micro_usd: 1_000_000,
        auto_reload_pack_usd: 5,
        auto_reload_monthly_cap_micro_usd: 20_000_000,
        auto_reload_month: "2026-12",
        auto_reload_month_spent_micro_usd: 0,
        updated_at: c.time(),
      };
    },
  },
  // #5705: a page waiting to be indexed, so it holds no vector ID.
  library_search_state: {
    rows: (c) => c.artifacts.length,
    row(i, c) {
      const page = c.artifacts[i];
      return page
        ? {
            artifact_id: page.id,
            source_seq: 1,
            indexed_seq: 0,
            projection_hash: null,
            active_id: null,
            priority: i % 2,
            due_at: 0,
            attempts: 0,
          }
        : null;
    },
  },
  library_search_changes: {
    rows: (c) => c.artifacts.length,
    row(i, c) {
      const page = c.artifacts[i];
      return page ? { artifact_id: page.id } : null;
    },
  },
  library_search_cursors: {
    rows: (c) => c.users.length,
    row(i, c) {
      const owner = c.users[i];
      return owner
        ? {
            id: `library-cursor-${i}`,
            user_id: owner.id,
            digest: "0".repeat(64),
            results: '{"hits":[],"tail":false}',
            expires_at: c.time(),
          }
        : null;
    },
  },
  // #5718 Knowledge Graph Slice 1.
  artifact_links: {
    rows: (c) => (c.artifacts.length >= 2 ? 1 : 0),
    row(i, c) {
      const src = c.artifacts[i];
      const dst = c.artifacts[i + 1];
      return src && dst
        ? {
            id: `kg-link-${i}`,
            source_artifact_id: src.id,
            source_comment_id: null,
            source_thread_id: null,
            target_artifact_id: dst.id,
            target_thread_id: null,
            target_comment_id: null,
            link_kind: "artifact_ref",
            created_by: null,
            created_at: c.time(),
            updated_at: c.time(),
          }
        : null;
    },
  },
  entities: {
    rows: () => 2,
    row(i, c) {
      return i === 0
        ? {
            id: `kg-ent-${i}`,
            kind: "company",
            canonical_key: "domain:acme.example",
            display_name: "acme.example",
            aliases_json: "[]",
            created_at: c.time(),
            updated_at: c.time(),
          }
        : {
            id: `kg-ent-${i}`,
            kind: "person",
            canonical_key: "email:seed@acme.example",
            display_name: "Seed User",
            aliases_json: "[]",
            created_at: c.time(),
            updated_at: c.time(),
          };
    },
  },
  artifact_entities: {
    rows: (c) => (c.artifacts.length >= 1 ? 1 : 0),
    row(i, c) {
      const page = c.artifacts[i];
      return page
        ? {
            artifact_id: page.id,
            entity_id: "kg-ent-0",
            source: "auto_domain",
            status: "confirmed",
            confidence: 1.0,
            evidence: "seed@acme.example",
            created_by: null,
            reviewed_by: null,
            reviewed_at: null,
            created_at: c.time(),
            updated_at: c.time(),
          }
        : null;
    },
  },
  kg_auto_extract_rules: {
    rows: () => 1,
    row(i, c) {
      return {
        id: `kg-rule-${i}`,
        scope_kind: "folder",
        scope_id: `kg-folder-${i}`,
        enabled: 0,
        updated_by: null,
        created_at: c.time(),
        updated_at: c.time(),
      };
    },
  },
  // #5643: one open batch and one waiting proposal per member.
  memory_proposal_batches: {
    rows: (c) => c.users.length,
    row(i, c) {
      const owner = c.users[i];
      const at = c.time();
      return owner
        ? {
            id: `proposal-batch-${i}`,
            owner_id: owner.id,
            status: "pending",
            created_at: at,
            updated_at: at,
            resolved_at: null,
          }
        : null;
    },
  },
  memory_proposals: {
    rows: (c) => c.users.length,
    row(i, c) {
      const owner = c.users[i];
      const at = c.time();
      return owner
        ? {
            id: `proposal-${i}`,
            batch_id: `proposal-batch-${i}`,
            owner_id: owner.id,
            source: i % 2 ? "distill" : "agent",
            title: `Proposal ${i}`,
            summary: words(c, 6),
            body: words(c, 20),
            scope: "global",
            project_key: null,
            cadence: "onDemand",
            provenance_json: "{}",
            redaction_count: 0,
            status: "pending",
            approved_artifact_id: null,
            created_at: at,
            updated_at: at,
            resolved_at: null,
          }
        : null;
    },
  },
  email_capture_addresses: {
    rows: (c) => c.users.length,
    row(i, c) {
      const user = c.users[i];
      const at = c.time();
      const alpha = "abcdefghijklmnopqrstuvwxyz234567";
      let n = i;
      let tok = "";
      for (let j = 0; j < 32; j++) {
        tok = alpha[n % 32] + tok;
        n = Math.floor(n / 32);
      }
      return user
        ? {
            user_id: user.id,
            local_part_token: tok,
            enabled: 1,
            sender_policy: i % 2 ? "any_verified" : "own_email_only",
            created_at: at,
            rotated_at: at,
            updated_at: at,
          }
        : null;
    },
  },
  chrome_extension_prefs: {
    rows: (c) => c.users.length,
    row(i, c) {
      const user = c.users[i];
      const at = c.time();
      return user
        ? {
            user_id: user.id,
            offer_dismissed_at: i % 3 === 0 ? at : null,
            updated_at: at,
          }
        : null;
    },
  },
  assistant_threads: {
    rows: (c) => Math.min(c.count("assistant_threads"), c.users.length),
    row(i, c) {
      const u = c.users[i];
      return u ? { user_id: u.id, updated_at: c.time() } : null;
    },
  },
  assistant_thread_messages: {
    rows: (c) => c.count("assistant_thread_messages"),
    row(i, c) {
      const u = c.users[i % c.users.length];
      return u
        ? {
            user_id: u.id,
            seq: Math.floor(i / c.users.length) + 1,
            id: c.id("atm"),
            author: i % 2 ? "assistant" : "user",
            body: "A message",
            created_at: c.time(),
          }
        : null;
    },
  },
  assistant_thread_sends: {
    rows: (c) => c.count("assistant_thread_sends"),
    row(i, c) {
      const u = c.users[i % c.users.length];
      return u
        ? {
            user_id: u.id,
            chain_id: `chain-${i}`,
            message_seq: 1,
            agent: "Design",
            state: "pending",
            created_at: c.time(),
          }
        : null;
    },
  },
  assistant_thread_pictures: {
    rows: (c) => c.count("assistant_thread_pictures"),
    row(i, c) {
      const u = c.users[i % c.users.length];
      if (!u) return null;
      const id = c.id("lp");
      const attached = i === 0 || c.rand() < 0.95;
      const entryId = attached ? `m${i}` : null;
      const position = i % 4;
      if (entryId) {
        c.assistantThreadPictures.push({
          id,
          userId: u.id,
          entryId,
          position,
        });
      }
      return {
        id,
        user_id: u.id,
        type: c.pick(["image/png", "image/jpeg", "image/webp", "image/gif"]),
        r2_key: `assistant-thread/${u.id}/${id}`,
        bytes: 10_000 + c.int(2_000_000),
        w: 100 + c.int(1_568),
        h: 100 + c.int(1_568),
        expected_sha256: null,
        alt: null,
        status: attached ? "attached" : "received",
        claim_token: null,
        claimed_at: null,
        entry_id: entryId,
        position,
        created_at: c.time(),
        received_at: c.time(),
      };
    },
  },
  assistant_thread_message_pictures: {
    rows: (c) =>
      Math.min(
        c.count("assistant_thread_message_pictures"),
        c.assistantThreadPictures.length,
      ),
    row(i, c) {
      const p = c.assistantThreadPictures[i];
      if (!p) return null;
      return {
        user_id: p.userId,
        entry_id: p.entryId,
        picture_id: p.id,
        position: p.position,
      };
    },
  },
  memory_distill_receipts: {
    rows: (c) => Math.min(c.users.length, 20),
    row(i, c) {
      const owner = c.users[i];
      const at = c.time();
      return owner
        ? {
            owner_id: owner.id,
            receipt_id: `receipt-${i}`,
            payload_hash: "0".repeat(64),
            status: "completed",
            reservation_id: null,
            input_tokens: 100,
            output_tokens: 50,
            result_json:
              '{"batchId":null,"staged":[],"skipped":[],"pending":0}',
            error_code: null,
            error_message: null,
            created_at: at,
            updated_at: at,
            expires_at: at + 7 * 86_400_000,
          }
        : null;
    },
  },
  ai_credit_allocations: {
    rows: (c) => c.users.length,
    row(i, c) {
      const member = c.users[i];
      return member
        ? {
            scope_id: "workspace",
            user_id: member.id,
            remaining_micro_usd: Math.floor(5_000_000 / c.users.length),
            revision: `assignment-${i}`,
            updated_at: c.time(),
          }
        : null;
    },
  },
  ai_credit_allowances: {
    rows: (c) => c.count("ai_credit_allowances"),
    row(i, c) {
      const month = String((i % 12) + 1).padStart(2, "0");
      const year = 2026 + Math.floor(i / 12);
      const t = c.time();
      return {
        scope_id: "workspace",
        period_key: `${year}-${month}`,
        plan_tier: "team",
        seat_count: 2,
        granted_micro_usd: 4_000_000,
        used_micro_usd: 50_000,
        created_at: t,
        updated_at: t,
      };
    },
  },
  ai_credit_reservations: {
    rows: (c) => c.count("ai_credit_reservations"),
    row(i, c) {
      const u = c.users[i % c.users.length];
      const t = c.time();
      return {
        id: c.id("res"),
        scope_id: "workspace",
        user_id: u ? u.id : "u_seed",
        period_key: "2026-12",
        model: "@cf/deepseek-ai/deepseek-v4.1-flash-1214",
        reserved_micro_usd: 5_000,
        state: i % 5 === 0 ? "released" : "settled",
        created_at: t,
        expires_at: t + 120_000,
        settled_at: t + 1_000,
      };
    },
  },
  ai_byok_credentials: {
    rows: () => 1,
    row(_i, c) {
      const t = c.time();
      return {
        scope_owner: "workspace",
        provider: "anthropic",
        endpoint: "https://api.anthropic.com/v1",
        model: "claude-opus-5-6",
        key_ciphertext: "1.seed",
        key_version: "1",
        key_last4: "seed",
        fallback_to_oa_credits: 0,
        revision: 1,
        tombstone: 0,
        created_at: t,
        updated_at: t,
      };
    },
  },
  ai_turn_admissions: {
    rows: (c) => c.count("ai_turn_admissions"),
    row(i, c) {
      const u = c.users[i % c.users.length];
      const t = c.time();
      return {
        id: c.id("adm"),
        scope_id: "workspace",
        user_id: u ? u.id : "u_seed",
        created_at: t,
        expires_at: t + 180_000,
        ended_at: i % 5 === 0 ? null : t + 1_000,
      };
    },
  },
  ai_credit_ledger: {
    rows: (c) => c.count("ai_credit_ledger"),
    row(i, c) {
      const u = c.users[i % c.users.length];
      const t = c.time();
      return {
        id: c.id("led"),
        scope_id: "workspace",
        user_id: u ? u.id : null,
        kind: i % 20 === 0 ? "prepaid_topup" : "turn_usage",
        period_key: "2026-12",
        model: i % 20 === 0 ? null : "@cf/deepseek-ai/deepseek-v4.1-flash-1214",
        tariff_version: i % 20 === 0 ? null : "2026-12-19-v1",
        input_tokens: i % 20 === 0 ? null : 10_000,
        cached_input_tokens: i % 20 === 0 ? null : 2_000,
        output_tokens: i % 20 === 0 ? null : 1_500,
        amount_micro_usd: i % 20 === 0 ? 5_000_000 : -4_812,
        included_delta_micro_usd: i % 20 === 0 ? 0 : -4_812,
        prepaid_delta_micro_usd: i % 20 === 0 ? 5_000_000 : 0,
        reservation_id: null,
        idempotency_key: `seed:led:${i}`,
        metadata_json: "{}",
        created_at: t,
      };
    },
  },
  support_access_grants: {
    rows: (c) => Math.min(c.users.length, c.count("support_access_grants")),
    row(i, c) {
      const u = c.users[i];
      if (!u) return null;
      const t = c.time();
      return {
        id: c.id("sag"),
        user_id: u.id,
        status: i % 3 === 0 ? "ended" : i % 3 === 1 ? "revoked" : "active",
        created_at: t,
        expires_at: t + 24 * 60 * 60 * 1000,
        revoked_at: i % 3 === 1 ? t + 60_000 : null,
        redeemed_at: i % 3 === 0 ? t + 120_000 : null,
        impersonation_sid: i % 3 === 0 ? `sid_seed_${i}` : null,
        impersonation_expires_at:
          i % 3 === 0 ? t + 120_000 + 15 * 60_000 : null,
        impersonation_ended_at: i % 3 === 0 ? t + 120_000 + 10 * 60_000 : null,
        handoff_jti_hash: null,
        handoff_expires_at: null,
        handoff_consumed_at: null,
        operator_id: i % 3 === 0 ? "op@example.com" : null,
        reason: i % 3 === 0 ? "Support check" : null,
      };
    },
  },
  api_error_counts: {
    rows: (c) => c.count("api_error_counts"),
    row(i, c) {
      const codes = [
        "bad_request",
        "unauthorized",
        "not_found",
        "rate_limited",
        "internal",
      ] as const;
      const baseHour = Math.floor((START + SPAN) / 3_600_000) - 336;
      const bucketHour = baseHour + Math.floor(i / codes.length);
      return {
        bucket_hour: bucketHour,
        error_code: codes[i % codes.length] ?? "internal",
        count: 1 + c.int(25),
        last_seen_at: bucketHour * 3_600_000 + c.int(3_600_000),
      };
    },
  },
};

/** Tables with independent seed data. SQLite, D1 and triggers populate the rest. */
export function seedableTables(db: DatabaseSync): string[] {
  const rows = db
    .prepare(
      "select name, sql from sqlite_master where type = 'table' order by name",
    )
    .all() as { name: string; sql: string | null }[];
  const virtual = rows
    .filter((r) => /^create virtual table/i.test(r.sql ?? ""))
    .map((r) => r.name);
  return rows
    .map((r) => r.name)
    .filter(
      (n) =>
        !n.startsWith("sqlite_") &&
        !n.startsWith("_cf_") &&
        n !== "d1_migrations" &&
        n !== "recall_vectors" && // 0118 populates the ledger when seeding user_word_vectors.
        n !== "user_word_vector_deletes" && // 0071, 0118: populated by cleanup and deletion triggers.
        n !== "user_words_embed_queue" && // 0071 fills the queue from user_words by trigger.
        n !== "user_words_search" && // 0070 populates the keyword index when seeding user_words.
        n !== "legacy_viewer_comments" && // 0054 populates these when seeding shares.
        !virtual.some((v) => n.startsWith(`${v}_`)),
    );
}

/** Tables with no seed rule; empty when the seeder covers the schema. */
export function missingRules(
  db: DatabaseSync,
  rules: Record<string, Rule> = RULES,
): string[] {
  return seedableTables(db).filter((t) => !(t in rules));
}

/** Mulberry32: small, fast, deterministic. */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function context(scale: number, nativeDesign: boolean): Ctx {
  const rand = prng(1213);
  const int = (n: number) => Math.floor(rand() * n);
  const alphabet = "0123456789abcdefghijklmnopqrstuvwxyz";
  return {
    rand,
    int,
    pick: <T>(xs: readonly T[]) => xs[int(xs.length)] as T,
    weighted<K extends string>(w: Readonly<Record<K, number>>): K {
      const entries = Object.entries(w) as [K, number][];
      let r = rand() * entries.reduce((s, [, n]) => s + n, 0);
      for (const [k, n] of entries) {
        r -= n;
        if (r < 0) return k;
      }
      return (entries[entries.length - 1] as [K, number])[0];
    },
    id(prefix: string) {
      let s = `${prefix}_`;
      for (let i = 0; i < 16; i++) s += alphabet[int(36)];
      return s;
    },
    time: () => START + int(SPAN),
    scale,
    nativeDesign,
    count: (t) => Math.max(1, Math.round(SHAPE[t] * scale)),
    users: [],
    sharedSpaces: [],
    openUploads: [],
    artifacts: [],
    groups: [],
    busMachines: [],
    tokens: [],
    signatureRequests: [],
    signatureParties: [],
    assistantThreadPictures: [],
  };
}

export interface SeedResult {
  /** Rows written per table (trigger rows not included). */
  rows: Record<string, number>;
  ms: number;
}

/**
 * Fills every seedable table of `db` (already migrated) by RULES. Throws,
 * naming the table, when a table has no rule, and naming the column when a
 * rule leaves a required column empty.
 */
export function seed(
  db: DatabaseSync,
  opts: { scale?: number; rules?: Record<string, Rule> } = {},
): SeedResult {
  const rules = opts.rules ?? RULES;
  const missing = missingRules(db, rules);
  if (missing.length > 0) {
    throw new Error(
      `no seed rule for table(s): ${missing.join(", ")}. Add a rule to RULES in apps/server/scripts/migration-seed.ts`,
    );
  }
  const tables = new Set(seedableTables(db));
  const c = context(opts.scale ?? 1, tables.has("design_requests"));
  const out: Record<string, number> = {};
  const t0 = performance.now();
  for (const [table, rule] of Object.entries(rules)) {
    if (!tables.has(table)) continue; // a rule ahead of its migration
    const info = db.prepare(`pragma table_info(\`${table}\`)`).all() as {
      name: string;
      notnull: number;
      dflt_value: unknown;
    }[];
    const cols = new Set(info.map((r) => r.name));
    const n = rule.rows(c);
    let stmt: ReturnType<DatabaseSync["prepare"]> | undefined;
    let keys: string[] = [];
    let written = 0;
    db.exec("begin");
    try {
      for (let i = 0; i < n; i++) {
        const row = rule.row(i, c);
        if (!row) continue;
        if (!stmt) {
          keys = Object.keys(row).filter((k) => k === "rowid" || cols.has(k));
          for (const col of info) {
            if (
              col.notnull &&
              col.dflt_value === null &&
              !keys.includes(col.name)
            ) {
              throw new Error(
                `seed rule for ${table} leaves required column ${col.name} empty`,
              );
            }
          }
          stmt = db.prepare(
            `insert into \`${table}\` (${keys.map((k) => `\`${k}\``).join(", ")}) values (${keys.map(() => "?").join(", ")})`,
          );
        }
        stmt.run(...keys.map((k) => row[k] ?? null));
        written++;
      }
      db.exec("commit");
    } catch (e) {
      db.exec("rollback");
      throw e;
    }
    out[table] = written;
  }
  return { rows: out, ms: performance.now() - t0 };
}
