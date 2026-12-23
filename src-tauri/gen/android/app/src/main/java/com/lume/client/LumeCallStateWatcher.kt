package com.lume.client

import android.content.Context
import android.media.AudioManager
import android.os.Handler
import android.os.Looper
import android.telephony.PhoneStateListener
import android.telephony.TelephonyManager

/**
 * V9: Android call-state observer.
 *
 * Two independent signals are combined, because a phone call on Android is
 * visible through both:
 *  - TelephonyManager CALL_STATE_RINGING / OFFHOOK / IDLE (needs
 *    READ_PHONE_STATE; silently unavailable without it);
 *  - AudioManager mode polling (MODE_RINGTONE / MODE_IN_CALL), which needs no
 *    permission and catches devices where the telephony listener is blocked.
 *    注意：不把 MODE_IN_COMMUNICATION 当作来电 —— Agora 语音自己会进入该模式。
 *
 * The callback reports "ringing" / "active" / "ended" plus whether the call is
 * incoming (ringing). AgoraVoice handles muting and forwards event type 22 to
 * Rust, which re-emits it as the `voice-call-state` Tauri event.
 */
internal class LumeCallStateWatcher(
    context: Context,
    private val onState: (state: String, incoming: Boolean) -> Unit
) {
    private val appContext = context.applicationContext
    private val audioManager =
        appContext.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
    private val telephony =
        appContext.getSystemService(Context.TELEPHONY_SERVICE) as? TelephonyManager
    private val handler = Handler(Looper.getMainLooper())

    @Volatile private var lastState = "idle"
    @Volatile private var stopped = false

    @Suppress("DEPRECATION")
    private val phoneListener = object : PhoneStateListener() {
        override fun onCallStateChanged(state: Int, phoneNumber: String?) {
            when (state) {
                TelephonyManager.CALL_STATE_RINGING -> update("ringing", true)
                TelephonyManager.CALL_STATE_OFFHOOK -> update("active", false)
                TelephonyManager.CALL_STATE_IDLE -> update("ended", false)
            }
        }
    }

    private val poller = object : Runnable {
        override fun run() {
            if (stopped) return
            try {
                when (audioManager?.mode) {
                    AudioManager.MODE_RINGTONE -> update("ringing", true)
                    AudioManager.MODE_IN_CALL -> update("active", false)
                    else -> {
                        if (lastState == "ringing" || lastState == "active") {
                            update("ended", false)
                        }
                    }
                }
            } catch (_: Throwable) {
                // Permission / vendor quirks: keep polling silently.
            }
            handler.postDelayed(this, 500L)
        }
    }

    @Suppress("DEPRECATION")
    fun start() {
        try {
            telephony?.listen(phoneListener, PhoneStateListener.LISTEN_CALL_STATE)
        } catch (_: Throwable) {
            // READ_PHONE_STATE may not be granted; AudioManager polling remains.
        }
        handler.post(poller)
    }

    @Suppress("DEPRECATION")
    fun stop() {
        stopped = true
        handler.removeCallbacks(poller)
        try {
            telephony?.listen(phoneListener, PhoneStateListener.LISTEN_NONE)
        } catch (_: Throwable) {
        }
    }

    private fun update(state: String, incoming: Boolean) {
        if (state == lastState) return
        // An incoming call sequence is ringing -> active -> ended. Do not flap
        // from active back to ringing (some devices report ringing again on
        // answer); only ringing while idle/ended starts a new call.
        if (state == "ringing" && lastState == "active") return
        lastState = state
        onState(state, incoming)
    }
}
