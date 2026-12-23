// Lume Agora media adapter.
//
// This file is the only place that knows about the Agora native SDK. It
// exposes a narrow C ABI (see lume_agora.h) so Rust can own room state, token
// renewal, and user mapping. No realtime media frame passes through here or
// through Rust: audio flows directly between the Agora SDK and its ADM.

#include "lume_agora.h"

#include <cstdio>
#include <cstring>
#include <cwchar>
#include <mutex>
#include <new>
#include <string>
#include <vector>

#if defined(_WIN32) && defined(LUME_HAVE_AGORA_SDK)
#define LUME_AGORA_WINDOWS 1
#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0A00
#endif
#ifndef WINVER
#define WINVER 0x0A00
#endif
#include <windows.h>
#include <dwmapi.h>
#include "IAgoraRtcEngine.h"
#include "IAgoraMediaEngine.h"
#include "lume_share_ext.h"

struct LumeAgora {
  agora::rtc::IRtcEngine* engine = nullptr;
  void* bridge = nullptr;
  bool video_enabled = false;
  bool previewing = false;
  bool screen_capturing = false;
  bool publishing_screen = false;
  agora::media::IMediaEngine* media_engine = nullptr;
  agora::rtc::track_id_t music_track = 0;
};
#else
#define LUME_AGORA_WINDOWS 0
#endif

namespace {

thread_local std::string g_last_error;

void set_error(const char* message) {
  g_last_error = message ? message : "";
}

#if LUME_AGORA_WINDOWS

using namespace agora;
using namespace agora::rtc;

std::mutex g_runtime_mutex;
HMODULE g_rtc_module = nullptr;
using CreateEngineFn = IRtcEngine* (*)();
using ReleaseEngineFn = void (*)(bool);
CreateEngineFn g_create_engine = nullptr;
ReleaseEngineFn g_release_engine = nullptr;

// `IRtcEngine::release` is a static method in the C++ SDK, so it cannot be
// reached through the virtual table. Resolve its MSVC mangled export from the
// dynamically loaded DLL; this name is fixed by the SDK 4.4.0 headers.
void release_engine(bool sync) {
  if (g_release_engine) {
    g_release_engine(sync);
  }
}

class EventBridge : public IRtcEngineEventHandler {
 public:
  EventBridge(LumeAgoraEventCallback callback, void* user_data, IRtcEngine* engine)
      : callback_(callback), user_data_(user_data), engine_(engine) {}

  void onJoinChannelSuccess(const char* channel, uid_t uid, int elapsed) override {
    emit(LUME_AGORA_EVENT_JOIN_SUCCESS, 0, 0, elapsed, uid, channel, nullptr, nullptr);
  }

  void onRejoinChannelSuccess(const char* channel, uid_t uid, int elapsed) override {
    emit(LUME_AGORA_EVENT_REJOIN_SUCCESS, 0, 0, elapsed, uid, channel, nullptr, nullptr);
  }

  void onUserJoined(uid_t uid, int elapsed) override {
    emit(LUME_AGORA_EVENT_USER_JOINED, 0, 0, elapsed, uid, nullptr, nullptr, nullptr);
    // A remote user rejoining with the same uid (e.g. after leaving and
    // rejoining, or reconnecting) may not trigger onUserInfoUpdated again
    // because the SDK already cached the mapping. Re-read the cached account
    // so Rust/Vue can still map uid -> account for names and share labels.
    if (engine_) {
      agora::rtc::UserInfo info;
      if (engine_->getUserInfoByUid(uid, &info) == 0 && info.userAccount[0] != '\0') {
        emit(LUME_AGORA_EVENT_USER_INFO, 0, 0, 0, uid, nullptr, info.userAccount, nullptr);
      }
    }
  }

  void onUserOffline(uid_t uid, USER_OFFLINE_REASON_TYPE reason) override {
    emit(LUME_AGORA_EVENT_USER_OFFLINE, 0, static_cast<int32_t>(reason), 0, uid, nullptr, nullptr,
         nullptr);
  }

  void onLeaveChannel(const RtcStats& stats) override {
    (void)stats;
    emit(LUME_AGORA_EVENT_LEFT, 0, 0, 0, 0, nullptr, nullptr, nullptr);
  }

  void onError(int err, const char* msg) override {
    emit(LUME_AGORA_EVENT_ERROR, err, 0, 0, 0, nullptr, nullptr, msg);
  }

  void onTokenPrivilegeWillExpire(const char* token) override {
    (void)token;  // Rust renews with a newly issued token; never forward secrets.
    emit(LUME_AGORA_EVENT_TOKEN_EXPIRING, 0, 0, 0, 0, nullptr, nullptr, nullptr);
  }

  void onRequestToken() override {
    emit(LUME_AGORA_EVENT_TOKEN_EXPIRING, 1, 0, 0, 0, nullptr, nullptr, nullptr);
  }

  void onConnectionStateChanged(CONNECTION_STATE_TYPE state,
                                CONNECTION_CHANGED_REASON_TYPE reason) override {
    emit(LUME_AGORA_EVENT_CONNECTION_STATE, static_cast<int32_t>(state),
         static_cast<int32_t>(reason), 0, 0, nullptr, nullptr, nullptr);
  }

  void onLocalAudioStateChanged(LOCAL_AUDIO_STREAM_STATE state,
                                LOCAL_AUDIO_STREAM_REASON reason) override {
    emit(LUME_AGORA_EVENT_LOCAL_AUDIO_STATE, static_cast<int32_t>(state),
         static_cast<int32_t>(reason), 0, 0, nullptr, nullptr, nullptr);
  }

  void onRemoteAudioStateChanged(uid_t uid, REMOTE_AUDIO_STATE state,
                                 REMOTE_AUDIO_STATE_REASON reason, int elapsed) override {
    emit(LUME_AGORA_EVENT_REMOTE_AUDIO_STATE, static_cast<int32_t>(state),
         static_cast<int32_t>(reason), elapsed, uid, nullptr, nullptr, nullptr);
  }

  void onAudioVolumeIndication(const AudioVolumeInfo* speakers, unsigned int speakerNumber,
                               int totalVolume) override {
    if (!speakers) {
      return;
    }
    for (unsigned int i = 0; i < speakerNumber; ++i) {
      emit(LUME_AGORA_EVENT_AUDIO_VOLUME, speakers[i].volume, totalVolume, 0, speakers[i].uid,
           nullptr, nullptr, nullptr);
    }
  }

  void onUserInfoUpdated(uid_t uid, const agora::rtc::UserInfo& info) override {
    const char* account = info.userAccount[0] != '\0' ? info.userAccount : nullptr;
    emit(LUME_AGORA_EVENT_USER_INFO, 0, 0, 0, uid, nullptr, account, nullptr);
  }

  void onAudioPublishStateChanged(const char* channel, STREAM_PUBLISH_STATE oldState,
                                  STREAM_PUBLISH_STATE newState, int elapseSinceLastState) override {
    emit(LUME_AGORA_EVENT_AUDIO_PUBLISH_STATE, static_cast<int32_t>(newState),
         static_cast<int32_t>(oldState), elapseSinceLastState, 0, channel, nullptr, nullptr);
  }

  void onVideoPublishStateChanged(VIDEO_SOURCE_TYPE source, const char* channel,
                                  STREAM_PUBLISH_STATE oldState, STREAM_PUBLISH_STATE newState,
                                  int elapseSinceLastState) override {
    emit_video(LUME_AGORA_EVENT_VIDEO_PUBLISH_STATE, static_cast<int32_t>(newState),
               static_cast<int32_t>(oldState), elapseSinceLastState, 0, source, 0, 0, channel);
  }

  void onRemoteVideoStateChanged(uid_t uid, REMOTE_VIDEO_STATE state,
                                 REMOTE_VIDEO_STATE_REASON reason, int elapsed) override {
    emit_video(LUME_AGORA_EVENT_REMOTE_VIDEO_STATE, static_cast<int32_t>(state),
               static_cast<int32_t>(reason), elapsed, uid, VIDEO_SOURCE_REMOTE, 0, 0, nullptr);
  }

