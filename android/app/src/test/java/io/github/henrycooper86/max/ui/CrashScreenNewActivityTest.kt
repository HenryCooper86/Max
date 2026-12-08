package io.github.henrycooper86.max.ui

import android.app.Application
import android.content.Context
import android.content.Intent
import android.os.Looper
import android.provider.Settings
import android.view.View
import android.view.ViewGroup
import androidx.compose.ui.platform.ViewRootForTest
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsNode
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.lifecycle.ViewModelProvider
import androidx.test.core.app.ActivityScenario
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import io.github.henrycooper86.max.MainActivity
import io.github.henrycooper86.max.agent.FreshAgentSession
import io.github.henrycooper86.max.crash.CrashPhase
import io.github.henrycooper86.max.crash.emergencyNumber
import io.github.henrycooper86.max.crash.phoneRegion
import io.github.henrycooper86.max.installAndroidKeyStoreStandIn
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowDialog
import java.time.Duration

/**
 * A new activity during an incident (the crash notification tapped after the old one was destroyed):
 * its view model is built while the incident is open, and the crash screen it shows is the incident's.
 */
@RunWith(AndroidJUnit4::class)
@Config(sdk = [35])
class CrashScreenNewActivityTest {
    @get:Rule val freshSession = FreshAgentSession()

    @Before
    fun prepareDevice() {
        val context = ApplicationProvider.getApplicationContext<Context>()
        Settings.Global.putFloat(context.contentResolver, Settings.Global.ANIMATOR_DURATION_SCALE, 0f)
        installAndroidKeyStoreStandIn()
    }

    private fun idle(ms: Long = 500) = shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(ms))

    /** Starts a drill on a first activity's model and closes that activity, leaving the incident open. */
    private fun incidentWithNoActivity(): MainViewModel {
        lateinit var model: MainViewModel
        ActivityScenario.launch(MainActivity::class.java).use { scenario ->
            scenario.onActivity { activity ->
                model = ViewModelProvider(activity)[MainViewModel::class.java]
                // The runtime's own timer runs the countdown, as in a ride.
                model.crash.arm(); model.crash.controller.simulate()
            }
        }
        assertEquals(CrashPhase.CHECK_IN, model.crash.ui.value.phase)
        return model
    }

    @Test
    fun `a view model built during an incident does not throw`() {
        val first = incidentWithNoActivity()
        var caught: Throwable? = null
        val previous = Thread.currentThread().uncaughtExceptionHandler
        Thread.currentThread().uncaughtExceptionHandler = Thread.UncaughtExceptionHandler { _, e -> caught = e }
        try {
            val second = runCatching { MainViewModel(ApplicationProvider.getApplicationContext<Application>()) }
            idle(300)
            assertNull("the constructor threw: ${second.exceptionOrNull()}", second.exceptionOrNull())
            assertNull("nothing was thrown on the main thread: $caught", caught)
            assertTrue(second.getOrThrow().crashCoversUi)
        } finally {
            Thread.currentThread().uncaughtExceptionHandler = previous
            first.crash.controller.cancel(); first.crash.sessionEnded()
        }
    }

    @Test
    fun `a new activity during the check-in shows its countdown and its buttons work`() {
        incidentWithNoActivity()
        idle(2_000)
        newActivityShowsTheIncident(CrashPhase.CHECK_IN)
    }

    @Test
    fun `a new activity during the alarm shows its countdown and its buttons work`() {
        incidentWithNoActivity()
        idle(17_000)
        newActivityShowsTheIncident(CrashPhase.ALARM)
    }

    @Test
    fun `a new activity once help is called shows the incident and its buttons work`() {
        incidentWithNoActivity()
        idle(47_000)
        newActivityShowsTheIncident(CrashPhase.ESCALATED)
    }

    private fun newActivityShowsTheIncident(phase: CrashPhase) {
        ActivityScenario.launch(MainActivity::class.java).use { scenario ->
            lateinit var model: MainViewModel
            scenario.onActivity { activity -> model = ViewModelProvider(activity)[MainViewModel::class.java] }
            idle()
            val ui = model.crash.ui.value
            assertEquals(phase, ui.phase)
            val screen = crashScreen()
            val texts = screen.flatMap { it.texts() }
            if (phase == CrashPhase.ESCALATED) {
                assertTrue("no countdown once help is called: $texts", texts.none { it.matches(Regex("\\d+ 秒")) })
            } else {
                assertTrue("about the time left", ui.remaining in 1..(if (phase == CrashPhase.CHECK_IN) 13 else 28))
                assertTrue("the countdown shows ${ui.remaining}: $texts", tr(Str.SECONDS, "n" to ui.remaining) in texts)
            }

            // The dialer button opens the emergency number's dialer.
            val app = ApplicationProvider.getApplicationContext<Application>()
            val number = emergencyNumber(phoneRegion(app))
            val dial = screen.single { tr(Str.OPEN_EMERGENCY_DIAL, "number" to number) in it.texts() }
            assertNotNull(dial.config.getOrNull(SemanticsActions.OnClick))
            dial.config[SemanticsActions.OnClick].action!!.invoke()
            var started: Intent? = null
            scenario.onActivity { activity -> started = shadowOf(activity).nextStartedActivity }
            assertEquals(Intent.ACTION_DIAL, started?.action)
            assertEquals("tel:$number", started?.data.toString())

            // The cancel button ends the incident and the screen goes.
            val cancel = screen.single { tr(Str.IM_OK_CANCEL) in it.texts() }
            cancel.config[SemanticsActions.OnClick].action!!.invoke()
            idle()
            assertFalse("the incident is over", model.crash.controller.active)
            assertTrue("the crash screen is gone", ShadowDialog.getShownDialogs().none { it.isShowing })
            model.crash.sessionEnded()
        }
    }

    /** Every clickable or text node of the crash screen, the newest window. */
    private fun crashScreen(): List<SemanticsNode> {
        val dialog = ShadowDialog.getShownDialogs().filter { it.isShowing }.single()
        val root = composeRoot(dialog.window!!.decorView) ?: error("the crash screen has no Compose content")
        val nodes = mutableListOf<SemanticsNode>()
        fun walk(node: SemanticsNode) { nodes += node; node.children.forEach(::walk) }
        walk(root.semanticsOwner.rootSemanticsNode)
        return nodes.filter { it.texts().isNotEmpty() }
    }

    private fun composeRoot(view: View): ViewRootForTest? {
        if (view is ViewRootForTest) return view
        if (view is ViewGroup) for (i in 0 until view.childCount) composeRoot(view.getChildAt(i))?.let { return it }
        return null
    }

    private fun SemanticsNode.texts(): List<String> = config.getOrNull(SemanticsProperties.Text).orEmpty().map { it.text }
}
