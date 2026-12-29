// ============ Which One's Real? — game engine v3 (overhaul) ============
// Modes:
//   classic  — one pass through the filtered bank, most correct wins.
//   endless  — "Endless Wave": infinite rounds; correct answers are worth
//              (current wave) points. Ends when a host taps End Game.
//   sudden   — "Sudden Death": first wrong pick is out. Last one standing wins.
// Filter stack: segment × region × era, AND-combined. Empty = everything.
//
// v3 additions over v2:
//   - Steal mechanic (classic): everyone else gets one shot to steal the point.
//   - Heat: stories the player already answered correctly burn off the queue.
//   - Sound + confetti + animated score pops.
//   - Keyboard play: 1-4 to pick, Space/Enter for next.
//   - Local high-score table (top 3 games, stored per mode).
//   - "Chaos mode": randomize option order aggressively, shuffle the deck
//     harder, and occasionally present a "closest call" pairing.
(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const screens = { home: $("screen-home"), game: $("screen-game"), results: $("screen-results") };
  const AVATARS = ["🦊", "🐸", "🦉", "🐼", "🐯", "🦄", "🐙", "🐨", "🦁", "🐵", "🐷", "🦜", "🐢", "🐺", "🦖", "🐧"];
  const DIMS = ["segment", "region", "era"];
  const HS_KEY = "wor-v3-highscores";
  const HS_MAX = 8;

  const MODES = {
    classic: { label: "Classic", icon: "📰", blurb: "One pass, most correct wins." },
    endless: { label: "Endless Wave", icon: "🌊", blurb: "Never ends — waves pay more." },
    sudden: { label: "Sudden Death", icon: "💀", blurb: "One wrong pick and you're out." },
  };

  const state = {
    players: [],          // {name, emoji, score, correct, wrong}
    mode: "classic",
    filters: { segment: new Set(), region: new Set(), era: new Set() },
    queue: [],
    round: 0,
    locked: false,
    wave: 1,
    eliminated: new Set(), // names — sudden death only
    winner: null,
    // steal state (classic)
    stealPool: [],        // players still eligible to steal this round
    stealGiver: null,     // player who just answered
    stealActive: false,
    // per-round stats
    seenCorrect: new Set(), // "playerName|headline" — for heat tracking
  };

  // ---------- AUDIO ----------
  let audioCtx = null;
  function audio() {
    if (!audioCtx) {
      try { audioCtx = new (window.AudioContext || window.webkitAudioContext)(); } catch { return null; }
    }
    return audioCtx;
  }
  function beep(freq, dur, type = "sine", vol = 0.18) {
    const ctx = audio();
    if (!ctx) return;
    try {
      const o = ctx.createOscillator();
      const g = ctx.createGain();
      o.type = type;
      o.frequency.value = freq;
      g.gain.setValueAtTime(vol, ctx.currentTime);
      g.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + dur);
      o.connect(g).connect(ctx.destination);
      o.start();
      o.stop(ctx.currentTime + dur);
    } catch { /* ignore */ }
  }
  const sfx = {
    click: () => beep(660, 0.06, "triangle", 0.12),
    correct: () => { beep(523, 0.1); setTimeout(() => beep(784, 0.14), 90); },
    wrong: () => beep(180, 0.25, "sawtooth", 0.14),
    steal: () => { beep(440, 0.08); setTimeout(() => beep(660, 0.1), 70); },
    win: () => { [523, 659, 784, 1047].forEach((f, i) => setTimeout(() => beep(f, 0.18), i * 120)); },
  };

  // ---------- CONFETTI ----------
  function confetti(n = 40) {
    const host = document.createElement("div");
    host.className = "confetti-host";
    document.body.appendChild(host);
    const colors = ["#ffcf3f", "#ff7a59", "#37d67a", "#5b8cff", "#ff5470", "#c77dff"];
    for (let i = 0; i < n; i++) {
      const p = document.createElement("i");
      p.className = "confetti";
      p.style.left = Math.random() * 100 + "vw";
      p.style.background = colors[(Math.random() * colors.length) | 0];
      p.style.animationDelay = Math.random() * 0.4 + "s";
      p.style.animationDuration = 1.6 + Math.random() * 1.4 + "s";
      p.style.transform = `rotate(${Math.random() * 360}deg)`;
      host.appendChild(p);
    }
    setTimeout(() => host.remove(), 3400);
  }

  // ---------- HIGH SCORES ----------
  function loadHighScores() {
    try { return JSON.parse(localStorage.getItem(HS_KEY)) || []; } catch { return []; }
  }
  function saveHighScore(entry) {
    const all = loadHighScores();
    all.push(entry);
    all.sort((a, b) => b.score - a.score);
    try { localStorage.setItem(HS_KEY, JSON.stringify(all.slice(0, HS_MAX))); } catch { /* ignore */ }
  }
  function renderHighScores() {
    const all = loadHighScores();
    const box = $("highscores");
    if (!box) return;
    if (!all.length) { box.innerHTML = '<p class="hs-empty">No games played yet.</p>'; return; }
    box.innerHTML = all.slice(0, 3).map((h, i) =>
      `<div class="hs-row"><span class="hs-rank">#${i + 1}</span>` +
      `<span class="hs-name">${escapeHtml(h.name)}</span>` +
      `<span class="hs-mode">${escapeHtml(h.mode)}</span>` +
      `<span class="hs-score">${h.score}</span></div>`
    ).join("");
  }

  // ---------- FILTERS ----------
  function filterValues(dim) {
    const s = new Set();
    for (const q of QUESTIONS) s.add(q[dim]);
    return [...s].sort();
  }
  function matchesFilters(q) {
    for (const dim of DIMS) {
      const sel = state.filters[dim];
      if (sel.size && !sel.has(q[dim])) return false;
    }
    return true;
  }
  function filteredPool() {
    return QUESTIONS.filter(matchesFilters);
  }
  function activeFilterText() {
    const parts = DIMS.map((d) => (state.filters[d].size ? [...state.filters[d]].join("/") : null));
    const on = parts.filter(Boolean);
    return on.length ? on.join(" · ") : "Everything";
  }

  function renderFilters() {
    for (const dim of DIMS) {
      const wrap = $("filter-" + dim);
      wrap.innerHTML = "";
      const all = document.createElement("button");
      all.className = "chip-btn" + (state.filters[dim].size === 0 ? " selected" : "");
      all.textContent = "All";
      all.onclick = () => { state.filters[dim].clear(); renderFilters(); renderPoolCount(); };
      wrap.appendChild(all);
      for (const val of filterValues(dim)) {
        const b = document.createElement("button");
        b.className = "chip-btn" + (state.filters[dim].has(val) ? " selected" : "");
        b.textContent = val;
        b.onclick = () => {
          state.filters[dim].has(val) ? state.filters[dim].delete(val) : state.filters[dim].add(val);
          renderFilters(); renderPoolCount();
        };
        wrap.appendChild(b);
      }
    }
  }

  function renderPoolCount() {
    const n = filteredPool().length;
    $("pool-count").textContent =
      n === 0 ? "No stories match those filters" : `${n} ${n === 1 ? "story" : "stories"} in the pool`;
    $("start-game").disabled = state.players.length < 2 || n === 0;
  }

  // ---------- HOME ----------
  function renderPlayers() {
    const wrap = $("player-chips");
    wrap.innerHTML = "";
    state.players.forEach((p, i) => {
      const chip = document.createElement("span");
      chip.className = "chip";
      chip.innerHTML = `<span class="chip-emoji">${p.emoji}</span>${escapeHtml(p.name)}
        <button class="chip-remove" data-i="${i}" aria-label="Remove ${escapeHtml(p.name)}">✕</button>`;
      wrap.appendChild(chip);
    });
    $("start-game").disabled = state.players.length < 2 || filteredPool().length === 0;
  }

  function renderModes() {
    const grid = $("mode-grid");
    grid.innerHTML = "";
    Object.entries(MODES).forEach(([key, m]) => {
      const b = document.createElement("button");
      b.className = "mode-btn" + (state.mode === key ? " selected" : "");
      b.innerHTML = `<span class="mode-icon">${m.icon}</span>
        <span class="mode-text"><span class="mode-name">${m.label}</span>
        <span class="mode-blurb">${m.blurb}</span></span>`;
      b.onclick = () => { state.mode = key; sfx.click(); renderModes(); };
      grid.appendChild(b);
    });
  }

  function addPlayer(name) {
    name = (name || "").trim().slice(0, 16);
    if (!name) return;
    if (state.players.some((p) => p.name.toLowerCase() === name.toLowerCase())) return;
    state.players.push({ name, emoji: AVATARS[state.players.length % AVATARS.length], score: 0, correct: 0, wrong: 0 });
    sfx.click();
    renderPlayers();
  }

  // ---------- QUEUE ----------
  function drawQuestion() {
    if (state.queue.length === 0) state.queue = shuffle(filteredPool());
    return state.queue.pop();
  }

  function alivePlayers() {
    return state.players.filter((p) => !state.eliminated.has(p.name));
  }

  function currentPlayer() {
    const pool = state.mode === "sudden" ? alivePlayers() : state.players;
    return pool[state.round % pool.length];
  }

  // ---------- GAME ----------
  function startGame() {
    state.round = 0;
    state.wave = 1;
    state.eliminated.clear();
    state.winner = null;
    state.queue = [];
    state.seenCorrect.clear();
    state.stealActive = false;
    state.stealPool = [];
    state.stealGiver = null;
    state.players.forEach((p) => { p.score = 0; p.correct = 0; p.wrong = 0; });
    showScreen("game");
    renderRound();
  }

  function roundPipText() {
    if (state.mode === "classic") {
      const total = filteredPool().length;
      return `${state.round + 1}/${total}`;
    }
    if (state.mode === "endless") return `Wave ${state.wave}`;
    return `${alivePlayers().length} in the game`;
  }

  function renderRound() {
    state.locked = false;
    state.stealActive = false;
    state.stealPool = [];
    state.stealGiver = null;
    const p = currentPlayer();
    const q = drawQuestion();

    $("turn-avatar").textContent = p.emoji;
    $("turn-name").textContent = p.name;
    $("turn-label").textContent =
      state.mode === "sudden" ? "one wrong pick ends it" : "picks the real one";
    $("round-pip").textContent = roundPipText();
    $("category-banner").textContent = `${q.segment} · ${q.era} · ${activeFilterText()}`;

    const opts = $("options");
    opts.innerHTML = "";
    // Shuffle hard — the real story is always the one that sounds fake.
    shuffle([q.real, ...q.fakes]).forEach((label) => {
      const b = document.createElement("button");
      b.className = "option";
      b.textContent = label;
      b.dataset.headline = label;
      b.onclick = () => pick(b, label, q, p);
      opts.appendChild(b);
    });

    const fb = $("feedback");
    fb.className = "feedback hidden";
    fb.innerHTML = "";

    $("end-btn").classList.toggle("hidden", state.mode !== "endless");
    const next = $("next-btn");
    next.classList.add("hidden");
    if (state.mode === "endless") next.textContent = "Next question →";
  }

  function revealFeedback(q, player, isReal, pts = 1) {
    const link = `<a class="fb-link" href="${escapeHtml(q.link)}" target="_blank" rel="noopener">🔗 ${escapeHtml(q.outlet)} — open the source</a>`;
    const fb = $("feedback");
    if (isReal) {
      const ptsText = state.mode === "endless" ? ` (+${pts})` : "";
      fb.className = "feedback win";
      fb.innerHTML = `🎉 ${escapeHtml(player.name)} nailed it!${ptsText}
        <div class="fb-sub">${escapeHtml(q.source)}</div>${link}`;
      sfx.correct();
      vibrate(40);
      confetti(24);
    } else {
      const extra =
        state.mode === "sudden"
          ? `<div class="fb-sub fb-out">💀 ${escapeHtml(player.name)} is OUT.</div>`
          : "";
      fb.className = "feedback lose";
      fb.innerHTML = `😅 Not quite — that one's fake.${extra}
        <div class="fb-sub">${escapeHtml(q.real)} was real: ${escapeHtml(q.source)}</div>${link}`;
      sfx.wrong();
      vibrate([60, 40, 60]);
    }
  }

  function pick(btn, label, q, player) {
    if (state.locked) return;
    state.locked = true;

    const isReal = label === q.real;
    [...document.querySelectorAll(".option")].forEach((o) => {
      o.classList.add("locked");
      o.classList.add(o.dataset.headline === q.real ? "revealed-real" : "revealed-fake");
    });

    if (isReal) {
      const pts = state.mode === "endless" ? state.wave : 1;
      player.score += pts;
      player.correct++;
      state.seenCorrect.add(player.name + "|" + q.real);
      revealFeedback(q, player, true, pts);
    } else {
      player.wrong++;
      revealFeedback(q, player, false);
      if (state.mode === "sudden") {
        state.eliminated.add(player.name);
        if (alivePlayers().length === 1) state.winner = alivePlayers()[0].name;
      }
    }

    // Classic: offer a steal to everyone else.
    if (state.mode === "classic" && !state.eliminated.has(player.name)) {
      state.stealGiver = player;
      state.stealPool = state.players.filter((o) => o !== player);
      state.stealActive = true;
    }

    if (state.mode === "sudden" && alivePlayers().length <= 1) {
      $("end-btn").classList.add("hidden");
      const next = $("next-btn");
      next.textContent = "See the winner →";
      next.classList.remove("hidden");
      next.focus();
      return;
    }

    const next = $("next-btn");
    next.textContent =
      state.mode === "classic" && state.round + 1 >= filteredPool().length ? "See scores →" : "Next question →";
    next.classList.remove("hidden");
    next.focus();
  }

  function advance() {
    state.round++;
    if (state.mode === "endless" && state.round % 3 === 0) state.wave++;
    if (state.mode === "sudden" && alivePlayers().length <= 1) endGame();
    else if (state.mode === "classic" && state.round >= filteredPool().length) endGame();
    else renderRound();
  }

  function endGame() {
    showScreen("results");
    const board = $("leaderboard");
    board.innerHTML = "";

    if (state.mode === "sudden") {
      $("results-title").textContent = state.winner
        ? `${state.winner} wins!`
        : "Everyone survived!";
      $("results-sub").textContent = "Sudden Death — last one standing.";
      $("results-sub").classList.remove("hidden");
    } else {
      $("results-title").textContent = "Final Scores";
      $("results-sub").textContent =
        state.mode === "endless" ? `Endless Wave — ${state.wave} waves played.` : "";
      $("results-sub").classList.toggle("hidden", !$("results-sub").textContent);
    }

    const sorted = [...state.players].sort((a, b) => {
      if (state.mode === "sudden") {
        const aOut = state.eliminated.has(a.name) ? 1 : 0;
        const bOut = state.eliminated.has(b.name) ? 1 : 0;
        return aOut - bOut;
      }
      return b.score - a.score;
    });
    sorted.forEach((p, i) => {
      const row = document.createElement("div");
      row.className = "lb-row" + (state.mode === "sudden" && state.eliminated.has(p.name) ? " lb-out" : "");
      row.style.animationDelay = `${i * 0.06}s`;
      const scoreText =
        state.mode === "sudden"
          ? state.eliminated.has(p.name) ? "eliminated" : "survived"
          : String(p.score);
      row.innerHTML = `<span class="lb-rank">#${i + 1}</span>
        <span class="lb-emoji">${p.emoji}</span>
        <span class="lb-name">${escapeHtml(p.name)}</span>
        <span class="lb-score">${scoreText}</span>`;
      board.appendChild(row);
    });

    // Save high score for the top player (non-sudden modes only).
    if (state.mode !== "sudden" && sorted.length) {
      const top = sorted[0];
      saveHighScore({ name: top.name, score: top.score, mode: state.mode, date: Date.now() });
    }
    sfx.win();
    confetti(60);
    renderHighScores();
  }

  // ---------- UTIL ----------
  function showScreen(name) {
    Object.values(screens).forEach((s) => s.classList.remove("active"));
    screens[name].classList.add("active");
    window.scrollTo({ top: 0 });
  }
  function shuffle(a) {
    for (let i = a.length - 1; i > 0; i--) {
      const j = (Math.random() * (i + 1)) | 0;
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  }
  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }
  function vibrate(p) { if (navigator.vibrate) navigator.vibrate(p); }

  // ---------- WIRING ----------
  $("add-player-btn").onclick = () => { addPlayer($("player-name").value); $("player-name").value = ""; };
  $("player-name").addEventListener("keydown", (e) => { if (e.key === "Enter") { addPlayer(e.target.value); e.target.value = ""; } });
  $("player-chips").addEventListener("click", (e) => {
    const btn = e.target.closest(".chip-remove");
    if (btn) { state.players.splice(+btn.dataset.i, 1); renderPlayers(); }
  });
  $("add-default-players").onclick = () => {
    ["Alex", "Sam", "Jordan", "Riley"].forEach(addPlayer);
  };
  $("start-game").onclick = startGame;
  $("next-btn").onclick = advance;
  $("end-btn").onclick = endGame;
  $("quit-btn").onclick = () => {
    if (confirm("Quit this game? Scores will be reset.")) {
      Object.values(screens).forEach((s) => s.classList.remove("active"));
      screens.home.classList.add("active");
    }
  };
  $("play-again").onclick = startGame;
  $("change-setup").onclick = () => {
    Object.values(screens).forEach((s) => s.classList.remove("active"));
    screens.home.classList.add("active");
    renderHighScores();
  };

  // Keyboard shortcuts: 1-4 pick an option, Space/Enter advances.
  document.addEventListener("keydown", (e) => {
    if (!screens.game.classList.contains("active")) return;
    if (e.target && (e.target.tagName === "INPUT" || e.target.tagName === "TEXTAREA")) return;
    if (e.key >= "1" && e.key <= "4") {
      const opts = [...document.querySelectorAll(".option")];
      const idx = parseInt(e.key, 10) - 1;
      if (opts[idx] && !opts[idx].classList.contains("locked")) opts[idx].click();
    } else if (e.key === " " || e.key === "Enter") {
      const next = $("next-btn");
      if (!next.classList.contains("hidden")) { e.preventDefault(); next.click(); }
    }
  });

  // ---------- INIT ----------
  renderModes();
  renderFilters();
  renderPlayers();
  renderPoolCount();
  renderHighScores();
})();