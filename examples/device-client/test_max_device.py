"""Tests for the reference device client.

Run with:  python3 -m unittest -v test_max_device   (from this directory)

The session tests talk to a small scripted relay on localhost, so they cover
the real connection code: capture, playback, interruption and reconnect.
"""

import asyncio
import contextlib
import io
import json
import math
import os
import struct
import tempfile
import unittest
import urllib.error
import wave
from unittest import mock

import websockets

import max_device
from max_device import (
    Device,
    DeviceAudio,
    InterruptionGuard,
    Settings,
    TokenFetchError,
    VoiceGate,
    WavMic,
    WavSpeaker,
    backoff_seconds,
    fetch_token,
    frame_rms,
    parse_arguments,
    relay_url,
    session_start,
)


def tone(seconds, amplitude=8000, rate=16000):
    count = int(seconds * rate)
    return b"".join(struct.pack("<h", int(amplitude * math.sin(2 * math.pi * 220 * n / rate))) for n in range(count))


def write_wav(path, pcm, rate=16000):
    with wave.open(path, "wb") as out:
        out.setnchannels(1)
        out.setsampwidth(2)
        out.setframerate(rate)
        out.writeframes(pcm)


class PureParts(unittest.TestCase):
    def test_rms_of_silence_and_of_a_tone(self):
        self.assertEqual(frame_rms(bytes(640)), 0.0)
        self.assertAlmostEqual(frame_rms(tone(0.02)), 8000 / math.sqrt(2), delta=300)

    def test_backoff_doubles_and_stops_at_thirty_seconds(self):
        self.assertEqual([backoff_seconds(n) for n in range(7)], [1, 2, 4, 8, 16, 30, 30])

    def test_token_goes_in_the_query_and_replaces_an_old_one(self):
        self.assertEqual(relay_url("ws://relay/agent", ""), "ws://relay/agent")
        self.assertEqual(relay_url("wss://relay/agent", "abc"), "wss://relay/agent?token=abc")
        self.assertEqual(relay_url("wss://relay/agent?token=old&x=1", "new"), "wss://relay/agent?x=1&token=new")

    def test_session_start_declares_only_what_was_stated(self):
        bare = session_start("Board", DeviceAudio())
        self.assertNotIn("audio", bare)
        self.assertEqual((bare["sampleRate"], bare["channels"]), (16000, 1))
        self.assertEqual(bare["protocol"], 1)
        declared = session_start("Board", DeviceAudio(echo_cancellation=False, speaker="open", microphones=2))
        self.assertEqual(declared["audio"], {"echoCancellation": False, "speaker": "open", "microphones": 2})

    def test_voice_gate_opens_on_sustained_speech_and_rides_through_a_pause(self):
        gate = VoiceGate(threshold=900, open_frames=3, hold_frames=5)
        self.assertFalse(gate.push(2000))
        self.assertFalse(gate.push(2000))
        self.assertTrue(gate.push(2000))
        for _ in range(4):
            self.assertTrue(gate.push(10))  # a short pause between words
        self.assertFalse(gate.push(10))
        # One loud click is not speech.
        self.assertFalse(VoiceGate(open_frames=3).push(30000))

    def test_interruption_guard_needs_recent_speech(self):
        guard = InterruptionGuard(threshold=900, frames=3, window_seconds=0.6)
        self.assertFalse(guard.confirmed(now=10.0))
        for step in range(3):
            guard.observe(3000, now=10.0 + step * 0.02)
        self.assertTrue(guard.confirmed(now=10.3))
        self.assertFalse(guard.confirmed(now=11.0))


class FakeResponse:
    def __init__(self, body):
        self._body = body

    def read(self):
        return self._body

    def __enter__(self):
        return self

    def __exit__(self, *_):
        return False


