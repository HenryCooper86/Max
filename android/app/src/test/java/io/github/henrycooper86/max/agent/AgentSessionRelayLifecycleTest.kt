package io.github.henrycooper86.max.agent

import io.github.henrycooper86.max.AppLanguageReset
import org.junit.Rule
import android.content.Context
import android.os.Looper
import android.os.SystemClock
import io.github.henrycooper86.max.crash.CrashSample
import org.json.JSONObject
import java.time.Duration
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import io.github.henrycooper86.max.installAndroidKeyStoreStandIn
import io.github.henrycooper86.max.ui.AppLanguage
import io.github.henrycooper86.max.ui.Localization
import io.github.henrycooper86.max.ui.Str
import io.github.henrycooper86.max.ui.tr
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import java.util.concurrent.CopyOnWriteArrayList

/**
 * The conversation lifecycle as a real [AgentSession] sees it through its own OkHttp transport
 * (docs/protocol.md, Resuming, session.ended, agent.changed, Versions and Wearable extensions).
 * Robolectric stands in for Android and an injected capture runs nothing, so no microphone,
 * speaker or relay account is involved: the relay is a loopback one that speaks the protocol.
 */
@RunWith(AndroidJUnit4::class)
@Config(sdk = [35])
class AgentSessionRelayLifecycleTest {
    @get:Rule val language = AppLanguageReset()

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    private lateinit var relay: LoopbackRelay
    private lateinit var session: AgentSession

    @Before
    fun startRelay() {
        relay = LoopbackRelay()
        // AgentSession builds the HUD cast client, which keeps its token in the Android Keystore.
        installAndroidKeyStoreStandIn()
        session = newSession()
    }

    @After
    fun stopEverything() {
        session.stop()
        await("hands-free to end") { !session.state.value.handsFree }
        scope.cancel()
        relay.close()
    }

    /** Robolectric's main looper runs what is posted to it only when idled: the session's
     *  main-thread work needs that while the test waits for the relay. */
    private fun await(what: String, timeoutMs: Long = 15_000, condition: () -> Boolean) {
        val deadline = System.nanoTime() + timeoutMs * 1_000_000
        while (!condition() && System.nanoTime() < deadline) {
            shadowOf(Looper.getMainLooper()).idle()
            Thread.sleep(10)
        }
        shadowOf(Looper.getMainLooper()).idle()
        if (condition()) return
        val state = session.state.value
        throw AssertionError(
            "timed out waiting for $what: connection=${state.connection} status=\"${state.statusText}\" " +
                "handsFree=${state.handsFree} connections=${relay.connectionCount} sessionStarts=${relay.sessionStarts().size}"
        )
    }

    /** A capture that runs nothing: the relay transport is what these tests exercise. */
    private class NoCapture : PcmCapture {
        override fun start() = Unit
        override fun stop() = Unit
    }

    /**
     * Hands-free against the relay, started and left waiting for its session.start to be answered.
     * The capture is the test's, and the crash monitor still hears the session, as on a phone.
     */
    private fun newSession(): AgentSession = AgentSession(
        ApplicationProvider.getApplicationContext<Context>(),
        scope,
        captureFactory = { _, _, _ -> NoCapture() },
        crashWithInjectedCapture = true
    ).also { it.start(relay.agentUrl, allowSelfSignedTls = false) }

    /** Waits for the `n`th session.start and answers it. */
    private fun answerSessionStart(number: Int, event: String) {
        await("session.start #$number") { relay.sessionStarts().size >= number }
        relay.current!!.send(event)
        await("session #$number to be ready") { session.state.value.connection == ConnectionState.READY }
    }

    private fun restartHandsFree() {
        session.stop()
        await("hands-free to end") { !session.state.value.handsFree }
        session.start(relay.agentUrl, allowSelfSignedTls = false)
    }

    @Test
    fun `a reconnect resumes the conversation and a new session does not`() {
        answerSessionStart(1, LoopbackRelay.sessionStarted(resume = "rsm_first"))
        assertFalse("a new conversation leaves the id out", relay.sessionStarts()[0].has("resume"))

        // The link drops: the reconnect carries the conversation on instead of greeting again.
        relay.current!!.drop()
        answerSessionStart(2, LoopbackRelay.sessionStarted(resume = "rsm_second"))
        assertEquals("rsm_first", relay.sessionStarts()[1].getString("resume"))

        // The relay answers with a new id; a later reconnect sends that one.
        relay.current!!.drop()
        answerSessionStart(3, LoopbackRelay.sessionStarted(resume = "rsm_third"))
        assertEquals("rsm_second", relay.sessionStarts()[2].getString("resume"))
        assertEquals("each drop costs one reconnect", 3, relay.connectionCount)

        // The rider ended hands-free: the next session is a new conversation.
        restartHandsFree()
        await("the new session's session.start") { relay.sessionStarts().size >= 4 }
        assertFalse("hands-free ended for good, so nothing is resumed", relay.sessionStarts()[3].has("resume"))
    }