  // Screen sharing is published as a video stream. When a remote publisher
  // stops its screen share (without leaving the channel), Agora signals the
  // change through the video-mute callbacks; map them onto the same
  // REMOTE_VIDEO_STATE event so Rust only needs one publishing state machine.
  void onUserMuteVideo(uid_t uid, bool muted) override {
    emit_video(LUME_AGORA_EVENT_REMOTE_VIDEO_STATE,
               muted ? static_cast<int32_t>(REMOTE_VIDEO_STATE_STOPPED)
                     : static_cast<int32_t>(REMOTE_VIDEO_STATE_STARTING),
               muted ? static_cast<int32_t>(REMOTE_VIDEO_STATE_REASON_REMOTE_MUTED)
                     : static_cast<int32_t>(REMOTE_VIDEO_STATE_REASON_REMOTE_UNMUTED),
               0, uid, VIDEO_SOURCE_REMOTE, 0, 0, nullptr);
  }

  void onUserEnableVideo(uid_t uid, bool enabled) override {
    if (!enabled) {
      emit_video(LUME_AGORA_EVENT_REMOTE_VIDEO_STATE,
                 static_cast<int32_t>(REMOTE_VIDEO_STATE_STOPPED),
                 static_cast<int32_t>(REMOTE_VIDEO_STATE_REASON_REMOTE_MUTED), 0, uid,
                 VIDEO_SOURCE_REMOTE, 0, 0, nullptr);
    }
  }

  void onFirstRemoteVideoFrame(uid_t uid, int width, int height, int elapsed) override {
    emit_video(LUME_AGORA_EVENT_FIRST_REMOTE_VIDEO_FRAME, 0, 0, elapsed, uid, VIDEO_SOURCE_REMOTE,
               width, height, nullptr);
  }

  void onFirstLocalVideoFrame(VIDEO_SOURCE_TYPE source, int width, int height, int elapsed) override {
    emit_video(LUME_AGORA_EVENT_FIRST_LOCAL_VIDEO_FRAME, 0, 0, elapsed, 0, source, width, height,
               nullptr);
  }

  void onLocalVideoStateChanged(VIDEO_SOURCE_TYPE source, LOCAL_VIDEO_STREAM_STATE state,
                                LOCAL_VIDEO_STREAM_REASON reason) override {
    emit_video(LUME_AGORA_EVENT_LOCAL_VIDEO_STATE, static_cast<int32_t>(state),
               static_cast<int32_t>(reason), 0, 0, source, 0, 0, nullptr);
  }

  void onVideoSizeChanged(VIDEO_SOURCE_TYPE sourceType, uid_t uid, int width, int height,
                          int rotation) override {
    emit_video(LUME_AGORA_EVENT_VIDEO_SIZE_CHANGED, rotation, 0, 0, uid, sourceType, width, height,
               nullptr);
  }

  void onUserStateChanged(uid_t uid, REMOTE_USER_STATE state) override {
    emit_video(LUME_AGORA_EVENT_REMOTE_USER_STATE, static_cast<int32_t>(state), 0, 0, uid,
               VIDEO_SOURCE_REMOTE, 0, 0, nullptr);
  }

  // --- Screen-share extras: snapshot result and media stats (share-extras) ---
  void onSnapshotTaken(uid_t uid, const char* filePath, int width, int height, int errCode) override {
    emit(LUME_AGORA_EVENT_SNAPSHOT_TAKEN, errCode, width, height, uid, nullptr, nullptr, filePath);
  }

  void onRtcStats(const RtcStats& stats) override {
    lume_share_ext_record_stats(static_cast<int32_t>(stats.txVideoKBitRate),
                                static_cast<int32_t>(stats.rxVideoKBitRate), stats.gatewayRtt,
                                stats.txPacketLossRate, stats.rxPacketLossRate);
  }

  void onLocalVideoStats(VIDEO_SOURCE_TYPE source, const LocalVideoStats& stats) override {
    if (source == VIDEO_SOURCE_SCREEN_PRIMARY || source == VIDEO_SOURCE_SCREEN) {
      lume_share_ext_record_local_video(static_cast<int32_t>(stats.encoderOutputFrameRate),
                                        stats.encodedBitrate);
    }
  }

  void onRemoteVideoStats(const RemoteVideoStats& stats) override {
    lume_share_ext_record_remote_video(stats.uid, stats.decoderOutputFrameRate, stats.receivedBitrate,
                                       stats.width, stats.height);
  }

  // Voice-extras small control messages (recording state). `code` carries the
  // stream id and `message` the UTF-8 payload copied for the callback duration.
  void onStreamMessage(uid_t uid, int streamId, const char* data, size_t length,
                       uint64_t sentTs) override {
    (void)sentTs;
    std::string payload;
    if (data && length > 0) {
      payload.assign(data, length);
    }
    emit(LUME_AGORA_EVENT_STREAM_MESSAGE, static_cast<int32_t>(streamId),
         static_cast<int32_t>(length), 0, uid, nullptr, nullptr, payload.c_str());
  }

  void onStreamMessageError(uid_t uid, int streamId, int code, int missed, int cached) override {
    (void)missed;
    (void)cached;
    emit(LUME_AGORA_EVENT_STREAM_MESSAGE, static_cast<int32_t>(streamId), -code, 0, uid, nullptr,
         nullptr, nullptr);
  }

 private:
  void emit(int32_t type, int32_t code, int32_t reason, int32_t elapsed_ms, uint32_t uid,
            const char* channel, const char* user_account, const char* message) {
    if (!callback_) {
      return;
    }
    LumeAgoraEvent event;
    event.type = type;
    event.code = code;
    event.reason = reason;
    event.elapsed_ms = elapsed_ms;
    event.uid = uid;
    event.channel = channel;
    event.user_account = user_account;
    event.message = message;
    event.source_type = -1;
    event.width = 0;
    event.height = 0;
    callback_(user_data_, &event);
  }

  void emit_video(int32_t type, int32_t code, int32_t reason, int32_t elapsed_ms, uint32_t uid,
                  VIDEO_SOURCE_TYPE source_type, int32_t width, int32_t height,
                  const char* channel) {
    if (!callback_) {
      return;
    }
    LumeAgoraEvent event;
    event.type = type;
    event.code = code;
    event.reason = reason;
    event.elapsed_ms = elapsed_ms;
    event.uid = uid;
    event.channel = channel;
    event.user_account = nullptr;
    event.message = nullptr;
    event.source_type = static_cast<int32_t>(source_type);
    event.width = width;
    event.height = height;
    callback_(user_data_, &event);
  }