class TokenUrl(unittest.TestCase):
    def test_posts_an_empty_json_request_and_returns_the_token(self):
        with mock.patch("urllib.request.urlopen", return_value=FakeResponse(b'{"token": "vst_abc"}')) as opened:
            self.assertEqual(fetch_token("https://app.example/token"), "vst_abc")
        request = opened.call_args.args[0]
        self.assertEqual((request.full_url, request.get_method(), request.data), ("https://app.example/token", "POST", b""))
        self.assertEqual(request.get_header("Content-type"), "application/json")
        self.assertEqual(opened.call_args.kwargs["timeout"], 10.0)

    def test_a_reply_without_a_token_string_is_an_error_that_can_be_retried(self):
        for body in (b'{"nope": 1}', b'{"token": 7}', b'{"token": ""}', b"not json", b"[]"):
            with mock.patch("urllib.request.urlopen", return_value=FakeResponse(body)):
                with self.assertRaises(TokenFetchError) as caught:
                    fetch_token("https://app.example/token")
            self.assertFalse(caught.exception.final, body)

    def test_401_and_403_are_final_and_other_failures_are_not(self):
        def failing(code):
            return urllib.error.HTTPError("https://app.example/token", code, "no", {}, None)

        for code, final in ((401, True), (403, True), (500, False)):
            with mock.patch("urllib.request.urlopen", side_effect=failing(code)):
                with self.assertRaises(TokenFetchError) as caught:
                    fetch_token("https://app.example/token")
            self.assertEqual(caught.exception.final, final, code)
        with mock.patch("urllib.request.urlopen", side_effect=urllib.error.URLError("down")):
            with self.assertRaises(TokenFetchError) as caught:
                fetch_token("https://app.example/token")
        self.assertFalse(caught.exception.final)

    def test_a_request_that_cannot_be_built_is_a_token_error_not_a_crash(self):
        # A newline in the device id is refused when the header is sent; a URL with no scheme when it is built.
        def refuse_header(request, timeout):
            raise ValueError("Invalid header value b'x\\ny'")

        with mock.patch.object(max_device.urllib.request, "urlopen", refuse_header):
            with self.assertRaises(TokenFetchError) as caught:
                fetch_token("https://app.example/token", device_id="x\ny")
        self.assertFalse(caught.exception.final)
        with self.assertRaises(TokenFetchError):
            fetch_token("no-scheme", device_id="x\ny")

    def test_an_empty_token_url_counts_as_not_given(self):
        env = {"MAX_RELAY_TOKEN": "envtoken"}
        with mock.patch.dict(os.environ, env, clear=True):
            args = parse_arguments(["--token-url", ""])
        self.assertEqual((args.token, args.token_url), ("envtoken", ""))
        with mock.patch.dict(os.environ, {}, clear=True):
            self.assertEqual(parse_arguments(["--token", "a", "--token-url", ""]).token, "a")
            self.assertEqual(parse_arguments(["--token-url", ""]).token_url, "")

    def test_sends_the_device_key_and_device_id_when_given(self):
        seen = {}

        def urlopen(request, timeout):
            seen.update({k.lower(): v for k, v in request.header_items()})
            return FakeResponse(b'{"token": "vst_abc"}')

        with mock.patch.object(max_device.urllib.request, "urlopen", urlopen):
            fetch_token("https://app.example/token", key="k1", device_id="board-1")
        self.assertEqual(seen["authorization"], "Bearer k1")
        self.assertEqual(seen["x-device-id"], "board-1")

    def test_sends_no_authorization_without_a_key(self):
        seen = {}

        def urlopen(request, timeout):
            seen.update({k.lower(): v for k, v in request.header_items()})
            return FakeResponse(b'{"token": "vst_abc"}')

        with mock.patch.object(max_device.urllib.request, "urlopen", urlopen):
            fetch_token("https://app.example/token")
        self.assertNotIn("authorization", seen)

    def test_token_url_key_needs_a_token_url_and_reads_the_environment(self):
        with mock.patch.dict(os.environ, {}, clear=True):
            with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
                parse_arguments(["--token-url-key", "k"])
            args = parse_arguments(["--token-url", "https://x/t", "--token-url-key", "k", "--device-id", "d"])
            self.assertEqual((args.token_url_key, args.device_id), ("k", "d"))
            self.assertEqual(parse_arguments([]).device_id, max_device.socket.gethostname())
        env = {"MAX_TOKEN_URL": "https://x/t", "MAX_TOKEN_URL_KEY": "ek", "MAX_DEVICE_ID": "ed"}
        with mock.patch.dict(os.environ, env, clear=True):
            args = parse_arguments([])
        self.assertEqual((args.token_url_key, args.device_id), ("ek", "ed"))

    def test_token_and_token_url_are_mutually_exclusive(self):
        with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
            parse_arguments(["--token", "a", "--token-url", "https://app.example/token"])
        with mock.patch.dict(os.environ, {"MAX_RELAY_TOKEN": "a", "MAX_TOKEN_URL": "https://app.example/token"}):
            with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
                parse_arguments([])
            # An explicit flag beats the other one's environment variable.
            self.assertEqual(parse_arguments(["--token-url", "https://x/t"]).token, "")
            self.assertEqual(parse_arguments(["--token", "b"]).token_url, "")

    def test_the_environment_can_supply_the_token_url(self):
        with mock.patch.dict(os.environ, {"MAX_TOKEN_URL": "https://app.example/token"}, clear=True):
            args = parse_arguments([])
        self.assertEqual((args.token, args.token_url), ("", "https://app.example/token"))


