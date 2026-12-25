# Design note — Talk with Margaret

A browser prototype where a care student talks by voice with "Margaret", a fictional 82-year-old resident with mild memory loss who is reluctant to shower. All content is fictional; no real data is used.

## Design choices

**The model role-plays; Python owns the rules.** Gemini returns one structured object per turn (`reply`, `tone`, `distress`, `shared_worry`); trust and anxiety move by fixed deltas in Python (gentle +15/−15, neutral +2/0, rushed −10/+12, forceful −22/+25), so the model cannot drift the meter.

**Character with a pedagogy.** The prompt fixes Margaret's biography, British voice and memory: she treats the student as a stranger until introduced, and her private worry (cold bathroom, embarrassment, fear of slipping) stays hidden until trust reaches 65 and the student asks gently; once shared, it stays disclosed.

**One voice path, reviewable by default.** Gemini transcribes each short mic clip verbatim (temperature 0, strict prompt) into the text box, so the student can edit or redo before sending; misheard words never reach Margaret or the feedback. Replies use one fixed British neural voice (edge-tts `en-GB-SoniaNeural`), with browser speech as the automatic fallback. Audio is not stored.

**Two layers of safeguarding.** The model rates the student's distress (`none` / `mild` / `high`): `high` discards Margaret's reply and locks the session with an out-of-character message pointing to the trainer and, if in immediate danger, emergency services; `mild` gives a check-in without score changes. A keyword check runs before the model call, so distress is caught even if the API is down; it covers overwhelm, panic, feeling unsafe and self-harm ("kill myself", "want to die", "hurt myself", "end my life"). As an exception to review-before-send, a voice transcript matching that list is sent immediately. It cannot catch every wording: it is a backup, not a clinical screen.

**Feedback and hygiene.** "End & get feedback" requests short, transcript-grounded notes on communication, consent and dignity plus one practice tip, with a deterministic fallback. Each browser gets an `HttpOnly` cookie for its own in-memory session (2 h); history is windowed; failed calls are retried; 33 deterministic tests run offline.

## Limitations

- **Voice is prototype-grade.** Record-then-upload means ~1.5–3 s to transcribe after a ~1.5 s pause, plus ~1–2 s for reply audio (end-to-end ~3–5 s). The voice is fixed; transcription can still mishear or add words, which edit/Redo catches only for ordinary messages. edge-tts is an unofficial Microsoft read-aloud client with no SLA; production needs a contracted TTS API. Audio leaves the browser; nothing is stored.
- **Tone ≠ quality.** Trust follows a four-way tone label, not content, so a softly spoken but unhelpful student can raise trust quickly.
- **Memory and feedback are limited.** The prompt keeps the last 32 messages, and sessions live in server memory. Feedback is LLM-generated and not clinically validated; the keyword list can miss indirect distress or misfire on quoted or negated phrases ("I don't want to die").
- **Prototype security.** No login, rate limiting or audit trail; suitable for supervised classroom use only.

## Cost per session (estimates)

A live 3-turn session with feedback used ~2,930 input + 379 output tokens on `gemini-3.5-flash-lite`; ten turns project to ~11.5k input + 0.8k output. At the default estimate rates in `llm.py` ($0.30 / $2.50 per 1M tokens — assumptions, not checked against Google's current pricing) that is roughly **$0.0018–$0.006 per session**, plus ~$0.0002 per voice clip for transcription. These are estimates: they exclude hidden "thinking" tokens that may be billed, prices change, and the in-app usage total covers role-play and feedback only. edge-tts has no per-use charge (unofficial, no SLA); rates are overridable via `PRICE_INPUT_PER_M` / `PRICE_OUTPUT_PER_M`.

## Next steps

1. **Content-aware trust:** credit permission, real choices and open questions, not only tone.
2. **Persistence and scale:** summarise older turns, store sessions in SQLite/Redis, add cohort codes.
3. **Trainer view:** transcripts, score trajectories and human review of feedback.
4. **Production voice:** streaming STT with barge-in, contracted TTS with an SLA, language options.
5. **More scenarios and accessibility:** medication, pain, meals; keyboard-only use, captions, screen-reader labels.
6. **Evaluation:** usability tests with students and trainers; measure learning gains and distress-detection false positives.
