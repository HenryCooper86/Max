package io.github.henrycooper86.max.updates

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Test

private const val SHA = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
private const val SIGNER = "a2ff2f7723d79d54ad7566f65cc6f9026201f49427d42e4f1e8d78d7e6114508"

internal fun manifestJson(
    schema: String = "1", platform: String = "android", versionCode: String = "1507", size: String = "1000",
    sha: String = SHA, file: String = "max-android-1507.apk", extra: String = ""
) = """{"schema":$schema,"platform":"$platform","versionName":"0.2.1","versionCode":$versionCode,"commit":"a56a12a5dee6",
"file":"$file","sha256":"$sha","size":$size,"signerSha256":"$SIGNER","publishedAt":"2026-12-17T03:00:00Z",
"notes":{"en":"Faster maps","zh":"地图更快"}$extra}"""

internal fun testManifest(versionCode: Long = 1507, size: Long = 1000, sha: String = SHA, signer: String = SIGNER) =
    UpdateManifest("0.2.1", versionCode, "a56a12a5dee6", "max-android-1507.apk", sha, size, signer, "Faster maps", "地图更快")

class UpdateManifestTest {
    @Test fun `a well-formed manifest parses`() {
        val m = UpdateManifest.parse(manifestJson())!!
        assertEquals(1507L, m.versionCode)
        assertEquals("0.2.1", m.versionName)
        assertEquals(1000L, m.size)
        assertEquals(SIGNER, m.signerSha256)
        assertEquals("Faster maps", m.notes(zh = false))
        assertEquals("地图更快", m.notes(zh = true))
    }

    @Test fun `unknown fields are ignored`() {
        assertNotNull(UpdateManifest.parse(manifestJson(extra = ""","future":{"a":1},"channel":"beta"""")))
    }

    @Test fun `notes fall back to the other language and may be absent`() {
        val m = testManifest().copy(notesZh = null)
        assertEquals("Faster maps", m.notes(zh = true))
        assertNull(m.copy(notesEn = null).notes(zh = true))
    }

    @Test fun `another schema or platform is ignored`() {
        assertNull(UpdateManifest.parse(manifestJson(schema = "2")))
        assertNull(UpdateManifest.parse(manifestJson(schema = "\"1\"")))
        assertNull(UpdateManifest.parse(manifestJson(platform = "ios")))
    }

    @Test fun `malformed manifests are rejected`() {
        assertNull(UpdateManifest.parse("not json"))
        assertNull(UpdateManifest.parse("{}"))
        assertNull(UpdateManifest.parse(manifestJson(versionCode = "\"1507\"")))
        assertNull(UpdateManifest.parse(manifestJson(versionCode = "15.5")))
        assertNull(UpdateManifest.parse(manifestJson(versionCode = "0")))
        assertNull(UpdateManifest.parse(manifestJson(size = "0")))
        assertNull(UpdateManifest.parse(manifestJson(size = "99999999999")))
        assertNull(UpdateManifest.parse(manifestJson(sha = SHA.uppercase())))
        assertNull(UpdateManifest.parse(manifestJson(sha = "abc")))
        assertNull(UpdateManifest.parse(manifestJson(file = "../evil.apk")))
        assertNull(UpdateManifest.parse(manifestJson(file = "a/b.apk")))
    }
}
