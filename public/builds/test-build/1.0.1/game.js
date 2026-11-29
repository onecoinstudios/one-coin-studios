/*
 * Coin Tap — a deliberately small game that exercises the required Playgama
 * Bridge steps, so the play page and the wrap-host lane can be verified
 * without a real title. Everything is saved through Bridge Storage; nothing
 * is loaded from the network.
 */
(function () {
  "use strict";

  var bridge = window.bridge;
  var STORAGE_KEYS = ["coins", "level"];
  var TAPS_PER_LEVEL = 10;
  var REWARD = 25;

  var el = {
    screen: document.getElementById("screen"),
    state: document.getElementById("state"),
    coin: document.getElementById("coin"),
    coins: document.getElementById("coins"),
    level: document.getElementById("level"),
    progress: document.getElementById("progress"),
    rewarded: document.getElementById("rewarded"),
    interstitial: document.getElementById("interstitial"),
    log: document.getElementById("log"),
  };

  var state = {
    coins: 0,
    level: 1,
    taps: 0,
    paused: false,
    audioEnabled: true,
    ready: false,
    context: null,
  };

  /* ------------------------------ helpers ------------------------------ */

  function note(label, value) {
    var li = document.createElement("li");
    var b = document.createElement("b");
    b.textContent = label;
    li.appendChild(b);
    li.appendChild(document.createTextNode(" " + value));
    el.log.appendChild(li);
  }

  function render() {
    el.coins.textContent = String(state.coins);
    el.level.textContent = "level " + state.level;
    el.progress.textContent = state.taps + " / " + TAPS_PER_LEVEL + " taps";
    el.state.textContent = state.ready
      ? (state.paused ? "paused" : "playing")
      : "starting…";
  }

  function save() {
    // One call, all changed keys, only on meaningful progress.
    return bridge.storage.set(STORAGE_KEYS, [state.coins, state.level]);
  }

  function beep() {
    if (!state.audioEnabled || state.paused) return;
    try {
      if (!state.context) {
        var Ctx = window.AudioContext || window.webkitAudioContext;
        if (!Ctx) return;
        state.context = new Ctx();
      }
      var ctx = state.context;
      var osc = ctx.createOscillator();
      var gain = ctx.createGain();
      osc.type = "triangle";
      osc.frequency.value = 620 + (state.taps % 5) * 60;
      gain.gain.value = 0.05;
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + 0.07);
    } catch (error) {
      /* audio is never allowed to break gameplay */
    }
  }

  /* ------------------------------- game -------------------------------- */

  function tap() {
    if (!state.ready || state.paused) return;

    state.coins += 1;
    state.taps += 1;
    beep();

    if (state.taps >= TAPS_PER_LEVEL) {
      state.taps = 0;
      state.level += 1;
      // Natural break: let Bridge decide whether an ad actually shows.
      bridge.advertisement.showInterstitial("level_completed");
      bridge.platform.sendMessage("level_completed", { level: state.level - 1 });
      save().catch(function () {
        note("save failed", "");
      });
    }

    render();
  }

  function grantReward() {
    state.coins += REWARD;
    render();
    save().catch(function () {});
  }

  /* ---------------------------- integration ---------------------------- */

  function hideUnsupported() {
    // Required: hide what the platform cannot do, rather than show it broken.
    if (!bridge.advertisement.isRewardedSupported) {
      el.rewarded.hidden = true;
      note("rewarded", "not supported — button hidden");
    } else {
      el.rewarded.hidden = false;
      note("rewarded", "supported");
    }

    if (!bridge.advertisement.isInterstitialSupported) {
      el.interstitial.hidden = true;
      note("interstitial", "not supported — button hidden");
    } else {
      el.interstitial.hidden = false;
      note("interstitial", "supported");
    }
  }

  function wireEvents() {
    bridge.platform.on(bridge.EVENT_NAME.PAUSE_STATE_CHANGED, function (paused) {
      state.paused = Boolean(paused);
      el.screen.classList.toggle("paused", state.paused);
      render();
    });

    bridge.platform.on(bridge.EVENT_NAME.AUDIO_STATE_CHANGED, function (enabled) {
      state.audioEnabled = Boolean(enabled);
      note("audio", state.audioEnabled ? "on" : "muted");
    });

    bridge.advertisement.on(
      bridge.EVENT_NAME.REWARDED_STATE_CHANGED,
      function (adState) {
        note("rewarded", adState);
        // Reward only in the rewarded state — never on close or failure.
        if (adState === "rewarded") grantReward();
      }
    );

    bridge.advertisement.on(
      bridge.EVENT_NAME.INTERSTITIAL_STATE_CHANGED,
      function (adState) {
        note("interstitial", adState);
      }
    );
  }

  function start() {
    if (!bridge) {
      el.state.textContent = "bridge missing";
      note("bridge", "not found — is playgama-bridge.js next to index.html?");
      return;
    }

    bridge
      .initialize()
      .then(function () {
        state.ready = true;

        // Read once, after init, and use it as the game's source language.
        note("language", bridge.platform.language);
        note("platform", bridge.platform.id);

        // Initial audio state has to be applied by hand; the event only fires
        // on later changes.
        state.audioEnabled = bridge.platform.isAudioEnabled;
        note("audio", state.audioEnabled ? "on" : "muted");
        hideUnsupported();
        wireEvents();

        // One read for every key, before gameplay is shown.
        return bridge.storage.get(STORAGE_KEYS);
      })
      .then(function (saved) {
        if (Array.isArray(saved) && saved.length === 2) {
          if (typeof saved[0] === "number" || typeof saved[0] === "string") {
            state.coins = Number(saved[0]) || 0;
          }
          if (typeof saved[1] === "number" || typeof saved[1] === "string") {
            state.level = Number(saved[1]) || 1;
          }
          note("storage", "restored " + state.coins + " coins, level " + state.level);
        } else {
          note("storage", "new player");
        }
      })
      .catch(function (error) {
        // A storage failure must not stop the game from starting.
        note("storage", "unavailable (" + (error && error.message ? error.message : "error") + ")");
      })
      .then(function () {
        render();
        // Required: only after the first playable frame is on screen.
        bridge.platform.sendMessage("game_ready");
      });
  }

  el.coin.addEventListener("click", tap);
  el.rewarded.addEventListener("click", function () {
    bridge.advertisement.showRewarded();
  });
  el.interstitial.addEventListener("click", function () {
    bridge.advertisement.showInterstitial("manual");
  });

  render();
  start();
})();
