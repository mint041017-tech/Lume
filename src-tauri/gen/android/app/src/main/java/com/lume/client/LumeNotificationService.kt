package com.lume.client

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.graphics.drawable.Icon
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.os.IBinder
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL

/**
 * Foreground service that keeps the WebView-independent notification pipeline
 * alive while the app is in the background.
 *
 * Android WebView pauses JavaScript timers inside `onPause`, so the Vue client
 * cannot poll while backgrounded. This service runs the same polling logic
 * natively (channel activity, direct messages, friend requests, presence) and
 * posts Android system notifications; tapping one reopens MainActivity and
 * forwards the target to Vue through `window.__lumeNativeOpen`.
 *
 * The Rust side writes `session.json` (auth token) and `lume-notify.json`
 * (base URL, local DND override, last foreground activity cursor) into the
 * app data directory, which is where this service reads them from.
 */
class LumeNotificationService : Service() {
    private var thread: HandlerThread? = null
    private var handler: Handler? = null

    @Volatile
    private var stopped = false

    // Poll state. Only touched from the polling thread.
    private var activityBaselineReady = false
    private var dmBaselineReady = false
    private var friendsBaselineReady = false
    private var cursor: Long? = null
    private val notifiedMessageIds = LinkedHashSet<String>()
    private val knownInviteIds = HashSet<String>()
    private val knownNoticeIds = HashSet<String>()
    private val knownIncomingIds = HashSet<String>()
    private var knownDmLast = HashMap<String, String>()

    private var cachedSession: Session? = null
    private var cachedConfig: NotifyConfig? = null

