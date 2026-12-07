/**
 * JARVIS AI Assistant HUD Module — Sera Business Hub (সেরা বিজনেস হাব)
 *
 * Modular Vanilla JavaScript controller providing:
 * 1. Futuristic Dark-Glassmorphism HUD Overlay & Floating Launcher
 * 2. Web Audio API Audio-Reactive Central Orb (`idle` / `listening` / `thinking` / `speaking`)
 * 3. Web Speech API (`SpeechRecognition` bn-BD / en-US + live interim transcript + `speechSynthesis`)
 * 4. Bidirectional Sync with Sera Business Hub (`window.SeraJarvisBridge`) & Action Execution Log
 * 5. Auto-Logout / Screen-Lock Countdown Timer with Cancel Option & Lock Screen Overlay
 */
(function () {
  "use strict";

  const $ = (id) => document.getElementById(id);

  // Quick-command definitions (Bengali & English natural voice/text templates)
  const QUICK_COMMANDS = [
    {
      labelKey: "jarvisCmdMouse",
      icon: "fa-computer-mouse",
      bn: "নতুন প্রোডাক্ট যোগ করো: মাউস, দাম ৩৫০ টাকা, স্টক ২০টি",
      en: "Add new product: Mouse, price 350 taka, stock 20"
    },
    {
      labelKey: "jarvisCmdPrintCopy",
      icon: "fa-print",
      bn: "আজকে ৫০টা প্রিন্ট আর ২০টা ফটোকপি হয়েছে, হিসাব লেখো",
      en: "Log 50 document prints and 20 photocopies today"
    },
    {
      labelKey: "jarvisCmdDueCheck",
      icon: "fa-book-open",
      bn: "বাকি খাতায় কার কত টাকা বাকি আছে দেখাও",
      en: "Check all unpaid customer due balances"
    },
    {
      labelKey: "jarvisCmdWallet",
      icon: "fa-wallet",
      bn: "বিকাশ ও নগদের বর্তমান ব্যালেন্স ও আজকের কমিশন দেখাও",
      en: "Show current bKash and Nagad balance and today commission"
    },
    {
      labelKey: "jarvisCmdProfit",
      icon: "fa-chart-pie",
      bn: "আজকের বিক্রি, লাভ-ক্ষতি ও কম স্টকের সারসংক্ষেপ দাও",
      en: "Generate today's sales, profit-loss and low-stock summary"
    },
    {
      labelKey: "jarvisCmdClosePopups",
      icon: "fa-window-restore",
      bn: "সকল খোলা পপআপ বন্ধ করো",
      en: "Close all open popups"
    },
    {
      labelKey: "jarvisCmdLockTimer",
      icon: "fa-shield-halved",
      bn: "১ মিনিট পর স্ক্রিন লক চালু করো",
      en: "Schedule screen lock in 60 seconds"
    },
    {
      labelKey: "jarvisCmdVision",
      icon: "fa-camera-retro",
      bn: "ক্যামেরা চালু করো অথবা স্ক্রিন দেখে বিশ্লেষণ করো",
      en: "Open camera or analyze current screen"
    }
  ];

  // Runtime state
  let bridge = null;
  let hudState = "idle"; // idle | standby | listening | thinking | speaking | locked
  let speechLang = localStorage.getItem("sera-jarvis-speech-lang") || "";
  let recognition = null;
  let activeVoiceTargetInput = null;
  let activeVoiceButton = null;
  let actionLogs = [];

  // Always-On Background Standby, Wake Word & Detached Floating Window (Outside App)
  let alwaysOnEnabled = false;
  try {
    alwaysOnEnabled = localStorage.getItem("sera-jarvis-always-on") === "1";
  } catch {}
  let wakeRecognition = null;
  let wakeRestartTimer = null;
  let wakeArmedUntil = 0;
  let lastWakeSig = "";
  let lastWakeAt = 0;
  let wakeLockSentinel = null;
  let keepAliveAudioCtx = null;
  let keepAliveSource = null;
  let keepAliveGain = null;
  let pipWindow = null;
  let isSpeakingNow = false;
  const jarvisChannel = typeof BroadcastChannel === "function" ? new BroadcastChannel("sera-jarvis-channel") : null;

  // Audio-reactive analyzer handles
  let micStream = null;
  let audioCtx = null;
  let analyserNode = null;
  let audioDataArray = null;
  let audioRafId = null;
  let speakingPulseTimer = null;

  // Live Vision state (Camera & PC/Mobile Screen)
  let visionStream = null;
  let visionMode = ""; // "camera" | "screen" | ""
  let cameraFacing = "environment"; // "environment" (rear) | "user" (front)

  // Security timer state (auto-logout / screen lock)
  let securityTimerInterval = null;
  let securityTargetMs = 0;
  let securityMode = ""; // "lock" | "logout"
  let lockClockInterval = null;

  function getLang() {
    if (speechLang === "en-US" || speechLang === "bn-BD") return speechLang;
    return bridge?.getLanguage?.() === "en" ? "en-US" : "bn-BD";
  }

  function isEn() {
    return (bridge?.getLanguage?.() || (getLang() === "en-US" ? "en" : "bn")) === "en";
  }

  function tr(key, fallbackBn, fallbackEn) {
    const val = bridge?.t?.(key);
    if (val && val !== key) return val;
    return isEn() ? fallbackEn : fallbackBn;
  }

  function getStatusLabel(state) {
    const statusMap = {
      idle: tr("jarvisStateIdle", "প্রস্তুত", "Ready"),
      standby: tr("jarvisStateStandby", "সবসময় অ্যাক্টিভ (জার্ভিস বলুন)", "Always Active (Say Jarvis)"),
      listening: tr("jarvisStateListening", "শুনছি...", "Listening..."),
      thinking: tr("jarvisStateThinking", "বিশ্লেষণ করছি...", "Thinking..."),
      speaking: tr("jarvisStateSpeaking", "উত্তর বলছি...", "Speaking..."),
      locked: tr("jarvisStateLocked", "স্ক্রিন লকড", "Screen Locked")
    };
    return statusMap[state] || statusMap.idle;
  }

  /**
   * Update visual HUD & Orb state across overlay, orb, launcher, and floating PiP window
   */
  function setState(nextState) {
    const allowed = new Set(["idle", "standby", "listening", "thinking", "speaking", "locked"]);
    let normalized = allowed.has(nextState) ? nextState : "idle";
    if (normalized === "idle" && alwaysOnEnabled) normalized = "standby";
    hudState = normalized;

    const overlay = $("jarvis-hud-overlay");
    const orb = $("jarvis-orb");
    const launcher = $("jarvis-hud-launcher");
    const statusText = $("jarvis-hud-status-text");

    if (overlay) overlay.dataset.state = hudState;
    if (orb) orb.dataset.state = hudState;
    if (launcher) {
      launcher.dataset.state = hudState;
      launcher.dataset.alwaysOn = alwaysOnEnabled ? "true" : "false";
    }

    const labelText = getStatusLabel(hudState);
    if (statusText) statusText.textContent = labelText;

    if (pipWindow && !pipWindow.closed) {
      const pipStatus = pipWindow.document.getElementById("jarvis-pip-status");
      if (pipStatus) pipStatus.textContent = labelText;
    }

    if (hudState !== "listening" && hudState !== "speaking") {
      setOrbLevel(0);
    }
  }

  function setOrbLevel(level) {
    const clamped = Math.max(0, Math.min(1, Number(level) || 0));
    const orb = $("jarvis-orb");
    const launcher = $("jarvis-hud-launcher");
    if (orb) orb.style.setProperty("--jarvis-audio-level", clamped.toFixed(3));
    if (launcher) launcher.style.setProperty("--jarvis-audio-level", clamped.toFixed(3));
  }

  /**
   * Start Web Audio API microphone analyzer for audio-reactive orb pulsing.
   * Silently skips if microphone analyzer is unavailable or denied.
   */
  async function startAudioReactiveMic() {
    if (!navigator.mediaDevices?.getUserMedia) return;
    try {
      const AudioContextCtor = window.AudioContext || window.webkitAudioContext;
      if (!AudioContextCtor) return;
      micStream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true }
      });
      audioCtx = new AudioContextCtor();
      const source = audioCtx.createMediaStreamSource(micStream);
      analyserNode = audioCtx.createAnalyser();
      analyserNode.fftSize = 128;
      source.connect(analyserNode);
      audioDataArray = new Uint8Array(analyserNode.frequencyBinCount);

      const sampleFrame = () => {
        if (!analyserNode || hudState !== "listening") return;
        analyserNode.getByteFrequencyData(audioDataArray);
        let sum = 0;
        for (let i = 0; i < audioDataArray.length; i++) sum += audioDataArray[i];
        const avg = audioDataArray.length ? sum / audioDataArray.length : 0;
        const normalized = Math.min(1, Math.max(0.08, avg / 90));
        setOrbLevel(normalized);
        audioRafId = window.requestAnimationFrame(sampleFrame);
      };
      audioRafId = window.requestAnimationFrame(sampleFrame);
    } catch {
      // Optional visual meter only; SpeechRecognition handles voice capture independently.
    }
  }

  function stopAudioReactiveMic() {
    if (audioRafId) {
      window.cancelAnimationFrame(audioRafId);
      audioRafId = null;
    }
    if (micStream) {
      micStream.getTracks().forEach((track) => track.stop());
      micStream = null;
    }
    if (audioCtx) {
      try {
        audioCtx.close();
      } catch {}
      audioCtx = null;
    }
    analyserNode = null;
    audioDataArray = null;
    if (hudState !== "speaking") setOrbLevel(0);
  }

  function startSpeakingPulse() {
    stopSpeakingPulse();
    let phase = 0;
    speakingPulseTimer = window.setInterval(() => {
      if (hudState !== "speaking") {
        stopSpeakingPulse();
        return;
      }
      phase += 0.45;
      const lvl = 0.35 + Math.abs(Math.sin(phase)) * 0.55;
      setOrbLevel(lvl);
    }, 80);
  }

  function stopSpeakingPulse() {
    if (speakingPulseTimer) {
      window.clearInterval(speakingPulseTimer);
      speakingPulseTimer = null;
    }
    if (hudState !== "listening") setOrbLevel(0);
  }

  /**
   * Sanitize markdown/formatting symbols so Web Speech synthesis reads cleanly
   */
  function cleanSpeechText(raw) {
    return String(raw || "")
      .replace(/```[\s\S]*?```/g, " ")
      .replace(/[*_`#>~]/g, " ")
      .replace(/৳\s*/g, isEn() ? "taka " : "টাকা ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 800);
  }

  function pickVoice(targetLang) {
    const voices = window.speechSynthesis?.getVoices?.() || [];
    if (!voices.length) return null;
    const prefix = targetLang.slice(0, 2).toLowerCase();
    return (
      voices.find((v) => String(v.lang || "").toLowerCase() === targetLang.toLowerCase()) ||
      voices.find((v) => String(v.lang || "").toLowerCase().startsWith(prefix)) ||
      null
    );
  }

  function speak(text, opts = {}) {
    const allow = Boolean(opts.force || bridge?.isVoiceEnabled?.());
    if (!allow || !window.speechSynthesis || !text) {
      if (hudState === "speaking" || hudState === "thinking") setState("idle");
      return;
    }
    const clean = cleanSpeechText(text);
    if (!clean) {
      setState("idle");
      return;
    }
    try {
      window.speechSynthesis.cancel();
      const utter = new SpeechSynthesisUtterance(clean);
      const targetLang = /[\u0980-\u09FF]/.test(clean) ? "bn-BD" : getLang();
      utter.lang = targetLang;
      utter.rate = 1.0;
      const chosenVoice = pickVoice(targetLang);
      if (chosenVoice) utter.voice = chosenVoice;

      utter.onstart = () => {
        isSpeakingNow = true;
        pauseWakeListener();
        setState("speaking");
        startSpeakingPulse();
      };
      utter.onend = () => {
        isSpeakingNow = false;
        stopSpeakingPulse();
        if (hudState === "speaking") setState("idle");
        if (alwaysOnEnabled) window.setTimeout(ensureWakeListener, 450);
      };
      utter.onerror = () => {
        isSpeakingNow = false;
        stopSpeakingPulse();
        if (hudState === "speaking") setState("idle");
        if (alwaysOnEnabled) window.setTimeout(ensureWakeListener, 450);
      };
      window.speechSynthesis.speak(utter);
    } catch {
      isSpeakingNow = false;
      stopSpeakingPulse();
      setState("idle");
    }
  }

  function setTranscriptText(text, isInterim = false) {
    const box = $("jarvis-live-transcript");
    if (!box) return;
    if (!text) {
      box.textContent = tr(
        "jarvisTranscriptPlaceholder",
        "মাইক বাটনে চাপ দিয়ে বাংলা, বাংলিশ বা ইংরেজিতে বলুন...",
        "Press the mic button and speak in Bengali, Banglish, or English..."
      );
      box.classList.add("is-placeholder");
      box.classList.remove("is-interim");
      return;
    }
    box.textContent = text;
    box.classList.remove("is-placeholder");
    box.classList.toggle("is-interim", Boolean(isInterim));
  }

  function toggleVoiceCapture(opts = {}) {
    const SpeechRecognitionCtor = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRecognitionCtor) {
      window.showAppToast?.(
        tr(
          "jarvisVoiceUnsupported",
          "এই ব্রাউজারে ভয়েস ইনপুট সমর্থিত নয়।",
          "Voice input is not supported in this browser."
        ),
        "error",
        4000
      );
      return;
    }

    if (recognition) {
      try {
        recognition.stop();
      } catch {}
      return;
    }

    activeVoiceTargetInput = opts.targetInput || $("jarvis-hud-input") || $("jarvis-input");
    activeVoiceButton = opts.button || $("jarvis-hud-mic-btn");

    try {
      window.speechSynthesis?.cancel();
    } catch {}
    pauseWakeListener();

    const rec = new SpeechRecognitionCtor();
    rec.lang = getLang();
    rec.interimResults = true;
    rec.maxAlternatives = 1;
    rec.continuous = false;
    recognition = rec;

    let finalTranscript = "";

    setState("listening");
    setTranscriptText(
      getLang() === "en-US" ? "Listening for command..." : "আপনার নির্দেশ শোনার জন্য প্রস্তুত...",
      true
    );
    $("jarvis-hud-mic-btn")?.classList.add("jarvis-mic-active");
    $("jarvis-mic-btn")?.classList.add("jarvis-mic-active");
    activeVoiceButton?.classList.add("jarvis-mic-active");
    startAudioReactiveMic();

    rec.onresult = (event) => {
      let interim = "";
      for (let i = event.resultIndex; i < event.results.length; i++) {
        const chunk = String(event.results[i]?.[0]?.transcript || "");
        if (event.results[i].isFinal) finalTranscript += chunk + " ";
        else interim += chunk;
      }
      const display = (finalTranscript + interim).trim();
      if (display) {
        setTranscriptText(display, Boolean(interim));
        if (activeVoiceTargetInput) activeVoiceTargetInput.value = display;
      }
    };

    rec.onerror = (event) => {
      stopAudioReactiveMic();
      recognition = null;
      $("jarvis-hud-mic-btn")?.classList.remove("jarvis-mic-active");
      $("jarvis-mic-btn")?.classList.remove("jarvis-mic-active");
      activeVoiceButton?.classList.remove("jarvis-mic-active");
      if (hudState === "listening") setState("idle");
      if (event?.error === "not-allowed") {
        window.showAppToast?.(
          isEn()
            ? "Microphone permission denied. Please allow microphone access."
            : "মাইক্রোফোন অনুমতি পাওয়া যায়নি। ব্রাউজার সেটিংস থেকে মাইক অনুমতি দিন।",
          "warning",
          4200
        );
      } else if (alwaysOnEnabled) {
        window.setTimeout(ensureWakeListener, 500);
      }
    };

    rec.onend = () => {
      stopAudioReactiveMic();
      recognition = null;
      $("jarvis-hud-mic-btn")?.classList.remove("jarvis-mic-active");
      $("jarvis-mic-btn")?.classList.remove("jarvis-mic-active");
      activeVoiceButton?.classList.remove("jarvis-mic-active");

      const committed = (finalTranscript || activeVoiceTargetInput?.value || "").trim();
      if (committed && bridge?.sendMessage && !bridge?.isSending?.()) {
        setTranscriptText(committed, false);
        bridge.sendMessage(committed, { forceVoice: true });
      } else if (hudState === "listening") {
        setState("idle");
      }
      if (alwaysOnEnabled && !isSpeakingNow) {
        window.setTimeout(ensureWakeListener, 550);
      }
    };

    try {
      rec.start();
    } catch {
      recognition = null;
      stopAudioReactiveMic();
      setState("idle");
    }
  }

  /**
   * Append a business automation result row to the HUD Action Log
   */
  function logAction(entry) {
    if (!entry) return;
    actionLogs.unshift({
      ok: Boolean(entry.ok),
      name: String(entry.name || "action"),
      text: String(entry.text || ""),
      time: new Date().toLocaleTimeString(isEn() ? "en-US" : "bn-BD", {
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit"
      })
    });
    if (actionLogs.length > 25) actionLogs = actionLogs.slice(0, 25);
    renderActionLog();
  }

  function renderActionLog() {
    const list = $("jarvis-action-log");
    if (!list) return;
    list.replaceChildren();
    if (!actionLogs.length) {
      const empty = document.createElement("div");
      empty.className = "jarvis-action-empty";
      empty.textContent = tr(
        "jarvisActionLogEmpty",
        "এখনো কোনো অ্যাকশন চালানো হয়নি।",
        "No workspace actions executed yet."
      );
      list.appendChild(empty);
      return;
    }
    actionLogs.slice(0, 12).forEach((item) => {
      const row = document.createElement("div");
      row.className = `jarvis-action-entry ${item.ok ? "is-ok" : "is-fail"}`;
      const icon = document.createElement("i");
      icon.className = item.ok ? "fa-solid fa-circle-check" : "fa-solid fa-triangle-exclamation";
      const copy = document.createElement("div");
      copy.className = "jarvis-action-copy";
      const msg = document.createElement("span");
      msg.textContent = item.text;
      const meta = document.createElement("small");
      meta.textContent = `${item.name} · ${item.time}`;
      copy.append(msg, meta);
      row.append(icon, copy);
      list.appendChild(row);
    });
  }

  /**
   * Render Quick Command Chips inside the HUD Command Center
   */
  function renderQuickChips() {
    const container = $("jarvis-hud-chips");
    if (!container) return;
    container.replaceChildren();
    QUICK_COMMANDS.forEach((cmd) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "jarvis-hud-chip";
      const icon = document.createElement("i");
      icon.className = `fa-solid ${cmd.icon}`;
      const label = document.createElement("span");
      label.textContent = tr(cmd.labelKey, cmd.bn, cmd.en);
      btn.append(icon, label);
      btn.addEventListener("click", () => {
        const prompt = isEn() ? cmd.en : cmd.bn;
        setTranscriptText(prompt, false);
        bridge?.sendMessage?.(prompt);
      });
      container.appendChild(btn);
    });
  }

  /**
   * Render live business telemetry metrics inside the HUD bar
   */
  function syncLiveMetrics(pills) {
    const bar = $("jarvis-hud-metrics");
    if (!bar) return;
    const list = Array.isArray(pills) ? pills : bridge?.getLiveMetrics?.() || [];
    bar.replaceChildren();
    list.forEach((p) => {
      const card = document.createElement("div");
      card.className = "jarvis-hud-metric";
      const lbl = document.createElement("span");
      lbl.textContent = p.label;
      const val = document.createElement("strong");
      val.textContent = p.value;
      card.append(lbl, val);
      bar.appendChild(card);
    });
  }

  /**
   * Render synchronized chat stream inside #jarvis-hud-messages
   */
  function syncMessages(history) {
    const box = $("jarvis-hud-messages");
    if (!box) return;
    const items = Array.isArray(history) ? history : bridge?.getHistory?.() || [];
    box.replaceChildren();

    if (!items.length) {
      const welcome = document.createElement("article");
      welcome.className = "jarvis-hud-msg is-bot";
      const body = document.createElement("div");
      body.className = "jarvis-msg-body";
      const txt = tr(
        "jarvisWelcome",
        "হ্যালো! আমি JARVIS — আপনার ব্যবসার স্মার্ট AI কো-পাইলট। ভয়েস বা টেক্সটে আপনার নির্দেশ বলুন।",
        "Hello! I am JARVIS — your flagship AI Co-Pilot in Sera Business Hub."
      );
      if (bridge?.formatReplyDom) bridge.formatReplyDom(body, txt);
      else body.textContent = txt;
      welcome.appendChild(body);
      box.appendChild(welcome);
      return;
    }

    items.forEach((msg) => {
      const card = document.createElement("article");
      card.className = `jarvis-hud-msg ${msg.role === "user" ? "is-user" : `is-bot${msg.isError ? " is-error" : ""}`}`;
      const meta = document.createElement("div");
      meta.className = "jarvis-hud-msg-meta";
      meta.textContent = msg.role === "user" ? tr("jarvisYou", "আপনি", "You") : "JARVIS";
      const body = document.createElement("div");
      body.className = "jarvis-msg-body";
      if (msg.role === "user") {
        body.textContent = msg.attachmentName ? `📎 ${msg.attachmentName}\n${msg.text}` : msg.text;
      } else if (bridge?.formatReplyDom) {
        bridge.formatReplyDom(body, msg.text);
      } else {
        body.textContent = msg.text;
      }
      card.append(meta, body);
      if (bridge?.appendActionResultsBox && Array.isArray(msg.actionResults) && msg.actionResults.length) {
        bridge.appendActionResultsBox(card, msg.actionResults);
      }
      box.appendChild(card);
    });
    box.scrollTop = box.scrollHeight;
    syncPipMessages(items);
  }

  function syncVoiceToggle(on) {
    const btn = $("jarvis-hud-voice-btn");
    if (!btn) return;
    btn.classList.toggle("is-active", Boolean(on));
    btn.setAttribute("aria-pressed", on ? "true" : "false");
    const label = btn.querySelector("span");
    if (label) label.textContent = on ? tr("jarvisVoiceOn", "ভয়েস চালু", "Voice On") : tr("jarvisVoiceOff", "ভয়েস বন্ধ", "Voice Off");
  }

  function syncSearchToggle(on) {
    const btn = $("jarvis-hud-search-btn");
    if (!btn) return;
    btn.classList.toggle("is-active", Boolean(on));
    btn.setAttribute("aria-pressed", on ? "true" : "false");
  }

  function openHud() {
    const overlay = $("jarvis-hud-overlay");
    if (!overlay) return;
    overlay.hidden = false;
    overlay.classList.add("is-open");
    syncLiveMetrics();
    syncMessages();
    renderQuickChips();
    renderActionLog();
    syncVoiceToggle(Boolean(bridge?.isVoiceEnabled?.()));
    syncSearchToggle(Boolean(bridge?.isSearchEnabled?.()));
    $("jarvis-hud-input")?.focus();
  }

  function closeHud() {
    const overlay = $("jarvis-hud-overlay");
    if (!overlay) return;
    overlay.classList.remove("is-open");
    overlay.hidden = true;
  }

  function toggleHud() {
    const overlay = $("jarvis-hud-overlay");
    if (!overlay || overlay.hidden) openHud();
    else closeHud();
  }

  /**
   * Security countdown & Screen Lock controller (with Cancel option)
   */
  function updateTimerBanner() {
    const banner = $("jarvis-timer-banner");
    const textEl = $("jarvis-timer-text");
    if (!banner || !textEl) return;

    const remainingMs = Math.max(0, securityTargetMs - Date.now());
    const secs = Math.ceil(remainingMs / 1000);
    const mm = String(Math.floor(secs / 60)).padStart(2, "0");
    const ss = String(secs % 60).padStart(2, "0");

    if (securityMode === "logout") {
      textEl.textContent = isEn()
        ? `Auto-logout in ${mm}:${ss}`
        : `${mm}:${ss} পর অটো-লগআউট হবে`;
    } else {
      textEl.textContent = isEn()
        ? `Screen lock in ${mm}:${ss}`
        : `${mm}:${ss} পর স্ক্রিন লক হবে`;
    }
    banner.hidden = false;

    if (remainingMs <= 0) {
      const modeToRun = securityMode;
      cancelSecurityTimer(true);
      if (modeToRun === "logout") {
        bridge?.triggerLogout?.();
      } else {
        activateLockScreen();
      }
    }
  }

  function cancelSecurityTimer(silent = false) {
    if (securityTimerInterval) {
      window.clearInterval(securityTimerInterval);
      securityTimerInterval = null;
    }
    securityTargetMs = 0;
    securityMode = "";
    const banner = $("jarvis-timer-banner");
    if (banner) banner.hidden = true;
    if (!silent) {
      const msg = isEn() ? "Scheduled timer cancelled." : "নির্ধারিত টাইমার বাতিল করা হয়েছে।";
      logAction({ ok: true, name: "manageSecurityTimer", text: msg });
      window.showAppToast?.(msg, "info", 3000);
    }
  }

  function scheduleSecurityTimer(mode, delaySeconds) {
    const clampedSec = Math.max(5, Math.min(3600, Math.floor(Number(delaySeconds) || 60)));
    cancelSecurityTimer(true);
    securityMode = mode === "logout" ? "logout" : "lock";
    securityTargetMs = Date.now() + clampedSec * 1000;
    updateTimerBanner();
    securityTimerInterval = window.setInterval(updateTimerBanner, 250);
    return isEn()
      ? `Scheduled ${securityMode === "logout" ? "auto-logout" : "screen lock"} in ${clampedSec}s`
      : `${clampedSec} সেকেন্ড পর ${securityMode === "logout" ? "অটো-লগআউট" : "স্ক্রিন লক"} নির্ধারিত হয়েছে`;
  }

  function syncAttachment(attachment) {
    const chip = $("jarvis-hud-file-chip");
    const nameEl = $("jarvis-hud-file-name");
    if (!chip || !nameEl) return;
    if (!attachment || !attachment.name) {
      chip.hidden = true;
      nameEl.textContent = "";
      return;
    }
    chip.hidden = false;
    nameEl.textContent = attachment.name;
  }

  /**
   * Live Vision Controller (PC & Mobile Camera + Screen Share / App Screen Snapshot)
   */
  function updateVisionUi() {
    const active = Boolean(visionStream && visionMode);
    const isCam = active && visionMode === "camera";
    const isScreen = active && visionMode === "screen";

    [$("jarvis-hud-camera-btn"), $("jarvis-camera-btn")].forEach((btn) => {
      if (!btn) return;
      btn.classList.toggle("is-active", isCam);
      btn.classList.toggle("jarvis-toggle-active", isCam);
      btn.setAttribute("aria-pressed", isCam ? "true" : "false");
    });
    [$("jarvis-hud-screen-btn"), $("jarvis-screen-btn")].forEach((btn) => {
      if (!btn) return;
      btn.classList.toggle("is-active", isScreen);
      btn.classList.toggle("jarvis-toggle-active", isScreen);
      btn.setAttribute("aria-pressed", isScreen ? "true" : "false");
    });

    const labelText = isCam
      ? (isEn() ? "Live Camera Feed (Auto-captures on send)" : "লাইভ ক্যামেরা ফিড (মেসেজে ফ্রেম যাবে)")
      : (isEn() ? "Live Screen Feed (Auto-captures on send)" : "লাইভ স্ক্রিন ফিড (মেসেজে ফ্রেম যাবে)");

    [
      { dock: $("jarvis-hud-vision-dock"), video: $("jarvis-hud-vision-video"), label: $("jarvis-hud-vision-label"), flip: $("jarvis-hud-cam-flip-btn") },
      { dock: $("jarvis-page-vision-dock"), video: $("jarvis-page-vision-video"), label: $("jarvis-page-vision-label"), flip: $("jarvis-page-cam-flip-btn") }
    ].forEach(({ dock, video, label, flip }) => {
      if (dock) dock.hidden = !active;
      if (label && active) label.textContent = labelText;
      if (flip) flip.hidden = !isCam;
      if (video) {
        if (active && visionStream) {
          if (video.srcObject !== visionStream) video.srcObject = visionStream;
          video.play?.().catch(() => {});
        } else {
          video.srcObject = null;
        }
      }
    });
  }

  function stopVision(silent = false) {
    if (visionStream) {
      visionStream.getTracks().forEach((track) => {
        try {
          track.stop();
        } catch {}
      });
      visionStream = null;
    }
    const prevMode = visionMode;
    visionMode = "";
    updateVisionUi();
    if (!silent && prevMode) {
      const msg = prevMode === "camera"
        ? (isEn() ? "Camera feed stopped." : "ক্যামেরা বন্ধ করা হয়েছে।")
        : (isEn() ? "Screen sharing stopped." : "স্ক্রিন শেয়ার বন্ধ করা হয়েছে।");
      logAction({ ok: true, name: "controlVision", text: msg });
    }
  }

  async function startCamera(requestedFacing) {
    if (!navigator.mediaDevices?.getUserMedia) {
      const msg = isEn()
        ? "Camera API is unavailable in this browser or context."
        : "এই ব্রাউজারে ক্যামেরা অ্যাক্সেস সমর্থিত নয় (HTTPS প্রয়োজন)।";
      window.showAppToast?.(msg, "error", 4200);
      return msg;
    }
    if (requestedFacing === "user" || requestedFacing === "environment") {
      cameraFacing = requestedFacing;
    }
    stopVision(true);
    try {
      let stream = null;
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: cameraFacing }, width: { ideal: 1280 }, height: { ideal: 720 } },
          audio: false
        });
      } catch {
        stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
      }
      visionStream = stream;
      visionMode = "camera";
      stream.getVideoTracks().forEach((track) => {
        track.addEventListener("ended", () => stopVision(true));
      });
      updateVisionUi();
      const msg = isEn()
        ? `Live camera started (${cameraFacing === "user" ? "front" : "rear"}).`
        : `লাইভ ক্যামেরা চালু হয়েছে (${cameraFacing === "user" ? "ফ্রন্ট" : "ব্যাক"})।`;
      logAction({ ok: true, name: "controlVision", text: msg });
      return msg;
    } catch (err) {
      stopVision(true);
      const denied = err?.name === "NotAllowedError" || err?.name === "PermissionDeniedError";
      const msg = denied
        ? (isEn() ? "Camera permission denied. Allow camera access in browser settings." : "ক্যামেরার অনুমতি পাওয়া যায়নি। ব্রাউজার সেটিংস থেকে ক্যামেরা অনুমতি দিন।")
        : (isEn() ? `Could not start camera: ${err?.message || "Device unavailable"}` : `ক্যামেরা চালু করা যায়নি: ${err?.message || "ডিভাইস পাওয়া যায়নি"}`);
      window.showAppToast?.(msg, "warning", 4500);
      logAction({ ok: false, name: "controlVision", text: msg });
      throw new Error(msg);
    }
  }

  async function flipCamera() {
    cameraFacing = cameraFacing === "environment" ? "user" : "environment";
    return startCamera(cameraFacing);
  }

  async function captureAppScreenSnapshot({ autoAsk = false, prompt = "" } = {}) {
    if (typeof window.html2canvas !== "function") {
      const msg = isEn()
        ? "Screen capture library is not ready yet."
        : "স্ক্রিন ক্যাপচার লাইব্রেরি এখনো লোড হয়নি।";
      window.showAppToast?.(msg, "warning", 3500);
      return null;
    }
    try {
      const canvas = await window.html2canvas(document.documentElement, {
        scale: Math.min(1.5, window.devicePixelRatio || 1),
        useCORS: true,
        logging: false,
        width: window.innerWidth,
        height: window.innerHeight,
        windowWidth: window.innerWidth,
        windowHeight: window.innerHeight,
        x: window.scrollX,
        y: window.scrollY,
        ignoreElements: (el) =>
          el && ["jarvis-hud-overlay", "jarvis-hud-launcher", "app-toast", "offline-banner"].includes(el.id)
      });
      const dataUrl = canvas.toDataURL("image/jpeg", 0.82);
      const comma = dataUrl.indexOf(",");
      const dataBase64 = comma >= 0 ? dataUrl.slice(comma + 1) : "";
      if (!dataBase64) throw new Error("Empty screen snapshot");

      const attachment = {
        name: `screen-snapshot-${new Date().toISOString().slice(11, 19).replace(/:/g, "-")}.jpg`,
        mimeType: "image/jpeg",
        dataBase64
      };
      bridge?.setAttachment?.(attachment);
      syncAttachment(attachment);
      const okMsg = isEn()
        ? "Captured current app screen for JARVIS."
        : "বর্তমান অ্যাপ স্ক্রিনের স্ন্যাপশট JARVIS-এ যুক্ত হয়েছে।";
      logAction({ ok: true, name: "captureScreen", text: okMsg });
      window.showAppToast?.(okMsg, "success", 2800);

      if (autoAsk && bridge?.sendMessage && !bridge?.isSending?.()) {
        const q = prompt || (isEn()
          ? "Analyze what is currently visible on my app screen and summarize key numbers or issues."
          : "আমার স্ক্রিনে এখন যা দেখা যাচ্ছে তা বিশ্লেষণ করে মূল হিসাব বা করণীয় বলো।");
        bridge.sendMessage(q);
      }
      return attachment;
    } catch (err) {
      const msg = isEn()
        ? `Screen snapshot failed: ${err?.message || "Unknown error"}`
        : `স্ক্রিন ক্যাপচার করা যায়নি: ${err?.message || "ত্রুটি"}`;
      window.showAppToast?.(msg, "error", 3800);
      return null;
    }
  }

  async function startScreenShare() {
    if (typeof navigator.mediaDevices?.getDisplayMedia === "function") {
      stopVision(true);
      try {
        const stream = await navigator.mediaDevices.getDisplayMedia({
          video: { cursor: "always" },
          audio: false
        });
        visionStream = stream;
        visionMode = "screen";
        stream.getVideoTracks().forEach((track) => {
          track.addEventListener("ended", () => stopVision(true));
        });
        updateVisionUi();
        const msg = isEn()
          ? "Live screen share active. Ask JARVIS anything about your screen."
          : "লাইভ স্ক্রিন শেয়ার চালু হয়েছে। স্ক্রিন সম্পর্কে যেকোনো প্রশ্ন করতে পারেন।";
        logAction({ ok: true, name: "controlVision", text: msg });
        return msg;
      } catch (err) {
        stopVision(true);
        if (err?.name === "NotAllowedError" && !/mobile|android|iphone|ipad/i.test(navigator.userAgent)) {
          const msg = isEn()
            ? "Screen share cancelled or blocked — capturing in-app screen instead."
            : "সিস্টেম স্ক্রিন শেয়ার বাতিল বা ব্লক থাকায় অ্যাপ স্ক্রিন ক্যাপচার করা হচ্ছে।";
          window.showAppToast?.(msg, "info", 3200);
          await captureAppScreenSnapshot({ autoAsk: false });
          return msg;
        }
      }
    }
    // Mobile browsers & environments without getDisplayMedia fall back cleanly to in-app screen capture
    const snap = await captureAppScreenSnapshot({ autoAsk: false });
    return snap
      ? (isEn() ? "Captured mobile/app screen snapshot for JARVIS." : "মোবাইল/অ্যাপ স্ক্রিনের ছবি JARVIS-এ যুক্ত হয়েছে।")
      : (isEn() ? "Screen capture unavailable on this device." : "এই ডিভাইসে স্ক্রিন ক্যাপচার করা যায়নি।");
  }

  function captureActiveFrame() {
    if (!visionStream || !visionMode) return null;
    const candidates = [$("jarvis-hud-vision-video"), $("jarvis-page-vision-video")];
    const video = candidates.find((v) => v && v.readyState >= 2 && v.videoWidth > 0 && v.videoHeight > 0);
    if (!video) return null;

    const maxW = 1280;
    const ratio = video.videoWidth > maxW ? maxW / video.videoWidth : 1;
    const w = Math.max(1, Math.round(video.videoWidth * ratio));
    const h = Math.max(1, Math.round(video.videoHeight * ratio));

    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.drawImage(video, 0, 0, w, h);

    const dataUrl = canvas.toDataURL("image/jpeg", 0.85);
    const comma = dataUrl.indexOf(",");
    const dataBase64 = comma >= 0 ? dataUrl.slice(comma + 1) : "";
    if (!dataBase64) return null;

    const prefix = visionMode === "screen" ? "live-screen" : "live-camera";
    return {
      name: `${prefix}-${new Date().toISOString().slice(11, 19).replace(/:/g, "-")}.jpg`,
      mimeType: "image/jpeg",
      dataBase64
    };
  }

  async function captureAndAnalyze(customPrompt = "") {
    if (visionStream && visionMode) {
      const frame = captureActiveFrame();
      if (!frame) {
        const msg = isEn() ? "Vision stream is still initializing. Try again in a moment." : "ভিডিও ফিড প্রস্তুত হচ্ছে, একটু পর আবার চেষ্টা করুন।";
        window.showAppToast?.(msg, "info", 2800);
        return msg;
      }
      bridge?.setAttachment?.(frame);
      syncAttachment(frame);
      const q = String(customPrompt || "").trim() || (
        visionMode === "screen"
          ? (isEn() ? "Read and analyze what is shown on this screen, and extract any useful business figures or steps." : "এই স্ক্রিনে কী দেখা যাচ্ছে পড়ে বিশ্লেষণ করো এবং গুরুত্বপূর্ণ তথ্য বা করণীয় বলো।")
          : (isEn() ? "Inspect what the camera sees right now (product, receipt, text, or barcode) and help me accordingly." : "ক্যামেরায় এখন যা দেখা যাচ্ছে (পণ্য, রসিদ, লেখা বা বারকোড) তা দেখে বিস্তারিত তথ্য ও করণীয় বলো।")
      );
      bridge?.sendMessage?.(q);
      return isEn() ? "Captured frame and sent to JARVIS." : "লাইভ ফ্রেম তুলে JARVIS-এ বিশ্লেষণের জন্য পাঠানো হয়েছে।";
    }
    await captureAppScreenSnapshot({ autoAsk: true, prompt: customPrompt });
    return isEn() ? "Captured screen snapshot and sent to JARVIS." : "স্ক্রিন ক্যাপচার করে JARVIS-এ পাঠানো হয়েছে।";
  }

  function hasActiveVision() {
    return Boolean(visionStream && visionMode);
  }

  function activateLockScreen() {
    const lockOverlay = $("jarvis-lock-overlay");
    if (!lockOverlay) return;
    pauseWakeListener();
    stopVision(true);
    closeHud();
    setState("locked");
    const bizEl = $("jarvis-lock-business");
    if (bizEl) bizEl.textContent = bridge?.getBusinessName?.() || (isEn() ? "Sera Business Hub" : "সেরা বিজনেস হাব");

    const tickClock = () => {
      const clockEl = $("jarvis-lock-clock");
      if (clockEl) {
        clockEl.textContent = new Date().toLocaleTimeString(isEn() ? "en-US" : "bn-BD", {
          hour: "2-digit",
          minute: "2-digit",
          second: "2-digit"
        });
      }
    };
    tickClock();
    if (lockClockInterval) window.clearInterval(lockClockInterval);
    lockClockInterval = window.setInterval(tickClock, 1000);
    lockOverlay.hidden = false;
  }

  function unlockScreen() {
    const lockOverlay = $("jarvis-lock-overlay");
    if (lockOverlay) lockOverlay.hidden = true;
    if (lockClockInterval) {
      window.clearInterval(lockClockInterval);
      lockClockInterval = null;
    }
    setState("idle");
    if (alwaysOnEnabled) ensureWakeListener();
  }

  function handleSecurityCommand(args = {}) {
    const act = String(args.action || "").toLowerCase();
    if (act === "cancel") {
      cancelSecurityTimer(false);
      return isEn() ? "Cancelled security timer." : "সিকিউরিটি টাইমার বাতিল করা হয়েছে।";
    }
    if (act === "lock_now") {
      activateLockScreen();
      return isEn() ? "Screen locked." : "স্ক্রিন লক করা হয়েছে।";
    }
    if (act === "logout_now") {
      cancelSecurityTimer(true);
      bridge?.triggerLogout?.();
      return isEn() ? "Logging out of workspace." : "ওয়ার্কস্পেস থেকে লগআউট করা হচ্ছে।";
    }
    if (act === "schedule_logout") {
      return scheduleSecurityTimer("logout", args.delaySeconds || 60);
    }
    return scheduleSecurityTimer("lock", args.delaySeconds || 60);
  }

  function syncAlwaysOnUi() {
    [$("jarvis-hud-always-btn"), $("jarvis-always-on-btn")].forEach((btn) => {
      if (!btn) return;
      btn.classList.toggle("is-active", alwaysOnEnabled);
      btn.classList.toggle("jarvis-toggle-active", alwaysOnEnabled);
      btn.setAttribute("aria-pressed", alwaysOnEnabled ? "true" : "false");
      const span = btn.querySelector("span");
      if (span) {
        span.dataset.i18n = alwaysOnEnabled ? "jarvisAlwaysOnOn" : "jarvisAlwaysOnOff";
        span.textContent = alwaysOnEnabled
          ? tr("jarvisAlwaysOnOn", "সবসময় অ্যাক্টিভ চালু", "Always-On Active")
          : tr("jarvisAlwaysOnOff", "সবসময় অ্যাক্টিভ", "Always-On");
      }
    });
    const pipActive = Boolean(pipWindow && !pipWindow.closed);
    [$("jarvis-hud-pip-btn"), $("jarvis-pip-btn")].forEach((btn) => {
      if (!btn) return;
      btn.classList.toggle("is-active", pipActive);
      btn.classList.toggle("jarvis-toggle-active", pipActive);
      btn.setAttribute("aria-pressed", pipActive ? "true" : "false");
    });
    if (pipWindow && !pipWindow.closed) {
      const pipAlways = pipWindow.document.getElementById("jarvis-pip-always");
      if (pipAlways) pipAlways.classList.toggle("is-active", alwaysOnEnabled);
    }
    const launcher = $("jarvis-hud-launcher");
    if (launcher) launcher.dataset.alwaysOn = alwaysOnEnabled ? "true" : "false";
  }

  function pauseWakeListener() {
    if (wakeRestartTimer) {
      window.clearTimeout(wakeRestartTimer);
      wakeRestartTimer = null;
    }
    if (wakeRecognition) {
      const rec = wakeRecognition;
      wakeRecognition = null;
      try {
        rec.onend = null;
        rec.onerror = null;
        rec.stop();
      } catch {}
    }
  }

  function ensureWakeListener() {
    if (!alwaysOnEnabled || recognition || isSpeakingNow || hudState === "locked") return;
    if (wakeRecognition) return;
    const SpeechRecognitionCtor = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRecognitionCtor) return;

    const rec = new SpeechRecognitionCtor();
    rec.lang = getLang();
    rec.continuous = true;
    rec.interimResults = true;
    rec.maxAlternatives = 1;
    wakeRecognition = rec;

    rec.onresult = (event) => {
      if (!alwaysOnEnabled || recognition || isSpeakingNow) return;
      let latestFinal = "";
      let latestInterim = "";
      for (let i = event.resultIndex; i < event.results.length; i++) {
        const txt = String(event.results[i]?.[0]?.transcript || "").trim();
        if (!txt) continue;
        if (event.results[i].isFinal) latestFinal += (latestFinal ? " " : "") + txt;
        else latestInterim += (latestInterim ? " " : "") + txt;
      }
      const phrase = (latestFinal || latestInterim).trim();
      if (!phrase) return;

      const wakeRe = /(?:^|\s)(?:(?:hey|ok|hi|hello|হেই|এই|ওকে|হ্যালো)\s+)?(?:jarvis|জার্ভিস|জারভিস|জার্বিস)\b[,:!?।]?\s*(.*)$/i;
      const match = phrase.match(wakeRe);

      if (match && latestFinal) {
        const trailing = String(match[1] || "").trim();
        const sig = phrase.toLowerCase();
        if (sig === lastWakeSig && Date.now() - lastWakeAt < 2500) return;
        lastWakeSig = sig;
        lastWakeAt = Date.now();

        if (trailing.length >= 2) {
          wakeArmedUntil = 0;
          setTranscriptText(trailing, false);
          bridge?.sendMessage?.(trailing, { forceVoice: true });
        } else {
          wakeArmedUntil = Date.now() + 12000;
          setState("listening");
          speak(isEn() ? "Yes, I am listening." : "জি বলুন, আমি শুনছি।", { force: true });
        }
        return;
      }

      if (latestFinal && Date.now() < wakeArmedUntil && phrase.length >= 2) {
        wakeArmedUntil = 0;
        setTranscriptText(phrase, false);
        bridge?.sendMessage?.(phrase, { forceVoice: true });
      }
    };

    rec.onerror = (event) => {
      wakeRecognition = null;
      if (event?.error === "not-allowed" || event?.error === "service-not-allowed") {
        window.showAppToast?.(
          isEn()
            ? "Microphone permission is needed for hands-free Always-On voice wake word."
            : "অলওয়েজ-অন ভয়েস ওয়েক ওয়ার্ডের জন্য মাইক্রোফোন অনুমতি দিন।",
          "warning",
          4200
        );
        return;
      }
      if (alwaysOnEnabled && !recognition && !isSpeakingNow && hudState !== "locked") {
        if (wakeRestartTimer) window.clearTimeout(wakeRestartTimer);
        wakeRestartTimer = window.setTimeout(ensureWakeListener, 900);
      }
    };

    rec.onend = () => {
      wakeRecognition = null;
      if (alwaysOnEnabled && !recognition && !isSpeakingNow && hudState !== "locked") {
        if (wakeRestartTimer) window.clearTimeout(wakeRestartTimer);
        wakeRestartTimer = window.setTimeout(ensureWakeListener, 400);
      }
    };

    try {
      rec.start();
    } catch {
      wakeRecognition = null;
    }
  }

  function startMediaKeepAlive() {
    try {
      const AudioContextCtor = window.AudioContext || window.webkitAudioContext;
      if (AudioContextCtor && !keepAliveAudioCtx) {
        keepAliveAudioCtx = new AudioContextCtor();
        const buffer = keepAliveAudioCtx.createBuffer(1, keepAliveAudioCtx.sampleRate, keepAliveAudioCtx.sampleRate);
        keepAliveSource = keepAliveAudioCtx.createBufferSource();
        keepAliveSource.buffer = buffer;
        keepAliveSource.loop = true;
        keepAliveGain = keepAliveAudioCtx.createGain();
        keepAliveGain.gain.value = 0.00001;
        keepAliveSource.connect(keepAliveGain);
        keepAliveGain.connect(keepAliveAudioCtx.destination);
        keepAliveSource.start(0);
      } else if (keepAliveAudioCtx?.state === "suspended") {
        keepAliveAudioCtx.resume().catch(() => {});
      }
    } catch {}

    if ("mediaSession" in navigator) {
      try {
        navigator.mediaSession.metadata = new MediaMetadata({
          title: "JARVIS AI Co-Pilot",
          artist: isEn() ? "Sera Business Hub · Always Active" : "সেরা বিজনেস হাব · সবসময় অ্যাক্টিভ",
          album: "JARVIS HUD"
        });
        navigator.mediaSession.playbackState = "playing";
        navigator.mediaSession.setActionHandler("play", () => {
          openHud();
          toggleVoiceCapture({ targetInput: $("jarvis-hud-input"), button: $("jarvis-hud-mic-btn") });
        });
        navigator.mediaSession.setActionHandler("pause", () => {
          toggleVoiceCapture({ targetInput: $("jarvis-hud-input"), button: $("jarvis-hud-mic-btn") });
        });
        navigator.mediaSession.setActionHandler("nexttrack", () => {
          bridge?.sendMessage?.(
            isEn() ? "Give me today's sales, due, and bKash summary" : "আজকের বিক্রি, বাকি ও বিকাশ হিসাবের সারসংক্ষেপ দাও",
            { forceVoice: true }
          );
        });
        navigator.mediaSession.setActionHandler("stop", () => {
          disableAlwaysOnMode();
        });
      } catch {}
    }
  }

  function stopMediaKeepAlive() {
    if (keepAliveSource) {
      try {
        keepAliveSource.stop();
      } catch {}
      keepAliveSource = null;
    }
    if (keepAliveAudioCtx) {
      try {
        keepAliveAudioCtx.close();
      } catch {}
      keepAliveAudioCtx = null;
    }
    keepAliveGain = null;
    if ("mediaSession" in navigator) {
      try {
        navigator.mediaSession.playbackState = "none";
      } catch {}
    }
  }

  async function acquireWakeLock() {
    if (!alwaysOnEnabled || document.visibilityState !== "visible" || !navigator.wakeLock?.request) return;
    if (wakeLockSentinel) return;
    try {
      wakeLockSentinel = await navigator.wakeLock.request("screen");
      wakeLockSentinel.addEventListener("release", () => {
        wakeLockSentinel = null;
      });
    } catch {}
  }

  async function releaseWakeLock() {
    if (!wakeLockSentinel) return;
    try {
      await wakeLockSentinel.release();
    } catch {}
    wakeLockSentinel = null;
  }

  function notifyIfBackground(title, bodyText) {
    if (!document.hidden || typeof Notification === "undefined" || Notification.permission !== "granted") return;
    const cleanBody = cleanSpeechText(bodyText).slice(0, 180);
    if (!cleanBody) return;
    const notifTitle = title || "JARVIS · Sera Business Hub";
    const options = {
      body: cleanBody,
      icon: "./app-icon-192.png",
      badge: "./app-icon-192.png",
      tag: "jarvis-background-reply",
      renotify: true
    };
    if (navigator.serviceWorker?.ready) {
      navigator.serviceWorker.ready
        .then((reg) => reg.showNotification(notifTitle, options))
        .catch(() => {
          try {
            const n = new Notification(notifTitle, options);
            n.onclick = () => {
              window.focus();
              openHud();
            };
          } catch {}
        });
    } else {
      try {
        const n = new Notification(notifTitle, options);
        n.onclick = () => {
          window.focus();
          openHud();
        };
      } catch {}
    }
  }

  async function enableAlwaysOnMode({ silent = false } = {}) {
    alwaysOnEnabled = true;
    try {
      localStorage.setItem("sera-jarvis-always-on", "1");
    } catch {}
    startMediaKeepAlive();
    acquireWakeLock();
    ensureWakeListener();
    if (typeof Notification !== "undefined" && Notification.permission === "default") {
      Notification.requestPermission().catch(() => {});
    }
    if (hudState === "idle") setState("standby");
    syncAlwaysOnUi();
    if (!silent) {
      const msg = isEn()
        ? "JARVIS Always-On active: say 'Jarvis' anytime, or use Lock Screen / Notification controls outside the app."
        : "JARVIS সবসময় অ্যাক্টিভ চালু: এখন যেকোনো সময় 'জার্ভিস' বলে ডাকুন, এবং অ্যাপের বাইরেও নোটিফিকেশন/মিডিয়া কন্ট্রোল চালু থাকবে।";
      logAction({ ok: true, name: "alwaysOn", text: msg });
      window.showAppToast?.(msg, "success", 4800);
    }
    return isEn() ? "JARVIS Always-On mode enabled." : "JARVIS সবসময় অ্যাক্টিভ মোড চালু হয়েছে।";
  }

  function disableAlwaysOnMode({ silent = false } = {}) {
    alwaysOnEnabled = false;
    wakeArmedUntil = 0;
    try {
      localStorage.setItem("sera-jarvis-always-on", "0");
    } catch {}
    pauseWakeListener();
    stopMediaKeepAlive();
    releaseWakeLock();
    if (hudState === "standby") setState("idle");
    syncAlwaysOnUi();
    if (!silent) {
      const msg = isEn() ? "JARVIS Always-On mode turned off." : "JARVIS সবসময় অ্যাক্টিভ মোড বন্ধ করা হয়েছে।";
      logAction({ ok: true, name: "alwaysOn", text: msg });
      window.showAppToast?.(msg, "info", 3200);
    }
    return isEn() ? "JARVIS Always-On mode disabled." : "JARVIS সবসময় অ্যাক্টিভ মোড বন্ধ করা হয়েছে।";
  }

  function toggleAlwaysOnMode() {
    return alwaysOnEnabled ? disableAlwaysOnMode() : enableAlwaysOnMode();
  }

  /**
   * Detached Always-On-Top Floating HUD Window via Document Picture-in-Picture API
   * Stays visible over other desktop windows/apps outside Sera Business Hub.
   */
  function syncPipMessages(history) {
    if (!pipWindow || pipWindow.closed) return;
    const box = pipWindow.document.getElementById("jarvis-pip-log");
    if (!box) return;
    const items = (Array.isArray(history) ? history : bridge?.getHistory?.() || []).slice(-14);
    box.replaceChildren();
    if (!items.length) {
      const empty = pipWindow.document.createElement("div");
      empty.className = "jarvis-pip-msg is-bot";
      empty.textContent = isEn()
        ? "Floating JARVIS ready outside app. Speak or type any command."
        : "অ্যাপের বাইরে ভাসমান JARVIS প্রস্তুত। কথা বলুন বা নির্দেশ লিখুন।";
      box.appendChild(empty);
      return;
    }
    items.forEach((msg) => {
      const div = pipWindow.document.createElement("div");
      div.className = `jarvis-pip-msg ${msg.role === "user" ? "is-user" : "is-bot"}`;
      div.textContent = `${msg.role === "user" ? (isEn() ? "You" : "আপনি") : "JARVIS"}: ${msg.text}`;
      box.appendChild(div);
    });
    box.scrollTop = box.scrollHeight;
  }

  async function openFloatingWindow() {
    if (pipWindow && !pipWindow.closed) {
      pipWindow.focus();
      return isEn() ? "Floating JARVIS window focused." : "ভাসমান JARVIS উইন্ডো ফোকাস করা হয়েছে।";
    }
    if (!("documentPictureInPicture" in window) || typeof window.documentPictureInPicture?.requestWindow !== "function") {
      if (!alwaysOnEnabled) await enableAlwaysOnMode({ silent: true });
      const msg = isEn()
        ? "Floating PiP window works on Desktop Chrome/Edge; Always-On voice & Notification controls are now active for mobile/other browsers."
        : "ভাসমান PiP উইন্ডো PC Chrome/Edge-এ কাজ করে; মোবাইলের জন্য সবসময় অ্যাক্টিভ ভয়েস ও নোটিফিকেশন কন্ট্রোল চালু করা হয়েছে।";
      window.showAppToast?.(msg, "info", 5200);
      return msg;
    }

    try {
      const win = await window.documentPictureInPicture.requestWindow({ width: 390, height: 500 });
      pipWindow = win;
      const doc = win.document;
      doc.title = "JARVIS — Sera Business Hub";

      document.querySelectorAll('link[rel="stylesheet"]').forEach((link) => {
        const clone = doc.createElement("link");
        clone.rel = "stylesheet";
        clone.href = link.href;
        doc.head.appendChild(clone);
      });

      doc.body.className = "jarvis-pip-body";
      const shell = doc.createElement("div");
      shell.className = "jarvis-pip-shell";

      const head = doc.createElement("div");
      head.className = "jarvis-pip-head";

      const brand = doc.createElement("div");
      brand.className = "jarvis-pip-brand";
      const orbDot = doc.createElement("span");
      orbDot.className = "jarvis-mini-orb";
      const titleWrap = doc.createElement("div");
      titleWrap.className = "jarvis-pip-title";
      const strong = doc.createElement("strong");
      strong.textContent = "JARVIS AI";
      const statusSpan = doc.createElement("span");
      statusSpan.id = "jarvis-pip-status";
      statusSpan.textContent = getStatusLabel(hudState);
      titleWrap.append(strong, statusSpan);
      brand.append(orbDot, titleWrap);

      const actions = doc.createElement("div");
      actions.className = "jarvis-pip-actions";

      const makeBtn = (id, iconClass, title, onClick) => {
        const b = doc.createElement("button");
        b.type = "button";
        b.id = id;
        b.className = "jarvis-pip-btn";
        b.title = title;
        const ic = doc.createElement("i");
        ic.className = iconClass;
        b.appendChild(ic);
        b.addEventListener("click", onClick);
        return b;
      };

      const micBtn = makeBtn("jarvis-pip-mic", "fa-solid fa-microphone", isEn() ? "Voice Command" : "ভয়েস কমান্ড", () => {
        toggleVoiceCapture({ targetInput: doc.getElementById("jarvis-pip-input"), button: micBtn });
      });
      const alwaysBtn = makeBtn("jarvis-pip-always", "fa-solid fa-satellite-dish", isEn() ? "Always-On Standby" : "সবসময় অ্যাক্টিভ", () => {
        toggleAlwaysOnMode();
      });
      if (alwaysOnEnabled) alwaysBtn.classList.add("is-active");
      const snapBtn = makeBtn("jarvis-pip-screen", "fa-solid fa-desktop", isEn() ? "Capture App Screen" : "অ্যাপ স্ক্রিন দেখুন", () => {
        captureAndAnalyze().catch(() => {});
      });
      const focusBtn = makeBtn("jarvis-pip-focus", "fa-solid fa-expand", isEn() ? "Return to Full HUD" : "মূল HUD খুলুন", () => {
        window.focus();
        openHud();
      });

      actions.append(micBtn, alwaysBtn, snapBtn, focusBtn);
      head.append(brand, actions);

      const log = doc.createElement("div");
      log.id = "jarvis-pip-log";
      log.className = "jarvis-pip-log";

      const form = doc.createElement("form");
      form.id = "jarvis-pip-form";
      form.className = "jarvis-pip-form";
      const input = doc.createElement("input");
      input.id = "jarvis-pip-input";
      input.type = "text";
      input.maxLength = 4000;
      input.placeholder = isEn() ? "Ask JARVIS anytime..." : "যেকোনো জায়গা থেকে JARVIS-কে বলুন...";
      const sendBtn = doc.createElement("button");
      sendBtn.type = "submit";
      sendBtn.className = "jarvis-pip-btn is-active";
      const sendIcon = doc.createElement("i");
      sendIcon.className = "fa-solid fa-paper-plane";
      sendBtn.appendChild(sendIcon);
      form.append(input, sendBtn);

      form.addEventListener("submit", (e) => {
        e.preventDefault();
        const val = input.value.trim();
        if (!val) return;
        input.value = "";
        setTranscriptText(val, false);
        bridge?.sendMessage?.(val);
      });

      shell.append(head, log, form);
      doc.body.appendChild(shell);

      win.addEventListener("pagehide", () => {
        pipWindow = null;
        syncAlwaysOnUi();
      });

      syncPipMessages();
      syncAlwaysOnUi();
      logAction({
        ok: true,
        name: "floatingWindow",
        text: isEn() ? "Opened Always-On-Top Floating JARVIS window." : "অ্যাপের বাইরে ভাসমান JARVIS উইন্ডো খোলা হয়েছে।"
      });
      return isEn() ? "Floating JARVIS window opened." : "ভাসমান JARVIS উইন্ডো খোলা হয়েছে।";
    } catch (err) {
      const msg = isEn()
        ? `Could not open floating window: ${err?.message || "Blocked"}`
        : `ভাসমান উইন্ডো খোলা যায়নি: ${err?.message || "অনুমতি প্রয়োজন"}`;
      window.showAppToast?.(msg, "warning", 4000);
      return msg;
    }
  }

  function closeFloatingWindow() {
    if (pipWindow && !pipWindow.closed) {
      try {
        pipWindow.close();
      } catch {}
    }
    pipWindow = null;
    syncAlwaysOnUi();
    return isEn() ? "Closed floating JARVIS window." : "ভাসমান JARVIS উইন্ডো বন্ধ করা হয়েছে।";
  }

  function toggleFloatingWindow() {
    if (pipWindow && !pipWindow.closed) return closeFloatingWindow();
    return openFloatingWindow();
  }

  function syncLanguage() {
    const langSel = $("jarvis-hud-lang-select");
    if (langSel) langSel.value = getLang();
    setState(hudState);
    renderQuickChips();
    renderActionLog();
    syncLiveMetrics();
    syncVoiceToggle(Boolean(bridge?.isVoiceEnabled?.()));
    syncAlwaysOnUi();
    updateVisionUi();
    if (!recognition) setTranscriptText("", false);
  }

  function bindEvents() {
    $("jarvis-hud-launcher")?.addEventListener("click", openHud);
    $("jarvis-hud-close-btn")?.addEventListener("click", closeHud);
    $("jarvis-hud-overlay")?.addEventListener("click", (e) => {
      if (e.target === $("jarvis-hud-overlay")) closeHud();
    });
    $("jarvis-hud-mic-btn")?.addEventListener("click", () => {
      toggleVoiceCapture({ targetInput: $("jarvis-hud-input"), button: $("jarvis-hud-mic-btn") });
    });
    $("jarvis-orb-btn")?.addEventListener("click", () => {
      toggleVoiceCapture({ targetInput: $("jarvis-hud-input"), button: $("jarvis-hud-mic-btn") });
    });
    $("jarvis-hud-form")?.addEventListener("submit", (e) => {
      e.preventDefault();
      const input = $("jarvis-hud-input");
      const val = input?.value?.trim() || "";
      if (!val && !bridge?.getAttachment?.()) return;
      if (val) setTranscriptText(val, false);
      if (input) input.value = "";
      bridge?.sendMessage?.(val);
    });
    $("jarvis-hud-attach-btn")?.addEventListener("click", () => bridge?.triggerAttach?.());
    $("jarvis-hud-file-remove")?.addEventListener("click", () => {
      bridge?.setAttachment?.(null);
      syncAttachment(null);
    });
    $("jarvis-hud-clear-btn")?.addEventListener("click", () => {
      actionLogs = [];
      renderActionLog();
      setTranscriptText("", false);
      bridge?.clearHistory?.();
    });
    $("jarvis-hud-voice-btn")?.addEventListener("click", () => {
      const next = !bridge?.isVoiceEnabled?.();
      bridge?.setVoiceEnabled?.(next);
      syncVoiceToggle(next);
    });
    $("jarvis-hud-search-btn")?.addEventListener("click", () => {
      const next = bridge?.toggleSearch?.();
      syncSearchToggle(Boolean(next));
    });
    $("jarvis-hud-lang-select")?.addEventListener("change", (e) => {
      const val = e.target.value === "en-US" ? "en-US" : "bn-BD";
      speechLang = val;
      try {
        localStorage.setItem("sera-jarvis-speech-lang", speechLang);
      } catch {}
    });

    // Always-On Background Standby & Floating PiP Window controls
    [$("jarvis-hud-always-btn"), $("jarvis-always-on-btn")].forEach((btn) => {
      btn?.addEventListener("click", () => toggleAlwaysOnMode());
    });
    [$("jarvis-hud-pip-btn"), $("jarvis-pip-btn")].forEach((btn) => {
      btn?.addEventListener("click", () => {
        Promise.resolve(toggleFloatingWindow()).catch(() => {});
      });
    });

    // Camera & Screen Vision controls (HUD + Full Page)
    [$("jarvis-hud-camera-btn"), $("jarvis-camera-btn")].forEach((btn) => {
      btn?.addEventListener("click", () => {
        if (visionMode === "camera" && visionStream) stopVision(false);
        else startCamera().catch(() => {});
      });
    });
    [$("jarvis-hud-screen-btn"), $("jarvis-screen-btn")].forEach((btn) => {
      btn?.addEventListener("click", () => {
        if (visionMode === "screen" && visionStream) stopVision(false);
        else startScreenShare().catch(() => {});
      });
    });
    [$("jarvis-hud-cam-flip-btn"), $("jarvis-page-cam-flip-btn")].forEach((btn) => {
      btn?.addEventListener("click", () => {
        flipCamera().catch(() => {});
      });
    });
    [$("jarvis-hud-vision-snap-btn"), $("jarvis-page-vision-snap-btn")].forEach((btn) => {
      btn?.addEventListener("click", () => {
        captureAndAnalyze().catch(() => {});
      });
    });
    [$("jarvis-hud-vision-stop-btn"), $("jarvis-page-vision-stop-btn")].forEach((btn) => {
      btn?.addEventListener("click", () => stopVision(false));
    });

    $("jarvis-timer-cancel-btn")?.addEventListener("click", () => cancelSecurityTimer(false));
    $("jarvis-unlock-btn")?.addEventListener("click", unlockScreen);
    $("jarvis-lock-logout-btn")?.addEventListener("click", () => {
      unlockScreen();
      bridge?.triggerLogout?.();
    });

    document.addEventListener("visibilitychange", () => {
      if (alwaysOnEnabled && document.visibilityState === "visible") {
        acquireWakeLock();
        ensureWakeListener();
      }
    });

    navigator.serviceWorker?.addEventListener?.("message", (event) => {
      if (event.data?.type === "OPEN_JARVIS_HUD") {
        openHud();
      }
    });

    jarvisChannel?.addEventListener?.("message", (event) => {
      if (event.data?.type === "SYNC_MESSAGES") syncMessages();
      else if (event.data?.type === "OPEN_JARVIS_HUD") openHud();
    });

    // Global keyboard shortcuts: Ctrl+J toggles JARVIS HUD, Ctrl+Shift+J toggles floating window, Escape closes HUD
    document.addEventListener("keydown", (e) => {
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === "j") {
        e.preventDefault();
        Promise.resolve(toggleFloatingWindow()).catch(() => {});
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "j") {
        e.preventDefault();
        toggleHud();
      } else if (e.key === "Escape") {
        const overlay = $("jarvis-hud-overlay");
        if (overlay && !overlay.hidden) closeHud();
      }
    });
  }

  function init(workspaceBridge) {
    bridge = workspaceBridge || bridge || window.SeraJarvisBridge || null;
    bindEvents();
    syncLanguage();
    syncMessages();
    syncAttachment(bridge?.getAttachment?.() || null);
    syncAlwaysOnUi();

    if (alwaysOnEnabled) {
      setState("standby");
      const resumeAlwaysOn = () => {
        if (!alwaysOnEnabled) return;
        startMediaKeepAlive();
        acquireWakeLock();
        ensureWakeListener();
      };
      document.addEventListener("pointerdown", resumeAlwaysOn, { once: true });
      document.addEventListener("keydown", resumeAlwaysOn, { once: true });
    }

    try {
      const params = new URLSearchParams(window.location.search);
      if (params.get("jarvis") === "1") {
        window.setTimeout(() => openHud(), 150);
      }
    } catch {}
  }

  window.SeraJarvisHud = {
    init,
    openHud,
    closeHud,
    toggleHud,
    setState,
    speak,
    toggleVoiceCapture,
    logAction,
    syncMessages,
    syncLiveMetrics,
    syncLanguage,
    syncVoiceToggle,
    syncAttachment,
    startCamera,
    flipCamera,
    startScreenShare,
    captureAppScreenSnapshot,
    captureActiveFrame,
    captureAndAnalyze,
    stopVision,
    hasActiveVision,
    getVisionMode: () => visionMode,
    enableAlwaysOnMode,
    disableAlwaysOnMode,
    toggleAlwaysOnMode,
    isAlwaysOnEnabled: () => alwaysOnEnabled,
    openFloatingWindow,
    closeFloatingWindow,
    toggleFloatingWindow,
    notifyIfBackground,
    broadcastSync: () => jarvisChannel?.postMessage({ type: "SYNC_MESSAGES" }),
    handleSecurityCommand,
    cancelSecurityTimer
  };

  if (window.SeraJarvisBridge) {
    init(window.SeraJarvisBridge);
  } else {
    window.addEventListener("sera-jarvis-bridge-ready", (e) => init(e.detail), { once: true });
  }
})();
