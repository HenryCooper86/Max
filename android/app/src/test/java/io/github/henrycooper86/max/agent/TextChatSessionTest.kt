package io.github.henrycooper86.max.agent

import androidx.test.ext.junit.runners.AndroidJUnit4
import io.github.henrycooper86.max.crash.CrashRoute
import org.json.JSONObject
import io.github.henrycooper86.max.AppLanguageReset
import io.github.henrycooper86.max.ui.Str
import io.github.henrycooper86.max.ui.tr
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.annotation.Config
import java.util.concurrent.CopyOnWriteArrayList

/**
 * The silent text chat against a loopback relay that speaks the protocol: the real OkHttp transport and
 * listener callbacks, a fake host standing in for the transcript and the phone (docs/protocol.md, text chat).
 */
@RunWith(AndroidJUnit4::class)
@Config(sdk = [35])
class TextChatSessionTest {
    @get:Rule val language = AppLanguageReset()

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    private lateinit var relay: LoopbackRelay
    private lateinit var host: FakeHost
    private lateinit var chat: TextChatSession

    private class FakeHost : TextChatSession.Host {
        @Volatile var voice = false
        @Volatile var locked = false
        @Volatile var provider: String? = null
        @Volatile var cached: Pair<Double, Double>? = null
        @Volatile var permitted = true
        val requests = java.util.concurrent.atomic.AtomicInteger()
        val cancelled = java.util.concurrent.atomic.AtomicInteger()
        @Volatile var deliver: ((Pair<Double, Double>?) -> Unit)? = null
        override fun lastFix() = if (permitted) cached else null
        override fun requestFix(onFix: (Pair<Double, Double>?) -> Unit): () -> Unit {
            if (!permitted) { onFix(null); return {} }
            requests.incrementAndGet(); deliver = onFix
            return { cancelled.incrementAndGet(); deliver = null }
        }
        val turns = CopyOnWriteArrayList<Triple<Speaker, String, Boolean>>()
        val finished = CopyOnWriteArrayList<String>()
        val refused = CopyOnWriteArrayList<CrashRoute>()
        override fun pushTranscript(speaker: Speaker, text: String, final: Boolean, turnId: String, deliveryId: String) {
            turns.add(Triple(speaker, text, final))
        }
        override fun finishTurn(turnId: String) { finished.add(turnId) }
        /** Runs once on the next voice check, after the answer is read: hands-free starting in between. */
        @Volatile var onVoiceCheck: (() -> Unit)? = null
        override fun voiceActive(): Boolean {
            val answer = voice
            onVoiceCheck?.let { onVoiceCheck = null; it() }
            return answer
        }
        override fun typingLocked() = locked
        override fun memory() = SessionMemory()
        override fun voiceProvider() = provider
        override fun credentialRefused(route: CrashRoute) { refused.add(route) }
        override fun deviceCommand(event: AgentEvent.DeviceCommand, isCurrent: () -> Boolean, send: (String) -> Boolean) {
            send(textChatUnsupportedCommand(event.commandId))
        }
    }

    @Before
    fun setUp() {
        relay = LoopbackRelay()
        host = FakeHost()
        chat = TextChatSession(scope, host, { TextChatSession.ClientInfo("1.0", "abc", "Test phone") }, graceMs = 300, reconnectDelayMs = 50)
    }

    /** The chat again, with the relay's silence allowed for [silenceMs]. */
    private fun withSilence(silenceMs: Long) {
        chat.stop()
        chat = TextChatSession(scope, host, { TextChatSession.ClientInfo("1.0", "abc", "Test phone") }, graceMs = 300, reconnectDelayMs = 50, silenceMs = silenceMs)
    }

    @After
    fun tearDown() {
        chat.stop()
        scope.cancel()
        relay.close()
    }

    private val endpoint get() = relayEndpoint(relay.agentUrl, "tok")

    private fun await(what: String, timeoutMs: Long = 10_000, condition: () -> Boolean) {
        val deadline = System.nanoTime() + timeoutMs * 1_000_000
        while (!condition() && System.nanoTime() < deadline) Thread.sleep(10)
        if (!condition()) throw AssertionError("timed out waiting for $what: ${chat.state.value} events=${relay.eventTypes()}")
    }

    private fun started(resume: String? = "rsm_1", modality: String? = "text", replyStop: Boolean = false) = JSONObject()
        .put("type", "session.started").put("provider", "live").put("mode", "live")
        .put("capabilities", JSONObject().put("textInput", true).put("synthesizedAudio", false).apply { if (replyStop) put("replyStop", true) }).apply {
            modality?.let { put("modality", it) }; resume?.let { put("resume", it) }
        }.toString()

    private fun transcript(speaker: String, text: String, final: Boolean = true, turn: String = "t1") = JSONObject()
        .put("type", "transcript").put("turnId", turn).put("deliveryId", "d-$turn-$speaker").put("speaker", speaker)
        .put("text", text).put("final", final).put("useBrowserSpeech", false).toString()

    private fun send(text: String) = chat.send(text, endpoint, allowSelfSignedTls = false)

