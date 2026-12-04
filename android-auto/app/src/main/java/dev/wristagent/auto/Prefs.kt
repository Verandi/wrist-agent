package dev.wristagent.auto

import android.content.Context

/** Settings of the app, stored in plain SharedPreferences. */
class Prefs(ctx: Context) {
    private val p = ctx.getSharedPreferences("settings", Context.MODE_PRIVATE)

    var url: String
        get() = p.getString("url", "") ?: ""
        set(v) = p.edit().putString("url", v.trim().trimEnd('/')).apply()
    var token: String
        get() = p.getString("token", "") ?: ""
        set(v) = p.edit().putString("token", v.trim()).apply()
    var agent: String
        get() = p.getString("agent", "") ?: ""
        set(v) = p.edit().putString("agent", v.trim()).apply()
    var carOnly: Boolean
        get() = p.getBoolean("car_only", true)
        set(v) = p.edit().putBoolean("car_only", v).apply()
    var enabled: Boolean
        get() = p.getBoolean("enabled", false)
        set(v) = p.edit().putBoolean("enabled", v).apply()

    val configured get() = url.isNotEmpty() && token.isNotEmpty()
}