    @Test
    fun `the credential goes in a header on every connect and never in the address`() {
        await("the first session.start") { relay.sessionStarts().isNotEmpty() }
        session.stop()
        await("hands-free to end") { !session.state.value.handsFree }
        val before = relay.upgrades.size
        // A pasted address that still carries an old token: the app's credential replaces it.
        session.start(relay.agentUrl + "?token=pasted&region=cn", allowSelfSignedTls = false, authToken = " secret ")
        answerSessionStart(2, LoopbackRelay.sessionStarted())
        relay.current!!.drop()
        answerSessionStart(3, LoopbackRelay.sessionStarted())

        val upgrades = relay.upgrades.drop(before)
        assertEquals("the first connect and the reconnect", 2, upgrades.size)
        for (upgrade in upgrades) {
            assertEquals("Bearer secret", upgrade.authorization)
            assertEquals("/agent?region=cn", upgrade.target)
        }

        // With no credential set, the pasted token moves into the header.
        session.stop()
        await("hands-free to end") { !session.state.value.handsFree }
        session.start(relay.agentUrl + "?token=pasted", allowSelfSignedTls = false)
        await("the next upgrade") { relay.upgrades.size > before + 2 }
        assertEquals(LoopbackRelay.Upgrade("/agent", "Bearer pasted"), relay.upgrades.last())
    }

    private fun microphoneEvents(): List<String> =
        relay.eventTypes().filter { it.startsWith("audio.") }

    @Test
    fun `muting tells the relay, and a reconnect while muted starts no audio`() {
        answerSessionStart(1, LoopbackRelay.sessionStarted())
        await("audio.start") { microphoneEvents() == listOf("audio.start") }
        // A question asked just before the mute is answered only if the relay knows no more sound is coming.
        session.toggleMute()
        await("audio.stop") { microphoneEvents() == listOf("audio.start", "audio.stop") }

        relay.current!!.drop()
        answerSessionStart(2, LoopbackRelay.sessionStarted())
        assertEquals(listOf("audio.start", "audio.stop"), microphoneEvents())
        session.toggleMute()
        await("audio.start again") { microphoneEvents() == listOf("audio.start", "audio.stop", "audio.start") }
    }

    @Test
    fun `final closes end the conversation for good`() {
        // 4001 idle, 4003 voice minutes used up, 1008 credentials refused (docs/protocol.md, Close codes).
        val closes = listOf(
            Triple(4001, Str.STATUS_IDLE_ENDED, false),
            Triple(4003, Str.STATUS_MINUTES_USED_UP, false),
            Triple(1008, Str.STATUS_SIGN_IN_AGAIN, true)
        )
        closes.forEachIndexed { index, (code, status, signIn) ->
            answerSessionStart(index + 1, LoopbackRelay.sessionStarted(resume = "rsm_$code"))
            relay.current!!.close(code)
            await("hands-free to end after $code") { !session.state.value.handsFree }
            assertEquals(tr(status), session.state.value.statusText)
            assertEquals(signIn, session.state.value.authRequired)
            // Past the first reconnect backoff (1 s): a final close is not retried.
            Thread.sleep(1_500)
            assertEquals("a final close must not be retried", index + 1, relay.connectionCount)

            restartHandsFree()
            await("the next session's session.start") { relay.sessionStarts().size >= index + 2 }
            assertFalse("close $code ended the conversation", relay.sessionStarts()[index + 1].has("resume"))
        }
    }

    @Test
    fun `the relay ending the conversation ends hands-free with its reason`() {
        answerSessionStart(1, LoopbackRelay.sessionStarted())
        // Right after the event the relay closes with 4001 and the reason.
        relay.current!!.send("""{"type":"session.ended","reason":"max_duration"}""")
        relay.current!!.close(4001, "max_duration")
        await("hands-free to end") { !session.state.value.handsFree }
        assertEquals("对话已到最长时长，请重新开启免提", session.state.value.statusText)
        assertEquals("a conversation the relay ended is not a failure", ConnectionState.OFFLINE, session.state.value.connection)

        // The close behind the event is not a second end: the reason stays and nothing reconnects.
        Thread.sleep(1_500)
        assertEquals("对话已到最长时长，请重新开启免提", session.state.value.statusText)
        assertEquals(1, relay.connectionCount)
    }

    @Test
    fun `a handover to another agent is shown on the status line`() {
        answerSessionStart(1, LoopbackRelay.sessionStarted())
        relay.current!!.send("""{"type":"agent.changed","agent":"billing"}""")
        await("the handover to be shown") { session.state.value.statusText == "已切换到助手：billing" }
    }