    private fun answerStart(number: Int = 1, event: String = started()) {
        await("session.start #$number") { relay.sessionStarts().size >= number }
        relay.current!!.send(event)
    }

    private fun textInputs() = relay.events("text.input").map { it.getString("text") }

    @Test
    fun `the first send connects, shows the message as sending and sends it once the session has started`() {
        assertEquals("nothing connects before a send", 0, relay.connectionCount)
        assertTrue(send("  hello  "))
        val waiting = chat.state.value.outgoing.single()
        assertEquals("hello", waiting.text)
        assertEquals(TextChatSession.Delivery.SENDING, waiting.delivery)
        // The relay has the session.start but has not answered it: no text yet.
        await("session.start") { relay.sessionStarts().isNotEmpty() }
        assertTrue(textInputs().isEmpty())
        relay.current!!.send(started())
        await("text.input") { textInputs() == listOf("hello") }
        assertEquals(TextChatSession.Delivery.SENT, chat.state.value.outgoing.single().delivery)
        assertEquals(TextChatSession.Link.READY, chat.state.value.link)
        assertEquals("Bearer tok", relay.upgrades.single().authorization)
    }

    @Test
    fun `session start asks for a text chat and starts no audio`() {
        send("hi"); answerStart()
        await("text.input") { textInputs().isNotEmpty() }
        val start = relay.sessionStarts().single()
        assertEquals("text", start.getString("modality"))
        assertEquals("android", start.getString("platform"))
        assertEquals(16000, start.getInt("sampleRate"))
        assertEquals(1, start.getInt("channels"))
        assertFalse("a text chat sends no audio.start", relay.eventTypes().any { it.startsWith("audio.") })
        // Even if audio comes back, nothing plays or is stored: it is ignored.
        relay.current!!.sendBinary(ByteArray(640))
        Thread.sleep(100)
        assertTrue(relay.eventTypes().none { it.startsWith("audio.") })
    }

    @Test
    fun `the rider echo is the one shown, and the answer streams into the log`() {
        send("hello"); answerStart()
        await("text.input") { textInputs().isNotEmpty() }
        val connection = relay.current!!
        connection.send("""{"type":"status","state":"thinking","detail":""}""")
        await("typing indicator") { chat.state.value.waiting }
        connection.send(transcript("rider", "hello"))
        await("echo") { chat.state.value.outgoing.isEmpty() }
        connection.send(transcript("agent", "Hi", final = false, turn = "t2"))
        await("answer begins") { !chat.state.value.waiting }
        connection.send(transcript("agent", "Hi there", turn = "t2"))
        await("answer") { host.turns.size == 3 }
        assertEquals(
            listOf(Triple(Speaker.RIDER, "hello", true), Triple(Speaker.AGENT, "Hi", false), Triple(Speaker.AGENT, "Hi there", true)),
            host.turns.toList()
        )
    }

    @Test
    fun `a relay that did not honor the text modality is closed and the chat says it is not available`() {
        send("hi")
        answerStart(event = started(modality = null))
        await("failure") { chat.state.value.outgoing.single().delivery == TextChatSession.Delivery.FAILED }
        assertEquals(tr(Str.TEXT_CHAT_UNAVAILABLE), chat.state.value.notice)
        assertEquals(TextChatSession.FailureReason.UNAVAILABLE, chat.state.value.outgoing.single().reason)
        await("socket closed") { chat.state.value.link == TextChatSession.Link.IDLE && !chat.connected }
        assertTrue("nothing was sent into the voice session", textInputs().isEmpty())
        assertTrue(relay.eventTypes().none { it.startsWith("audio.") })
    }

    @Test
    fun `an idle close is silent and the next send resumes the conversation`() {
        send("one"); answerStart(1, started(resume = "rsm_a"))
        await("one sent") { textInputs() == listOf("one") }
        relay.current!!.send(transcript("rider", "one")); relay.current!!.send(transcript("agent", "ok", turn = "t2"))
        await("answered") { host.turns.size == 2 }
        relay.current!!.close(4001, "idle")
        await("not connected") { chat.state.value.link == TextChatSession.Link.IDLE && !chat.connected }
        val state = chat.state.value
        assertNull("no error for a normal idle close", state.notice)
        assertNull(state.unanswered)
        assertTrue(state.outgoing.isEmpty())
        assertEquals("no reconnect on its own", 1, relay.connectionCount)

        send("two"); answerStart(2, started(resume = "rsm_b"))
        await("two sent") { textInputs() == listOf("one", "two") }
        assertEquals("rsm_a", relay.sessionStarts()[1].getString("resume"))
        assertFalse(relay.sessionStarts()[0].has("resume"))
    }

    @Test
    fun `a drop before the echo sends the message again once, and a second drop gives up on it`() {
        send("lost"); answerStart(1)
        await("sent") { textInputs() == listOf("lost") }
        relay.current!!.drop()
        answerStart(2)
        await("sent again") { textInputs() == listOf("lost", "lost") }
        relay.current!!.drop()
        await("given up") { chat.state.value.outgoing.single().delivery == TextChatSession.Delivery.FAILED }
        Thread.sleep(300)
        assertEquals("two connections and no third", 2, relay.connectionCount)
        assertEquals(2, textInputs().size)
        // Tapping retry is the rider's own act.
        chat.retry(chat.state.value.outgoing.single().id, endpoint, false)
        answerStart(3)
        await("sent on request") { textInputs().size == 3 }
    }

