/*
 * Lucky Nines — a ninety-second merge board.
 *
 * Tap an empty square to drop the next tile; equal neighbours merge into the
 * next step of 1 · 3 · 9 · 27 · 81 · 243. When the clock hits zero the board
 * wipes, the coins you made are banked, and the unlock track keeps the highest
 * tile you have ever reached.
 *
 * Everything persistent goes through Playgama Bridge Storage, audio and pause
 * come from Bridge, and nothing is loaded from the network.
 */
(function () {
  "use strict";

  var bridge = window.bridge;
  var LADDER = [1, 3, 9, 27, 81, 243, 729, 2187];
  var RUN_SECONDS = 90;
  var REVIVE_SECONDS = 30;
  var STORAGE_KEYS = ["coins", "best", "unlocks"];
  var MILESTONES = [9, 27, 81, 243];
  var SPAWN = [1, 1, 1, 3, 3, 9];

  var el = {
    screen: document.getElementById("screen"),
    state: document.getElementById("state"),
    coins: document.getElementById("coins"),
    clock: document.getElementById("clock"),
    best: document.getElementById("best"),
    board: document.getElementById("board"),
    next: document.getElementById("next"),
    start: document.getElementById("start"),
    revive: document.getElementById("revive"),
    track: document.getElementById("track"),
    overlay: document.getElementById("overlay"),
    overlayScore: document.getElementById("overlay-score"),
    overlayNote: document.getElementById("overlay-note"),
    again: document.getElementById("again"),
    overlayRevive: document.getElementById("overlay-revive"),
  };

  var state = {
    ready: false,
    paused: false,
    audioEnabled: true,
    running: false,
    board: new Array(16).fill(0),
    next: 1,
    coins: 0,
    best: 0,
    unlocks: 0,
    timeLeft: RUN_SECONDS,
    score: 0,
    reviveUsed: false,
    ticker: null,
    context: null,
    rewardedSupported: false,
    interstitialSupported: false,
  };

  var cells = [];

  /* ------------------------------ helpers ------------------------------ */

  function roll() {
    return SPAWN[Math.floor(Math.random() * SPAWN.length)];
  }

  function highest() {
    return state.board.reduce(function (top, value) {
      return value > top ? value : top;
    }, 1);
  }

  function unlocksFor(best) {
    return MILESTONES.filter(function (value) {
      return best >= value;
    }).length;
  }

  function formatClock(seconds) {
    var safe = Math.max(0, seconds);
    var minutes = Math.floor(safe / 60);
    var rest = safe % 60;
    return minutes + ":" + (rest < 10 ? "0" : "") + rest;
  }

  function tone(value) {
    if (!state.audioEnabled || state.paused) return;
    try {
      if (!state.context) {
        var Ctx = window.AudioContext || window.webkitAudioContext;
        if (!Ctx) return;
        state.context = new Ctx();
      }
      var ctx = state.context;
      if (ctx.state === "suspended") ctx.resume();
      var osc = ctx.createOscillator();
      var gain = ctx.createGain();
      osc.type = "triangle";
      osc.frequency.value = 320 + LADDER.indexOf(value) * 90;
      gain.gain.value = 0.05;
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + 0.08);
    } catch (error) {
      /* audio is never allowed to break the board */
    }
  }

  function save() {
    if (!bridge) return Promise.resolve();
    return bridge.storage.set(STORAGE_KEYS, [state.coins, state.best, state.unlocks]);
  }

  /* ------------------------------ render ------------------------------- */

  function paintCell(index) {
    var value = state.board[index];
    var cell = cells[index];
    cell.textContent = value ? String(value) : "";
    cell.className = "cell" + (value ? " filled v-" + value : "");
    cell.setAttribute("aria-label", value ? "Tile " + value : "Empty square");
    if (value) cell.classList.add("merged");
  }

  function render() {
    for (var i = 0; i < state.board.length; i += 1) paintCell(i);
    window.setTimeout(function () {
      for (var j = 0; j < cells.length; j += 1) cells[j].classList.remove("merged");
    }, 200);

    el.next.textContent = String(state.next);
    el.coins.textContent = String(state.coins + state.score);
    el.best.textContent = String(Math.max(state.best, highest()));
    el.clock.textContent = formatClock(state.timeLeft);
    el.clock.classList.toggle("low", state.running && state.timeLeft <= 15);
    el.state.textContent = state.ready ? (state.paused ? "paused" : state.running ? "playing" : "ready") : "starting…";

    var track = el.track.children;
    for (var k = 0; k < track.length; k += 1) {
      track[k].classList.toggle("done", state.best >= MILESTONES[k]);
    }

    el.start.hidden = state.running;
    var canRevive = state.reviveSupported && !state.reviveUsed && !state.running;
    el.revive.hidden = !canRevive || state.running;
    el.overlayRevive.hidden = !canRevive;
    el.screen.classList.toggle("paused", state.paused);
  }

  /* ------------------------------- board ------------------------------- */

  function findPair() {
    for (var i = 0; i < 16; i += 1) {
      var value = state.board[i];
      if (!value) continue;
      var row = Math.floor(i / 4);
      var col = i % 4;
      if (col < 3 && state.board[i + 1] === value) return [i, i + 1];
      if (row < 3 && state.board[i + 4] === value) return [i, i + 4];
    }
    return null;
  }

  function mergeAll() {
    var pair = findPair();
    while (pair) {
      var from = pair[0];
      var to = pair[1];
      var merged = state.board[from] * 3;
      state.board[from] = 0;
      state.board[to] = merged;
      state.score += merged / 3;
      tone(merged);
      pair = findPair();
    }
  }

  function place(index) {
    if (!state.ready || state.paused || !state.running) return;
    if (state.board[index]) return;
    state.board[index] = state.next;
    state.next = roll();
    mergeAll();
    render();
  }

  /* -------------------------------- run -------------------------------- */

  function stopClock() {
    if (state.ticker) {
      window.clearInterval(state.ticker);
      state.ticker = null;
    }
  }

  function startClock() {
    stopClock();
    state.ticker = window.setInterval(function () {
      if (!state.running || state.paused) return;
      state.timeLeft -= 1;
      if (state.timeLeft <= 0) {
        state.timeLeft = 0;
        endRun();
      }
      render();
    }, 1000);
  }

  function startRun() {
    state.board = new Array(16).fill(0);
    state.score = 0;
    state.timeLeft = RUN_SECONDS;
    state.reviveUsed = false;
    state.running = true;
    state.next = roll();
    el.overlay.classList.remove("show");
    startClock();
    render();
  }

  function endRun() {
    stopClock();
    state.running = false;
    state.coins += state.score;
    state.best = Math.max(state.best, highest());
    state.unlocks = unlocksFor(state.best);
    state.score = 0;
    save().catch(function () {});
    el.overlayScore.textContent = String(state.coins);
    el.overlayNote.textContent =
      state.unlocks > 0
        ? "Board wiped. " + state.unlocks + " of 4 unlocks reached."
        : "Board wiped. Merge to nine to start the unlock track.";
    el.overlay.classList.add("show");
    render();
    if (state.interstitialSupported) {
      try {
        bridge.advertisement.showInterstitial("run_over");
      } catch (error) {
        /* an ad failure must not hide the result */
      }
    }
  }

  function revive() {
    if (state.reviveUsed || state.running) return;
    state.reviveUsed = true;
    state.running = true;
    state.timeLeft = REVIVE_SECONDS;
    el.overlay.classList.remove("show");
    startClock();
    render();
  }

  /* ---------------------------- integration ---------------------------- */

  function hideUnsupported() {
    if (!bridge) return;
    state.rewardedSupported = Boolean(bridge.advertisement.isRewardedSupported);
    state.interstitialSupported = Boolean(bridge.advertisement.isInterstitialSupported);
    if (!state.rewardedSupported) {
      el.revive.hidden = true;
      el.overlayRevive.hidden = true;
    }
  }

  function wireEvents() {
    bridge.platform.on(bridge.EVENT_NAME.PAUSE_STATE_CHANGED, function (paused) {
      state.paused = Boolean(paused);
      render();
    });

    bridge.platform.on(bridge.EVENT_NAME.AUDIO_STATE_CHANGED, function (enabled) {
      state.audioEnabled = Boolean(enabled);
    });

    bridge.advertisement.on(bridge.EVENT_NAME.REWARDED_STATE_CHANGED, function (adState) {
      // Pay out only in the rewarded state — never on close or failure.
      if (adState === "rewarded") revive();
    });
  }

  function boot() {
    for (var i = 0; i < 16; i += 1) {
      var cell = document.createElement("button");
      cell.type = "button";
      cell.className = "cell";
      cell.setAttribute("role", "gridcell");
      cell.setAttribute("aria-label", "Empty square");
      (function (index) {
        cell.addEventListener("click", function () {
          place(index);
        });
      })(i);
      el.board.appendChild(cell);
      cells.push(cell);
    }

    for (var m = 0; m < MILESTONES.length; m += 1) {
      var step = document.createElement("span");
      step.textContent = String(MILESTONES[m]);
      el.track.appendChild(step);
    }

    el.start.addEventListener("click", startRun);
    el.again.addEventListener("click", startRun);
    el.revive.addEventListener("click", function () {
      bridge.advertisement.showRewarded("revive");
    });
    el.overlayRevive.addEventListener("click", function () {
      bridge.advertisement.showRewarded("revive");
    });

    if (!bridge) {
      el.state.textContent = "bridge missing";
      render();
      return;
    }

    bridge
      .initialize()
      .then(function () {
        state.ready = true;
        state.audioEnabled = bridge.platform.isAudioEnabled;
        hideUnsupported();
        wireEvents();
        return bridge.storage.get(STORAGE_KEYS);
      })
      .then(function (saved) {
        if (Array.isArray(saved) && saved.length === 3) {
          state.coins = Number(saved[0]) || 0;
          state.best = Number(saved[1]) || 0;
          state.unlocks = Number(saved[2]) || unlocksFor(state.best);
        }
      })
      .catch(function () {
        /* a storage failure must not stop the board */
      })
      .then(function () {
        state.next = roll();
        render();
        // Required: only after the first playable frame is on screen.
        bridge.platform.sendMessage("game_ready");
      });
  }

  boot();
})();
