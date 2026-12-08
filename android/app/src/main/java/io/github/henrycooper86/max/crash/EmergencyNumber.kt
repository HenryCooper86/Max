package io.github.henrycooper86.max.crash

import android.content.Context
import android.telephony.TelephonyManager
import java.util.Locale

/** The numbers the relay asks for when the rider asks for the police, an ambulance or the traffic police (server/device-actions.ts). */
private val RELAY_EMERGENCY_NUMBERS = setOf("110", "120", "122")

private val REGION_EMERGENCY_NUMBERS = mapOf(
    "CN" to "120",
    "US" to "911", "CA" to "911", "MX" to "911", "PH" to "911",
    "GB" to "999", "HK" to "999", "MO" to "999", "MY" to "999",
    "SG" to "995",
    "AU" to "000",
    "NZ" to "111",
    "JP" to "119", "KR" to "119", "TW" to "119",
)

/** An ISO 3166-1 alpha-2 code in upper case, or null when [region] is not one. */
private fun knownRegion(region: String?): String? =
    region?.trim()?.uppercase(Locale.ROOT)?.takeIf { it.length == 2 && it.all { c -> c in 'A'..'Z' } }

/**
 * The emergency number where the phone is: [region] is an ISO 3166-1 alpha-2 code. Any other known
 * region gets 112; an unknown one keeps 120, the number the app has always shown. Mirrors the iOS app.
 */
fun emergencyNumber(region: String?): String {
    val known = knownRegion(region) ?: return "120"
    return REGION_EMERGENCY_NUMBERS[known] ?: "112"
}

/**
 * The number to dial for the relay's call.dial. Its 110, 120 and 122 are China's police, ambulance
 * and traffic police, so outside China (when the region is known) the region's emergency number is
 * dialled instead. Any other number is the rider's own and is never changed.
 */
fun relayDialNumber(requested: String, region: String?): String {
    val known = knownRegion(region)
    if (requested.trim() !in RELAY_EMERGENCY_NUMBERS || known == null || known == "CN") return requested
    return emergencyNumber(known)
}

/**
 * Where the phone is: the country of the mobile network it is on, else its SIM's. Not the locale,
 * which is a preference rather than a place. Null when neither is known (no SIM, airplane mode).
 */
fun phoneRegion(context: Context): String? {
    val telephony = context.getSystemService(TelephonyManager::class.java) ?: return null
    return runCatching { telephony.networkCountryIso }.getOrNull()?.let(::knownRegion)
        ?: runCatching { telephony.simCountryIso }.getOrNull()?.let(::knownRegion)
}
