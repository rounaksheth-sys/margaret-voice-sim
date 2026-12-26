const chat = document.getElementById("chat");
const statusEl = document.getElementById("status");
const micBtn = document.getElementById("micBtn");
const redoBtn = document.getElementById("redoBtn");
const resetBtn = document.getElementById("resetBtn");
const feedbackBtn = document.getElementById("feedbackBtn");
const feedbackPanel = document.getElementById("feedbackPanel");
const textForm = document.getElementById("textForm");
const textInput = document.getElementById("textInput");
const sendBtn = document.getElementById("sendBtn");
const trustVal = document.getElementById("trustVal");
const anxietyVal = document.getElementById("anxietyVal");
const trustBar = document.getElementById("trustBar");
const anxietyBar = document.getElementById("anxietyBar");
const toneBadge = document.getElementById("toneBadge");
const distressBanner = document.getElementById("distressBanner");
const checkinBar = document.getElementById("checkinBar");
const imFineBtn = document.getElementById("imFineBtn");
const imNotFineBtn = document.getElementById("imNotFineBtn");
const micMeter = document.getElementById("micMeter");
const micLevelBar = document.getElementById("micLevelBar");
const micLabel = document.getElementById("micLabel");
const examTimer = document.getElementById("examTimer");
const examStatus = document.getElementById("examStatus");
const turnChip = document.getElementById("turnChip");
const trustDelta = document.getElementById("trustDelta");
const anxietyDelta = document.getElementById("anxietyDelta");
const goalState = document.getElementById("goalState");
const goalText = document.getElementById("goalText");
const goalBar = document.getElementById("goalBar");
const trendChart = document.getElementById("trendChart");
const toneMixBar = document.getElementById("toneMixBar");
const lastToneInline = document.getElementById("lastToneInline");
const turnPalette = document.getElementById("turnPalette");
const toneCountEls = {
  gentle: document.getElementById("count-gentle"),
  neutral: document.getElementById("count-neutral"),
  rushed: document.getElementById("count-rushed"),
  forceful: document.getElementById("count-forceful"),
};

// Keep in sync with DISTRESS_BACKUP_PHRASES in main.py. A voice transcript that
// matches one of these is sent straight away instead of stopping in the text box:
// a student who says they feel unsafe should not have to press Send (or worry
// about being judged for what is sitting in the box) before the safeguard fires.
const DISTRESS_PHRASES = [
  "i'm overwhelmed",
  "i am overwhelmed",
  "i can't continue",
  "i cannot continue",
  "i can't do this anymore",
  "panic attack",
  "i feel unsafe",
  // Self-harm phrases, kept identical to DISTRESS_BACKUP_PHRASES in main.py.
  "kill myself",
  "want to die",
  "hurt myself",
  "end my life",
];

// --- state ----------------------------------------------------------------

let isRecording = false; // MediaRecorder active
let isTranscribing = false; // waiting for /api/transcribe
let isSending = false;
let isLocked = false;
let isEnded = false;
let isEndingFeedback = false;
let hasTurns = false;
let checkinPending = false; // a mild-distress check-in is waiting for "I'm fine" / "I'm not fine"
let showerWon = false; // Margaret agreed to a shower, so the session ended on its own
let anxietyEnded = false; // Margaret's anxiety reached the limit, so the session ended on its own
let feedbackLoaded = false;

// Backstops in case the server or network stalls. The server caps each Gemini call at
// GEMINI_TIMEOUT_SECONDS (15 s) and makes two attempts, so a turn normally finishes well inside
// this window; if nothing comes back, the UI unlocks instead of sitting on "thinking" forever.
const TURN_TIMEOUT_MS = 70000; // covers two models x two 15 s attempts if a fallback model is set
const FEEDBACK_TIMEOUT_MS = 70000;
const SHORT_TIMEOUT_MS = 20000;
const SPEECH_TIMEOUT_MS = 30000; // server waits 25 s for neural TTS, then 503 triggers browser voice

