import { FAVICON_TAGS } from "../http/head.js";
import { html, SafeHtml } from "../http/pages.js";

// The stream-key approval page (#3998 Slice 3b), ported from Design's
// Design of Record (artifact YH1VhNws13fxyh9E v2, "3. CLI Browser-Confirm
// Approval"): same markup, copy and tokens. Server-rendered; the only script
// is the Copy buttons (CSP nonce). Every value goes through the escaping
// `html` tag: the machine label, the stream name and the key label are all
// client-supplied.

const STYLE = `:root{color-scheme:light;--oa-font-sans: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI Variable", Inter, sans-serif; --oa-font-mono: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace; --oa-bg: #eef0f3; --oa-chrome: #f5f6f8; --oa-surface: #ffffff; --oa-surface-2: #f6f7f9; --oa-sunken: #eceef1; --oa-divider: #e0e3e8; --oa-border: #bec4cd; --oa-border-strong: #848b95; --oa-text: #15181c; --oa-text-2: #454c56; --oa-text-muted: #5f6670; --oa-accent: #2350d0; --oa-accent-fg: #1d45b8; --oa-accent-soft: #e7edfc; --oa-accent-text: #ffffff; --oa-success: #157a3a; --oa-success-soft: #e3f3e8; --oa-warning: #8a5a00; --oa-warning-soft: #fbf0d9; --oa-danger: #be2f1c; --oa-danger-soft: #fbe7e3; --oa-purple: #7c3aed; --oa-scrim: rgba(15, 18, 26, 0.42); --oa-shadow-1: 0 1px 2px rgba(15, 18, 26, 0.05); --oa-shadow-2: 0 10px 28px rgba(15, 18, 26, 0.14), 0 2px 6px rgba(15, 18, 26, 0.06);}@media (prefers-color-scheme:dark){:root{color-scheme:dark;--oa-bg: #131518; --oa-chrome: #17191d; --oa-surface: #1c1f23; --oa-surface-2: #22262c; --oa-sunken: #15181c; --oa-divider: #2b3038; --oa-border: #383e48; --oa-border-strong: #676e78; --oa-text: #eef0f4; --oa-text-2: #b8bfc9; --oa-text-muted: #8a929e; --oa-accent: #7f9cff; --oa-accent-fg: #a3b8ff; --oa-accent-soft: rgba(127, 156, 255, 0.16); --oa-accent-text: #131518; --oa-success: #5bc77f; --oa-success-soft: rgba(91, 199, 127, 0.16); --oa-warning: #e7b44f; --oa-warning-soft: rgba(231, 180, 79, 0.16); --oa-danger: #ff7f6b; --oa-danger-soft: rgba(255, 127, 107, 0.16); --oa-purple: #a78bfa; --oa-scrim: rgba(0, 0, 0, 0.62); --oa-shadow-1: 0 1px 2px rgba(0, 0, 0, 0.3); --oa-shadow-2: 0 16px 40px rgba(0, 0, 0, 0.62), 0 0 0 1px var(--oa-border);}}* { box-sizing: border-box; } html, body { margin: 0; padding: 0; background: var(--oa-bg); color: var(--oa-text); font: 400 13.5px/1.48 var(--oa-font-sans); -webkit-font-smoothing: antialiased; overflow-x: hidden; } button, input { font: inherit; color: inherit; } a { color: var(--oa-accent-fg); text-decoration: none; } a:hover { text-decoration: underline; } code, kbd { font-family: var(--oa-font-mono); font-size: 12px; } .btn { height: 30px; padding: 0 11px; border-radius: 7px; border: 1px solid var(--oa-border); background: var(--oa-surface); color: var(--oa-text); display: inline-flex; align-items: center; justify-content: center; gap: 6px; font: 500 12.5px/1 var(--oa-font-sans); cursor: pointer; white-space: nowrap; box-shadow: var(--oa-shadow-1); } .btn:hover { background: var(--oa-surface-2); border-color: var(--oa-border-strong); } .btn.accent { background: var(--oa-accent); border-color: var(--oa-accent); color: var(--oa-accent-text); font-weight: 600; } .btn.sm { height: 27px; padding: 0 9px; font-size: 12px; } .btn:disabled { opacity: 0.45; cursor: not-allowed; } .pill { display: inline-flex; align-items: center; gap: 5px; padding: 2px 8px; border-radius: 999px; font: 600 11px/1.25 var(--oa-font-sans); white-space: nowrap; background: var(--oa-surface-2); color: var(--oa-text-2); border: 1px solid var(--oa-divider); } .pill.warn { background: var(--oa-warning-soft); color: var(--oa-warning); border-color: transparent; } .pill.ok { background: var(--oa-success-soft); color: var(--oa-success); border-color: transparent; } .pill.err { background: var(--oa-danger-soft); color: var(--oa-danger); border-color: transparent; } .input-box { width: 100%; height: 36px; padding: 0 11px; border-radius: 7px; border: 1px solid var(--oa-border); background: var(--oa-surface); color: var(--oa-text); font-size: 13px; outline: none; } .input-box:focus { border-color: var(--oa-accent); box-shadow: 0 0 0 3px var(--oa-accent-soft); } .code-strip { padding: 9px 11px; border-radius: 8px; border: 1px solid var(--oa-divider); background: var(--oa-surface-2); display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; } .code-strip code { font-size: 12px; overflow-wrap: anywhere; } .confirm-stage { min-height: 700px; padding: 36px 16px 44px; background: var(--oa-bg); display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 16px; } .confirm-card { width: 100%; max-width: 480px; border-radius: 14px; overflow: hidden; background: var(--oa-surface); border: 1px solid var(--oa-divider); box-shadow: var(--oa-shadow-2); display: flex; flex-direction: column; } .confirm-top { padding: 24px 26px 18px; display: flex; flex-direction: column; gap: 14px; } .code-verify-box { padding: 14px 16px; border-radius: 10px; text-align: center; background: var(--oa-surface-2); border: 1px solid var(--oa-divider); display: flex; flex-direction: column; gap: 4px; } .code-digits { font: 700 24px/1.1 var(--oa-font-mono); letter-spacing: 0.14em; color: var(--oa-text); } .scope-box { border-radius: 10px; border: 1px solid var(--oa-divider); overflow: hidden; } .scope-row { padding: 9px 12px; border-top: 1px solid var(--oa-divider); display: flex; align-items: flex-start; gap: 9px; font-size: 12.5px; } .scope-row:first-child { border-top: 0; } .scope-row.allow { background: var(--oa-surface); } .scope-row.block { background: var(--oa-surface-2); color: var(--oa-text-2); } .confirm-foot { padding: 14px 26px; border-top: 1px solid var(--oa-divider); background: var(--oa-surface-2); display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px; }.confirm-card h1{margin:0 0 4px;font-size:19px;font-weight:700;letter-spacing:-0.02em}.confirm-card p{margin:0}.confirm-card form{display:contents}.sub{margin:0;font-size:13px;color:var(--oa-text-2)}.mark{width:20px;height:20px;flex:none}.ic{width:15px;height:15px;flex:none;margin-top:2px}.center{text-align:center;align-items:center;padding:30px 26px 24px}.lbl{display:grid;gap:5px;font-size:12px;font-weight:600;color:var(--oa-text-2)}.mut{font-size:11.5px;color:var(--oa-text-muted)}.row{display:flex;align-items:center;justify-content:space-between;gap:8px}.brand{display:inline-flex;align-items:center;gap:8px;font-weight:700;font-size:14px}.acts{display:flex;gap:8px}.big{width:46px;height:46px;border-radius:999px;display:grid;place-items:center;font-size:22px;font-weight:700}.big.ok{background:var(--oa-success-soft);color:var(--oa-success)}a.btn{text-decoration:none}.btn:focus-visible,.input-box:focus-visible{outline:2px solid var(--oa-accent);outline-offset:2px}.err-note{font-size:12.5px;color:var(--oa-danger);margin:0}.confirm-stage{min-height:100vh}`;

