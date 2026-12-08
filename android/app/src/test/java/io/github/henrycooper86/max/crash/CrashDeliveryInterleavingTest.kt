package io.github.henrycooper86.max.crash

import android.app.Application
import android.content.Context
import android.os.Looper
import android.os.SystemClock
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import io.github.henrycooper86.max.AppLanguageReset
import io.github.henrycooper86.max.shrink
import io.github.henrycooper86.max.ui.AppLanguage
import io.github.henrycooper86.max.ui.Localization
import io.github.henrycooper86.max.ui.Str
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.cancel
import org.json.JSONObject
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowPowerManager
import org.robolectric.shadows.ShadowToneGenerator
import java.time.Duration
import kotlin.random.Random

/**
 * Crash delivery under random orderings of everything that can happen to it: the real
 * [CrashController] inside the real [CrashRuntime] (its own timer on the fake clock, its wake lock, its
 * siren, what it keeps on disk), wired to a stand-in for the voice session's seams (socket, HTTP,
 * credential in use, sign-in and sign-out) that calls the controller as AgentSession and the view model
 * do. The app can also be killed and started again. Every invariant is checked after every step and once
 * all is quiet.
 *
 * The verdict comes from what the fakes recorded (what reached the relay and how it answered, what was
 * said, what the screen showed, the siren's tones, the wake lock, what the clock still has scheduled),
 * judged by this test's own model of the rules (which incident is open, the cadence, the cancel rule):
 * never from the controller's state or its helpers.
 *
 * A fixed list of seeds runs in the normal suite, and must reach each rare state in at least a tenth of
 * its sequences. `MAX_CRASH_SEQUENCES=<n>` runs n seeds instead, `MAX_CRASH_SEED=<seed>` one, and
 * `MAX_CRASH_MINIMISE=1` shrinks a failing sequence to the steps that still fail, printed as code for a
 * named regression test below.
 */
@RunWith(AndroidJUnit4::class)
@Config(sdk = [35])
class CrashDeliveryInterleavingTest {
    @get:Rule val language = AppLanguageReset()

    @Test
    fun `random interleavings keep every delivery invariant`() {
        val count = System.getenv("MAX_CRASH_SEQUENCES")?.toIntOrNull()
        val single = System.getenv("MAX_CRASH_SEED")?.toLongOrNull()
        val seeds = single?.let { listOf(it) } ?: if (count != null) (1..count).map { it * 7919L } else FIXED_SEEDS
        val started = System.nanoTime()
        val stats = CrashWorld.Stats()
        for (seed in seeds) {
            val steps = CrashWorld.generate(Random(seed))
            val failure = CrashWorld.failureOf(steps, stats)
            if (failure != null) {
                val shown = if (System.getenv("MAX_CRASH_MINIMISE") == "1") CrashWorld.minimise(steps, failure) else steps
                fail("seed $seed: $failure\nsteps:\n${CrashWorld.code(shown)}")
            }
        }
        println("crash delivery: ${seeds.size} sequences in ${"%.1f".format((System.nanoTime() - started) / 1e9)} s; $stats")
        if (single == null) for ((name, n) in stats.rare()) assertTrue("only $n of ${seeds.size} sequences reached: $name", n * 10 >= seeds.size)
    }

    private fun holds(vararg steps: CrashStep) {
        val failure = CrashWorld.failureOf(steps.toList())
        assertTrue(failure ?: "", failure == null)
    }

    /**
     * The alert's credential is refused before any answer, the rider cancels, and the relay's answer to the
     * alert comes after all: the cancel is owed and goes with the credential once the relay accepts it again.
     */
    @Test
    fun `an answer after the cancel still makes the cancel owed`() = holds(
        CrashStep.SocketStart(Upgrade.STARTED), CrashStep.SocketClose(1006), CrashStep.Crash, CrashStep.Wait(46.0),
        CrashStep.Answer(0, Reply.UNAUTHORIZED), CrashStep.CancelTap, CrashStep.SocketStart(Upgrade.STARTED),
        CrashStep.SocketAck(0, "notified"),
    )

    /** A cancel queued while the alert's POST is out, refused, and then the POST answers that the contact was told. */
    @Test
    fun `a cancel dropped on a refusal comes back when the alert's answer arrives`() = holds(
        CrashStep.SocketStart(Upgrade.STARTED), CrashStep.SocketClose(1006), CrashStep.Crash, CrashStep.Wait(46.0),
        CrashStep.CancelTap, CrashStep.Answer(1, Reply.UNAUTHORIZED), CrashStep.Answer(0, Reply.NOTIFIED),
    )

    /** A refusal that comes while the cancel's POST is out is not told to the rider when that POST then lands. */
    @Test
    fun `a cancel whose post lands after a refusal is not told as unconfirmed`() = holds(
        CrashStep.SocketStart(Upgrade.STARTED), CrashStep.SocketClose(1006), CrashStep.Crash, CrashStep.Wait(46.0),
        CrashStep.Answer(0, Reply.NOTIFIED), CrashStep.CancelTap, CrashStep.SocketStart(Upgrade.REFUSED_401),
        CrashStep.Answer(0, Reply.NO_CONTENT),
    )

    /** A late 401 to an alert POST of an incident already over still marks its credential refused. */
    @Test
    fun `a late refusal for an incident already over is still a refusal`() = holds(
        CrashStep.SocketStart(Upgrade.STARTED), CrashStep.SocketClose(1006), CrashStep.Crash, CrashStep.Wait(46.0),
        CrashStep.CancelTap, CrashStep.Answer(0, Reply.UNAUTHORIZED), CrashStep.Answer(0, Reply.SERVER), CrashStep.Wait(5.0),
    )

    /** A cancel given up after the relay answered the alert: the rider is told. */
    @Test
    fun `a cancel given up after the relay answered is told`() = holds(
        CrashStep.SocketStart(Upgrade.STARTED), CrashStep.SocketClose(1006), CrashStep.Crash, CrashStep.Wait(46.0),
        CrashStep.Answer(0, Reply.NOTIFIED), CrashStep.CancelTap, CrashStep.Answer(0, Reply.SERVER),
        CrashStep.Wait(620.0),
    )

    /**
     * Hands-free ends while the only cancel was dropped (its credential refused before the relay answered);
     * the alert's answer then arrives: the cancel is owed again and the crash timer starts again for it.
     */
    @Test
    fun `a cancel owed again after the session ended is still sent`() = holds(
        CrashStep.SocketStart(Upgrade.STARTED), CrashStep.Crash, CrashStep.Wait(120.0), CrashStep.CancelTap,
        CrashStep.Answer(1, Reply.UNAUTHORIZED), CrashStep.HandsFreeOff, CrashStep.Answer(0, Reply.NOTIFIED),
        CrashStep.Answer(0, Reply.SERVER), CrashStep.Wait(31.0), CrashStep.Wait(31.0),
    )

    /** A cancel sent on the socket while not owed (the relay had refused the alert's body), then owed after all: it keeps the cadence. */
    @Test
    fun `a cancel owed after an answer keeps its cadence`() = holds(
        CrashStep.SocketStart(Upgrade.STARTED), CrashStep.Crash, CrashStep.Wait(120.0), CrashStep.Answer(0, Reply.BAD_REQUEST),
        CrashStep.CancelTap, CrashStep.Wait(8.0), CrashStep.SocketAck(1, "failed"), CrashStep.Wait(120.0),
    )

    /** A cancel kept back by the 30-a-minute cap is posted once there is room, not a whole step of its cadence later. */
    @Test
    fun `a cancel kept back by the cap goes once there is room`() = holds(
        CrashStep.SocketStart(Upgrade.STARTED), CrashStep.SocketClose(1006),
        CrashStep.Crash, CrashStep.Wait(46.0), CrashStep.CancelTap, CrashStep.Crash, CrashStep.Wait(46.0), CrashStep.CancelTap,
        CrashStep.Crash, CrashStep.Wait(46.0), CrashStep.CancelTap, CrashStep.Crash, CrashStep.Wait(46.0), CrashStep.AnswerNewest(Reply.NOTIFIED),
        CrashStep.CancelTap, CrashStep.Crash, CrashStep.RetryAll(60.0), CrashStep.SocketStart(Upgrade.STARTED), CrashStep.Wait(5.0),
    )

    /** A cancel brought back from disk waits for a credential its relay has not refused, and goes with the next one typed. */
    @Test
    fun `a cancel brought back from disk is not bound to a refused credential`() = holds(
        CrashStep.SocketStart(Upgrade.STARTED), CrashStep.Crash, CrashStep.Wait(46.0), CrashStep.CancelTap, CrashStep.SignOut(true),
        CrashStep.Relaunch, CrashStep.EditToken, CrashStep.SocketStart(Upgrade.REFUSED_401), CrashStep.EditToken,
    )

