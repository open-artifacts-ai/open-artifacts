export type RoleId =
  | "all"
  | "founder"
  | "marketing"
  | "product"
  | "research"
  | "eng";

export interface RoleDef {
  id: RoleId;
  label: string;
}

export const ROLES: RoleDef[] = [
  { id: "all", label: "All" },
  { id: "founder", label: "Founder / Ops" },
  { id: "marketing", label: "Marketing" },
  { id: "product", label: "Product" },
  { id: "research", label: "Research" },
  { id: "eng", label: "Engineering" },
];

export type ThumbType = "checklist" | "doc" | "slides" | "calc";
export type PillClass = "acc" | "ok" | "pur" | "teal";

export interface ExampleDef {
  id: string;
  title: string;
  format: string;
  pillClass: PillClass;
  desc: string;
  thumb: ThumbType;
}

export interface PromptDef {
  calculator?: boolean;
  title: string;
  text: string;
}

export const EXAMPLES_BY_ROLE: Record<RoleId, ExampleDef[]> = {
  all: [
    {
      id: "checklist",
      title: "Q3 Launch Checklist & Team Poll",
      format: "Interactive HTML",
      pillClass: "acc",
      desc: "Live checkboxes, owner filters, and a 1-click team decision poll anyone can use with a link.",
      thumb: "checklist",
    },
    {
      id: "proposal",
      title: "Client Proposal Brief",
      format: "Collaborative Doc",
      pillClass: "ok",
      desc: "Real-time editing, Suggesting mode, highlight-to-comment, and @-mentioning an AI agent inline.",
      thumb: "doc",
    },
    {
      id: "qbr",
      title: "Quarterly Business Review",
      format: "Slides (5)",
      pillClass: "pur",
      desc: "Crisp visual slides with speaker notes, Presenter Mode, and slide-level team comments.",
      thumb: "slides",
    },
    {
      id: "roi",
      title: "Interactive ROI & Budget Calculator",
      format: "HTML App + PDF",
      pillClass: "teal",
      desc: "Live sliders and instant chart updates clients can tweak directly, plus 1-click PDF export.",
      thumb: "calc",
    },
  ],
  founder: [
    {
      id: "checklist",
      title: "Board Prep & Hiring Tracker",
      format: "Interactive HTML",
      pillClass: "acc",
      desc: "Track open roles, board deck owners, and exec sign-offs with a single shareable link.",
      thumb: "checklist",
    },
    {
      id: "proposal",
      title: "Monthly Investor Update Memo",
      format: "Collaborative Doc",
      pillClass: "ok",
      desc: "Draft updates collaboratively with co-founders, track revisions, and lock the final version.",
      thumb: "doc",
    },
    {
      id: "qbr",
      title: "Q4 Board Deck (6 slides)",
      format: "Slides (6)",
      pillClass: "pur",
      desc: "Clean headline KPIs, pipeline milestones, and private presenter notes for board calls.",
      thumb: "slides",
    },
    {
      id: "roi",
      title: "Runway & Hiring Scenario Model",
      format: "HTML App + PDF",
      pillClass: "teal",
      desc: "Adjust burn, headcount, and ARR growth sliders to inspect runway and export a board PDF.",
      thumb: "calc",
    },
  ],
  marketing: [
    {
      id: "checklist",
      title: "Campaign Launch Tracker & Poll",
      format: "Interactive HTML",
      pillClass: "acc",
      desc: "Coordinate creative approvals, launch dates, and let stakeholders vote on hero headlines.",
      thumb: "checklist",
    },
    {
      id: "proposal",
      title: "Product Launch Messaging Brief",
      format: "Collaborative Doc",
      pillClass: "ok",
      desc: "Align PMM, design, and leadership with inline highlight comments and version history.",
      thumb: "doc",
    },
    {
      id: "qbr",
      title: "Campaign Results Readout",
      format: "Slides (5)",
      pillClass: "pur",
      desc: "Present funnel lift, channel ROI, and creative learnings in clean presenter-ready slides.",
      thumb: "slides",
    },
    {
      id: "roi",
      title: "Paid Channel Budget Allocator",
      format: "HTML App + PDF",
      pillClass: "teal",
      desc: "Model CAC and pipeline return across channels with interactive budget sliders.",
      thumb: "calc",
    },
  ],
  product: [
    {
      id: "checklist",
      title: "Release Readiness & Go/No-Go Poll",
      format: "Interactive HTML",
      pillClass: "acc",
      desc: "Live QA checklist with a built-in Go/No-Go approval card across Product, Design, and Eng.",
      thumb: "checklist",
    },
    {
      id: "proposal",
      title: "Feature Spec & Open Decisions",
      format: "Collaborative Doc",
      pillClass: "ok",
      desc: "Write specs once, collect highlighted feedback, and @-mention agents to revise sections.",
      thumb: "doc",
    },
    {
      id: "qbr",
      title: "Q1 Roadmap Review Deck",
      format: "Slides (6)",
      pillClass: "pur",
      desc: "Walk leadership through customer bets, tradeoffs, and quarter milestones cleanly.",
      thumb: "slides",
    },
    {
      id: "roi",
      title: "Pricing Tier Impact Estimator",
      format: "HTML App + PDF",
      pillClass: "teal",
      desc: "Test seat pricing and conversion assumptions live during pricing reviews.",
      thumb: "calc",
    },
  ],
  research: [
    {
      id: "checklist",
      title: "Customer Interview Synthesis Board",
      format: "Interactive HTML",
      pillClass: "acc",
      desc: "Filter themes by segment, check off follow-ups, and vote on top user pain points.",
      thumb: "checklist",
    },
    {
      id: "proposal",
      title: "Competitor Landscape Report",
      format: "Collaborative Doc",
      pillClass: "ok",
      desc: "Share structured findings with inline citations, highlight comments, and clean snapshots.",
      thumb: "doc",
    },
    {
      id: "qbr",
      title: "User Research Readout (5 slides)",
      format: "Slides (5)",
      pillClass: "pur",
      desc: "Distill 18 interviews into memorable quotes, evidence charts, and clear next bets.",
      thumb: "slides",
    },
    {
      id: "roi",
      title: "TAM & Segment Sizing Explorer",
      format: "HTML App + PDF",
      pillClass: "teal",
      desc: "Interactive assumptions table that updates segment totals instantly for stakeholders.",
      thumb: "calc",
    },
  ],
  eng: [
    {
      id: "checklist",
      title: "Migration Rollout Runbook",
      format: "Interactive HTML",
      pillClass: "acc",
      desc: "Interactive cutover checklist with live status toggles and sign-off verification.",
      thumb: "checklist",
    },
    {
      id: "proposal",
      title: "Architecture RFC & Review Doc",
      format: "Collaborative Doc",
      pillClass: "ok",
      desc: "Collect inline technical comments and keep versioned snapshots as the design evolves.",
      thumb: "doc",
    },
    {
      id: "qbr",
      title: "Postmortem & Reliability Review",
      format: "Slides (5)",
      pillClass: "pur",
      desc: "Timeline, root cause, and action items formatted cleanly for engineering leadership.",
      thumb: "slides",
    },
    {
      id: "roi",
      title: "Cloud Capacity & Cost Estimator",
      format: "HTML App + PDF",
      pillClass: "teal",
      desc: "Adjust traffic and retention sliders to forecast monthly Workers, D1, and R2 spend.",
      thumb: "calc",
    },
  ],
};