    @Test
    fun `a newer relay is warned about once per hands-free session`() {
        answerSessionStart(1, LoopbackRelay.sessionStarted(protocol = 2))
        val warning = "中继协议版本较新（2），本应用支持 1，请更新应用"
        assertEquals("the warning is on the status line", warning, session.state.value.statusText)

        // A reconnect to the same newer relay does not say it again.
        relay.current!!.drop()
        answerSessionStart(2, LoopbackRelay.sessionStarted(protocol = 2))
        assertEquals(tr(Str.STATUS_MOCK_ON), session.state.value.statusText)

        // Nor does a relay that is not ahead, or one too old to say.
        relay.current!!.drop()
        answerSessionStart(3, LoopbackRelay.sessionStarted(protocol = 1))
        assertEquals(tr(Str.STATUS_MOCK_ON), session.state.value.statusText)
        relay.current!!.drop()
        answerSessionStart(4, LoopbackRelay.sessionStarted(protocol = null))
        assertEquals(tr(Str.STATUS_MOCK_ON), session.state.value.statusText)
    }

    @Test
    fun `the newer-relay warning lands with the ready state, not after it`() {
        // Unconfined, so every state is seen as it is set: a reader that stops at READY must not
        // have to look again for the warning.
        val readyStates = CopyOnWriteArrayList<AgentSession.State>()
        val collector = CoroutineScope(Dispatchers.Unconfined).launch(start = CoroutineStart.UNDISPATCHED) {
            session.state.collect { if (it.connection == ConnectionState.READY) readyStates.add(it) }
        }
        try {
            answerSessionStart(1, LoopbackRelay.sessionStarted(protocol = 2))
            assertEquals("the first ready state already says it", "中继协议版本较新（2），本应用支持 1，请更新应用", readyStates.first().statusText)
        } finally {
            collector.cancel()
        }
    }

    @Test
    fun `a resume id left over from an ended session is never sent by the next one`() {
        answerSessionStart(1, LoopbackRelay.sessionStarted(resume = "rsm_first"))
        session.stop()
        await("hands-free to end") { !session.state.value.handsFree }
        // A session.started can be in flight while stop() runs on another thread: the relay's
        // answer lands after the id was cleared and before the socket is retired. Seed that leftover.
        AgentSession::class.java.getDeclaredField("resumeId").apply { isAccessible = true }.set(session, "rsm_stale")

        session.start(relay.agentUrl, allowSelfSignedTls = false)
        await("the next session's session.start") { relay.sessionStarts().size >= 2 }
        assertFalse("a new conversation never resumes one that ended", relay.sessionStarts()[1].has("resume"))
    }

    private fun field(name: String) = AgentSession::class.java.getDeclaredField(name).apply { isAccessible = true }

    /** Whether a crash alert may still go to the relay with the credential the session presents. */
    private fun networkAllowed(): Boolean = session.crash.controller.allows(session.credential().crashRoute)

    @Test
    fun `a busy relay is retried and keeps the crash account, with or without an incident`() {
        for (status in listOf(503, 429)) for (incident in listOf(false, true)) {
            val label = "$status, incident=$incident"
            val before = relay.connectionCount
            session.stop()
            await("hands-free to end ($label)") { !session.state.value.handsFree }
            relay.refuseUpgradeWith = status
            session.crash.controller.arm()
            if (incident) session.crash.controller.simulate()
            session.start(relay.agentUrl, allowSelfSignedTls = false)

            await("the first refused upgrade ($label)") { relay.connectionCount > before }
            await("a reconnect to be scheduled ($label)") {
                session.state.value.statusText == tr(Str.STATUS_RECONNECT_IN, "n" to 1)
            }
            assertTrue(label, session.state.value.handsFree)
            assertFalse(label, session.state.value.authRequired)
            assertTrue("the account is kept ($label)", networkAllowed())
            assertEquals(label, incident, session.crash.controller.active)
            await("the retry to reach the relay ($label)") { relay.connectionCount >= before + 2 }

            if (incident) session.crash.controller.cancel()
        }
    }

