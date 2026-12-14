/*
 * Lume native module — public C ABI.
 *
 * This header is the ONLY contract between the Rust client core and the C++
 * supplement module. Keep it plain C (no C++ types, no STL, no exceptions) so
 * the boundary stays stable across compilers and platforms.
 *
 * Rules:
 *  - No realtime audio/video frames ever cross this boundary through Rust
 *    business logic or Tauri IPC; the C++ module talks to the media SDK side.
 *  - Every function is thread-safe unless documented otherwise.
 */
#ifndef LUME_NATIVE_H
#define LUME_NATIVE_H

#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#define LUME_NATIVE_ABI_VERSION 1u

/* Compile-time layout descriptor. Returned by pointer to static storage. */
typedef struct LumeNativeInfo {
  uint32_t abi_version;  /* Must equal LUME_NATIVE_ABI_VERSION. */
  uint32_t struct_size;  /* sizeof(LumeNativeInfo) at compile time. */
  const char* name;      /* "lume-native" */
  const char* version;   /* Module version, e.g. "0.1.0" */
  const char* platform;  /* "windows" | "android" | "linux" | "macos" | "ios" | "unknown" */
  const char* arch;      /* "x86_64" | "aarch64" | "arm" | "x86" | "unknown" */
  const char* compiler;  /* "msvc" | "clang" | "gcc" | "unknown" */
  uint32_t cxx_standard; /* __cplusplus value, e.g. 201703 for C++17 */
  uint32_t reserved;     /* Must be 0. Reserved for future feature flags. */
} LumeNativeInfo;

/* Returns the ABI version compiled into the module. */
uint32_t lume_native_abi_version(void);

/* Returns a pointer to a process-lifetime static descriptor. Never NULL. */
const LumeNativeInfo* lume_native_info(void);

/*
 * Deterministic FFI round-trip check: returns the FNV-1a 32-bit checksum of
 * the UTF-8 payload "lume-native/self-test/v1". The Rust side computes the
 * same checksum independently and compares. Pure computation, no I/O.
 */
uint32_t lume_native_self_test_checksum(void);

#ifdef __cplusplus
} /* extern "C" */
#endif

#endif /* LUME_NATIVE_H */
