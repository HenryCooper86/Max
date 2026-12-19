package io.github.henrycooper86.max.ui

import android.app.Application
import android.content.Context
import android.content.Intent
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.core.content.FileProvider
import androidx.lifecycle.viewModelScope
import androidx.core.content.ContextCompat
import android.Manifest
import android.content.pm.PackageManager
import kotlinx.coroutines.launch
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import io.github.henrycooper86.max.agent.ImageRefusal
import io.github.henrycooper86.max.companion.*
import androidx.lifecycle.AndroidViewModel
import io.github.henrycooper86.max.BuildConfig
import io.github.henrycooper86.max.agent.AgentSession
import io.github.henrycooper86.max.agent.AgentSessionHolder
import io.github.henrycooper86.max.agent.AuthClient
import io.github.henrycooper86.max.agent.ComposerMode
import io.github.henrycooper86.max.agent.TextChatSession
import io.github.henrycooper86.max.agent.composerMode
import io.github.henrycooper86.max.agent.crashRoute
import io.github.henrycooper86.max.agent.relayEndpoint
import io.github.henrycooper86.max.agent.HealthClient
import io.github.henrycooper86.max.agent.LogoAnswer
import io.github.henrycooper86.max.agent.LogoCache
import io.github.henrycooper86.max.ui.theme.VisorTemplates
import io.github.henrycooper86.max.ui.theme.parseAccentHex
import io.github.henrycooper86.max.ui.theme.Appearance
import io.github.henrycooper86.max.ui.theme.AppearanceInput
import io.github.henrycooper86.max.ui.theme.resolveAppearance
import org.json.JSONObject
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import io.github.henrycooper86.max.agent.DemoScenario
import io.github.henrycooper86.max.agent.RideMode
import io.github.henrycooper86.max.agent.TranscriptItem
import io.github.henrycooper86.max.agent.VoiceGender
import io.github.henrycooper86.max.agent.VoicePersonality
import io.github.henrycooper86.max.security.SecureTokenStore
import io.github.henrycooper86.max.service.ServiceStart
import io.github.henrycooper86.max.service.VoiceAgentService
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import android.graphics.Bitmap
import java.io.File
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/** Bridges the process-wide AgentSession and rider preferences to the Compose HUD. */
class MainViewModel(application: Application) : AndroidViewModel(application) {

    companion object {
        /** The relay address a fresh install starts with; see [defaultRelayUrl]. */
        val DEFAULT_RELAY_URL = defaultRelayUrl(BuildConfig.DEBUG, BuildConfig.MAX_RELAY_HOST)
        private const val PREFS = "max_helmet"
        private const val KEY_RELAY_URL = "relay_url"
        private const val KEY_AUTH_TOKEN = "relay_auth_token"
        private const val KEY_SESSION_TOKEN = "auth_session_token"
        private const val KEY_SESSION_RELAY = "auth_session_relay"
        private const val KEY_AUTH_USER_ID = "auth_user_id"
        private const val KEY_AUTH_USERNAME = "auth_username"
        private const val KEY_AUTH_DISPLAY_NAME = "auth_display_name"
        private const val KEY_AUTH_ROLE = "auth_role"
        private const val KEY_ALLOW_SELF_SIGNED = "allow_self_signed"
        private const val KEY_WEBRTC = "relay_webrtc"
        private const val KEY_DEV_MODE = "dev_mode"
        private const val KEY_TESTING_CAMPAIGN_ID = "testing_campaign_id"
        private const val KEY_TESTING_TEST_CASE_ID = "testing_test_case_id"
        private const val KEY_TESTING_RUN_ID = "testing_run_id"
        private const val KEY_TESTING_ASSIGNMENT_ID = "testing_assignment_id"
        private const val KEY_ASSISTANT_NAME = "assistant_name"
        // The last good /health answer about chat, valid only for the relay address stored beside it.
        private const val KEY_HEALTH_RELAY = "health_relay"
        private const val KEY_HEALTH_TEXT_CHAT = "health_text_chat"
        private const val KEY_HEALTH_READ_ALOUD = "health_read_aloud"
        /** Waits before asking /health again after a failure; the last one repeats until an answer comes. */
        internal val HEALTH_RETRY_DELAYS_MS = longArrayOf(2_000, 5_000, 10_000, 20_000, 30_000)
        private const val KEY_DEVICE_KIND = "assistant_device"
        private const val KEY_WAKE_PHRASE = "assistant_wake_phrase"
        private const val KEY_ACCENT_HEX = "assistant_accent_hex"
        private const val KEY_VOICE_PROVIDER = "voice_provider"
        private const val KEY_DEVICE_PROFILE = "assistant_device_profile"
        private const val KEY_DEVICE_LABEL = "assistant_device_label"
        private const val KEY_RELAY_TEMPLATE = "assistant_template"
        private const val KEY_TEMPLATE_SWITCHING = "assistant_template_switching"
        private const val KEY_THEME_OVERRIDES = "assistant_theme"
        private const val KEY_RELAY_VISUALIZER = "assistant_visualizer"
    }

    private val session: AgentSession = AgentSessionHolder.get(application)
    private val prefs = application.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
    private val uiPrefs = application.getSharedPreferences(UI_PREFS, Context.MODE_PRIVATE)
        .also { migrateUiPreferences(prefs, it) }
    private val secureTokens = SecureTokenStore(prefs)
    private val authClient = AuthClient()
    private val healthClient = HealthClient()
    /** Over-the-air updates of this app from the relay; see [UpdateController]. */
    val updates = io.github.henrycooper86.max.updates.UpdateController(application, viewModelScope, relayUrl = { relayUrl }, conversationActive = { session.state.value.handsFree })
    private var loginGeneration = 0L

    fun confirmNavigation(id: String, accepted: Boolean) { session.confirmNavigation(id, accepted) }

