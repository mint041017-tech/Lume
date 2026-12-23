// Lume screen-share extras native implementation. Owned by teammate `share-native`.
#include "lume_share_ext.h"
#include "lume_agora.h"

#include <cstring>
#include <mutex>

#if defined(_WIN32)
#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0A00
#endif
#ifndef WINVER
#define WINVER 0x0A00
#endif
#include <windows.h>
#include <objbase.h>
#include <mmdeviceapi.h>
#include <audiopolicy.h>
#include "IAgoraRtcEngine.h"

namespace {

std::mutex g_mutex;
int g_audio_mode = LUME_SHARE_AUDIO_NONE;
int g_audio_suppressed = 0;
int g_audio_enabled = 0;
int g_dual_stream_on = 0;
int g_stream_id = 0;
LumeShareStats g_stats = {0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0};

agora::rtc::IRtcEngine* engine_of(LumeAgora* handle) {
  if (!handle) {
    return nullptr;
  }
  return static_cast<agora::rtc::IRtcEngine*>(lume_agora_engine_ptr(handle));
}

int enable_loopback(agora::rtc::IRtcEngine* engine, bool enabled) {
  if (!engine) {
    return -1;
  }
  return engine->enableLoopbackRecording(enabled, nullptr);
}

}  // namespace

extern "C" {

int32_t lume_share_ext_set_audio(LumeAgora* handle, int32_t mode, int32_t app_process_id) {
  (void)app_process_id;
  agora::rtc::IRtcEngine* engine = engine_of(handle);
  if (!engine) {
    return -1;
  }
  std::lock_guard<std::mutex> lock(g_mutex);
  if (g_audio_enabled) {
    enable_loopback(engine, false);
    g_audio_enabled = 0;
  }
  g_audio_mode = mode;
  g_audio_suppressed = 0;
  if (mode == LUME_SHARE_AUDIO_SYSTEM || mode == LUME_SHARE_AUDIO_APP) {
    int ret = enable_loopback(engine, true);
    if (ret == 0) {
      g_audio_enabled = 1;
    }
    return ret;
  }
  return 0;
}

int32_t lume_share_ext_set_audio_suppressed(LumeAgora* handle, int32_t suppressed) {
  agora::rtc::IRtcEngine* engine = engine_of(handle);
  if (!engine) {
    return -1;
  }
  std::lock_guard<std::mutex> lock(g_mutex);
  bool want = suppressed == 0;
  bool wants_audio = (g_audio_mode == LUME_SHARE_AUDIO_SYSTEM || g_audio_mode == LUME_SHARE_AUDIO_APP);
  g_audio_suppressed = suppressed ? 1 : 0;
  if (want && wants_audio) {
    if (!g_audio_enabled) {
      int ret = enable_loopback(engine, true);
      if (ret == 0) {
        g_audio_enabled = 1;
      }
      return ret;
    }
    return 0;
  }
  if (!want && g_audio_enabled) {
    int ret = enable_loopback(engine, false);
    g_audio_enabled = 0;
    return ret;
  }
  return 0;
}

int32_t lume_share_ext_audio_active(LumeAgora* handle) {
  (void)handle;
  std::lock_guard<std::mutex> lock(g_mutex);
  return (g_audio_enabled && !g_audio_suppressed) ? 1 : 0;
}

int32_t lume_share_ext_enable_dual_stream(LumeAgora* handle, int32_t enable) {
  agora::rtc::IRtcEngine* engine = engine_of(handle);
  if (!engine) {
    return -1;
  }
  std::lock_guard<std::mutex> lock(g_mutex);
  g_dual_stream_on = enable ? 1 : 0;
  return engine->setDualStreamMode(enable ? agora::rtc::ENABLE_SIMULCAST_STREAM
                                          : agora::rtc::DISABLE_SIMULCAST_STREAM);
}

int32_t lume_share_ext_set_remote_stream_type(LumeAgora* handle, uint32_t uid, int32_t stream_type) {
  agora::rtc::IRtcEngine* engine = engine_of(handle);
  if (!engine) {
    return -1;
  }
  return engine->setRemoteVideoStreamType(uid, stream_type == 1 ? agora::rtc::VIDEO_STREAM_LOW
                                                                 : agora::rtc::VIDEO_STREAM_HIGH);
}

int32_t lume_share_ext_take_snapshot(LumeAgora* handle, uint32_t uid, const char* file_path) {
  agora::rtc::IRtcEngine* engine = engine_of(handle);
  if (!engine || !file_path || !*file_path) {
    return -1;
  }
  return engine->takeSnapshot(uid, file_path);
}

int32_t lume_share_ext_send_message(LumeAgora* handle, const char* text, int32_t length) {
  agora::rtc::IRtcEngine* engine = engine_of(handle);
  if (!engine || !text || length <= 0) {
    return -1;
  }
  std::lock_guard<std::mutex> lock(g_mutex);
  if (g_stream_id == 0) {
    int stream_id = 0;
    int ret = engine->createDataStream(&stream_id, true, true);
    if (ret != 0) {
      return -1000 - (ret < 0 ? -ret : ret);
    }
    g_stream_id = stream_id;
  }
  return engine->sendStreamMessage(g_stream_id, text, static_cast<size_t>(length));
}

int32_t lume_share_ext_set_overlay_region(uint64_t hwnd, int32_t left, int32_t top, int32_t right,
                                          int32_t bottom, int32_t corner_radius,
                                          const int32_t* holes, int32_t hole_count) {
  HWND window = reinterpret_cast<HWND>(static_cast<uintptr_t>(hwnd));
  if (!window || !IsWindow(window)) {
    return -1;
  }
  if (right <= left || bottom <= top) {
    SetWindowRgn(window, nullptr, TRUE);
    return 0;
  }
  const int32_t radius = corner_radius > 0
                             ? (corner_radius > (right - left) / 2 ||
                                corner_radius > (bottom - top) / 2)
                                   ? (right - left < bottom - top ? (right - left) / 2
                                                                  : (bottom - top) / 2)
                                   : corner_radius
                             : 0;
  HRGN region = radius > 0 ? CreateRoundRectRgn(left, top, right, bottom, radius * 2, radius * 2)
                           : CreateRectRgn(left, top, right, bottom);
  if (!region) {
    return -1;
  }
  // Cut HTML overlay rects (HUD controls) out of the video window region so
  // the WebView content underneath/above stays visible and clickable.
  if (holes && hole_count > 0) {
    for (int32_t i = 0; i < hole_count; ++i) {
      const int32_t hx1 = holes[i * 4];
      const int32_t hy1 = holes[i * 4 + 1];
      const int32_t hx2 = holes[i * 4 + 2];
      const int32_t hy2 = holes[i * 4 + 3];
      if (hx2 <= hx1 || hy2 <= hy1) {
        continue;
      }
      HRGN hole = CreateRectRgn(hx1, hy1, hx2, hy2);
      if (!hole) {
        continue;
      }
      CombineRgn(region, region, hole, RGN_DIFF);
      DeleteObject(hole);
    }
  }
  if (!SetWindowRgn(window, region, TRUE)) {
    DeleteObject(region);
    return -1;
  }
  return 0;
}

int32_t lume_share_ext_protect_self_windows(void) {
  const DWORD self = GetCurrentProcessId();
  int count = 0;
  EnumWindows(
      [](HWND hwnd, LPARAM param) -> BOOL {
        DWORD pid = 0;
        GetWindowThreadProcessId(hwnd, &pid);
        if (pid == static_cast<DWORD>(param) && IsWindowVisible(hwnd)) {
          SetWindowDisplayAffinity(hwnd, WDA_EXCLUDEFROMCAPTURE);
        }
        return TRUE;
      },
      static_cast<LPARAM>(self));
  count = 1;
  return count;
}

int32_t lume_share_ext_collect_self_windows(uint64_t* out, int32_t cap) {
  struct Ctx {
    uint64_t* out;
    int32_t cap;
    int32_t count;
    DWORD self;
  } ctx{out, cap, 0, GetCurrentProcessId()};
  const DWORD self = GetCurrentProcessId();
  (void)self;
  EnumWindows(
      [](HWND hwnd, LPARAM param) -> BOOL {
        Ctx* ctx = reinterpret_cast<Ctx*>(param);
        DWORD pid = 0;
        GetWindowThreadProcessId(hwnd, &pid);
        if (pid == ctx->self && IsWindowVisible(hwnd) && ctx->count < ctx->cap && ctx->out) {
          ctx->out[ctx->count++] = reinterpret_cast<uint64_t>(hwnd);
        }
        return TRUE;
      },
      reinterpret_cast<LPARAM>(&ctx));
  return ctx.count;
}

int32_t lume_share_ext_list_audio_apps(LumeShareAudioApp* out, int32_t cap, int32_t* out_count) {
  if (out_count) {
    *out_count = 0;
  }
  // Always enumerate, even when the caller only asks for the count
  // (out == nullptr / cap == 0). The previous early return made the
  // two-pass count query in Rust always see zero apps.
  LumeShareAudioApp found[128];
  int total = 0;
  HRESULT hr = CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);
  bool did_init = SUCCEEDED(hr);
  IMMDeviceEnumerator* enumerator = nullptr;
  if (SUCCEEDED(CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr, CLSCTX_ALL,
                                 __uuidof(IMMDeviceEnumerator),
                                 reinterpret_cast<void**>(&enumerator)))) {
    IMMDevice* device = nullptr;
    if (SUCCEEDED(enumerator->GetDefaultAudioEndpoint(eRender, eConsole, &device)) && device) {
      IAudioSessionManager2* manager = nullptr;
      if (SUCCEEDED(device->Activate(__uuidof(IAudioSessionManager2), CLSCTX_ALL, nullptr,
                                     reinterpret_cast<void**>(&manager))) &&
          manager) {
        IAudioSessionEnumerator* sessions = nullptr;
        if (SUCCEEDED(manager->GetSessionEnumerator(&sessions)) && sessions) {
          int count = 0;
          sessions->GetCount(&count);
          const DWORD self_pid = GetCurrentProcessId();
          for (int i = 0; i < count && total < 128; ++i) {
            IAudioSessionControl* control = nullptr;
            if (FAILED(sessions->GetSession(i, &control)) || !control) {
              continue;
            }
            IAudioSessionControl2* control2 = nullptr;
            if (SUCCEEDED(control->QueryInterface(__uuidof(IAudioSessionControl2),
                                                   reinterpret_cast<void**>(&control2))) &&
                control2) {
              DWORD pid = 0;
              if (SUCCEEDED(control2->GetProcessId(&pid)) && pid != 0 && pid != self_pid) {
                wchar_t path[1024];
                DWORD path_len = 1024;
                HANDLE process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
                if (process) {
                  if (QueryFullProcessImageNameW(process, 0, path, &path_len)) {
                    const wchar_t* base = path;
                    for (const wchar_t* p = path; *p; ++p) {
                      if (*p == L'\\' || *p == L'/') {
                        base = p + 1;
                      }
                    }
                    char name[128] = {0};
                    WideCharToMultiByte(CP_UTF8, 0, base, -1, name, sizeof(name) - 1, nullptr,
                                        nullptr);
                    bool duplicate = false;
                    for (int j = 0; j < total; ++j) {
                      if (found[j].process_id == static_cast<int32_t>(pid) ||
                          strcmp(found[j].name, name) == 0) {
                        duplicate = true;
                        break;
                      }
                    }
                    if (!duplicate && name[0] != '\0') {
                      found[total].process_id = static_cast<int32_t>(pid);
                      strncpy(found[total].name, name, sizeof(found[total].name) - 1);
                      found[total].name[sizeof(found[total].name) - 1] = '\0';
                      ++total;
                    }
                  }
                  CloseHandle(process);
                }
              }
              control2->Release();
            }
            control->Release();
          }
          sessions->Release();
        }
        manager->Release();
      }
      device->Release();
    }
    enumerator->Release();
  }
  if (did_init) {
    CoUninitialize();
  }
  int written = 0;
  if (out && cap > 0) {
    written = total < cap ? total : cap;
    for (int i = 0; i < written; ++i) {
      out[i] = found[i];
    }
  }
  if (out_count) {
    *out_count = total;
  }
  return written;
}