    /** The "may not know" line of an earlier incident, heard back during a new one, does not call the new one off. */
    @Test
    fun `the told line heard back does not cancel a new incident`() = holds(
        CrashStep.SocketStart(Upgrade.STARTED), CrashStep.SocketClose(1006), CrashStep.Crash, CrashStep.Wait(46.0),
        CrashStep.Answer(0, Reply.NOTIFIED), CrashStep.CancelTap, CrashStep.Answer(0, Reply.BAD_REQUEST),
        CrashStep.SocketStart(Upgrade.STARTED), CrashStep.Crash, CrashStep.HearBack(0, 2), CrashStep.HearBack(0, 0), CrashStep.Wait(46.0),
    )

    /** With no socket, the alert's POST out for a long while and then answered "try again": the next POST keeps the cadence. */
    @Test
    fun `an alert whose post was answered late is sent again on its cadence`() = holds(
        CrashStep.SocketStart(Upgrade.FORBIDDEN_403), CrashStep.Crash, CrashStep.Wait(120.0), CrashStep.Answer(0, Reply.TOO_MANY),
        CrashStep.Wait(14.0),
    )

    /** A cancel owed when the app is killed is shown and tried again when it starts. */
    @Test
    fun `an owed cancel survives the app being killed`() = holds(
        CrashStep.SocketStart(Upgrade.STARTED), CrashStep.SocketClose(1006), CrashStep.Crash, CrashStep.Wait(46.0),
        CrashStep.Answer(0, Reply.NOTIFIED), CrashStep.CancelTap, CrashStep.Relaunch, CrashStep.Wait(31.0), CrashStep.Answer(0, Reply.NO_CONTENT),
    )

    /**
     * A cancel whose POST is still out when its ten minutes end, and the app is killed before that answer:
     * the rider is not told meanwhile; the next launch gives it up and tells the rider then.
     */
    @Test
    fun `a cancel outliving the app with its post out is told on the next launch`() = holds(
        CrashStep.SocketStart(Upgrade.STARTED), CrashStep.SocketClose(1006), CrashStep.Crash, CrashStep.Wait(46.0),
        CrashStep.Answer(0, Reply.NOTIFIED), CrashStep.CancelTap, CrashStep.Wait(620.0), CrashStep.Relaunch,
    )

    /**
     * A cancel owed when the app is killed comes back with its notice up. Past its ten minutes with a POST still
     * out, it is put away on the next launch without a word, and nothing is kept for it.
     */
    @Test
    fun `a cancel brought back and given up with its post out is put away silently`() = holds(
        CrashStep.SocketStart(Upgrade.STARTED), CrashStep.Crash, CrashStep.Wait(46.0), CrashStep.CancelTap, CrashStep.Relaunch,
        CrashStep.Wait(620.0), CrashStep.Relaunch,
    )

    /** The relay answers a cancel with 204 only: a 200 about the alert, on a cancel's POST, does not take the cancel as landed. */
    @Test
    fun `a cancel whose post is answered about the alert is still owed`() = holds(
        CrashStep.SocketStart(Upgrade.STARTED), CrashStep.SocketClose(1006), CrashStep.Crash, CrashStep.Wait(46.0),
        CrashStep.Answer(0, Reply.NOTIFIED), CrashStep.CancelTap, CrashStep.Answer(0, Reply.NOTIFIED), CrashStep.Wait(16.0),
    )

    /**
     * An alert posted with no socket, then a session started on a credential nothing refused: nothing is sent
     * early; the next attempt waits for its cadence.
     */
    @Test
    fun `a session starting on a pair nothing held back sends no alert early`() = holds(
        CrashStep.SocketStart(Upgrade.STARTED), CrashStep.SocketClose(1006), CrashStep.Crash, CrashStep.Wait(45.5),
        CrashStep.SocketStart(Upgrade.STARTED), CrashStep.Wait(1.0),
    )

    /** A cancel owed with a pair, then a session started again on it right away: it keeps its cadence too. */
    @Test
    fun `a session starting again on the same pair sends no owed cancel early`() = holds(
        CrashStep.SocketStart(Upgrade.STARTED), CrashStep.Crash, CrashStep.Wait(46.0), CrashStep.SocketAck(0, "notified"),
        CrashStep.CancelTap, CrashStep.SocketClose(1006), CrashStep.SocketStart(Upgrade.STARTED),
        CrashStep.Answer(0, Reply.TIMEOUT), CrashStep.Wait(2.0),
    )

    /**
     * An owed cancel whose credential the relay refused goes at once with the next credential the relay accepts,
     * so its cadence does not apply to it: here a session started on a newly typed token (found by seed 9882912).
     */
    @Test
    fun `a session starting on a new credential sends a cancel held by a refusal at once`() = holds(
        CrashStep.SocketStart(Upgrade.STARTED), CrashStep.SocketClose(1006), CrashStep.Crash, CrashStep.Wait(46.0),
        CrashStep.Answer(0, Reply.NOTIFIED), CrashStep.CancelTap, CrashStep.Answer(0, Reply.FORBIDDEN), CrashStep.EditToken,
        CrashStep.Wait(1.0), CrashStep.SocketStart(Upgrade.STARTED), CrashStep.Wait(35.0),
    )

    /**
     * The credential is refused, accepted again, and its alert sent unanswered, so that the crash screen shows the
     * line about no answer; refused once more, the signed-out line is back on the screen, said no second time
     * (found by seed 28413372).
     */
    @Test
    fun `the signed-out line is shown again when the credential is refused a second time`() = holds(
        CrashStep.SocketStart(Upgrade.STARTED), CrashStep.Crash, CrashStep.SocketClose(1006), CrashStep.SocketStart(Upgrade.REFUSED_401),
        CrashStep.Locate(LocateMode.LATE), CrashStep.Wait(46.0), CrashStep.SocketStart(Upgrade.STARTED), CrashStep.LocationArrives, CrashStep.Wait(12.0),
        CrashStep.SocketClose(1006), CrashStep.SocketStart(Upgrade.REFUSED_401), CrashStep.Wait(1.0),
    )

    /**
     * A cancel whose POST is still out when its ten minutes end is not told about. That POST then brings the
     * alert's answer after all (a 200 about the alert, not a 204 for the cancel): the relay took the alert and the
     * cancel never landed, so the rider is told then.
     */
    @Test
    fun `a cancel given up while its post is out is told when that post brings the alert's answer`() = holds(
        CrashStep.SocketStart(Upgrade.STARTED), CrashStep.Crash, CrashStep.Wait(46.0), CrashStep.CancelTap,
        CrashStep.Wait(31.0), CrashStep.Wait(16.0), CrashStep.Wait(620.0), CrashStep.HandsFreeOff,
        CrashStep.Answer(0, Reply.NOTIFIED), CrashStep.Wait(31.0), CrashStep.Wait(1.0),
    )

    /**
     * The same after a refusal of the credential while the cancel's POST was out (the alert's POST answered 401):
     * the answer on that POST counts even though the incident is long over by then, so the rider is still told.
     */
    @Test
    fun `a cancel given up while its post is out is still told when its credential was refused meanwhile`() = holds(
        CrashStep.SocketStart(Upgrade.STARTED), CrashStep.SocketClose(1006), CrashStep.Crash, CrashStep.Wait(46.0),
        CrashStep.CancelTap, CrashStep.Wait(120.0), CrashStep.Answer(0, Reply.UNAUTHORIZED), CrashStep.Wait(620.0),
        CrashStep.Answer(0, Reply.NOTIFIED),
    )

    /**
     * The same while another incident is open with the refused credential: the notice shows at once, and the line
     * waits for that incident to end (found by seed 5978845).
     */
    @Test
    fun `the line for a cancel given up by its post's answer waits for the incident on screen to end`() = holds(
        CrashStep.SocketStart(Upgrade.STARTED), CrashStep.SocketClose(1006), CrashStep.Crash, CrashStep.Wait(46.0),
        CrashStep.CancelTap, CrashStep.Wait(120.0), CrashStep.Answer(0, Reply.UNAUTHORIZED), CrashStep.Wait(620.0),
        CrashStep.Crash, CrashStep.Wait(46.0), CrashStep.Wait(2.0), CrashStep.AnswerNewest(Reply.NOTIFIED), CrashStep.CancelTap,
    )

    /**
     * The relay's answer to an alert arrives long after its incident was settled and forgotten (its cancel was refused
     * for good, more than 11 minutes ago): nothing is said or shown of that answer. An answer to a cancel's own POST is
     * not forgotten, since the cancel is owed until that answer (see the test above).
     */
    @Test
    fun `an answer for an incident long over is forgotten`() = holds(
        CrashStep.SocketStart(Upgrade.STARTED), CrashStep.SocketClose(1006), CrashStep.Crash, CrashStep.Wait(46.0),
        CrashStep.CancelTap, CrashStep.Answer(1, Reply.BAD_REQUEST), CrashStep.Wait(680.0), CrashStep.Answer(0, Reply.NOTIFIED),
    )

