/*
 * Lume Agora media adapter - public C ABI.
 *
 * The Agora SDK stays behind this narrow boundary. Rust owns room state and
 * token renewal; the adapter only translates control calls and SDK callbacks.
 * Realtime audio/video never crosses this boundary.
 */
#ifndef LUME_AGORA_H
#define LUME_AGORA_H

#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct LumeAgora LumeAgora;

enum LumeAgoraEventType {
  LUME_AGORA_EVENT_JOIN_SUCCESS = 1,
  LUME_AGORA_EVENT_REJOIN_SUCCESS = 2,
  LUME_AGORA_EVENT_USER_JOINED = 3,
  LUME_AGORA_EVENT_USER_OFFLINE = 4,
  LUME_AGORA_EVENT_LEFT = 5,
  LUME_AGORA_EVENT_ERROR = 6,
  LUME_AGORA_EVENT_TOKEN_EXPIRING = 7,
  LUME_AGORA_EVENT_CONNECTION_STATE = 8,
  LUME_AGORA_EVENT_LOCAL_AUDIO_STATE = 9,
  LUME_AGORA_EVENT_REMOTE_AUDIO_STATE = 10,
  LUME_AGORA_EVENT_AUDIO_VOLUME = 11,
  LUME_AGORA_EVENT_USER_INFO = 12,
  LUME_AGORA_EVENT_AUDIO_PUBLISH_STATE = 13,
  /* Video events (task-2). source_type carries VIDEO_SOURCE_TYPE. */
  LUME_AGORA_EVENT_VIDEO_PUBLISH_STATE = 14,
  LUME_AGORA_EVENT_REMOTE_VIDEO_STATE = 15,
  LUME_AGORA_EVENT_FIRST_REMOTE_VIDEO_FRAME = 16,
  LUME_AGORA_EVENT_FIRST_LOCAL_VIDEO_FRAME = 17,
  LUME_AGORA_EVENT_LOCAL_VIDEO_STATE = 18,
  LUME_AGORA_EVENT_VIDEO_SIZE_CHANGED = 19,
  LUME_AGORA_EVENT_REMOTE_USER_STATE = 20,
  /* Voice recording state broadcast over the Agora data stream (voice-extras). */
  LUME_AGORA_EVENT_STREAM_MESSAGE = 21,
  /* Screen-share extras: result of lume_share_ext_take_snapshot (share-extras). */
  LUME_AGORA_EVENT_SNAPSHOT_TAKEN = 22
};

/* All string pointers are borrowed and only valid for the callback duration. */
typedef struct LumeAgoraEvent {
  int32_t type;
  int32_t code;        /* error code / state / volume / VIDEO_SOURCE_TYPE-derived values */
  int32_t reason;      /* enum reason / old state, or 0 */
  int32_t elapsed_ms;  /* SDK elapsed value, or 0 */
  uint32_t uid;        /* Agora uid; 0 for local/not applicable */
  const char* channel; /* UTF-8, may be NULL */
  const char* user_account; /* UTF-8, may be NULL */
  const char* message; /* UTF-8, may be NULL */
  /* Added for video events (type >= 14); legacy events set source_type = -1. */
  int32_t source_type; /* VIDEO_SOURCE_TYPE: 0 camera, 2 screen, 9 remote */
  int32_t width;       /* frame/video width in px, or 0 */
  int32_t height;      /* frame/video height in px, or 0 */
} LumeAgoraEvent;

typedef void (*LumeAgoraEventCallback)(void* user_data, const LumeAgoraEvent* event);

/* Runtime loading. Must be called before lume_agora_create. Idempotent. */
int32_t lume_agora_load_runtime(const char* runtime_dir_utf8);
int32_t lume_agora_runtime_loaded(void);

/* Last adapter-level error message (UTF-8, process lifetime, may be empty). */
const char* lume_agora_last_error(void);

/* Creates and initializes an audio-only Agora engine. Returns NULL on failure. */
LumeAgora* lume_agora_create(const char* app_id, LumeAgoraEventCallback callback,
                             void* user_data);

/* Control calls mirror IRtcEngine results (0 = success). */
int32_t lume_agora_join(LumeAgora* handle, const char* token, const char* channel_name,
                        const char* user_account);
int32_t lume_agora_renew_token(LumeAgora* handle, const char* token);
int32_t lume_agora_leave(LumeAgora* handle);
int32_t lume_agora_set_muted(LumeAgora* handle, int32_t muted);
int32_t lume_agora_set_speaker_enabled(LumeAgora* handle, int32_t enabled);
/* 0..400, 100 = unchanged level. */
int32_t lume_agora_adjust_recording_signal_volume(LumeAgora* handle, int32_t volume);
int32_t lume_agora_adjust_playback_signal_volume(LumeAgora* handle, int32_t volume);
int32_t lume_agora_adjust_user_playback_signal_volume(LumeAgora* handle, uint32_t uid,
                                                      int32_t volume);
