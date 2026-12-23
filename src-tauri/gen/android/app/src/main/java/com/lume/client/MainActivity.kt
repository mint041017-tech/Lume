package com.lume.client

import android.Manifest
import android.app.PictureInPictureParams
import android.content.res.Configuration
import android.content.pm.ActivityInfo
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.util.Rational
import android.view.View
import android.view.ViewGroup
import android.webkit.WebView
import androidx.activity.OnBackPressedCallback
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.graphics.Insets
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat

class MainActivity : TauriActivity() {
  private val permissions =
    registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { }
  @Volatile private var immersiveFullscreen = false

  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
    active = this
    val root = findViewById<ViewGroup>(android.R.id.content)
    ViewCompat.setOnApplyWindowInsetsListener(root) { view, insets ->
      val ime = insets.getInsets(WindowInsetsCompat.Type.ime())
      // 全屏（沉浸式）时系统栏已隐藏，不再给根布局留状态栏/挖孔的位置，
      // 否则画面上方会残留一条空白带。
      val bars = if (immersiveFullscreen) Insets.NONE else insets.getInsets(WindowInsetsCompat.Type.systemBars())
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
        // 先让页面处理：关闭最上层弹窗，或在房间页返回首页。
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
    if (missingPermissions.isNotEmpty()) {
      permissions.launch(missingPermissions.toTypedArray())
    }
  }

  override fun onDestroy() {
    ScreenShareOverlay.detach()
    if (active === this) active = null
    super.onDestroy()
  }

  override fun onPictureInPictureModeChanged(isInPictureInPictureMode: Boolean, newConfig: Configuration) {
    super.onPictureInPictureModeChanged(isInPictureInPictureMode, newConfig)
    val webView = findWebView(window.decorView) ?: return
    val flag = if (isInPictureInPictureMode) "true" else "false"
    webView.evaluateJavascript(
      "window.dispatchEvent(new CustomEvent('lume-pip-change', { detail: { pip: $flag } }));",
      null,
    )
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
    @Volatile
    var active: MainActivity? = null

    /**
     * Rotation control for the screen-share viewer.
     *
     * 0 = unspecified (system default), 1 = portrait, 2 = landscape.
     * Rust calls this from a JNI-attached thread, so the actual change is
     * posted onto the UI thread.
     */
    @JvmStatic
    fun setScreenOrientation(mode: Int) {
      val activity = active ?: return
      activity.runOnUiThread {
        activity.requestedOrientation = when (mode) {
          1 -> ActivityInfo.SCREEN_ORIENTATION_PORTRAIT
          2 -> ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
          else -> ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
        }
      }
    }

    /**
     * Hide or restore the Android system bars for the fullscreen screen-share view.
     * Rust calls this from a JNI-attached thread, so the actual change is posted
     * onto the UI thread.
     */
    @JvmStatic
    fun setImmersiveFullscreen(on: Boolean) {
      val activity = active ?: return
      activity.runOnUiThread {
        activity.immersiveFullscreen = on
        val controller = WindowInsetsControllerCompat(activity.window, activity.window.decorView)
        if (on) {
          controller.systemBarsBehavior =
            WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
          controller.hide(WindowInsetsCompat.Type.systemBars())
        } else {
          controller.show(WindowInsetsCompat.Type.systemBars())
        }
        val root = activity.findViewById<ViewGroup>(android.R.id.content)
        ViewCompat.requestApplyInsets(root)
      }
    }

    /** Enter the Android system picture-in-picture window (screen-share PiP). */
    @JvmStatic
    fun enterPictureInPicture() {
      val activity = active ?: return
      activity.runOnUiThread {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
          val params = PictureInPictureParams.Builder()
            .setAspectRatio(Rational(16, 9))
            .build()
          activity.enterPictureInPictureMode(params)
        } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
          @Suppress("DEPRECATION")
          activity.enterPictureInPictureMode()
        }
      }
    }
  }
}
