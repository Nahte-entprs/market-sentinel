package dev.centinela.pantalla

import android.content.Context
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.Path
import android.util.AttributeSet
import android.view.View
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import kotlin.math.max
import kotlin.math.min

class TapeChartView @JvmOverloads constructor(
    context: Context,
    attrs: AttributeSet? = null,
) : View(context, attrs) {
    private var row: TapeRow? = null
    private var spanSec = 7 * 3600
    private val line = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.STROKE; strokeWidth = dp(2f) }
    private val fill = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.FILL }
    private val grid = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = 0xFF2A2E26.toInt()
        strokeWidth = dp(1f)
    }
    private val label = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = 0xFF9AA392.toInt()
        textSize = dp(11f)
    }
    private val path = Path()
    private val clock = DateTimeFormatter.ofPattern("HH:mm").withZone(ZoneId.systemDefault())

    fun show(row: TapeRow?, spanSec: Int) {
        this.row = row
        this.spanSec = spanSec
        invalidate()
    }

    override fun onDraw(canvas: Canvas) {
        val row = row
        if (row == null || row.px.isEmpty()) {
            canvas.drawText("Sin curva todavía", dp(8f), height / 2f, label)
            return
        }
        val t1 = row.t1.coerceAtLeast(row.t0 + 1)
        val from = t1 - spanSec
        val count = min(row.slot.size, row.px.size)
        val pts = ArrayList<Pt>(count)
        for (k in 0 until count) {
            val px = row.px[k]
            if (!px.isFinite() || px <= 0.0) continue
            val t = row.t0 + (t1 - row.t0).toDouble() * row.slot[k] / 84.0
            if (t < from) continue
            val vl = if (k < row.vl.size) row.vl[k] else 0.0
            val va = if (k < row.va.size) row.va[k] else 0.0
            pts += Pt(t, px, vl, va)
        }
        if (pts.size < 2) {
            canvas.drawText("Sin curva todavía", dp(8f), height / 2f, label)
            return
        }
        val left = dp(8f)
        val right = width - dp(8f)
        val top = dp(16f)
        val volTop = height - dp(56f)
        val bottom = height - dp(18f)
        var lo = pts.minOf { it.px }
        var hi = pts.maxOf { it.px }
        val level = row.level
        val near = (hi - lo).coerceAtLeast(hi * 0.004)
        val drawLevel = level > 0 && level >= lo - near * 2 && level <= hi + near * 2
        if (drawLevel) {
            lo = min(lo, level)
            hi = max(hi, level)
        }
        if (hi <= lo) hi = lo + lo.coerceAtLeast(1.0) * 0.01
        val pad = (hi - lo) * 0.08
        lo -= pad
        hi += pad
        val vmax = pts.maxOf { max(it.vl, it.va) }.coerceAtLeast(1.0)
        val x0 = from.toDouble()
        val x1 = t1.toDouble()

        fun x(t: Double) = left + ((t - x0) / (x1 - x0) * (right - left)).toFloat()
        fun y(px: Double) = (top + (hi - px) / (hi - lo) * (volTop - top)).toFloat()

        canvas.drawLine(left, y((lo + hi) / 2.0), right, y((lo + hi) / 2.0), grid)
        val up = row.change.startsWith('+')
        val down = row.change.startsWith('-')
        line.color = if (up) 0xFF3DDC97.toInt() else if (down) 0xFFFF6B6B.toInt() else 0xFFF2F0E6.toInt()
        path.rewind()
        pts.forEachIndexed { i, pt ->
            val px = x(pt.t)
            val py = y(pt.px)
            if (i == 0) path.moveTo(px, py) else path.lineTo(px, py)
        }
        canvas.drawPath(path, line)
        val barW = dp(3f)
        pts.forEach { pt ->
            val bx = x(pt.t)
            if (pt.va > 0) {
                fill.color = 0xFF6E7568.toInt()
                val h = ((pt.va / vmax) * (bottom - volTop)).toFloat()
                canvas.drawRect(bx, bottom - h, bx + barW, bottom, fill)
            }
            if (pt.vl > 0) {
                fill.color = 0xFF3DDC97.toInt()
                fill.alpha = 140
                val h = ((pt.vl / vmax) * (bottom - volTop)).toFloat()
                canvas.drawRect(bx, bottom - h, bx + barW, bottom, fill)
                fill.alpha = 255
            }
        }
        if (drawLevel) {
            grid.color = 0xFFD4A6FF.toInt()
            canvas.drawLine(left, y(level), right, y(level), grid)
            grid.color = 0xFF2A2E26.toInt()
        }
        label.textAlign = Paint.Align.LEFT
        canvas.drawText(formatPrice(lo + pad), left, top - dp(4f), label)
        label.textAlign = Paint.Align.RIGHT
        canvas.drawText(formatPrice(hi - pad), right, top - dp(4f), label)
        label.textAlign = Paint.Align.LEFT
        canvas.drawText(clock.format(Instant.ofEpochSecond(from.toLong())), left, height - dp(2f), label)
        label.textAlign = Paint.Align.RIGHT
        canvas.drawText(clock.format(Instant.ofEpochSecond(t1)), right, height - dp(2f), label)
        label.textAlign = Paint.Align.LEFT
    }

    private fun dp(v: Float) = v * resources.displayMetrics.density

    private data class Pt(val t: Double, val px: Double, val vl: Double, val va: Double)
}

fun formatPrice(v: Double): String {
    if (!(v > 0.0) || !v.isFinite()) return "n/d"
    val digits = when {
        v < 0.01 -> 6
        v < 1.0 -> 4
        else -> 2
    }
    return String.format(java.util.Locale.US, "%.${digits}f", v)
}
