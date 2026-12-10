package io.github.henrycooper86.max.agent

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference
import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.sin
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import okio.ByteString.Companion.toByteString
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.junit.runner.RunWith

/**
 * The WebRTC transport against real relays on the host (android/scripts/test-webrtc-relay.sh runs it), with the
 * native audio device in between. Instrumentation arguments:
 *
 * - `webrtcRelay`: a relay with WEBRTC=on whose voice backend answers each turn with audio, as a `ws://` URL.
 * - `websocketOnlyRelay`: a relay with WebRTC off, for the fallback.
 * - `relayToken`: the relays' RELAY_AUTH_TOKEN.
 * - `metricsToken`: their METRICS_TOKEN, to read what the WebRTC relay counted.
 */
@RunWith(AndroidJUnit4::class)
class WebRtcRelaySocketDeviceTest {
    private val arguments = InstrumentationRegistry.getArguments()
    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private val client = OkHttpClient()

    private fun argument(name: String): String? = arguments.getString(name)?.trim()?.takeIf { it.isNotEmpty() }

    private fun relay(name: String): String {
        val relay = argument(name)
        assumeTrue("Pass -e $name to run this", relay != null)
        return relay!!
    }

    private fun request(url: String, token: String? = argument("relayToken")): Request =
        Request.Builder().url(url).apply { token?.let { header("Authorization", "Bearer $it") } }.build()

    /** What the socket tells the session, the way the session's listener hears it. */
    private class Reader : WebSocketListener() {
        val texts = java.util.concurrent.CopyOnWriteArrayList<String>()
        val loudBytes = AtomicInteger()
        val opened = AtomicBoolean()
        val closedCode = AtomicInteger(-1)
        val failure = AtomicReference<Throwable?>()
        val failureResponse = AtomicReference<Response?>()
        val ended = AtomicBoolean()

