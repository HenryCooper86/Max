package io.github.henrycooper86.max.ui

import android.app.Application
import android.content.Intent
import android.os.Looper
import android.os.SystemClock
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import io.github.henrycooper86.max.actions.DeviceActivityHost
import io.github.henrycooper86.max.agent.AgentSessionHolder
import io.github.henrycooper86.max.agent.AuthClient
import io.github.henrycooper86.max.agent.FreshAgentSession
import io.github.henrycooper86.max.agent.LoopbackRelay
import io.github.henrycooper86.max.agent.crashRoute
import io.github.henrycooper86.max.agent.relayEndpoint
import io.github.henrycooper86.max.crash.CrashPhase
import io.github.henrycooper86.max.crash.CrashRoute
import io.github.henrycooper86.max.crash.CrashSample
import io.github.henrycooper86.max.crash.incident
import io.github.henrycooper86.max.installAndroidKeyStoreStandIn
import io.github.henrycooper86.max.seriesStart
import io.github.henrycooper86.max.shrink
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import java.time.Duration
import kotlin.random.Random

/**
 * The sign-in prompt and the hands-free restart after it (invariant I9), under random orderings of
 * refusals (close 1008, upgrade 401, a crash POST answered 401), incidents, the rider closing the
 * sign-in screen, signing in at either relay, signing out, the app going to the background and back,
 * and the same credential being accepted again. Real view model and session, two loopback relays; the
 * screen is stood in for by what it does: it hands a sign-in request to the view model once no crash
 * screen covers it.
 *
 * Its relays are real sockets and it waits in real time, so the random run is not part of the normal
 * suite (its named regressions are): `MAX_CRASH_SIGNIN_SEQUENCES=<n>` runs n (after the first
 * `MAX_CRASH_SEQUENCES_FROM`, to run a long series in parts), `MAX_CRASH_SEED=<seed>` one, and
 * `MAX_CRASH_MINIMISE=1` shrinks a failure to a regression test.
 */
@RunWith(AndroidJUnit4::class)
@Config(sdk = [35])
class CrashSignInInterleavingTest {
    @get:Rule val freshSession = FreshAgentSession()
    private val relays = listOf(LoopbackRelay(), LoopbackRelay())

    @Before fun prepare() {
        installAndroidKeyStoreStandIn()
        shadowOf(ApplicationProvider.getApplicationContext<Application>())
            .grantPermissions(android.Manifest.permission.RECORD_AUDIO, android.Manifest.permission.ACCESS_FINE_LOCATION)
    }
    @After fun close() { relays.forEach { it.close() } }

    @Test
    fun `random interleavings ask for a sign-in and restart hands-free only as they should`() {
        val count = System.getenv("MAX_CRASH_SIGNIN_SEQUENCES")?.toIntOrNull()
        val single = System.getenv("MAX_CRASH_SEED")?.toLongOrNull()
        org.junit.Assume.assumeTrue("real sockets and real time: run with MAX_CRASH_SIGNIN_SEQUENCES", count != null || single != null)
        val seeds = single?.let { listOf(it) } ?: (1..count!!).map { (it + seriesStart()) * 4099L }
        val started = System.nanoTime()
        val reach = IntArray(3)
        for (seed in seeds) {
            val steps = generate(Random(seed))
            val world = SignInWorld(relays)
            val failure = world.run(steps)
            world.reach.forEachIndexed { i, n -> reach[i] += n }
            if (failure != null) {
                val shown = if (System.getenv("MAX_CRASH_MINIMISE") == "1")
                    shrink(steps) { SignInWorld(relays).run(it)?.substringBefore(':') == failure.substringBefore(':') } else steps
                fail("seed $seed: $failure\nsteps:\n${shown.joinToString(",\n") { "SignInStep.$it" }}")
            }
        }
        println("crash sign-in: ${seeds.size} sequences in ${"%.1f".format((System.nanoTime() - started) / 1e9)} s; " +
            "prompts ${reach[0]}, hands-free restarted by a sign-in ${reach[1]}, refusals ${reach[2]}")
    }