  LumeAgoraEventCallback callback_;
  void* user_data_;
  IRtcEngine* engine_;
};

std::wstring utf8_to_wide(const char* text) {
  if (!text || !*text) {
    return std::wstring();
  }
  int needed = MultiByteToWideChar(CP_UTF8, 0, text, -1, nullptr, 0);
  if (needed <= 1) {
    return std::wstring();
  }
  std::wstring result(static_cast<size_t>(needed - 1), L'\0');
  MultiByteToWideChar(CP_UTF8, 0, text, -1, result.data(), needed);
  return result;
}

std::string wide_to_utf8(const wchar_t* text, int length = -1) {
  if (!text || length == 0) {
    return std::string();
  }
  int needed = WideCharToMultiByte(CP_UTF8, 0, text, length, nullptr, 0, nullptr, nullptr);
  if (needed <= 0) {
    return std::string();
  }
  std::vector<char> buffer(static_cast<size_t>(needed));
  WideCharToMultiByte(CP_UTF8, 0, text, length, buffer.data(), needed, nullptr, nullptr);
  size_t size = static_cast<size_t>(needed);
  if (length < 0 && size > 0 && buffer[size - 1] == '\0') {
    --size;
  }
  return std::string(buffer.data(), size);
}

void copy_text(char* dst, size_t capacity, const std::string& value) {
  if (!dst || capacity == 0) {
    return;
  }
  size_t limit = capacity - 1;
  size_t length = value.size();
  if (length > limit) {
    length = limit;
    // Do not cut a multi-byte UTF-8 sequence in half.
    while (length > 0 && (static_cast<unsigned char>(value[length]) & 0xC0) == 0x80) {
      --length;
    }
  }
  if (length > 0) {
    std::memcpy(dst, value.data(), length);
  }
  dst[length] = '\0';
}

// ---------------------------------------------------------------------------
// Screen sources (displays + shareable top-level windows)
// ---------------------------------------------------------------------------

struct SourceCollector {
  LumeAgoraScreenSource* out = nullptr;
  int32_t capacity = 0;
  int32_t count = 0;
};

void push_source(SourceCollector& collector, const std::string& id, int32_t kind,
                 const std::string& title, int32_t display_id, int32_t width, int32_t height,
                 int32_t primary, int32_t process_id = 0, const std::string& app_name = "") {
  if (collector.out && collector.count < collector.capacity) {
    LumeAgoraScreenSource& source = collector.out[collector.count];
    std::memset(&source, 0, sizeof(source));
    copy_text(source.id, sizeof(source.id), id);
    source.kind = kind;
    copy_text(source.title, sizeof(source.title), title);
    source.display_id = display_id;
    source.width = width;
    source.height = height;
    source.primary = primary;
    source.reserved = process_id;
    copy_text(source.app_name, sizeof(source.app_name), app_name);
  }
  ++collector.count;
}

struct MonitorEnumContext {
  SourceCollector* collector = nullptr;
  int32_t index = 0;
};

BOOL CALLBACK enum_monitor_proc(HMONITOR monitor, HDC, LPRECT, LPARAM lparam) {
  auto* context = reinterpret_cast<MonitorEnumContext*>(lparam);
  MONITORINFOEXW info;
  std::memset(&info, 0, sizeof(info));
  info.cbSize = sizeof(info);
  if (!GetMonitorInfoW(monitor, &info)) {
    return TRUE;
  }
  int32_t width = info.rcMonitor.right - info.rcMonitor.left;
  int32_t height = info.rcMonitor.bottom - info.rcMonitor.top;
  bool primary = (info.dwFlags & MONITORINFOF_PRIMARY) != 0;
  int32_t index = context->index++;
  // "主屏幕" / "屏幕 N" as \u escapes so the source stays codepage-independent.
  std::string title = primary ? wide_to_utf8(L"\u4E3B\u5C4F\u5E55")
                              : wide_to_utf8(L"\u5C4F\u5E55 ") + std::to_string(index + 1);
  push_source(*context->collector, "screen:" + std::to_string(index), 0, title, index, width,
              height, primary ? 1 : 0);
  return TRUE;
}

bool is_excluded_window_class(const wchar_t* class_name) {
  static const wchar_t* const kExcluded[] = {
      L"Progman",
      L"WorkerW",
      L"Shell_TrayWnd",
      L"Shell_SecondaryTrayWnd",
      L"Windows.UI.Core.CoreWindow",
      L"Shell_InputSwitchTopLevelWindow",
      L"MultitaskingViewFrame",
      L"ForegroundStaging",
      L"TaskListThumbnailWnd",
      L"Windows.UI.Composition.DesktopWindowContentBridge",
      L"ApplicationManager_DesktopShellWindow",
      L"Windows.Internal.Shell.TabProxyWindow",
      L"Old_New_Notify_Icon",
      L"NVIDIA GeForce Overlay",
      L"NVIDIA Overlay",
      L"CEF-OSC-WIDGET",
  };
  for (const wchar_t* excluded : kExcluded) {
    if (_wcsicmp(class_name, excluded) == 0) {
      return true;
    }
  }
  return false;
}

struct WindowEnumContext {
  SourceCollector* collector = nullptr;
  DWORD own_pid = 0;
};

std::string process_image_name(DWORD pid) {
  HANDLE process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
  if (!process) {
    return std::string();
  }
  wchar_t path[1024];
  DWORD length = 1024;
  std::string result;
  if (QueryFullProcessImageNameW(process, 0, path, &length)) {
    const wchar_t* base = path;
    for (const wchar_t* p = path; *p; ++p) {
      if (*p == L'\\' || *p == L'/') {
        base = p + 1;
      }
    }
    result = wide_to_utf8(base);
  }
  CloseHandle(process);
  return result;
}

BOOL CALLBACK enum_window_proc(HWND hwnd, LPARAM lparam) {
  auto* context = reinterpret_cast<WindowEnumContext*>(lparam);
  if (!IsWindowVisible(hwnd) || IsIconic(hwnd)) {
    return TRUE;
  }
  DWORD pid = 0;
  GetWindowThreadProcessId(hwnd, &pid);
  if (pid == context->own_pid) {
    return TRUE;
  }
  LONG_PTR ex_style = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
  if (ex_style & WS_EX_TOOLWINDOW) {
    return TRUE;
  }
  if ((ex_style & WS_EX_LAYERED) && (ex_style & WS_EX_TRANSPARENT)) {
    return TRUE;
  }
  HWND owner = GetWindow(hwnd, GW_OWNER);
  if (owner && !(ex_style & WS_EX_APPWINDOW)) {
    return TRUE;
  }
  int cloaked = 0;
  if (SUCCEEDED(DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, &cloaked, sizeof(cloaked))) &&
      cloaked != 0) {
    return TRUE;
  }
  wchar_t class_name[128];
  class_name[0] = L'\0';
  GetClassNameW(hwnd, class_name, 127);
  if (is_excluded_window_class(class_name)) {
    return TRUE;
  }
  int title_length = GetWindowTextLengthW(hwnd);
  if (title_length <= 0) {
    return TRUE;
  }
  std::wstring title_wide(static_cast<size_t>(title_length) + 1, L'\0');
  int copied = GetWindowTextW(hwnd, &title_wide[0], title_length + 1);
  if (copied <= 0) {
    return TRUE;
  }
  title_wide.resize(static_cast<size_t>(copied));
  std::string title = wide_to_utf8(title_wide.c_str());
  size_t begin = title.find_first_not_of(" \t\r\n");
  if (begin == std::string::npos) {
    return TRUE;
  }
  size_t end = title.find_last_not_of(" \t\r\n");
  title = title.substr(begin, end - begin + 1);
  RECT rect;
  if (!GetWindowRect(hwnd, &rect)) {
    return TRUE;
  }
  int32_t width = rect.right - rect.left;
  int32_t height = rect.bottom - rect.top;
  if (width < 64 || height < 64) {
    return TRUE;
  }
  push_source(*context->collector,
              "window:" + std::to_string(reinterpret_cast<uintptr_t>(hwnd)), 1, title, -1, width,
              height, 0, static_cast<int32_t>(pid), process_image_name(pid));
  return TRUE;
}

// ---------------------------------------------------------------------------
// Native video overlay
//
// WebView2 renders through DirectComposition, which draws above regular GDI
// child HWNDs of the same top-level window. A child overlay is therefore
// invisible in the real app even though the Agora renderer produces frames.
// Instead each overlay is an owned top-level popup (WS_POPUP, owner = main
// window HWND), which the window manager keeps directly above its owner and
// moves/minimizes together with it. Coordinates passed in are screen pixels.
// ---------------------------------------------------------------------------

constexpr const wchar_t* kOverlayClass = L"LumeScreenOverlay";

std::mutex g_overlay_class_mutex;
bool g_overlay_class_registered = false;

struct OverlayChildSearch {
  POINT point;
  HWND found;
};

BOOL CALLBACK overlay_find_child_proc(HWND child, LPARAM lparam) {
  auto* search = reinterpret_cast<OverlayChildSearch*>(lparam);
  wchar_t name[64] = {0};
  if (!GetClassNameW(child, name, 64) || wcscmp(name, L"Chrome_RenderWidgetHostHWND") != 0) {
    return TRUE;
  }
  if (!IsWindowVisible(child)) {
    return TRUE;
  }
  RECT rect;
  if (!GetWindowRect(child, &rect)) {
    return TRUE;
  }
  if (search->point.x < rect.left || search->point.x >= rect.right ||
      search->point.y < rect.top || search->point.y >= rect.bottom) {
    return TRUE;
  }
  search->found = child;
  return FALSE;
}

