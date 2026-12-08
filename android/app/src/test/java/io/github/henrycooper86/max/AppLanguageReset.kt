package io.github.henrycooper86.max

import android.os.Looper
import io.github.henrycooper86.max.ui.AppLanguage
import io.github.henrycooper86.max.ui.Localization
import org.junit.rules.ExternalResource
import org.robolectric.Shadows.shadowOf

/**
 * The app's language is process-wide, and a Robolectric run is one process: building the view model
 * or launching the app applies the system language (English here). Every test class that changes the
 * language uses this, so each test starts and ends in Chinese, whatever ran before it or failed.
 */
class AppLanguageReset : ExternalResource() {
    override fun before() = setChinese()
    override fun after() = setChinese()

    companion object {
        /**
         * The language is Compose snapshot state. Compose hands a change on to the screen through one
         * message on the main looper, and it sends no other until that one has run; Robolectric drops
         * what is still queued when a test ends. So the change is delivered here, before the test ends,
         * or no later test in this process would see its screen recompose. Plain JUnit tests have no
         * main looper and nothing to deliver.
         */
        fun setChinese() {
            Localization.forTest(AppLanguage.ZH)
            runCatching { shadowOf(Looper.getMainLooper()).idle() }
        }
    }
}
