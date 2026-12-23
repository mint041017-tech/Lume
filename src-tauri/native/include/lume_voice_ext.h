// Lume voice extras native extension (devices, replay sample, recording, levels).
// Owned by teammate `voice-native`. All functions are additive to lume_agora.h.
#pragma once

#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#define LUME_VOICE_DEVICE_ID_CAP 512
#define LUME_VOICE_DEVICE_NAME_CAP 256

typedef struct LumeVoiceDeviceInfo {
  char id[LUME_VOICE_DEVICE_ID_CAP];
  char name[LUME_VOICE_DEVICE_NAME_CAP];
  int32_t is_default;
  int32_t reserved;
} LumeVoiceDeviceInfo;

/* kind: 0 = recording input (capture), 1 = playback output.
 * Fills up to `capacity` entries and returns the total device count (>= 0),
 * or a negative value on failure. Pass `out = NULL, capacity = 0` to query. */
int32_t lume_voice_list_devices(int32_t kind, LumeVoiceDeviceInfo* out, int32_t capacity);

/* Applies a selected device to the live Agora engine (engine_handle is the
 * LumeAgora* returned by lume_agora_create). `device_id` empty string means
 * the system default. Returns an Agora error code (0 = success).
 * kind: 0 = recording input, 1 = playback output. */
int32_t lume_voice_apply_audio_device(void* engine_handle, int32_t kind,
                                      const char* device_id);

/* Toggles listen-only mode (no microphone capture) on the live engine.
 * enabled != 0: enableLocalAudio(false) + muteLocalAudioStream(true).
 * enabled == 0: enableLocalAudio(true) + restore mute state from `muted`. */
int32_t lume_voice_set_listen_only(void* engine_handle, int32_t enabled, int32_t muted);

/* Mixed recording via Agora AudioRecordingConfiguration (encoded AAC). */
int32_t lume_voice_start_audio_recording(void* engine_handle, const char* file_path);
int32_t lume_voice_stop_audio_recording(void* engine_handle);

/* Reliable ordered data stream (recording state broadcast to voice members). */
int32_t lume_voice_create_data_stream(void* engine_handle, int32_t* out_stream_id);
int32_t lume_voice_send_stream_message(void* engine_handle, int32_t stream_id,
                                       const char* data, int32_t length);

/* Replay sample: records `duration_ms` of PCM16 mono 48k from the given
 * capture device (empty device_id = system default) into an in-memory WAV.
 * Returns a malloc'd buffer (caller frees with lume_voice_free) and writes its
 * byte length to *out_len (0 on failure). Works without joining any channel. */
void* lume_voice_replay_record(const char* device_id, int32_t duration_ms,
                               int32_t* out_len);
void lume_voice_free(void* ptr);

/* WASAPI peak meter sample: returns 0..100 level, or -1 on failure. Works
 * without joining any channel. */
int32_t lume_voice_sample_level(const char* device_id, int32_t duration_ms);

#ifdef __cplusplus
}
#endif
