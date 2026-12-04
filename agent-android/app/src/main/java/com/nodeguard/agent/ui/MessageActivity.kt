package com.nodeguard.agent.ui

import android.app.Activity
import android.os.Build
import android.os.Bundle
import android.view.Gravity
import android.view.WindowManager
import com.nodeguard.agent.ui.Ui.button
import com.nodeguard.agent.ui.Ui.column
import com.nodeguard.agent.ui.Ui.dp
import com.nodeguard.agent.ui.Ui.lp
import com.nodeguard.agent.ui.Ui.text

/** Large on-screen message from the handler; closes itself after the chosen time. */
class MessageActivity : Activity() {

    private val close = Runnable { finish() }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (Build.VERSION.SDK_INT >= 27) { setShowWhenLocked(true); setTurnScreenOn(true) }
        @Suppress("DEPRECATION")
        window.addFlags(WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED or WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON or WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        setFinishOnTouchOutside(false)
        show()
    }

    override fun onNewIntent(intent: android.content.Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        show()
    }

    private fun show() {
        val box = column(36).apply { gravity = Gravity.CENTER_HORIZONTAL; minimumWidth = dp(560) }
        box.addView(text("Message from school", 18f, Ui.ACCENT, bold = true))
        box.addView(text(intent.getStringExtra("text") ?: "", 30f, Ui.INK, bold = true).apply { gravity = Gravity.CENTER }, lp(top = dp(16)))
        box.addView(button("OK") { finish() }, lp(top = dp(28)))
        setContentView(box)
        box.removeCallbacks(close)
        box.postDelayed(close, intent.getIntExtra("seconds", 30) * 1000L)
    }
}
