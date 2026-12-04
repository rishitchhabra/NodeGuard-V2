package com.nodeguard.agent.core

import android.content.Context
import android.content.SharedPreferences
import java.security.MessageDigest

/** Small persistent settings. Large data (policy, content manifest, event queue) live in their own files. */
object Prefs {
    private lateinit var p: SharedPreferences

    fun init(ctx: Context) {
        p = ctx.getSharedPreferences("nodeguard", Context.MODE_PRIVATE)
    }

    var serverUrl: String
        get() = p.getString("server", "") ?: ""
        set(v) = p.edit().putString("server", v.trimEnd('/')).apply()

    var enrollCode: String
        get() = p.getString("enrollCode", "") ?: ""
        set(v) = p.edit().putString("enrollCode", v).apply()

    var uid: String
        get() = p.getString("uid", "") ?: ""
        set(v) = p.edit().putString("uid", v).apply()

    var key: String
        get() = p.getString("key", "") ?: ""
        set(v) = p.edit().putString("key", v).apply()

    var boardId: String
        get() = p.getString("boardId", "") ?: ""
        set(v) = p.edit().putString("boardId", v).apply()

    var className: String
        get() = p.getString("className", "") ?: ""
        set(v) = p.edit().putString("className", v).apply()

    var location: String
        get() = p.getString("location", "") ?: ""
        set(v) = p.edit().putString("location", v).apply()

    var pinHash: String
        get() = p.getString("pinHash", "") ?: ""
        set(v) = p.edit().putString("pinHash", v).apply()

    var uploadIntervalSec: Int
        get() = p.getInt("uploadInterval", 300)
        set(v) = p.edit().putInt("uploadInterval", v.coerceIn(30, 3600)).apply()

    var contentVersion: String
        get() = p.getString("contentVersion", "") ?: ""
        set(v) = p.edit().putString("contentVersion", v).apply()

    var setupComplete: Boolean
        get() = p.getBoolean("setupComplete", false)
        set(v) = p.edit().putBoolean("setupComplete", v).apply()

    val enrolled: Boolean get() = uid.isNotEmpty() && key.isNotEmpty() && serverUrl.isNotEmpty()

    val authHeader: String get() = "Board $uid:$key"

    // Usage tracker state
    fun getLong(k: String, def: Long = 0L) = p.getLong(k, def)
    fun putLong(k: String, v: Long) = p.edit().putLong(k, v).apply()
    fun getStr(k: String) = p.getString(k, null)
    fun putStr(k: String, v: String?) = p.edit().putString(k, v).apply()

    fun checkPin(pin: String): Boolean = pinHash.isNotEmpty() && sha256(pin) == pinHash

    fun clearEnrollment() {
        p.edit().remove("uid").remove("key").remove("setupComplete").remove("contentVersion").apply()
    }
}

fun sha256(s: String): String =
    MessageDigest.getInstance("SHA-256").digest(s.toByteArray()).joinToString("") { "%02x".format(it) }
