package io.github.henrycooper86.max.updates

import io.github.henrycooper86.max.BuildConfig
import io.github.henrycooper86.max.agent.AuthClient
import io.github.henrycooper86.max.agent.relayHttpClient
import okhttp3.OkHttpClient
import okhttp3.Request
import java.io.File
import java.io.IOException
import java.util.concurrent.TimeUnit

/** Talks to the relay's public `/updates/android/` files. Blocking: call it off the main thread. */
internal class UpdateDownloader(
    private val client: OkHttpClient = relayHttpClient(allowSelfSigned = false, debugBuild = BuildConfig.DEBUG) {
        followRedirects(false)
        followSslRedirects(false)
        connectTimeout(15, TimeUnit.SECONDS)
        readTimeout(30, TimeUnit.SECONDS)
    }
) {
    /** The relay's update directory for this app, or null when the relay address is not one. */
    fun base(relayUrl: String): String? = AuthClient.authBaseUrl(relayUrl)?.let { "$it/updates/android" }

    /** The current manifest: null when the relay has none (404) or it is malformed. Throws [IOException] when the relay cannot be reached. */
    fun fetchManifest(relayUrl: String): UpdateManifest? {
        val url = base(relayUrl)?.let { "$it/manifest.json" } ?: throw IOException("no relay address")
        val request = Request.Builder().url(url).header("Cache-Control", "no-cache").build()
        client.newCall(request).execute().use { response ->
            if (response.code == 404) return null
            if (!response.isSuccessful) throw IOException("HTTP ${response.code}")
            val source = response.body.source()
            source.request(MAX_MANIFEST_BYTES + 1)
            if (source.buffer.size > MAX_MANIFEST_BYTES) return null
            return UpdateManifest.parse(source.buffer.readUtf8())
        }
    }

    /**
     * Downloads the APK the manifest names into [dir] (emptied first), never reading more than the manifest's size.
     * Returns the finished file; [onProgress] gets the bytes so far. Throws [IOException] on any failure.
     */
    fun download(relayUrl: String, manifest: UpdateManifest, dir: File, onProgress: (Long) -> Unit): File {
        val url = base(relayUrl)?.let { "$it/${manifest.file}" } ?: throw IOException("no relay address")
        clearDirectory(dir)
        val part = File(dir, "${manifest.file}.part")
        val target = File(dir, manifest.file)
        try {
            client.newCall(Request.Builder().url(url).build()).execute().use { response ->
                if (!response.isSuccessful) throw IOException("HTTP ${response.code}")
                val declared = response.body.contentLength()
                if (declared > manifest.size) throw IOException("larger than the manifest says")
                var total = 0L
                response.body.byteStream().use { input ->
                    part.outputStream().use { out ->
                        val buffer = ByteArray(64 * 1024)
                        while (true) {
                            val n = input.read(buffer)
                            if (n < 0) break
                            total += n
                            if (total > manifest.size) throw IOException("larger than the manifest says")
                            out.write(buffer, 0, n)
                            onProgress(total)
                        }
                    }
                }
            }
            if (!part.renameTo(target)) throw IOException("cannot move the download into place")
            return target
        } catch (e: Throwable) {
            part.delete()
            target.delete()
            throw e
        }
    }

    companion object {
        const val MAX_MANIFEST_BYTES = 64L * 1024

        /** Deletes everything in [dir] (creating it when missing). */
        fun clearDirectory(dir: File) {
            dir.mkdirs()
            dir.listFiles()?.forEach { it.deleteRecursively() }
        }
    }
}
