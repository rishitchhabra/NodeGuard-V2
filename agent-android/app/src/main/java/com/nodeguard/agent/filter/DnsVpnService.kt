package com.nodeguard.agent.filter

import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.VpnService
import android.os.Build
import android.os.ParcelFileDescriptor
import android.util.Log
import com.nodeguard.agent.AgentService
import com.nodeguard.agent.core.Outbox
import com.nodeguard.agent.ui.SetupActivity
import java.io.FileInputStream
import java.io.FileOutputStream
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.Inet4Address
import java.net.InetAddress
import java.util.concurrent.Executors
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.concurrent.LinkedBlockingQueue

/**
 * Website filter. A "DNS-only" VPN: only DNS lookups enter this service; normal web traffic goes
 * straight to the network, so browsing speed and CPU use are unaffected.
 *  - blocked name  -> answered "does not exist" + logged (once a minute per site)
 *  - other names   -> forwarded to the school network's own DNS server
 *  - public DNS IPs (8.8.8.8, 1.1.1.1 ...) are routed in too, so apps can't skip the filter by hardcoding them
 *  - strict mode: IPs of blocked sites are routed in and dropped
 */
class DnsVpnService : VpnService() {

    private var tun: ParcelFileDescriptor? = null
    private var reader: Thread? = null
    private var out: FileOutputStream? = null
    private val pool = ThreadPoolExecutor(2, 6, 30, TimeUnit.SECONDS, LinkedBlockingQueue(256), ThreadPoolExecutor.DiscardOldestPolicy())
    private val bg = Executors.newSingleThreadExecutor()
    @Volatile private var upstream: List<InetAddress> = emptyList()
    private val lastLogged = HashMap<String, Long>()

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_STOP -> { shutdown(); stopSelf(); return START_NOT_STICKY }
            ACTION_RELOAD -> bg.execute { establish(force = true) }
            else -> bg.execute { establish(force = false) }
        }
        return START_STICKY
    }

    @Synchronized
    private fun establish(force: Boolean) {
        refreshUpstream()
        if (tun != null && !force) return
        val b = Builder()
            .setSession("School web filter")
            .setMtu(1500)
            .addAddress(TUN_ADDR, 24)
            .addDnsServer(FAKE_DNS)
            .addRoute(FAKE_DNS, 32)
        for (ip in Policy.bypassIps + Policy.strictIps) {
            try { b.addRoute(ip, 32) } catch (_: Exception) {}
        }
        try { b.addDisallowedApplication(packageName) } catch (_: Exception) {} // our own traffic never loops
        if (Build.VERSION.SDK_INT >= 29) b.setMetered(false)
        if (Build.VERSION.SDK_INT >= 22) b.setUnderlyingNetworks(null)
        b.setBlocking(true)
        b.setConfigureIntent(PendingIntent.getActivity(this, 0, Intent(this, SetupActivity::class.java),
            PendingIntent.FLAG_UPDATE_CURRENT or (if (Build.VERSION.SDK_INT >= 23) PendingIntent.FLAG_IMMUTABLE else 0)))

        val fd = try { b.establish() } catch (e: Exception) { Log.w(TAG, "establish failed", e); null }
        if (fd == null) {
            running = false
            AgentService.onFilterChanged(this)
            return
        }
        // Swap in the new interface, then close the old one (closing it ends the old reader thread).
        val old = tun
        val oldReader = reader
        tun = fd
        out = FileOutputStream(fd.fileDescriptor)
        reader = Thread({ readLoop(fd) }, "ng-dns").apply { isDaemon = true; start() }
        try { old?.close() } catch (_: Exception) {}
        oldReader?.interrupt()
        running = true
        if (Build.VERSION.SDK_INT >= 29) { alwaysOn = isAlwaysOn; lockdown = isLockdownEnabled }
        AgentService.onFilterChanged(this)
    }

    private fun readLoop(fd: ParcelFileDescriptor) {
        val input = FileInputStream(fd.fileDescriptor)
        val buf = ByteArray(32767)
        try {
            while (!Thread.currentThread().isInterrupted) {
                val n = input.read(buf)
                if (n > 0) handle(buf, n)
            }
        } catch (_: Exception) {
            // interface closed (reload or stop)
        }
    }

    private fun handle(pkt: ByteArray, len: Int) {
        if (len < 28 || (pkt[0].toInt() shr 4) and 0xF != 4) return     // IPv4 only
        val ihl = (pkt[0].toInt() and 0xF) * 4
        if (pkt[9].toInt() != 17 || len < ihl + 8) return                 // UDP only; anything else is dropped
        val sport = Packets.u16(pkt, ihl)
        val dport = Packets.u16(pkt, ihl + 2)
        if (dport != 53) return                                           // e.g. DNS-over-TLS, strict-IP traffic: drop
        val dnsLen = minOf(Packets.u16(pkt, ihl + 4) - 8, len - ihl - 8)
        if (dnsLen < 12) return
        val query = pkt.copyOfRange(ihl + 8, ihl + 8 + dnsLen)
        val src = pkt.copyOfRange(12, 16)
        val dst = pkt.copyOfRange(16, 20)
        val q = Packets.question(query)
        val rule = q?.let { Policy.match(it.name) }
        if (q != null && rule != null) {
            write(Packets.udp(dst, 53, src, sport, Packets.blocked(query, q)))
            logBlocked(q.name, rule)
            return
        }
        pool.execute { forward(query, src, sport, dst) }
    }

    private fun forward(query: ByteArray, client: ByteArray, clientPort: Int, server: ByteArray) {
        val ups = upstream.ifEmpty { FALLBACK }
        for (up in ups) {
            try {
                DatagramSocket().use { s ->
                    protect(s)
                    s.soTimeout = 4000
                    s.send(DatagramPacket(query, query.size, up, 53))
                    val buf = ByteArray(4096)
                    val resp = DatagramPacket(buf, buf.size)
                    s.receive(resp)
                    // Cap how long Android may cache the answer, so newly blocked sites stop working within ~20s.
                    write(Packets.udp(server, 53, client, clientPort, Packets.capTtl(buf.copyOf(resp.length), MAX_TTL)))
                }
                return
            } catch (_: Exception) {
                // try the next DNS server
            }
        }
    }

    private fun write(p: ByteArray) {
        val o = out ?: return
        synchronized(o) { try { o.write(p) } catch (_: Exception) {} }
    }

    private fun logBlocked(host: String, rule: String) {
        if (Policy.isSilent(rule)) return
        val now = System.currentTimeMillis()
        synchronized(lastLogged) {
            if (now - (lastLogged[rule] ?: 0) < 60_000) return
            lastLogged[rule] = now
            if (lastLogged.size > 500) lastLogged.clear()
        }
        Outbox.get(this).event("blocked_site", host, AgentService.currentApp)
    }

    /** Use the school network's own DNS servers (keeps local names and any school-level filtering working). */
    private fun refreshUpstream() {
        try {
            val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
            val list = ArrayList<InetAddress>()
            @Suppress("DEPRECATION")
            for (n in cm.allNetworks) {
                val caps = cm.getNetworkCapabilities(n) ?: continue
                if (caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN)) continue
                if (!caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)) continue
                cm.getLinkProperties(n)?.dnsServers?.forEach { if (it is Inet4Address && it.hostAddress != FAKE_DNS) list += it }
            }
            upstream = list.distinct().take(3)
        } catch (_: Exception) {}
    }

    fun refreshNetwork() = bg.execute { refreshUpstream() }

    /** Re-read the Always-on / "Block connections without VPN" switches (they can change in Settings at any time). */
    fun refreshFlags() {
        if (Build.VERSION.SDK_INT >= 29) { alwaysOn = isAlwaysOn; lockdown = isLockdownEnabled }
    }

    override fun onRevoke() {
        // Another VPN app took over, or someone switched the filter off in Settings.
        Outbox.get(this).event("filter_off", "Filter switched off (another VPN app or Settings)", AgentService.currentApp)
        shutdown()
        AgentService.onFilterChanged(this)
        super.onRevoke()
    }

    override fun onCreate() { super.onCreate(); instance = this }

    override fun onDestroy() {
        shutdown()
        instance = null
        bg.shutdownNow()
        pool.shutdownNow()
        super.onDestroy()
    }

    @Synchronized
    private fun shutdown() {
        running = false
        reader?.interrupt()
        try { tun?.close() } catch (_: Exception) {}
        tun = null; out = null; reader = null
    }

    companion object {
        private const val TAG = "NG.Filter"
        private const val MAX_TTL = 20
        const val ACTION_STOP = "com.nodeguard.agent.FILTER_STOP"
        const val ACTION_RELOAD = "com.nodeguard.agent.FILTER_RELOAD"
        private const val TUN_ADDR = "10.111.222.1"
        private const val FAKE_DNS = "10.111.222.53"
        private val FALLBACK = listOf(InetAddress.getByName("1.1.1.3"), InetAddress.getByName("8.8.8.8"))

        @Volatile var running = false
        @Volatile var alwaysOn: Boolean? = null
        @Volatile var lockdown: Boolean? = null
        @Volatile var instance: DnsVpnService? = null

        fun start(ctx: Context, reload: Boolean = false) {
            if (!com.nodeguard.agent.core.Perms.vpn(ctx)) return
            val i = Intent(ctx, DnsVpnService::class.java)
            if (reload) i.action = ACTION_RELOAD
            try { ctx.startService(i) } catch (e: Exception) { Log.w(TAG, "start failed: ${e.message}") }
        }
    }
}
