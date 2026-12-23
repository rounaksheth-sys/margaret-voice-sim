from fastapi import FastAPI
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