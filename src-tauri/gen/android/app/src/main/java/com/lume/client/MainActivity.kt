package com.lume.client

import android.Manifest
import android.view.ViewGroup
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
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
    val missing = mutableListOf<String>()
    if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
      missing.add(Manifest.permission.RECORD_AUDIO)
    }
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
        checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
      missing.add(Manifest.permission.POST_NOTIFICATIONS)
    }
    if (missing.isNotEmpty()) {
      permissions.launch(missing.toTypedArray())
    }
  }
}
