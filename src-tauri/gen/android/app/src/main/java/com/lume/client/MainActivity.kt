package com.lume.client

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.view.View
import android.view.ViewGroup
import android.webkit.WebView
import androidx.activity.OnBackPressedCallback
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import org.json.JSONObject

class MainActivity : TauriActivity() {
  private val permissions =
    registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { }

  private val mainHandler = Handler(Looper.getMainLooper())
  private var pendingScript: String? = null
  private var pendingToken = 0
  private var pendingAttempts = 0

  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
    val root = findViewById<ViewGroup>(android.R.id.content)
    ViewCompat.setOnApplyWindowInsetsListener(root) { view, insets ->
      val ime = insets.getInsets(WindowInsetsCompat.Type.ime())
      val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars())
      // Android WebView 不解析 env(safe-area-inset-top)，由原生根布局统一让出状态栏/挖孔区域；
      // 页面底部已有 48px 预留，这里只补足键盘高出系统栏的部分。
      view.setPadding(
        bars.left,
        bars.top,
        bars.right,
        (ime.bottom - bars.bottom).coerceAtLeast(0),
      )
      insets
    }
    ViewCompat.requestApplyInsets(root)
    onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
      override fun handleOnBackPressed() {
        val webView = findWebView(window.decorView)
        if (webView == null) {
          finish()
          return
        }
        // 先让页面处理：关闭最上层弹窗，或在移动端聊天页返回频道/好友列表。
        // 页面没有可回退的内容时（window.__lumeHandleBack 返回 false）再退出应用。
        webView.evaluateJavascript(
          "(window.__lumeHandleBack && window.__lumeHandleBack()) === true"
        ) { result ->
          if (result != "true") finish()
        }
      }
    })
    val missingPermissions = mutableListOf<String>()
    if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
      missingPermissions.add(Manifest.permission.RECORD_AUDIO)
    }
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
      checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
    ) {
      missingPermissions.add(Manifest.permission.POST_NOTIFICATIONS)
    }
    if (missingPermissions.isNotEmpty()) {
      permissions.launch(missingPermissions.toTypedArray())
    }
    handleIntent(intent)
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    setIntent(intent)
    handleIntent(intent)
  }

  override fun onResume() {
    super.onResume()
    // 回到前台：停止后台轮询并收起已展示的消息通知，由页面接管通知逻辑。
    LumeNotificationService.appForeground = true
    LumeNotificationService.stop(this)
    LumeNotificationService.cancelMessageNotifications(this)
  }

  override fun onPause() {
    LumeNotificationService.appForeground = false
    super.onPause()
    if (!isFinishing) {
      // WebView 在后台会暂停 JS 定时器，改由原生前台服务接管轮询与系统通知。
      try {
        LumeNotificationService.start(this)
      } catch (error: Throwable) {
        Log.w("LumeNotify", "cannot start notification service on pause", error)
      }
    }
  }

  override fun onDestroy() {
    LumeNotificationService.appForeground = false
    mainHandler.removeCallbacksAndMessages(null)
    super.onDestroy()
  }

  /** 处理来自系统通知的点击或语音通知上的操作按钮。 */
  private fun handleIntent(intent: Intent?) {
    if (intent == null) return
    val voiceAction = intent.getStringExtra(EXTRA_VOICE_ACTION)
    if (voiceAction != null) {
      intent.removeExtra(EXTRA_VOICE_ACTION)
      when (voiceAction) {
        "toggle_mute" -> deliverScript(
          "(window.__lumeNativeVoiceAction && window.__lumeNativeVoiceAction('toggle_mute')) === true"
        )
        "leave" -> deliverScript(
          "(window.__lumeNativeVoiceAction && window.__lumeNativeVoiceAction('leave')) === true"
        )
      }
      return
    }
    val targetType = intent.getStringExtra(EXTRA_TARGET_TYPE) ?: return
    val groupId = intent.getStringExtra(EXTRA_GROUP_ID)
    val channelId = intent.getStringExtra(EXTRA_CHANNEL_ID)
    val peerId = intent.getStringExtra(EXTRA_PEER_ID)
    intent.removeExtra(EXTRA_TARGET_TYPE)
    intent.removeExtra(EXTRA_GROUP_ID)
    intent.removeExtra(EXTRA_CHANNEL_ID)
    intent.removeExtra(EXTRA_PEER_ID)
    val target = JSONObject().put("type", targetType)
    if (groupId != null) target.put("groupId", groupId)
    if (channelId != null) target.put("channelId", channelId)
    if (peerId != null) target.put("peerId", peerId)
    deliverScript(
      "(window.__lumeNativeOpen && window.__lumeNativeOpen(${target.toString()})) === true"
    )
  }

  /**
   * 页面可能尚未恢复登录态/群组数据，通知带来的跳转指令需要在页面返回 true 之前
   * 反复尝试；新的指令会替换尚未完成的旧指令。
   */
  private fun deliverScript(script: String) {
    pendingScript = script
    pendingToken += 1
    pendingAttempts = 0
    attemptDeliver()
  }

  private fun attemptDeliver() {
    val script = pendingScript ?: return
    if (pendingAttempts > MAX_DELIVER_ATTEMPTS) {
      pendingScript = null
      return
    }
    val webView = findWebView(window.decorView)
    if (webView == null) {
      scheduleRetry()
      return
    }
    val token = pendingToken
    webView.evaluateJavascript(script) { result ->
      if (token != pendingToken) return@evaluateJavascript
      if (result == "true") {
        pendingScript = null
      } else {
        scheduleRetry()
      }
    }
  }

  private fun scheduleRetry() {
    pendingAttempts += 1
    mainHandler.postDelayed({ attemptDeliver() }, DELIVER_RETRY_MS)
  }

  private fun findWebView(view: View): WebView? {
    if (view is WebView) return view
    if (view is ViewGroup) {
      for (index in 0 until view.childCount) {
        val found = findWebView(view.getChildAt(index))
        if (found != null) return found
      }
    }
    return null
  }

  companion object {
    const val EXTRA_VOICE_ACTION = "lume_voice_action"
    const val EXTRA_TARGET_TYPE = "lume_target_type"
    const val EXTRA_GROUP_ID = "lume_group_id"
    const val EXTRA_CHANNEL_ID = "lume_channel_id"
    const val EXTRA_PEER_ID = "lume_peer_id"

    private const val DELIVER_RETRY_MS = 250L
    private const val MAX_DELIVER_ATTEMPTS = 80
  }
}
