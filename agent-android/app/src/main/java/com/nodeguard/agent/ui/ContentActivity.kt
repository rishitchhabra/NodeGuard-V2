package com.nodeguard.agent.ui

import android.app.Activity
import android.content.Intent
import android.graphics.Color
import android.os.Bundle
import android.text.TextUtils
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.widget.BaseAdapter
import android.widget.FrameLayout
import android.widget.GridView
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import com.nodeguard.agent.AgentService
import com.nodeguard.agent.content.ContentManager
import com.nodeguard.agent.content.ContentManager.Entry
import com.nodeguard.agent.core.Prefs
import com.nodeguard.agent.update.Updater
import com.nodeguard.agent.ui.Ui.button
import com.nodeguard.agent.ui.Ui.column
import com.nodeguard.agent.ui.Ui.dp
import com.nodeguard.agent.ui.Ui.lp
import com.nodeguard.agent.ui.Ui.rounded
import com.nodeguard.agent.ui.Ui.row
import com.nodeguard.agent.ui.Ui.text
import java.lang.ref.WeakReference

/**
 * "Gyan Smart Class": the teacher's screen. Big touch-friendly tiles, one per subject folder,
 * NEW badges on recent files, one tap opens a file in the board's own viewer. Works offline.
 * (Long-press the title to open the handler setup, PIN protected.)
 */
class ContentActivity : Activity() {

    private sealed class Tile {
        data class Folder(val name: String, val path: String, val count: Int, val newCount: Int) : Tile()
        data class File(val e: Entry) : Tile()
        /** A button-like tile (e.g. "Upload from phone"). */
        data class Action(val name: String, val sub: String, val badge: String, val color: Int, val run: () -> Unit) : Tile()
        /** A teacher's file that lives on the server; downloaded when opened. */
        data class Remote(val f: org.json.JSONObject, val teacher: String) : Tile()
    }

    private lateinit var grid: GridView
    private lateinit var subtitle: TextView
    private lateinit var status: TextView
    private lateinit var crumbs: LinearLayout
    private lateinit var empty: TextView
    private lateinit var back: TextView
    private lateinit var updateBar: LinearLayout
    private lateinit var updateText: TextView
    private lateinit var updateBtn: android.widget.Button
    private var path = ""
    private var tiles = listOf<Tile>()
    private val cm by lazy { ContentManager.get(this) }
    private val onChange: () -> Unit = { refresh() }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (!Prefs.enrolled) {
            startActivity(Intent(this, SetupActivity::class.java)); finish(); return
        }
        AgentService.start(this)
        current = WeakReference(this)
        path = savedInstanceState?.getString("path") ?: ""

        val root = column().apply { setBackgroundColor(Ui.BG) }
        // header
        val head = row().apply { setBackgroundColor(Ui.ACCENT); setPadding(dp(28), dp(18), dp(28), dp(18)) }
        head.addView(android.widget.ImageView(this).apply {
            setImageResource(com.nodeguard.agent.R.drawable.ic_launcher); contentDescription = null
        }, LinearLayout.LayoutParams(dp(60), dp(60)).apply { rightMargin = dp(16) })
        val titles = column()
        val title = text("Gyan Smart Class", 30f, Color.WHITE, bold = true)
        title.setOnLongClickListener { Ui.askPin(this, onOk = { startActivity(Intent(this, SetupActivity::class.java)) }); true }
        subtitle = text("", 17f, 0xFFCCFBF1.toInt())
        titles.addView(title); titles.addView(subtitle)
        head.addView(titles, lp(0, -2, 1f))
        status = text("", 15f, Color.WHITE, bold = true).apply { setPadding(dp(14), dp(7), dp(16), dp(7)) }
        head.addView(status)
        root.addView(head)

