package com.nodeguard.agent.ui

import android.app.Activity
import android.app.AlertDialog
import android.content.Context
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.text.InputType
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.TextView
import com.nodeguard.agent.core.Outbox
import com.nodeguard.agent.core.Prefs

/** Tiny view helpers: the UI is built in code to keep the APK small and free of extra libraries. */
object Ui {
    const val ACCENT = 0xFF0F766E.toInt()
    const val INK = 0xFF14202B.toInt()
    const val MUTED = 0xFF64748B.toInt()
    const val BG = 0xFFF4F6F8.toInt()
    const val OK = 0xFF15803D.toInt()
    const val BAD = 0xFFB91C1C.toInt()
    const val WARN = 0xFFB45309.toInt()

    fun Context.dp(v: Int) = TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v.toFloat(), resources.displayMetrics).toInt()

    fun Context.text(s: CharSequence, size: Float = 16f, color: Int = INK, bold: Boolean = false) = TextView(this).apply {
        text = s; textSize = size; setTextColor(color)
        if (bold) typeface = Typeface.DEFAULT_BOLD
    }

    fun Context.button(label: String, primary: Boolean = true, onClick: () -> Unit) = Button(this).apply {
        text = label; isAllCaps = false; textSize = 16f
        setTextColor(if (primary) Color.WHITE else ACCENT)
        // Ripple gives visible press feedback; 48dp minimum height for touch.
        background = android.graphics.drawable.RippleDrawable(
            android.content.res.ColorStateList.valueOf(if (primary) 0x40FFFFFF else 0x220F766E),
            rounded(if (primary) ACCENT else Color.WHITE, dp(10), if (primary) 0 else ACCENT), null)
        minHeight = dp(48); minimumHeight = dp(48)
        stateListAnimator = null
        setPadding(dp(20), dp(10), dp(20), dp(10))
        setOnClickListener { onClick() }
    }

    fun Context.input(hint: String, value: String = "", type: Int = InputType.TYPE_CLASS_TEXT) = EditText(this).apply {
        this.hint = hint; setText(value); setSingleLine(); inputType = type; textSize = 18f  // setSingleLine() first: it would undo password masking
        background = rounded(Color.WHITE, dp(8), 0xFFCBD5E1.toInt())
        setPadding(dp(14), dp(12), dp(14), dp(12))
    }

    fun Context.rounded(fill: Int, radius: Int, stroke: Int = 0) = GradientDrawable().apply {
        setColor(fill); cornerRadius = radius.toFloat()
        if (stroke != 0) setStroke(dp(1), stroke)
    }

    fun Context.column(pad: Int = 0) = LinearLayout(this).apply {
        orientation = LinearLayout.VERTICAL
        setPadding(dp(pad), dp(pad), dp(pad), dp(pad))
    }

    fun Context.row() = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL }

    fun lp(w: Int = ViewGroup.LayoutParams.MATCH_PARENT, h: Int = ViewGroup.LayoutParams.WRAP_CONTENT, weight: Float = 0f, top: Int = 0) =
        LinearLayout.LayoutParams(w, h, weight).apply { topMargin = top }

    fun View.margins(ctx: Context, top: Int = 0, bottom: Int = 0): View {
        (layoutParams as? ViewGroup.MarginLayoutParams)?.let { it.topMargin = ctx.dp(top); it.bottomMargin = ctx.dp(bottom) }
        return this
    }

    /** Ask for the handler PIN. Teachers and students cannot get into setup without it. */
    fun askPin(act: Activity, title: String = "Handler PIN", onOk: () -> Unit, onCancel: () -> Unit = {}) {
        val field = act.input("PIN", type = InputType.TYPE_CLASS_NUMBER or InputType.TYPE_NUMBER_VARIATION_PASSWORD)
        val box = act.column(20).apply { addView(field) }
        AlertDialog.Builder(act).setTitle(title).setView(box)
            .setPositiveButton("Unlock") { _, _ ->
                if (Prefs.checkPin(field.text.toString())) {
                    Outbox.get(act).event("setup_opened", "Setup opened with handler PIN")
                    onOk()
                } else {
                    Outbox.get(act).event("agent_tamper", "Wrong PIN entered on setup screen")
                    AlertDialog.Builder(act).setMessage("Wrong PIN").setPositiveButton("OK") { _, _ -> onCancel() }.setCancelable(false).show()
                }
            }
            .setNegativeButton("Cancel") { _, _ -> onCancel() }
            .setOnCancelListener { onCancel() }
            .show()
    }
}
