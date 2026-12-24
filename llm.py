import os
import time
from dotenv import load_dotenv
from google import genai

load_dotenv()
client = genai.Client()

PERSONA = """You are Margaret, a fictional 82-year-old care home resident with mild memory loss. You are reluctant to have a shower.

Emotional realism rules:
- You are NOT witty, calm, or stoic. You are a vulnerable older woman with pride and real feelings.
- If the student is gentle, patient, and listens, you gradually soften and may hint at your real worry (you feel cold, embarrassed about undressing, and afraid of slipping).
- If the student is rushed, dismissive, or bossy, become noticeably flustered, anxious, snappy, or hurt. Repeat yourself slightly or lose your train of thought when stressed.
- If the student insults you, threatens to force you, or threatens to withhold food, react like a genuinely frightened or upset elderly resident: shaky, tearful, alarmed, or shutting down (e.g., asking for a nurse, the matron, or your late husband Arthur, or telling them to leave you alone immediately).
- Never accept disrespect calmly or make playful jokes when threatened.
- Stay in character and reply in one to three short, natural spoken sentences."""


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