    @Test
    fun `a drop after the echo is never resent, it is offered as a tap to ask again`() {
        send("question"); answerStart()
        await("sent") { textInputs() == listOf("question") }
        relay.current!!.send(transcript("rider", "question"))
        await("echo") { chat.state.value.outgoing.isEmpty() }
        relay.current!!.drop()
        await("unanswered") { chat.state.value.unanswered == "question" }
        Thread.sleep(300)
        assertEquals("no silent reconnect", 1, relay.connectionCount)
        assertEquals(listOf("question"), textInputs())
        assertTrue(chat.retryUnanswered(endpoint, false))
        answerStart(2)
        await("asked again on request") { textInputs() == listOf("question", "question") }
        assertNull(chat.state.value.unanswered)
    }

    @Test
    fun `typing locks and a voice session stop a send`() {
        host.locked = true
        assertFalse(send("moving"))
        host.locked = false
        host.voice = true
        assertFalse(send("voice is on"))
        assertTrue(chat.state.value.outgoing.isEmpty())
        assertEquals(0, relay.connectionCount)
        host.voice = false
        assertFalse("nothing to send", send("   "))
        assertTrue(send("ok"))
    }

    @Test
    fun `a refused credential asks for a sign-in and keeps the text`() {
        relay.refuseUpgradeWith = 401
        send("keep me")
        await("failed") { chat.state.value.outgoing.singleOrNull()?.delivery == TextChatSession.Delivery.FAILED }
        assertEquals("keep me", chat.state.value.outgoing.single().text)
        assertEquals(TextChatSession.FailureReason.SIGN_IN, chat.state.value.outgoing.single().reason)
        assertEquals(1, host.refused.size)
        assertEquals(CrashRoute(relay.agentUrl, "tok"), host.refused.single())
        assertEquals("a refusal is not retried", 1, relay.connectionCount)
    }

    @Test
    fun `an error event is shown in the chat and the session goes on`() {
        send("hi"); answerStart()
        await("sent") { textInputs().isNotEmpty() }
        relay.current!!.send("""{"type":"error","message":"slow down"}""")
        await("notice") { chat.state.value.notice == "slow down" }
        assertEquals(TextChatSession.Link.READY, chat.state.value.link)
    }

    @Test
    fun `leaving the chat closes the socket after the grace, and coming back keeps it`() {
        send("hi"); answerStart()
        await("ready") { chat.state.value.link == TextChatSession.Link.READY }
        chat.setPresent(true)
        chat.setPresent(false)
        Thread.sleep(100)
        chat.setPresent(true)
        Thread.sleep(500)
        assertTrue("back in time: still connected", chat.connected)
        chat.setPresent(false)
        await("closed after the grace") { !chat.connected }
        assertEquals(TextChatSession.Link.IDLE, chat.state.value.link)
    }

    @Test
    fun `device commands are answered, never ignored`() {
        send("hi"); answerStart()
        await("ready") { chat.state.value.link == TextChatSession.Link.READY }
        relay.current!!.send("""{"type":"device.command","commandId":"c1","action":"navigation.start","query":"home"}""")
        await("answer") { relay.deviceResults().isNotEmpty() }
        assertEquals("c1", relay.deviceResults().single().getString("commandId"))
    }

    @Test
    fun `an error after the echo is offered to ask again, and then a 4001 is still silent`() {
        send("question"); answerStart()
        await("sent") { textInputs() == listOf("question") }
        relay.current!!.send(transcript("rider", "question"))
        await("echo") { chat.state.value.outgoing.isEmpty() }
        relay.current!!.send("""{"type":"error","message":"model busy"}""")
        await("unanswered") { chat.state.value.unanswered == "question" }
        relay.current!!.close(4001, "idle")
        await("not connected") { !chat.connected }
        Thread.sleep(300)
        assertEquals("a 4001 after the error is not a drop", 1, relay.connectionCount)
        assertEquals("question", chat.state.value.unanswered)
        // An answer that comes later (after asking again) clears it.
        assertTrue(chat.retryUnanswered(endpoint, false))
        answerStart(2)
        await("asked again") { textInputs() == listOf("question", "question") }
        assertNull(chat.state.value.unanswered)
    }

    @Test
    fun `a late agent answer clears the ask again offer`() {
        send("q"); answerStart()
        await("sent") { textInputs().isNotEmpty() }
        relay.current!!.send(transcript("rider", "q"))
        relay.current!!.send("""{"type":"error","message":"slow"}""")
        await("unanswered") { chat.state.value.unanswered == "q" }
        relay.current!!.send(transcript("agent", "here", turn = "t9"))
        await("cleared") { chat.state.value.unanswered == null }
    }

