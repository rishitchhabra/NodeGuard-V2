package com.nodeguard.agent.ui

import android.Manifest
import android.app.Activity
import android.app.AlertDialog
import android.app.admin.DevicePolicyManager
import android.content.Intent
import android.net.Uri
import android.net.VpnService
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import android.text.InputType
import android.view.Gravity
import android.view.View
import android.widget.ArrayAdapter
import android.widget.CheckBox
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.Spinner
import com.nodeguard.agent.AgentService
import com.nodeguard.agent.BuildConfig
import com.nodeguard.agent.core.ApiException
import com.nodeguard.agent.core.Net
import com.nodeguard.agent.core.Perms
import com.nodeguard.agent.core.Prefs
import com.nodeguard.agent.filter.DnsVpnService
import com.nodeguard.agent.ui.Ui.button
import com.nodeguard.agent.ui.Ui.column
import com.nodeguard.agent.ui.Ui.dp
import com.nodeguard.agent.ui.Ui.input
import com.nodeguard.agent.ui.Ui.lp
import com.nodeguard.agent.ui.Ui.rounded
import com.nodeguard.agent.ui.Ui.row
import com.nodeguard.agent.ui.Ui.text
import org.json.JSONObject
import kotlin.concurrent.thread

/**
 * One-time setup wizard run by the handler on each panel. No setup file: the school server is built into the APK.
 *   1. Connect  – handler types the handler PIN (shown in the dashboard under Settings)
 *   2. Board    – handler types the Board ID, location and picks the class
 *   3. Permissions – big "Grant" buttons with live ✓ status
 *   4. Done
 * After enrollment the wizard is locked behind the handler PIN.
 */
class SetupActivity : Activity() {

    private enum class Step { CONNECT, BOARD, PERMS, DONE }

    private var step = Step.CONNECT
    private lateinit var body: LinearLayout
    private var server = ""
    private var code = ""          // legacy enrollment code, only when passed by the laptop (adb) script
    private var pin = ""
    private class Section(val id: Int, val name: String, val group: String) {
        val label get() = if (group.isEmpty()) name else "$group  ›  $name"
    }
    private var classes = listOf<Section>()
    private var brands = listOf<String>()
    private var brand = ""
    private var unlocked = false
    private var showManual = false

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val scroll = ScrollView(this).apply { setBackgroundColor(Ui.BG); isFillViewport = true }
        val outer = LinearLayout(this).apply { gravity = Gravity.CENTER_HORIZONTAL }
        body = column(28).apply { layoutParams = LinearLayout.LayoutParams(dp(720).coerceAtMost(resources.displayMetrics.widthPixels), -2) }
        outer.addView(body)
        scroll.addView(outer)
        setContentView(scroll)

        server = intent.getStringExtra("server") ?: Prefs.serverUrl.ifEmpty { BuildConfig.SERVER_URL }
        code = intent.getStringExtra("code") ?: ""

