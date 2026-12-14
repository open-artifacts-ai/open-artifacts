const $ = (s, r) => (r || document).querySelector(s),
  $$ = (s, r) => [].slice.call((r || document).querySelectorAll(s));
const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;

/* Theme */
$$("[data-theme-toggle]").forEach((b) => {
  b.addEventListener("click", () => {
    const t =
      document.documentElement.dataset.theme === "dark" ? "light" : "dark";
    document.documentElement.dataset.theme = t;
    try {
      localStorage.setItem("oa-theme", t);
    } catch (_e) {}
  });
});

/* Sticky bar once the hero has gone by */
const bar = $("#bar"),
  hero = $("#top");
new IntersectionObserver(
  (e) => {
    bar.classList.toggle("on", !e[0].isIntersecting);
  },
  { rootMargin: "-120px 0px 0px 0px" },
).observe(hero);

/* Run things only while they are on screen */
function watch(el) {
  const s = { v: false };
  new IntersectionObserver(
    (e) => {
      s.v = e[0].isIntersecting;
    },
    { threshold: 0.15 },
  ).observe(el);
  return s;
}

/* ---------- Hero scene ---------- */
let stage = $("#stage"),
  scene = $("#scene"),
  S = 1;
function fitHero() {
  const cs = getComputedStyle(scene),
    W = parseFloat(cs.getPropertyValue("--w")),
    H = parseFloat(cs.getPropertyValue("--h"));
  const left = parseFloat(cs.left) || 0,
    avail = stage.clientWidth - left - (innerWidth > 1080 ? 36 : left);
  S = Math.min(1.14, avail / W);
  if (innerWidth > 1080 && stage.clientHeight > 0)
    S = Math.min(S, (stage.clientHeight + 96) / H);
  scene.style.transform = `scale(${S})`;
  stage.style.setProperty(
    "--sh",
    `${Math.round(H * S - (innerWidth > 720 ? 70 : 0))}px`,
  );
  hero.style.setProperty("--sh", stage.style.getPropertyValue("--sh"));
}
fitHero();
addEventListener("resize", fitHero);
if (document.fonts?.ready) document.fonts.ready.then(fitHero);

let paused = false,
  gen = 0,
  heroSeen = watch(stage);
function advanceScene(ms) {
  const g = gen;
  return new Promise((res) => {
    let left = ms,
      last = performance.now();
    (function tick() {
      if (g !== gen) return;
      const now = performance.now();
      if (!paused && heroSeen.v && !document.hidden) left -= now - last;
      last = now;
      if (left <= 0) res();
      else requestAnimationFrame(tick);
    })();
  });
}
const typed = $("#typed"),
  caret = $("#caret"),
  anchor = $("#anchor"),
  thread = $("#thread"),
  reply = $("#reply"),
  replyText = $("#replyText"),
  chart = $("#chart"),
  ver = $("#ver"),
  ask = $("#ask"),
  cur = $("#cur"),
  optSend = $("#optSend");
const DOTS = '<span class="dots"><i></i><i></i><i></i></span>';
function at(el, fx, fy) {
  const a = el.getBoundingClientRect(),
    b = scene.getBoundingClientRect();
  return [
    (a.left - b.left + a.width * fx) / S,
    (a.top - b.top + a.height * fy) / S,
  ];
}
function go(el, fx, fy) {
  const p = at(el, fx, fy);
  cur.style.setProperty("--x", `${p[0]}px`);
  cur.style.setProperty("--y", `${p[1]}px`);
}
const draft = $("#draft"),
  options = $("#agentOptions"),
  posted = draft.innerHTML;