    @Test
    fun `a crash alert raised after the relay ended the session with 4003 goes over HTTP`() {
        await("the first session.start") { relay.sessionStarts().isNotEmpty() }
        session.stop()
        await("hands-free to end") { !session.state.value.handsFree }
        session.start(relay.agentUrl, allowSelfSignedTls = false, authToken = "secret")
        answerSessionStart(2, LoopbackRelay.sessionStarted())
        relay.httpReply = { request ->
            if (request.target == "/crash/alert") {
                200 to JSONObject().put("type", "crash.ack").put("incidentId", JSONObject(request.body).getString("incidentId"))
                    .put("status", "notified").toString()
            } else 204 to ""
        }

        // A crash: impact at speed, then a second blow (the samples CrashControllerTest uses).
        val controller = session.crash.controller
        controller.arm()
        val start = SystemClock.elapsedRealtimeNanos() / 1e9 - .6
        for ((at, speed) in listOf(0.0 to 25.0, .03 to 25.0, .6 to 0.0)) controller.sample(CrashSample(start + at, 5.0, 0.0, speed))
        assertTrue("the check-in is on", controller.active)

        // The voice minutes run out: the relay ends the session, so the socket is gone for good.
        relay.current!!.close(4003)
        await("hands-free to end") { !session.state.value.handsFree }
        val sessionStarts = relay.sessionStarts().size

        // Check-in and alarm run out; the alert has no socket to go on.
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(16)); controller.tick()
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(31)); controller.tick()
        await("the alert to be posted") { relay.httpRequests.isNotEmpty() }
        val alert = relay.httpRequests.first()
        assertEquals("POST", alert.method)
        assertEquals("/crash/alert", alert.target)
        assertEquals("Bearer secret", alert.authorization)
        assertEquals("crash.alert", JSONObject(alert.body).getString("type"))
        await("the relay's answer to count as the ack") { controller.pending == null }
        assertEquals(tr(Str.CRASH_NOTIFIED), session.crash.ui.value.message)
        assertEquals("no voice session was opened for it", sessionStarts, relay.sessionStarts().size)

        // The rider is fine after all: the cancel follows the alert over HTTP.
        controller.cancel()
        await("the cancel to be posted") { relay.httpRequests.size >= 2 }
        assertEquals("/crash/cancel", relay.httpRequests[1].target)
        assertEquals(sessionStarts, relay.sessionStarts().size)
    }

    /** Hands-free ended by a 4003, then a crash: the alert can only go over HTTP. */
    private fun crashAfterUsedUpMinutes(reply: (LoopbackRelay.HttpRequest) -> Pair<Int, String>) {
        await("the first session.start") { relay.sessionStarts().isNotEmpty() }
        session.stop()
        await("hands-free to end") { !session.state.value.handsFree }
        session.start(relay.agentUrl, allowSelfSignedTls = false, authToken = "secret")
        answerSessionStart(2, LoopbackRelay.sessionStarted())
        relay.httpReply = reply
        // The runtime's own arm, so its timer runs as on a phone.
        session.crash.arm()
        val controller = session.crash.controller
        val start = SystemClock.elapsedRealtimeNanos() / 1e9 - .6
        for ((at, speed) in listOf(0.0 to 25.0, .03 to 25.0, .6 to 0.0)) controller.sample(CrashSample(start + at, 5.0, 0.0, speed))
        relay.current!!.close(4003)
        await("hands-free to end") { !session.state.value.handsFree }
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(16))
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(31))
        await("the alert to be posted") { relay.httpRequests.any { it.target == "/crash/alert" } }
    }

    private fun ack(request: LoopbackRelay.HttpRequest) = 200 to JSONObject().put("type", "crash.ack")
        .put("incidentId", JSONObject(request.body).getString("incidentId")).put("status", "notified").toString()

    @Test
    fun `a cancel the relay has not taken keeps the process until it is taken`() {
        var cancels = 0
        crashAfterUsedUpMinutes { request ->
            if (request.target == "/crash/alert") ack(request) else if (++cancels == 1) 503 to "" else 204 to ""
        }
        await("the ack") { session.crash.controller.pending == null }
        val app = ApplicationProvider.getApplicationContext<android.app.Application>()
        while (shadowOf(app).nextStoppedService != null) Unit
        val wakeLock = org.robolectric.shadows.ShadowPowerManager.getLatestWakeLock()!!
        assertEquals("MaxHelmet:crash-countdown", shadowOf(wakeLock).tag)

        session.crash.controller.cancel()
        await("the first cancel to fail") { cancels == 1 && session.crash.controller.nextCancelDueInS() != null }
        assertFalse(session.crash.controller.active)
        assertTrue("a cancel on its way keeps the process", session.crash.keepsAlive)
        assertTrue("and the CPU", wakeLock.isHeld)
        assertEquals("and the voice service", null, shadowOf(app).nextStoppedService)

        // The timer sends it again when it is due, and the relay takes it.
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(1_500))
        await("the cancel to be taken") { cancels == 2 && !session.crash.controller.cancelling }
        assertFalse(session.crash.keepsAlive)
        assertFalse(wakeLock.isHeld)
        assertTrue("the voice service is let go", shadowOf(app).nextStoppedService != null)
    }

    @Test
    fun `a refused credential on a crash post asks for sign-in and keeps the incident`() {
        crashAfterUsedUpMinutes { request -> if (request.target == "/crash/alert") 401 to "" else 204 to "" }
        await("the sign-in request") { session.state.value.authRequired }
        assertFalse("a refused crash post ended no hands-free session", session.state.value.signIn!!.endedHandsFree)
        assertTrue("the incident stays on screen", session.crash.controller.active)
        assertEquals(tr(Str.CRASH_SIGNED_OUT), session.crash.ui.value.message)
        assertFalse(networkAllowed())
        val posts = relay.httpRequests.size
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(60))
        assertEquals("nothing more goes out with the refused credential", posts, relay.httpRequests.size)
        session.crash.controller.cancel()
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(5))
        assertEquals("not the cancel either", posts, relay.httpRequests.size)
    }

    @Test
    fun `a 403 on the upgrade is not a refused credential`() {
        relay.refuseUpgradeWith = 403
        session.stop()
        await("hands-free to end") { !session.state.value.handsFree }
        session.start(relay.agentUrl, allowSelfSignedTls = false, authToken = "secret")
        await("the refusal to be shown") { session.state.value.statusText == tr(Str.STATUS_RELAY_REFUSED, "status" to 403) }
        assertFalse("no sign-in is asked for", session.state.value.authRequired)
        assertTrue("crash posts keep the credential", networkAllowed())
    }

    @Test
    fun `during a check-in only a final reply that is not the echo cancels`() {
        answerSessionStart(1, LoopbackRelay.sessionStarted())
        val controller = session.crash.controller
        assertTrue("starting hands-free armed the monitor", controller.armed)
        val start = SystemClock.elapsedRealtimeNanos() / 1e9 - .6
        for ((at, speed) in listOf(0.0 to 25.0, .03 to 25.0, .6 to 0.0)) controller.sample(CrashSample(start + at, 5.0, 0.0, speed))
        assertEquals(io.github.henrycooper86.max.crash.CrashPhase.CHECK_IN, controller.state.phase)

        fun rider(turn: String, text: String, final: Boolean) {
            relay.current!!.send(JSONObject().put("type", "transcript").put("turnId", turn).put("deliveryId", "d-$turn")
                .put("speaker", "rider").put("text", text).put("final", final).toString())
            await("transcript $turn") { session.state.value.transcript.any { it.turnId == turn } }
        }
        // The recogniser's first hypothesis of the check-in line heard back is the bare answer.
        rider("t1", "我没事", final = false)
        assertTrue("a partial reply does nothing", controller.active)
        // The check-in line's own tail, heard back in full.
        rider("t2", "我没事或点一下屏幕", final = true)
        assertTrue("the echo does not cancel", controller.active)
        rider("t3", "我没事", final = true)
        await("the final answer to cancel") { !controller.active }
    }

    /** Hands-free stopped and started again, and a new session in the same process (the service recreated), both reach the relay. */
    @Test
    fun `hands-free starts again after a stop, on the same session and on a new one`() {
        answerSessionStart(1, LoopbackRelay.sessionStarted())
        restartHandsFree()
        answerSessionStart(2, LoopbackRelay.sessionStarted())
        session.stop()
        await("hands-free to end") { !session.state.value.handsFree }
        session = newSession()
        answerSessionStart(3, LoopbackRelay.sessionStarted())
        assertEquals("one connection for each start", 3, relay.connectionCount)
    }

    /**
     * Hands-free on the phone's own capture, started and answered: device commands are carried out
     * only for such a session (an injected capture answers them as synthetic).
     */
    private fun useThePhonesCapture() {
        val app = ApplicationProvider.getApplicationContext<android.app.Application>()
        shadowOf(app).grantPermissions(android.Manifest.permission.ACCESS_FINE_LOCATION, android.Manifest.permission.RECORD_AUDIO)
        await("the first session.start") { relay.sessionStarts().isNotEmpty() }
        session.stop()
        await("hands-free to end") { !session.state.value.handsFree }
        session = AgentSession(app, scope).also { it.start(relay.agentUrl, allowSelfSignedTls = false) }
        answerSessionStart(2, LoopbackRelay.sessionStarted())
    }

    /** On a locked phone too: the table's refusals are refused for the incident, and stopping navigation is carried out at any time. */
    @Test
    fun `during a check-in navigation cannot start, and stopping it is carried out`() {
        useThePhonesCapture()
        val app = ApplicationProvider.getApplicationContext<android.app.Application>()
        shadowOf(app.getSystemService(android.app.KeyguardManager::class.java)).setKeyguardLocked(true)
        fun stop(id: String): JSONObject {
            relay.current!!.send(JSONObject().put("type", "device.command").put("commandId", id).put("action", "navigation.stop").put("args", JSONObject()).toString())
            await("the stop's answer") { relay.deviceResults().any { it.getString("commandId") == id } }
            return relay.deviceResults().single { it.getString("commandId") == id }
        }
        assertEquals("carried out on a locked phone", "navigation.notActive", stop("nav-0").getString("reason"))
        val controller = session.crash.controller
        val start = SystemClock.elapsedRealtimeNanos() / 1e9 - .6
        for ((at, speed) in listOf(0.0 to 25.0, .03 to 25.0, .6 to 0.0)) controller.sample(CrashSample(start + at, 5.0, 0.0, speed))
        assertTrue("the check-in is on", controller.active)
        fun command(id: String, action: String) = relay.current!!.send(JSONObject().put("type", "device.command").put("commandId", id)
            .put("action", action).put("args", JSONObject().put("query", "人民广场")).toString())
        command("nav-1", "navigation.start"); command("nav-2", "destination.show")
        fun answers() = relay.deviceResults().filter { it.getString("commandId") in setOf("nav-1", "nav-2") }
        await("both answers") { answers().size >= 2 }
        for (result in answers()) {
            assertEquals("denied", result.getString("status")); assertEquals("crash.incident", result.getString("reason"))
        }
        assertEquals("stopping is carried out", "navigation.notActive", stop("nav-3").getString("reason"))
        controller.cancel()
    }

    @Test
    fun `a refused login is final and detaches the crash account`() {
        relay.refuseUpgradeWith = 401
        session.stop()
        await("hands-free to end") { !session.state.value.handsFree }
        session.start(relay.agentUrl, allowSelfSignedTls = false)
        await("the sign-in prompt") { session.state.value.authRequired }
        await("hands-free to end") { !session.state.value.handsFree }
        assertTrue("the refusal ended hands-free", session.state.value.signIn!!.endedHandsFree)
        assertFalse(networkAllowed())
        val connections = relay.connectionCount
        Thread.sleep(1_500)
        assertEquals("a refused login is not retried", connections, relay.connectionCount)
    }

    @Test
    fun `a retired socket's late close does not start a second connection`() {
        answerSessionStart(1, LoopbackRelay.sessionStarted())
        val oldSocket = field("webSocket").get(session) as okhttp3.WebSocket
        val listener = oldSocket.javaClass.getDeclaredField("listener").apply { isAccessible = true }
            .get(oldSocket) as okhttp3.WebSocketListener
        session.stop()
        await("hands-free to end") { !session.state.value.handsFree }
        session.start(relay.agentUrl, allowSelfSignedTls = false)
        // The old socket's own close has not been handled yet; it arrives only now, before the
        // new start has opened its socket.
        field("closedSocket").set(session, null)
        listener.onClosed(oldSocket, 1006, "")
        val reconnect = field("reconnectJob").get(session) as kotlinx.coroutines.Job?
        assertFalse("no reconnect was scheduled for the retired socket", reconnect?.isActive == true)
        await("the new session's session.start") { relay.sessionStarts().size >= 2 }
        Thread.sleep(1_500)
        assertEquals("one socket for the one start", 2, relay.connectionCount)
    }

    @Test
    fun `video waits while more than half the microphone queue is unsent`() {
        assertTrue(AgentSession.videoFitsQueue(0))
        assertTrue(AgentSession.videoFitsQueue(128L * 1024L))
        assertFalse(AgentSession.videoFitsQueue(128L * 1024L + 1))
    }

    @Test
    fun `a picture waits for the queue but the word that video stopped always goes`() {
        val frame = buildVideoFrame("AAAA")!!
        val full = 128L * 1024L + 1
        assertTrue(AgentSession.videoPayloadGoes(frame, 0))
        assertFalse("a picture waits out a queue past half the microphone's", AgentSession.videoPayloadGoes(frame, full))
        assertTrue(AgentSession.videoPayloadGoes(VIDEO_STOP_EVENT, 0))
        assertTrue("video.stop is never held back", AgentSession.videoPayloadGoes(VIDEO_STOP_EVENT, full))
        assertTrue(AgentSession.videoPayloadGoes(VIDEO_STOP_EVENT, Long.MAX_VALUE))
    }

    /** A crash: impact at speed, then a second blow (the samples CrashControllerTest uses). */
    private fun crashNow() {
        val controller = session.crash.controller
        val start = SystemClock.elapsedRealtimeNanos() / 1e9 - .6
        for ((at, speed) in listOf(0.0 to 25.0, .03 to 25.0, .6 to 0.0)) controller.sample(CrashSample(start + at, 5.0, 0.0, speed))
        assertEquals(io.github.henrycooper86.max.crash.CrashPhase.CHECK_IN, controller.state.phase)
    }

    private fun rider(turn: String, text: String, final: Boolean) {
        relay.current!!.send(JSONObject().put("type", "transcript").put("turnId", turn).put("deliveryId", "d-$turn")
            .put("speaker", "rider").put("text", text).put("final", final).toString())
        await("transcript $turn") { session.state.value.transcript.any { it.turnId == turn } }
    }

    /**
     * The rider types a new token without restarting, then the relay revokes the one the running
     * session still uses: that one is refused, the new one is not, and no sign-in is asked for.
     */
    @Test
    fun `a refusal of a credential no longer in use asks for no sign-in`() {
        await("the first session.start") { relay.sessionStarts().isNotEmpty() }
        session.stop()
        await("hands-free to end") { !session.state.value.handsFree }
        session.start(relay.agentUrl, allowSelfSignedTls = false, authToken = "M1")
        answerSessionStart(2, LoopbackRelay.sessionStarted())
        session.credential = { relayEndpoint(relay.agentUrl, "M2") }
        relay.current!!.close(1008)
        await("hands-free to end") { !session.state.value.handsFree }
        assertFalse("no sign-in for a credential no longer in use", session.state.value.authRequired)
        assertFalse(session.crash.controller.allows(relayEndpoint(relay.agentUrl, "M1").crashRoute))
        assertTrue("the one in use is not touched", networkAllowed())
    }

    /**
     * A sign-in held back during an incident is dropped once the relay takes the same credential again
     * (here a cancel posted before the refusal is taken), and the alert the refusal held goes again.
     */
    @Test
    fun `a held-back sign-in is dropped when the same credential is accepted again`() {
        val cancelGate = java.util.concurrent.CountDownLatch(1)
        var alerts = 0
        crashAfterUsedUpMinutes { request ->
            when (request.target) {
                "/crash/alert" -> if (alerts++ == 1) 401 to "" else ack(request)
                else -> { cancelGate.await(10, java.util.concurrent.TimeUnit.SECONDS); 204 to "" }
            }
        }
        val controller = session.crash.controller
        await("the first ack") { controller.pending == null && alerts == 1 }
        controller.cancel()
        await("the cancel to be on its way") { relay.httpRequests.any { it.target == "/crash/cancel" } }
        // A second crash; its alert is refused while the first cancel's POST is still out.
        session.crash.arm()
        crashNow()
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(16))
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(31))
        await("the sign-in request") { session.state.value.authRequired }
        assertTrue("held back behind the crash screen", controller.active)
        cancelGate.countDown()
        await("the cancel taken with the same credential") { !controller.cancelling }
        await("the held alert sent again and answered") { alerts == 3 }
        assertFalse("nothing left to ask", session.state.value.authRequired)
        controller.cancel()
    }

    /**
     * A check-in gives up a navigation start under way: it is answered once, for the incident, and no
     * reply confirms a route while the rider is being asked if they are all right.
     */
    @Test
    fun `a check-in abandons a navigation start under way and answers it once`() {
        useThePhonesCapture()
        relay.current!!.send(JSONObject().put("type", "device.command").put("commandId", "nav-1")
            .put("action", "navigation.start").put("args", JSONObject().put("query", "人民广场")).toString())
        // Locating: no fix comes in a test.
        val waited = System.nanoTime()
        while (System.nanoTime() - waited < 500_000_000L) { shadowOf(Looper.getMainLooper()).idle(); Thread.sleep(10) }
        assertTrue("still under way: ${relay.deviceResults()}", relay.deviceResults().none { it.getString("commandId") == "nav-1" })
        crashNow()
        await("its answer") { relay.deviceResults().any { it.getString("commandId") == "nav-1" } }
        rider("t1", "好的", final = true)
        val settled = System.nanoTime()
        while (System.nanoTime() - settled < 1_000_000_000L) { shadowOf(Looper.getMainLooper()).idle(); Thread.sleep(10) }
        val answers = relay.deviceResults().filter { it.getString("commandId") == "nav-1" }
        assertEquals("answered once", 1, answers.size)
        assertEquals("denied", answers.single().getString("status")); assertEquals("crash.incident", answers.single().getString("reason"))
        assertEquals("no route is shown", null, session.state.value.navGuidance)
        session.crash.controller.cancel()
    }

    /**
     * A destination shown for the rider to confirm when a check-in begins is declined: its card goes,
     * the start is answered once, for the incident, and a "yes" afterwards confirms nothing.
     */
    @Test
    fun `a check-in declines a destination awaiting confirmation`() {
        useThePhonesCapture()
        val app = ApplicationProvider.getApplicationContext<android.app.Application>()
        relay.current!!.send(JSONObject().put("type", "device.command").put("commandId", "nav-2")
            .put("action", "navigation.start").put("args", JSONObject().put("query", "人民广场")).toString())
        val locations = shadowOf(app.getSystemService(android.location.LocationManager::class.java))
        val waited = System.nanoTime()
        while (relay.events("nav.request").isEmpty() && System.nanoTime() - waited < 5_000_000_000L) {
            locations.simulateLocation(android.location.Location(android.location.LocationManager.GPS_PROVIDER).apply {
                latitude = 31.23; longitude = 121.47; accuracy = 5f
                time = System.currentTimeMillis(); elapsedRealtimeNanos = SystemClock.elapsedRealtimeNanos()
            })
            shadowOf(Looper.getMainLooper()).idle(); Thread.sleep(20)
        }
        val request = relay.events("nav.request").single()
        relay.current!!.send("""{"type":"nav.route","commandId":"${request.getString("commandId")}","destinationName":"人民广场",
            "destination":{"lat":31.24,"lon":121.47},"distanceMeters":1109,"etaSeconds":240,
            "polyline":[{"lat":31.23,"lon":121.47},{"lat":31.24,"lon":121.47}],
            "steps":[{"instruction":"到达终点","lat":31.24,"lon":121.47,"alongRouteMeters":1109}]}""".replace("\n", ""))
        await("the destination to confirm") { session.state.value.navGuidance?.confirmationId != null }
        crashNow()
        await("its answer") { relay.deviceResults().any { it.getString("commandId") == "nav-2" } }
        await("the card to go") { session.state.value.navGuidance == null }
        rider("t1", "好的", final = true)
        val settled = System.nanoTime()
        while (System.nanoTime() - settled < 1_000_000_000L) { shadowOf(Looper.getMainLooper()).idle(); Thread.sleep(10) }
        val answers = relay.deviceResults().filter { it.getString("commandId") == "nav-2" }
        assertEquals("answered once", 1, answers.size)
        assertEquals("crash.incident", answers.single().getString("reason"))
        assertEquals("no route is confirmed", null, session.state.value.navGuidance)
        session.crash.controller.cancel()
    }

    /**
     * The check-in line is said to the end over the rider's own speech (its echo included); only a
     * reply that calls the incident off stops it.
     */
    @Test
    fun `the check-in line is not cut by the rider's speech unless it calls the incident off`() {
        answerSessionStart(1, LoopbackRelay.sessionStarted())
        val tts = field("tts").get(session) as android.speech.tts.TextToSpeech
        field("ttsReady").setBoolean(session, true)
        org.robolectric.shadows.ShadowTextToSpeech.addLanguageAvailability(java.util.Locale.SIMPLIFIED_CHINESE)
        org.robolectric.shadows.ShadowTextToSpeech.addLanguageAvailability(java.util.Locale.US)
        crashNow()
        assertEquals(tr(Str.CRASH_CHECK_SPOKEN), shadowOf(tts).lastSpokenText)
        // The line is still being said: the engine has not reported it done.
        tts.setOnUtteranceProgressListener(null)
        rider("t1", "我没事", final = false)
        relay.current!!.send(JSONObject().put("type", "status").put("state", "hearing").put("detail", "").toString())
        await("the relay hearing the rider") { session.state.value.turnState == TurnState.HEARING }
        rider("t2", "我没事或点一下屏幕", final = true)
        assertTrue(session.crash.controller.active)
        assertFalse("the rider's speech did not cut the line", shadowOf(tts).isStopped)
        rider("t3", "我没事", final = true)
        await("the reply to call it off") { !session.crash.controller.active }
        assertTrue("calling it off stops the line", shadowOf(tts).isStopped)
    }

    /** Music the app is still getting ready when a check-in begins never starts, and nothing resumes it after. */
    @Test
    fun `music getting ready when a check-in begins never starts`() {
        useThePhonesCapture()
        val app = ApplicationProvider.getApplicationContext<android.app.Application>()
        val song = android.net.Uri.parse("content://media.test/song.mp3")
        org.robolectric.shadows.ShadowMediaPlayer.addMediaInfo(org.robolectric.shadows.util.DataSource.toDataSource(app, song),
            org.robolectric.shadows.ShadowMediaPlayer.MediaInfo(60_000, 3_000))
        val music = session.music
        var ticket: Int? = null
        music.setAppForeground(true); music.launchPicker = { ticket = it }; music.chooseLocalMusic()
        music.completeSelection(ticket!!, listOf(song))
        assertTrue("getting ready", music.state.value.busy)
        crashNow()
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(5))
        assertFalse("it never starts", music.state.value.playing)
        session.crash.controller.cancel()
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(5))
        assertFalse("nor after the incident", music.state.value.playing)
        music.setAppForeground(false)
    }
}
