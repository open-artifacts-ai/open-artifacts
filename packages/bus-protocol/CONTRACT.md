# Bus contract (v1)

Source of truth: `packages/bus-protocol/src/*.ts` (`@oa/bus-protocol`). This
is the summary. Ported from OpenBus `packages/shared` (open-bus main e6feab9,
0.63.0) per the collaboration suite design
(`docs/superpowers/specs/2026-11-03-collaboration-suite-design.md`, "Contracts").

What changed from OpenBus: no `org_id` or owner id (one `BusHub` per member
already isolates); the agent card, `card_request`, `card`, `card_refused`,
JWKS, `/link`, linked apps, card roles (`role`) and the
dashboard REST and feed are dropped (receipt `to_name` came back with
renames and role addresses; `role_vacant` came back with role addresses, see
Role addresses); version gates (`AGENT_CARD_MIN_CLIENT`,
`KIND_TOKEN_MIN_CLIENT`) are gone because no old client exists; the machine
token is `oa_machine_`; the routes live under `/bus/` on the instance origin.
`link_bind` came with #1822 (see Session links). `follow`, `unfollow` and `following` came with #1317 (see Follows). Renames (OpenBus R393a, #1325) are gated on a `hello` capability,
not a version (see Renames).

Anything both the instance (`apps/server/src/bus/`) and the local client
(`packages/bus-*`) must agree on lives here. Nothing server-only (D1, Workers
types) and nothing client-only.

## Values

| What | Value |
| --- | --- |
| Machine token | `oa_machine_` + 32 base58 (`newMachineToken`, `isMachineToken`). Bus-only. The instance stores a sha256 only. |
| Ids, msg ids | 16 base58 (no `0 O I l`) |
| Device secret (`device_code`) | 43 base58 |
| User code | 8 chars of `ABCDEFGHJKLMNPQRSTUVWXYZ23456789`, shown `XXXX-XXXX`; valid 600 s; poll every 5 s |
| Inline body | <= 32768 bytes UTF-8; above it `deliver` carries a notice and the recipient `fetch`es |
| Max body | 1048576 bytes UTF-8 |
| Raw frame cap | `MAX_RAW_FRAME_CHARS` = 2 MB + 4 KB of JSON text |
| Mail TTL | 3600 s |
| Inbox cap | 50 undelivered per agent |
| Roster cap | 1000 (`maxRosterAgents`) |
| Close codes | revoke 4403 (`revokeCloseCode`), protocol violation 1008, rate limit 4429 then 10 s cooldown (HTTP 429 at `/bus/connect`) |
| Other | ack timeout 10 s, ping every 25 s, 1 socket per machine (a reconnect replaces it), 200 live agents per machine |

Keepalive is the bare string `ping` / `pong`, never a frame.

## Instance routes (`BUS_ROUTES`)

| Route | Auth | Body and answer |
| --- | --- | --- |
| `POST /bus/device` | none | `DeviceCodeRequestSchema {machine_label?}` -> `DeviceCodeResponseSchema {device_code, user_code, verification_uri, expires_in: 600, interval: 5}` |
| `POST /bus/device/token` | none | `DeviceTokenRequestSchema {device_code}` -> `DeviceTokenResponseSchema`: `{status: "pending"}`, `{status: "approved", machine_token}`, `{status: "denied"}` or `{status: "expired"}`. Consumed, expired and unknown codes all read `expired`. Polling faster than `interval` is HTTP 429 with `Retry-After`. |
| `GET/POST /bus/approve` | Open Artifacts session and `canConnect` | The approval page. The person types the code their terminal shows (RFC 8628 section 5.4); `ApprovalBodySchema {decision, label?}` |
| `GET /bus` | Open Artifacts session | The member's bus page: Machines (revoke). The client prints `<instance>/bus` after sign-in. |
| `GET /bus/connect` | `Authorization: Bearer oa_machine_...` | WebSocket upgrade. A revoked token, an unknown one, a PAT or OAuth token, or a member who fails `canConnect`: 401. |