    val sessionState: StateFlow<AgentSession.State> = session.state
    /** The silent text chat (see [io.github.henrycooper86.max.agent.TextChatSession]). */
    val textChatState: StateFlow<TextChatSession.State> = session.textChat.state
    /** The message the phone's voice is reading aloud on request (a transcript item id), or null. */
    val speakingMessage: StateFlow<Int?> = session.speakingMessage
    val loadingMessage: StateFlow<Int?> = session.loadingMessage
    val readAloudNote: StateFlow<Str?> = session.readAloudNote
    val crash = session.crash
    val companion = CompanionHolder.get(application)
    val helmetDiscovery = HelmetDiscovery(application)
    fun pairHelmet(code: String, discovery: Boolean = false) {
        if (!isLoggedIn) { companion.fail(tr(Str.ERR_LOGIN_FIRST)); return }
        if (session.state.value.handsFree) { companion.fail(tr(Str.ERR_END_HF_FIRST)); return }
        val action = if (discovery) CompanionProtocol.discover(code) else CompanionProtocol.pair(code)
        if (action == null) { companion.fail(tr(Str.ERR_BAD_PAIR_CODE)); return }
        companion.connect(relayUrl.trim(), relaySessionToken, action, transport = CompanionTransport.client(allowSelfSigned))
    }
    fun startHelmetRide() {
        val owner = relaySessionToken
        val host = deviceActions.host ?: return
        viewModelScope.launch {
            if (!isLoggedIn || session.state.value.handsFree) { companion.fail(tr(Str.ERR_LOGIN_AND_END_HF)); return@launch }
            if (!host.requestPermission(Manifest.permission.ACCESS_FINE_LOCATION)) { companion.fail(tr(Str.ERR_PRECISE_LOCATION)); return@launch }
            if (deviceActions.host !== host || owner != relaySessionToken || !isLoggedIn) return@launch
            companion.connect(relayUrl.trim(), relaySessionToken, ride = true, transport = CompanionTransport.client(allowSelfSigned))
            // A refused connect has already said why and left riding off: a service started anyway has no ride to run.
            if (!companion.state.value.riding) return@launch
            runCatching { ContextCompat.startForegroundService(getApplication(), Intent(getApplication(), HelmetRideService::class.java)) }
                .onFailure { companion.fail(tr(Str.ERR_RIDE_START)) }
        }
    }
    fun unpairHelmet() { if (isLoggedIn) companion.unpair(relayUrl.trim(), relaySessionToken, CompanionTransport.client(allowSelfSigned)) }
    /** After a permission answer or a return to the app: the voice service takes up the location
     *  type a fresh grant allows (only possible from the foreground), and the location stream restarts. */
    fun refreshPhoneLocation() {
        VoiceAgentService.refreshTypes(getApplication())
        session.refreshPhoneLocation()
        recheckStartRefusal()
    }

