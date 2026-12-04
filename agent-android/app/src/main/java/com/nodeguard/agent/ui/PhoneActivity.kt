package com.nodeguard.agent.ui

import android.app.Activity
import android.content.Context
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.Gravity
import android.view.View
import android.view.WindowManager
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import com.nodeguard.agent.core.ApiException
import com.nodeguard.agent.core.Net
import com.nodeguard.agent.ui.Ui.button
import com.nodeguard.agent.ui.Ui.column
import com.nodeguard.agent.ui.Ui.dp
import com.nodeguard.agent.ui.Ui.lp
import com.nodeguard.agent.ui.Ui.rounded
import com.nodeguard.agent.ui.Ui.row
import com.nodeguard.agent.ui.Ui.text
import org.json.JSONObject
import java.lang.ref.WeakReference

/**
 * "Upload from phone": shows a QR code (and a typed code) for a 10-minute session. The teacher scans it,
 * picks their name on the phone, uploads files into their own folder and can open them on this board.
 * The QR is drawn from the module grid the server sends, so the APK needs no QR library.
 */
class PhoneActivity : Activity() {

    private val h = Handler(Looper.getMainLooper())
    private lateinit var qr: QrView
    private lateinit var qrOverlay: TextView
    private lateinit var codeText: TextView
    private lateinit var linkText: TextView
    private lateinit var timer: TextView
    private lateinit var feed: LinearLayout
    private lateinit var newCode: TextView
    private var expiresAt = 0L
    private var loading = false