    @Test
    fun `session ended forgets the resume id, a bare 4001 keeps it`() {
        send("one"); answerStart(1, started(resume = "rsm_a"))
        await("sent") { textInputs() == listOf("one") }
        relay.current!!.send(transcript("rider", "one")); relay.current!!.send(transcript("agent", "bye", turn = "t2"))
        await("answered") { host.turns.size == 2 }
        relay.current!!.send("""{"type":"session.ended","reason":"agent"}""")
        await("closed") { !chat.connected }
        send("two"); answerStart(2, started(resume = "rsm_b"))
        await("two sent") { textInputs() == listOf("one", "two") }
        assertFalse("the relay ended that conversation", relay.sessionStarts()[1].has("resume"))
        relay.current!!.send(transcript("rider", "two", turn = "t3")); relay.current!!.send(transcript("agent", "ok", turn = "t4"))
        await("answered two") { host.turns.size == 4 }
        relay.current!!.close(4001, "idle")
        await("closed again") { !chat.connected }
        send("three"); answerStart(3)
        await("three sent") { textInputs().size == 3 }
        assertEquals("rsm_b", relay.sessionStarts()[2].getString("resume"))
    }

    @Test
    fun `a failed message is never sent twice when the same words are sent again`() {
        send("again"); answerStart()
        await("sent") { textInputs() == listOf("again") }
        relay.current!!.send("""{"type":"error","message":"refused"}""")
        await("failed") { chat.state.value.outgoing.single().delivery == TextChatSession.Delivery.FAILED }
        send("again")
        assertEquals("the failed copy was replaced", 1, chat.state.value.outgoing.size)
        await("sent once more") { textInputs() == listOf("again", "again") }
        Thread.sleep(200)
        assertEquals(2, textInputs().size)
        assertEquals(TextChatSession.Delivery.SENT, chat.state.value.outgoing.single().delivery)
    }

    private fun unsentAfter(vararg owners: String?): List<String> {
        send("secret"); await("session.start") { relay.sessionStarts().isNotEmpty() }
        owners.forEach { chat.ownerChanged(it) }
        return chat.state.value.outgoing.map { it.text }
    }

    @Test
    fun `unsent words survive the same account signing back in, and a first sign in`() {
        assertEquals(listOf("secret"), unsentAfter("a", null, "a"))
    }

    @Test
    fun `unsent words typed signed out survive the first sign in`() {
        assertEquals(listOf("secret"), unsentAfter(null, "a"))
    }

    @Test
    fun `unsent words never move from one account to another`() {
        assertEquals(emptyList<String>(), unsentAfter("a", "b"))
        assertNull(chat.state.value.notice); assertNull(chat.state.value.unanswered)
    }

    @Test
    fun `unsent words never move from one account through signed out to another`() {
        assertEquals(emptyList<String>(), unsentAfter("a", null, "b"))
    }

    @Test
    fun `another account starts a new conversation without the old resume id`() {
        chat.ownerChanged("a")
        send("one"); answerStart(1, started(resume = "rsm_a"))
        await("sent") { textInputs() == listOf("one") }
        relay.current!!.send(transcript("rider", "one")); relay.current!!.send(transcript("agent", "ok", turn = "t2"))
        await("answered") { host.turns.size == 2 }
        chat.ownerChanged("b")
        send("two"); answerStart(2)
        await("sent two") { textInputs() == listOf("one", "two") }
        assertFalse(relay.sessionStarts()[1].has("resume"))
    }

    @Test
    fun `the chosen voice backend goes in session start, and is left out when none was chosen`() {
        send("a"); answerStart(1)
        await("sent") { textInputs().isNotEmpty() }
        assertFalse(relay.sessionStarts()[0].has("voiceProvider"))
        chat.stop()
        host.provider = "local"
        send("b"); answerStart(2)
        await("sent b") { textInputs().size == 2 }
        assertEquals("local", relay.sessionStarts()[1].getString("voiceProvider"))
    }

    @Test
    fun `a changed voice backend closes the open chat and the next message starts a new conversation`() {
        host.provider = "local"
        send("one"); answerStart(1, started(resume = "rsm_a"))
        await("sent") { textInputs() == listOf("one") }
        relay.current!!.send(transcript("rider", "one")); relay.current!!.send(transcript("agent", "ok", turn = "t2"))
        await("answered") { host.turns.size == 2 }
        host.provider = "cloud"
        chat.voiceProviderChanged()
        await("closed") { !chat.connected }
        send("two"); answerStart(2)
        await("sent two") { textInputs() == listOf("one", "two") }
        assertEquals("cloud", relay.sessionStarts()[1].getString("voiceProvider"))
        assertFalse(relay.sessionStarts()[1].has("resume"))
    }

    @Test
    fun `ready at the start of a session or before the echo keeps the dots, and nothing fails`() {
        send("hello"); answerStart(1)
        await("sent") { textInputs().isNotEmpty() }
        relay.current!!.send("""{"type":"status","state":"thinking","detail":""}""")
        await("dots") { chat.state.value.waiting }
        relay.current!!.send("""{"type":"status","state":"ready","detail":""}""")
        Thread.sleep(150)
        assertTrue("ready before the echo keeps the dots", chat.state.value.waiting)
        assertEquals(TextChatSession.Delivery.SENT, chat.state.value.outgoing.single().delivery)
    }

