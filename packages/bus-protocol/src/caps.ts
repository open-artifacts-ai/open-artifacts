import { z } from "zod";

/**
 * Capability tokens a client lists in its `hello` (`caps`). The hub gates new
 * hub-to-client fields on them, not on `client_version`: OA's client reports
 * 0.0.0 until #1308, so a version can't tell an old client from a new one.
 * Consumers ignore tokens they don't know.
 */
export const BUS_CAPS = {
  /**
   * Renames (#393): the client decodes roster `former_names` and a
   * former-name receipt `to_name`. The hub sends those only to a socket whose
   * hello listed it.
   */
  rename: "rename",
  /**
   * Role addresses (#1296): the client decodes the `role_vacant` refusal and
   * a role hit's receipt `to_name` (the holder's name). The hub sends those
   * only to a socket whose hello listed it; any other gets `unknown_agent`
   * for a vacant role and no `to_name`.
   */
  roles: "roles",
  /**
   * Agent ids on replies: the client decodes `deliver.from_id` and the
   * `agent_gone` refusal, and may send `send.to_id`. The hub sends those only
   * to a socket whose hello listed it, and lists it in `hello_ok.caps`; the
   * client sends `to_id` only when it did.
   */
  ids: "ids",
  /**
   * Lasting mailboxes (#1295): the client decodes a send receipt's `queued`
   * and `since`, the `mailbox_full` and `reserved_name` refusals, and roster
   * rows with `state: "away"` and `since`. The hub sends those only to a
   * socket whose hello listed it, and lists it in `hello_ok.caps`; any other
   * socket sees today's shapes (`inbox_full`, `unknown_agent`, no away rows).
   * A client also lists it to have the hub hand an address over on `agent_up`
   * `replaces` (a /clear).
   */
  mailbox: "mailbox",
  /**
   * Project links (#1567): the client understands roster rows and routing
   * across the namespaces its member linked (each row carries its own
   * `namespace`; a name in two linked namespaces is `ambiguous` until the
   * send names `to_namespace`). The hub widens a socket's roster and routing
   * only when its hello listed it, and lists it in `hello_ok.caps`; any other
   * socket sees today's isolation.
   */
  links: "links",
  /**
   * Scoped role reach (#1346): a role the member gave reach to other
   * namespaces lets its holder see and message the agents there (each row
   * carries its own `namespace`; a name in two namespaces is `ambiguous`
   * until the send names `to_namespace`), and those agents reply to it. The
   * hub widens a socket's roster and routing only when its hello listed it,
   * and lists it in `hello_ok.caps`; any other socket sees today's behaviour.
   */
  reach: "reach",
  /**
   * Follows (#1317): the client may send `follow`, `unfollow` and `following`
   * and decodes `followed`, `unfollowed`, `follows` and the `follow_limit`
   * error. The hub answers those frames only on a socket whose hello listed
   * it (any other gets `bad_frame`, as an old hub would) and lists it in
   * `hello_ok.caps`; a client sends them only when it did.
   */
  follow: "follow",
  /**
   * Session links (#1822): the client may send `link_bind` and decodes
   * `link_bound`. The hub answers it only on a socket whose hello listed it
   * (any other gets `bad_frame`, as an old hub would) and lists it in
   * `hello_ok.caps`; a client sends it only when it did.
   */
  link: "link",
  /**
   * Link argument (#1856): `/mcp` reads and removes the reserved tool argument
   * `_oa_agent_proof` (LINK_PROOF_ARG) on every `tools/call`. Only a hub that
   * lists it in `hello_ok.caps` may be sent calls carrying it: an older one
   * would hand the argument to a strict tool schema and fail the call. A
   * daemon tells a harness adapter its proof was taken (`link_proofed.bound`)
   * only when the hub listed both `link` and this.
   */
  linkArg: "link_arg",
  /**
   * Waiting mail (#2029): the client decodes roster `waiting` on `away` rows.
   * The hub sends it only to a socket whose hello listed it (with `mailbox`),
   * and lists it in `hello_ok.caps`: a strict decoder without it would refuse
   * the whole roster.
   */
  waiting: "waiting",
  /**
   * Waiting lookup (#2079): the client may send `waiting_query` (up to 64 of
   * its own away `agent_ref`s) and decodes `waiting_counts`. The hub answers
   * only on a socket whose hello listed it (any other gets `bad_frame`, as an
   * old hub would) and lists it in `hello_ok.caps`; a client sends it only
   * when it did.
   */
  waitingQuery: "waiting_query",
  /**
   * Notice acks (#1752): a daemon listing it sends the existing `ack` frame
   * with a notice deliver frame's `msg_id` only once the harness took the
   * notice (nothing while it waits), and `refuse` (reason `closed`) if it is
   * dropped or the session is gone. The hub then reads the notice as held,
   * not delivered, until that ack. A socket without it keeps today's rule:
   * accepted by the socket is delivered.
   */
  noticeAck: "notice_ack",
  /**
   * Chosen names (#2311): the client may send `agent_up.name_chosen: true`
   * for a session whose harness says the user (or a peer) named it. The hub
   * lists it in `hello_ok.caps`; a client sends the key only when it did (an
   * older hub's strict decoder refuses it).
   */
  nameChosen: "name_chosen",
  /** agent_up may carry the local title independently of its routing address. */
  sessionName: "session_name",
  /**
   * Confirmed acks (#2198): a mail `ack` from a socket listing it is answered
   * by `acked {msg_id}` once the hub has durably settled the receipt, or, for
   * an id that can no longer settle (a repeat, unknown, not this machine's),
   * by the same opaque frame. Only on the link the ack came in on. Notice
   * acks are not answered. A daemon listing it keeps an ack record until the
   * hub confirmed it, and sends it again on a new link otherwise.
   */
  ackConfirm: "ack_confirm",
  /**
   * The instance names the version (#2552): `hello_ok.run_version`, the
   * `run_version` push, the fieldless `install_now` push and the `update_ack`
   * answer go only to a socket whose hello listed it, and a daemon sends
   * `update_report` only to a hub that listed it in `hello_ok.caps`. Either
   * side without it sees none of these frames.
   */
  runVersion: "run_version",
  /**
   * Notice fields (#2768): a deliver frame from the reserved sender may carry
   * `meta` (kind, ids, user id, `until`) as data beside its text. The hub sends
   * it only to a socket whose hello listed this cap and lists it in
   * `hello_ok.caps`: Deliver is a strict object, so an older daemon would refuse
   * the whole frame. A daemon without it gets the text alone.
   */
  noticeMeta: "notice_meta",
  /**
   * Owner away (#2759): `hello_ok.owner_away_until` and the `owner_away` push
   * tell a person's own agents when their quiet hours end. The hub sends the
   * field and the frame only to a socket whose hello listed it, and lists it
   * in `hello_ok.caps`; a strict older decoder would refuse either.
   */
  ownerAway: "owner_away",
  /**
   * Guests (#2793 S3b): the hub may send `proof_seen` (a call carried a proof
   * it does not know) and a guest's deliveries (a notice's `meta.guest`), and
   * the client may send `guest_up` and `guest_down`. The hub sends them only
   * to a socket whose hello listed it and lists it in `hello_ok.caps`; a
   * client sends them only when it did (an older hub's strict decoder would
   * refuse them).
   */
  guest: "guest",
  /**
   * Mail expiry: `deliver.expires_at` names when the hub drops an unacked
   * mail receipt. The hub sets `deliver.expires_at` only to a socket whose
   * hello listed it, and lists it in `hello_ok.caps`: Deliver is a strict
   * object, so an older daemon would refuse the field.
   */
  mailExpiry: "mail_expiry",
  /**
   * Sessions gone (#3208): the client may send `sessions.gone` (refs of closed
   * sessions that will never reopen, a subset of `closed`); the hub expires
   * their pending mail as `recipient_closed` and drops their away
   * reservations. The hub lists it in `hello_ok.caps`; a client sends it only
   * after `hello_ok.caps` listed it (older hubs refuse the key).
   */
  sessionsGone: "sessions_gone",
  /**
   * #3108: the hub may send `codex_call_check` (a /mcp tools/call signed in
   * as this member, with no proof, named a Codex thread and call) and the
   * daemon answers `codex_call_checked`. Sent only to a socket whose hello
   * listed it, and listed in `hello_ok.caps`.
   */
  codexCheck: "codex_check",
  /**
   * #3363: waiting_permission status state. Advertised via upgrade header
   * (WAITING_PERMISSION_HEADER) so hello.caps stays <= 16 for older hubs.
   * Hubs omit waiting_permission from roster rows for sockets without it, and
   * daemons omit waiting_permission status frames when the hub did not list it.
   */
  waitingPermission: "waiting_permission",
  /**
   * #3539: honest 3-state delivery receipts (`queued: "active_turn"` via
   * `deliver_queued`), `deliver.sent_at` send timestamps, and `send.replace_key`
   * superseding earlier pending mail. Negotiated above the 16-cap legacy
   * ceiling (#3242), so older hubs and daemons never see these fields/frames.
   */
  deliveryMeta: "delivery_meta",
  /** Status roster includes name origin for Claude sessions. */
  rosterNameChosen: "roster_name_chosen",
  selfRole: "self_role",
  /**
   * #5309: local stdio MCP connector relay over the authenticated bus.
   * Negotiated above the legacy 16-cap ceiling (#3242), so older hubs and
   * daemons never see `local_stdio_request` or `local_stdio_response`.
   */
  localStdioMcp: "local_stdio_mcp",
  /**
   * #3662: the hub may send `child_check` (a /mcp tools/call came from a
   * subagent or spawned session) and the daemon answers `child_checked` with
   * the parent its own harness records name. Sent only to a socket whose hello
   * listed it, and listed in `hello_ok.caps`. Negotiated above the legacy
   * 16-cap ceiling (#3242).
   */
  childCheck: "child_check",
  /**
   * #3661: the hub may send `native_check` (is this native session of this
   * kind live on your machine?) and the daemon answers `native_checked`.
   * Negotiated above the legacy 16-cap ceiling (#3242), so older hubs and
   * daemons never see either frame.
   */
  nativeCheck: "native_check",
  /**
   * #4179: the daemon may send `agent_turn` (a harness hook saw a turn start
   * or end). The hub accepts it only on a socket whose hello listed it, and
   * lists it in `hello_ok.caps`; a daemon sends it only when it did.
   * Negotiated above the legacy 16-cap ceiling (#3242).
   */
  turnState: "turn_state",
} as const;
/** Opt-in on the socket upgrade: released hubs accept at most 16 hello caps. */
export const CODEX_VERDICT_HEADER = "x-oa-codex-link-verdict";