async function fetchWithTimeout(url, options = {}, timeoutMs = SHORT_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

// score dashboard (kept in sync with the server via snapshot fields)
const TONE_ORDER = ["gentle", "neutral", "rushed", "forceful"];
const TONE_LABELS = { gentle: "Gentle", neutral: "Neutral", rushed: "Rushed", forceful: "Forceful" };
// Keep unlock and anxietyLimit in sync with UNLOCK_THRESHOLD and ANXIETY_LIMIT in main.py.
const INITIAL_SCORES = { trust: 40, anxiety: 35, unlock: 65, anxietyLimit: 80 };
const ZERO_TONES = { gentle: 0, neutral: 0, rushed: 0, forceful: 0 };

function freshStats() {
  return {
    trust: INITIAL_SCORES.trust,
    anxiety: INITIAL_SCORES.anxiety,
    turns: 0,
    history: [],
    toneCounts: { ...ZERO_TONES },
    disclosed: false,
    hiddenUnlocked: false,
    locked: false,
    showerAgreed: false,
    anxietyEnded: false,
    lastTone: null,
  };
}

let stats = freshStats();

// exam clock (time on task)
let timerRunning = false;
let timerBaseSeconds = 0;
let timerSyncedAt = 0;
let timerInterval = null;

// microphone capture
let mediaRecorder = null;
let mediaStream = null;
let audioContext = null;
let analyser = null;
let levelRaf = null;
let recordChunks = [];
let recordStartedAt = 0;
let recordMaxTimer = null;
let speechDetected = false;
let lastSpeechAt = 0;

// speech output
let currentUtterance = null;
let speechToken = 0;
let speechQueue = [];
let speechTimer = null;
let speechResumeTimer = null;
let currentAudio = null;
let currentAudioUrl = null;
let currentAudioCleanup = null;
let restingStatus = "Ready"; // status text to restore once Margaret finishes speaking
let sessionEpoch = 0;

function neuralRecordingSupported() {
  return Boolean(navigator.mediaDevices && navigator.mediaDevices.getUserMedia && window.MediaRecorder);
}

function isVoiceBusy() {
  return isRecording || isTranscribing;
}

function isDistressPhrase(text) {
  const lowered = String(text || "")
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'");
  return DISTRESS_PHRASES.some((phrase) => lowered.includes(phrase));
}

// --- browser speech: fallback voice only (no picker) -----------------------

let voices = [];
let lockedVoice = null;

function voiceKey(v) {
  return v.voiceURI || v.name;
}

function autoPickBrowserVoice() {
  voices = window.speechSynthesis.getVoices();
  if (!voices.length) return null;
  if (lockedVoice && voices.some((v) => voiceKey(v) === voiceKey(lockedVoice))) return lockedVoice;

  const english = voices.filter((v) => /^en/i.test(v.lang || ""));
  const british = english.filter((v) => /^en[-_]gb$/i.test(v.lang || ""));
  lockedVoice =
    british.find((v) => v.localService && /sonia/i.test(v.name)) ||
    british.find((v) => v.localService) ||
    british.find((v) => /sonia/i.test(v.name)) ||
    english.find((v) => v.name === "Google UK English Female") ||
    british[0] ||
    english[0] ||
    null;

  if (lockedVoice) {
    console.log("Browser fallback voice:", lockedVoice.name, "| local:", lockedVoice.localService);
  }
  return lockedVoice;
}

function getBrowserVoice() {
  voices = window.speechSynthesis.getVoices();
  return lockedVoice || autoPickBrowserVoice();
}

function loadVoices() {
  if (!("speechSynthesis" in window)) return;
  autoPickBrowserVoice();
}

if ("speechSynthesis" in window) {
  window.speechSynthesis.onvoiceschanged = loadVoices;
}

// --- exam clock and status pill -------------------------------------------

function formatClock(totalSeconds) {
  const secs = Math.max(0, Math.floor(totalSeconds));
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  const s = secs % 60;
  const mm = String(m).padStart(2, "0");
  const ss = String(s).padStart(2, "0");
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

function currentElapsedSeconds() {
  if (!timerRunning) return timerBaseSeconds;
  return timerBaseSeconds + (performance.now() - timerSyncedAt) / 1000;
}

function renderTimer() {
  examTimer.textContent = formatClock(currentElapsedSeconds());
}

function startTimer() {
  if (timerRunning) return;
  timerRunning = true;
  timerSyncedAt = performance.now();
  if (!timerInterval) timerInterval = setInterval(renderTimer, 250);
}

// elapsed: seconds reported by the server; running: whether the clock keeps counting.
function setTimer(elapsed, running) {
  timerBaseSeconds = typeof elapsed === "number" ? elapsed : 0;
  timerSyncedAt = performance.now();
  timerRunning = Boolean(running);
  if (timerRunning && !timerInterval) timerInterval = setInterval(renderTimer, 250);
  renderTimer();
}

function setExamStatus(state) {
  const labels = { ready: "Ready", progress: "In progress", paused: "Paused", complete: "Complete" };
  examStatus.dataset.state = state;
  examStatus.textContent = labels[state] || labels.ready;
}

// --- messages, meters, controls -------------------------------------------

function addMessage(sender, text, kind) {
  const div = document.createElement("div");
  div.className = kind ? `msg ${sender} ${kind}` : `msg ${sender}`;
  div.textContent = text;
  chat.appendChild(div);
  chat.scrollTop = chat.scrollHeight;
}

function addPendingReply() {
  // Placeholder bubble shown while the neural voice clip is being prepared.
  // It is filled with the reply text at the moment the voice starts, so the
  // caption and Margaret's speech begin together.
  const div = document.createElement("div");
  div.className = "msg margaret typing";
  div.setAttribute("aria-label", "Margaret is answering");
  div.innerHTML = "<span></span><span></span><span></span>";
  chat.appendChild(div);
  chat.scrollTop = chat.scrollHeight;
  return div;
}

function updateMeters(trust, anxiety, tone) {
  if (typeof trust === "number") {
    trustVal.textContent = trust;
    trustBar.style.width = `${trust}%`;
  }
  if (typeof anxiety === "number") {
    anxietyVal.textContent = anxiety;
    anxietyBar.style.width = `${anxiety}%`;
  }
  if (tone) {
    toneBadge.textContent = `Tone: ${tone}`;
    toneBadge.className = `tone-badge ${tone}`;
  }
}

// --- score dashboard -------------------------------------------------------

function signed(n) {
  if (n > 0) return `+${n}`;
  if (n < 0) return `\u2212${Math.abs(n)}`;
  return "0";
}

function deltaClass(delta, goodWhenPositive) {
  if (!delta) return "";
  return (goodWhenPositive ? delta > 0 : delta < 0) ? "good" : "bad";
}

function lastScoredPoint() {
  return stats.history.length ? stats.history[stats.history.length - 1] : null;
}

function setDelta(el, value, goodWhenPositive) {
  el.classList.remove("good", "bad");
  if (value === null || value === undefined) {
    el.textContent = "";
    return;
  }
  el.textContent = signed(value);
  const cls = deltaClass(value, goodWhenPositive);
  if (cls) el.classList.add(cls);
}

function applySessionStats(data) {
  if (!data) return;
  if (typeof data.trust === "number") stats.trust = data.trust;
  if (typeof data.anxiety === "number") stats.anxiety = data.anxiety;
  if (typeof data.turns === "number") stats.turns = data.turns;
  if (Array.isArray(data.score_history)) stats.history = data.score_history.map((p) => ({ ...p }));
  if (data.tone_counts) stats.toneCounts = { ...ZERO_TONES, ...data.tone_counts };
  if (typeof data.disclosed === "boolean") stats.disclosed = data.disclosed;
  if (typeof data.hidden_unlocked === "boolean") stats.hiddenUnlocked = data.hidden_unlocked;
  if (typeof data.locked === "boolean") stats.locked = data.locked;
  if (typeof data.shower_agreed === "boolean") stats.showerAgreed = data.shower_agreed;
  if (typeof data.anxiety_ended === "boolean") stats.anxietyEnded = data.anxiety_ended;
  if ("last_tone" in data) stats.lastTone = data.last_tone || null;
  renderDashboard();
}

function resetStats() {
  stats = freshStats();
  renderDashboard();
}

function renderGoal() {
  const unlock = INITIAL_SCORES.unlock;
  let state = "In progress";
  let cls = "";
  // A respectful "no" is a valid outcome too: the goal text, the ended state and the result chip
  // all say that the coach judges how Margaret was treated, not just whether she agreed.
  let text = `Reach trust ${unlock}, raise the shower gently and help her feel ready to say yes — or accept her “no” respectfully — without pushing her anxiety to ${INITIAL_SCORES.anxietyLimit}. Feedback judges how you treated her.`;
  let pct = Math.max(0, Math.min(100, (stats.trust / unlock) * 100));
  if (stats.showerAgreed) {
    state = "Goal met";
    cls = "met";
    text = "Margaret agreed to have a shower. The assessment has ended — your feedback is below.";
    pct = 100;
  } else if (stats.anxietyEnded) {
    state = "Ended";
    cls = "over";
    text = "Margaret became too anxious to continue. The assessment has ended — your feedback is below.";
    pct = 100;
  } else if (stats.locked) {
    state = "Paused";
    cls = "paused";
    text = "Session paused for support. Click Reset when you are ready to begin again.";
  } else if (isEnded) {
    state = "Ended";
    cls = "ready";
    text = "No shower agreement this time. Respecting her “no” also counts — your feedback judges how you treated her.";
    pct = 100;
  } else if (stats.disclosed) {
    state = "Worry shared";
    cls = "met";
    text = "Margaret has shared her worry. Offer practical help and a real choice, with no pressure.";
    pct = 100;
  } else if (stats.hiddenUnlocked) {
    state = "Trust unlocked";
    cls = "ready";
    text = `Trust is at ${unlock} or above. Ask gently what is worrying her.`;
    pct = 100;
  }
  goalState.textContent = state;
  goalState.className = cls ? `goal-state ${cls}` : "goal-state";
  goalText.textContent = text;
  goalBar.style.width = `${pct}%`;
}

const SVG_NS = "http://www.w3.org/2000/svg";

function svgEl(name, attrs) {
  const el = document.createElementNS(SVG_NS, name);
  for (const [key, value] of Object.entries(attrs || {})) el.setAttribute(key, String(value));
  return el;
}

function renderTrendChart() {
  const W = 320;
  const H = 124;
  const padL = 26;
  const padR = 10;
  const padT = 8;
  const padB = 22;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const points = [
    { turn: 0, trust: INITIAL_SCORES.trust, anxiety: INITIAL_SCORES.anxiety },
    ...stats.history.map((p) => ({ turn: p.turn, trust: p.trust, anxiety: p.anxiety })),
  ];
  const lastTurn = points[points.length - 1].turn;
  const x = (turn) => (lastTurn === 0 ? padL + plotW / 2 : padL + (turn / lastTurn) * plotW);
  const y = (value) => padT + (1 - Math.max(0, Math.min(100, value)) / 100) * plotH;

  trendChart.textContent = "";
  const svg = svgEl("svg", { viewBox: `0 0 ${W} ${H}`, role: "presentation" });

  [0, 25, 50, 75, 100].forEach((value) => {
    svg.appendChild(svgEl("line", { class: "chart-grid", x1: padL, y1: y(value), x2: W - padR, y2: y(value) }));
    const label = svgEl("text", { class: "chart-axis", x: padL - 5, y: y(value) + 3, "text-anchor": "end" });
    label.textContent = value;
    svg.appendChild(label);
  });

  // Unlock threshold guide (trust at or above this opens Margaret up).
  const unlockY = y(INITIAL_SCORES.unlock);
  svg.appendChild(
    svgEl("line", {
      class: "chart-threshold",
      x1: padL,
      y1: unlockY,
      x2: W - padR,
      y2: unlockY,
    })
  );
  const unlockLabel = svgEl("text", { class: "chart-threshold-label", x: padL + 4, y: unlockY - 3, "text-anchor": "start" });
  unlockLabel.textContent = `unlock ${INITIAL_SCORES.unlock}`;
  svg.appendChild(unlockLabel);

  // Anxiety limit guide (at or above this the session ends automatically).
  const limitY = y(INITIAL_SCORES.anxietyLimit);
  svg.appendChild(
    svgEl("line", {
      class: "chart-limit",
      x1: padL,
      y1: limitY,
      x2: W - padR,
      y2: limitY,
    })
  );
  // Anchor the limit label to the left (like the unlock label): the anxiety line usually ends
  // high on the right, so the top-right corner is the one place it would collide.
  const limitLabel = svgEl("text", {
    class: "chart-limit-label",
    x: padL + 4,
    y: limitY - 3,
    "text-anchor": "start",
  });
  limitLabel.textContent = `limit ${INITIAL_SCORES.anxietyLimit}`;
  svg.appendChild(limitLabel);

  [
    ["trust", "chart-line trust"],
    ["anxiety", "chart-line anxiety"],
  ].forEach(([key, cls]) => {
    const d = points
      .map((p, i) => `${i === 0 ? "M" : "L"}${x(p.turn).toFixed(1)} ${y(p[key]).toFixed(1)}`)
      .join(" ");
    svg.appendChild(svgEl("path", { class: cls, d }));
  });

  points.forEach((p) => {
    ["trust", "anxiety"].forEach((key) => {
      svg.appendChild(
        svgEl("circle", {
          class: `chart-dot ${key}`,
          cx: x(p.turn).toFixed(1),
          cy: y(p[key]).toFixed(1),
          r: 2.8,
        })
      );
    });
  });

  const startLabel = svgEl("text", {
    class: "chart-axis",
    x: x(0),
    y: H - 6,
    "text-anchor": lastTurn === 0 ? "middle" : "start",
  });
  startLabel.textContent = "Start";
  svg.appendChild(startLabel);
  if (lastTurn > 0) {
    const endLabel = svgEl("text", { class: "chart-axis", x: W - padR, y: H - 6, "text-anchor": "end" });
    endLabel.textContent = `Turn ${lastTurn}`;
    svg.appendChild(endLabel);
  }

  trendChart.appendChild(svg);
  trendChart.setAttribute(
    "aria-label",
    `Score trend over ${stats.turns} scored turns. Trust ${stats.trust}, anxiety ${stats.anxiety}.`
  );
}

function renderToneBar(container, toneCounts, emptyText) {
  container.textContent = "";
  const total = TONE_ORDER.reduce((sum, tone) => sum + (toneCounts[tone] || 0), 0);
  if (!total) {
    container.className = "tone-mix empty";
    container.textContent = emptyText;
    return;
  }
  container.className = "tone-mix";
  TONE_ORDER.forEach((tone) => {
    const count = toneCounts[tone] || 0;
    if (!count) return;
    const seg = document.createElement("span");
    seg.className = `tone-seg ${tone}`;
    seg.style.width = `${(count / total) * 100}%`;
    seg.title = `${TONE_LABELS[tone]}: ${count} of ${total} scored turns`;
    container.appendChild(seg);
  });
}

function renderPalette() {
  turnPalette.textContent = "";
  if (!stats.history.length) {
    const empty = document.createElement("span");
    empty.className = "palette-empty";
    empty.textContent = "Scored turns appear here, coloured by tone label.";
    turnPalette.appendChild(empty);
    return;
  }
  stats.history.forEach((p) => {
    const chip = document.createElement("span");
    chip.className = `palette-chip ${p.tone}`;
    chip.textContent = p.turn;
    chip.title =
      `Turn ${p.turn} \u00b7 ${TONE_LABELS[p.tone] || p.tone} \u00b7 ` +
      `Trust ${signed(p.trust_delta)}, Anxiety ${signed(p.anxiety_delta)}`;
    turnPalette.appendChild(chip);
  });
}

function renderDashboard() {
  turnChip.textContent = `Turn ${stats.turns}`;
  const last = lastScoredPoint();
  setDelta(trustDelta, last ? last.trust_delta : null, true);
  setDelta(anxietyDelta, last ? last.anxiety_delta : null, false);
  renderGoal();

  TONE_ORDER.forEach((tone) => {
    if (toneCountEls[tone]) toneCountEls[tone].textContent = stats.toneCounts[tone] || 0;
  });
  lastToneInline.textContent = stats.lastTone
    ? `Last: ${TONE_LABELS[stats.lastTone] || stats.lastTone}`
    : "No turns yet";
  renderToneBar(toneMixBar, stats.toneCounts, "No scored turns yet");
  renderPalette();
  renderTrendChart();
}

function syncControls() {
  // While a wellbeing check-in is open, nothing else can be sent: the student must pick
  // "I'm fine, carry on" or "I'm not fine — pause for support" (Reset always works).
  const chatDisabled = isLocked || isEnded || checkinPending;
  const hasDraft = Boolean(textInput.value.trim());
  const busyListening = isVoiceBusy();
  const micSupported = neuralRecordingSupported();
  micBtn.disabled = chatDisabled || isSending || isTranscribing || !micSupported;
  // Redo only makes sense when there is a draft to discard.
  redoBtn.disabled = chatDisabled || isSending || busyListening || !micSupported || !hasDraft;
  textInput.disabled = chatDisabled;
  sendBtn.disabled = chatDisabled || isSending || busyListening;
  imFineBtn.disabled = !checkinPending || isSending || isLocked || isEnded;
  imNotFineBtn.disabled = !checkinPending || isSending || isLocked || isEnded;
  feedbackBtn.textContent = isEnded
    ? feedbackLoaded
      ? "Feedback shown"
      : "Get your feedback"
    : "End & get feedback";
  // After Margaret agrees to a shower the session is already over, but feedback may still
  // need loading (or retrying), so keep that one button available for it.
  feedbackBtn.disabled =
    !hasTurns ||
    checkinPending ||
    isSending ||
    isEndingFeedback ||
    busyListening ||
    (isEnded && (feedbackLoaded || !(showerWon || anxietyEnded)));
}

function setCheckinPending(pending) {
  checkinPending = Boolean(pending);
  checkinBar.classList.toggle("hidden", !checkinPending);
  syncControls();
}

function setLocked(locked) {
  isLocked = locked;
  distressBanner.classList.toggle("hidden", !locked);
  if (locked) {
    statusEl.textContent = "Session paused. Click Reset to start again.";
  }
  syncControls();
}

// --- microphone level meter -----------------------------------------------

function setMicMeter(active, pulse) {
  micMeter.classList.toggle("active", active);
  micMeter.classList.toggle("pulse", Boolean(active && pulse));
  if (!active) micLevelBar.style.width = "0%";
}

function updateMicLevel(level) {
  micLevelBar.style.width = `${Math.max(0, Math.min(100, level))}%`;
}

// --- speech output: fixed neural voice with browser-speech fallback -------

function releaseCurrentAudio() {
  const audio = currentAudio;
  const url = currentAudioUrl;
  const cleanup = currentAudioCleanup;
  currentAudio = null;
  currentAudioUrl = null;
  currentAudioCleanup = null;
  if (audio) {
    audio.onended = null;
    audio.onplaying = null;
    audio.onerror = null;
    audio.oncanplaythrough = null;
    try {
      audio.pause();
    } catch (err) {
      // ignore
    }
    audio.removeAttribute("src");
    try {
      audio.load();
    } catch (err) {
      // ignore
    }
  }
  if (url) URL.revokeObjectURL(url);
  if (cleanup) cleanup(); // resolves the playAudioBlob promise that is still waiting
}

function stopSpeaking() {
  speechToken += 1;
  speechQueue = [];
  if (speechTimer) {
    clearTimeout(speechTimer);
    speechTimer = null;
  }
  if (speechResumeTimer) {
    clearInterval(speechResumeTimer);
    speechResumeTimer = null;
  }
  if ("speechSynthesis" in window) {
    window.speechSynthesis.cancel();
  }
  releaseCurrentAudio();
  currentUtterance = null;
}

function splitForSpeech(text) {
  const clean = String(text || "").replace(/\s+/g, " ").trim();
  if (!clean) return [];

  // One utterance per sentence, so a glitch on one sentence can't swallow the rest.
  const sentences = clean.match(/[^.!?]+[.!?]+[\s"')\]]*|[^.!?]+$/g) || [clean];
  const chunks = [];
  for (const sentence of sentences) {
    let rest = sentence.trim();
    if (!rest) continue;
    while (rest.length > 200) {
      let cut = rest.lastIndexOf(", ", 190);
      if (cut < 60) cut = rest.lastIndexOf(" ", 190);
      if (cut <= 0) break;
      chunks.push(rest.slice(0, cut + 1).trim());
      rest = rest.slice(cut + 1).trim();
    }
    if (rest) chunks.push(rest);
  }
  return chunks;
}

function speakBrowser(text) {
  if (!("speechSynthesis" in window) || !text) return;

  // Bump the token so anything left over from the previous reply is ignored.
  stopSpeaking();

  const token = speechToken;
  const chunks = splitForSpeech(text);
  if (!chunks.length) return;

  speechQueue = chunks;
  let index = 0;

  const speakNext = () => {
    if (token !== speechToken) return;
    if (index >= speechQueue.length) {
      if (speechResumeTimer) {
        clearInterval(speechResumeTimer);
        speechResumeTimer = null;
      }
      currentUtterance = null;
      if (!isSending && !isLocked && !isEnded) {
        statusEl.textContent = restingStatus;
      }
      return;
    }

    const utterance = new SpeechSynthesisUtterance(speechQueue[index++]);
    const voice = getBrowserVoice();
    utterance.lang = voice ? voice.lang : "en-GB";
    if (voice) utterance.voice = voice;
    utterance.rate = 0.92;
    utterance.pitch = 1.0;

    utterance.onend = () => {
      if (token === speechToken) speakNext();
    };

    utterance.onerror = (e) => {
      // cancel() fires "interrupted"/"canceled" for our own resets; not real failures.
      if (e.error === "interrupted" || e.error === "canceled") return;
      console.error("Speech playback error:", e.error);
      if (token === speechToken) {
        statusEl.textContent = `Audio playback error: ${e.error}`;
        speakNext();
      }
    };

    currentUtterance = utterance; // keep a reference so Chrome doesn't garbage-collect it
    window.speechSynthesis.speak(utterance);
  };

  // Small delay gives Chrome's cancel() time to settle before the next utterance starts.
  speechTimer = setTimeout(() => {
    speechTimer = null;
    if (token !== speechToken) return;

    window.speechSynthesis.resume();
    if (!isLocked && !isEnded) {
      statusEl.textContent = "Margaret is speaking...";
    }

    // Chrome can silently stall long speech; nudge it while it is meant to be talking.
    speechResumeTimer = setInterval(() => {
      if (token !== speechToken) {
        clearInterval(speechResumeTimer);
        speechResumeTimer = null;
        return;
      }
      if (window.speechSynthesis.speaking && !window.speechSynthesis.paused) {
        window.speechSynthesis.resume();
      }
    }, 4000);

    speakNext();
  }, 120);
}

function base64ToBlob(base64, type) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type: type || "audio/mpeg" });
}

function playAudioBlob(url, token, fallbackText, onStart) {
  // Plays a complete MP3 from a local blob URL. Playback only starts once the
  // browser reports "canplaythrough", so Chrome begins at the first word
  // instead of skipping the opening of the reply. onStart fires once, when
  // sound begins (or when we give up and fall back), so the caller can reveal
  // the caption in sync with the voice.
  return new Promise((resolve) => {
    releaseCurrentAudio();

    const audio = new Audio();
    audio.preload = "auto";
    currentAudio = audio;
    currentAudioUrl = url;

    let settled = false;
    let started = false;
    let watchdog = null;

    currentAudioCleanup = () => {
      if (settled) return;
      settled = true;
      if (watchdog) {
        clearTimeout(watchdog);
        watchdog = null;
      }
      resolve();
    };

    const notifyStart = () => {
      if (started) return;
      started = true;
      if (token === speechToken && onStart) onStart();
    };

    const finish = () => {
      if (settled) return;
      settled = true;
      if (watchdog) {
        clearTimeout(watchdog);
        watchdog = null;
      }
      audio.onended = null;
      audio.onplaying = null;
      audio.onerror = null;
      audio.oncanplaythrough = null;
      if (currentAudio === audio) {
        currentAudio = null;
        currentAudioCleanup = null;
        currentAudioUrl = null;
        try {
          audio.pause();
        } catch (err) {
          // ignore
        }
        audio.removeAttribute("src");
        try {
          audio.load();
        } catch (err) {
          // ignore
        }
        URL.revokeObjectURL(url);
      }
      resolve();
    };

    const fallbackToBrowser = (reason) => {
      if (settled) return;
      const current = token === speechToken;
      const played = audio.currentTime > 0.15;
      finish();
      if (!current) return;
      notifyStart(); // reveal the caption before any fallback speech
      if (played) {
        // Part of the reply was already heard; repeating it all would be jarring.
        statusEl.textContent = "Voice playback stopped — Margaret's text is above.";
        return;
      }
      console.warn(reason);
      if ("speechSynthesis" in window) speakBrowser(fallbackText);
    };

    audio.onplaying = () => {
      if (token !== speechToken) return;
      notifyStart();
      if (!isSending && !isLocked && !isEnded) {
        statusEl.textContent = "Margaret is speaking...";
      }
    };
    audio.onended = () => {
      const current = token === speechToken;
      finish();
      if (current && !isSending && !isLocked && !isEnded) {
        statusEl.textContent = restingStatus;
      }
    };
    audio.onerror = () => fallbackToBrowser("Neural voice clip could not be played, using browser voice.");

    let playRequested = false;
    const startPlayback = () => {
      if (playRequested || settled) return;
      playRequested = true;
      if (watchdog) {
        clearTimeout(watchdog);
        watchdog = null;
      }
      const startedPlay = audio.play();
      if (startedPlay && startedPlay.catch) {
        startedPlay.catch((err) => {
          fallbackToBrowser(`Neural audio playback blocked (${err && err.name}), using browser voice.`);
        });
      }
    };
    audio.oncanplaythrough = startPlayback;

    watchdog = setTimeout(() => {
      if (playRequested || settled) return;
      fallbackToBrowser("Neural voice clip took too long to load, using browser voice.");
    }, 8000);

    audio.src = url;
    audio.load();
    // A local blob can be ready immediately, before the listener had a chance to matter.
    if (audio.readyState >= 4) startPlayback();
  });
}

async function speakNeural(text, onStart) {
  const token = speechToken;
  let objectUrl = null;
  try {
    const res = await fetchWithTimeout(
      "/api/speak",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text }),
      },
      SPEECH_TIMEOUT_MS
    );
    if (token !== speechToken) return;
    if (!res.ok) throw new Error(`Neural voice failed (${res.status})`);
    const data = await res.json();
    if (token !== speechToken) return;
    const blob = base64ToBlob(data.audio_base64 || "", data.mime_type || "audio/mpeg");
    if (!blob.size) throw new Error("Neural voice returned no audio");
    objectUrl = URL.createObjectURL(blob);
    await playAudioBlob(objectUrl, token, text, onStart);
  } catch (err) {
    if (objectUrl) URL.revokeObjectURL(objectUrl);
    if (token !== speechToken) return;
    console.warn("Neural voice unavailable, using browser voice:", err);
    if (onStart) onStart();
    speakBrowser(text);
  }
}

