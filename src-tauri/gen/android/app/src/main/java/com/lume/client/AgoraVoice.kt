package com.lume.client

import android.content.Context
import io.agora.rtc2.ChannelMediaOptions
import io.agora.rtc2.Constants
import io.agora.rtc2.IRtcEngineEventHandler
import io.agora.rtc2.RtcEngine
import io.agora.rtc2.RtcEngineConfig
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.ConcurrentLinkedQueue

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
    }

    init {
        val config = RtcEngineConfig()
        config.mContext = context.applicationContext
        config.mAppId = appId
        config.mChannelProfile = Constants.CHANNEL_PROFILE_LIVE_BROADCASTING
        config.mAudioScenario = Constants.AUDIO_SCENARIO_GAME_STREAMING
        config.mEventHandler = handler
        val created = RtcEngine.create(config)
            ?: throw IllegalStateException("Agora RtcEngine.create returned null")
        engine = created
        created.enableAudio()
        created.setAudioProfile(
            Constants.AUDIO_PROFILE_SPEECH_STANDARD,
            Constants.AUDIO_SCENARIO_GAME_STREAMING
        )
        created.enableAudioVolumeIndication(200, 3, true)
    }

    fun join(token: String, channelName: String, userAccount: String): Int {
        val current = engine ?: return -1
        return try {
            LumeVoiceService.start(appContext)
            val options = ChannelMediaOptions()
            options.channelProfile = Constants.CHANNEL_PROFILE_LIVE_BROADCASTING
            options.clientRoleType = Constants.CLIENT_ROLE_BROADCASTER
            options.publishMicrophoneTrack = true
            options.publishCameraTrack = false
            options.autoSubscribeAudio = true
            options.autoSubscribeVideo = false
            current.joinChannelWithUserAccount(token, channelName, userAccount, options)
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
            current.leaveChannel()
        } catch (t: Throwable) {
            lastError = t.message ?: t.javaClass.simpleName
            -2
        }
    }

    fun setMuted(muted: Boolean): Int {
        val current = engine ?: return -1
        return current.muteLocalAudioStream(muted)
    }

    fun setSpeakerEnabled(enabled: Boolean): Int {
        val current = engine ?: return -1
        return current.setEnableSpeakerphone(enabled)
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
        message: String? = null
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
        events.add(obj.toString())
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
                null
            }
        }
    }
}
