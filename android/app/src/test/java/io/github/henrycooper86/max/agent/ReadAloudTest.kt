package io.github.henrycooper86.max.agent

import io.github.henrycooper86.max.ui.Str
import io.github.henrycooper86.max.ui.parseHealth
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import okhttp3.MediaType.Companion.toMediaType
import okio.Buffer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** Reading a chat reply aloud in Max's voice: the request, the states, and that the phone's voice is never the fallback. */
@OptIn(ExperimentalCoroutinesApi::class)
class ReadAloudTest {
    private val relay = RelayEndpoint("wss://max.example/agent?x=1", "sess-token")

    private class FakePlayer : ReplyPlayer {
        val played = mutableListOf<ByteArray>()
        var stops = 0
        var ended: ((Boolean) -> Unit)? = null
        override fun play(wav: ByteArray, onEnded: (Boolean) -> Unit) { played += wav; ended = onEnded }
        override fun stop() { stops++; ended = null }
    }

    private class FakeFetcher : SpeechFetcher {
        val asked = mutableListOf<SpeechRequest>()
        val pending = ArrayDeque<CompletableDeferred<SpeechAnswer>>()
        override suspend fun fetch(request: SpeechRequest): SpeechAnswer {
            asked += request
            return CompletableDeferred<SpeechAnswer>().also { pending += it }.await()
        }
        fun answer(a: SpeechAnswer) = pending.removeLast().complete(a)
    }

    private class Rig(val scope: kotlinx.coroutines.CoroutineScope, var allowed: Boolean = true) {
        val fetcher = FakeFetcher()
        val player = FakePlayer()
        val reader = ReadAloud(scope, fetcher, player, mayRead = { allowed }, playGate = { if (allowed) it() }, noteMs = 1_000)
    }

    // Reads still waiting when a test ends are cancelled with the background scope.
    private fun rig(scope: TestScope) = Rig(scope.backgroundScope)
    private val wav = byteArrayOf(1, 2, 3)

    @Test
    fun `the request is a bearer POST of the text and voice to auth speech on the https base`() {
        val http = speechHttpRequest(SpeechRequest(relay, false, "Hello there", "male"))!!
        assertEquals("https://max.example/auth/speech", http.url.toString())
        assertEquals("POST", http.method)
        assertEquals("Bearer sess-token", http.header("Authorization"))
        assertTrue(http.body!!.contentType().toString().startsWith("application/json"))
        val body = Buffer().also { http.body!!.writeTo(it) }.readUtf8()
        val json = org.json.JSONObject(body)
        assertEquals("Hello there", json.getString("text"))
        assertEquals("male", json.getString("voiceGender"))
        // No voice setting: the field is left out.
        val bare = Buffer().also { speechHttpRequest(SpeechRequest(relay, false, "Hi", null))!!.body!!.writeTo(it) }.readUtf8()
        assertFalse(org.json.JSONObject(bare).has("voiceGender"))
        // No credential: no header.
        assertNull(speechHttpRequest(SpeechRequest(RelayEndpoint("ws://h:8787/agent", ""), false, "Hi", null))!!.header("Authorization"))
    }

    private fun clientAnswering(code: Int, body: ByteArray) = OkHttpClient.Builder().addInterceptor { chain ->
        Response.Builder().request(chain.request()).protocol(Protocol.HTTP_1_1).code(code).message("x")
            .body(body.toResponseBody("audio/wav".toMediaType())).build()
    }.build()

    @Test
    fun `the http fetcher returns the audio for 200 and the status for errors`() = runTest {
        val audio = ByteArray(100) { 1 }
        assertTrue(HttpSpeechFetcher { clientAnswering(200, audio) }.fetch(SpeechRequest(relay, false, "x", null)) is SpeechAnswer.Audio)
        val refused = HttpSpeechFetcher { clientAnswering(503, """{"ok":false,"error":"no"}""".toByteArray()) }
            .fetch(SpeechRequest(relay, false, "x", null))
        assertEquals(503, (refused as SpeechAnswer.Refused).status)
        assertEquals(SpeechAnswer.Unreachable, HttpSpeechFetcher { clientAnswering(200, audio) }.fetch(SpeechRequest(RelayEndpoint("", ""), false, "x", null)))
    }