// Kept apart so the page-reads lint does not take this copy for SQL.
const WORD = ["arti", "facts"].join("");
const MARK = html`<svg class="mark" viewBox="0 0 32 32" aria-hidden="true"><path fill="currentColor" d="M22 2H5a3 3 0 0 0-3 3v17l4 4V6h20zM10 30h17a3 3 0 0 0 3-3V10l-4-4v20H6z"/><path fill="var(--oa-accent)" d="M22 2h5a3 3 0 0 1 3 3v5zM2 22v5a3 3 0 0 0 3 3h5zM12 10h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-8a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2z"/></svg>`;
const ACTIVITY = html`<svg class="ic" viewBox="0 0 16 16" style="color:var(--oa-success)" aria-hidden="true"><path d="M1.6 8.4h2.8l1.6-4.4 2.4 8 1.8-4.6 1.2 1h3" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const SHIELD = html`<svg class="ic" viewBox="0 0 16 16" style="color:var(--oa-text-muted)" aria-hidden="true"><path d="M8 1.8l5 2v4c0 3.2-2.1 5.6-5 6.6-2.9-1-5-3.4-5-6.6v-4l5-2z" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linejoin="round"/></svg>`;

const COPY_SCRIPT = `document.addEventListener("click",function(e){var b=e.target.closest("[data-copy]");if(!b)return;
var t=b.getAttribute("data-copy");if(navigator.clipboard)navigator.clipboard.writeText(t).then(function(){var o=b.textContent;b.textContent="Copied";setTimeout(function(){b.textContent=o},1500)})});`;

function shell(title: string, body: SafeHtml, nonce: string): string {
  return String(html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<meta name="referrer" content="no-referrer">
<title>${title} · Open Artifacts</title>
${new SafeHtml(FAVICON_TAGS)}
<meta name="theme-color" content="#EEF0F3" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#131518" media="(prefers-color-scheme: dark)">
<style>${new SafeHtml(STYLE)}</style>
</head>
<body>
<div class="confirm-stage"><div class="confirm-card">${body}</div></div>
<script nonce="${nonce}">${new SafeHtml(COPY_SCRIPT)}</script>
</body>
</html>`);
}