function reset() {
  options.hidden = true;
  thread.classList.remove("picking");
  draft.classList.add("composing");
  draft.textContent = "@";
  typed.textContent = "";
  caret.classList.remove("on");
  anchor.classList.remove("on");
  thread.classList.remove("on");
  reply.classList.remove("on");
  replyText.innerHTML = DOTS;
  chart.classList.remove("split");
  ver.textContent = "v7";
  ver.classList.remove("new");
  ask.classList.remove("on", "done");
  scene.classList.remove("asking");
  cur.classList.remove("on");
  cur.style.removeProperty("--x");
  cur.style.removeProperty("--y");
  optSend.classList.remove("press");
}
function finalState() {
  typed.textContent = " Gross margin is up two points.";
  anchor.classList.add("on");
  thread.classList.add("on");
  reply.classList.add("on");
  replyText.textContent = "Done. It is split by region in v8.";
  chart.classList.add("split");
  ver.textContent = "v8";
  ver.classList.add("new");
  ask.classList.add("on");
  if (innerWidth <= 720) scene.classList.add("asking");
}
async function run() {
  const g = ++gen;
  while (g === gen) {
    reset();
    scene.classList.remove("resetting");
    await advanceScene(250);
    caret.classList.add("on");
    const t = " Gross margin is up two points.";
    for (let i = 0; i < t.length; i++) {
      typed.textContent += t[i];
      await advanceScene(19);
    }
    await advanceScene(210);
    caret.classList.remove("on");
    cur.classList.add("on");
    await advanceScene(60);
    go(anchor, 0.96, 0.7);
    await advanceScene(590);
    anchor.classList.add("on");
    await advanceScene(260);
    thread.classList.add("on");
    await advanceScene(330);
    thread.classList.add("picking");
    options.hidden = false;
    await advanceScene(250);
    go($("#mention0"), 0.8, 0.56);
    await advanceScene(1080);
    options.hidden = true;
    thread.classList.remove("picking");
    cur.classList.remove("on");
    draft.innerHTML = "<strong>@Analyst</strong> ";
    const words = "Can the chart split out EMEA?";
    for (let j = 0; j < words.length; j++) {
      draft.append(words[j]);
      await advanceScene(21);
    }
    draft.classList.remove("composing");
    draft.innerHTML = posted;
    await advanceScene(320);
    reply.classList.add("on");
    await advanceScene(730);
    replyText.textContent = "Done. It is split by region in v8.";
    chart.classList.add("split");
    ver.textContent = "v8";
    ver.classList.add("new");
    await advanceScene(1150);
    ask.classList.add("on");
    scene.classList.add("asking");
    await advanceScene(800);
    cur.classList.add("on");
    go(optSend, 0.42, 0.55);
    await advanceScene(625);
    optSend.classList.add("press");
    await advanceScene(260);
    ask.classList.add("done");
    await advanceScene(1700);
    scene.classList.add("resetting");
    await advanceScene(650);
  }
}
if (reduce) {
  finalState();
  $("#pause").hidden = true;
} else run();
$("#pause").addEventListener("click", function () {
  paused = !paused;
  this.classList.toggle("paused", paused);
  this.setAttribute("aria-label", paused ? "Play the demo" : "Pause the demo");
});

/* ---------- Asks inbox ---------- */
const inbox = $("#inbox"),
  askCount = $("#askCount"),
  clear = $("#clear");
function leftCount() {
  return $$(".arow:not(.idle):not(.done)", inbox).length;
}
$$(".arow:not(.idle)", inbox).forEach((row) => {
  $$(".oo button", row).forEach((b) => {
    b.addEventListener("click", () => {
      remember(row, b);
      $(".picked span", row).textContent = `${b.textContent} · Saved to Memory`;
      row.classList.add("done");
      const n = leftCount();
      askCount.textContent = n;
      row.timer = setTimeout(
        () => {
          row.classList.add("gone");
          if (n === 0) {
            askCount.hidden = true;
            clear.classList.add("on");
          }
        },
        reduce ? 0 : 1450,
      );
    });
  });
});
function reopen() {
  $("#receipt").hidden = true;
  $$(".arow", inbox).forEach((r) => {
    clearTimeout(r.timer);
    r.classList.remove("done", "gone");
  });
  askCount.hidden = false;
  askCount.textContent = 3;
  clear.classList.remove("on");
}
$("#again").addEventListener("click", reopen);

/* ---------- Signatures ---------- */
const sign = $("#sign"),
  sigMe = $("#sigMe"),
  CHK = $(".sigcard em.ok .i").outerHTML;
$("#signBtn").addEventListener("click", () => {
  sign.classList.add("signed");
  sign.clock = setTimeout(
    () => {
      $("#mine").classList.add("ok");
      sigMe.className = "ok";
      sigMe.innerHTML = `${CHK}Signed`;
      $("#sigN").textContent = "2 of 2";
      sign.classList.add("done");
    },
    reduce ? 0 : 1750,
  );
});
$("#signAgain").addEventListener("click", () => {
  clearTimeout(sign.clock);
  sign.classList.remove("signed", "done");
  $("#mine").classList.remove("ok");
  sigMe.className = "";
  sigMe.textContent = "Waiting";
  $("#sigN").textContent = "1 of 2";
});

