package com.nodeguard.agent.content

import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Environment
import android.os.StatFs
import android.util.Log
import android.webkit.MimeTypeMap
import com.nodeguard.agent.AgentService
import com.nodeguard.agent.core.Outbox
import com.nodeguard.agent.core.Perms
import com.nodeguard.agent.core.Prefs
import com.nodeguard.agent.core.Net
import okhttp3.Request
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.security.MessageDigest
import java.util.concurrent.Executors

/**
 * Keeps the board's "Class Content" folder in sync with what the handler assigned:
 * downloads new files (resumable, checksum-verified), deletes removed ones, and opens files for teachers.
 */
class ContentManager private constructor(private val ctx: Context) {

    data class Entry(
        val assignmentId: Int, val fileId: Int, val name: String, val folder: String, val size: Long,
        val sha256: String, val mime: String, val assignedAt: Long, val path: String,
        var state: String, var openedAt: Long = 0, var error: String? = null,
    ) {
        fun toJson(): JSONObject = JSONObject().put("assignmentId", assignmentId).put("fileId", fileId).put("name", name)
            .put("folder", folder).put("size", size).put("sha256", sha256).put("mime", mime).put("assignedAt", assignedAt)
            .put("path", path).put("state", state).put("openedAt", openedAt).put("error", error)

        val isNew: Boolean get() = openedAt == 0L && System.currentTimeMillis() - assignedAt < 3 * 86_400_000L
    }

    private val exec = Executors.newSingleThreadExecutor()
    private val entries = LinkedHashMap<Int, Entry>()
    private val manifest = File(ctx.filesDir, "content.json")
    @Volatile private var pending: Pair<JSONArray, String>? = null

    /** UI listeners (Class Content screen) get notified when the library changes. */
    val listeners = mutableSetOf<() -> Unit>()

    var reporter: ((JSONArray) -> Unit)? = null
    var applied: ((String) -> Unit)? = null

    init { load() }