    private fun holds(vararg steps: SignInStep) {
        val failure = SignInWorld(relays).run(steps.toList())
        assertTrue(failure ?: "", failure == null)
    }

    /**
     * The alert's POST, on its way when the relay closes the session with 1008, is then refused for the same
     * credential: the request held back for the incident still says it ended hands-free, so signing in restarts it.
     */
    @Test
    fun `a later crash post refusal does not downgrade the restart`() = holds(
        SignInStep.SignIn(0), SignInStep.HandsFreeOn, SignInStep.HoldPosts, SignInStep.Crash, SignInStep.Escalate,
        SignInStep.Refuse1008, SignInStep.RefusePosts(true), SignInStep.ReleasePosts, SignInStep.RefusePosts(false),
        SignInStep.CancelIncident, SignInStep.SignIn(0),
    )

    /**
     * With a pasted token the refused credential stays in use after the sign-in screen opens, so a crash POST
     * refused after that asks again: the restart the 1008 earned is kept, and signing in still restarts hands-free.
     */
    @Test
    fun `a refusal asked again after the screen opened keeps the restart`() = holds(
        SignInStep.EditRelay(0), SignInStep.TypeToken, SignInStep.HandsFreeOn, SignInStep.HoldPosts, SignInStep.Crash,
        SignInStep.Escalate, SignInStep.Refuse1008, SignInStep.CancelIncident, SignInStep.RefusePosts(true),
        SignInStep.ReleasePosts, SignInStep.RefusePosts(false), SignInStep.SignIn(0),
    )

    /** Closing the sign-in screen without signing in ends the request: a later sign-in opens no microphone. */
    @Test
    fun `closing the sign-in screen ends the restart`() = holds(
        SignInStep.SignIn(0), SignInStep.HandsFreeOn, SignInStep.Refuse1008, SignInStep.CloseSignIn, SignInStep.SignIn(0),
    )

    /** A sign-in at another relay is not the one asked for: it opens no microphone. */
    @Test
    fun `a sign-in elsewhere restarts nothing`() = holds(
        SignInStep.SignIn(0), SignInStep.HandsFreeOn, SignInStep.Refuse1008, SignInStep.SignIn(1),
    )

    private fun generate(rnd: Random): List<SignInStep> = buildList {
        add(SignInStep.SignIn(0)); add(SignInStep.HandsFreeOn)
        repeat(rnd.nextInt(6, 18)) {
            val roll = rnd.nextInt(100)
            add(when {
                roll < 10 -> SignInStep.Refuse1008
                roll < 16 -> SignInStep.RefuseUpgrade
                roll < 22 -> SignInStep.CrashPostRefused
                roll < 27 -> SignInStep.Crash
                roll < 31 -> SignInStep.Escalate
                roll < 34 -> SignInStep.RefusePosts(rnd.nextBoolean())
                roll < 36 -> SignInStep.HoldPosts
                roll < 39 -> SignInStep.ReleasePosts
                roll < 44 -> SignInStep.CancelIncident
                roll < 50 -> SignInStep.CloseSignIn
                roll < 61 -> SignInStep.SignIn(rnd.nextInt(2))
                roll < 65 -> SignInStep.SignOut
                roll < 76 -> SignInStep.HandsFreeOn
                roll < 79 -> SignInStep.HandsFreeOff
                roll < 86 -> SignInStep.Front(rnd.nextInt(3) != 0)
                roll < 92 -> SignInStep.EditRelay(rnd.nextInt(2))
                else -> SignInStep.TypeToken
            })
        }
    }
}

