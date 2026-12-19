package io.github.henrycooper86.max.agent

import android.content.Context
import android.os.Looper
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import io.github.henrycooper86.max.AppLanguageReset
import io.github.henrycooper86.max.installAndroidKeyStoreStandIn
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import org.json.JSONObject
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

/** A text chat inside the real session: it writes into the shared transcript, and voice and text never share a socket. */
@RunWith(AndroidJUnit4::class)
@Config(sdk = [35])
class AgentSessionTextChatTest {
    @get:Rule val language = AppLanguageReset()

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    private lateinit var relay: LoopbackRelay
    private lateinit var session: AgentSession

    private class NoCapture : PcmCapture {
        override fun start() = Unit
        override fun stop() = Unit
    }

    @Before
    fun setUp() {
        relay = LoopbackRelay()
        installAndroidKeyStoreStandIn()
        session = AgentSession(ApplicationProvider.getApplicationContext<Context>(), scope, captureFactory = { _, _, _ -> NoCapture() }, crashWithInjectedCapture = true)
    }

    @After
    fun tearDown() {
        session.textChat.stop()
        session.stop()
        shadowOf(Looper.getMainLooper()).idle()
        scope.cancel()
        relay.close()
    }

    private fun await(what: String, timeoutMs: Long = 10_000, condition: () -> Boolean) {
        val deadline = System.nanoTime() + timeoutMs * 1_000_000
        while (!condition() && System.nanoTime() < deadline) { shadowOf(Looper.getMainLooper()).idle(); Thread.sleep(10) }
        shadowOf(Looper.getMainLooper()).idle()
        if (!condition()) throw AssertionError("timed out waiting for $what: ${session.textChat.state.value} types=${relay.eventTypes()}")
    }

    private fun textStarted() = JSONObject().put("type", "session.started").put("provider", "live").put("mode", "live")
        .put("capabilities", JSONObject().put("textInput", true)).put("modality", "text").put("resume", "rsm").toString()

    @Test
    fun `typed turns land in the shared transcript once, and starting hands-free closes the text chat first`() {
        val endpoint = relayEndpoint(relay.agentUrl, "")
        assertTrue(session.textChat.send("hello", endpoint, false))
        await("session.start") { relay.sessionStarts().isNotEmpty() }
        relay.current!!.send(textStarted())
        await("text.input") { relay.events("text.input").isNotEmpty() }
        relay.current!!.send("""{"type":"transcript","turnId":"t1","deliveryId":"d1","speaker":"rider","text":"hello","final":true}""")
        relay.current!!.send("""{"type":"transcript","turnId":"t2","deliveryId":"d2","speaker":"agent","text":"Hi!","final":true,"useBrowserSpeech":true}""")
        await("the log") { session.state.value.transcript.size == 2 }
        assertEquals(listOf("hello", "Hi!"), session.state.value.transcript.map { it.text })
        assertFalse("never handed to the voice, even when asked to", session.speakingMessage.value != null)
        assertFalse("no hands-free state for a text chat", session.state.value.handsFree)
        assertEquals(ConnectionState.OFFLINE, session.state.value.connection)

        // Hands-free starts: the text socket closes, and only the voice session is on the relay.
        session.start(relay.agentUrl, allowSelfSignedTls = false)
        await("the text chat to end") { !session.textChat.connected }
        assertEquals(TextChatSession.Link.IDLE, session.textChat.state.value.link)
        await("the voice session.start") { relay.sessionStarts().size == 2 }
        assertEquals("text", relay.sessionStarts()[0].getString("modality"))
        assertFalse("voice carries no modality", relay.sessionStarts()[1].has("modality"))
        // While hands-free is on, a text chat is refused.
        assertFalse(session.textChat.send("again", endpoint, false))
        assertEquals(2, relay.connectionCount)
    }

