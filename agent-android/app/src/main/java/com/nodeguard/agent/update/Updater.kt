package com.nodeguard.agent.update

import android.app.Notification
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInfo
import android.content.pm.PackageInstaller
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.StatFs
import android.provider.Settings
import android.util.Log
import com.nodeguard.agent.App
import com.nodeguard.agent.BuildConfig
import com.nodeguard.agent.R
import com.nodeguard.agent.content.ContentManager
import com.nodeguard.agent.core.Outbox
import com.nodeguard.agent.core.Perms
import com.nodeguard.agent.ui.ContentActivity
import org.json.JSONObject
import java.io.File
import java.security.MessageDigest
import java.util.Calendar
import java.util.concurrent.Executors

/**
 * Remote updates of this app. The server says which version to install and when (idle / after a time / now).
 * The board downloads it, checks it is this app, newer, signed with the same key and intact, then installs it
 * through PackageInstaller: silently on Device Owner boards (and on Android 12+ once we are our own installer),
 * otherwise Android asks once and a banner in Class Content lets any teacher tap "Install".
 */
object Updater {
    private const val TAG = "NG.Update"
    const val ACTION_RESULT = "com.nodeguard.agent.INSTALL_RESULT"
    private const val NOTIF_ID = 42
    private const val IDLE_MS = 10 * 60_000L
    private const val RETRY_MS = 10 * 60_000L

    class Job(
        val releaseId: Int, val fileId: Int, val versionCode: Long, val versionName: String, val size: Long, val sha256: String,
        var mode: String, var atMinute: Int, var state: String = "downloading", var progress: Int = 0, var error: String? = null,
        var permanent: Boolean = false, var failedAt: Long = 0,
    ) {
        fun toJson(): JSONObject = JSONObject().put("releaseId", releaseId).put("fileId", fileId).put("versionCode", versionCode)
            .put("versionName", versionName).put("size", size).put("sha256", sha256).put("mode", mode).put("atMinute", atMinute)
            .put("state", state).put("progress", progress).put("error", error).put("permanent", permanent).put("failedAt", failedAt)
    }

    @Volatile var job: Job? = null
        private set
    /** Sends {t:update_status} to the server (set by the agent service). */
    var reporter: ((JSONObject) -> Unit)? = null

    private val exec = Executors.newSingleThreadExecutor()
    private lateinit var app: Context
    private var homeSince = 0L
    @Volatile private var interactive = false
    @Volatile private var sessionId = -1

    private val dir get() = File(app.filesDir, "update").apply { mkdirs() }
    private val apk get() = File(dir, "agent.apk")
    private val stateFile get() = File(app.filesDir, "update.json")

    fun init(ctx: Context) {
        if (::app.isInitialized) return
        app = ctx.applicationContext
        try {
            if (stateFile.exists()) {
                val j = JSONObject(stateFile.readText())
                job = Job(j.getInt("releaseId"), j.getInt("fileId"), j.getLong("versionCode"), j.optString("versionName"), j.getLong("size"),
                    j.getString("sha256"), j.optString("mode", "idle"), j.optInt("atMinute", -1), j.optString("state"), j.optInt("progress"),
                    j.optString("error").takeIf { it.isNotEmpty() && it != "null" }, j.optBoolean("permanent"), j.optLong("failedAt"))
            }
        } catch (e: Exception) { Log.w(TAG, "state load failed", e) }
        val j = job ?: return
        when {
            // We are running the new version: the update worked.
            j.versionCode <= BuildConfig.VERSION_CODE -> clear()
            // The app was killed while installing or downloading: carry on from a safe state.
            j.state == "installing" -> set(j, if (apk.exists()) "ready" else "downloading")
            j.state == "downloading" -> j.state = "failed"
        }
    }

    // ------------------------------------------------------------------ server messages