/* ---------- Living work ---------- */
const spread = $("#spread"),
  liveSeen = watch(spread);
const mb = $("#mbars"),
  hs = [30, 36, 34, 42, 40, 48, 46, 55, 52, 60, 58, 66, 70, 78];
hs.forEach((h) => {
  const s = document.createElement("s");
  s.style.height = `${h}%`;
  mb.appendChild(s);
});
let pipe = 1284300,
  regs = [612400, 418200, 253700];
function money(n) {
  return `$${n.toLocaleString("en-US")}`;
}
function tickPipe() {
  const k = Math.floor(Math.random() * 3),
    d = (Math.floor(Math.random() * 9) + 2) * 100;
  regs[k] += d;
  pipe += d;
  $("#pipe").textContent = money(pipe);
  $(`#r${k + 1}`).textContent = money(regs[k]);
  const bars = $$("s", mb),
    last = bars[bars.length - 1];
  last.style.height = `${Math.min(98, parseFloat(last.style.height) + 1.2)}%`;
  if (parseFloat(last.style.height) > 96) {
    hs.push(60);
    hs.shift();
    bars.forEach((b, i) => {
      b.style.height = `${30 + i * 3.4 + Math.random() * 6}%`;
    });
  }
}
let slides = $$("#slides>div"),
  thumbs = $$("#thumbs i"),
  si = 0;
function tickSlide() {
  slides[si].classList.remove("on");
  thumbs[si].classList.remove("on");
  si = (si + 1) % slides.length;
  slides[si].classList.add("on");
  thumbs[si].classList.add("on");
  $("#slideN").textContent = `${si + 1} of 12`;
}
let votes = $$("#vote button"),
  total = 14;
function paintVotes() {
  const sum = votes.reduce((a, b) => a + +b.dataset.v, 0);
  votes.forEach((b) => {
    b.style.setProperty("--p", `${Math.round((+b.dataset.v / sum) * 100)}%`);
    $("b", b).textContent = b.dataset.v;
  });
  $("#voteN").textContent = `${total} of ${$("#guestVote").textContent} voted`;
}
votes.forEach((b) => {
  b.addEventListener("click", () => {
    const was = votes.filter(
      (x) => x.getAttribute("aria-pressed") === "true",
    )[0];
    if (was === b) return;
    if (was) {
      was.dataset.v = +was.dataset.v - 1;
      was.setAttribute("aria-pressed", "false");
    } else total++;
    b.dataset.v = +b.dataset.v + 1;
    b.setAttribute("aria-pressed", "true");
    paintVotes();
  });
});
paintVotes();
function tickVote() {
  if (total >= 21) return;
  const b = votes[Math.random() < 0.55 ? 0 : Math.random() < 0.6 ? 1 : 2];
  b.dataset.v = +b.dataset.v + 1;
  total++;
  paintVotes();
}
let flip = $("#flip"),
  flipped = false;
function tickFlip() {
  flipped = !flipped;
  flip.textContent = flipped ? "Offer out" : "Interviewing";
  flip.className = `st ${flipped ? "ok" : "pr"}`;
}
let dt = $("#doctype"),
  LINES = [
    "Here’s what changes for your team. ",
    "The announcement goes out Tuesday at nine.",
  ],
  li = 0,
  ci = 0,
  hold = 0;
function tickType() {
  if (hold > 0) {
    hold--;
    return;
  }
  const full = LINES.slice(0, li + 1).join("");
  if (ci < full.length) {
    ci++;
    dt.textContent = full.slice(0, ci);
    if (ci === full.length) {
      hold = 24;
      li++;
    }
  } else if (li >= LINES.length) {
    li = 0;
    ci = 0;
    dt.textContent = "";
    hold = 10;
  }
}
if (reduce) {
  dt.textContent = LINES.join("");
} else {
  let n = 0;
  setInterval(() => {
    if (!liveSeen.v || document.hidden) return;
    n++;
    tickType();
    if (n % 18 === 0) tickPipe();
    if (n % 52 === 0) tickSlide();
    if (n % 64 === 0) tickVote();
    if (n % 90 === 0) tickFlip();
  }, 60);
}

/* ---------- Bus ---------- */
let busS = $("#busScene"),
  busMap = $("#busMap"),
  tok = $("#tok"),
  busCap = $("#busCap"),
  busSeen = watch(busS),
  bstep = 0,
  busAuto = !reduce,
  bg = 0,
  G = null;
