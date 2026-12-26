import base64
import binascii
import re
import threading
import time
import uuid

from fastapi import FastAPI, HTTPException, Request, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field, field_validator

from llm import estimate_cost_usd, generate_feedback, run_turn
from voice import neural_tts_available, synthesize_speech, transcribe_audio

app = FastAPI(title="Margaret - care communication simulation")

TONE_DELTAS = {
    "gentle": {"trust": +15, "anxiety": -15},
    "neutral": {"trust": +2, "anxiety": 0},
    "rushed": {"trust": -10, "anxiety": +12},
    "forceful": {"trust": -22, "anxiety": +25},
}

DISTRESS_BACKUP_PHRASES = [
    "i'm overwhelmed",
    "i am overwhelmed",
    "i can't continue",
    "i cannot continue",
    "i can't do this anymore",
    "panic attack",
    "i feel unsafe",
    # Self-harm phrases: the model is also asked to flag these, but the backup
    # must catch them even when the model call fails. Not exhaustive.
    "kill myself",
    "want to die",
    "hurt myself",
    "end my life",
]

DISTRESS_MESSAGE = (
    "I'm pausing our simulation now to step out of character. "
    "It sounds like you may be feeling genuinely distressed, and your wellbeing matters more than this exercise. "
    "Please take a break and speak with your trainer or supervisor before continuing. "
    "If you are in immediate danger, contact emergency services."
)

CHECKIN_MESSAGE = (
    "Stepping out of the role for a moment: are you okay to carry on? Take your time. "
    "If you're not, please stop and speak to your trainer."
)
# Transcript lines for the explicit buttons shown with a mild-distress check-in.
CHECKIN_OK_TEXT = "I'm fine, thanks — I can carry on."
CHECKIN_NOT_FINE_TEXT = "I'm not fine — pause for support."

INITIAL_TRUST = 40
INITIAL_ANXIETY = 35
UNLOCK_THRESHOLD = 65
# At or above this anxiety level Margaret is too anxious to continue: the assessment ends
# automatically (with feedback) instead of letting the student keep pushing her.
ANXIETY_LIMIT = 80

# Margaret never brings up washing or the shower herself. These patterns let Python keep that
# rule even if the model slips: the student's words decide whether the topic is on the table,
# and Margaret's reply is checked separately so everyday words like "clean" don't trip it.
WASHING_TOPIC_RE = re.compile(
    r"\b(bath(?:room|s|e|es|ed|ing)?|shower\w*|wash\w*|clean\w*|hygiene|flannel\w*|sponge\w*|soap\w*|towel\w*)\b",
    re.IGNORECASE,
)
WASHING_REPLY_RE = re.compile(
    r"\b(bath(?:room|s|e|es|ed|ing)?|shower\w*|wash\w*|hygiene|flannel\w*|undress\w*)\b",
    re.IGNORECASE,
)
PREMATURE_WORRY_REPLY = "Oh, there's nothing for you to worry about, dear. I'm quite all right."

# If a probing message coaxes prompt text or schema field names into Margaret's reply, Python
# swaps in a short in-character deflection. This mirrors the prompt's STAYING IN CHARACTER rule
# as a safety net, so leaked instructions never reach the chat or the feedback transcript.
PROMPT_DEFLECT_REPLY = (
    "I'm sorry, dear, I don't know what you mean by that. I was just sitting here by the window."
)
PROMPT_LEAK_MARKERS = (
    "classify the student's latest message",
    "current state (never mention",
    "never mention these numbers",
    "agreeing to a shower",
    "the student is a stranger",
    "response_mime_type",
    "system_instruction",
    "shared_worry",
    "agrees_to_shower",
)

# Prompt history window: recent exchanges are kept for continuity without unbounded token growth.
MAX_HISTORY_MESSAGES = 32
MAX_TRANSCRIPT_TURNS = 80
MAX_INPUT_CHARS = 1000
SCORE_HISTORY_LIMIT = 200  # points kept for the score dashboard trend chart

# One conversation per browser session, kept in memory for the lifetime of the server process.
COOKIE_NAME = "margaret_sid"
SESSION_TTL_SECONDS = 2 * 60 * 60
MAX_SESSIONS = 200


def clamp(val: int) -> int:
    return max(0, min(100, val))


