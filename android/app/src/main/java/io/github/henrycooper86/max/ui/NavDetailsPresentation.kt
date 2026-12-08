package io.github.henrycooper86.max.ui

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue

/**
 * Whether the navigation details sheet is up. The guidance card is drawn in a different place
 * in landscape and portrait, so turning the phone builds a new card; the choice lives here, in
 * the view model, and a card the rider closed stays closed. A new destination opens it again.
 */
internal class NavDetailsPresentation(
    /** While true (the crash screen is up) the sheet does not open, and is not opened later for what came then. */
    private val blocked: () -> Boolean = { false }
) {
    var showing by mutableStateOf(false)
        private set
    private var destination: String? = null
    private var awaitingApproval = false

    /** Follows the published guidance: its destination, or null when there is none. */
    fun follow(destination: String?, confirmationId: String?) {
        val awaiting = confirmationId != null
        if (destination != this.destination) {
            this.destination = destination
            awaitingApproval = awaiting
            // A route that needs no approval opens straight away; one awaiting approval opens
            // once it is approved.
            showing = destination != null && !awaiting && !blocked()
            return
        }
        if (destination == null) return
        if (awaitingApproval && !awaiting) showing = !blocked()
        if (awaiting) showing = false
        awaitingApproval = awaiting
    }

    fun open() { showing = !blocked() }

    fun close() { showing = false }
}
