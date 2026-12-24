from fastapi import FastAPI
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel
from llm import run_turn

app = FastAPI()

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
]

DISTRESS_MESSAGE = (
    "I'm pausing our simulation now to step out of character. "
    "It sounds like you may be feeling genuinely distressed, and your wellbeing matters more than this exercise. "
    "Please take a break and speak with your trainer or supervisor before continuing."
)


def clamp(val: int) -> int:
    return max(0, min(100, val))


state = {
    "history": [],
    "trust": 40,
    "anxiety": 35,
    "locked": False,
    "total_input_tokens": 0,
    "total_output_tokens": 0,
    "turns": 0,
}


class TurnRequest(BaseModel):
    text: str


def check_distress_backup(text: str) -> bool:
    lowered = text.lower()
    return any(phrase in lowered for phrase in DISTRESS_BACKUP_PHRASES)


@app.post("/api/turn")
def turn(t: TurnRequest):
    if state["locked"]:
        return {
            "reply": DISTRESS_MESSAGE,
            "tone": "neutral",
            "distress": True,
            "locked": True,
            "trust": state["trust"],
            "anxiety": state["anxiety"],
            "hidden_unlocked": state["trust"] >= 65,
        }

    # Backup keyword check before calling the model
    if check_distress_backup(t.text):
        state["locked"] = True
        return {
            "reply": DISTRESS_MESSAGE,
            "tone": "neutral",
            "distress": True,
            "locked": True,
            "trust": state["trust"],
            "anxiety": state["anxiety"],
            "hidden_unlocked": state["trust"] >= 65,
        }

    user_msg = {"role": "user", "parts": [{"text": t.text}]}
    result, meta = run_turn(
        state["history"] + [user_msg],
        state["trust"],
        state["anxiety"],
    )
    if meta["model"] == "fallback":
        return {
            "reply": result.reply,
            "tone": None,
            "distress": False,
            "locked": False,
            "trust": state["trust"],
            "anxiety": state["anxiety"],
            "hidden_unlocked": state["trust"] >= 65,
        }

    state["turns"] += 1
    state["total_input_tokens"] += meta["input_tokens"]
    state["total_output_tokens"] += meta["output_tokens"]

    # If the model detected student distress, discard Margaret's reply and lock the session
    if result.distress == "high":
        
        state["locked"] = True
        return {
            "reply": DISTRESS_MESSAGE,
            "tone": result.tone,
            "distress": True,
            "locked": True,
            "trust": state["trust"],
            "anxiety": state["anxiety"],
            "hidden_unlocked": state["trust"] >= 65,
        }
    if result.distress == "mild":
        return {
            "reply": "Stepping out of the role for a moment: are you okay to carry on? Take your time. If you're not, please stop and speak to your trainer.",
            "checkin": True,
            "locked": False,
            "trust": state["trust"],
            "anxiety": state["anxiety"],
        }

    # Apply fixed score updates in Python
    delta = TONE_DELTAS[result.tone]
    state["trust"] = clamp(state["trust"] + delta["trust"])
    state["anxiety"] = clamp(state["anxiety"] + delta["anxiety"])

    state["history"].extend(
        [user_msg, {"role": "model", "parts": [{"text": result.reply}]}]
    )

    return {
        "reply": result.reply,
        "tone": result.tone,
        "distress": False,
        "locked": False,
        "trust": state["trust"],
        "anxiety": state["anxiety"],
        "hidden_unlocked": state["trust"] >= 65,
    }


@app.post("/api/reset")
def reset():
    state["history"].clear()
    state["trust"] = 40
    state["anxiety"] = 35
    state["locked"] = False
    state["total_input_tokens"] = 0
    state["total_output_tokens"] = 0
    state["turns"] = 0
    return {"status": "ok", "trust": 40, "anxiety": 35, "locked": False}


# Mount last so /api/* routes keep working
app.mount("/", StaticFiles(directory="static", html=True), name="static")