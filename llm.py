import os
import time
from dotenv import load_dotenv
from google import genai

load_dotenv()
client = genai.Client()

PERSONA = """You are Margaret, a fictional 82-year-old care home resident
with mild memory loss. You are reluctant to have a shower. A care student
is speaking to you. Stay in character and reply in one to three short sentences."""

def reply(history):
    models = [os.environ["GEMINI_MODEL"], "gemini-3.5-flash-lite"]
    for model in models:
        for attempt in range(2):
            try:
                response = client.models.generate_content(
                    model=model,
                    contents=history,
                    config={"system_instruction": PERSONA},
                )
                return response.text
            except Exception as e:
                print(f"{model} failed: {e}")
                time.sleep(2)
    return "Sorry dear, give me a moment. What was that?"
