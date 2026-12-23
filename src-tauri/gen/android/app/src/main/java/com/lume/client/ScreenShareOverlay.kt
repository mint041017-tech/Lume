package com.lume.client

import android.os.Handler
import android.os.Looper
import android.graphics.Canvas
import android.graphics.RectF
import android.graphics.Region
import android.os.Build
import android.view.TextureView
import android.view.View
import android.view.ViewGroup
import android.widget.FrameLayout
import io.agora.rtc2.RtcEngine
import io.agora.rtc2.video.VideoCanvas
import org.json.JSONObject
import kotlin.math.roundToInt

/**
 * S14 Android remote screen-share viewer.
 *
 * The Vue ScreenView reports the element's on-screen rectangle in CSS pixels
 * (relative to the WebView viewport) through `screen_view_sync`. This object
 * places a transparent, non-interactive FrameLayout above the WebView, one
 * clipped container per viewId, and binds each container's TextureView to
 * Agora's remote video canvas for the requested uid.
 *
 * All view work happens on the main looper. Rust may call the bridging
 * functions from any thread.
 */
object ScreenShareOverlay {
    private val mainHandler = Handler(Looper.getMainLooper())
    private var layer: FrameLayout? = null
    private var attachedActivity: MainActivity? = null
    private var dpr: Double = 1.0
    private val entries = HashMap<String, Entry>()

    @Volatile
    var lastError: String = ""

    private class Entry(
        val uid: Int,
        val container: HoleFrameLayout,
        val video: TextureView,
        val canvas: VideoCanvas,
        var zoom: Double,
        var panX: Double,
        var panY: Double
    )

    /**
     * Container whose children (the TextureView rendering Agora video) are
     * clipped around HTML overlay rects ("holes") reported by the WebView, so
     * in-picture controls such as the ShareStage HUD stay visible above the
     * native video layer.
     */
    private class HoleFrameLayout(context: android.content.Context) : FrameLayout(context) {
        var holes: List<RectF> = emptyList()

