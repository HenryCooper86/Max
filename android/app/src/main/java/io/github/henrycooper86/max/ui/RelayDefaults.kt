package io.github.henrycooper86.max.ui

/**
 * 10.0.2.2 is the Android emulator's alias for the host machine, where the development relay
 * listens on 0.0.0.0:8787. On a physical phone, replace the host with the dev machine's LAN IP.
 */
internal const val EMULATOR_RELAY_URL = "ws://10.0.2.2:8787/agent"

/** The host a release build without MAX_RELAY_HOST starts on: plainly not a real relay. Same as the iOS app's. */
internal const val PLACEHOLDER_RELAY_HOST = "relay.example.com"

/**
 * The relay address a fresh install starts with (the 语音中继地址 field overrides it). A debug
 * build starts on the emulator's host. Any other build refuses cleartext (network security
 * config), so it starts on `wss://<relayHost>/agent`, the owner's relay set as MAX_RELAY_HOST at
 * build time, or on the placeholder when none was set. Mirrors deviceRelayURL in the iOS app.
 */
internal fun defaultRelayUrl(debugBuild: Boolean, relayHost: String): String {
    if (debugBuild) return EMULATOR_RELAY_URL
    return "wss://${relayHost.trim().ifEmpty { PLACEHOLDER_RELAY_HOST }}/agent"
}

/**
 * Whether nobody has set a relay yet: the address is empty or still the placeholder a release
 * build without MAX_RELAY_HOST starts on. The app then says so and does not connect. A malformed
 * address is left to the session, which reports it. Mirrors relaySetupProblem in the iOS app.
 */
internal fun relaySetupRequired(relayUrl: String): Boolean {
    val trimmed = relayUrl.trim()
    if (trimmed.isEmpty()) return true
    val host = runCatching { java.net.URI(trimmed).host }.getOrNull()?.lowercase() ?: return false
    return host == PLACEHOLDER_RELAY_HOST
}
