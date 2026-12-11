package dev.centinela.pantalla

import android.graphics.Typeface
import android.view.Gravity
import android.widget.LinearLayout
import android.widget.TextView
import kotlin.math.roundToInt

object NoticeCards {
    fun bind(parent: LinearLayout, cards: List<Inbox.Card>) {
        parent.removeAllViews()
        if (cards.isEmpty()) {
            parent.addView(text(parent, "Sin avisos", 15f, 0xFF9AA392.toInt(), false))
            return
        }
        for (card in cards) {
            parent.addView(cardView(parent, card))
        }
    }

    private fun cardView(parent: LinearLayout, card: Inbox.Card): LinearLayout {
        val d = parent.resources.displayMetrics.density
        fun px(v: Int) = (v * d).roundToInt()
        val box = LinearLayout(parent.context).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(px(12), px(8), px(10), px(8))
            val face = android.graphics.drawable.GradientDrawable()
            face.setColor(0xFF1C2118.toInt())
            face.cornerRadius = px(10).toFloat()
            background = face
        }
        val row = LinearLayout(parent.context).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
        }
        val clock = card.title.take(8)
        val user = card.title.drop(9)
        row.addView(text(parent, "Lounge", 13f, 0xFFFF6B3D.toInt(), true), LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        row.addView(text(parent, clock, 13f, 0xFF9AA392.toInt(), false))
        if (card.unread) {
            val dot = android.view.View(parent.context).apply {
                setBackgroundColor(0xFFE8D7A8.toInt())
            }
            val lp = LinearLayout.LayoutParams(px(8), px(8))
            lp.marginStart = px(8)
            row.addView(dot, lp)
        }
        box.addView(row)
        box.addView(text(parent, user, 13f, 0xFFE8D7A8.toInt(), false))
        val lines = card.message.split('\n')
        val quotes = lines.takeWhile { it.startsWith("> ") }
        val body = lines.drop(quotes.size).joinToString("\n").trim()
        quotes.forEachIndexed { i, line ->
            val color = if (i == 0) 0xFF7E8678.toInt() else 0xFFC5CBB8.toInt()
            box.addView(text(parent, line.removePrefix("> "), 13f, color, false))
        }
        if (body.isNotEmpty()) box.addView(text(parent, body, 16f, 0xFFF2F0E6.toInt(), false))
        val wrap = LinearLayout(parent.context).apply {
            orientation = LinearLayout.HORIZONTAL
            val face = android.graphics.drawable.GradientDrawable()
            face.setColor(0xFF1C2118.toInt())
            face.cornerRadius = px(10).toFloat()
            background = face
        }
        wrap.addView(android.view.View(parent.context).apply { setBackgroundColor(0xFFFF6B3D.toInt()) }, LinearLayout.LayoutParams(px(4), LinearLayout.LayoutParams.MATCH_PARENT))
        box.background = null
        wrap.addView(box, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        val lp = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT)
        lp.topMargin = px(8)
        wrap.layoutParams = lp
        return wrap
    }

    private fun text(parent: LinearLayout, value: String, sp: Float, color: Int, bold: Boolean): TextView {
        return TextView(parent.context).apply {
            text = value
            textSize = sp
            setTextColor(color)
            if (bold) setTypeface(typeface, Typeface.BOLD)
            setLineSpacing(0f, 1.05f)
        }
    }
}
