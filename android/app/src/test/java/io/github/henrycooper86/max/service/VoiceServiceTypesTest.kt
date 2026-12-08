package io.github.henrycooper86.max.service

import android.content.pm.ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION
import android.content.pm.ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
import org.junit.Assert.assertEquals
import org.junit.Test

class VoiceServiceTypesTest {
    private val both = FOREGROUND_SERVICE_TYPE_MICROPHONE or FOREGROUND_SERVICE_TYPE_LOCATION

    @Test fun `each type is claimed only with its permission`() {
        for (sdk in listOf(30, 33, 34, 36)) {
            assertEquals("sdk $sdk", both, voiceServiceTypes(sdk, microphoneGranted = true, locationGranted = true))
            assertEquals("sdk $sdk", FOREGROUND_SERVICE_TYPE_MICROPHONE, voiceServiceTypes(sdk, microphoneGranted = true, locationGranted = false))
            assertEquals("sdk $sdk", FOREGROUND_SERVICE_TYPE_LOCATION, voiceServiceTypes(sdk, microphoneGranted = false, locationGranted = true))
            assertEquals("sdk $sdk", 0, voiceServiceTypes(sdk, microphoneGranted = false, locationGranted = false))
        }
    }

    @Test fun `older releases get only the types they know`() {
        // Android 10 has the location type but not the microphone one; Android 8 and 9 have none.
        assertEquals(FOREGROUND_SERVICE_TYPE_LOCATION, voiceServiceTypes(29, microphoneGranted = true, locationGranted = true))
        assertEquals(0, voiceServiceTypes(29, microphoneGranted = true, locationGranted = false))
        for (sdk in listOf(26, 28)) assertEquals(0, voiceServiceTypes(sdk, microphoneGranted = true, locationGranted = true))
    }
}