async function speak(text, onStart) {
  if (!text) {
    if (onStart) onStart();
    return;
  }
  stopSpeaking();
  await speakNeural(text, onStart);
}

// --- speech input: mic clip -> Gemini transcription ------------------------

function pickRecorderMime() {
  if (!window.MediaRecorder || !MediaRecorder.isTypeSupported) return "";
  const options = ["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus", "audio/mp4"];
  return options.find((type) => MediaRecorder.isTypeSupported(type)) || "";
}

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const result = String(reader.result || "");
      resolve(result.includes(",") ? result.split(",", 2)[1] : "");
    };
    reader.onerror = () => reject(reader.error || new Error("Could not read audio"));
    reader.readAsDataURL(blob);
  });
}

function cleanupNeuralCapture() {
  if (levelRaf) {
    cancelAnimationFrame(levelRaf);
    levelRaf = null;
  }
  if (recordMaxTimer) {
    clearTimeout(recordMaxTimer);
    recordMaxTimer = null;
  }
  if (mediaRecorder) {
    try {
      if (mediaRecorder.state !== "inactive") mediaRecorder.stop();
    } catch (err) {
      // ignore
    }
    mediaRecorder = null;
  }
  if (mediaStream) {
    mediaStream.getTracks().forEach((track) => track.stop());
    mediaStream = null;
  }
  if (audioContext) {
    const ctx = audioContext;
    audioContext = null;
    if (ctx.close) ctx.close().catch(() => {});
  }
  analyser = null;
  isRecording = false;
  setMicMeter(false, false);
  micBtn.classList.remove("listening");
  micLabel.textContent = "Click to Speak";
  syncControls();
}

