package io.github.henrycooper86.max.agent

import android.Manifest
import android.app.Application
import android.content.Context
import android.media.AudioManager
import android.os.Bundle
import android.os.Looper
import android.os.SystemClock
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import io.github.henrycooper86.max.AppLanguageReset
import io.github.henrycooper86.max.crash.CrashPhase
import io.github.henrycooper86.max.crash.CrashPost
import io.github.henrycooper86.max.crash.CrashPostResult
import io.github.henrycooper86.max.crash.CrashSample
import io.github.henrycooper86.max.installAndroidKeyStoreStandIn
import io.github.henrycooper86.max.ui.Str
import io.github.henrycooper86.max.ui.tr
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
import org.robolectric.shadows.ShadowToneGenerator
import java.lang.management.ManagementFactory
import java.lang.management.ThreadMXBean
import java.time.Duration
import java.util.Locale
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

/**
 * A crash line is protected wherever it is said (the "may not know" line is usually said after the incident),
 * and a phone call the rider answers holds the crash lines and the siren until it is over; ringing alone does not.
 */
@RunWith(AndroidJUnit4::class)
@Config(sdk = [35])
class CrashLineProtectionTest {
    @get:Rule val language = AppLanguageReset()

    /**
     * The phone's voice: a line waits in its queue until [begin], is being said until [finishAll], and reports to
     * the session as a real one does. [said] is what was given to it, [begun] what it got to say.
     */
    private class Voice(context: Context) : TextToSpeech(context, null) {
        val said = mutableListOf<String>()
        val cut = mutableListOf<String>()
        val begun = mutableListOf<String>()
        fun begin() { queue.firstOrNull()?.let { begun += it.second; listener?.onStart(it.first) } }
        private val queue = ArrayDeque<Pair<String, String>>()
        private var listener: UtteranceProgressListener? = null
        override fun setOnUtteranceProgressListener(listener: UtteranceProgressListener?): Int { this.listener = listener; return SUCCESS }
        override fun speak(text: CharSequence?, queueMode: Int, params: Bundle?, utteranceId: String?): Int {
            if (queueMode == QUEUE_FLUSH) cutAll()
            queue.addLast(utteranceId.orEmpty() to text.toString()); said += text.toString(); return SUCCESS
        }
        override fun stop(): Int { cutAll(); return SUCCESS }
        override fun setLanguage(loc: Locale?): Int = LANG_AVAILABLE
        val beingSaid: String? get() = queue.firstOrNull()?.second
        /** Ends every line the voice has now; the next one the session gives it as one ends stays with it. */
        fun finishAll() { queue.toList().forEach { queue.removeFirst(); listener?.onDone(it.first) } }
        private fun cutAll() { val gone = queue.toList(); queue.clear(); gone.forEach { cut += it.second; listener?.onStop(it.first, true) } }
    }

