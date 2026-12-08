package io.github.henrycooper86.max.agent

import io.github.henrycooper86.max.BuildConfig
import io.github.henrycooper86.max.crash.CrashPost
import io.github.henrycooper86.max.crash.CrashPostResult
import okhttp3.Call
import okhttp3.Callback
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import java.io.IOException

/**
 * POSTs a crash event to the relay's /crash/alert or /crash/cancel (docs/protocol.md) when no voice
 * session is started to carry it. The address comes from the relay URL as for /health and /auth, the
 * credential is the one the voice socket presents, and the device-installed CA toggle applies as it
 * does there. Every outcome, a refused or failed request included, reaches [CrashPostResult.of] and is
 * delivered through [deliver] (the main thread in the app).
 */
class CrashRelayClient(
    private val debugBuild: Boolean = BuildConfig.DEBUG,
    private val deliver: (() -> Unit) -> Unit = MainThread::post
) {
    private var allowSelfSigned = false
    private var httpClient = relayHttpClient(allowSelfSigned = false, debugBuild = debugBuild)

    fun post(relay: RelayEndpoint, allowSelfSignedTls: Boolean, kind: CrashPost, json: String, done: (CrashPostResult) -> Unit) {
        val base = AuthClient.authBaseUrl(relay.url)
        val request = base?.let {
            runCatching {
                Request.Builder().url(it + kind.path)
                    .apply { relay.authorization?.let { value -> header("Authorization", value) } }
                    .post(json.toRequestBody(JSON))
                    .build()
            }.getOrNull()
        }
        if (request == null) { deliver { done(CrashPostResult.Retry) }; return }
        clientFor(allowSelfSignedTls).newCall(request).enqueue(object : Callback {
            override fun onFailure(call: Call, e: IOException) = deliver { done(CrashPostResult.Retry) }
            override fun onResponse(call: Call, response: Response) {
                val result = runCatching {
                    response.use { CrashPostResult.of(it.code, if (it.code == 200) it.body.string() else null) }
                }.getOrDefault(CrashPostResult.Retry)
                deliver { done(result) }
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

    private companion object {
        val JSON = "application/json; charset=utf-8".toMediaType()
    }
}
