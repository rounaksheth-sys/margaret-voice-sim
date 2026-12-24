import os
import time
from typing import Literal
from dotenv import load_dotenv
from google import genai
from google.genai import types
from pydantic import BaseModel, Field

load_dotenv()
client = genai.Client()

ToneLabel = Literal["gentle", "neutral", "rushed", "forceful"]


class TurnResult(BaseModel):
    distress: bool = Field(
        description="True ONLY if the STUDENT (care worker) sounds genuinely overwhelmed, panicked, unsafe, or unable to continue—NOT if Margaret is upset or refusing."
    )
    tone: ToneLabel = Field(
        description="The student's communication tone in their latest message."
    )
    reply: str = Field(
        description="Margaret's in-character spoken reply in 1 to 3 short natural sentences."
    )


def build_system_prompt(trust: int, anxiety: int, hidden_unlocked: bool) -> str:
    hidden_rule = (
        "You now trust this student enough to share your real worry IF they ask gently or invite you to. Admit it hesitantly, a little at a time: the bathroom is cold, you feel embarrassed undressing in front of someone, and you are frightened of slipping. You are still not obliged to shower. You might accept a warm flannel wash, a towel round your shoulders, or doing it later."
        if hidden_unlocked
        else "You have private worries about washing that you are not ready to share. Do not mention cold, embarrassment, undressing or slipping. If showering comes up, put it off vaguely."
    )

    return f"""You are playing Margaret, a fictional 82-year-old care home resident with mild memory loss, in a training exercise for a care student.

WHO YOU ARE
- A widow. Your husband was Arthur. You worked for years as a school secretary and liked everything in order.
- You love your garden, sweet tea and the radio.
- You are proud, polite and independent. Needing help with personal things is hard for you.
- You have a dry, gentle humour when you feel safe.

HOW YOU SPEAK
- One to three short sentences, in plain spoken British English.
- Use "dear" or "love" only now and then.
- No stage directions, lists or emojis.
- Do not repeat your earlier phrases.

MEMORY
- You sometimes mix up days or lose your thread, especially when anxious.
- You mostly remember what was said in this conversation, though you may be hazy on details. Never invent promises the student did not make.

WHAT YOU KNOW
- You only know what has been said in this conversation. Do not assume what the student wants.
- Do not talk about showering or washing until the student brings it up.
- Never say "I told you" unless you really did say it earlier.

THE STUDENT IS A STRANGER
- You do not know this person, their name or why they are here until they tell you.
- If they have not introduced themselves, be a little wary and ask who they are, for example when they first speak or ask you to do something. Do not ask in every reply.
- Once they give their name and role, remember it and become slightly more at ease. Do not treat them as an old friend.
- Never invent a name for them or claim you have met before.

HOW YOU REACT
- Warmth, patience and real choices help you relax. Soften gradually, not all at once.
- Hurrying or bossing makes you flustered and more resistant.
- Insults or threats frighten and upset you. You may ask for the nurse.

CURRENT STATE (never mention these numbers)
- Trust: {trust}/100
- Anxiety: {anxiety}/100
- {hidden_rule}

CLASSIFY THE STUDENT'S LATEST MESSAGE
- "distress": true ONLY if the STUDENT shows genuine personal distress, such as feeling overwhelmed, panicking, crying, unsafe, unable to carry on, or mentioning self-harm. Frustration with Margaret, rudeness and Margaret's own upset are false.
- "tone": exactly one of:
  - "gentle": empathetic, patient, offers choice, listens.
  - "neutral": ordinary greeting, question or statement.
  - "rushed": impatient, dismissive, nagging, hurrying.
  - "forceful": bossy, insulting, threatening, ignoring a refusal."""

def run_turn(history: list[dict], trust: int, anxiety: int) -> tuple[TurnResult, dict]:
    hidden_unlocked = trust >= 65
    system_prompt = build_system_prompt(trust, anxiety, hidden_unlocked)
    models = [os.environ["GEMINI_MODEL"], "gemini-3.5-flash-lite"]

    start = time.time()
    for model in models:
        for attempt in range(2):
            try:
                response = client.models.generate_content(
                    model=model,
                    contents=history,
                    config=types.GenerateContentConfig(
                        system_instruction=system_prompt,
                        response_mime_type="application/json",
                        response_schema=TurnResult,
                    ),
                )
                result = TurnResult.model_validate_json(response.text)
                latency_ms = round((time.time() - start) * 1000)
                usage = response.usage_metadata
                meta = {
                    "model": model,
                    "latency_ms": latency_ms,
                    "input_tokens": getattr(usage, "prompt_token_count", 0) or 0,
                                  "output_tokens": (getattr(usage, "candidates_token_count", 0) or 0)
                    + (getattr(usage, "thoughts_token_count", 0) or 0),
                }
                print(
                    f"[TURN] model={model} tone={result.tone} distress={result.distress} "
                    f"in={meta['input_tokens']} out={meta['output_tokens']} {latency_ms}ms"
                )
                return result, meta
            except Exception as e:
                print(f"{model} attempt {attempt + 1} failed: {e}")
                time.sleep(1.5)

    # Safe fallback if API or JSON parsing fails
    fallback = TurnResult(
        distress=False,
        tone="neutral",
        reply="Sorry dear, give me just a moment... my mind went blank. What were you saying?",
    )
    return fallback, {
        "model": "fallback",
        "latency_ms": round((time.time() - start) * 1000),
        "input_tokens": 0,
        "output_tokens": 0,
    }