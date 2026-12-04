package dev.wristagent.auto

import android.content.Context
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL

/** Minimal client for the Wrist Agent bridge HTTP API. Blocking: call it off the main thread. */
object Bridge {
    class AuthException : Exception("unauthorized")

    fun get(ctx: Context, path: String, timeoutMs: Int = 15000) = call(ctx, "GET", path, null, timeoutMs)

    fun post(ctx: Context, path: String, body: JSONObject, timeoutMs: Int = 20000) = call(ctx, "POST", path, body, timeoutMs)

    private fun call(ctx: Context, method: String, path: String, body: JSONObject?, timeoutMs: Int): JSONObject {
        val prefs = Prefs(ctx)
        val conn = URL(prefs.url + path).openConnection() as HttpURLConnection
        try {
            conn.requestMethod = method
            conn.connectTimeout = 15000
            conn.readTimeout = timeoutMs
            conn.setRequestProperty("X-Token", prefs.token)
            conn.setRequestProperty("Accept", "application/json")
            if (body != null) {
                conn.doOutput = true
                conn.setRequestProperty("Content-Type", "application/json; charset=utf-8")
                conn.outputStream.use { it.write(body.toString().toByteArray(Charsets.UTF_8)) }
            }
            val code = conn.responseCode
            if (code == 401) throw AuthException()
            val stream = if (code in 200..299) conn.inputStream else conn.errorStream
            val text = stream?.bufferedReader(Charsets.UTF_8)?.use { it.readText() } ?: ""
            if (code !in 200..299 && text.isEmpty()) throw java.io.IOException("HTTP $code")
            return JSONObject(text.ifEmpty { "{}" })
        } finally {
            conn.disconnect()
        }
    }
}