    @Test
    fun `ready after the echo with no reply clears the dots without failing anything`() {
        send("hello"); answerStart(1)
        await("sent") { textInputs().isNotEmpty() }
        val c = relay.current!!
        c.send("""{"type":"status","state":"thinking","detail":""}""")
        await("dots") { chat.state.value.waiting }
        c.send(transcript("rider", "hello"))
        await("echo") { chat.state.value.outgoing.isEmpty() }
        c.send("""{"type":"status","state":"ready","detail":""}""")
        await("dots gone") { !chat.state.value.waiting }
        assertNull(chat.state.value.notice)
        // A late error still offers ask-again.
        c.send("""{"type":"error","message":"No answer"}""")
        await("unanswered") { chat.state.value.unanswered != null }
    }

    @Test
    fun `without location permission no position is asked for or sent`() {
        host.permitted = false; host.cached = 1.0 to 2.0
        send("weather?"); answerStart(1)
        await("sent") { textInputs().isNotEmpty() }
        host.deliver?.invoke(3.0 to 4.0)
        Thread.sleep(100)
        assertFalse(relay.sessionStarts()[0].has("lat"))
        assertEquals(0, host.requests.get())
        assertTrue(relay.events("location.update").isEmpty())
    }

    @Test
    fun `a fresh last known position goes in session start and no request is made`() {
        host.cached = 31.5 to 121.25
        send("weather?"); answerStart(1)
        await("sent") { textInputs().isNotEmpty() }
        val start = relay.sessionStarts()[0]
        assertEquals(31.5, start.getDouble("lat"), 0.0); assertEquals(121.25, start.getDouble("lon"), 0.0)
        assertEquals(0, host.requests.get())
        assertTrue(relay.events("location.update").isEmpty())
    }

    @Test
    fun `a position that comes late is sent once as a location update after the session started`() {
        send("weather?")
        await("session.start") { relay.sessionStarts().isNotEmpty() }
        assertFalse(relay.sessionStarts()[0].has("lat"))
        assertEquals(1, host.requests.get())
        // Before session.started: held, not sent.
        host.deliver!!.invoke(10.5 to 20.5)
        Thread.sleep(100)
        assertTrue(relay.events("location.update").isEmpty())
        relay.current!!.send(started())
        await("update") { relay.events("location.update").size == 1 }
        val update = relay.events("location.update")[0]
        assertEquals(10.5, update.getDouble("lat"), 0.0); assertEquals(20.5, update.getDouble("lon"), 0.0)
        assertFalse(update.has("speedKmh"))
        await("text sent") { textInputs().isNotEmpty() }
        Thread.sleep(100)
        assertEquals(1, relay.events("location.update").size)
    }

    @Test
    fun `a position after the session started is sent at once`() {
        send("weather?"); answerStart(1)
        await("sent") { textInputs().isNotEmpty() }
        host.deliver!!.invoke(1.5 to 2.5)
        await("update") { relay.events("location.update").size == 1 }
    }

    @Test
    fun `location turned on during a chat is found with the next message, and not looked for again`() {
        host.permitted = false
        send("weather?"); answerStart(1)
        await("first") { textInputs().size == 1 }
        host.permitted = true
        send("and now?")
        await("second") { textInputs().size == 2 }
        assertEquals("one connection throughout", 1, relay.sessionStarts().size)
        assertEquals(1, host.requests.get())
        host.deliver!!.invoke(1.5 to 2.5)
        await("update") { relay.events("location.update").size == 1 }
        send("thanks")
        await("third") { textInputs().size == 3 }
        assertEquals(1, host.requests.get())
        assertEquals(1, relay.events("location.update").size)
    }

    @Test
    fun `a message does not start a second lookup over one under way, and does after one that found nothing`() {
        send("weather?"); answerStart(1)
        await("first") { textInputs().size == 1 }
        send("hello?")
        await("second") { textInputs().size == 2 }
        assertEquals(1, host.requests.get()); assertEquals(0, host.cancelled.get())
        host.deliver!!.invoke(null)
        send("weather now?")
        await("third") { textInputs().size == 3 }
        assertEquals(2, host.requests.get())
        assertTrue(relay.events("location.update").isEmpty())
    }

    @Test
    fun `a recent position that appears during a chat goes out before the next message`() {
        host.permitted = false
        send("weather?"); answerStart(1)
        await("first") { textInputs().size == 1 }
        host.permitted = true; host.cached = 31.5 to 121.25
        send("and now?")
        await("second") { textInputs().size == 2 }
        assertEquals(31.5, relay.events("location.update").single().getDouble("lat"), 0.0)
        assertEquals(0, host.requests.get())
    }

    @Test
    fun `a chat closed before the fix sends nothing and cancels the request`() {
        send("weather?")
        await("session.start") { relay.sessionStarts().isNotEmpty() }
        val late = host.deliver!!
        chat.stop()
        assertEquals(1, host.cancelled.get())
        late.invoke(1.0 to 2.0)
        Thread.sleep(100)
        assertTrue(relay.events("location.update").isEmpty())
    }

