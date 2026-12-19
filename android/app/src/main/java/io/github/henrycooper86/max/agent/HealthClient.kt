package io.github.henrycooper86.max.agent

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import io.github.henrycooper86.max.BuildConfig
import io.github.henrycooper86.max.ui.HealthInfo
import io.github.henrycooper86.max.ui.parseHealth
import okhttp3.Call
import okhttp3.Callback
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import java.io.IOException
import java.security.MessageDigest

/**
 * Best-effort GET /health against the relay (same base-URL derivation and
 * debug-only trust for device-installed CAs as [AuthClient]). A failure never reaches `onResult`, so branding
 * and voice defaults stay in place; the optional `onFailure` tells the caller that it can ask again.
 *
 * /health and the logo are public on the relay, so neither carries a credential: a typed
 * address may be anyone's server, and it learns no token from being asked for its branding.
 */
class HealthClient(
    private val debugBuild: Boolean = BuildConfig.DEBUG,
    private val deliver: (() -> Unit) -> Unit = MainThread::post
) {
    private var allowSelfSigned = false
    private var httpClient = relayHttpClient(allowSelfSigned = false, debugBuild = debugBuild)

    /**
     * Asks /health once. [onResult] runs on the main thread with the answer; [onFailure] runs there when no usable
     * answer came (no connection, a timeout, a non-2xx status, an unreadable body, an address that is no URL).
     */
    fun fetch(relayUrl: String, allowSelfSignedTls: Boolean, onFailure: () -> Unit = {}, onResult: (HealthInfo) -> Unit) {
        val base = AuthClient.authBaseUrl(relayUrl) ?: return deliver(onFailure)
        val client = clientFor(allowSelfSignedTls)
        val request = runCatching { Request.Builder().url("$base/health").build() }.getOrNull() ?: return deliver(onFailure)
        client.newCall(request).enqueue(object : Callback {
            override fun onFailure(call: Call, e: IOException) = deliver(onFailure)
            override fun onResponse(call: Call, response: Response) {
                val body = runCatching { response.use { if (it.isSuccessful) it.body.string() else null } }.getOrNull()
                val info = body?.let(::parseHealth) ?: return deliver(onFailure)
                deliver { onResult(info) }
            }
        })
    }

    /**
     * Downloads the owner's logo (a path on the relay, never another host) and decodes it when
     * the relay serves it as image/png. An SVG cannot be drawn, but Max's own is recognised
     * ([LogoAnswer.Hummingbird]) and the bundled copy drawn. [LogoAnswer.None] means there is
     * nothing to show (another SVG or format, missing, too large): the bundled device mark is shown and the address
     * is not asked again. A failed request is [LogoAnswer.Retry], asked again on the next health
     * refresh. [onResult] runs on the main thread.
     */
    fun fetchLogo(relayUrl: String, allowSelfSignedTls: Boolean, path: String, onResult: (LogoAnswer) -> Unit) {
        val base = AuthClient.authBaseUrl(relayUrl) ?: return
        val client = clientFor(allowSelfSignedTls)
        val request = runCatching { Request.Builder().url(base + path).build() }.getOrNull() ?: return
        client.newCall(request).enqueue(object : Callback {
            override fun onFailure(call: Call, e: IOException) = deliver { onResult(LogoAnswer.Retry) }
            override fun onResponse(call: Call, response: Response) {
                val answer = runCatching {
                    response.use { r ->
                        logoAnswerFor(r.code, r.header("Content-Type"))?.let { return@use it }
                        val body = r.body
                        if (body.contentLength() > MAX_LOGO_BYTES) return@use LogoAnswer.None
                        val bytes = body.source().let { src -> src.request(MAX_LOGO_BYTES + 1); src.buffer.readByteArray() }
                        if (bytes.size > MAX_LOGO_BYTES) LogoAnswer.None
                        else if (logoFormat(r.header("Content-Type")) == LogoFormat.SVG) {
                            if (isHummingbird(bytes)) LogoAnswer.Hummingbird else LogoAnswer.None
                        } else decodeLogo(bytes)?.let(LogoAnswer::Image) ?: LogoAnswer.None
                    }
                }.getOrElse { LogoAnswer.Retry }
                deliver { onResult(answer) }
            }
        })
    }

    @Synchronized
    internal fun clientFor(allowSelfSignedTls: Boolean): OkHttpClient {
        val trust = selfSignedTrustAllowed(debugBuild, allowSelfSignedTls)
        if (trust != allowSelfSigned) {
            allowSelfSigned = trust
            httpClient = relayHttpClient(trust, debugBuild)
        }
        return httpClient
    }
}