export const PROMPTS_BY_ROLE: Record<RoleId, PromptDef[]> = {
  all: [
    {
      title: "Meeting Notes → Live Action Tracker",
      text: "Turn these meeting notes into an interactive action tracker in Open Artifacts where my team can filter by owner and check off items.",
    },
    {
      title: "Update Memo → Executive Slide Deck",
      text: "Turn this weekly update into a clean 6-slide presentation in Open Artifacts with concise headlines and speaker notes.",
    },
    {
      title: "Vendor Comparison + Team Vote",
      text: "Compare these 3 options side by side in Open Artifacts with a pros/cons table and a quick decision card so my team can vote.",
    },
    {
      calculator: true,
      title: "Client-Ready Interactive Calculator",
      text: "Build a clean interactive pricing & ROI calculator in Open Artifacts that I can share with a client via a single link.",
    },
  ],
  founder: [
    {
      title: "Monthly Metrics → Board Update Deck",
      text: "Turn these monthly KPIs into a crisp 6-slide investor update in Open Artifacts with a revenue trend chart and speaker notes.",
    },
    {
      calculator: true,
      title: "Hiring Plan → Interactive Runway Model",
      text: "Build an interactive hiring and cash runway calculator in Open Artifacts with sliders for monthly burn and new ARR.",
    },
    {
      title: "Leadership Offsite → Action Tracker",
      text: "Turn these offsite notes into a filterable OKR and action tracker in Open Artifacts grouped by owner.",
    },
    {
      title: "Partnership Proposal Doc",
      text: "Draft a clean 1-page partnership proposal doc in Open Artifacts that our team can highlight and comment on before sending.",
    },
  ],
  marketing: [
    {
      title: "Launch Plan → Campaign Tracker",
      text: "Turn this campaign plan into an interactive launch checklist in Open Artifacts with status filters and owner tags.",
    },
    {
      title: "Headline Options → Team Poll",
      text: "Create a visual side-by-side comparison of these 4 landing page headlines in Open Artifacts with a quick team vote.",
    },
    {
      title: "Channel Metrics → QBR Slides",
      text: "Turn this quarterly marketing spreadsheet into a 5-slide campaign readout in Open Artifacts with headline callouts.",
    },
    {
      calculator: true,
      title: "Interactive Campaign ROI Calculator",
      text: "Build an interactive paid-channel ROI calculator in Open Artifacts where stakeholders can adjust spend and conversion rate.",
    },
  ],
  product: [
    {
      title: "Rough Notes → Structured Feature Spec",
      text: "Turn these rough product notes into a clean collaborative spec doc in Open Artifacts with open questions highlighted.",
    },
    {
      title: "Customer Feedback → Priority Matrix",
      text: "Organize these customer quotes into an interactive priority board in Open Artifacts that PMs can filter by impact.",
    },
    {
      title: "Roadmap Update → 6-Slide Review",
      text: "Turn our Q1 priorities into a 6-slide roadmap review deck in Open Artifacts with clear tradeoffs and speaker notes.",
    },
    {
      calculator: true,
      title: "Pricing Model → Interactive Estimator",
      text: "Build an interactive pricing tier estimator in Open Artifacts so leadership can test seat and usage assumptions live.",
    },
  ],
  research: [
    {
      title: "Interview Transcripts → Theme Explorer",
      text: "Synthesize these user interview notes into an interactive findings page in Open Artifacts filterable by persona and theme.",
    },
    {
      title: "3 Competitors → Side-by-Side Matrix",
      text: "Build a clean competitor comparison page in Open Artifacts with feature coverage, pricing notes, and key takeaways.",
    },
    {
      title: "Survey Data → Visual Readout Deck",
      text: "Turn these survey results into a 5-slide research readout in Open Artifacts with clear headline charts and quotes.",
    },
    {
      calculator: true,
      title: "Market Sizing → Interactive Assumptions",
      text: "Create an interactive market sizing calculator in Open Artifacts where readers can adjust adoption rate and ACV.",
    },
  ],
  eng: [
    {
      title: "Design Notes → Reviewable RFC Doc",
      text: "Turn these architecture notes into a clean collaborative RFC doc in Open Artifacts with alternatives and open risks.",
    },
    {
      title: "Cutover Plan → Interactive Runbook",
      text: "Turn this migration plan into a live interactive checklist in Open Artifacts with phase filters and rollback steps.",
    },
    {
      title: "Incident Timeline → Postmortem Slides",
      text: "Format this incident timeline into a 5-slide reliability review in Open Artifacts with root cause and follow-up owners.",
    },
    {
      calculator: true,
      title: "Infra Usage → Cost Forecast Calculator",
      text: "Build an interactive cloud cost estimator in Open Artifacts with sliders for requests, storage GB, and growth rate.",
    },
  ],
};

