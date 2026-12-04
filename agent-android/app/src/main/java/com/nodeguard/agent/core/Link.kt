package com.nodeguard.agent.core

import android.os.Handler
import android.util.Log
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONObject

/**
 * The single always-open connection to the server. The server pushes rules, content and commands
 * down this socket the moment they change; the board sends status, usage and results up.
 * Reconnects automatically with backoff. All callbacks are delivered on [handler]'s thread.
 */
class Link(private val handler: Handler, private val listener: Listener) {

    interface Listener {
        fun onConnected()
        fun onMessage(msg: JSONObject)
        fun onDisconnected()
        fun onUnauthorized()
    }

    @Volatile private var ws: WebSocket? = null
    @Volatile var connected = false
        private set
    private var attempt = 0
    private var stopped = true
    private val reconnect = Runnable { open() }

    fun start() {
        if (!stopped) return
        stopped = false
        open()
    }

    fun stop() {
        stopped = true
        handler.removeCallbacks(reconnect)
        ws?.close(1000, "stop")
        ws = null
        connected = false
    }

    /** Network came back: skip the backoff wait. */
    fun kick() {
        if (stopped || connected) return
        handler.removeCallbacks(reconnect)
        attempt = 0
        handler.postDelayed(reconnect, 1000)
    }

    fun send(msg: JSONObject): Boolean = connected && (ws?.send(msg.toString()) ?: false)

    private fun open() {
        if (stopped || !Prefs.enrolled) return
        ws?.cancel()
        val url = Prefs.serverUrl.replaceFirst(Regex("^http"), "ws") + "/ws/agent"
        val req = try {
            Request.Builder().url(url).header("Authorization", Prefs.authHeader).build()
        } catch (e: IllegalArgumentException) {
            Log.w(TAG, "bad server url $url"); return
        }
        val socket = Net.http.newWebSocket(req, object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                handler.post {
                    if (ws !== webSocket) return@post
                    connected = true
                    attempt = 0
                    listener.onConnected()
                }
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                val msg = try { JSONObject(text) } catch (_: Exception) { return }
                handler.post { if (ws === webSocket) listener.onMessage(msg) }
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                handler.post { dropped(webSocket, if (code == 4001) 401 else 0) }
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                Log.d(TAG, "ws failure: ${t.message} ${response?.code}")
                handler.post { dropped(webSocket, response?.code ?: 0) }
            }
        })
        ws = socket
    }

    private fun dropped(socket: WebSocket, httpCode: Int) {
        if (ws !== socket) return
        val was = connected
        connected = false
        ws = null
        if (was) listener.onDisconnected()
        if (stopped) return
        if (httpCode == 401) listener.onUnauthorized()
        // 2s, 5s, 10s, 30s, 60s, 2min, then every 5 min. Unauthorized boards retry slowly.
        val delays = longArrayOf(2, 5, 10, 30, 60, 120, 300)
        val delay = if (httpCode == 401) 1800L else delays[minOf(attempt, delays.size - 1)]
        attempt++
        handler.removeCallbacks(reconnect)
        handler.postDelayed(reconnect, delay * 1000)
    }

    companion object { private const val TAG = "NG.Link" }
}
