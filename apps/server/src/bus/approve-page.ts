import { FAVICON_TAGS } from "../http/head.js";
import { html, SafeHtml } from "../http/pages.js";

// The bus approval page (#1291): GET /bus/approve takes the typed code,
// POST decides, and the success screen follows. Server-rendered with no
// JavaScript, in the OAuth consent page's layout and tokens
// (design/screens/oauth-consent.html). Every value goes through the escaping
// `html` tag; the machine label is client-supplied.

const STYLE = `:root{color-scheme:light;
--bg:#eef0f3;--surface:#fff;--surface-2:#f6f7f9;--divider:#e0e3e8;--border:#bec4cd;--border-strong:#848b95;
--text:#15181c;--text-2:#454c56;--muted:#5f6670;--accent:#2350d0;--warn:#8a5a00;--warn-soft:#fbf0d9;--danger:#b42318;
--shadow:0 1px 0 rgba(20,24,30,.04),0 0 0 1px var(--border)}
@media (prefers-color-scheme:dark){:root{color-scheme:dark;
--bg:#131518;--surface:#1c1f23;--surface-2:#212429;--divider:#2c3037;--border:#3b414a;--border-strong:#676e78;
--text:#e9ebee;--text-2:#b7bdc6;--muted:#9097a1;--accent:#7f9cff;--warn:#e7b44f;--warn-soft:#352914;--danger:#f97066;
--shadow:0 0 0 1px var(--border)}}
*{box-sizing:border-box}
html,body{margin:0}
body{min-height:100vh;display:flex;flex-direction:column;align-items:center;padding:0 16px;background:var(--bg);color:var(--text);
font:400 13px/1.45 "Geist",ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;-webkit-font-smoothing:antialiased}
svg{display:block;flex:none;width:16px;height:16px;fill:none;stroke:currentColor;stroke-width:1.5;stroke-linecap:round;stroke-linejoin:round}
.mono{font-family:"Geist Mono",ui-monospace,"SF Mono",Menlo,monospace}
header{width:100%;max-width:960px;height:56px;display:flex;align-items:center;gap:8px;font-weight:600;font-size:14px;letter-spacing:-.01em}
header span{margin-left:auto;font-weight:400;font-size:12px;color:var(--muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}
main{flex:1;width:100%;display:flex;align-items:center;justify-content:center;padding:24px 0 64px}
.card{width:100%;max-width:440px;background:var(--surface);border-radius:8px;box-shadow:var(--shadow);padding:28px}
.client{display:flex;align-items:center;gap:12px;padding:12px;border-radius:6px;background:var(--surface-2);box-shadow:0 0 0 1px var(--divider);margin-bottom:20px}
.client .ico{width:36px;height:36px;border-radius:8px;background:var(--text);color:var(--surface);display:grid;place-items:center}
.client div{min-width:0;line-height:1.35}
.client b{display:block;font-weight:600;font-size:14px;overflow-wrap:anywhere}
.client small{display:block;color:var(--muted);font-size:12px;overflow-wrap:anywhere}
h1{margin:0 0 6px;font-size:20px;line-height:1.25;font-weight:600;letter-spacing:-.02em;overflow-wrap:anywhere}
p{margin:0 0 16px;color:var(--text-2);overflow-wrap:anywhere}
p a{color:var(--accent)}
ul{list-style:none;margin:0 0 20px;padding:0;border-top:1px solid var(--divider)}
li{display:flex;gap:10px;padding:11px 2px;border-bottom:1px solid var(--divider)}
li svg{color:var(--accent);margin-top:1px}
li.no svg{color:var(--muted)}
li b{display:block;font-weight:500}
li small{display:block;color:var(--muted);font-size:12px}
.who{display:flex;align-items:center;flex-wrap:wrap;gap:4px 8px;font-size:12px;color:var(--muted);margin-bottom:16px}
.who b{color:var(--text);font-weight:500;overflow-wrap:anywhere}
.who a{color:var(--text-2);margin-left:auto}
.note{display:flex;gap:8px;padding:8px 12px;border-radius:6px;background:var(--warn-soft);color:var(--text);font-size:12px;margin-bottom:20px}
.note svg{color:var(--warn);width:14px;height:14px;margin-top:1px}
.actions{display:flex;gap:8px;justify-content:flex-end}
button{height:36px;padding:0 16px;border-radius:6px;border:1px solid var(--border);background:var(--surface);color:var(--text);
font:inherit;font-size:14px;font-weight:500;line-height:1;cursor:pointer}
button:hover{border-color:var(--border-strong)}
button.primary{background:var(--text);border-color:var(--text);color:var(--surface)}
a.primary{display:inline-flex;align-items:center;height:36px;padding:0 16px;border-radius:6px;background:var(--text);color:var(--surface);font-size:14px;font-weight:500;text-decoration:none}
:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.foot{margin:16px 0 0;font-size:12px;color:var(--muted);text-align:center}
.muted{color:var(--muted);font-size:12px;margin:0}
p.muted+ul{margin-top:12px}
.ns{display:block;padding-left:1em;text-indent:-1em}
.slot{width:100%;max-width:440px}
.nw{white-space:nowrap}
.wrap{overflow-wrap:anywhere}
.field{display:block;font-weight:500;font-size:13px;margin:0 0 6px}
input.code{display:block;width:100%;height:40px;padding:0 12px;border-radius:6px;border:1px solid var(--border-strong);background:var(--surface);color:var(--text);font-size:18px;letter-spacing:.08em;text-transform:uppercase;margin:0 0 8px}
input.code::placeholder{color:var(--muted);letter-spacing:.08em}
input.code.bad{border-color:var(--danger)}
.error{color:var(--danger);font-size:12px;margin:0 0 12px}
@media (max-width:480px){.card{padding:20px}.actions button{flex:1}header span{display:none}}`;

