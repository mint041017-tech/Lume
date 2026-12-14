// Lume native supplement module (skeleton implementation).
//
// At this stage the module only exposes compile-time facts and a deterministic
// checksum so the Rust <-> C++ boundary can be verified on every platform.
// Real supplement capabilities (window capture, system/application audio,
// audio pre-processing, diagnostics) land here only after technical
// validation shows Agora has a gap.

#include "lume_native.h"

#include <cstdint>

namespace {

#if defined(_MSC_VER)
#define LUME_COMPILER "msvc"
#elif defined(__clang__)
#define LUME_COMPILER "clang"
#elif defined(__GNUC__)
#define LUME_COMPILER "gcc"
#else
#define LUME_COMPILER "unknown"
#endif

#if defined(_WIN32)
#define LUME_PLATFORM "windows"
#elif defined(__ANDROID__)
#define LUME_PLATFORM "android"
#elif defined(__APPLE__)
#include <TargetConditionals.h>
#if defined(TARGET_OS_IPHONE) && TARGET_OS_IPHONE
#define LUME_PLATFORM "ios"
#else
#define LUME_PLATFORM "macos"
#endif
#elif defined(__linux__)
#define LUME_PLATFORM "linux"
#else
#define LUME_PLATFORM "unknown"
#endif

#if defined(_M_X64) || defined(__x86_64__)
#define LUME_ARCH "x86_64"
#elif defined(_M_ARM64) || defined(__aarch64__)
#define LUME_ARCH "aarch64"
#elif defined(_M_ARM) || defined(__arm__)
#define LUME_ARCH "arm"
#elif defined(_M_IX86) || defined(__i386__)
#define LUME_ARCH "x86"
#else
#define LUME_ARCH "unknown"
#endif

constexpr char kModuleName[] = "lume-native";
constexpr char kModuleVersion[] = "0.1.0";
constexpr char kSelfTestPayload[] = "lume-native/self-test/v1";

constexpr uint32_t kFnvOffsetBasis = 0x811c9dc5u;
constexpr uint32_t kFnvPrime = 0x01000193u;

uint32_t fnv1a_32(const uint8_t* data, uint32_t len) {
  uint32_t hash = kFnvOffsetBasis;
  for (uint32_t i = 0; i < len; ++i) {
    hash ^= static_cast<uint32_t>(data[i]);
    hash *= kFnvPrime;
  }
  return hash;
}

// Compile-time layout assertion: the ABI must stay plain and fixed.
static_assert(sizeof(LumeNativeInfo) == (sizeof(uint32_t) * 4 + sizeof(void*) * 5),
              "LumeNativeInfo layout changed unexpectedly");

const LumeNativeInfo kInfo = {
    LUME_NATIVE_ABI_VERSION,
    static_cast<uint32_t>(sizeof(LumeNativeInfo)),
    kModuleName,
    kModuleVersion,
    LUME_PLATFORM,
    LUME_ARCH,
    LUME_COMPILER,
    static_cast<uint32_t>(__cplusplus),
    0u,
};

}  // namespace

extern "C" {

uint32_t lume_native_abi_version(void) {
  return LUME_NATIVE_ABI_VERSION;
}

const LumeNativeInfo* lume_native_info(void) {
  return &kInfo;
}

uint32_t lume_native_self_test_checksum(void) {
  return fnv1a_32(reinterpret_cast<const uint8_t*>(kSelfTestPayload),
                  static_cast<uint32_t>(sizeof(kSelfTestPayload) - 1));
}

}  // extern "C"