// Send a mouse message received by the overlay to the WebView2 child window
// underneath it (Chrome_RenderWidgetHostHWND, another thread).
bool overlay_forward_mouse(HWND hwnd, UINT message, WPARAM wparam, LPARAM lparam) {
  POINT point;
  point.x = static_cast<short>(LOWORD(lparam));
  point.y = static_cast<short>(HIWORD(lparam));
  const bool wheel = message == WM_MOUSEWHEEL || message == WM_MOUSEHWHEEL;
  if (!wheel) {
    if (!ClientToScreen(hwnd, &point)) {
      return false;
    }
  }
  HWND parent = GetParent(hwnd);
  if (!parent) {
    return false;
  }
  OverlayChildSearch search{point, nullptr};
  EnumChildWindows(parent, overlay_find_child_proc, reinterpret_cast<LPARAM>(&search));
  if (!search.found) {
    return false;
  }
  POINT client = point;
  ScreenToClient(search.found, &client);
  // Wheel messages already carry screen coordinates in lparam.
  LPARAM forwarded = wheel ? lparam
                           : MAKELPARAM(static_cast<short>(client.x),
                                        static_cast<short>(client.y));
  PostMessageW(search.found, message, wparam, forwarded);
  return true;
}

LRESULT CALLBACK overlay_wnd_proc(HWND hwnd, UINT message, WPARAM wparam, LPARAM lparam) {
  switch (message) {
    case WM_NCHITTEST:
      // The overlay is an owned popup on the UI thread while the WebView2
      // windows live on another thread, and HTTRANSPARENT only passes
      // hit-testing to windows of the same thread. Hit-test as a client and
      // forward mouse messages to the WebView2 window under the pointer.
      return HTCLIENT;
    case WM_MOUSEACTIVATE:
      return MA_NOACTIVATE;
    case WM_ERASEBKGND:
      // Agora paints the surface; avoid a GDI erase flash on resizes.
      return 1;
    case WM_MOUSEMOVE:
    case WM_LBUTTONDOWN:
    case WM_LBUTTONUP:
    case WM_LBUTTONDBLCLK:
    case WM_RBUTTONDOWN:
    case WM_RBUTTONUP:
    case WM_RBUTTONDBLCLK:
    case WM_MBUTTONDOWN:
    case WM_MBUTTONUP:
    case WM_MBUTTONDBLCLK:
    case WM_MOUSEWHEEL:
    case WM_MOUSEHWHEEL:
    case WM_XBUTTONDOWN:
    case WM_XBUTTONUP:
    case WM_XBUTTONDBLCLK:
      overlay_forward_mouse(hwnd, message, wparam, lparam);
      return 0;
    default:
      return DefWindowProcW(hwnd, message, wparam, lparam);
  }
}

bool ensure_overlay_class() {
  std::lock_guard<std::mutex> lock(g_overlay_class_mutex);
  if (g_overlay_class_registered) {
    return true;
  }
  WNDCLASSEXW wc;
  std::memset(&wc, 0, sizeof(wc));
  wc.cbSize = sizeof(wc);
  wc.style = CS_HREDRAW | CS_VREDRAW | CS_DBLCLKS;
  wc.lpfnWndProc = overlay_wnd_proc;
  wc.hInstance = GetModuleHandleW(nullptr);
  wc.hCursor = LoadCursorW(nullptr, MAKEINTRESOURCEW(32512));
  wc.hbrBackground = static_cast<HBRUSH>(GetStockObject(BLACK_BRUSH));
  wc.lpszClassName = kOverlayClass;
  if (!RegisterClassExW(&wc) && GetLastError() != ERROR_CLASS_ALREADY_EXISTS) {
    return false;
  }
  g_overlay_class_registered = true;
  return true;
}

void stop_screen_media(LumeAgora* handle) {
  if (!handle || !handle->engine) {
    return;
  }
  if (handle->screen_capturing) {
    handle->engine->stopScreenCapture();
    handle->screen_capturing = false;
  }
  if (handle->previewing) {
    handle->engine->stopPreview();
    handle->previewing = false;
  }
  handle->publishing_screen = false;
}

void apply_music_options(ChannelMediaOptions& options, const LumeAgora* handle) {
  if (handle->music_track != 0) {
    options.publishCustomAudioTrack = true;
    options.publishCustomAudioTrackId = static_cast<int>(handle->music_track);
  } else {
    options.publishCustomAudioTrack = false;
  }
}

#endif  // LUME_AGORA_WINDOWS

}  // namespace