    /**
     * The same, but with the alert's POST refused for good while the cancel's was out, and the relay's answer to
     * the alert arriving on that cancel's POST (found by seed 9677018): it is not forgotten, since that POST was
     * on its way until then. The relay answered the alert and the cancel never landed, so the rider is told.
     */
    @Test
    fun `an answer on a cancel's own post for an incident long over is not forgotten`() = holds(
        CrashStep.SocketStart(Upgrade.STARTED), CrashStep.SocketClose(1006), CrashStep.Crash, CrashStep.Wait(46.0),
        CrashStep.CancelTap, CrashStep.Answer(0, Reply.BAD_REQUEST), CrashStep.Wait(680.0), CrashStep.Answer(0, Reply.NOTIFIED),
    )

    private companion object {
        val FIXED_SEEDS = (1L..300L).map { it * 104729L }
    }
}

enum class Upgrade { STARTED, REFUSED_401, FORBIDDEN_403, SERVER_5XX }
enum class LocateMode { AT_ONCE, LATE, NEVER }
/** An HTTP answer to a crash POST. The relay answers a cancel with 204 only; an ack on one is read as what it says about the alert. */
enum class Reply(val status: Int?, val ack: String? = null) {
    NOTIFIED(200, "notified"), FAILED(200, "failed"), UNCONFIGURED(200, "unconfigured"), NO_CONTENT(204), BAD_REQUEST(400),
    UNAUTHORIZED(401), FORBIDDEN(403), TOO_MANY(429), SERVER(500), TIMEOUT(null)
}

/** One thing that happens. Each does nothing where it cannot happen, so any sublist is still a valid sequence. */
sealed interface CrashStep {
    /** A crash: impact at speed, then stillness (only while armed with nothing under way). */
    data object Crash : CrashStep
    data class Wait(val seconds: Double) : CrashStep
    /** How the next location request is answered. */
    data class Locate(val mode: LocateMode) : CrashStep
    /** The location asked for (when it is answered late) arrives. */
    data object LocationArrives : CrashStep
    data object CancelTap : CrashStep
    /** A final transcript from the rider. */
    data class Say(val text: String) : CrashStep
    /** One of the phone's own lines said so far ([back]-th most recent), heard back as a final transcript: whole, or its first or second half. */
    data class HearBack(val back: Int, val part: Int) : CrashStep
    /** Hands-free on (if it was off) and its socket tries to start with the pair in use. */
    data class SocketStart(val outcome: Upgrade) : CrashStep
    data class SocketClose(val code: Int) : CrashStep
    /** The socket still looks open, but nothing sent arrives and nothing comes back. */
    data object SocketSilent : CrashStep
    /** A crash.ack on the socket for the [back]-th most recent incident whose alert went out. */
    data class SocketAck(val back: Int, val status: String) : CrashStep
    /** Answers the [pick]-th POST still out (any order). */
    data class Answer(val pick: Int, val reply: Reply) : CrashStep
    data object HandsFreeOff : CrashStep
    data class EditRelay(val relay: Int) : CrashStep
    data object EditToken : CrashStep
    data class SignOut(val inUse: Boolean) : CrashStep
    data class SignIn(val relay: Int) : CrashStep
    data class LogOnly(val on: Boolean) : CrashStep
    data object DismissNotice : CrashStep
    /** The app is killed (POSTs out are lost with it) and started again; only with no incident open. */
    data object Relaunch : CrashStep
    /** One of the phone's own lines ([line] of [OWN_LINES]), in either language, heard back as a final transcript: whole, or its first or second half. */
    data class HearOwn(val line: Int, val english: Boolean, val part: Int) : CrashStep
    /** The app's language changes. */
    data class Language(val english: Boolean) : CrashStep
    /** Answers the POST that went out last. */
    data class AnswerNewest(val reply: Reply) : CrashStep
    /** For [seconds], every crash POST is answered with a timeout as soon as it is out. */
    data class RetryAll(val seconds: Double) : CrashStep
}

/** Whether [text] is this line, in either language (the app's language may change between saying and showing it). */
private fun Str.says(text: String?) = text == zh || text == en

/** The phone's own crash lines, as this test names them: the check-in, the signed-out line, each answer line and the "may not know" line. */
private val OWN_LINES = listOf(Str.CRASH_CHECK_SPOKEN, Str.CRASH_SIGNED_OUT, Str.CRASH_NOTIFIED, Str.CRASH_NO_CHANNEL,
    Str.CRASH_NOTIFY_FAILED, Str.CRASH_CANCEL_UNCONFIRMED)

/** The cadence an unanswered alert and an owed cancel keep, as the rule states it: 1, 2, 4, 8, 8, 8 s, then 30 s. */
private fun cadenceS(attempts: Int): Double = if (attempts > 6) 30.0 else minOf(8.0, Math.pow(2.0, (attempts - 1).toDouble()))
private const val POSTS_PER_MINUTE = 30
private const val GIVE_UP_S = 600.0
private const val WALL_START = 1_800_000_000_000L

/**
 * What the rider may say, and whether it calls the incident off, as the cancel rule's cases state it
 * (echo-rule.md): the test's own table, not the app's rule.
 */
private val SAID = mapOf(
    "我没事" to true, "取消" to true, "我没事了" to true, "没事没事" to true, "I'm OK" to true, "false alarm" to true,
    "I'm OK, cancel it" to true, "我没事 你还好吗" to true,
    "不是没事" to false, "没事吧" to false, "I'm not OK" to false, "I don't want to cancel" to false, "ok" to false,
    "我没事或点一下屏幕" to false, "say I'm OK" to false,
)

/** One sequence's world: the runtime under test, the seams around it, and what has been observed. */
internal class CrashWorld private constructor(private val stats: Stats?) {
    private val app = ApplicationProvider.getApplicationContext<Application>()
    private val relays = listOf("wss://a.example/agent", "wss://b.example/agent")
    private var relay = 0
    private val tokens = mutableMapOf(0 to "a1", 1 to "b1")
    private var tokenSerial = 1
    fun route() = CrashRoute(relays[relay], tokens.getValue(relay))

    private var handsFree = false
    private var logOnly = false
    /** The pair a session is started with on the socket; null while none is. */
    private var socketPair: CrashRoute? = null
    private var socketSilent = false
    private var locateMode = LocateMode.AT_ONCE
    private var locateWaiter: CompletableDeferred<Pair<Double, Double>?>? = null

    private class Post(val kind: CrashPost, val incident: String, val pair: CrashRoute, val done: (CrashPostResult) -> Unit)
    private val outstanding = mutableListOf<Post>()
    /** The POST whose answer the phone is reading now. */
    private var answering: Post? = null
    /** The incident an answer arrived for in this step. */
    private var answeredFor: Incident? = null
    private val postTimes = mutableListOf<Double>()

    /** Everything the phone said, in order. */
    private val spokenLines = mutableListOf<String>()
    private val stepLines = mutableListOf<String>()

    /** What the relay has refused and accepted, as the phone has heard it. */
    private val refused = mutableSetOf<CrashRoute>()
    /** When the relay last accepted each pair it has not refused since, in the order things happened (two can share a moment). */
    private val accepted = mutableMapOf<CrashRoute, Long>()
    private var order = 0L
    private val signedOut = mutableSetOf<CrashRoute>()

