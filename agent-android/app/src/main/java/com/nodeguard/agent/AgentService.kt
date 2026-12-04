package com.nodeguard.agent

import android.app.AlarmManager
import android.app.Notification
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.ServiceInfo
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.os.Build
import android.os.Environment
import android.os.Handler
import android.os.HandlerThread
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.os.StatFs
import android.os.SystemClock
import android.util.Log
import com.nodeguard.agent.content.ContentManager
import com.nodeguard.agent.core.Link
import com.nodeguard.agent.core.Outbox
import com.nodeguard.agent.core.Perms
import com.nodeguard.agent.core.Prefs
import com.nodeguard.agent.filter.DnsVpnService
import com.nodeguard.agent.filter.Policy
import com.nodeguard.agent.monitor.FileWatcher
import com.nodeguard.agent.monitor.UsageTracker
import com.nodeguard.agent.ui.ContentActivity
import com.nodeguard.agent.update.Updater
import org.json.JSONArray
import org.json.JSONObject
import java.util.UUID

/**
 * The agent. One lightweight foreground service that:
 *  - keeps the push connection to the server open (Link)
 *  - tracks app usage every 15s while the screen is on (a tiny incremental query)
 *  - batches usage + audit events and uploads them (default every 5 minutes, alerts immediately)
 *  - keeps the website filter running and reports if anyone switches it off
 *  - applies rules / content / commands as soon as the server pushes them
 */
class AgentService : Service(), Link.Listener {

    private lateinit var thread: HandlerThread
    private lateinit var h: Handler
    private lateinit var link: Link
    private lateinit var usage: UsageTracker
    private lateinit var outbox: Outbox
    private lateinit var content: ContentManager
    private lateinit var commands: Commands
    private var files: FileWatcher? = null

    private var screenOn = true
    private var lastApp: String? = null
    private var lastStatus = ""
    private var lastStatusAt = 0L
    private var lastFilterState: Boolean? = null
    private val inflight = HashMap<String, List<String>>()
    private var netCallback: ConnectivityManager.NetworkCallback? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        startInForeground()
        thread = HandlerThread("ng-agent").apply { start() }
        h = Handler(thread.looper)
        outbox = Outbox.get(this)
        usage = UsageTracker(this)
        content = ContentManager.get(this)
        link = Link(h, this)
        commands = Commands(this, { id, ok, m -> h.post { link.send(JSONObject().put("t", "cmd_result").put("id", id).put("ok", ok).put("message", m)) } }) { h.post { syncNow() } }

        content.reporter = { items -> h.post { link.send(JSONObject().put("t", "content_status").put("items", items)) } }
        content.applied = { v -> h.post { link.send(JSONObject().put("t", "content_applied").put("version", v)) } }
        Updater.reporter = { m -> h.post { link.send(m) } }
        // Alerts go up right away; tamper alerts with no delay (the agent may be about to be removed).
        Outbox.listener = { type ->
            if (type in URGENT) {
                h.removeCallbacks(flushSoon)
                h.postDelayed(flushSoon, if (type in CRITICAL) 0L else 3000L)
            }
        }

        screenOn = (getSystemService(POWER_SERVICE) as PowerManager).isInteractive
        instance = this
        registerReceivers()
        registerNetwork()
        scheduleWatchdog()
        Perms.applyDeviceOwnerPolicies(this)
        startFiles()
        outbox.event("agent_started", "Android ${Build.VERSION.RELEASE}, agent ${BuildConfig.VERSION_NAME}")