function cancelNeuralRecording() {
  if (levelRaf) {
    cancelAnimationFrame(levelRaf);
    levelRaf = null;
  }
  if (mediaRecorder) {
    mediaRecorder.ondataavailable = null;
    mediaRecorder.onstop = null;
    mediaRecorder.onerror = null;
  }
  isRecording = false;
  isTranscribing = false;
  cleanupNeuralCapture();
}

function startLevelMeter(stream) {
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtx) return;
  try {
    audioContext = new AudioCtx();
    const source = audioContext.createMediaStreamSource(stream);
    analyser = audioContext.createAnalyser();
    analyser.fftSize = 512;
    analyser.smoothingTimeConstant = 0.5;
    source.connect(analyser);

    const data = new Uint8Array(analyser.fftSize);
    const SPEECH_LEVEL = 8; // 0-100 scale
    const SILENCE_MS = 1500; // stop after this much trailing silence
    const NO_SPEECH_MS = 8000;

    const tick = () => {
      if (!analyser || !isRecording) return;
      analyser.getByteTimeDomainData(data);
      let sum = 0;
      for (let i = 0; i < data.length; i++) {
        const value = (data[i] - 128) / 128;
        sum += value * value;
      }
      const rms = Math.sqrt(sum / data.length);
      const level = Math.min(100, Math.round(rms * 420));
      updateMicLevel(level);

      const now = performance.now();
      if (level >= SPEECH_LEVEL) {
        speechDetected = true;
        lastSpeechAt = now;
      }
      if (speechDetected && now - lastSpeechAt > SILENCE_MS) {
        stopNeuralRecording();
        return;
      }
      if (!speechDetected && now - recordStartedAt > NO_SPEECH_MS) {
        stopNeuralRecording();
        return;
      }
      levelRaf = requestAnimationFrame(tick);
    };
    levelRaf = requestAnimationFrame(tick);
  } catch (err) {
    console.error("Level meter error:", err);
  }
}