    /** An incident as the model sees it, from the check-in on. */
    private class Incident(val serial: Int, var route: CrashRoute, val checkInAt: Double) {
        /** [route] is the credential in use when help began to be called. */
        var routeFixed = false
        /** Its id, once its first alert leaves the phone. */
        var id: String? = null
        val escalateAt get() = checkInAt + 45
        /** When the model ended it (the rider's cancel); null while open. */
        var endedAt: Double? = null
        /** Called off once help was being called: a cancel is due. */
        var cancelledAt: Double? = null
        /** When (in the order things happened, see [order]) its alert first went out. */
        var firstUsed: Long? = null
        var ackSeen = false
        var alertRejected = false
        var dropped = false
        var landed = false
        var cancel400 = false
        var told = false
        var toldStep = -1
        /** Given up at the edge of its 10 minutes while another incident was open and the notice already up: the phone may have told it. */
        var toldUnsure = false
        var revived = false
        /** Not kept when the app was killed: the app knows nothing of it any more. */
        var forgotten = false
        /** Brought back from disk and not sent since: it takes the credential the app has for its relay. */
        val waiting get() = revived && lastCancelPair == null
        var ackLines = 0
        var signedOutLines = 0
        var signedOutStep = -1
        var alertOut = false
        val attempts = mutableMapOf(CrashPost.ALERT to mutableListOf<Double>(), CrashPost.CANCEL to mutableListOf())
        var socketSends = 0
        /** A socket send after the second one, at this time, still waiting for its POST. */
        var postOwedAt: Double? = null
        var lastCancelPair: CrashRoute? = null
        /** When its cancel was last posted: a socket send gets no answer, so only a POST keeps a cancel going. */
        var cancelPostedAt: Double? = null
        /** When its last cancel POST was answered: while one is out, the cancel counts as being tried. */
        var lastCancelAnswer: Double? = null
        var lastAlertAnswer: Double? = null
        var availableSince: Double? = null
        /** An answer for it arrived while its outcome had not been said: it must be said in this step. */
        var ackMustBeSaid = false
        val givenUp get(): (Double) -> Boolean = { t -> cancelledAt?.let { t >= it + GIVE_UP_S } == true }
    }
    private val incidents = mutableListOf<Incident>()
    private val byId = mutableMapOf<String, Incident>()
    /** The incident open now (check-in to the rider's cancel), as the model has it. */
    private var open: Incident? = null
    /** The incidents told while another was open: their "may not know" lines wait for it to end. */
    private val toldHeld = mutableListOf<Incident>()
    /** The line may be waiting too: an incident given up while another was open may have been told. */
    private var toldHeldMaybe = false
    private var lastDismissStep = -1
    private var step = 0
    /** The step's event may start an attempt off its cadence (an acceptance, an answer, the rider's cancel). */
    private var exempt = false
    private var violation: String? = null
    private var released = 0
    /** Crash events that left the phone. */
    private var sends = 0
    private var everHeld = false
    /** Rare states this sequence reached. */
    private val reached = mutableSetOf<String>()

    private lateinit var scope: CoroutineScope
    private lateinit var runtime: CrashRuntime
    private val controller get() = runtime.controller
    private var wakeLock: android.os.PowerManager.WakeLock? = null

    init {
        app.getSharedPreferences("max_crash", Context.MODE_PRIVATE).edit().clear().commit()
        launch()
    }