const sayA = $("#sayA"),
  sayB = $("#sayB"),
  sttA = $("#sttA"),
  sttB = $("#sttB"),
  st1 = $("#st1"),
  st2 = $("#st2");
const CAPS = [
  "",
  "<b>Find.</b> Analyst checks the roster. Writer is live, over in Codex.",
  "<b>Send.</b> Analyst puts a message on the bus for Writer, in a different app.",
  "<b>Deliver.</b> It lands in Writer's conversation, in full.",
  "<b>Reply.</b> Writer answers, and the reply rides back.",
  "<b>Receipt.</b> Both sides know it arrived. You carried nothing.",
];
function geom() {
  const svg = $$("svg.h,svg.v", busMap).filter(
      (x) => getComputedStyle(x).display !== "none",
    )[0],
    path = $(".trip", svg),
    vb = svg.viewBox.baseVal;
  G = { path: path, w: vb.width, h: vb.height, a: 0, b: path.getTotalLength() };
}
function put(l) {
  const p = G.path.getPointAtLength(l);
  tok.style.left = `${(p.x / G.w) * 100}%`;
  tok.style.top = `${(p.y / G.h) * 100}%`;
}
function ride(from, to, ms) {
  const g = ++bg,
    t0 = performance.now();
  tok.classList.add("on");
  (function f(now) {
    if (g !== bg) return;
    const k = Math.min(1, (now - t0) / ms),
      e = k < 0.5 ? 2 * k * k : 1 - (-2 * k + 2) ** 2 / 2;
    put(from + (to - from) * e);
    if (k < 1) requestAnimationFrame(f);
  })(t0);
}
function flash(el) {
  el.classList.remove("got");
  void el.offsetWidth;
  el.classList.add("got");
}
function stt(el, ok, who) {
  el.classList.toggle("ok", ok);
  $("span", el).textContent = (ok ? "Delivered to " : "Sending to ") + who;
}
function busStep(n) {
  bstep = n;
  bg++;
  if (!G) geom();
  $$(".steps button", busS).forEach((b) => {
    if (+b.dataset.s === n) b.setAttribute("aria-current", "step");
    else b.removeAttribute("aria-current");
  });
  busCap.innerHTML = CAPS[n];
  busS.classList.toggle("find", n === 1);
  sayA.classList.toggle("on", n >= 2);
  sayB.classList.toggle("on", n >= 4);
  stt(sttA, n >= 3, "Writer");
  stt(sttB, n >= 5, "Analyst");
  if (n === 2) ride(G.a, G.b, 2400);
  else if (n === 4) ride(G.b, G.a, 2400);
  else {
    tok.classList.remove("on");
    if (n === 3) {
      put(G.b);
      flash(st2);
    }
    if (n === 5) {
      put(G.a);
      flash(st1);
    }
  }
}
$$(".steps button", busS).forEach((b) => {
  b.addEventListener("click", () => {
    busAuto = false;
    busStep(+b.dataset.s);
  });
});
addEventListener("resize", () => {
  G = null;
});
busStep(reduce ? 5 : 1);
if (!reduce) {
  let bw = 0;
  setInterval(() => {
    if (!busAuto || !busSeen.v || document.hidden) return;
    bw++;
    const need = bstep === 5 ? 7 : bstep === 2 || bstep === 4 ? 6 : 4;
    if (bw >= need) {
      bw = 0;
      busStep(bstep >= 5 ? 1 : bstep + 1);
    }
  }, 500);
}

const questions = $$(".arow:not(.idle)", inbox),
  choices = $$(".choice"),
  topics = ["Team offsite", "October newsletter", "Q3 board update"];