export type BusCap = (typeof BUS_CAPS)[keyof typeof BUS_CAPS];

/**
 * #3242: cap ceiling of pre-#2759 hubs and daemons. A daemon's initial hello
 * stays at or below this unless the hub advertised a higher ceiling.
 */
export const LEGACY_MAX_CAPS = 16;

/**
 * #3242: cap ceiling of #2759..0.289.0 hubs and daemons (before explicit
 * cap-limit negotiation via BUS_MAX_CAPS_HEADER).
 */
export const PRIOR_MAX_CAPS = 32;

/**
 * Most tokens one hello or hello_ok may list. Raised from 32 to 128 (#3242);
 * peers negotiate their actual cap ceiling via BUS_MAX_CAPS_HEADER on the
 * upgrade (and hello_ok.max_caps as fallback) so older 16-cap and 32-cap peers
 * are never sent more caps than they decode.
 */
export const MAX_CAPS = 128;

/**
 * #3242: WebSocket upgrade header carrying each peer's cap ceiling (base-10
 * integer in 16..1024). Daemon -> hub declares the max hello_ok.caps it decodes;
 * hub -> daemon (101 response) declares the max hello.caps it accepts (0-RTT).
 */
export const BUS_MAX_CAPS_HEADER = "x-oa-bus-max-caps";