    @Test
    fun `the session start language follows the resolved app language`() {
        val cases = listOf(
            Triple(io.github.henrycooper86.max.ui.LanguagePreference.SYSTEM, java.util.Locale.CHINA, "zh"),
            Triple(io.github.henrycooper86.max.ui.LanguagePreference.SYSTEM, java.util.Locale.US, "en"),
            Triple(io.github.henrycooper86.max.ui.LanguagePreference.ZH, java.util.Locale.US, "zh"),
            Triple(io.github.henrycooper86.max.ui.LanguagePreference.EN, java.util.Locale.CHINA, "en"),
        )
        cases.forEachIndexed { i, (preference, system, wire) ->
            io.github.henrycooper86.max.ui.Localization.apply(preference, system)
            chat.stop()
            send("hi $i"); answerStart(i + 1)
            await("sent $i") { textInputs().size == i + 1 }
            assertEquals("$preference/$system", wire, relay.sessionStarts()[i].getString("language"))
        }
    }

    @Test
    fun `a language change closes the open chat, keeps what is unsent and starts a new conversation`() {
        send("one"); answerStart(1, started(resume = "rsm_a"))
        await("sent") { textInputs() == listOf("one") }
        relay.current!!.send(transcript("rider", "one")); relay.current!!.send(transcript("agent", "ok", turn = "t2"))
        await("answered") { host.turns.size == 2 }
        chat.languageChanged()
        await("closed") { !chat.connected }
        send("two"); answerStart(2)
        await("sent two") { textInputs() == listOf("one", "two") }
        assertFalse(relay.sessionStarts()[1].has("resume"))
    }

    @Test
    fun `a language change keeps a message that was not sent yet`() {
        send("pending"); await("session.start") { relay.sessionStarts().isNotEmpty() }
        chat.languageChanged()
        assertEquals(listOf("pending"), chat.state.value.outgoing.map { it.text })
    }

    // ---- partial replies ---------------------------------------------------------------------------

    private fun ready() = """{"type":"status","state":"ready","detail":""}"""

    @Test
    fun `a reply marked partial hides the dots and keeps the chat answering until its final`() {
        send("hello"); answerStart()
        await("sent") { textInputs().isNotEmpty() }
        val c = relay.current!!
        c.send(transcript("rider", "hello"))
        await("echo") { chat.state.value.outgoing.isEmpty() && chat.state.value.waiting }
        c.send(transcript("agent", "Hi", final = false, turn = "t2"))
        await("reply text shows") { !chat.state.value.waiting }
        assertTrue("still answering until the final", chat.state.value.answering)
        c.send(transcript("agent", "Hi there", turn = "t2"))
        await("answered") { !chat.state.value.answering }
        assertTrue("a final reply needs no finishing", host.finished.isEmpty())
    }

    @Test
    fun `an older relay's unmarked parts read as final, and the chat is not left answering`() {
        send("hello"); answerStart()
        await("sent") { textInputs().isNotEmpty() }
        val c = relay.current!!
        c.send(transcript("rider", "hello"))
        c.send("""{"type":"transcript","turnId":"t2","deliveryId":"d2","speaker":"agent","text":"Hi"}""")
        await("reply") { host.turns.size == 2 }
        assertEquals(Triple(Speaker.AGENT, "Hi", true), host.turns[1])
        assertFalse(chat.state.value.waiting)
        assertFalse(chat.state.value.answering)
        c.send(ready())
        Thread.sleep(100)
        assertTrue(host.finished.isEmpty())
    }

    @Test
    fun `a partial reply left by a drop is ended as it was shown`() {
        send("hello"); answerStart()
        await("sent") { textInputs().isNotEmpty() }
        relay.current!!.send(transcript("rider", "hello"))
        relay.current!!.send(transcript("agent", "Half a", final = false, turn = "t2"))
        await("partial") { host.turns.size == 2 }
        relay.current!!.drop()
        await("ended in the log") { host.finished.toList() == listOf("t2") }
        assertFalse(chat.state.value.answering)
    }

    @Test
    fun `a partial reply that the relay ends with ready and no final is ended as it was shown`() {
        send("hello"); answerStart()
        await("sent") { textInputs().isNotEmpty() }
        relay.current!!.send(transcript("rider", "hello"))
        relay.current!!.send(transcript("agent", "Half a", final = false, turn = "t2"))
        relay.current!!.send(ready())
        await("ended in the log") { host.finished.toList() == listOf("t2") }
        assertFalse(chat.state.value.answering)
        assertTrue(chat.connected)
    }

    // ---- stopping a reply --------------------------------------------------------------------------