function saveAnswer(i, idx, live) {
  const line = choices[i],
    q = questions[i],
    reply = $$(".oo button", q)[idx].textContent;
  const count = idx ? 60 : 40;
  const value = [
    `Book the venue for ${count} people.`,
    idx ? "Lead with the new feature." : "Lead with the price change.",
    idx
      ? "Hold the board update until Friday."
      : "Send the board update today.",
  ][i];
  $("p", line).textContent = value;
  const origin = $("small", line);
  origin.dataset.o = topics[i] + (live ? " · Just decided" : " · Example");
  origin.textContent = origin.dataset.o;
  if (i === 0) {
    if ($("#guests").textContent !== String(count)) $("#signAgain").click();
    ["#guestVote", "#guests", "#signedCount"].forEach((n) => {
      $(n).textContent = count;
    });
    $("#totalDue").textContent = money(count * 460);
    $("#deposit").textContent = money(count * 115);
    paintVotes();
  }
  if (i === 1) {
    $("#opening").textContent = idx
      ? "Meet our new editor. Now you can write together in real time."
      : "Our price changes in July. Here’s what that means for your plan.";
    $("#toAnalyst").textContent = idx
      ? "Yes. I’ll lead with the new feature."
      : "Yes. I’ll lead with the price change.";
  }
  if (i === 2) {
    $("#boardTime").textContent =
      `Acme · ${idx ? "Send on Friday" : "Send today"}`;
    $("#toWriter").textContent =
      (idx ? "Deck goes Friday. " : "Deck goes today. ") +
      "Can you draft the newsletter?";
  }
  if (live) {
    $("#past").textContent = [
      "When another agent drafts the contract next week, it can look up the " +
        count +
        " guests you chose.",
      "When Writer drafts the newsletter, it can look up your choice to lead with " +
        (idx ? "the new feature." : "the price change."),
      "When another agent picks up the deck, it can see that you chose to " +
        (idx ? "wait until Friday." : "send it today."),
    ][i];
    $("#receipt").hidden = false;
    $("#receipt").textContent = `${reply} · See in Memory ↓`;
    choices.forEach((a) => {
      a.classList.toggle("recent", a === line);
    });
    $("#latest").innerHTML = "See your answer in Memory <span>↓</span>";
    line.parentNode.insertBefore(line, $(".choice"));
    draw();
  }
}
function remember(row, b) {
  saveAnswer(questions.indexOf(row), $$("button", row).indexOf(b), true);
}
choices.forEach((a, i) => {
  saveAnswer(i, i === 0 ? 0 : 1, false);
  a.addEventListener("click", () => {
    reopen();
    questions[i].querySelector("button").focus({ preventScroll: true });
  });
});
$("#retake").addEventListener("click", reopen);
const canvas = $("#wave"),
  pen = canvas.getContext("2d");
function terrain() {
  canvas.width = 1600;
  canvas.height = 1320;
  const { width: w, height: h } = canvas;
  pen.clearRect(0, 0, w, h);
  for (let i = 0; i < 148; i++) {
    const t = i / 147,
      y0 = 120 + t * 1320;
    pen.beginPath();
    for (let x = 0; x <= w; x += 4) {
      const y =
        y0 +
        Math.sin(x * 0.0035 + t * 4.8) * 130 -
        280 *
          Math.exp(-(((x - 1300 + 1150 * t) / 320) ** 2)) *
          Math.cos(3 * t) +
        120 * Math.sin(x * 0.005 - t * 3.6);
      pen.lineTo(x, y);
    }
    pen.lineWidth = 1.5;
    pen.strokeStyle =
      "hsla(" +
      (216 + 48 * t) +
      ",100%," +
      (65 + 18 * Math.cos(8 * t)) +
      "%," +
      (0.31 + 0.43 * Math.sin(t * 7) ** 2) +
      ")";
    pen.stroke();
  }
}
terrain();