        h.post { ensureFilter() }
        link.start()
        h.postDelayed(usageTick, 2000)
        h.postDelayed(uploadTick, 30_000)
        h.postDelayed(healthTick, 60_000)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        startInForeground()
        if (intent?.action == ACTION_RESTART_LINK) h.post { link.stop(); link.start() }
        return START_STICKY
    }

    override fun onDestroy() {
        instance = null
        link.stop()
        files?.stop()
        try { unregisterReceiver(receiver) } catch (_: Exception) {}
        netCallback?.let { try { (getSystemService(CONNECTIVITY_SERVICE) as ConnectivityManager).unregisterNetworkCallback(it) } catch (_: Exception) {} }
        thread.quitSafely()
        super.onDestroy()
    }

    // ------------------------------------------------------------------ periodic work

    private val usageTick = object : Runnable {
        override fun run() {
            val cur = usage.poll()
            currentApp = cur
            if (cur != lastApp) { lastApp = cur; sendStatus() }
            h.postDelayed(this, if (screenOn) 15_000 else 120_000)
        }
    }

    private val uploadTick = object : Runnable {
        override fun run() {
            flush()
            h.postDelayed(this, Prefs.uploadIntervalSec * 1000L)
        }
    }

    private val healthTick = object : Runnable {
        override fun run() {
            ensureFilter()
            if (files == null) startFiles()
            content.retry()
            Updater.tick(screenOn, currentApp)
            // status is only re-sent when something changed, plus a heartbeat every 10 min
            sendStatus(force = SystemClock.elapsedRealtime() - lastStatusAt > 600_000)
            h.postDelayed(this, 60_000)
        }
    }

    private val flushSoon = Runnable { flush() }

    private fun flush() {
        if (!link.connected || inflight.size >= 2) return
        val items = outbox.take(500).filter { i -> inflight.values.none { i.uid in it } }
        if (items.isEmpty()) return
        val sessions = JSONArray()
        val events = JSONArray()
        for (i in items) if (i.kind == Outbox.KIND_SESSION) sessions.put(i.json) else events.put(i.json)
        val id = UUID.randomUUID().toString()
        if (link.send(JSONObject().put("t", "batch").put("id", id).put("sessions", sessions).put("events", events))) {
            inflight[id] = items.map { it.uid }
        }
    }

    private fun syncNow() {
        usage.poll()
        sendHello()
        sendStatus(force = true)
        flush()
        content.reportAll()
    }

    // ------------------------------------------------------------------ link callbacks

    override fun onConnected() {
        inflight.clear() // unacknowledged batches are simply re-sent; the server ignores duplicates
        sendHello()
        sendStatus(force = true)
        content.reportAll()
        h.postDelayed(flushSoon, 1500)
        updateNotification()
        ContentActivity.refreshAll()
    }

    override fun onDisconnected() {
        updateNotification()
        ContentActivity.refreshAll()
    }

    override fun onUnauthorized() {
        Log.w(TAG, "server rejected this board (removed from dashboard or re-registered elsewhere)")
        updateNotification("Board not registered. Ask the handler to run setup again.")
    }

    override fun onMessage(msg: JSONObject) {
        when (msg.optString("t")) {
            "ack" -> {
                inflight.remove(msg.optString("id"))?.let { outbox.delete(it) }
                if (outbox.count() > 0) h.postDelayed(flushSoon, 500)
            }
            "policy" -> {
                val routesChanged = Policy.apply(this, msg)
                link.send(JSONObject().put("t", "policy_applied").put("version", Policy.version))
                if (routesChanged) DnsVpnService.start(this, reload = true) else ensureFilter()
                if (Policy.strictIp || Policy.strictIps.isNotEmpty()) Thread {
                    if (Policy.resolveStrictIps(this)) DnsVpnService.start(this, reload = true)
                }.start()
                ContentActivity.refreshAll()
            }
            "content" -> {
                msg.optJSONArray("dirs")?.let { content.setDirs(it) } // subjects + folders, shown even when empty
                content.apply(msg.optJSONArray("items") ?: JSONArray(), msg.optString("version"))
            }
            "cmd" -> mainHandler.post { commands.run(msg) }
            "update" -> Updater.onServer(msg)
            "phone" -> mainHandler.post {
                com.nodeguard.agent.ui.PhoneActivity.onServerEvent(msg)
                ContentActivity.teachersChanged()
            }
        }
    }

    private fun sendHello() {
        link.send(JSONObject().put("t", "hello").put("info", deviceInfo())
            .put("policyVersion", Policy.version).put("contentVersion", Prefs.contentVersion))
    }

    private fun deviceInfo() = JSONObject()
        .put("manufacturer", Build.MANUFACTURER).put("model", Build.MODEL)
        .put("androidVersion", Build.VERSION.RELEASE).put("sdk", Build.VERSION.SDK_INT)
        .put("agentVersion", BuildConfig.VERSION_NAME).put("agentBuild", BuildConfig.VERSION_CODE).put("deviceOwner", Perms.deviceOwner(this))

    private fun sendStatus(force: Boolean = false) {
        val cur = lastApp
        val st = JSONObject()
            .put("currentApp", cur).put("currentLabel", cur?.let { usage.label(it) })
            .put("screenOn", screenOn)
            .put("filterActive", DnsVpnService.running)
            .put("alwaysOn", DnsVpnService.alwaysOn ?: (if (Perms.deviceOwner(this)) true else null))
            .put("lockdown", DnsVpnService.lockdown)
            .put("otherVpn", otherVpnActive())
            .put("perms", JSONObject()
                .put("usage", Perms.usage(this)).put("files", Perms.files(this)).put("overlay", Perms.overlay(this))
                .put("battery", Perms.battery(this)).put("vpn", Perms.vpn(this)).put("admin", Perms.adminActive(this))
                .put("notifications", Perms.notifications(this)).put("installs", Updater.canInstall()))
            .put("queued", outbox.count())
        try {
            val sf = StatFs(Environment.getExternalStorageDirectory().absolutePath)
            st.put("storageFree", sf.availableBytes).put("storageTotal", sf.totalBytes)
        } catch (_: Exception) {}
        val key = st.toString().replace(Regex("\"(storageFree|queued)\":\\d+"), "")
        if (!force && key == lastStatus) return
        if (link.send(JSONObject().put("t", "status").put("status", st))) {
            lastStatus = key
            lastStatusAt = SystemClock.elapsedRealtime()
        }
    }

    // ------------------------------------------------------------------ filter health

    private var lastLockdown: Boolean? = null

    private fun ensureFilter() {
        DnsVpnService.instance?.refreshFlags()
        // "Block connections without VPN" + a DNS-only filter = no internet for the class. Report it loudly.
        val ld = DnsVpnService.lockdown
        if (ld == true && lastLockdown != true) outbox.event("filter_lockdown", "\"Block connections without VPN\" is ON: the board has no internet. Turn it off in Settings > VPN.")
        if (ld != lastLockdown) { lastLockdown = ld; sendStatus() }
        if (!Policy.loaded) return
        if (!DnsVpnService.running && Perms.vpn(this)) DnsVpnService.start(this)
        val active = DnsVpnService.running
        if (lastFilterState == true && !active && !Perms.vpn(this)) {
            outbox.event("filter_off", if (otherVpnActive()) "Another VPN app is active" else "Filter permission was removed", currentApp)
        }
        if (lastFilterState == false && active) outbox.event("filter_on")
        if (lastFilterState != active) { lastFilterState = active; sendStatus() }
    }

    private fun otherVpnActive(): Boolean {
        if (DnsVpnService.running) return false
        return try {
            val cm = getSystemService(CONNECTIVITY_SERVICE) as ConnectivityManager
            @Suppress("DEPRECATION")
            cm.allNetworks.any { cm.getNetworkCapabilities(it)?.hasTransport(NetworkCapabilities.TRANSPORT_VPN) == true }
        } catch (_: Exception) { false }
    }

    // ------------------------------------------------------------------ system events

    private val receiver = object : BroadcastReceiver() {
        override fun onReceive(c: Context, i: Intent) {
            val pkg = i.data?.schemeSpecificPart
            when (i.action) {
                Intent.ACTION_SCREEN_ON -> h.post {
                    screenOn = true; outbox.event("screen_on")
                    h.removeCallbacks(usageTick); h.post(usageTick); sendStatus()
                }
                Intent.ACTION_SCREEN_OFF -> h.post {
                    screenOn = false; usage.screenOff(); lastApp = null; currentApp = null
                    outbox.event("screen_off"); sendStatus(); flush()
                    Updater.tick(false, null)
                }
                Intent.ACTION_SHUTDOWN -> { usage.screenOff(); outbox.event("shutdown") }
                Intent.ACTION_PACKAGE_ADDED -> if (pkg != null) {
                    val upd = i.getBooleanExtra(Intent.EXTRA_REPLACING, false)
                    outbox.event(if (upd) "app_updated" else "app_installed", usage.label(pkg), pkg)
                }
                Intent.ACTION_PACKAGE_FULLY_REMOVED -> if (pkg != null) outbox.event("app_removed", null, pkg)
                Intent.ACTION_MEDIA_MOUNTED -> i.data?.path?.let { p ->
                    outbox.event("usb_mounted", p)
                    files?.addVolume(p)
                }
                Intent.ACTION_MEDIA_UNMOUNTED, Intent.ACTION_MEDIA_EJECT -> i.data?.path?.let { p ->
                    files?.removeVolume(p)
                    if (i.action == Intent.ACTION_MEDIA_EJECT) outbox.event("usb_removed", p)
                }
            }
        }
    }

    private fun registerReceivers() {
        val flags = if (Build.VERSION.SDK_INT >= 33) RECEIVER_EXPORTED else 0
        fun reg(f: IntentFilter) = if (Build.VERSION.SDK_INT >= 33) registerReceiver(receiver, f, flags) else registerReceiver(receiver, f)
        reg(IntentFilter().apply { addAction(Intent.ACTION_SCREEN_ON); addAction(Intent.ACTION_SCREEN_OFF); addAction(Intent.ACTION_SHUTDOWN) })
        reg(IntentFilter().apply { addAction(Intent.ACTION_PACKAGE_ADDED); addAction(Intent.ACTION_PACKAGE_FULLY_REMOVED); addDataScheme("package") })
        reg(IntentFilter().apply {
            addAction(Intent.ACTION_MEDIA_MOUNTED); addAction(Intent.ACTION_MEDIA_UNMOUNTED); addAction(Intent.ACTION_MEDIA_EJECT); addDataScheme("file")
        })
    }

    private fun registerNetwork() {
        val cm = getSystemService(CONNECTIVITY_SERVICE) as ConnectivityManager
        val cb = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) {
                h.post { link.kick() }
                DnsVpnService.instance?.refreshNetwork()
            }
        }
        try {
            cm.registerNetworkCallback(NetworkRequest.Builder().addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
                .removeCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN).build(), cb)
            netCallback = cb
        } catch (e: Exception) { Log.w(TAG, "network callback failed", e) }
    }

    private fun startFiles() {
        if (!Perms.files(this)) return
        files = FileWatcher({ currentApp }) { type, path, pkg -> outbox.event(type, path, pkg) }.also {
            Thread { it.start() }.start()
        }
    }

    /** Restarts the agent if a vendor "cleaner" kills it. */
    private fun scheduleWatchdog() {
        val am = getSystemService(ALARM_SERVICE) as AlarmManager
        val flags = PendingIntent.FLAG_UPDATE_CURRENT or (if (Build.VERSION.SDK_INT >= 23) PendingIntent.FLAG_IMMUTABLE else 0)
        val pi = PendingIntent.getBroadcast(this, 7, Intent(this, BootReceiver::class.java).setAction(BootReceiver.ACTION_WATCHDOG), flags)
        am.setInexactRepeating(AlarmManager.ELAPSED_REALTIME, SystemClock.elapsedRealtime() + 15 * 60_000, AlarmManager.INTERVAL_FIFTEEN_MINUTES, pi)
    }

    // ------------------------------------------------------------------ notification

    private fun buildNotification(text: String? = null): Notification {
        @Suppress("DEPRECATION")
        val b = if (Build.VERSION.SDK_INT >= 26) Notification.Builder(this, App.CH_SERVICE) else Notification.Builder(this).setPriority(Notification.PRIORITY_MIN)
        val flags = PendingIntent.FLAG_UPDATE_CURRENT or (if (Build.VERSION.SDK_INT >= 23) PendingIntent.FLAG_IMMUTABLE else 0)
        val connected = if (::link.isInitialized) link.connected else false
        return b.setSmallIcon(R.drawable.ic_launcher)
            .setContentTitle("School board ${Prefs.boardId}")
            .setContentText(text ?: if (connected) "Connected · managed by your school" else "Connecting…")
            .setOngoing(true)
            .setContentIntent(PendingIntent.getActivity(this, 0, Intent(this, ContentActivity::class.java), flags))
            .build()
    }

    private fun startInForeground() {
        val n = buildNotification()
        if (Build.VERSION.SDK_INT >= 34) startForeground(NOTIF_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
        else startForeground(NOTIF_ID, n)
    }

    private fun updateNotification(text: String? = null) {
        try { (getSystemService(NOTIFICATION_SERVICE) as android.app.NotificationManager).notify(NOTIF_ID, buildNotification(text)) } catch (_: Exception) {}
    }

    companion object {
        private const val TAG = "NG.Agent"
        private const val NOTIF_ID = 1
        const val ACTION_RESTART_LINK = "com.nodeguard.agent.RESTART_LINK"
        private val CRITICAL = setOf("agent_tamper", "filter_off", "filter_lockdown")
        private val URGENT = setOf("filter_off", "filter_lockdown", "agent_tamper", "usb_mounted", "app_installed", "blocked_site", "setup_opened")

        val mainHandler = Handler(Looper.getMainLooper())
        @Volatile var instance: AgentService? = null
        @Volatile var currentApp: String? = null

        val connected: Boolean get() = instance?.link?.connected ?: false

        fun start(ctx: Context, restartLink: Boolean = false) {
            if (!Prefs.enrolled) return
            val i = Intent(ctx, AgentService::class.java)
            if (restartLink) i.action = ACTION_RESTART_LINK
            try {
                if (Build.VERSION.SDK_INT >= 26) ctx.startForegroundService(i) else ctx.startService(i)
            } catch (e: Exception) {
                Log.w(TAG, "could not start agent: ${e.message}")
            }
        }

        /** Called by the filter when it starts/stops so the dashboard knows within seconds. */
        fun onFilterChanged(ctx: Context) {
            instance?.let { s -> s.h.post { s.ensureFilter(); s.sendStatus() } }
        }
    }
}