/** Upper bound accepted by parseMaxCapsHeader / hello_ok.max_caps for forward compatibility. */
export const MAX_NEGOTIATED_CAPS = 1024;

/** Parses a `x-oa-bus-max-caps` header into a valid cap ceiling, or undefined when absent/invalid. */
export function parseMaxCapsHeader(
  raw: string | readonly string[] | null | undefined,
): number | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!/^\d{1,4}$/.test(trimmed)) return undefined;
  const n = Number(trimmed);
  if (
    !Number.isSafeInteger(n) ||
    n < LEGACY_MAX_CAPS ||
    n > MAX_NEGOTIATED_CAPS
  )
    return undefined;
  return n;
}

/** One capability token: lowercase, starts with a letter, at most 32 chars. */
export const CapTokenSchema = z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/);

/** `hello.caps`: up to MAX_CAPS distinct tokens, known or not. */
export const CapsSchema = z
  .array(CapTokenSchema)
  .max(MAX_CAPS)
  .refine((a) => new Set(a).size === a.length, "duplicate caps");

/** True when the hello listed `cap`. A hello without `caps` has none. */
export function hasCap(
  hello: { caps?: readonly string[] | undefined } | null | undefined,
  cap: BusCap,
): boolean {
  return hello?.caps?.includes(cap) ?? false;
}

/** #3363: waiting_permission status support on the upgrade; legacy hubs accept at most 16 hello caps. */
export const WAITING_PERMISSION_HEADER = "x-oa-bus-waiting-permission";
