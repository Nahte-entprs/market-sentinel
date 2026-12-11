package dev.centinela.pantalla

import android.content.Context
import android.os.Handler
import android.os.Looper
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import kotlin.math.abs

object LiveCommands {
    private val main = Handler(Looper.getMainLooper())

    fun publish(context: Context, topic: String, payload: String, onDone: (String?) -> Unit) {
        val app = context.applicationContext
        Thread {
            val err = try {
                post(app, topic, payload)
            } catch (e: Exception) {
                e.message ?: "Sin datos"
            }
            main.post { onDone(err) }
        }.start()
    }

    private fun post(context: Context, topic: String, payload: String): String? {
        val base = Prefs.haUrl(context).trimEnd('/')
        val token = Prefs.haToken(context)
        if (base.isEmpty() || token.isEmpty()) return "Falta la URL o el token en Ajustes"
        val conn = (URL("$base/api/services/mqtt/publish").openConnection() as HttpURLConnection).apply {
            requestMethod = "POST"
            connectTimeout = 8000
            readTimeout = 8000
            doOutput = true
            setRequestProperty("Authorization", "Bearer $token")
            setRequestProperty("Content-Type", "application/json")
            setRequestProperty("Accept", "application/json")
        }
        val body = JSONObject()
        body.put("topic", topic)
        body.put("payload", payload)
        conn.outputStream.use { it.write(body.toString().toByteArray()) }
        val code = conn.responseCode
        val text = (if (code in 200..299) conn.inputStream else conn.errorStream)
            ?.bufferedReader()?.use { it.readText() }
            .orEmpty()
        conn.disconnect()
        if (code in 200..299) return null
        val brief = text.trim().replace('\n', ' ').take(140)
        return if (brief.isEmpty()) "Home Assistant respondió $code" else brief
    }
}

fun parseLevel(raw: String): Double? {
    val text = raw.trim().replace(',', '.')
    if (text.isEmpty()) return 0.0
    val n = text.toDoubleOrNull() ?: return null
    if (!n.isFinite() || n < 0.0) return null
    return n
}

fun levelsMatch(shown: Double, wanted: Double): Boolean {
    if (wanted <= 0.0) return shown <= 0.0
    val tol = when {
        wanted >= 1.0 -> 0.005
        wanted >= 0.01 -> 0.00005
        else -> 0.0000005
    }
    return abs(shown - wanted) <= tol
}
