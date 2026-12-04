package com.nodeguard.agent.monitor

import android.os.Environment
import android.os.FileObserver
import java.io.File

/**
 * Best-effort file auditing on shared storage and USB drives using inotify (FileObserver).
 * Watches the common user folders two levels deep (capped) so it stays light.
 * Opens are de-duplicated and rate limited because viewers and the media scanner re-open files often.
 */
class FileWatcher(private val currentApp: () -> String?, private val report: (type: String, path: String, pkg: String?) -> Unit) {

    private val observers = HashMap<String, FileObserver>()
    private val recent = HashMap<String, Long>()
    private var windowStart = 0L
    private var windowCount = 0

    @Synchronized
    fun start() {
        val ext = Environment.getExternalStorageDirectory()
        watchDir(ext, depth = 0)
        for (name in FOLDERS) watchTree(File(ext, name), 2)
        for (vol in removableVolumes()) watchTree(vol, 2)
    }

    @Synchronized
    fun stop() {
        observers.values.forEach { it.stopWatching() }
        observers.clear()
    }

    /** USB drive inserted: start auditing it. */
    @Synchronized
    fun addVolume(path: String) = watchTree(File(path), 2)

    @Synchronized
    fun removeVolume(path: String) {
        val it = observers.entries.iterator()
        while (it.hasNext()) {
            val e = it.next()
            if (e.key.startsWith(path)) { e.value.stopWatching(); it.remove() }
        }
    }

    private fun watchTree(dir: File, depth: Int) {
        if (!dir.isDirectory || observers.size >= MAX_OBSERVERS) return
        watchDir(dir, depth)
        if (depth <= 0) return
        dir.listFiles()?.forEach { child ->
            if (child.isDirectory && !child.name.startsWith(".") && child.name != "Android") watchTree(child, depth - 1)
        }
    }

    @Suppress("DEPRECATION")
    private fun watchDir(dir: File, depth: Int) {
        val path = dir.absolutePath
        if (observers.containsKey(path) || observers.size >= MAX_OBSERVERS || !dir.canRead()) return
        val obs = object : FileObserver(path, MASK) {
            override fun onEvent(event: Int, name: String?) {
                if (name == null) return
                val isDir = event and IS_DIR != 0
                val full = "$path/$name"
                val type = when (event and ALL_EVENTS) {
                    OPEN -> if (isDir) null else "file_open"
                    CLOSE_WRITE -> "file_modify"
                    CREATE -> { if (isDir && depth > 0) synchronized(this@FileWatcher) { watchDir(File(full), depth - 1) }; if (isDir) null else "file_create" }
                    MOVED_TO -> "file_move"
                    DELETE -> if (isDir) null else "file_delete"
                    else -> null
                } ?: return
                onFileEvent(type, full)
            }
        }
        obs.startWatching()
        observers[path] = obs
    }

    @Synchronized
    private fun onFileEvent(type: String, path: String) {
        val name = path.substringAfterLast('/')
        if (name.startsWith(".") || name.endsWith(".part") || name.endsWith(".tmp") || name.startsWith("~")) return
        val now = System.currentTimeMillis()
        // Skip opens right after the file was written/created (media scanner, thumbnailers).
        if (type == "file_open") {
            val written = maxOf(recent["file_create|$path"] ?: 0, recent["file_modify|$path"] ?: 0)
            if (now - written < 15_000) return
        }
        val key = "$type|$path"
        val dedupe = if (type == "file_open" || type == "file_modify") 120_000 else 5_000
        if (now - (recent[key] ?: 0) < dedupe) return
        recent[key] = now
        if (recent.size > 2000) recent.entries.removeAll { now - it.value > 600_000 }
        // Hard cap: at most 120 file events per minute so a bulk copy can't flood the board or server.
        if (now - windowStart > 60_000) { windowStart = now; windowCount = 0 }
        if (++windowCount > 120) return
        report(type, path, currentApp())
    }

    companion object {
        private val FOLDERS = listOf("Download", "Documents", "DCIM", "Pictures", "Movies", "Music", "Recordings", "WhiteBoard", "Whiteboard")
        private const val MAX_OBSERVERS = 300
        private const val IS_DIR = 0x40000000
        private const val MASK = FileObserver.OPEN or FileObserver.CLOSE_WRITE or FileObserver.CREATE or FileObserver.DELETE or FileObserver.MOVED_TO

        /** USB drives / SD cards: /storage/XXXX-XXXX and common vendor mount points. */
        fun removableVolumes(): List<File> {
            val out = ArrayList<File>()
            File("/storage").listFiles()?.forEach { f ->
                if (f.isDirectory && f.name != "emulated" && f.name != "self" && f.canRead()) out += f
            }
            for (p in listOf("/mnt/usb_storage", "/mnt/usbhost", "/mnt/media_rw")) {
                File(p).listFiles()?.forEach { if (it.isDirectory && it.canRead()) out += it }
            }
            return out
        }
    }
}
