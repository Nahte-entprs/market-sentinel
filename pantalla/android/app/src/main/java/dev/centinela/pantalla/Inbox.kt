package dev.centinela.pantalla

import android.content.Context
import android.os.Handler
import android.os.Looper
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.time.Instant

object Inbox {
    data class Card(
        val id: String,
        val title: String,
        val message: String,
        val at: String,
        val unread: Boolean,
    )

    private const val MAX = 80
    private const val KEEP_MS = 6 * 3600_000L
    private val lock = Any()
    private val items = ArrayDeque<Card>()
    private var loaded = false
    private val main = Handler(Looper.getMainLooper())
    private val listeners = mutableListOf<() -> Unit>()

    fun isLounge(title: String): Boolean {
        if (title.length < 10 || title[8] != ' ') return false
        for (i in 0..7) {
            val c = title[i]
            if (i == 2 || i == 5) {
                if (c != ':') return false
            } else if (c !in '0'..'9') {
                return false
            }
        }
        return title.length > 9
    }

    fun add(context: Context, item: Outbound) {
        if (!isLounge(item.title)) return
        synchronized(lock) {
            load(context)
            if (items.any { it.id == item.id }) return
            items.addFirst(
                Card(
                    id = item.id,
                    title = item.title,
                    message = item.message,
                    at = item.at,
                    unread = true,
                ),
            )
            prune()
            save(context)
        }
        notifyChanged()
    }

    fun markRead(context: Context) {
        synchronized(lock) {
            load(context)
            if (items.none { it.unread }) return
            val next = items.map { it.copy(unread = false) }
            items.clear()
            items.addAll(next)
            save(context)
        }
        notifyChanged()
    }

    fun cards(context: Context): List<Card> {
        synchronized(lock) {
            load(context)
            prune()
            return items.toList()
        }
    }

    fun unread(context: Context): Int = cards(context).count { it.unread }

    fun listen(listener: () -> Unit) {
        listeners += listener
    }

    fun unlisten(listener: () -> Unit) {
        listeners -= listener
    }

    private fun notifyChanged() {
        main.post { listeners.toList().forEach { it() } }
    }

    private fun prune() {
        val now = System.currentTimeMillis()
        while (items.size > MAX) items.removeLast()
        val keep = items.filter { card ->
            val at = runCatching { Instant.parse(card.at).toEpochMilli() }.getOrDefault(now)
            now - at <= KEEP_MS
        }
        if (keep.size != items.size) {
            items.clear()
            items.addAll(keep)
        }
    }

    private fun load(context: Context) {
        if (loaded) return
        loaded = true
        val file = file(context)
        if (!file.exists()) return
        try {
            val array = JSONArray(file.readText())
            for (i in 0 until array.length()) {
                val obj = array.getJSONObject(i)
                items.addLast(
                    Card(
                        id = obj.getString("id"),
                        title = obj.optString("title"),
                        message = obj.optString("message"),
                        at = obj.optString("at"),
                        unread = obj.optBoolean("unread", false),
                    ),
                )
            }
            prune()
        } catch (_: Exception) {
            items.clear()
        }
    }

    private fun save(context: Context) {
        val array = JSONArray()
        for (card in items) {
            array.put(
                JSONObject()
                    .put("id", card.id)
                    .put("title", card.title)
                    .put("message", card.message)
                    .put("at", card.at)
                    .put("unread", card.unread),
            )
        }
        file(context).writeText(array.toString())
    }

    private fun file(context: Context) = File(context.filesDir, "inbox.json")
}
