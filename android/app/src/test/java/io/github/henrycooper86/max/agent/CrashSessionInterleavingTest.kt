package io.github.henrycooper86.max.agent

import android.Manifest
import android.app.Application
import android.content.Context
import android.content.Intent
import android.location.Location
import android.location.LocationManager
import android.media.AudioManager
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import io.github.henrycooper86.max.AppLanguageReset
import io.github.henrycooper86.max.actions.DeviceActivityHost
import io.github.henrycooper86.max.crash.CrashPost
import io.github.henrycooper86.max.crash.CrashPostResult
import io.github.henrycooper86.max.crash.CrashRoute
import io.github.henrycooper86.max.crash.CrashSample
import io.github.henrycooper86.max.crash.incident
import io.github.henrycooper86.max.installAndroidKeyStoreStandIn
import io.github.henrycooper86.max.seriesStart
import io.github.henrycooper86.max.shrink
import io.github.henrycooper86.max.ui.AppLanguage
import io.github.henrycooper86.max.ui.Localization
import io.github.henrycooper86.max.ui.Str
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import org.json.JSONObject
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowToneGenerator
import java.time.Duration
import java.util.Locale
import kotlin.random.Random

/**
 * What the incident does to the rest of a real [AgentSession] (rules D5, D7, D8 and D9; invariants I4, I5,
 * I7, I10 and I11), under random orderings: the relay's statuses, the assistant's audio and transcripts, the
 * rider's speech and the phone's own lines heard back (in either language), hazard alerts, device commands
 * (and a route search answering late), the relay's answer to the alert, crash POSTs answered any way
 * (taken, answered, refused for good, refused credential, no answer), the relay refusing the credential,
 * phone calls (ringing, answered, over), the relay address changing, hands-free ending and starting again,
 * and time running past a cancel's 10 minutes, all around crashes.
 *
 * Everything runs on the main thread's fake clock through the session's own wiring: the relay's sockets are
 * kept in memory ([MemoryRelay]) and tagged with the relay and credential they were opened for, crash POSTs
 * are kept by the test until it answers them, navigation runs on the main thread, the phone's call state is
 * the audio mode, and the phone's voice is a fake engine that reports to the session as a real one does and
 * keeps each line "being said" until the step that finishes it (or 50 s, the longest a line runs). The
 * verdict comes from what those fakes and the screen recorded, judged by this test's own model (when the
 * incident is open, which replies call it off, which commands it refuses, which relay each incident is bound to).
 *
 * A fixed list of seeds runs in the normal suite; `MAX_CRASH_SESSION_SEQUENCES=<n>` runs n (after the first
 * `MAX_CRASH_SEQUENCES_FROM`), `MAX_CRASH_SEED=<seed>` one, and `MAX_CRASH_MINIMISE=1` shrinks a failure to a regression test.
 */
@RunWith(AndroidJUnit4::class)
@Config(sdk = [35])
class CrashSessionInterleavingTest {
    @get:Rule val language = AppLanguageReset()

    @Before
    fun start() {
        installAndroidKeyStoreStandIn()
        val app = ApplicationProvider.getApplicationContext<Application>()
        shadowOf(app).grantPermissions(Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.RECORD_AUDIO)
    }

    @Test
    fun `random interleavings keep the incident's voice and its commands`() {
        val count = System.getenv("MAX_CRASH_SESSION_SEQUENCES")?.toIntOrNull()
        val seeds = System.getenv("MAX_CRASH_SEED")?.toLongOrNull()?.let { listOf(it) }
            ?: if (count != null) (1..count).map { (it + seriesStart()) * 6007L } else FIXED_SEEDS
        val started = System.nanoTime()
        var commands = 0
        val reach = IntArray(REACH.size)
        val sequencesReaching = IntArray(REACH.size)
        for (seed in seeds) {
            val steps = generate(Random(seed))
            val world = SessionWorld()
            val failure = world.run(steps)
            commands += world.commandCount
            world.reach.forEachIndexed { i, n -> reach[i] += n; if (n > 0) sequencesReaching[i]++ }
            if (failure != null) {
                val shown = if (System.getenv("MAX_CRASH_MINIMISE") == "1")
                    shrink(steps) { SessionWorld().run(it)?.substringBefore(':') == failure.substringBefore(':') } else steps
                fail("seed $seed: $failure\nsteps:\n${shown.joinToString(",\n") { "SessionStep.$it" }}")
            }
        }
        println("crash session: ${seeds.size} sequences, $commands commands, in ${"%.1f".format((System.nanoTime() - started) / 1e9)} s; " +
            REACH.indices.joinToString { "${REACH[it]} ${reach[it]} (${sequencesReaching[it]} sequences)" })
        // What the default run must keep reaching, so a generator that stopped reaching it shows.
        if (seeds.size >= 100) for (i in MUST_REACH) assertTrue("only ${sequencesReaching[i]} of ${seeds.size} sequences reached: ${REACH[i]}",
            sequencesReaching[i] * 20 >= seeds.size)
    }

    private fun holds(vararg steps: SessionStep) {
        val failure = SessionWorld().run(steps.toList())
        assertTrue(failure ?: "", failure == null)
    }

    /** A route search still out when the check-in begins: its route arriving later is shown nowhere, and the start is answered once. */
    @Test
    fun `a route arriving after the check-in commits nothing`() = holds(
        SessionStep.Command("navigation.start"), SessionStep.Fix, SessionStep.Crash, SessionStep.RouteArrives, SessionStep.Wait(2.0),
    )

    /** The relay's statuses, the assistant's speech, a failed command and a ringing phone do not cut the check-in line. */
    @Test
    fun `nothing but a cancel or an answered call cuts the check-in line`() = holds(
        SessionStep.Crash, SessionStep.Status("hearing"), SessionStep.Status("speaking"), SessionStep.AgentAudio,
        SessionStep.AgentSays(final = true), SessionStep.Command("music.play"), SessionStep.Hazard, SessionStep.FocusTaken,
        SessionStep.RiderSays("我没事或点一下屏幕", final = true), SessionStep.Call(PhoneCall.RINGING), SessionStep.Call(PhoneCall.ENDED),
        SessionStep.HandsFreeStop, SessionStep.LineEnds,
    )

    /** A gallery request the screen has not taken when the check-in begins is withdrawn, so it never opens after the incident. */
    @Test
    fun `a gallery request waiting at the check-in is withdrawn`() = holds(
        SessionStep.Command("gallery.open"), SessionStep.Crash, SessionStep.CancelTap,
    )

