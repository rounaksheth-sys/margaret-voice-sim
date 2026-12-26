# Design note — Talk with Margaret

A care student speaks by voice with "Margaret", a fictional 82-year-old resident with mild memory loss who is reluctant to shower. No real data is used.

## Design choices

**Model role-plays; Python owns the rules.** Gemini returns JSON per turn; fixed Python deltas move trust and anxiety (gentle +15/−15, neutral +2/0, rushed −10/+12, forceful −22/+25). Calls time out at 15 s (two tries) then fall back in character, so a stalled turn never hangs.

**Character.** Margaret never raises washing or the shower; her worry (cold bathroom, embarrassment, slipping) surfaces only at trust 65+ when the student gently raises it; Python deflects slips. Prompt-extraction attempts get an in-character deflection (Python leak guard). With practical help and a real choice she may agree to a shower, ending the session.

**Review before send.** Mic clips are transcribed verbatim, so misheard words never reach her; replies use one fixed voice (edge-tts `en-GB-SoniaNeural`; browser fallback).

**Two safeguarding layers.** The model rates distress: `high` discards her reply and locks with an out-of-character message naming the trainer (and emergency services if in immediate danger); `mild` opens a check-in (fine / not fine) that must be answered; "not fine" locks too. Keywords run first, even if the API is down; voice transcripts that match them auto-send. Keywords cannot catch every wording.

**Feedback and dashboard.** A refresh-safe exam shows time on task and a dashboard (deltas, trend, tone mix, goal). A shower agreement ends the session, freezes the clock and auto-loads feedback on communication, consent and dignity; anxiety 80+ (e.g. two forceful turns) also ends it, with feedback explaining why; "End & get feedback" covers other endings. The coach judges how Margaret was treated, not just the result — accepting her "no" respectfully also counts as success. 57 offline tests pass.

## Limitations

- **Voice.** ~3–5 s per turn; transcripts can mishear; edge-tts is unofficial (no SLA).
- **Memory and scoring.** 32-message window; in-memory sessions (2 h); feedback is not clinically validated; trust follows tone, not content; agreement is model-classified; keywords miss indirect distress or misfire on negations ("I don't want to die").
- **Security.** No login, rate limits or audit trail; supervised classroom use only.

## Cost per session

`gemini-3.5-flash-lite` standard rates (26 Dec 2026: $0.30 in / $2.50 out per 1M, thinking included): a live 5-turn session with feedback used 6,129 in + 520 out = **$0.0031**; ten turns ≈ **$0.006**, plus transcription ≈ **$0.0002**/clip (346 in + 29 out) → a 10-turn spoken session ≈ **$0.008**, still under a cent. Thinking tokens counted where reported (none here); edge-tts free.

**Next steps:** content-aware trust (credit permission, choices, questions); persistence (summarise old turns, SQLite/Redis); production voice (streaming STT, barge-in, SLA TTS); usability and accessibility testing.
