// Lume screen-share extras native extension (audio capture, snapshot, stats, zoom).
// Owned by teammate `share-native`. All functions are additive to lume_agora.h.
#ifndef LUME_SHARE_EXT_H
#define LUME_SHARE_EXT_H

#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct LumeAgora LumeAgora;

enum LumeShareAudioMode {
  LUME_SHARE_AUDIO_NONE = 0,
  LUME_SHARE_AUDIO_SYSTEM = 1,
  /* Best-effort per-app capture falls back to system loopback on this build. */
  LUME_SHARE_AUDIO_APP = 2,
};

typedef struct LumeShareAudioApp {
  int32_t process_id;
  char name[128];
} LumeShareAudioApp;

typedef struct LumeShareStats {
  int32_t tx_video_kbps;
  int32_t rx_video_kbps;
  int32_t rtt_ms;
  int32_t tx_loss_rate;
  int32_t rx_loss_rate;
  int32_t local_fps;
  int32_t local_bitrate_kbps;
  int32_t remote_fps;
  int32_t remote_bitrate_kbps;
  int32_t remote_width;
  int32_t remote_height;
} LumeShareStats;

/* Share audio: mode 0 none, 1 system loopback, 2 app (falls back to loopback). */
int32_t lume_share_ext_set_audio(LumeAgora* handle, int32_t mode, int32_t app_process_id);
/* Temporarily suppress / restore the configured share audio without forgetting it. */
int32_t lume_share_ext_set_audio_suppressed(LumeAgora* handle, int32_t suppressed);
int32_t lume_share_ext_audio_active(LumeAgora* handle);

/* Dual-stream (off / on) for the publisher; remote viewer quality selection. */
int32_t lume_share_ext_enable_dual_stream(LumeAgora* handle, int32_t enable);
int32_t lume_share_ext_set_remote_stream_type(LumeAgora* handle, uint32_t uid, int32_t stream_type);

/* Snapshot via Agora takeSnapshot; result arrives as LUME_AGORA_EVENT_SNAPSHOT_TAKEN (22). */
int32_t lume_share_ext_take_snapshot(LumeAgora* handle, uint32_t uid, const char* file_path);

/* Text message over the Agora data stream (reliable, ordered). Returns bytes sent or <0. */
int32_t lume_share_ext_send_message(LumeAgora* handle, const char* text, int32_t length);

/* Clip an overlay HWND to a rounded window-local rectangle; right<=left clears the region. */
int32_t lume_share_ext_set_overlay_region(uint64_t hwnd, int32_t left, int32_t top, int32_t right,
                                          int32_t bottom, int32_t corner_radius,
                                          const int32_t* holes, int32_t hole_count);

/* Mark all visible top-level windows of this process as excluded from screen capture. */
int32_t lume_share_ext_protect_self_windows(void);
/* Fill capture-exclude HWNDs (same-process visible top-level windows); returns count. */
int32_t lume_share_ext_collect_self_windows(uint64_t* out, int32_t cap);

/* Enumerate applications currently holding an audio session (default render device). */
int32_t lume_share_ext_list_audio_apps(LumeShareAudioApp* out, int32_t cap, int32_t* out_count);

/* Latest aggregated media stats (recorded from Agora callbacks). */
int32_t lume_share_ext_get_stats(LumeAgora* handle, LumeShareStats* out);
void lume_share_ext_record_stats(int32_t tx_kbps, int32_t rx_kbps, int32_t rtt_ms, int32_t tx_loss,
                                 int32_t rx_loss);
void lume_share_ext_record_local_video(int32_t fps, int32_t bitrate_kbps);
void lume_share_ext_record_remote_video(uint32_t uid, int32_t fps, int32_t bitrate_kbps, int32_t width,
                                        int32_t height);

#ifdef __cplusplus
}
#endif

#endif /* LUME_SHARE_EXT_H */