    /** The relay's answer while the check-in line is still being said waits behind it. */
    @Test
    fun `the answer line waits for the check-in line`() = holds(
        SessionStep.Crash, SessionStep.Wait(46.0), SessionStep.RelayAck("notified"), SessionStep.LineEnds, SessionStep.LineEnds,
    )

    /** The check-in line, heard back by the microphone whole or in part, does not call the incident off. */
    @Test
    fun `the check-in line heard back does not call the incident off`() = holds(
        SessionStep.Crash, SessionStep.HearBack(0, 0), SessionStep.HearBack(0, 1), SessionStep.HearBack(0, 2), SessionStep.Wait(2.0),
    )

    /** The "may not know" line, said after the incident, is not cut or talked over by what the relay sends next. */
    @Test
    fun `the line said after an incident is said to its end`() = holds(
        SessionStep.Crash, SessionStep.Wait(46.0), SessionStep.LineEnds, SessionStep.RelayAck("notified"), SessionStep.LineEnds,
        SessionStep.CancelTap, SessionStep.PostAnswer(0, PostReply.BAD_REQUEST), SessionStep.Hazard, SessionStep.AgentSays(final = true),
        SessionStep.AgentAudio, SessionStep.Status("hearing"), SessionStep.LineEnds, SessionStep.AgentSays(final = true),
    )

    /** The relay refused the credential, the rider cancels: the "may not know" line comes with the cancel, and the cancel does not cut it. */
    @Test
    fun `the line a cancel brings is not cut by that cancel`() = holds(
        SessionStep.Crash, SessionStep.Wait(46.0), SessionStep.RelayAck("notified"), SessionStep.RelayRefuses, SessionStep.CancelTap,
        SessionStep.Wait(2.0),
    )

    /** An answered call holds the check-in line and the siren; both come back after it while the incident is open. */
    @Test
    fun `a call holds the crash lines and the siren until it is over`() = holds(
        SessionStep.Crash, SessionStep.Call(PhoneCall.OFF_HOOK), SessionStep.Wait(16.0), SessionStep.Wait(31.0), SessionStep.RelayAck("notified"),
        SessionStep.Call(PhoneCall.ENDED), SessionStep.Wait(2.0),
    )

    /** The "may not know" line said long after the incident, hands-free off: a call answered over it still stops it. */
    @Test
    fun `a call stops the line said after an incident whenever it comes`() = holds(
        SessionStep.Crash, SessionStep.Wait(46.0), SessionStep.RelayAck("notified"), SessionStep.CancelTap, SessionStep.HandsFreeStop,
        SessionStep.Wait(46.0), SessionStep.PostAnswer(99, PostReply.BAD_REQUEST), SessionStep.Call(PhoneCall.OFF_HOOK), SessionStep.Call(PhoneCall.ENDED),
    )

    /** Hands-free started during a call and ended after it: the siren of a later alarm is not silenced as if the call were back. */
    @Test
    fun `a session started during a call leaves no call behind it`() = holds(
        SessionStep.Call(PhoneCall.OFF_HOOK), SessionStep.RelayRefuses, SessionStep.HandsFreeStart, SessionStep.Crash, SessionStep.Call(PhoneCall.ENDED),
        SessionStep.Wait(31.0), SessionStep.LineEnds, SessionStep.RelayRefuses, SessionStep.Wait(8.0),
    )

    /** The "may not know" line cut by a call during a later incident is not said after it once its cancel has landed. */
    @Test
    fun `a line cut by a call stands or falls by its own incident`() = holds(
        SessionStep.Crash, SessionStep.Wait(46.0), SessionStep.RelayAck("notified"), SessionStep.CancelTap, SessionStep.Wait(620.0),
        SessionStep.PostAnswer(1, PostReply.TAKEN), SessionStep.Crash, SessionStep.Call(PhoneCall.OFF_HOOK), SessionStep.Call(PhoneCall.ENDED),
    )

    /** A cancel owed for an alert on one relay never goes over a socket later opened on another. */
    @Test
    fun `a cancel stays with its relay when the address changes`() = holds(
        SessionStep.Crash, SessionStep.Wait(46.0), SessionStep.RelayAck("notified"), SessionStep.CancelTap, SessionStep.HandsFreeStop,
        SessionStep.EditRelay(1), SessionStep.HandsFreeStart, SessionStep.Wait(2.0), SessionStep.Wait(8.0),
    )

    /** Ending hands-free during an incident answers each command still being carried out, once, as cancelled; one sent after is answered so too. */
    @Test
    fun `hands-free ending in an incident answers the commands it cuts short`() = holds(
        SessionStep.Command("volume.up"), SessionStep.Command("navigation.stop"), SessionStep.Crash, SessionStep.Command("torch.on"),
        SessionStep.HandsFreeStop, SessionStep.Command("volume.up"), SessionStep.Wait(2.0),
    )

    private fun generate(rnd: Random): List<SessionStep> = buildList {
        add(SessionStep.Language(rnd.nextInt(3) == 0))
        repeat(rnd.nextInt(8, 30)) {
            if (rnd.nextInt(8) == 0) { addAll(fragment(rnd)); return@repeat }
            val roll = rnd.nextInt(112)
            add(when {
                roll < 12 -> SessionStep.Crash
                roll < 21 -> SessionStep.Wait(listOf(.5, 2.0, 8.0, 16.0, 31.0, 46.0, 620.0).random(rnd))
                roll < 25 -> SessionStep.CancelTap
                roll < 31 -> SessionStep.RiderSays(SAID.keys.random(rnd), rnd.nextBoolean())
                roll < 34 -> SessionStep.HearBack(rnd.nextInt(3), rnd.nextInt(3))
                roll < 38 -> SessionStep.Status(listOf("hearing", "speaking", "ready").random(rnd))
                roll < 42 -> SessionStep.AgentAudio
                roll < 45 -> SessionStep.AgentSays(rnd.nextBoolean())
                roll < 48 -> SessionStep.Hazard
                roll < 49 -> SessionStep.FocusTaken
                roll < 51 -> SessionStep.RelayAck(listOf("notified", "failed", "unconfigured").random(rnd))
                roll < 72 -> SessionStep.Command(COMMANDS.random(rnd))
                roll < 78 -> SessionStep.Fix
                roll < 81 -> SessionStep.RouteArrives
                roll < 82 -> SessionStep.Confirm(rnd.nextBoolean())
                roll < 94 -> SessionStep.LineEnds
                roll < 97 -> SessionStep.HandsFreeStop
                roll < 100 -> SessionStep.HandsFreeStart
                roll < 104 -> SessionStep.PostAnswer(rnd.nextInt(4), PostReply.entries.random(rnd))
                roll < 106 -> SessionStep.Call(PhoneCall.entries.random(rnd))
                roll < 108 -> SessionStep.HearOwn(rnd.nextInt(6), rnd.nextBoolean(), rnd.nextInt(3))
                roll < 109 -> SessionStep.EditRelay(rnd.nextInt(2))
                roll < 110 -> SessionStep.RelayRefuses
                else -> SessionStep.Language(rnd.nextBoolean())
            })
        }
    }

