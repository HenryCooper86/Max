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
}