class ScriptedRelay:
    """A stand-in relay: says what a real one says, records what it is sent."""

    def __init__(
        self, plan=None, on_started=None, drop_first=False, refuse=None, reason="refused", end=None, end_at_once=False
    ):
        self.plan = plan or {"wakeGate": "relay", "silenceFill": False, "bargeIn": "relay"}
        self.on_started = on_started
        self.drop_first = drop_first
        self.refuse = refuse  # a close code: turn every session away with it
        self.reason = reason  # the close reason that goes with it, as a real relay sends
        self.end = end  # (reason or None, ...): after session.started, end the conversation and close 4001
        self.end_at_once = end_at_once  # end it right behind session.started, before audio.start can arrive
        self.starts = []
        self.audio_started = 0
        self.frames = 0
        self.connections = 0
        self.close_codes = []  # what each client said when it hung up

    async def __aenter__(self):
        self.server = await websockets.serve(self._serve, "127.0.0.1", 0)
        self.port = self.server.sockets[0].getsockname()[1]
        return self

    async def __aexit__(self, *_):
        self.server.close()
        await self.server.wait_closed()

    async def _serve(self, socket, *_):
        try:
            await self._converse(socket)
        finally:
            self.close_codes.append(socket.close_code)

    async def _converse(self, socket):
        self.connections += 1
        first = self.drop_first and self.connections == 1
        async for message in socket:
            if isinstance(message, bytes):
                self.frames += 1
                continue
            event = json.loads(message)
            if event["type"] == "session.start":
                self.starts.append(event)
                if self.refuse is not None:
                    # As a real relay does: say why in an error event, then close.
                    await socket.send(json.dumps({"type": "error", "message": "refused"}))
                    await socket.close(code=self.refuse, reason=self.reason)
                    return
                await socket.send(json.dumps({"type": "session.started", "provider": "test", "audio": self.plan}))
                if first:
                    await socket.close(code=1011)  # the link drops mid-session
                    return
                if self.end is not None and self.end_at_once:
                    await socket.send(json.dumps({"type": "session.ended", "reason": self.end}))
                    await socket.close(code=4001, reason=self.end)
                    return
            if event["type"] == "audio.start":
                self.audio_started += 1
                if self.end is not None:
                    # As a real relay does: session.ended with the reason, then close 4001.
                    if self.end != "idle-close":
                        await socket.send(json.dumps({"type": "session.ended", "reason": self.end}))
                    await socket.close(code=4001, reason=self.end)
                    return
                if self.on_started:
                    asyncio.ensure_future(self.on_started(socket))