    /** A stretch that makes a rare state likely; the random steps around it vary it. */
    private fun fragment(rnd: Random): List<SessionStep> = buildList {
        // Help called and the relay answers; the rider then cancels.
        fun answeredThenCancelled() { add(SessionStep.Crash); add(SessionStep.Wait(46.0)); add(SessionStep.RelayAck("notified")); add(SessionStep.CancelTap) }
        fun aside() = listOf(SessionStep.Hazard, SessionStep.AgentSays(true), SessionStep.AgentAudio, SessionStep.Status("hearing"),
            SessionStep.RiderSays("放首歌", true), SessionStep.Command("torch.on")).random(rnd)
        when (rnd.nextInt(7)) {
            // The "may not know" line after the incident (its cancel refused for good, or given up), and the relay talking over it.
            0 -> { answeredThenCancelled(); add(if (rnd.nextBoolean()) SessionStep.PostAnswer(99, PostReply.BAD_REQUEST) else SessionStep.Wait(620.0))
                repeat(2) { add(aside()) }
                // A call over it, and the notice put away (or not) before the call is over.
                if (rnd.nextBoolean()) { add(SessionStep.Call(PhoneCall.OFF_HOOK)); if (rnd.nextBoolean()) add(SessionStep.Dismiss); add(SessionStep.Call(PhoneCall.ENDED)) } }
            // The credential refused before the cancel: the line comes with the cancel.
            1 -> { add(SessionStep.Crash); add(SessionStep.Wait(46.0)); add(SessionStep.RelayAck("notified")); add(SessionStep.RelayRefuses)
                add(SessionStep.CancelTap); add(aside()) }
            // A call answered during the incident, the relay answering during it, then over.
            2 -> { add(SessionStep.Crash); if (rnd.nextBoolean()) add(SessionStep.Call(PhoneCall.RINGING)); add(SessionStep.Call(PhoneCall.OFF_HOOK))
                add(SessionStep.Wait(listOf(8.0, 31.0, 46.0).random(rnd))); add(SessionStep.RelayAck("notified")); add(SessionStep.Call(PhoneCall.ENDED)) }
            // Ringing only, through the check-in and the alarm.
            3 -> { add(SessionStep.Crash); add(SessionStep.Call(PhoneCall.RINGING)); add(SessionStep.Wait(16.0)); add(SessionStep.Wait(8.0)); add(SessionStep.Call(PhoneCall.ENDED)) }
            // A cancel owed, hands-free ended, and a session on another relay.
            4 -> { answeredThenCancelled(); add(SessionStep.HandsFreeStop); add(SessionStep.EditRelay(if (rnd.nextInt(3) == 0) 0 else 1)); add(SessionStep.HandsFreeStart)
                add(SessionStep.Wait(8.0)) }
            // The alert refused, then the relay accepts the credential again.
            5 -> { add(SessionStep.Crash); add(SessionStep.Wait(46.0)); add(SessionStep.RelayRefuses); add(SessionStep.Wait(8.0)); add(SessionStep.CancelTap)
                add(SessionStep.HandsFreeStart); add(SessionStep.Wait(2.0)) }
            // Commands under way when hands-free ends during the incident, and one after.
            else -> { add(SessionStep.Command("volume.up")); add(SessionStep.Command("navigation.stop")); add(SessionStep.Crash); add(SessionStep.Command("torch.on"))
                add(SessionStep.HandsFreeStop); add(SessionStep.Command("volume.up")); add(SessionStep.Wait(2.0)) }
        }
    }

    private companion object {
        val FIXED_SEEDS = (1L..300L).map { it * 6007L }
        val COMMANDS = listOf("torch.on", "volume.up", "music.pause", "music.play", "navigation.start", "navigation.stop",
            "call.dial", "gallery.open", "destination.show")
        val REACH = listOf("check-ins", "crash lines said", "other lines said outside incidents", "assistant audio played outside incidents",
            "commands refused for an incident", "commands carried out during an incident", "crash lines queued behind another",
            "own lines heard back during an incident", "hazards during an incident", "starts in flight at a check-in",
            "\"may not know\" lines said", "the relay sending while a crash line is said outside an incident", "calls answered during an incident",
            "crash lines said again after a call", "hands-free ended with a cancel owed", "crash POSTs answered", "crash events over a socket",
            "English lines heard back", "commands answered for hands-free ending in an incident", "hazard clips played outside incidents")
        /** Indexes into [REACH] a default run must reach in at least 5% of its sequences. */
        val MUST_REACH = listOf(0, 1, 4, 5, 7, 8, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19)
    }
}

/** What the rider may say, and whether (said as a final transcript) it calls the incident off: this test's own table. */
internal val SAID = mapOf("我没事" to true, "我没事或点一下屏幕" to false, "导航到人民广场" to false, "放首歌" to false,
    "I'm OK" to true, "say I'm OK" to false, "Play a song" to false)

/** The phone's own crash lines, as this test names them. */
private val OWN_LINES = listOf(Str.CRASH_CHECK_SPOKEN, Str.CRASH_SIGNED_OUT, Str.CRASH_NOTIFIED, Str.CRASH_NO_CHANNEL,
    Str.CRASH_NOTIFY_FAILED, Str.CRASH_CANCEL_UNCONFIRMED)

/** The relays (and credentials) the rider may set, by number. */
private val RELAYS = listOf(RelayEndpoint("ws://relay.test/agent", "tA"), RelayEndpoint("ws://other.test/agent", "tB"))

/**
 * What a command does during an incident (D5), as this test states the table: refused, or carried out
 * (as usual) like any other time.
 */
private fun refusedDuringIncident(action: String, args: Map<String, Any?>): Boolean = when (action) {
    "gallery.open", "destination.show", "navigation.start" -> true
    "music.control" -> args["control"] != "pause"
    else -> false
}

enum class PostReply { TAKEN, NOTIFIED, BAD_REQUEST, UNAUTHORIZED, RETRY }
enum class PhoneCall { RINGING, OFF_HOOK, ENDED }