sealed interface SignInStep {
    /** The relay closes the running session with 1008 (the credential refused). */
    data object Refuse1008 : SignInStep
    /** The link drops and the reconnect's upgrade is refused with 401. */
    data object RefuseUpgrade : SignInStep
    /** A crash while hands-free runs, the voice session ended (4003), and the alert's POST answered 401. */
    data object CrashPostRefused : SignInStep
    /** A crash while hands-free runs: the check-in begins. */
    data object Crash : SignInStep
    /** The check-in and alarm run out: help is being called. */
    data object Escalate : SignInStep
    /** From now on the relay answers crash POSTs 401 (or takes them again). */
    data class RefusePosts(val refuse: Boolean) : SignInStep
    /** Crash POSTs from now on wait for their answer until [ReleasePosts]. */
    data object HoldPosts : SignInStep
    data object ReleasePosts : SignInStep
    data object CancelIncident : SignInStep
    data object CloseSignIn : SignInStep
    data class SignIn(val relay: Int) : SignInStep
    data object SignOut : SignInStep
    data object HandsFreeOn : SignInStep
    data object HandsFreeOff : SignInStep
    data class Front(val inFront: Boolean) : SignInStep
    data class EditRelay(val relay: Int) : SignInStep
    data object TypeToken : SignInStep
}

private class SignInWorld(private val relays: List<LoopbackRelay>) {
    private val app = ApplicationProvider.getApplicationContext<Application>()
    private lateinit var model: MainViewModel
    private val session get() = AgentSessionHolder.get(app)
    private var violation: String? = null
    private var step = 0
    private var tokenSerial = 0
    @Volatile private var crashPostsRefused = false
    @Volatile private var held: java.util.concurrent.CountDownLatch? = null
    /** Credentials the relay refused on a crash POST, not yet given to the oracle. */
    private val refusedPosts = java.util.concurrent.ConcurrentLinkedQueue<CrashRoute>()
    val reach = IntArray(3)

    /** The oracle: the request the session should hold, and the refused credential whose sign-in should restart hands-free. */
    private data class Request(val pair: CrashRoute, val endedHandsFree: Boolean)
    private var expected: Request? = null
    private var retry: CrashRoute? = null
    private val signedOut = mutableSetOf<CrashRoute>()
    private var promptOpen = false

    private val host = object : DeviceActivityHost {
        override suspend fun requestPermission(permission: String) = true
        override fun launch(intent: Intent) = true
    }

