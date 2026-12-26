# Design note — Talk with Margaret

A care student speaks by voice with "Margaret", a fictional 82-year-old resident with mild memory loss who is reluctant to shower. No real data is used.

## Design choices

**Model role-plays; Python owns the rules.** Gemini returns one structured object per turn; trust and anxiety move by fixed Python deltas (gentle +15/−15, neutral +2/0, rushed −10/+12, forceful −22/+25), not model output.

**Character.** The student is a stranger until introduced; Margaret's worry (cold bathroom, embarrassment, slipping) surfaces only at trust 65, if asked gently.

**Review before send.** Gemini transcribes mic clips verbatim into the text box to edit or redo; misheard words never reach Margaret. Replies use one fixed British voice (edge-tts `en-GB-SoniaNeural`), with browser-speech fallback.

**Two safeguarding layers.** The model rates distress: `high` discards Margaret's reply and locks the session with an out-of-character message naming the trainer and, if in immediate danger, emergency services; `mild` only checks in. A keyword check runs before the model call, even if the API is down (overwhelm, panic, feeling unsafe, self-harm: "kill myself", "want to die", "hurt myself", "end my life"); a matching voice transcript skips review and sends immediately. It cannot catch every wording: a backup, not a clinical screen.

**Feedback and dashboard.** An exam-style screen adds time on task and a live dashboard (deltas, trend, tone mix, trust-65 goal), restored on refresh; "End & get feedback" adds notes on communication, consent, dignity and one tip. 37 offline tests pass.

## Limitations

- **Voice.** ~3–5 s latency per turn; transcription can mishear or add words. edge-tts is unofficial (no SLA); production needs contracted TTS.
- **Memory, tone and feedback.** 32-message window; in-memory sessions (2 h); feedback is not clinically validated; trust follows tone labels, not content; keywords can miss indirect distress or misfire on negated phrases ("I don't want to die").
- **Security.** No login, rate limits or audit trail; supervised classroom use only.

## Cost per session (estimates)

Google's Standard-tier `gemini-3.5-flash-lite` rates (checked 26 Dec 2026: $0.30 in / $2.50 out per 1M tokens, out including thinking tokens): a live 3-turn session with feedback used 3,044 in + 391 out = **$0.0019**; ten turns ≈ **$0.006**. Counts include thinking tokens where reported (none in these calls). Transcription adds ~$0.0001 per clip, not in the in-app total. edge-tts is free.

**Next steps:** content-aware trust (credit permission, choices, open questions, not just tone); persistence (summarise old turns, SQLite/Redis); production voice (streaming STT with barge-in, contracted TTS with an SLA); evaluation and access (usability tests, more scenarios and accessibility).
