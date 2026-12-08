package io.github.henrycooper86.max.actions

import io.github.henrycooper86.max.crash.CrashPhase
import io.github.henrycooper86.max.crash.incident

/** How a device command is handled while a crash incident is under way (the rule both phone apps follow). */
enum class IncidentHandling {
    /** No incident, or a command the rule leaves alone (one this app does not know): as at any other time. */
    AS_USUAL,
    /** Carried out, but nothing is asked for: a permission not already held counts as refused. */
    CARRY_OUT,
    /** Refused with `denied("crash.incident")`: it would cover the crash screen or play over the check-in and siren. */
    REFUSE
}

/** The reason a command is refused during an incident; the relay speaks its own line for it. */
const val CRASH_INCIDENT = "crash.incident"

/** The reason a command stopped part way: what asked for it went away (hands-free ended, a newer request). */
const val ACTION_CANCELLED = "action.cancelled"

/**
 * The whole incident rule for device commands, in [phase] (an incident is CHECK_IN, ALARM or ESCALATED):
 * - calls, messages, torch, volume, photos and recordings, describing the gallery and stopping
 *   navigation are carried out, with no permission prompt;
 * - music that would start sound (play, next, previous) is refused, pausing or stopping it is carried out
 *   (a stop is answered by the music app as at any other time);
 * - opening the gallery, showing a destination and starting navigation are refused.
 */
fun incidentHandling(action: String, args: Map<String, Any?>, phase: CrashPhase): IncidentHandling {
    if (!phase.incident) return IncidentHandling.AS_USUAL
    return when (action) {
        "call.dial", "sms.compose", "torch.set", "volume.set", "camera.photo", "camera.record",
        "gallery.describe", "navigation.stop" -> IncidentHandling.CARRY_OUT
        "music.control" -> if (args["control"] in setOf("pause", "stop")) IncidentHandling.CARRY_OUT else IncidentHandling.REFUSE
        "gallery.open", "destination.show", "navigation.start" -> IncidentHandling.REFUSE
        else -> IncidentHandling.AS_USUAL
    }
}

/**
 * The message speed rule during an incident: a known speed at or above walking pace still refuses,
 * but an unknown speed does not (a rider who is down often has no speed reading).
 */
fun incidentSmsSpeedRefusal(speedKmh: Double?): DeviceResult? =
    if (speedKmh == null) null else smsSpeedRefusal(speedKmh)
