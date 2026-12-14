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
  LUME_AGORA_EVENT_AUDIO_PUBLISH_STATE = 13
};

/* All string pointers are borrowed and only valid for the callback duration. */
typedef struct LumeAgoraEvent {
  int32_t type;
  int32_t code;        /* error code / connection state / audio state / volume */
  int32_t reason;      /* enum reason, or 0 */
  int32_t elapsed_ms;  /* SDK elapsed value, or 0 */
  uint32_t uid;        /* Agora uid; 0 for local/not applicable */
  const char* channel; /* UTF-8, may be NULL */
  const char* user_account; /* UTF-8, may be NULL */
  const char* message; /* UTF-8, may be NULL */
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
int32_t lume_agora_leave_and_destroy(LumeAgora* handle);

#ifdef __cplusplus
} /* extern "C" */
#endif

#endif /* LUME_AGORA_H */