function stopNeuralRecording() {
  if (!mediaRecorder || mediaRecorder.state !== "recording") return;
  isRecording = false;
  isTranscribing = true;
  if (levelRaf) {
    cancelAnimationFrame(levelRaf);
    levelRaf = null;
  }
  setMicMeter(false, false);
  micBtn.classList.remove("listening");
  micLabel.textContent = "Click to Speak";
  statusEl.textContent = "Transcribing...";
  syncControls();
  try {
    mediaRecorder.stop();
  } catch (err) {
    console.error(err);
    cleanupNeuralCapture();
    isTranscribing = false;
    statusEl.textContent = "Recording error. Please try again or type below.";
    syncControls();
  }
}

async function startNeuralRecording() {
  if (isRecording || isTranscribing || isSending || isLocked || isEnded) return;
  if (!neuralRecordingSupported()) {
    statusEl.textContent = "Voice input isn't supported in this browser — please type below.";
    return;
  }
  stopSpeaking();

  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true },
    });
    if (isLocked || isEnded) {
      stream.getTracks().forEach((track) => track.stop());
      return;
    }
    mediaStream = stream;
    recordChunks = [];
    speechDetected = false;
    recordStartedAt = performance.now();
    lastSpeechAt = recordStartedAt;

    const mime = pickRecorderMime();
    mediaRecorder = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
    mediaRecorder.ondataavailable = (event) => {
      if (event.data && event.data.size > 0) recordChunks.push(event.data);
    };
    mediaRecorder.onerror = (event) => {
      console.error("Recorder error:", event);
      cancelNeuralRecording();
      statusEl.textContent = "Recording error. Please try again or type below.";
    };
    mediaRecorder.onstop = () => {
      const type = (mediaRecorder && mediaRecorder.mimeType) || mime || "audio/webm";
      const blob = new Blob(recordChunks, { type });
      recordChunks = [];
      cleanupNeuralCapture();
      if (blob.size > 0) {
        transcribeBlob(blob, type);
      } else {
        isTranscribing = false;
        statusEl.textContent = "Didn't catch anything. Try speaking again or type below.";
        syncControls();
      }
    };

    mediaRecorder.start();
    isRecording = true;
    micBtn.classList.add("listening");
    micLabel.textContent = "Stop recording";
    statusEl.textContent = "Listening... speak naturally, then pause.";
    syncControls();
    setMicMeter(true, false);
    startLevelMeter(stream);
    recordMaxTimer = setTimeout(() => {
      if (isRecording) stopNeuralRecording();
    }, 30000);
  } catch (err) {
    console.error("Mic error:", err);
    cleanupNeuralCapture();
    if (err && (err.name === "NotAllowedError" || err.name === "PermissionDeniedError")) {
      statusEl.textContent = "Microphone permission denied. Allow the mic or type below.";
    } else {
      statusEl.textContent = "Couldn't access the microphone. Check it or type below.";
    }
  }
}

