package com.nodeguard.agent.monitor

import android.app.usage.UsageEvents
import android.app.usage.UsageStatsManager
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import com.nodeguard.agent.core.Outbox
import com.nodeguard.agent.core.Perms
import com.nodeguard.agent.core.Prefs
import org.json.JSONObject

/**
 * Turns Android's usage events into app sessions (app, start, end).
 * Only reads events since the last poll, so each poll is a tiny query.
 * Long sessions (a whiteboard open all morning) are checkpointed every 15 minutes so the dashboard stays current.
 */
class UsageTracker(private val ctx: Context) {

    private val usm = ctx.getSystemService(Context.USAGE_STATS_SERVICE) as UsageStatsManager
    private val outbox = Outbox.get(ctx)
    private val labels = HashMap<String, String>()

    private var curPkg: String? = Prefs.getStr(K_PKG)
    private var curStart = Prefs.getLong(K_START)
    private var pauseTs = Prefs.getLong(K_PAUSE)
    private var lastTs = Prefs.getLong(K_LAST)

    /** Package in the foreground right now (null = home screen not tracked / screen off / unknown). */
    val current: String? get() = if (pauseTs == 0L) curPkg else null

    @Synchronized
    fun poll(now: Long = System.currentTimeMillis()): String? {
        if (!Perms.usage(ctx)) return null
        if (lastTs == 0L || now - lastTs > 3 * DAY) lastTs = now - HOUR
        val events = try { usm.queryEvents(lastTs, now) } catch (_: Exception) { null } ?: return current
        val e = UsageEvents.Event()
        while (events.hasNextEvent()) {
            events.getNextEvent(e)
            val ts = e.timeStamp
            val pkg = e.packageName ?: continue
            when (e.eventType) {
                FOREGROUND -> if (pkg !in IGNORE) {
                    if (pkg == curPkg) {
                        if (pauseTs > 0 && ts - pauseTs > GAP) { close(pauseTs); curPkg = pkg; curStart = ts }
                    } else {
                        if (curPkg != null) close(if (pauseTs > 0) pauseTs else ts)
                        curPkg = pkg; curStart = ts
                    }
                    pauseTs = 0
                }
                BACKGROUND -> if (pkg == curPkg) pauseTs = ts
                SCREEN_OFF, SHUTDOWN -> endCurrent(ts)
            }
        }
        lastTs = now
        if (pauseTs > 0 && now - pauseTs > GAP) endCurrent(pauseTs)
        // checkpoint long sessions
        if (curPkg != null && pauseTs == 0L && now - curStart > CHECKPOINT) {
            emit(curPkg!!, curStart, now); curStart = now
        }
        save()
        return current
    }

    /** Screen turned off (also used on Android < 9 where the usage API has no screen events). */
    @Synchronized
    fun screenOff(ts: Long = System.currentTimeMillis()) {
        poll(ts)
        endCurrent(ts)
        save()
    }

    private fun endCurrent(ts: Long) {
        if (curPkg != null) close(if (pauseTs > 0) minOf(pauseTs, ts) else ts)
        curPkg = null; pauseTs = 0
    }

    private fun close(end: Long) {
        val pkg = curPkg ?: return
        emit(pkg, curStart, end)
    }

    private fun emit(pkg: String, start: Long, end: Long) {
        if (end - start < MIN_SESSION || start <= 0) return
        val j = JSONObject().put("package", pkg).put("label", label(pkg)).put("start", start).put("end", end)
        outbox.add(Outbox.KIND_SESSION, j, "$pkg@$start")
    }

    fun label(pkg: String): String = labels.getOrPut(pkg) {
        try {
            val pm = ctx.packageManager
            pm.getApplicationLabel(pm.getApplicationInfo(pkg, 0)).toString()
        } catch (_: PackageManager.NameNotFoundException) { pkg }
    }

    private fun save() {
        Prefs.putStr(K_PKG, curPkg)
        Prefs.putLong(K_START, curStart)
        Prefs.putLong(K_PAUSE, pauseTs)
        Prefs.putLong(K_LAST, lastTs)
    }

    companion object {
        private const val FOREGROUND = 1      // MOVE_TO_FOREGROUND / ACTIVITY_RESUMED
        private const val BACKGROUND = 2      // MOVE_TO_BACKGROUND / ACTIVITY_PAUSED
        private const val SCREEN_OFF = 16     // SCREEN_NON_INTERACTIVE (API 28+)
        private const val SHUTDOWN = 26       // DEVICE_SHUTDOWN (API 29+)
        private const val GAP = 5_000L        // pause→resume of the same app within 5s = same session
        private const val MIN_SESSION = 2_000L
        private const val CHECKPOINT = 15 * 60_000L
        private const val HOUR = 3_600_000L
        private const val DAY = 24 * HOUR
        private val IGNORE = setOf("com.android.systemui", "android")
        private const val K_PKG = "u_pkg"; private const val K_START = "u_start"
        private const val K_PAUSE = "u_pause"; private const val K_LAST = "u_last"
        val hasScreenEvents = Build.VERSION.SDK_INT >= 28
    }
}