const CHECK = html`<svg viewBox="0 0 16 16"><path d="m3.5 8.5 3 3 6-7"/></svg>`;
const CROSS = html`<svg viewBox="0 0 16 16"><path d="m4.5 4.5 7 7M11.5 4.5l-7 7"/></svg>`;
const MACHINE_ICON = html`<span class="ico" aria-hidden="true"><svg viewBox="0 0 16 16"><rect x="2.5" y="3" width="11" height="7.5" rx="1"/><path d="M5.5 13h5M8 10.5V13"/></svg></span>`;

// The head is module constants only (STYLE, FAVICON_TAGS), joined as
// strings; every request value goes through `html` (title, host, main).
const HEAD_START = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<meta name="referrer" content="no-referrer">
`;
const HEAD_END = `
${FAVICON_TAGS}
<meta name="theme-color" content="#EEF0F3" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#131518" media="(prefers-color-scheme: dark)">
<style>${STYLE}</style>
</head>
`;

function shell(title: string, instanceHost: string, main: SafeHtml): string {
  return (
    HEAD_START +
    String(html`<title>${title} · Open Artifacts</title>`) +
    HEAD_END +
    String(html`<body>
<header>Open Artifacts<span class="mono">${instanceHost}</span></header>
<main>${main}</main>
</body>
</html>`)
  );
}

/** "Requested N minutes ago", next to the client-chosen label. */
export function requestedAgo(ageMs: number): string {
  const min = Math.floor(Math.max(0, ageMs) / 60_000);
  if (min < 1) return "Requested just now";
  return min === 1 ? "Requested 1 minute ago" : `Requested ${min} minutes ago`;
}

/** Labels up to this many characters never wrap; longer ones wrap anywhere (Design (b)). */
export const LABEL_NOWRAP_MAX = 32;

/** A client-supplied machine label: nowrap when short, else wrap anywhere. */
const label = (s: string): SafeHtml =>
  [...s].length <= LABEL_NOWRAP_MAX
    ? html`<span class="nw">${s}</span>`
    : html`<span class="wrap">${s}</span>`;
/** The user code never wraps: the person compares it with their terminal. */
const code = (s: string): SafeHtml => html`<span class="mono nw">${s}</span>`;

const WARN = html`<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="6"/><path d="M8 5v3.5M8 11h.01"/></svg>`;

export type EntryView = {
  instanceHost: string;
  userEmail: string;
  formAction: string;
  csrf: string;
  switchUrl: string;
  /** What the person typed, shown back after an error. */
  typed: string;
  error?: string;
};

/** The code entry form (Design's copy): one field, nothing about any machine. */
export function renderEntry(v: EntryView): string {
  return shell(
    "Connect a machine",
    v.instanceHost,
    html`<form class="card" method="post" action="${v.formAction}">
    <input type="hidden" name="csrf" value="${v.csrf}">
    <input type="hidden" name="step" value="code">
    <h1>Connect a machine</h1>
    <p>Type the code shown in the terminal where you started the setup. Only use a code from a setup you started yourself.</p>
    <label class="field" for="code">Code from your terminal</label>
    <input class="mono code${v.error ? " bad" : ""}" id="code" name="code" type="text" value="${v.typed}" placeholder="XXXX-XXXX" maxlength="32" autocomplete="off" spellcheck="false" autocapitalize="characters" autofocus required${v.error ? html` aria-invalid="true" aria-describedby="code-error"` : ""}>
    ${v.error ? html`<p class="error" id="code-error" role="alert">${v.error}</p>` : ""}
    <div class="who">Logged in as <b>${v.userEmail}</b><a href="${v.switchUrl}">Not you?</a></div>
    <div class="actions">
      <button type="submit" class="primary">Continue</button>
    </div>
  </form>`,
  );
}

export type ApproveView = {
  instanceName: string;
  instanceHost: string;
  /** Client-supplied at the device step. */
  label: string;
  /** Formatted, e.g. "AB2C-D3E4". */
  userCode: string;
  ageMs: number;
  /** Where the request came from (country name, readable network), or null. */
  country: string | null;
  network: string | null;
  userEmail: string;
  formAction: string;
  csrf: string;
  switchUrl: string;
};

/** "Requested just now from Germany, Deutsche Telekom AG" (no guess when unknown). */
function requested(v: ApproveView): string {
  const ago = requestedAgo(v.ageMs);
  if (!v.country) return ago;
  return v.network
    ? `${ago} from ${v.country}, ${v.network}`
    : `${ago} from ${v.country}`;
}

/** The confirm form, after a matching code: who is asking, from where, as whom, what it can do. */
export function renderApprove(v: ApproveView): string {
  return shell(
    `Connect ${v.label}`,
    v.instanceHost,
    html`<form class="card" method="post" action="${v.formAction}">
    <input type="hidden" name="csrf" value="${v.csrf}">
    <input type="hidden" name="step" value="decide">
    <input type="hidden" name="code" value="${v.userCode}">
    <div class="client">
      ${MACHINE_ICON}
      <div><b>${label(v.label)}</b><small>${requested(v)} · code ${code(v.userCode)}</small></div>
    </div>
    <h1>Connect ${label(v.label)} to Open Artifacts?</h1>
    <p>If you approve, this machine's agents can reach your agents on other machines and act as you over MCP on this workspace.</p>
    <ul>
      <li>${CHECK}<div><b>Connect your own agents on this machine</b><small>Its agents can message your agents on your other machines.</small></div></li>
      <li>${CHECK}<div><b>Use workspace MCP as you</b><small>Publish, read, share and delete artifacts, manage live data, and search and read workspace and private memory via /mcp.</small></div></li>
      <li>${CHECK}<div><b>Stay connected until you revoke it</b><small>It keeps a token on that machine until you revoke it in Settings.</small></div></li>
      <li class="no">${CROSS}<div><b>No other people's agents or web sign-in</b><small>It never reaches anyone else's agents, cannot sign in to the dashboard, and cannot edit private memory via /memory/mcp.</small></div></li>
    </ul>
    <div class="who">Logged in as <b>${v.userEmail}</b><a href="${v.switchUrl}">Not you?</a></div>
    <div class="note" role="note">${WARN}<span>Only approve if you started this setup yourself. If you don't recognise where it came from, choose Deny.</span></div>
    <div class="actions">
      <button type="submit" name="decision" value="deny">Deny</button>
      <button type="submit" name="decision" value="approve" class="primary">Approve</button>
    </div>
  </form>`,
  );
}

export type ApprovedView = {
  instanceHost: string;
  label: string;
  userEmail: string;
  /** The instance's own /bus URL (origin from config, never the Host header). */
  busUrl: string;
};

/** Design's success copy (#1291), exactly. */
export function renderApproved(v: ApprovedView): string {
  return shell(
    "Machine connected",
    v.instanceHost,
    html`<div class="card">
    <h1>Machine connected</h1>
    <p>"${label(v.label)}" is connected to ${v.userEmail}. Its agents can now reach your agents on other machines.</p>
    <p>To revoke it, or choose which agents get a note when something is shared with you, go to <a href="${v.busUrl}">${v.busUrl}</a>.</p>
    <p class="muted">You can close this tab and go back to your terminal.</p>
  </div>`,
  );
}

// ------------------------------------------------- role proposal confirm
//
// #1372: the page an AI agent's role proposal links to (bus/role-confirm.ts),
// in the same layout. It shows the role, its namespace, the holder it
// displaces and the new one; the member confirms or rejects it. Agent names
// and role names are bus names chosen on the member's machines: escaped like
// every value.

export type RoleConfirmView = {
  instanceHost: string;
  action: "set" | "repoint" | "clear";
  namespace: string;
  name: string;
  /** The holder it displaces, by current name (null: none). */
  priorHolderName: string | null;
  /** The displaced session's machine label when displacing an offline session (optional). */
  priorMachine?: string | null;
  /** True when the role points at an agent whose row is gone (no name). */
  priorHolderGone: boolean;
  /** The new holder's current name (set, repoint). */
  agentName: string | null;
  /** The role the new holder already holds, which becomes vacant on confirm (null: none). */
  freedRole: string | null;
  /** #1346: the namespaces the role reaches now (sorted; [] for none or a new role). */
  reach: string[];
  /** Minutes until the link expires (at least 1). */
  minutesLeft: number;
  userEmail: string;
  csrf: string;
  switchUrl: string;
};

const ROLE_HEADINGS = {
  set: "Create this role?",
  repoint: "Re-point this role?",
  clear: "Remove this role?",
} as const;

/** Namespaces one per line in monospace, like the link page's Project rows. Each is escaped. */
const names = (ns: string[]): SafeHtml =>
  html`${ns.map((x) => html`<span class="ns mono wrap">${x}</span>`)}`;

/** The confirm form: what changes, from whom to whom, as whom; Reject or Confirm. */
export function renderRoleConfirm(v: RoleConfirmView): string {
  const now =
    v.action === "set"
      ? v.priorHolderName !== null
        ? v.priorMachine
          ? `Offline (queued) session ${v.priorHolderName} on ${v.priorMachine} (will be displaced)`
          : `Offline (queued) session ${v.priorHolderName} (will be displaced)`
        : "No role with this name yet"
      : v.priorHolderName !== null
        ? v.priorHolderName
        : v.priorHolderGone
          ? "An agent that is gone"
          : "No holder (vacant)";
  const after =
    v.action === "clear"
      ? "Removed. Its name is free again."
      : (v.agentName ?? "An agent that is gone");
  const left =
    v.minutesLeft <= 1
      ? "This link expires in about a minute."
      : `This link expires in ${v.minutesLeft} minutes.`;
  return String(
    html`<form class="card">
    <input type="hidden" name="csrf" value="${v.csrf}">
    <h1>${ROLE_HEADINGS[v.action]}</h1>
    <p>An AI agent in one of your coding sessions asked for this change. Nothing changes unless you confirm it.</p>
    <ul>
      <li>${CHECK}<div><b>Role</b><small><span class="wrap">${v.name}</span> in <span class="mono wrap">${v.namespace}</span></small></div></li>
      <li class="no">${CROSS}<div><b>Now</b><small class="wrap">${now}</small></div></li>
      <li>${CHECK}<div><b>After</b><small class="wrap">${after}</small></div></li>
      ${
        v.freedRole !== null
          ? html`<li>${CROSS}<div><b>${v.freedRole} becomes vacant</b><small>The session holding ${v.freedRole} now takes this role instead; its mentions and asks wait for its next holder.</small></div></li>`
          : ""
      }
      ${
        v.reach.length === 0
          ? ""
          : html`<li>${CHECK}<div><b>${v.action === "clear" ? "Its reach is removed" : "Its reach goes with the role"}</b><small>${v.action === "clear" ? "This role can message agents in:" : "The new holder can message agents in:"}${names(v.reach)}</small></div></li>`
      }
    </ul>
    <div class="who">Logged in as <b>${v.userEmail}</b><a href="${v.switchUrl}">Not you?</a></div>
    <div class="note" role="note">${WARN}<span>Messages sent to this role go to its holder at send time. Only confirm a change you asked for. ${left}</span></div>
    <div class="actions">
      <button type="submit" name="decision" value="reject">Reject</button>
      <button type="submit" name="decision" value="confirm" class="primary">Confirm</button>
    </div>
  </form>`,
  );
}

/** A role proposal's outcome or refusal: a heading, one line, and the /bus link. */
export function renderRoleDone(v: {
  instanceHost: string;
  title: string;
  message: string;
  busUrl: string;
}): string {
  return shell(v.title, v.instanceHost, doneCard(v));
}

/** The same outcome as a card, for the confirm pages' script to place in the page. */
export function renderDoneCard(v: {
  title: string;
  message: string;
  busUrl: string;
}): string {
  return String(doneCard(v));
}

/** A card with one sign-in link, for a POST the script made after the session ended or went stale. */
export function renderSignInCard(v: {
  title: string;
  message: string;
  href: string;
  label: string;
}): string {
  return String(html`<div class="card">
    <h1>${v.title}</h1>
    <p>${v.message}</p>
    <div class="actions"><a class="primary" href="${v.href}">${v.label}</a></div>
  </div>`);
}

const doneCard = (v: { title: string; message: string; busUrl: string }) =>
  html`<div class="card">
    <h1>${v.title}</h1>
    <p>${v.message}</p>
    <p class="muted">Your bus: <a href="${v.busUrl}">${v.busUrl}</a></p>
  </div>`;

/**
 * #1426: the confirm pages' shell. The link's secret rides in the URL
 * fragment, which the browser never sends, so the page loads without it; this
 * script reads it, asks the server for the proposal (a POST that carries the
 * secret in its body) and shows the card, and posts the decision the same
 * way. The secret is kept in sessionStorage (this tab only, an hour at most)
 * so a sign-in round trip, which leaves the fragment behind, can bring the
 * member back to it; it is dropped once the link is spent or refused.
 * Static text: everything it shows comes from the server as escaped HTML.
 */
const CONFIRM_SCRIPT = `(function(){
var c=document.getElementById("c"),base=c.dataset.base,vcsrf=c.dataset.csrf,K="oa-confirm:"+base;
function secret(){var h=location.hash.slice(1);
if(h){try{sessionStorage.setItem(K,JSON.stringify({s:h,t:Date.now()}))}catch(e){}
try{history.replaceState(null,"",base)}catch(e){}return h}
try{var o=JSON.parse(sessionStorage.getItem(K)||"null");if(o&&Date.now()-o.t<36e5)return o.s}catch(e){}
return ""}
function clear(){try{sessionStorage.removeItem(K)}catch(e){}}
var NONE="Something went wrong. Nothing changed. Reload the page to try again.",
UNKNOWN="We could not confirm this finished. Check before trying again, then reload the page.";
function show(t){c.className="slot card";c.textContent=t}
function send(url,body,decide){return fetch(url,{method:"POST",credentials:"same-origin",cache:"no-store",
headers:{"content-type":"application/json"},body:JSON.stringify(body)}).then(function(r){return r.text().then(function(t){
var j=null;try{j=JSON.parse(t)}catch(e){}
if(j&&typeof j.html==="string"){c.className="slot";c.innerHTML=j.html;if(!j.keep)clear();return}
show(decide?UNKNOWN:NONE)})}).catch(function(){show(decide?UNKNOWN:NONE)})}
var s=secret();
if(!s){show("This page needs the whole link. Open the link the command or the agent gave you, not just this page's address.")}
else send(base+"/view",{secret:s,csrf:vcsrf});
c.addEventListener("submit",function(e){e.preventDefault();
var f=e.target,d=e.submitter&&e.submitter.value,s2=secret();
if(!s2||!d)return;
send(base,{secret:s2,csrf:f.elements.csrf.value,decision:d},true)});
})();`;

/** What sign-in needs to bring the member back: keeps the fragment's secret, then goes to `loginUrl`. */
const STASH_SCRIPT = `(function(){
var e=document.getElementById("s"),h=location.hash.slice(1);
if(h){try{sessionStorage.setItem("oa-confirm:"+e.dataset.base,JSON.stringify({s:h,t:Date.now()}))}catch(x){}
try{history.replaceState(null,"",e.dataset.base)}catch(x){}}
if(e.dataset.go)location.replace(e.dataset.go)})();`;

const withScript = (script: string, nonce: string) =>
  new SafeHtml(`<script nonce="${nonce}">${script}</script>`);

/** The confirm page: a card the script fills in. `base` is the page's own path, no secret. */
export function renderConfirmPage(v: {
  instanceHost: string;
  title: string;
  base: string;
  csrf: string;
  nonce: string;
}): string {
  return shell(
    v.title,
    v.instanceHost,
    html`<div class="slot card" id="c" data-base="${v.base}" data-csrf="${v.csrf}" aria-live="polite">Loading the change you were sent here to confirm…</div>