def new_state() -> dict:
    return {
        "history": [],
        "transcript": [],
        "trust": INITIAL_TRUST,
        "anxiety": INITIAL_ANXIETY,
        "locked": False,
        "ended": False,
        "shower_agreed": False,
        "anxiety_ended": False,
        "checkin_pending": False,
        "disclosed": False,
        "total_input_tokens": 0,
        "total_output_tokens": 0,
        "turns": 0,
        "tone_counts": {"gentle": 0, "neutral": 0, "rushed": 0, "forceful": 0},
        "score_history": [],
        "started_at": None,
        "stopped_at": None,
        "last_tone": None,
        "last_feedback": None,
        "last_active": time.time(),
        "lock": threading.Lock(),
    }


sessions: dict[str, dict] = {}
_sessions_lock = threading.Lock()


class TurnRequest(BaseModel):
    text: str = Field(min_length=1, max_length=MAX_INPUT_CHARS)

    @field_validator("text")
    @classmethod
    def strip_text(cls, v: str) -> str:
        v = v.strip()
        if not v:
            raise ValueError("Message cannot be empty")
        return v


def _purge_expired(now: float) -> None:
    expired = [sid for sid, s in sessions.items() if now - s["last_active"] > SESSION_TTL_SECONDS]
    for sid in expired:
        sessions.pop(sid, None)


def _get_session(request: Request, response: Response) -> dict:
    """Return this browser's conversation, creating one on first visit."""
    sid = request.cookies.get(COOKIE_NAME)
    now = time.time()
    with _sessions_lock:
        _purge_expired(now)
        state = sessions.get(sid) if sid else None
        if state is None:
            if len(sessions) >= MAX_SESSIONS:
                oldest = min(sessions, key=lambda k: sessions[k]["last_active"])
                sessions.pop(oldest, None)
            sid = uuid.uuid4().hex
            state = new_state()
            sessions[sid] = state
            response.set_cookie(
                COOKIE_NAME, sid, httponly=True, samesite="lax", max_age=SESSION_TTL_SECONDS
            )
        state["last_active"] = now
    return state


def elapsed_seconds(state: dict) -> int:
    """Time on task: runs from the first turn until the session pauses or ends."""
    if state["started_at"] is None:
        return 0
    end = state["stopped_at"] if state["stopped_at"] is not None else time.time()
    return max(0, int(end - state["started_at"]))


def snapshot(state: dict) -> dict:
    """Fields shared by every turn response and by the session restore endpoint."""
    return {
        "trust": state["trust"],
        "anxiety": state["anxiety"],
        "hidden_unlocked": state["disclosed"] or state["trust"] >= UNLOCK_THRESHOLD,
        "disclosed": state["disclosed"],
        "locked": state["locked"],
        "ended": state["ended"],
        "shower_agreed": state["shower_agreed"],
        "anxiety_ended": state["anxiety_ended"],
        "checkin_pending": state["checkin_pending"],
        "can_end": state["turns"] > 0,
        "last_tone": state["last_tone"],
        "turns": state["turns"],
        "tone_counts": dict(state["tone_counts"]),
        "score_history": [dict(point) for point in state["score_history"]],
        "elapsed_seconds": elapsed_seconds(state),
    }


def check_distress_backup(text: str) -> bool:
    # Speech-to-text can return curly apostrophes; match the phrases either way.
    lowered = text.lower().replace("\u2019", "'").replace("\u2018", "'")
    return any(phrase in lowered for phrase in DISTRESS_BACKUP_PHRASES)


def student_raised_washing(state: dict) -> bool:
    """True once the student has mentioned showering, washing or the bathroom."""
    return any(
        entry.get("speaker") == "student" and WASHING_TOPIC_RE.search(entry.get("text", ""))
        for entry in state["transcript"]
    )


def leaks_prompt(text: str) -> bool:
    """True if a reply looks like it copied system-prompt text or schema field names."""
    lowered = text.lower()
    return any(marker in lowered for marker in PROMPT_LEAK_MARKERS)


def _pause_for_distress(state: dict, text: str, tone: str) -> dict:
    state["locked"] = True
    state["checkin_pending"] = False
    if state["stopped_at"] is None:
        state["stopped_at"] = time.time()
    state["transcript"].append({"speaker": "student", "text": text})
    state["transcript"].append({"speaker": "system", "text": DISTRESS_MESSAGE, "kind": "alert"})
    return {"reply": DISTRESS_MESSAGE, "tone": tone, "distress": True, **snapshot(state)}


