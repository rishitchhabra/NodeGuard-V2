package com.nodeguard.agent.content

import android.content.ContentProvider
import android.content.ContentValues
import android.content.Context
import android.database.Cursor
import android.database.MatrixCursor
import android.net.Uri
import android.os.ParcelFileDescriptor
import android.provider.OpenableColumns
import java.io.File
import java.io.FileNotFoundException

/**
 * Hands class content to viewer apps (PDF reader, WPS, video player) as content:// links.
 * A tiny replacement for androidx FileProvider so the agent needs no AndroidX libraries.
 * Read-only, and only files inside the content folders can be served.
 */
class FilesProvider : ContentProvider() {

    override fun onCreate() = true

    private fun fileFor(uri: Uri): File {
        val path = uri.getQueryParameter("p") ?: throw FileNotFoundException()
        val f = File(path).canonicalFile
        val ctx = context ?: throw FileNotFoundException()
        val roots = listOf(ContentManager.get(ctx).root, File(ctx.cacheDir, "opennow")).map { it.canonicalPath }
        if (roots.none { f.path.startsWith(it + File.separator) }) throw FileNotFoundException("outside content folder")
        if (!f.isFile) throw FileNotFoundException()
        return f
    }

    override fun openFile(uri: Uri, mode: String): ParcelFileDescriptor =
        ParcelFileDescriptor.open(fileFor(uri), ParcelFileDescriptor.MODE_READ_ONLY)

    override fun getType(uri: Uri): String = ContentManager.mimeOf(uri.lastPathSegment ?: "")

    override fun query(uri: Uri, projection: Array<out String>?, selection: String?, selectionArgs: Array<out String>?, sortOrder: String?): Cursor {
        val f = fileFor(uri)
        val cols = projection ?: arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE)
        val c = MatrixCursor(cols, 1)
        c.addRow(cols.map { col ->
            when (col) {
                OpenableColumns.DISPLAY_NAME -> f.name
                OpenableColumns.SIZE -> f.length()
                else -> null
            }
        })
        return c
    }

    override fun insert(uri: Uri, values: ContentValues?): Uri? = null
    override fun delete(uri: Uri, selection: String?, selectionArgs: Array<out String>?) = 0
    override fun update(uri: Uri, values: ContentValues?, selection: String?, selectionArgs: Array<out String>?) = 0

    companion object {
        fun uriFor(ctx: Context, f: File): Uri = Uri.Builder().scheme("content")
            .authority(ctx.packageName + ".files")
            .appendPath(f.name) // last segment = file name, so viewers show a sensible title / type
            .appendQueryParameter("p", f.absolutePath)
            .build()
    }
}
