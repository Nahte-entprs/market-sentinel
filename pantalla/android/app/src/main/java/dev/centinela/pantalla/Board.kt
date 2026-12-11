package dev.centinela.pantalla

import android.os.Handler
import android.os.Looper

data class TapeRow(
    val symbol: String,
    val price: String,
    val change: String,
    val volume: String,
    val macro: String,
    val signal: String,
    val t0: Long,
    val t1: Long,
    val level: Double,
    val slot: IntArray,
    val px: DoubleArray,
    val vl: DoubleArray,
    val va: DoubleArray,
)

object Board {
    data class Tape(val rows: List<TapeRow>, val at: Long, val note: String)

    @Volatile
    var tape: Tape = Tape(emptyList(), 0L, "Sin datos")
        private set

    private val main = Handler(Looper.getMainLooper())
    private val listeners = mutableListOf<(Tape) -> Unit>()

    fun setTape(rows: List<TapeRow>, note: String) {
        val next = Tape(rows, System.currentTimeMillis(), note)
        tape = next
        main.post {
            listeners.toList().forEach { it(next) }
        }
    }

    fun listen(listener: (Tape) -> Unit) {
        listeners += listener
        main.post { listener(tape) }
    }

    fun unlisten(listener: (Tape) -> Unit) {
        listeners -= listener
    }
}