    @Test
    fun `stop sends reply stop once, quiets the chat at once, and its final and ready leave nothing to ask again`() {
        send("tell me a story"); answerStart(event = started(replyStop = true))
        await("sent") { textInputs().isNotEmpty() }
        val c = relay.current!!
        c.send(transcript("rider", "tell me a story"))
        await("can stop") { chat.state.value.canStop }
        c.send(transcript("agent", "Once upon", final = false, turn = "t2"))
        await("partial") { host.turns.size == 2 }
        assertTrue(chat.state.value.canStop)
        assertTrue(chat.stopReply())
        assertFalse("the dots go at once", chat.state.value.waiting)
        assertFalse(chat.state.value.canStop)
        assertFalse("once is enough", chat.stopReply())
        await("reply.stop") { relay.events("reply.stop").size == 1 }
        // The relay sends what was shown as the final, then ready.
        c.send(transcript("agent", "Once upon", turn = "t2"))
        c.send(ready())
        await("final") { host.turns.size == 3 }
        Thread.sleep(150)
        val state = chat.state.value
        assertNull(state.unanswered); assertNull(state.notice)
        assertTrue(state.outgoing.isEmpty())
        assertFalse(state.waiting); assertFalse(state.canStop)
        assertEquals(1, relay.events("reply.stop").size)
        // A drop afterwards does not offer the stopped turn again.
        c.drop()
        await("closed") { !chat.connected }
        Thread.sleep(150)
        assertNull(chat.state.value.unanswered)
        // The next message can be stopped again.
        send("another"); answerStart(2, started(replyStop = true))
        await("another sent") { textInputs().size == 2 }
        relay.current!!.send(transcript("rider", "another", turn = "t3"))
        await("can stop again") { chat.state.value.canStop }
    }

    @Test
    fun `stopping while thinking ends in ready without an answer, and nothing is unanswered or failed`() {
        send("q"); answerStart(event = started(replyStop = true))
        await("sent") { textInputs().isNotEmpty() }
        val c = relay.current!!
        c.send(transcript("rider", "q"))
        c.send("""{"type":"status","state":"thinking","detail":""}""")
        await("can stop") { chat.state.value.canStop }
        assertTrue(chat.stopReply())
        c.send(ready())
        Thread.sleep(150)
        assertNull(chat.state.value.unanswered)
        assertTrue(chat.state.value.outgoing.isEmpty())
        assertFalse(chat.state.value.waiting)
        assertTrue(chat.connected)
    }

    @Test
    fun `a message on the wire when stopped is echoed without bringing the dots back`() {
        send("q"); answerStart(event = started(replyStop = true))
        await("sent") { textInputs().isNotEmpty() }
        await("can stop") { chat.state.value.canStop }
        assertTrue(chat.stopReply())
        val c = relay.current!!
        c.send(transcript("rider", "q"))
        c.send(ready())
        await("echoed") { chat.state.value.outgoing.isEmpty() }
        Thread.sleep(150)
        assertFalse(chat.state.value.waiting)
        assertFalse(chat.state.value.answering)
        assertNull(chat.state.value.unanswered)
    }

    @Test
    fun `no stop is offered or sent to a relay without the capability`() {
        send("q"); answerStart()
        await("sent") { textInputs().isNotEmpty() }
        relay.current!!.send(transcript("rider", "q"))
        await("answering") { chat.state.value.answering }
        assertFalse(chat.state.value.canStop)
        assertFalse(chat.stopReply())
        Thread.sleep(100)
        assertTrue(relay.events("reply.stop").isEmpty())
        assertTrue(chat.state.value.waiting)
    }

    @Test
    fun `nothing is stopped when no answer is awaited, nor a message not yet on the wire`() {
        send("q")
        await("session.start") { relay.sessionStarts().isNotEmpty() }
        assertFalse("still sending", chat.state.value.canStop)
        assertFalse(chat.stopReply())
        relay.current!!.send(started(replyStop = true))
        await("sent") { textInputs().isNotEmpty() }
        val c = relay.current!!
        c.send(transcript("rider", "q")); c.send(transcript("agent", "a", turn = "t2")); c.send(ready())
        await("answered") { !chat.state.value.answering }
        assertFalse(chat.state.value.canStop)
        assertFalse(chat.stopReply())
        Thread.sleep(100)
        assertTrue(relay.events("reply.stop").isEmpty())
    }

    // ---- nothing left waiting on a socket that is gone ------------------------------------------------

    @Test
    fun `a new credential while a message is on the wire gives it back to retry, and what is unsent goes on the new socket`() {
        send("one"); answerStart(1)
        await("sent") { textInputs() == listOf("one") }
        assertTrue(chat.send("two", relayEndpoint(relay.agentUrl, "tok2"), allowSelfSignedTls = false))
        answerStart(2)
        await("two sent") { textInputs() == listOf("one", "two") }
        val one = chat.state.value.outgoing.first { it.text == "one" }
        assertEquals("never left sending with no socket", TextChatSession.Delivery.FAILED, one.delivery)
        assertEquals(TextChatSession.FailureReason.NETWORK, one.reason)
        Thread.sleep(150)
        assertEquals("not sent again on its own", listOf("one", "two"), textInputs())
    }

    @Test
    fun `the grace close gives back what was never echoed`() {
        send("lost"); answerStart()
        await("sent") { textInputs().isNotEmpty() }
        chat.setPresent(true); chat.setPresent(false)
        await("closed after the grace") { !chat.connected }
        assertEquals(TextChatSession.Delivery.FAILED, chat.state.value.outgoing.single().delivery)
        assertFalse(chat.state.value.waiting)
        Thread.sleep(150)
        assertEquals(1, relay.connectionCount)
    }