    @Test
    fun `a streamed reply is kept whole on the device when the app ends right after it`() {
        val owner = "0f0e0d0c-0b0a-4908-8706-050403020100"
        session.selectTranscriptOwner(owner)
        session.clearTranscript()
        assertTrue(session.textChat.send("weather here?", relayEndpoint(relay.agentUrl, ""), false))
        await("session.start") { relay.sessionStarts().isNotEmpty() }
        relay.current!!.send(textStarted())
        await("text.input") { relay.events("text.input").isNotEmpty() }
        relay.current!!.send("""{"type":"transcript","turnId":"t1","deliveryId":"d1","speaker":"rider","text":"weather here?","final":true}""")
        // The relay leaves `final` out of the partials (docs/protocol.md, Transcripts).
        relay.current!!.send("""{"type":"transcript","turnId":"t2","deliveryId":"d2","speaker":"agent","text":"I"}""")
        relay.current!!.send("""{"type":"transcript","turnId":"t2","deliveryId":"d2","speaker":"agent","text":"I don't have"}""")
        relay.current!!.send("""{"type":"transcript","turnId":"t2","deliveryId":"d2","speaker":"agent","text":"I don't have your location.","final":true}""")
        await("the reply") { session.state.value.transcript.lastOrNull()?.text == "I don't have your location." }

        val reopened = AgentSession(ApplicationProvider.getApplicationContext<Context>(), scope, captureFactory = { _, _, _ -> NoCapture() }, crashWithInjectedCapture = true)
        try {
            reopened.selectTranscriptOwner(owner)
            await("the kept reply") { reopened.state.value.transcript.lastOrNull()?.text == "I don't have your location." }
            assertEquals(listOf("weather here?", "I don't have your location."), reopened.state.value.transcript.map { it.text })
        } finally {
            reopened.stop()
        }
    }

    @Test
    fun `a reply marked partial that the link loses is kept as it was shown, on screen and on the device`() {
        val owner = "1f0e0d0c-0b0a-4908-8706-050403020100"
        session.selectTranscriptOwner(owner)
        session.clearTranscript()
        assertTrue(session.textChat.send("tell me more", relayEndpoint(relay.agentUrl, ""), false))
        await("session.start") { relay.sessionStarts().isNotEmpty() }
        relay.current!!.send(textStarted())
        await("text.input") { relay.events("text.input").isNotEmpty() }
        relay.current!!.send("""{"type":"transcript","turnId":"t1","deliveryId":"d1","speaker":"rider","text":"tell me more","final":true}""")
        relay.current!!.send("""{"type":"transcript","turnId":"t2","deliveryId":"d2","speaker":"agent","text":"Well, the","final":false}""")
        await("the partial") { session.state.value.transcript.lastOrNull()?.text == "Well, the" }
        assertFalse(session.state.value.transcript.last().final)
        relay.current!!.drop()
        await("kept as shown") { session.state.value.transcript.lastOrNull()?.final == true }

        val reopened = AgentSession(ApplicationProvider.getApplicationContext<Context>(), scope, captureFactory = { _, _, _ -> NoCapture() }, crashWithInjectedCapture = true)
        try {
            reopened.selectTranscriptOwner(owner)
            await("the kept reply") { reopened.state.value.transcript.lastOrNull()?.text == "Well, the" }
        } finally {
            reopened.stop()
        }
    }

    @Test
    fun `a hands-free reply marked partial that the link loses is not left partial`() {
        session.start(relay.agentUrl, allowSelfSignedTls = false)
        await("the voice session.start") { relay.sessionStarts().isNotEmpty() }
        relay.current!!.send(LoopbackRelay.sessionStarted(resume = "rsm_v"))
        relay.current!!.send("""{"type":"transcript","turnId":"v2","deliveryId":"dv2","speaker":"agent","text":"Turn left in","final":false,"useBrowserSpeech":false}""")
        await("the partial") { session.state.value.transcript.lastOrNull()?.text == "Turn left in" }
        assertFalse(session.state.value.transcript.last().final)
        relay.current!!.drop()
        await("not partial") { session.state.value.transcript.lastOrNull()?.final == true }
    }
}
