package com.nodeguard.agent.core

import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.util.concurrent.TimeUnit

class ApiException(val code: Int, message: String) : Exception(message)

object Net {
    /** One shared client: one connection pool + one thread pool for the whole agent. */
    val http: OkHttpClient by lazy {
        OkHttpClient.Builder()
            .connectTimeout(15, TimeUnit.SECONDS)
            .readTimeout(60, TimeUnit.SECONDS)
            .writeTimeout(60, TimeUnit.SECONDS)
            .pingInterval(150, TimeUnit.SECONDS) // keeps NAT mappings alive and detects dead links
            .retryOnConnectionFailure(true)
            .build()
    }

    private val JSON = "application/json; charset=utf-8".toMediaType()

    /** Blocking POST of JSON (call from a background thread). */
    fun post(server: String, path: String, body: JSONObject): JSONObject {
        val req = Request.Builder().url(server.trimEnd('/') + path).post(body.toString().toRequestBody(JSON)).build()
        http.newCall(req).execute().use { res ->
            val text = res.body?.string().orEmpty()
            val json = try { JSONObject(text) } catch (_: Exception) { JSONObject() }
            if (!res.isSuccessful) throw ApiException(res.code, json.optString("error", "Server error ${res.code}"))
            return json
        }
    }

    /** Authenticated call to this board's own API (Authorization: Board uid:key). Blocking. */
    fun agent(method: String, path: String, body: JSONObject? = null): String {
        val b = Request.Builder().url(Prefs.serverUrl.trimEnd('/') + path).header("Authorization", Prefs.authHeader)
        if (method == "POST") b.post((body ?: JSONObject()).toString().toRequestBody(JSON)) else b.get()
        http.newCall(b.build()).execute().use { res ->
            val text = res.body?.string().orEmpty()
            if (!res.isSuccessful) {
                val msg = try { JSONObject(text).optString("error") } catch (_: Exception) { "" }
                throw ApiException(res.code, msg.ifEmpty { "Server error ${res.code}" })
            }
            return text
        }
    }

    fun get(url: String): Int {
        http.newCall(Request.Builder().url(url).build()).execute().use { return it.code }
    }
}
