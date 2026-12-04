package dev.wristagent.auto

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.text.InputType
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity
import androidx.appcompat.widget.SwitchCompat
import androidx.core.content.ContextCompat
import org.json.JSONObject
import kotlin.concurrent.thread

/** Settings screen: bridge URL, token, agent name, car-only switch, start/stop and tests. */
class MainActivity : AppCompatActivity() {
    private lateinit var prefs: Prefs
    private lateinit var url: EditText
    private lateinit var token: EditText
    private lateinit var agent: EditText
    private lateinit var carOnly: SwitchCompat
    private lateinit var status: TextView

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        prefs = Prefs(this)
        Notifier.ensureChannels(this)
        val pad = (16 * resources.displayMetrics.density).toInt()
        val col = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setPadding(pad, pad, pad, pad) }
        fun label(res: Int) = TextView(this).apply { setText(res); setPadding(0, pad / 2, 0, 0) }.also { col.addView(it) }
        fun field(type: Int) = EditText(this).apply { inputType = type; isSingleLine = true }.also { col.addView(it, MATCH_PARENT, WRAP_CONTENT) }
        fun button(res: Int, onClick: () -> Unit) = Button(this).apply { setText(res); setOnClickListener { onClick() } }.also { col.addView(it, MATCH_PARENT, WRAP_CONTENT) }

        label(R.string.url_label)
        url = field(InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI).apply { setHint(R.string.url_hint) }
        label(R.string.token_label)
        token = field(InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD)
        label(R.string.agent_label)
        agent = field(InputType.TYPE_CLASS_TEXT).apply { hint = getString(R.string.agent_name) }
        carOnly = SwitchCompat(this).apply { setText(R.string.car_only); setPadding(0, pad, 0, pad) }.also { col.addView(it, MATCH_PARENT, WRAP_CONTENT) }
        button(R.string.save_start) { save(); start() }
        button(R.string.stop) { prefs.enabled = false; BridgeService.stop(this); status.setText(R.string.status_stopped) }
        button(R.string.test) { save(); test() }
        button(R.string.test_notification) {
            Notifier.onEvent(this, JSONObject().put("id", -System.currentTimeMillis()).put("topic", 0).put("text", getString(R.string.test_message)))
        }
        status = TextView(this).apply { setPadding(0, pad, 0, pad); textSize = 16f }.also { col.addView(it) }
        TextView(this).apply { setText(R.string.help) }.also { col.addView(it) }
        setContentView(ScrollView(this).apply { addView(col) })

        load()
        importSetup(intent)
        if (Build.VERSION.SDK_INT >= 33 &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), 1)
        }
        status.setText(if (prefs.enabled) R.string.status_running else R.string.status_stopped)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        importSetup(intent)
    }

    private fun load() {
        url.setText(prefs.url)
        token.setText(prefs.token)
        agent.setText(prefs.agent)
        carOnly.isChecked = prefs.carOnly
    }

    private fun save() {
        prefs.url = url.text.toString()
        prefs.token = token.text.toString()
        prefs.agent = agent.text.toString()
        prefs.carOnly = carOnly.isChecked
    }

    /** wristagent://setup?url=https://host/watch&token=...&agent=Hermes */
    private fun importSetup(intent: Intent?) {
        val data = intent?.data ?: return
        if (data.scheme != "wristagent" || data.host != "setup") return
        data.getQueryParameter("url")?.let { prefs.url = it }
        data.getQueryParameter("token")?.let { prefs.token = it }
        data.getQueryParameter("agent")?.let { prefs.agent = it }
        load()
        status.setText(R.string.setup_imported)
    }

    private fun start() {
        if (!prefs.configured) {
            status.setText(R.string.missing_settings)
            return
        }
        prefs.enabled = true
        BridgeService.start(this)
        status.setText(R.string.status_running)
    }

    private fun test() {
        if (!prefs.configured) {
            status.setText(R.string.missing_settings)
            return
        }
        thread {
            val msg = try {
                Bridge.get(this, "/events")
                getString(R.string.status_ok)
            } catch (e: Bridge.AuthException) {
                getString(R.string.status_auth)
            } catch (e: Exception) {
                getString(R.string.status_fail, e.message ?: e.javaClass.simpleName)
            }
            runOnUiThread { status.text = msg }
        }
    }
}
