package io.github.henrycooper86.max.companion

import android.Manifest
import android.app.Application
import android.content.Intent
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

@RunWith(AndroidJUnit4::class)
@Config(sdk = [35])
class HelmetRideServiceTest {
    @Test
    fun `a service started for a ride that is not on still enters the foreground before it stops`() {
        // The system kills an app whose startForegroundService() call is not followed by startForeground().
        val controller = Robolectric.buildService(HelmetRideService::class.java)
        val service = controller.create().get()
        service.onStartCommand(Intent(service, HelmetRideService::class.java), 0, 1)
        assertNotNull(shadowOf(service).lastForegroundNotification)
    }

    @Test
    fun `a start that arrives after the ride ended reports nothing, permission or not`() {
        val app = ApplicationProvider.getApplicationContext<Application>()
        for (granted in listOf(true, false)) {
            if (granted) shadowOf(app).grantPermissions(Manifest.permission.ACCESS_FINE_LOCATION)
            else shadowOf(app).denyPermissions(Manifest.permission.ACCESS_FINE_LOCATION)
            val client = CompanionHolder.get(app).apply { disconnect() }
            val service = Robolectric.buildService(HelmetRideService::class.java).create().get()
            service.onStartCommand(Intent(service, HelmetRideService::class.java), 0, 1)
            // The rider is not riding, so the missing precise location is no error of theirs.
            assertEquals("granted=$granted", CompanionState(), client.state.value)
            assertTrue("granted=$granted", shadowOf(service).isStoppedBySelf)
        }
    }
}