int32_t lume_share_ext_get_stats(LumeAgora* handle, LumeShareStats* out) {
  (void)handle;
  if (!out) {
    return -1;
  }
  std::lock_guard<std::mutex> lock(g_mutex);
  *out = g_stats;
  return 0;
}

void lume_share_ext_record_stats(int32_t tx_kbps, int32_t rx_kbps, int32_t rtt_ms, int32_t tx_loss,
                                 int32_t rx_loss) {
  std::lock_guard<std::mutex> lock(g_mutex);
  g_stats.tx_video_kbps = tx_kbps;
  g_stats.rx_video_kbps = rx_kbps;
  g_stats.rtt_ms = rtt_ms;
  g_stats.tx_loss_rate = tx_loss;
  g_stats.rx_loss_rate = rx_loss;
}

void lume_share_ext_record_local_video(int32_t fps, int32_t bitrate_kbps) {
  std::lock_guard<std::mutex> lock(g_mutex);
  g_stats.local_fps = fps;
  g_stats.local_bitrate_kbps = bitrate_kbps;
}

void lume_share_ext_record_remote_video(uint32_t uid, int32_t fps, int32_t bitrate_kbps, int32_t width,
                                        int32_t height) {
  (void)uid;
  std::lock_guard<std::mutex> lock(g_mutex);
  g_stats.remote_fps = fps;
  g_stats.remote_bitrate_kbps = bitrate_kbps;
  g_stats.remote_width = width;
  g_stats.remote_height = height;
}

}  // extern "C"

