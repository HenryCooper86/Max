package io.github.henrycooper86.max.agent

import android.os.Looper
import io.github.henrycooper86.max.AppLanguageReset
import io.github.henrycooper86.max.ui.AppLanguage
import io.github.henrycooper86.max.ui.Localization
import org.junit.rules.ExternalResource
import org.robolectric.Shadows.shadowOf

/**
 * The app keeps one session for the whole process ([AgentSessionHolder]), and a Robolectric run is one
 * process: without this, an incident or hands-free left by one test (a failed one included) carries
 * into the next. Each test using it starts with a new session and crash controller, and ends its own.
 * The app's language is process-wide in the same way, so it is set back to Chinese before and after.
 */
class FreshAgentSession : ExternalResource() {
    override fun before() {
        AgentSessionHolder.resetForTest()
        AppLanguageReset.setChinese()
    }

    override fun after() {
        // Building the view model or launching the app applies the system language: back to Chinese,
        // delivered to Compose before the test ends (see AppLanguageReset).
        Localization.forTest(AppLanguage.ZH)
        AgentSessionHolder.resetForTest()
        shadowOf(Looper.getMainLooper()).idle()
    }
}