    private val app = ApplicationProvider.getApplicationContext<Application>()
    private val audio = app.getSystemService(AudioManager::class.java)
    private val relay = MemoryRelay()
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)
    private lateinit var session: AgentSession
    private val voice = Voice(app)
    private val posts = mutableListOf<Triple<CrashPost, String, (CrashPostResult) -> Unit>>()
    private val looper get() = shadowOf(Looper.getMainLooper())
    private val told get() = tr(Str.CRASH_CANCEL_UNCONFIRMED)
    private val checkIn get() = tr(Str.CRASH_CHECK_SPOKEN)

    @Before fun start() {
        installAndroidKeyStoreStandIn()
        shadowOf(app).grantPermissions(Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.RECORD_AUDIO)
        app.getSharedPreferences("max_crash", Context.MODE_PRIVATE).edit().clear().commit()
        audio.mode = AudioManager.MODE_NORMAL
        connect()
    }

    @After fun end() { audio.mode = AudioManager.MODE_NORMAL; session.shutDownForTest(); looper.idle(); scope.cancel(); looper.idle() }

    private fun connect() {
        val startsSeen = relay.sessionStarts().size
        session = AgentSession(app, scope, navDispatcher = Dispatchers.Main)
        session.socketFactoryForTest = relay
        session.crashPostForTest = { kind, json, _, done -> posts += Triple(kind, json, done) }
        session.crashLocateForTest = { 31.2 to 121.4 }
        session.useVoiceForTest(voice)
        session.start("ws://relay.test/agent", allowSelfSignedTls = false)
        val until = System.nanoTime() + 5_000_000_000L
        while (relay.sessionStarts().size <= startsSeen && System.nanoTime() < until) { looper.idle(); Thread.sleep(1) }
        relay.current!!.sendText(LoopbackRelay.sessionStarted()); looper.idle()
        assertEquals(ConnectionState.READY, session.state.value.connection)
    }

    private fun crash() {
        val t = SystemClock.elapsedRealtimeNanos() / 1e9 - .6
        for ((at, speed) in listOf(0.0 to 25.0, .03 to 25.0, .6 to 0.0)) session.crash.controller.sample(CrashSample(t + at, 5.0, 0.0, speed))
        looper.idle()
    }

    private fun ack(status: String = "notified") {
        val id = relay.events("crash.alert").last().getString("incidentId")
        relay.current!!.send(JSONObject().put("type", "crash.ack").put("incidentId", id).put("status", status)); looper.idle()
    }

    /** Help called, the relay answers on the socket, the rider cancels, and the relay refuses the cancel's body: the "may not know" line is being said. */
    private fun toldLineBeingSaid(begun: Boolean = true) {
        crash(); voice.begin(); voice.finishAll()
        looper.idleFor(Duration.ofSeconds(46)); voice.begin(); voice.finishAll()
        ack(); voice.begin(); voice.finishAll()
        session.crash.controller.cancel(); looper.idle()
        posts.last { it.first == CrashPost.CANCEL }.third(CrashPostResult.Rejected); looper.idle()
        if (begun) voice.begin()
        assertEquals(told, voice.beingSaid)
    }

    @Test fun `a notice line waiting behind another is held for the next incident, not said into it`() {
        toldLineBeingSaid() // notice A is being said and is never finished
        crash() // incident B: its check-in waits behind A
        looper.idleFor(Duration.ofSeconds(46)); ack()
        session.crash.controller.cancel(); looper.idle()
        posts.last { it.first == CrashPost.CANCEL }.third(CrashPostResult.Rejected); looper.idle()
        // B is over: its own lines are hushed and its notice line waits behind A, still being said.
        crash() // incident C: the waiting notice line is held for after it
        voice.finishAll(); looper.idleFor(Duration.ofSeconds(2))
        assertEquals("only A was heard: ${voice.said}", 1, voice.said.count { it == told })
        assertEquals("C's check-in is next", checkIn, voice.said.last())
        val held = AgentSession::class.java.getDeclaredField("heldForIncident").apply { isAccessible = true }.get(session) as List<*>
        assertEquals("B's notice line is kept for after the incident", 1, held.size)
        session.crash.controller.cancel(); looper.idle()
    }

    @Test fun `a call that starts as one line ends holds the next, before any watch tick`() {
        crash()
        looper.idleFor(Duration.ofSeconds(46)) // the alert has gone out; further lines wait behind the check-in
        voice.begin() // the check-in is being said
        ack()
        val before = voice.said.size
        audio.mode = AudioManager.MODE_IN_CALL
        // The voice reports the check-in done before the next watch tick learns of the call.
        voice.finishAll(); looper.idle()
        assertEquals("nothing starts into the call: ${voice.said}", before, voice.said.size)
        looper.idleFor(Duration.ofSeconds(1))
        assertEquals(before, voice.said.size)
        audio.mode = AudioManager.MODE_NORMAL
        looper.idleFor(Duration.ofSeconds(1))
        assertEquals("a held line is said once the call is over", before + 1, voice.said.size)
        session.crash.controller.cancel(); looper.idle()
    }

    @Test fun `a hazard alert after the incident does not cut the line said for it`() {
        toldLineBeingSaid()
        relay.current!!.send(JSONObject().put("type", "hazard.alert").put("threat", "pedestrian_ahead").put("direction", "front")
            .put("severity", "high").put("label", "行人").put("message", "前方有行人横穿，立即减速！").put("advice", "收油轻刹，准备停车。"))
        looper.idle()
        assertTrue("cut: ${voice.cut}", told !in voice.cut)
        assertEquals("nothing said over it", told, voice.said.last())
        val warnings = AgentSession::class.java.getDeclaredField("warningPlayer").apply { isAccessible = true }.get(session) as PcmPlayer
        assertEquals("no warning clip over it", 0L, warnings.playbackDiagnostics().totalQueuedSamples)
        // Once it is said, the same alert plays its clip.
        voice.finishAll()
        relay.current!!.send(JSONObject().put("type", "hazard.alert").put("threat", "pedestrian_ahead").put("direction", "front")
            .put("severity", "high").put("label", "行人").put("message", "前方有行人横穿，立即减速！").put("advice", "收油轻刹，准备停车。"))
        looper.idle()
        assertTrue("the clip plays", warnings.playbackDiagnostics().totalQueuedSamples > 0)
    }

    @Test fun `the assistant's reply after the incident neither cuts nor plays over the line said for it`() {
        toldLineBeingSaid()
        relay.current!!.send(JSONObject().put("type", "transcript").put("turnId", "a1").put("deliveryId", "d1")
            .put("speaker", "agent").put("text", "好的，没事就好").put("final", true))
        relay.current!!.sendBinary(ByteArray(3200) { (it % 50).toByte() })
        looper.idle()
        assertTrue("cut: ${voice.cut}", told !in voice.cut)
        assertEquals("nothing said over it", told, voice.said.last())
        val player = AgentSession::class.java.getDeclaredField("player").apply { isAccessible = true }.get(session) as PcmPlayer
        assertEquals("the reply's audio is not played over it", 0L, player.playbackDiagnostics().totalQueuedSamples)
        // Once it is said, the assistant is heard again.
        voice.finishAll()
        relay.current!!.send(JSONObject().put("type", "transcript").put("turnId", "a2").put("deliveryId", "d2")
            .put("speaker", "agent").put("text", "还有什么需要").put("final", true))
        looper.idle()
        assertEquals("还有什么需要", voice.said.last())
    }

    @Test fun `an answered call holds the crash lines and the siren, and they go on after it`() {
        crash()
        assertEquals(checkIn, voice.beingSaid)
        audio.mode = AudioManager.MODE_IN_CALL
        looper.idleFor(Duration.ofSeconds(1))
        assertEquals("the call stops the check-in line", listOf(checkIn), voice.cut)
        ShadowToneGenerator.reset()
        looper.idleFor(Duration.ofSeconds(46))
        assertEquals("the countdown runs on", CrashPhase.ESCALATED, session.crash.ui.value.phase)
        assertEquals("no siren during the call", 0, ShadowToneGenerator.getPlayedTones().size)
        ack()
        assertEquals("nothing said into the call", listOf(checkIn), voice.said)
        audio.mode = AudioManager.MODE_NORMAL
        looper.idleFor(Duration.ofSeconds(1))
        assertEquals("the check-in again", checkIn, voice.beingSaid)
        voice.finishAll(); looper.idle()
        assertEquals("then the relay's line, each once", listOf(checkIn, checkIn, tr(Str.CRASH_NOTIFIED)), voice.said)
        voice.finishAll()
        ShadowToneGenerator.reset()
        looper.idleFor(Duration.ofSeconds(3))
        assertTrue("the siren is back", ShadowToneGenerator.getPlayedTones().isNotEmpty())
        session.crash.controller.cancel(); looper.idle()
    }

    @Test fun `a call that ends after the rider cancelled says nothing of the incident`() {
        crash()
        audio.mode = AudioManager.MODE_IN_CALL
        looper.idleFor(Duration.ofSeconds(1))
        session.crash.controller.cancel(); looper.idle()
        audio.mode = AudioManager.MODE_NORMAL
        looper.idleFor(Duration.ofSeconds(1))
        assertEquals(listOf(checkIn), voice.said)
    }

    @Test fun `a phone that only rings cuts nothing and silences nothing`() {
        crash()
        audio.mode = AudioManager.MODE_RINGTONE
        looper.idleFor(Duration.ofSeconds(1))
        assertTrue("cut: ${voice.cut}", voice.cut.isEmpty())
        assertEquals(checkIn, voice.beingSaid)
        voice.finishAll()
        ShadowToneGenerator.reset()
        looper.idleFor(Duration.ofSeconds(16))
        assertTrue("the siren sounds through the ringing", ShadowToneGenerator.getPlayedTones().isNotEmpty())
        session.crash.controller.cancel(); looper.idle()
    }

    /**
     * A call in another app over the internet puts the phone in the communication mode too. Once hands-free has
     * ended, that mode is no longer Max's own, and the call is seen like a cellular one.
     */
    @Test fun `a call in another app, with hands-free off, holds the crash lines and the siren`() {
        crash()
        assertEquals(checkIn, voice.beingSaid)
        session.stop(); looper.idle()
        assertFalse(session.state.value.handsFree)
        audio.mode = AudioManager.MODE_IN_COMMUNICATION
        looper.idleFor(Duration.ofSeconds(1))
        assertEquals("the call stops the check-in line", listOf(checkIn), voice.cut)
        ShadowToneGenerator.reset()
        looper.idleFor(Duration.ofSeconds(46))
        assertEquals("the countdown runs on", CrashPhase.ESCALATED, session.crash.ui.value.phase)
        assertEquals("no siren during the call", 0, ShadowToneGenerator.getPlayedTones().size)
        audio.mode = AudioManager.MODE_NORMAL
        looper.idleFor(Duration.ofSeconds(1))
        assertEquals("said once the call is over", listOf(checkIn, checkIn), voice.said)
        ShadowToneGenerator.reset()
        looper.idleFor(Duration.ofSeconds(3))
        assertTrue("the siren is back", ShadowToneGenerator.getPlayedTones().isNotEmpty())
        session.crash.controller.cancel(); looper.idle()
    }

    /** The same mode with hands-free on is Max's own voice, not a call: nothing is cut or silenced. */
    @Test fun `the communication mode of Max's own voice is not a call`() {
        crash()
        assertEquals("hands-free has the phone in its communication mode", AudioManager.MODE_IN_COMMUNICATION, audio.mode)
        assertEquals(checkIn, voice.beingSaid)
        looper.idleFor(Duration.ofSeconds(1))
        assertTrue("cut: ${voice.cut}", voice.cut.isEmpty())
        voice.finishAll()
        ShadowToneGenerator.reset()
        looper.idleFor(Duration.ofSeconds(16))
        assertTrue("the siren sounds", ShadowToneGenerator.getPlayedTones().isNotEmpty())
        session.crash.controller.cancel(); looper.idle()
    }

    /**
     * The "may not know" line of an earlier incident is given to the voice, and a new crash comes before the voice
     * has begun it: nothing of it is heard over the new incident. It is said once that incident is over, if its
     * notice is still up. One the voice has already begun is left to finish, and the check-in waits behind it.
     */
    @Test fun `a line of an earlier incident not yet begun is not said over a new incident`() {
        toldLineBeingSaid(begun = false)
        crash()
        assertEquals("the check-in is what the voice has", checkIn, voice.beingSaid)
        voice.begin(); voice.finishAll()
        assertEquals("the earlier line was not begun over the new incident", checkIn, voice.begun.last())
        assertFalse(told in voice.begun)
        session.crash.controller.cancel(); looper.idle()
        assertEquals("said once the incident is over", told, voice.beingSaid)
        voice.begin()
        assertEquals("and only then", 1, voice.begun.count { it == told })
        voice.finishAll()

        // Begun already: it is not cut, and the check-in waits for it.
        toldLineBeingSaid()
        assertEquals(2, voice.begun.count { it == told })
        crash()
        assertEquals("nothing cuts a line already begun", told, voice.beingSaid)
        voice.finishAll(); looper.idle()
        assertEquals(checkIn, voice.beingSaid)
        voice.begin(); voice.finishAll()
        session.crash.controller.cancel(); looper.idle()
        assertEquals("said once, before", 2, voice.begun.count { it == told })
    }

    @Test fun `the line said after an incident waits out a call and is said after it while its notice is up`() {
        toldLineBeingSaid()
        audio.mode = AudioManager.MODE_IN_CALL
        looper.idleFor(Duration.ofSeconds(1))
        assertTrue(told in voice.cut)
        audio.mode = AudioManager.MODE_NORMAL
        looper.idleFor(Duration.ofSeconds(1))
        assertEquals(told, voice.beingSaid)
        voice.finishAll()
    }

    @Test fun `the line said after an incident is not said after a call once its notice is put away`() {
        toldLineBeingSaid()
        audio.mode = AudioManager.MODE_IN_CALL
        looper.idleFor(Duration.ofSeconds(1))
        session.crash.controller.dismissNotice(); looper.idle()
        val said = voice.said.size
        audio.mode = AudioManager.MODE_NORMAL
        looper.idleFor(Duration.ofSeconds(1))
        assertEquals("nothing said: ${voice.said.drop(said)}", said, voice.said.size)
    }
    /**
     * A "may not know" line that comes due while a later incident is open belongs to its notice, not to that
     * incident: nothing of it is heard over the incident, calling the incident off does not drop it, and it is
     * said once no incident is open, while its notice is still up.
     */
    @Test fun `a line that comes due during a later incident is said after it, not dropped with it`() {
        crash(); voice.begin(); voice.finishAll()
        looper.idleFor(Duration.ofSeconds(46)); voice.begin(); voice.finishAll()
        ack(); voice.begin(); voice.finishAll()
        session.crash.controller.cancel(); looper.idle()
        crash()
        assertEquals(checkIn, voice.beingSaid)
        voice.begin(); voice.finishAll()
        posts.last { it.first == CrashPost.CANCEL }.third(CrashPostResult.Rejected); looper.idle()
        assertTrue("not said over the new incident: ${voice.begun}", told !in voice.begun)
        session.crash.controller.cancel(); looper.idle()
        assertEquals("said once no incident is open", told, voice.beingSaid)
        voice.begin(); voice.finishAll()
        assertEquals("said once", 1, voice.begun.count { it == told })
    }

    /** A "may not know" line a call is holding is not said into an incident that starts during that call. */
    @Test fun `a line held for a call is not said into an incident that starts during the call`() {
        toldLineBeingSaid()
        audio.mode = AudioManager.MODE_IN_CALL
        looper.idleFor(Duration.ofSeconds(1))
        assertTrue(told in voice.cut)
        crash()
        audio.mode = AudioManager.MODE_NORMAL
        looper.idleFor(Duration.ofSeconds(1))
        assertEquals("the new incident's check-in, not the earlier line", checkIn, voice.beingSaid)
        voice.begin(); voice.finishAll(); looper.idle()
        assertEquals("the earlier line was said only before the call", 1, voice.begun.count { it == told })
        session.crash.controller.cancel(); looper.idle()
        assertEquals("it is said once no incident is open", told, voice.beingSaid)
        voice.begin(); voice.finishAll()
    }

    /** A voice that never finishes a line loses that line only: what waited behind it is said next. */
    @Test fun `a voice that never finishes a line loses only that line, and the next is said`() {
        crash()
        looper.idleFor(Duration.ofSeconds(46))
        ack()
        assertEquals("the answer waits behind the check-in", checkIn, voice.said.last())
        looper.idleFor(Duration.ofSeconds(61))
        assertEquals("the answer is said once the check-in is given up", tr(Str.CRASH_NOTIFIED), voice.said.last())
        voice.finishAll()
        session.crash.controller.cancel(); looper.idle()
    }

    /** The phone's voice reports a line done; one whose report never comes counts as finished a minute after it began, so nothing waits for it for good. */
    @Test fun `a line the voice never reports done protects the app's speech for a minute, not for good`() {
        toldLineBeingSaid()
        looper.idleFor(Duration.ofSeconds(59))
        relay.current!!.send(JSONObject().put("type", "transcript").put("turnId", "a1").put("deliveryId", "d1")
            .put("speaker", "agent").put("text", "好的，没事就好").put("final", true))
        looper.idle()
        assertEquals("nothing said over it", told, voice.said.last())
        looper.idleFor(Duration.ofSeconds(2))
        relay.current!!.send(JSONObject().put("type", "transcript").put("turnId", "a2").put("deliveryId", "d2")
            .put("speaker", "agent").put("text", "还有什么需要").put("final", true))
        looper.idle()
        assertEquals("the assistant is heard again", "还有什么需要", voice.said.last())
    }

    /**
     * Assistant audio that passes its check just as a crash line begins is stopped by that line's start,
     * never played over it: the check and the play are one step under the gate the start takes too.
     */
    @Test fun `assistant audio passing its check as a crash line begins is stopped, never played over it`() {
        val gate = AgentSession::class.java.getDeclaredField("speechGate").apply { isAccessible = true }.get(session)
        val checked = CountDownLatch(1); val go = CountDownLatch(1)
        val lineBegan = java.util.concurrent.atomic.AtomicBoolean(false)
        val played = java.util.concurrent.atomic.AtomicBoolean(false); var stoppedByTheLine = false
        // The reply's audio: past its check, about to be played.
        val audio = thread { playAgentAudio(gate, muted = { checked.countDown(); go.await(5, TimeUnit.SECONDS); false }, play = { played.set(true) }) }
        assertTrue(checked.await(5, TimeUnit.SECONDS))
        // A crash line begins meanwhile: its start takes the gate, marks the line and stops what was played before it.
        val line = thread { synchronized(gate) { lineBegan.set(true); stoppedByTheLine = played.get() } }
        // The line's start has either happened already or is waiting for the gate; the audio goes on only once one of
        // those is so.
        await(line, Thread.State.BLOCKED, Thread.State.TERMINATED)
        go.countDown(); audio.join(5000); line.join(5000)
        assertTrue(played.get()); assertTrue("the audio played just before the line is stopped by its start", stoppedByTheLine)
        // With the line begun, nothing of the assistant is played at all.
        playAgentAudio(gate, muted = { lineBegan.get() }, play = { played.set(false) })
        assertTrue("not played over the line", played.get())
    }

    /**
     * A crash line that begins while the reply's audio holds the gate waits there: the app's own line start and the
     * reply's audio run under one gate, so the line stops what was played before it and nothing is played over it.
     */
    @Test fun `a crash line that begins while the reply's audio is under way waits for the gate`() {
        val gate = AgentSession::class.java.getDeclaredField("speechGate").apply { isAccessible = true }.get(session)
        val holding = CountDownLatch(1); val release = CountDownLatch(1)
        // The reply's audio: past its check and playing, holding the gate.
        val audio = thread { playAgentAudio(gate, muted = { holding.countDown(); release.await(5, TimeUnit.SECONDS); false }, play = {}) }
        assertTrue(holding.await(5, TimeUnit.SECONDS))
        // The crash comes on the main thread, as it does in the app. A helper lets the audio go once the line's start
        // is found waiting for the gate the audio holds, or gives up after five seconds.
        val main = Thread.currentThread(); val threads: ThreadMXBean = ManagementFactory.getThreadMXBean()
        var waitedForTheAudio = false
        val helper = thread {
            val until = System.nanoTime() + 5_000_000_000L
            while (!waitedForTheAudio && System.nanoTime() < until) {
                waitedForTheAudio = threads.getThreadInfo(main.id)?.lockOwnerId == audio.id
                Thread.sleep(1)
            }
            release.countDown()
        }
        crash(); looper.idle()
        helper.join(5000); audio.join(5000)
        assertTrue("the line's start waited for the audio", waitedForTheAudio)
        assertEquals("and the line is said once the audio is done", checkIn, voice.said.last())
    }

/** Waits until [thread] is in one of [states]; fails the test if neither comes within five seconds. */
private fun await(thread: Thread, vararg states: Thread.State) {
    val until = System.nanoTime() + 5_000_000_000L
    while (thread.state !in states && System.nanoTime() < until) Thread.sleep(1)
    assertTrue("the thread is ${thread.state} after five seconds", thread.state in states)
}
}
