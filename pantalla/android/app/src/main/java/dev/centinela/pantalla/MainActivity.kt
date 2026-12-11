package dev.centinela.pantalla

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.ColorStateList
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.PowerManager
import android.provider.Settings
import android.view.View
import androidx.appcompat.app.AppCompatActivity
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import androidx.core.widget.doAfterTextChanged
import com.google.android.material.button.MaterialButton
import dev.centinela.pantalla.databinding.ActivityMainBinding
import org.json.JSONObject

class MainActivity : AppCompatActivity() {
    private lateinit var binding: ActivityMainBinding
    private var symbolAt = 0
    private var spanSec = 7 * 3600
    private var showNotices = false
    private var showList = false
    private var showSettings = false
    private var wish: Wish? = null
    private var listError = ""
    private var listStamp = ""
    private val spans = ArrayList<Pair<Int, MaterialButton>>(5)

    private data class Wish(val symbol: String, val op: String, val level: Double, val since: Long)

    private val onStatus: (StatusHub.Snapshot) -> Unit = { snap ->
        binding.statusText.text = snap.text
        binding.deviceText.text = if (snap.address.isBlank()) "Sin pantalla elegida" else snap.address
        binding.queueText.text = "En cola: ${snap.queued}"
    }
    private val onTape: (Board.Tape) -> Unit = {
        paintLive()
        paintList()
    }
    private val onInbox: () -> Unit = { paintNotices() }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        binding = ActivityMainBinding.inflate(layoutInflater)
        setContentView(binding.root)
        BleLink.init(application)
        spans += 7 * 3600 to binding.span7
        spans += 4 * 3600 to binding.span4
        spans += 2 * 3600 to binding.span2
        spans += 3600 to binding.span1
        spans += 1800 to binding.span30

