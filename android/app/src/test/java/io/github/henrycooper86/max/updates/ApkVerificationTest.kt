package io.github.henrycooper86.max.updates

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import java.io.ByteArrayInputStream

private const val OWN = "io.github.henrycooper86.max"
private val SIGNER = "a2ff2f7723d79d54ad7566f65cc6f9026201f49427d42e4f1e8d78d7e6114508"

class ApkVerificationTest {
    private val bytes = "hello apk".toByteArray()
    private val digest = digestOf(ByteArrayInputStream(bytes))
    private val manifest = testManifest(size = bytes.size.toLong(), sha = digest.sha256)
    private val good = ApkFacts(OWN, 1507, setOf(SIGNER))

    @Test fun `hashing reports the SHA-256 and the byte count`() {
        assertEquals(bytes.size.toLong(), digest.bytes)
        // Known vector: SHA-256("abc").
        assertEquals(
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
            digestOf(ByteArrayInputStream("abc".toByteArray())).sha256
        )
    }

    @Test fun `a matching file passes`() {
        assertNull(verifyApk(manifest, digest, good, OWN, setOf(SIGNER)))
    }

    @Test fun `a wrong size or hash is refused`() {
        assertEquals(ApkProblem.SIZE, verifyApk(manifest.copy(size = 5), digest, good, OWN, setOf(SIGNER)))
        assertEquals(ApkProblem.HASH, verifyApk(manifest.copy(sha256 = "0".repeat(64)), digest, good, OWN, setOf(SIGNER)))
    }

    @Test fun `an archive the platform cannot read is refused`() {
        assertEquals(ApkProblem.UNREADABLE, verifyApk(manifest, digest, null, OWN, setOf(SIGNER)))
    }

    @Test fun `another package or build number is refused`() {
        assertEquals(ApkProblem.PACKAGE, verifyApk(manifest, digest, good.copy(packageName = "evil.app"), OWN, setOf(SIGNER)))
        assertEquals(ApkProblem.VERSION, verifyApk(manifest, digest, good.copy(versionCode = 1506), OWN, setOf(SIGNER)))
    }

    @Test fun `the signer set must equal the installed app's`() {
        val other = "ee".repeat(32)
        assertEquals(ApkProblem.SIGNER, verifyApk(manifest, digest, good.copy(signers = setOf(other)), OWN, setOf(SIGNER)))
        assertEquals(ApkProblem.SIGNER, verifyApk(manifest, digest, good.copy(signers = setOf(SIGNER, other)), OWN, setOf(SIGNER)))
        assertEquals(ApkProblem.SIGNER, verifyApk(manifest, digest, good.copy(signers = emptySet()), OWN, emptySet()))
    }

    @Test fun `hex is lowercase and zero padded`() {
        assertEquals("000fff", hex(byteArrayOf(0, 15, -1)))
    }
}
