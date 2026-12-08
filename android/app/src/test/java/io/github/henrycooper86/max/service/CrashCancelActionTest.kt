package io.github.henrycooper86.max.service

import android.content.Context
import android.content.Intent
import android.os.Looper
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import io.github.henrycooper86.max.agent.AgentSessionHolder
import io.github.henrycooper86.max.agent.FreshAgentSession
import io.github.henrycooper86.max.crash.OwedCancel
import io.github.henrycooper86.max.crash.writeOwedCancels
import io.github.henrycooper86.max.installAndroidKeyStoreStandIn
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

/** The crash notification's cancel never stops the voice service while a cancel on its way still needs it. */
@RunWith(AndroidJUnit4::class)
@Config(sdk = [35])
class CrashCancelActionTest {
    @get:Rule val freshSession = FreshAgentSession()
    private val context = ApplicationProvider.getApplicationContext<Context>()

    @Before fun prepare() {
        installAndroidKeyStoreStandIn()
        context.getSharedPreferences("max_crash", Context.MODE_PRIVATE).edit().clear().commit()
    }

    private fun tapCancel(): Boolean {
        val service = Robolectric.buildService(VoiceAgentService::class.java).create().get()
        service.onStartCommand(Intent(context, VoiceAgentService::class.java).setAction("crash.cancel"), 0, 1)
        shadowOf(Looper.getMainLooper()).idle()
        return shadowOf(service).isStoppedBySelf
    }

    @Test
    fun `the notification's cancel keeps the service while a cancel is still on its way`() {
        // A cancel owed when the app last went away, still within its 10 minutes: the next launch keeps sending it.
        val now = System.currentTimeMillis()
        context.getSharedPreferences("max_crash", Context.MODE_PRIVATE).edit()
            .putString("owedCancels", writeOwedCancels(listOf(OwedCancel("i1", "wss://a.example/agent", now - 60_000, now - 20_000)))).commit()
        assertTrue(AgentSessionHolder.get(context).crash.keepsAlive)
        assertFalse("stopped with a cancel on its way", tapCancel())
    }

    @Test
    fun `the notification's cancel lets the service go when nothing needs it`() {
        assertFalse(AgentSessionHolder.get(context).crash.keepsAlive)
        assertTrue(tapCancel())
    }
}
