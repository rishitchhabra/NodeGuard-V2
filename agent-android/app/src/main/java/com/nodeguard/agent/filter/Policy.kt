package com.nodeguard.agent.filter

import android.content.Context
import com.nodeguard.agent.core.Prefs
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.net.Inet4Address
import java.net.InetAddress

/**
 * The board's current website rules (pushed by the server, saved to disk so they survive reboots and
 * keep working offline). Matching walks from the full host name up to its parent domains;
 * the most specific match wins, so an exception for docs.example.com beats a block of example.com.
 */
object Policy {
    @Volatile var version: String = ""
        private set
    @Volatile private var block: Set<String> = emptySet()
    @Volatile private var allow: Set<String> = emptySet()
    @Volatile private var silent: Set<String> = emptySet()
    @Volatile var bypassIps: List<String> = emptyList()
        private set
    @Volatile var strictIp: Boolean = false
        private set
    /** IPv4 addresses of blocked domains (only used in strict mode). */
    @Volatile var strictIps: List<String> = emptyList()

    val loaded: Boolean get() = version.isNotEmpty()

    private fun file(ctx: Context) = File(ctx.filesDir, "policy.json")

    fun load(ctx: Context) {
        try {
            val f = file(ctx)
            if (f.exists()) parse(JSONObject(f.readText()))
        } catch (_: Exception) {}
    }

    /** @return true when routes changed and the filter must be re-established. */
    fun apply(ctx: Context, msg: JSONObject): Boolean {
        val oldRoutes = routeKey()
        parse(msg)
        file(ctx).writeText(msg.toString())
        msg.optJSONObject("board")?.let {
            Prefs.boardId = it.optString("boardId", Prefs.boardId)
            Prefs.className = it.optString("className", "")
            Prefs.location = it.optString("location", "")
        }
        msg.optString("pinHash").takeIf { it.isNotEmpty() }?.let { Prefs.pinHash = it }
        Prefs.uploadIntervalSec = msg.optInt("uploadIntervalSec", Prefs.uploadIntervalSec)
        return routeKey() != oldRoutes
    }

    private fun parse(j: JSONObject) {
        block = j.optJSONArray("block").toSet()
        allow = j.optJSONArray("allow").toSet()
        silent = j.optJSONArray("silent").toSet()
        bypassIps = j.optJSONArray("bypassDnsIps").toSet().toList()
        strictIp = j.optBoolean("strictIp", false)
        if (j.has("strictIps")) strictIps = j.optJSONArray("strictIps").toSet().toList()
        if (!strictIp) strictIps = emptyList()
        version = j.optString("version", "")
    }

    private fun routeKey() = "$strictIp|${bypassIps.sorted()}|${strictIps.sorted()}"

    /** Returns the rule that blocks [host], or null if it's allowed. */
    fun match(host: String): String? {
        var h = host.lowercase().trimEnd('.')
        if (h.startsWith("www.")) h = h.substring(4)
        while (true) {
            if (h in allow) return null
            if (h in block) return h
            val dot = h.indexOf('.')
            if (dot < 0) return null
            h = h.substring(dot + 1)
        }
    }

    fun isSilent(rule: String) = rule in silent

    /** Strict mode: resolve blocked domains to IPv4 addresses so they can be dropped even when typed as an IP. */
    fun resolveStrictIps(ctx: Context): Boolean {
        if (!strictIp) {
            if (strictIps.isEmpty()) return false
            strictIps = emptyList(); return true
        }
        val ips = LinkedHashSet<String>()
        for (d in block.filter { it !in silent }.take(300)) {
            try {
                InetAddress.getAllByName(d).filterIsInstance<Inet4Address>().forEach { ips += it.hostAddress!! }
                InetAddress.getAllByName("www.$d").filterIsInstance<Inet4Address>().forEach { ips += it.hostAddress!! }
            } catch (_: Exception) {}
            if (ips.size >= 1000) break
        }
        val list = ips.toList()
        if (list.sorted() == strictIps.sorted()) return false
        strictIps = list
        try {
            val f = file(ctx)
            val j = JSONObject(f.readText()).put("strictIps", JSONArray(list))
            f.writeText(j.toString())
        } catch (_: Exception) {}
        return true
    }

    private fun JSONArray?.toSet(): Set<String> {
        if (this == null) return emptySet()
        val s = HashSet<String>(length() * 2)
        for (i in 0 until length()) optString(i).takeIf { it.isNotEmpty() }?.let { s += it.lowercase() }
        return s
    }
}
