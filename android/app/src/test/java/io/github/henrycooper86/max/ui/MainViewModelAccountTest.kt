package io.github.henrycooper86.max.ui

import android.app.Application
import android.os.Looper
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import io.github.henrycooper86.max.agent.FreshAgentSession
import io.github.henrycooper86.max.agent.LocalRelay
import io.github.henrycooper86.max.agent.LoopbackRelay
import io.github.henrycooper86.max.agent.crashRoute
import io.github.henrycooper86.max.agent.relayEndpoint
import io.github.henrycooper86.max.installAndroidKeyStoreStandIn
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import org.junit.runner.RunWith
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import java.io.File
import java.time.Duration

/**
 * The login session as the view model keeps it, against two loopback relays: the session belongs
 * to the relay that issued it, and a typed address of another server never receives it.
 */
@RunWith(AndroidJUnit4::class)
@Config(sdk = [35])
class MainViewModelAccountTest {
    private val issuer = LocalRelay()
    private val other = LocalRelay()

    @get:Rule val temporary = TemporaryFolder()
    @get:Rule val freshSession = FreshAgentSession()

    @Before fun prepareDevice() {
        installAndroidKeyStoreStandIn()
        issuer.reply = { answer(it, "tA") }
        other.reply = { answer(it, "tB") }
    }

    @After fun stopRelays() {
        issuer.close()
        other.close()
    }

    private fun answer(request: LocalRelay.Recorded, token: String): LocalRelay.Reply = when (request.path) {
        "/auth/login" -> LocalRelay.Reply(200, """{"ok":true,"token":"$token","user":{"id":"u-$token","username":"rider"}}""")
        "/auth/logout" -> LocalRelay.Reply(200, """{"ok":true}""")
        "/health" -> LocalRelay.Reply(200, "{}")
        else -> LocalRelay.Reply(404, "")
    }

