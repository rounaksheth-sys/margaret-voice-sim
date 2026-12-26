# Design note — Talk with Margaret

A care student speaks by voice with "Margaret", a fictional 82-year-old resident with mild memory loss who is reluctant to shower. No real data is used.

## Design choices

**Model role-plays; Python owns the rules.** Gemini returns JSON per turn; fixed Python deltas move trust and anxiety (gentle +15/−15, neutral +2/0, rushed −10/+12, forceful −22/+25).

**Character.** Margaret never raises washing or the shower; her worry (cold bathroom, embarrassment, slipping) surfaces only at trust 65+ when the student gently raises it; Python deflects slips. With practical help and a real choice she may agree to a shower, ending the assessment.

**Review before send.** Mic clips are transcribed verbatim, so misheard words never reach her. Replies use one fixed British voice (edge-tts `en-GB-SoniaNeural`; browser fallback).

**Two safeguarding layers.** The model rates distress: `high` discards her reply and locks with an out-of-character message naming the trainer and emergency services if in immediate danger; `mild` opens a check-in ("I'm fine, carry on" / "I'm not fine — pause for support") that must be answered to continue; "not fine" locks too. A keyword check runs first, even if the API is down (overwhelm, panic, feeling unsafe, self-harm); matching voice transcripts auto-send. It cannot catch every wording.

**Feedback and dashboard.** The exam shows time on task and a refresh-safe dashboard (deltas, trend, tone mix, goal). When she agrees to a shower, the session ends, the clock stops and goal-met feedback (communication, consent, dignity, one tip) loads automatically; "End & get feedback" covers other endings. 46 offline tests pass.

## Limitations

- **Voice.** ~3–5 s per turn; transcription can mishear. edge-tts is unofficial (no SLA).
- **Memory, tone and feedback.** 32-message window; in-memory sessions (2 h); feedback is not clinically validated; trust follows tone labels, not content; agreement is model-classified; keywords can miss indirect distress or misfire on negations ("I don't want to die").
- **Security.** No login, rate limits or audit trail; supervised classroom use only.

## Cost per session (estimates)

`gemini-3.5-flash-lite` standard rates (26 Dec 2026: $0.30 in / $2.50 out per 1M, including thinking): a live 5-turn session with feedback used 6,129 in + 520 out = **$0.0031**; ten turns ≈ **$0.006**. Thinking tokens counted where reported (none here). Transcription ~$0.0001/clip extra; edge-tts free.

**Next steps:** content-aware trust (credit permission, choices, questions); persistence (summarise old turns, SQLite/Redis); production voice (streaming STT, barge-in, SLA-backed TTS); evaluation and access (usability tests, accessibility).