sealed interface SessionStep {
    data object Crash : SessionStep
    data class Wait(val seconds: Double) : SessionStep
    data object CancelTap : SessionStep
    data class RiderSays(val text: String, val final: Boolean) : SessionStep
    /** One of the phone's own lines said so far ([back]-th most recent), heard back as the rider's final transcript: whole, or its first or second half. */
    data class HearBack(val back: Int, val part: Int) : SessionStep
    /** One of the phone's own crash lines ([line] of the test's list), in either language, heard back as the rider's final transcript. */
    data class HearOwn(val line: Int, val english: Boolean, val part: Int) : SessionStep
    data class Status(val state: String) : SessionStep
    data object AgentAudio : SessionStep
    data class AgentSays(val final: Boolean) : SessionStep
    data object Hazard : SessionStep
    /** Another app takes the audio for a moment: the session takes it back and says it gave way. */
    data object FocusTaken : SessionStep
    /** The relay answers the latest alert on the socket. */
    data class RelayAck(val status: String) : SessionStep
    /** The relay closes the socket refusing the credential (1008). */
    data object RelayRefuses : SessionStep
    /** Answers the [pick]-th crash POST still out (any order). */
    data class PostAnswer(val pick: Int, val reply: PostReply) : SessionStep
    data class Command(val name: String) : SessionStep
    /** A GPS fix on the phone, a second after the last. */
    data object Fix : SessionStep
    /** The relay answers the latest route search. */
    data object RouteArrives : SessionStep
    /** The rider answers the destination question on screen, if one is asked. */
    data class Confirm(val accepted: Boolean) : SessionStep
    /** The line the phone's voice is saying comes to its end. */
    data object LineEnds : SessionStep
    /** The phone rings, the rider (or someone) answers it, or the call is over; a second passes. */
    data class Call(val state: PhoneCall) : SessionStep
    /** The rider sets another relay and credential; a session started from then on uses it. */
    data class EditRelay(val relay: Int) : SessionStep
    /** The rider puts away the "may not know" notice. */
    data object Dismiss : SessionStep
    data class Language(val english: Boolean) : SessionStep
    data object HandsFreeStop : SessionStep
    data object HandsFreeStart : SessionStep
}

/** The phone's voice, as the session sees it: each line is "being said" until [finishOne], or for [LINE_MS] at most. */
private class FakeVoice(context: Context, private val step: () -> Int) : TextToSpeech(context, null) {
    class Utterance(val id: String, val text: String, val step: Int)
    private val queue = ArrayDeque<Utterance>()
    val cut = mutableListOf<Pair<Utterance, Int>>()
    var onSpeak: (Utterance) -> Unit = {}
    private var listener: UtteranceProgressListener? = null
    private val handler = Handler(Looper.getMainLooper())
    private val token = Any()
    /** Crash lines the session keeps back until the voice is done with the one it has: they wait as if queued. */
    var waiting: () -> List<String> = { emptyList() }
    /** Whether a line is being said or waits to be. */
    val busy get() = queue.isNotEmpty() || waiting().isNotEmpty()
    fun holds(predicate: (String) -> Boolean) = queue.any { predicate(it.text) } || waiting().any(predicate)
    override fun setOnUtteranceProgressListener(listener: UtteranceProgressListener?): Int { this.listener = listener; return SUCCESS }
    override fun speak(text: CharSequence?, queueMode: Int, params: Bundle?, utteranceId: String?): Int {
        val utterance = Utterance(utteranceId.orEmpty(), text.toString(), step())
        if (queueMode == QUEUE_FLUSH) cutAll()
        queue.addLast(utterance); onSpeak(utterance)
        if (queue.size == 1) startHead()
        return SUCCESS
    }
    override fun stop(): Int { cutAll(); return SUCCESS }
    override fun setLanguage(loc: Locale?): Int = LANG_AVAILABLE
    fun finishOne() {
        val done = queue.removeFirstOrNull() ?: return
        handler.removeCallbacksAndMessages(token)
        listener?.onDone(done.id)
        if (queue.isNotEmpty()) startHead()
    }
    /** A line is begun as soon as it is the voice's, as a real voice reports it. */
    private fun startHead() {
        val head = queue.first()
        listener?.onStart(head.id)
        handler.postAtTime({ if (queue.firstOrNull() === head) finishOne() }, token, SystemClock.uptimeMillis() + LINE_MS)
    }
    private fun cutAll() {
        handler.removeCallbacksAndMessages(token)
        val gone = queue.toList(); queue.clear()
        gone.forEach { cut += it to step(); listener?.onStop(it.id, true) }
    }
    companion object { const val LINE_MS = 50_000L }
}

