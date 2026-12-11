package dev.centinela.pantalla

import android.content.Context

object Prefs {
    private const val FILE = "centinela"
    private const val ENABLED = "enabled"
    private const val ADDRESS = "address"
    private const val HA_URL = "ha_url"
    private const val HA_TOKEN = "ha_token"
    private const val BATTERY_ASKED = "battery_asked"
    private const val SCREEN = "screen_sink"

    fun enabled(context: Context): Boolean =
        context.getSharedPreferences(FILE, Context.MODE_PRIVATE).getBoolean(ENABLED, false)

    fun setEnabled(context: Context, on: Boolean) {
        context.getSharedPreferences(FILE, Context.MODE_PRIVATE).edit().putBoolean(ENABLED, on).apply()
    }

    /** La placa recibe la cinta. En el teléfono la consulta vive solo con la app abierta. */
    fun screenMode(context: Context): Boolean {
        val prefs = context.getSharedPreferences(FILE, Context.MODE_PRIVATE)
        if (!prefs.contains(SCREEN)) return prefs.getBoolean(ENABLED, false)
        return prefs.getBoolean(SCREEN, false)
    }

    fun setScreenMode(context: Context, on: Boolean) {
        context.getSharedPreferences(FILE, Context.MODE_PRIVATE).edit()
            .putBoolean(SCREEN, on)
            .putBoolean(ENABLED, on)
            .apply()
    }

    fun address(context: Context): String? =
        context.getSharedPreferences(FILE, Context.MODE_PRIVATE).getString(ADDRESS, null)

    fun setAddress(context: Context, address: String?) {
        context.getSharedPreferences(FILE, Context.MODE_PRIVATE).edit().putString(ADDRESS, address).apply()
    }

    fun haUrl(context: Context): String =
        context.getSharedPreferences(FILE, Context.MODE_PRIVATE).getString(HA_URL, "").orEmpty()

    fun setHaUrl(context: Context, url: String) {
        context.getSharedPreferences(FILE, Context.MODE_PRIVATE).edit().putString(HA_URL, url.trim()).apply()
    }

    fun haToken(context: Context): String =
        context.getSharedPreferences(FILE, Context.MODE_PRIVATE).getString(HA_TOKEN, "").orEmpty()

    fun setHaToken(context: Context, token: String) {
        context.getSharedPreferences(FILE, Context.MODE_PRIVATE).edit().putString(HA_TOKEN, token.trim()).apply()
    }

    fun batteryAsked(context: Context): Boolean =
        context.getSharedPreferences(FILE, Context.MODE_PRIVATE).getBoolean(BATTERY_ASKED, false)

    fun setBatteryAsked(context: Context, asked: Boolean) {
        context.getSharedPreferences(FILE, Context.MODE_PRIVATE).edit().putBoolean(BATTERY_ASKED, asked).apply()
    }
}
