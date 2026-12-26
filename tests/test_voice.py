"""Tests for the voice services and the /api/speak endpoint. No network is used."""

import asyncio
import base64
import os
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from fastapi import HTTPException

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import llm  # noqa: E402
import main  # noqa: E402
import voice  # noqa: E402


class ModelSelectionTests(unittest.TestCase):
    """By default only the primary model is tried (twice); a fallback model is opt-in."""

    def test_default_primary_is_retried_without_a_second_model(self):
        with patch.dict(os.environ, {}, clear=True):
            self.assertEqual(llm._model_candidates(), [llm.DEFAULT_MODEL])
            self.assertEqual(voice._stt_models(), [llm.DEFAULT_MODEL])
        with patch.dict(os.environ, {"GEMINI_MODEL": "primary"}, clear=True):
            self.assertEqual(llm._model_candidates(), ["primary"])
            self.assertEqual(voice._stt_models(), ["primary"])  # STT follows GEMINI_MODEL by default

    def test_optional_fallback_model_is_used_when_configured(self):
        env = {
            "GEMINI_MODEL": "primary",
            "GEMINI_STT_MODEL": "stt-primary",
            "GEMINI_FALLBACK_MODEL": "backup",
        }
        with patch.dict(os.environ, env, clear=True):
            self.assertEqual(llm._model_candidates(), ["primary", "backup"])
            self.assertEqual(voice._stt_models(), ["stt-primary", "backup"])


class ClientTimeoutTests(unittest.TestCase):
    """The Gemini client must bound each request and leave retries to our own loops.

    google-genai has no default HTTP timeout and retries 5 times by default, so a stalled call
    could leave the page on "Margaret is thinking..." for minutes (regression test).
    """

    def _capture_client_kwargs(self, env):
        captured = {}

        class FakeGenaiClient:
            def __init__(self, **kwargs):
                captured.update(kwargs)

        with (
            patch.object(llm, "_client", None),
            patch.object(llm.genai, "Client", FakeGenaiClient),
            patch.dict(os.environ, env, clear=True),
        ):
            llm._get_client()
        return captured

    def test_default_client_has_bounded_timeout_and_sdk_retries_disabled(self):
        captured = self._capture_client_kwargs({})
        opts = captured["http_options"]
        self.assertEqual(opts.timeout, 15000)
        self.assertEqual(opts.retry_options.attempts, 1)

    def test_timeout_is_configurable_and_invalid_values_fall_back(self):
        opts = self._capture_client_kwargs({"GEMINI_TIMEOUT_SECONDS": "7.5"})["http_options"]
        self.assertEqual(opts.timeout, 7500)
        opts = self._capture_client_kwargs({"GEMINI_TIMEOUT_SECONDS": "fast"})["http_options"]
        self.assertEqual(opts.timeout, 15000)
        opts = self._capture_client_kwargs({"GEMINI_TIMEOUT_SECONDS": "0.1"})["http_options"]
        self.assertEqual(opts.timeout, 1000)  # clamped to at least 1 second

    def test_run_turn_falls_back_after_two_bounded_attempts(self):
        class TimeoutClient:
            def __init__(self):
                self.calls = 0
                self.models = self

            def generate_content(self, **kwargs):
                self.calls += 1
                raise TimeoutError("request timed out")

        client = TimeoutClient()
        with (
            patch.object(llm, "_get_client", lambda: client),
            patch.object(llm.time, "sleep") as sleep,
            patch.dict(os.environ, {}, clear=True),
        ):
            result, meta = llm.run_turn([{"role": "user", "parts": [{"text": "Hello"}]}], 40, 35)
        self.assertEqual(client.calls, 2)  # two attempts, then the in-character fallback
        self.assertEqual(meta["model"], "fallback")
        self.assertEqual(meta["input_tokens"], 0)
        self.assertIn("my mind went blank", result.reply)
        self.assertEqual(sleep.call_count, 1)  # no pointless sleep before giving up

    def test_feedback_falls_back_after_two_bounded_attempts(self):
        class TimeoutClient:
            def __init__(self):
                self.calls = 0
                self.models = self

            def generate_content(self, **kwargs):
                self.calls += 1
                raise TimeoutError("request timed out")

        client = TimeoutClient()
        with (
            patch.object(llm, "_get_client", lambda: client),
            patch.object(llm.time, "sleep") as sleep,
            patch.dict(os.environ, {}, clear=True),
        ):
            fb, meta = llm.generate_feedback(
                [{"speaker": "student", "text": "Hello"}, {"speaker": "margaret", "text": "Hello dear."}],
                {"tone_counts": {"gentle": 1, "neutral": 0, "rushed": 0, "forceful": 0}, "disclosed": False},
            )
        self.assertEqual(client.calls, 2)
        self.assertEqual(meta["model"], "fallback")
        self.assertTrue(fb.communication.strip())
        self.assertEqual(sleep.call_count, 1)


class FakeStream:
    """Stands in for edge_tts.Communicate(...).stream()."""

    def __init__(self, chunks=(), error=None):
        self._chunks = list(chunks)
        self._error = error

    def __aiter__(self):
        return self

    async def __anext__(self):
        if self._error is not None:
            raise self._error
        if not self._chunks:
            raise StopAsyncIteration
        return self._chunks.pop(0)


def fake_communicate(chunks=(), error=None):
    calls = []

    def factory(text, voice_name, **kwargs):
        calls.append({"text": text, "voice": voice_name, **kwargs})
        stream = FakeStream(chunks, error)

        class Comm:
            def stream(self_inner):
                return stream

        return Comm()

    return factory, calls