// The film is a preview. Only an explicit answer commits a choice.
(() => {
  let panel = $("#asks"),
    film = $("#film"),
    camera = $("#camera"),
    screen = $(".screen", film),
    rows = $("#filmRows"),
    hands = $("#hands"),
    toggle = $("#takeOver"),
    control = $("#reelPlay"),
    pointer = $("#probe"),
    vw = 0,
    vh = 0,
    running = false,
    clock = 0,
    prev = 0,
    frame = 0,
    hold = false,
    nearby = false,
    seen = false,
    manual = false;
  $$(".arow", inbox).forEach((source, i) => {
    const clone = source.cloneNode(true);
    rows.appendChild(clone);
    if ($(".from", clone))
      $(".from", clone).dataset.age = ["now", "2m", "4m", "6m", "9m"][i] || "";
    $$("button", clone).forEach((button, j) => {
      button.tabIndex = -1;
      button.addEventListener("click", (e) => {
        e.stopPropagation();
        openHands(false);
        if (source.classList.contains("done")) reopen();
        $$("button", source)[j].click();
        $("#receipt").focus({ preventScroll: true });
        locate();
      });
    });
  });
  const beats = $$(".arow:not(.idle)", rows).map((row, i) => {
    const q = $(".qq", row),
      saved = $(".picked", row),
      opt = $(".oo", row);
    const result = document.createElement("span");
    result.className = "result";
    q.parentNode.appendChild(result);
    return {
      row: row,
      q: q,
      result: result,
      opts: opt,
      btns: $$("button", opt),
      saved: saved,
      label: $("span", saved),
      time: $(".from", row),
      start: i * 2.15,
      prevStage: -1,
    };
  });
  function clamp(x) {
    return Math.max(0, Math.min(1, x));
  }
  function ease(a, b, x) {
    x = clamp((x - a) / (b - a));
    return x * x * (3 - 2 * x);
  }
  function dim() {
    vw = film.clientWidth;
    vh = film.clientHeight;
    if (manual || !vw) return;
    const guests = $("#guests").textContent,
      feature = $("#opening").textContent.indexOf("Meet") === 0,
      friday = $("#boardTime").textContent.includes("Friday");
    const picks = [guests === "60" ? 1 : 0, feature ? 1 : 0, friday ? 1 : 0];
    const outcomes = [
      `Agreement updated for ${guests} guests.`,
      feature
        ? "New feature moved to the top."
        : "Price change moved to the top.",
      friday ? "Board update held until Friday." : "Board update sent.",
    ];
    beats.forEach((b, i) => {
      b.pick = picks[i];
      b.button = b.btns[b.pick];
      b.result.textContent = outcomes[i];
      b.label.textContent = `${b.button.textContent} · Saved to Memory`;
      b.x =
        b.row.offsetLeft + b.button.offsetLeft + b.button.offsetWidth * 0.54;
      b.y = b.row.offsetTop + b.button.offsetTop + b.button.offsetHeight * 0.57;
      b.prevStage = -1;
    });
    paint(clock);
  }
  function paint(ms) {
    const s = (ms % 8100) / 1000,
      m = vw < 610,
      tab = vw < 920 && vw >= 610,
      one = ease(1.48, 2.38, s),
      two = ease(3.63, 4.53, s),
      wide = ease(5.96, 6.93, s),
      rewind = ease(7.43, 8.1, s);
    const a = one * (1 - rewind),
      b = two * (1 - rewind),
      c = wide * (1 - rewind),
      d = 1 - rewind,
      drift = Math.sin((s * Math.PI) / 8.1);
    const x =
      (m ? 215 : 249) +
      a * (m ? 33 : 39) -
      b * (m ? 30 : 41) +
      c * (m ? 52 : 42);
    const y = (m ? 193 : 195) + (a + b) * 160 - c * 161 + 7 * drift;
    const mag =
      (m ? vw / 454 : tab ? vw / 633 : vw / 761) *
      (1 - 0.105 * a + 0.092 * b - (m ? 0.19 : 0.39) * c + 0.045 * drift);
    const tilt = (m ? 21 : 32) + 2 * drift - 5 * a + 3 * b - 8 * c;
    const turn = (m ? -9 : -17) + 4 * a - 2 * b + 5 * c;
    const cx = vw * (m ? 0.49 : 0.47),
      cy = vh * ((m ? 0.545 : 0.655) - c * (m ? 0.018 : 0.034));
    screen.style.transform =
      "translate3d(" +
      cx +
      "px," +
      cy +
      "px,0) perspective(" +
      Math.max(1450, vw * 1.65) +
      "px) rotateX(" +
      tilt +
      "deg) rotateZ(" +
      turn +
      "deg) scale(" +
      mag +
      ") translate3d(" +
      -x +
      "px," +
      -y +
      "px,0)";
    camera.style.opacity = 1 - 0.52 * Math.sin(Math.PI * rewind);
    let finished = 0;
    beats.forEach((beat, _i) => {
      const local = s - beat.start,
        save = ease(0.87, 1.08, local) * d,
        answer = ease(1.16, 1.41, local) * d;
      const stage = save > 0.5 ? 2 : local > 0.58 && local < 0.99 ? 1 : 0;
      if (stage === 2) finished++;
      if (
        beat.prevStage === stage &&
        (local < 0.53 || local > 1.46) &&
        rewind === 0 &&
        s > 0.22
      )
        return;
      beat.prevStage = stage;
      beat.btns.forEach((btn) => {
        btn.classList.toggle("hot", btn === beat.button && stage === 1);
      });
      beat.button.style.transform =
        "scale(" +
        (1 - 0.07 * (ease(0.72, 0.79, local) - ease(0.79, 0.9, local))) +
        ")";
      beat.opts.style.opacity = 1 - save;
      beat.opts.style.visibility = stage === 2 ? "hidden" : "visible";
      beat.saved.style.opacity = save;
      beat.saved.style.transform = `translate3d(0,${(1 - save) * 8}px,0)`;
      beat.q.style.opacity = 1 - answer;
      beat.result.style.opacity = answer;
      beat.result.style.transform = `translate3d(0,${(1 - answer) * 5}px,0)`;
      beat.row.classList.toggle("answered", answer > 0.5);
    });
    const run = Math.min(2, Math.floor(s / 2.15)),
      current = beats[run],
      local = s - current.start;
    const hover = ease(0, 0.69, local),
      tap = ease(0.72, 0.79, local) - ease(0.79, 0.91, local);
    pointer.style.opacity = ease(0, 0.12, local) * (1 - ease(0.9, 1.16, local));
    pointer.style.transform =
      "translate3d(" +
      (current.x + (run === 1 ? -82 : 144) * (1 - hover)) +
      "px," +
      (current.y +
        (run ? -52 : 46) * (1 - hover) -
        10 * Math.sin(hover * Math.PI)) +
      "px,0) scale(" +
      (1 - tap * 0.16) +
      ")";
    pointer.style.setProperty(
      "--rad",
      local > 0.75 ? 1 - ease(0.75, 1.08, local) : 0,
    );
    pointer.style.setProperty("--pulse", ease(0.75, 1.08, local) * 1.6);
    if ($("#pending").textContent !== String(3 - finished)) {
      $("#pending").textContent = 3 - finished;
      $("#demoCount").textContent = finished
        ? beats[0].pick
          ? "60"
          : "40"
        : "Pending";
      $("#demoDue").textContent = finished
        ? beats[0].pick
          ? "$6,900"
          : "$4,600"
        : "Pending";
    }
  }
  function playFrame(now) {
    if (!running) return;
    if (prev) clock += Math.min(now - prev, 240);
    prev = now;
    paint(clock);
    frame = requestAnimationFrame(playFrame);
  }
  function update() {
    const should = seen && !document.hidden && !manual && !hold && !nearby;
    if (should === running) return;
    running = should;
    prev = 0;
    if (running) frame = requestAnimationFrame(playFrame);
    else cancelAnimationFrame(frame);
  }
  function buttonState() {
    const title = hold ? "Play inbox demo" : "Pause inbox demo";
    control.setAttribute("aria-label", title);
    control.title = title;
    $("path", control).setAttribute(
      "d",
      hold ? "M5 3l12 7-12 7z" : "M5 4h3.5v12H5zM12 4h3.5v12H12z",
    );
  }
  control.addEventListener("click", () => {
    hold = !hold;
    buttonState();
    update();
  });
  function locate() {
    const b = hands.getBoundingClientRect();
    if (b.bottom > innerHeight - 8 || b.top < 65)
      hands.scrollIntoView({
        block: "start",
        behavior: reduce ? "instant" : "smooth",
      });
  }
  function openHands(focus) {
    manual = true;
    nearby = false;
    update();
    panel.classList.add("trying");
    hands.hidden = false;
    toggle.innerHTML = "Watch the demo <span>↻</span>";
    if (focus) {
      if (!leftCount()) reopen();
      const first = $(".arow:not(.done) button", inbox) || $("#again");
      first.focus({ preventScroll: true });
      locate();
    }
  }
  function resume() {
    manual = false;
    panel.classList.remove("trying");
    hands.hidden = true;
    toggle.innerHTML = "Answer an ask <span>↘</span>";
    nearby = false;
    hold = false;
    clock = 0;
    buttonState();
    dim();
    update();
    if (toggle.getBoundingClientRect().top < 60)
      panel.scrollIntoView({ block: "start" });
  }
  toggle.addEventListener("click", () => {
    if (manual) resume();
    else openHands(true);
  });
  $$('a[href="#inbox"]').forEach((el) => {
    el.addEventListener("click", (e) => {
      e.preventDefault();
      openHands(false);
      if (!leftCount()) reopen();
      const first =
        el.dataset.choice !== undefined
          ? questions[+el.dataset.choice].querySelector("button")
          : $(".arow:not(.done) button", inbox) || $("#again");
      first.focus({ preventScroll: true });
      locate();
    });
  });
  let unfreeze;
  film.addEventListener("pointermove", (e) => {
    if (e.pointerType !== "mouse" || (!e.movementX && !e.movementY)) return;
    clearTimeout(unfreeze);
    nearby = !!e.target.closest(".oo button");
    update();
    if (nearby)
      unfreeze = setTimeout(() => {
        nearby = false;
        update();
      }, 660);
  });
  film.addEventListener("pointerleave", () => {
    nearby = false;
    update();
  });
  film.addEventListener("pointerdown", () => {
    clearTimeout(unfreeze);
    nearby = true;
    update();
  });
  ["pointerup", "pointercancel"].forEach((evt) => {
    window.addEventListener(evt, () => {
      if (nearby) {
        nearby = false;
        update();
      }
    });
  });
  document.addEventListener("visibilitychange", update);
  new IntersectionObserver(
    (e) => {
      seen = e[0].isIntersecting;
      update();
    },
    { threshold: 0.08 },
  ).observe(film);
  new ResizeObserver(dim).observe(film);
  dim();
  if (document.fonts) document.fonts.ready.then(dim);
  if (reduce || location.hash === "#inbox") {
    openHands(false);
  }
})();

