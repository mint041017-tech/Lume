package com.lume.client

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder

/**
 * Foreground service that keeps the microphone available while a voice
 * channel is active, and tells the user through a persistent notification.
 */
class LumeVoiceService : Service() {
    private var groupName: String = ""
    private var channelName: String = ""
    private var muted: Boolean = false

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        ensureChannel()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent != null) {
            if (intent.hasExtra(EXTRA_GROUP_NAME)) {
                groupName = intent.getStringExtra(EXTRA_GROUP_NAME) ?: ""
            }
            if (intent.hasExtra(EXTRA_CHANNEL_NAME)) {
                channelName = intent.getStringExtra(EXTRA_CHANNEL_NAME) ?: ""
            }
            if (intent.hasExtra(EXTRA_MUTED)) {
                muted = intent.getBooleanExtra(EXTRA_MUTED, false)
            }
        }
        val notification = buildNotification()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(
                NOTIFICATION_ID,
                notification,
                ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
            )
        } else {
            startForeground(NOTIFICATION_ID, notification)
        }
        return START_NOT_STICKY
    }

    private fun buildNotification(): Notification {
        val location = listOf(groupName.trim(), channelName.trim())
            .filter { it.isNotEmpty() }
            .joinToString(" · ")
            .ifEmpty { "Lume 语音" }
        val contentIntent = PendingIntent.getActivity(
            this,
            REQUEST_OPEN,
            Intent(this, MainActivity::class.java).apply {
                addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
            },
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        val builder = (if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            Notification.Builder(this, CHANNEL_ID)
        } else {
            Notification.Builder(this)
        })
            .setSmallIcon(R.drawable.ic_stat_lume)
            .setContentTitle(if (muted) "已静音" else "正在发言")
            .setContentText(location)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setShowWhen(false)
            .setCategory(Notification.CATEGORY_CALL)
            .setVisibility(Notification.VISIBILITY_PUBLIC)
            .setContentIntent(contentIntent)
        return builder.build()
    }

    private fun ensureChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val channel = NotificationChannel(
                CHANNEL_ID,
                "语音通话",
                NotificationManager.IMPORTANCE_LOW
            )
            channel.description = "语音频道进行中的常驻通知"
            channel.setShowBadge(false)
            channel.lockscreenVisibility = Notification.VISIBILITY_PUBLIC
            getSystemService(NotificationManager::class.java)?.createNotificationChannel(channel)
        }
    }

    companion object {
        private const val CHANNEL_ID = "lume_voice"
        private const val NOTIFICATION_ID = 1001
        private const val REQUEST_OPEN = 11

        private const val EXTRA_GROUP_NAME = "lume_voice_group"
        private const val EXTRA_CHANNEL_NAME = "lume_voice_channel"
        private const val EXTRA_MUTED = "lume_voice_muted"

        fun start(
            context: Context,
            groupName: String = "",
            channelName: String = "",
            muted: Boolean = false
        ) {
            val intent = Intent(context, LumeVoiceService::class.java).apply {
                putExtra(EXTRA_GROUP_NAME, groupName)
                putExtra(EXTRA_CHANNEL_NAME, channelName)
                putExtra(EXTRA_MUTED, muted)
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                context.startForegroundService(intent)
            } else {
                context.startService(intent)
            }
        }

        fun update(
            context: Context,
            groupName: String,
            channelName: String,
            muted: Boolean
        ) {
            start(context, groupName, channelName, muted)
        }

        fun stop(context: Context) {
            context.stopService(Intent(context, LumeVoiceService::class.java))
        }
    }
}