    private fun await(what: String, condition: () -> Boolean) {
        val deadline = System.nanoTime() + 10_000_000_000L
        while (!condition() && System.nanoTime() < deadline) {
            shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(100))
            Thread.sleep(10)
        }
        if (!condition()) throw AssertionError("timed out waiting for $what")
    }

    private fun settle() = repeat(10) { shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(100)); Thread.sleep(10) }

    private fun signedInAtIssuer(): MainViewModel {
        val model = MainViewModel(ApplicationProvider.getApplicationContext<Application>())
        model.updateRelayUrl(issuer.agentUrl)
        model.login("rider", "secret")
        await("the login") { model.isLoggedIn }
        return model
    }

    private fun LocalRelay.logouts() = requests.filter { it.path == "/auth/logout" }

    /** The bird for Max, the device for an assistant of someone else's whose logo cannot be drawn. */
    @Test
    fun `the mark follows the relay's logo`() {
        fun serve(relay: LocalRelay, name: String, svg: String) {
            relay.reply = { request ->
                when {
                    request.path == "/health" ->
                        LocalRelay.Reply(200, """{"assistant":{"name":"$name","device":"helmet","logoUrl":"/brand/logo?v=$name"}}""")
                    request.path.startsWith("/brand/logo") -> LocalRelay.Reply(200, svg, "image/svg+xml")
                    else -> LocalRelay.Reply(404, "")
                }
            }
        }
        serve(issuer, "Max", java.io.File("../../brand/hummingbird.svg").readText())
        serve(other, "Nova", "<svg/>")
        val model = MainViewModel(ApplicationProvider.getApplicationContext<Application>())
        assertTrue("before any relay has answered", model.showsHummingbird)
        model.updateRelayUrl(other.agentUrl)
        await("the other assistant") { model.assistantName == "Nova" }
        assertFalse(model.showsHummingbird)
        model.updateRelayUrl(issuer.agentUrl)
        await("Max's mark") { model.assistantName == "Max" && issuer.requests.any { it.path.startsWith("/brand/logo") } }
        settle()
        assertTrue(model.showsHummingbird)
    }

    @Test
    fun `another relay's address is not handed the session`() {
        val model = signedInAtIssuer()
        assertEquals("tA", model.effectiveToken)

        model.updateRelayUrl(other.agentUrl)
        assertFalse("signed in on a relay that did not issue the session", model.isLoggedIn)
        assertEquals("", model.effectiveToken)
        // The pasted operator token still reaches the socket.
        model.updateAuthToken("operator")
        assertEquals("operator", model.effectiveToken)
        await("the other relay's health") { other.requests.any { it.path == "/health" } }
        assertTrue(other.requests.all { it.headers["authorization"] == null })

        // Back on the issuing relay (another path on the same server), the session is used again.
        model.updateRelayUrl(issuer.agentUrl.replace("/agent", "/agent2"))
        assertTrue(model.isLoggedIn)
        assertEquals("tA", model.effectiveToken)
        settle()
        assertTrue("health never carries a credential", issuer.requests.filter { it.path == "/health" }.all { it.headers["authorization"] == null })
    }

    @Test
    fun `the unsent chat draft is kept by the model and goes with the account`() {
        val model = signedInAtIssuer()
        model.updateChatDraft("on my way")
        assertEquals("on my way", model.chatDraft)

        model.logout()
        assertEquals("the next account is not given the last one's words", "", model.chatDraft)

        model.updateChatDraft("again")
        model.login("rider", "secret")
        await("the second login") { model.isLoggedIn }
        assertEquals("", model.chatDraft)
    }

    @Test
    fun `signing out ends the session at the relay that issued it`() {
        val model = signedInAtIssuer()
        val exports = File(ApplicationProvider.getApplicationContext<Application>().cacheDir, "exports").apply { mkdirs() }
        File(exports, "max-session-log-old.json").writeText("{}")
        model.updateRelayUrl(other.agentUrl)

        model.logout()

        await("the logout at the issuing relay") { issuer.logouts().isNotEmpty() }
        assertEquals("Bearer tA", issuer.logouts().single().headers["authorization"])
        settle()
        assertTrue("the address typed since never sees the session", other.logouts().isEmpty())
        assertEquals("", model.effectiveToken)
        assertTrue("a session not in use here leaves this relay's exports alone", File(exports, "max-session-log-old.json").exists())

        // Signing out of the session in use removes them.
        model.updateRelayUrl(issuer.agentUrl)
        model.login("rider", "secret")
        await("the second login") { model.isLoggedIn }
        model.logout()
        await("signing out removes exported transcripts") { exports.list()?.isEmpty() ?: true }

        // A new view model (the app relaunched) finds nobody signed in on either relay.
        val relaunched = MainViewModel(ApplicationProvider.getApplicationContext<Application>())
        assertFalse(relaunched.isLoggedIn)
        relaunched.updateRelayUrl(issuer.agentUrl)
        assertFalse(relaunched.isLoggedIn)
    }

    @Test
    fun `a login on another relay ends the earlier session where it was issued`() {
        val model = signedInAtIssuer()
        model.updateRelayUrl(other.agentUrl)
        model.login("rider", "secret")
        await("the second login") { model.isLoggedIn }
        assertEquals("tB", model.effectiveToken)
        await("the earlier session ended") { issuer.logouts().isNotEmpty() }
        assertEquals("Bearer tA", issuer.logouts().single().headers["authorization"])
        assertTrue(other.logouts().isEmpty())

        // The session now belongs to the second relay.
        model.updateRelayUrl(issuer.agentUrl)
        assertFalse(model.isLoggedIn)
        assertEquals("", model.effectiveToken)
    }

    /**
     * The session a sign-in elsewhere replaced was ended by the rider: a refusal of it asks for no sign-in,
     * even with that credential in use again, and handling one never clears the session signed in with since.
     */
    @Test
    fun `a refusal of the session replaced by a sign-in elsewhere asks nothing and keeps the new one`() {
        val model = signedInAtIssuer()
        val session = io.github.henrycooper86.max.agent.AgentSessionHolder.get(ApplicationProvider.getApplicationContext<Application>())
        val earlier = relayEndpoint(issuer.agentUrl, "tA").crashRoute
        model.updateRelayUrl(other.agentUrl)
        model.login("rider", "secret")
        await("the second login") { model.isLoggedIn && !model.loginBusy }
        settle()

        requestSignIn(refused = earlier)
        model.handleAuthRequired()
        settle()
        assertTrue("the new session stays", model.isLoggedIn)
        assertEquals("tB", model.effectiveToken)

        // The same credential presented again (pasted by hand at its relay): its refusal still asks nothing.
        model.updateRelayUrl(issuer.agentUrl)
        model.updateAuthToken("tA")
        settle()
        assertEquals(earlier, session.credential().crashRoute)
        assertFalse(session.crash.controller.asksForSignIn(earlier))
    }

    /**
     * The Keystore stand-in cannot keep a key, so the stored token is put back the way an older
     * install kept it (plain, migrated on first read); the relay it belongs to is the app's own.
     */
    private fun storeSessionAsBefore(relayUrl: String, sessionRelay: String?) {
        val prefs = ApplicationProvider.getApplicationContext<Application>().getSharedPreferences("max_helmet", 0)
        prefs.edit()
            .putString("relay_url", relayUrl)
            .putString("auth_session_token", "tA")
            .putString("auth_user_id", "u-tA")
            .putString("auth_username", "rider")
            .apply { if (sessionRelay != null) putString("auth_session_relay", sessionRelay) else remove("auth_session_relay") }
            .commit()
    }

    @Test
    fun `the session's relay survives a relaunch`() {
        signedInAtIssuer().updateRelayUrl(other.agentUrl)
        storeSessionAsBefore(relayUrl = other.agentUrl, sessionRelay = issuer.agentUrl)
        val relaunched = MainViewModel(ApplicationProvider.getApplicationContext<Application>())
        assertFalse(relaunched.isLoggedIn)
        assertEquals("", relaunched.effectiveToken)
        relaunched.updateRelayUrl(issuer.agentUrl)
        assertTrue(relaunched.isLoggedIn)
        assertEquals("tA", relaunched.effectiveToken)
    }

    @Test
    fun `a session kept from before belongs to the relay the app had then`() {
        storeSessionAsBefore(relayUrl = issuer.agentUrl, sessionRelay = null)
        val model = MainViewModel(ApplicationProvider.getApplicationContext<Application>())
        assertTrue(model.isLoggedIn)
        assertEquals("tA", model.effectiveToken)
        model.updateRelayUrl(other.agentUrl)
        assertFalse(model.isLoggedIn)
        assertEquals("", model.effectiveToken)
    }

    @Test
    fun `developer mode persists and shows its tools only in a debug build`() {
        val app = ApplicationProvider.getApplicationContext<Application>()
        val model = MainViewModel(app)
        assertFalse(model.devMode)
        model.toggleDevMode()
        assertTrue(MainViewModel(app).devMode)
        model.toggleDevMode()
        assertFalse(MainViewModel(app).devMode)

        assertTrue(developerToolsShown(debugBuild = true, devMode = true))
        assertFalse(developerToolsShown(debugBuild = true, devMode = false))
        assertFalse("a release build never shows the drill", developerToolsShown(debugBuild = false, devMode = true))
        assertFalse(developerToolsShown(debugBuild = false, devMode = false))
    }

    @Test
    fun `a new export removes only exports old enough that no share can still be reading them`() {
        val cache = temporary.newFolder("cache")
        val exports = File(cache, "exports").apply { mkdirs() }
        val now = 10_000_000L
        val old = File(exports, "max-session-log-1.json").apply { writeText("{}"); setLastModified(now - EXPORT_KEEP_MS) }
        val recent = File(exports, "max-session-log-2.json").apply { writeText("{}"); setLastModified(now - EXPORT_KEEP_MS + 60_000) }
        File(cache, "keep.bin").writeText("other cache")

        val dir = clearTranscriptExports(cache, olderThanMs = EXPORT_KEEP_MS, nowMs = now)

        assertEquals(exports, dir)
        assertFalse("an export from five minutes ago goes", old.exists())
        assertTrue("one still being shared stays", recent.exists())
        // Clearing the transcript or signing out removes every export.
        File(exports, "nested").apply { mkdirs() }.resolve("x.json").writeText("{}")
        clearTranscriptExports(cache)
        assertEquals(emptyList<String>(), dir.list()?.toList().orEmpty())
        assertTrue("only exports are removed", File(cache, "keep.bin").exists())
        // No folder yet is no error.
        assertNull(clearTranscriptExports(temporary.newFolder("fresh")).list())
    }

    @Test
    fun `a session from another relay is shown with a sign-out that ends it there`() {
        val model = signedInAtIssuer()
        assertNull(model.signedInElsewhere)
        model.updateRelayUrl(other.agentUrl)
        assertEquals(issuer.agentUrl.substringAfter("ws://").substringBefore("/agent"), model.signedInElsewhere)
        model.logout()
        await("the logout at the issuing relay") { issuer.logouts().isNotEmpty() }
        assertNull(model.signedInElsewhere)
        assertTrue(other.logouts().isEmpty())
    }

    @Test
    fun `a sign-in finished in the background does not start hands-free`() {
        val model = signedInAtIssuer()
        // A refusal that ended hands-free: only such a one starts it again after the sign-in.
        requestSignIn(endedHandsFree = true)
        model.handleAuthRequired()
        model.login("rider", "secret")
        await("the second login") { model.isLoggedIn }
        settle()
        assertFalse(model.sessionState.value.handsFree)
        assertEquals(Str.HF_OPEN_APP, model.sessionState.value.startRefusal)
        assertEquals(tr(Str.HF_OPEN_APP, "name" to model.assistantName), endedSessionNotice(model.sessionState.value, model.assistantName))
        // Still in the background: a permission answer or relay check does not drop it.
        model.refreshPhoneLocation()
        assertEquals(Str.HF_OPEN_APP, model.sessionState.value.startRefusal)
    }

    @Test
    fun `an unset relay is said and never connected to`() {
        val model = MainViewModel(ApplicationProvider.getApplicationContext<Application>())
        model.updateRelayUrl("wss://relay.example.com/agent")
        model.toggleHandsFree()
        assertFalse(model.sessionState.value.handsFree)
        assertEquals(Str.RELAY_UNSET_BODY, model.sessionState.value.startRefusal)
        assertEquals(tr(Str.RELAY_UNSET_BODY), endedSessionNotice(model.sessionState.value))
        // The line follows a language switch, because what is kept is the reason.
        Localization.forTest(AppLanguage.EN)
        assertEquals("This build has no relay address. Enter your relay's address under Settings › Connection.", endedSessionNotice(model.sessionState.value))
        Localization.forTest(AppLanguage.ZH)
        // Setting an address removes the cause, and the line goes with it.
        model.updateRelayUrl(other.agentUrl)
        assertNull(model.sessionState.value.startRefusal)
        assertNull(endedSessionNotice(model.sessionState.value))
    }

    private fun field(model: MainViewModel, name: String) =
        MainViewModel::class.java.getDeclaredField(name).apply { isAccessible = true }.get(model)

    @Test
    fun `the username goes only to the relay that issued the session`() {
        val app = ApplicationProvider.getApplicationContext<Application>()
        shadowOf(app).grantPermissions(android.Manifest.permission.RECORD_AUDIO)
        val voiceRelay = LoopbackRelay()
        voiceRelay.httpReply = { request ->
            when (request.target) {
                "/auth/login" -> 200 to """{"ok":true,"token":"tV","user":{"id":"u-v","username":"rider-here"}}"""
                "/auth/logout" -> 200 to """{"ok":true}"""
                else -> 404 to ""
            }
        }
        try {
            // Signed in at another relay: this one is told nothing about who that is.
            val model = signedInAtIssuer()
            model.updateRelayUrl(voiceRelay.agentUrl)
            model.toggleHandsFree()
            await("the first session.start") { voiceRelay.sessionStarts().isNotEmpty() }
            assertEquals("android-native", voiceRelay.sessionStarts().last().getString("testerId"))
            model.toggleHandsFree()
            await("hands-free to end") { !model.sessionState.value.handsFree }

            // Signed in here: this relay issued the session, so it gets the name.
            model.login("rider-here", "secret")
            await("the login here") { model.isLoggedIn }
            model.toggleHandsFree()
            await("the second session.start") { voiceRelay.sessionStarts().size >= 2 }
            assertEquals("rider-here", voiceRelay.sessionStarts().last().getString("testerId"))
        } finally {
            voiceRelay.close()
        }
        assertEquals("android-native", startTesterId("rider", signedInHere = false))
        assertEquals("android-native", startTesterId("", signedInHere = true))
        assertEquals("rider", startTesterId("rider", signedInHere = true))
    }

    /** Sets the session's sign-in request, as a refused credential does. */
    private fun requestSignIn(endedHandsFree: Boolean = false, refused: io.github.henrycooper86.max.crash.CrashRoute? = null) {
        val session = io.github.henrycooper86.max.agent.AgentSessionHolder.get(ApplicationProvider.getApplicationContext<Application>())
        @Suppress("UNCHECKED_CAST")
        val state = io.github.henrycooper86.max.agent.AgentSession::class.java.getDeclaredField("_state").apply { isAccessible = true }
            .get(session) as kotlinx.coroutines.flow.MutableStateFlow<io.github.henrycooper86.max.agent.AgentSession.State>
        state.value = state.value.copy(signIn = io.github.henrycooper86.max.agent.SignInRequest(refused ?: session.credential().crashRoute, endedHandsFree))
    }

    /** The sign-in request marks the credential the relay refused, never whatever is in use by the time it is handled. */
    @Test
    fun `handling a sign-in request marks the refused credential, not the one in use`() {
        val model = signedInAtIssuer()
        val session = io.github.henrycooper86.max.agent.AgentSessionHolder.get(ApplicationProvider.getApplicationContext<Application>())
        val inUse = session.credential().crashRoute
        val revoked = relayEndpoint(issuer.agentUrl, "revoked").crashRoute
        requestSignIn(endedHandsFree = true, refused = revoked)
        model.handleAuthRequired()
        settle()
        assertFalse(session.crash.controller.allows(revoked))
        assertTrue("the credential in use when it was handled is not marked", session.crash.controller.allows(inUse))
    }

    /** A sign-in asked for because a crash post was refused does not start hands-free afterwards, even in front. */
    @Test
    fun `a sign-in asked for by a refused crash post starts no hands-free`() {
        val model = signedInAtIssuer()
        model.deviceActions.host = object : io.github.henrycooper86.max.actions.DeviceActivityHost {
            override suspend fun requestPermission(permission: String) = true
            override fun launch(intent: android.content.Intent) = true
        }
        requestSignIn(endedHandsFree = false)
        model.handleAuthRequired()
        model.login("rider", "secret")
        await("the second login") { model.isLoggedIn && !model.loginBusy }
        settle()
        assertFalse("not started", model.sessionState.value.handsFree)
        assertNull("not even tried", model.sessionState.value.startRefusal)

        // A refusal that ended hands-free does start it again after the sign-in.
        requestSignIn(endedHandsFree = true)
        model.handleAuthRequired()
        model.login("rider", "secret")
        await("the third login") { model.isLoggedIn && !model.loginBusy }
        settle()
        assertTrue("tried again", model.sessionState.value.handsFree || model.sessionState.value.startRefusal != null)
        model.deviceActions.host = null
        if (model.sessionState.value.handsFree) model.toggleHandsFree()
    }

    @Test
    fun `a sign-in request held back is dropped once the rider signs in or changes the credential`() {
        val model = signedInAtIssuer()
        requestSignIn()
        model.login("rider", "secret")
        await("the new login") { model.isLoggedIn && !model.loginBusy }
        assertFalse("signed in again: nothing is left to ask", model.sessionState.value.authRequired)
        assertTrue("the new session stays", model.isLoggedIn)

        requestSignIn()
        model.updateAuthToken("manual")
        assertFalse(model.sessionState.value.authRequired)

        requestSignIn()
        model.updateRelayUrl(other.agentUrl)
        assertFalse(model.sessionState.value.authRequired)
    }

    @Test
    fun `nothing is asked of the placeholder relay`() {
        val model = MainViewModel(ApplicationProvider.getApplicationContext<Application>())
        model.updateRelayUrl("wss://relay.example.com/agent")
        model.refreshHealth()
        assertNull("no health request is scheduled", field(model, "healthJob"))
        model.login("rider", "secret")
        assertFalse("no login is sent", model.loginBusy)
        assertEquals(tr(Str.RELAY_FIELD_UNSET), model.loginError)
        // A real address is asked again.
        model.updateRelayUrl(issuer.agentUrl)
        await("the health request") { issuer.requests.any { it.path == "/health" } }
    }

    @Test
    fun `signing out of another relay's session leaves hands-free and crash delivery here alone`() {
        val app = ApplicationProvider.getApplicationContext<Application>()
        shadowOf(app).grantPermissions(android.Manifest.permission.RECORD_AUDIO)
        val model = signedInAtIssuer()
        val voiceRelay = LoopbackRelay()
        try {
            model.updateRelayUrl(voiceRelay.agentUrl)
            model.toggleHandsFree()
            await("the voice session") { voiceRelay.sessionStarts().isNotEmpty() }

            model.logout()
            settle()

            await("the logout at the issuing relay") { issuer.logouts().isNotEmpty() }
            assertTrue("hands-free on this relay keeps running", model.sessionState.value.handsFree)
            assertEquals("the voice session is not restarted", 1, voiceRelay.sessionStarts().size)
            assertTrue("crash delivery keeps its credential",
                model.crash.controller.allows(relayEndpoint(model.relayUrl.trim(), model.effectiveToken).crashRoute))
            assertNull(model.signedInElsewhere)
        } finally {
            voiceRelay.close()
        }
    }

    @Test
    fun `switching developer mode says what it became`() {
        val model = MainViewModel(ApplicationProvider.getApplicationContext<Application>())
        model.toggleDevMode()
        assertEquals(Str.DEV_MODE_NOW_ON, model.devModeNotice)
        model.toggleDevMode()
        assertEquals(Str.DEV_MODE_NOW_OFF, model.devModeNotice)
    }
}
