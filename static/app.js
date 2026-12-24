const chat = document.getElementById("chat");
const statusEl = document.getElementById("status");
const micBtn = document.getElementById("micBtn");
const resetBtn = document.getElementById("resetBtn");
const textForm = document.getElementById("textForm");
const textInput = document.getElementById("textInput");

let voices = [];
let listening = false;
let isSending = false;
let finalTranscript = "";
let interimTranscript = "";
let silenceTimer = null;

function loadVoices() {
  voices = window.speechSynthesis.getVoices();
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

function speak(text) {
  if (!("speechSynthesis" in window)) return;
  window.speechSynthesis.cancel();
  const utterance = new SpeechSynthesisUtterance(text);
  utterance.lang = "en-GB";
  utterance.rate = 0.9;
  const preferred =
    voices.find((v) => v.name.includes("Sonia")) ||
    voices.find((v) => v.name === "Google UK English Female") ||
    voices.find((v) => v.lang === "en-GB") ||
    voices.find((v) => v.lang.startsWith("en"));
  if (preferred) {
    utterance.voice = preferred;
    console.log("Voice:", preferred.name);
  }
  window.speechSynthesis.speak(utterance);
}

async function sendTurn(text) {
  const cleaned = text.trim();
  if (!cleaned || isSending) return;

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
    const replyText = data.reply || "Sorry dear, could you say that again?";
    addMessage("margaret", replyText);
    speak(replyText);
    statusEl.textContent = "Ready";
  } catch (err) {
    console.error(err);
    statusEl.textContent = "Connection error — check that the server is running.";
  } finally {
    isSending = false;
    micBtn.disabled = false;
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
    if (preview) {
      statusEl.textContent = `Hearing: "${preview}"`;
    }

    // Reset the silence timer every time new speech comes in
    clearTimeout(silenceTimer);
    silenceTimer = setTimeout(() => {
      if (listening) recognition.stop();
    }, 2200); // 2 seconds of silence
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

    if (fullText) {
      sendTurn(fullText);
    } else if (!isSending && !statusEl.textContent.startsWith("Mic error")) {
      statusEl.textContent = "Didn't catch anything. Try speaking again or type below.";
    }
  };
} else {
  micBtn.disabled = true;
  statusEl.textContent = "Voice input isn't supported in this browser. Use Chrome or type below.";
}

micBtn.addEventListener("click", () => {
  if (!recognition || isSending) return;
  window.speechSynthesis.cancel();
  if (listening) {
    recognition.stop();
  } else {
    recognition.start();
  }
});

textForm.addEventListener("submit", (e) => {
  e.preventDefault();
  if (isSending) return;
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
  statusEl.textContent = "Conversation reset.";
});