    val root: File
        get() {
            // Public Documents/ClassContent when allowed (board's own whiteboard/file manager can see it),
            // otherwise the app's private external folder (still opens fine from the Class Content app).
            val pub = File(Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOCUMENTS), "ClassContent")
            if (Perms.files(ctx) && (pub.isDirectory || pub.mkdirs())) return pub
            return File(ctx.getExternalFilesDir(null) ?: ctx.filesDir, "ClassContent").apply { mkdirs() }
        }

    @Synchronized
    fun list(): List<Entry> = entries.values.filter { it.state == "ready" }.sortedByDescending { it.assignedAt }

    /** The folder structure the school set up for this board's section: "Mathematics", "Mathematics/Chapter 3"… */
    @Volatile var dirs: List<String> = loadDirs()
        private set
    private val dirsFile get() = File(ctx.filesDir, "dirs.json")
    fun setDirs(arr: JSONArray) {
        val list = (0 until arr.length()).map { arr.getString(it) }
        if (list == dirs) return
        dirs = list
        try { dirsFile.writeText(arr.toString()) } catch (_: Exception) {}
        notifyUi()
    }
    private fun loadDirs(): List<String> = try {
        val f = File(ctx.filesDir, "dirs.json")
        if (f.exists()) JSONArray(f.readText()).let { a -> (0 until a.length()).map { a.getString(it) } } else emptyList()
    } catch (_: Exception) { emptyList() }

    /** Server pushed a new content list. Work is queued so only the latest list is processed. */
    fun apply(items: JSONArray, version: String) {
        pending = items to version
        exec.execute { drain() }
    }

    /** Retry failed downloads (called periodically / on reconnect). */
    fun retry() {
        if (entries.values.any { it.state != "ready" }) exec.execute { drain(force = true) }
    }

    private var lastItems: Pair<JSONArray, String>? = null

    private fun drain(force: Boolean = false) {
        val job = pending ?: if (force) lastItems else null
        pending = null
        if (job == null) return
        lastItems = job
        val (items, version) = job
        try {
            sync(items)
            if (entries.values.all { it.state == "ready" }) {
                Prefs.contentVersion = version
                applied?.invoke(version)
            }
        } catch (e: Exception) {
            Log.w(TAG, "sync failed", e)
        }
    }

    private fun sync(items: JSONArray) {
        val wanted = LinkedHashMap<Int, JSONObject>()
        for (i in 0 until items.length()) items.optJSONObject(i)?.let { wanted[it.getInt("assignmentId")] = it }

        // 1) remove what the handler took away
        val removed = synchronized(this) { entries.keys.filter { it !in wanted.keys } }
        for (id in removed) {
            val e = synchronized(this) { entries.remove(id) } ?: continue
            val stillUsed = synchronized(this) { entries.values.any { it.path == e.path } }
            if (!stillUsed) { File(e.path).delete(); File(e.path + ".part").delete(); pruneEmptyDirs(File(e.path).parentFile) }
        }
        if (removed.isNotEmpty()) { save(); notifyUi() }

        // 2) download what is new or changed
        for ((id, it) in wanted) {
            val existing = synchronized(this) { entries[id] }
            if (existing != null && existing.state == "ready" && existing.sha256 == it.getString("sha256") && File(existing.path).exists()) continue
            val folder = it.optString("folder", "")
            val name = safeName(it.getString("name"))
            val dir = if (folder.isEmpty()) root else File(root, folder)
            val e = Entry(id, it.getInt("fileId"), name, folder, it.getLong("size"), it.getString("sha256"),
                it.optString("mime", mimeOf(name)), it.optLong("assignedAt", System.currentTimeMillis()),
                uniquePath(dir, name, it.getString("sha256")).absolutePath, "downloading", existing?.openedAt ?: 0)
            synchronized(this) { entries[id] = e }
            download(e)
            save()
            notifyUi()
            if (e.state == "ready" && it.optBoolean("openOnArrival")) open(e)
        }
    }

    private fun download(e: Entry) {
        val dest = File(e.path)
        // Same file already on the board (e.g. sent to both class and board)? Reuse it.
        if (dest.exists() && dest.length() == e.size && sha256(dest) == e.sha256) {
            e.state = "ready"; report(e, 100); return
        }
        dest.parentFile?.mkdirs()
        val part = File(e.path + ".part")
        val free = try { StatFs(dest.parentFile!!.absolutePath).availableBytes } catch (_: Exception) { Long.MAX_VALUE }
        if (free < e.size - part.length() + 50L * 1024 * 1024) {
            fail(e, "Not enough storage on the board"); return
        }
        report(e, (part.length() * 100 / maxOf(1L, e.size)).toInt())
        try {
            fetch(e.fileId, part, e.size) { pct -> report(e, pct) }
            if (sha256(part) != e.sha256) { part.delete(); fail(e, "File was damaged in transfer, will retry"); return }
            if (dest.exists()) dest.delete()
            if (!part.renameTo(dest)) throw IOException("Could not save file")
            e.state = "ready"; e.error = null
            report(e, 100)
            Outbox.get(ctx).event("content_ready", "${e.folder}/${e.name}".trimStart('/'))
        } catch (ex: Exception) {
            fail(e, ex.message ?: "Download failed")
        }
    }

    /** Resumable download with Range requests; reports progress in 5% steps. */
    fun fetch(fileId: Int, part: File, size: Long, progress: (Int) -> Unit) {
        val have = if (part.exists()) part.length() else 0L
        if (have >= size && size > 0) return
        val req = Request.Builder().url("${Prefs.serverUrl}/api/agent/files/$fileId")
            .header("Authorization", Prefs.authHeader)
            .apply { if (have > 0) header("Range", "bytes=$have-") }
            .build()
        Net.http.newCall(req).execute().use { res ->
            if (res.code == 416) return
            if (!res.isSuccessful) throw IOException("Server returned ${res.code}")
            val append = res.code == 206
            var done = if (append) have else 0L
            var lastPct = -5
            FileOutputStream(part, append).use { out ->
                val input = res.body!!.byteStream()
                val buf = ByteArray(64 * 1024)
                while (true) {
                    val n = input.read(buf)
                    if (n < 0) break
                    out.write(buf, 0, n)
                    done += n
                    val pct = (done * 100 / maxOf(1L, size)).toInt()
                    if (pct >= lastPct + 5) { lastPct = pct; progress(pct) }
                }
            }
        }
    }

    private fun fail(e: Entry, msg: String) {
        e.state = "failed"; e.error = msg
        report(e, 0)
    }

    private fun report(e: Entry, pct: Int) {
        val item = JSONObject().put("assignmentId", e.assignmentId).put("state", e.state).put("progress", pct)
        if (e.error != null) item.put("error", e.error)
        reporter?.invoke(JSONArray().put(item))
    }

    /** Send the status of everything (after reconnecting). */
    fun reportAll() {
        val arr = JSONArray()
        synchronized(this) {
            entries.values.forEach { arr.put(JSONObject().put("assignmentId", it.assignmentId).put("state", it.state)
                .put("progress", if (it.state == "ready") 100 else 0).put("error", it.error)) }
        }
        if (arr.length() > 0) reporter?.invoke(arr)
    }

    // ------------------------------------------------------------------ opening

    /** Teacher tapped a tile (or handler used "open now"). */
    fun open(e: Entry, byHandler: Boolean = false): Boolean {
        val ok = openFile(File(e.path), e.mime)
        if (ok) {
            if (!byHandler) synchronized(this) { e.openedAt = System.currentTimeMillis() }
            save(); notifyUi()
            val what = "${e.folder}/${e.name}".trimStart('/')
            if (byHandler) Outbox.get(ctx).event("content_opened", "$what (opened by handler)")
            else Outbox.get(ctx).event("content_opened", what, ctx.packageName)
        }
        return ok
    }

    /** "Open now" command: use the local copy, or download it to a temp folder first. Runs off the main thread. */
    fun openRemote(payload: JSONObject, done: (Boolean, String) -> Unit) {
        exec.execute {
            val fileId = payload.optInt("fileId")
            val local = synchronized(this) { entries.values.firstOrNull { it.fileId == fileId && it.state == "ready" } }
            if (local != null) { done(open(local, byHandler = true), local.name); return@execute }
            val name = safeName(payload.optString("name", "file"))
            val dir = File(ctx.cacheDir, "opennow").apply { mkdirs() }
            dir.listFiles()?.forEach { if (System.currentTimeMillis() - it.lastModified() > 86_400_000L) it.delete() }
            val f = File(dir, name)
            try {
                if (!(f.exists() && f.length() == payload.optLong("size"))) {
                    val part = File(dir, "$name.part")
                    fetch(fileId, part, payload.optLong("size")) {}
                    if (sha256(part) != payload.optString("sha256")) { part.delete(); done(false, "checksum mismatch"); return@execute }
                    part.renameTo(f)
                }
                val ok = openFile(f, payload.optString("mime", mimeOf(name)))
                val by = payload.optString("by")
                val how = payload.optString("how").ifEmpty { if (by.isNotEmpty()) "opened from phone by $by" else "opened by handler" }
                if (ok) Outbox.get(ctx).event("content_opened", "$name ($how)")
                done(ok, if (ok) "opened $name" else "no app on the board can open $name")
            } catch (ex: Exception) {
                done(false, ex.message ?: "download failed")
            }
        }
    }

    private fun openFile(f: File, mime: String): Boolean {
        if (!f.exists()) return false
        val uri = FilesProvider.uriFor(ctx, f)
        val intent = Intent(Intent.ACTION_VIEW).setDataAndType(uri, mime.ifEmpty { "*/*" })
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_GRANT_READ_URI_PERMISSION)
        return try {
            ctx.startActivity(intent); true
        } catch (_: ActivityNotFoundException) {
            // Some viewers register only for */* : let Android show a chooser.
            try {
                ctx.startActivity(Intent.createChooser(intent, "Open with").addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)); true
            } catch (_: Exception) { false }
        } catch (ex: Exception) {
            Log.w(TAG, "open failed: ${ex.message}"); false
        }
    }

    // ------------------------------------------------------------------ helpers

    private fun notifyUi() {
        val ls = synchronized(listeners) { listeners.toList() }
        AgentService.mainHandler.post { ls.forEach { it() } }
    }

    private fun uniquePath(dir: File, name: String, sha: String): File {
        var f = File(dir, name)
        var n = 2
        // Another assignment already uses this name with different content -> "name (2).pdf"
        while (synchronized(this) { entries.values.any { it.path == f.absolutePath && it.sha256 != sha } }) {
            f = File(dir, name.substringBeforeLast('.', name) + " ($n)" + (if ('.' in name) "." + name.substringAfterLast('.') else ""))
            n++
        }
        return f
    }

    private fun pruneEmptyDirs(dir: File?) {
        var d = dir
        val r = root.absolutePath
        while (d != null && d.absolutePath.startsWith(r) && d.absolutePath != r && (d.list()?.isEmpty() == true)) {
            d.delete(); d = d.parentFile
        }
    }

    @Synchronized
    private fun save() {
        val arr = JSONArray()
        entries.values.forEach { arr.put(it.toJson()) }
        val tmp = File(manifest.path + ".tmp")
        tmp.writeText(arr.toString())
        tmp.renameTo(manifest)
    }

    @Synchronized
    private fun load() {
        try {
            if (!manifest.exists()) return
            val arr = JSONArray(manifest.readText())
            for (i in 0 until arr.length()) {
                val j = arr.getJSONObject(i)
                val e = Entry(j.getInt("assignmentId"), j.getInt("fileId"), j.getString("name"), j.optString("folder"),
                    j.getLong("size"), j.getString("sha256"), j.optString("mime"), j.optLong("assignedAt"), j.getString("path"),
                    j.optString("state"), j.optLong("openedAt"), j.optString("error").takeIf { it.isNotEmpty() && it != "null" })
                if (e.state == "downloading") e.state = "failed"
                entries[e.assignmentId] = e
            }
        } catch (ex: Exception) { Log.w(TAG, "manifest load failed", ex) }
    }

    companion object {
        private const val TAG = "NG.Content"
        @Volatile private var inst: ContentManager? = null
        fun get(ctx: Context): ContentManager = inst ?: synchronized(this) {
            inst ?: ContentManager(ctx.applicationContext).also { inst = it }
        }

        fun safeName(n: String) = n.replace(Regex("[\\\\/:*?\"<>|\\x00-\\x1f]"), "_").trim().ifEmpty { "file" }.take(180)

        fun mimeOf(name: String): String =
            MimeTypeMap.getSingleton().getMimeTypeFromExtension(name.substringAfterLast('.', "").lowercase()) ?: "application/octet-stream"

        fun sha256(f: File): String {
            val md = MessageDigest.getInstance("SHA-256")
            f.inputStream().use { s ->
                val buf = ByteArray(256 * 1024)
                while (true) { val n = s.read(buf); if (n < 0) break; md.update(buf, 0, n) }
            }
            return md.digest().joinToString("") { "%02x".format(it) }
        }

        val isLegacy = Build.VERSION.SDK_INT < 29
    }
}
