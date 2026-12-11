package dev.centinela.pantalla

import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.text.InputType
import android.view.Gravity
import android.view.inputmethod.EditorInfo
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.TextView
import kotlin.math.roundToInt

object LiveList {
    private var binding = false

    fun bind(
        parent: LinearLayout,
        rows: List<TapeRow>,
        pendingSymbol: String?,
        pendingLevel: Double?,
        emptyText: String,
        onLevel: (String, String) -> Unit,
        onRemove: (String) -> Unit,
    ) {
        binding = true
        parent.removeAllViews()
        val shown = rows.toMutableList()
        if (pendingSymbol != null && pendingLevel != null && shown.none { it.symbol == pendingSymbol }) {
            shown += TapeRow(
                symbol = pendingSymbol,
                price = "",
                change = "",
                volume = "",
                macro = "",
                signal = "",
                t0 = 0,
                t1 = 0,
                level = pendingLevel ?: 0.0,
                slot = IntArray(0),
                px = DoubleArray(0),
                vl = DoubleArray(0),
                va = DoubleArray(0),
            )
        }
        if (shown.isEmpty()) {
            parent.addView(label(parent, emptyText, 15f, 0xFF9AA392.toInt(), false))
            binding = false
            return
        }
        for (row in shown) {
            parent.addView(rowView(parent, row, row.symbol == pendingSymbol, onLevel, onRemove))
        }
        binding = false
    }

    private fun rowView(
        parent: LinearLayout,
        row: TapeRow,
        pending: Boolean,
        onLevel: (String, String) -> Unit,
        onRemove: (String) -> Unit,
    ): LinearLayout {
        val d = parent.resources.displayMetrics.density
        fun px(v: Int) = (v * d).roundToInt()
        val box = LinearLayout(parent.context).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(px(12), px(4), px(8), px(4))
            background = GradientDrawable().apply {
                setColor(0xFF1C2118.toInt())
                cornerRadius = px(10).toFloat()
            }
        }
        box.addView(label(parent, row.symbol, 16f, 0xFFF2F0E6.toInt(), true))
        val draft = if (pending) pendingLevel else null
        val priceText = when {
            draft != null && draft > 0.0 -> trimLevel(draft)
            draft != null -> ""
            row.level > 0.0 -> trimLevel(row.level)
            else -> ""
        }
        val price = EditText(parent.context).apply {
            setText(priceText)
            hint = "Precio"
            setHintTextColor(0xFF9AA392.toInt())
            setTextColor(0xFFF2F0E6.toInt())
            textSize = 15f
            inputType = InputType.TYPE_CLASS_NUMBER or InputType.TYPE_NUMBER_FLAG_DECIMAL
            imeOptions = EditorInfo.IME_ACTION_DONE
            isSingleLine = true
            background = null
            isEnabled = !pending
            setOnEditorActionListener { view, action, _ ->
                if (action != EditorInfo.IME_ACTION_DONE) return@setOnEditorActionListener false
                view.clearFocus()
                true
            }
            setOnFocusChangeListener { view, hasFocus ->
                if (binding || hasFocus) return@setOnFocusChangeListener
                val text = (view as EditText).text.toString()
                view.post { onLevel(row.symbol, text) }
            }
        }
        val priceLp = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
        priceLp.marginStart = px(10)
        box.addView(price, priceLp)
        val action = label(
            parent,
            if (pending) "Guardando" else "Quitar",
            14f,
            if (pending) 0xFF9AA392.toInt() else 0xFFC6A15B.toInt(),
            false,
        )
        if (!pending) action.setOnClickListener { onRemove(row.symbol) }
        val actionLp = LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT)
        actionLp.marginStart = px(8)
        box.addView(action, actionLp)
        val lp = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT)
        lp.topMargin = px(8)
        box.layoutParams = lp
        return box
    }

    private fun trimLevel(level: Double): String {
        val text = formatPrice(level)
        return text.trimEnd('0').trimEnd('.')
    }

    private fun label(parent: LinearLayout, value: String, sp: Float, color: Int, bold: Boolean): TextView {
        return TextView(parent.context).apply {
            text = value
            textSize = sp
            setTextColor(color)
            if (bold) setTypeface(typeface, Typeface.BOLD)
        }
    }
}
