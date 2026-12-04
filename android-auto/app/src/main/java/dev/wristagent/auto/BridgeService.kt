package dev.wristagent.auto

import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.util.Log
import androidx.car.app.connection.CarConnection
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import androidx.lifecycle.Observer
import kotlin.concurrent.thread

/**
 * Keeps a long poll open on GET /events and turns every agent message into a notification.
 * With "only while connected to Android Auto" on, it stays idle until the phone projects to a car.
 */
class BridgeService : Service() {
    @Volatile private var running = false
    @Volatile private var inCar = false
    private var worker: Thread? = null
    private val main = Handler(Looper.getMainLooper())
    private var carConnection: CarConnection? = null
    private val carObserver = Observer<Int> { type ->
        inCar = type == CarConnection.CONNECTION_TYPE_PROJECTION
        updateForeground()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        Notifier.ensureChannels(this)
        startInForeground()
        carConnection = CarConnection(this).also { it.type.observeForever(carObserver) }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (!running) {
            running = true
            worker = thread(name = "bridge-events") { loop() }
        }
        return START_STICKY
    }

    override fun onDestroy() {
        running = false
        worker?.interrupt()
        carConnection?.type?.removeObserver(carObserver)
        super.onDestroy()
    }

    private fun loop() {
        var boot = ""
        var seq = 0L
        var backoff = 1000L
        while (running) {
            try {
                val prefs = Prefs(this)
                if (!prefs.configured || (prefs.carOnly && !inCar)) {
                    boot = "" // start fresh when we come back: no backlog of old messages
                    Thread.sleep(3000)
                    continue
                }
                val r = Bridge.get(this, "/events?boot=$boot&after=$seq&wait=25", timeoutMs = 40000)
                val events = r.optJSONArray("events")
                if (events != null) {
                    for (i in 0 until events.length()) {
                        val ev = events.getJSONObject(i)
                        main.post { Notifier.onEvent(this, ev) }
                    }
                }
                boot = r.optString("boot", "")
                seq = r.optLong("seq", 0L)
                backoff = 1000L
            } catch (_: InterruptedException) {
                break
            } catch (e: Exception) {
                Log.w(TAG, "events: ${e.javaClass.simpleName}: ${e.message}")
                try {
                    Thread.sleep(backoff)
                } catch (_: InterruptedException) {
                    break
                }
                backoff = (backoff * 2).coerceAtMost(30000L)
            }
        }
    }

    private fun foregroundNotification() = NotificationCompat.Builder(this, Notifier.CHANNEL_SERVICE)
        .setSmallIcon(R.drawable.ic_notify)
        .setContentTitle(getString(R.string.app_name))
        .setContentText(getString(if (Prefs(this).carOnly && !inCar) R.string.service_waiting_car else R.string.service_text))
        .setOngoing(true)
        .setPriority(NotificationCompat.PRIORITY_MIN)
        .setContentIntent(PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE))
        .build()

    private fun startInForeground() {
        if (Build.VERSION.SDK_INT >= 34) {
            startForeground(FG_ID, foregroundNotification(), ServiceInfo.FOREGROUND_SERVICE_TYPE_REMOTE_MESSAGING)
        } else {
            startForeground(FG_ID, foregroundNotification())
        }
    }

    private fun updateForeground() {
        try {
            NotificationManagerCompat.from(this).notify(FG_ID, foregroundNotification())
        } catch (_: SecurityException) {
        }
    }

    companion object {
        private const val TAG = "WristAgentAuto"
        private const val FG_ID = 1

        fun start(ctx: Context) = ContextCompat.startForegroundService(ctx, Intent(ctx, BridgeService::class.java))

        fun stop(ctx: Context) = ctx.stopService(Intent(ctx, BridgeService::class.java))
    }
}