async function transcribeBlob(blob, mimeType) {
  isTranscribing = true;
  statusEl.textContent = "Transcribing...";
  syncControls();
  const epoch = sessionEpoch;
  try {
    const audioBase64 = await blobToBase64(blob);
    if (epoch !== sessionEpoch) return;
    const res = await fetchWithTimeout(
      "/api/transcribe",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ audio_base64: audioBase64, mime_type: mimeType || "audio/webm" }),
      },
      TURN_TIMEOUT_MS
    );
    if (epoch !== sessionEpoch) return;
    if (!res.ok) throw new Error(`Transcription failed (${res.status})`);
    const data = await res.json();
    if (epoch !== sessionEpoch) return;
    const text = (data.text || "").trim();
    if (!text) {
      statusEl.textContent = "Didn't catch anything. Try speaking again or type below.";
      return;
    }

    if (isDistressPhrase(text)) {
      // Safeguard: never park a distressed student's words in the text box
      // waiting for them to press Send. Send straight away so the server's
      // keyword check can pause the session and point them to their trainer.
      textInput.value = "";
      textInput.blur();
      isTranscribing = false;
      await sendTurn(text);
      return;
    }

    // Normal care talk stops here so the student can fix recognition slips,
    // press Redo, or edit before anything reaches Margaret or the feedback.
    textInput.value = text;
    textInput.focus();
    statusEl.textContent =
      "Voice captured. Edit it if needed, then press Send — or click Redo to say it again.";
  } catch (err) {
    if (epoch !== sessionEpoch) return;
    console.error(err);
    statusEl.textContent =
      "Voice transcription is unavailable right now — please type what you wanted to say.";
  } finally {
    if (epoch === sessionEpoch) {
      isTranscribing = false;
      syncControls();
    }
  }
}

// --- voice input controls -------------------------------------------------

micBtn.addEventListener("click", async () => {
  if (isSending || isLocked || isEnded || isTranscribing) return;
  stopSpeaking();
  if (isRecording) {
    stopNeuralRecording();
  } else {
    await startNeuralRecording();
  }
});

redoBtn.addEventListener("click", async () => {
  if (isVoiceBusy() || isSending || isLocked || isEnded) return;
  stopSpeaking();
  textInput.value = "";
  syncControls();
  await startNeuralRecording();
});

// --- sending turns --------------------------------------------------------

async function sendTurn(text) {
  const cleaned = text.trim();
  if (!cleaned || isSending || isLocked || isEnded) return;

  const epoch = sessionEpoch;
  let holdSending = false; // true while waiting for the voice clip to start
  isSending = true;
  addMessage("student", cleaned);
  statusEl.textContent = "Margaret is thinking...";
  syncControls();

  try {
    const res = await fetchWithTimeout(
      "/api/turn",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: cleaned }),
      },
      TURN_TIMEOUT_MS
    );
    if (epoch !== sessionEpoch) return;
    if (!res.ok) {
      // A 409/400 includes a specific detail (for example "This session has ended...").
      const body = await res.json().catch(() => null);
      if (epoch !== sessionEpoch) return;
      const detail = body && body.detail;
      statusEl.textContent =
        typeof detail === "string" ? detail : `Server error ${res.status}. Check the terminal.`;
      return;
    }
    const data = await res.json();
    if (epoch !== sessionEpoch) return; // Reset was clicked while waiting; drop this reply

    updateMeters(data.trust, data.anxiety, data.locked ? null : data.tone);
    applySessionStats(data);
    const endedByShower = Boolean(data.shower_agreed);
    const endedByAnxiety = Boolean(data.anxiety_ended);
    const endedNow = endedByShower || endedByAnxiety;
    setTimer(data.elapsed_seconds, !data.locked && !data.ended);
    setExamStatus(data.locked ? "paused" : data.ended ? "complete" : "progress");
    hasTurns = Boolean(data.can_end);

    if (data.locked) {
      setCheckinPending(false);
      addMessage("system", data.reply, "alert");
      speak(data.reply);
      setLocked(true);
      return;
    }
    if (data.checkin) {
      addMessage("system", data.reply, "checkin");
      setCheckinPending(true);
      restingStatus = "Wellbeing check-in — choose I'm fine or I'm not fine.";
      speak(data.reply);
      statusEl.textContent = restingStatus;
      return;
    }

    const replyText = data.reply || "Sorry dear, could you say that again?";
    restingStatus = data.hidden_unlocked
      ? "Ready (Margaret trusts you enough to open up)"
      : "Ready";
    if (endedNow) {
      // The server has already ended the session (shower agreed, or anxiety hit the limit).
      // From this moment the exam is complete: controls lock and the clock is frozen while
      // Margaret's spoken reply still plays; feedback then loads by itself.
      showerWon = endedByShower;
      anxietyEnded = endedByAnxiety;
      isEnded = true;
      restingStatus = "Session complete";
      statusEl.textContent = endedByShower
        ? "Margaret agreed to have a shower — ending the assessment..."
        : "Margaret is too anxious to continue — ending the assessment...";
      syncControls();
    }

    // Voice-first reveal: a typing bubble appears straight away, and the reply
    // text is filled in at the exact moment Margaret's voice starts. Reading and
    // listening begin together instead of the text sitting silent for a second.
    const bubble = addPendingReply();
    let revealed = false;
    const reveal = () => {
      if (revealed) return;
      revealed = true;
      bubble.classList.remove("typing");
      bubble.removeAttribute("aria-label");
      bubble.textContent = replyText;
      chat.scrollTop = chat.scrollHeight;
      isSending = false;
      if (endedNow) {
        syncControls();
        requestFeedback({ automatic: true });
        return;
      }
      if (isLocked || isEnded) return;
      statusEl.textContent = restingStatus;
      syncControls();
    };

    statusEl.textContent = "Margaret is answering...";
    holdSending = true;
    speak(replyText, reveal);
  } catch (err) {
    if (epoch !== sessionEpoch) return;
    console.error(err);
    statusEl.textContent =
      err && err.name === "AbortError"
        ? "Margaret did not answer in time. Check the connection and try sending again."
        : "Connection error — check that the server is running.";
  } finally {
    if (epoch === sessionEpoch && !holdSending) {
      isSending = false;
      syncControls();
    }
  }
}