${withScript(CONFIRM_SCRIPT, v.nonce)}`,
  );
}

/**
 * Signed out: keep the fragment's secret in this tab, then go to `go` (the
 * sign-in, whose `next` is the page's own path, never the secret).
 */
export function renderSignInHop(v: {
  instanceHost: string;
  base: string;
  go: string;
  nonce: string;
}): string {
  return shell(
    "Log in",
    v.instanceHost,
    html`<div class="card" id="s" data-base="${v.base}" data-go="${v.go}">Taking you to log in…</div>
${withScript(STASH_SCRIPT, v.nonce)}`,
  );
}

/** A sign-in too old to confirm a role change (#1372): one link to a forced sign-in. */
export function renderRoleReauth(v: {
  instanceHost: string;
  userEmail: string;
  reauthUrl: string;
  /** What is being confirmed, in the copy (default "a role change"). */
  what?: string;
  /** The confirm page's path and a script nonce: keep the fragment's secret across the sign-in. */
  stash?: { base: string; nonce: string };
}): string {
  return shell(
    "Log in again",
    v.instanceHost,
    html`<div class="card">
    <h1>Log in again</h1>
    <p>To confirm ${v.what ?? "a role change"}, log in again first. Your last login is more than 10 minutes old.</p>
    <div class="who">Logged in as <b>${v.userEmail}</b></div>
    <div class="actions"><a class="primary" href="${v.reauthUrl}">Log in again</a></div>
  </div>
