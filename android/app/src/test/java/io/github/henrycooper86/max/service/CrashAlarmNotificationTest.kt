package io.github.henrycooper86.max.service

import android.app.Notification
import androidx.core.app.NotificationCompat
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import io.github.henrycooper86.max.crash.CrashPhase
import io.github.henrycooper86.max.crash.CrashUi
import io.github.henrycooper86.max.ui.Str
import io.github.henrycooper86.max.ui.tr
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.annotation.Config

/** What shows the crash alarm with the app in the background or the phone locked. */
@RunWith(AndroidJUnit4::class)
@Config(sdk = [35])
class CrashAlarmNotificationTest {
    @Test
    fun `the alarm and its cancel show on the lock screen`() {
        val notification = crashAlarmNotification(ApplicationProvider.getApplicationContext(), CrashUi(CrashPhase.ALARM, remaining = 20))
        assertEquals(Notification.VISIBILITY_PUBLIC, notification.visibility)
        assertEquals(NotificationCompat.CATEGORY_ALARM, notification.category)
        assertEquals(tr(Str.NOTIF_CRASH_CANCEL), notification.actions.single().title.toString())
    }
}
