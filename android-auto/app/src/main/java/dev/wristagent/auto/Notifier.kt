package dev.wristagent.auto

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.Person
import androidx.core.app.RemoteInput
import org.json.JSONObject

/**
 * One Android Auto conversation per Telegram topic: a MessagingStyle notification with a voice reply
 * action and a mark-as-read action, which is what Android Auto needs to read messages aloud.
 * State lives in memory and is only touched from the main thread.
 */
object Notifier {
    const val CHANNEL_MESSAGES = "messages"
    const val CHANNEL_SERVICE = "service"
    const val ACTION_REPLY = "dev.wristagent.auto.REPLY"
    const val ACTION_READ = "dev.wristagent.auto.READ"
    const val EXTRA_TOPIC = "topic"
    const val KEY_TEXT = "text"
    private const val MAX_UNREAD = 6
    private const val MAX_CHARS = 2000

    private data class Msg(val id: Long, val text: String, val time: Long)

    private val unread = mutableMapOf<Long, MutableList<Msg>>()
    private val titles = mutableMapOf<Long, String>()
    private val read = mutableSetOf<Long>() // message ids already read or answered
    private var localId = -1L

    fun ensureChannels(ctx: Context) {
        if (Build.VERSION.SDK_INT < 26) return
        val nm = ctx.getSystemService(NotificationManager::class.java)
        nm.createNotificationChannel(
            NotificationChannel(CHANNEL_MESSAGES, ctx.getString(R.string.channel_messages), NotificationManager.IMPORTANCE_HIGH)
        )
        nm.createNotificationChannel(
            NotificationChannel(CHANNEL_SERVICE, ctx.getString(R.string.channel_service), NotificationManager.IMPORTANCE_MIN)
        )
    }

    /** An event from GET /events. */
    fun onEvent(ctx: Context, ev: JSONObject) {
        val topic = ev.optLong("topic", 0L)
        val id = ev.optLong("id")
        val title = ev.optString("title", "")
        if (title.isNotEmpty()) titles[topic] = title
        if (id in read) return
        val text = render(ctx, ev)
        if (text.isBlank()) return
        val list = unread.getOrPut(topic) { mutableListOf() }
        val i = list.indexOfFirst { it.id == id }
        val msg = Msg(id, text.take(MAX_CHARS), ev.optLong("date", System.currentTimeMillis() / 1000) * 1000)
        if (i >= 0) list[i] = msg else if (ev.optBoolean("edit")) return else list.add(msg)
        while (list.size > MAX_UNREAD) list.removeAt(0)
        post(ctx, topic)
    }

    /** A note from the app itself inside a conversation (e.g. "I did not get which option"). */
    fun note(ctx: Context, topic: Long, text: String) {
        unread.getOrPut(topic) { mutableListOf() }.add(Msg(localId--, text, System.currentTimeMillis()))
        post(ctx, topic)
    }

    fun markRead(ctx: Context, topic: Long) {
        unread.remove(topic)?.forEach { read.add(it.id) }
        if (read.size > 5000) read.clear()
        NotificationManagerCompat.from(ctx).cancel(notificationId(topic))
    }

    private fun render(ctx: Context, ev: JSONObject): String {
        val parts = mutableListOf<String>()
        ev.optString("text", "").takeIf { it.isNotBlank() }?.let { parts.add(it) }
        when (ev.optString("media", "")) {
            "image" -> parts.add(ctx.getString(R.string.image))
            "audio" -> parts.add(ctx.getString(R.string.audio))
        }
        val choices = ev.optJSONObject("choices")
        if (choices != null) {
            parts.add(ctx.getString(R.string.answer_with, options(ctx, choices)))
            if (choices.optBoolean("free")) parts.add(ctx.getString(R.string.answer_or_speak))
        }
        return parts.joinToString("\n\n")
    }

    /** "1, Allow once; 2, Deny" from the choices of a question. */
    fun options(ctx: Context, choices: JSONObject): String {
        val btns = choices.optJSONArray("buttons") ?: return ""
        return (0 until btns.length()).joinToString("; ") { n ->
            val label = btns.getJSONObject(n).optString("label").replace(Regex("^\\d+[.)]\\s*"), "")
            ctx.getString(R.string.option, n + 1, label)
        }
    }

    private fun notificationId(topic: Long) = 1000 + (topic % 1_000_000).toInt()

    private fun post(ctx: Context, topic: Long) {
        val msgs = unread[topic].orEmpty()
        if (msgs.isEmpty()) return
        val prefs = Prefs(ctx)
        val agent = prefs.agent.ifEmpty { ctx.getString(R.string.agent_name) }
        val title = titles[topic].orEmpty()
        val sender = Person.Builder()
            .setName(if (title.isEmpty()) agent else "$agent · $title")
            .setKey("topic-$topic")
            .setBot(true)
            .build()
        val me = Person.Builder().setName(ctx.getString(R.string.me)).setKey("me").build()
        val style = NotificationCompat.MessagingStyle(me).setGroupConversation(false)
        msgs.forEach { style.addMessage(it.text, it.time, sender) }

        val code = notificationId(topic)
        val replyIntent = PendingIntent.getBroadcast(
            ctx, code * 2,
            Intent(ctx, ReplyReceiver::class.java).setAction(ACTION_REPLY).putExtra(EXTRA_TOPIC, topic),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_MUTABLE
        )
        val reply = NotificationCompat.Action.Builder(R.drawable.ic_notify, ctx.getString(R.string.reply), replyIntent)
            .setSemanticAction(NotificationCompat.Action.SEMANTIC_ACTION_REPLY)
            .setShowsUserInterface(false)
            .addRemoteInput(RemoteInput.Builder(KEY_TEXT).setLabel(ctx.getString(R.string.reply)).build())
            .build()
        val readIntent = PendingIntent.getBroadcast(
            ctx, code * 2 + 1,
            Intent(ctx, ReplyReceiver::class.java).setAction(ACTION_READ).putExtra(EXTRA_TOPIC, topic),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        val markRead = NotificationCompat.Action.Builder(R.drawable.ic_notify, ctx.getString(R.string.mark_read), readIntent)
            .setSemanticAction(NotificationCompat.Action.SEMANTIC_ACTION_MARK_AS_READ)
            .setShowsUserInterface(false)
            .build()
        val open = PendingIntent.getActivity(
            ctx, 0, Intent(ctx, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE
        )
        val n = NotificationCompat.Builder(ctx, CHANNEL_MESSAGES)
            .setSmallIcon(R.drawable.ic_notify)
            .setStyle(style)
            .setCategory(NotificationCompat.CATEGORY_MESSAGE)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setContentIntent(open)
            .setDeleteIntent(readIntent)
            .addAction(reply)
            .addInvisibleAction(markRead)
            .setAutoCancel(true)
            .build()
        try {
            NotificationManagerCompat.from(ctx).notify(code, n)
        } catch (_: SecurityException) {
            // notification permission not granted
        }
    }
}