    private fun violated(text: String) { if (violation == null) violation = "$text (step $step)" }
    private fun inUse() = relayEndpoint(model.relayUrl.trim(), model.effectiveToken).crashRoute
    /** The credential the running voice session was started with. */
    private fun sessionPair(): CrashRoute =
        (io.github.henrycooper86.max.agent.AgentSession::class.java.getDeclaredField("relay").apply { isAccessible = true }
            .get(session) as io.github.henrycooper86.max.agent.RelayEndpoint).crashRoute
    private fun idle(ms: Long = 300) {
        val until = System.nanoTime() + ms * 1_000_000
        while (System.nanoTime() < until) { shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(20)); Thread.sleep(5) }
    }
    private fun await(condition: () -> Boolean): Boolean {
        val until = System.nanoTime() + 5_000_000_000L
        while (!condition() && System.nanoTime() < until) { shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(20)); Thread.sleep(5) }
        return condition()
    }

    fun run(steps: List<SignInStep>): String? {
        for (relay in relays) relay.httpReply = { request ->
            when {
                request.target.startsWith("/auth/login") -> 200 to """{"ok":true,"token":"T${++tokenSerial}","user":{"id":"u","username":"rider"}}"""
                request.target.startsWith("/crash/") -> {
                    held?.await(8, java.util.concurrent.TimeUnit.SECONDS)
                    if (crashPostsRefused) {
                        refusedPosts += relayEndpoint(relay.agentUrl, request.authorization?.removePrefix("Bearer ").orEmpty()).crashRoute
                        401 to ""
                    } else if (request.target.startsWith("/crash/cancel")) 204 to ""
                    else 200 to JSONObject().put("type", "crash.ack").put("incidentId", JSONObject(request.body).optString("incidentId")).put("status", "notified").toString()
                }
                else -> 200 to "{}"
            }
        }
        // Each sequence starts from a fresh session and crash controller.
        AgentSessionHolder.resetForTest(); shadowOf(Looper.getMainLooper()).idle()
        model = MainViewModel(app)
        model.deviceActions.host = host
        try {
            for (s in steps) { if (violation != null) break; apply(s) }
            return violation
        } finally {
            held?.countDown(); held = null; crashPostsRefused = false
            model.deviceActions.host = null
            session.crash.controller.cancel()
            if (model.sessionState.value.handsFree) model.toggleHandsFree()
            if (model.isLoggedIn) model.logout()
            idle(100)
            // As if the activity went for good: the view model and its session are let go.
            MainViewModel::class.java.getDeclaredMethod("onCleared").apply { isAccessible = true }.invoke(model)
            AgentSessionHolder.resetForTest(); shadowOf(Looper.getMainLooper()).idle()
        }
    }

    private fun relayOf(url: String) = relays.first { AuthClient.sameRelay(it.agentUrl, url) }

    private fun apply(s: SignInStep) {
        step++
        val handsFreeBefore = model.sessionState.value.handsFree
        val startsBefore = relays.sumOf { it.sessionStarts().size + it.upgrades.size }
        var loginAt: String? = null
        var handsFreeAtLogin = handsFreeBefore
        when (s) {
            SignInStep.Refuse1008 -> if (ready()) {
                val pair = sessionPair()
                // A connection that has just gone takes no close.
                if (runCatching { relayOf(model.relayUrl).current!!.close(1008) }.isSuccess) {
                    refusal(pair, endsHandsFree = true)
                    await { !model.sessionState.value.handsFree }
                }
            }
            SignInStep.RefuseUpgrade -> if (ready()) {
                val relay = relayOf(model.relayUrl)
                val pair = sessionPair()
                relay.refuseUpgradeWith = 401
                refusal(pair, endsHandsFree = true)
                relay.current!!.drop()
                await { !model.sessionState.value.handsFree }
                relay.refuseUpgradeWith = null
            }
            SignInStep.CrashPostRefused -> if (ready() && !session.crash.controller.active) {
                val controller = session.crash.controller
                val start = SystemClock.elapsedRealtimeNanos() / 1e9 - .6
                for ((at, speed) in listOf(0.0 to 25.0, .03 to 25.0, .6 to 0.0)) controller.sample(CrashSample(start + at, 5.0, 0.0, speed))
                if (controller.active) {
                    // The voice session ends (minutes used up): the alert goes by POST, and is refused.
                    runCatching { relayOf(model.relayUrl).current!!.close(4003) }
                    await { !model.sessionState.value.handsFree }
                    crashPostsRefused = true
                    repeat(48) { shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(1)) }
                    await { relays.any { r -> r.httpRequests.any { it.target == "/crash/alert" } } }
                    idle()
                    crashPostsRefused = false
                }
            }
            SignInStep.Crash -> if (ready() && !session.crash.controller.active) {
                val start = SystemClock.elapsedRealtimeNanos() / 1e9 - .6
                for ((at, speed) in listOf(0.0 to 25.0, .03 to 25.0, .6 to 0.0)) session.crash.controller.sample(CrashSample(start + at, 5.0, 0.0, speed))
            }
            SignInStep.Escalate -> if (session.crash.controller.state.phase in setOf(CrashPhase.CHECK_IN, CrashPhase.ALARM)) {
                repeat(48) { shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(1)) }
            }
            is SignInStep.RefusePosts -> crashPostsRefused = s.refuse
            SignInStep.HoldPosts -> if (held == null) held = java.util.concurrent.CountDownLatch(1)
            SignInStep.ReleasePosts -> { held?.countDown(); held = null }
            SignInStep.CancelIncident -> session.crash.controller.cancel()
            SignInStep.CloseSignIn -> if (model.showPreferences) { model.showPreferences = false; if (promptOpen) retry = null; promptOpen = false }
            is SignInStep.SignIn -> {
                if (model.relayUrl != relays[s.relay].agentUrl) expected = null
                model.updateRelayUrl(relays[s.relay].agentUrl); idle(100)
                handsFreeAtLogin = model.sessionState.value.handsFree
                model.login("rider", "secret")
                if (await { model.isLoggedIn && !model.loginBusy }) {
                    loginAt = model.relayUrl
                    // A sign-in answers any request still held, and the relay accepted the new credential.
                    expected = null
                    signedOut -= inUse()
                }
            }
            SignInStep.SignOut -> if (model.isLoggedIn) {
                // Signed in at the relay typed (that is what isLoggedIn says): the session in use ends.
                signedOut += inUse(); expected = null
                retry = null
                model.logout(); idle()
            }
            SignInStep.HandsFreeOn -> if (!model.sessionState.value.handsFree && !model.crash.controller.active) {
                retry = null
                val relay = relayOf(model.relayUrl)
                val before = relay.sessionStarts().size
                model.toggleHandsFree()
                // Hands-free starting answers any request still held.
                if (model.sessionState.value.handsFree) expected = null
                if (model.sessionState.value.handsFree && await { relay.sessionStarts().size > before }) {
                    relay.current!!.send(LoopbackRelay.sessionStarted())
                    await { model.sessionState.value.connection == io.github.henrycooper86.max.agent.ConnectionState.READY }
                    // The relay accepted the pair the session was started with.
                    if (expected?.pair == sessionPair()) expected = null
                    signedOut -= sessionPair()
                }
            }
            SignInStep.HandsFreeOff -> if (model.sessionState.value.handsFree) { model.toggleHandsFree(); idle() }
            is SignInStep.Front -> model.deviceActions.host = if (s.inFront) host else null
            // Another relay, or another token typed: a request for the old credential no longer applies.
            is SignInStep.EditRelay -> { if (model.relayUrl != relays[s.relay].agentUrl) expected = null; model.updateRelayUrl(relays[s.relay].agentUrl) }
            SignInStep.TypeToken -> { expected = null; model.updateAuthToken("op${++tokenSerial}") }
        }
        idle()
        // A crash POST the relay refused is a refusal of its credential (asked for under the same rules).
        while (true) refusal(refusedPosts.poll() ?: break, endsHandsFree = false)
        // The screen: a sign-in request is handed to the view model once no crash screen covers it.
        val phase = model.crash.ui.value.phase
        if (signInRequestDue(model.sessionState.value.authRequired, phase)) {
            val request = session.state.value.signIn!!
            val want = expected
            if (want == null || want.pair != request.refused) violated("I9: sign-in asked for ${request.refused}, expected ${want?.pair}")
            else if (want.endedHandsFree != request.endedHandsFree) violated("I9: the request says it ended hands-free ${request.endedHandsFree}, expected ${want.endedHandsFree}")
            retry = when { request.endedHandsFree -> request.refused; retry == request.refused -> retry; else -> null }
            expected = null
            model.handleAuthRequired(); idle()
            if (!model.showPreferences) violated("I9: the sign-in screen did not open")
            promptOpen = true; reach[0]++
        } else if (!phase.incident && expected != null && !model.sessionState.value.authRequired) violated("I9: no sign-in asked for ${expected!!.pair}")
        if (phase.incident && model.showPreferences) violated("I9: the sign-in screen is open during an incident")
        // The microphone opens after a sign-in only for the request that earned it, in front, at its relay.
        val started = !handsFreeAtLogin && relays.sumOf { it.sessionStarts().size + it.upgrades.size } > startsBefore && s !is SignInStep.HandsFreeOn
        if (loginAt != null) {
            val earned = retry
            val shouldStart = earned != null && AuthClient.sameRelay(earned.url, loginAt) && model.deviceActions.host != null && !handsFreeAtLogin
            if (started != shouldStart) violated("I9: the sign-in ${if (started) "opened" else "did not open"} the microphone (expected ${if (shouldStart) "it" else "not"})")
            if (started) reach[1]++
            retry = null
        } else if (started) violated("I9: hands-free started by $s")
    }

    /** A refusal of [pair]: asked for only while it is the credential in use and the rider did not sign out of it. */
    private fun refusal(pair: CrashRoute, endsHandsFree: Boolean) {
        reach[2]++
        if (pair != inUse() || pair in signedOut) return
        val held = expected
        expected = if (held != null && held.pair == pair && !endsHandsFree) held else Request(pair, endsHandsFree)
    }

    private fun ready() = model.sessionState.value.handsFree &&
        model.sessionState.value.connection == io.github.henrycooper86.max.agent.ConnectionState.READY
}
