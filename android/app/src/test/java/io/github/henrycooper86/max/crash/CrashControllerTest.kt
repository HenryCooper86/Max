package io.github.henrycooper86.max.crash
import io.github.henrycooper86.max.AppLanguageReset
import org.junit.Rule
import io.github.henrycooper86.max.ui.AppLanguage
import io.github.henrycooper86.max.ui.Localization
import io.github.henrycooper86.max.ui.Str
import io.github.henrycooper86.max.ui.tr
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class CrashControllerTest {
    @get:Rule val language = AppLanguageReset()

    private companion object {
        val HOME = CrashRoute("wss://a.example/agent", "tA")
        val OTHER = CrashRoute("wss://b.example/agent", "tB")
    }
    private class Harness(restored: List<OwedCancel> = emptyList()) {
        var time = 0.0
        var wallMs = 123_456_789L
        /** What the controller kept on disk, latest last. */
        val stored = mutableListOf<List<OwedCancel>>()
        var config = CrashSettings()
        val sent = mutableListOf<String>()
        val alarms = mutableListOf<Boolean>()
        var location: ((Pair<Double, Double>?) -> Unit)? = null
        var ui = CrashUi()
        /** Every UI the controller published, in order. */
        var publishes = 0
        var resolved = 0
        /** Pairs the controller heard the relay accept. */
        val accepted = mutableListOf<CrashRoute>()
        var checkIns = 0
        var hushes = 0
        val spoken = mutableListOf<String>()
        /** Whether a voice session is started on the socket; without one, events go to [posts]. */
        var socketReady = true
        val posts = mutableListOf<Triple<CrashPost, String, (CrashPostResult) -> Unit>>()
        /** How often the rider was to be asked to sign in again. */
        var refusals = 0
        /** The relay and credential the app presents now, and the pair the started session's socket has (null: the same). */
        var current = HOME
        var socketRoute: CrashRoute? = null
        /** Where each of [posts] went. */
        val postRoutes = mutableListOf<CrashRoute>()
        val c = CrashController({ time }, { wallMs }, { config }, { location = it }, { spoken.add(it) }, { alarms.add(it) },
            { text, pair -> if (socketReady && pair == (socketRoute ?: current)) sent.add(text) else false }, { ui = it; publishes++ }, { resolved++ },
            post = { kind, json, pair, done -> postRoutes.add(pair); posts.add(Triple(kind, json, done)) },
            route = { current }, refused = { refusals++ }, accepted = { accepted.add(it) }, checkIn = { checkIns++ }, hush = { hushes++ },
            restored = restored, store = { stored.add(it) })
        /** A session has started on the socket. */
        fun ready() = c.ready(socketRoute ?: current)
        fun realIncident() {
            c.arm(); c.sample(CrashSample(0.0, 5.0, 0.0, 25.0)); c.sample(CrashSample(.03, 5.0, 0.0, 25.0))
            time = .6; c.sample(CrashSample(time, 5.0, 0.0, 0.0))
        }
        fun escalate() { time += 15; c.tick(); time += 30; c.tick() }
    }
    @Test fun cancellationWhileLocatingNeverSendsOrResendsAlert() {
        val h = Harness(); h.realIncident(); h.escalate(); h.c.cancel(); h.location?.invoke(1.0 to 2.0); h.ready()
        assertTrue(h.sent.none { JSONObject(it).getString("type") == "crash.alert" }); assertNull(h.c.pending); assertEquals(1, h.resolved)
    }
    @Test fun alertPreservesImpactSpeedAndOptInAndRetriesSameId() {
        val h = Harness(); h.config = CrashSettings("+8613800000000", true); h.realIncident(); h.escalate(); h.location?.invoke(1.0 to 2.0)
        val j = JSONObject(h.sent.single()); assertEquals(25.0, j.getDouble("speedKmhRecent"), 0.0); assertTrue(j.getBoolean("contactOptIn")); assertTrue(j.has("contactNumber"))
        h.ready(); assertEquals("a session started on the same pair sends nothing early", 1, h.sent.size)
        h.time += 1; h.c.tick(); assertEquals("then on its cadence", h.sent[0], h.sent[1])
        h.c.ack("wrong", "notified", null); assertNotNull(h.c.pending)
        h.c.ack(j.getString("incidentId"), "notified", null); assertNull(h.c.pending)
        h.ready(); assertEquals(2, h.sent.size)
    }
    @Test fun noOptInOmitsContactAndNoAckIsHonest() {
        val h = Harness(); h.config = CrashSettings("+8613800000000", false); h.realIncident(); h.escalate(); h.location?.invoke(null)
        assertFalse(JSONObject(h.sent.single()).has("contactNumber")); h.time += 10; h.c.tick(); assertEquals(tr(Str.CRASH_UNCONFIRMED), h.ui.message)
    }
    @Test fun incidentSurvivesSessionEndAndAccountDetachBlocksLateLocation() {
        val h = Harness(); h.realIncident(); h.c.sessionEnded(); h.escalate(); assertTrue(h.alarms.contains(true))
        h.c.refusedBy(HOME); h.c.arm(); h.location?.invoke(null); h.time += 5; h.c.tick(); assertTrue(h.sent.isEmpty()); assertTrue(h.c.active)
        // Accepted again: the alert made while refused goes then.
        h.ready(); assertEquals(1, h.sent.size)
        h.c.cancel(); assertEquals(false, h.alarms.last())
    }
    @Test fun simulationNeverSendsEvenWithOptIn() {
        val h = Harness(); h.config = CrashSettings("+8613800000000", true); h.c.arm(); h.c.simulate(); h.escalate(); h.c.cancel(); assertTrue(h.sent.isEmpty()); assertNull(h.location)
    }
    @Test fun logOnlySuppressesAndVoiceCancels() {
        val h = Harness(); h.config = CrashSettings(logOnly = true); h.realIncident(); assertFalse(h.c.active)
        h.config = CrashSettings(); h.c.simulate(); h.c.transcript("我没事"); assertFalse(h.c.active)
    }
    @Test fun unknownAckCannotClaimSuccess() {
        val h = Harness(); h.realIncident(); h.escalate(); h.location?.invoke(null)
        h.c.ack(h.c.incidentId!!, "queued", null); assertNotNull(h.c.pending)
    }
    @Test fun voiceCancelsInEnglishAndChinese() {
        for (text in listOf("I'm OK", "I\u2019m okay.", "I\u2018m OK", "I`m ok", "cancel", "please cancel it", "I am fine, thanks", "false alarm", "no crash, cancel", "我没事", "取消")) {
            assertTrue(text, isCrashCancelReply(text))
        }
    }
    @Test fun negatedOrUnrelatedSpeechNeverCancels() {
        for (text in listOf(
            "I'm not OK", "don't cancel", "do not cancel", "I don't want to cancel", "never cancel", "I can't cancel this",
            "不要取消", "别取消", "不用取消", "不是没事", "我不是没事", "你没事吧", "cancellation policy", "help me", "okra",
            // The check-in line itself, picked up by the microphone.
            Str.CRASH_CHECK_SPOKEN.zh, Str.CRASH_CHECK_SPOKEN.en,
        )) {
            assertFalse(text, isCrashCancelReply(text))
        }
    }
    @Test fun englishReplyCancelsActiveCheckIn() {
        val h = Harness(); h.realIncident(); assertTrue(h.c.active)
        h.c.transcript("I'm not OK"); assertTrue(h.c.active)
        h.c.transcript("I\u2019m OK"); assertFalse(h.c.active)
    }
    @Test fun alertWithNoStartedSessionIsPostedAndItsAnswerIsTheAck() {
        val h = Harness(); h.socketReady = false; h.config = CrashSettings("+8613800000000", true)
        h.realIncident(); h.escalate(); h.location?.invoke(1.0 to 2.0)
        assertTrue("nothing went over the socket", h.sent.isEmpty())
        val (kind, body, done) = h.posts.single()
        assertEquals(CrashPost.ALERT, kind); assertEquals(h.c.pending, body)
        assertEquals("crash.alert", JSONObject(body).getString("type"))
        done(CrashPostResult.Acked(h.c.incidentId!!, "notified", null))
        assertNull(h.c.pending); assertEquals(tr(Str.CRASH_NOTIFIED), h.ui.message); assertEquals(tr(Str.CRASH_NOTIFIED), h.spoken.last())
        h.time += 60; h.c.tick(); assertEquals("an acknowledged alert is not sent again", 1, h.posts.size)
    }
    @Test fun unacknowledgedAlertIsRetriedOnTheReconnectCadenceOverWhicheverPathIsUp() {
        val h = Harness(); h.socketReady = false; h.realIncident(); h.escalate(); h.location?.invoke(null)
        h.posts.single().third(CrashPostResult.Retry)
        h.time += .5; h.c.tick(); assertEquals("not before the first second", 1, h.posts.size)
        h.time += .5; h.c.tick(); assertEquals(2, h.posts.size)
        // One POST at a time: a due attempt while one is still out does not start another.
        h.time += 2; h.c.tick(); assertEquals(2, h.posts.size)
        h.posts.last().third(CrashPostResult.Retry)
        // The socket has a started session again: the next attempt takes it.
        h.socketReady = true
        h.time += 4; h.c.tick()
        assertEquals(2, h.posts.size); assertEquals(h.c.pending, h.sent.single())
        assertEquals(listOf(1.0, 2.0, 4.0, 8.0, 8.0, 8.0, 30.0, 30.0), (1..8).map(::crashAlertRetryDelayS))
    }
    /** A refused body stops the alert for good; a refused credential only holds it until the relay accepts that credential again. */
    @Test fun refusedBodyStopsTheRetriesAndARefusedCredentialHoldsThem() {
        val rejected = Harness(); rejected.socketReady = false; rejected.realIncident(); rejected.escalate(); rejected.location?.invoke(null)
        rejected.posts.single().third(CrashPostResult.Rejected)
        assertNull(rejected.c.pending); assertEquals(tr(Str.CRASH_NOTIFY_FAILED), rejected.ui.message)
        rejected.time += 120; rejected.c.tick(); rejected.ready(); assertEquals(1, rejected.posts.size); assertTrue(rejected.sent.isEmpty())
        assertEquals("the reason stays on screen", tr(Str.CRASH_NOTIFY_FAILED), rejected.ui.message)

        val refused = Harness(); refused.socketReady = false; refused.realIncident(); refused.escalate(); refused.location?.invoke(null)
        refused.posts.single().third(CrashPostResult.Unauthorized)
        assertEquals(tr(Str.CRASH_SIGNED_OUT), refused.ui.message)
        refused.socketReady = true; refused.time += 120; refused.c.tick()
        assertEquals("held while refused", 1, refused.posts.size); assertTrue(refused.sent.isEmpty()); assertTrue("the local alarm stays", refused.c.active)
        refused.ready()
        assertEquals("sent at once when the relay accepts the credential again", 1, refused.sent.size)
        refused.time += 2.0; refused.c.tick(); assertEquals("then on its cadence", 2, refused.sent.size)
        assertEquals("the signed-out line stays", tr(Str.CRASH_SIGNED_OUT), refused.ui.message)
    }
    @Test fun cancelAfterAnAlertIsPostedAndALateAnswerChangesNothing() {
        val h = Harness(); h.socketReady = false; h.realIncident(); h.escalate(); h.location?.invoke(null)
        val id = h.c.incidentId!!
        h.c.cancel()
        val (kind, body, _) = h.posts.last()
        assertEquals(CrashPost.CANCEL, kind)
        assertEquals("crash.cancel", JSONObject(body).getString("type")); assertEquals(id, JSONObject(body).getString("incidentId"))
        h.posts.first().third(CrashPostResult.Acked(id, "notified", null))
        assertFalse(h.c.active); assertNull(h.ui.message)
        h.time += 120; h.c.tick(); assertEquals(2, h.posts.size)
    }
    private fun Harness.cancelPosts() = posts.filter { it.first == CrashPost.CANCEL }

    /** An alerted contact must also hear it was a false alarm: a cancel the relay has not taken is sent again. */
    @Test fun cancelIsSentAgainOnTheAlertCadenceUntilTheRelayTakesIt() {
        val h = Harness(); h.socketReady = false; h.realIncident(); h.escalate(); h.location?.invoke(null)
        h.c.cancel(); h.c.sessionEnded()
        assertTrue(h.c.cancelling)
        h.cancelPosts().single().third(CrashPostResult.Retry)
        h.time += .5; h.c.tick(); assertEquals("not before the first second", 1, h.cancelPosts().size)
        h.time += .5; h.c.tick(); assertEquals("sent again though the monitor is no longer armed", 2, h.cancelPosts().size)
        // One POST at a time.
        h.time += 2; h.c.tick(); assertEquals(2, h.cancelPosts().size)
        h.cancelPosts().last().third(CrashPostResult.Retry)
        h.time += 4; h.c.tick(); assertEquals(3, h.cancelPosts().size)
        assertEquals(h.cancelPosts().first().second, h.cancelPosts().last().second)
        h.cancelPosts().last().third(CrashPostResult.Taken)
        assertFalse(h.c.cancelling)
        h.time += 120; h.c.tick(); assertEquals("a taken cancel is not sent again", 3, h.cancelPosts().size)
    }
    /** The socket gives no answer to a cancel: a socket send never settles one, only a POST the relay takes. */
    @Test fun aCancelSentOnTheSocketIsStillPostedUntilTheRelayTakesIt() {
        val h = Harness(); h.socketReady = false; h.realIncident(); h.escalate(); h.location?.invoke(null)
        h.c.cancel(); h.cancelPosts().single().third(CrashPostResult.Retry)
        h.socketReady = true
        h.time += 1; h.c.tick()
        assertEquals("crash.cancel", JSONObject(h.sent.single()).getString("type"))
        assertEquals("posted as well", 2, h.cancelPosts().size); assertTrue("not settled by the socket", h.c.cancelling)
        h.cancelPosts().last().third(CrashPostResult.Retry)
        h.time += 2; h.c.tick()
        assertEquals("sent again on its cadence", 3, h.cancelPosts().size); assertEquals(2, h.sent.size)
        h.cancelPosts().last().third(CrashPostResult.Taken)
        assertFalse(h.c.cancelling)
        h.time += 60; h.c.tick(); assertEquals(2, h.sent.size); assertEquals(3, h.cancelPosts().size)
    }
    @Test fun aRefusedCancelIsNotSentAgain() {
        for (answer in listOf(CrashPostResult.Rejected, CrashPostResult.Unauthorized)) {
            val h = Harness(); h.socketReady = false; h.realIncident(); h.escalate(); h.location?.invoke(null)
            h.c.cancel(); h.cancelPosts().single().third(answer)
            assertFalse("$answer", h.c.cancelling)
            h.time += 120; h.c.tick(); assertEquals("$answer", 1, h.cancelPosts().size)
        }
    }
    @Test fun aCancelTheRelayNeverTakesIsGivenUpAfterTenMinutes() {
        val h = Harness(); h.socketReady = false; h.realIncident(); h.escalate(); h.location?.invoke(null)
        val start = h.time
        h.c.cancel()
        while (h.time - start < CRASH_CANCEL_GIVE_UP_S - 30) {
            h.cancelPosts().last().third(CrashPostResult.Retry)
            h.time += 30; h.c.tick()
        }
        assertTrue(h.c.cancelling)
        val sent = h.cancelPosts().size
        assertTrue("retried every 30 s", sent >= 20)
        h.cancelPosts().last().third(CrashPostResult.Retry)
        h.time = start + CRASH_CANCEL_GIVE_UP_S; h.c.tick()
        assertFalse(h.c.cancelling); assertEquals(sent, h.cancelPosts().size)
        h.time += 120; h.c.tick(); assertEquals(sent, h.cancelPosts().size)
    }
    @Test fun aCancelStillRetryingDoesNotHoldUpTheNextIncidentsAlert() {
        val h = Harness(); h.socketReady = false; h.realIncident(); h.escalate(); h.location?.invoke(null)
        val first = h.c.incidentId!!
        h.c.cancel()
        // The old cancel's POST is still out when a new crash escalates.
        h.time += 5; val t = h.time
        h.c.sample(CrashSample(t, 5.0, 0.0, 25.0)); h.c.sample(CrashSample(t + .03, 5.0, 0.0, 25.0))
        h.time = t + .6; h.c.sample(CrashSample(h.time, 5.0, 0.0, 0.0))
        h.escalate(); h.location?.invoke(null)
        val second = h.c.incidentId!!
        assertNotEquals(first, second)
        val alert = h.posts.last()
        assertEquals(CrashPost.ALERT, alert.first); assertEquals(second, JSONObject(alert.second).getString("incidentId"))
        assertTrue("the old cancel is still on its way", h.c.cancelling)
        alert.third(CrashPostResult.Acked(second, "notified", null))
        assertEquals(tr(Str.CRASH_NOTIFIED), h.ui.message)
        // The old cancel still gets through afterwards.
        h.cancelPosts().single().third(CrashPostResult.Taken); assertFalse(h.c.cancelling)
    }
    @Test fun noCancelIsSentAgainWhenNoAlertWentOut() {
        val h = Harness(); h.socketReady = false; h.realIncident(); h.escalate(); h.c.cancel(); h.location?.invoke(null)
        assertFalse(h.c.cancelling); h.time += 60; h.c.tick(); assertTrue(h.posts.isEmpty())
    }
    /** The relay answers every copy of a resent alert, over either path: the outcome is said once. */
    @Test fun theOutcomeIsSpokenOnceHoweverManyCopiesAreAnswered() {
        val h = Harness(); h.realIncident(); h.escalate(); h.location?.invoke(null)
        val id = h.c.incidentId!!
        h.c.ack(id, "notified", null); h.c.ack(id, "notified", null); h.c.ack(id, "failed", "late copy")
        assertEquals(1, h.spoken.count { it == tr(Str.CRASH_NOTIFIED) })
        assertEquals("a later copy does not change what was said", tr(Str.CRASH_NOTIFIED), h.ui.message)

        val http = Harness(); http.socketReady = false; http.realIncident(); http.escalate(); http.location?.invoke(null)
        val second = http.c.incidentId!!
        http.posts.single().third(CrashPostResult.Acked(second, "notified", null))
        http.c.ack(second, "notified", null)
        assertEquals("the HTTP answer and then the socket's ack speak once", 1, http.spoken.count { it == tr(Str.CRASH_NOTIFIED) })
    }
    @Test fun noCancelIsPostedForAnAlertTheRelayRefused() {
        val h = Harness(); h.socketReady = false; h.realIncident(); h.escalate(); h.location?.invoke(null)
        h.posts.single().third(CrashPostResult.Rejected)
        h.c.cancel()
        assertFalse(h.c.cancelling); assertTrue(h.cancelPosts().isEmpty())
    }
    /**
     * A session started on the pair a cancel already goes with, nothing refused: nothing goes early. The cancel is
     * tried again when its cadence says so, on the socket and by POST.
     */
    @Test fun aSessionStartingOnAnUnrefusedPairLeavesAOwedCancelOnItsCadence() {
        val h = Harness(); h.socketReady = false; h.realIncident(); h.escalate(); h.location?.invoke(null)
        h.c.cancel(); h.cancelPosts().single().third(CrashPostResult.Retry)
        h.socketReady = true
        h.ready()
        assertTrue("nothing goes early", h.sent.isEmpty()); assertEquals(1, h.cancelPosts().size); assertTrue(h.c.cancelling)
        h.time += 1; h.c.tick()
        assertEquals("then on its cadence, on the socket", "crash.cancel", JSONObject(h.sent.single()).getString("type"))
        assertEquals("and by POST", 2, h.cancelPosts().size)
        h.cancelPosts().last().third(CrashPostResult.Taken); assertFalse(h.c.cancelling)
    }
    /** A refused credential: nothing more goes out with it, alert or cancel, socket or HTTP; the screen says to call for help. */
    @Test fun aRefusedCredentialOnACancelStopsEverythingSentWithIt() {
        val h = Harness(); h.socketReady = false; h.realIncident(); h.escalate(); h.location?.invoke(null)
        h.c.cancel(); h.cancelPosts().single().third(CrashPostResult.Unauthorized)
        assertFalse(h.c.cancelling)
        // A new incident while still armed: its alert does not go out with the refused credential.
        h.time += 5; val t = h.time
        h.c.sample(CrashSample(t, 5.0, 0.0, 25.0)); h.c.sample(CrashSample(t + .03, 5.0, 0.0, 25.0))
        h.time = t + .6; h.c.sample(CrashSample(h.time, 5.0, 0.0, 0.0))
        h.escalate(); h.location?.invoke(null); h.socketReady = true; h.time += 60; h.c.tick()
        assertEquals("no second alert", 1, h.posts.count { it.first == CrashPost.ALERT })
        assertEquals("no second cancel", 1, h.cancelPosts().size); assertTrue(h.sent.isEmpty())
        assertTrue("the local alarm stays", h.c.active)
        assertEquals(tr(Str.CRASH_SIGNED_OUT), h.ui.message)
        // The relay accepts the credential again: the open incident's alert goes; the dropped cancel does not.
        h.ready()
        assertEquals(listOf("crash.alert"), h.sent.map { JSONObject(it).getString("type") })
        assertEquals("no second cancel", 1, h.cancelPosts().size)
    }
    @Test fun aRefusedCredentialDuringAnIncidentKeepsTheScreenAndSaysSignedOut() {
        val h = Harness(); h.socketReady = false; h.realIncident(); h.escalate(); h.location?.invoke(null)
        h.posts.single().third(CrashPostResult.Unauthorized)
        assertTrue(h.c.active); assertEquals(CrashPhase.ESCALATED, h.ui.phase); assertEquals(tr(Str.CRASH_SIGNED_OUT), h.ui.message)
        h.time += 60; h.c.tick(); assertEquals("the line stays", tr(Str.CRASH_SIGNED_OUT), h.ui.message)
    }
    @Test fun aCancelIsGivenUpTheMomentItsTenMinutesAreOver() {
        val h = Harness(); h.socketReady = false; h.realIncident(); h.escalate(); h.location?.invoke(null)
        val start = h.time
        h.c.cancel()
        // Retried on its cadence until the next attempt would fall after the give-up time.
        var rounds = 0
        while (h.time + h.c.nextCancelDueInS()!! < start + CRASH_CANCEL_GIVE_UP_S) {
            assertTrue("the cadence moves on", ++rounds < 100)
            h.cancelPosts().last().third(CrashPostResult.Retry)
            h.time += h.c.nextCancelDueInS()!!; h.c.tick()
        }
        h.cancelPosts().last().third(CrashPostResult.Retry)
        assertEquals("the timer is asked back at the give-up time", start + CRASH_CANCEL_GIVE_UP_S, h.time + h.c.nextCancelDueInS()!!, 1e-9)
        val sent = h.cancelPosts().size
        h.time = start + CRASH_CANCEL_GIVE_UP_S - 0.1; h.c.tick(); assertTrue(h.c.cancelling)
        h.time = start + CRASH_CANCEL_GIVE_UP_S; h.c.tick()
        assertFalse("given up on time, not at the next attempt", h.c.cancelling)
        assertNull(h.c.nextCancelDueInS()); assertEquals(sent, h.cancelPosts().size)
    }
    /** A refused credential asks the rider to sign in, but only while the answer still belongs to a delivery in use. */
    @Test fun onlyACurrentRefusalAsksForSignIn() {
        val cancel = Harness(); cancel.socketReady = false; cancel.realIncident(); cancel.escalate(); cancel.location?.invoke(null)
        cancel.c.cancel(); cancel.cancelPosts().single().third(CrashPostResult.Unauthorized)
        assertEquals(1, cancel.refusals)

        val alert = Harness(); alert.socketReady = false; alert.realIncident(); alert.escalate(); alert.location?.invoke(null)
        alert.posts.single().third(CrashPostResult.Unauthorized)
        assertEquals(1, alert.refusals)

        // Signed out on purpose while the cancel's POST was out: its late 401 asks for no sign-in.
        val late = Harness(); late.socketReady = false; late.realIncident(); late.escalate(); late.location?.invoke(null)
        val alertPost = late.posts.single()
        late.c.cancel(); val cancelPost = late.cancelPosts().single()
        late.c.riderSignedOut(HOME)
        cancelPost.third(CrashPostResult.Unauthorized); alertPost.third(CrashPostResult.Unauthorized)
        assertEquals(0, late.refusals)

        // The rider has moved to another credential since: the old one's refusal asks for nothing.
        val moved = Harness(); moved.socketReady = false; moved.realIncident(); moved.escalate(); moved.location?.invoke(null)
        moved.current = OTHER
        moved.posts.single().third(CrashPostResult.Unauthorized)
        assertEquals("not the pair in use", 0, moved.refusals)
        assertFalse(moved.c.allows(HOME)); assertTrue(moved.c.allows(OTHER))
        // The same, with the pair in use refused: asked once.
        moved.c.cancel(); moved.nextIncident()
        moved.posts.last().third(CrashPostResult.Unauthorized)
        assertEquals("the pair in use", 1, moved.refusals)
    }
    /** The second incident's ack is its own: one acked before does not swallow it. */
    @Test fun aNewIncidentsAckIsHeardAfterAnEarlierOneWasAcked() {
        val h = Harness(); h.realIncident(); h.escalate(); h.location?.invoke(null)
        val first = h.c.incidentId!!
        h.c.ack(first, "notified", null); h.c.cancel()
        h.time += 5; val t = h.time
        h.c.sample(CrashSample(t, 5.0, 0.0, 25.0)); h.c.sample(CrashSample(t + .03, 5.0, 0.0, 25.0))
        h.time = t + .6; h.c.sample(CrashSample(h.time, 5.0, 0.0, 0.0))
        h.escalate(); h.location?.invoke(null)
        val second = h.c.incidentId!!
        assertNotEquals(first, second); assertNotNull(h.c.pending)
        h.c.ack(second, "failed", null)
        assertNull(h.c.pending)
        assertEquals(tr(Str.CRASH_NOTIFY_FAILED), h.ui.message)
        assertEquals(1, h.spoken.count { it == tr(Str.CRASH_NOTIFY_FAILED) })
    }
    @Test fun theEchoRunLengthsSitAtTheirBoundaries() {
        // Four characters shared with the Chinese line is an answer; five is the line heard back.
        assertTrue(isCrashCancelReply("我没事 你还好吗"))
        assertFalse(isCrashCancelReply("我没事点一下屏幕"))
        // Eleven shared with the English line is an answer; twelve is the line heard back.
        assertTrue(isCrashCancelReply("I am fine, if you're fine"))
        assertFalse(isCrashCancelReply("I'm OK if you're fine"))
    }
    /** A second incident while the monitor stays armed: impact at speed, then stillness. */
    private fun Harness.nextIncident() {
        time += 5; val t = time
        c.sample(CrashSample(t, 5.0, 0.0, 25.0)); c.sample(CrashSample(t + .03, 5.0, 0.0, 25.0))
        time = t + .6; c.sample(CrashSample(time, 5.0, 0.0, 0.0))
        escalate(); location?.invoke(null)
    }
    /** A refused pair is not refused for good: a session started on it clears the mark. */
    @Test fun aSessionStartedOnARefusedCredentialLetsLaterAlertsGoOut() {
        val h = Harness(); h.socketReady = false; h.realIncident(); h.escalate(); h.location?.invoke(null)
        h.posts.single().third(CrashPostResult.Unauthorized)
        assertFalse(h.c.allows(HOME))
        h.c.cancel()
        h.nextIncident()
        assertEquals("while refused, the next crash says to call", tr(Str.CRASH_SIGNED_OUT), h.ui.message)
        assertEquals(1, h.posts.count { it.first == CrashPost.ALERT })
        h.c.cancel()

        // The relay accepts the same pair: a session starts on it.
        h.ready()
        assertTrue(h.c.allows(HOME))
        h.nextIncident()
        assertEquals("the next crash's alert goes out", 2, h.posts.count { it.first == CrashPost.ALERT })
    }
    /** A crash post the relay took with a refused pair clears the mark too. */
    @Test fun aCrashPostTheRelayTookClearsTheRefusal() {
        val h = Harness(); h.socketReady = false; h.realIncident(); h.escalate(); h.location?.invoke(null)
        h.posts.single().third(CrashPostResult.Acked(h.c.incidentId!!, "notified", null))
        h.c.cancel(); val cancel = h.cancelPosts().single()
        h.nextIncident(); val alert = h.posts.last()
        assertEquals(CrashPost.ALERT, alert.first)
        cancel.third(CrashPostResult.Unauthorized)
        assertFalse(h.c.allows(HOME))
        // The alert sent before the refusal comes back taken: the relay accepts the pair after all.
        alert.third(CrashPostResult.Acked(JSONObject(alert.second).getString("incidentId"), "notified", null))
        assertTrue(h.c.allows(HOME))
    }
    /** An alert and its cancel stay with the relay and credential that took the alert. */
    @Test fun aCancelGoesWhereItsAlertWentAndOnlyThatPairsRefusalCounts() {
        val h = Harness(); h.socketReady = false; h.realIncident(); h.escalate(); h.location?.invoke(null)
        assertEquals(HOME, h.postRoutes.single())
        // The rider moves to relay B and signs in there; a session starts on B.
        h.current = OTHER; h.socketReady = true
        h.ready()
        assertTrue("B's socket does not carry A's alert", h.sent.isEmpty())
        h.c.cancel()
        assertTrue("nor its cancel", h.sent.isEmpty())
        assertEquals("the cancel is posted to A with A's credential", HOME, h.postRoutes.last())
        assertEquals(CrashPost.CANCEL, h.posts.last().first)
        // A refuses the old credential: B's sign-in is not touched.
        h.cancelPosts().single().third(CrashPostResult.Unauthorized)
        assertEquals("no sign-in request for B", 0, h.refusals)
        assertFalse(h.c.allows(HOME)); assertTrue(h.c.allows(OTHER))
        // A crash now goes to B.
        h.socketReady = false; h.nextIncident()
        assertEquals(OTHER, h.postRoutes.last()); assertEquals(CrashPost.ALERT, h.posts.last().first)
    }
    /** Log-only stops new incidents; switched on mid-incident it never blocks ending the one under way. */
    @Test fun logOnlyNeverBlocksEndingAnIncident() {
        val h = Harness(); h.socketReady = false; h.realIncident(); h.escalate(); h.location?.invoke(null)
        assertEquals(true, h.alarms.last())
        h.config = CrashSettings(logOnly = true)
        h.c.cancel()
        assertEquals("the siren stops", false, h.alarms.last())
        assertFalse("the alarm is down", h.c.active); assertEquals(CrashPhase.ARMED, h.ui.phase)
        assertEquals("the cancel goes to the relay", 1, h.cancelPosts().size)
        // During the alarm, before escalation, too.
        val alarm = Harness(); alarm.realIncident(); alarm.time += 15; alarm.c.tick()
        assertEquals(CrashPhase.ALARM, alarm.ui.phase)
        alarm.config = CrashSettings(logOnly = true)
        alarm.time += 1; alarm.c.tick(); assertEquals("ticks carry on", CrashPhase.ALARM, alarm.ui.phase)
        alarm.c.transcript("我没事")
        assertFalse(alarm.c.active); assertEquals(false, alarm.alarms.last())
        // And a new crash is only logged.
        alarm.nextIncident(); assertFalse(alarm.c.active)
    }
    /** When the next cancel is due follows its cadence; one whose credential is refused waits for its give-up time. */
    @Test fun theNextCancelIsDueOnItsCadenceOrAtItsGiveUp() {
        val h = Harness(); h.socketReady = false; h.realIncident(); h.escalate(); h.location?.invoke(null)
        h.c.ack(h.c.incidentId!!, "notified", null)
        val start = h.time
        h.c.cancel(); h.cancelPosts().single().third(CrashPostResult.Retry)
        assertEquals(1.0, h.c.nextCancelDueInS()!!, 1e-9)
        h.time += 0.4
        assertEquals("counts down", 0.6, h.c.nextCancelDueInS()!!, 1e-9)
        h.time += 0.6; h.c.tick()
        assertEquals("sent when due", 2, h.cancelPosts().size)
        assertEquals("the next after 2 s", 2.0, h.c.nextCancelDueInS()!!, 1e-9)
        // Refused: no retry is due, only the give-up.
        h.cancelPosts().last().third(CrashPostResult.Unauthorized)
        assertEquals(start + CRASH_CANCEL_GIVE_UP_S - h.time, h.c.nextCancelDueInS()!!, 1e-9)
        h.time += 30; h.c.tick(); assertEquals("nothing goes with the refused credential", 2, h.cancelPosts().size)
        h.time = start + CRASH_CANCEL_GIVE_UP_S; h.c.tick()
        assertNull(h.c.nextCancelDueInS()); assertFalse(h.c.cancelling)
    }

    /** The runtime recomputes its timer and lets the process go on what is published: every settled cancel is published. */
    @Test fun everySettledCancelIsPublished() {
        for (answer in listOf(CrashPostResult.Taken, CrashPostResult.Rejected, null)) {
            val h = Harness(); h.socketReady = false; h.realIncident(); h.escalate(); h.location?.invoke(null)
            h.c.ack(h.c.incidentId!!, "notified", null)
            h.c.cancel(); h.c.sessionEnded()
            assertTrue(h.c.cancelling)
            val before = h.publishes
            if (answer != null) h.cancelPosts().last().third(answer)
            else {
                // Its 10 minutes end with its POST still out: it stays owed until that POST answers.
                h.time += CRASH_CANCEL_GIVE_UP_S; h.c.tick(); assertTrue(h.c.cancelling)
                h.cancelPosts().last().third(CrashPostResult.Retry)
            }
            assertFalse("$answer", h.c.cancelling)
            assertTrue("$answer: published as it settled", h.publishes > before)
            assertNull("$answer", h.c.nextCancelDueInS())
        }
    }

    /** A socket can look ready and be dead: after two socket sends with no ack, the alert is posted too. */
    @Test fun anAlertWithNoAckAfterTwoSocketSendsIsAlsoPosted() {
        val h = Harness(); h.realIncident(); h.escalate(); h.location?.invoke(null)
        assertEquals(1, h.sent.size); assertTrue(h.posts.isEmpty())
        h.time += 1; h.c.tick()
        assertEquals("the second on the socket alone", 2, h.sent.size); assertTrue(h.posts.isEmpty())
        h.time += 2; h.c.tick()
        assertEquals(3, h.sent.size)
        assertEquals("the third is posted as well", CrashPost.ALERT, h.posts.single().first)
        assertEquals(h.sent.last(), h.posts.single().second)
        // The first answer, whichever path it came on, is the ack.
        h.posts.single().third(CrashPostResult.Acked(h.c.incidentId!!, "notified", null))
        assertEquals(tr(Str.CRASH_NOTIFIED), h.ui.message)
        h.c.ack(h.c.incidentId!!, "notified", null)
        assertEquals(1, h.spoken.count { it == tr(Str.CRASH_NOTIFIED) })
        h.time += 60; h.c.tick(); assertEquals(3, h.sent.size); assertEquals(1, h.posts.size)
    }

    /**
     * A refusal after the relay answered the alert does not un-send it: the cancel stays owed, the rider
     * is told at once (on screen and aloud) that the contact may not know it was a false alarm, and the
     * cancel goes out with the next credential that relay accepts.
     */
    @Test fun aCancelOwedForATakenAlertWaitsForTheNextCredentialThatRelayAccepts() {
        val h = Harness(); h.socketReady = false; h.realIncident(); h.escalate(); h.location?.invoke(null)
        h.posts.single().third(CrashPostResult.Acked(h.c.incidentId!!, "notified", null))
        h.c.cancel()
        h.cancelPosts().single().third(CrashPostResult.Unauthorized)
        val told = tr(Str.CRASH_CANCEL_UNCONFIRMED)
        assertTrue("still owed", h.c.cancelling)
        assertEquals("on screen", told, h.ui.notice); assertEquals("and aloud", told, h.spoken.last())
        assertEquals("the sign-in is asked for", 1, h.refusals)
        h.time += 60; h.c.tick()
        assertEquals("nothing goes with the refused credential", 1, h.cancelPosts().size)
        assertEquals("said once", 1, h.spoken.count { it == told })

        // The rider signs in again there: a new credential on the same relay.
        val renewed = CrashRoute(HOME.url, "tA2")
        h.current = renewed
        h.c.credentialAccepted(renewed)
        assertEquals("sent at once with it", 2, h.cancelPosts().size); assertEquals(renewed, h.postRoutes.last())
        h.cancelPosts().last().third(CrashPostResult.Taken)
        assertFalse(h.c.cancelling); assertNull("the contact knows now", h.ui.notice)
    }

    @Test fun aCancelForAnAlertTheRelayNeverAnsweredIsDroppedOnARefusal() {
        val h = Harness(); h.socketReady = false; h.realIncident(); h.escalate(); h.location?.invoke(null)
        h.c.cancel()
        h.cancelPosts().single().third(CrashPostResult.Unauthorized)
        assertFalse(h.c.cancelling); assertNull(h.ui.notice)
        assertTrue(h.spoken.none { it == tr(Str.CRASH_CANCEL_UNCONFIRMED) })
    }

    /** A cancel owed when its credential is already refused: the rider hears so the moment they cancel. */
    @Test fun cancellingAfterTheRefusalSaysTheContactMayNotKnow() {
        val h = Harness(); h.socketReady = false; h.realIncident(); h.escalate(); h.location?.invoke(null)
        h.posts.single().third(CrashPostResult.Acked(h.c.incidentId!!, "notified", null))
        h.c.refusedBy(HOME)
        h.c.cancel()
        assertTrue(h.cancelPosts().isEmpty()); assertTrue(h.c.cancelling)
        assertEquals(tr(Str.CRASH_CANCEL_UNCONFIRMED), h.ui.notice)
        assertEquals(tr(Str.CRASH_CANCEL_UNCONFIRMED), h.spoken.last())
        assertEquals("the incident is over", CrashPhase.ARMED, h.ui.phase)
        h.c.dismissNotice(); assertNull(h.ui.notice); assertTrue("still owed", h.c.cancelling)
    }

    /** A deliberate sign-out drops nothing owed: the cancel is tried with its credential until refused, and asks for no sign-in. */
    @Test fun aSignOutKeepsTheCancelOwedAndItsRefusalAsksNothing() {
        val h = Harness(); h.socketReady = false; h.realIncident(); h.escalate(); h.location?.invoke(null)
        h.posts.single().third(CrashPostResult.Acked(h.c.incidentId!!, "notified", null))
        h.c.riderSignedOut(HOME); h.current = CrashRoute(HOME.url, "")
        h.c.cancel()
        assertEquals("still sent with the credential the alert had", HOME, h.postRoutes.last())
        h.cancelPosts().single().third(CrashPostResult.Unauthorized)
        assertEquals(0, h.refusals)
        assertTrue(h.c.cancelling); assertEquals(tr(Str.CRASH_CANCEL_UNCONFIRMED), h.ui.notice)
    }

    /** The crash screen said the sign-in was refused, then an answer from a POST already on its way arrives: it wins. */
    @Test fun anAckAfterTheSignedOutLineWins() {
        val h = Harness(); h.socketReady = false; h.realIncident(); h.escalate(); h.location?.invoke(null)
        val inFlight = h.posts.single()
        h.c.refusedBy(HOME)
        assertEquals(tr(Str.CRASH_SIGNED_OUT), h.ui.message); assertEquals(tr(Str.CRASH_SIGNED_OUT), h.spoken.last())
        inFlight.third(CrashPostResult.Acked(h.c.incidentId!!, "notified", null))
        assertEquals(tr(Str.CRASH_NOTIFIED), h.ui.message); assertEquals(tr(Str.CRASH_NOTIFIED), h.spoken.last())
        // Somebody was told, and the relay took the credential after all: the cancel goes to them.
        h.c.cancel()
        assertTrue(h.c.cancelling); assertEquals(HOME, h.postRoutes.last()); assertEquals(CrashPost.CANCEL, h.posts.last().first)
    }

    /** During the check-in and the alarm the screen keeps its instructions and countdown; the line comes once help is called, said once. */
    @Test fun theSignedOutLineWaitsForEscalationAndIsSaidOnce() {
        for (alarm in listOf(false, true)) {
            val h = Harness(); h.socketReady = false; h.realIncident()
            if (alarm) { h.time += 15; h.c.tick(); assertEquals(CrashPhase.ALARM, h.ui.phase) }
            val spoken = h.spoken.size
            h.c.refusedBy(HOME)
            assertNull("$alarm: the instructions stay", h.ui.message)
            assertEquals("$alarm: nothing said", spoken, h.spoken.size)
            if (!alarm) { h.time += 15; h.c.tick() }
            h.time += 30; h.c.tick()
            assertEquals(CrashPhase.ESCALATED, h.ui.phase)
            assertEquals(tr(Str.CRASH_SIGNED_OUT), h.ui.message)
            assertEquals("$alarm: said", tr(Str.CRASH_SIGNED_OUT), h.spoken.last())
            h.c.refusedBy(HOME); h.time += 10; h.c.tick()
            assertEquals("$alarm: once", 1, h.spoken.count { it == tr(Str.CRASH_SIGNED_OUT) })
        }
        // Refused once help is being called: the signed-out line, said once.
        val h = Harness(); h.socketReady = false; h.realIncident(); h.escalate(); h.location?.invoke(null)
        h.posts.single().third(CrashPostResult.Unauthorized)
        assertEquals(tr(Str.CRASH_SIGNED_OUT), h.ui.message); assertEquals(tr(Str.CRASH_SIGNED_OUT), h.spoken.last())
        h.c.refusedBy(HOME)
        assertEquals(1, h.spoken.count { it == tr(Str.CRASH_SIGNED_OUT) })
    }

    /** Accepting a credential is told to the app (a held-back sign-in for it is dropped). */
    @Test fun theRelayAcceptingACredentialIsTold() {
        val h = Harness(); h.socketReady = false
        h.ready(); assertEquals(listOf(HOME), h.accepted)
        h.realIncident(); h.escalate(); h.location?.invoke(null)
        h.posts.single().third(CrashPostResult.Acked(h.c.incidentId!!, "notified", null))
        assertEquals(listOf(HOME, HOME), h.accepted)
    }

    /** The check-in tells the app it began; calling the incident off tells it to stop what the incident is saying. */
    @Test fun aCheckInAndItsEndAreTold() {
        val h = Harness(); h.realIncident()
        assertEquals(1, h.checkIns); assertEquals(0, h.hushes)
        h.c.transcript("我没事")
        assertEquals(1, h.hushes)
        val log = Harness(); log.config = CrashSettings(logOnly = true); log.realIncident()
        assertEquals("a logged-only crash begins no check-in", 0, log.checkIns)
    }
    @Test fun cancelWhileLocatingPostsNothing() {
        val h = Harness(); h.socketReady = false; h.realIncident(); h.escalate(); h.c.cancel(); h.location?.invoke(null)
        assertTrue(h.posts.isEmpty())
    }
    @Test fun postAnswersAreReadAsTheProtocolSays() {
        assertEquals(CrashPostResult.Acked("i1", "notified", null),
            CrashPostResult.of(200, """{"type":"crash.ack","incidentId":"i1","status":"notified"}"""))
        assertEquals(CrashPostResult.Acked("i1", "failed", "sms down"),
            CrashPostResult.of(200, """{"type":"crash.ack","incidentId":"i1","status":"failed","detail":"sms down"}"""))
        assertEquals(CrashPostResult.Retry, CrashPostResult.of(200, "not json"))
        assertEquals(CrashPostResult.Retry, CrashPostResult.of(200, """{"type":"error"}"""))
        assertEquals(CrashPostResult.Taken, CrashPostResult.of(204, null))
        assertEquals(CrashPostResult.Rejected, CrashPostResult.of(400, "{}"))
        assertEquals(CrashPostResult.Unauthorized, CrashPostResult.of(401, null))
        assertEquals(CrashPostResult.Unauthorized, CrashPostResult.of(403, null))
        for (status in listOf(429, 500, 502, 503, null)) assertEquals("$status", CrashPostResult.Retry, CrashPostResult.of(status, null))
    }
    @Test fun echoOfTheCheckInLineNeverCancels() {
        for (text in listOf(
            // Chinese: start, middle and end pieces, one ending in the answer, and the whole line.
            "检测到疑似摔车。你还好吗？没事", "回答我没事", "请回答我没事", "我没事，或点一下屏幕", "没事请回答我没事",
            Str.CRASH_CHECK_SPOKEN.zh,
            // English, the same way.
            "Possible crash detected. Are you OK? If you're fine, say I'm", "I'm OK, or tap", "I'm OK, or tap the screen",
            "If you're fine, say I'm OK", Str.CRASH_CHECK_SPOKEN.en,
        )) {
            assertFalse(text, isCrashCancelReply(text))
        }
        // The bare answers, though each is part of a line, still cancel.
        for (text in listOf("我没事", "没事", "取消", "I'm OK", "I am OK", "cancel", "我没事。", "I'm OK!")) {
            assertTrue(text, isCrashCancelReply(text))
        }
    }
    /** The cases both apps decide the same way; the strings are shared with the iOS tests. */
    @Test fun sharedCancelRuleCases() {
        val cancels = listOf(
            "我没事", "没事", "我没事了", "取消", "我，没事", "我……没事", "我 没事", "没事没事", "没事 我没事", "我没事，不用打电话",
            "I'm OK", "I'm okay", "im ok", "I am fine", "cancel", "false alarm", "I said I'm OK", "yes I'm fine", "I'm OK, cancel it",
        )
        val echoes = listOf(
            "检测到疑似摔车。你还好吗？没事请回答我没事，或点一下屏幕。", "你还好吗没事", "还好吗？没事", "回答我没事", "请回答“我没事”",
            "回答，我没事", "没事请回答我没事", "没事。请回答我没事", "没事，请回答", "请回答 我没事", "我没事或", "我没事，或点一下屏幕",
            "回答我没事或点一下屏幕", "我没事或者点一下屏幕",
            "Possible crash detected. Are you OK? If you're fine, say I'm OK, or tap the screen.", "say I'm OK",
            "If you're fine, say I'm OK", "I'm OK, or tap the screen", "I'm okay, or tap the screen", "I'm OK or tap the screen um",
            "are you OK", "fine, say I'm OK",
        )
        val others = listOf("不是没事", "没事吧", "没事吗", "不要取消", "I'm not OK", "I don't want to cancel", "ok", "不用了", "don't call", "")
        for (text in cancels) assertTrue("should cancel: $text", isCrashCancelReply(text))
        for (text in echoes + others) assertFalse("should not cancel: $text", isCrashCancelReply(text))
        assertEquals(5, longestCommonRun("我没事或者点一下屏幕", "没事请回答我没事或点一下屏幕"))
    }
    @Test fun checkInIsSpokenInTheAppLanguage() {
        try {
            Localization.forTest(AppLanguage.EN)
            val en = Harness(); en.realIncident()
            assertTrue(en.spoken.single().contains("I'm OK"))
            Localization.forTest(AppLanguage.ZH)
            val zh = Harness(); zh.realIncident()
            assertTrue(zh.spoken.single().contains("我没事"))
        } finally { Localization.forTest(AppLanguage.ZH) }
    }

    /** Help being called with no socket: the alert's POST, answered that the contact was told. */
    private fun Harness.answeredIncident(): String {
        socketReady = false
        if (c.armed) nextIncident() else { realIncident(); escalate(); location?.invoke(null) }
        val alert = posts.last { it.first == CrashPost.ALERT }
        val id = JSONObject(alert.second).getString("incidentId")
        alert.third(CrashPostResult.Acked(id, "notified", null))
        return id
    }

    /** An earlier incident's "may not know" line waits while a new incident is open; its notice does not. */
    @Test fun theToldLineForAnEarlierIncidentWaitsForTheOpenOneToEnd() {
        val h = Harness(); h.answeredIncident(); h.c.cancel()
        val cancel = h.cancelPosts().single()
        h.nextIncident()
        val told = tr(Str.CRASH_CANCEL_UNCONFIRMED)
        cancel.third(CrashPostResult.Rejected)
        assertEquals("the notice shows at once", told, h.ui.notice)
        assertTrue("not said over the open incident", h.spoken.none { it == told })
        h.c.cancel()
        assertEquals("said once the incident is over", told, h.spoken.last())
        assertEquals(1, h.spoken.count { it == told })
    }

    /**
     * The held "may not know" line is said only while its notice is still up: not once its cancel has
     * landed, nor once the rider has put the notice away.
     */
    @Test fun theHeldToldLineIsNotSaidOnceItsNoticeIsDown() {
        for (lands in listOf(true, false)) {
            val h = Harness(); h.answeredIncident(); h.c.cancel()
            val cancel = h.cancelPosts().single()
            h.nextIncident()
            val told = tr(Str.CRASH_CANCEL_UNCONFIRMED)
            cancel.third(if (lands) CrashPostResult.Unauthorized else CrashPostResult.Rejected)
            assertEquals("the notice shows at once", told, h.ui.notice)
            if (lands) {
                // The relay accepts the credential again during the incident: the cancel goes, and lands.
                h.ready()
                h.cancelPosts().last().third(CrashPostResult.Taken)
            } else h.c.dismissNotice()
            assertNull("the notice is down", h.ui.notice)
            h.c.cancel()
            assertTrue("not said once its notice is down (lands=$lands)", h.spoken.none { it == told })
        }
    }

    /**
     * A cancel whose POST is still out when its ten minutes end is not told about: the relay may yet take it,
     * and then there is nothing to tell. It is told when that POST answers otherwise.
     */
    @Test fun aCancelGivenUpWhileItsPostIsOutWaitsForThatPost() {
        val told = tr(Str.CRASH_CANCEL_UNCONFIRMED)
        val lateAnswer = CrashPostResult.Acked("an-incident-it-never-knew", "notified", null)
        for (answer in listOf(CrashPostResult.Taken, CrashPostResult.Rejected, CrashPostResult.Retry, CrashPostResult.Unauthorized, lateAnswer)) {
            val h = Harness(); h.answeredIncident(); h.c.cancel()
            val cancel = h.cancelPosts().single()
            h.time += 590; h.c.tick()
            h.time += 11; h.c.tick()
            assertFalse("not told while its POST is out ($answer)", h.spoken.contains(told)); assertNull("no notice yet", h.ui.notice)
            assertTrue("still owed while its POST is out, so kept on disk ($answer)", h.c.cancelling)
            assertEquals("kept as not told yet ($answer)", listOf(false), h.stored.last().map { it.told })
            cancel.third(answer)
            val lands = answer == CrashPostResult.Taken
            assertEquals("said once, and only when the POST did not land ($answer)", if (lands) 0 else 1, h.spoken.count { it == told })
            assertEquals("the notice follows the line ($answer)", if (lands) null else told, h.ui.notice)
            assertFalse("nothing is owed any more", h.c.cancelling)
        }
    }

    /**
     * The relay never answered the alert; the rider cancelled, and the cancel's POST is still out when its ten
     * minutes end. That POST then brings the alert's answer after all (a 200 about the alert, not a 204 for the
     * cancel): the relay took the alert and the cancel never landed, so the rider is told.
     */
    @Test fun aCancelOutPastItsTenMinutesWhosePostBringsTheAlertsAnswerIsTold() {
        val told = tr(Str.CRASH_CANCEL_UNCONFIRMED)
        val h = Harness(); h.socketReady = false; h.realIncident(); h.escalate(); h.location?.invoke(null)
        val id = JSONObject(h.posts.single().second).getString("incidentId")
        h.c.cancel()
        val cancel = h.cancelPosts().single()
        h.time += 601; h.c.tick()
        assertFalse("not told while its POST is out", h.spoken.contains(told)); assertTrue("still owed", h.c.cancelling)
        cancel.third(CrashPostResult.Acked(id, "notified", null))
        assertEquals(listOf(told), h.spoken.filter { it == told }); assertEquals(told, h.ui.notice)
        assertFalse("nothing is owed any more", h.c.cancelling)
    }

    /**
     * A cancel whose POST was still out when its ten minutes ended, and the app was closed before that answer:
     * the next launch gives it up and tells the rider. One the rider was already told about is put away without a word.
     */
    @Test fun aCancelOutlivingTheAppWithItsPostOutIsGivenUpAndToldOnTheNextLaunch() {
        val told = tr(Str.CRASH_CANCEL_UNCONFIRMED)
        val first = Harness(); val id = first.answeredIncident(); first.c.cancel()
        first.time += 601; first.c.tick()
        val kept = readOwedCancels(writeOwedCancels(first.stored.last())).map { it.copy(cancelledWall = it.cancelledWall - 700_000) }
        assertEquals(listOf(id), kept.map { it.incidentId }); assertEquals(listOf(false), kept.map { it.told })
        val back = Harness(kept)
        assertTrue("nothing is said before the first tick", back.spoken.isEmpty()); assertTrue("owed until then", back.c.cancelling)
        back.c.tick()
        assertEquals("told on the next launch", 1, back.spoken.count { it == told }); assertEquals(told, back.ui.notice)
        assertFalse("nothing is owed any more", back.c.cancelling); assertTrue("off the disk", back.stored.last().isEmpty())
        assertTrue("its POST is not sent again", back.cancelPosts().isEmpty())
        // Told before the app was closed: given up in silence, its notice up unless the rider put it away.
        for (dismissed in listOf(false, true)) {
            val quiet = Harness(kept.map { it.copy(told = true, dismissed = dismissed) }); quiet.c.restore(); quiet.c.tick()
            assertFalse(quiet.c.cancelling); assertTrue(quiet.cancelPosts().isEmpty()); assertTrue("not said again", quiet.spoken.none { it == told })
            assertEquals(if (dismissed) null else told, quiet.ui.notice)
        }
    }

    /**
     * The relay answers a cancel with 204 only. A 200 on a cancel's POST says something about the alert (it counts
     * as that alert's answer) and nothing about the cancel: the cancel stays owed and is sent again until a POST
     * is taken.
     */
    @Test fun aCancelPostAnsweredAboutTheAlertIsNotTakenAsLanded() {
        for (taken in listOf(true, false)) {
            val h = Harness(); h.socketReady = false; h.realIncident(); h.escalate(); h.location?.invoke(null)
            val id = h.c.incidentId!!
            if (taken) h.c.ack(id, "notified", null)
            h.c.cancel(); h.c.sessionEnded()
            val sent = h.cancelPosts().size
            h.cancelPosts().last().third(CrashPostResult.Acked(id, "notified", null))
            assertTrue("still owed ($taken)", h.c.cancelling)
            h.time += 3; h.c.tick()
            assertTrue("sent again until a POST is taken ($taken)", h.cancelPosts().size > sent)
            h.cancelPosts().drop(sent).forEach { it.third(CrashPostResult.Taken) }
            assertFalse("landed by the 204 ($taken)", h.c.cancelling)
        }
    }

    /**
     * The told line names no cause (it is said after a refusal, a 400 and the give-up alike), not even "false
     * alarm", and is the sentence both phone apps say.
     */
    @Test fun theToldLineNamesNoCause() {
        for (language in AppLanguage.entries) {
            Localization.forTest(language)
            val told = tr(Str.CRASH_CANCEL_UNCONFIRMED).lowercase()
            assertFalse(told, listOf("sign", "登录", "refused", "失效", "false alarm", "误报").any { told.contains(it) })
        }
        Localization.forTest(AppLanguage.ZH)
        assertEquals("紧急联系人可能还不知道你没事，请打电话告诉他们。", Str.CRASH_CANCEL_UNCONFIRMED.zh)
        assertEquals("Your emergency contact may not know you are safe. Call them.", Str.CRASH_CANCEL_UNCONFIRMED.en)
    }

    /**
     * Every line the phone says or shows about an incident has the wording both phone apps share, in both
     * languages, and each line that can be heard goes through the echo test.
     */
    @Test fun theCrashLinesAreWordedTheSameOnBothPhones() {
        val lines = listOf(
            Str.CRASH_CHECK_SPOKEN to ("检测到疑似摔车。你还好吗？没事请回答“我没事”，或点一下屏幕。" to "Possible crash detected. Are you OK? If you're fine, say I'm OK, or tap the screen."),
            Str.CRASH_NOTIFIED to ("已通知紧急联系人。" to "Your emergency contact has been notified."),
            Str.CRASH_NOTIFY_FAILED to ("紧急联系人通知失败，请立即手动拨打求助电话。" to "Couldn't notify your emergency contact. Call for help yourself now."),
            Str.CRASH_NO_CHANNEL to ("服务器没有配置通知通道，请立即手动拨打求助电话。" to "The server has no notification channel set up. Call for help yourself now."),
            Str.CRASH_UNCONFIRMED to ("服务器没有确认，请立即手动拨打求助电话。" to "The server didn't confirm. Call for help yourself now."),
            Str.CRASH_SIGNED_OUT to ("登录已失效，未能通知紧急联系人。请立即手动拨打求助电话，事后再重新登录。" to
                "Your sign-in was refused, so your emergency contact was not notified. Call for help yourself now; sign in again later."),
            Str.CRASH_CANCEL_UNCONFIRMED to ("紧急联系人可能还不知道你没事，请打电话告诉他们。" to "Your emergency contact may not know you are safe. Call them."),
        )
        for ((line, wording) in lines) {
            assertEquals(line.name, wording.first, line.zh)
            assertEquals(line.name, wording.second, line.en)
        }
        assertEquals("every line is checked as the phone's own", lines.map { it.first }.toSet(), CRASH_OWN_LINES.toSet())
        assertEquals("关闭提醒", Str.CRASH_NOTICE_DISMISS.zh)
        assertEquals("Dismiss notice", Str.CRASH_NOTICE_DISMISS.en)
    }
    /** An owed cancel is kept on disk while it is owed (incident, relay, times: never the credential or the contact). */
    @Test fun anOwedCancelIsKeptOnDiskUntilItLands() {
        val h = Harness(); h.config = CrashSettings("+8613800000000", true)
        val id = h.answeredIncident(); h.c.cancel()
        val owed = h.stored.last().single()
        assertEquals(id, owed.incidentId); assertEquals(HOME.url, owed.relay)
        val written = writeOwedCancels(h.stored.last())
        assertFalse(written.contains(HOME.token)); assertFalse(written.contains("8613800000000"))
        assertEquals(h.stored.last(), readOwedCancels(written))
        h.cancelPosts().single().third(CrashPostResult.Taken)
        assertTrue("landed: off the disk", h.stored.last().isEmpty())
        // Dismissed: still kept and tried, and brought back without its notice.
        val h2 = Harness(); h2.answeredIncident(); h2.c.cancel(); h2.cancelPosts().single().third(CrashPostResult.Unauthorized)
        assertFalse(h2.stored.last().single().dismissed)
        h2.c.dismissNotice()
        assertTrue(h2.stored.last().single().dismissed); assertTrue(h2.c.cancelling)
        assertEquals(h2.stored.last(), readOwedCancels(writeOwedCancels(h2.stored.last())))
        val back = Harness(h2.stored.last()); back.c.restore(); back.c.tick()
        assertNull(back.ui.notice); assertTrue(back.c.cancelling); assertEquals(1, back.cancelPosts().size)
    }

    /** Brought back after the app was gone: the notice shows, and within its 10 minutes the cancel goes with the credential for its relay. */
    @Test fun anOwedCancelBroughtBackFromDiskIsShownAndTried() {
        val wall = 123_456_789L
        val h = Harness(listOf(OwedCancel("i1", HOME.url, wall - 120_000, wall - 60_000)))
        h.c.restore()
        assertEquals(tr(Str.CRASH_CANCEL_UNCONFIRMED), h.ui.notice)
        assertTrue(h.c.cancelling)
        h.current = OTHER; h.c.tick()
        assertTrue("not with another relay's credential", h.cancelPosts().isEmpty())
        h.current = HOME; h.c.tick()
        assertEquals("i1", JSONObject(h.cancelPosts().single().second).getString("incidentId")); assertEquals(HOME, h.postRoutes.last())
        h.cancelPosts().single().third(CrashPostResult.Taken)
        assertNull(h.ui.notice); assertFalse(h.c.cancelling); assertTrue(h.stored.last().isEmpty())
        // Past its 10 minutes: shown, not sent.
        val late = Harness(listOf(OwedCancel("i2", HOME.url, wall - 800_000, wall - 700_000)))
        late.c.restore(); late.c.tick()
        assertEquals(tr(Str.CRASH_CANCEL_UNCONFIRMED), late.ui.notice)
        assertFalse(late.c.cancelling); assertTrue(late.cancelPosts().isEmpty())
        late.c.dismissNotice(); assertNull(late.ui.notice)
    }

    /**
     * Help is being called, the alert's POST is refused (a 403 from a proxy, a 401 that passes), and the relay
     * then accepts the same credential again (the socket comes back and a session starts on it): the rider is
     * still down and nobody has been told, so the alert goes again at once and then on its cadence.
     */
    @Test fun anAlertRefusedOnceIsSentAgainWhenItsCredentialIsAcceptedAgain() {
        val h = Harness(); h.socketReady = false; h.realIncident(); h.escalate(); h.location?.invoke(31.2 to 121.4)
        h.posts.single().third(CrashPostResult.Unauthorized)
        assertEquals(listOf(tr(Str.CRASH_SIGNED_OUT)), h.spoken.filter { it == tr(Str.CRASH_SIGNED_OUT) })
        repeat(40) { h.time += .25; h.c.tick() }
        assertTrue("held while refused", h.sent.isEmpty()); assertEquals(1, h.posts.size)
        h.socketReady = true; h.ready()
        assertEquals("sent again at once", 1, h.sent.count { JSONObject(it).getString("type") == "crash.alert" })
        repeat(120 * 4) { h.time += .25; h.c.tick() }
        assertTrue("and on its cadence", h.sent.size > 3)
        assertEquals("the signed-out line is said once", 1, h.spoken.count { it == tr(Str.CRASH_SIGNED_OUT) })
        // A crash post the relay takes with that credential counts as accepting it too.
        val posted = Harness(); posted.socketReady = false; posted.realIncident(); posted.escalate(); posted.location?.invoke(null)
        posted.posts.single().third(CrashPostResult.Unauthorized)
        posted.c.credentialAccepted(HOME)
        assertEquals(2, posted.posts.count { it.first == CrashPost.ALERT })
        posted.posts.last().third(CrashPostResult.Acked(JSONObject(posted.posts.last().second).getString("incidentId"), "notified", null))
        assertEquals("a later answer still wins", tr(Str.CRASH_NOTIFIED), posted.ui.message)
    }

    /**
     * Relaunched with nobody signed in (the rider signed out before the app went): a cancel brought back from
     * disk never goes with no credential, and when the relay refuses the one it then goes with, nobody is asked
     * to sign in, since its notice is already up.
     */
    @Test fun aCancelBroughtBackNeverGoesWithNoCredentialAndAsksForNoSignIn() {
        val wall = 123_456_789L
        val h = Harness(listOf(OwedCancel("i1", HOME.url, wall - 120_000, wall - 60_000)))
        h.current = CrashRoute(HOME.url, "")
        h.c.restore(); repeat(8) { h.time += .25; h.c.tick() }
        assertTrue("not with no credential", h.cancelPosts().isEmpty())
        assertEquals(tr(Str.CRASH_CANCEL_UNCONFIRMED), h.ui.notice)
        h.current = HOME; h.time += .25; h.c.tick()
        assertEquals(HOME, h.postRoutes.single())
        h.cancelPosts().single().third(CrashPostResult.Unauthorized)
        assertEquals("no sign-in asked for", 0, h.refusals)
        assertEquals(tr(Str.CRASH_CANCEL_UNCONFIRMED), h.ui.notice)
        // A relay that needs no credential: a session started there with none takes the cancel.
        val open = Harness(listOf(OwedCancel("i2", HOME.url, wall - 120_000, wall - 60_000)))
        open.current = CrashRoute(HOME.url, ""); open.c.restore(); open.c.tick()
        assertTrue(open.cancelPosts().isEmpty())
        open.ready()
        assertEquals(CrashRoute(HOME.url, ""), open.postRoutes.single())
    }

    /** A cancel brought back after its 10 minutes is over from the start: nothing sends it, not even a session starting at once. */
    @Test fun aCancelBroughtBackAfterItsTenMinutesIsNeverSent() {
        val wall = 123_456_789L
        val h = Harness(listOf(OwedCancel("i1", HOME.url, wall - 720_000, wall - 660_000)))
        h.current = HOME
        h.c.restore()
        assertFalse("nothing on its way", h.c.cancelling)
        h.ready(); h.time += .25; h.c.tick()
        assertTrue(h.cancelPosts().isEmpty())
        assertEquals("the notice stays", tr(Str.CRASH_CANCEL_UNCONFIRMED), h.ui.notice)
    }

    /** At most 32 incidents are kept, and each is forgotten 11 minutes after it ended once nothing is owed. */
    @Test fun atMostThirtyTwoIncidentsAreKept() {
        val h = Harness()
        val records = CrashController::class.java.getDeclaredField("records").apply { isAccessible = true }
        repeat(40) {
            h.answeredIncident(); h.c.cancel(); h.cancelPosts().last().third(CrashPostResult.Taken)
            assertTrue((records.get(h.c) as List<*>).size <= 32)
        }
        h.time += 659; h.c.tick(); assertTrue("not before 11 minutes", (records.get(h.c) as List<*>).isNotEmpty())
        h.time += 2; h.c.tick(); assertTrue((records.get(h.c) as List<*>).isEmpty())
    }

    /** An owed cancel moves only to a credential its relay accepted after the alert first went out. */
    @Test fun anOwedCancelMovesOnlyToACredentialAcceptedAfterItsAlertWent() {
        val h = Harness(); h.socketReady = false; h.realIncident(); h.escalate()
        val renewed = CrashRoute(HOME.url, "tA2")
        h.time += 1; h.c.credentialAccepted(renewed)
        h.time += 1; h.location?.invoke(null)
        val alert = h.posts.single()
        alert.third(CrashPostResult.Acked(JSONObject(alert.second).getString("incidentId"), "notified", null))
        h.c.cancel(); h.cancelPosts().single().third(CrashPostResult.Unauthorized)
        h.time += 60; h.c.tick()
        assertEquals("never with the credential accepted before the alert went", 1, h.cancelPosts().size)
        assertEquals(tr(Str.CRASH_CANCEL_UNCONFIRMED), h.ui.notice)
    }

    /** None of the phone's own lines, heard back whole or as either half, in either language, calls the incident off. */
    @Test fun thePhonesOwnLinesNeverCancel() {
        for (line in CRASH_OWN_LINES) for (text in listOf(line.zh, line.en)) {
            for (heard in listOf(text, text.take(text.length / 2), text.drop(text.length / 2)))
                assertFalse("\"$heard\" heard back cancelled", isCrashCancelReply(heard))
        }
        // A bare answer on its own still cancels, though the lines contain it.
        for (bare in listOf("我没事", "没事", "取消", "I'm OK", "false alarm", "cancel")) assertTrue(bare, isCrashCancelReply(bare))
    }
}
