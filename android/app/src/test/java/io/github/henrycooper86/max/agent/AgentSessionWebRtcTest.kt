package io.github.henrycooper86.max.agent

import android.Manifest
import android.app.Application
import android.content.Context
import android.os.Looper
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import io.github.henrycooper86.max.AppLanguageReset
import io.github.henrycooper86.max.installAndroidKeyStoreStandIn
import io.github.henrycooper86.max.ui.Str
import io.github.henrycooper86.max.ui.tr
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import okhttp3.Request
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowSystemClock
import java.time.Duration

/** A session that asked for WebRTC and could not have it goes on over the WebSocket at once, without counting it as
 * a dropped connection. */
@RunWith(AndroidJUnit4::class)
@Config(sdk = [35])
class AgentSessionWebRtcTest {
    @get:Rule val language = AppLanguageReset()

    private val app = ApplicationProvider.getApplicationContext<Application>()
    private val relay = MemoryRelay()
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)
    private lateinit var session: AgentSession
    private val looper get() = shadowOf(Looper.getMainLooper())
    private val opened = mutableListOf<Request>()
    private val statusAtOpen = mutableListOf<String>()
    /** For each socket opened, whether the session asked for WebRTC. */
    private val askedWebRtc = mutableListOf<Boolean>()

    @Before fun start() {
        installAndroidKeyStoreStandIn()
        shadowOf(app).grantPermissions(Manifest.permission.RECORD_AUDIO)
        app.getSharedPreferences("max_crash", Context.MODE_PRIVATE).edit().clear().commit()
        session = AgentSession(app, scope, navDispatcher = Dispatchers.Main)
        session.socketFactoryForTest = object : WebSocket.Factory {
            override fun newWebSocket(request: Request, listener: WebSocketListener): WebSocket {
                opened += request
                statusAtOpen += session.state.value.statusText
                askedWebRtc += session.wantsWebRtc()
                return relay.newWebSocket(request, listener)
            }
        }
        session.crashPostForTest = { _, _, _, _ -> }
    }

    private fun waitFor(what: String, check: () -> Boolean) {
        val until = System.nanoTime() + 5_000_000_000L
        while (!check() && System.nanoTime() < until) { looper.idleFor(Duration.ofMillis(50)); Thread.sleep(1) }
        assertTrue("timed out waiting for $what", check())
    }

    /** Opens a session asking for WebRTC, has it found unusable for [reason], and readies it over the WebSocket. */
    private fun readyAfterFallback(reason: String) {
        session.start("ws://relay.test/agent", allowSelfSignedTls = false, preferWebRtc = true)
        waitFor("the first socket") { relay.current != null }
        relay.current!!.webRtcUnavailable(reason)
        waitFor("the session to try again") { opened.size == 2 }
        ready()
    }

    /** Readies the session on the socket open now, once the phone has started it there. */
    private fun ready() {
        waitFor("session.start") {
            relay.receivedOn.any { (socket, text) ->
                socket === relay.current && org.json.JSONObject(text).optString("type") == "session.start"
            }
        }
        relay.current!!.sendText(LoopbackRelay.sessionStarted())
        waitFor("ready") { session.state.value.connection == ConnectionState.READY }
    }

    @Test fun `WebRTC that cannot be used falls back to the WebSocket at once`() {
        session.start("ws://relay.test/agent", allowSelfSignedTls = false, preferWebRtc = true)
        waitFor("the first socket") { relay.current != null }
        relay.current!!.webRtcUnavailable()
        waitFor("the session to try again") { opened.size == 2 }
        assertEquals(opened[0].url, opened[1].url)
        // At once, and not as a reconnect after a lost connection.
        assertEquals(tr(Str.CONN_CONNECTING), statusAtOpen[1])
        waitFor("session.start") { relay.sessionStarts().isNotEmpty() }
        relay.current!!.sendText(LoopbackRelay.sessionStarted())
        waitFor("ready") { session.state.value.connection == ConnectionState.READY }
        assertFalse(session.state.value.overWebRtc)
        assertEquals(listOf(true, false), askedWebRtc)
    }

    @Test fun `a reconnect soon after a fallback stays on the WebSocket, and one a minute later tries WebRTC again`() {
        readyAfterFallback("webrtc connect timeout")
        relay.current!!.drop()
        waitFor("a reconnect") { opened.size == 3 }
        ready()
        assertEquals(listOf(true, false, false), askedWebRtc)

        ShadowSystemClock.advanceBy(Duration.ofMillis(WEBRTC_RETRY_AFTER_MS))
        relay.current!!.drop()
        waitFor("a reconnect") { opened.size == 4 }
        assertEquals(listOf(true, false, false, true), askedWebRtc)
        // Unusable again: straight on to the WebSocket.
        relay.current!!.webRtcUnavailable()
        waitFor("the session to try again") { opened.size == 5 }
        assertEquals(listOf(true, false, false, true, false), askedWebRtc)
    }

    @Test fun `a relay with WebRTC off is not asked again within a session`() {
        readyAfterFallback(WebRtcUnavailableException.OFF_REASON)
        ShadowSystemClock.advanceBy(Duration.ofMinutes(10))
        relay.current!!.drop()
        waitFor("a reconnect") { opened.size == 3 }
        assertEquals(listOf(true, false, false), askedWebRtc)
    }

    @Test fun `tapping again soon after WebRTC timed out goes straight to the WebSocket`() {
        readyAfterFallback("webrtc connect timeout")
        session.stop()
        looper.idle()
        session.start("ws://relay.test/agent", allowSelfSignedTls = false, preferWebRtc = true)
        waitFor("the next start's socket") { opened.size == 3 }
        assertEquals(listOf(true, false, false), askedWebRtc)

        // A minute later, or on another relay, WebRTC is tried again.
        ShadowSystemClock.advanceBy(Duration.ofMillis(WEBRTC_RETRY_AFTER_MS))
        assertTrue(session.wantsWebRtc())
    }

    @Test fun `another relay is asked for WebRTC even after this one had it off`() {
        readyAfterFallback(WebRtcUnavailableException.OFF_REASON)
        session.stop()
        looper.idle()
        session.start("ws://other.test/agent", allowSelfSignedTls = false, preferWebRtc = true)
        assertTrue(session.wantsWebRtc())
    }
}