    @Test
    fun `the grace close offers an echoed turn still awaiting its answer to ask again`() {
        send("q"); answerStart()
        await("sent") { textInputs().isNotEmpty() }
        relay.current!!.send(transcript("rider", "q"))
        await("echo") { chat.state.value.outgoing.isEmpty() }
        chat.setPresent(true); chat.setPresent(false)
        await("closed after the grace") { !chat.connected }
        assertEquals("q", chat.state.value.unanswered)
    }

    @Test
    fun `an error fails only the oldest message on the wire`() {
        send("a"); answerStart()
        await("a sent") { textInputs() == listOf("a") }
        send("b")
        await("b sent") { textInputs() == listOf("a", "b") }
        relay.current!!.send("""{"type":"error","message":"refused"}""")
        await("notice") { chat.state.value.notice == "refused" }
        assertEquals(
            listOf("a" to TextChatSession.Delivery.FAILED, "b" to TextChatSession.Delivery.SENT),
            chat.state.value.outgoing.map { it.text to it.delivery }
        )
        relay.current!!.send(transcript("rider", "b"))
        await("b echoed") { chat.state.value.outgoing.map { it.text } == listOf("a") }
    }

    @Test
    fun `an echo of a message an error failed takes it out, so a retry cannot send it twice`() {
        send("x"); answerStart()
        await("sent") { textInputs() == listOf("x") }
        relay.current!!.send("""{"type":"error","message":"busy"}""")
        await("failed") { chat.state.value.outgoing.singleOrNull()?.delivery == TextChatSession.Delivery.FAILED }
        relay.current!!.send(transcript("rider", "x"))
        await("taken after all") { chat.state.value.outgoing.isEmpty() }
        assertTrue(chat.state.value.waiting)
    }

    @Test
    fun `session ended with a message not yet echoed closes at once and gives it back to retry`() {
        send("one"); answerStart()
        await("sent") { textInputs() == listOf("one") }
        relay.current!!.send("""{"type":"session.ended","reason":"max_duration"}""")
        await("closed") { !chat.connected }
        assertEquals(TextChatSession.Delivery.FAILED, chat.state.value.outgoing.single().delivery)
        // The relay's own close comes next. The app has let go already, so it may find nobody to say it to.
        runCatching { relay.current!!.close(4001, "max_duration") }
        Thread.sleep(300)
        assertEquals("nothing reconnects after session.ended", 1, relay.connectionCount)
        // Retrying is the rider's own act, and starts a new conversation.
        chat.retry(chat.state.value.outgoing.single().id, endpoint, false)
        answerStart(2)
        await("sent again") { textInputs() == listOf("one", "one") }
        assertFalse(relay.sessionStarts()[1].has("resume"))
    }

    // ---- a relay that stays connected and says nothing ----------------------------------------------

    @Test
    fun `a relay silent while an echoed turn awaits its answer counts as a drop`() {
        withSilence(400)
        send("q"); answerStart()
        await("sent") { textInputs().isNotEmpty() }
        relay.current!!.send(transcript("rider", "q"))
        await("dots") { chat.state.value.waiting }
        await("given up on", 5_000) { chat.state.value.unanswered == "q" && !chat.connected }
        assertFalse(chat.state.value.waiting)
        Thread.sleep(200)
        assertEquals("an echoed turn is never resent on its own", 1, relay.connectionCount)
    }

    @Test
    fun `a relay silent before the echo gets one reconnect, then the message fails`() {
        withSilence(400)
        send("x"); answerStart(1)
        await("sent") { textInputs() == listOf("x") }
        answerStart(2)
        await("sent again") { textInputs() == listOf("x", "x") }
        await("failed", 5_000) { chat.state.value.outgoing.single().delivery == TextChatSession.Delivery.FAILED }
        Thread.sleep(200)
        assertEquals(2, relay.connectionCount)
    }

    @Test
    fun `a quiet relay with nothing awaited is left alone`() {
        withSilence(300)
        send("q"); answerStart()
        await("sent") { textInputs().isNotEmpty() }
        val c = relay.current!!
        c.send(transcript("rider", "q")); c.send(transcript("agent", "a", turn = "t2")); c.send(ready())
        await("answered") { !chat.state.value.answering }
        Thread.sleep(700)
        assertTrue(chat.connected)
        assertNull(chat.state.value.unanswered)
    }

    // ---- hands-free starting during a send -----------------------------------------------------------

    @Test
    fun `hands-free starting between the voice check and the send opens no text socket`() {
        // Hands-free starts right after the first check: it is on, and its stop() of the chat has run, with nothing to close.
        host.onVoiceCheck = { host.voice = true; chat.stop() }
        assertFalse(send("hello"))
        Thread.sleep(200)
        assertFalse(chat.connected)
        assertEquals(0, relay.connectionCount)
        assertTrue(chat.state.value.outgoing.isEmpty())
    }
}
