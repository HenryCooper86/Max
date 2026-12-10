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

    @Before fun start() {
        installAndroidKeyStoreStandIn()
        shadowOf(app).grantPermissions(Manifest.permission.RECORD_AUDIO)
        app.getSharedPreferences("max_crash", Context.MODE_PRIVATE).edit().clear().commit()
        session = AgentSession(app, scope, navDispatcher = Dispatchers.Main)
        session.socketFactoryForTest = object : WebSocket.Factory {
            override fun newWebSocket(request: Request, listener: WebSocketListener): WebSocket {
                opened += request
                statusAtOpen += session.state.value.statusText
                return relay.newWebSocket(request, listener)
            }
        }
        session.crashPostForTest = { _, _, _, _ -> }
    }

    private fun waitFor(what: String, check: () -> Boolean) {
        val until = System.nanoTime() + 5_000_000_000L
        while (!check() && System.nanoTime() < until) { looper.idle(); Thread.sleep(1) }
        assertTrue("timed out waiting for $what", check())
    }

    @After fun end() {
        session.shutDownForTest(); looper.idle(); scope.cancel(); looper.idle()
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
    }
}