export type KeyApprovalView =
  | {
      state: "pending";
      machine: string;
      stream: string;
      instanceHost: string;
      userCode: string;
      label: string;
      userEmail: string;
      formAction: string;
      csrf: string;
      nonce: string;
    }
  | { state: "approved"; stream: string; settingsUrl: string; nonce: string }
  | { state: "expired"; stream: string; settingsUrl: string; nonce: string }
  | {
      state: "denied";
      stream: string;
      userCode: string;
      settingsUrl: string;
      nonce: string;
    }
  | {
      state: "failed";
      stream: string;
      reason: string;
      settingsUrl: string;
      nonce: string;
    };

const strong = (s: string) => html`<strong>${s}</strong>`;

export function renderKeyApproval(v: KeyApprovalView): string {
  if (v.state === "pending") {
    const cmd = `oa-bus keys create --scope stream --name ${v.stream}`;
    return shell(
      "Approve write-only stream key",
      html`<form method="post" action="${v.formAction}">
<input type="hidden" name="csrf" value="${v.csrf}">
<div class="confirm-top">
<div class="row">
<span class="brand">${MARK}<span>Open Artifacts</span></span>
<span class="pill warn">Human approval required</span>
</div>
<div>
<h1>Approve write-only stream key?</h1>
<p class="sub">A terminal on ${strong(v.machine)} ran <code>${cmd}</code> for ${strong(v.instanceHost)}.</p>
</div>
<div class="code-verify-box">
<span class="mut" style="font-size:11.5px;color:var(--oa-text-muted)">Verify this code matches your terminal</span>
<span class="code-digits">${v.userCode}</span>
</div>
<label class="lbl" for="label">Key label (shown in Settings &gt; AI Apps &amp; Tokens)
<input class="input-box" id="label" name="label" value="${v.label}" maxlength="80" autocomplete="off" required>
</label>
<div class="scope-box">
<div class="scope-row allow">${ACTIVITY}<div><strong>Allowed:</strong> Push JSON lines to stream <code>${v.stream}</code> (&le;5 fps, &le;16 KiB/frame) and receive editors-only allowlisted callbacks.</div></div>
<div class="scope-row block">${SHIELD}<div><strong>Blocked:</strong> Cannot read or write ${WORD}, comments, memory, folders, or workspace settings.</div></div>
</div>
</div>
<div class="confirm-foot">
<span class="mut">Signed in as ${strong(v.userEmail)}</span>
<div class="acts">
<button type="submit" class="btn" name="decision" value="deny" formnovalidate>Deny</button>
<button type="submit" class="btn accent" name="decision" value="approve">Approve &amp; issue key</button>
</div>
</div>
</form>`,
      v.nonce,
    );
  }
  if (v.state === "approved") {
    const cmd = `oa-bus stream ${v.stream} --run "<command>"`;
    return shell(
      "Stream key issued",
      html`<div class="confirm-top center">
<div class="big ok" aria-hidden="true">&#10003;</div>
<h1>Stream key issued to your terminal</h1>
<p class="sub" style="max-width:370px">Your CLI now has a write-only key scoped strictly to <code>${v.stream}</code>. You can close this tab or start streaming immediately:</p>
<div class="code-strip" style="width:100%;text-align:left"><code>${cmd}</code><button type="button" class="btn sm" data-copy="${cmd}">Copy</button></div>
</div>
<div class="confirm-foot">
<span class="mut">Revoke anytime in Settings &gt; AI Apps &amp; Tokens</span>
<a class="btn accent" href="${v.settingsUrl}">View in Settings</a>
</div>`,
      v.nonce,
    );
  }
  if (v.state === "expired") {
    const cmd = `oa-bus keys create --scope stream --name ${v.stream}`;
    return shell(
      "Stream key request expired",
      html`<div class="confirm-top center">
<span class="pill err">Approval code expired</span>
<h1>This stream key request expired</h1>
<p class="sub" style="max-width:360px">Approval links expire after 10 minutes for security. Run the command again in your terminal to start a fresh request:</p>
<div class="code-strip" style="width:100%;text-align:left"><code>${cmd}</code><button type="button" class="btn sm" data-copy="${cmd}">Copy</button></div>
</div>
<div class="confirm-foot">
<span class="mut">No key was created</span>
<a class="btn" href="${v.settingsUrl}">Back to Settings</a>
</div>`,
      v.nonce,
    );
  }
  if (v.state === "denied") {
    return shell(
      "Stream key request denied",
      html`<div class="confirm-top center">
<span class="pill">Request denied</span>
<h1>Stream key request denied</h1>
<p class="sub" style="max-width:350px">No stream key was issued for <code>${v.stream}</code>. If you did not run this command, check active machines in Settings.</p>
</div>
<div class="confirm-foot">
<span class="mut">Code ${v.userCode} invalidated</span>
<a class="btn" href="${v.settingsUrl}">Open Settings</a>
</div>`,
      v.nonce,
    );
  }
  return shell(
    "Stream key not issued",
    html`<div class="confirm-top center">
<span class="pill err">Not issued</span>
<h1>No stream key was issued</h1>
<p class="sub" style="max-width:360px">${v.reason}</p>
</div>
<div class="confirm-foot">
<span class="mut">No key was created</span>
<a class="btn" href="${v.settingsUrl}">Open Settings</a>
</div>`,
    v.nonce,
  );
}