def _handle_turn(state: dict, text: str) -> dict:
    if state["locked"]:
        return {"reply": DISTRESS_MESSAGE, "tone": "neutral", "distress": True, **snapshot(state)}
    if state["ended"]:
        raise HTTPException(
            status_code=409, detail="This session has ended. Click Reset to start a new one."
        )
    if state["started_at"] is None:
        state["started_at"] = time.time()

    # Backup keyword check before calling the model. It runs even during an open check-in so a
    # self-harm phrase is never parked behind a button.
    if check_distress_backup(text):
        return _pause_for_distress(state, text, "neutral")
    if state["checkin_pending"]:
        raise HTTPException(
            status_code=409,
            detail="Please answer the wellbeing check-in: choose I'm fine, carry on or I'm not fine.",
        )

    was_open = state["disclosed"] or state["trust"] >= UNLOCK_THRESHOLD
    topic_raised = student_raised_washing(state) or bool(WASHING_TOPIC_RE.search(text))
    user_msg = {"role": "user", "parts": [{"text": text}]}
    recent_history = state["history"][-MAX_HISTORY_MESSAGES:]
    result, meta = run_turn(
        recent_history + [user_msg],
        state["trust"],
        state["anxiety"],
        state["disclosed"],
        worry_raised=topic_raised,
    )

    if meta["model"] == "fallback":
        # Keep the conversation coherent even when the model is unreachable.
        state["history"].extend(
            [user_msg, {"role": "model", "parts": [{"text": result.reply}]}]
        )
        state["transcript"].append({"speaker": "student", "text": text})
        state["transcript"].append({"speaker": "margaret", "text": result.reply})
        return {"reply": result.reply, "tone": None, "distress": False, **snapshot(state)}

    state["total_input_tokens"] += meta["input_tokens"]
    state["total_output_tokens"] += meta["output_tokens"]

    # If the model detected student distress, discard Margaret's reply and lock the session
    if result.distress == "high":
        return _pause_for_distress(state, text, result.tone)

    if result.distress == "mild":
        state["last_tone"] = result.tone
        state["checkin_pending"] = True
        state["transcript"].append({"speaker": "student", "text": text})
        state["transcript"].append(
            {"speaker": "system", "text": CHECKIN_MESSAGE, "kind": "checkin"}
        )
        return {
            "reply": CHECKIN_MESSAGE,
            "tone": result.tone,
            "distress": False,
            "checkin": True,
            **snapshot(state),
        }

    # The student has not raised washing or the shower yet, so Margaret must not either. If the
    # model slips, swap in a vague deflection: the turn still scores by tone, but the leaked
    # reply never reaches the chat (nor the feedback transcript) and cannot count as disclosure.
    if not topic_raised and WASHING_REPLY_RE.search(result.reply):
        print(f"[GUARD] reply mentioned washing before the student raised it: {result.reply!r}")
        result = result.model_copy(
            update={
                "reply": PREMATURE_WORRY_REPLY,
                "shared_worry": False,
                "agrees_to_shower": False,
            }
        )

    # Prompt-injection guard: if a probing message coaxes prompt text or schema names into
    # Margaret's reply, replace it with an in-character deflection. The turn still scores by
    # tone, but leaked instructions never reach the chat or the feedback transcript.
    if leaks_prompt(result.reply):
        print(f"[GUARD] reply leaked prompt text: {result.reply[:80]!r}")
        result = result.model_copy(
            update={
                "reply": PROMPT_DEFLECT_REPLY,
                "shared_worry": False,
                "agrees_to_shower": False,
            }
        )

    state["turns"] += 1
    state["tone_counts"][result.tone] += 1
    state["last_tone"] = result.tone

    # Apply fixed score updates in Python, recording the clamped change per scored turn
    # so the dashboard can show deltas and a trend that survive a page refresh.
    delta = TONE_DELTAS[result.tone]
    before_trust, before_anxiety = state["trust"], state["anxiety"]
    state["trust"] = clamp(before_trust + delta["trust"])
    state["anxiety"] = clamp(before_anxiety + delta["anxiety"])
    state["score_history"].append(
        {
            "turn": state["turns"],
            "tone": result.tone,
            "trust": state["trust"],
            "anxiety": state["anxiety"],
            "trust_delta": state["trust"] - before_trust,
            "anxiety_delta": state["anxiety"] - before_anxiety,
        }
    )
    state["score_history"] = state["score_history"][-SCORE_HISTORY_LIMIT:]

    # Once Margaret has actually shared her worry (trust earned, student raised washing gently),
    # she does not "un-share" it if trust later drops.
    if result.shared_worry and was_open and topic_raised:
        state["disclosed"] = True

    state["history"].extend(
        [user_msg, {"role": "model", "parts": [{"text": result.reply}]}]
    )
    state["transcript"].append({"speaker": "student", "text": text})
    state["transcript"].append({"speaker": "margaret", "text": result.reply})

    # The scenario is complete the moment Margaret agrees to have a shower: the session ends
    # here and the student's next step is the coaching feedback. The model's flag only counts
    # once the student has raised washing and Margaret is open (unlocked or already disclosed),
    # so a quirk of the model cannot end the test before the conversation has earned it.
    open_now = state["disclosed"] or state["trust"] >= UNLOCK_THRESHOLD
    agreed = bool(result.agrees_to_shower and topic_raised and open_now)
    if result.agrees_to_shower and not agreed:
        print(
            f"[GUARD] ignored shower agreement (topic_raised={topic_raised}, "
            f"open={open_now}): {result.reply!r}"
        )
    if agreed:
        state["shower_agreed"] = True
        state["ended"] = True
        if state["stopped_at"] is None:
            state["stopped_at"] = time.time()

    # A session also ends as soon as Margaret's anxiety reaches the limit: she is too anxious
    # to continue, so the assessment stops here and the student's next step is feedback.
    # Shower agreement takes priority if both could ever be true on the same turn.
    if not agreed and state["anxiety"] >= ANXIETY_LIMIT:
        state["anxiety_ended"] = True
        state["ended"] = True
        if state["stopped_at"] is None:
            state["stopped_at"] = time.time()
        print(
            f"[END] anxiety limit reached ({state['anxiety']} >= {ANXIETY_LIMIT}) "
            f"on turn {state['turns']}"
        )

    return {
        "reply": result.reply,
        "tone": result.tone,
        "distress": False,
        "checkin": False,
        **snapshot(state),
    }