export const MIGRATION_PROMPT =
  "Take the artifact we built in this chat and publish it to my Open Artifacts library, preserving all styles, charts, and interactivity.";

export const QUEST_STORAGE_KEY = "oa-inspiration-quest";

export interface QuestState {
  connect: boolean;
  create: boolean;
  share: boolean;
  dismissed: boolean;
}

export const INITIAL_QUEST_STATE: QuestState = {
  connect: false,
  create: false,
  share: false,
  dismissed: false,
};

function escHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * Builds a rich, standalone light+dark interactive HTML template when a user
 * clicks "Copy to my Library" on an Inspiration Shelf example (#4424).
 */
export function buildExampleHtml(ex: ExampleDef): string {
  const title = escHtml(ex.title);
  const desc = escHtml(ex.desc);
  const format = escHtml(ex.format);
  let body = "";
  let script = "";

  if (ex.thumb === "checklist") {
    body = `<div class="card">
      <div class="row-head"><strong>Launch readiness</strong><span id="prog" class="pill">1 / 4 complete</span></div>
      <label class="chk"><input type="checkbox" checked><span>Finalize scope &amp; owners</span></label>
      <label class="chk"><input type="checkbox"><span>Run QA &amp; accessibility pass</span></label>
      <label class="chk"><input type="checkbox"><span>Publish customer changelog</span></label>
      <label class="chk"><input type="checkbox"><span>Share final link with stakeholders</span></label>
    </div>`;
    script = `const boxes=[...document.querySelectorAll('input[type="checkbox"]')];
      const prog=document.getElementById('prog');
      const sync=()=>{prog.textContent=boxes.filter(b=>b.checked).length+' / '+boxes.length+' complete';};
      boxes.forEach(b=>b.addEventListener('change',sync));`;
  } else if (ex.thumb === "calc") {
    body = `<div class="card">
      <label class="fld"><span>Team seats: <strong id="sv">25</strong></span><input id="seats" type="range" min="5" max="200" step="5" value="25"></label>
      <label class="fld"><span>Hours saved / seat / mo: <strong id="hv">6</strong>h</span><input id="hrs" type="range" min="1" max="20" value="6"></label>
      <div class="kpi"><span class="muted">Estimated monthly value</span><strong id="out">$11,250</strong></div>
    </div>`;
    script = `const s=document.getElementById('seats'),h=document.getElementById('hrs');
      const sv=document.getElementById('sv'),hv=document.getElementById('hv'),out=document.getElementById('out');
      const calc=()=>{sv.textContent=s.value;hv.textContent=h.value;out.textContent='$'+(Number(s.value)*Number(h.value)*75).toLocaleString();};
      s.addEventListener('input',calc);h.addEventListener('input',calc);`;
  } else if (ex.thumb === "slides") {
    body = `<div class="card">
      <div id="slide" class="slide"><h2>1. Executive Summary</h2><p>${desc}</p></div>
      <div class="nav"><button type="button" id="prev">← Previous</button><span id="idx" class="muted">Slide 1 of 3</span><button type="button" id="next">Next →</button></div>
    </div>`;
    script = `const slides=[
      {h:'1. Executive Summary',p:${JSON.stringify(ex.desc)}},
      {h:'2. Key Metrics & Highlights',p:'Track live milestones, adoption trends, and owner updates in one shareable deck.'},
      {h:'3. Next Steps & Decisions',p:'Highlight any line to comment or mention your AI assistant to revise slides in seconds.'}
    ];let i=0;const el=document.getElementById('slide'),idx=document.getElementById('idx');
    const draw=()=>{el.innerHTML='<h2>'+slides[i].h+'</h2><p>'+slides[i].p+'</p>';idx.textContent='Slide '+(i+1)+' of '+slides.length;};
    document.getElementById('prev').onclick=()=>{i=(i+slides.length-1)%slides.length;draw();};
    document.getElementById('next').onclick=()=>{i=(i+1)%slides.length;draw();};`;
  } else {
    body = `<div class="card">
      <h2>Overview</h2><p>${desc}</p>
      <h2>Goals &amp; Decisions</h2>
      <ul><li>Align stakeholders around one living, versioned link.</li><li>Highlight any sentence to leave threaded feedback.</li><li>Ask your AI assistant to update sections while keeping v1 → v2 history.</li></ul>
    </div>`;
  }

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title>
<style>
  :root{color-scheme:light dark;--bg:#f8f9fb;--fg:#111318;--muted:#5b6472;--card:#fff;--border:#e2e6ee;--accent:#2563eb;}
  @media(prefers-color-scheme:dark){:root:not([data-theme="light"]){--bg:#0f1117;--fg:#f1f3f7;--muted:#9aa3b2;--card:#171a22;--border:#262b36;--accent:#60a5fa;}}
  :root[data-theme="dark"]{--bg:#0f1117;--fg:#f1f3f7;--muted:#9aa3b2;--card:#171a22;--border:#262b36;--accent:#60a5fa;}
  body{margin:0;padding:32px 20px;font:15px/1.6 system-ui,-apple-system,sans-serif;background:var(--bg);color:var(--fg);}
  main{max-width:720px;margin:0 auto;}
  .badge{display:inline-block;font-size:12px;font-weight:600;padding:2px 10px;border-radius:999px;border:1px solid var(--border);color:var(--muted);margin-bottom:8px;}
  h1{margin:0 0 6px;font-size:26px;line-height:1.25;} .lead{margin:0 0 20px;color:var(--muted);}
  .card{background:var(--card);border:1px solid var(--border);border-radius:12px;padding:20px;display:flex;flex-direction:column;gap:12px;}
  .row-head,.nav{display:flex;align-items:center;justify-content:space-between;gap:10px;}
  .pill{font-size:12px;font-weight:600;color:var(--accent);}
  .chk{display:flex;align-items:center;gap:10px;padding:8px 10px;border:1px solid var(--border);border-radius:8px;cursor:pointer;}
  .fld{display:flex;flex-direction:column;gap:6px;} .kpi{display:flex;justify-content:space-between;align-items:baseline;padding-top:10px;border-top:1px solid var(--border);}
  .kpi strong{font-size:24px;color:var(--accent);} .muted{color:var(--muted);font-size:13px;}
  .slide{min-height:140px;} button{padding:6px 12px;border-radius:8px;border:1px solid var(--border);background:var(--card);color:var(--fg);cursor:pointer;}
</style>
</head>
<body>
<main>
  <span class="badge">${format} · Open Artifacts Template</span>
  <h1>${title}</h1>
  <p class="lead">${desc}</p>
  ${body}
</main>
${script ? `<script>${script}</script>` : ""}
</body>
</html>`;
}
