package com.lume.client

import android.Manifest
import android.os.Bundle
import android.content.pm.PackageManager
import android.view.View
import android.view.ViewGroup
import android.webkit.WebView
import androidx.activity.OnBackPressedCallback
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat

class MainActivity : TauriActivity() {
  private val permissions =
    registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { }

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
    // Android 端暂不发送系统通知（见 docs/project-memory.md 2.6），启动时只申请录音权限，
    // 避免出现无实际用途的通知权限弹窗。
    if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
      permissions.launch(arrayOf(Manifest.permission.RECORD_AUDIO))
    }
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
}