    /** Starts the app's crash runtime, as a launch does. */
    private fun launch() {
        // Each launch is judged on its own: one killed while still needed never lets go, and need not.
        released = 0; everHeld = false
        scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)
        runtime = CrashRuntime(app, scope,
            speed = { null }, locate = { locate() }, speak = { spoken(it) }, send = { text, pair -> send(text, pair) },
            post = { kind, json, pair, done -> post(kind, json, pair, done) }, route = { route() }, resolved = {},
            released = { released++ }, refused = { askedToSignIn(it) },
            // The wall clock moves with the fake one, as it does with the real one.
            wall = { WALL_START + SystemClock.elapsedRealtime() })
        runtime.settings = CrashSettings(logOnly = logOnly)
        wakeLock = ShadowPowerManager.getLatestWakeLock()
    }

    private fun now() = SystemClock.elapsedRealtimeNanos() / 1e9
    private fun violated(text: String) { if (violation == null) violation = "$text (step $step, ${"%.2f".format(now())} s)" }
    private fun shown() = runtime.ui.value
    private fun shownIncident() = shown().phase.incident
    /** A credential the relay accepted at [url] after [x]'s alert first went out, and not refused since. */
    private fun newerAccepted(x: Incident, url: String) = accepted.any { (pair, at) -> pair.url == url && at > (x.firstUsed ?: Long.MAX_VALUE) && pair !in refused }

    private suspend fun locate(): Pair<Double, Double>? = when (locateMode) {
        LocateMode.AT_ONCE -> 31.2 to 121.4
        LocateMode.LATE -> CompletableDeferred<Pair<Double, Double>?>().also { locateWaiter = it }.await()
        LocateMode.NEVER -> awaitCancellation()
    }

    private val ackTexts = listOf(Str.CRASH_NOTIFIED, Str.CRASH_NO_CHANNEL, Str.CRASH_NOTIFY_FAILED).flatMap { listOf(it.zh, it.en) }

    private fun spoken(text: String) {
        spokenLines += text; stepLines += text
        val x = open
        when {
            ackTexts.any { text.startsWith(it) } -> {
                if (x == null || x.endedAt != null || !escalated(x)) violated("I2: an ack line said with no incident open to take it")
                answeredFor?.let { if (it !== x) violated("I3: the answer for incident ${it.serial} said while incident ${x?.serial} is open") }
                x?.let { it.ackLines++ }
            }
            Str.CRASH_SIGNED_OUT.says(text) -> x?.let { it.signedOutLines++; it.signedOutStep = step } ?: violated("I6: signed-out line with no incident")
        }
    }
    /** Help is being called for [x] (the screen says so, and the model's clock agrees). */
    private fun escalated(x: Incident) = now() >= x.escalateAt

    private fun send(text: String, pair: CrashRoute): Boolean {
        if (socketPair != pair) return false
        val json = JSONObject(text)
        sent(if (json.getString("type") == "crash.alert") CrashPost.ALERT else CrashPost.CANCEL, json.getString("incidentId"), pair, post = false)
        // A silent socket takes it too, and it vanishes.
        return true
    }

    private fun post(kind: CrashPost, json: String, pair: CrashRoute, done: (CrashPostResult) -> Unit) {
        val id = JSONObject(json).getString("incidentId")
        sent(kind, id, pair, post = true)
        outstanding += Post(kind, id, pair, done)
    }

    /** Checks one event leaving the phone, at the moment it leaves. */
    private fun sent(kind: CrashPost, id: String, pair: CrashRoute, post: Boolean) {
        val t = now()
        var x = byId[id]
        if (x == null) {
            // The open incident's first alert names it.
            val o = open
            // A cancel sent at once, on the socket, for an incident whose alert never left names it too.
            val called = incidents.lastOrNull { it.id == null && it.cancelledAt == now() }
            if (kind == CrashPost.ALERT && o != null && o.id == null && o.endedAt == null) { o.id = id; byId[id] = o; x = o }
            else if (kind == CrashPost.CANCEL && !post && called != null) { called.id = id; byId[id] = called; x = called }
            else { violated("I2: $kind for $id, no incident the model has open"); return }
        }
        sends++
        if (pair in refused) violated("I5: $kind for $id sent with a refused credential")
        if (kind == CrashPost.ALERT) {
            if (!x.routeFixed) { x.route = route(); x.routeFixed = true }
            if (x.cancelledAt != null || x.endedAt != null) violated("I2: alert for $id sent after the rider cancelled")
            if (pair != x.route) violated("I4: alert for $id sent with $pair, not ${x.route}")
            if (!escalated(x)) violated("I2: alert for $id before help was to be called")
            x.alertOut = true; x.firstUsed = x.firstUsed ?: ++order
            if (post) x.postOwedAt = null
            // From the third socket send on, a POST goes with it unless one is already out.
            else if (++x.socketSends > 2 && outstanding.none { it.kind == CrashPost.ALERT && it.incident == id }) x.postOwedAt = t
        } else {
            if (pair.url != x.route.url) violated("I4: cancel for $id sent to another relay")
            else if (pair != x.route && pair != x.lastCancelPair && !x.waiting && !(pair in accepted && accepted.getValue(pair) > (x.firstUsed ?: Long.MAX_VALUE)))
                violated("I4: cancel for $id sent with $pair, a credential its relay has not accepted since the alert went with ${x.route}")
            if (x.cancelledAt == null) violated("I2: cancel for $id that the rider did not call off")
            if (x.revived && pair.token.isEmpty() && pair !in accepted) violated("I9: a cancel brought back from disk sent with no credential")
            x.lastCancelPair = pair
        }
        if (post) {
            if (kind == CrashPost.CANCEL) x.cancelPostedAt = t
            if (outstanding.any { it.kind == kind && it.incident == id }) violated("I8: a second $kind POST for $id while one is out")
            postTimes.removeAll { t - it >= 60 }
            if (postTimes.size >= POSTS_PER_MINUTE) violated("I8: more than $POSTS_PER_MINUTE crash POSTs in a minute")
            postTimes += t
            if (postTimes.size == POSTS_PER_MINUTE) reached += "30 crash POSTs in a minute"
        }
        val attempts = x.attempts.getValue(kind)
        if (attempts.lastOrNull() != t) {
            if (attempts.isNotEmpty() && !exempt && t - attempts.last() < cadenceS(attempts.size) - 1e-3)
                violated("I8: $kind attempt ${attempts.size + 1} for $id after ${"%.2f".format(t - attempts.last())} s")
            attempts += t
        }
    }

    private fun askedToSignIn(pair: CrashRoute) {
        if (answering?.let { it.kind == CrashPost.CANCEL && byId[it.incident]?.revived == true } == true)
            violated("I9: sign-in asked for the refusal of a cancel brought back from disk")
        if (pair != route()) violated("I9: sign-in asked for $pair, not the credential in use")
        if (pair in signedOut) violated("I9: sign-in asked for a credential the rider signed out of")
    }

    /** A refusal pauses everything bound to [pair], the open incident's alert included, until the relay accepts it again. */
    private fun refuse(pair: CrashRoute) { refused += pair; accepted.remove(pair) }
    private fun accept(pair: CrashRoute) { refused -= pair; accepted[pair] = ++order; signedOut -= pair }

    /** Every step applied, the settling ones included. */
    private val applied = mutableListOf<CrashStep>()

    fun apply(s: CrashStep) {
        step++
        applied += s
        stepLines.clear()
        ShadowToneGenerator.reset()
        val refusedBefore = refused.toSet()
        val stepStart = now()
        val shownBefore = shown()
        val openBefore = open
        val owedBefore = incidents.count { owed(it) }
        answeredFor = null
        when (s) {
            CrashStep.Crash -> if (handsFree && open == null) crash()
            is CrashStep.Wait -> Unit
            is CrashStep.Locate -> locateMode = s.mode
            CrashStep.LocationArrives -> { locateWaiter?.complete(31.2 to 121.4); locateWaiter = null }
            CrashStep.CancelTap -> { exempt = true; riderCancels(shownBefore); controller.cancel() }
            is CrashStep.Say -> {
                exempt = true
                if (SAID.getValue(s.text)) riderCancels(shownBefore)
                controller.transcript(s.text)
            }
            is CrashStep.HearBack -> if (spokenLines.isNotEmpty()) {
                val line = spokenLines[spokenLines.size - 1 - s.back % spokenLines.size]
                val heard = when (s.part % 3) { 0 -> line; 1 -> line.take(line.length / 2); else -> line.drop(line.length / 2) }
                if (open != null) reached += "a line of the phone's heard back during an incident"
                controller.transcript(heard)
            }
            is CrashStep.SocketStart -> socketStart(s.outcome)
            is CrashStep.SocketClose -> socketClose(s.code)
            CrashStep.SocketSilent -> if (socketPair != null) socketSilent = true
            is CrashStep.SocketAck -> socketAck(s)
            is CrashStep.Answer -> answer(s)
            is CrashStep.AnswerNewest -> if (outstanding.isNotEmpty()) answer(CrashStep.Answer(outstanding.size - 1, s.reply))
            CrashStep.HandsFreeOff -> handsFreeOff()
            is CrashStep.EditRelay -> { if (s.relay != relay && owedBefore > 0) reached += "the relay edited with a cancel pending"; relay = s.relay }
            CrashStep.EditToken -> tokens[relay] = "${"ab"[relay]}${++tokenSerial}"
            is CrashStep.SignOut -> if (s.inUse) {
                // The view model's logout: the credential in use is let go of and hands-free ends.
                val pair = route(); signedOut += pair; controller.riderSignedOut(pair); tokens[relay] = ""; handsFreeOff()
            }
            is CrashStep.SignIn -> {
                if (s.relay != relay && owedBefore > 0) reached += "the relay edited with a cancel pending"
                relay = s.relay; tokens[relay] = "${"ab"[relay]}${++tokenSerial}"
                exempt = true; accept(route()); controller.credentialAccepted(route())
            }
            is CrashStep.LogOnly -> { logOnly = s.on; runtime.settings = runtime.settings.copy(logOnly = s.on) }
            CrashStep.DismissNotice -> { lastDismissStep = step; controller.dismissNotice() }
            CrashStep.Relaunch -> if (open == null) relaunch()
            is CrashStep.HearOwn -> {
                val key = OWN_LINES[s.line % OWN_LINES.size]
                val line = if (s.english) key.en else key.zh
                val heard = when (s.part % 3) { 0 -> line; 1 -> line.take(line.length / 2); else -> line.drop(line.length / 2) }
                if (open != null) {
                    reached += "a line of the phone's heard back during an incident"
                    if (key == Str.CRASH_CANCEL_UNCONFIRMED && !s.english && s.part % 3 != 1) reached += "the \"may not know\" line heard back during an incident"
                }
                controller.transcript(heard)
            }
            is CrashStep.Language -> Localization.forTest(if (s.english) AppLanguage.EN else AppLanguage.ZH)
            is CrashStep.RetryAll -> repeat((s.seconds * 4).toInt()) {
                while (outstanding.isNotEmpty() && violation == null) answer(CrashStep.Answer(0, Reply.TIMEOUT))
                shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(250))
            }
        }
        exempt = false
        val looper = shadowOf(Looper.getMainLooper())
        if (s is CrashStep.Wait) looper.idleFor(Duration.ofMillis((s.seconds * 1000).toLong())) else looper.idle()
        after(refusedBefore, stepStart, openBefore)
    }

    /** The rider calls the open incident off: a cancel is due when help was already being called. */
    private fun riderCancels(shownBefore: CrashUi) {
        val x = open ?: return
        x.endedAt = now()
        if (shownBefore.phase == CrashPhase.ESCALATED) {
            x.cancelledAt = now()
            if (x.ackSeen) reached += "an incident taken, then called off"
        }
        open = null
    }

    private fun crash() {
        if (!logOnly) open = Incident(incidents.size, route(), now()).also { incidents += it }
        val start = now() - .6
        for ((at, speed) in listOf(0.0 to 25.0, .03 to 25.0, .6 to 0.0)) controller.sample(CrashSample(start + at, 5.0, 0.0, speed))
        if (!logOnly && stepLines.none { Str.CRASH_CHECK_SPOKEN.says(it) }) violated("D7: the check-in line was not said")
        if (logOnly && stepLines.isNotEmpty()) violated("D7: something said for a crash only logged")
    }

    private fun socketStart(outcome: Upgrade) {
        if (!handsFree) { handsFree = true; runtime.arm() }
        if (socketPair != null) return
        val pair = route()
        when (outcome) {
            Upgrade.STARTED -> {
                // Only what a refusal held back (of this pair, or of the credential an owed cancel on its relay goes
                // with: that goes with the next one the relay accepts), or a cancel brought back from disk now that
                // the relay has taken the credential for it, goes now; an unanswered alert or an owed cancel keeps its
                // cadence.
                exempt = pair in refused ||
                    incidents.any { owed(it) && it.route.url == pair.url && (it.waiting || (it.lastCancelPair ?: it.route) in refused) }
                socketPair = pair; socketSilent = false; accept(pair); controller.ready(pair)
            }
            // AgentSession: the credential is refused and hands-free ends.
            Upgrade.REFUSED_401 -> { refuse(pair); controller.refusedBy(pair); handsFreeOff() }
            Upgrade.FORBIDDEN_403, Upgrade.SERVER_5XX -> Unit
        }
    }

    private fun socketClose(code: Int) {
        val pair = socketPair ?: return
        socketPair = null
        when (code) {
            1008 -> { refuse(pair); controller.refusedBy(pair); handsFreeOff() }
            4001, 4003 -> handsFreeOff()
            else -> Unit
        }
    }

    private fun handsFreeOff() { handsFree = false; socketPair = null; runtime.sessionEnded() }

    private fun socketAck(s: CrashStep.SocketAck) {
        if (socketPair == null || socketSilent) return
        val out = incidents.filter { it.alertOut && it.id != null }.reversed()
        if (out.isEmpty()) return
        val x = out[s.back % out.size]
        ackArrives(x)
        controller.ack(x.id!!, s.status, null)
    }

    private fun ackArrives(x: Incident) {
        exempt = true
        if (x.forgotten) return
        // Over more than 11 minutes ago with nothing owed, shown or on its way: the phone has forgotten it.
        val ended = x.endedAt
        if (ended != null && now() - ended > GIVE_UP_S + 60 && !owed(x) && outstanding.none { it.incident == x.id && it.kind == CrashPost.CANCEL } &&
            !(x.told && !x.landed && x.toldStep > lastDismissStep)) { reached += "an answer for an incident long over"; return }
        answeredFor = x
        val o = open
        if (o != null && o !== x && escalated(o) && !o.ackSeen) reached += "an answer for an earlier incident while help is called for another"
        if (o != null && o !== x) reached += "an answer for another incident while one is on screen"
        if (x.signedOutLines > 0 && !x.ackSeen) reached += "an answer after the signed-out line"
        if (o === x && escalated(x) && x.ackLines == 0) x.ackMustBeSaid = true
        x.ackSeen = true; x.dropped = false
        if (x.cancelledAt != null) reached += "an incident taken, then called off"
    }

    private fun answer(s: CrashStep.Answer) {
        if (outstanding.isEmpty()) return
        val p = outstanding[s.pick % outstanding.size]
        val x = byId.getValue(p.incident)
        if (p.kind == CrashPost.CANCEL) x.lastCancelAnswer = now() else x.lastAlertAnswer = now()
        // What the relay client makes of the answer (CrashRelayClient's reading of the protocol).
        val result = when {
            s.reply.ack != null -> CrashPostResult.Acked(p.incident, s.reply.ack, null)
            s.reply.status == 204 -> CrashPostResult.Taken
            s.reply.status == 400 -> CrashPostResult.Rejected
            s.reply.status == 401 || s.reply.status == 403 -> CrashPostResult.Unauthorized
            else -> CrashPostResult.Retry
        }
        when (result) {
            is CrashPostResult.Acked -> { accept(p.pair); ackArrives(x) }
            CrashPostResult.Taken -> { accept(p.pair); exempt = true; if (p.kind == CrashPost.CANCEL) x.landed = true }
            CrashPostResult.Unauthorized -> {
                refuse(p.pair)
                if (p.kind == CrashPost.CANCEL) reached += "a cancel POST answered 401"
            }
            CrashPostResult.Rejected -> if (p.kind == CrashPost.CANCEL) { if (!x.landed) x.cancel400 = true } else if (!x.ackSeen) x.alertRejected = true
            CrashPostResult.Retry -> Unit
        }
        if (signedOut.isNotEmpty()) reached += "a POST answered after a sign-out"
        if (x.revived && result == CrashPostResult.Unauthorized) reached += "a cancel brought back from disk refused"
        // Only now is the POST no longer out: an answer to a cancel's POST is read while the phone still has that
        // POST out, since a cancel past its ten minutes stays owed until this answer.
        outstanding.remove(p)
        answering = p
        try { p.done(result) } finally { answering = null }
    }

    /** The app is killed and started again: hands-free off, POSTs out lost; owed cancels come back from disk. */
    private fun relaunch() {
        if (incidents.any { owed(it) }) reached += "the app killed with a cancel owed"
        // What is kept on disk: each owed cancel, and whether the rider put its notice away. One whose 10 minutes end
        // within a tick of now may or may not have been given up by the runtime's clock.
        val onDisk = readOwedCancels(app.getSharedPreferences("max_crash", Context.MODE_PRIVATE).getString("owedCancels", null)).map { it.incidentId }.toSet()
        val boundary = { x: Incident -> x.cancelledAt?.let { kotlin.math.abs(now() - (it + GIVE_UP_S)) < .3 } == true }
        for (x in incidents) {
            if (owed(x) && !boundary(x) && x.id !in onDisk) violated("I1: owed cancel for incident ${x.serial} not kept on disk")
            if (x.id in onDisk && !owed(x) && !boundary(x)) violated("I1: incident ${x.serial} kept on disk with nothing owed")
        }
        val kept = incidents.filter { it.id in onDisk }
        scope.cancel(); shadowOf(Looper.getMainLooper()).idle()
        outstanding.clear(); handsFree = false; socketPair = null; locateWaiter = null
        // What the relay refused and accepted, and what the rider signed out of, are known in memory only: a new
        // launch starts knowing none of them. A cancel brought back never goes with no credential (signed out, the
        // app has none until a sign-in or a session the relay accepts), and its refusal never asks for a sign-in.
        refused.clear(); accepted.clear(); signedOut.clear()
        // The 30-a-minute count is kept in memory too: a new launch counts afresh.
        postTimes.clear()
        // Back, its cancel going with the credential the app has for its relay; its notice up unless put away. One
        // the rider was not told about while its 10 minutes ended (a POST of it was still out) is given up, and
        // told, by the first tick.
        // A new launch counts its attempts afresh, and knows only the credentials accepted since it started.
        for (x in kept) {
            x.attempts.getValue(CrashPost.CANCEL).clear(); x.firstUsed = ++order; x.revived = true; x.ackSeen = true
            x.lastCancelPair = null; x.availableSince = null
            val dismissedBefore = x.told && x.toldStep <= lastDismissStep
            if (!dismissedBefore && !(!x.told && x.givenUp(now()))) { x.told = true; x.toldStep = step }
        }
        // A cancel no longer owed (refused for good, or given up) is not kept: its notice went with the app.
        for (x in incidents) if (x !in kept) { x.toldStep = Int.MIN_VALUE; x.forgotten = true }
        launch()
        shadowOf(Looper.getMainLooper()).idle()
    }

    /**
     * Called off while the relay has, or may have, the alert, and not settled: the model's owed cancel. One past
     * its 10 minutes with a POST still out stays owed until that POST answers (it is not told meanwhile).
     * [at] is now, or a moment before it: the runtime's own clock may give a cancel up to a tick late.
     */
    private fun owed(x: Incident, at: Double = now()): Boolean = x.cancelledAt != null && !x.forgotten && !x.landed && !x.cancel400 &&
        (!x.givenUp(at) || outstanding.any { it.incident == x.id && it.kind == CrashPost.CANCEL }) &&
        (x.ackSeen || (x.alertOut && !x.alertRejected && !x.dropped))

    /** The checks after every step. */
    private fun after(refusedBefore: Set<CrashRoute>, stepStart: Double, openBefore: Incident?) {
        val t = now()
        val ui = shown()
        if (wakeLock?.isHeld == true) everHeld = true
        // The screen: an incident is shown exactly while the model has one open.
        val o = open
        if (o != null && escalated(o) && !o.routeFixed) { o.route = route(); o.routeFixed = true }
        if (o != null && !ui.phase.incident) violated("D8: the incident ended without the rider calling it off")
        if (o == null && ui.phase.incident) violated("I10: the crash screen is up with no incident open")
        if (o != null) {
            val since = t - o.checkInAt
            val expected = when { since < 15 -> CrashPhase.CHECK_IN; since < 45 -> CrashPhase.ALARM; else -> CrashPhase.ESCALATED }
            val late = when (expected) { CrashPhase.ALARM -> since < 15.3; CrashPhase.ESCALATED -> since < 45.3; else -> false }
            if (ui.phase != expected && !(late && ui.phase.ordinal == expected.ordinal - 1)) violated("I10: ${ui.phase} shown, ${"%.1f".format(since)} s after the check-in")
        }
        // The siren: sounding through the alarm and while help is called, silent otherwise.
        val tones = ShadowToneGenerator.getPlayedTones().size
        if (t - stepStart >= 1.2) {
            val x = openBefore
            if (x != null && open === x && stepStart >= x.checkInAt + 15.3 && tones == 0) violated("D7: the siren is silent in the alarm")
            if (openBefore == null && open == null && tones > 0) violated("I10: the siren sounds with no incident open")
            if (x != null && open === x && t <= x.checkInAt + 14.7 && tones > 0) violated("D7: the siren sounds during the check-in")
        }
        // The alert: it leaves once help is called, and after two socket sends with no answer every attempt is posted too.
        // A refusal of its credential only pauses it: once the relay accepts that credential again it goes at once.
        if (o != null && escalated(o) && !o.ackSeen && !o.alertRejected && o.route !in refused) {
            val firstDue = o.escalateAt + 0.25 + 2.5 + 0.3
            val last = o.attempts.getValue(CrashPost.ALERT).lastOrNull()
            val postOut = outstanding.any { it.incident == o.id && it.kind == CrashPost.ALERT }
            // The minute's POSTs used up, now or within a tick of now: nothing may be posted.
            val limited = postTimes.count { t - it < 60.5 } >= POSTS_PER_MINUTE
            if (last == null && t > firstDue && !limited) violated("I1: no alert sent ${"%.1f".format(t - o.escalateAt)} s after help was to be called")
            else if (last != null && !postOut && !limited && t - maxOf(last, o.lastAlertAnswer ?: last) > cadenceS(o.attempts.getValue(CrashPost.ALERT).size) + 0.6)
                violated("I8: alert not sent again for ${"%.1f".format(t - last)} s")
            if (o.postOwedAt != null && !postOut && !limited) violated("I1: alert not POSTed after two socket sends with no answer")
        }
        var tells = stepLines.count { Str.CRASH_CANCEL_UNCONFIRMED.says(it) }
        val must = mutableListOf<Incident>(); val may = mutableListOf<Incident>()
        for (x in incidents) {
            if (x.ackLines > 1) violated("I3: ack line said ${x.ackLines} times for incident ${x.serial}")
            if (x.signedOutLines > 1) violated("I3: signed-out line said ${x.signedOutLines} times for incident ${x.serial}")
            if (x.ackMustBeSaid) { x.ackMustBeSaid = false; if (x.ackLines == 0) violated("I3: an answer for incident ${x.serial} was not said") }
            // I6: help being called with a refused credential and no answer: the signed-out line, once, on the screen.
            if (x === open && t >= x.escalateAt + 0.3 && x.route in refused && !x.ackSeen && !x.alertRejected) {
                if (x.signedOutLines != 1) violated("I6: credential refused, no signed-out line for incident ${x.serial}")
                else if (!Str.CRASH_SIGNED_OUT.says(ui.message)) violated("I6: the signed-out line is not on the crash screen")
            }
            // Dropped: called off before any answer, its credential refused with no other to go with.
            val pairNow = x.lastCancelPair ?: x.route
            val inFlight = outstanding.any { it.incident == x.id && it.kind == CrashPost.CANCEL }
            val alternative = newerAccepted(x, pairNow.url)
            val blocked = if (x.waiting) !(route().url == x.route.url && route() !in refused && route().token.isNotEmpty()) && !alternative && !inFlight
                else pairNow in refused && !inFlight && !alternative
            if (x.cancelledAt != null && !x.ackSeen && blocked && !x.revived) x.dropped = true
            // I1: who must be told the contact may not know, and when.
            val cancelledAt = x.cancelledAt ?: continue
            if (!x.ackSeen || x.landed || x.told) continue
            // A POST of the cancel still out is never told about, the relay may yet take it: not at its give-up either.
            when {
                // Possibly told already, while another incident was open and the notice was up for an earlier one.
                x.toldUnsure -> may += x
                (blocked && !x.revived) || x.cancel400 || (t >= cancelledAt + GIVE_UP_S + 1 && !inFlight) -> must += x
                t >= cancelledAt + GIVE_UP_S && !inFlight -> may += x
            }
        }
        // While an incident is open the line waits (its notice does not); it is said once none is open.
        val heldBefore = toldHeld.isNotEmpty()
        val endedNow = openBefore != null && open == null
        // Said only while a notice it was held for is still up: its cancel has not landed, the rider has not put it away.
        val heldSaid = if (endedNow && toldHeld.any { it.told && !it.landed && it.toldStep > lastDismissStep }) 1 else 0
        val heldMaybe = if (toldHeldMaybe && endedNow) 1 else 0
        val (lo, hi) = when {
            open != null -> 0 to 0
            endedNow -> (if (heldSaid > 0 || must.isNotEmpty()) 1 else 0) to must.size + may.size + heldSaid + heldMaybe
            else -> must.size to must.size + may.size
        }
        if (tells < lo || tells > hi) violated("I1: \"may not know\" said $tells times; ${must.size} cancels needed it, ${may.size} at their give-up, held $heldBefore")
        // With an incident open the line waits, so one given up on the tick that ends its 10 minutes shows only in the notice.
        val mayTold = if (open != null) (if (ui.notice != null && may.isNotEmpty() && !incidents.any { it.told && !it.landed && it.toldStep > lastDismissStep }) may.size else 0)
            else (tells - must.size - heldSaid).coerceAtLeast(0)
        if (open != null && ui.notice != null && mayTold == 0 && may.isNotEmpty()) { may.forEach { it.toldUnsure = true }; toldHeldMaybe = true }
        if (open == null) toldHeldMaybe = false
        if (open != null) (must + may.take(mayTold)).forEach { if (it !in toldHeld) toldHeld += it } else toldHeld.clear()
        must.forEach { it.told = true; it.toldStep = step }
        may.take(mayTold).forEach { it.told = true; it.toldStep = step }
        var noticeExpected = incidents.any { it.told && !it.landed && it.toldStep > lastDismissStep }
        // A notice nothing certain explains settles an incident that may have been told: it was.
        val unsure = incidents.filter { it.toldUnsure && !it.told && !it.landed }
        if (ui.notice != null && !noticeExpected && unsure.isNotEmpty()) { unsure.forEach { it.told = true; it.toldStep = step }; noticeExpected = true }
        if ((ui.notice != null) != noticeExpected) violated("I1: notice ${if (noticeExpected) "missing" else "shown"}")
        if (ui.notice != null && !Str.CRASH_CANCEL_UNCONFIRMED.says(ui.notice)) violated("I1: the notice says \"${ui.notice}\"")
        if (incidents.count { owed(it) } >= 2) reached += "two cancels pending at once"
        // I1: an owed cancel keeps being tried whenever a credential its relay accepts is there.
        for (x in incidents) {
            val cancelledAt = x.cancelledAt
            if (!owed(x) || !x.ackSeen) { x.availableSince = null; continue }
            val pairNow = x.lastCancelPair ?: x.route
            val available = if (x.waiting) (route().url == x.route.url && route() !in refused && route().token.isNotEmpty()) || newerAccepted(x, x.route.url)
                else pairNow !in refused || newerAccepted(x, pairNow.url)
            if (!available) { x.availableSince = null; continue }
            val since = x.availableSince ?: t.also { x.availableSince = it }
            val last = maxOf(x.cancelPostedAt ?: cancelledAt!!, since, x.lastCancelAnswer ?: cancelledAt!!)
            val inFlight = outstanding.any { it.incident == x.id && it.kind == CrashPost.CANCEL }
            if (!inFlight && postTimes.count { t - it < 60.5 } < POSTS_PER_MINUTE && t - last > 31.5) violated("I1: owed cancel for incident ${x.serial} not tried for ${"%.1f".format(t - last)} s")
        }
        // The CPU is held while an incident is open or a cancel is on its way: one within its 10 minutes, or past
        // them with a POST still out (until that POST answers). The runtime's own clock gives a cancel up at the
        // first tick after its 10 minutes: at that moment exactly, held or let go are both right, so it is let go
        // only once nothing has needed it for longer than a tick.
        val needed = incidents.any { x -> owed(x) && (!x.givenUp(t) || outstanding.any { it.incident == x.id && it.kind == CrashPost.CANCEL }) }
        if ((open != null || needed) && wakeLock?.isHeld != true)
            violated("I10: the wake lock is not held while an incident or a cancel needs it")
        val onItsWay = incidents.any { owed(it, t - .3) }
        if (open == null && !onItsWay && wakeLock?.isHeld == true) violated("I10: the wake lock is held with nothing needing it")
    }

    /** Ends what is open and lets everything settle: every POST answered, time past every give-up. */
    private fun settle(rnd: Random) {
        if (open != null) apply(CrashStep.CancelTap)
        apply(CrashStep.HandsFreeOff)
        var rounds = 0
        while ((incidents.any { owed(it) } || outstanding.isNotEmpty()) && rounds++ < 40 && violation == null) {
            while (outstanding.isNotEmpty() && violation == null) apply(CrashStep.Answer(0, SETTLE_REPLIES.random(rnd)))
            apply(CrashStep.Wait(31.0))
        }
        apply(CrashStep.Wait(1.0))
    }

    /** I10 and the end of I1, once all is quiet. */
    private fun quiet() {
        if (open != null || shownIncident()) violated("I10: an incident still open")
        if (incidents.any { owed(it) }) violated("I10: a cancel still owed")
        if (outstanding.isNotEmpty()) violated("I10: POSTs still out")
        if (wakeLock?.isHeld == true) violated("I10: wake lock still held")
        if (everHeld && released == 0) violated("I10: the process was never let go")
        // Nothing left on the clock: no crash timer, no siren, nothing sent.
        val looper = shadowOf(Looper.getMainLooper())
        val sendsBefore = sends
        ShadowToneGenerator.reset()
        looper.idleFor(Duration.ofMinutes(15))
        if (sends != sendsBefore) violated("I10: crash events still sent")
        if (ShadowToneGenerator.getPlayedTones().isNotEmpty()) violated("I10: the siren still sounds")
        for (x in incidents) if (x.cancelledAt != null && x.ackSeen && !x.landed && !x.told && !x.toldUnsure) violated("I1: incident ${x.serial} answered and cancelled, neither landed nor told")
        if (looper.nextScheduledTaskTime != Duration.ZERO) violated("I10: the crash timer still runs")
    }

    private fun close() {
        stats?.merge(this)
        scope.cancel(); shadowOf(Looper.getMainLooper()).idle()
    }

    /** How much the sequences reached, so a generator that stopped reaching something shows. */
    class Stats {
        private var sequences = 0
        private val counts = IntArray(6)
        private val rare = sortedMapOf<String, Int>()
        internal fun merge(w: CrashWorld) {
            sequences++
            val xs = w.incidents
            listOf(xs.size, xs.count { it.ackSeen }, xs.count { it.cancelledAt != null }, xs.count { it.landed }, xs.count { it.told },
                xs.count { it.signedOutLines > 0 }).forEachIndexed { i, v -> counts[i] += v }
            for (name in RARE) rare[name] = (rare[name] ?: 0) + if (name in w.reached) 1 else 0
        }
        fun rare(): Map<String, Int> = rare
        override fun toString() = "incidents ${counts[0]}, answered ${counts[1]}, cancelled ${counts[2]}, cancels landed ${counts[3]}, " +
            "riders told ${counts[4]}, signed-out lines ${counts[5]}; sequences reaching: " + rare.entries.joinToString { "${it.key} ${it.value}" }
    }

    companion object {
        private val SETTLE_REPLIES = listOf(Reply.NO_CONTENT, Reply.TIMEOUT, Reply.UNAUTHORIZED, Reply.SERVER, Reply.NOTIFIED)
        private val WAITS = listOf(.3, 1.0, 2.0, 5.0, 8.0, 16.0, 31.0, 46.0, 120.0, 620.0)
        val RARE = listOf("two cancels pending at once", "an answer for another incident while one is on screen",
            "the relay edited with a cancel pending", "a cancel POST answered 401", "an answer after the signed-out line",
            "an incident taken, then called off", "the app killed with a cancel owed", "a line of the phone's heard back during an incident",
            "a POST answered after a sign-out", "30 crash POSTs in a minute", "the \"may not know\" line heard back during an incident",
            "an answer for an earlier incident while help is called for another", "a cancel brought back from disk refused")

        /** The first invariant [steps] break (then settled and checked once quiet), or null. */
        fun failureOf(steps: List<CrashStep>, stats: Stats? = null): String? {
            val world = CrashWorld(stats)
            try {
                for (s in steps) { world.apply(s); if (world.violation != null) return world.violation }
                world.settle(Random(0))
                if (world.violation == null) world.quiet()
                return world.violation?.let { "$it\nwhile settling: ${code(world.applied.drop(steps.size)).replace(",\n", ", ")}" }
            } finally { world.close() }
        }

        fun generate(rnd: Random): List<CrashStep> = buildList {
            add(CrashStep.SocketStart(Upgrade.STARTED))
            repeat(rnd.nextInt(3, 7)) {
                if (rnd.nextBoolean()) addAll(fragment(rnd))
                repeat(rnd.nextInt(2, 10)) { add(pick(rnd)) }
            }
        }

        /** A stretch that makes a rare state likely; the random steps around it vary it. */
        private fun fragment(rnd: Random): List<CrashStep> = buildList {
            // An incident whose alert the relay takes, then called off; the socket gone first when its cancel is to be posted.
            fun answered(byPost: Boolean) {
                if (byPost) add(CrashStep.SocketClose(1006)) else add(CrashStep.SocketStart(Upgrade.STARTED))
                add(CrashStep.Crash); add(CrashStep.Wait(46.0)); add(CrashStep.Wait(2.0))
                if (byPost) add(CrashStep.Answer(0, Reply.NOTIFIED)) else add(CrashStep.SocketAck(0, "notified"))
                add(CrashStep.CancelTap)
            }
            when (rnd.nextInt(12)) {
                0 -> { answered(true); add(CrashStep.SocketStart(Upgrade.STARTED)); answered(true) }
                1 -> { answered(rnd.nextBoolean()); add(CrashStep.SocketStart(Upgrade.STARTED)); add(CrashStep.Crash); add(CrashStep.Wait(46.0)); add(CrashStep.SocketAck(1, "notified")) }
                2 -> { answered(true); add(if (rnd.nextBoolean()) CrashStep.EditRelay(1) else CrashStep.SignIn(1)) }
                3 -> { answered(true); add(CrashStep.Answer(0, Reply.UNAUTHORIZED)) }
                4, 11 -> { add(CrashStep.SocketClose(1006)); add(CrashStep.Crash); add(CrashStep.Wait(46.0)); add(CrashStep.Wait(2.0))
                    add(CrashStep.SocketStart(Upgrade.REFUSED_401)); add(CrashStep.Answer(0, Reply.NOTIFIED)) }
                5 -> { answered(true); if (rnd.nextBoolean()) add(CrashStep.SignOut(true)); add(CrashStep.Relaunch) }
                // Killed with a cancel owed, signed out first; signed in again after the launch, and that credential refused.
                10 -> { answered(true); add(CrashStep.SignOut(true)); add(CrashStep.Relaunch); add(CrashStep.Wait(1.0))
                    add(CrashStep.SignIn(0)); add(CrashStep.Wait(1.0)); add(CrashStep.Answer(0, Reply.UNAUTHORIZED)) }
                // Six cancels owed at once, each retried as soon as its POST times out: the minute's POSTs run out.
                6, 7 -> {
                    add(CrashStep.SocketClose(1006))
                    repeat(8) { add(CrashStep.Crash); add(CrashStep.Wait(46.0)); add(CrashStep.Wait(2.0)); add(CrashStep.AnswerNewest(Reply.NOTIFIED)); add(CrashStep.CancelTap) }
                    add(CrashStep.RetryAll(60.0))
                }
                // The "may not know" line, then a new incident hearing it (or another own line) back in either language.
                8, 9 -> { answered(true); add(CrashStep.Answer(0, Reply.BAD_REQUEST)); add(CrashStep.SocketStart(Upgrade.STARTED)); add(CrashStep.Crash)
                    add(CrashStep.HearOwn(if (rnd.nextBoolean()) 5 else rnd.nextInt(6), rnd.nextInt(3) == 0, rnd.nextInt(3))) }
                else -> { answered(true); add(CrashStep.Answer(0, Reply.BAD_REQUEST)); add(CrashStep.SocketStart(Upgrade.STARTED)); add(CrashStep.Crash)
                    add(CrashStep.HearBack(rnd.nextInt(3), rnd.nextInt(3))) }
            }
        }

        private fun pick(rnd: Random): CrashStep {
            val roll = rnd.nextInt(103)
            return when {
                roll < 11 -> CrashStep.Crash
                roll < 27 -> CrashStep.Wait(WAITS.random(rnd))
                roll < 29 -> CrashStep.Locate(LocateMode.entries.random(rnd))
                roll < 31 -> CrashStep.LocationArrives
                roll < 35 -> CrashStep.CancelTap
                roll < 37 -> CrashStep.Say(SAID.keys.random(rnd))
                roll < 39 -> CrashStep.HearBack(rnd.nextInt(4), rnd.nextInt(3))
                roll < 45 -> CrashStep.SocketStart(Upgrade.entries.random(rnd))
                roll < 49 -> CrashStep.SocketClose(listOf(1008, 4001, 4003, 1006).random(rnd))
                roll < 50 -> CrashStep.SocketSilent
                roll < 56 -> CrashStep.SocketAck(rnd.nextInt(3), listOf("notified", "failed", "unconfigured").random(rnd))
                roll < 76 -> CrashStep.Answer(rnd.nextInt(4), Reply.entries.random(rnd))
                roll < 79 -> CrashStep.HandsFreeOff
                roll < 81 -> CrashStep.EditRelay(rnd.nextInt(2))
                roll < 83 -> CrashStep.EditToken
                roll < 86 -> CrashStep.SignOut(rnd.nextBoolean())
                roll < 91 -> CrashStep.SignIn(rnd.nextInt(2))
                roll < 93 -> CrashStep.LogOnly(rnd.nextInt(6) == 0)
                roll < 95 -> CrashStep.Relaunch
                roll < 99 -> CrashStep.HearOwn(rnd.nextInt(6), rnd.nextBoolean(), rnd.nextInt(3))
                roll < 100 -> CrashStep.Language(rnd.nextBoolean())
                else -> CrashStep.DismissNotice
            }
        }

        /** The shortest sublist found that still breaks the same invariant. */
        fun minimise(steps: List<CrashStep>, failure: String): List<CrashStep> {
            val kind = failure.substringBefore(':')
            return shrink(steps) { failureOf(it)?.substringBefore(':') == kind }
        }

        fun code(steps: List<CrashStep>): String = steps.joinToString(",\n") { s ->
            "CrashStep." + when (s) {
                is CrashStep.Wait -> "Wait(${s.seconds})"
                is CrashStep.Locate -> "Locate(LocateMode.${s.mode})"
                is CrashStep.Say -> "Say(\"${s.text}\")"
                is CrashStep.HearBack -> "HearBack(${s.back}, ${s.part})"
                is CrashStep.SocketStart -> "SocketStart(Upgrade.${s.outcome})"
                is CrashStep.SocketClose -> "SocketClose(${s.code})"
                is CrashStep.SocketAck -> "SocketAck(${s.back}, \"${s.status}\")"
                is CrashStep.Answer -> "Answer(${s.pick}, Reply.${s.reply})"
                is CrashStep.EditRelay -> "EditRelay(${s.relay})"
                is CrashStep.SignOut -> "SignOut(${s.inUse})"
                is CrashStep.SignIn -> "SignIn(${s.relay})"
                is CrashStep.LogOnly -> "LogOnly(${s.on})"
                is CrashStep.HearOwn -> "HearOwn(${s.line}, ${s.english}, ${s.part})"
                is CrashStep.Language -> "Language(${s.english})"
                is CrashStep.RetryAll -> "RetryAll(${s.seconds})"
                is CrashStep.AnswerNewest -> "AnswerNewest(Reply.${s.reply})"
                else -> s.toString()
            }
        }
    }
}
