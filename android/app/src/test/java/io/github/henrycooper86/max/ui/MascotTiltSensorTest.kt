package io.github.henrycooper86.max.ui

import android.hardware.Sensor
import android.hardware.SensorManager
import android.os.Looper
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.test.ext.junit.runners.AndroidJUnit4
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowSensor

/** The bird's tilt sensor follows the screen's lifecycle: a stopped app (screen off, another app in front) holds none. */
@RunWith(AndroidJUnit4::class)
@Config(sdk = [35])
class MascotTiltSensorTest {
    @Test
    fun `the tilt sensor is read only while the app is started`() {
        val controller = Robolectric.buildActivity(ComponentActivity::class.java).create()
        val activity = controller.get()
        // Each context has its own sensor manager: the screen's is the activity's.
        val sensors = shadowOf(activity.getSystemService(SensorManager::class.java))
        sensors.addSensor(ShadowSensor.newInstance(Sensor.TYPE_GRAVITY))
        activity.setContent { MascotTiltSensor(enabled = true) }

        controller.start().resume().visible()
        shadowOf(Looper.getMainLooper()).idle()
        assertTrue("no tilt listener while on screen", sensors.listeners.isNotEmpty())

        controller.pause().stop()
        shadowOf(Looper.getMainLooper()).idle()
        assertEquals("a stopped app still holds the sensor", emptyList<Any>(), sensors.listeners)

        controller.start().resume()
        shadowOf(Looper.getMainLooper()).idle()
        assertTrue("the tilt listener did not come back", sensors.listeners.isNotEmpty())

        controller.pause().stop().destroy()
        shadowOf(Looper.getMainLooper()).idle()
        assertEquals(emptyList<Any>(), sensors.listeners)
    }
}
