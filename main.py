from fastapi import FastAPI
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel
from llm import reply

app = FastAPI()
history = []  # one session only, for now


class Turn(BaseModel):
    text: str


@app.post("/api/turn")
def turn(t: Turn):
    user = {"role": "user", "parts": [{"text": t.text}]}
    answer = reply(history + [user])
    history.extend([user, {"role": "model", "parts": [{"text": answer}]}])
    return {"reply": answer}


@app.post("/api/reset")
def reset():
    history.clear()
    return {"status": "ok"}


# Mount last so /api/* routes keep working
app.mount("/", StaticFiles(directory="static", html=True), name="static")