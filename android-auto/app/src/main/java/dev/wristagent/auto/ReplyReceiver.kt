package dev.wristagent.auto

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Handler
import android.os.Looper
import androidx.core.app.RemoteInput
import org.json.JSONObject
import kotlin.concurrent.thread

/** Voice replies and "mark as read" coming from Android Auto (or the phone's notification shade). */
class ReplyReceiver : BroadcastReceiver() {
    override fun onReceive(ctx: Context, intent: Intent) {
        val topic = intent.getLongExtra(Notifier.EXTRA_TOPIC, 0L)
        val app = ctx.applicationContext
        val main = Handler(Looper.getMainLooper())
        when (intent.action) {
            Notifier.ACTION_READ -> Notifier.markRead(app, topic)
            Notifier.ACTION_REPLY -> {
                val text = RemoteInput.getResultsFromIntent(intent)
                    ?.getCharSequence(Notifier.KEY_TEXT)?.toString()?.trim().orEmpty()
                if (text.isEmpty()) return
                Notifier.markRead(app, topic)
                val pending = goAsync()
                thread {
                    try {
                        val body = JSONObject().put("text", text)
                        if (topic != 0L) body.put("topic", topic)
                        val r = Bridge.post(app, "/send", body)
                        main.post {
                            if (!r.optBoolean("ok") && r.optString("error") == "no_match") {
                                val choices = r.optJSONObject("choices") ?: JSONObject()
                                Notifier.note(app, topic, app.getString(R.string.not_understood, Notifier.options(app, choices)))
                            } else if (!r.optBoolean("ok")) {
                                Notifier.note(app, topic, app.getString(R.string.send_failed))
                            }
                        }
                    } catch (e: Exception) {
                        main.post { Notifier.note(app, topic, app.getString(R.string.send_failed)) }
                    } finally {
                        pending.finish()
                    }
                }
            }
        }
    }
}
