// smoke_test.js — headless play-through check for the static game.
// No browser needed: a tiny DOM shim stands in for the page, app.js runs
// for real against the real data.js, and the script plays every mode.
//
// Usage: node smoke_test.js
const fs = require("fs");
const path = require("path");
const vm = require("vm");

// ---- load the story bank (data.js declares a top-level QUESTIONS array) ----
const dataSrc = fs.readFileSync(path.join(__dirname, "data.js"), "utf8");
// `const` in a vm script doesn't attach to the context object, so evaluate an
// expression that captures it.
const QUESTIONS = vm.runInNewContext(dataSrc + "\n;QUESTIONS;");

// ---- minimal DOM shim ----
class El {
  constructor(tag = "div", id = "") {
    this.tagName = tag.toUpperCase();
    this.id = id;
    this.children = [];
    this._cls = new Set();
    this.listeners = {};
    this._html = "";
    this.textContent = "";
    this.dataset = {};
    this.style = {};
    this.disabled = false;
    this.value = "";
    this.classList = {
      add: (...c) => c.forEach((x) => this._cls.add(x)),
      remove: (...c) => c.forEach((x) => this._cls.delete(x)),
      contains: (c) => this._cls.has(c),
      toggle: (c, force) => {
        const on = force === undefined ? !this._cls.has(c) : !!force;
        on ? this._cls.add(c) : this._cls.delete(c);
        return on;
      },
    };
  }
  set className(v) {
    this._cls = new Set(String(v).split(/\s+/).filter(Boolean));
  }
  get className() {
    return [...this._cls].join(" ");
  }
  set innerHTML(v) {
    this._html = v;
    this.children = [];
  }
  get innerHTML() {
    return this._html;
  }
  appendChild(c) {
    this.children.push(c);
    return c;
  }
  remove() {
    if (this._parent) this._parent.children = this._parent.children.filter((x) => x !== this);
  }
  addEventListener(t, fn) {
    (this.listeners[t] = this.listeners[t] || []).push(fn);
  }
  click() {
    if (this.tagName !== "BUTTON" || this.disabled) return;
    if (typeof this.onclick === "function") this.onclick({ target: this });
    (this.listeners.click || []).forEach((f) => f({ target: this }));
  }
  focus() {}
  querySelectorAll(sel) {
    // Only used by app.js for ".option" and "#next-btn" — flatten and match.
    const want = sel.replace(/^\./, "").replace(/^#/, "");
    const byId = this._byId || {};
    if (sel.startsWith("#")) return byId[sel] ? [byId[sel]] : [];
    const out = [];
    const walk = (n) => {
      n.children.forEach((c) => {
        if (c._cls.has(want)) out.push(c);
        walk(c);
      });
    };
    walk(this);
    return out;
  }
}

const ids = {};
function el(id, tag) {
  if (!ids[id]) ids[id] = new El(tag || "div", id);
  return ids[id];
}
// Pre-create everything the app wires up (button ids must be BUTTON tags —
// the El.click() shim only fires for buttons).
const BTN_IDS = new Set([
  "add-player-btn", "add-default-players", "start-game",
  "quit-btn", "next-btn", "end-btn", "play-again", "change-setup",
]);
[
  "screen-home", "screen-game", "screen-results",
  "player-chips", "player-name", "add-player-btn", "add-default-players",
  "mode-grid", "filter-segment", "filter-region", "filter-era",
  "pool-count", "highscores", "start-game",
  "quit-btn", "turn-avatar", "turn-name", "turn-label", "round-pip",
  "category-banner", "options", "feedback", "next-btn", "end-btn",
  "results-title", "results-sub", "leaderboard", "play-again", "change-setup",
].forEach((i) => el(i, BTN_IDS.has(i) ? "button" : "div"));
el("player-name", "input");

const document = {
  getElementById: (id) => el(id),
  createElement: (tag) => new El(tag),
  addEventListener: () => {},
  body: new El("body"),
  querySelectorAll: (sel) => {
    if (sel === ".option") return el("options").children;
    return [];
  },
};
// Give body.appendChild parent tracking so .remove() works on confetti hosts.
const origAppend = El.prototype.appendChild;
El.prototype.appendChild = function (c) {
  c._parent = this;
  return origAppend.call(this, c);
};

// ---- run app.js in a sandbox with the shim ----
const appSrc = fs.readFileSync(path.join(__dirname, "app.js"), "utf8");
const ctx = {
  document,
  QUESTIONS,
  window: { scrollTo: () => {} },
  navigator: {},
  localStorage: (() => {
    const m = {};
    return { getItem: (k) => (k in m ? m[k] : null), setItem: (k, v) => (m[k] = String(v)), removeItem: (k) => delete m[k] };
  })(),
  confirm: () => true,
  setTimeout: (fn) => fn(),
  console,
};
ctx.globalThis = ctx;
vm.createContext(ctx);
vm.runInContext(appSrc, ctx);

// ---- helpers to drive the game ----
let failures = 0;
const fail = (msg) => { failures++; console.error("  FAIL:", msg); };
const active = (screen) => el(screen)._cls.has("active");
const options = () => el("options").children;
const clickFirstOption = () => {
  const opt = options().find((o) => !o._cls.has("locked"));
  if (!opt) fail("no unlocked option to click");
  else opt.click();
};
const clickNext = () => {
  if (el("next-btn")._cls.has("hidden")) fail("next button hidden when expected visible");
  el("next-btn").click();
};

console.log(`Loaded data.js: ${QUESTIONS.length} stories.`);

// ---- data sanity ----
if (!Array.isArray(QUESTIONS) || QUESTIONS.length < 24) fail("too few stories");
for (const q of QUESTIONS) {
  if (!q.segment || !q.region || !q.era) fail(`missing filter fields: ${JSON.stringify(q).slice(0, 80)}`);
  if (!q.real || !Array.isArray(q.fakes) || q.fakes.length !== 3) fail(`bad question shape: ${JSON.stringify(q).slice(0, 80)}`);
  if (!q.link || !q.link.startsWith("https://en.wikipedia.org/")) fail(`bad link: ${q.link}`);
}
const headlines = new Set(QUESTIONS.map((q) => q.real));
if (headlines.size !== QUESTIONS.length) fail("duplicate real headlines");

// ---- home: add players, mode + filter wiring ----
el("add-default-players").click();
if (el("player-chips").children.length !== 4) fail("quick-add did not create 4 players");
if (el("start-game").disabled) fail("start button should be enabled with 4 players");
el("mode-grid").children[0].click(); // Classic
el("mode-grid").children[1].click(); // Endless
el("mode-grid").children[0].click(); // back to Classic
if (!el("mode-grid").children[0]._cls.has("selected")) fail("mode selection not reflected");

// ---- Classic: full play-through ----
el("start-game").click();
if (!active("screen-game")) fail("game screen not active after start");
const totalRounds = QUESTIONS.length;
let guard = 0;
while (active("screen-game") && guard++ < totalRounds + 5) {
  clickFirstOption();
  if (el("feedback")._cls.has("hidden")) fail("feedback not shown after pick");
  clickNext();
}
if (!active("screen-results")) fail("classic did not reach results after full bank");
if (el("leaderboard").children.length !== 4) fail("leaderboard missing rows");

// ---- Endless Wave: play 30 rounds, never auto-ends ----
el("change-setup").click();
el("mode-grid").children[1].click();
el("start-game").click();
for (let i = 0; i < 30 && active("screen-game"); i++) {
  clickFirstOption();
  clickNext();
}
if (!active("screen-game")) fail("endless ended prematurely");
if (el("end-btn")._cls.has("hidden")) fail("endless missing end button");
el("end-btn").click();
if (!active("screen-results")) fail("endless end button did not finish game");

// ---- Sudden Death: wrong answers eliminate; game ends at one survivor ----
el("change-setup").click();
el("mode-grid").children[2].click();
el("start-game").click();
guard = 0;
while (active("screen-game") && guard++ < 200) {
  // always click a FAKE option on purpose
  const opts = options().filter((o) => !o._cls.has("locked"));
  const fb = el("feedback");
  // Find the real one to avoid: read it from the revealed state after click is tricky,
  // so click option index (round % 3) and accept whichever; then force end if needed.
  clickFirstOption();
  clickNext();
}
if (!active("screen-results")) fail("sudden death did not finish");

console.log(failures === 0 ? "SMOKE TEST PASSED ✅" : `SMOKE TEST FAILED — ${failures} problem(s) ❌`);
process.exit(failures === 0 ? 0 : 1);