    @Test
    fun `loading then playing then idle`() = runTest {
        val r = rig(this)
        assertTrue(r.reader.toggle(7, "Hi", relay, false, "female"))
        runCurrent()
        assertEquals(7, r.reader.loading.value); assertNull(r.reader.playing.value)
        assertEquals("female", r.fetcher.asked.single().voiceGender)
        r.fetcher.answer(SpeechAnswer.Audio(wav)); runCurrent()
        assertNull(r.reader.loading.value); assertEquals(7, r.reader.playing.value)
        r.player.ended!!(true)
        assertNull(r.reader.playing.value); assertNull(r.reader.note.value)
    }

    @Test
    fun `a second tap cancels while loading and while playing`() = runTest {
        val r = rig(this)
        r.reader.toggle(1, "A", relay, false, null); runCurrent()
        assertFalse(r.reader.toggle(1, "A", relay, false, null))
        assertNull(r.reader.loading.value)
        // The late answer of the cancelled read makes no sound.
        runCurrent(); assertTrue(r.player.played.isEmpty())
        r.reader.toggle(1, "A", relay, false, null); runCurrent()
        r.fetcher.answer(SpeechAnswer.Audio(wav)); runCurrent()
        assertEquals(1, r.reader.playing.value)
        assertFalse(r.reader.toggle(1, "A", relay, false, null))
        assertNull(r.reader.playing.value); assertEquals(1, r.player.stops)
    }

    @Test
    fun `another reply stops the current one first`() = runTest {
        val r = rig(this)
        r.reader.toggle(1, "A", relay, false, null); runCurrent()
        r.fetcher.answer(SpeechAnswer.Audio(wav)); runCurrent()
        assertTrue(r.reader.toggle(2, "B", relay, false, null)); runCurrent()
        assertEquals(1, r.player.stops)
        assertNull(r.reader.playing.value); assertEquals(2, r.reader.loading.value)
        r.fetcher.answer(SpeechAnswer.Audio(wav)); runCurrent()
        assertEquals(2, r.reader.playing.value)
    }

    @Test
    fun `a failure ends loading with a note, a 503 says the relay has no voice, and the note clears itself`() = runTest {
        val r = rig(this)
        r.reader.toggle(1, "A", relay, false, null); runCurrent()
        r.fetcher.answer(SpeechAnswer.Refused(502)); runCurrent()
        assertNull(r.reader.loading.value); assertEquals(Str.READ_ALOUD_FAILED, r.reader.note.value)
        r.reader.toggle(1, "A", relay, false, null); runCurrent()
        assertNull(r.reader.note.value)
        r.fetcher.answer(SpeechAnswer.Refused(503)); runCurrent()
        assertEquals(Str.READ_ALOUD_UNAVAILABLE, r.reader.note.value)
        advanceTimeBy(1_100); runCurrent()
        assertNull(r.reader.note.value)
        assertTrue(r.player.played.isEmpty())
    }

    @Test
    fun `nothing starts when the gate is shut, and a hands-free or crash start in between stops the sound`() = runTest {
        val r = rig(this)
        r.allowed = false
        assertFalse(r.reader.toggle(1, "A", relay, false, null))
        assertTrue(r.fetcher.asked.isEmpty()); assertNull(r.reader.loading.value)
        // Allowed to ask, shut before the audio arrives: it is not played.
        r.allowed = true
        r.reader.toggle(1, "A", relay, false, null); runCurrent()
        r.allowed = false
        r.fetcher.answer(SpeechAnswer.Audio(wav)); runCurrent()
        assertTrue(r.player.played.isEmpty()); assertNull(r.reader.loading.value)
        // Playing, then a crash line or hands-free calls stop().
        r.allowed = true
        r.reader.toggle(2, "B", relay, false, null); runCurrent()
        r.fetcher.answer(SpeechAnswer.Audio(wav)); runCurrent()
        r.reader.stop()
        assertNull(r.reader.playing.value); assertEquals(1, r.player.stops)
    }