extern "C" {

int32_t lume_agora_load_runtime(const char* runtime_dir_utf8) {
#if LUME_AGORA_WINDOWS
  std::lock_guard<std::mutex> lock(g_runtime_mutex);
  if (g_create_engine) {
    return 0;
  }
  if (!runtime_dir_utf8 || !*runtime_dir_utf8) {
    set_error("runtime directory is empty");
    return -1;
  }
  std::wstring dir = utf8_to_wide(runtime_dir_utf8);
  if (dir.empty()) {
    set_error("runtime directory is not valid UTF-8");
    return -1;
  }
  if (dir.back() != L'\\' && dir.back() != L'/') {
    dir.push_back(L'\\');
  }
  std::wstring dll_path = dir + L"agora_rtc_sdk.dll";
  HMODULE module = LoadLibraryExW(dll_path.c_str(), nullptr,
                                  LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR |
                                      LOAD_LIBRARY_SEARCH_DEFAULT_DIRS);
  if (!module) {
    DWORD code = GetLastError();
    set_error(("LoadLibraryExW failed for agora_rtc_sdk.dll (winerror " +
               std::to_string(code) + ")")
                  .c_str());
    return -1;
  }
  auto factory = reinterpret_cast<CreateEngineFn>(
      reinterpret_cast<void*>(GetProcAddress(module, "createAgoraRtcEngine")));
  if (!factory) {
    FreeLibrary(module);
    set_error("createAgoraRtcEngine export not found in agora_rtc_sdk.dll");
    return -1;
  }
  auto release = reinterpret_cast<ReleaseEngineFn>(reinterpret_cast<void*>(
      GetProcAddress(module, "?release@IRtcEngine@rtc@agora@@SAX_N@Z")));
  if (!release) {
    FreeLibrary(module);
    set_error("IRtcEngine::release export not found in agora_rtc_sdk.dll");
    return -1;
  }
  g_rtc_module = module;
  g_create_engine = factory;
  g_release_engine = release;
  set_error("");
  return 0;
#else
  (void)runtime_dir_utf8;
  set_error("Agora adapter was built without the Agora SDK (Windows only)");
  return -1;
#endif
}

int32_t lume_agora_runtime_loaded(void) {
#if LUME_AGORA_WINDOWS
  std::lock_guard<std::mutex> lock(g_runtime_mutex);
  return g_create_engine ? 1 : 0;
#else
  return 0;
#endif
}

const char* lume_agora_last_error(void) { return g_last_error.c_str(); }

void* lume_agora_engine_ptr(LumeAgora* handle) {
#if LUME_AGORA_WINDOWS
  return handle ? handle->engine : nullptr;
#else
  (void)handle;
  return nullptr;
#endif
}

LumeAgora* lume_agora_create(const char* app_id, LumeAgoraEventCallback callback,
                             void* user_data) {
#if LUME_AGORA_WINDOWS
  if (!app_id || !*app_id) {
    set_error("app_id is empty");
    return nullptr;
  }
  CreateEngineFn factory = nullptr;
  {
    std::lock_guard<std::mutex> lock(g_runtime_mutex);
    factory = g_create_engine;
  }
  if (!factory) {
    set_error("Agora runtime is not loaded; call lume_agora_load_runtime first");
    return nullptr;
  }
  IRtcEngine* engine = factory();
  if (!engine) {
    set_error("createAgoraRtcEngine returned null");
    return nullptr;
  }
  auto* bridge = new (std::nothrow) EventBridge(callback, user_data, engine);
  if (!bridge) {
    release_engine(true);
    set_error("out of memory allocating event bridge");
    return nullptr;
  }
  RtcEngineContext context;
  context.appId = app_id;
  context.eventHandler = bridge;
  context.channelProfile = CHANNEL_PROFILE_LIVE_BROADCASTING;
  context.audioScenario = AUDIO_SCENARIO_GAME_STREAMING;
  int ret = engine->initialize(context);
  if (ret != 0) {
    release_engine(true);
    delete bridge;
    set_error(("IRtcEngine::initialize failed with code " + std::to_string(ret)).c_str());
    return nullptr;
  }
  ret = engine->enableAudio();
  if (ret != 0) {
    release_engine(true);
    delete bridge;
    set_error(("IRtcEngine::enableAudio failed with code " + std::to_string(ret)).c_str());
    return nullptr;
  }
  // Match the verified spike setup: publisher role before any capture call.
  engine->setClientRole(CLIENT_ROLE_BROADCASTER);
  engine->enableAudioVolumeIndication(200, 3, true);
  // Video is required for screen sharing. Failure here must not break audio:
  // the screen-share start path surfaces the error to the user.
  bool video_enabled = engine->enableVideo() == 0;
  auto* handle = new (std::nothrow) LumeAgora();
  if (!handle) {
    release_engine(true);
    delete bridge;
    set_error("out of memory allocating engine handle");
    return nullptr;
  }
  handle->engine = engine;
  handle->bridge = bridge;
  handle->video_enabled = video_enabled;
  set_error("");
  return handle;
#else
  (void)app_id;
  (void)callback;
  (void)user_data;
  set_error("Agora adapter was built without the Agora SDK (Windows only)");
  return nullptr;
#endif
}

int32_t lume_agora_join(LumeAgora* handle, const char* token, const char* channel_name,
                        const char* user_account) {
#if LUME_AGORA_WINDOWS
  if (!handle || !handle->engine) {
    set_error("invalid Agora handle");
    return -1;
  }
  if (!token || !*token || !channel_name || !*channel_name || !user_account || !*user_account) {
    set_error("join requires token, channel_name and user_account");
    return -1;
  }
  ChannelMediaOptions options;
  options.channelProfile = CHANNEL_PROFILE_LIVE_BROADCASTING;
  options.clientRoleType = CLIENT_ROLE_BROADCASTER;
  options.publishMicrophoneTrack = true;
  options.publishCameraTrack = false;
  options.publishScreenTrack = false;
  options.autoSubscribeAudio = true;
  options.autoSubscribeVideo = true;
  options.enableAudioRecordingOrPlayout = true;
  apply_music_options(options, handle);
  int ret = handle->engine->joinChannelWithUserAccount(token, channel_name, user_account,
                                                       options);
  if (ret != 0) {
    set_error(("joinChannelWithUserAccount failed with code " + std::to_string(ret)).c_str());
  }
  return ret;
#else
  (void)handle;
  (void)token;
  (void)channel_name;
  (void)user_account;
  set_error("Agora adapter was built without the Agora SDK (Windows only)");
  return -1;
#endif
}

int32_t lume_agora_renew_token(LumeAgora* handle, const char* token) {
#if LUME_AGORA_WINDOWS
  if (!handle || !handle->engine) {
    set_error("invalid Agora handle");
    return -1;
  }
  if (!token || !*token) {
    set_error("token is empty");
    return -1;
  }
  int ret = handle->engine->renewToken(token);
  if (ret != 0) {
    set_error(("renewToken failed with code " + std::to_string(ret)).c_str());
  }
  return ret;
#else
  (void)handle;
  (void)token;
  set_error("Agora adapter was built without the Agora SDK (Windows only)");
  return -1;
#endif
}

int32_t lume_agora_leave(LumeAgora* handle) {
#if LUME_AGORA_WINDOWS
  if (!handle || !handle->engine) {
    set_error("invalid Agora handle");
    return -1;
  }
  stop_screen_media(handle);
  int ret = handle->engine->leaveChannel();
  if (ret != 0) {
    set_error(("leaveChannel failed with code " + std::to_string(ret)).c_str());
  }
  return ret;
#else
  (void)handle;
  set_error("Agora adapter was built without the Agora SDK (Windows only)");
  return -1;
#endif
}

int32_t lume_agora_set_muted(LumeAgora* handle, int32_t muted) {
#if LUME_AGORA_WINDOWS
  if (!handle || !handle->engine) {
    set_error("invalid Agora handle");
    return -1;
  }
  int ret = handle->engine->muteLocalAudioStream(muted != 0);
  if (ret != 0) {
    set_error(("muteLocalAudioStream failed with code " + std::to_string(ret)).c_str());
  }
  return ret;
#else
  (void)handle;
  (void)muted;
  set_error("Agora adapter was built without the Agora SDK (Windows only)");
  return -1;
#endif
}

int32_t lume_agora_set_speaker_enabled(LumeAgora* handle, int32_t enabled) {
#if LUME_AGORA_WINDOWS
  if (!handle || !handle->engine) {
    set_error("invalid Agora handle");
    return -1;
  }
#if defined(__ANDROID__) || (defined(TARGET_OS_IPHONE) && TARGET_OS_IPHONE)
  int ret = handle->engine->setEnableSpeakerphone(enabled != 0);
  if (ret != 0) {
    set_error(("setEnableSpeakerphone failed with code " + std::to_string(ret)).c_str());
  }
  return ret;
#else
  (void)enabled;
  set_error("setEnableSpeakerphone is only available on Android/iOS");
  return -1;
#endif
#else
  (void)handle;
  (void)enabled;
  set_error("Agora adapter was built without the Agora SDK (Windows only)");
  return -1;
#endif
}

int32_t lume_agora_adjust_recording_signal_volume(LumeAgora* handle, int32_t volume) {
#if LUME_AGORA_WINDOWS
  if (!handle || !handle->engine) {
    set_error("invalid Agora handle");
    return -1;
  }
  int ret = handle->engine->adjustRecordingSignalVolume(volume);
  if (ret != 0) {
    set_error(("adjustRecordingSignalVolume failed with code " + std::to_string(ret)).c_str());
  }
  return ret;
#else
  (void)handle;
  (void)volume;
  set_error("Agora adapter was built without the Agora SDK (Windows only)");
  return -1;
#endif
}

int32_t lume_agora_set_noise_suppression(LumeAgora* handle, int32_t enabled, int32_t mode) {
#if LUME_AGORA_WINDOWS
  if (!handle || !handle->engine) {
    set_error("invalid Agora handle");
    return -1;
  }
  agora::rtc::AUDIO_AINS_MODE ains_mode = agora::rtc::AINS_MODE_BALANCED;
  if (mode == 1) {
    ains_mode = agora::rtc::AINS_MODE_AGGRESSIVE;
  } else if (mode == 2) {
    ains_mode = agora::rtc::AINS_MODE_ULTRALOWLATENCY;
  }
  int ret = handle->engine->setAINSMode(enabled != 0, ains_mode);
  if (ret != 0) {
    set_error(("setAINSMode failed with code " + std::to_string(ret)).c_str());
  }
  return ret;
#else
  (void)handle;
  (void)enabled;
  (void)mode;
  set_error("Agora adapter was built without the Agora SDK (Windows only)");
  return -1;
#endif
}

int32_t lume_agora_adjust_playback_signal_volume(LumeAgora* handle, int32_t volume) {
#if LUME_AGORA_WINDOWS
  if (!handle || !handle->engine) {
    set_error("invalid Agora handle");
    return -1;
  }
  int ret = handle->engine->adjustPlaybackSignalVolume(volume);
  if (ret != 0) {
    set_error(("adjustPlaybackSignalVolume failed with code " + std::to_string(ret)).c_str());
  }
  return ret;
#else
  (void)handle;
  (void)volume;
  set_error("Agora adapter was built without the Agora SDK (Windows only)");
  return -1;
#endif
}

int32_t lume_agora_adjust_user_playback_signal_volume(LumeAgora* handle, uint32_t uid,
                                                      int32_t volume) {
#if LUME_AGORA_WINDOWS
  if (!handle || !handle->engine) {
    set_error("invalid Agora handle");
    return -1;
  }
  int ret = handle->engine->adjustUserPlaybackSignalVolume(static_cast<uid_t>(uid), volume);
  if (ret != 0) {
    set_error(("adjustUserPlaybackSignalVolume failed with code " + std::to_string(ret)).c_str());
  }
  return ret;
#else
  (void)handle;
  (void)uid;
  (void)volume;
  set_error("Agora adapter was built without the Agora SDK (Windows only)");
  return -1;
#endif
}

int32_t lume_agora_enumerate_screen_sources(LumeAgoraScreenSource* out, int32_t capacity,
                                             int32_t* out_count) {
  if (out_count) {
    *out_count = 0;
  }
  if (capacity < 0 || (capacity > 0 && !out)) {
    set_error("invalid screen source buffer");
    return -1;
  }
#if LUME_AGORA_WINDOWS
  SourceCollector collector;
  collector.out = out;
  collector.capacity = capacity;
  MonitorEnumContext monitors;
  monitors.collector = &collector;
  EnumDisplayMonitors(nullptr, nullptr, enum_monitor_proc, reinterpret_cast<LPARAM>(&monitors));
  WindowEnumContext windows;
  windows.collector = &collector;
  windows.own_pid = GetCurrentProcessId();
  EnumWindows(enum_window_proc, reinterpret_cast<LPARAM>(&windows));
  if (out_count) {
    *out_count = collector.count;
  }
  set_error("");
  return 0;
#else
  (void)out;
  (void)capacity;
  set_error("screen source enumeration is only available on Windows");
  return -1;
#endif
}

int32_t lume_agora_enable_video(LumeAgora* handle) {
#if LUME_AGORA_WINDOWS
  if (!handle || !handle->engine) {
    set_error("invalid Agora handle");
    return -1;
  }
  if (handle->video_enabled) {
    return 0;
  }
  int ret = handle->engine->enableVideo();
  if (ret != 0) {
    set_error(("enableVideo failed with code " + std::to_string(ret)).c_str());
    return ret;
  }
  handle->video_enabled = true;
  set_error("");
  return 0;
#else
  (void)handle;
  set_error("Agora adapter was built without the Agora SDK (Windows only)");
  return -1;
#endif
}

int32_t lume_agora_start_screen_capture(LumeAgora* handle, int32_t kind, int32_t display_id,
                                        uint64_t window_handle, int32_t fps, int32_t max_width,
                                        int32_t max_height, int32_t capture_cursor) {
#if LUME_AGORA_WINDOWS
  if (!handle || !handle->engine) {
    set_error("invalid Agora handle");
    return -1;
  }
  if (!handle->video_enabled) {
    int vret = handle->engine->enableVideo();
    if (vret != 0) {
      set_error(("enableVideo failed with code " + std::to_string(vret)).c_str());
      return vret;
    }
    handle->video_enabled = true;
  }
  if (handle->screen_capturing) {
    handle->engine->stopScreenCapture();
    handle->screen_capturing = false;
  }
  ScreenCaptureParameters params;
  params.dimensions = VideoDimensions(max_width > 0 ? max_width : 1920,
                                      max_height > 0 ? max_height : 1080);
  params.frameRate = fps > 0 ? fps : 15;
  params.bitrate = 0;
  params.captureMouseCursor = capture_cursor != 0;
  params.windowFocus = false;
  // Borrow TailRemote's encoder-selection lesson without changing the Agora
  // transport: prefer a hardware H.264 encoder and fall back to software when
  // the platform cannot provide one. The screen capture parameters above stay
  // authoritative for resolution and frame rate.
  VideoEncoderConfiguration encoder_config;
  encoder_config.dimensions = params.dimensions;
  encoder_config.frameRate = params.frameRate;
  encoder_config.bitrate = STANDARD_BITRATE;
  encoder_config.orientationMode = ORIENTATION_MODE_ADAPTIVE;
  encoder_config.degradationPreference = MAINTAIN_QUALITY;
  encoder_config.advanceOptions.encodingPreference = PREFER_HARDWARE;
  int encoder_ret = handle->engine->setVideoEncoderConfiguration(encoder_config);
  std::fprintf(stderr, "[lume-agora] setVideoEncoderConfiguration(PREFER_HARDWARE) ret=%d\n",
               encoder_ret);
  // Window protection (share-extras): exclude every top-level window of this
  // process from the capture and ask DWM to hide them from capture APIs.
  lume_share_ext_protect_self_windows();
  uint64_t exclude_hwnds[64];
  view_t exclude_views[64];
  int exclude_count = lume_share_ext_collect_self_windows(exclude_hwnds, 64);
  for (int i = 0; i < exclude_count; ++i) {
    exclude_views[i] =
        reinterpret_cast<view_t>(static_cast<uintptr_t>(exclude_hwnds[i]));
  }
  params.excludeWindowList = exclude_count > 0 ? exclude_views : nullptr;
  params.excludeWindowCount = exclude_count;
  agora::rtc::Rectangle region;
  region.x = 0;
  region.y = 0;
  region.width = 0;
  region.height = 0;
  int ret = -1;
  if (kind == 0) {
    int32_t use_display = display_id >= 0 ? display_id : 0;
    // On Windows the Agora screen-capture module is initialized lazily by
    // getScreenCaptureSources; map our 0-based monitor index to Agora's
    // sourceDisplayId and keep index/region fallbacks for multi-monitor and
    // DPI layouts.
    uint32_t mapped_id = static_cast<uint32_t>(use_display);
    SIZE thumb = {320, 180};
    SIZE icon = {32, 32};
    IScreenCaptureSourceList* list =
        handle->engine->getScreenCaptureSources(thumb, icon, true);
    if (list) {
      int screen_i = 0;
      for (unsigned int i = 0; i < list->getCount(); ++i) {
        ScreenCaptureSourceInfo info = list->getSourceInfo(i);
        if (info.type == ScreenCaptureSourceType_Screen) {
          if (screen_i == use_display) {
            mapped_id =
                static_cast<uint32_t>(reinterpret_cast<uintptr_t>(info.sourceDisplayId));
            break;
          }
          screen_i++;
        }
      }
      list->release();
    }
    // Try the Agora-reported display id first; only fall back to our own
    // EnumDisplayMonitors index when the two differ. Region fallbacks are
    // intentionally avoided: retrying a failed capture call can crash inside
    // the capture module when its DLLs are missing, and the mapped id is the
    // supported path on Windows.
    ret = handle->engine->startScreenCaptureByDisplayId(mapped_id, region, params);
    std::fprintf(stderr, "[lume-agora] startScreenCaptureByDisplayId mapped=%u ret=%d\n",
                 mapped_id, ret);
    if (ret != 0 && mapped_id != static_cast<uint32_t>(use_display)) {
      ret = handle->engine->startScreenCaptureByDisplayId(
          static_cast<uint32_t>(use_display), region, params);
      std::fprintf(stderr, "[lume-agora] startScreenCaptureByDisplayId index=%d ret=%d\n",
                   use_display, ret);
    }
  } else if (kind == 1) {
    if (window_handle == 0) {
      set_error("window screen share requires a window handle");
      return -1;
    }
    ret = handle->engine->startScreenCaptureByWindowId(
        reinterpret_cast<view_t>(static_cast<uintptr_t>(window_handle)), region, params);
  } else {
    set_error("unsupported screen capture source kind");
    return -1;
  }
  if (ret != 0) {
    set_error(("start screen capture failed with code " + std::to_string(ret)).c_str());
    return ret;
  }
  // Lume shares game screens and app windows for friends to watch. The gaming
  // scenario prioritizes a smooth frame rate, which matters more here than the
  // remote-control scenario's sharper still image.
  int scenario_ret = handle->engine->setScreenCaptureScenario(SCREEN_SCENARIO_GAMING);
  std::fprintf(stderr, "[lume-agora] setScreenCaptureScenario(GAMING) ret=%d\n", scenario_ret);
  handle->screen_capturing = true;
  set_error("");
  return 0;
#else
  (void)handle;
  (void)kind;
  (void)display_id;
  (void)window_handle;
  (void)fps;
  (void)max_width;
  (void)max_height;
  (void)capture_cursor;
  set_error("Agora adapter was built without the Agora SDK (Windows only)");
  return -1;
#endif
}

int32_t lume_agora_stop_screen_capture(LumeAgora* handle) {
#if LUME_AGORA_WINDOWS
  if (!handle || !handle->engine) {
    set_error("invalid Agora handle");
    return -1;
  }
  int first_error = 0;
  if (handle->publishing_screen) {
    // Best effort: unpublish first so remote viewers stop waiting on frames.
    ChannelMediaOptions options;
    options.channelProfile = CHANNEL_PROFILE_LIVE_BROADCASTING;
    options.clientRoleType = CLIENT_ROLE_BROADCASTER;
    options.publishMicrophoneTrack = true;
    options.publishCameraTrack = false;
    options.publishScreenTrack = false;
    options.autoSubscribeAudio = true;
    options.autoSubscribeVideo = true;
    options.enableAudioRecordingOrPlayout = true;
    apply_music_options(options, handle);
    handle->engine->updateChannelMediaOptions(options);
    handle->publishing_screen = false;
  }
  if (handle->screen_capturing) {
    int ret = handle->engine->stopScreenCapture();
    handle->screen_capturing = false;
    if (ret != 0 && first_error == 0) {
      first_error = ret;
    }
  }
  if (handle->previewing) {
    int ret = handle->engine->stopPreview();
    handle->previewing = false;
    if (ret != 0 && first_error == 0) {
      first_error = ret;
    }
  }
  VideoCanvas clear;
  clear.uid = 0;
  clear.view = nullptr;
  clear.sourceType = VIDEO_SOURCE_SCREEN_PRIMARY;
  clear.setupMode = VIDEO_VIEW_SETUP_REPLACE;
  handle->engine->setupLocalVideo(clear);
  if (first_error != 0) {
    set_error(("stop screen capture failed with code " + std::to_string(first_error)).c_str());
    return first_error;
  }
  set_error("");
  return 0;
#else
  (void)handle;
  set_error("Agora adapter was built without the Agora SDK (Windows only)");
  return -1;
#endif
}

int32_t lume_agora_start_preview(LumeAgora* handle) {
#if LUME_AGORA_WINDOWS
  if (!handle || !handle->engine) {
    set_error("invalid Agora handle");
    return -1;
  }
  int ret = handle->engine->startPreview(VIDEO_SOURCE_SCREEN_PRIMARY);
  if (ret != 0) {
    // Some SDK builds only accept the source-less overload for screen tracks.
    ret = handle->engine->startPreview();
  }
  if (ret != 0) {
    set_error(("startPreview failed with code " + std::to_string(ret)).c_str());
    return ret;
  }
  handle->previewing = true;
  set_error("");
  return 0;
#else
  (void)handle;
  set_error("Agora adapter was built without the Agora SDK (Windows only)");
  return -1;
#endif
}

int32_t lume_agora_stop_preview(LumeAgora* handle) {
#if LUME_AGORA_WINDOWS
  if (!handle || !handle->engine) {
    set_error("invalid Agora handle");
    return -1;
  }
  if (!handle->previewing) {
    return 0;
  }
  int ret = handle->engine->stopPreview();
  handle->previewing = false;
  if (ret != 0) {
    set_error(("stopPreview failed with code " + std::to_string(ret)).c_str());
  }
  return ret;
#else
  (void)handle;
  set_error("Agora adapter was built without the Agora SDK (Windows only)");
  return -1;
#endif
}

int32_t lume_agora_set_screen_publish(LumeAgora* handle, int32_t publish) {
#if LUME_AGORA_WINDOWS
  if (!handle || !handle->engine) {
    set_error("invalid Agora handle");
    return -1;
  }
  ChannelMediaOptions options;
  options.channelProfile = CHANNEL_PROFILE_LIVE_BROADCASTING;
  options.clientRoleType = CLIENT_ROLE_BROADCASTER;
  options.publishMicrophoneTrack = true;
  options.publishCameraTrack = false;
  options.publishScreenTrack = publish != 0;
  options.autoSubscribeAudio = true;
  options.autoSubscribeVideo = true;
  options.enableAudioRecordingOrPlayout = true;
  apply_music_options(options, handle);
  int ret = handle->engine->updateChannelMediaOptions(options);
  if (ret != 0) {
    set_error(("updateChannelMediaOptions failed with code " + std::to_string(ret)).c_str());
    return ret;
  }
  handle->publishing_screen = publish != 0;
  set_error("");
  return 0;
#else
  (void)handle;
  (void)publish;
  set_error("Agora adapter was built without the Agora SDK (Windows only)");
  return -1;
#endif
}

int32_t lume_agora_music_start(LumeAgora* handle) {
#if LUME_AGORA_WINDOWS
  if (!handle || !handle->engine) {
    set_error("invalid Agora handle");
    return -1;
  }
  if (handle->music_track != 0) {
    set_error("");
    return 0;
  }
  if (!handle->media_engine) {
    void* inter = nullptr;
    int ret = handle->engine->queryInterface(AGORA_IID_MEDIA_ENGINE, &inter);
    if (ret != 0 || !inter) {
      set_error(("query media engine failed with code " + std::to_string(ret)).c_str());
      return ret != 0 ? ret : -1;
    }
    handle->media_engine = static_cast<agora::media::IMediaEngine*>(inter);
  }
  agora::rtc::AudioTrackConfig config;
  config.enableLocalPlayback = false;
  agora::rtc::track_id_t track =
      handle->media_engine->createCustomAudioTrack(agora::rtc::AUDIO_TRACK_MIXABLE, config);
  if (track == 0) {
    set_error("createCustomAudioTrack failed");
    return -1;
  }
  handle->music_track = track;
  ChannelMediaOptions options;
  options.channelProfile = CHANNEL_PROFILE_LIVE_BROADCASTING;
  options.clientRoleType = CLIENT_ROLE_BROADCASTER;
  options.publishMicrophoneTrack = true;
  options.publishCameraTrack = false;
  options.publishScreenTrack = handle->publishing_screen;
  options.autoSubscribeAudio = true;
  options.autoSubscribeVideo = true;
  options.enableAudioRecordingOrPlayout = true;
  options.publishCustomAudioTrack = true;
  options.publishCustomAudioTrackId = static_cast<int>(track);
  int ret = handle->engine->updateChannelMediaOptions(options);
  if (ret != 0) {
    handle->media_engine->destroyCustomAudioTrack(track);
    handle->music_track = 0;
    set_error(("updateChannelMediaOptions failed with code " + std::to_string(ret)).c_str());
    return ret;
  }
  set_error("");
  return 0;
#else
  (void)handle;
  set_error("Agora adapter was built without the Agora SDK (Windows only)");
  return -1;
#endif
}

int32_t lume_agora_music_push(LumeAgora* handle, const int16_t* samples, int32_t frames) {
#if LUME_AGORA_WINDOWS
  if (!handle || !handle->media_engine || handle->music_track == 0) {
    set_error("music track is not active");
    return -1;
  }
  if (!samples || frames <= 0) {
    return 0;
  }
  agora::media::IAudioFrameObserverBase::AudioFrame frame;
  frame.type = agora::media::IAudioFrameObserverBase::FRAME_TYPE_PCM16;
  frame.samplesPerChannel = frames;
  frame.bytesPerSample = agora::rtc::TWO_BYTES_PER_SAMPLE;
  frame.channels = 2;
  frame.samplesPerSec = 48000;
  frame.buffer = const_cast<int16_t*>(samples);
  int ret = handle->media_engine->pushAudioFrame(&frame, handle->music_track);
  if (ret != 0) {
    set_error(("pushAudioFrame failed with code " + std::to_string(ret)).c_str());
    return ret;
  }
  return 0;
#else
  (void)handle;
  (void)samples;
  (void)frames;
  set_error("Agora adapter was built without the Agora SDK (Windows only)");
  return -1;
#endif
}

int32_t lume_agora_music_stop(LumeAgora* handle) {
#if LUME_AGORA_WINDOWS
  if (!handle || !handle->engine) {
    set_error("invalid Agora handle");
    return -1;
  }
  if (handle->music_track == 0) {
    set_error("");
    return 0;
  }
  ChannelMediaOptions options;
  options.channelProfile = CHANNEL_PROFILE_LIVE_BROADCASTING;
  options.clientRoleType = CLIENT_ROLE_BROADCASTER;
  options.publishMicrophoneTrack = true;
  options.publishCameraTrack = false;
  options.publishScreenTrack = handle->publishing_screen;
  options.autoSubscribeAudio = true;
  options.autoSubscribeVideo = true;
  options.enableAudioRecordingOrPlayout = true;
  options.publishCustomAudioTrack = false;
  int ret = handle->engine->updateChannelMediaOptions(options);
  agora::rtc::track_id_t track = handle->music_track;
  handle->music_track = 0;
  if (handle->media_engine) {
    handle->media_engine->destroyCustomAudioTrack(track);
  }
  if (ret != 0) {
    set_error(("updateChannelMediaOptions failed with code " + std::to_string(ret)).c_str());
    return ret;
  }
  set_error("");
  return 0;
#else
  (void)handle;
  set_error("Agora adapter was built without the Agora SDK (Windows only)");
  return -1;
#endif
}

int32_t lume_agora_setup_local_video(LumeAgora* handle, uint64_t hwnd) {
#if LUME_AGORA_WINDOWS
  if (!handle || !handle->engine) {
    set_error("invalid Agora handle");
    return -1;
  }
  VideoCanvas canvas;
  canvas.uid = 0;
  canvas.view = reinterpret_cast<view_t>(static_cast<uintptr_t>(hwnd));
  canvas.renderMode = agora::media::base::RENDER_MODE_FIT;
  canvas.mirrorMode = VIDEO_MIRROR_MODE_DISABLED;
  canvas.sourceType = VIDEO_SOURCE_SCREEN_PRIMARY;
  canvas.setupMode = VIDEO_VIEW_SETUP_REPLACE;
  int ret = handle->engine->setupLocalVideo(canvas);
  if (ret != 0) {
    set_error(("setupLocalVideo failed with code " + std::to_string(ret)).c_str());
  }
  return ret;
#else
  (void)handle;
  (void)hwnd;
  set_error("Agora adapter was built without the Agora SDK (Windows only)");
  return -1;
#endif
}

int32_t lume_agora_setup_remote_video(LumeAgora* handle, uint32_t uid, uint64_t hwnd,
                                      int32_t stream_type) {
#if LUME_AGORA_WINDOWS
  (void)stream_type;
  if (!handle || !handle->engine) {
    set_error("invalid Agora handle");
    return -1;
  }
  VideoCanvas canvas;
  canvas.uid = static_cast<uid_t>(uid);
  canvas.view = reinterpret_cast<view_t>(static_cast<uintptr_t>(hwnd));
  canvas.renderMode = agora::media::base::RENDER_MODE_FIT;
  canvas.mirrorMode = VIDEO_MIRROR_MODE_DISABLED;
  canvas.setupMode = VIDEO_VIEW_SETUP_REPLACE;
  // Leave sourceType at the default camera source: the SDK resolves the
  // remote screen stream for this uid (validated end to end in the spike).
  int ret = handle->engine->setupRemoteVideo(canvas);
  if (ret != 0) {
    set_error(("setupRemoteVideo failed with code " + std::to_string(ret)).c_str());
    return ret;
  }
  if (hwnd != 0) {
    handle->engine->muteRemoteVideoStream(static_cast<uid_t>(uid), false);
  }
  return 0;
#else
  (void)handle;
  (void)uid;
  (void)hwnd;
  (void)stream_type;
  set_error("Agora adapter was built without the Agora SDK (Windows only)");
  return -1;
#endif
}

uint64_t lume_agora_overlay_create(uint64_t parent_hwnd, int32_t x, int32_t y, int32_t width,
                                   int32_t height) {
#if LUME_AGORA_WINDOWS
  HWND parent = reinterpret_cast<HWND>(static_cast<uintptr_t>(parent_hwnd));
  if (!parent || !IsWindow(parent)) {
    set_error("overlay parent window is not valid");
    return 0;
  }
  if (!ensure_overlay_class()) {
    set_error(("RegisterClassExW failed for the screen overlay (winerror " +
               std::to_string(GetLastError()) + ")")
                  .c_str());
    return 0;
  }
  int32_t w = width > 0 ? width : 1;
  int32_t h = height > 0 ? height : 1;
  // Passing parent as hWndParent for a WS_POPUP window makes it an owned
  // window: always above its owner, hidden/minimized with it, excluded from
  // the taskbar and Alt+Tab via WS_EX_TOOLWINDOW.
  HWND overlay = CreateWindowExW(WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE, kOverlayClass,
                                 L"LumeScreenOverlay", WS_POPUP | WS_CLIPSIBLINGS | WS_CLIPCHILDREN,
                                 x, y, w, h, parent, nullptr, GetModuleHandleW(nullptr), nullptr);
  if (!overlay) {
    set_error(("CreateWindowExW failed for the screen overlay (winerror " +
               std::to_string(GetLastError()) + ")")
                  .c_str());
    return 0;
  }
  SetWindowPos(overlay, HWND_TOP, x, y, w, h, SWP_NOACTIVATE | SWP_SHOWWINDOW);
  set_error("");
  return static_cast<uint64_t>(reinterpret_cast<uintptr_t>(overlay));
#else
  (void)parent_hwnd;
  (void)x;
  (void)y;
  (void)width;
  (void)height;
  set_error("screen overlay is only available on Windows");
  return 0;
#endif
}

int32_t lume_agora_overlay_update(uint64_t overlay_hwnd, int32_t x, int32_t y, int32_t width,
                                  int32_t height, int32_t visible) {
#if LUME_AGORA_WINDOWS
  HWND overlay = reinterpret_cast<HWND>(static_cast<uintptr_t>(overlay_hwnd));
  if (!overlay || !IsWindow(overlay)) {
    set_error("screen overlay window is not valid");
    return -1;
  }
  if (!visible || width <= 0 || height <= 0) {
    ShowWindow(overlay, SW_HIDE);
    return 0;
  }
  // Keep the owned popup directly above its owner (the Lume main window).
  if (!SetWindowPos(overlay, HWND_TOP, x, y, width, height,
                    SWP_NOACTIVATE | SWP_SHOWWINDOW)) {
    set_error(("SetWindowPos failed for the screen overlay (winerror " +
               std::to_string(GetLastError()) + ")")
                  .c_str());
    return -1;
  }
  return 0;
#else
  (void)overlay_hwnd;
  (void)x;
  (void)y;
  (void)width;
  (void)height;
  (void)visible;
  return -1;
#endif
}

int32_t lume_agora_overlay_destroy(uint64_t overlay_hwnd) {
#if LUME_AGORA_WINDOWS
  HWND overlay = reinterpret_cast<HWND>(static_cast<uintptr_t>(overlay_hwnd));
  if (overlay && IsWindow(overlay)) {
    DestroyWindow(overlay);
  }
  return 0;
#else
  (void)overlay_hwnd;
  return 0;
#endif
}

int32_t lume_agora_client_origin(uint64_t hwnd, int32_t* x, int32_t* y) {
#if LUME_AGORA_WINDOWS
  HWND window = reinterpret_cast<HWND>(static_cast<uintptr_t>(hwnd));
  if (!window || !IsWindow(window)) {
    set_error("window is not valid");
    return -1;
  }
  POINT origin;
  origin.x = 0;
  origin.y = 0;
  if (!ClientToScreen(window, &origin)) {
    set_error(("ClientToScreen failed (winerror " + std::to_string(GetLastError()) + ")")
                  .c_str());
    return -1;
  }
  if (x) {
    *x = origin.x;
  }
  if (y) {
    *y = origin.y;
  }
  set_error("");
  return 0;
#else
  (void)hwnd;
  (void)x;
  (void)y;
  set_error("client origin is only available on Windows");
  return -1;
#endif
}

uint32_t lume_agora_window_dpi(uint64_t hwnd) {
#if LUME_AGORA_WINDOWS
  HWND window = reinterpret_cast<HWND>(static_cast<uintptr_t>(hwnd));
  if (window && IsWindow(window)) {
    UINT dpi = GetDpiForWindow(window);
    if (dpi >= 48 && dpi <= 960) {
      return static_cast<uint32_t>(dpi);
    }
  }
  HDC dc = GetDC(nullptr);
  UINT dpi = dc ? static_cast<UINT>(GetDeviceCaps(dc, LOGPIXELSX)) : 96;
  if (dc) {
    ReleaseDC(nullptr, dc);
  }
  return dpi >= 48 ? static_cast<uint32_t>(dpi) : 96;
#else
  (void)hwnd;
  return 96;
#endif
}

int32_t lume_agora_leave_and_destroy(LumeAgora* handle) {
  if (!handle) {
    return 0;
  }
#if LUME_AGORA_WINDOWS
  if (handle->engine) {
    stop_screen_media(handle);
    handle->engine->leaveChannel();
    release_engine(true);
    handle->engine = nullptr;
  }
  delete static_cast<EventBridge*>(handle->bridge);
  handle->bridge = nullptr;
  delete handle;
#endif
  return 0;
}

}  // extern "C"