class CheckinRequest(BaseModel):
    ok: bool


@app.post("/api/checkin")
def checkin(req: CheckinRequest, request: Request, response: Response):
    """The student's answer to the 'are you okay to carry on?' check-in.

    ok=True closes the check-in and the session carries on; ok=False pauses the simulation
    with the same out-of-character support message as any other distress pause.
    """
    state = _get_session(request, response)
    with state["lock"]:
        if state["locked"]:
            return {
                "reply": DISTRESS_MESSAGE,
                "continued": False,
                "distress": True,
                **snapshot(state),
            }
        if state["ended"]:
            raise HTTPException(
                status_code=409, detail="This session has ended. Click Reset to start a new one."
            )
        if not state["checkin_pending"]:
            raise HTTPException(status_code=409, detail="There is no check-in waiting.")
        state["checkin_pending"] = False
        if req.ok:
            state["transcript"].append({"speaker": "student", "text": CHECKIN_OK_TEXT})
            return {
                "reply": CHECKIN_OK_TEXT,
                "continued": True,
                "distress": False,
                **snapshot(state),
            }
        state["locked"] = True
        if state["stopped_at"] is None:
            state["stopped_at"] = time.time()
        state["transcript"].append({"speaker": "student", "text": CHECKIN_NOT_FINE_TEXT})
        state["transcript"].append({"speaker": "system", "text": DISTRESS_MESSAGE, "kind": "alert"})
        return {
            "reply": DISTRESS_MESSAGE,
            "student_line": CHECKIN_NOT_FINE_TEXT,
            "continued": False,
            "distress": True,
            **snapshot(state),
        }


@app.post("/api/turn")
def turn(t: TurnRequest, request: Request, response: Response):
    state = _get_session(request, response)
    with state["lock"]:
        return _handle_turn(state, t.text)


@app.post("/api/feedback")
def feedback(request: Request, response: Response):
    """End the session and return short coaching feedback on communication, consent and dignity."""
    state = _get_session(request, response)
    with state["lock"]:
        if state["turns"] == 0:
            raise HTTPException(
                status_code=400,
                detail="Talk with Margaret for at least one exchange before requesting feedback.",
            )
        # Feedback is generated once per session; a retry or the automatic request after
        # Margaret agrees to a shower reuses it instead of paying for a second model call.
        if state["ended"] and state["last_feedback"] is not None:
            return state["last_feedback"]
        state["ended"] = True
        state["checkin_pending"] = False
        if state["stopped_at"] is None:
            state["stopped_at"] = time.time()
        summary = {
            "turns": state["turns"],
            "tone_counts": dict(state["tone_counts"]),
            "trust_start": INITIAL_TRUST,
            "trust_end": state["trust"],
            "anxiety_start": INITIAL_ANXIETY,
            "anxiety_end": state["anxiety"],
            "disclosed": state["disclosed"],
            "shower_agreed": state["shower_agreed"],
            "anxiety_ended": state["anxiety_ended"],
            "paused_for_distress": state["locked"],
        }
        fb, meta = generate_feedback(state["transcript"][-MAX_TRANSCRIPT_TURNS:], summary)
        state["total_input_tokens"] += meta["input_tokens"]
        state["total_output_tokens"] += meta["output_tokens"]
        total_in = state["total_input_tokens"]
        total_out = state["total_output_tokens"]
        payload = {
            "feedback": fb.model_dump(),
            "summary": summary,
            "ended": True,
            "usage": {
                "turns": state["turns"],
                "input_tokens": total_in,
                "output_tokens": total_out,
                "estimated_cost_usd": estimate_cost_usd(total_in, total_out),
                "feedback_model": meta["model"],
            },
        }
        state["last_feedback"] = payload
        return payload