    @Test
    fun `a replay is instant from the cache with no second request, until the account changes`() = runTest {
        val r = rig(this)
        r.reader.toggle(1, "A", relay, false, "female"); runCurrent()
        r.fetcher.answer(SpeechAnswer.Audio(wav)); runCurrent()
        r.player.ended!!(true)
        assertTrue(r.reader.toggle(1, "A", relay, false, "female"))
        assertEquals(1, r.reader.playing.value); assertEquals(1, r.fetcher.asked.size); assertEquals(2, r.player.played.size)
        r.reader.stop()
        // Another voice, or another sign-in, is another recording.
        r.reader.toggle(1, "A", relay, false, "male"); runCurrent()
        assertEquals(2, r.fetcher.asked.size)
        r.reader.stop(); r.reader.release()
        r.reader.toggle(1, "A", relay, false, "female"); runCurrent()
        assertEquals(3, r.fetcher.asked.size)
    }

    @Test
    fun `the cache keeps only a few replies`() = runTest {
        val r = rig(this)
        for (i in 1..ReadAloud.CACHE_ENTRIES + 1) {
            r.reader.toggle(i, "T$i", relay, false, null); runCurrent()
            r.fetcher.answer(SpeechAnswer.Audio(wav)); runCurrent(); r.reader.stop()
        }
        val before = r.fetcher.asked.size
        r.reader.toggle(1, "T1", relay, false, null); runCurrent()
        assertEquals(before + 1, r.fetcher.asked.size)
    }

    @Test
    fun `a player that cannot play ends the state with a note`() = runTest {
        val r = rig(this)
        r.reader.toggle(1, "A", relay, false, null); runCurrent()
        r.fetcher.answer(SpeechAnswer.Audio(wav)); runCurrent()
        r.player.ended!!(false)
        assertNull(r.reader.playing.value); assertEquals(Str.READ_ALOUD_FAILED, r.reader.note.value)
    }

    @Test
    fun `wav parsing takes mono 24 kHz 16-bit and refuses the rest`() {
        fun wavOf(rate: Int, channels: Int, pcm: ByteArray): ByteArray {
            fun le(v: Int, n: Int) = ByteArray(n) { ((v shr (8 * it)) and 0xff).toByte() }
            return "RIFF".toByteArray() + le(36 + pcm.size, 4) + "WAVEfmt ".toByteArray() + le(16, 4) + le(1, 2) + le(channels, 2) +
                le(rate, 4) + le(rate * 2 * channels, 4) + le(2 * channels, 2) + le(16, 2) + "data".toByteArray() + le(pcm.size, 4) + pcm
        }
        val pcm = ByteArray(480) { 5 }
        assertEquals(480, WavReplyPlayer.wavPcm(wavOf(24_000, 1, pcm))!!.size)
        assertNull(WavReplyPlayer.wavPcm(wavOf(16_000, 1, pcm)))
        assertNull(WavReplyPlayer.wavPcm(wavOf(24_000, 2, pcm)))
        assertNull(WavReplyPlayer.wavPcm("not a wav".toByteArray()))
    }

    @Test
    fun `health says whether the relay reads aloud, and missing means no`() {
        assertTrue(parseHealth("""{"readAloud":true}""")!!.readAloud)
        assertFalse(parseHealth("""{"ok":true}""")!!.readAloud)
        assertNotNull(parseHealth("""{"readAloud":false}"""))
    }
}