#else  // !_WIN32

extern "C" {
int32_t lume_share_ext_set_audio(LumeAgora* handle, int32_t mode, int32_t app_process_id) {
  (void)handle;
  (void)mode;
  (void)app_process_id;
  return -1;
}
int32_t lume_share_ext_set_audio_suppressed(LumeAgora* handle, int32_t suppressed) {
  (void)handle;
  (void)suppressed;
  return -1;
}
int32_t lume_share_ext_audio_active(LumeAgora* handle) {
  (void)handle;
  return 0;
}
int32_t lume_share_ext_enable_dual_stream(LumeAgora* handle, int32_t enable) {
  (void)handle;
  (void)enable;
  return -1;
}
int32_t lume_share_ext_set_remote_stream_type(LumeAgora* handle, uint32_t uid, int32_t stream_type) {
  (void)handle;
  (void)uid;
  (void)stream_type;
  return -1;
}
int32_t lume_share_ext_take_snapshot(LumeAgora* handle, uint32_t uid, const char* file_path) {
  (void)handle;
  (void)uid;
  (void)file_path;
  return -1;
}
int32_t lume_share_ext_send_message(LumeAgora* handle, const char* text, int32_t length) {
  (void)handle;
  (void)text;
  (void)length;
  return -1;
}
int32_t lume_share_ext_set_overlay_region(uint64_t hwnd, int32_t left, int32_t top, int32_t right,
                                          int32_t bottom, int32_t corner_radius,
                                          const int32_t* holes, int32_t hole_count) {
  (void)hwnd;
  (void)left;
  (void)top;
  (void)right;
  (void)bottom;
  (void)corner_radius;
  (void)holes;
  (void)hole_count;
  return -1;
}
int32_t lume_share_ext_protect_self_windows(void) { return 0; }
int32_t lume_share_ext_collect_self_windows(uint64_t* out, int32_t cap) {
  (void)out;
  (void)cap;
  return 0;
}
int32_t lume_share_ext_list_audio_apps(LumeShareAudioApp* out, int32_t cap, int32_t* out_count) {
  (void)out;
  (void)cap;
  if (out_count) {
    *out_count = 0;
  }
  return 0;
}
int32_t lume_share_ext_get_stats(LumeAgora* handle, LumeShareStats* out) {
  (void)handle;
  (void)out;
  return -1;
}
void lume_share_ext_record_stats(int32_t a, int32_t b, int32_t c, int32_t d, int32_t e) {}
void lume_share_ext_record_local_video(int32_t a, int32_t b) {}
void lume_share_ext_record_remote_video(uint32_t a, int32_t b, int32_t c, int32_t d, int32_t e) {}
}  // extern "C"

#endif