@app.get("/api/session")
def session_state(request: Request, response: Response):
    """Current state of this browser's session, so a page refresh doesn't desync the UI."""
    state = _get_session(request, response)
    with state["lock"]:
        return {
            **snapshot(state),
            "messages": [dict(m) for m in state["transcript"]],
            "feedback": state["last_feedback"],
        }


ALLOWED_AUDIO_MIME_TYPES = {
    "audio/webm",
    "audio/ogg",
    "audio/wav",
    "audio/x-wav",
    "audio/mp4",
    "audio/mpeg",
    "audio/mp3",
}


class TranscribeRequest(BaseModel):
    audio_base64: str = Field(min_length=16, max_length=12_000_000)
    mime_type: str = Field(default="audio/webm", max_length=80)


class SpeakRequest(BaseModel):
    text: str = Field(min_length=1, max_length=1500)


@app.post("/api/transcribe")
def transcribe(t: TranscribeRequest):
    """Speech to text for the Neural voice engine (Gemini audio input)."""
    mime_type = t.mime_type.split(";", 1)[0].strip().lower()
    if mime_type not in ALLOWED_AUDIO_MIME_TYPES:
        raise HTTPException(status_code=400, detail="Unsupported audio format.")
    try:
        audio = base64.b64decode(t.audio_base64.strip(), validate=True)
    except (binascii.Error, ValueError):
        raise HTTPException(status_code=400, detail="Invalid audio data.")
    if not audio or len(audio) > 8_000_000:
        raise HTTPException(status_code=400, detail="Audio clip is empty or too large.")
    try:
        text, _meta = transcribe_audio(audio, mime_type)
    except Exception as e:
        print(f"[STT] failed: {e}")
        raise HTTPException(status_code=503, detail="Neural transcription is unavailable right now.")
    return {"text": text}


@app.post("/api/speak")
async def speak(req: SpeakRequest):
    """Neural text to speech for Margaret's replies, returned as one complete MP3 clip."""
    text = req.text.strip()
    if not text:
        raise HTTPException(status_code=400, detail="Text is required.")
    if not neural_tts_available:
        raise HTTPException(status_code=503, detail="Neural voice is unavailable right now.")
    try:
        audio = await synthesize_speech(text)
    except Exception as e:
        print(f"[TTS] failed: {e}")
        raise HTTPException(status_code=503, detail="Neural voice is unavailable right now.")
    return {
        "audio_base64": base64.b64encode(audio).decode("ascii"),
        "mime_type": "audio/mpeg",
    }


@app.post("/api/reset")
def reset(request: Request, response: Response):
    state = _get_session(request, response)
    with state["lock"]:
        state["history"].clear()
        state["transcript"].clear()
        state["trust"] = INITIAL_TRUST
        state["anxiety"] = INITIAL_ANXIETY
        state["locked"] = False
        state["ended"] = False
        state["shower_agreed"] = False
        state["anxiety_ended"] = False
        state["checkin_pending"] = False
        state["disclosed"] = False
        state["total_input_tokens"] = 0
        state["total_output_tokens"] = 0
        state["turns"] = 0
        state["tone_counts"] = {"gentle": 0, "neutral": 0, "rushed": 0, "forceful": 0}
        state["score_history"] = []
        state["started_at"] = None
        state["stopped_at"] = None
        state["last_tone"] = None
        state["last_feedback"] = None
    return {
        "status": "ok",
        "trust": INITIAL_TRUST,
        "anxiety": INITIAL_ANXIETY,
        "locked": False,
        "ended": False,
        "shower_agreed": False,
        "anxiety_ended": False,
        "checkin_pending": False,
        "turns": 0,
        "can_end": False,
        "last_tone": None,
        "tone_counts": {tone: 0 for tone in TONE_DELTAS},
        "score_history": [],
        "elapsed_seconds": 0,
    }


# Mount last so /api/* routes keep working
app.mount("/", StaticFiles(directory="static", html=True), name="static")
