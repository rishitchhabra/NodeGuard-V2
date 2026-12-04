package com.nodeguard.agent.ui

import android.app.Activity
import android.graphics.Canvas
import android.content.Context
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
        data class Folder(val name: String, val path: String, val count: Int, val newCount: Int, val subject: Boolean = false) : Tile()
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
    private var shownPath: String? = null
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
            columnWidth = dp(176)
            stretchMode = GridView.STRETCH_COLUMN_WIDTH
            horizontalSpacing = dp(12); verticalSpacing = dp(20)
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
        if (path != shownPath) { shownPath = path; grid.post { grid.setSelection(0); grid.scrollTo(0, 0) } } // a new folder starts at the top
        empty.visibility = if (tiles.isEmpty()) View.VISIBLE else View.GONE
        empty.text = when {
            path == TEACHERS && teachers == null -> "Loading teachers' folders…"
            path.startsWith(TEACHERS) && teachersError != null -> "Can't load teachers' folders\n\n$teachersError"
            path == TEACHERS -> "No teacher has uploaded yet\n\nGo back and tap “Upload from phone”."
            else -> "Nothing here yet\n\nFiles the school sends to this folder appear here."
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
        // Subjects and folders come from the school's set-up, so they show even before any file arrives.
        for (d in cm.dirs) if (d.startsWith(prefix) && d.length > prefix.length) folders.getOrPut(d.removePrefix(prefix).substringBefore('/')) { mutableListOf() }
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
        val subjects = cm.dirs.filter { !it.contains('/') }.toSet()
        folders.keys.sortedWith(compareBy<String> { it.lowercase() }).forEach { name ->
            val list = folders.getValue(name)
            out += Tile.Folder(name, prefix + name, list.size, list.count { it.isNew }, subject = path.isEmpty() && name in subjects)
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
            // Like a desktop: a big icon with its name underneath, no card. The whole cell is the touch target.
            val box = column(10).apply {
                gravity = Gravity.CENTER_HORIZONTAL
                background = pressable(Color.TRANSPARENT, dp(16))
                minimumHeight = dp(196)
            }
            val (title, sub, isNew) = when (t) {
                is Tile.Folder -> Triple(t.name, if (t.count == 0) "Empty" else "${t.count} file${if (t.count == 1) "" else "s"}", t.newCount > 0 && t.path != NEW)
                is Tile.File -> Triple(t.e.name, sizeText(t.e.size), t.e.isNew)
                is Tile.Action -> Triple(t.name, t.sub, false)
                is Tile.Remote -> Triple(t.f.optString("name"), sizeText(t.f.optLong("size")), false)
            }
            val icon = when (t) {
                is Tile.Folder -> IconView(this@ContentActivity, IconView.FOLDER,
                    when { t.path == NEW -> 0xFFD97706.toInt(); t.path == TEACHERS -> 0xFF7C3AED.toInt(); t.subject -> colorFor(t.name); else -> 0xFFE8A915.toInt() },
                    when { t.path == NEW -> "★"; t.path == TEACHERS -> PERSON; t.subject -> t.name.take(1).uppercase(); else -> "" })
                is Tile.File -> IconView(this@ContentActivity, IconView.FILE, typeColor(t.e.name), ext(t.e.name))
                is Tile.Remote -> IconView(this@ContentActivity, IconView.FILE, typeColor(t.f.optString("name")), ext(t.f.optString("name")))
                is Tile.Action -> IconView(this@ContentActivity, IconView.ACTION, t.color, t.badge)
            }
            val iconWrap = FrameLayout(this@ContentActivity)
            iconWrap.addView(icon, FrameLayout.LayoutParams(dp(112), dp(100), Gravity.CENTER))
            if (isNew) iconWrap.addView(text("NEW", 12f, Color.WHITE, bold = true).apply {
                background = rounded(Ui.BAD, dp(8)); setPadding(dp(8), dp(2), dp(8), dp(2))
            }, FrameLayout.LayoutParams(-2, -2, Gravity.TOP or Gravity.END))
            box.addView(iconWrap, LinearLayout.LayoutParams(dp(132), dp(108)))
            box.addView(text(title, 17f, Ui.INK, bold = true).apply {
                gravity = Gravity.CENTER; maxLines = 2; ellipsize = TextUtils.TruncateAt.END
            }, lp(top = dp(6)))
            box.addView(text(sub, 14f, Ui.MUTED).apply { gravity = Gravity.CENTER })
            box.contentDescription = when (t) { is Tile.Folder -> "Folder $title, $sub"; is Tile.Action -> "$title. $sub"; else -> "File $title, $sub" } + if (isNew) ", new" else ""
            return box
        }
    }

    /** Draws a folder, a document with a folded corner, or a round action button, like icons on a desktop. */
    private class IconView(ctx: Context, val kind: Int, val color: Int, val label: String) : View(ctx) {
        private val p = android.graphics.Paint(android.graphics.Paint.ANTI_ALIAS_FLAG)
        private val r = android.graphics.RectF()
        private val path = android.graphics.Path()
        private fun darker(c: Int, f: Float) = Color.rgb((Color.red(c) * f).toInt(), (Color.green(c) * f).toInt(), (Color.blue(c) * f).toInt())
        override fun onDraw(c: Canvas) {
            val w = width.toFloat(); val h = height.toFloat(); val d = resources.displayMetrics.density
            when (kind) {
                FOLDER -> {
                    val top = h * 0.14f
                    p.color = darker(color, 0.82f)                                    // back + tab
                    r.set(w * 0.06f, top - h * 0.08f, w * 0.44f, top + h * 0.1f); c.drawRoundRect(r, 6 * d, 6 * d, p)
                    r.set(w * 0.06f, top, w * 0.94f, h * 0.92f); c.drawRoundRect(r, 8 * d, 8 * d, p)
                    p.color = color                                                    // front flap
                    r.set(w * 0.06f, top + h * 0.14f, w * 0.94f, h * 0.92f); c.drawRoundRect(r, 8 * d, 8 * d, p)
                    p.color = 0x22FFFFFF; r.set(w * 0.06f, top + h * 0.14f, w * 0.94f, top + h * 0.24f); c.drawRect(r, p)
                    if (label.isNotEmpty()) drawLabel(c, label, w / 2, top + h * 0.53f, if (label.length > 1) 26f else 30f)
                }
                FILE -> {
                    val l = w * 0.2f; val rt = w * 0.8f; val tp = h * 0.02f; val bt = h * 0.98f; val fold = w * 0.17f
                    path.reset(); path.moveTo(l + 6 * d, tp); path.lineTo(rt - fold, tp); path.lineTo(rt, tp + fold); path.lineTo(rt, bt - 6 * d)
                    path.quadTo(rt, bt, rt - 6 * d, bt); path.lineTo(l + 6 * d, bt); path.quadTo(l, bt, l, bt - 6 * d); path.lineTo(l, tp + 6 * d); path.quadTo(l, tp, l + 6 * d, tp); path.close()
                    p.color = 0x22000000; c.save(); c.translate(0f, 2 * d); c.drawPath(path, p); c.restore()  // soft shadow
                    p.color = Color.WHITE; c.drawPath(path, p)
                    p.style = android.graphics.Paint.Style.STROKE; p.strokeWidth = 1.2f * d; p.color = 0xFFCBD5E1.toInt(); c.drawPath(path, p); p.style = android.graphics.Paint.Style.FILL
                    path.reset(); path.moveTo(rt - fold, tp); path.lineTo(rt - fold, tp + fold); path.lineTo(rt, tp + fold); path.close()
                    p.color = 0xFFE2E8F0.toInt(); c.drawPath(path, p)                // folded corner
                    p.color = 0xFFE2E8F0.toInt()                                        // text lines
                    for (i in 0 until 3) { r.set(l + w * 0.1f, h * (0.24f + i * 0.1f), rt - w * (if (i == 2) 0.22f else 0.1f), h * (0.24f + i * 0.1f) + 3 * d); c.drawRoundRect(r, 2 * d, 2 * d, p) }
                    p.color = color; r.set(l - w * 0.06f, h * 0.6f, rt - w * 0.1f, h * 0.84f); c.drawRoundRect(r, 5 * d, 5 * d, p)  // type band
                    drawLabel(c, label, (l - w * 0.06f + rt - w * 0.1f) / 2, h * 0.72f, 15f)
                }
                else -> {
                    p.color = color; c.drawCircle(w / 2, h / 2, minOf(w, h) * 0.44f, p)
                    drawLabel(c, label, w / 2, h / 2, 36f)
                }
            }
        }
        private fun drawLabel(c: Canvas, s: String, cx: Float, cy: Float, sp: Float) {
            p.color = Color.WHITE
            if (s == PERSON) { // a simple white person: head + shoulders
                val u = sp * resources.displayMetrics.density / 2.4f
                c.drawCircle(cx, cy - u * 0.55f, u * 0.5f, p)
                r.set(cx - u * 0.95f, cy + u * 0.1f, cx + u * 0.95f, cy + u * 1.9f); c.drawArc(r, 180f, 180f, true, p)
                return
            }; p.textAlign = android.graphics.Paint.Align.CENTER
            p.typeface = android.graphics.Typeface.DEFAULT_BOLD; p.textSize = sp * resources.displayMetrics.scaledDensity
            c.drawText(s, cx, cy - (p.descent() + p.ascent()) / 2, p)
        }
        companion object { const val FOLDER = 0; const val FILE = 1; const val ACTION = 2 }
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
        private const val PERSON = "\u0001person"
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