    fun onServer(msg: JSONObject) {
        if (msg.optBoolean("none")) { if (job != null) clear(); return }
        val vc = msg.optLong("versionCode")
        if (vc <= BuildConfig.VERSION_CODE) { clear(); return } // already there; the server sees it on hello
        val cur = job
        if (cur != null && cur.releaseId == msg.optInt("releaseId") && cur.sha256 == msg.optString("sha256")) {
            cur.mode = msg.optString("mode", "idle"); cur.atMinute = msg.optInt("atMinute", -1)
            save(); report(cur)
            if (cur.state == "failed" && !cur.permanent) startDownload()
            return
        }
        clear()
        job = Job(msg.optInt("releaseId"), msg.optInt("fileId"), vc, msg.optString("versionName"), msg.optLong("size"),
            msg.optString("sha256"), msg.optString("mode", "idle"), msg.optInt("atMinute", -1))
        save()
        startDownload()
    }

    private fun startDownload() = exec.execute { download() }

    private fun download() {
        val j = job ?: return
        if (j.state in setOf("ready", "waiting_tap", "needs_permission", "installing")) return
        set(j, "downloading", 0)
        try {
            val part = File(dir, "agent.apk.part")
            val free = try { StatFs(dir.absolutePath).availableBytes } catch (_: Exception) { Long.MAX_VALUE }
            if (free < j.size - part.length() + 20L * 1024 * 1024) return fail(j, "Not enough storage on the board")
            ContentManager.get(app).fetch(j.fileId, part, j.size) { pct -> if (job === j) { j.progress = pct; report(j) } }
            if (job !== j) return
            if (ContentManager.sha256(part) != j.sha256) { part.delete(); return fail(j, "The download was damaged, will retry") }
            apk.delete()
            if (!part.renameTo(apk)) return fail(j, "Could not save the update")
            verify(apk)?.let { apk.delete(); return fail(j, it, permanent = true) }
            Outbox.get(app).event("agent_update_ready", "${j.versionName} (build ${j.versionCode})")
            afterDownload(j)
        } catch (e: Exception) {
            fail(j, e.message ?: "Download failed")
        }
    }

    /** Downloaded and checked. Boards that will need a tap show the banner straight away (the teacher picks the moment). */
    private fun afterDownload(j: Job) {
        when {
            !canInstall() -> set(j, "needs_permission")
            !silentPossible() -> set(j, "waiting_tap")
            else -> set(j, "ready")
        }
        if (j.state != "ready") notifyTeacher(j)
    }

    /** Called every minute and when the screen turns off. */
    fun tick(screenOn: Boolean, currentApp: String?) {
        val j = job ?: return
        val now = System.currentTimeMillis()
        val home = currentApp == null || currentApp == launcher()
        if (!screenOn || !home) homeSince = 0 else if (homeSince == 0L) homeSince = now
        when (j.state) {
            "failed" -> if (!j.permanent && now - j.failedAt > RETRY_MS) startDownload()
            "needs_permission" -> recheck()
            "ready" -> if (due(j, screenOn, now)) install(interactive = false)
        }
    }

    /** The install permission may have just been granted (teacher came back from Settings). */
    fun recheck() {
        val j = job ?: return
        if (j.state == "needs_permission" && canInstall()) afterDownload(j)
    }

    private fun due(j: Job, screenOn: Boolean, now: Long): Boolean = when (j.mode) {
        "now" -> true
        "after" -> Calendar.getInstance().let { it.get(Calendar.HOUR_OF_DAY) * 60 + it.get(Calendar.MINUTE) } >= j.atMinute
        else -> !screenOn || (homeSince > 0 && now - homeSince >= IDLE_MS)
    }

    // ------------------------------------------------------------------ installing

