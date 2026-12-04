package com.nodeguard.agent

import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Build
import com.nodeguard.agent.content.ContentManager
import com.nodeguard.agent.core.Outbox
import com.nodeguard.agent.core.Perms
import com.nodeguard.agent.ui.MessageActivity
import org.json.JSONObject

/** Executes commands the handler sends from the dashboard. Each command reports back ok/failed + a message. */
class Commands(private val ctx: Context, private val reply: (id: Long, ok: Boolean, message: String) -> Unit, private val syncNow: () -> Unit) {

    fun run(msg: JSONObject) {
        val id = msg.optLong("id")
        val type = msg.optString("type")
        val p = msg.optJSONObject("payload") ?: JSONObject()
        Outbox.get(ctx).event("command", type + (p.optString("name").takeIf { it.isNotEmpty() }?.let { ": $it" } ?: ""))
        try {
            when (type) {
                "message" -> message(id, p.optString("text"), p.optInt("seconds", 30))
                "open_content" -> {
                    if (!Perms.overlay(ctx)) note("Opening a file from the school")
                    ContentManager.get(ctx).openRemote(p) { ok, m -> reply(id, ok, m) }
                }
                "launch_app" -> {
                    val i = ctx.packageManager.getLaunchIntentForPackage(p.optString("package"))
                        ?: return reply(id, false, "App not installed on this board")
                    ctx.startActivity(i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                    reply(id, true, "launched")
                }
                "close_app" -> {
                    // Without root we cannot kill another app, but we can send the board back to its home screen.
                    ctx.startActivity(Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_HOME).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                    reply(id, true, "returned to home screen")
                }
                "lock_screen" -> {
                    if (!Perms.adminActive(ctx)) return reply(id, false, "Needs uninstall protection (device admin) enabled in setup")
                    Perms.dpm(ctx).lockNow(); reply(id, true, "locked")
                }
                "reboot" -> {
                    if (Build.VERSION.SDK_INT < 24 || !Perms.deviceOwner(ctx)) return reply(id, false, "Reboot needs Device Owner mode (laptop setup)")
                    reply(id, true, "rebooting")
                    AgentService.mainHandler.postDelayed({ Perms.dpm(ctx).reboot(Perms.admin(ctx)) }, 1500)
                }
                "sync_now" -> { syncNow(); reply(id, true, "synced") }
                else -> reply(id, false, "Unknown command (update the agent)")
            }
        } catch (e: Exception) {
            reply(id, false, e.message ?: e.javaClass.simpleName)
        }
    }

    private fun message(id: Long, text: String, seconds: Int) {
        val i = Intent(ctx, MessageActivity::class.java)
            .putExtra("text", text).putExtra("seconds", seconds.coerceIn(5, 600))
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
        var shown = false
        if (Perms.overlay(ctx) || Build.VERSION.SDK_INT < 29) {
            try { ctx.startActivity(i); shown = true } catch (_: Exception) {}
        }
        note(text, i)
        reply(id, true, if (shown) "shown on screen" else "shown as notification (allow 'display over apps' for full screen)")
    }

    private fun note(text: String, open: Intent? = null) {
        val nm = ctx.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        @Suppress("DEPRECATION")
        val b = if (Build.VERSION.SDK_INT >= 26) android.app.Notification.Builder(ctx, App.CH_MESSAGE) else android.app.Notification.Builder(ctx)
        b.setSmallIcon(R.drawable.ic_launcher).setContentTitle("Message from school").setContentText(text)
            .setStyle(android.app.Notification.BigTextStyle().bigText(text)).setAutoCancel(true)
        if (open != null) {
            val flags = PendingIntent.FLAG_UPDATE_CURRENT or (if (Build.VERSION.SDK_INT >= 23) PendingIntent.FLAG_IMMUTABLE else 0)
            val pi = PendingIntent.getActivity(ctx, 1, open, flags)
            b.setContentIntent(pi)
            if (Build.VERSION.SDK_INT >= 21) b.setFullScreenIntent(pi, true)
        }
        @Suppress("DEPRECATION")
        if (Build.VERSION.SDK_INT < 26) b.setPriority(android.app.Notification.PRIORITY_HIGH)
        try { nm.notify((System.currentTimeMillis() % 100000).toInt() + 100, b.build()) } catch (_: SecurityException) {}
    }
}