class Sessions(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.wav = os.path.join(self.directory.name, "speech.wav")
        write_wav(self.wav, tone(1.0))

    def tearDown(self):
        self.directory.cleanup()

    def device(self, relay, audio=None, tail=1.0, **settings):
        options = dict(relay=f"ws://127.0.0.1:{relay.port}/agent", audio=audio or DeviceAudio(), verbose=False)
        mic = WavMic(self.wav, tail_seconds=tail)
        return Device(Settings(**{**options, **settings}), mic, WavSpeaker(None)), mic

    async def run_for(self, device, seconds):
        try:
            await asyncio.wait_for(device.run(), timeout=seconds)
        except asyncio.TimeoutError:
            pass

    async def test_captures_the_microphone_and_plays_the_reply(self):
        async def reply(socket):
            await socket.send(bytes(4800))  # 100 ms of the assistant's voice
            await socket.send(bytes(4800))

        async with ScriptedRelay(on_started=reply) as relay:
            device, _ = self.device(relay)
            await self.run_for(device, 1.6)
            self.assertEqual(relay.starts[0]["sampleRate"], 16000)
            self.assertEqual(relay.audio_started, 1)
            # One second of speech is fifty 20 ms frames; then the open mic's quiet.
            self.assertGreaterEqual(relay.frames, 50)
            self.assertEqual(device.speaker.bytes_played, 9600)
            self.assertEqual(device.plan["bargeIn"], "relay")

    async def test_a_planned_stop_hangs_up_normally(self):
        async def until(condition):
            while not condition():
                await asyncio.sleep(0.01)

        async with ScriptedRelay() as relay:
            device, _ = self.device(relay)
            running = asyncio.ensure_future(device.run())
            await asyncio.wait_for(until(lambda: relay.audio_started), timeout=5)
            running.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await running
            await asyncio.wait_for(until(lambda: relay.close_codes), timeout=5)
            self.assertEqual(relay.close_codes, [1000])

    async def test_an_interruption_cuts_the_reply(self):
        async def hear(socket):
            await asyncio.sleep(0.3)
            await socket.send(json.dumps({"type": "status", "state": "hearing", "detail": ""}))

        async with ScriptedRelay(on_started=hear) as relay:
            device, _ = self.device(relay)
            await self.run_for(device, 0.8)
            self.assertEqual(device.speaker.flushes, 1)

    async def test_a_device_with_echo_only_cuts_the_reply_when_its_own_mic_agrees(self):
        plan = {"wakeGate": "relay", "silenceFill": False, "bargeIn": "confirm"}

        async def hear_twice(socket):
            await asyncio.sleep(0.3)  # the wearer is talking (the tone)
            await socket.send(json.dumps({"type": "status", "state": "hearing", "detail": ""}))
            await asyncio.sleep(1.6)  # the file is over; the mic is quiet
            await socket.send(json.dumps({"type": "status", "state": "hearing", "detail": ""}))

        async with ScriptedRelay(plan=plan, on_started=hear_twice) as relay:
            audio = DeviceAudio(echo_cancellation=False, speaker="open")
            device, _ = self.device(relay, audio=audio, tail=3.0)
            await self.run_for(device, 2.6)
            self.assertEqual(relay.starts[0]["audio"], {"echoCancellation": False, "speaker": "open"})
            # Confirmed once (speech), ignored once (silence: the relay heard the speaker).
            self.assertEqual(device.speaker.flushes, 1)

    async def test_a_cut_the_relay_makes_itself_needs_no_confirmation(self):
        plan = {"wakeGate": "relay", "silenceFill": False, "bargeIn": "confirm"}

        async def cut_while_quiet(socket):
            await asyncio.sleep(1.9)  # the file is over and the mic has been quiet for most of a second
            await socket.send(json.dumps({"type": "status", "state": "hearing", "detail": "", "cause": "relay"}))

        async with ScriptedRelay(plan=plan, on_started=cut_while_quiet) as relay:
            audio = DeviceAudio(echo_cancellation=False, speaker="open")
            device, _ = self.device(relay, audio=audio, tail=3.0)
            await self.run_for(device, 2.6)
            # A guardrail stop or an announcement: the reply is cut although nobody spoke.
            self.assertEqual(device.speaker.flushes, 1)

    async def test_a_voice_gated_device_sends_speech_only(self):
        async with ScriptedRelay() as relay:
            device, _ = self.device(relay, audio=DeviceAudio(voice_gate=True), tail=2.0)
            await self.run_for(device, 2.8)
            # About fifty frames of speech and a short hold, not the 140 an open mic sends.
            self.assertGreater(relay.frames, 40)
            self.assertLess(relay.frames, 95)

    async def test_reconnects_after_a_dropped_link_and_starts_the_session_again(self):
        original = max_device.backoff_seconds
        max_device.backoff_seconds = lambda attempt: 0.05
        try:
            async with ScriptedRelay(drop_first=True) as relay:
                device, _ = self.device(relay, tail=3.0)
                await self.run_for(device, 1.2)
                self.assertEqual(relay.connections, 2)
                self.assertEqual(len(relay.starts), 2)  # session.start is sent again
                self.assertEqual(relay.audio_started, 1)  # audio flows on the second link
                self.assertGreater(relay.frames, 10)
                self.assertGreaterEqual(device.speaker.flushes, 1)  # nothing half-said survives
        finally:
            max_device.backoff_seconds = original

    async def test_stops_instead_of_reconnecting_when_the_voice_minutes_are_used_up(self):
        # The relay answers every new connection this way until the minutes are restored, so
        # a reconnect would only be refused again.
        said = io.StringIO()
        with contextlib.redirect_stdout(said):
            async with ScriptedRelay(refuse=4003, reason="usage limit reached") as relay:
                device, _ = self.device(relay, verbose=True)
                await asyncio.wait_for(device.run(), 2.0)  # it returns instead of looping
        self.assertEqual(relay.connections, 1)
        self.assertIn("voice minutes used up (usage limit reached)", said.getvalue())
        self.assertIn("This client is not reconnecting: start it again once it has", said.getvalue())

    async def test_stops_instead_of_retrying_credentials_the_relay_refused(self):
        # The relay's reason is quoted as it stands: only the relay knows
        # whether the session expired, the account was deleted or a key rotated.
        said = io.StringIO()
        with contextlib.redirect_stdout(said):
            async with ScriptedRelay(refuse=1008, reason="session expired") as relay:
                device, _ = self.device(relay, verbose=True)
                await asyncio.wait_for(device.run(), 2.0)
        self.assertEqual(relay.connections, 1)
        self.assertIn("the relay refused this device's credentials: session expired", said.getvalue())
        self.assertIn("so this client is not retrying", said.getvalue())

    async def test_stops_when_the_relay_ended_the_conversation(self):
        # session.ended, then 4001: the conversation is over. The wearer's goodbye
        # must not open a new one.
        for reason in ("agent", "guardrail", "max_duration"):
            said = io.StringIO()
            with contextlib.redirect_stdout(said):
                async with ScriptedRelay(end=reason) as relay:
                    device, _ = self.device(relay, verbose=True)
                    await asyncio.wait_for(device.run(), 2.0)  # it returns instead of waiting
            self.assertEqual(relay.connections, 1, reason)
            self.assertIn(f"the relay ended the conversation ({reason}); not reconnecting", said.getvalue())

    async def test_reads_why_the_conversation_ended_when_the_relay_hangs_up_at_once(self):
        # session.started, session.ended and the close arrive together: the client's own
        # audio.start meets a closed socket, and the reason must still be read.
        said = io.StringIO()
        with contextlib.redirect_stdout(said):
            async with ScriptedRelay(end="agent", end_at_once=True) as relay:
                device, _ = self.device(relay, verbose=True)
                await asyncio.wait_for(device.run(), 2.0)
        self.assertEqual(relay.connections, 1)
        self.assertIn("the relay ended the conversation (agent); not reconnecting", said.getvalue())

    async def test_after_a_plain_idle_close_a_new_conversation_starts_only_when_the_wearer_speaks(self):
        # 4001 without session.ended: no resume, no reconnect on its own; speech starts a new conversation.
        async with ScriptedRelay(end="idle-close") as relay:
            device, _ = self.device(relay, tail=0.0)
            await self.run_for(device, 1.5)
            self.assertGreaterEqual(relay.connections, 2)  # it came back, but only after the speech
            self.assertTrue(all("resume" not in start for start in relay.starts))

    async def test_after_a_plain_idle_close_it_stays_off_while_nobody_speaks(self):
        write_wav(self.wav, bytes(32000))  # a second of silence: nobody is talking to it
        async with ScriptedRelay(end="idle-close") as relay:
            device, _ = self.device(relay, tail=3.0)
            await self.run_for(device, 1.5)
            self.assertEqual(relay.connections, 1)

    async def test_asks_the_token_url_for_a_fresh_token_before_every_connect(self):
        original = max_device.backoff_seconds
        max_device.backoff_seconds = lambda attempt: 0.05
        tokens = iter(["vst_one", "vst_two", "vst_three"])
        seen = []

        class Recording(ScriptedRelay):
            async def _serve(self, socket, *args):
                seen.append(socket.request.path)
                await super()._serve(socket, *args)

        try:
            with mock.patch.object(max_device, "fetch_token", side_effect=lambda url, **_: next(tokens)) as fetch:
                async with Recording(drop_first=True) as relay:
                    device, _ = self.device(relay, tail=3.0, token_url="https://app.example/token")
                    await self.run_for(device, 1.2)
            self.assertEqual(relay.connections, 2)
            self.assertEqual(seen, ["/agent?token=vst_one", "/agent?token=vst_two"])  # not the first one again
            self.assertEqual(fetch.call_count, 2)
        finally:
            max_device.backoff_seconds = original

    async def test_a_failed_token_fetch_backs_off_and_asks_again(self):
        original = max_device.backoff_seconds
        max_device.backoff_seconds = lambda attempt: 0.05
        replies = [TokenFetchError("the token URL answered 500"), TokenFetchError("the token URL's reply has no `token` string"), "vst_ok"]

        def fetch(url, **_):
            reply = replies.pop(0)
            if isinstance(reply, Exception):
                raise reply
            return reply

        said = io.StringIO()
        try:
            with mock.patch.object(max_device, "fetch_token", side_effect=fetch), contextlib.redirect_stdout(said):
                async with ScriptedRelay() as relay:
                    device, _ = self.device(relay, tail=3.0, token_url="https://app.example/token", verbose=True)
                    await self.run_for(device, 1.0)
            self.assertEqual(relay.connections, 1)  # it only connected once it had a token
            self.assertEqual(relay.audio_started, 1)
            self.assertIn("[token] the token URL answered 500", said.getvalue())
            self.assertIn("has no `token` string", said.getvalue())
            self.assertEqual(said.getvalue().count("reconnecting in"), 2)  # the same backoff as a failed connect
        finally:
            max_device.backoff_seconds = original

    async def test_a_token_url_that_refuses_the_device_ends_the_client(self):
        said = io.StringIO()
        with mock.patch.object(max_device, "fetch_token", side_effect=TokenFetchError("the token URL answered 401", final=True)):
            with contextlib.redirect_stdout(said):
                async with ScriptedRelay() as relay:
                    device, _ = self.device(relay, token_url="https://app.example/token", verbose=True)
                    await asyncio.wait_for(device.run(), 2.0)  # it returns instead of retrying
        self.assertEqual(relay.connections, 0)
        self.assertIn("the token URL answered 401", said.getvalue())
        self.assertIn("not retrying", said.getvalue())

    async def test_keeps_retrying_a_refusal_that_may_clear(self):
        # 1013 asks to be tried again later. Only 4003 and 1008 are final.
        original = max_device.backoff_seconds
        max_device.backoff_seconds = lambda attempt: 0.05
        try:
            async with ScriptedRelay(refuse=1013) as relay:
                device, _ = self.device(relay, tail=3.0)
                await self.run_for(device, 0.5)
                self.assertGreaterEqual(relay.connections, 3)  # it keeps coming back
        finally:
            max_device.backoff_seconds = original


if __name__ == "__main__":
    unittest.main()