    /** Drops the idle screen's refusal line once its cause is gone (permission granted, relay set, app in front). */
    private fun recheckStartRefusal() {
        val refusal = session.state.value.startRefusal ?: return
        val mic = ContextCompat.checkSelfPermission(getApplication(), Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
        if (startRefusalResolved(refusal, mic, relaySetupRequired(relayUrl), inFront = deviceActions.host != null)) session.clearStartRefusal()
    }

    val hudCast = session.hudCast
    val music = session.music
    val captures = session.captures
    val camera = session.camera
    val deviceActions = session.deviceActions
    private var galleryOpen by mutableStateOf(false)
    /** The capture gallery. Not opened while the crash screen is up (see [crashCoversScreen]). */
    var showGallery: Boolean
        get() = galleryOpen
        set(value) { galleryOpen = value && !crashCoversUi }

    /**
     * From check-in to resolution the crash screen is on top: everything of ours that could cover it
     * closes when the check-in starts, nothing of ours opens until the incident is over, and nothing
     * that was open comes back afterwards.
     */
    val crashCoversUi: Boolean get() = crashCoversScreen(crash.ui.value.phase)

    private fun closeForCrash() {
        galleryOpen = false
        preferencesOpen = false
        navDetails.close()
        devModeNotice = null
    }

    var relayUrl by mutableStateOf(prefs.getString(KEY_RELAY_URL, DEFAULT_RELAY_URL) ?: DEFAULT_RELAY_URL)
        private set

    /** Optional shared relay auth token, sent in the Authorization header (never in the URL). */
    var authToken by mutableStateOf(secureTokens.read(KEY_AUTH_TOKEN))
        private set

    /** The relay's /health said it takes text chats. False until it says so, and again when the address changes. */
    var textChatAvailable by mutableStateOf(false)
        private set

    /** The relay has answered /health in this run, or an earlier answer is remembered for this address. */
    private var healthKnown by mutableStateOf(false)

    /** The last /health request failed and no answer has come since; it is being asked again. */
    private var healthFailed by mutableStateOf(false)

    /** The relay's /health said it reads replies aloud in Max's voice. False until it says so, and again when the address changes. */
    var readAloudAvailable by mutableStateOf(false)
        private set

    /** Trust device-installed CAs for test relays in debug builds. */
    var allowSelfSigned by mutableStateOf(BuildConfig.DEBUG && prefs.getBoolean(KEY_ALLOW_SELF_SIGNED, false))
        private set

    /** Send the voice over WebRTC when the relay offers it (docs/webrtc.md): it copes better with a poor mobile
     * network. The WebSocket is used wherever it cannot be. */
    var preferWebRtc by mutableStateOf(prefs.getBoolean(KEY_WEBRTC, false))
        private set

    var testingCampaignId by mutableStateOf(prefs.getString(KEY_TESTING_CAMPAIGN_ID, "release-readiness") ?: "release-readiness")
        private set
    var testingTestCaseId by mutableStateOf(prefs.getString(KEY_TESTING_TEST_CASE_ID, "baseline-live-session") ?: "baseline-live-session")
        private set
    var testingRunId by mutableStateOf(prefs.getString(KEY_TESTING_RUN_ID, "") ?: "")
        private set
    var testingAssignmentId by mutableStateOf(prefs.getString(KEY_TESTING_ASSIGNMENT_ID, "") ?: "")
        private set

    fun updateRelayUrl(url: String) {
        // Another relay: the running session ends, but a crash alert and its cancel already bound to the
        // old relay and credential keep going there. A sign-in request for the old pair no longer applies.
        if (url != relayUrl) {
            loginGeneration++; loginBusy = false; companion.disconnect(); helmetDiscovery.stop()
            session.stop(force = true); session.acknowledgeAuthRequired()
            session.textChat.forget()
            healthFailed = false
            applyRememberedHealth(url.trim())
        }
        relayUrl = url
        prefs.edit().putString(KEY_RELAY_URL, url).apply()
        recheckStartRefusal()
        refreshHealth(delayMs = 700)
    }

    fun updateAuthToken(token: String) {
        if (token != authToken) session.acknowledgeAuthRequired()
        authToken = token
        secureTokens.write(KEY_AUTH_TOKEN, token)
    }

    fun updatePreferWebRtc(prefer: Boolean) {
        preferWebRtc = prefer
        prefs.edit().putBoolean(KEY_WEBRTC, prefer).apply()
    }

    fun updateAllowSelfSigned(allow: Boolean) {
        if (allowSelfSigned != (BuildConfig.DEBUG && allow)) companion.disconnect()
        allowSelfSigned = BuildConfig.DEBUG && allow
        prefs.edit().putBoolean(KEY_ALLOW_SELF_SIGNED, allowSelfSigned).apply()
    }

    fun updateTestingCampaignId(value: String) {
        testingCampaignId = value.take(80)
        prefs.edit().putString(KEY_TESTING_CAMPAIGN_ID, testingCampaignId).apply()
    }

    fun updateTestingTestCaseId(value: String) {
        testingTestCaseId = value.take(80)
        prefs.edit().putString(KEY_TESTING_TEST_CASE_ID, testingTestCaseId).apply()
    }

    fun updateTestingRunId(value: String) {
        testingRunId = value.take(80)
        prefs.edit().putString(KEY_TESTING_RUN_ID, testingRunId).apply()
    }

    fun updateTestingAssignmentId(value: String) {
        testingAssignmentId = value.take(80)
        prefs.edit().putString(KEY_TESTING_ASSIGNMENT_ID, testingAssignmentId).apply()
    }

    /**
     * The login session token, stored SEPARATELY from the manual 认证令牌 field
     * so signing in/out never destroys a pasted operator relay token.
     */
    var sessionToken by mutableStateOf(secureTokens.read(KEY_SESSION_TOKEN))
        private set

    /**
     * The relay address that issued [sessionToken]. The session is presented only to that
     * relay: typing another server's address does not hand it the rider's login. A session
     * stored before this was kept belongs to the address the app had then.
     */
    private var sessionRelay by mutableStateOf(
        prefs.getString(KEY_SESSION_RELAY, null) ?: relayUrl.trim().also {
            if (sessionToken.isNotEmpty()) prefs.edit().putString(KEY_SESSION_RELAY, it).apply()
        }
    )

    /** [sessionToken] when the current relay is the one that issued it, else empty. */
    private val relaySessionToken: String
        get() = if (AuthClient.sameRelay(sessionRelay, relayUrl)) sessionToken else ""

    /**
     * What the WebSocket presents: the login session first, when this relay issued it (a dead
     * one is cleared on 401 by handleAuthRequired, so it can't shadow a valid manual token for
     * long), the manual field as fallback.
     */
    val effectiveToken: String
        get() = relaySessionToken.trim().ifEmpty { authToken.trim() }

    /**
     * The refused credential whose refusal ended a running hands-free session: a sign-in at its relay,
     * with the app in front, then restarts the session instead of demanding another helmet tap. Ended
     * by closing the sign-in screen without signing in, by a sign-out and by starting hands-free.
     */
    private var pendingHandsFreeRetry: io.github.henrycooper86.max.crash.CrashRoute? = null

    // The signed-in account (empty when signed out). Persisted so the identity
    // row survives relaunches, like the web HUD's stored session.
    var authUserId by mutableStateOf(prefs.getString(KEY_AUTH_USER_ID, "") ?: "")
        private set
    var authUsername by mutableStateOf(prefs.getString(KEY_AUTH_USERNAME, "") ?: "")
        private set
    var authDisplayName by mutableStateOf(prefs.getString(KEY_AUTH_DISPLAY_NAME, "") ?: "")
        private set
    var authRole by mutableStateOf(prefs.getString(KEY_AUTH_ROLE, "") ?: "")
        private set
    var loginBusy by mutableStateOf(false)
        private set
    var loginError by mutableStateOf<String?>(null)
        private set

    /** Signed in on the current relay; a login from another relay waits until its address is back. */
    val isLoggedIn: Boolean get() = authUsername.isNotEmpty() && relaySessionToken.isNotEmpty()

    // ---- white-label branding (defaults apply until the relay's /health says otherwise) ----

    /** What the assistant is called everywhere user-visible. Default "Max". */
    var assistantName by mutableStateOf(
        (prefs.getString(KEY_ASSISTANT_NAME, null) ?: DEFAULT_ASSISTANT_NAME).ifBlank { DEFAULT_ASSISTANT_NAME }
    )
        private set

    /** helmet / glasses / other: wording only, the visuals are device-agnostic. */
    var deviceKind by mutableStateOf(DeviceKind.fromWire(prefs.getString(KEY_DEVICE_KIND, null)) ?: DeviceKind.HELMET)
        private set

    var wakePhrase by mutableStateOf(prefs.getString(KEY_WAKE_PHRASE, null))
        private set

    /** The owner's default speaking style from /health; used when the listener has not picked one. */
    var ownerVoiceStyle by mutableStateOf<VoicePersonality?>(null)
        private set

    /** The relay's brand accent (#RRGGBB), applied last over the template; null = none. */
    var accentHex by mutableStateOf(prefs.getString(KEY_ACCENT_HEX, null)?.takeIf { parseAccentHex(it) != null })
        private set

    /** Specific device (motorcycle-helmet ... wearable) and its label, from /health. */
    var deviceProfile by mutableStateOf(prefs.getString(KEY_DEVICE_PROFILE, null))
        private set
    var deviceLabel by mutableStateOf(prefs.getString(KEY_DEVICE_LABEL, null))
        private set

    /** The owner's template id, whether the wearer may switch, and the owner's token overrides. */
    var relayTemplate by mutableStateOf(prefs.getString(KEY_RELAY_TEMPLATE, null))
        private set
    var templateSwitching by mutableStateOf(prefs.getBoolean(KEY_TEMPLATE_SWITCHING, true))
        private set
    var themeOverrides by mutableStateOf(decodeTheme(prefs.getString(KEY_THEME_OVERRIDES, null)))
        private set
    var relayVisualizer by mutableStateOf(prefs.getString(KEY_RELAY_VISUALIZER, null))
        private set

    /** The wearer's own choices from Settings (ignored while the owner pins the look). */
    var wearerTemplate by mutableStateOf(uiPrefs.getString(KEY_WEARER_TEMPLATE, null))
        private set
    var wearerVisualizer by mutableStateOf(uiPrefs.getString(KEY_WEARER_VISUALIZER, null))
        private set

    /** The owner's PNG logo once downloaded (in memory only); null = show a bundled mark. */
    var logoBitmap by mutableStateOf<android.graphics.Bitmap?>(null)
        private set
    /** Whether the relay's logo is Max's hummingbird; null until it has said. */
    private var relayShowsHummingbird by mutableStateOf<Boolean?>(null)
    /** Max's own mark rather than the device's. Until the relay has answered, the assistant's name decides. */
    val showsHummingbird: Boolean
        get() = relayShowsHummingbird ?: (assistantName == DEFAULT_ASSISTANT_NAME)
    private var logoKey: String? = null

    /** Default -> relay -> wearer -> relay overrides -> relay accent, resolved. */
    val appearance: Appearance
        get() = resolveAppearance(
            AppearanceInput(relayTemplate, wearerTemplate, templateSwitching, themeOverrides, accentHex)
        )

    val voiceStyle: VoiceStyle
        get() = resolveVoiceStyle(relayVisualizer, wearerVisualizer, templateSwitching)

    fun selectTemplate(id: String) {
        if (!templateSwitching || VisorTemplates.find(id) == null) return
        wearerTemplate = id
        uiPrefs.edit().putString(KEY_WEARER_TEMPLATE, id).apply()
    }

    fun selectVoiceStyle(style: VoiceStyle) {
        if (!templateSwitching) return
        wearerVisualizer = style.wire
        uiPrefs.edit().putString(KEY_WEARER_VISUALIZER, style.wire).apply()
    }

    /** Voice backends advertised by the relay (null until /health reports `voice`). */
    var voiceBackends by mutableStateOf<VoiceBackends?>(null)
        private set

    /** The rider's persisted backend choice (null = relay default). */
    var voiceProviderId by mutableStateOf(prefs.getString(KEY_VOICE_PROVIDER, null))
        private set

    private var healthJob: Job? = null
    private var healthRequest = 0

    /** What /health last said about chat for [url], or off and unknown when nothing is remembered for that address. */
    private fun applyRememberedHealth(url: String) {
        val remembered = prefs.getString(KEY_HEALTH_RELAY, null) == url && prefs.contains(KEY_HEALTH_TEXT_CHAT)
        healthKnown = remembered
        textChatAvailable = remembered && prefs.getBoolean(KEY_HEALTH_TEXT_CHAT, false)
        readAloudAvailable = remembered && prefs.getBoolean(KEY_HEALTH_READ_ALOUD, false)
    }

    /** The wearer's language choice (follow system / 中文 / English), applied live. */
    var languagePreference by mutableStateOf(LanguagePreference.fromStored(uiPrefs.getString(KEY_LANGUAGE, null)))
        private set

    fun selectLanguage(preference: LanguagePreference) {
        languagePreference = preference
        uiPrefs.edit().apply { if (preference.stored == null) remove(KEY_LANGUAGE) else putString(KEY_LANGUAGE, preference.stored) }.apply()
        applyLanguage()
    }

    private fun applyLanguage() {
        val before = Localization.language
        Localization.apply(languagePreference)
        if (Localization.language != before) session.languageChanged()
    }

    /** Re-reads the system language (call when the activity starts or the configuration changes). */
    fun syncLanguage() = applyLanguage()

    init {
        // What crash events newly raised are bound to: the address and credential set now.
        session.credential = { relayEndpoint(relayUrl.trim(), effectiveToken) }
        Localization.apply(languagePreference)
        AssistantBranding.name = assistantName
        session.setVoiceProvider(voiceProviderId)
        session.selectTranscriptOwner(authUserId.takeIf { isLoggedIn && it.isNotEmpty() })
        applyRememberedHealth(relayUrl.trim())
        refreshHealth()
    }

    /** What the relay remembers about the signed-in rider; null until loaded. */
    var memory by mutableStateOf<AuthClient.Memory?>(null)
        private set
    var memoryLoading by mutableStateOf(false)
        private set
    var memoryError by mutableStateOf<String?>(null)
        private set
    /** Bumped on each request and on sign-out, so a late answer for an earlier account or request is dropped. */
    private var memoryRequest = 0L

    /** GET /auth/memory; nothing is asked when signed out. */
    fun refreshMemory() {
        if (!isLoggedIn) { clearMemoryState(); return }
        val request = ++memoryRequest
        memoryLoading = true
        authClient.fetchMemory(relayUrl.trim(), relaySessionToken, allowSelfSigned) { loaded, error ->
            if (request != memoryRequest) return@fetchMemory
            memoryLoading = false
            if (loaded != null) { memory = loaded; memoryError = null } else memoryError = error
        }
    }

    /** Deletes one remembered item, or everything when `id` is null, then reloads the list. */
    fun deleteMemory(id: String?) {
        if (!isLoggedIn) return
        val request = ++memoryRequest
        authClient.deleteMemory(relayUrl.trim(), relaySessionToken, id, allowSelfSigned) { success, error ->
            if (request != memoryRequest) return@deleteMemory
            if (success) {
                memoryError = null
                // Shown gone at once; the reload below confirms what the relay really holds.
                memory = memory?.let { m -> if (id == null) m.copy(items = emptyList(), factCount = 0, turnCount = 0, summarized = false) else m.copy(items = m.items.filterNot { it.id == id }) }
                refreshMemory()
            } else {
                memoryError = error
            }
        }
    }

    private fun clearMemoryState() {
        memoryRequest++
        memory = null; memoryLoading = false; memoryError = null
        // Another account (or none) is not given the last one's unsent words.
        chatDraft = ""
    }

    /**
     * Best-effort GET /health: applies optional assistant branding and the voice backend list. A failed request is
     * asked again after [HEALTH_RETRY_DELAYS_MS] until one answers; calling this again starts that sequence over.
     */
    fun refreshHealth(delayMs: Long = 0) {
        healthJob?.cancel()
        healthJob = null
        val url = relayUrl.trim()
        // Cancelling the job does not stop a request already sent, so an answer for an address
        // that has since been replaced is told apart by the request it belongs to.
        val request = ++healthRequest
        // No relay set yet: the placeholder is nobody's server, so nothing is asked of it.
        if (relaySetupRequired(url)) { healthFailed = false; return }
        healthJob = viewModelScope.launch {
            if (delayMs > 0) delay(delayMs)
            fetchHealth(url, request, attempt = 0)
        }
    }

    private fun fetchHealth(url: String, request: Int, attempt: Int) {
        healthClient.fetch(
            url, allowSelfSigned,
            onFailure = {
                if (request == healthRequest) {
                    healthFailed = true
                    healthJob = viewModelScope.launch {
                        delay(HEALTH_RETRY_DELAYS_MS[minOf(attempt, HEALTH_RETRY_DELAYS_MS.lastIndex)])
                        fetchHealth(url, request, attempt + 1)
                    }
                }
            }
        ) { info -> if (request == healthRequest) applyHealth(info) }
    }

    private fun applyHealth(info: HealthInfo) {
        info.assistant?.let { a ->
            a.name?.let { assistantName = it; AssistantBranding.name = it }
            a.device?.let { deviceKind = it }
            a.wakePhrase?.let { wakePhrase = it }
            // The assistant block is authoritative for the look: an absent field clears it.
            accentHex = a.accentHex?.takeIf { parseAccentHex(it) != null }
            deviceProfile = a.deviceProfile
            deviceLabel = a.deviceLabel
            relayTemplate = a.template
            templateSwitching = a.templateSwitching
            themeOverrides = a.theme
            relayVisualizer = a.visualizer
            ownerVoiceStyle = a.voiceStyle
            applyLogo(a.logoUrl)
            prefs.edit().apply {
                putString(KEY_ACCENT_HEX, accentHex)
                putString(KEY_DEVICE_PROFILE, a.deviceProfile)
                putString(KEY_DEVICE_LABEL, a.deviceLabel)
                putString(KEY_RELAY_TEMPLATE, a.template)
                putBoolean(KEY_TEMPLATE_SWITCHING, a.templateSwitching)
                putString(KEY_THEME_OVERRIDES, JSONObject(a.theme).toString())
                putString(KEY_RELAY_VISUALIZER, a.visualizer)
            }.apply()
            prefs.edit().apply {
                a.name?.let { putString(KEY_ASSISTANT_NAME, it) }
                a.device?.let { putString(KEY_DEVICE_KIND, it.wire) }
                a.wakePhrase?.let { putString(KEY_WAKE_PHRASE, it) }
            }.apply()
        }
        voiceBackends = info.voice
        textChatAvailable = info.textChat
        readAloudAvailable = info.readAloud
        healthKnown = true
        healthFailed = false
        prefs.edit()
            .putString(KEY_HEALTH_RELAY, relayUrl.trim())
            .putBoolean(KEY_HEALTH_TEXT_CHAT, info.textChat)
            .putBoolean(KEY_HEALTH_READ_ALOUD, info.readAloud)
            .apply()
    }

    /** Shows the owner's PNG logo for [path] (cached in memory), or the bundled mark the relay's answer calls for. */
    private fun applyLogo(path: String?) {
        val base = AuthClient.authBaseUrl(relayUrl.trim())
        if (path == null || base == null || relaySetupRequired(relayUrl)) {
            logoKey = null; logoBitmap = null; relayShowsHummingbird = null
            return
        }
        val key = base + path
        if (key == logoKey) return
        logoKey = key
        logoBitmap = LogoCache.get(key)
        relayShowsHummingbird = LogoCache.imageless(key)?.let { it == LogoAnswer.Hummingbird }
        if (logoBitmap != null || relayShowsHummingbird != null) return
        healthClient.fetchLogo(relayUrl.trim(), allowSelfSigned, path) { answer ->
            when (answer) {
                is LogoAnswer.Image -> {
                    LogoCache.put(key, answer.bitmap)
                    if (logoKey == key) logoBitmap = answer.bitmap
                }
                LogoAnswer.Hummingbird, LogoAnswer.None -> {
                    LogoCache.putImageless(key, answer)
                    if (logoKey == key) relayShowsHummingbird = answer == LogoAnswer.Hummingbird
                }
                // Not remembered: the next health refresh asks again.
                LogoAnswer.Retry -> if (logoKey == key) logoKey = null
            }
        }
    }

    private fun decodeTheme(json: String?): Map<String, String> {
        val obj = runCatching { JSONObject(json ?: return emptyMap()) }.getOrNull() ?: return emptyMap()
        return buildMap { obj.keys().forEach { k -> (obj.opt(k) as? String)?.let { put(k, it) } } }
    }

    /** Picks a voice backend; persists it and restarts a live session like a gender change. */
    fun selectVoiceProvider(id: String) {
        voiceProviderId = id
        prefs.edit().putString(KEY_VOICE_PROVIDER, id).apply()
        session.setVoiceProvider(id)
    }

    /**
     * A 401 from the relay: the session (if any) is dead — drop the stale
     * identity so the login form shows, consume the flag, and open settings
     * on the 账号 section. Called by the screen when authRequired flips on.
     */
    fun handleAuthRequired() {
        val request = session.state.value.signIn ?: return
        loginGeneration++; loginBusy = false
        // The credential the relay refused, not whatever is in use by now.
        companion.disconnect(); helmetDiscovery.stop(); session.detachCrashAccount(request.refused)
        session.acknowledgeAuthRequired()
        // Only the session the relay refused is let go of, never one signed in with since.
        if (isLoggedIn && request.refused.token == sessionToken && AuthClient.sameRelay(request.refused.url, sessionRelay)) {
            sessionToken = ""
            secureTokens.remove(KEY_SESSION_TOKEN)
            prefs.edit().remove(KEY_SESSION_RELAY).apply()
            authUserId = ""
            authUsername = ""
            authDisplayName = ""
            authRole = ""
            clearMemoryState()
            prefs.edit()
                .remove(KEY_AUTH_USER_ID)
                .remove(KEY_AUTH_USERNAME)
                .remove(KEY_AUTH_DISPLAY_NAME)
                .remove(KEY_AUTH_ROLE)
                .apply()
        }
        session.selectTranscriptOwner(null)
        // Hands-free starts again after the sign-in only when the refusal ended it. A later refusal of
        // the same credential (a crash post) does not take that back; one of another credential replaces it.
        pendingHandsFreeRetry = pendingHandsFreeRetryAfter(pendingHandsFreeRetry, request)
        showPreferences = true
    }

    /**
     * POST /auth/login against the configured relay; on success the session
     * token lands in `authToken`, so the WebSocket connect just works.
     */
    fun login(username: String, password: String) {
        val name = username.trim()
        if (name.isEmpty() || password.isEmpty()) {
            loginError = tr(Str.ERR_ENTER_CREDENTIALS)
            return
        }
        // No relay set yet: the password is not sent to the placeholder.
        if (relaySetupRequired(relayUrl)) { loginError = tr(Str.RELAY_FIELD_UNSET); return }
        val owner = ++loginGeneration
        loginBusy = true
        loginError = null
        val url = relayUrl.trim()
        authClient.login(url, name, password, allowSelfSigned) { login, error ->
            if (owner != loginGeneration) return@login
            loginBusy = false
            if (login != null) {
                companion.disconnect(); helmetDiscovery.stop()
                // A session from another relay is replaced: it is ended there, at the relay that issued it, and
                // first marked as ended by the rider, so a later refusal of it asks for no sign-in.
                if (sessionToken.isNotEmpty() && sessionToken != login.token) {
                    session.sessionReplaced(relayEndpoint(sessionRelay.trim(), sessionToken).crashRoute)
                    authClient.logout(sessionRelay, sessionToken, allowSelfSigned)
                }
                sessionToken = login.token
                sessionRelay = url
                secureTokens.write(KEY_SESSION_TOKEN, login.token)
                prefs.edit().putString(KEY_SESSION_RELAY, url).apply()
                clearMemoryState()
                authUserId = login.user.id
                authUsername = login.user.username
                authDisplayName = login.user.displayName
                authRole = login.user.role
                prefs.edit()
                    .putString(KEY_AUTH_USER_ID, login.user.id)
                    .putString(KEY_AUTH_USERNAME, login.user.username)
                    .putString(KEY_AUTH_DISPLAY_NAME, login.user.displayName)
                    .putString(KEY_AUTH_ROLE, login.user.role)
                    .apply()
                session.selectTranscriptOwner(login.user.id)
                loginError = null
                // Signed in again: a sign-in request still held back (during a crash incident) is answered,
                // and a crash cancel owed on this relay goes out with the new credential.
                session.acknowledgeAuthRequired()
                session.crashCredentialAccepted()
                refreshHealth()
                // A 401 cut the last attempt short — resume hands-free with
                // the fresh session instead of demanding another tap.
                // Only while the app is in front: Android 12+ refuses a foreground service started
                // from the background, so a sign-in finished there leaves the restart to the rider.
                val retry = pendingHandsFreeRetry
                pendingHandsFreeRetry = null
                // Only a sign-in at the relay that refused the credential: another sign-in never opens the microphone.
                if (retry != null && AuthClient.sameRelay(retry.url, url) && !session.state.value.handsFree) {
                    if (deviceActions.host != null) toggleHandsFree()
                    else session.refuseStart(Str.HF_OPEN_APP)
                }
            } else {
                loginError = error ?: tr(Str.ERR_LOGIN_FAILED)
            }
        }
    }

    /**
     * Invalidates the session on the relay that issued it (best-effort; never the address
     * typed since) and drops the local identity + token and any exported transcript. An active
     * hands-free session is stopped — the login that authorized it just ended.
     */
    fun logout() {
        // A session another relay issued is not in use here: it is ended at its relay and forgotten,
        // and hands-free, the ride, crash delivery and the transcript on this relay are left alone.
        val inUse = sessionToken.isEmpty() || AuthClient.sameRelay(sessionRelay, relayUrl)
        if (inUse) {
            loginGeneration++; loginBusy = false
            companion.stopRide(); companion.disconnect(); helmetDiscovery.stop(); session.riderSignedOut()
        }
        authClient.logout(sessionRelay, sessionToken, allowSelfSigned)
        clearMemoryState()
        if (inUse) session.acknowledgeAuthRequired()
        sessionToken = ""
        secureTokens.remove(KEY_SESSION_TOKEN)
        prefs.edit().remove(KEY_SESSION_RELAY).apply()
        authUserId = ""
        authUsername = ""
        authDisplayName = ""
        authRole = ""
        loginError = null
        pendingHandsFreeRetry = null
        prefs.edit()
            .remove(KEY_AUTH_USER_ID)
            .remove(KEY_AUTH_USERNAME)
            .remove(KEY_AUTH_DISPLAY_NAME)
            .remove(KEY_AUTH_ROLE)
            .apply()
        if (!inUse) return
        removeExports(olderThanMs = null)
        session.selectTranscriptOwner(null)
        if (session.state.value.handsFree) {
            session.stop()

        }
    }

    /**
     * Developer mode reveals the local crash drill and the log-only crash switch, in debug
     * builds only (see [developerToolsShown]). Switched by long-pressing the device logo in
     * the top bar; persisted so it survives a relaunch.
     */
    var devMode by mutableStateOf(prefs.getBoolean(KEY_DEV_MODE, false))
        private set

    /** Whether the developer tools are on screen: a debug build with developer mode on. */
    val developerTools: Boolean get() = developerToolsShown(BuildConfig.DEBUG, devMode)

    /** The navigation details sheet, kept here so turning the phone does not reopen it. */
    internal val navDetails = NavDetailsPresentation(blocked = { crashCoversUi })

    private var preferencesOpen by mutableStateOf(false)
    /** Rider preferences sheet (voice / tone / ride mode), opened by the gear. Not while the crash screen is up. */
    var showPreferences: Boolean
        get() = preferencesOpen
        set(value) {
            // Closed without signing in: the sign-in that would have restarted hands-free is no longer asked for.
            if (!value && preferencesOpen) pendingHandsFreeRetry = null
            preferencesOpen = value && !crashCoversUi
        }

    /**
     * Captions overlay under the orb. Off by default for the clean voice-mode
     * look; toggled by the 字幕 button (like ChatGPT's optional captions).
     */
    var showCaptions by mutableStateOf(false)
        private set

    fun toggleDevMode() {
        devMode = !devMode
        prefs.edit().putBoolean(KEY_DEV_MODE, devMode).apply()
        devModeNotice = devModeNoticeFor(devMode)
    }

    /** What the developer-mode switch just did, shown briefly and read out; null when nothing is to say. */
    var devModeNotice by mutableStateOf<Str?>(null)

    /**
     * Where a stored session belongs when it is not the current relay's: its host, shown with a
     * sign-out that ends it there. Null when there is none or it is the current relay's.
     */
    val signedInElsewhere: String?
        get() = if (authUsername.isNotEmpty() && sessionToken.isNotEmpty() && !AuthClient.sameRelay(sessionRelay, relayUrl))
            relayHostLabel(sessionRelay) else null

    /** Opens or closes the Chat card. Opening does not connect; it only asks /health whether text chat is offered. */
    fun toggleCaptions() {
        showCaptions = !showCaptions
        if (showCaptions) refreshHealth()
    }

    /** What is typed in the Chat composer and not yet sent; kept here so it outlives the card being closed. */
    var chatDraft by mutableStateOf("")
        private set

    fun updateChatDraft(text: String) { chatDraft = text }

    /** What the Chat composer does now (see [composerMode]). */
    fun composerMode(state: AgentSession.State, crashActive: Boolean): ComposerMode =
        composerMode(state, textChatAvailable && !relaySetupRequired(relayUrl), crashActive, healthKnown, healthFailed)

    /** The Chat card is open and the app in front: the text socket is kept only while that holds. */
    fun chatPresent(present: Boolean) {
        session.textChat.setPresent(present)
        if (!present) session.stopMessageSpeech()
    }

    private fun chatRelay() = relayEndpoint(relayUrl.trim(), effectiveToken)

    /** Sends a failed chat message again. */
    fun retryChatMessage(id: Long) = session.textChat.retry(id, chatRelay(), allowSelfSigned)

    /** Asks again for a turn the relay took but never answered. */
    fun retryUnansweredChat() { session.textChat.retryUnanswered(chatRelay(), allowSelfSigned) }

    /** Stops the chat answer under way (the Stop button in place of Send). */
    fun stopChatAnswer() { session.textChat.stopReply() }

    /** Reads one chat message aloud (or stops it); only on request. */
    fun speakMessage(item: TranscriptItem) { session.speakMessage(item, chatRelay(), allowSelfSigned) }

    /** One toggle, like the web HUD's 开启免提 / 结束免提 button. */
    fun toggleHandsFree() {
        val app = getApplication<Application>()
        if (session.state.value.handsFree) {
            session.stop()

        } else {
            if (companion.state.value.riding || crash.controller.active) return
            // A release build with no relay set: say so instead of connecting to a placeholder.
            if (relaySetupRequired(relayUrl)) { session.refuseStart(Str.RELAY_UNSET_BODY); return }
            companion.disconnect()
            pendingHandsFreeRetry = null
            refreshHealth()
            // Without its service the session would stop working as soon as the screen goes off.
            handsFreeStartRefusal(VoiceAgentService.start(app))?.let {
                session.refuseStart(it); return
            }
            session.start(
                relayUrl.trim(),
                allowSelfSigned,
                effectiveToken,
                testerId = startTesterId(authUsername, isLoggedIn),
                testingCampaignId = testingCampaignId,
                testingTestCaseId = testingTestCaseId,
                testingRunId = testingRunId,
                testingAssignmentId = testingAssignmentId,
                preferWebRtc = preferWebRtc
            )
        }
    }

    /**
     * Sends a typed turn; true when it was taken (the field then clears). Into the running voice session when
     * it accepts typed turns, else as a silent text chat when the relay offers one.
     */
    fun sendText(text: String): Boolean = when (composerMode(session.state.value, crash.controller.active)) {
        ComposerMode.VOICE_TYPED -> session.sendTextInput(text)
        ComposerMode.TEXT_CHAT -> session.textChat.send(text, chatRelay(), allowSelfSigned)
        else -> false
    }

    /**
     * Shows the assistant a picture the user chose, with what they had typed
     * if anything. The picture is read and scaled off the main thread;
     * [done] is told on the main thread why it did not go, or null when it did.
     */
    fun sendPicture(uri: android.net.Uri, text: String, done: (ImageRefusal?) -> Unit) {
        viewModelScope.launch {
            val jpeg = withContext(Dispatchers.Default) {
                encodePictureForInput(getApplication<Application>().contentResolver, uri)
            }
            done(if (jpeg == null) ImageRefusal.TOO_LARGE else session.sendImageInput(jpeg, text.ifBlank { null }))
        }
    }

    // ---- live video: the camera, and the newest frame it showed, as the preview ----
    val videoCamera = io.github.henrycooper86.max.capture.LiveVideoCamera(application)
    private val _videoPreview = MutableStateFlow<Bitmap?>(null)
    val videoPreview: StateFlow<Bitmap?> = _videoPreview.asStateFlow()

    // Declared after videoCamera and _videoPreview: Kotlin runs initialisers in order, and
    // Main.immediate collects the first value at once, so an earlier init block saw them null.
    init {
        // The session can end the video by itself (it ends, a reconnect takes none): the camera goes off too.
        viewModelScope.launch {
            session.state.map { it.videoActive }.distinctUntilChanged().collect { active ->
                if (!active) { videoCamera.stop(); _videoPreview.value = null }
            }
        }
    }
    private val _videoNote = MutableStateFlow<Str?>(null)
    /** What became of the last try to turn the camera on, said under the field. */
    val videoNote: StateFlow<Str?> = _videoNote.asStateFlow()
    /** Front camera first; the control switches to the back one. */
    var videoFront by mutableStateOf(true)
        private set

    /** Turns the camera on and shows the assistant what it sees. The permission is the screen's to ask. */
    fun startVideo() {
        _videoNote.value = null
        val granted = ContextCompat.checkSelfPermission(getApplication(), Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED
        if (!granted) { _videoNote.value = Str.VIDEO_PERMISSION_DENIED; return }
        // One camera at a time: a recording keeps it, and a photo or a recording asked for later takes it.
        if (camera.isRecording.value) { _videoNote.value = Str.VIDEO_CAMERA_BUSY; return }
        camera.beforeCapture = { stopVideo() }
        if (!session.startVideo()) { _videoNote.value = Str.VIDEO_NOT_READY; return }
        openVideoCamera()
    }

    /** [fallBack]: the camera switched to could not be opened, and the one before it is opened again. */
    private fun openVideoCamera(fallBack: Boolean = false) {
        videoCamera.start(
            front = videoFront,
            // A frame that was on its way when the video went off is not kept as a preview nobody sees.
            onFrame = { frame -> if (session.state.value.videoActive) { session.offerVideoFrame(frame); _videoPreview.value = frame } },
            onFailed = {
                if (fallBack) { videoFront = !videoFront; openVideoCamera() }
                else { stopVideo(); _videoNote.value = Str.VIDEO_CAMERA_FAILED }
            }
        )
    }

    fun switchVideoCamera() {
        videoFront = !videoFront
        // A phone with one camera stays on it.
        if (session.state.value.videoActive) openVideoCamera(fallBack = true)
    }

    fun videoPermissionDenied() { _videoNote.value = Str.VIDEO_PERMISSION_DENIED }

    /** Turns the camera off: the user's control, the app going to the background. */
    fun stopVideo() {
        session.stopVideo()
        videoCamera.stop()
        _videoPreview.value = null
    }

    /** Mutes/unmutes the mic mid-session (bottom mute control). */
    fun toggleMute() = session.toggleMute()
    override fun onCleared() { helmetDiscovery.stop(); updates.close(); super.onCleared() }

    fun setVoiceGender(gender: VoiceGender) = session.setVoiceGender(gender)

    fun setVoicePersonality(personality: VoicePersonality) = session.setVoicePersonality(personality)

    fun setRideMode(mode: RideMode) = session.setRideMode(mode)

    fun setScenario(scenario: DemoScenario) = session.setScenario(scenario)

    fun setGuidedDemo(enabled: Boolean) = session.setGuidedDemo(enabled)

    /** 清空对话记录: drops the live and the persisted conversation log, and every export of it. */
    fun clearTranscript() {
        session.stopMessageSpeech()
        session.textChat.forget()
        session.clearTranscript()
        removeExports(olderThanMs = null)
    }

    /** Export file work, one job at a time and off the main thread, so a clear never overtakes an export. */
    private val exportIo = Dispatchers.IO.limitedParallelism(1)

    private fun removeExports(olderThanMs: Long?) {
        val cacheDir = getApplication<Application>().cacheDir
        viewModelScope.launch(exportIo) { clearTranscriptExports(cacheDir, olderThanMs) }
    }

    /** Tester flags a bad turn in the captions overlay (字幕 → 有问题?). */
    fun flagTurn(item: TranscriptItem, reason: String) = session.sendTurnFeedback(item, reason)

    /**
     * Exports the conversation log as JSON and opens the system share sheet —
     * the Android counterpart of exportTranscriptLog's file download.
     */
    fun exportTranscript(activity: Context) {
        val transcript = session.state.value.transcript
        if (transcript.isEmpty()) return

        val json = session.buildTranscriptExport()
        val stamp = SimpleDateFormat("yyyy-MM-dd'T'HH-mm-ss", Locale.US).format(Date())
        val cacheDir = activity.cacheDir
        viewModelScope.launch {
            // Earlier exports go, except those recent enough that the app they were shared with
            // may still be reading them.
            val file = withContext(exportIo) {
                val exportDir = clearTranscriptExports(cacheDir, olderThanMs = EXPORT_KEEP_MS).apply { mkdirs() }
                File(exportDir, "max-session-log-$stamp.json").apply { writeText(json) }
            }
            val uri = FileProvider.getUriForFile(activity, "${activity.packageName}.fileprovider", file)
            val sendIntent = Intent(Intent.ACTION_SEND).apply {
                type = "application/json"
                putExtra(Intent.EXTRA_STREAM, uri)
                putExtra(Intent.EXTRA_SUBJECT, file.name)
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
            runCatching { activity.startActivity(Intent.createChooser(sendIntent, tr(Str.EXPORT_CHOOSER))) }
        }
    }

    // Last in the class, after every property it touches: Main.immediate collects the current value at
    // once, so a model built while an incident is open (a new activity during an alarm) closes things
    // here, inside its own constructor.
    init {
        viewModelScope.launch { crash.ui.collect { if (crashCoversScreen(it.phase)) closeForCrash() } }
    }
}

/** Whether the developer tools are on screen: only in a debug build, and only with developer mode on. */
internal fun developerToolsShown(debugBuild: Boolean, devMode: Boolean): Boolean = debugBuild && devMode

/** How long an export is left for the app it was shared with to read, before a newer export removes it. */
internal const val EXPORT_KEEP_MS = 5 * 60_000L

/**
 * Removes transcript exports under [cacheDir] and returns their folder: every one (clearing the
 * transcript, signing out), or with [olderThanMs] only those written at least that long before
 * [nowMs] (a new export), so no old conversation stays in the cache and no share in progress
 * loses its file.
 */
internal fun clearTranscriptExports(cacheDir: File, olderThanMs: Long? = null, nowMs: Long = System.currentTimeMillis()): File =
    File(cacheDir, "exports").apply {
        listFiles()?.forEach { if (olderThanMs == null || nowMs - it.lastModified() >= olderThanMs) it.deleteRecursively() }
    }

/**
 * The tester name sent in `session.start`: the signed-in username only to the relay that issued the
 * session ([signedInHere]); any other relay gets the anonymous app name.
 */
internal fun startTesterId(username: String, signedInHere: Boolean): String =
    username.takeIf { signedInHere && it.isNotEmpty() } ?: "android-native"

/**
 * Whether a refusal to start hands-free no longer holds: the microphone now granted, a relay
 * address set, or the app back in front.
 */
internal fun startRefusalResolved(reason: Str, microphoneGranted: Boolean, relayUnset: Boolean, inFront: Boolean): Boolean = when (reason) {
    Str.HF_SERVICE_REFUSED -> microphoneGranted
    Str.RELAY_UNSET_BODY -> !relayUnset
    Str.HF_OPEN_APP -> inFront
    else -> false
}

/** Why hands-free cannot start without its service, or null when the service started. */
internal fun handsFreeStartRefusal(start: ServiceStart): Str? = when (start) {
    ServiceStart.STARTED -> null
    ServiceStart.NO_PERMITTED_TYPE -> Str.HF_SERVICE_REFUSED
    ServiceStart.NOT_ALLOWED_NOW -> Str.HF_OPEN_APP
}

/** The line the developer-mode switch shows and reads out after switching. */
internal fun devModeNoticeFor(on: Boolean): Str = if (on) Str.DEV_MODE_NOW_ON else Str.DEV_MODE_NOW_OFF

/** A relay address as the rider knows it: host and port, without scheme or path. */
internal fun relayHostLabel(relayUrl: String): String =
    AuthClient.authBaseUrl(relayUrl)?.substringAfter("://") ?: relayUrl.trim()

/**
 * Which refused credential a sign-in restarts hands-free for, after [request] is handled: its own when
 * its refusal ended a running session; the one already waiting when [request] refuses that same
 * credential again (a crash post); none when it is about another credential.
 */
internal fun pendingHandsFreeRetryAfter(pending: io.github.henrycooper86.max.crash.CrashRoute?,
    request: io.github.henrycooper86.max.agent.SignInRequest): io.github.henrycooper86.max.crash.CrashRoute? = when {
    request.endedHandsFree -> request.refused
    pending == request.refused -> pending
    else -> null
}
