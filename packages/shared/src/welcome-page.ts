export const WELCOME_TITLE = "Welcome";
// The Welcome artifact a new hosted instance is seeded with (#2287; served by
// apps/server/src/onboarding/welcome.ts, here so the dashboard's tests and shots
// can load the same page). Ported to Visual Onboarding Instructions v4
// (Design of Record: yjckoAdbUV3WXQaU): theme-adaptive Claude Desktop UI (warm
// alabaster in Light, warm charcoal in Dark), sparkle greeting canvas, rounded
// composer, 4-tab plain-English picker, copyable first prompt, and #connector
// visible for both owners and members. Light and dark, readable at 390px, no em
// dashes.

const esc = (s: string) =>
  s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

export const WELCOME_FIRST_CHAT_PROMPT =
  "Publish a private starter page on Open Artifacts introducing what we're working on, and add one quick question for me.";

export function welcomePage(origin: string): string {
  const o = esc(origin.replace(/\/+$/, ""));
  const firstPrompt = esc(WELCOME_FIRST_CHAT_PROMPT);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Welcome</title>
<style>
:root{color-scheme:light dark;--bg:#fff;--fg:#15181c;--fg-2:#454c56;--muted:#5f6670;--line:#e0e3e8;--border:#bec4cd;--soft:#f6f7f9;--accent:#2350d0;--accent-fg:#1d45b8;--accent-soft:#e7edfc;--accent-text:#fff;--ok:#157a3a;--ok-soft:#e3f3e8;--ok-border:#9ad7b0;--cd-canvas:#faf9f5;--cd-sidebar:#f3f1ea;--cd-card:#ffffff;--cd-elevated:#eae7de;--cd-border:#e3e0d6;--cd-border-strong:#d0ccc0;--cd-text:#1f1e1b;--cd-text-2:#5b584f;--cd-text-muted:#848075;--cd-toggle-bg:#e9e6dc;--cd-toggle-active:#ffffff;--cd-terracotta:#d97757;--cd-terracotta-soft:#faece6;--cd-terracotta-border:#e6b39f;--cd-shadow:0 2px 10px rgba(31,30,27,0.05)}
@media (prefers-color-scheme:dark){:root:not([data-theme=light]){--bg:#15171b;--fg:#e9ebee;--fg-2:#b7bdc6;--muted:#9097a1;--line:#2c3037;--border:#3b414a;--soft:#1e2127;--accent:#7f9cff;--accent-fg:#a3b8ff;--accent-soft:#1f2a4a;--accent-text:#131518;--ok:#5bc77f;--ok-soft:#173022;--ok-border:#2b6442;--cd-canvas:#21211f;--cd-sidebar:#1b1b19;--cd-card:#2b2b28;--cd-elevated:#343430;--cd-border:#363632;--cd-border-strong:#4a4a44;--cd-text:#f0efe9;--cd-text-2:#b8b6ad;--cd-text-muted:#8b8980;--cd-toggle-bg:#2a2a27;--cd-toggle-active:#3d3d39;--cd-terracotta:#e08263;--cd-terracotta-soft:#3a261e;--cd-terracotta-border:#7a4938;--cd-shadow:0 4px 14px rgba(0,0,0,0.28)}}
:root[data-theme=dark]{color-scheme:dark;--bg:#15171b;--fg:#e9ebee;--fg-2:#b7bdc6;--muted:#9097a1;--line:#2c3037;--border:#3b414a;--soft:#1e2127;--accent:#7f9cff;--accent-fg:#a3b8ff;--accent-soft:#1f2a4a;--accent-text:#131518;--ok:#5bc77f;--ok-soft:#173022;--ok-border:#2b6442;--cd-canvas:#21211f;--cd-sidebar:#1b1b19;--cd-card:#2b2b28;--cd-elevated:#343430;--cd-border:#363632;--cd-border-strong:#4a4a44;--cd-text:#f0efe9;--cd-text-2:#b8b6ad;--cd-text-muted:#8b8980;--cd-toggle-bg:#2a2a27;--cd-toggle-active:#3d3d39;--cd-terracotta:#e08263;--cd-terracotta-soft:#3a261e;--cd-terracotta-border:#7a4938;--cd-shadow:0 4px 14px rgba(0,0,0,0.28)}
:root[data-theme=light]{color-scheme:light}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.55 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
main{max-width:780px;margin:0 auto;padding:32px 20px 48px}
h1{font-size:26px;line-height:1.2;margin:0 0 8px}
h2{font-size:17px;margin:28px 0 8px}
p{margin:0 0 12px}
code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12.5px;overflow-wrap:anywhere}
.lead{color:var(--fg-2);margin-bottom:0}
.muted{color:var(--muted)}
[role=tablist]{display:flex;flex-wrap:wrap;gap:5px;margin:12px 0 8px}
[role=tab]{font:inherit;font-size:13px;font-weight:500;color:var(--fg-2);background:var(--bg);border:1px solid var(--border);border-radius:7px;padding:5px 10px;cursor:pointer;display:inline-flex;align-items:center;gap:5px}
[role=tab][aria-selected=true]{color:var(--accent-fg);background:var(--accent-soft);border-color:var(--accent);font-weight:600}
[role=tab]:focus-visible,button:focus-visible,a:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.pill-rec{display:inline-flex;align-items:center;padding:1px 5px;border-radius:999px;font-size:10px;font-weight:600;background:var(--ok-soft);color:var(--ok);border:1px solid var(--ok-border);line-height:1.3}
.panel{background:var(--soft);border:1px solid var(--line);border-radius:10px;padding:12px 14px;display:grid;gap:10px;min-width:0}
.panel[hidden]{display:none}
.panel ol{margin:0;padding-left:18px;display:grid;gap:4px;font-size:13.5px;color:var(--fg-2)}
.panel li strong{color:var(--fg)}
.copy-box{display:flex;align-items:center;gap:8px;padding:8px 10px;border-radius:7px;border:1px solid var(--border);background:var(--bg);min-width:0}
pre{margin:0;flex:1;min-width:0;white-space:pre-wrap;overflow-wrap:anywhere;word-break:break-word;font:12.5px/1.5 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;color:var(--fg)}
.note{font-size:13px;color:var(--muted);margin:0}
.copy{font:inherit;font-size:12.5px;font-weight:500;color:var(--fg);background:var(--bg);border:1px solid var(--border);border-radius:6px;padding:5px 11px;cursor:pointer;white-space:nowrap;flex:none}
.copy:hover{border-color:var(--muted)}
.copy-primary{background:var(--fg);border-color:var(--fg);color:var(--bg)}
.cd-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}
.shot-card{border:1px solid var(--cd-border);border-radius:10px;overflow:hidden;background:var(--cd-canvas);display:flex;flex-direction:column;min-width:0;box-shadow:var(--cd-shadow)}
.shot-hd{padding:8px 12px;border-bottom:1px solid var(--line);background:var(--soft);font-size:12px;font-weight:600;display:flex;align-items:center;gap:7px;flex-wrap:wrap}
.step-badge{width:18px;height:18px;border-radius:50%;background:var(--accent-soft);color:var(--accent-fg);font-size:11px;font-weight:700;display:inline-grid;place-items:center;flex:none}
.cd-win{background:var(--cd-canvas);color:var(--cd-text);font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text",system-ui,sans-serif;display:grid;grid-template-columns:minmax(0,152px) minmax(0,1fr);min-height:158px;flex:1}
.cd-side{background:var(--cd-sidebar);border-right:1px solid var(--cd-border);padding:10px 10px 12px;display:grid;gap:9px;align-content:start;min-width:0}
.cd-topbar{display:flex;align-items:center;gap:6px;min-width:0}
.mac-lights{display:flex;align-items:center;gap:5px;flex:none}
.mac-lights i{width:9px;height:9px;border-radius:50%;display:block}
.mac-lights .r{background:#ff5f57}.mac-lights .y{background:#febc2e}.mac-lights .g{background:#28c840}
.cd-toggle{margin-left:auto;display:inline-flex;align-items:center;background:var(--cd-toggle-bg);border:1px solid var(--cd-border-strong);border-radius:8px;padding:2px;gap:2px;flex:none}
.cd-mode-btn{width:28px;height:22px;border-radius:6px;display:grid;place-items:center;color:var(--cd-text-muted);position:relative}
.cd-mode-btn.dim{opacity:0.55}
.cd-mode-btn.active-code{background:var(--cd-toggle-active);color:var(--cd-text);box-shadow:0 1px 2px rgba(0,0,0,0.1),0 0 0 2px var(--cd-terracotta)}
.cd-new-btn{display:flex;align-items:center;gap:7px;height:28px;padding:0 10px;border-radius:7px;background:var(--cd-elevated);color:var(--cd-text);font-size:12px;font-weight:500}
.cd-side-links{display:grid;gap:5px;padding:0 4px;font-size:11.5px;color:var(--cd-text-2)}
.cd-side-links span{display:flex;align-items:center;gap:7px}
.cd-side-links svg{color:var(--cd-text-muted)}
.cd-main-pane{padding:14px 14px;display:flex;flex-direction:column;justify-content:space-between;gap:10px;background:var(--cd-canvas);min-width:0}
.cd-pointer-row{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.cd-pointer-tag{display:inline-flex;align-items:center;gap:5px;padding:4px 9px;border-radius:999px;background:var(--cd-terracotta-soft);border:1px solid var(--cd-terracotta-border);color:var(--cd-terracotta);font-size:11.5px;font-weight:600;line-height:1.2}
.cd-greeting{display:flex;flex-direction:column;align-items:center;text-align:center;gap:6px;padding:8px 4px}
.cd-greeting-title{font-family:Georgia,"Iowan Old Style","Times New Roman",serif;font-size:13.5px;font-weight:400;color:var(--cd-text);letter-spacing:-0.01em}
.cd-greeting-sub{font-size:11px;color:var(--cd-text-muted);line-height:1.4;max-width:210px}
.cd-code-pane{background:var(--cd-canvas);color:var(--cd-text);padding:16px 14px;flex:1;display:flex;flex-direction:column;justify-content:center;gap:10px;min-width:0}
.cd-composer{background:var(--cd-card);border:1px solid var(--cd-border-strong);border-radius:13px;padding:11px 12px 10px;display:grid;gap:10px;box-shadow:var(--cd-shadow)}
.cd-composer code{font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text",system-ui,sans-serif;font-size:12px;line-height:1.45;color:var(--cd-text);display:block;overflow-wrap:anywhere}
.cd-comp-foot{display:flex;align-items:center;justify-content:space-between;gap:8px;padding-top:8px;border-top:1px solid var(--cd-border);flex-wrap:wrap}
.cd-folder-chip{display:inline-flex;align-items:center;gap:5px;padding:3px 8px;border-radius:7px;background:var(--cd-elevated);color:var(--cd-text);border:1px solid var(--cd-terracotta-border);box-shadow:0 0 0 1px var(--cd-terracotta-soft);font-size:11px;font-weight:600}
.cd-send-btn{width:24px;height:24px;border-radius:7px;background:var(--cd-terracotta);color:#ffffff;display:grid;place-items:center;font-weight:700;font-size:12px}
ol.steps{list-style:none;margin:0;padding:0;display:grid;gap:10px}
.step{display:flex;gap:12px;align-items:flex-start;padding:12px 14px;border:1px solid var(--line);border-radius:10px}
.box{flex:none;width:22px;height:22px;margin-top:1px;border:2px solid var(--line);border-radius:50%;display:grid;place-items:center;color:#fff}
.box svg{width:14px;height:14px;display:none}
.step[data-done=true] .box{background:var(--ok);border-color:var(--ok)}
.step[data-done=true] .box svg{display:block}
.step .label{flex:1;min-width:0}
.step b{font-weight:600}
.step .hint{display:block;font-size:14px;color:var(--muted)}
.step a{color:var(--accent-fg)}
.done-line{margin-top:12px}
.done-line[hidden]{display:none}
.step .stalled{display:block;margin-top:6px;font-size:14px;color:var(--muted)}
.step .stalled[hidden],.step[hidden]{display:none}
.also{margin-top:16px;padding-top:16px;border-top:1px solid var(--line)}
.also[hidden],.member-done[hidden]{display:none}
.also .step{border-style:dashed}
.open{display:inline-block;margin-top:10px;font-size:14px;color:var(--fg);background:var(--bg);border:1px solid var(--line);border-radius:8px;padding:5px 14px;text-decoration:none}
.open:hover{border-color:var(--muted)}
.step a.open{color:var(--fg)}
.member-done{margin-top:12px}
.count{margin:12px 0 0;font-size:14px;color:var(--muted)}
.connect-body{display:grid;gap:10px;margin-top:10px;min-width:0}
.connector{margin-top:14px;padding:12px 14px;border-radius:8px;border:1px solid var(--line);background:var(--soft);display:grid;gap:8px;min-width:0}
.connector strong{color:var(--fg);font-size:13.5px}
.connector a{color:var(--accent-fg)}
.chat-prompt-inline{margin-top:8px;display:grid;gap:6px}
footer{margin-top:36px;padding-top:16px;border-top:1px solid var(--line);font-size:14px;color:var(--muted)}
@media (max-width:680px){.cd-grid,.cd-win{grid-template-columns:minmax(0,1fr)}.cd-side{border-right:0;border-bottom:1px solid var(--cd-border)}}
@media (max-width:420px){main{padding:24px 14px 40px}h1{font-size:23px}.copy-box{flex-direction:column;align-items:stretch}.copy{width:100%}}
</style>
</head>
<body>
<svg xmlns="http://www.w3.org/2000/svg" style="display:none" aria-hidden="true">
<defs>
<symbol id="ic-claude-spark" viewBox="0 0 24 24"><path fill="#D97757" d="M12 2.5 13.7 9l5.8-3.3-3.3 5.8L22.5 13l-6.3 1.7 3.3 5.8-5.8-3.3L12 23.5l-1.7-6.3-5.8 3.3 3.3-5.8L1.5 13l6.3-1.7-3.3-5.8 5.8 3.3z"/></symbol>
<symbol id="ic-chat-bubbles" viewBox="0 0 18 18"><path fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" d="M3.2 12.2a4.8 4.8 0 1 1 8.8-2.4c0 .3 0 .6-.1.9M14.8 14.5l-1.4-.5a3.7 3.7 0 1 1 1.6-3.1c0 .9-.3 1.7-.8 2.3l.6 1.3Z"/></symbol>
<symbol id="ic-code-toggle" viewBox="0 0 18 18"><path fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" d="M6.2 6.2 3.2 9l3 2.8M11.8 6.2l3 2.8-3 2.8M10.2 4.6 7.8 13.4"/></symbol>
<symbol id="ic-plus" viewBox="0 0 16 16"><path fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" d="M8 3.2v9.6M3.2 8h9.6"/></symbol>
<symbol id="ic-search" viewBox="0 0 16 16"><circle cx="7" cy="7" r="4.3" fill="none" stroke="currentColor" stroke-width="1.4"/><path fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" d="m10.3 10.3 3 3"/></symbol>
<symbol id="ic-folder" viewBox="0 0 16 16"><path fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" d="M2 4.5A1.5 1.5 0 0 1 3.5 3h2.8l1.4 1.6h4.8A1.5 1.5 0 0 1 14 6.1v5.4A1.5 1.5 0 0 1 12.5 13h-9A1.5 1.5 0 0 1 2 11.5z"/></symbol>
<symbol id="ic-projects" viewBox="0 0 16 16"><path fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" d="M3 6h10l-.8 7H3.8zM4.5 4h7M6 2.2h4"/></symbol>
<symbol id="ic-layers" viewBox="0 0 16 16"><rect x="3" y="4.5" width="7" height="8.5" rx="1.4" fill="none" stroke="currentColor" stroke-width="1.3"/><path fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" d="M6 3h6a1.4 1.4 0 0 1 1.4 1.4v6.8"/></symbol>
</defs>
</svg>
<main>
<h1 id="title">Welcome</h1>
<p class="lead" id="lead">This is your Open Artifacts instance. Your agents publish pages here, and you read them, comment, and answer their questions.</p>

<div id="connect-section">
<h2>Connect your agent</h2>
<p class="note">Connect your AI app in two minutes so it can publish pages here and hear your comments.</p>
<div role="tablist" aria-label="Choose your AI app"><button role="tab" type="button" id="tab-code" aria-controls="panel-code" aria-selected="true" tabindex="0">Claude Desktop (&lt;/&gt; Code) <span class="pill-rec">Rec</span></button><button role="tab" type="button" id="tab-chat" aria-controls="panel-chat" aria-selected="false" tabindex="-1">Claude (Web / Mobile Chat)</button><button role="tab" type="button" id="tab-chatgpt" aria-controls="panel-chatgpt" aria-selected="false" tabindex="-1">ChatGPT</button><button role="tab" type="button" id="tab-dev" aria-controls="panel-dev" aria-selected="false" tabindex="-1">Claude Code / Cursor</button></div>

<div class="panel" role="tabpanel" id="panel-code" aria-labelledby="tab-code">
<div class="cd-grid">
<div class="shot-card">
<div class="shot-hd"><span class="step-badge">1</span><span>Click <code>&lt;/&gt;</code> at top-left of Claude Desktop</span></div>
<div class="cd-win">
<div class="cd-side">
<div class="cd-topbar">
<div class="mac-lights"><i class="r"></i><i class="y"></i><i class="g"></i></div>
<div class="cd-toggle" aria-label="Claude Desktop mode toggle">
<span class="cd-mode-btn dim"><svg width="14" height="14"><use href="#ic-chat-bubbles"/></svg></span>
<span class="cd-mode-btn active-code"><svg width="14" height="14"><use href="#ic-code-toggle"/></svg></span>
</div>
</div>
<div class="cd-new-btn"><svg width="13" height="13"><use href="#ic-plus"/></svg><span>New</span></div>
<div class="cd-side-links">
<span><svg width="12" height="12"><use href="#ic-search"/></svg>Search</span>
<span><svg width="12" height="12"><use href="#ic-projects"/></svg>Projects</span>
<span><svg width="12" height="12"><use href="#ic-layers"/></svg>Artifacts</span>
</div>
</div>
<div class="cd-main-pane">
<div class="cd-pointer-row"><span class="cd-pointer-tag">← Click &lt;/&gt;</span></div>
<div class="cd-greeting">
<svg width="20" height="20"><use href="#ic-claude-spark"/></svg>
<div class="cd-greeting-title">What are we building?</div>
</div>
</div>
</div>
</div>
<div class="shot-card">
<div class="shot-hd"><span class="step-badge">2</span><span>Pick any folder, paste, and send</span></div>
<div class="cd-code-pane">
<div class="cd-composer">
<code>Set up Open Artifacts for me: follow ${o}/llms.txt</code>
<div class="cd-comp-foot"><span class="cd-folder-chip"><svg width="12" height="12"><use href="#ic-folder"/></svg>Documents ▾</span><span class="cd-send-btn">↑</span></div>
</div>
</div>
</div>
</div>
<div class="copy-box"><pre id="setup-line-pre">Set up Open Artifacts for me: follow ${o}/llms.txt</pre><button class="copy copy-primary" id="copy" type="button">Copy</button></div>
<p class="note">Logs in through your browser, connects live comment replies, and publishes your first private starter page.</p>
</div>

<div class="panel" role="tabpanel" id="panel-chat" aria-labelledby="tab-chat" hidden>
<ol><li>In Claude (web, desktop Chat, or mobile), open <strong>Settings → Connectors</strong> and click <strong>Add custom connector</strong>.</li><li>Name it <strong>Open Artifacts</strong>, paste the address below, click <strong>Connect</strong>, and sign in:</li></ol>
<div class="copy-box"><pre>${o}/mcp</pre><button class="copy" type="button" data-copy-prev>Copy URL</button></div>
<ol start="3"><li>Then paste this first message in any chat to create your first page:</li></ol>
<div class="copy-box"><pre>${firstPrompt}</pre><button class="copy" type="button" data-copy-prev>Copy prompt</button></div>
<p class="note">No install required. Regular chats do not auto-reply to @comments (ask Claude to check comments when needed).</p>
</div>

<div class="panel" role="tabpanel" id="panel-chatgpt" aria-labelledby="tab-chatgpt" hidden>
<ol><li>In ChatGPT on the web, open <strong>Settings → Apps &amp; Connectors → Add custom connector</strong>.</li><li>Name it <strong>Open Artifacts</strong>, choose <strong>OAuth</strong>, and paste:</li></ol>
<div class="copy-box"><pre>${o}/mcp</pre><button class="copy" type="button" data-copy-prev>Copy URL</button></div>
<ol start="3"><li>Turn Open Artifacts on in a new chat, then paste this first message to create your first page:</li></ol>
<div class="copy-box"><pre>${firstPrompt}</pre><button class="copy" type="button" data-copy-prev>Copy prompt</button></div>
<p class="note">Some ChatGPT plans allow reading pages only.</p>
</div>

<div class="panel" role="tabpanel" id="panel-dev" aria-labelledby="tab-dev" hidden>
<p class="note">Paste into <strong>Claude Code</strong>, <strong>Cursor</strong>, <strong>Codex</strong>, <strong>OpenCode</strong>, or <strong>pi</strong>:</p>
<div class="copy-box"><pre>Set up Open Artifacts for me: follow ${o}/llms.txt</pre><button class="copy" type="button" data-copy-prev>Copy prompt</button></div>
<p class="note">Connects via browser OAuth, enables live comment notifications, and publishes a private starter page.</p>
</div>
</div>

<div class="connector" id="connector">
<strong>Using Claude on the web / mobile or ChatGPT instead?</strong>
<p class="note">Open <strong>Settings → Connectors</strong>, add <strong>Open Artifacts</strong> with the address below, sign in, then paste the starter message in any chat:</p>
<div class="copy-box"><pre id="connector-url">${o}/mcp</pre><button class="copy" id="connector-copy" type="button" aria-label="Copy connector address">Copy URL</button></div>
<div class="copy-box"><pre id="first-prompt">${firstPrompt}</pre><button class="copy" id="first-prompt-copy" type="button" aria-label="Copy first prompt">Copy prompt</button></div>
<p class="note">Regular chats see new comments and answers only when you ask them to check. <a href="https://open-artifacts.com/docs/claude-and-chatgpt/" target="_blank" rel="noopener">Step-by-step guide</a></p>
</div>

<h2>Get started</h2>
<ol class="steps">
<li class="step" data-step="connect" data-done="false"><span class="box"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 8.5l3 3 6-7"/></svg></span><span class="label"><b>Connect your agent</b></span></li>
<li class="step" data-step="name" data-done="false"><span class="box"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 8.5l3 3 6-7"/></svg></span><span class="label"><b>Name your agent</b><span class="hint">Your agent will suggest a name. It's what you'll type after @ in comments.</span></span></li>
<li class="step" data-step="publish" data-done="false"><span class="box"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 8.5l3 3 6-7"/></svg></span><span class="label"><b>Publish your first artifact</b><span class="hint">Claude Desktop's &lt;/&gt; mode publishes a starter page during setup, or ask Claude web / ChatGPT to publish one.</span></span></li>
<li class="step" data-step="comment" data-done="false" hidden><span class="box"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 8.5l3 3 6-7"/></svg></span><span class="label"><b>Comment on a page</b><span class="hint">Select some text on any page and leave a comment, or reply in a thread. It's how you, your team and your agents work on the same page.</span></span></li>
<li class="step" data-step="mention" data-done="false"><span class="box"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 8.5l3 3 6-7"/></svg></span><span class="label"><b>Mention your agent</b><span class="hint">Open your first page, type @ in a comment and pick your agent. It replies in the thread.</span><span class="stalled" id="stalled" role="status" hidden>No reply yet. Your agent may not be listening. Ask it: &quot;Check the bus.&quot;</span></span></li>
<li class="step" data-step="ask" data-done="false"><span class="box"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 8.5l3 3 6-7"/></svg></span><span class="label"><b>Answer your agent's ask</b><span class="hint">Your first page has a question from your agent. Pick an option.</span></span></li>
</ol>
<p class="done-line" id="all-done" hidden>You're set. Your agent hears your comments and answers them.</p>
<template id="member-tpl"><div class="member-done" id="member-done" role="status" hidden><p><b>You're set.</b></p><p id="member-done-text"></p><a class="open" href="${o}/" target="_blank" rel="noopener">Open the Library</a></div><div class="also" id="also"><ol class="steps"><li class="step" data-step="teammate" data-done="false"><span class="box"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 8.5l3 3 6-7"/></svg></span><span class="label"><b>Also try: comment on a teammate's page</b><span class="hint" id="also-hint"></span><a class="open" href="${o}/" target="_blank" rel="noopener">Open the Library</a></span></li></ol></div>
</template>

<footer>You can delete this page any time. Nothing else depends on it.</footer>
</main>
<script type="application/json" id="oa-welcome-data">{"host":"${o}","firstPrompt":"${firstPrompt}","publishHint":"Claude Desktop's </> mode publishes a starter page during setup, or ask Claude web / ChatGPT to publish one.","publishChatHint":"Web and mobile chats do not publish automatically when you connect. Paste this into any chat to publish your first page:","commentHint":"Select some text on any page and leave a comment, or reply in a thread. It's how you, your team and your agents work on the same page.","nameHint":"Your agent will suggest a name. It's what you'll type after @ in comments.","mentionHint":"Open your first page, type @ in a comment and pick {name}. It replies in the thread.","askHint":"Your first page has a question from {name}. Pick an option.","fallback":"your agent","member":{"welcome":"Welcome, {first}","lead":"{inviter} added you to {org}. {steps} steps and your agent is working here with you.","leadNoInviter":"{steps} steps and your agent is working here with you.","connectHint":"In Claude Desktop, click </> (Code) at top-left, pick any folder, and paste:","publishHint":"Claude Desktop's </> mode publishes a starter page during setup, or ask Claude web / ChatGPT to publish one.","mentionHint":"Open your first page, type @ in a comment and pick your agent. It replies in the thread.","askHint":"Your first page has a question from your agent. Pick an option.","alsoHint":"See what {org} is working on and leave a comment.","count":"{n} of {t} done","done":"Your agent hears your comments and answers them. Next: see what {org} is working on."}}</script>
<script>
(function(){
  var D = JSON.parse(document.getElementById("oa-welcome-data").textContent);
  var oa = window.openArtifacts;
  var tabs = [].slice.call(document.querySelectorAll("[role=tab]"));
  var panels = [].slice.call(document.querySelectorAll("[role=tabpanel]"));
  function pick(i, focus){
    tabs.forEach(function(t, j){
      t.setAttribute("aria-selected", String(i === j));
      t.tabIndex = i === j ? 0 : -1;
      panels[j].hidden = i !== j;
    });
    if (focus) tabs[i].focus();
  }
  tabs.forEach(function(t, i){
    t.addEventListener("click", function(){ pick(i, false); });
    t.addEventListener("keydown", function(e){
      var next;
      if (e.key === "ArrowRight") next = (i + 1) % tabs.length;
      else if (e.key === "ArrowLeft") next = (i - 1 + tabs.length) % tabs.length;
      else if (e.key === "Home") next = 0;
      else if (e.key === "End") next = tabs.length - 1;
      else return;
      e.preventDefault();
      pick(next, true);
    });
  });
  function legacy(el){
    var r = document.createRange();
    r.selectNodeContents(el);
    var s = getSelection();
    s.removeAllRanges();
    s.addRange(r);
    try { return document.execCommand("copy"); } catch (e) { return false; }
  }
  function bindCopy(btn, el){
    if (!btn || !el) return;
    var label = btn.textContent;
    var timer;
    btn.addEventListener("click", function(){
      var done = function(){
        btn.textContent = "Copied";
        clearTimeout(timer);
        timer = setTimeout(function(){ btn.textContent = label; }, 2000);
      };
      var fallback = function(){ if (legacy(el)) done(); };
      if (navigator.clipboard && navigator.clipboard.writeText)
        navigator.clipboard.writeText(el.textContent).then(done, fallback);
      else fallback();
    });
  }
  var copy = document.getElementById("copy");
  bindCopy(copy, document.getElementById("setup-line-pre"));
  bindCopy(document.getElementById("connector-copy"), document.getElementById("connector-url"));
  bindCopy(document.getElementById("first-prompt-copy"), document.getElementById("first-prompt"));
  [].slice.call(document.querySelectorAll("[data-copy-prev]")).forEach(function(b){
    bindCopy(b, b.previousElementSibling);
  });
  pick(0, false);

  var items = {};
  ["connect","name","publish","comment","mention","ask"].forEach(function(k){
    items[k] = document.querySelector('[data-step="' + k + '"]');
  });
  var all = document.getElementById("all-done");
  var stalled = document.getElementById("stalled");
  stalled.parentNode.removeChild(stalled);
  function tick(step, on){ step.setAttribute("data-done", String(on)); }
  function line(step, done, title, doneText, hint){
    tick(step, done);
    var l = step.querySelector(".label");
    l.textContent = "";
    var b = document.createElement("b");
    b.textContent = done ? doneText : title;
    l.appendChild(b);
    if (!done && hint) {
      var h = document.createElement("span");
      h.className = "hint";
      h.textContent = hint;
      l.appendChild(h);
    }
    return l;
  }
  var M = D.member;
  var memberDone = null, connectBody = null, countLine = null, chatPublishBox = null;
  function makeChatPublishBox(){
    var wrap = document.createElement("span");
    wrap.className = "chat-prompt-inline";
    var box = document.createElement("span");
    box.className = "copy-box";
    var pre = document.createElement("pre");
    pre.textContent = D.firstPrompt;
    var btn = document.createElement("button");
    btn.className = "copy";
    btn.type = "button";
    btn.textContent = "Copy prompt";
    box.appendChild(pre);
    box.appendChild(btn);
    bindCopy(btn, pre);
    wrap.appendChild(box);
    return wrap;
  }
  function greet(w, bus, cm){
    if (!memberDone) {
      var tpl = document.getElementById("member-tpl");
      all.parentNode.insertBefore(tpl.content.cloneNode(true), all.nextSibling);
      memberDone = document.getElementById("member-done");
    }
    if (!connectBody) {
      connectBody = document.createElement("span");
      connectBody.className = "connect-body";
      var panelCode = document.getElementById("panel-code");
      panelCode.hidden = false;
      connectBody.appendChild(panelCode);
      var conn = document.getElementById("connector");
      conn.hidden = false;
      connectBody.appendChild(conn);
      document.getElementById("connect-section").hidden = true;
      countLine = document.createElement("p");
      countLine.className = "count";
      countLine.id = "count";
      var lead = document.getElementById("lead");
      lead.parentNode.insertBefore(countLine, lead.nextSibling);
    }
    var org = w.org || "";
    document.getElementById("title").textContent = w.firstName ? M.welcome.replace("{first}", function(){ return w.firstName; }) : "Welcome";
    var steps = ["Three", "Four", "Five", "Six"][(bus ? 2 : 0) + (cm ? 1 : 0)];
    var leadText = w.inviter ? M.lead.replace("{inviter}", function(){ return w.inviter; }).replace("{org}", function(){ return org; }) : M.leadNoInviter;
    document.getElementById("lead").textContent = leadText.replace("{steps}", steps);
    document.getElementById("also-hint").textContent = M.alsoHint.replace("{org}", function(){ return org; });
    document.getElementById("member-done-text").textContent = M.done.replace("{org}", function(){ return org; });
    tick(document.querySelector('[data-step="teammate"]'), !!w.teammateCommented);
  }
  function render(p){
    var w = p.who && p.who.member ? p.who : null;
    var bus = p.busConnected !== false;
    var cm = p.firstComment !== undefined;
    if (w) greet(w, bus, cm);
    var nm = p.agentName || D.fallback;
    items.name.hidden = !bus;
    items.mention.hidden = !bus;
    items.comment.hidden = !cm;
    var cl = line(items.connect, p.agentConnected, "Connect your agent", bus ? "Agent connected" : "Connected via Claude (web / mobile) or ChatGPT", w ? M.connectHint : "");
    if (w && !p.agentConnected) cl.appendChild(connectBody);
    line(items.name, !!p.agentNamed, "Name your agent", "Named: " + nm, D.nameHint);
    var needChatPrompt = p.agentConnected && !bus && !p.firstArtifact;
    var l = line(items.publish, !!p.firstArtifact, "Publish your first artifact", "", needChatPrompt ? D.publishChatHint : (w ? M.publishHint : D.publishHint));
    if (needChatPrompt) {
      if (!chatPublishBox) chatPublishBox = makeChatPublishBox();
      l.appendChild(chatPublishBox);
    }
    if (p.firstArtifact) {
      var b = l.querySelector("b");
      b.textContent = "Published: ";
      var a = document.createElement("a");
      a.href = D.host + "/a/" + encodeURIComponent(p.firstArtifact.id);
      a.target = "_blank";
      a.rel = "noopener";
      a.textContent = p.firstArtifact.title;
      b.appendChild(a);
    }
    line(items.comment, !!p.firstComment, "Comment on a page", p.firstComment ? "You commented on " + p.firstComment.title + "." : "", D.commentHint);
    var ml = line(items.mention, !!p.mentionReplied, "Mention your agent", (p.agentName ? nm : "Your agent") + " replied", w ? M.mentionHint : D.mentionHint.replace("{name}", function(){ return nm; }));
    line(items.ask, !!p.askAnswered, "Answer your agent's ask", "Answered", w ? M.askHint : D.askHint.replace("{name}", function(){ return nm; }));
    stalled.hidden = !(p.mentionStalled && !p.mentionReplied);
    if (!stalled.hidden) ml.appendChild(stalled);
    var done = !!(p.agentConnected && p.firstArtifact && p.askAnswered && (!cm || p.firstComment) && (!bus || (p.agentNamed && p.mentionReplied)));
    all.hidden = !done || !!w;
    if (w) {
      memberDone.hidden = !done;
      var n = typeof w.doneAll === "number" ? w.doneAll : typeof w.done === "number" && !cm ? w.done : (bus ? [p.agentConnected, p.agentNamed, p.firstArtifact, cm && p.firstComment, p.mentionReplied, p.askAnswered] : [p.agentConnected, p.firstArtifact, cm && p.firstComment, p.askAnswered]).filter(Boolean).length;
      countLine.textContent = M.count.replace("{n}", function(){ return String(n); }).replace("{t}", String((bus ? 5 : 3) + (cm ? 1 : 0)));
    }
    return done && (!w || !!w.teammateCommented);
  }
  var finished = false, busy = false, refused = false, started = Date.now();
  function poll(){
    if (finished || refused || busy || document.visibilityState === "hidden" || !oa || !oa.onboarding) return;
    busy = true;
    oa.onboarding.get().then(function(p){ finished = render(p); }, function(e){
      if (e && e.code === "forbidden") refused = true;
    }).then(function(){ busy = false; });
  }
  if (oa && oa.ready) oa.ready.then(function(){
    var set = function(t){ document.documentElement.setAttribute("data-theme", t); };
    set(oa.theme);
    oa.onTheme(set);
  }, function(){});
  if (oa && oa.ready) oa.ready.then(poll, function(){});
  function again(){
    if (finished || refused) return;
    poll();
    setTimeout(again, Date.now() - started < 60000 ? 5000 : 15000);
  }
  setTimeout(again, 5000);
  document.addEventListener("visibilitychange", poll);
  window.addEventListener("focus", poll);
})();
</script>
</body>
</html>
`;
}
