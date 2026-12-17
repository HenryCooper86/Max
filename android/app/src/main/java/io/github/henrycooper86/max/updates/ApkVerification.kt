package io.github.henrycooper86.max.updates

import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.os.Build
import java.io.File
import java.io.InputStream
import java.security.MessageDigest

/** Lowercase hex of [bytes]. */
internal fun hex(bytes: ByteArray): String = bytes.joinToString("") { "%02x".format(it) }

internal fun sha256Hex(bytes: ByteArray): String = hex(MessageDigest.getInstance("SHA-256").digest(bytes))

/** SHA-256 and byte count of a stream, read to its end. */
internal data class StreamDigest(val sha256: String, val bytes: Long)

internal fun digestOf(input: InputStream): StreamDigest {
    val md = MessageDigest.getInstance("SHA-256")
    val buffer = ByteArray(64 * 1024)
    var total = 0L
    while (true) {
        val n = input.read(buffer)
        if (n < 0) break
        md.update(buffer, 0, n)
        total += n
    }
    return StreamDigest(hex(md.digest()), total)
}

/** What a downloaded APK declares about itself, as the platform parsed it. */
data class ApkFacts(val packageName: String?, val versionCode: Long, val signers: Set<String>)

enum class ApkProblem { SIZE, HASH, UNREADABLE, PACKAGE, VERSION, SIGNER }

/**
 * Compares a downloaded file with the manifest and with this install. Null means it may be installed.
 * [facts] is null when the platform could not parse the archive.
 */
internal fun verifyApk(
    manifest: UpdateManifest,
    digest: StreamDigest,
    facts: ApkFacts?,
    ownPackage: String,
    installedSigners: Set<String>
): ApkProblem? = when {
    digest.bytes != manifest.size -> ApkProblem.SIZE
    !digest.sha256.equals(manifest.sha256, ignoreCase = true) -> ApkProblem.HASH
    facts == null -> ApkProblem.UNREADABLE
    facts.packageName != ownPackage -> ApkProblem.PACKAGE
    facts.versionCode != manifest.versionCode -> ApkProblem.VERSION
    facts.signers.isEmpty() || facts.signers != installedSigners -> ApkProblem.SIGNER
    else -> null
}

/** The SHA-256 of each certificate that signs the package's current contents. */
@Suppress("DEPRECATION")
internal fun signerSet(info: PackageInfo?): Set<String> {
    if (info == null) return emptySet()
    val signatures = if (Build.VERSION.SDK_INT >= 28) {
        info.signingInfo?.apkContentsSigners ?: return emptySet()
    } else info.signatures
    return signatures?.mapTo(HashSet()) { sha256Hex(it.toByteArray()) } ?: emptySet()
}

@Suppress("DEPRECATION")
private val signerFlags: Int
    get() = if (Build.VERSION.SDK_INT >= 28) PackageManager.GET_SIGNING_CERTIFICATES else PackageManager.GET_SIGNATURES

/** The signing certificates of the app that is running. */
internal fun installedSigners(pm: PackageManager, packageName: String): Set<String> =
    runCatching { signerSet(pm.getPackageInfo(packageName, signerFlags)) }.getOrDefault(emptySet())

/** What a downloaded archive declares, or null when the platform cannot read it. */
internal fun apkFacts(pm: PackageManager, file: File): ApkFacts? {
    val info = runCatching { pm.getPackageArchiveInfo(file.path, signerFlags) }.getOrNull() ?: return null
    val code = if (Build.VERSION.SDK_INT >= 28) info.longVersionCode else @Suppress("DEPRECATION") info.versionCode.toLong()
    return ApkFacts(info.packageName, code, signerSet(info))
}

/** The package that installed this app: null for adb, a file manager or a browser that reports none. */
internal fun installerOf(pm: PackageManager, packageName: String): String? = runCatching {
    if (Build.VERSION.SDK_INT >= 30) pm.getInstallSourceInfo(packageName).installingPackageName
    else @Suppress("DEPRECATION") pm.getInstallerPackageName(packageName)
}.getOrNull()
