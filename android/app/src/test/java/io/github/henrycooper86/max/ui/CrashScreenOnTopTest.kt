package io.github.henrycooper86.max.ui

import android.content.Context
import android.os.Looper
import android.provider.Settings
import androidx.lifecycle.ViewModelProvider
import androidx.test.core.app.ActivityScenario
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import io.github.henrycooper86.max.MainActivity
import io.github.henrycooper86.max.agent.FreshAgentSession
import io.github.henrycooper86.max.crash.CrashPhase
import io.github.henrycooper86.max.installAndroidKeyStoreStandIn
import kotlinx.coroutines.async
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowDialog
import java.time.Duration

/** From check-in to resolution the crash screen is the app's top window, whatever was open or asks to open. */
@RunWith(AndroidJUnit4::class)
@Config(sdk = [35])
class CrashScreenOnTopTest {
    @get:Rule val freshSession = FreshAgentSession()

    @Before
    fun prepareDevice() {
        val context = ApplicationProvider.getApplicationContext<Context>()
        // The HUD stays still with animations off, so Robolectric's frames finish (see MainLaunchTest).
        Settings.Global.putFloat(context.contentResolver, Settings.Global.ANIMATOR_DURATION_SCALE, 0f)
        installAndroidKeyStoreStandIn()
    }

    private fun idle() = shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(500))
    private fun shownDialogs() = ShadowDialog.getShownDialogs().filter { it.isShowing }

    @Test
    fun `a check-in closes what was open and nothing opens over it`() {
        ActivityScenario.launch(MainActivity::class.java).use { scenario ->
            lateinit var model: MainViewModel
            scenario.onActivity { activity ->
                model = ViewModelProvider(activity)[MainViewModel::class.java]
                model.showGallery = true
                model.navDetails.open()
                model.showPreferences = true
            }
            idle()
            assertTrue("the gallery is up before the crash", shownDialogs().isNotEmpty())

            scenario.onActivity {
                model.crash.controller.arm()
                model.crash.controller.simulate()
            }
            checkIncident(scenario, model)
        }
    }

    private fun checkIncident(scenario: ActivityScenario<MainActivity>, model: MainViewModel) {
        idle()
        scenario.onActivity {
            assertEquals(CrashPhase.CHECK_IN, model.crash.ui.value.phase)
            assertFalse("settings closed", model.showPreferences)
            assertFalse("gallery closed", model.showGallery)
            assertFalse("navigation details closed", model.navDetails.showing)
            // Asked to open during the incident: nothing opens.
            model.showPreferences = true
            model.showGallery = true
            model.navDetails.open()
            assertFalse(model.showPreferences); assertFalse(model.showGallery); assertFalse(model.navDetails.showing)
        }
        idle()
        val shown = shownDialogs()
        assertEquals("only the crash screen is up", 1, shown.size)
        assertTrue("and it is the newest window", ShadowDialog.getLatestDialog() === shown.single())

        scenario.onActivity { model.crash.controller.cancel(); model.crash.controller.sessionEnded() }
        idle()
        scenario.onActivity {
            assertFalse("nothing comes back after the incident", model.showPreferences || model.showGallery || model.navDetails.showing)
        }
        assertTrue(shownDialogs().isEmpty())
    }

    /** A call the rider asks for after a crash opens the dialer over the alarm: the screen does not refuse it. */
    @Test
    fun `during an incident the screen still opens the dialer a command asks for`() {
        ActivityScenario.launch(MainActivity::class.java).use { scenario ->
            scenario.onActivity { activity ->
                val model = ViewModelProvider(activity)[MainViewModel::class.java]
                model.crash.controller.arm(); model.crash.controller.simulate()
                assertTrue(model.crashCoversUi)
                val host: io.github.henrycooper86.max.actions.DeviceActivityHost = activity
                val dial = android.content.Intent(android.content.Intent.ACTION_DIAL, android.net.Uri.fromParts("tel", "120", null))
                assertTrue(host.launch(dial))
                assertEquals("tel:120", shadowOf(activity).nextStartedActivity.data.toString())
            }
        }
    }

    /** A command's permission prompt still open when the check-in starts is answered as refused, so the command ends. */
    @OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
    @Test
    fun `a permission prompt still open when the crash screen comes up is answered as refused`() {
        ActivityScenario.launch(MainActivity::class.java).use { scenario ->
            lateinit var answer: kotlinx.coroutines.Deferred<Boolean>
            lateinit var model: MainViewModel
            scenario.onActivity { activity ->
                model = ViewModelProvider(activity)[MainViewModel::class.java]
                val host: io.github.henrycooper86.max.actions.DeviceActivityHost = activity
                answer = kotlinx.coroutines.MainScope().async { host.requestPermission(android.Manifest.permission.CAMERA) }
            }
            idle()
            assertFalse("the prompt is up", answer.isCompleted)
            scenario.onActivity { model.crash.controller.arm(); model.crash.controller.simulate() }
            idle()
            assertTrue(answer.isCompleted)
            assertFalse("refused", answer.getCompleted())
            scenario.onActivity { model.crash.controller.cancel(); model.crash.controller.sessionEnded() }
        }
    }
}
