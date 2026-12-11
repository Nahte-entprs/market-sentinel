package dev.centinela.pantalla

import android.content.Context
import android.net.wifi.WifiManager
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.os.PowerManager
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL

object TapePoller {
    private const val EVERY_MS = 5_000L
    private val thread = HandlerThread("centinela-tape")
    private val handler by lazy { Handler(thread.looper) }
    private var started = false
    private var app: Context? = null
    private var wake: PowerManager.WakeLock? = null
    private var wifi: WifiManager.WifiLock? = null
    @Volatile private var owner: String? = null
    @Volatile private var pushScreen = false
    private val sentSymbols = LinkedHashSet<String>()
    private val dropRetry = LinkedHashSet<String>()

    private val tick = object : Runnable {
        override fun run() {
            fetch()
            handler.postDelayed(this, EVERY_MS)
        }
    }

    fun start(context: Context, who: String, awake: Boolean) {
        app = context.applicationContext
        owner = who
        pushScreen = awake
        if (!started) {
            started = true
            thread.start()
        }
        handler.removeCallbacks(tick)
        if (awake) holdAwake(context.applicationContext) else releaseAwake()
        handler.post(tick)
    }

    fun stop(who: String) {
        if (owner != who) return
        owner = null
        pushScreen = false
        if (!started) return
        handler.removeCallbacks(tick)
        releaseAwake()
    }

    private fun holdAwake(context: Context) {
        if (wake?.isHeld != true) {
            val pm = context.getSystemService(PowerManager::class.java) ?: return
            wake = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "centinela:tape").apply {
                setReferenceCounted(false)
                acquire()
            }
        }
        if (wifi?.isHeld == true) return
        val wm = context.getSystemService(WifiManager::class.java) ?: return
        val mode = if (Build.VERSION.SDK_INT >= 29) {
            WifiManager.WIFI_MODE_FULL_LOW_LATENCY
        } else {
            @Suppress("DEPRECATION")
            WifiManager.WIFI_MODE_FULL_HIGH_PERF
        }
        wifi = wm.createWifiLock(mode, "centinela:tape").apply {
            setReferenceCounted(false)
            acquire()
        }
    }

    private fun releaseAwake() {
        wake?.let { if (it.isHeld) it.release() }
        wake = null
        wifi?.let { if (it.isHeld) it.release() }
        wifi = null
    }

    private fun fetch() {
        val toScreen = pushScreen
        if (toScreen) BleLink.pushClock()
        val context = app ?: return
        val base = Prefs.haUrl(context).trimEnd('/')
        val token = Prefs.haToken(context)
        if (base.isEmpty() || token.isEmpty()) {
            Board.setTape(emptyList(), "Falta la URL o el token en Ajustes")
            return
        }
        val url = "$base/api/states/sensor.centinela_tape"
        try {
            val conn = (URL(url).openConnection() as HttpURLConnection).apply {
                requestMethod = "GET"
                connectTimeout = 8000
                readTimeout = 8000
                setRequestProperty("Authorization", "Bearer $token")
                setRequestProperty("Accept", "application/json")
            }
            val code = conn.responseCode
            val body = (if (code in 200..299) conn.inputStream else conn.errorStream)
                ?.bufferedReader()?.use { it.readText() }
                .orEmpty()
            conn.disconnect()
            if (code !in 200..299) {
                if (Board.tape.rows.isEmpty()) Board.setTape(emptyList(), "Sin datos")
                return
            }
            val rows = JSONObject(body).optJSONObject("attributes")?.optJSONArray("rows")
            if (rows == null) {
                Board.setTape(emptyList(), "Sin datos")
                return
            }
            val parsed = ArrayList<TapeRow>(rows.length())
            val lines = if (toScreen) ArrayList<String>(rows.length()) else null
            for (i in 0 until rows.length()) {
                val row = rows.optJSONObject(i) ?: continue
                val symbol = row.optString("s")
                if (symbol.isBlank()) continue
                val parts = row.optString("v").split('|')
                val idx = row.optJSONArray("i")
                val px = row.optJSONArray("px")
                val vl = row.optJSONArray("vl")
                val va = row.optJSONArray("va")
                parsed += TapeRow(
                    symbol = symbol,
                    price = row.optString("p"),
                    change = row.optString("c"),
                    volume = parts.getOrElse(0) { "" },
                    macro = parts.getOrElse(1) { "" },
                    signal = parts.getOrElse(2) { "" },
                    t0 = row.optLong("t0"),
                    t1 = row.optLong("t1"),
                    level = row.optDouble("lv", 0.0),
                    slot = ints(idx),
                    px = doubles(px),
                    vl = doubles(vl),
                    va = doubles(va),
                )
                if (lines != null) {
                    val obj = JSONObject()
                    obj.put("op", "quote")
                    obj.put("symbol", symbol)
                    obj.put("price", row.optString("p"))
                    obj.put("chg", row.optString("c"))
                    obj.put("vol", row.optString("v"))
                    if (row.has("t0")) obj.put("t0", row.optLong("t0"))
                    if (row.has("t1")) obj.put("t1", row.optLong("t1"))
                    if (row.optDouble("lv", 0.0) > 0) obj.put("lv", row.optDouble("lv"))
                    if (idx != null) obj.put("i", idx)
                    if (px != null) obj.put("px", px)
                    if (vl != null) obj.put("vl", vl)
                    if (va != null) obj.put("va", va)
                    lines.add(obj.toString() + "\n")
                }
            }
            Board.setTape(parsed, if (parsed.isEmpty()) "Nada en tiempo real" else "")
            if (toScreen && lines != null) pushQuotes(parsed.map { it.symbol }, lines)
        } catch (_: Exception) {
            if (Board.tape.rows.isEmpty()) Board.setTape(emptyList(), "Sin datos")
        }
    }

    private fun pushQuotes(now: Collection<String>, quotes: MutableList<String>) {
        val current = LinkedHashSet(now)
        val dropping = ArrayList<String>()
        for (symbol in sentSymbols) if (symbol !in current) dropping.add(symbol)
        for (symbol in dropRetry) if (symbol !in current && symbol !in dropping) dropping.add(symbol)
        dropRetry.clear()
        for (symbol in sentSymbols) if (symbol !in current) dropRetry.add(symbol)
        sentSymbols.clear()
        sentSymbols.addAll(current)
        for (symbol in dropping.asReversed()) {
            val obj = JSONObject()
            obj.put("op", "drop")
            obj.put("symbol", symbol)
            quotes.add(0, obj.toString() + "\n")
        }
        if (quotes.isNotEmpty()) BleLink.pushQuotes(quotes)
    }

    private fun doubles(array: org.json.JSONArray?): DoubleArray {
        if (array == null) return DoubleArray(0)
        return DoubleArray(array.length()) { array.optDouble(it, Double.NaN) }
    }

    private fun ints(array: org.json.JSONArray?): IntArray {
        if (array == null) return IntArray(0)
        return IntArray(array.length()) { array.optInt(it) }
    }
}
