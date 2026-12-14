// Lume Agora media adapter.
//
// This file is the only place that knows about the Agora native SDK. It
// exposes a narrow C ABI (see lume_agora.h) so Rust can own room state, token
// renewal, and user mapping. No realtime media frame passes through here or
// through Rust: audio flows directly between the Agora SDK and its ADM.

#include "lume_agora.h"

#include <mutex>
#include <new>
#include <string>

#if defined(_WIN32) && defined(LUME_HAVE_AGORA_SDK)
#define LUME_AGORA_WINDOWS 1
#include <windows.h>
#include "IAgoraRtcEngine.h"

struct LumeAgora {
  agora::rtc::IRtcEngine* engine = nullptr;
  void* bridge = nullptr;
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
  EventBridge(LumeAgoraEventCallback callback, void* user_data)
      : callback_(callback), user_data_(user_data) {}

  void onJoinChannelSuccess(const char* channel, uid_t uid, int elapsed) override {
    emit(LUME_AGORA_EVENT_JOIN_SUCCESS, 0, 0, elapsed, uid, channel, nullptr, nullptr);
  }

  void onRejoinChannelSuccess(const char* channel, uid_t uid, int elapsed) override {
    emit(LUME_AGORA_EVENT_REJOIN_SUCCESS, 0, 0, elapsed, uid, channel, nullptr, nullptr);
  }

  void onUserJoined(uid_t uid, int elapsed) override {
    emit(LUME_AGORA_EVENT_USER_JOINED, 0, 0, elapsed, uid, nullptr, nullptr, nullptr);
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
    callback_(user_data_, &event);
  }

  LumeAgoraEventCallback callback_;
  void* user_data_;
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
  auto* bridge = new (std::nothrow) EventBridge(callback, user_data);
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
  engine->enableAudioVolumeIndication(200, 3, true);
  auto* handle = new (std::nothrow) LumeAgora();
  if (!handle) {
    release_engine(true);
    delete bridge;
    set_error("out of memory allocating engine handle");
    return nullptr;
  }
  handle->engine = engine;
  handle->bridge = bridge;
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
  options.autoSubscribeVideo = false;
  options.enableAudioRecordingOrPlayout = true;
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

int32_t lume_agora_leave_and_destroy(LumeAgora* handle) {
  if (!handle) {
    return 0;
  }
#if LUME_AGORA_WINDOWS
  if (handle->engine) {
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