    private val tick = object : Runnable {
        override fun run() {
            val left = ((expiresAt - System.currentTimeMillis()) / 1000).toInt()
            if (expiresAt == 0L) return
            if (left <= 0) {
                timer.text = "This code has expired"
                timer.setTextColor(Ui.BAD)
                qrOverlay.text = "Expired\nTap “New code”"
                qrOverlay.visibility = View.VISIBLE
                return
            }
            timer.text = "Code works for %d:%02d more".format(left / 60, left % 60)
            timer.setTextColor(if (left < 60) Ui.WARN else Ui.MUTED)
            h.postDelayed(this, 1000)
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        current = WeakReference(this)

        val wide = resources.displayMetrics.widthPixels > resources.displayMetrics.heightPixels
        val root = column().apply { setBackgroundColor(Ui.BG) }

        // header
        val head = row().apply { setBackgroundColor(Ui.ACCENT); setPadding(dp(28), dp(18), dp(28), dp(18)) }
        head.addView(text("Upload from your phone", 28f, Color.WHITE, bold = true), lp(0, -2, 1f))
        head.addView(text("Done", 18f, Color.WHITE, bold = true).apply {
            gravity = Gravity.CENTER; minHeight = dp(48); setPadding(dp(22), 0, dp(22), 0)
            background = rounded(0x33FFFFFF, dp(24)); setOnClickListener { finish() }
        })
        root.addView(head)

        val body = LinearLayout(this).apply {
            orientation = if (wide) LinearLayout.HORIZONTAL else LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setPadding(dp(28), dp(24), dp(28), dp(24))
        }

        // QR card
        val side = (minOf(resources.displayMetrics.widthPixels, resources.displayMetrics.heightPixels) * (if (wide) 0.55 else 0.62)).toInt()
        val qrCard = FrameLayout(this).apply { background = rounded(Color.WHITE, dp(20), 0xFFE2E8F0.toInt()); elevation = dp(3).toFloat(); setPadding(dp(16), dp(16), dp(16), dp(16)) }
        qr = QrView(this)
        qrCard.addView(qr, FrameLayout.LayoutParams(side, side))
        qrOverlay = text("Getting a code…", 24f, Ui.INK, bold = true).apply {
            gravity = Gravity.CENTER; setBackgroundColor(0xE6FFFFFF.toInt()); setLineSpacing(0f, 1.2f)
        }
        qrCard.addView(qrOverlay, FrameLayout.LayoutParams(side, side))
        body.addView(qrCard, LinearLayout.LayoutParams(-2, -2).apply { if (wide) rightMargin = dp(40) else bottomMargin = dp(24) })

        // instructions
        val info = column()
        fun step(n: String, t: String) {
            val r = row().apply { setPadding(0, dp(8), 0, dp(8)) }
            r.addView(text(n, 20f, Ui.ACCENT, bold = true).apply { gravity = Gravity.CENTER; background = rounded(0xFFD5F5EF.toInt(), dp(22)) }, LinearLayout.LayoutParams(dp(44), dp(44)))
            r.addView(text(t, 21f, Ui.INK).apply { setPadding(dp(16), 0, 0, 0) }, lp(0, -2, 1f))
            info.addView(r)
        }
        // Upload notices go first so they are visible without scrolling.
        feed = column()
        info.addView(feed, lp())
        step("1", "Open the camera on your phone and point it at the QR code")
        step("2", "Choose your name (type it the first time)")
        step("3", "Upload files, then tap “Open on board”")

        val manual = column(18).apply { background = rounded(Color.WHITE, dp(16), 0xFFE2E8F0.toInt()) }
        manual.addView(text("No camera? On your phone, open", 17f, Ui.MUTED))
        linkText = text("", 20f, Ui.INK, bold = true)
        manual.addView(linkText, lp(top = dp(2)))
        manual.addView(text("and type this code:", 17f, Ui.MUTED), lp(top = dp(8)))
        codeText = text("— — — —", 40f, Ui.ACCENT, bold = true).apply { letterSpacing = 0.12f; typeface = android.graphics.Typeface.MONOSPACE; paint.isFakeBoldText = true }
        manual.addView(codeText)
        info.addView(manual, lp(top = dp(16)))

        timer = text("", 17f, Ui.MUTED)
        info.addView(timer, lp(top = dp(12)))

        newCode = button("New code", primary = false) { load() }
        info.addView(newCode, lp(-2, -2, top = dp(12)))


        body.addView(info, if (wide) LinearLayout.LayoutParams(0, -2, 1f) else lp())
        root.addView(ScrollView(this).apply { isFillViewport = true; addView(body) }, lp(h = 0, weight = 1f))
        setContentView(root)
        load()
    }

    private fun load() {
        if (loading) return
        loading = true
        h.removeCallbacks(tick)
        expiresAt = 0
        qrOverlay.text = "Getting a code…"; qrOverlay.setTextColor(Ui.INK); qrOverlay.visibility = View.VISIBLE
        timer.text = ""
        Thread {
            val result = try { Result.success(JSONObject(Net.agent("POST", "/api/agent/phone-session"))) } catch (e: Exception) { Result.failure(e) }
            h.post {
                loading = false
                if (isFinishing) return@post
                result.onSuccess { j ->
                    val q = j.getJSONObject("qr")
                    qr.set(q.getInt("size"), q.getString("bits"))
                    qrOverlay.visibility = View.GONE
                    val c = j.getString("code")
                    codeText.text = c.chunked(4).joinToString(" ")
                    linkText.text = j.optString("short")
                    expiresAt = System.currentTimeMillis() + j.optLong("ttlSec", 600) * 1000
                    h.post(tick)
                }.onFailure { e ->
                    qrOverlay.text = if (e is ApiException) e.message else "Can't reach the school server.\nCheck the internet and tap “New code”."
                    qrOverlay.setTextColor(Ui.BAD)
                }
            }
        }.start()
    }

    private fun onEvent(msg: JSONObject) {
        if (msg.optString("event") != "uploaded") return
        val line = text("✓  ${msg.optString("teacher")} uploaded ${msg.optString("name")}", 18f, Ui.OK, bold = true)
        line.setPadding(dp(14), dp(10), dp(14), dp(10))
        line.background = rounded(0xFFDCFCE7.toInt(), dp(10))
        feed.addView(line, 0, lp(top = dp(8)))
        while (feed.childCount > 4) feed.removeViewAt(feed.childCount - 1)
    }

    override fun onDestroy() {
        h.removeCallbacksAndMessages(null)
        if (current?.get() === this) current = null
        super.onDestroy()
    }

    companion object {
        @Volatile private var current: WeakReference<PhoneActivity>? = null
        fun onServerEvent(msg: JSONObject) { current?.get()?.takeIf { !it.isFinishing }?.onEvent(msg) }
    }

    /** Draws a QR module grid with the standard 4-module quiet zone. */
    private class QrView(ctx: Context) : View(ctx) {
        private var n = 0
        private var bits = ""
        private val paint = Paint().apply { color = Color.BLACK; isAntiAlias = false }
        init { contentDescription = "QR code for uploading from your phone" }
        fun set(size: Int, b: String) { n = size; bits = b; invalidate() }
        override fun onDraw(c: Canvas) {
            c.drawColor(Color.WHITE)
            if (n == 0) return
            val total = n + 8
            val cell = minOf(width, height).toFloat() / total
            val off = (minOf(width, height) - cell * total) / 2 + cell * 4
            for (y in 0 until n) for (x in 0 until n) {
                if (bits[y * n + x] == '1') c.drawRect(off + x * cell, off + y * cell, off + (x + 1) * cell + 0.5f, off + (y + 1) * cell + 0.5f, paint)
            }
        }
    }
}