        // "Update ready" banner: shown only when Android needs someone to tap before installing a school update.
        updateBar = row().apply {
            setBackgroundColor(0xFFFEF3C7.toInt()); setPadding(dp(28), dp(12), dp(28), dp(12)); visibility = View.GONE
        }
        updateText = text("", 18f, 0xFF78350F.toInt(), bold = true)
        updateBar.addView(updateText, lp(0, -2, 1f))
        updateBtn = button("Install now") {
            if (Updater.job?.state == "needs_permission") Updater.openInstallPermission() else {
                updateText.text = "Installing… Gyan Smart Class restarts in about 30 seconds."
                updateBtn.isEnabled = false
                Updater.install(interactive = true)
            }
        }
        updateBar.addView(updateBtn, lp(-2, -2).apply { leftMargin = dp(16) })
        root.addView(updateBar)

        // Navigation bar: a big Back button (teachers may not know the system back gesture) + breadcrumbs.
        val nav = row().apply { setPadding(dp(20), dp(14), dp(24), dp(6)) }
        back = text("‹  Back", 19f, Ui.ACCENT, bold = true).apply {
            gravity = Gravity.CENTER
            minHeight = dp(52); minWidth = dp(120)
            setPadding(dp(18), 0, dp(22), 0)
            background = pressable(Color.WHITE, dp(12), 0xFFCBD5E1.toInt())
            contentDescription = "Back"
            setOnClickListener { goUp() }
        }
        nav.addView(back, lp(-2, -2).apply { rightMargin = dp(14) })
        crumbs = row()
        nav.addView(android.widget.HorizontalScrollView(this).apply { isHorizontalScrollBarEnabled = false; addView(crumbs) }, lp(0, -2, 1f))
        root.addView(nav)