        override fun dispatchDraw(canvas: Canvas) {
            if (holes.isEmpty()) {
                super.dispatchDraw(canvas)
                return
            }
            val save = canvas.save()
            for (hole in holes) {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    canvas.clipOutRect(hole)
                } else {
                    @Suppress("DEPRECATION")
                    canvas.clipRect(hole, Region.Op.DIFFERENCE)
                }
            }
            super.dispatchDraw(canvas)
            canvas.restoreToCount(save)
        }
    }

    /** Entry point from AgoraVoice.screenViewSync (any thread). */
    fun sync(engine: RtcEngine?, payloadJson: String): Int {
        val payload = try {
            JSONObject(payloadJson)
        } catch (t: Throwable) {
            lastError = "invalid screen view payload: ${t.javaClass.simpleName}"
            return -2
        }
        val activity = MainActivity.active ?: return -1
        mainHandler.post {
            try {
                applySync(engine, activity, payload)
            } catch (t: Throwable) {
                lastError = t.message ?: t.javaClass.simpleName
            }
        }
        return 0
    }

    /** Entry point from AgoraVoice.screenViewClear (any thread). */
    fun clear(engine: RtcEngine?, viewId: String): Int {
        mainHandler.post {
            try {
                removeEntry(engine, viewId)
            } catch (t: Throwable) {
                lastError = t.message ?: t.javaClass.simpleName
            }
        }
        return 0
    }

    /** Entry point from AgoraVoice.screenViewClearAll (any thread). */
    fun clearAll(engine: RtcEngine?): Int {
        mainHandler.post {
            try {
                val ids = entries.keys.toList()
                for (id in ids) removeEntry(engine, id)
            } catch (t: Throwable) {
                lastError = t.message ?: t.javaClass.simpleName
            }
        }
        return 0
    }

    /** Called from MainActivity.onDestroy. */
    fun detach() {
        val work = {
            entries.clear()
            layer?.let { l -> (l.parent as? ViewGroup)?.removeView(l) }
            layer = null
            attachedActivity = null
        }
        if (Looper.myLooper() == Looper.getMainLooper()) work() else mainHandler.post(work)
    }

    private fun ensureLayer(activity: MainActivity): FrameLayout? {
        val current = layer
        if (current != null && attachedActivity === activity && current.parent != null) return current
        entries.clear()
        val root = activity.findViewById<ViewGroup>(android.R.id.content) ?: return null
        val created = FrameLayout(activity).apply {
            isClickable = false
            isFocusable = false
            clipChildren = true
            setWillNotDraw(true)
        }
        root.addView(
            created,
            ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
        )
        created.bringToFront()
        layer = created
        attachedActivity = activity
        val density = activity.resources.displayMetrics.density.toDouble()
        dpr = if (density > 0.0) density else 1.0
        return created
    }

    private fun applySync(engine: RtcEngine?, activity: MainActivity, o: JSONObject) {
        val viewId = o.optString("viewId")
        if (viewId.isEmpty() || viewId.length > 128) return
        val uid = o.optInt("uid", 0)
        if (uid <= 0) {
            // Android has no local screen capture; only remote views are valid.
            removeEntry(engine, viewId)
            return
        }
        val layerView = ensureLayer(activity) ?: return
        val visible = o.optBoolean("visible", false)
        val widthCss = o.optDouble("width", 0.0)
        val heightCss = o.optDouble("height", 0.0)
        val valid = visible && widthCss >= 8.0 && heightCss >= 8.0
        val zoom = o.optDouble("zoom", 1.0).let { if (it.isNaN()) 1.0 else it.coerceIn(1.0, 5.0) }
        val panX = o.optDouble("panX", 0.0).let { if (it.isNaN()) 0.0 else it }
        val panY = o.optDouble("panY", 0.0).let { if (it.isNaN()) 0.0 else it }

        var existing = entries[viewId]
        if (existing != null && existing.uid != uid) {
            removeEntry(engine, viewId)
            existing = null
        }
        if (!valid) {
            existing?.let {
                it.container.visibility = View.INVISIBLE
                it.zoom = zoom
                it.panX = panX
                it.panY = panY
            }
            return
        }

        val px = (o.optDouble("x", 0.0) * dpr).roundToInt().coerceAtLeast(0)
        val py = (o.optDouble("y", 0.0) * dpr).roundToInt().coerceAtLeast(0)
        val pw = (widthCss * dpr).roundToInt().coerceAtLeast(1)
        val ph = (heightCss * dpr).roundToInt().coerceAtLeast(1)
        val offset = viewportOffset(activity, layerView)

        if (existing == null) {
            val container = HoleFrameLayout(activity).apply {
                clipChildren = true
                isClickable = false
                isFocusable = false
                setWillNotDraw(true)
            }
            val video = TextureView(activity).apply {
                isClickable = false
                isFocusable = false
            }
            container.addView(video, FrameLayout.LayoutParams(1, 1))
            layerView.addView(container, FrameLayout.LayoutParams(pw, ph))

            val canvas = VideoCanvas(video)
            canvas.uid = uid
            canvas.renderMode = VideoCanvas.RENDER_MODE_FIT
            // Windows publishes its screen track as VIDEO_SOURCE_SCREEN_PRIMARY.
            // Leaving sourceType at its default (camera) binds to a stream that
            // does not exist and the SDK emits no remote-video callbacks.
            canvas.sourceType = io.agora.rtc2.Constants.VideoSourceType.VIDEO_SOURCE_SCREEN_PRIMARY.getValue()
            val rc = try {
                engine?.setupRemoteVideo(canvas) ?: -1
            } catch (t: Throwable) {
                lastError = t.message ?: t.javaClass.simpleName
                -2
            }
            android.util.Log.i("LumeAgora", "setupRemoteVideo uid=$uid sourceType=${canvas.sourceType} rc=$rc")
            if (rc != 0) {
                layerView.removeView(container)
                return
            }
            try {
                val muteRc = engine?.muteRemoteVideoStream(uid, false) ?: -1
                android.util.Log.i("LumeAgora", "muteRemoteVideoStream uid=$uid muted=false rc=$muteRc")
            } catch (t: Throwable) {
                lastError = t.message ?: t.javaClass.simpleName
            }
            existing = Entry(uid, container, video, canvas, zoom, panX, panY).also { entries[viewId] = it }
        } else {
            existing.zoom = zoom
            existing.panX = panX
            existing.panY = panY
        }

        val entry = existing
        val lp = entry.container.layoutParams
        lp.width = pw
        lp.height = ph
        entry.container.layoutParams = lp
        entry.container.x = (px + offset.first).toFloat()
        entry.container.y = (py + offset.second).toFloat()
        entry.container.visibility = View.VISIBLE
        entry.container.holes = parseHoles(o, px, py, pw, ph)
        entry.container.invalidate()

        val cw = (pw * zoom).roundToInt().coerceAtLeast(1)
        val ch = (ph * zoom).roundToInt().coerceAtLeast(1)
        val vlp = entry.video.layoutParams
        vlp.width = cw
        vlp.height = ch
        entry.video.layoutParams = vlp
        entry.video.x = ((pw - cw) / 2.0 + panX * dpr).toFloat()
        entry.video.y = ((ph - ch) / 2.0 + panY * dpr).toFloat()
    }

    /** Convert viewport CSS px hole rects into container-local device px. */
    private fun parseHoles(o: JSONObject, px: Int, py: Int, pw: Int, ph: Int): List<RectF> {
        val array = o.optJSONArray("holes") ?: return emptyList()
        val result = ArrayList<RectF>(array.length())
        for (i in 0 until array.length()) {
            val item = array.optJSONArray(i) ?: continue
            val hx = item.optDouble(0, 0.0)
            val hy = item.optDouble(1, 0.0)
            val hw = item.optDouble(2, 0.0)
            val hh = item.optDouble(3, 0.0)
            if (!hx.isFinite() || !hy.isFinite() || !hw.isFinite() || !hh.isFinite()) continue
            if (hw < 2.0 || hh < 2.0) continue
            val left = (hx * dpr - px).toFloat().coerceIn(0f, pw.toFloat())
            val top = (hy * dpr - py).toFloat().coerceIn(0f, ph.toFloat())
            val right = ((hx + hw) * dpr - px).toFloat().coerceIn(0f, pw.toFloat())
            val bottom = ((hy + hh) * dpr - py).toFloat().coerceIn(0f, ph.toFloat())
            if (right - left >= 2f && bottom - top >= 2f) {
                result.add(RectF(left, top, right, bottom))
            }
        }
        return result
    }

    private fun removeEntry(engine: RtcEngine?, viewId: String) {
        val entry = entries.remove(viewId) ?: return
        try {
            entry.canvas.view = null
            engine?.setupRemoteVideo(entry.canvas)
        } catch (t: Throwable) {
            lastError = t.message ?: t.javaClass.simpleName
        }
        try {
            entry.container.removeAllViews()
            (entry.container.parent as? ViewGroup)?.removeView(entry.container)
        } catch (_: Throwable) {
        }
        if (entries.values.none { it.uid == entry.uid }) {
            try {
                val rc = engine?.muteRemoteVideoStream(entry.uid, true) ?: -1
                android.util.Log.i("LumeAgora", "clear muteRemoteVideoStream uid=${entry.uid} muted=true rc=$rc")
            } catch (t: Throwable) {
                lastError = t.message ?: t.javaClass.simpleName
            }
        }
    }

    /**
     * The overlay layer and the WebView are both children of android.R.id.content
     * (which carries the edge-to-edge padding), but the WebView may sit inside an
     * extra wrapper. Derive the viewport origin difference from screen locations
     * instead of assuming it is zero.
     */
    private fun viewportOffset(activity: MainActivity, layerView: FrameLayout): Pair<Int, Int> {
        val web = findWebView(activity.window?.decorView) ?: return 0 to 0
        val wl = IntArray(2)
        val ll = IntArray(2)
        web.getLocationOnScreen(wl)
        layerView.getLocationOnScreen(ll)
        if (ll[0] == 0 && ll[1] == 0 && layerView.width == 0) return 0 to 0
        return (wl[0] - ll[0]) to (wl[1] - ll[1])
    }

    private fun findWebView(view: View?): View? {
        if (view == null) return null
        if (view is android.webkit.WebView) return view
        if (view is ViewGroup) {
            for (i in 0 until view.childCount) {
                val found = findWebView(view.getChildAt(i))
                if (found != null) return found
            }
        }
        return null
    }
}