/* Agora AI Noise Suppression (AINS) for the local microphone.
 * mode: 0 = balanced, 1 = aggressive, 2 = aggressive + low latency. */
int32_t lume_agora_set_noise_suppression(LumeAgora* handle, int32_t enabled, int32_t mode);
/* ---- Music / media audio sharing (custom Agora audio track) ---- *
 * music_start creates and publishes a mixable custom audio track; music_push
 * sends interleaved stereo 48 kHz PCM16 frames (samples = frames*2 int16);
 * music_stop unpublishes and destroys the track. */
int32_t lume_agora_music_start(LumeAgora* handle);
int32_t lume_agora_music_push(LumeAgora* handle, const int16_t* samples, int32_t frames);
int32_t lume_agora_music_stop(LumeAgora* handle);
int32_t lume_agora_leave_and_destroy(LumeAgora* handle);
/* Internal: the underlying IRtcEngine* for voice-extras calls. Do not store. */
void* lume_agora_engine_ptr(LumeAgora* handle);

/* ---- Screen sources (Win32 enumeration; no engine required) ---- */
#define LUME_AGORA_SCREEN_SOURCE_CAP 128
#define LUME_AGORA_SCREEN_ID_CAP 48
#define LUME_AGORA_SCREEN_TITLE_CAP 256

typedef struct LumeAgoraScreenSource {
  char id[LUME_AGORA_SCREEN_ID_CAP]; /* "screen:<displayId>" or "window:<hwnd>" */
  int32_t kind;                      /* 0 = display ("screen"), 1 = window */
  char title[LUME_AGORA_SCREEN_TITLE_CAP];
  int32_t display_id; /* >= 0 display index for screens, -1 for windows */
  int32_t width;
  int32_t height;
  int32_t primary;
  int32_t reserved; /* window sources: owning process id (0 for displays) */
  char app_name[64]; /* window sources: owning process image name */
} LumeAgoraScreenSource;

/* Fills `out` with up to `capacity` sources. Returns the total number found
 * (>= 0), or a negative value on failure. `*out_count` receives the number
 * actually written (may be NULL). */
int32_t lume_agora_enumerate_screen_sources(LumeAgoraScreenSource* out, int32_t capacity,
                                            int32_t* out_count);

/* ---- Video / screen share control (mirror IRtcEngine results, 0 = ok) ---- */
int32_t lume_agora_enable_video(LumeAgora* handle);
/* kind: 0 = display (display_id), 1 = window (window_handle).
 * Returns 0 when the screen capture stream has been started; the actual first
 * frame is reported asynchronously through LUME_AGORA_EVENT_FIRST_LOCAL_VIDEO_FRAME. */
int32_t lume_agora_start_screen_capture(LumeAgora* handle, int32_t kind, int32_t display_id,
                                        uint64_t window_handle, int32_t fps, int32_t max_width,
                                        int32_t max_height, int32_t capture_cursor);
/* Stops screen capture and local preview (does not unpublish; caller updates
 * publish state first via lume_agora_set_screen_publish). */
int32_t lume_agora_stop_screen_capture(LumeAgora* handle);
int32_t lume_agora_start_preview(LumeAgora* handle);
int32_t lume_agora_stop_preview(LumeAgora* handle);
/* Publishes/unpublishes the screen track; microphone publish stays enabled. */
int32_t lume_agora_set_screen_publish(LumeAgora* handle, int32_t publish);
/* hwnd = 0 clears the local preview binding. */
int32_t lume_agora_setup_local_video(LumeAgora* handle, uint64_t hwnd);
/* stream_type: 0 = screen, 1 = camera. hwnd = 0 clears the binding for uid. */
int32_t lume_agora_setup_remote_video(LumeAgora* handle, uint32_t uid, uint64_t hwnd,
                                      int32_t stream_type);

/* ---- Native video overlay (Win32; call on the UI thread) ---- */
/* Creates a hidden top-level owned popup (owner = parent_hwnd) that renders
 * Agora video above WebView2's DirectComposition surface; returns HWND or 0.
 * Coordinates are physical screen pixels (see lume_agora_client_origin). */
uint64_t lume_agora_overlay_create(uint64_t parent_hwnd, int32_t x, int32_t y, int32_t width,
                                   int32_t height);
int32_t lume_agora_overlay_update(uint64_t hwnd, int32_t x, int32_t y, int32_t width, int32_t height,
                                  int32_t visible);
int32_t lume_agora_overlay_destroy(uint64_t hwnd);
/* Screen coordinates of the client-area origin of a window.
 * Returns 0 on success and writes x/y when non-null. */
int32_t lume_agora_client_origin(uint64_t hwnd, int32_t* x, int32_t* y);
/* DPI of a window (96 when unavailable). */
uint32_t lume_agora_window_dpi(uint64_t hwnd);

#ifdef __cplusplus
} /* extern "C" */
#endif

#endif /* LUME_AGORA_H */