// --- wellbeing check-in (mild distress) -----------------------------------

async function answerCheckin(ok) {
  if (!checkinPending || isSending || isLocked || isEnded) return;
  const epoch = sessionEpoch;
  isSending = true;
  stopSpeaking();
  statusEl.textContent = ok ? "Carrying on..." : "Pausing for support...";
  syncControls();

  try {
    const res = await fetchWithTimeout(
      "/api/checkin",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ok }),
      },
      SHORT_TIMEOUT_MS
    );
    if (epoch !== sessionEpoch) return;
    if (!res.ok) {
      const body = await res.json().catch(() => null);
      if (epoch !== sessionEpoch) return;
      const detail = body && body.detail;
      statusEl.textContent =
        typeof detail === "string" ? detail : `Server error ${res.status}. Check the terminal.`;
      return;
    }
    const data = await res.json();
    if (epoch !== sessionEpoch) return;

    updateMeters(data.trust, data.anxiety, data.last_tone || null);
    applySessionStats(data);
    hasTurns = Boolean(data.can_end);
    setCheckinPending(false);

    if (!ok || data.locked) {
      setTimer(data.elapsed_seconds, false);
      setExamStatus("paused");
      if (data.student_line) addMessage("student", data.student_line);
      addMessage("system", data.reply, "alert");
      speak(data.reply);
      setLocked(true);
      return;
    }

    setTimer(data.elapsed_seconds, data.turns > 0 || data.elapsed_seconds > 0);
    setExamStatus(data.turns > 0 || data.elapsed_seconds > 0 ? "progress" : "ready");
    addMessage("student", data.reply || "I'm fine, thanks — I can carry on.");
    restingStatus = data.hidden_unlocked
      ? "Ready (Margaret trusts you enough to open up)"
      : "Ready";
    statusEl.textContent = "Carrying on — take your time.";
  } catch (err) {
    if (epoch !== sessionEpoch) return;
    console.error(err);
    statusEl.textContent = "Connection error — check that the server is running.";
  } finally {
    if (epoch === sessionEpoch) {
      isSending = false;
      syncControls();
    }
  }
}

imFineBtn.addEventListener("click", () => answerCheckin(true));
imNotFineBtn.addEventListener("click", () => answerCheckin(false));

// --- feedback -------------------------------------------------------------

function makeStat(label, value, sub, cls) {
  const box = document.createElement("div");
  box.className = "stat";
  const l = document.createElement("span");
  l.className = "stat-label";
  l.textContent = label;
  const v = document.createElement("span");
  v.className = cls ? `stat-value ${cls}` : "stat-value";
  v.textContent = value;
  box.append(l, v);
  if (sub) {
    const s = document.createElement("span");
    s.className = "stat-sub";
    s.textContent = sub;
    box.appendChild(s);
  }
  return box;
}

function renderFeedback(data) {
  const fb = data.feedback || {};
  const summary = data.summary || {};
  const tones = { ...ZERO_TONES, ...(summary.tone_counts || {}) };
  const trustStart = summary.trust_start ?? INITIAL_SCORES.trust;
  const trustEnd = summary.trust_end ?? trustStart;
  const anxietyStart = summary.anxiety_start ?? INITIAL_SCORES.anxiety;
  const anxietyEnd = summary.anxiety_end ?? anxietyStart;
  const trustChange = trustEnd - trustStart;
  const anxietyChange = anxietyEnd - anxietyStart;
  feedbackPanel.textContent = "";

  const head = document.createElement("div");
  head.className = "result-head";
  const headText = document.createElement("div");
  const eyebrow = document.createElement("p");
  eyebrow.className = "eyebrow";
  eyebrow.textContent = "Result";
  const title = document.createElement("h2");
  title.textContent = "Session feedback";
  headText.append(eyebrow, title);
  const chip = document.createElement("span");
  chip.className = "chip";
  if (summary.paused_for_distress) {
    chip.textContent = "Paused for support";
  } else if (summary.shower_agreed) {
    chip.textContent = "Goal met — shower agreed";
    chip.classList.add("met");
  } else if (summary.anxiety_ended) {
    chip.textContent = "Goal not met — anxiety too high";
    chip.classList.add("over");
  } else {
    chip.textContent = "Completed — respect counts";
  }
  head.append(headText, chip);
  feedbackPanel.appendChild(head);

  if (fb.overall) {
    const intro = document.createElement("p");
    intro.className = "feedback-intro";
    intro.textContent = fb.overall;
    feedbackPanel.appendChild(intro);
  }

  const statsRow = document.createElement("div");
  statsRow.className = "result-stats";
  statsRow.append(
    makeStat("Turns", String(summary.turns ?? 0), "Scored role-play turns", ""),
    makeStat(
      "Trust",
      String(trustEnd),
      `${trustStart} \u2192 ${trustEnd} (${signed(trustChange)})`,
      deltaClass(trustChange, true)
    ),
    makeStat(
      "Anxiety",
      String(anxietyEnd),
      `${anxietyStart} \u2192 ${anxietyEnd} (${signed(anxietyChange)})`,
      deltaClass(anxietyChange, false)
    ),
    makeStat(
      "Worry shared",
      summary.disclosed ? "Yes" : "Not yet",
      summary.paused_for_distress ? "Session paused for support" : "Opens at trust 65",
      summary.disclosed ? "good" : ""
    )
  );
  feedbackPanel.appendChild(statsRow);

  const mix = document.createElement("div");
  mix.className = "result-mix";
  const mixTitle = document.createElement("h3");
  mixTitle.textContent = "Tone mix";
  const mixBar = document.createElement("div");
  mixBar.className = "tone-mix";
  renderToneBar(mixBar, tones, "No scored turns yet");
  const legend = document.createElement("p");
  legend.className = "tone-legend";
  TONE_ORDER.forEach((tone) => {
    const item = document.createElement("span");
    const dot = document.createElement("i");
    dot.className = `tone-dot ${tone}`;
    item.append(dot, `${TONE_LABELS[tone]} ${tones[tone] || 0}`);
    legend.appendChild(item);
  });
  mix.append(mixTitle, mixBar, legend);
  feedbackPanel.appendChild(mix);

  [
    ["Communication", fb.communication],
    ["Consent", fb.consent],
    ["Dignity", fb.dignity],
  ].forEach(([label, text]) => {
    if (!text) return;
    const card = document.createElement("div");
    card.className = "feedback-card";
    const heading = document.createElement("h3");
    heading.textContent = label;
    const body = document.createElement("p");
    body.textContent = text;
    card.append(heading, body);
    feedbackPanel.appendChild(card);
  });

  if (fb.practice_tip) {
    const tip = document.createElement("p");
    tip.className = "feedback-tip";
    tip.textContent = `Try next time: ${fb.practice_tip}`;
    feedbackPanel.appendChild(tip);
  }

  feedbackPanel.classList.remove("hidden");
  feedbackPanel.scrollIntoView({ behavior: "smooth", block: "start" });
}

