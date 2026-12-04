package com.nodeguard.agent.core

import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import org.json.JSONObject
import java.util.UUID

/**
 * Offline-safe queue of usage sessions and audit events.
 * Items are only deleted after the server acknowledges them, so nothing is lost while the board is offline.
 */
class Outbox private constructor(ctx: Context) : SQLiteOpenHelper(ctx, "outbox.db", null, 1) {

    override fun onCreate(db: SQLiteDatabase) {
        db.execSQL("CREATE TABLE q (uid TEXT PRIMARY KEY, kind TEXT NOT NULL, json TEXT NOT NULL, ts INTEGER NOT NULL)")
        db.execSQL("CREATE INDEX q_ts ON q(ts)")
    }

    override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) {}

    data class Item(val uid: String, val kind: String, val json: JSONObject)

    @Synchronized
    fun add(kind: String, json: JSONObject, uid: String = json.optString("uid", UUID.randomUUID().toString())) {
        json.put("uid", uid)
        writableDatabase.execSQL(
            "INSERT OR REPLACE INTO q(uid, kind, json, ts) VALUES(?, ?, ?, ?)",
            arrayOf(uid, kind, json.toString(), System.currentTimeMillis())
        )
        if (++adds % 200 == 0) trim()
    }

    /** Record an audit event, e.g. event("file_open", "/sdcard/Documents/a.pdf", "cn.wps.moffice_eng"). */
    fun event(type: String, detail: String? = null, pkg: String? = null, ts: Long = System.currentTimeMillis()) {
        val j = JSONObject().put("type", type).put("ts", ts)
        if (detail != null) j.put("detail", detail.take(1000))
        if (pkg != null) j.put("package", pkg)
        add(KIND_EVENT, j)
        listener?.invoke(type)
    }

    @Synchronized
    fun take(limit: Int): List<Item> {
        val out = ArrayList<Item>()
        readableDatabase.rawQuery("SELECT uid, kind, json FROM q ORDER BY ts LIMIT $limit", null).use { c ->
            while (c.moveToNext()) {
                try { out.add(Item(c.getString(0), c.getString(1), JSONObject(c.getString(2)))) } catch (_: Exception) {}
            }
        }
        return out
    }

    @Synchronized
    fun delete(uids: Collection<String>) {
        val db = writableDatabase
        db.beginTransaction()
        try {
            for (u in uids) db.execSQL("DELETE FROM q WHERE uid = ?", arrayOf(u))
            db.setTransactionSuccessful()
        } finally { db.endTransaction() }
    }

    @Synchronized
    fun count(): Int = readableDatabase.rawQuery("SELECT COUNT(*) FROM q", null).use { it.moveToFirst(); it.getInt(0) }

    /** Protect board storage if it stays offline for weeks: keep the newest MAX items. */
    private fun trim() {
        writableDatabase.execSQL("DELETE FROM q WHERE uid IN (SELECT uid FROM q ORDER BY ts DESC LIMIT -1 OFFSET $MAX)")
    }

    private var adds = 0

    companion object {
        const val KIND_EVENT = "e"
        const val KIND_SESSION = "s"
        private const val MAX = 50_000

        /** Called when an important event is queued (lets the service upload alerts right away). */
        @Volatile var listener: ((String) -> Unit)? = null

        @Volatile private var inst: Outbox? = null
        fun get(ctx: Context): Outbox = inst ?: synchronized(this) {
            inst ?: Outbox(ctx.applicationContext).also { inst = it }
        }
    }
}
