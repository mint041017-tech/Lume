package com.lume.client

import android.content.Context
import android.os.Handler
import android.os.Looper
import io.agora.rtc2.ChannelMediaOptions
import io.agora.rtc2.Constants
import io.agora.rtc2.IRtcEngineEventHandler
import io.agora.rtc2.RtcEngine
import io.agora.rtc2.RtcEngineConfig
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * Thin Android bridge over the Agora voice SDK.
 *
 * The Rust side owns room state, token renewal and UI events. This class only
 * applies control calls and converts SDK callbacks into the same event codes
 * used by the Windows C++ adapter (native/include/lume_agora.h).
 */
class AgoraVoice private constructor(context: Context, appId: String) {
    private val appContext = context.applicationContext
    private val events = ConcurrentLinkedQueue<String>()
    private var engine: RtcEngine? = null
    private var callStateWatcher: LumeCallStateWatcher? = null
    @Volatile private var micMuted = false
    private val mainHandler = Handler(Looper.getMainLooper())

    /**
     * Agora's video module creates an android.os.Handler with the calling
     * thread's Looper. Rust calls us on a JNI-attached thread with no Looper,
     * so video setup (enableVideo etc.) must be executed on the main thread.
     */
    private fun <T> runOnMain(block: () -> T): T {
        android.util.Log.i(
            "LumeAgora",
            "runOnMain thread=${Thread.currentThread().name} sameMain=${
                Looper.myLooper() == Looper.getMainLooper()
            }"
        )
        if (Looper.myLooper() == Looper.getMainLooper()) return block()
        val latch = CountDownLatch(1)
        var result: T? = null
        var error: Throwable? = null
        mainHandler.post {
            try {
                result = block()
            } catch (t: Throwable) {
                error = t
            } finally {
                latch.countDown()
            }
        }
        if (!latch.await(5, TimeUnit.SECONDS)) {
            throw IllegalStateException("main thread timeout during Agora voice setup")
        }
        error?.let { throw it }
        @Suppress("UNCHECKED_CAST")
        return result as T
    }

    /**
     * ScreenShareOverlay.clear() mutes the uid after a share stops to save
     * bandwidth. The SDK keeps that mute across the next publish, so a later
     * screen share produces no RemoteVideoState callbacks at all. Whenever the
     * remote side reports video re-enabled, undo our own mute and resubscribe.
     */
    private fun resumeRemoteVideo(uid: Int) {
        try {
            val rc = engine?.muteRemoteVideoStream(uid, false) ?: -1
            android.util.Log.i("LumeAgora", "resumeRemoteVideo uid=$uid rc=$rc")
        } catch (t: Throwable) {
            android.util.Log.e("LumeAgora", "resumeRemoteVideo uid=$uid failed", t)
        }
    }

    private val handler = object : IRtcEngineEventHandler() {
        override fun onError(err: Int) {
            push(6, code = err)
        }

        override fun onJoinChannelSuccess(channel: String?, uid: Int, elapsed: Int) {
            push(1, uid = uid, elapsed = elapsed, channel = channel)
        }

        override fun onRejoinChannelSuccess(channel: String?, uid: Int, elapsed: Int) {
            push(2, uid = uid, elapsed = elapsed, channel = channel)
        }

        override fun onUserJoined(uid: Int, elapsed: Int) {
            push(3, uid = uid, elapsed = elapsed)
        }

        override fun onUserOffline(uid: Int, reason: Int) {
            push(4, uid = uid, reason = reason)
        }

        override fun onLeaveChannel(stats: IRtcEngineEventHandler.RtcStats?) {
            push(5)
        }

        override fun onTokenPrivilegeWillExpire(token: String?) {
            push(7)
        }

        override fun onRequestToken() {
            push(7)
        }

        override fun onConnectionStateChanged(state: Int, reason: Int) {
            push(8, code = state, reason = reason)
        }

        override fun onLocalAudioStateChanged(state: Int, error: Int) {
            push(9, code = state, reason = error)
        }

        override fun onRemoteAudioStateChanged(uid: Int, state: Int, reason: Int, elapsed: Int) {
            push(10, code = state, reason = reason, uid = uid, elapsed = elapsed)
        }

        override fun onAudioVolumeIndication(
            speakers: Array<IRtcEngineEventHandler.AudioVolumeInfo>?,
            totalVolume: Int
        ) {
            speakers?.forEach { speaker ->
                push(11, code = speaker.volume, reason = totalVolume, uid = speaker.uid)
            }
        }

        override fun onUserInfoUpdated(uid: Int, info: io.agora.rtc2.UserInfo?) {
            push(12, uid = uid, userAccount = info?.userAccount)
        }

        override fun onAudioPublishStateChanged(
            channel: String?,
            oldState: Int,
            newState: Int,
            elapseSinceLastState: Int
        ) {
            push(13, code = newState, reason = oldState, elapsed = elapseSinceLastState, channel = channel)
        }

        override fun onVideoPublishStateChanged(
            sourceType: Constants.VideoSourceType?,
            channel: String?,
            oldState: Int,
            newState: Int,
            elapseSinceLastState: Int
        ) {
            push(
                14,
                code = newState,
                reason = oldState,
                elapsed = elapseSinceLastState,
                channel = channel,
                sourceType = sourceType?.getValue() ?: -1
            )
        }

        override fun onRemoteVideoStateChanged(uid: Int, state: Int, reason: Int, elapsed: Int) {
            push(15, code = state, reason = reason, uid = uid, elapsed = elapsed)
        }

        override fun onFirstRemoteVideoFrame(uid: Int, width: Int, height: Int, elapsed: Int) {
            push(16, uid = uid, width = width, height = height, elapsed = elapsed)
        }

        /** Legacy alias of onFirstRemoteVideoFrame; log it in case the SDK still calls it. */
        override fun onFirstRemoteVideoDecoded(uid: Int, width: Int, height: Int, elapsed: Int) {
            android.util.Log.i("LumeAgora", "onFirstRemoteVideoDecoded uid=$uid w=$width h=$height")
            push(16, uid = uid, width = width, height = height, elapsed = elapsed)
        }

        override fun onRemoteVideoStats(stats: IRtcEngineEventHandler.RemoteVideoStats?) {
            android.util.Log.i(
                "LumeAgora",
                "remoteVideoStats uid=${stats?.uid} w=${stats?.width} h=${stats?.height} bitrate=${stats?.receivedBitrate} fps=${stats?.decoderOutputFrameRate}"
            )
        }

        override fun onVideoSubscribeStateChanged(
            channel: String?,
            uid: Int,
            oldState: Int,
            newState: Int,
            elapseSinceLastState: Int
        ) {
            android.util.Log.i("LumeAgora", "videoSubscribeState uid=$uid old=$oldState new=$newState")
        }

        override fun onUserEnableVideo(uid: Int, enabled: Boolean) {
            android.util.Log.i("LumeAgora", "onUserEnableVideo uid=$uid enabled=$enabled")
            if (enabled) resumeRemoteVideo(uid)
        }

        override fun onUserMuteVideo(uid: Int, muted: Boolean) {
            android.util.Log.i("LumeAgora", "onUserMuteVideo uid=$uid muted=$muted")
            if (!muted) resumeRemoteVideo(uid)
        }

        override fun onFirstLocalVideoFrame(
            sourceType: Constants.VideoSourceType?,
            width: Int,
            height: Int,
            elapsed: Int
        ) {
            push(17, width = width, height = height, elapsed = elapsed, sourceType = sourceType?.getValue() ?: -1)
        }

        override fun onLocalVideoStateChanged(sourceType: Constants.VideoSourceType?, state: Int, error: Int) {
            push(18, code = state, reason = error, sourceType = sourceType?.getValue() ?: -1)
        }

        override fun onVideoSizeChanged(
            sourceType: Constants.VideoSourceType?,
            uid: Int,
            width: Int,
            height: Int,
            rotation: Int
        ) {
            push(19, code = rotation, uid = uid, width = width, height = height, sourceType = sourceType?.getValue() ?: -1)
        }

        override fun onUserStateChanged(uid: Int, state: Int) {
            push(20, uid = uid, code = state)
        }

        override fun onStreamMessage(uid: Int, streamId: Int, data: ByteArray?) {
            val bytes = data ?: ByteArray(0)
            push(21, code = streamId, reason = bytes.size, uid = uid, message = String(bytes, Charsets.UTF_8))
        }
    }

    init {
        val created = runOnMain {
            val config = RtcEngineConfig()
            config.mContext = context.applicationContext
            config.mAppId = appId
            config.mChannelProfile = Constants.CHANNEL_PROFILE_LIVE_BROADCASTING
            config.mAudioScenario = Constants.AUDIO_SCENARIO_GAME_STREAMING
            config.mEventHandler = handler
            val engine = RtcEngine.create(config)
                ?: throw IllegalStateException("Agora RtcEngine.create returned null")
            engine.enableAudio()
            // S14: enable the video module so remote screen-share video can be
            // subscribed later. No local capture is started. Do NOT call
            // muteAllRemoteVideoStreams(true): it also suppresses remote video
            // state callbacks, which are what makes the share UI appear. In a
            // voice-only channel nobody publishes video, so there is no added
            // bandwidth; ScreenShareOverlay unmutes only the uid it watches.
            val videoRc = engine.enableVideo()
            android.util.Log.i("LumeAgora", "enableVideo rc=$videoRc")
            engine.setAudioProfile(
                Constants.AUDIO_PROFILE_SPEECH_STANDARD,
                Constants.AUDIO_SCENARIO_GAME_STREAMING
            )
            engine.enableAudioVolumeIndication(200, 3, true)
            engine
        }
        engine = created
        // PhoneStateListener() creates a Handler on the calling thread, so the
        // watcher (and its listener) must also be constructed on the main
        // looper when this constructor runs on a JNI-attached thread.
        callStateWatcher = runOnMain {
            LumeCallStateWatcher(appContext) { state, incoming ->
                handleCallState(state, incoming)
            }.also { watcher ->
                try {
                    watcher.start()
                } catch (_: Throwable) {
                    // Call-state observation is best-effort (permission / device quirks).
                }
            }
        }
    }

    fun join(token: String, channelName: String, userAccount: String): Int {
        val current = engine ?: return -1
        return try {
            LumeVoiceService.start(appContext)
            runOnMain {
                val options = ChannelMediaOptions()
                options.channelProfile = Constants.CHANNEL_PROFILE_LIVE_BROADCASTING
                options.clientRoleType = Constants.CLIENT_ROLE_BROADCASTER
                options.publishMicrophoneTrack = true
                options.publishCameraTrack = false
                options.autoSubscribeAudio = true
                options.autoSubscribeVideo = true
                current.joinChannelWithUserAccount(token, channelName, userAccount, options)
            }
        } catch (t: Throwable) {
            lastError = t.message ?: t.javaClass.simpleName
            LumeVoiceService.stop(appContext)
            -2
        }
    }

    fun renewToken(token: String): Int {
        val current = engine ?: return -1
        return try {
            current.renewToken(token)
        } catch (t: Throwable) {
            lastError = t.message ?: t.javaClass.simpleName
            -2
        }
    }

    fun leave(): Int {
        val current = engine ?: return 0
        return try {
            LumeVoiceService.stop(appContext)
            ScreenShareOverlay.clearAll(current)
            current.leaveChannel()
        } catch (t: Throwable) {
            lastError = t.message ?: t.javaClass.simpleName
            -2
        }
    }

    fun setMuted(muted: Boolean): Int {
        val current = engine ?: return -1
        val result = current.muteLocalAudioStream(muted)
        if (result == 0) micMuted = muted
        return result
    }

    fun setSpeakerEnabled(enabled: Boolean): Int {
        val current = engine ?: return -1
        return current.setEnableSpeakerphone(enabled)
    }

    fun setRecordingVolume(volume: Int): Int {
        val current = engine ?: return -1
        return current.adjustRecordingSignalVolume(volume.coerceIn(0, 400))
    }

    fun setPlaybackVolume(volume: Int): Int {
        val current = engine ?: return -1
        return current.adjustPlaybackSignalVolume(volume.coerceIn(0, 400))
    }

    fun setUserPlaybackVolume(uid: Int, volume: Int): Int {
        val current = engine ?: return -1
        return current.adjustUserPlaybackSignalVolume(uid, volume.coerceIn(0, 400))
    }

    /**
     * Agora AI noise suppression (AINS) for the local microphone.
     *
     * mode: 0 = balanced, 1 = aggressive, 2 = aggressive + low latency
     * (the Java SDK takes the raw enum value; it exposes no Constants field).
     */
    fun setNoiseSuppression(enabled: Boolean, mode: Int): Int {
        val current = engine ?: return -1
        val ainsMode = when (mode) {
            1 -> 1
            2 -> 2
            else -> 0
        }
        return try {
            current.setAINSMode(enabled, ainsMode)
        } catch (t: Throwable) {
            lastError = t.message ?: t.javaClass.simpleName
            -1
        }
    }

    /**
     * Refresh the foreground-service notification with the display names and
     * mute state of the active voice session. Called by Rust after join and
     * after every local mute change.
     */
    fun updateForeground(groupName: String, channelName: String, muted: Boolean): Int {
        return try {
            LumeVoiceService.update(appContext, groupName, channelName, muted)
            0
        } catch (t: Throwable) {
            lastError = t.message ?: t.javaClass.simpleName
            -2
        }
    }

    /** S14: payload is a JSON object with viewId/uid/x/y/width/height/visible/zoom/panX/panY. */
    fun screenViewSync(payloadJson: String): Int {
        return try {
            android.util.Log.i("LumeAgora", "screenViewSync $payloadJson")
            ScreenShareOverlay.sync(engine, payloadJson)
        } catch (t: Throwable) {
            lastError = t.message ?: t.javaClass.simpleName
            -2
        }
    }

    fun screenViewClear(viewId: String): Int {
        return try {
            android.util.Log.i("LumeAgora", "screenViewClear $viewId")
            ScreenShareOverlay.clear(engine, viewId)
        } catch (t: Throwable) {
            lastError = t.message ?: t.javaClass.simpleName
            -2
        }
    }

    fun screenViewClearAll(): Int {
        return try {
            ScreenShareOverlay.clearAll(engine)
        } catch (t: Throwable) {
            lastError = t.message ?: t.javaClass.simpleName
            -2
        }
    }

    /** Drain queued events as a JSON array string for the Rust bridge. */
    @JvmName("pollEvents")
    fun pollEvents(): String {
        val array = JSONArray()
        while (true) {
            val next = events.poll() ?: break
            array.put(JSONObject(next))
        }
        return array.toString()
    }

    fun release(): Int {
        val current = engine ?: return 0
        engine = null
        try {
            ScreenShareOverlay.clearAll(current)
        } catch (_: Throwable) {
        }
        try {
            callStateWatcher?.stop()
        } catch (_: Throwable) {
        }
        callStateWatcher = null
        LumeVoiceService.stop(appContext)
        return try {
            current.leaveChannel()
            RtcEngine.destroy()
            0
        } catch (t: Throwable) {
            lastError = t.message ?: t.javaClass.simpleName
            -2
        }
    }

    private fun push(
        type: Int,
        code: Int = 0,
        reason: Int = 0,
        elapsed: Int = 0,
        uid: Int = 0,
        channel: String? = null,
        userAccount: String? = null,
        message: String? = null,
        sourceType: Int = -1,
        width: Int = 0,
        height: Int = 0
    ) {
        val obj = JSONObject()
        obj.put("type", type)
        if (code != 0) obj.put("code", code)
        if (reason != 0) obj.put("reason", reason)
        if (elapsed != 0) obj.put("elapsed", elapsed)
        if (uid != 0) obj.put("uid", uid)
        if (channel != null) obj.put("channel", channel)
        if (userAccount != null) obj.put("userAccount", userAccount)
        if (message != null) obj.put("message", message)
        if (sourceType >= 0) obj.put("sourceType", sourceType)
        if (width > 0) obj.put("width", width)
        if (height > 0) obj.put("height", height)
        if (type in 14..20) {
            android.util.Log.i(
                "LumeAgora",
                "event type=$type code=$code reason=$reason uid=$uid w=$width h=$height src=$sourceType"
            )
        }
        events.add(obj.toString())
    }

    /**
     * V9 call-state handling. On an incoming/active phone call: mute the mic
     * and suspend remote voice playback; when the call ends: resume playback
     * but keep the microphone muted (as required — the user must unmute).
     * Event type 22 is forwarded by Rust as the `voice-call-state` event.
     */
    private fun handleCallState(state: String, incoming: Boolean) {
        val current = engine ?: return
        try {
            when (state) {
                "ringing", "active" -> {
                    current.muteLocalAudioStream(true)
                    current.muteAllRemoteAudioStreams(true)
                    current.adjustPlaybackSignalVolume(0)
                    micMuted = true
                }
                "ended" -> {
                    current.muteAllRemoteAudioStreams(false)
                    current.adjustPlaybackSignalVolume(100)
                    current.muteLocalAudioStream(true)
                    micMuted = true
                }
                else -> return
            }
        } catch (t: Throwable) {
            lastError = t.message ?: t.javaClass.simpleName
        }
        val payload = JSONObject()
        payload.put("state", state)
        payload.put("active", state == "ringing" || state == "active")
        payload.put("incoming", incoming)
        payload.put("muted", micMuted)
        push(22, message = payload.toString())
    }

    companion object {
        @Volatile
        private var lastError: String = ""

        @JvmStatic
        fun lastError(): String = lastError

        @JvmStatic
        fun create(context: Context, appId: String): AgoraVoice? {
            return try {
                lastError = ""
                AgoraVoice(context.applicationContext, appId)
            } catch (t: Throwable) {
                lastError = t.message ?: t.javaClass.simpleName
                android.util.Log.e("LumeAgora", "AgoraVoice.create failed", t)
                null
            }
        }
    }
}