${v.stash ? html`<div id="s" data-base="${v.stash.base}" data-go=""></div>${withScript(STASH_SCRIPT, v.stash.nonce)}` : ""}`,
  );
}

export type LinkConfirmView = {
  instanceHost: string;
  action: "link" | "unlink";
  a: string;
  b: string;
  /** True when confirming changes nothing (already linked, or no such link). */
  noop: boolean;
  /** The proposing machine's label (null: gone) and when, in ms. */
  machineLabel: string | null;
  proposedAt: number;
  minutesLeft: number;
  userEmail: string;
  csrf: string;
  switchUrl: string;
};

/** The link confirm form (#1567): which two namespaces, link or unlink, as whom; Reject or Confirm. */
export function renderLinkConfirm(v: LinkConfirmView): string {
  const link = v.action === "link";
  const left =
    v.minutesLeft <= 1
      ? "This link expires in about a minute."
      : `This link expires in ${v.minutesLeft} minutes.`;
  const noopNote = v.noop
    ? link
      ? "These two are already linked, so confirming changes nothing."
      : "These two are not linked, so confirming changes nothing."
    : null;
  return String(
    html`<form class="card">
    <input type="hidden" name="csrf" value="${v.csrf}">
    <h1>${link ? "Link" : "Unlink"} <span class="mono wrap">${v.a}</span> and <span class="mono wrap">${v.b}</span>?</h1>
    <p>A command you ran in a terminal on one of your machines asked for this. Nothing changes unless you confirm it.</p>
    <p class="muted">Proposed from <b class="wrap">${v.machineLabel ?? "a machine that is gone"}</b> at ${new Date(v.proposedAt).toISOString().slice(0, 16).replace("T", " ")} UTC. If an agent asked you to confirm this, check that it is the machine you expect.</p>
    <ul>
      <li>${CHECK}<div><b>${link ? "Linked projects see each other" : "After this they no longer see each other"}</b><small>${link ? "Their agents appear in each other's lists and can message each other. Only these two: a link never chains to a third project." : "Their agents stop appearing in each other's lists and can no longer message each other."}</small></div></li>
      <li>${CHECK}<div><b>Project</b><small class="wrap mono">${v.a}</small></div></li>
      <li>${CHECK}<div><b>Project</b><small class="wrap mono">${v.b}</small></div></li>
    </ul>
    ${noopNote === null ? "" : html`<div class="note" role="note">${WARN}<span>${noopNote}</span></div>`}
    <div class="who">Logged in as <b>${v.userEmail}</b><a href="${v.switchUrl}">Not you?</a></div>
    <div class="note" role="note">${WARN}<span>Only confirm a change you asked for. ${left}</span></div>
    <div class="actions">
      <button type="submit" name="decision" value="reject">Reject</button>
      <button type="submit" name="decision" value="confirm" class="primary">Confirm</button>
    </div>
  </form>`,
  );
}

export type ReachConfirmView = {
  instanceHost: string;
  roleName: string;
  roleNamespace: string;
  /** The role's holder when it was proposed. */
  holderName: string;
  /** The namespaces asked for, sorted. */
  namespaces: string[];
  /** Of those, the ones no agent on the member's machines ever used. */
  unknown: string[];
  /** True when the role already reaches all of them: confirming changes nothing. */
  noop: boolean;
  /** The proposing machine's label (null: gone) and when, in ms. */
  machineLabel: string | null;
  proposedAt: number;
  minutesLeft: number;
  userEmail: string;
  csrf: string;
  switchUrl: string;
};

/** The reach confirm form (#1346): which role, which namespaces, as whom; Reject or Confirm. */
export function renderReachConfirm(v: ReachConfirmView): string {
  const left =
    v.minutesLeft <= 1
      ? "This link expires in about a minute."
      : `This link expires in ${v.minutesLeft} minutes.`;
  return String(
    html`<form class="card">
    <input type="hidden" name="csrf" value="${v.csrf}">
    <h1>Let <span class="wrap">${v.roleName}</span> reach other projects?</h1>
    <p>An AI agent in one of your coding sessions asked for this. Nothing changes unless you confirm it.</p>
    <p class="muted">Proposed from <b class="wrap">${v.machineLabel ?? "a machine that is gone"}</b> at ${new Date(v.proposedAt).toISOString().slice(0, 16).replace("T", " ")} UTC. If an agent asked you to confirm this, check that it is the machine you expect.</p>
    <ul>
      <li>${CHECK}<div><b>What it allows</b><small><span class="wrap">${v.roleName}</span> can message agents in:${names(v.namespaces)}They can reply.</small></div></li>
      <li>${CHECK}<div><b>Role</b><small><span class="wrap">${v.roleName}</span> in <span class="mono wrap">${v.roleNamespace}</span></small></div></li>
      <li>${CHECK}<div><b>Held by</b><small class="wrap">${v.holderName}</small></div></li>
      <li class="no">${CROSS}<div><b>Only the holder</b><small>Only the agent that holds this role reaches them. The rest of its project stays closed to them.</small></div></li>
    </ul>
    ${v.unknown.length === 0 ? "" : html`<div class="note" role="note">${WARN}<span>Never seen on your machines:${names(v.unknown)}</span></div>`}
    ${v.noop ? html`<div class="note" role="note">${WARN}<span>This role already reaches all of these, so confirming changes nothing.</span></div>` : ""}
    <div class="who">Logged in as <b>${v.userEmail}</b><a href="${v.switchUrl}">Not you?</a></div>
    <div class="note" role="note">${WARN}<span>Only confirm a change you asked for. ${left}</span></div>
    <div class="actions">
      <button type="submit" name="decision" value="reject">Reject</button>
      <button type="submit" name="decision" value="confirm" class="primary">Confirm</button>
    </div>
  </form>`,
  );
}