        override fun onOpen(webSocket: WebSocket, response: Response) { opened.set(true) }
        override fun onMessage(webSocket: WebSocket, text: String) { texts += text }
        override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
            val pcm = bytes.toByteArray()
            var loud = false
            var index = 0
            while (index + 1 < pcm.size) {
                val sample = (pcm[index].toInt() and 0xff) or (pcm[index + 1].toInt() shl 8)
                if (abs(sample) > 200) loud = true
                index += 2
            }
            if (loud) loudBytes.addAndGet(pcm.size)
        }
        override fun onClosed(webSocket: WebSocket, code: Int, reason: String) { closedCode.set(code); ended.set(true) }
        override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
            failure.set(t); failureResponse.set(response); ended.set(true)
        }

        fun saw(type: String) = texts.any { it.contains("\"type\":\"$type\"") }
        fun heard(words: String) = texts.any { it.contains(words) }
    }

    private fun waitFor(what: String, timeoutMs: Long = 10_000, check: () -> Boolean) {
        val until = System.currentTimeMillis() + timeoutMs
        while (!check()) {
            if (System.currentTimeMillis() > until) throw AssertionError("timed out waiting for $what")
            Thread.sleep(20)
        }
    }

    /** 20 ms of a 440 Hz tone, PCM16 mono at 16 kHz: one microphone frame as the session sends it. */
    private fun micFrame(index: Int): ByteString {
        val pcm = ByteArray(640)
        for (sample in 0 until 320) {
            val value = (6_000 * sin(2 * PI * 440 * (index * 320 + sample) / 16_000.0)).toInt()
            pcm[sample * 2] = value.toByte()
            pcm[sample * 2 + 1] = (value shr 8).toByte()
        }
        return pcm.toByteString()
    }

    private fun open(url: String, reader: Reader, token: String? = argument("relayToken")): WebRtcRelaySocket =
        WebRtcRelaySocket.Factory(client, context).newWebSocket(request(url, token), reader) as WebRtcRelaySocket

    @Test fun aSessionOverWebRtc() {
        val reader = Reader()
        val socket = open(relay("webrtcRelay"), reader)
        waitFor("the events channel to open") { reader.opened.get() }
        socket.send("""{"type":"session.start","sampleRate":16000,"channels":1}""")
        waitFor("session.started") { reader.saw("session.started") }

        // The microphone: frames sent as binary messages go out on the track, and the backend hears them.
        socket.send("""{"type":"audio.start"}""")
        for (index in 0 until 150) {
            socket.send(micFrame(index))
            Thread.sleep(20)
        }
        waitFor("the backend to hear the microphone") { reader.heard("microphone heard") }
        socket.send("""{"type":"audio.stop"}""")

        // The agent's voice comes back as PCM, through WebRTC's jitter buffer. Each reply is a second of tone.
        socket.send("""{"type":"text.input","text":"hello"}""")
        waitFor("the agent's voice", 15_000) { reader.loudBytes.get() > 24_000 }
        assertTrue(socket.agentSpeaking)

        // Cut short a moment in: the rest of that second never arrives, and the next reply is heard in full.
        waitFor("the first reply to end", 5_000) { !socket.agentSpeaking }
        val beforeSecond = reader.loudBytes.get()
        socket.send("""{"type":"text.input","text":"again"}""")
        waitFor("the second reply's voice", 15_000) { reader.loudBytes.get() > beforeSecond + 4_800 }
        socket.clearSpeech()
        val atCut = reader.loudBytes.get()
        Thread.sleep(1_200)
        assertTrue("more than 200 ms of the cut reply played on", reader.loudBytes.get() - atCut < 9_600)
        assertFalse(socket.agentSpeaking)
        val beforeThird = reader.loudBytes.get()
        socket.send("""{"type":"text.input","text":"once more"}""")
        waitFor("the next reply after a cut", 15_000) { reader.loudBytes.get() > beforeThird + 38_400 }

        socket.close(1000, null)
        waitFor("the socket to close") { reader.ended.get() }
        assertEquals(1000, reader.closedCode.get())
    }

    /** The relay's count of quality reports from Android phones, from its /metrics. */
    private fun androidQualityReports(webrtcRelay: String): Int {
        val metrics = webrtcRelay.replaceFirst("ws://", "http://").replaceFirst("wss://", "https://").removeSuffix("/agent") + "/metrics"
        val token = argument("metricsToken")!!
        client.newCall(Request.Builder().url(metrics).header("Authorization", "Bearer $token").build()).execute().use { response ->
            assertEquals(200, response.code)
            val line = Regex("""^max_webrtc_client_quality_reports_total\{platform="android"\} (\d+)$""", RegexOption.MULTILINE)
            return line.find(response.body.string())?.groupValues?.get(1)?.toInt() ?: 0
        }
    }

    /** Every 10 seconds the phone tells the relay how the agent's voice reached it, and the relay counts it. */
    @Test fun qualityReportsReachTheRelay() {
        assumeTrue("Pass -e metricsToken to run this", argument("metricsToken") != null)
        val url = relay("webrtcRelay")
        val before = androidQualityReports(url)
        val reader = Reader()
        val socket = open(url, reader)
        waitFor("the events channel to open") { reader.opened.get() }
        socket.send("""{"type":"session.start","sampleRate":16000,"channels":1}""")
        waitFor("session.started") { reader.saw("session.started") }
        socket.send("""{"type":"text.input","text":"hello"}""")
        waitFor("the agent's voice", 15_000) { reader.loudBytes.get() > 24_000 }
        // The first report goes 10 seconds after the channel opened. Asked twice a second, under the relay's rate limit.
        val until = System.currentTimeMillis() + 15_000
        while (androidQualityReports(url) <= before) {
            if (System.currentTimeMillis() > until) throw AssertionError("timed out waiting for a quality report")
            Thread.sleep(500)
        }
        // A report is the relay's business: the session never hears of one.
        assertFalse(reader.saw("error"))
        socket.close(1000, null)
        waitFor("the socket to close") { reader.ended.get() }
    }

    /** The native device's clock is stopped and WebRTC torn down on every close: again and again, nothing is left
     * running and nothing is freed under it. */
    @Test fun sessionsOneAfterAnother() {
        val url = relay("webrtcRelay")
        repeat(5) {
            val reader = Reader()
            val socket = open(url, reader)
            waitFor("the events channel to open") { reader.opened.get() }
            socket.send("""{"type":"session.start","sampleRate":16000,"channels":1}""")
            waitFor("session.started") { reader.saw("session.started") }
            // Closed while the agent is speaking, with the clock inside WebRTC's callbacks.
            socket.send("""{"type":"text.input","text":"hello"}""")
            waitFor("the agent's voice", 15_000) { reader.loudBytes.get() > 0 }
            socket.close(1000, null)
            waitFor("the socket to close") { reader.ended.get() }
            assertEquals(1000, reader.closedCode.get())
        }
    }

    @Test fun aRelayWithoutWebRtcMakesTheSocketUnavailable() {
        val reader = Reader()
        open(relay("websocketOnlyRelay"), reader)
        waitFor("the socket to give up") { reader.ended.get() }
        assertTrue("${reader.failure.get()}", reader.failure.get() is WebRtcUnavailableException)
        // The relay said it has WebRTC off: a session does not ask it again until the next start.
        assertTrue((reader.failure.get() as WebRtcUnavailableException).relayHasItOff)
    }

    @Test fun aRefusedTokenIsAnAnswerNotAFallback() {
        val url = relay("webrtcRelay")
        assumeTrue("Pass -e relayToken to run this", argument("relayToken") != null)
        val reader = Reader()
        open(url, reader, token = "not-the-token")
        waitFor("the refusal") { reader.ended.get() }
        assertFalse(reader.failure.get() is WebRtcUnavailableException)
        assertEquals(401, reader.failureResponse.get()?.code)
    }
}