        binding.haUrl.setText(Prefs.haUrl(this))
        binding.haToken.setText(Prefs.haToken(this))
        binding.haUrl.doAfterTextChanged { Prefs.setHaUrl(this, it?.toString().orEmpty()) }
        binding.haToken.doAfterTextChanged { Prefs.setHaToken(this, it?.toString().orEmpty()) }
        binding.settingsButton.setOnClickListener {
            showSettings = !showSettings
            paintPages()
        }
        binding.sinkPhone.setOnClickListener { applySink(screen = false) }
        binding.sinkScreen.setOnClickListener { applySink(screen = true) }
        binding.tabLive.setOnClickListener {
            showNotices = false
            showList = false
            showSettings = false
            paintPages()
        }
        binding.tabNotices.setOnClickListener {
            showNotices = true
            showList = false
            showSettings = false
            paintPages()
        }
        binding.tabList.setOnClickListener {
            showNotices = false
            showList = true
            showSettings = false
            paintPages()
        }
        binding.listAdd.backgroundTintList = ColorStateList.valueOf(0xFFC6A15B.toInt())
        binding.listAdd.setOnClickListener { addSymbol() }
        binding.prevButton.setOnClickListener { step(-1) }
        binding.nextButton.setOnClickListener { step(1) }
        for ((sec, button) in spans) {
            button.setOnClickListener {
                spanSec = sec
                paintLive()
            }
        }
        binding.readButton.setOnClickListener { Inbox.markRead(this) }
        binding.readButton.backgroundTintList = ColorStateList.valueOf(0xFFC6A15B.toInt())
        binding.notifButton.setOnClickListener {
            startActivity(Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS))
        }
        binding.scanButton.setOnClickListener {
            ensurePerms()
            BleLink.scan()
        }
        binding.forgetButton.setOnClickListener { BleLink.forget() }
        if (Prefs.haUrl(this).isBlank() || Prefs.haToken(this).isBlank()) showSettings = true
        ensurePerms()
        paintPages()
    }

    override fun onStart() {
        super.onStart()
        StatusHub.listen(onStatus)
        Board.listen(onTape)
        Inbox.listen(onInbox)
        if (Prefs.screenMode(this)) {
            ContextCompat.startForegroundService(this, Intent(this, BridgeService::class.java))
        } else {
            TapePoller.start(this, "view", awake = false)
        }
        binding.notifButton.text = if (listenerOn()) "Notificaciones: activo" else "Acceso a notificaciones"
        paintPages()
    }

    override fun onStop() {
        StatusHub.unlisten(onStatus)
        Board.unlisten(onTape)
        Inbox.unlisten(onInbox)
        if (!Prefs.screenMode(this)) TapePoller.stop("view")
        super.onStop()
    }

    private fun applySink(screen: Boolean) {
        Prefs.setScreenMode(this, screen)
        if (screen) {
            TapePoller.stop("view")
            ContextCompat.startForegroundService(this, Intent(this, BridgeService::class.java))
            askBattery()
        } else {
            TapePoller.start(this, "view", awake = false)
            stopService(Intent(this, BridgeService::class.java))
        }
        paintPages()
    }

    private fun step(dir: Int) {
        val n = Board.tape.rows.size
        if (n == 0) return
        symbolAt = (symbolAt + dir + n) % n
        paintLive()
    }

    private fun paintPages() {
        val screen = Prefs.screenMode(this)
        paintChoice(binding.sinkPhone, !screen)
        paintChoice(binding.sinkScreen, screen)
        binding.modeHint.text = if (screen) {
            "La cinta va a la placa. Esta vista usa esa misma consulta."
        } else {
            "La cinta se consulta solo con la app abierta. La placa queda en reposo."
        }
        binding.settingsButton.text = if (showSettings) "Cerrar" else "Ajustes"
        binding.tabRow.visibility = if (showSettings) View.GONE else View.VISIBLE
        val liveOn = !showSettings && !showNotices && !showList
        binding.livePage.visibility = if (liveOn) View.VISIBLE else View.GONE
        binding.noticePage.visibility = if (!showSettings && showNotices) View.VISIBLE else View.GONE
        binding.listPage.visibility = if (!showSettings && showList) View.VISIBLE else View.GONE
        binding.settingsPage.visibility = if (showSettings) View.VISIBLE else View.GONE
        val unread = Inbox.unread(this)
        binding.tabNotices.text = if (unread > 0) "Notificaciones $unread" else "Notificaciones"
        binding.tabLive.setTextColor(if (liveOn) 0xFFC6A15B.toInt() else 0xFFF2F0E6.toInt())
        binding.tabNotices.setTextColor(if (showNotices && !showSettings) 0xFFC6A15B.toInt() else 0xFFF2F0E6.toInt())
        binding.tabList.setTextColor(if (showList && !showSettings) 0xFFC6A15B.toInt() else 0xFFF2F0E6.toInt())
        val full = Board.tape.rows.size >= 8
        binding.listAdd.isEnabled = !full && wish == null
        binding.listAdd.alpha = if (binding.listAdd.isEnabled) 1f else 0.4f
        paintLive()
        paintNotices()
        paintList()
    }

    private fun paintLive() {
        val tape = Board.tape
        val rows = tape.rows
        if (symbolAt >= rows.size) symbolAt = 0
        val row = rows.getOrNull(symbolAt)
        for ((sec, button) in spans) {
            button.setTextColor(if (sec == spanSec) 0xFFC6A15B.toInt() else 0xFF9AA392.toInt())
        }
        if (row == null) {
            binding.symbolText.text = ""
            binding.priceText.text = ""
            binding.priceText.setTextColor(0xFF9AA392.toInt())
            binding.macroText.text = tape.note
            binding.levelText.text = ""
            binding.signalText.text = ""
            binding.volumeText.text = ""
            binding.tapeChart.show(null, spanSec)
            return
        }
        val cur = row.px.lastOrNull { it.isFinite() && it > 0.0 }
        val shown = if (cur != null) formatPrice(cur) else row.price.ifBlank { "n/d" }
        val change = row.change.ifBlank { "—" }
        val up = row.change.startsWith('+')
        val down = row.change.startsWith('-')
        val ink = if (up) 0xFF3DDC97.toInt() else if (down) 0xFFFF6B6B.toInt() else 0xFFF2F0E6.toInt()
        binding.symbolText.text = row.symbol
        binding.symbolText.setTextColor(ink)
        binding.priceText.text = "$shown  $change"
        binding.priceText.setTextColor(ink)
        binding.macroText.text = row.macro.ifBlank { " " }
        binding.signalText.text = row.signal
        binding.volumeText.text = if (rows.size > 1) {
            "${row.volume}   ${symbolAt + 1}/${rows.size}"
        } else {
            row.volume
        }
        if (row.level > 0 && cur != null) {
            val pct = (cur - row.level) / row.level * 100.0
            binding.levelText.text = "${formatPrice(row.level)}  ${String.format(java.util.Locale.US, "%+.2f%%", pct)}"
        } else {
            binding.levelText.text = ""
        }
        binding.tapeChart.show(row, spanSec)
    }

    private fun addSymbol() {
        if (wish != null) return
        val symbol = binding.listSymbol.text.toString().trim().uppercase()
        if (!symbol.matches(Regex("^[A-Z.]{1,8}$"))) {
            listError = "Símbolo inválido"
            listStamp = ""
            paintList()
            return
        }
        val level = parseLevel(binding.listLevel.text.toString())
        if (level == null) {
            listError = "Precio inválido"
            listStamp = ""
            paintList()
            return
        }
        val rows = Board.tape.rows
        if (rows.size >= 8 && rows.none { it.symbol == symbol }) {
            listError = "La lista ya tiene 8"
            listStamp = ""
            paintList()
            return
        }
        binding.listSymbol.text?.clear()
        binding.listLevel.text?.clear()
        sendUpsert(symbol, level)
    }

    private fun commitLevel(symbol: String, raw: String) {
        if (wish != null) return
        val row = Board.tape.rows.find { it.symbol == symbol } ?: return
        val level = parseLevel(raw)
        if (level == null) {
            listError = "Precio inválido"
            listStamp = ""
            paintList()
            return
        }
        if (levelsMatch(row.level, level)) return
        sendUpsert(symbol, level)
    }

    private fun sendUpsert(symbol: String, level: Double) {
        listError = ""
        wish = Wish(symbol, "upsert", level, System.currentTimeMillis())
        listStamp = ""
        paintPages()
        val payload = JSONObject().put("symbol", symbol).put("level", level).toString()
        LiveCommands.publish(this, "centinela/cmd/live_upsert", payload) { err ->
            if (err != null && wish?.symbol == symbol && wish?.op == "upsert") {
                wish = null
                listError = err
                listStamp = ""
                paintPages()
            }
        }
    }

    private fun sendRemove(symbol: String) {
        if (wish != null) return
        listError = ""
        wish = Wish(symbol, "remove", 0.0, System.currentTimeMillis())
        listStamp = ""
        paintPages()
        LiveCommands.publish(this, "centinela/cmd/live_remove", symbol) { err ->
            if (err != null && wish?.symbol == symbol && wish?.op == "remove") {
                wish = null
                listError = err
                listStamp = ""
                paintPages()
            }
        }
    }

    private fun reconcile() {
        val pending = wish ?: return
        val tape = Board.tape
        if (tape.at < pending.since) return
        val row = tape.rows.find { it.symbol == pending.symbol }
        val done = if (pending.op == "remove") {
            row == null
        } else {
            row != null && levelsMatch(row.level, pending.level)
        }
        if (done) {
            wish = null
            listError = ""
            listStamp = ""
            return
        }
        if (System.currentTimeMillis() - pending.since > 20_000) {
            wish = null
            listError = if (pending.op == "remove") "No se pudo quitar ${pending.symbol}" else "No se pudo guardar ${pending.symbol}"
            listStamp = ""
        }
    }

    private fun paintList() {
        reconcile()
        val rows = Board.tape.rows
        val pending = wish
        binding.listNote.text = when {
            listError.isNotEmpty() -> listError
            pending != null -> "Guardando"
            else -> ""
        }
        val full = rows.size >= 8
        binding.listAdd.isEnabled = !full && pending == null
        binding.listAdd.alpha = if (binding.listAdd.isEnabled) 1f else 0.4f
        val stamp = buildString {
            append(pending?.symbol)
            append(pending?.op)
            append(pending?.level)
            append(listError)
            append(Board.tape.note)
            for (row in rows) {
                append(row.symbol)
                append(row.level)
            }
        }
        if (stamp == listStamp && binding.listRows.childCount > 0) return
        listStamp = stamp
        LiveList.bind(
            binding.listRows,
            rows,
            pending?.symbol,
            if (pending?.op == "upsert") pending.level else null,
            Board.tape.note.ifBlank { "Nada en tiempo real" },
            this::commitLevel,
            this::sendRemove,
        )
    }

    private fun paintNotices() {
        val unread = Inbox.unread(this)
        binding.tabNotices.text = if (unread > 0) "Notificaciones $unread" else "Notificaciones"
        if (binding.noticePage.visibility != View.VISIBLE && !showNotices) return
        NoticeCards.bind(binding.noticeList, Inbox.cards(this))
    }

    private fun paintChoice(button: MaterialButton, on: Boolean) {
        button.backgroundTintList = ColorStateList.valueOf(if (on) 0xFFC6A15B.toInt() else 0xFF1C2118.toInt())
        button.setTextColor(if (on) 0xFF1A1408.toInt() else 0xFFF2F0E6.toInt())
    }

    private fun listenerOn(): Boolean {
        val flat = Settings.Secure.getString(contentResolver, "enabled_notification_listeners") ?: return false
        return flat.contains(packageName)
    }

    private fun ensurePerms() {
        val need = mutableListOf<String>()
        if (Build.VERSION.SDK_INT >= 31) {
            if (!granted(Manifest.permission.BLUETOOTH_CONNECT)) need += Manifest.permission.BLUETOOTH_CONNECT
            if (!granted(Manifest.permission.BLUETOOTH_SCAN)) need += Manifest.permission.BLUETOOTH_SCAN
        }
        if (Build.VERSION.SDK_INT >= 33 && !granted(Manifest.permission.POST_NOTIFICATIONS)) {
            need += Manifest.permission.POST_NOTIFICATIONS
        }
        if (need.isNotEmpty()) ActivityCompat.requestPermissions(this, need.toTypedArray(), 1)
    }

    private fun granted(permission: String): Boolean =
        ContextCompat.checkSelfPermission(this, permission) == PackageManager.PERMISSION_GRANTED

    private fun askBattery() {
        if (Build.VERSION.SDK_INT < 23) return
        val pm = getSystemService(PowerManager::class.java) ?: return
        if (pm.isIgnoringBatteryOptimizations(packageName)) return
        if (Prefs.batteryAsked(this)) return
        Prefs.setBatteryAsked(this, true)
        val intent = Intent(
            Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
            Uri.parse("package:$packageName"),
        )
        try {
            startActivity(intent)
        } catch (_: Exception) {
        }
    }
}
