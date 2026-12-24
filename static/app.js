const chat = document.getElementById("chat");
const statusEl = document.getElementById("status");
const micBtn = document.getElementById("micBtn");
const resetBtn = document.getElementById("resetBtn");
const textForm = document.getElementById("textForm");
const textInput = document.getElementById("textInput");
const sendBtn = document.getElementById("sendBtn");
const trustVal = document.getElementById("trustVal");
const anxietyVal = document.getElementById("anxietyVal");
const trustBar = document.getElementById("trustBar");
const anxietyBar = document.getElementById("anxietyBar");
const toneBadge = document.getElementById("toneBadge");
const distressBanner = document.getElementById("distressBanner");

let voices = [];
let lockedVoice = null;
let listening = false;
let isSending = false;
let isLocked = false;
let finalTranscript = "";
let interimTranscript = "";
let silenceTimer = null;
let currentUtterance = null;

function pickMargaretVoice() {
  voices = window.speechSynthesis.getVoices();
  if (!voices.length) return null;

  // Lock onto one voice for the whole session
  if (!lockedVoice) {
    lockedVoice =
      voices.find((v) => v.name.includes("Sonia")) ||
      voices.find((v) => v.name === "Google UK English Female") ||
      voices.find((v) => v.lang === "en-GB" && v.localService) ||
      voices.find((v) => v.lang === "en-GB") ||
      voices.find((v) => v.lang.startsWith("en"));

    if (lockedVoice) {
      console.log("Locked voice:", lockedVoice.name, "| local:", lockedVoice.localService);
    }
  }
  return lockedVoice;
}

function loadVoices() {
  lockedVoice = null;
  pickMargaretVoice();
}
loadVoices();
if ("speechSynthesis" in window) {
  window.speechSynthesis.onvoiceschanged = loadVoices;
}

function addMessage(sender, text) {
  const div = document.createElement("div");
  div.className = `msg ${sender}`;
  div.textContent = text;
  chat.appendChild(div);
  chat.scrollTop = chat.scrollHeight;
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

function setLocked(locked) {
  isLocked = locked;
  micBtn.disabled = locked;
  textInput.disabled = locked;
  sendBtn.disabled = locked;
  distressBanner.classList.toggle("hidden", !locked);
  if (locked) {
    statusEl.textContent = "Session paused. Click Reset to start again.";
  }
}

function speak(text) {
  if (!("speechSynthesis" in window) || !text) return;

  window.speechSynthesis.cancel();
  window.speechSynthesis.resume();

  // Small delay prevents Chrome from dropping playback right after cancel()
  setTimeout(() => {
  currentUtterance = new SpeechSynthesisUtterance(text);
  const voice = pickMargaretVoice();

  currentUtterance.lang = voice ? voice.lang : "en-GB";
  if (voice) currentUtterance.voice = voice;
  currentUtterance.rate = 0.92;
  currentUtterance.pitch = 1.0;

  currentUtterance.onend = () => {
    currentUtterance = null;
  };

  currentUtterance.onerror = (e) => {
    console.error("Speech playback error:", e.error);
    statusEl.textContent = `Audio playback error: ${e.error}`;
    currentUtterance = null;
  };

  window.speechSynthesis.speak(currentUtterance);
}, 100);
}

async function sendTurn(text) {
  const cleaned = text.trim();
  if (!cleaned || isSending || isLocked) return;

  isSending = true;
  addMessage("student", cleaned);
  statusEl.textContent = "Margaret is thinking...";
  micBtn.disabled = true;

  try {
    const res = await fetch("/api/turn", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: cleaned }),
    });
    if (!res.ok) {
      statusEl.textContent = `Server error ${res.status}. Check the terminal.`;
      return;
    }
    const data = await res.json();
    updateMeters(data.trust, data.anxiety, data.locked ? null : data.tone);

    if (data.locked) {
      addMessage("system", data.reply);
      speak(data.reply);
      setLocked(true);
      return;
    }
    if (data.checkin) {
      addMessage("system", data.reply);
      speak(data.reply);
      statusEl.textContent = "Ready";
      return;
    }

    const replyText = data.reply || "Sorry dear, could you say that again?";
    addMessage("margaret", replyText);
    speak(replyText);
    statusEl.textContent = data.hidden_unlocked
      ? "Ready (Margaret trusts you enough to open up)"
      : "Ready";
  } catch (err) {
    console.error(err);
    statusEl.textContent = "Connection error — check that the server is running.";
  } finally {
    isSending = false;
    if (!isLocked) micBtn.disabled = false;
  }
}

const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
let recognition = null;

if (SpeechRecognition) {
  recognition = new SpeechRecognition();
  recognition.lang = "en-IN";
  recognition.interimResults = true;
  recognition.continuous = true;
  recognition.maxAlternatives = 1;

  recognition.onstart = () => {
    listening = true;
    finalTranscript = "";
    interimTranscript = "";
    clearTimeout(silenceTimer);
    micBtn.classList.add("listening");
    micBtn.textContent = "🎙 Listening...";
    statusEl.textContent = "Listening... just speak naturally.";
  };

  recognition.onresult = (event) => {
    interimTranscript = "";
    for (let i = event.resultIndex; i < event.results.length; i++) {
      const piece = event.results[i][0].transcript;
      if (event.results[i].isFinal) {
        finalTranscript += piece + " ";
      } else {
        interimTranscript += piece;
      }
    }
    const preview = (finalTranscript + interimTranscript).trim();
    if (preview) statusEl.textContent = `Hearing: "${preview}"`;

    clearTimeout(silenceTimer);
    silenceTimer = setTimeout(() => {
      if (listening) recognition.stop();
    }, 2200);
  };

  recognition.onerror = (event) => {
    clearTimeout(silenceTimer);
    statusEl.textContent = `Mic error: ${event.error}`;
  };

  recognition.onend = () => {
    clearTimeout(silenceTimer);
    listening = false;
    micBtn.classList.remove("listening");
    micBtn.textContent = "🎤 Click to Speak";

    const fullText = (finalTranscript + " " + interimTranscript).trim();
    finalTranscript = "";
    interimTranscript = "";

    if (fullText && !isLocked) {
      sendTurn(fullText);
    } else if (!isSending && !isLocked && !statusEl.textContent.startsWith("Mic error")) {
      statusEl.textContent = "Didn't catch anything. Try speaking again or type below.";
    }
  };
} else {
  micBtn.disabled = true;
  statusEl.textContent = "Voice input isn't supported in this browser. Use Chrome or type below.";
}

micBtn.addEventListener("click", () => {
  if (!recognition || isSending || isLocked) return;
  window.speechSynthesis.cancel();
  if (listening) {
    recognition.stop();
  } else {
    recognition.start();
  }
});

textForm.addEventListener("submit", (e) => {
  e.preventDefault();
  if (isSending || isLocked) return;
  sendTurn(textInput.value);
  textInput.value = "";
});

resetBtn.addEventListener("click", async () => {
  clearTimeout(silenceTimer);
  window.speechSynthesis.cancel();
  if (recognition && listening) {
    finalTranscript = "";
    interimTranscript = "";
    recognition.stop();
  }
  await fetch("/api/reset", { method: "POST" });
  chat.innerHTML = "";
  toneBadge.className = "tone-badge hidden";
  updateMeters(40, 35, null);
  setLocked(false);
  statusEl.textContent = "Conversation reset.";
});