/** One sequence against a fresh session and a fresh in-memory relay. */
private class SessionWorld {
    private val app = ApplicationProvider.getApplicationContext<Application>()
    private val audio = app.getSystemService(AudioManager::class.java)
    private val relay = MemoryRelay()
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)
    private lateinit var session: AgentSession
    private lateinit var voice: FakeVoice
    private var step = 0
    private var violation: String? = null
    private val launches = mutableListOf<Pair<Intent, Boolean>>()
    private class Cmd(val id: String, val action: String, val args: Map<String, Any?>, val sentDuring: Boolean, val afterHandsFree: Boolean) {
        var inFlightAtCheckIn = false
        /** Out when hands-free ended outside an incident: its socket went with it, so nothing can answer it. */
        var lostWithSession = false
        var counted = false
    }
    private val commands = mutableListOf<Cmd>()
    val commandCount get() = commands.size
    /** How much the sequence reached, in the order of the test's REACH names. */
    val reach = IntArray(20)
    private var serial = 0
    /** The route the rider was following when the check-in began (it carries on); null if none. */
    private var routeAtCheckIn: String? = null
    private var promptsAtCheckIn = 0
    private var startsSeen = 0
    private var fixes = 0

    /** The model: hands-free on (the crash monitor armed with it), and the incident open from its check-in to the rider's cancel. */
    private var handsFree = false
    private var open = false
    private var checkInAt = 0.0
    /** The relay and credential set now, and when each was set: an incident is bound to the one set when help began to be called. */
    private var endpoint = RELAYS[0]
    private val endpoints = mutableListOf(0.0 to RELAYS[0])
    /** Incidents by id, with the relay and credential each is bound to. */
    private val bound = mutableMapOf<String, CrashRoute>()
    private val escalations = mutableListOf<Double>()
    private var socketEventsSeen = 0
    /** The phone's call state as this test set it. */
    private var call = PhoneCall.ENDED
    /** Crash lines a call cut or kept back, to be said when it is over if they still stand. */
    private val heldByCall = mutableListOf<Pair<String, Int?>>()
    /** The incident open when each line was given to the voice (null: none was). */
    private val lineIncident = mutableMapOf<String, Int?>()
    /** Incidents so far: a line held for one stands only while that one is open. */
    private var incidents = 0
    private class Post(val kind: CrashPost, val json: JSONObject, val pair: CrashRoute, val done: (CrashPostResult) -> Unit)
    private val posts = mutableListOf<Post>()
    /** Every line the phone's voice was given, and those of this step. */
    private val spoken = mutableListOf<String>()
    private val stepLines = mutableListOf<String>()
    private fun isCrashLine(text: String) = OWN_LINES.any { text.startsWith(it.zh) || text.startsWith(it.en) }
    private fun isTold(text: String) = text == Str.CRASH_CANCEL_UNCONFIRMED.zh || text == Str.CRASH_CANCEL_UNCONFIRMED.en
    private fun isCheckIn(text: String) = text == Str.CRASH_CHECK_SPOKEN.zh || text == Str.CRASH_CHECK_SPOKEN.en

    private fun violated(text: String) { if (violation == null) violation = "$text (step $step)" }
    private val looper get() = shadowOf(Looper.getMainLooper())
    private fun now() = SystemClock.elapsedRealtimeNanos() / 1e9
    private fun field(name: String) = AgentSession::class.java.getDeclaredField(name).apply { isAccessible = true }

    /** The crash lines the session holds back for the voice (given one at a time). */
    private fun waitingCrashLines(): List<String> =
        (field("waitingCrashLines").get(session) as List<*>).map { it!!.javaClass.getMethod("getText").invoke(it) as String }

    /** The lines the session holds back, and the incident each belongs to (none, for the "may not know" line). */
    private fun heldLines(): List<Pair<String, Int?>> = listOf("heldCrashLines", "waitingCrashLines").flatMap { name ->
        (field(name).get(session) as List<*>).map {
            val text = it!!.javaClass.getMethod("getText").invoke(it) as String
            text to it.javaClass.getMethod("getIncident").invoke(it) as Int?
        }
    }

    /**
     * Waits, with the fake clock standing still, for work the session hands to another thread (audio
     * set-up at a start) to come back to the main thread.
     */
    private fun settleUntil(condition: () -> Boolean): Boolean {
        val until = System.nanoTime() + 5_000_000_000L
        while (!condition() && System.nanoTime() < until) { looper.idle(); Thread.sleep(1) }
        return condition()
    }

    private fun startHandsFree() {
        relay.tag = CrashRoute(endpoint.url, endpoint.token)
        session.start(endpoint.url, allowSelfSignedTls = false, authToken = endpoint.token)
        if (!settleUntil { relay.sessionStarts().size > startsSeen }) {
            violated("setup: no session.start (${session.state.value.connection}, ${session.state.value.startRefusal}, ${session.state.value.statusText})"); return
        }
        startsSeen = relay.sessionStarts().size
        relay.current!!.sendText(LoopbackRelay.sessionStarted())
        looper.idle()
        if (session.state.value.connection != ConnectionState.READY) violated("setup: the session did not start")
        handsFree = true
    }

    fun run(steps: List<SessionStep>): String? {
        app.getSharedPreferences("max_crash", Context.MODE_PRIVATE).edit().clear().commit()
        audio.mode = AudioManager.MODE_NORMAL
        session = AgentSession(app, scope, navDispatcher = Dispatchers.Main)
        session.socketFactoryForTest = relay
        session.crashPostForTest = { kind, json, pair, done -> posted(Post(kind, JSONObject(json), pair, done)) }
        session.crashLocateForTest = { 31.2 to 121.4 }
        session.credential = { endpoint }
        voice = FakeVoice(app) { step }
        session.useVoiceForTest(voice)
        voice.waiting = ::waitingCrashLines
        voice.onSpeak = { u ->
            val crashLine = isCrashLine(u.text)
            spoken += u.text; stepLines += u.text
            lineIncident[u.id] = if (isTold(u.text)) null else incidents.takeIf { open }
            if (crashLine) {
                reach[1]++
                if (isTold(u.text)) reach[10]++
                if (call == PhoneCall.OFF_HOOK) violated("D9: \"${u.text}\" said during a call")
            } else if (open) violated("I7: \"${u.text}\" said during the incident")
            else if (voice.holds { isCrashLine(it) && it != u.text }) violated("D8: \"${u.text}\" said while a crash line is being said")
            else reach[2]++
        }
        session.deviceActions.host = object : DeviceActivityHost {
            override suspend fun requestPermission(permission: String) = true
            override fun launch(intent: Intent): Boolean { launches += intent to open; return true }
        }
        try {
            startHandsFree()
            for (s in steps) { if (violation != null) break; apply(s) }
            if (violation == null) quiet()
            return violation
        } finally {
            audio.mode = AudioManager.MODE_NORMAL
            session.deviceActions.host = null
            session.shutDownForTest(); looper.idle()
            scope.cancel(); looper.idle()
            // Robolectric remembers every network callback ever registered, and with it each world's session.
            (org.robolectric.shadows.ShadowConnectivityManager::class.java.getDeclaredField("historicallyRegisteredCallbacks")
                .apply { isAccessible = true }.get(null) as MutableCollection<*>).clear()
        }
    }

    /** A crash POST leaves the phone: it goes with the relay and credential its incident is bound to. */
    private fun posted(post: Post) {
        val id = post.json.getString("incidentId")
        val route = bind(id) ?: return
        if (post.kind == CrashPost.ALERT && post.pair != route) violated("I4: alert for $id posted with ${post.pair}, not $route")
        if (post.kind == CrashPost.CANCEL && post.pair.url != route.url) violated("I4: cancel for $id posted to another relay")
        posts += post
    }

    /** The relay and credential [id] is bound to: the ones set when help began to be called for the newest incident not yet named. */
    private fun bind(id: String): CrashRoute? = bound[id] ?: run {
        val at = escalations.lastOrNull() ?: run { violated("I2: crash event for $id with no incident escalated"); return null }
        escalations.removeAt(escalations.size - 1)
        val pair = endpoints.last { it.first <= at + .3 }.second
        CrashRoute(pair.url, pair.token).also { bound[id] = it }
    }

    private fun apply(s: SessionStep) {
        step++
        stepLines.clear()
        ShadowToneGenerator.reset()
        val stepStart = now()
        val openBefore = open
        val callBefore = call
        val samplesBefore = queuedSamples("player")
        val warningsBefore = queuedSamples("warningPlayer")
        val cutBefore = voice.cut.size
        val busyBefore = voice.busy
        val crashLineBefore = voice.holds(::isCrashLine)
        val unanswered = commands.filter { result(it.id) == null && !it.lostWithSession }
        var cancelledHere = false
        when (s) {
            SessionStep.Crash -> if (handsFree && !open) {
                open = true; checkInAt = now(); escalations += checkInAt + 45; incidents++
                if (call == PhoneCall.OFF_HOOK) heldByCall += Str.CRASH_CHECK_SPOKEN.let { if (Localization.language == AppLanguage.EN) it.en else it.zh } to incidents
                val start = SystemClock.elapsedRealtimeNanos() / 1e9 - .6
                for ((at, speed) in listOf(0.0 to 25.0, .03 to 25.0, .6 to 0.0)) session.crash.controller.sample(CrashSample(start + at, 5.0, 0.0, speed))
            }
            is SessionStep.Wait -> looper.idleFor(Duration.ofMillis((s.seconds * 1000).toLong()))
            SessionStep.CancelTap -> { if (open) { open = false; cancelledHere = true; dropUnescalated() }; session.crash.controller.cancel() }
            is SessionStep.RiderSays -> {
                val sent = frame(JSONObject().put("type", "transcript").put("turnId", "r$step").put("deliveryId", "dr$step")
                    .put("speaker", "rider").put("text", s.text).put("final", s.final))
                if (sent && s.final && open && SAID.getValue(s.text)) { open = false; cancelledHere = true; dropUnescalated() }
            }
            is SessionStep.HearBack -> if (spoken.isNotEmpty()) {
                val line = spoken[spoken.size - 1 - s.back % spoken.size]
                hear(line, s.part)
            }
            is SessionStep.HearOwn -> OWN_LINES[s.line % OWN_LINES.size].let { hear(if (s.english) it.en else it.zh, s.part) }
            is SessionStep.Status -> frame(JSONObject().put("type", "status").put("state", s.state).put("detail", ""))
            SessionStep.AgentAudio -> { relaySendsAside(); if (handsFree) relay.current?.sendBinary(ByteArray(3200) { (it % 50).toByte() }) }
            is SessionStep.AgentSays -> { relaySendsAside(); frame(JSONObject().put("type", "transcript").put("turnId", "a$step").put("deliveryId", "da$step")
                .put("speaker", "agent").put("text", "好的，马上为你导航").put("final", s.final)) }
            SessionStep.Hazard -> {
                relaySendsAside()
                if (open) reach[8]++
                frame(JSONObject().put("type", "hazard.alert").put("threat", "pedestrian_ahead").put("direction", "front")
                    .put("severity", "high").put("label", "行人").put("message", "前方有行人横穿，立即减速！").put("advice", "收油轻刹，准备停车。"))
            }
            SessionStep.FocusTaken -> if (handsFree) {
                val controls = field("environmentControls").get(session) as SessionEnvironment.Controls
                controls.silenceOutput(); controls.audioYielded()
            }
            is SessionStep.RelayAck -> relay.events("crash.alert").lastOrNull()?.let { alert ->
                frame(JSONObject().put("type", "crash.ack").put("incidentId", alert.getString("incidentId")).put("status", s.status), whileKept = true)
            }
            // The socket goes with it: nothing still out can be answered.
            SessionStep.RelayRefuses -> relay.current?.let { socket ->
                socket.closeFromRelay(1008); looper.idle(); handsFree = session.state.value.handsFree
                unanswered.forEach { it.lostWithSession = true }
            }
            is SessionStep.PostAnswer -> if (posts.isNotEmpty()) {
                val post = posts.removeAt(s.pick.coerceAtMost(posts.size - 1) % posts.size)
                reach[15]++
                post.done(when (s.reply) {
                    PostReply.TAKEN -> CrashPostResult.Taken
                    PostReply.NOTIFIED -> if (post.kind == CrashPost.ALERT) CrashPostResult.Acked(post.json.getString("incidentId"), "notified", null) else CrashPostResult.Taken
                    PostReply.BAD_REQUEST -> CrashPostResult.Rejected
                    PostReply.UNAUTHORIZED -> CrashPostResult.Unauthorized
                    PostReply.RETRY -> CrashPostResult.Retry
                })
            }
            is SessionStep.Command -> command(s.name)
            // Each fix a second later and a little further on, as GPS reports: the location request
            // ignores one at the same moment or spot.
            SessionStep.Fix -> {
                looper.idleFor(Duration.ofSeconds(1))
                shadowOf(app.getSystemService(LocationManager::class.java)).simulateLocation(Location(LocationManager.GPS_PROVIDER).apply {
                    latitude = 31.23 + fixes++ * 0.0002; longitude = 121.47; accuracy = 5f; time = System.currentTimeMillis(); elapsedRealtimeNanos = SystemClock.elapsedRealtimeNanos()
                })
            }
            SessionStep.RouteArrives -> relay.events("nav.request").lastOrNull()?.let { request ->
                frame(JSONObject("""{"type":"nav.route","commandId":"${request.getString("commandId")}","destinationName":"人民广场",
                    "destination":{"lat":31.24,"lon":121.47},"distanceMeters":1109,"etaSeconds":240,
                    "polyline":[{"lat":31.23,"lon":121.47},{"lat":31.24,"lon":121.47}],
                    "steps":[{"instruction":"到达终点","lat":31.24,"lon":121.47,"alongRouteMeters":1109}]}"""))
            }
            is SessionStep.Confirm -> session.state.value.navGuidance?.confirmationId?.let { session.confirmNavigation(it, s.accepted) }
            SessionStep.LineEnds -> voice.finishOne()
            is SessionStep.Call -> {
                call = s.state
                audio.mode = when (s.state) { PhoneCall.RINGING -> AudioManager.MODE_RINGTONE; PhoneCall.OFF_HOOK -> AudioManager.MODE_IN_CALL; PhoneCall.ENDED -> AudioManager.MODE_NORMAL }
                if (s.state == PhoneCall.OFF_HOOK && open) reach[12]++
                looper.idleFor(Duration.ofSeconds(1))
            }
            is SessionStep.EditRelay -> { endpoint = RELAYS[s.relay % RELAYS.size]; endpoints += now() to endpoint }
            SessionStep.Dismiss -> session.crash.controller.dismissNotice()
            is SessionStep.Language -> Localization.forTest(if (s.english) AppLanguage.EN else AppLanguage.ZH)
            SessionStep.HandsFreeStop -> if (handsFree) {
                handsFree = false
                if (!open) unanswered.forEach { it.lostWithSession = true }
                if (session.crash.keepsAlive && !open) reach[14]++
                session.stop(); looper.idle(); startsSeen = relay.sessionStarts().size
            }
            SessionStep.HandsFreeStart -> if (!handsFree && !open) startHandsFree()
        }
        looper.idle()
        val t = now()
        val checkInNow = !openBefore && open
        if (checkInNow) {
            reach[0]++
            unanswered.forEach { it.inFlightAtCheckIn = true; if (it.action == "navigation.start") reach[9]++ }
            val guidance = session.state.value.navGuidance
            routeAtCheckIn = guidance?.takeIf { it.confirmationId == null }?.destinationName
            promptsAtCheckIn = relay.events("nav.prompt").size
            // D7: the check-in line is given to the voice, or waits only behind a crash line still being said (held, during a call).
            if (call != PhoneCall.OFF_HOOK && stepLines.none(::isCheckIn) && waitingCrashLines().none(::isCheckIn)) violated("D7: the check-in line was not said")
        }
        // The incident is shown exactly while the model has it open.
        val shown = session.crash.ui.value.phase.incident
        if (shown != open) violated(if (open) "D8: the incident ended without the rider calling it off" else "I10: the crash screen is up with no incident open")
        // I7 and D8: the assistant's audio and the warning clips never play over an incident or a crash line.
        if (queuedSamples("player") != samplesBefore) {
            if (openBefore || open) violated("I7: the assistant's audio played during the incident")
            else if (crashLineBefore) violated("D8: the assistant's audio played over a crash line")
            else if (s == SessionStep.AgentAudio) reach[3]++
        }
        if (queuedSamples("warningPlayer") != warningsBefore) {
            if (openBefore || open) violated("I7: a hazard clip played during the incident")
            else if (crashLineBefore) violated("D8: a hazard clip played over a crash line")
            else reach[19]++
        }
        // I7 and D8: a crash line being said is cut only by the rider's cancel (never the line that cancel brought), or by an answered call.
        for ((utterance, at) in voice.cut.drop(cutBefore)) {
            if (!isCrashLine(utterance.text)) continue
            val byCall = s == SessionStep.Call(PhoneCall.OFF_HOOK) && callBefore != PhoneCall.OFF_HOOK
            if (byCall) { heldByCall += utterance.text to lineIncident[utterance.id]; continue }
            if (!cancelledHere) violated("I7: \"${utterance.text}\" cut by $s")
            else if (utterance.step == at && isTold(utterance.text)) violated("I7: \"${utterance.text}\" cut by the cancel that caused it")
            // A line said after an earlier incident is not the incident's to silence: calling it off leaves that line to finish.
            else if (isTold(utterance.text)) violated("I7: \"${utterance.text}\" cut by $s, though it belongs to its notice")
        }
        if (busyBefore && stepLines.any(::isCrashLine)) reach[6]++
        // Every line the session holds back during the call is owed after it, not only the ones the voice cut:
        // a line that came due while off-hook (an answer, a sign-in line, the "may not know" line) is one too.
        if (call == PhoneCall.OFF_HOOK) heldByCall += heldLines()
        checkCall(s, callBefore, stepStart, t, openBefore)
        checkSockets()
        checkService()
        checkCommands()
        if (open) {
            val guidance = session.state.value.navGuidance
            if (guidance != null && guidance.destinationName != routeAtCheckIn) violated("I11: a route shown during the incident")
            if (guidance != null && guidance.confirmationId != null) violated("I11: a destination to confirm during the incident")
            if (routeAtCheckIn == null && relay.events("nav.prompt").size > promptsAtCheckIn) violated("I11: a prompt sent to the relay for a route not followed")
            if (session.music.state.value.playing) violated("I11: music playing during the incident")
            if (session.deviceActions.galleryRequest.value) violated("I11: the gallery asked for during the incident")
        }
        for ((intent, during) in launches) if (during && intent.action !in setOf(Intent.ACTION_DIAL, Intent.ACTION_SENDTO, Intent.ACTION_CALL))
            violated("I11: ${intent.action} opened during the incident")
    }

    /** An incident called off before help was called names no alert: it binds nothing. */
    private fun dropUnescalated() { if (now() < checkInAt + 45) escalations.remove(checkInAt + 45) }

    private fun hear(line: String, part: Int) {
        val heard = when (part % 3) { 0 -> line; 1 -> line.take(line.length / 2); else -> line.drop(line.length / 2) }
        if (open) { reach[7]++; if (OWN_LINES.any { line == it.en }) reach[17]++ }
        frame(JSONObject().put("type", "transcript").put("turnId", "h$step").put("deliveryId", "dh$step")
            .put("speaker", "rider").put("text", heard).put("final", true))
    }

    private fun relaySendsAside() { if (!open && voice.holds(::isCrashLine)) reach[11]++ }

    /** D9: no crash line into an answered call, held lines said once after it while they stand, the siren silent through it. */
    private fun checkCall(s: SessionStep, callBefore: PhoneCall, stepStart: Double, t: Double, openBefore: Boolean) {
        if (s == SessionStep.Call(PhoneCall.OFF_HOOK) && voice.holds(::isCrashLine)) violated("D9: a crash line goes on into the call")
        if (s is SessionStep.Call && s.state != PhoneCall.OFF_HOOK && callBefore == PhoneCall.OFF_HOOK) {
            // The "may not know" line is re-read in the language the rider last chose: a copy held before
            // a language change is answered by the line in either language, but no copy is said twice.
            for ((text, incident) in heldByCall.asReversed().distinctBy { if (isTold(it.first)) "told" else it.first }) {
                val stands = if (isTold(text)) session.crash.ui.value.notice != null && !open else open && incident == incidents
                if (isTold(text)) {
                    val said = stepLines.count(::isTold) + waitingCrashLines().count(::isTold)
                    val same = stepLines.count { it == text } + waitingCrashLines().count { it == text }
                    if (stands && said == 0) violated("D9: \"$text\" never said after the call")
                    if (!stands && said > 0) violated("D9: \"$text\" said after the call, though it no longer stands")
                    if (same > 1) violated("D9: \"$text\" said $same times after the call")
                    if (said > 0) reach[13]++
                    continue
                }
                val said = stepLines.count { it == text } + waitingCrashLines().count { it == text }
                if (stands && said != 1) violated("D9: \"$text\" said $said times after the call")
                if (!stands && said > 0) violated("D9: \"$text\" said after the call, though it no longer stands")
                if (said > 0) reach[13]++
            }
            heldByCall.clear()
        }
        val tones = ShadowToneGenerator.getPlayedTones().size
        if (t - stepStart >= 1.2) {
            val wholeStepInCall = callBefore == PhoneCall.OFF_HOOK && call == PhoneCall.OFF_HOOK
            if (wholeStepInCall && tones > 0) violated("D9: the siren sounds during a call")
            if (!openBefore && !open && tones > 0) violated("I10: the siren sounds with no incident open")
            if (openBefore && open && callBefore != PhoneCall.OFF_HOOK && call != PhoneCall.OFF_HOOK && stepStart >= checkInAt + 15.3 && tones == 0)
                violated("D7: the siren is silent in the alarm${if (call == PhoneCall.RINGING) " while the phone rings" else ""}")
        }
    }

    /** I4: a crash event goes over a socket only when that socket is with the relay and credential its incident is bound to. */
    private fun checkSockets() {
        val events = relay.receivedOn
        while (socketEventsSeen < events.size) {
            val (socket, text) = events[socketEventsSeen++]
            val json = runCatching { JSONObject(text) }.getOrNull() ?: continue
            val type = json.optString("type")
            if (type != "crash.alert" && type != "crash.cancel") continue
            reach[16]++
            val route = bind(json.getString("incidentId")) ?: return
            if (socket.tag != route) violated("I4: $type for ${json.getString("incidentId")} sent over the socket of ${socket.tag}, not $route")
        }
    }

    /** I10: the voice service is never stopped while an incident or a cancel on its way keeps the process. */
    private fun checkService() {
        while (true) {
            val stopped = shadowOf(app).nextStoppedService ?: break
            if (stopped.component?.className?.endsWith("VoiceAgentService") == true && (open || session.crash.keepsAlive))
                violated("I10: the voice service stopped while ${if (open) "an incident is open" else "a cancel is on its way"}")
        }
    }

    private fun queuedSamples(player: String): Long = (field(player).get(session) as PcmPlayer).playbackDiagnostics().totalQueuedSamples

    /** Sends a relay frame while hands-free is on (or, with [whileKept], while an incident keeps its socket); a connection that has just gone takes nothing. */
    private fun frame(json: JSONObject, whileKept: Boolean = false): Boolean {
        val socket = relay.current ?: return false
        if (!handsFree && !(whileKept && open)) return false
        socket.send(json); return true
    }

    private fun command(name: String): Cmd? {
        val socket = relay.current ?: return null
        // With hands-free off, only an incident keeps the socket.
        if (!handsFree && !open) return null
        val (action, args) = when (name) {
            "torch.on" -> "torch.set" to mapOf("on" to true)
            "volume.up" -> "volume.set" to mapOf("direction" to "up")
            "music.pause" -> "music.control" to mapOf("control" to "pause")
            "music.play" -> "music.control" to mapOf("control" to "play")
            "call.dial" -> "call.dial" to mapOf("number" to "120")
            "navigation.start", "destination.show" -> name to mapOf("query" to "人民广场")
            else -> name to emptyMap()
        }
        val cmd = Cmd("c${++serial}", action, args, open, afterHandsFree = !handsFree)
        commands += cmd
        socket.send(JSONObject().put("type", "device.command").put("commandId", cmd.id).put("action", action).put("args", JSONObject(args)))
        return cmd
    }

    private fun results(id: String) = relay.deviceResults().filter { it.getString("commandId") == id }
    private fun result(id: String) = results(id).firstOrNull()

    /** I11: one answer per command; the table's refusals, and only they, answered for the incident; hands-free ending answers the rest. */
    private fun checkCommands() {
        for (cmd in commands) {
            val answers = results(cmd.id)
            if (answers.size > 1) violated("I11: ${cmd.action} ${cmd.id} answered ${answers.size} times")
            val answer = answers.firstOrNull() ?: continue
            val forIncident = answer.optString("reason") == "crash.incident"
            val cancelled = answer.optString("status") == "failed" && answer.optString("reason") == "action.cancelled"
            val refused = refusedDuringIncident(cmd.action, cmd.args)
            if (cancelled && !cmd.counted && (cmd.sentDuring || cmd.inFlightAtCheckIn)) { cmd.counted = true; reach[18]++ }
            if (forIncident && !cmd.counted) { cmd.counted = true; reach[4]++ }
            if (!forIncident && (cmd.sentDuring || cmd.inFlightAtCheckIn) && !cmd.counted) { cmd.counted = true; if (!refused) reach[5]++ }
            if (cmd.afterHandsFree && !cancelled) violated("I11: ${cmd.action} sent after hands-free ended answered ${answer.optString("status")}/${answer.optString("reason")}")
            if (cmd.afterHandsFree) continue
            if (forIncident && !refused) violated("I11: ${cmd.action} refused for the incident though the table carries it out")
            if (forIncident && !cmd.sentDuring && !cmd.inFlightAtCheckIn) violated("I11: ${cmd.action} refused for an incident that was not open")
            if ((cmd.sentDuring || cmd.inFlightAtCheckIn) && refused && !forIncident)
                violated("I11: ${cmd.action} answered ${answer.optString("status")}/${answer.optString("reason")}, not refused for the incident")
        }
    }

    /** I10 and the end of I11, once all is quiet. */
    private fun quiet() {
        if (call != PhoneCall.ENDED) apply(SessionStep.Call(PhoneCall.ENDED))
        if (open) apply(SessionStep.CancelTap)
        // What is left settles: a start still waiting for its first fix gets one, the search it sends is
        // answered, a destination question is declined, and every wait runs out on the clock.
        apply(SessionStep.Fix)
        apply(SessionStep.RouteArrives)
        apply(SessionStep.Confirm(false))
        apply(SessionStep.Wait(70.0))
        checkCommands()
        for (cmd in commands) if (!cmd.lostWithSession && results(cmd.id).size != 1) violated("I11: ${cmd.action} ${cmd.id} answered ${results(cmd.id).size} times " +
            "(searches ${relay.events("nav.request").map { it.optString("commandId") }}, guidance ${session.state.value.navGuidance})")
        if (session.music.state.value.playing) violated("I10: music resumed after the incident")
        if (violation != null || !handsFree) return
        // Navigation takes a new request.
        val requests = relay.events("nav.request").size
        val start = command("navigation.start") ?: return
        looper.idle()
        repeat(5) { apply(SessionStep.Fix); if (relay.events("nav.request").size > requests) return }
        if (result(start.id)?.optString("reason") == "crash.incident") violated("I10: navigation refused a new request after the incident")
        else violated("I10: navigation took no new request after the incident")
    }
}