class SpeechSynthesisTests(unittest.TestCase):
    def test_synthesize_speech_returns_complete_mp3_with_fixed_voice(self):
        factory, calls = fake_communicate(
            [
                {"type": "audio", "data": b"aa"},
                {"type": "metadata"},
                {"type": "audio", "data": b"bb"},
            ]
        )
        with patch.object(voice.edge_tts, "Communicate", factory):
            audio = asyncio.run(voice.synthesize_speech("Hello Sam."))

        self.assertEqual(audio, b"aabb")
        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0]["voice"], voice.NEURAL_VOICE)
        self.assertEqual(calls[0]["text"], "Hello Sam.")

    def test_synthesize_speech_rejects_empty_audio(self):
        factory, _ = fake_communicate([{"type": "metadata"}])
        with patch.object(voice.edge_tts, "Communicate", factory):
            with self.assertRaises(RuntimeError) as ctx:
                asyncio.run(voice.synthesize_speech("Hello."))
        self.assertIn("no audio", str(ctx.exception))

    def test_synthesize_speech_wraps_service_failure(self):
        factory, _ = fake_communicate(error=RuntimeError("service down"))
        with patch.object(voice.edge_tts, "Communicate", factory):
            with self.assertRaises(RuntimeError) as ctx:
                asyncio.run(voice.synthesize_speech("Hello."))
        self.assertIn("service down", str(ctx.exception))


class SpeechEndpointTests(unittest.TestCase):
    def test_speak_returns_complete_mp3_as_base64(self):
        async def fake_synth(text):
            return b"ID3fake-mp3"

        with patch.object(main, "synthesize_speech", fake_synth):
            out = asyncio.run(main.speak(main.SpeakRequest(text="  Hello Sam.  ")))
        self.assertEqual(base64.b64decode(out["audio_base64"]), b"ID3fake-mp3")
        self.assertEqual(out["mime_type"], "audio/mpeg")
        self.assertNotIn("voice", out)  # one fixed voice; no voice picker

    def test_speak_ignores_legacy_voice_field(self):
        async def fake_synth(text):
            return b"mp3"

        with patch.object(main, "synthesize_speech", fake_synth):
            out = asyncio.run(main.speak(main.SpeakRequest(text="Hello.", voice="en-GB-RyanNeural")))
        self.assertEqual(out["mime_type"], "audio/mpeg")

    def test_speak_rejects_blank_text(self):
        with self.assertRaises(HTTPException) as ctx:
            asyncio.run(main.speak(main.SpeakRequest(text="   ")))
        self.assertEqual(ctx.exception.status_code, 400)

    def test_speak_returns_503_when_service_fails(self):
        async def broken(text):
            raise RuntimeError("down")

        with patch.object(main, "synthesize_speech", broken):
            with self.assertRaises(HTTPException) as ctx:
                asyncio.run(main.speak(main.SpeakRequest(text="Hello.")))
        self.assertEqual(ctx.exception.status_code, 503)


class FakeResponse:
    def __init__(self, text):
        self.text = text
        self.usage_metadata = SimpleNamespace(
            prompt_token_count=120, candidates_token_count=6, thoughts_token_count=4
        )


class FakeModels:
    def __init__(self, responses):
        self.responses = list(responses)
        self.calls = []

    def generate_content(self, **kwargs):
        self.calls.append(kwargs)
        item = self.responses.pop(0)
        if isinstance(item, Exception):
            raise item
        return item


class FakeClient:
    def __init__(self, responses):
        self.models = FakeModels(responses)


class TranscriptionTests(unittest.TestCase):
    def test_transcription_is_greedy_free_and_verbatim(self):
        client = FakeClient([FakeResponse('{"text": "Are you sure?"}')])
        with (
            patch.object(voice, "_get_client", lambda: client),
            patch.object(voice, "_stt_models", lambda: ["stt-model"]),
        ):
            text, meta = voice.transcribe_audio(b"fake-audio", "audio/webm")

        self.assertEqual(text, "Are you sure?")
        self.assertEqual(meta["model"], "stt-model")
        self.assertEqual(meta["input_tokens"], 120)
        self.assertEqual(meta["output_tokens"], 10)  # 6 answer tokens + 4 thinking tokens
        call = client.models.calls[0]
        config = call["config"]
        self.assertEqual(config.temperature, 0.0)
        self.assertIn("Transcribe ONLY the words actually spoken", config.system_instruction)
        self.assertIn("Never answer a question", config.system_instruction)
        self.assertEqual(config.response_schema, voice.Transcript)
        parts = call["contents"][0].parts
        self.assertEqual(len(parts), 2)  # audio clip + instruction

    def test_transcription_retries_then_raises(self):
        client = FakeClient([RuntimeError("blip"), RuntimeError("blip")])
        with (
            patch.object(voice, "_get_client", lambda: client),
            patch.object(voice, "_stt_models", lambda: ["stt-model"]),
            patch.object(voice.time, "sleep"),
        ):
            with self.assertRaises(RuntimeError):
                voice.transcribe_audio(b"fake-audio", "audio/webm")
        self.assertEqual(len(client.models.calls), 2)

    def test_transcription_survives_a_failed_first_attempt(self):
        client = FakeClient([RuntimeError("blip"), FakeResponse('{"text": "Hello Margaret."}')])
        with (
            patch.object(voice, "_get_client", lambda: client),
            patch.object(voice, "_stt_models", lambda: ["stt-model"]),
            patch.object(voice.time, "sleep"),
        ):
            text, _ = voice.transcribe_audio(b"fake-audio", "audio/webm")
        self.assertEqual(text, "Hello Margaret.")


if __name__ == "__main__":
    unittest.main()