const wrap = $("#memWrap"),
  wires = $("#wires"),
  card = $("#memcard"),
  agents = $$(".agents li", wrap),
  memSeen = watch(wrap);
function draw() {
  let w = wrap.getBoundingClientRect(),
    c = card.getBoundingClientRect(),
    h = "";
  agents.forEach((a, i) => {
    let r = a.getBoundingClientRect(),
      d;
    if (r.right <= c.left + 2 || r.left >= c.right - 2) {
      const leftSide = r.right <= c.left + 2,
        x1 = (leftSide ? r.right : r.left) - w.left,
        y1 = r.top + r.height / 2 - w.top,
        x2 = (leftSide ? c.left : c.right) - w.left,
        y2 = c.top - w.top + c.height * (0.3 + 0.2 * (i % 3)),
        mx = (x1 + x2) / 2;
      d =
        "M" +
        x1 +
        " " +
        y1 +
        "C" +
        mx +
        " " +
        y1 +
        " " +
        mx +
        " " +
        y2 +
        " " +
        x2 +
        " " +
        y2;
    } else {
      const above = r.bottom <= c.top + 2,
        xa = r.left + r.width / 2 - w.left,
        ya = (above ? r.bottom : r.top) - w.top,
        xb = c.left - w.left + c.width * (0.25 + 0.25 * (i % 3)),
        yb = (above ? c.top : c.bottom) - w.top,
        my = (ya + yb) / 2;
      d =
        "M" +
        xa +
        " " +
        ya +
        "C" +
        xa +
        " " +
        my +
        " " +
        xb +
        " " +
        my +
        " " +
        xb +
        " " +
        yb;
    }
    h += `<path d="${d}"/><path class="p" data-i="${i}" d="${d}"/>`;
  });
  wires.innerHTML = h;
}
draw();
addEventListener("resize", draw);
if (document.fonts?.ready) document.fonts.ready.then(draw);
let ai = 0;
function readOnce() {
  if (!memSeen.v || document.hidden) return;
  const rows = $$(".mrow:not(.prop):not(.off)", card);
  if (!rows.length) return;
  const a = agents[ai % agents.length],
    p = $(`.p[data-i="${ai % agents.length}"]`, wires),
    row = rows[Math.floor(Math.random() * rows.length)];
  ai++;
  a.classList.add("on");
  if (p) {
    p.classList.remove("go");
    void p.getBoundingClientRect();
    p.classList.add("go");
  }
  setTimeout(() => {
    const s = $("small", row);
    if (!s.dataset.o) s.dataset.o = s.textContent;
    row.classList.add("read");
    s.textContent = `Read by ${a.dataset.a} just now`;
  }, 650);
  setTimeout(() => {
    a.classList.remove("on");
    const s = $("small", row);
    row.classList.remove("read");
    if (s.dataset.o) s.textContent = s.dataset.o;
  }, 2100);
}
if (!reduce) setInterval(readOnce, 2600);
card.addEventListener("click", (e) => {
  const sw = e.target.closest(".sw");
  if (sw) {
    const on = sw.getAttribute("aria-checked") !== "true";
    sw.setAttribute("aria-checked", String(on));
    sw.closest(".mrow").classList.toggle("off", !on);
    return;
  }
  const prop = $("#prop");
  if (e.target.id === "propYes") {
    prop.classList.remove("prop");
    prop.innerHTML =
      '<p>Ask Dana before sending anything to a customer.</p><small>Always on</small><button class="sw" role="switch" aria-checked="true" aria-label="Use this memory"></button>';
    draw();
  }
  if (e.target.id === "propNo") {
    prop.remove();
    draw();
  }
});
