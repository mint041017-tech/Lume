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
      val nav = insets.getInsets(WindowInsetsCompat.Type.navigationBars())
      // 页面底部已通过 safe-area 预留导航栏高度，这里只补足键盘多出的部分。
      view.setPadding(
        view.paddingLeft,
        view.paddingTop,
        view.paddingRight,
        (ime.bottom - nav.bottom).coerceAtLeast(0),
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