        val frame = FrameLayout(this)
        grid = GridView(this).apply {
            numColumns = GridView.AUTO_FIT
            columnWidth = dp(210)
            stretchMode = GridView.STRETCH_COLUMN_WIDTH
            horizontalSpacing = dp(18); verticalSpacing = dp(18)
            setPadding(dp(24), dp(12), dp(24), dp(24)); clipToPadding = false
            adapter = TileAdapter()
            selector = android.graphics.drawable.ColorDrawable(Color.TRANSPARENT) // tiles draw their own press ripple
            setOnItemClickListener { _, _, pos, _ -> onTap(tiles[pos]) }
        }
        empty = text("", 20f, Ui.MUTED).apply { gravity = Gravity.CENTER; setPadding(dp(40), dp(100), dp(40), dp(40)); setLineSpacing(0f, 1.3f) }
        frame.addView(grid)
        frame.addView(empty, FrameLayout.LayoutParams(-1, -2))
        root.addView(frame, lp(h = 0, weight = 1f))
        setContentView(root)
    }

    override fun onResume() {
        super.onResume()
        loadTeachers()
        Updater.recheck() // came back from "Install unknown apps"
        synchronized(cm.listeners) { cm.listeners += onChange }
        refresh()
    }

    override fun onPause() {
        synchronized(cm.listeners) { cm.listeners -= onChange }
        super.onPause()
    }

    override fun onSaveInstanceState(out: Bundle) {
        super.onSaveInstanceState(out)
        out.putString("path", path)
    }

    private fun refresh() {
        if (!::grid.isInitialized) return
        subtitle.text = listOf(
            Prefs.className.takeIf { it.isNotEmpty() }?.let { "Class $it" },
            Prefs.location.takeIf { it.isNotEmpty() },
            "Board ${Prefs.boardId}").filterNotNull().joinToString("  ·  ")
        val online = AgentService.connected
        status.text = if (online) "●  Online" else "●  Offline · saved files still open"
        status.setTextColor(if (online) Color.WHITE else 0xFFFDE68A.toInt())
        status.background = rounded(if (online) 0x33FFFFFF else 0x40000000, dp(20))

        val up = Updater.job
        updateBar.visibility = if (up != null && up.state in setOf("waiting_tap", "needs_permission")) View.VISIBLE else View.GONE
        if (up != null) {
            updateBtn.isEnabled = true
            if (up.state == "needs_permission") {
                updateText.text = "A school update for Gyan Smart Class (${up.versionName}) is ready. Allow Gyan Smart Class to install updates, then come back."
                updateBtn.text = "Allow"
            } else {
                updateText.text = "A school update for Gyan Smart Class (${up.versionName}) is ready. It takes about 30 seconds."
                updateBtn.text = "Install now"
            }
        }

        val all = cm.list()
        tiles = when {
            path == NEW -> all.filter { it.isNew }.map { Tile.File(it) }
            path == TEACHERS -> teacherTiles()
            path.startsWith("$TEACHERS/") -> teacherFileTiles(path.substringAfter('/'))
            else -> buildTiles(all)
        }
        (grid.adapter as BaseAdapter).notifyDataSetChanged()
        empty.visibility = if (tiles.isEmpty()) View.VISIBLE else View.GONE
        empty.text = when {
            path == TEACHERS && teachers == null -> "Loading teachers' folders…"
            path.startsWith(TEACHERS) && teachersError != null -> "Can't load teachers' folders\n\n$teachersError"
            path == TEACHERS -> "No teacher has uploaded yet\n\nGo back and tap “Upload from phone”."
            else -> "This folder is empty"
        }
        back.visibility = if (path.isEmpty()) View.GONE else View.VISIBLE
        renderCrumbs()
    }

    // ---------------------------------------------------------------- teachers' folders (from the server)

    private fun teacherTiles(): List<Tile> = teachers.orEmpty().map { (t, files) ->
        Tile.Folder(t.optString("name"), "$TEACHERS/${t.optString("id")}", files.size, 0)
    }

    private fun teacherFileTiles(id: String): List<Tile> {
        val (t, files) = teachers?.firstOrNull { it.first.optString("id") == id } ?: return emptyList()
        return files.map { Tile.Remote(it, t.optString("name")) }
    }

    private fun loadTeachers() {
        Thread {
            val r = try {
                val arr = org.json.JSONArray(com.nodeguard.agent.core.Net.agent("GET", "/api/agent/teachers"))
                Result.success((0 until arr.length()).map { i ->
                    val t = arr.getJSONObject(i); val fa = t.getJSONArray("files")
                    t to (0 until fa.length()).map { fa.getJSONObject(it) }
                })
            } catch (e: Exception) { Result.failure(e) }
            AgentService.mainHandler.post {
                r.onSuccess { teachers = it; teachersError = null }.onFailure {
                    teachersError = if (AgentService.connected) (it.message ?: "Server error") else "The board is offline. Teachers' folders need the internet."
                }
                if (!isFinishing) refresh()
            }
        }.start()
    }

    private fun goUp() {
        path = if (path == NEW || !path.contains('/')) "" else path.substringBeforeLast('/')
        refresh()
    }

    /** Rounded background that darkens while pressed (touch feedback without AndroidX). */
    private fun pressable(fill: Int, radius: Int, stroke: Int = 0): android.graphics.drawable.Drawable {
        val shape = rounded(fill, radius, stroke)
        return android.graphics.drawable.RippleDrawable(android.content.res.ColorStateList.valueOf(0x220F766E), shape, rounded(Color.BLACK, radius))
    }

    private fun buildTiles(all: List<Entry>): List<Tile> {
        val folders = LinkedHashMap<String, MutableList<Entry>>()
        val files = ArrayList<Entry>()
        val prefix = if (path.isEmpty()) "" else "$path/"
        for (e in all) {
            when {
                e.folder == path -> files += e
                e.folder.startsWith(prefix) || path.isEmpty() && e.folder.isNotEmpty() -> {
                    val next = e.folder.removePrefix(prefix).substringBefore('/')
                    folders.getOrPut(next) { mutableListOf() } += e
                }
            }
        }
        val out = ArrayList<Tile>()
        if (path.isEmpty()) {
            out += Tile.Action("Upload from phone", "Scan a QR code", "↑", Ui.ACCENT) { startActivity(Intent(this, PhoneActivity::class.java)) }
            val n = all.count { it.isNew }
            if (n > 0) out += Tile.Folder("New", NEW, n, n)
            val tf = teachers?.sumOf { it.second.size } ?: 0
            out += Tile.Folder("Teachers", TEACHERS, tf, 0)
        }
        folders.keys.sortedBy { it.lowercase() }.forEach { name ->
            val list = folders.getValue(name)
            out += Tile.Folder(name, prefix + name, list.size, list.count { it.isNew })
        }
        files.sortedByDescending { it.assignedAt }.forEach { out += Tile.File(it) }
        return out
    }

    private fun renderCrumbs() {
        crumbs.removeAllViews()
        fun crumb(label: String, target: String?, last: Boolean) {
            val t = text(label, 20f, if (last) Ui.INK else Ui.ACCENT, bold = true)
            t.setPadding(dp(8), dp(12), dp(8), dp(12)) // 48dp+ touch height
            if (target != null && !last) t.setOnClickListener { path = target; refresh() }
            crumbs.addView(t)
            if (!last) crumbs.addView(text("›", 19f, Ui.MUTED))
        }
        (crumbs.parent as? android.widget.HorizontalScrollView)?.let { sv -> sv.post { sv.fullScroll(View.FOCUS_RIGHT) } }
        if (path.isEmpty()) { crumb("All subjects", null, true); return }
        crumb("All subjects", "", false)
        if (path == NEW) { crumb("New", null, true); return }
        if (path.startsWith(TEACHERS)) {
            val tid = path.substringAfter('/', "")
            crumb("Teachers", TEACHERS, tid.isEmpty())
            if (tid.isNotEmpty()) crumb(teachers?.firstOrNull { it.first.optString("id") == tid }?.first?.optString("name") ?: "…", null, true)
            return
        }
        val parts = path.split('/')
        parts.forEachIndexed { i, p -> crumb(p, parts.take(i + 1).joinToString("/"), i == parts.size - 1) }
    }

    private fun onTap(t: Tile) {
        when (t) {
            is Tile.Folder -> { path = t.path; if (t.path.startsWith(TEACHERS)) loadTeachers(); refresh() }
            is Tile.File -> if (!cm.open(t.e)) Toast.makeText(this, "No app on this board can open ${t.e.name}", Toast.LENGTH_LONG).show()
            is Tile.Action -> t.run()
            is Tile.Remote -> {
                Toast.makeText(this, "Opening ${t.f.optString("name")}…", Toast.LENGTH_SHORT).show()
                val payload = org.json.JSONObject(t.f.toString()).put("fileId", t.f.optInt("id")).put("how", "opened from Teachers / ${t.teacher}")
                cm.openRemote(payload) { ok, m ->
                    if (!ok) AgentService.mainHandler.post { Toast.makeText(this, "Couldn't open: $m", Toast.LENGTH_LONG).show() }
                }
            }
        }
    }

    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        if (path.isNotEmpty()) goUp() else @Suppress("DEPRECATION") super.onBackPressed()
    }

    override fun onDestroy() {
        if (current?.get() === this) current = null
        super.onDestroy()
    }

    // ---------------------------------------------------------------- tiles

    private inner class TileAdapter : BaseAdapter() {
        override fun getCount() = tiles.size
        override fun getItem(position: Int) = tiles[position]
        override fun getItemId(position: Int) = position.toLong()

        override fun getView(position: Int, convertView: View?, parent: ViewGroup?): View {
            val t = tiles[position]
            val box = column(16).apply {
                gravity = Gravity.CENTER_HORIZONTAL
                background = pressable(Color.WHITE, dp(18), 0xFFE2E8F0.toInt())
                minimumHeight = dp(210)
                elevation = dp(2).toFloat()
            }
            val (badge, color, title, sub, isNew) = when (t) {
                is Tile.Folder -> Quint(if (t.path == NEW) "★" else t.name.take(1).uppercase(), if (t.path == NEW) 0xFFD97706.toInt() else colorFor(t.name),
                    t.name, "${t.count} file${if (t.count == 1) "" else "s"}", t.newCount > 0 && t.path != NEW)
                is Tile.File -> Quint(ext(t.e.name), typeColor(t.e.name), t.e.name, sizeText(t.e.size), t.e.isNew)
                is Tile.Action -> Quint(t.badge, t.color, t.name, t.sub, false)
                is Tile.Remote -> Quint(ext(t.f.optString("name")), typeColor(t.f.optString("name")), t.f.optString("name"), sizeText(t.f.optLong("size")), false)
            }
            val icon = text(badge, if (badge.length > 2) 22f else 40f, Color.WHITE, bold = true).apply {
                gravity = Gravity.CENTER
                background = rounded(color, dp(if (t is Tile.Folder) 18 else 12))
            }
            val iconWrap = FrameLayout(this@ContentActivity)
            iconWrap.addView(icon, FrameLayout.LayoutParams(dp(96), dp(96), Gravity.CENTER))
            if (isNew) iconWrap.addView(text("NEW", 12f, Color.WHITE, bold = true).apply {
                background = rounded(Ui.BAD, dp(8)); setPadding(dp(8), dp(2), dp(8), dp(2))
            }, FrameLayout.LayoutParams(-2, -2, Gravity.TOP or Gravity.END))
            box.addView(iconWrap, LinearLayout.LayoutParams(dp(120), dp(104)))
            box.addView(text(title, 18f, Ui.INK, bold = true).apply {
                gravity = Gravity.CENTER; maxLines = 2; ellipsize = TextUtils.TruncateAt.END
            }, lp(top = dp(10)))
            box.addView(text(sub, 15f, Ui.MUTED).apply { gravity = Gravity.CENTER })
            box.contentDescription = when (t) { is Tile.Folder -> "Folder $title, $sub"; is Tile.Action -> "$title. $sub"; else -> "File $title, $sub" } + if (isNew) ", new" else ""
            return box
        }
    }

    private data class Quint(val a: String, val b: Int, val c: String, val d: String, val e: Boolean)

    private fun ext(name: String) = name.substringAfterLast('.', "FILE").uppercase().take(4)

    private fun typeColor(name: String): Int = when (name.substringAfterLast('.', "").lowercase()) {
        "pdf" -> 0xFFDC2626.toInt()
        "ppt", "pptx", "odp" -> 0xFFEA580C.toInt()
        "doc", "docx", "odt", "txt" -> 0xFF2563EB.toInt()
        "xls", "xlsx", "ods", "csv" -> 0xFF16A34A.toInt()
        "mp4", "mkv", "avi", "mov", "webm" -> 0xFF9333EA.toInt()
        "mp3", "wav", "m4a" -> 0xFFDB2777.toInt()
        "jpg", "jpeg", "png", "gif", "webp" -> 0xFF0891B2.toInt()
        else -> 0xFF475569.toInt()
    }

    private fun colorFor(s: String): Int {
        val palette = intArrayOf(0xFF0F766E.toInt(), 0xFF2563EB.toInt(), 0xFF9333EA.toInt(), 0xFFD97706.toInt(), 0xFFDB2777.toInt(), 0xFF4F46E5.toInt(), 0xFF65A30D.toInt())
        val h = s.lowercase().hashCode() % palette.size
        return palette[if (h < 0) h + palette.size else h]
    }

    private fun sizeText(b: Long) = when {
        b > 1L shl 30 -> "%.1f GB".format(b / 1073741824.0)
        b > 1L shl 20 -> "%.0f MB".format(b / 1048576.0)
        else -> "${maxOf(1L, b / 1024)} KB"
    }

    companion object {
        private const val NEW = "\u0000new"
        private const val TEACHERS = "\u0000teachers"
        /** Teachers and their files, as last fetched from the server. */
        @Volatile private var teachers: List<Pair<org.json.JSONObject, List<org.json.JSONObject>>>? = null
        @Volatile private var teachersError: String? = null

        /** A teacher uploaded from a phone: refresh the Teachers folders if the screen is open. */
        fun teachersChanged() {
            current?.get()?.takeIf { !it.isFinishing }?.loadTeachers()
        }
        @Volatile private var current: WeakReference<ContentActivity>? = null

        /** Called by the agent when connection / class / board name changes. */
        fun refreshAll() {
            AgentService.mainHandler.post { current?.get()?.takeIf { !it.isFinishing }?.refresh() }
        }
    }
}