enum class LogoFormat { PNG, SVG, OTHER }

/** What a logo request came to. */
sealed interface LogoAnswer {
    data class Image(val bitmap: Bitmap) : LogoAnswer
    /** Max's own mark, which the app carries as a vector. */
    data object Hummingbird : LogoAnswer
    /** The relay has no logo this app can show at this address; it is not asked again. */
    data object None : LogoAnswer
    /** The request failed on the way (no connection, a server error); asked again later. */
    data object Retry : LogoAnswer
}

/**
 * The answer a logo response's status and type settle without its body, or null for a PNG to
 * decode or an SVG to recognise. Only a 404 (what the relay sends when it has no logo) or a served image this app
 * cannot draw mean "no logo"; any other failure may pass, so it is tried again.
 */
internal fun logoAnswerFor(status: Int, contentType: String?): LogoAnswer? = when {
    status == 404 -> LogoAnswer.None
    status !in 200..299 -> LogoAnswer.Retry
    logoFormat(contentType) == LogoFormat.OTHER -> LogoAnswer.None
    else -> null
}

internal const val MAX_LOGO_BYTES = 2L * 1024 * 1024

/** SHA-256 of brand/hummingbird.svg, drawn here as ic_hummingbird. tests/brand-logo.test.ts keeps them in step. */
private const val HUMMINGBIRD_SHA256 = "cfa1c5aa132df53c4d2c9a3f673866e45e19b81eb7da96e5c511874888a075f9"

internal fun isHummingbird(svg: ByteArray): Boolean =
    MessageDigest.getInstance("SHA-256").digest(svg).joinToString("") { "%02x".format(it) } == HUMMINGBIRD_SHA256

/** Classifies a Content-Type header: only PNG can be decoded without an extra dependency. */
fun logoFormat(contentType: String?): LogoFormat = when (contentType?.substringBefore(';')?.trim()?.lowercase()) {
    "image/png" -> LogoFormat.PNG
    "image/svg+xml" -> LogoFormat.SVG
    else -> LogoFormat.OTHER
}

/** Decodes at no more than ~256px a side so a large upload cannot hold much memory. */
private fun decodeLogo(bytes: ByteArray): Bitmap? {
    val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
    if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null
    var sample = 1
    while (bounds.outWidth / (sample * 2) >= 256 && bounds.outHeight / (sample * 2) >= 256) sample *= 2
    return BitmapFactory.decodeByteArray(bytes, 0, bytes.size, BitmapFactory.Options().apply { inSampleSize = sample })
}

/** Process-wide in-memory logo cache keyed by relay base + logo path; remembers addresses with no
 *  image to show ([LogoAnswer.None], [LogoAnswer.Hummingbird]) so they are not refetched. A failed request is not remembered. */
object LogoCache {
    private val bitmaps = LinkedHashMap<String, Bitmap>()
    private val imageless = HashMap<String, LogoAnswer>()

    @Synchronized fun get(key: String): Bitmap? = bitmaps[key]
    /** The answer remembered for an address that has no image to show. */
    @Synchronized fun imageless(key: String): LogoAnswer? = imageless[key]
    @Synchronized fun put(key: String, bitmap: Bitmap) {
        bitmaps[key] = bitmap
        while (bitmaps.size > 4) bitmaps.remove(bitmaps.keys.first())
    }
    @Synchronized fun putImageless(key: String, answer: LogoAnswer) { imageless[key] = answer }
}
