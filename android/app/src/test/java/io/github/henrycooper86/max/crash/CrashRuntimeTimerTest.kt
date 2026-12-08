package io.github.henrycooper86.max.crash

import android.os.Looper
import android.os.SystemClock
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowPowerManager
import java.time.Duration

/** The runtime's timer on the device's clock: long sleeps with only cancels left, cut short by anything new. */
@RunWith(AndroidJUnit4::class)
@Config(sdk = [35])
class CrashRuntimeTimerTest {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val route = CrashRoute("wss://a.example/agent", "tA")
    private val posts = mutableListOf<Triple<CrashPost, String, (CrashPostResult) -> Unit>>()
    /** How often the runtime let the process go. */
    private var released = 0
    private val runtime = CrashRuntime(ApplicationProvider.getApplicationContext(), scope, speed = { null },
        locate = { null }, speak = {}, send = { _, _ -> false }, post = { kind, json, _, done -> posts.add(Triple(kind, json, done)) },
        route = { route }, resolved = {}, released = { released++ })
    private val wakeLock = ShadowPowerManager.getLatestWakeLock()!!

    @After fun stop() = scope.cancel()

    private fun idle(ms: Long) = shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(ms))
    private fun nowS() = SystemClock.elapsedRealtimeNanos() / 1e9
    private fun crash() {
        val t = nowS()
        runtime.controller.sample(CrashSample(t, 5.0, 0.0, 25.0)); runtime.controller.sample(CrashSample(t + .03, 5.0, 0.0, 25.0))
        idle(600); runtime.controller.sample(CrashSample(nowS(), 5.0, 0.0, 0.0))
    }
    private fun cancelPosts() = posts.filter { it.first == CrashPost.CANCEL }

    @Test
    fun `a crash while the timer sleeps on a cancel counts down on time`() {
        runtime.arm(); crash(); assertEquals(CrashPhase.CHECK_IN, runtime.ui.value.phase)
        idle(46_000); assertEquals(CrashPhase.ESCALATED, runtime.ui.value.phase)
        assertTrue("the alert went out", posts.any { it.first == CrashPost.ALERT })
        runtime.controller.cancel(); runtime.sessionEnded()
        // The relay never takes the cancel; its retries spread out to one every 30 s.
        repeat(120) { if (cancelPosts().size < 7) { cancelPosts().last().third(CrashPostResult.Retry); idle(1_000) } }
        assertTrue("the cancel is retried: ${cancelPosts().size}", cancelPosts().size >= 7)
        idle(1_000)
        assertTrue(runtime.controller.cancelling)

        // Just into a 30 s sleep, the next ride arms the monitor and the rider crashes.
        runtime.arm(); crash()
        assertEquals(CrashPhase.CHECK_IN, runtime.ui.value.phase)
        val countdown = runtime.ui.value.remaining
        idle(2_000)
        assertTrue("the check-in counts down", runtime.ui.value.remaining <= countdown - 1)
        idle(13_500)
        assertEquals("the alarm sounds when the check-in runs out", CrashPhase.ALARM, runtime.ui.value.phase)
    }

    /** Answers every POST still waiting with [answer]. */
    private fun answerAll(answer: CrashPostResult) {
        val waiting = posts.filter { it !in answered }
        answered += waiting
        waiting.forEach { it.third(answer) }
    }
    private val answered = mutableSetOf<Triple<CrashPost, String, (CrashPostResult) -> Unit>>()

    /**
     * The CPU is held from the crash until the last cancel settles, longer than one 10-minute hold:
     * a 12-minute incident whose alert is never answered, then a cancel retried until its give-up.
     */
    @Test
    fun `the wake lock never lapses while an incident or a cancel needs it`() {
        runtime.arm(); crash()
        val start = nowS()
        var cancelled = false
        while (nowS() - start < 25 * 60) {
            if (!cancelled && nowS() - start >= 12 * 60) { runtime.controller.cancel(); runtime.sessionEnded(); cancelled = true }
            answerAll(CrashPostResult.Retry)
            idle(1_000)
            if (runtime.keepsAlive) assertTrue("held at ${(nowS() - start).toInt()} s", wakeLock.isHeld)
        }
        assertTrue("the cancel was retried", cancelPosts().size > 10)
        assertFalse("given up", runtime.controller.cancelling)
        assertFalse("let go once everything settled", wakeLock.isHeld)
        assertEquals(1, released)
    }

    /** The last cancel taken while the timer sleeps: the CPU and the voice service go at once, not at the next wake. */
    @Test
    fun `the process is let go as soon as the last cancel is taken`() {
        runtime.arm(); crash()
        idle(46_000)
        posts.single { it.first == CrashPost.ALERT }.let { alert ->
            answered += alert
            alert.third(CrashPostResult.Acked(org.json.JSONObject(alert.second).getString("incidentId"), "notified", null))
        }
        runtime.controller.cancel(); runtime.sessionEnded()
        // Retries spread out to one every 30 s; the timer is asleep in such a wait.
        repeat(120) { if (cancelPosts().size < 7) { answerAll(CrashPostResult.Retry); idle(1_000) } }
        assertTrue("the cancel is retried: ${cancelPosts().size}", cancelPosts().size >= 7)
        idle(1_000)
        assertTrue(wakeLock.isHeld); assertEquals(0, released)
        answerAll(CrashPostResult.Taken)
        idle(10)
        assertFalse("the CPU is let go", wakeLock.isHeld)
        assertEquals("and the service", 1, released)
    }

    /** With only a cancel left, the timer sleeps until it is due: it goes on time, and not before. */
    @Test
    fun `a waiting cancel is sent again when it is due and not before`() {
        runtime.arm(); crash()
        idle(46_000)
        answerAll(CrashPostResult.Acked(runtime.controller.incidentId!!, "notified", null))
        runtime.controller.cancel(); runtime.sessionEnded()
        repeat(120) { if (cancelPosts().size < 7) { answerAll(CrashPostResult.Retry); idle(1_000) } }
        assertTrue("the cancel is retried: ${cancelPosts().size}", cancelPosts().size >= 7)
        answerAll(CrashPostResult.Retry)
        val sent = cancelPosts().size
        val due = runtime.controller.nextCancelDueInS()!!
        assertTrue("a 30 s wait: $due", due > 25)
        idle(((due - 0.5) * 1000).toLong())
        assertEquals("not before it is due", sent, cancelPosts().size)
        idle(1_000)
        assertEquals("on time", sent + 1, cancelPosts().size)
    }

    /**
     * Called off before the relay answered, its cancel refused: dropped, and the process let go. The
     * alert's answer comes after all: the cancel is owed again, so the timer, the CPU and the retries
     * come back with it, and the process is let go again only once it lands.
     */
    @Test
    fun `a cancel owed again after everything was let go runs its timer again`() {
        runtime.arm(); crash()
        idle(46_000)
        val alert = posts.single { it.first == CrashPost.ALERT }
        answered += alert
        runtime.controller.cancel(); runtime.sessionEnded()
        answerAll(CrashPostResult.Unauthorized)
        idle(1_000)
        assertFalse(runtime.controller.cancelling); assertFalse(wakeLock.isHeld); assertEquals(1, released)
        assertEquals("no timer left", Duration.ZERO, shadowOf(Looper.getMainLooper()).nextScheduledTaskTime)

        alert.third(CrashPostResult.Acked(org.json.JSONObject(alert.second).getString("incidentId"), "notified", null))
        // A credential the relay accepts again: the cancel goes with it, on the timer's cadence.
        runtime.controller.credentialAccepted(CrashRoute("", ""))
        idle(1_000)
        assertTrue(wakeLock.isHeld); assertTrue(runtime.controller.cancelling)
        val sent = cancelPosts().size
        answerAll(CrashPostResult.Retry); idle(2_500)
        assertTrue("tried again by the timer alone", cancelPosts().size > sent)
        assertEquals(1, released)
        answerAll(CrashPostResult.Taken); idle(10)
        assertFalse(wakeLock.isHeld); assertEquals(2, released)
    }

    /**
     * A cancel owed when the app is killed: the next launch shows the notice at once, holds the CPU,
     * runs its timer and sends the cancel with the credential it has for that relay, and lets go once
     * it lands.
     */
    @Test
    fun `an owed cancel is sent again by the next launch`() {
        runtime.arm(); crash()
        idle(46_000)
        val id = runtime.controller.incidentId!!
        answerAll(CrashPostResult.Acked(id, "notified", null))
        runtime.controller.cancel(); runtime.sessionEnded()
        idle(100)
        scope.cancel(); idle(100)
        posts.clear(); answered.clear()

        val again = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
        try {
            val next = CrashRuntime(ApplicationProvider.getApplicationContext(), again, speed = { null },
                locate = { null }, speak = {}, send = { _, _ -> false }, post = { kind, json, _, done -> posts.add(Triple(kind, json, done)) },
                // Signed in at the alert's relay: a cancel brought back never goes with no credential.
                route = { route }, resolved = {}, released = { released++ })
            val lock = ShadowPowerManager.getLatestWakeLock()!!
            idle(10)
            assertEquals("the notice shows at once", io.github.henrycooper86.max.ui.tr(io.github.henrycooper86.max.ui.Str.CRASH_CANCEL_UNCONFIRMED), next.ui.value.notice)
            assertTrue(lock.isHeld)
            idle(1_000)
            assertEquals(id, org.json.JSONObject(cancelPosts().single().second).getString("incidentId"))
            answerAll(CrashPostResult.Retry); idle(2_500)
            assertTrue("tried again by its timer", cancelPosts().size > 1)
            answerAll(CrashPostResult.Taken); idle(10)
            assertEquals(null, next.ui.value.notice); assertFalse(lock.isHeld)
        } finally { again.cancel() }
    }

    /** An owed cancel is on disk before the store returns: a process killed right after still has it. */
    @Test
    fun `an owed cancel is written through, not queued`() {
        val calls = mutableListOf<String>()
        lateinit var editor: android.content.SharedPreferences.Editor
        editor = java.lang.reflect.Proxy.newProxyInstance(javaClass.classLoader, arrayOf(android.content.SharedPreferences.Editor::class.java)) { _, method, _ ->
            calls += method.name
            when (method.returnType) { java.lang.Boolean.TYPE -> true; android.content.SharedPreferences.Editor::class.java -> editor; else -> null }
        } as android.content.SharedPreferences.Editor
        val prefs = java.lang.reflect.Proxy.newProxyInstance(javaClass.classLoader, arrayOf(android.content.SharedPreferences::class.java)) { _, method, _ ->
            if (method.name == "edit") editor else null
        } as android.content.SharedPreferences
        assertTrue(storeOwedCancels(prefs, listOf(OwedCancel("i1", "wss://a.example/agent", 1L, 2L))))
        assertEquals(listOf("putString", "commit"), calls)
    }
}