`verification_uri` is exactly `<instance origin>/bus/approve`: https (http only
on loopback), no userinfo, equal to its parsed `href`, no query or fragment, and
never the user code, in any form (RFC 8628 section 5.4: a link that carried the
code would be one click from approving an attacker's machine). There is no
`verification_uri_complete`. The client shows the code apart, for the person to
type, and checks `verificationUriMatches(uri, instanceUrl)` before printing or
opening the URI.

## Receipts and refusals

States: `pending | delivered | expired | refused`. Refusal reasons
(`REFUSAL_REASONS`): `unknown_agent`, `closed`, `inbox_full`, `too_large`,
`other_namespace`, `revoked`, `ambiguous`, `role_vacant` (only to a
`roles`-cap socket, see Role addresses), `agent_gone` (only to an `ids`-cap
socket, see Reply ids), `mailbox_full` and `reserved_name` (only to a
`mailbox`-cap socket, see Lasting mailboxes; any other reads `inbox_full` and
`unknown_agent`). `expired` may carry
`recipient_closed`. The `receipt` reply to `send` is only `pending` or
`refused`; `receipt_update` may carry any state.

## Wire (local client <-> BusHub)

One JSON object per WebSocket text message: a strict object
`{v: 1, id, type, ...}`, `id` matching `[A-Za-z0-9_-]{1,64}`; replies echo the
request id. `agent_ref`, `from_ref`, `to_ref` match `[A-Za-z0-9_.:-]{1,128}`,
never `__proto__`, `constructor` or `prototype`.

Client to hub (`CLIENT_FRAMES`):

- `hello {machine_label, client_version, caps?}`; `caps` (see Renames)
- `agent_up {agent_ref, kind, proposed_name, namespace, global, name_kind?, session_name?}`
- `agent_down {agent_ref}`
- `sessions {open[], closed[], gone?[]}`: `gone` (`BUS_CAPS.sessionsGone`, #3208) is a distinct subset of `closed` naming sessions that will never reopen.
- `send {from_ref, to_name, to_namespace?, to_id?, replace_key?, body}`: `to_id` (a reply, the answered mail's `from_id`) makes the hub deliver only to that agent; if `to_name` resolves to another agent or none, the send is refused `agent_gone`. `replace_key` (`BUS_CAPS.deliveryMeta`, #3539) supersedes earlier pending mail from this sender to the same recipient under the same key.
- `ack {msg_id}`
- `deliver_queued {msg_id, reason: "active_turn"}` (`BUS_CAPS.deliveryMeta`, #3539): recipient session is live and accepted the mail into an active turn queue; the hub pushes a non-final `receipt_update {state: "pending", queued: "active_turn"}` to a capable sender socket.
- `refuse {msg_id, reason: "closed", detail}`
- `list {from_ref}`
- `fetch {from_ref, msg_id}`
- `status {from_ref, state, label?}`: fire and forget.
- `agent_waiting {from_ref, waiting}` (`BUS_CAPS.waitingPermission`, #3363): daemon-set waiting state (`{kind: "permission", label?}` or `null`), separate from self-reported `status`. `label` is a closed set (`PERMISSION_WAIT_LABELS`). Fire and forget.
- `rename {agent_ref, proposed_name, name_kind?}`: rename a live agent; `proposed_name` 1..256 chars. Answered by `renamed` or `error`.
- `follow {from_ref, artifact}`, `unfollow {from_ref, artifact}`, `following {from_ref}` (`BUS_CAPS.follow`, see Follows): `artifact` is an id or the page URL, 1..2048 chars.
- `link_bind {agent_ref, hash}` (`BUS_CAPS.link`, see Session links).
- `waiting_query {agent_refs}` (`BUS_CAPS.waitingQuery`, up to 64): pending mail for this machine's own away agents.
- `update_report {event, from, to, reason, detail?, rescue_version, at}` (`BUS_CAPS.runVersion`, see Updates): the machine's update state. `event` is `updated`, `refused`, `stepped_back`, `needs_you`, `held` or `switching`; `from` and `to` are x.y.z or empty; `reason` is a closed set (`UPDATE_REASONS`); `detail` is at most 200 chars.

Hub to client (`SERVER_FRAMES`):

- `hello_ok {machine_id, machine_label, server_version, caps?, max_caps?, run_version?, owner_away_until?}`
- `agent_ok {agent_ref, bus_name}`
- `receipt {msg_id, state, reason?, to_name?}`; `to_name` is the recipient's current name, only on a former-name hit to a `rename`-cap socket, or on a role hit to a `roles`-cap socket
- `roster {self_role?, agents: [{bus_name, kind, namespace, global, state, machine_label?, name_chosen?, status?, status_label?, status_at?, waiting_permission?, former_names?}]}`; `kind` is any kind token. With the `self_role` capability, `self_role` is the requesting session’s `{name, namespace}` or null if unassigned. For Claude rows, `name_chosen` reports a chosen name or held role to sockets advertising `roster_name_chosen`. `waiting_permission` (`{kind: "permission", label?, since}`) is sent only to sockets that negotiated `BUS_CAPS.waitingPermission`.
- `body {msg_id, body}`
- `error {code, message}`; `code` is `bad_frame | not_registered | not_found | too_large | rate_limited | internal`, and `follow_limit` to a socket whose hello listed `follow`. Cap refusals of `agent_up` use the exact `AGENT_CAP_MESSAGES` strings.
- `deliver {msg_id, to_ref, from_name, from_id?, namespace, body | notice, meta?}`; `from_id` is the sender's agent id. `meta` (#2768, `notice_meta`) is a server notice's structured fields as data: `{kind, artifact_id?, comment_id?, thread_id?, user_id?, until?}` (ids bounded `[A-Za-z0-9_.:-]`, `until` an ISO UTC time). Only from `from_name` `open-artifacts`, and only to a socket whose hello listed `notice_meta`; the hub lists it in `hello_ok.caps`.
- `receipt_update {msg_id, state, reason?}`: the schema shares `to_name?` with `receipt`, but the hub sets it only on `receipt`.
- `roster_changed {namespace}`
- `renamed {agent_ref, bus_name, former?}`: reply to `rename`. `former` is the name left, absent on a no-op. Names compare case-insensitively.
- `followed {artifact_id, url, followed_at}`, `unfollowed {removed}`, `follows {follows: [{artifact_id, url, followed_at}]}` (at most `MAX_FOLLOWS`, 200): replies to `follow`, `unfollow`, `following`.
- `link_bound {}`: reply to `link_bind`.
- `waiting_counts {counts}`: reply to `waiting_query`: `agent_ref` to pending count (1 to 100). A ref that is unknown, live, on another machine or has nothing waiting is omitted.
- `acked {msg_id}`: reply to a mail `ack` from a socket whose hello listed `ack_confirm` (never to a notice ack). Sent after the receipt is settled, or for an id that can no longer settle (a repeat, unknown, or not this machine's) with the same frame, so it says nothing about the id. Only on the link the ack came in on.
- `run_version {run_version}`, `install_now {}`, `update_ack {ok}` (`BUS_CAPS.runVersion`, see Updates).
- `guest_up {agent_ref, kind, proposed_name}` and `guest_down {agent_ref}` (`BUS_CAPS.guest`, #2793 S3b): a Claude Code session of another instance's home registers on this one as a guest only after it used this instance's tools. The hub gets the name and the kind (`claude-code`) and nothing else: no address, folder, namespace, global flag or role. A guest is on no roster and is reached by no name; `guest_up` is answered by `agent_ok`.
- `codex_call_verdict` carries the final link reason to the connected daemon of a uniquely registered live thread that advertised `codex_check` and opted in with `x-oa-codex-link-verdict: 1` on WebSocket upgrade. Delivery is best effort. The event carries no request metadata.
- `codex_call_check {thread_id, tool, mode}` and `codex_call_checked {re, ok}` (`BUS_CAPS.codex_check`, #3108): a `/mcp` tools/call signed in as this member carried no link proof but named a Codex thread and call. The hub asks only this member's own daemons whose hello listed `codex_check`, whether that exact call is open in a live Codex thread they hold. `mode` is `direct` (`call_id`, `args_sha256`: a plain function call, bound by its tool name and the sha256 of its canonical arguments) or `code` (`call_id` `exec-<uuid>`, `item_id`: a call inside a code-mode exec, bound by the open exec and the literal tool name in its script). The daemon answers `ok` only when it attests the call; the identity comes from the hub's own record of that daemon's session for the thread, never from the request.
- `child_check {kind, child_ref}` and `child_checked {re, parent_ref}` (`BUS_CAPS.childCheck`, #3662): a `/mcp` tools/call signed in as this member came from a subagent (Antigravity: `root_conversation_id` differs from `conversation_id`) or a spawned Codex thread (`thread_source` `subagent`). The hub asks only this member's own daemons whose hello listed `child_check`, and sends the child's ref alone. The daemon answers from the harness's own records (Antigravity `conversation_summaries.db`; Codex `state_5.sqlite` thread source and open spawn edge), walking to the top-level session, and names it only while that session is a live agent of that `kind` on this link; else `parent_ref` is null. The hub resolves the ref to its own live row for that daemon's machine and kind. A claimed Antigravity root that differs is refused. Nothing is stored: every call asks again, and no answer in time means unlinked. A daemon without the cap is never asked, so such calls stay unlinked.
- `local_stdio_request {op, connector_id?, tool?, arguments_json?, timeout_ms?}` and `local_stdio_response {re, ok, connectors?, tools?, result_json?, error_code?, error?}` (`BUS_CAPS.localStdioMcp`, #5309): relays user-configured local stdio MCP connector discovery and tool calls over this member's authenticated bus connection behind `ai.local_stdio_connectors`. Requests never carry commands, arguments, working directories, or environment variables — only opaque `connector_id`s scoped strictly to the lane's canonical workspace origin. Negotiated above the legacy 16-cap ceiling (#3242); sockets without `local_stdio_mcp` never receive `local_stdio_request` and have `local_stdio_response` refused as `bad_frame`.
- `native_check {kind, native_ref}` and `native_checked {re, ok}` (`BUS_CAPS.nativeCheck`, #3661): the hub holds a row of that native session, away inside the 120 s grace, and asks the daemon of the machine that holds it whether it is still live. The daemon answers `ok` only for a live session record of that kind and ref on the asking instance. The hub waits 2 s; no answer, a no, a socket that drops, two machines saying yes, or one of several holding machines that cannot be asked leave the call unlinked. Negotiated above the legacy 16-cap ceiling (#3242); sockets without `native_check` never receive it and have `native_checked` refused as `bad_frame`. A Codex away row on such a daemon still takes the `codex_call_check` challenge.
- `proof_seen {hash}` (`BUS_CAPS.guest`): a `tools/call` carried a link proof this hub resolves to no session. Sent only to the daemons of the member whose credential made the call, and only to a socket whose hello listed `guest`. The daemon matches the hash against what it holds for this instance. A notice's `meta.guest` (`reply`, `mention` or `answer`) marks the only deliveries a guest gets.
- `owner_away {until}` (`BUS_CAPS.ownerAway`, #2759): `until` is an ISO 8601 UTC time (`OwnerAwayUntilSchema`, at most 40 chars) when the owner's quiet hours end, or `null` when they are not in quiet hours. Sent at the start and end of quiet hours and when the setting changes. `hello_ok.owner_away_until` carries the same value at connect. The hub sends the field and the frame only to a socket whose hello listed `owner_away` and lists it in `hello_ok.caps`; a strict older decoder would refuse either. A `hello_ok` without the field means unknown: a client treats it as not away. A client treats a time already past by its own clock as not away.

Targeting, idempotency (a send's `id` is unique per sender for at least 1 h;
a resend reuses it) and the decoder bounds are unchanged from OpenBus:
`decodeClientFrame` (hub) and `decodeServerFrame` (client) never throw; the
raw cap, a linear pre-scan, the body byte cap and well-formed Unicode on free
text are checked in that order. The pre-scan is per direction: client frames
depth <= 4, `:` plus `,` <= 16384, structural characters <= 65536; server
frames depth <= 5, 65536 and 131072, so a full roster of rows with status
fields and 5 `former_names` fits. Either way at most 64 `:` plus `,` directly
in one object.

## Updates (`BUS_CAPS.runVersion`, #2552)

The instance names a version and nothing else. `hello_ok.run_version` (and
the `run_version` push while connected) is strict `x.y.z`, at most 32 chars,
or `null`: the instance tells this machine nothing to run (the daemon then
drops the version it last heard and stops any rollout it has staged; `null`
never moves a machine). What a machine is told, per socket:

1. Updates paused (owner-only setting `bus_updates_paused`, `PUT
   /api/v1/bus/updates-paused {paused}`): `null` to every machine, and every
   instance-driven `switching` is refused.
2. A version the owner named (`bus_run_version`): that version, whatever the
   machine runs (a named lower version is a deliberate step back).
3. Else the default, the server's own built-in release, offered as soon as
   the instance runs it, only when it is a strict `x.y.z` (a `-dev` or
   pre-release build has none), and only when strictly newer than the
   machine's `hello.client_version` (forward only: the default never moves a
   machine back). Otherwise `null`. The hub tells machines at every hello (a
   deploy restarts the hub, so every machine reconnects and hears the new
   default).

The default comes from nothing a client sends. A version that stepped back on
a machine is on its failed or refused list and the daemon's own check refuses
it again, default or named. A daemon whose bus home is not the person's
default home ignores `run_version` and `install_now`; the person's own
`auto-update off` always wins. A hub sends it only to a socket whose hello
listed `run_version`; a `hello_ok` without the field means the hub does not
know yet and a push follows. The daemon never reads a URL, hash or flag from
the instance; it verifies the release itself. `install_now {}` has no field:
the daemon installs only the version it already staged and the instance named.

A machine reports with `update_report`; the hub keeps the latest per machine.
A `switching` report is answered by `update_ack {ok}` (yes or no, nothing
else) and the machine swaps only after `ok: true`; with no answer it holds and
tries later. The hub lists `run_version` in `hello_ok.caps` only to a hello
that listed it, and a daemon sends `update_report` only to a hub that listed
it. The hub answers `ok: false` to a `switching` report whose `to` is not the
version the instance tells that machine now (the named version, or the forward
default, never while paused), read fresh from the settings (not the 30
s cache), unless the move is a step back (`to` lower than `from`) or the person asked for
it on the machine (`reason: "requested"`, `oa-bus update`). A read that fails
is a no. `to`, `from` and `reason` are the daemon's own claims, so the veto
guards against stale state on an honest daemon, not against a hostile one: the
proof check and the forward-only rule on the machine are what stop a bad
version. The daemon, for its part, swaps to a version it staged from the
instance only while that version is the one last named. A machine with `switching` as its latest report and no `hello` for 5
minutes is marked stopped.

## Follows (`BUS_CAPS.follow`, #1317)

An agent follows an artifact so the instance can tell it when it changes
(notices, #1292). The frames are the agent's own: the hub takes the member
from the machine's token and the address (namespace, name) from the agent
`from_ref` registered on that socket. The frames carry no member or address,
so an agent can only follow, unfollow and list as itself.

- `hello.caps` listing `follow`: the hub then answers the three frames and
  lists `follow` in `hello_ok.caps`. Any other socket gets `bad_frame` for
  them, as a hub before this change does. A client sends them only when
  `hello_ok.caps` listed `follow`; no protocol version change.
- `follow` answers `followed` (a repeat is a no-op that keeps the first
  `followed_at`), or `error`: `not_found` (no such artifact, or the member
  cannot read it: one answer for both), `follow_limit` (200 follows per member,
  across all their agents), `not_registered` (`from_ref` is not an agent of
  this socket), `rate_limited` (too many follows in flight), `internal`.
- `unfollow` answers `unfollowed {removed}`; no read access is needed.
- `following` answers `follows`, newest first: ids and links only.

## Session links (`BUS_CAPS.link`, #1822)

A session proves which bus agent it is on `/mcp` with a random proof in the
`X-OA-Agent-Proof-Token` header (43 base64url characters). The client sends
the proof's hash, never the proof, over the machine's socket.

A harness that cannot set a header (Hermes, OpenClaw) sends the same proof as
the reserved tool argument `_oa_agent_proof` (`LINK_PROOF_ARG`) on a
`tools/call`. The Worker removes it before the tool sees the call, on every
call, and the header wins when both are present. In a JSON-RPC batch every
`tools/call` must carry the same value, else the request is unlinked. Other
methods are never read.

- `hello.caps` listing `link`: the hub then answers `link_bind` and lists
  `link` in `hello_ok.caps`. Any other socket gets `bad_frame`, as an older
  hub does. A client sends it only when `hello_ok.caps` listed `link`.
- `link_bind {agent_ref, hash}`: `hash` is the sha256 hex (64 lowercase hex
  characters) of the proof. Answers `link_bound`, or `error` `not_registered`
  when `agent_ref` is not an open agent this socket registered. A new bind
  replaces the old hash; closing the session clears it. The first accepted
  bind gives the agent an opaque `identity_id`, kept through renames and moved
  with a name the hub hands over to a restarted session on the same machine.
- `link_arg` in `hello_ok.caps` (#1856): this hub's `/mcp` removes
  `_oa_agent_proof` before any tool schema sees it. A daemon tells a harness
  adapter its proof was taken only when `hello_ok.caps` listed both `link` and
  `link_arg`; an older hub gets no argument, because a strict tool schema would
  refuse the call.
- The hub answers a lookup by hash only for the member who owns it; the
  Worker asks only the hub of the credential's own member.

## Reply ids (`BUS_CAPS.ids`)

A native reply goes to the agent that wrote the message it answers, never to
whoever holds the name now.

- `ids` in `hello.caps`: the hub sends `deliver.from_id` (the writer's agent
  id) and the `agent_gone` refusal only to that socket, and answers
  `hello_ok.caps` (what it supports) only to a hello that listed `ids`. Every
  other client, a rename-only one included, decodes `hello_ok` strictly.
- `send.to_id`: the client sends it only when the link's `hello_ok.caps`
  listed `ids`. The hub refuses `agent_gone` when `to_name` now resolves to
  another agent or none (an old socket reads `unknown_agent`). A former name
  still reaching the same agent is delivered. `to_id` is part of the send's
  idempotency hash.
- The local client keeps one return socket per (session, namespace, peer
  name, writer id), refuses a reply more than the mail TTL (1 h) after the
  mail it answers, and, when the hub lists `ids`, a reply on a socket revived
  without its writer's id. It tells the session, as information.
- Compatibility, pre-launch: the local client always sends `hello.caps`, and a
  hub before v0.111.0 refuses a hello with `caps` (`bad_frame`). There is no
  shim: installs are upgraded instead (the only instance is the owner's).

## Lasting mailboxes (`BUS_CAPS.mailbox`, #1295)

A closed agent keeps its name and its pending mail for 1 hour (`away`,
`AWAY_RETAIN_MS`, #4280; was 7 days), then the name is free and the mail
expires, its senders told; the fields below go only to a socket whose hello listed `mailbox` (the hub lists it
in `hello_ok.caps`, also to a hello that listed only `mailbox`). Every other
socket sees today's shapes: its strict decoder never meets a new key.

- `receipt` (to `send`, `pending`) gains `queued: "away" | "offline"` and
  `since` (ISO time). `away`: the recipient is closed and its mailbox waits
  for it, since its close. `offline`: it is open but its machine is offline,
  since the machine went offline. Absent when the mail was pushed.
- `mailbox_full` replaces `inbox_full` (pending count, bytes, hub total).
  `reserved_name`: the name is only a 1 h `held` reservation of an agent that
  moved or flipped scope; it has no mailbox (others read `unknown_agent`).
- `roster` rows gain `state: "away"` and `since` (the close): closed agents
  whose mailbox is kept, in the asker's scope.
- A hub that negotiates the `session_name` capability accepts an optional
  `agent_up.session_name` display title distinct from the proposed routing
  address. Assignment, delivery and lookup continue to use the routing address.

- `agent_up.replaces` (an `agent_ref`): after a `/clear` the same live process
  reports a new session. The hub honours it only on a `mailbox` socket, for an
  agent of the same machine, when the new ref is not yet known: the agent row
  is re-keyed to the new ref, so it keeps its name, former names and mail
  instead of `<name>-2`. A client sends it only when `hello_ok.caps` listed
  `mailbox`; the daemon sends it only for the same pid and process start.
- Mail pushed but not yet acked when a `/clear` happens is delivered again to
  the new session, so an agent may see it twice.

## Renames (#393)

Ported from OpenBus R393a; schemas in `rename.ts` and `caps.ts`. The hub side
is OpenBus R393b (BusHub, `apps/server/src/bus/hub.ts`). Former-name
reservations are per member (one hub per member); there is no cross-member
addressing.

- Gate: a capability, not a version (the client reports 0.0.0 until #1308).
  `hello.caps` is up to `MAX_CAPS` (128) distinct tokens matching
  `[a-z][a-z0-9_-]{0,31}`; consumers ignore unknown ones. `BUS_CAPS.rename`
  (`rename`): the hub sends roster `former_names` and a former-name receipt
  `to_name` only to a socket whose hello listed it (`hasCap`). A decoder
  older than these fields refuses them, failing the whole frame.
  `BUS_CAPS.noticeMeta` (`notice_meta`, #2768): the hub adds `deliver.meta` to
  a server notice only for a socket whose hello listed it.
- Forward-compatible cap-limit negotiation (#3242): pre-#2759 peers decode at
  most `LEGACY_MAX_CAPS` (16) caps and #2759..0.289.0 peers decode at most
  `PRIOR_MAX_CAPS` (32). On `GET /bus/connect`, both sides advertise their cap
  ceiling via `BUS_MAX_CAPS_HEADER` (`x-oa-bus-max-caps`, base-10 integer in
  `16..1024`): the daemon sends it on the upgrade request (so the hub caps
  `hello_ok.caps` to the client's ceiling and knows the client accepts
  `hello_ok.max_caps`), and the hub sends it on the `101` upgrade response (so
  the daemon sends up to `min(hubMaxCaps, MAX_CAPS)` caps in its initial
  `hello`, 0-RTT). If the `101` response omits the header (an older hub, or a
  stripping proxy), the daemon sends at most `LEGACY_MAX_CAPS` (16) core caps
  in its first `hello`; if `hello_ok` then carries `max_caps > 16`, the daemon
  sends one follow-up `hello` with the expanded cap list (1-RTT fallback).
  Peers without `x-oa-bus-max-caps` never receive `hello_ok.max_caps` and
  receive at most 16 (pre-#2759) or 32 (#2759..0.289.0) caps.
- Client frames are strict, so a hub decoder older than this change refuses a
  `hello` with `caps`, an `agent_up` with `name_kind` and any `rename`. A
  client sends them only to hubs that accept them.
- Roster rows gain `former_names?: [{name, expires_at}]`
  (`FormerNamesSchema`): 1..`LIMITS.maxFormerNames` (5); absent when none. The
  hub guarantees newest first, distinct, and never the row's `bus_name`, all
  case-insensitive; the decoder doesn't enforce them, so one bad row can't
  fail a roster.
- A former name reaches its agent for `LIMITS.formerNameGraceMs` (1 h, the
  mail TTL). Name changes per agent are capped at `LIMITS.renamesPerHour` (10)
  per rolling hour; past it `rename` gets `error rate_limited` with message
  `RENAME_MESSAGES.rate` = `"Too many renames"`. A chosen former name stays
  reserved for its grace and is never dropped early, so with
  `LIMITS.maxFormerNames` (5) chosen former names in grace a `rename` that
  would leave another gets `error rate_limited` with message
  `RENAME_MESSAGES.room` = `"Too many recent names"` (OpenBus #451). A no-op
  doesn't count. A `rename` for an agent that isn't live is
  `error not_registered`.
- `name_kind` on `agent_up` and `rename` (`NAME_KINDS`: `default | chosen`):
  only the client knows whether a name is the harness's fallback or chosen.
  The hub mints a `default` name as `<base>-<4 hex>`, never reuses it and
  doesn't reserve it after a rename; a `chosen` former name is reserved for
  the grace. Absent means `chosen`.
- Resolution is the same for every client: the sender's own namespace first
  (current names, then former names), then other namespaces as before. A
  former name held by two agents in one scope is `ambiguous`. A global
  sender without `to_namespace`, past its own namespace: a live name in one
  namespace and another agent's former name in its grace (a chosen one left
  behind by a move or flip included) count as two, `ambiguous` (OpenBus
  #452); so does a role in one namespace and such a former name outside it.
  The sender's own former names never count, and a name held after its
  agent left the scope counts too (below).
- A namespace move or global flip (`agent_up` with a new `namespace` or
  `global`) keeps the agent's chosen former names reserved in the scope they
  were left in, until their grace ends, roles included (a role can't take
  one there); there they resolve to no one, so a send to one answers
  `unknown_agent` and never reaches the moved agent. Default former names go
  on a move. A move that also changes the name, a `-2` suffix included,
  leaves the old one the same way (OpenBus #451). A global agent moving its
  home namespace while staying global has not changed scope: its former
  names keep resolving. A repeat `agent_up` that changes a live agent's name
  in its scope is a rename and leaves a former name as `rename` does.
- A session leaving a scope holds its current name there for
  `LIMITS.formerNameGraceMs` (1 h), with no forwarding (OpenBus #451).
  Leaving is a close (`agent_down`, `sessions` closed, the 24 h offline reap
  of a machine, a machine revoke) or a namespace move or global flip, whether
  the name stays, changes or gets a `-2` in the new scope (a `rename_kept`
  move included). Within the hour another agent proposing the name there
  gets a `-N` suffix and a role can't take it; a send to it from there
  reaches no one: `closed` (or `revoked`) for a closed agent,
  `unknown_agent` for a moved one, never revealing where it went. A held name
  counts as a reservation for a global sender's ambiguity (for a role too),
  not toward the `RENAME_MESSAGES.room` cap, never appears in
  `former_names`, and is never dropped before its hour. The agent itself
  takes it back by reopening or moving back under it. A close also keeps the
  agent's chosen former names reserved for their grace; they resolve to no
  one until the agent reopens in their scope, when they resolve to it again.
  Default former names go on a close, as on a move. A role whose holder
  closes reads vacant (`role_vacant`), as before.
- Every scope change (a namespace move or global flip, same name or not,
  live or on a reopen) counts in the `LIMITS.renamesPerHour` limit, which
  bounds holds. Past the limit the `agent_up` still succeeds but keeps the
  agent in its current scope under its current name (the hub logs
  `move_kept`). Known limitation: `agent_ok` carries no namespace, so a
  client cannot see that a move was kept (open-bus #455 adds a signal).

## Role addresses (#1296)

A role address is a member-set alias in one namespace (`backend-lead`)
pointing at one agent, by its id, so it follows a rename. It lives in the
member's BusHub. Only the member sets, re-points, vacates or removes one, in
the dashboard (Open Artifacts REST, a browser session); no frame sets or
claims one.

- Proposals (#1372): an AI agent acting for the member may propose a change
  (set, re-point, clear) with the Open Artifacts `/mcp` tool
  `bus_role_propose`, offered only while the bus is on. It names the new
  holder by bus name; the hub checks it as the dashboard write (a live agent
  of this hub, the name rules below) and binds it to that agent's id, the
  role and the holder it displaces. It changes nothing. The member confirms
  it on its one-time link (`/bus/roles/confirm#<secret>`, the secret in the URL fragment so no request or log carries it, 15 minutes, the
  hub keeps only the secret's sha256) in a browser session; the hub then
  applies it with the dashboard's own write, only while the role and both
  agents' names are still as proposed. The session must be a sign-in under
  10 minutes old. No frame, no `/mcp` tool and no PAT, OAuth grant or
  machine token can confirm one; an agent driving the member's recently
  signed-in browser is the remaining risk, bounded by that window.

- Resolution: a send to a role resolves at send time to its holder, scoped as
  names are (a non-global sender reaches its own namespace's roles; a global
  sender its own namespace's first, then a `to_namespace`'s, else a role in
  one namespace only, `ambiguous` otherwise). Re-pointing changes later mail
  only; mail already sent stays with the agent it resolved to.
- Vacant: no holder set, or the holder is closed, gone, or no longer in the
  namespace (a global holder is in every one). Refused `role_vacant`. A
  reopened session of the holder holds it again. A revoked holder's machine
  never reconnects, and a new machine's sessions are new agents, so a role
  whose holder was revoked stays vacant until the member re-points it.
- Gate: `BUS_CAPS.roles` (`roles`). The hub sends `role_vacant`, and a role
  hit's receipt `to_name` (the holder's current name), only to a socket whose
  hello listed it. Any other socket gets `unknown_agent` for a vacant role and
  no `to_name`; resolution is the same for every client.
- Names: a role's name is a bus name in the agent-name space of its
  namespace, case-insensitively. A role can't take a live agent's name there
  (in the namespace, or a global's), a chosen former name reserved there, or
  a name held there (OpenBus #451); an agent
  (`agent_up`, `rename`) proposing a role's name gets a `-N` suffix, and a
  global agent can't take any namespace's role name.

## Names and namespaces

Bus names: 1..64 chars of letters, digits, space, `.`, `_`, `-`, no IPv4
shapes. Reserved (`RESERVED_BUS_NAMES`): `open-artifacts` (the instance's
notice sender), `openbus`, `open-bus`, with case, separators and `-N`
suffixes folded. Namespaces are canonical `[a-z0-9._~/-]{1,128}`, derived by
`namespaceFrom`.

`.oa-bus.json` (`CONFIG_FILE`): strict `{namespace?, global?}`, nearest file
wins per key. A `namespace` that differs from the derived one takes effect
only for a directory the user approved for exactly that namespace
(`oa-bus namespace approve`, `<home>/namespaces.json`, read strictly, matched by
directory identity); otherwise the derived namespace is used and the file is
listed as `pending`. `global` grants nothing; global comes only from the user's
allowlist under the client's home folder.

## Reach proposals (`ADAPTER_CAPS.reach`, #1346)

Not a hub wire frame, so no `BUS_CAPS` entry and no version change. An adapter
that listed the `reach` cap sends the daemon `propose_reach {namespaces}`
(1..`REACH_PROPOSAL_MAX` canonical namespaces) and gets `reach_proposed
{confirm_url, expires_at}` or `error`. The daemon posts
`{nativeRef, namespaces}` to `BUS_ROUTES.reachProposals` on the hub's origin
with the machine token (`redirect: "error"`, bounded in time), where
`nativeRef` is the calling connection's own agent ref: the frame, the tool
and the adapter name no session. It only records a proposal; the member
confirms the link in a browser. Errors: `unauthorized` (401), `unsupported`
(404, a hub without the route), the route's 409 `details.reason` (`no_role`,
`ambiguous`, `rate_limited`, `proposal_limit`, `no_bus`), `hub_unavailable`
(no answer in time), `bad_reply`, and `refused` (a plan cap or anything else,
with the hub's words and the HTTP status). An older daemon answers the frame
`bad_frame`.