    /** interactive = a person tapped "Install" on the board, so Android's confirmation may be shown right away. */
    fun install(interactive: Boolean) {
        val j = job ?: return
        if (!apk.exists()) { j.state = "failed"; startDownload(); return }
        if (!canInstall()) {
            set(j, "needs_permission")
            if (interactive) openInstallPermission()
            return
        }
        this.interactive = interactive
        set(j, "installing", 100)
        Outbox.get(app).event("agent_update_installing", "${j.versionName} (build ${j.versionCode})")
        exec.execute {
            try {
                val pi = app.packageManager.packageInstaller
                if (sessionId >= 0) try { pi.abandonSession(sessionId) } catch (_: Exception) {}
                val params = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL)
                params.setAppPackageName(app.packageName)
                params.setSize(apk.length())
                if (Build.VERSION.SDK_INT >= 31) params.setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED)
                val id = pi.createSession(params)
                sessionId = id
                pi.openSession(id).use { s ->
                    s.openWrite("base.apk", 0, apk.length()).use { out ->
                        apk.inputStream().use { it.copyTo(out, 256 * 1024) }
                        s.fsync(out)
                    }
                    val flags = PendingIntent.FLAG_UPDATE_CURRENT or (if (Build.VERSION.SDK_INT >= 31) PendingIntent.FLAG_MUTABLE else 0)
                    val cb = PendingIntent.getBroadcast(app, 7101, Intent(app, InstallReceiver::class.java).setAction(ACTION_RESULT), flags)
                    s.commit(cb.intentSender)
                }
            } catch (e: Exception) {
                Log.w(TAG, "install failed", e)
                fail(j, "Install failed: ${e.message}")
            }
        }
    }

    internal fun onResult(intent: Intent) {
        val j = job ?: return
        val status = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)
        val message = intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE)
        when (status) {
            PackageInstaller.STATUS_PENDING_USER_ACTION -> {
                @Suppress("DEPRECATION")
                val confirm = intent.getParcelableExtra<Intent>(Intent.EXTRA_INTENT)
                if (interactive && confirm != null) {
                    try { app.startActivity(confirm.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)); return } catch (e: Exception) { Log.w(TAG, "confirm failed", e) }
                }
                set(j, "waiting_tap")
                notifyTeacher(j)
            }
            PackageInstaller.STATUS_SUCCESS -> Unit // Android restarts us on the new version
            PackageInstaller.STATUS_FAILURE_ABORTED -> { j.error = "Install was cancelled on the board"; set(j, "waiting_tap", error = j.error); notifyTeacher(j) }
            PackageInstaller.STATUS_FAILURE_INCOMPATIBLE, PackageInstaller.STATUS_FAILURE_CONFLICT ->
                fail(j, "Android refused the update (${message ?: "different signing key?"}). Build it with the same keystore.", permanent = true)
            PackageInstaller.STATUS_FAILURE_STORAGE -> fail(j, "Not enough storage on the board to install")
            PackageInstaller.STATUS_FAILURE_BLOCKED -> fail(j, "Installing was blocked on this board (${message ?: "policy"})")
            else -> fail(j, "Install failed: ${message ?: "status $status"}")
        }
    }

    /** The "Install unknown apps" screen for Class Content (Android 8+), or the security settings on older boards. */
    fun openInstallPermission() {
        val i = if (Build.VERSION.SDK_INT >= 26) Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${app.packageName}"))
        else Intent(Settings.ACTION_SECURITY_SETTINGS)
        try { app.startActivity(i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) } catch (_: Exception) {
            try { app.startActivity(Intent(Settings.ACTION_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) } catch (_: Exception) {}
        }
    }

    fun canInstall(): Boolean = when {
        Perms.deviceOwner(app) -> true
        Build.VERSION.SDK_INT >= 26 -> app.packageManager.canRequestPackageInstalls()
        else -> @Suppress("DEPRECATION") Settings.Secure.getInt(app.contentResolver, Settings.Secure.INSTALL_NON_MARKET_APPS, 0) == 1
    }

    /** Device Owner always; Android 12+ once this app installed itself before (it is then its own installer of record). */
    private fun silentPossible(): Boolean {
        if (Perms.deviceOwner(app)) return true
        if (Build.VERSION.SDK_INT < 31) return false
        return try { app.packageManager.getInstallSourceInfo(app.packageName).installingPackageName == app.packageName } catch (_: Exception) { false }
    }

    // ------------------------------------------------------------------ checks

    /** Returns why the file must not be installed, or null if it is fine. */
    private fun verify(f: File): String? {
        val pm = app.packageManager
        @Suppress("DEPRECATION")
        val flags = if (Build.VERSION.SDK_INT >= 28) PackageManager.GET_SIGNING_CERTIFICATES else PackageManager.GET_SIGNATURES
        val info = pm.getPackageArchiveInfo(f.absolutePath, flags) ?: return "The downloaded file is not a valid app"
        if (info.packageName != app.packageName) return "The file is a different app (${info.packageName})"
        @Suppress("DEPRECATION")
        val vc = if (Build.VERSION.SDK_INT >= 28) info.longVersionCode else info.versionCode.toLong()
        if (vc <= BuildConfig.VERSION_CODE) return "The file is not newer than the installed version"
        val theirs = signers(info)
        val mine = signers(pm.getPackageInfo(app.packageName, flags))
        // If Android can't tell us the archive's signer we rely on its own check at install time.
        if (theirs.isNotEmpty() && mine.isNotEmpty() && theirs.intersect(mine).isEmpty())
            return "Signed with a different key than the installed app. Build it with the same keystore."
        return null
    }

    private fun signers(p: PackageInfo): Set<String> {
        val sigs = if (Build.VERSION.SDK_INT >= 28) p.signingInfo?.let { if (it.hasMultipleSigners()) it.apkContentsSigners else it.signingCertificateHistory }
        else @Suppress("DEPRECATION") p.signatures
        return sigs.orEmpty().filterNotNull().map { s ->
            MessageDigest.getInstance("SHA-256").digest(s.toByteArray()).joinToString("") { "%02x".format(it) }
        }.toSet()
    }

    private fun launcher(): String? = try {
        app.packageManager.resolveActivity(Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_HOME), 0)?.activityInfo?.packageName
    } catch (_: Exception) { null }

    // ------------------------------------------------------------------ state

    private fun set(j: Job, state: String, progress: Int = j.progress, error: String? = null) {
        j.state = state; j.progress = progress; j.error = error
        save(); report(j)
        if (state != "waiting_tap" && state != "needs_permission") cancelNotice()
        ContentActivity.refreshAll()
    }

    private fun fail(j: Job, msg: String, permanent: Boolean = false) {
        j.permanent = permanent; j.failedAt = System.currentTimeMillis()
        set(j, "failed", 0, msg)
        Log.w(TAG, msg)
    }

    private fun report(j: Job) {
        reporter?.invoke(JSONObject().put("t", "update_status").put("releaseId", j.releaseId).put("state", j.state)
            .put("progress", j.progress).put("error", j.error))
    }

    /** Re-send the current state (after reconnecting). */
    fun reportNow() { job?.let { report(it) } }

    @Synchronized private fun save() {
        val j = job ?: return
        val tmp = File(stateFile.path + ".tmp")
        tmp.writeText(j.toJson().toString())
        tmp.renameTo(stateFile)
    }

    private fun clear() {
        job = null
        stateFile.delete(); apk.delete(); File(dir, "agent.apk.part").delete()
        cancelNotice()
        ContentActivity.refreshAll()
    }

    private fun notifyTeacher(j: Job) {
        try {
            val nm = app.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            @Suppress("DEPRECATION")
            val b = if (Build.VERSION.SDK_INT >= 26) Notification.Builder(app, App.CH_UPDATE) else Notification.Builder(app)
            val flags = PendingIntent.FLAG_UPDATE_CURRENT or (if (Build.VERSION.SDK_INT >= 23) PendingIntent.FLAG_IMMUTABLE else 0)
            val open = Intent(app, ContentActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            b.setSmallIcon(R.drawable.ic_launcher)
                .setContentTitle("Gyan Smart Class update ready")
                .setContentText(if (j.state == "needs_permission") "Open Gyan Smart Class and tap Allow" else "Open Gyan Smart Class and tap Install (about 30 seconds)")
                .setContentIntent(PendingIntent.getActivity(app, 3, open, flags))
                .setAutoCancel(true)
            nm.notify(NOTIF_ID, b.build())
        } catch (_: Exception) {}
    }

    private fun cancelNotice() {
        try { (app.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager).cancel(NOTIF_ID) } catch (_: Exception) {}
    }
}

/** Receives PackageInstaller results for our own update sessions. */
class InstallReceiver : BroadcastReceiver() {
    override fun onReceive(ctx: Context, intent: Intent) {
        Updater.init(ctx)
        Updater.onResult(intent)
    }
}
