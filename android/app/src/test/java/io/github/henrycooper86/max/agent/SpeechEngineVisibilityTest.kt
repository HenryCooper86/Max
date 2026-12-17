package io.github.henrycooper86.max.agent

import java.io.File
import javax.xml.parsers.DocumentBuilderFactory
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Since Android 11 an app sees only the services it declares. Without the TTS_SERVICE query the phone's speech engine
 * is hidden from the app, TextToSpeech never starts, and navigation prompts, hazard warnings and crash lines are not
 * said: on a OnePlus they were silent.
 */
class SpeechEngineVisibilityTest {
    @Test
    fun theManifestDeclaresThePhonesSpeechEngine() {
        val manifest = listOf("src/main/AndroidManifest.xml", "app/src/main/AndroidManifest.xml").map(::File).first { it.exists() }
        val document = DocumentBuilderFactory.newInstance().newDocumentBuilder().parse(manifest)
        val queried = document.getElementsByTagName("queries").let { queries ->
            (0 until queries.length).flatMap { index ->
                val actions = (queries.item(index) as org.w3c.dom.Element).getElementsByTagName("action")
                (0 until actions.length).map { (actions.item(it) as org.w3c.dom.Element).getAttribute("android:name") }
            }
        }
        assertTrue("queries: $queried", "android.intent.action.TTS_SERVICE" in queried)
    }
}
