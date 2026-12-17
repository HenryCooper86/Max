package io.github.henrycooper86.max.updates

import org.json.JSONObject

/** What the relay's `/updates/android/manifest.json` says is the newest signed APK (schema 1). */
data class UpdateManifest(
    val versionName: String,
    val versionCode: Long,
    val commit: String,
    val file: String,
    /** Lowercase hex SHA-256 of the APK. */
    val sha256: String,
    val size: Long,
    /** Lowercase hex SHA-256 of the certificate the APK is signed with. */
    val signerSha256: String,
    val notesEn: String?,
    val notesZh: String?
) {
    /** The notes in the wanted language, falling back to the other one; null when there are none. */
    fun notes(zh: Boolean): String? = (if (zh) notesZh ?: notesEn else notesEn ?: notesZh)?.takeIf { it.isNotBlank() }

    companion object {
        const val SCHEMA = 1
        const val MAX_APK_BYTES = 1_000_000_000L
        private val HEX64 = Regex("^[0-9a-f]{64}$")
        private val FILE = Regex("^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")

        /** Parses a manifest; null when it is not JSON, is not schema 1 for android, or lacks or garbles a field. Unknown fields are ignored. */
        fun parse(body: String): UpdateManifest? {
            val root = runCatching { JSONObject(body) }.getOrNull() ?: return null
            if (root.opt("schema").asWholeNumber() != SCHEMA.toLong()) return null
            if (root.optString("platform") != "android") return null
            val versionCode = root.opt("versionCode").asWholeNumber() ?: return null
            val size = root.opt("size").asWholeNumber() ?: return null
            if (versionCode !in 1..2_100_000_000L || size !in 1..MAX_APK_BYTES) return null
            val versionName = root.optString("versionName").takeIf { it.isNotBlank() && it.length <= 64 } ?: return null
            val file = root.optString("file").takeIf { FILE.matches(it) && ".." !in it } ?: return null
            val sha256 = root.optString("sha256").takeIf { HEX64.matches(it) } ?: return null
            val signer = root.optString("signerSha256").takeIf { HEX64.matches(it) } ?: return null
            val notes = root.optJSONObject("notes")
            return UpdateManifest(
                versionName = versionName,
                versionCode = versionCode,
                commit = root.optString("commit"),
                file = file,
                sha256 = sha256,
                size = size,
                signerSha256 = signer,
                notesEn = notes?.optString("en")?.takeIf { it.isNotBlank() }?.take(MAX_NOTES),
                notesZh = notes?.optString("zh")?.takeIf { it.isNotBlank() }?.take(MAX_NOTES)
            )
        }

        private const val MAX_NOTES = 2000

        /** Only a JSON integer counts; a string, a fraction or a boolean is a malformed field. */
        private fun Any?.asWholeNumber(): Long? = when (this) {
            is Int -> toLong()
            is Long -> this
            else -> null
        }
    }
}