        if (Prefs.enrolled) {
            Ui.askPin(this, "Handler PIN required", onOk = { unlocked = true; step = Step.PERMS; render() }, onCancel = { finish() })
        } else {
            unlocked = true
            render()
        }
    }

    override fun onResume() {
        super.onResume()
        if (unlocked && (step == Step.PERMS || step == Step.DONE)) render()
    }

    private fun render() {
        body.removeAllViews()
        when (step) {
            Step.CONNECT -> renderConnect()
            Step.BOARD -> renderBoard()
            Step.PERMS -> renderPerms()
            Step.DONE -> renderDone()
        }
    }

    private fun header(n: Int, title: String, sub: String) {
        body.addView(text("Step $n of 3", 14f, Ui.ACCENT, bold = true))
        body.addView(text(title, 28f, bold = true), lp(top = dp(4)))
        body.addView(text(sub, 16f, Ui.MUTED), lp(top = dp(6)))
    }

    private fun card(): LinearLayout = column(18).apply {
        background = rounded(0xFFFFFFFF.toInt(), dp(12), 0xFFE2E8F0.toInt())
        body.addView(this, lp(top = dp(18)))
    }

    private fun alert(msg: String) {
        AlertDialog.Builder(this).setTitle("Problem").setMessage(msg).setPositiveButton("OK", null).show()
    }

    // ---------------------------------------------------------------- step 1: connect

    private fun renderConnect() {
        header(1, "Connect to the school", "Type the handler PIN. It is shown in the dashboard under Settings → Handler PIN.")
        val c = card()
        c.addView(text("School server", 14f, Ui.MUTED, bold = true))
        c.addView(text(server.removePrefix("https://"), 18f, bold = true), lp(top = dp(4)))
        c.addView(text("Handler PIN", 14f, Ui.MUTED, bold = true), lp(top = dp(16)))
        val pinBox = input("Handler PIN", pin, InputType.TYPE_CLASS_NUMBER or InputType.TYPE_NUMBER_VARIATION_PASSWORD)
        c.addView(pinBox, lp(top = dp(6)))
        if (code.isNotEmpty()) c.addView(text("Laptop setup: no PIN needed.", 14f, Ui.MUTED), lp(top = dp(6)))
        c.addView(button("Continue") {
            pin = pinBox.text.toString().trim()
            if (pin.isEmpty() && code.isEmpty()) alert("Type the handler PIN") else loadClasses()
        }, lp(top = dp(16)))
        if (!showManual) {
            body.addView(button("Use a different server…", primary = false) { showManual = true; render() }, lp(top = dp(14)))
        } else {
            val manual = card()
            manual.addView(text("Different server", 18f, bold = true))
            val s = input("Server address, e.g. https://boards.myschool.in", server, InputType.TYPE_TEXT_VARIATION_URI)
            manual.addView(s, lp(top = dp(10)))
            manual.addView(button("Use this server", primary = false) {
                val u = normalizeUrl(s.text.toString())
                if (u.isEmpty()) alert("Type the server address") else { server = u; showManual = false; render() }
            }, lp(top = dp(10)))
        }
        body.addView(text("Version ${BuildConfig.VERSION_NAME} · Android ${Build.VERSION.RELEASE} · ${Build.MANUFACTURER} ${Build.MODEL}", 12f, Ui.MUTED), lp(top = dp(20)))
    }

    private fun normalizeUrl(u: String): String {
        var s = u.trim().trimEnd('/')
        if (s.isNotEmpty() && !s.startsWith("http")) s = "https://$s"
        return s
    }

    /** What proves this board belongs to the school: the handler PIN (or the laptop script's enrollment code). */
    private fun auth(j: JSONObject): JSONObject {
        if (pin.isNotEmpty()) j.put("pin", pin)
        if (code.isNotEmpty()) j.put("enrollCode", code)
        return j
    }

    private fun loadClasses() {
        busy("Connecting to $server …")
        thread {
            try {
                val r = Net.post(server, "/api/agent/setup-info", auth(JSONObject()))
                val arr = r.optJSONArray("classes")
                classes = (0 until (arr?.length() ?: 0)).map { arr!!.getJSONObject(it).let { c -> Section(c.getInt("id"), c.getString("name"), c.optString("groupName")) } }
                val br = r.optJSONArray("brands")
                brands = (0 until (br?.length() ?: 0)).map { br!!.getString(it) }
                runOnUiThread { step = Step.BOARD; render() }
            } catch (e: Exception) {
                runOnUiThread { render(); alert(friendly(e)) }
            }
        }
    }

    // ---------------------------------------------------------------- step 2: board ID + class

    private fun renderBoard() {
        header(2, "Name this board", "The Board ID stays with this panel for good. The class can be changed later from the dashboard.")
        val c = card()
        val id = input("Board ID, e.g. BRD-0042", Prefs.boardId, InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_CAP_CHARACTERS)
        val loc = input("Location (optional), e.g. Room 204", Prefs.location)
        val spinner = Spinner(this)
        val names = listOf("— Choose class —") + classes.map { it.label }
        spinner.adapter = ArrayAdapter(this, android.R.layout.simple_spinner_dropdown_item, names)

        // Brand: the school's list, "Other…" to type a new one. Pre-selected when Android's maker name matches.
        val brandSpinner = Spinner(this)
        val brandNames = listOf("— Choose brand —") + brands + "Other…"
        brandSpinner.adapter = ArrayAdapter(this, android.R.layout.simple_spinner_dropdown_item, brandNames)
        val otherBrand = input("Type the brand, e.g. Teachmint", "", InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_CAP_WORDS)
        val maker = (Build.MANUFACTURER + " " + Build.BRAND).lowercase()
        val guess = brands.indexOfFirst { b -> b.length > 1 && maker.contains(b.lowercase()) }
        val saved = brands.indexOfFirst { it.equals(brand, ignoreCase = true) }
        when {
            saved >= 0 -> brandSpinner.setSelection(saved + 1)
            brand.isNotEmpty() -> { brandSpinner.setSelection(brandNames.size - 1); otherBrand.setText(brand) }
            guess >= 0 -> brandSpinner.setSelection(guess + 1)
            brands.isEmpty() -> brandSpinner.setSelection(brandNames.size - 1)
        }
        fun showOther() { otherBrand.visibility = if (brandSpinner.selectedItemPosition == brandNames.size - 1) View.VISIBLE else View.GONE }
        brandSpinner.onItemSelectedListener = object : android.widget.AdapterView.OnItemSelectedListener {
            override fun onItemSelected(p: android.widget.AdapterView<*>?, v: View?, pos: Int, idl: Long) = showOther()
            override fun onNothingSelected(p: android.widget.AdapterView<*>?) {}
        }
        showOther()

        c.addView(text("Board ID *", 14f, Ui.MUTED, bold = true))
        c.addView(id, lp(top = dp(6)))
        c.addView(text("Board brand *", 14f, Ui.MUTED, bold = true), lp(top = dp(14)))
        c.addView(brandSpinner, lp(top = dp(6)))
        c.addView(otherBrand, lp(top = dp(6)))
        c.addView(text("Location", 14f, Ui.MUTED, bold = true), lp(top = dp(14)))
        c.addView(loc, lp(top = dp(6)))
        c.addView(text("Class", 14f, Ui.MUTED, bold = true), lp(top = dp(14)))
        c.addView(spinner, lp(top = dp(6)))
        if (classes.isEmpty()) c.addView(text("No classes on the server yet. You can create them in the dashboard and assign this board later.", 14f, Ui.WARN), lp(top = dp(6)))
        c.addView(button("Register board") {
            val boardId = id.text.toString().trim().uppercase().replace(Regex("\\s+"), "-")
            val classId = classes.getOrNull(spinner.selectedItemPosition - 1)?.id
            val pos = brandSpinner.selectedItemPosition
            brand = (if (pos == brandNames.size - 1) otherBrand.text.toString() else brands.getOrNull(pos - 1) ?: "").trim().replace(Regex("\\s+"), " ")
            if (boardId.length < 2) { alert("Type the Board ID"); return@button }
            if (brand.isEmpty()) { alert(if (pos == brandNames.size - 1) "Type the board's brand" else "Choose the board's brand"); return@button }
            checkAndEnroll(boardId, loc.text.toString().trim(), classId)
        }, lp(top = dp(20)))
        c.addView(button("Back", primary = false) { step = Step.CONNECT; render() }, lp(top = dp(8)))
    }

    private fun checkAndEnroll(boardId: String, location: String, classId: Int?) {
        busy("Checking $boardId …")
        thread {
            try {
                val r = Net.post(server, "/api/agent/check-id", auth(JSONObject().put("boardId", boardId)))
                runOnUiThread {
                    render()
                    when {
                        !r.optBoolean("valid") -> alert(r.optString("message", "Board ID not valid"))
                        r.optBoolean("available") -> enroll(boardId, location, classId, replace = false, pin = null)
                        else -> askReplace(boardId, location, classId, r.optJSONObject("existing") ?: JSONObject())
                    }
                }
            } catch (e: Exception) { runOnUiThread { render(); alert(friendly(e)) } }
        }
    }

    /** The ID exists: same board set up again (reset/repair) → keep history; needs the handler PIN. */
    private fun askReplace(boardId: String, location: String, classId: Int?, ex: JSONObject) {
        val last = ex.optLong("lastSeen").takeIf { it > 0 }?.let { android.text.format.DateUtils.getRelativeTimeSpanString(it).toString() } ?: "never"
        val info = "$boardId is already registered" +
            "\n\nClass: ${ex.optString("className").ifEmpty { "—" }}\nLocation: ${ex.optString("location").ifEmpty { "—" }}" +
            "\nDevice: ${ex.optString("model").ifEmpty { "—" }}\nLast seen: $last" +
            (if (ex.optBoolean("online")) "\n\n⚠ That board is ONLINE right now. Replacing will disconnect it." else "") +
            "\n\nIs this the same board being set up again?"
        AlertDialog.Builder(this).setTitle("Board ID already in use").setMessage(info)
            .setPositiveButton("Yes, same board") { _, _ ->
                if (this.pin.isNotEmpty()) { enroll(boardId, location, classId, replace = true, pin = this.pin); return@setPositiveButton }
                val pin = input("Handler PIN", type = InputType.TYPE_CLASS_NUMBER or InputType.TYPE_NUMBER_VARIATION_PASSWORD)
                AlertDialog.Builder(this).setTitle("Enter handler PIN to replace").setView(column(20).apply { addView(pin) })
                    .setPositiveButton("Replace") { _, _ -> enroll(boardId, location, classId, replace = true, pin = pin.text.toString()) }
                    .setNegativeButton("Cancel", null).show()
            }
            .setNegativeButton("No, use another ID", null).show()
    }

    private fun enroll(boardId: String, location: String, classId: Int?, replace: Boolean, pin: String?) {
        busy("Registering $boardId …")
        thread {
            try {
                val info = JSONObject().put("manufacturer", Build.MANUFACTURER).put("model", Build.MODEL)
                    .put("androidVersion", Build.VERSION.RELEASE).put("sdk", Build.VERSION.SDK_INT).put("agentVersion", BuildConfig.VERSION_NAME)
                val req = auth(JSONObject().put("boardId", boardId).put("location", location).put("brand", brand)
                    .put("replace", replace).put("info", info))
                if (classId != null) req.put("classId", classId)
                if (pin != null) req.put("pin", pin)
                val r = Net.post(server, "/api/agent/enroll", req)
                Prefs.serverUrl = server
                Prefs.uid = r.getString("uid")
                Prefs.key = r.getString("key")
                Prefs.boardId = r.optString("boardId", boardId)
                Prefs.location = location
                Prefs.className = classes.firstOrNull { it.id == classId }?.name ?: ""
                Prefs.pinHash = r.optString("pinHash")
                Prefs.contentVersion = ""
                runOnUiThread {
                    AgentService.start(this, restartLink = true)
                    step = Step.PERMS; render()
                }
            } catch (e: Exception) { runOnUiThread { render(); alert(friendly(e)) } }
        }
    }

    // ---------------------------------------------------------------- step 3: permissions

    private class Item(val title: String, val why: String, val ok: Boolean?, val required: Boolean, val action: () -> Unit, val label: String = "Grant")

    private fun renderPerms() {
        header(3, "Permissions", "Tap each button and switch the permission on, then come back here. ✓ means done.")
        val sdk = Build.VERSION.SDK_INT
        DnsVpnService.instance?.refreshFlags()
        val alwaysOnKnown = DnsVpnService.alwaysOn
        val lockdownOn = DnsVpnService.lockdown == true
        val items = mutableListOf(
            Item("App usage access", "See which apps are used and for how long.", Perms.usage(this), true, {
                open(Intent(Settings.ACTION_USAGE_ACCESS_SETTINGS), "Usage access")
            }),
            Item("Website filter", "Blocks the websites chosen by the school. Android will ask to allow a VPN connection: tap OK.",
                Perms.vpn(this) && DnsVpnService.running, true, {
                    val i = VpnService.prepare(this)
                    if (i == null) { DnsVpnService.start(this); render() } else try { startActivityForResult(i, REQ_VPN) } catch (e: Exception) { alert("This board blocked the VPN request: ${e.message}") }
                }),
            Item("Keep the filter always on",
                if (lockdownOn) "⚠ \"Block connections without VPN\" is ON. This cuts the board's internet. Open VPN settings and turn that one switch OFF (keep \"Always-on VPN\" on)."
                else "In the VPN settings, tap the ⚙ next to \"Gyan Smart Class\" and turn on \"Always-on VPN\". Leave \"Block connections without VPN\" OFF: it would cut the internet.",
                when {
                    Perms.deviceOwner(this) -> true
                    lockdownOn -> false
                    alwaysOnKnown != null -> alwaysOnKnown
                    manualAlwaysOn -> true
                    else -> null
                },
                lockdownOn, { openVpnSettings() }, if (lockdownOn) "Fix in VPN settings" else "Open VPN settings"),
            Item("File access", "Audit files opened from USB drives/storage and save class content where the board's apps can see it.", Perms.files(this), false, { requestFiles() }),
        )
        if (sdk >= 23) items += Item("Show over other apps", "Needed for \"Open now\" and messages from the school to appear on screen.", Perms.overlay(this), false, {
            open(Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION, Uri.parse("package:$packageName")), "Display over other apps")
        })
        if (sdk >= 33) items += Item("Notifications", "Shows the agent is running and school messages.", Perms.notifications(this), false, {
            if (Build.VERSION.SDK_INT >= 33) requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), REQ_PERM)
        })
        if (sdk >= 23) items += Item("Keep running", "Stops battery saving from closing the agent.", Perms.battery(this), true, {
            @Suppress("BatteryLife")
            open(Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:$packageName")), "Battery optimisation")
        })
        if (sdk >= 26 && !Perms.deviceOwner(this)) items += Item("Install school updates", "Lets the school update Gyan Smart Class remotely. Turn on \"Allow from this source\".",
            packageManager.canRequestPackageInstalls(), false, {
                open(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:$packageName")), "Install unknown apps")
            }, "Allow")
        items += Item("Uninstall protection", "Prevents removing the agent. Any attempt is reported to the school.", Perms.adminActive(this), false, {
            open(Intent(DevicePolicyManager.ACTION_ADD_DEVICE_ADMIN)
                .putExtra(DevicePolicyManager.EXTRA_DEVICE_ADMIN, Perms.admin(this))
                .putExtra(DevicePolicyManager.EXTRA_ADD_EXPLANATION, "Protects the school's board management from being removed."), "Device admin")
        }, "Turn on")

        val c = card()
        for (it in items) c.addView(permRow(it), lp(top = dp(4)))

        val dc = card()
        if (Perms.deviceOwner(this)) {
            dc.addView(text("✓ Device Owner mode active", 18f, Ui.OK, bold = true))
            dc.addView(text("The filter is locked on and the agent cannot be uninstalled.", 15f, Ui.MUTED), lp(top = dp(4)))
        } else {
            dc.addView(text("Optional: maximum protection", 18f, bold = true))
            dc.addView(text("For a filter nobody can switch off, run the laptop hardening script once (see the guide). Not required.", 15f, Ui.MUTED), lp(top = dp(4)))
        }

        val missing = items.filter { it.required && it.ok != true }
        val conn = text(if (AgentService.connected) "● Connected to the school server" else "○ Not connected yet", 16f, if (AgentService.connected) Ui.OK else Ui.WARN, bold = true)
        body.addView(conn, lp(top = dp(18)))
        body.addView(text("Board ${Prefs.boardId}${if (Prefs.className.isNotEmpty()) " · Class ${Prefs.className}" else ""}", 15f, Ui.MUTED))
        val btns = row()
        btns.addView(button("Test internet with filter", primary = false) { testConnection() }, lp(0, -2, 1f))
        btns.addView(View(this), LinearLayout.LayoutParams(dp(10), 1))
        btns.addView(button(if (missing.isEmpty()) "Finish" else "Finish (${missing.size} required left)") {
            if (missing.isNotEmpty()) {
                AlertDialog.Builder(this).setTitle("Some required items are missing")
                    .setMessage(missing.joinToString("\n") { "• " + it.title } + "\n\nThe board will report them as problems in the dashboard.")
                    .setPositiveButton("Finish anyway") { _, _ -> finishSetup() }.setNegativeButton("Go back", null).show()
            } else finishSetup()
        }, lp(0, -2, 1f))
        body.addView(btns, lp(top = dp(14)))
        body.addView(button("Register again (change Board ID / server)", primary = false) {
            AlertDialog.Builder(this).setMessage("Start enrollment again on this board? Its history on the server is kept if you use the same Board ID.")
                .setPositiveButton("Start again") { _, _ -> Prefs.clearEnrollment(); step = Step.CONNECT; render() }
                .setNegativeButton("Cancel", null).show()
        }, lp(top = dp(10)))
        body.removeCallbacks(autoRefresh)
        body.postDelayed(autoRefresh, 3000)
    }

    /** Re-check permissions every 3s while the list is visible (not while a dialog or Settings is on top). */
    private val autoRefresh = object : Runnable {
        override fun run() {
            if (step != Step.PERMS || isFinishing) return
            if (hasWindowFocus()) render() else body.postDelayed(this, 3000)
        }
    }

    private var manualAlwaysOn: Boolean
        get() = Prefs.getLong("manualAlwaysOn") == 1L
        set(v) = Prefs.putLong("manualAlwaysOn", if (v) 1L else 0L)

    private fun permRow(it: Item): View {
        val r = row().apply { setPadding(0, dp(10), 0, dp(10)) }
        val texts = column()
        val status = when (it.ok) { true -> "✓"; false -> if (it.required) "✗" else "–"; null -> "?" }
        val color = when (it.ok) { true -> Ui.OK; false -> if (it.required) Ui.BAD else Ui.WARN; null -> Ui.WARN }
        r.addView(text(status, 26f, color, bold = true).apply { gravity = Gravity.CENTER }, LinearLayout.LayoutParams(dp(44), -2))
        texts.addView(text(it.title + if (it.required) "" else "  (recommended)", 17f, bold = true))
        texts.addView(text(it.why, 14f, Ui.MUTED))
        r.addView(texts, lp(0, -2, 1f))
        if (it.ok != true) texts.addView(button(it.label, primary = it.required) { it.action() },
            LinearLayout.LayoutParams(-2, -2).apply { topMargin = dp(8) })
        if (it.ok == null && it.title.startsWith("Keep the filter")) {
            // Android < 10 can't tell us if always-on is set: let the handler confirm it.
            texts.addView(CheckBox(this).apply {
                text = "I turned on Always-on VPN"; isChecked = manualAlwaysOn
                setOnCheckedChangeListener { _, c -> manualAlwaysOn = c }
            })
        }
        return r
    }

    private fun open(i: Intent, what: String) {
        try { startActivity(i) } catch (_: Exception) {
            // Some panel vendors remove these screens; the generic app-settings page or the laptop script are the fallback.
            try {
                startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:$packageName")))
            } catch (_: Exception) {}
            alert("This board doesn't have the \"$what\" settings screen.\n\nUse the laptop setup script (adb) to grant it, or look for it under Settings → Apps → Gyan Smart Class.")
        }
    }

    private fun openVpnSettings() {
        try { startActivity(Intent("android.net.vpn.SETTINGS")) } catch (_: Exception) {
            try { startActivity(Intent(Settings.ACTION_WIRELESS_SETTINGS)) } catch (_: Exception) { alert("VPN settings not found on this board.") }
        }
    }

    private fun requestFiles() {
        when {
            Build.VERSION.SDK_INT >= 30 -> open(Intent(Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION, Uri.parse("package:$packageName")), "All files access")
            Build.VERSION.SDK_INT >= 23 -> requestPermissions(arrayOf(Manifest.permission.READ_EXTERNAL_STORAGE, Manifest.permission.WRITE_EXTERNAL_STORAGE), REQ_PERM)
        }
    }

    /** Checks the internet still works with the filter on (important after enabling "Block connections without VPN"). */
    private fun testConnection() {
        busy("Testing…")
        thread {
            val msg = try {
                val code = Net.get(Prefs.serverUrl + "/api/health")
                val web = try { Net.get("https://www.google.com/generate_204") } catch (_: Exception) { -1 }
                "School server: ${if (code == 200) "OK ✓" else "error $code"}\nInternet: ${if (web in 200..399) "OK ✓" else "NOT working ✗"}\nWeb filter: ${if (DnsVpnService.running) "on ✓" else "off ✗"}" +
                    (if (DnsVpnService.lockdown == true) "\n\n⚠ \"Block connections without VPN\" is ON: apps on this board have NO internet. Turn it off in VPN settings." else "")
            } catch (e: Exception) { friendly(e) }
            runOnUiThread { render(); AlertDialog.Builder(this).setTitle("Connection test").setMessage(msg).setPositiveButton("OK", null).show() }
        }
    }

    private fun finishSetup() {
        Prefs.setupComplete = true
        AgentService.start(this)
        step = Step.DONE; render()
    }

    // ---------------------------------------------------------------- done

    private fun renderDone() {
        body.addView(text("✓", 72f, Ui.OK, bold = true).apply { gravity = Gravity.CENTER }, lp(top = dp(40)))
        body.addView(text("Board ${Prefs.boardId} is ready", 28f, bold = true).apply { gravity = Gravity.CENTER })
        body.addView(text((if (Prefs.className.isNotEmpty()) "Class ${Prefs.className} · " else "") + (if (AgentService.connected) "connected" else "connecting…"),
            17f, Ui.MUTED).apply { gravity = Gravity.CENTER }, lp(top = dp(6)))
        body.addView(text("Teachers open lessons from the \"Gyan Smart Class\" icon.", 16f).apply { gravity = Gravity.CENTER }, lp(top = dp(20)))
        body.addView(button("Open Gyan Smart Class") {
            startActivity(Intent(this, ContentActivity::class.java)); finish()
        }, lp(top = dp(24)))
        body.addView(button("Back to permissions", primary = false) { step = Step.PERMS; render() }, lp(top = dp(10)))
    }

    // ---------------------------------------------------------------- misc

    private fun busy(msg: String) {
        body.removeAllViews()
        body.addView(text(msg, 20f, Ui.MUTED).apply { gravity = Gravity.CENTER }, lp(top = dp(80)))
    }

    private fun friendly(e: Exception): String = when {
        e is ApiException && e.code == 403 -> e.message ?: "Not allowed"
        e is ApiException -> e.message ?: "Server error"
        e is java.net.UnknownHostException -> "Can't find the server ($server). Check the Wi-Fi/network and the address."
        e is java.net.ConnectException || e is java.net.SocketTimeoutException -> "Can't reach the server. Is the board connected to the internet?"
        e is javax.net.ssl.SSLException -> "Secure connection failed. Check the board's date & time, and that the server has a valid HTTPS certificate."
        else -> e.message ?: e.javaClass.simpleName
    }

    @Deprecated("Deprecated in Java")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        when (requestCode) {
            REQ_VPN -> if (resultCode == RESULT_OK) DnsVpnService.start(this)
        }
        render()
        if (requestCode == REQ_VPN) body.postDelayed({ if (!isFinishing && step == Step.PERMS) render() }, 1500)
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        render()
    }

    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        when (step) {
            Step.BOARD -> { step = Step.CONNECT; render() }
            else -> @Suppress("DEPRECATION") super.onBackPressed()
        }
    }

    companion object {
        private const val REQ_VPN = 10
        private const val REQ_PERM = 11
    }
}
