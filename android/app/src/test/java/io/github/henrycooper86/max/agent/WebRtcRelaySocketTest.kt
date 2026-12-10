package io.github.henrycooper86.max.agent

import okhttp3.HttpUrl.Companion.toHttpUrl
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** The WebRTC transport's pure parts. The transport itself runs on an emulator: WebRtcRelaySocketDeviceTest. */
class WebRtcRelaySocketTest {
    @Test fun `the offer goes to the WebSocket's address with webrtc after it`() {
        // OkHttp has already turned ws and wss into http and https.
        assertEquals("https://relay.example.com/agent/webrtc", WebRtcRelaySocket.signallingUrl("https://relay.example.com/agent".toHttpUrl()).toString())
        assertEquals("http://127.0.0.1:8787/agent/webrtc", WebRtcRelaySocket.signallingUrl("http://127.0.0.1:8787/agent/?x=1".toHttpUrl()).toString())
        assertEquals("https://relay.example.com/agent/webrtc", WebRtcRelaySocket.signallingUrl("https://relay.example.com".toHttpUrl()).toString())
    }

    @Test fun `the relay's close message gives the code and reason`() {
        assertEquals(4001 to "agent", WebRtcRelaySocket.relayClose("""{"type":"transport.close","code":4001,"reason":"agent"}"""))
        assertEquals(1000 to "", WebRtcRelaySocket.relayClose("""{"type":"transport.close"}"""))
        assertNull(WebRtcRelaySocket.relayClose("""{"type":"transcript","text":"transport.close"}"""))
        assertNull(WebRtcRelaySocket.relayClose("transport.close"))
    }

    @Test fun `silence is no sample louder than the floor`() {
        assertTrue(isSilentPcm(ByteArray(480)))
        assertTrue(isSilentPcm(byteArrayOf(8, 0, -8, -1)))
        assertFalse(isSilentPcm(byteArrayOf(0, 0, 9, 0)))
        assertFalse(isSilentPcm(byteArrayOf(0, 0, -9, -1)))
        assertFalse(isSilentPcm(byteArrayOf(0, 0x40)))
    }

    /** A phone's stats as WebRTC's Android library gives them: counts as Long, Integer or BigInteger, times as Double. */
    private fun stats(vararg inbound: Pair<String, Any?>) = mapOf(
        "IT01A" to mapOf<String, Any?>("type" to "inbound-rtp", "kind" to "audio") + inbound,
        "CP1" to mapOf<String, Any?>("type" to "candidate-pair", "state" to "succeeded", "nominated" to true, "currentRoundTripTime" to 0.04)
    )

    private val first = arrayOf<Pair<String, Any?>>(
        "packetsReceived" to 490L, "packetsLost" to 10, "concealedSamples" to java.math.BigInteger.valueOf(9_600),
        "silentConcealedSamples" to java.math.BigInteger.valueOf(4_800), "totalSamplesReceived" to java.math.BigInteger.valueOf(484_800),
        "jitter" to 0.0123
    )

    @Test fun `a quality report measures what changed since the last one`() {
        val (totals, report) = QualityReport.measure(stats(*first), ReceivedTotals())
        // 4,800 audible samples made up, out of 480,000 that were not silence filled in.
        assertEquals("""{"concealedPercent":1,"jitterMs":12.3,"lossPercent":2}""", sorted(report!!))
        val (_, second) = QualityReport.measure(
            stats(*first, "packetsReceived" to 990L, "totalSamplesReceived" to 964_800L, "jitter" to 0.004),
            totals
        )
        assertEquals("""{"concealedPercent":0,"jitterMs":4,"lossPercent":0}""", sorted(second!!))
    }

    @Test fun `a quality report does not count the silence filled in between replies`() {
        val (totals, _) = QualityReport.measure(stats(*first), ReceivedTotals())
        val (_, quiet) = QualityReport.measure(
            stats(
                *first, "packetsReceived" to 500L, "concealedSamples" to 9_600L + 460_800 + 960,
                "silentConcealedSamples" to 4_800L + 460_800, "totalSamplesReceived" to 484_800L + 480_000
            ),
            totals
        )
        assertEquals(5.0, quiet!!.getDouble("concealedPercent"), 0.0)
    }

    @Test fun `a quality report says nothing while no voice arrives`() {
        val (totals, _) = QualityReport.measure(stats(*first), ReceivedTotals())
        assertNull(QualityReport.measure(stats(*first, "concealedSamples" to 999_999L, "jitter" to 0.5), totals).second)
        assertEquals(0.0, QualityReport.measure(stats(*first, "packetsReceived" to 500L, "packetsLost" to 8), totals).second!!.getDouble("lossPercent"), 0.0)
        assertNull(QualityReport.measure(emptyMap(), ReceivedTotals()).second)
    }

    /** The report with its keys in order, and whole numbers without ".0", to compare as text. */
    private fun sorted(report: org.json.JSONObject): String =
        report.keys().asSequence().sorted().joinToString(",", "{", "}") { key ->
            val value = report.getDouble(key)
            "\"$key\":" + if (value == Math.floor(value)) value.toLong().toString() else value.toString()
        }
}
