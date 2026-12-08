package io.github.henrycooper86.max.ui

import io.github.henrycooper86.max.AppLanguageReset
import org.junit.Rule
import io.github.henrycooper86.max.agent.AgentSession
import io.github.henrycooper86.max.agent.ConnectionState
import io.github.henrycooper86.max.agent.SignInRequest
import io.github.henrycooper86.max.crash.CrashPhase
import io.github.henrycooper86.max.service.ServiceStart
import io.github.henrycooper86.max.service.voiceServiceStartable
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** The small decisions behind starting hands-free, the top bar's status and the sign-in request. */
class StartDecisionsTest {
    @get:Rule val language = AppLanguageReset()

    @Test
    fun `a relay is unset when empty or still the placeholder`() {
        assertTrue(relaySetupRequired(""))
        assertTrue(relaySetupRequired("  "))
        assertTrue(relaySetupRequired("wss://relay.example.com/agent"))
        assertTrue(relaySetupRequired(" wss://RELAY.example.com/agent "))
        assertFalse(relaySetupRequired("wss://relay.example.net/agent"))
        assertFalse(relaySetupRequired("ws://10.0.2.2:8787/agent"))
        assertFalse("a malformed address is the session's to report", relaySetupRequired("not a url"))
    }

    @Test
    fun `the top bar says the relay is unset only while idle`() {
        Localization.forTest(AppLanguage.EN)
        val idle = AgentSession.State()
        assertEquals("Relay not configured", topBarStatus(idle, relaySetupRequired = true))
        assertEquals("Not connected", topBarStatus(idle, relaySetupRequired = false))
        val live = AgentSession.State(handsFree = true, connection = ConnectionState.READY)
        assertEquals(connectionLabel(ConnectionState.READY), topBarStatus(live, relaySetupRequired = true))
        assertEquals("Set your relay address", tr(Str.RELAY_FIELD_UNSET))
    }

    @Test
    fun `hands-free does not start without its service`() {
        assertNull(handsFreeStartRefusal(ServiceStart.STARTED))
        assertEquals(Str.HF_SERVICE_REFUSED, handsFreeStartRefusal(ServiceStart.NO_PERMITTED_TYPE))
        assertEquals(Str.HF_OPEN_APP, handsFreeStartRefusal(ServiceStart.NOT_ALLOWED_NOW))
        assertTrue(voiceServiceStartable(sdk = 33, types = 0))
        assertTrue(voiceServiceStartable(sdk = 34, types = 128))
        assertFalse("Android 14 refuses a typed service with no permitted type", voiceServiceStartable(sdk = 34, types = 0))
        assertFalse(voiceServiceStartable(sdk = 36, types = 0))
    }

    @Test
    fun `sign-in is asked for only once the incident is over`() {
        for (phase in listOf(CrashPhase.CHECK_IN, CrashPhase.ALARM, CrashPhase.ESCALATED)) {
            assertFalse("$phase", signInRequestDue(authRequired = true, crashPhase = phase))
        }
        assertTrue(signInRequestDue(authRequired = true, crashPhase = CrashPhase.ARMED))
        assertFalse(signInRequestDue(authRequired = false, crashPhase = CrashPhase.ARMED))
    }

    @Test
    fun `the developer switch names its state and the relay host is shown without scheme`() {
        assertEquals(Str.DEV_MODE_NOW_ON, devModeNoticeFor(true))
        assertEquals(Str.DEV_MODE_NOW_OFF, devModeNoticeFor(false))
        assertEquals("relay.example.net", relayHostLabel("wss://relay.example.net/agent"))
        assertEquals("127.0.0.1:8787", relayHostLabel("ws://127.0.0.1:8787/agent"))
    }

    @Test
    fun `a start refusal holds until its own cause is gone`() {
        assertTrue(startRefusalResolved(Str.HF_SERVICE_REFUSED, microphoneGranted = true, relayUnset = true, inFront = false))
        assertFalse(startRefusalResolved(Str.HF_SERVICE_REFUSED, microphoneGranted = false, relayUnset = false, inFront = true))
        assertTrue(startRefusalResolved(Str.RELAY_UNSET_BODY, microphoneGranted = false, relayUnset = false, inFront = false))
        assertFalse(startRefusalResolved(Str.RELAY_UNSET_BODY, microphoneGranted = true, relayUnset = true, inFront = true))
        assertTrue(startRefusalResolved(Str.HF_OPEN_APP, microphoneGranted = false, relayUnset = true, inFront = true))
        assertFalse(startRefusalResolved(Str.HF_OPEN_APP, microphoneGranted = true, relayUnset = false, inFront = false))
        assertFalse(startRefusalResolved(Str.ERR_ENTER_CREDENTIALS, microphoneGranted = true, relayUnset = false, inFront = true))
        // Rendered in the current language, with the assistant's name filled in then.
        val refused = AgentSession.State(startRefusal = Str.HF_OPEN_APP)
        assertEquals("回到 Nova 后点按镜面开启免提。", endedSessionNotice(refused, "Nova"))
        Localization.forTest(AppLanguage.EN)
        assertEquals("Open Nova and tap the visor to start hands-free.", endedSessionNotice(refused, "Nova"))
        assertNull("not while live", endedSessionNotice(refused.copy(handsFree = true), "Nova"))
    }

    @Test
    fun `only a refusal that ended hands-free earns the restart, and nothing later takes it back`() {
        val a = io.github.henrycooper86.max.crash.CrashRoute("wss://a.example/agent", "t1")
        val b = io.github.henrycooper86.max.crash.CrashRoute("wss://b.example/agent", "t2")
        assertEquals(a, pendingHandsFreeRetryAfter(null, SignInRequest(a, endedHandsFree = true)))
        assertNull(pendingHandsFreeRetryAfter(null, SignInRequest(a, endedHandsFree = false)))
        assertEquals("a crash post refused later, for the same credential", a, pendingHandsFreeRetryAfter(a, SignInRequest(a, endedHandsFree = false)))
        assertNull("another credential's refusal", pendingHandsFreeRetryAfter(a, SignInRequest(b, endedHandsFree = false)))
        assertEquals(b, pendingHandsFreeRetryAfter(a, SignInRequest(b, endedHandsFree = true)))
    }
}