    private val tick = object : Runnable {
        override fun run() {
            if (stopped) return
            if (appForeground) {
                stopSelf()
                return
            }
            try {
                val session = readSession()
                if (session == null) {
                    stopSelf()
                    return
                }
                poll(session)
            } catch (error: UnauthorizedError) {
                Log.i(TAG, "notification session is no longer authorized, stopping")
                stopSelf()
                return
            } catch (error: Throwable) {
                Log.w(TAG, "notification poll failed", error)
            }
            if (!stopped) {
                handler?.postDelayed(this, POLL_INTERVAL_MS)
            }
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        ensureChannels()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        try {
            startAsForeground()
        } catch (error: Throwable) {
            // Android 12+ 在后台启动前台服务受限时可能抛出异常：放弃本次启动，避免崩溃。
            Log.w(TAG, "cannot enter foreground", error)
            stopSelf()
            return START_NOT_STICKY
        }
        if (!shouldRun(this)) {
            stopForeground(STOP_FOREGROUND_REMOVE)
            stopSelf()
            return START_NOT_STICKY
        }
        if (thread == null) {
            val newThread = HandlerThread("lume-notifications")
            newThread.start()
            thread = newThread
            handler = Handler(newThread.looper).also { it.post(tick) }
        }
        return START_NOT_STICKY
    }

    override fun onTimeout(startId: Int, fgsType: Int) {
        stopSelf()
    }

    override fun onDestroy() {
        stopped = true
        handler?.removeCallbacksAndMessages(null)
        thread?.quitSafely()
        handler = null
        thread = null
        super.onDestroy()
    }

    private fun startAsForeground() {
        val launch = Intent(this, MainActivity::class.java).apply {
            addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
        }
        val pending = PendingIntent.getActivity(
            this,
            REQUEST_BACKGROUND,
            launch,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        val builder = notificationBuilder(CHANNEL_BACKGROUND)
            .setSmallIcon(R.drawable.ic_stat_lume)
            .setContentTitle("Lume 正在后台接收消息")
            .setContentText("有新消息时会通知你")
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setShowWhen(false)
            .setCategory(Notification.CATEGORY_SERVICE)
            .setContentIntent(pending)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            builder.setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE)
        }
        val notification = builder.build()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(
                NOTIFICATION_ID_BACKGROUND,
                notification,
                ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
            )
        } else {
            startForeground(NOTIFICATION_ID_BACKGROUND, notification)
        }
    }

    private fun notificationBuilder(channelId: String): Notification.Builder {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            Notification.Builder(this, channelId)
        } else {
            Notification.Builder(this)
        }
    }

    private fun ensureChannels() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val manager = getSystemService(NotificationManager::class.java) ?: return
        val background = NotificationChannel(
            CHANNEL_BACKGROUND,
            "后台消息接收",
            NotificationManager.IMPORTANCE_LOW
        ).apply {
            description = "应用在后台时保持消息接收的常驻通知"
            setShowBadge(false)
            setSound(null, null)
            enableVibration(false)
        }
        val messages = NotificationChannel(
            CHANNEL_MESSAGES,
            "消息通知",
            NotificationManager.IMPORTANCE_HIGH
        ).apply {
            description = "频道消息、私聊、好友申请与语音邀请通知"
            setShowBadge(true)
            lockscreenVisibility = Notification.VISIBILITY_PUBLIC
        }
        manager.createNotificationChannel(background)
        manager.createNotificationChannel(messages)
    }

    // ---------------------------------------------------------------------
    // Polling
    // ---------------------------------------------------------------------

    private fun poll(session: Session) {
        val config = readConfig()
        val base = config.baseUrl.trimEnd('/')
        var suppress = false
        if (!config.ignoreDnd) {
            try {
                val body = requestJson("$base/api/auth/presence", session.token)
                val presence = JSONObject(body).optJSONObject("presence")
                suppress = presence?.optString("status") == "dnd"
            } catch (error: UnauthorizedError) {
                throw error
            } catch (error: Throwable) {
                // Presence is best-effort; when unknown, keep notifying.
                Log.w(TAG, "presence check failed", error)
            }
        }
        pollChannelActivity(base, session, config, suppress)
        pollDirectMessages(base, session, suppress)
        pollFriendRequests(base, session, suppress)
    }

    private fun pollChannelActivity(
        base: String,
        session: Session,
        config: NotifyConfig,
        suppress: Boolean
    ) {
        val currentCursor = cursor ?: config.cursor
        val url = if (currentCursor != null) {
            "$base/api/channels/activity?since=$currentCursor"
        } else {
            "$base/api/channels/activity"
        }
        val data = try {
            JSONObject(requestJson(url, session.token))
        } catch (error: UnauthorizedError) {
            throw error
        } catch (error: Throwable) {
            Log.w(TAG, "activity poll failed", error)
            return
        }
        val firstActivity = !activityBaselineReady
        val nextCursor = data.optLong("cursor", 0L)
        if (nextCursor > 0L) {
            cursor = maxOf(cursor ?: config.cursor ?: 0L, nextCursor)
        }

        val messages = data.optJSONArray("messages") ?: JSONArray()
        for (index in 0 until messages.length()) {
            val message = messages.optJSONObject(index) ?: continue
            val id = message.optString("id")
            if (id.isEmpty()) continue
            if (!notifiedMessageIds.add(id)) continue
            if (suppress || appForeground || stopped) continue
            val groupName = message.optString("groupName")
            val channelName = message.optString("channelName")
            val authorName = message.optString("authorName")
            val content = message.optString("content")
            val hasAttachment = message.optBoolean("hasAttachment", false)
            val preview = previewText(content, if (hasAttachment) "[文件]" else "[新消息]")
            val target = JSONObject()
                .put("type", "channel")
                .put("groupId", message.optString("groupId"))
                .put("channelId", message.optString("channelId"))
            notifyMessage(
                "$groupName · #$channelName",
                "$authorName：$preview",
                preview,
                target
            )
        }
        pruneNotifiedMessages()

        val invites = data.optJSONArray("voiceInvites") ?: JSONArray()
        val inviteIds = HashSet<String>()
        for (index in 0 until invites.length()) {
            val invite = invites.optJSONObject(index) ?: continue
            val id = invite.optString("id")
            if (id.isEmpty()) continue
            inviteIds.add(id)
            if (firstActivity || knownInviteIds.contains(id)) continue
            if (suppress || appForeground || stopped) continue
            val fromName = optText(invite, "fromUserName").ifEmpty { "好友" }
            val groupName = optText(invite, "groupName")
            val channelName = optText(invite, "channelName")
            val target = JSONObject()
                .put("type", "voice_invite")
                .put("groupId", invite.optString("groupId"))
                .put("channelId", invite.optString("channelId"))
            notifyMessage(
                "语音邀请 · $fromName",
                "邀请你加入「$groupName · $channelName」",
                "邀请你加入「$groupName · $channelName」",
                target
            )
        }
        knownInviteIds.clear()
        knownInviteIds.addAll(inviteIds)

        val notices = data.optJSONArray("dmNotices") ?: JSONArray()
        val noticeIds = HashSet<String>()
        for (index in 0 until notices.length()) {
            val notice = notices.optJSONObject(index) ?: continue
            val id = notice.optString("id")
            if (id.isEmpty()) continue
            noticeIds.add(id)
            if (firstActivity || knownNoticeIds.contains(id)) continue
            if (suppress || appForeground || stopped) continue
            val content = notice.optString("content")
            notifyMessage(
                "Lume 私聊通知",
                content,
                content,
                JSONObject().put("type", "dm_notice")
            )
        }
        knownNoticeIds.clear()
        knownNoticeIds.addAll(noticeIds)

        activityBaselineReady = true
    }

    private fun pollDirectMessages(base: String, session: Session, suppress: Boolean) {
        val data = try {
            JSONObject(requestJson("$base/api/dms", session.token))
        } catch (error: UnauthorizedError) {
            throw error
        } catch (error: Throwable) {
            Log.w(TAG, "dm threads poll failed", error)
            return
        }
        val threads = data.optJSONArray("threads") ?: JSONArray()
        val nextKnown = HashMap<String, String>()
        val firstRun = !dmBaselineReady
        for (index in 0 until threads.length()) {
            val thread = threads.optJSONObject(index) ?: continue
            val threadId = thread.optString("id")
            if (threadId.isEmpty()) continue
            val last = thread.optJSONObject("lastMessage")
            val lastId = last?.optString("id") ?: ""
            nextKnown[threadId] = lastId
            if (firstRun || last == null || lastId.isEmpty()) continue
            if (knownDmLast[threadId] == lastId) continue
            val senderId = last.optString("senderId")
            if (senderId == session.userId) continue
            if (thread.optInt("unreadCount", 0) <= 0) continue
            if (suppress || appForeground || stopped) continue
            val peer = thread.optJSONObject("peer")
            val peerId = peer?.optString("id") ?: ""
            if (peerId.isEmpty()) continue
            val name = optText(thread, "remark").ifEmpty {
                optText(peer, "displayName").ifEmpty { optText(peer, "username") }
            }
            val title = if (thread.optBoolean("stranger", false)) "陌生人私聊" else "私聊消息"
            val preview = previewText(last.optString("content"), "[新消息]")
            notifyMessage(
                "$title · $name",
                preview,
                preview,
                JSONObject().put("type", "dm").put("peerId", peerId)
            )
        }
        knownDmLast = nextKnown
        dmBaselineReady = true
    }

    private fun pollFriendRequests(base: String, session: Session, suppress: Boolean) {
        val data = try {
            JSONObject(requestJson("$base/api/friends", session.token))
        } catch (error: UnauthorizedError) {
            throw error
        } catch (error: Throwable) {
            Log.w(TAG, "friends poll failed", error)
            return
        }
        val incoming = data.optJSONArray("incoming") ?: JSONArray()
        val current = HashSet<String>()
        val firstRun = !friendsBaselineReady
        for (index in 0 until incoming.length()) {
            val request = incoming.optJSONObject(index) ?: continue
            val id = request.optString("id")
            if (id.isEmpty()) continue
            current.add(id)
            if (firstRun || knownIncomingIds.contains(id)) continue
            if (suppress || appForeground || stopped) continue
            val profile = request.optJSONObject("profile")
            val name = optText(profile, "displayName").ifEmpty {
                optText(profile, "username")
            }.ifEmpty { "好友" }
            notifyMessage(
                "好友申请",
                "$name 请求添加你为好友",
                "$name 请求添加你为好友",
                JSONObject().put("type", "friends_pending")
            )
        }
        knownIncomingIds.clear()
        knownIncomingIds.addAll(current)
        friendsBaselineReady = true
    }

    // ---------------------------------------------------------------------
    // Notifications
    // ---------------------------------------------------------------------

    private fun notifyMessage(title: String, body: String, bigText: String, target: JSONObject) {
        if (appForeground || stopped) return
        val prefs = getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        val id = prefs.getInt(KEY_NEXT_ID, FIRST_MESSAGE_ID)
        prefs.edit().putInt(KEY_NEXT_ID, id + 1).apply()
        val ids = readMessageIds(prefs)
        ids.add(id)
        writeMessageIds(prefs, ids)

        val intent = Intent(this, MainActivity::class.java).apply {
            addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
            putExtra(MainActivity.EXTRA_TARGET_TYPE, target.optString("type"))
            if (target.has("groupId")) putExtra(MainActivity.EXTRA_GROUP_ID, target.optString("groupId"))
            if (target.has("channelId")) putExtra(MainActivity.EXTRA_CHANNEL_ID, target.optString("channelId"))
            if (target.has("peerId")) putExtra(MainActivity.EXTRA_PEER_ID, target.optString("peerId"))
        }
        val pending = PendingIntent.getActivity(
            this,
            id,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        val builder = notificationBuilder(CHANNEL_MESSAGES)
            .setSmallIcon(R.drawable.ic_stat_lume)
            .setContentTitle(title)
            .setContentText(body)
            .setStyle(Notification.BigTextStyle().bigText(if (bigText.isEmpty()) body else bigText))
            .setAutoCancel(true)
            .setShowWhen(true)
            .setWhen(System.currentTimeMillis())
            .setCategory(Notification.CATEGORY_MESSAGE)
            .setVisibility(Notification.VISIBILITY_PUBLIC)
            .setContentIntent(pending)
            .setGroup(GROUP_MESSAGES)
        val manager = getSystemService(NotificationManager::class.java) ?: return
        manager.notify(id, builder.build())
    }

    private fun pruneNotifiedMessages() {
        while (notifiedMessageIds.size > MAX_TRACKED_MESSAGES) {
            val iterator = notifiedMessageIds.iterator()
            if (!iterator.hasNext()) break
            iterator.next()
            iterator.remove()
        }
    }

    // ---------------------------------------------------------------------
    // Session / config files (shared with Rust in the app data directory)
    // ---------------------------------------------------------------------

    private fun readSession(): Session? {
        val file = sessionFile(this)
        val parsed = try {
            if (!file.exists()) {
                cachedSession = null
                return null
            }
            val root = JSONObject(file.readText())
            val token = root.optString("token")
            val user = root.optJSONObject("user")
            val userId = user?.optString("id") ?: ""
            if (token.isEmpty()) null else Session(token, userId)
        } catch (error: Throwable) {
            // The Rust side may be rewriting the file; retry once before giving up.
            try {
                Thread.sleep(60)
                val root = JSONObject(file.readText())
                val token = root.optString("token")
                val user = root.optJSONObject("user")
                if (token.isEmpty()) null else Session(token, user?.optString("id") ?: "")
            } catch (retryError: Throwable) {
                cachedSession
            }
        } ?: return null
        cachedSession = parsed
        return parsed
    }

    private fun readConfig(): NotifyConfig {
        val file = notifyConfigFile(this)
        val parsed = try {
            if (!file.exists()) {
                NotifyConfig(DEFAULT_BASE_URL, false, null)
            } else {
                val root = JSONObject(file.readText())
                val base = root.optString("baseUrl").ifEmpty { DEFAULT_BASE_URL }
                val ignoreDnd = root.optBoolean("ignoreDnd", false)
                val cursorValue = if (root.has("cursor") && !root.isNull("cursor")) {
                    root.optLong("cursor", 0L).takeIf { it > 0L }
                } else {
                    null
                }
                NotifyConfig(base, ignoreDnd, cursorValue)
            }
        } catch (error: Throwable) {
            cachedConfig ?: NotifyConfig(DEFAULT_BASE_URL, false, null)
        }
        cachedConfig = parsed
        return parsed
    }

    // ---------------------------------------------------------------------
    // HTTP
    // ---------------------------------------------------------------------

    private fun requestJson(url: String, token: String): String {
        val connection = (URL(url).openConnection() as HttpURLConnection).apply {
            requestMethod = "GET"
            connectTimeout = CONNECT_TIMEOUT_MS
            readTimeout = READ_TIMEOUT_MS
            setRequestProperty("Authorization", "Bearer $token")
            setRequestProperty("Accept", "application/json")
        }
        try {
            val status = connection.responseCode
            if (status == HttpURLConnection.HTTP_UNAUTHORIZED || status == HttpURLConnection.HTTP_FORBIDDEN) {
                throw UnauthorizedError()
            }
            if (status < 200 || status >= 300) {
                throw IOException("HTTP $status for $url")
            }
            return connection.inputStream.bufferedReader(Charsets.UTF_8).use { it.readText() }
        } finally {
            connection.disconnect()
        }
    }

    /** org.json's optString turns a JSON null into the literal "null"; keep it empty instead. */
    private fun optText(json: JSONObject?, name: String): String {
        if (json == null || json.isNull(name)) return ""
        return json.optString(name, "").trim()
    }

    private fun previewText(content: String, fallback: String): String {
        val trimmed = content.trim()
        if (trimmed.isEmpty()) return fallback
        return if (trimmed.length > PREVIEW_LIMIT) {
            trimmed.substring(0, PREVIEW_LIMIT) + "…"
        } else {
            trimmed
        }
    }

    private data class Session(val token: String, val userId: String)

    private data class NotifyConfig(
        val baseUrl: String,
        val ignoreDnd: Boolean,
        val cursor: Long?
    )

    private class UnauthorizedError : Exception()

    companion object {
        private const val TAG = "LumeNotify"
        private const val CHANNEL_BACKGROUND = "lume_background"
        private const val CHANNEL_MESSAGES = "lume_messages"
        private const val GROUP_MESSAGES = "lume_messages_group"
        private const val NOTIFICATION_ID_BACKGROUND = 1002
        private const val REQUEST_BACKGROUND = 21
        private const val PREFS = "lume_notify"
        private const val KEY_NEXT_ID = "next_id"
        private const val KEY_MESSAGE_IDS = "message_ids"
        private const val FIRST_MESSAGE_ID = 2100
        private const val MAX_TRACKED_MESSAGES = 500
        private const val PREVIEW_LIMIT = 80
        private const val POLL_INTERVAL_MS = 5000L
        private const val CONNECT_TIMEOUT_MS = 3000
        private const val READ_TIMEOUT_MS = 4000
        private const val DEFAULT_BASE_URL = "http://10.0.2.2:8787"

        /** Set by MainActivity so the service never posts notifications over a foreground app. */
        @Volatile
        var appForeground: Boolean = false

        fun sessionFile(context: Context): File = File(context.dataDir, "session.json")

        fun notifyConfigFile(context: Context): File = File(context.dataDir, "lume-notify.json")

        fun hasNotificationPermission(context: Context): Boolean {
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return true
            return context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) ==
                PackageManager.PERMISSION_GRANTED
        }

        /** Only run when there is a persisted login and the user allows notifications. */
        fun shouldRun(context: Context): Boolean {
            val session = sessionFile(context)
            if (!session.exists() || session.length() == 0L) return false
            return hasNotificationPermission(context)
        }

        fun start(context: Context) {
            if (!shouldRun(context)) return
            val intent = Intent(context, LumeNotificationService::class.java)
            try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    context.startForegroundService(intent)
                } else {
                    context.startService(intent)
                }
            } catch (error: Throwable) {
                Log.w(TAG, "cannot start notification service", error)
            }
        }

        fun stop(context: Context) {
            context.stopService(Intent(context, LumeNotificationService::class.java))
        }

        /** Cancel all message notifications posted by the background service. */
        fun cancelMessageNotifications(context: Context) {
            val prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            val ids = readMessageIds(prefs)
            if (ids.isEmpty()) return
            val manager = context.getSystemService(NotificationManager::class.java)
            for (id in ids) manager?.cancel(id)
            writeMessageIds(prefs, HashSet())
        }

        private fun readMessageIds(prefs: android.content.SharedPreferences): MutableSet<Int> {
            val raw = prefs.getString(KEY_MESSAGE_IDS, "") ?: ""
            val result = HashSet<Int>()
            for (part in raw.split(',')) {
                val value = part.trim().toIntOrNull() ?: continue
                result.add(value)
            }
            return result
        }

        private fun writeMessageIds(prefs: android.content.SharedPreferences, ids: Set<Int>) {
            prefs.edit().putString(KEY_MESSAGE_IDS, ids.joinToString(",")).apply()
        }
    }
}
