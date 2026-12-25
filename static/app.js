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
const micMeter = document.getElementById("micMeter");
const micLevelBar = document.getElementById("micLevelBar");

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

// --- messages, meters, controls -------------------------------------------

function addMessage(sender, text) {
  const div = document.createElement("div");
  div.className = `msg ${sender}`;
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

function syncControls() {
  const chatDisabled = isLocked || isEnded;
  const hasDraft = Boolean(textInput.value.trim());
  const busyListening = isVoiceBusy();
  const micSupported = neuralRecordingSupported();
  micBtn.disabled = chatDisabled || isSending || isTranscribing || !micSupported;
  // Redo only makes sense when there is a draft to discard.
  redoBtn.disabled = chatDisabled || isSending || busyListening || !micSupported || !hasDraft;
  textInput.disabled = chatDisabled;
  sendBtn.disabled = chatDisabled || isSending || busyListening;
  feedbackBtn.disabled = isEnded || !hasTurns || isSending || isEndingFeedback || busyListening;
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
    const res = await fetch("/api/speak", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text }),
    });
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
  micBtn.textContent = "🎤 Click to Speak";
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
  micBtn.textContent = "🎤 Click to Speak";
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
    micBtn.textContent = "⏹ Stop recording";
    statusEl.textContent = "Listening... speak naturally, then pause.";
    syncControls();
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
    const res = await fetch("/api/transcribe", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ audio_base64: audioBase64, mime_type: mimeType || "audio/webm" }),
    });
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
    const res = await fetch("/api/turn", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: cleaned }),
    });
    if (epoch !== sessionEpoch) return;
    if (!res.ok) {
      statusEl.textContent = `Server error ${res.status}. Check the terminal.`;
      return;
    }
    const data = await res.json();
    if (epoch !== sessionEpoch) return; // Reset was clicked while waiting; drop this reply

    updateMeters(data.trust, data.anxiety, data.locked ? null : data.tone);
    hasTurns = Boolean(data.can_end);

    if (data.locked) {
      addMessage("system", data.reply);
      speak(data.reply);
      setLocked(true);
      return;
    }
    if (data.checkin) {
      addMessage("system", data.reply);
      restingStatus = "Ready";
      speak(data.reply);
      statusEl.textContent = restingStatus;
      return;
    }

    const replyText = data.reply || "Sorry dear, could you say that again?";
    restingStatus = data.hidden_unlocked
      ? "Ready (Margaret trusts you enough to open up)"
      : "Ready";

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
      if (isLocked || isEnded) return;
      statusEl.textContent = restingStatus;
      isSending = false;
      syncControls();
    };

    statusEl.textContent = "Margaret is answering...";
    holdSending = true;
    speak(replyText, reveal);
  } catch (err) {
    if (epoch !== sessionEpoch) return;
    console.error(err);
    statusEl.textContent = "Connection error — check that the server is running.";
  } finally {
    if (epoch === sessionEpoch && !holdSending) {
      isSending = false;
      syncControls();
    }
  }
}

// --- feedback -------------------------------------------------------------

function renderFeedback(data) {
  const fb = data.feedback || {};
  const summary = data.summary || {};
  feedbackPanel.innerHTML = "";

  const title = document.createElement("h2");
  title.textContent = "Session feedback";
  feedbackPanel.appendChild(title);

  if (fb.overall) {
    const intro = document.createElement("p");
    intro.className = "feedback-intro";
    intro.textContent = fb.overall;
    feedbackPanel.appendChild(intro);
  }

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

  if (summary.tone_counts) {
    const tones = summary.tone_counts;
    const stats = document.createElement("p");
    stats.className = "feedback-stats";
    stats.textContent =
      `Turns: ${summary.turns} · Trust ${summary.trust_start} → ${summary.trust_end} · ` +
      `Anxiety ${summary.anxiety_start} → ${summary.anxiety_end} · ` +
      `Gentle ${tones.gentle}, neutral ${tones.neutral}, rushed ${tones.rushed}, forceful ${tones.forceful}`;
    feedbackPanel.appendChild(stats);
  }

  feedbackPanel.classList.remove("hidden");
  feedbackPanel.scrollIntoView({ behavior: "smooth", block: "start" });
}

feedbackBtn.addEventListener("click", async () => {
  if (isEnded || isSending || isEndingFeedback || !hasTurns) return;
  const epoch = sessionEpoch;
  isEndingFeedback = true;
  stopSpeaking();
  statusEl.textContent = "Preparing your feedback...";
  syncControls();

  try {
    const res = await fetch("/api/feedback", { method: "POST" });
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
    if (epoch !== sessionEpoch) return; // Reset was clicked while feedback was loading
    isEnded = true;
    renderFeedback(data);
    statusEl.textContent = "Session complete. Review your feedback, then click Reset for a new session.";
  } catch (err) {
    if (epoch !== sessionEpoch) return;
    console.error(err);
    statusEl.textContent = "Connection error — check that the server is running.";
  } finally {
    if (epoch === sessionEpoch) {
      isEndingFeedback = false;
      syncControls();
    }
  }
});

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
  updateMeters(40, 35, null);
  hasTurns = false;
  isEnded = false;
  restingStatus = "Ready";
  setLocked(false);
  statusEl.textContent = "Resetting...";

  try {
    const res = await fetch("/api/reset", { method: "POST" });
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
    const res = await fetch("/api/session");
    if (!res.ok) return;
    const data = await res.json();

    if (typeof data.trust === "number" && typeof data.anxiety === "number") {
      updateMeters(data.trust, data.anxiety, data.last_tone || null);
    }
    (data.messages || []).forEach((m) => addMessage(m.speaker, m.text));
    hasTurns = Boolean(data.can_end);

    if (data.ended) {
      isEnded = true;
      if (data.feedback) renderFeedback(data.feedback);
      statusEl.textContent =
        "Session complete. Review your feedback, then click Reset for a new session.";
    } else if (data.locked) {
      setLocked(true);
    } else if (data.turns > 0) {
      statusEl.textContent =
        "Conversation restored. Click Reset if you would like to start again.";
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