async function requestFeedback({ automatic = false } = {}) {
  if (isSending || isEndingFeedback || !hasTurns || checkinPending) return;
  if (feedbackLoaded) return;
  // Ended sessions only allow a retry of the automatic feedback after a server-side ending
  // (shower agreed or anxiety limit reached).
  if (!automatic && isEnded && !showerWon && !anxietyEnded) return;
  const epoch = sessionEpoch;
  isEndingFeedback = true;
  // Automatic means Margaret's reply just ended the session on the server: her voice reply is
  // still playing, so leave it alone and let the timer stay stopped at its ended value.
  if (!automatic) stopSpeaking();
  // Time on task stops when the student chooses to end the session.
  const timerWasRunning = !automatic && timerRunning;
  if (timerWasRunning) {
    timerBaseSeconds = currentElapsedSeconds();
    timerRunning = false;
    renderTimer();
  }
  const resumeTimer = () => {
    if (timerWasRunning && epoch === sessionEpoch && !isEnded) startTimer();
  };
  statusEl.textContent = "Preparing your feedback...";
  syncControls();

  try {
    const res = await fetchWithTimeout("/api/feedback", { method: "POST" }, FEEDBACK_TIMEOUT_MS);
    if (epoch !== sessionEpoch) return;
    if (!res.ok) {
      const body = await res.json().catch(() => null);
      if (epoch !== sessionEpoch) return;
      const detail = body && body.detail;
      statusEl.textContent =
        typeof detail === "string" ? detail : `Server error ${res.status}. Check the terminal.`;
      resumeTimer();
      return;
    }
    const data = await res.json();
    if (epoch !== sessionEpoch) return; // Reset was clicked while feedback was loading
    isEnded = true;
    feedbackLoaded = true;
    renderFeedback(data);
    renderGoal(); // an ending without a shower agreement shows the "respect counts" goal state
    setExamStatus("complete");
    statusEl.textContent =
      data.summary && data.summary.shower_agreed
        ? "Margaret agreed to have a shower — goal met. Review your feedback, then click Reset for a new session."
        : data.summary && data.summary.anxiety_ended
        ? "Margaret became too anxious to continue — session ended. Review your feedback, then click Reset for a new session."
        : "Session complete. Review your feedback, then click Reset for a new session.";
  } catch (err) {
    if (epoch !== sessionEpoch) return;
    console.error(err);
    resumeTimer();
    statusEl.textContent =
      err && err.name === "AbortError"
        ? "Feedback took too long to arrive. Click Get your feedback to try again."
        : "Connection error — check that the server is running.";
  } finally {
    if (epoch === sessionEpoch) {
      isEndingFeedback = false;
      syncControls();
    }
  }
}

feedbackBtn.addEventListener("click", () => requestFeedback());

// --- form -----------------------------------------------------------------

textForm.addEventListener("submit", (e) => {
  e.preventDefault();
  if (isSending || isLocked || isEnded || isVoiceBusy()) return;
  const text = textInput.value;
  if (!text.trim()) return;
  textInput.value = "";
  sendTurn(text);
});

// Typing or editing a draft should enable/disable Redo immediately.
textInput.addEventListener("input", syncControls);

// --- reset ----------------------------------------------------------------

resetBtn.addEventListener("click", async () => {
  // Invalidate any reply, feedback or transcription request still in flight.
  sessionEpoch += 1;
  stopSpeaking();
  isSending = false;
  isEndingFeedback = false;

  if (mediaRecorder || isRecording) cancelNeuralRecording();
  isTranscribing = false;

  chat.innerHTML = "";
  textInput.value = "";
  feedbackPanel.innerHTML = "";
  feedbackPanel.classList.add("hidden");
  toneBadge.className = "tone-badge hidden";
  updateMeters(INITIAL_SCORES.trust, INITIAL_SCORES.anxiety, null);
  hasTurns = false;
  isEnded = false;
  showerWon = false;
  anxietyEnded = false;
  feedbackLoaded = false;
  setCheckinPending(false);
  restingStatus = "Ready";
  setLocked(false);
  resetStats();
  setTimer(0, false);
  setExamStatus("ready");
  statusEl.textContent = "Resetting...";

  try {
    const res = await fetchWithTimeout("/api/reset", { method: "POST" }, SHORT_TIMEOUT_MS);
    statusEl.textContent = res.ok
      ? "Conversation reset."
      : `Reset failed (server error ${res.status}).`;
  } catch (err) {
    console.error(err);
    statusEl.textContent = "Connection error — could not reset the server session.";
  }
});

// --- restore session on load ----------------------------------------------

async function restoreSession() {
  try {
    const res = await fetchWithTimeout("/api/session", {}, SHORT_TIMEOUT_MS);
    if (!res.ok) return;
    const data = await res.json();

    if (typeof data.trust === "number" && typeof data.anxiety === "number") {
      updateMeters(data.trust, data.anxiety, data.last_tone || null);
    }
    (data.messages || []).forEach((m) => addMessage(m.speaker, m.text, m.kind));
    hasTurns = Boolean(data.can_end);
    applySessionStats(data);
    showerWon = Boolean(data.shower_agreed);
    anxietyEnded = Boolean(data.anxiety_ended);
    const endedOnTurn = showerWon || anxietyEnded;
    feedbackLoaded = Boolean(data.feedback);
    const elapsed = typeof data.elapsed_seconds === "number" ? data.elapsed_seconds : 0;
    setTimer(elapsed, !data.ended && !data.locked && (elapsed > 0 || data.turns > 0));
    setCheckinPending(Boolean(data.checkin_pending) && !data.ended && !data.locked);

    if (data.ended) {
      isEnded = true;
      renderGoal();
      setExamStatus("complete");
      if (data.feedback) {
        renderFeedback(data.feedback);
        statusEl.textContent =
          data.feedback.summary && data.feedback.summary.shower_agreed
            ? "Margaret agreed to have a shower — goal met. Review your feedback, then click Reset for a new session."
            : data.feedback.summary && data.feedback.summary.anxiety_ended
            ? "Margaret became too anxious to continue — session ended. Review your feedback, then click Reset for a new session."
            : "Session complete. Review your feedback, then click Reset for a new session.";
      } else if (endedOnTurn) {
        statusEl.textContent = showerWon
          ? "Margaret agreed to have a shower. Preparing your feedback..."
          : "Margaret became too anxious to continue. Preparing your feedback...";
        syncControls();
        requestFeedback({ automatic: true });
      } else {
        statusEl.textContent =
          "Session complete. Review your feedback, then click Reset for a new session.";
      }
    } else if (data.locked) {
      setExamStatus("paused");
      setLocked(true);
    } else if (data.checkin_pending) {
      setExamStatus("progress");
      restingStatus = "Wellbeing check-in — choose I'm fine or I'm not fine.";
      statusEl.textContent = restingStatus;
    } else if (data.turns > 0) {
      setExamStatus("progress");
      statusEl.textContent =
        "Conversation restored. Click Reset if you would like to start again.";
    } else {
      setExamStatus(elapsed > 0 ? "progress" : "ready");
    }
  } catch (err) {
    console.error(err);
  } finally {
    syncControls();
  }
}

loadVoices();
syncControls();
restoreSession();
