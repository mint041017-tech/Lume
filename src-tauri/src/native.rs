// Safe Rust wrapper around the Lume native supplement module.
//
// The FFI surface is deliberately tiny: compile-time descriptor + ABI version
// + deterministic checksum. All strings are owned copies; no pointers leave
// this module.

use std::ffi::CStr;
use std::fmt;
use std::os::raw::c_char;
use std::time::Instant;

use serde::Serialize;

/// ABI version this Rust side was written against.
pub const EXPECTED_ABI_VERSION: u32 = 1;

/// Payload used by the cross-language checksum handshake.
pub const SELF_TEST_PAYLOAD: &[u8] = b"lume-native/self-test/v1";

/// Mirror of `LumeNativeInfo` in `native/include/lume_native.h`.
/// Field order and types must match the C header exactly.
#[repr(C)]
struct RawNativeInfo {
    abi_version: u32,
    struct_size: u32,
    name: *const c_char,
    version: *const c_char,
    platform: *const c_char,
    arch: *const c_char,
    compiler: *const c_char,
    cxx_standard: u32,
    reserved: u32,
}

unsafe extern "C" {
    fn lume_native_abi_version() -> u32;
    fn lume_native_info() -> *const RawNativeInfo;
    fn lume_native_self_test_checksum() -> u32;
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeInfo {
    pub abi_version: u32,
    pub name: String,
    pub version: String,
    pub platform: String,
    pub arch: String,
    pub compiler: String,
    pub cxx_standard: u32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeSelfTest {
    pub payload: String,
    pub expected_checksum: u32,
    pub native_checksum: u32,
    pub passed: bool,
    pub elapsed_micros: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum NativeError {
    AbiVersion { expected: u32, actual: u32 },
    StructSize { expected: u32, actual: u32 },
    NullPointer { field: &'static str },
    InvalidUtf8 { field: &'static str },
}

impl fmt::Display for NativeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::AbiVersion { expected, actual } => {
                write!(f, "native ABI version mismatch: expected {expected}, got {actual}")
            }
            Self::StructSize { expected, actual } => {
                write!(f, "native descriptor size mismatch: expected {expected}, got {actual}")
            }
            Self::NullPointer { field } => write!(f, "native descriptor field `{field}` is null"),
            Self::InvalidUtf8 { field } => {
                write!(f, "native descriptor field `{field}` is not valid UTF-8")
            }
        }
    }
}

impl std::error::Error for NativeError {}

fn read_cstr(ptr: *const c_char, field: &'static str) -> Result<String, NativeError> {
    if ptr.is_null() {
        return Err(NativeError::NullPointer { field });
    }
    // SAFETY: the C side returns pointers to static, NUL-terminated strings
    // that live for the whole process.
    let text = unsafe { CStr::from_ptr(ptr) };
    text.to_str()
        .map(str::to_owned)
        .map_err(|_| NativeError::InvalidUtf8 { field })
}

/// Read and validate the native module descriptor.
pub fn info() -> Result<NativeInfo, NativeError> {
    // SAFETY: both calls are pure reads of static data; the descriptor pointer
    // is checked for null before use and its size/ABI are validated below.
    unsafe {
        let abi = lume_native_abi_version();
        if abi != EXPECTED_ABI_VERSION {
            return Err(NativeError::AbiVersion {
                expected: EXPECTED_ABI_VERSION,
                actual: abi,
            });
        }

        let raw = lume_native_info();
        if raw.is_null() {
            return Err(NativeError::NullPointer { field: "info" });
        }
        let raw = &*raw;

        let expected_size = std::mem::size_of::<RawNativeInfo>() as u32;
        if raw.struct_size != expected_size {
            return Err(NativeError::StructSize {
                expected: expected_size,
                actual: raw.struct_size,
            });
        }
        if raw.abi_version != EXPECTED_ABI_VERSION {
            return Err(NativeError::AbiVersion {
                expected: EXPECTED_ABI_VERSION,
                actual: raw.abi_version,
            });
        }

        Ok(NativeInfo {
            abi_version: raw.abi_version,
            name: read_cstr(raw.name, "name")?,
            version: read_cstr(raw.version, "version")?,
            platform: read_cstr(raw.platform, "platform")?,
            arch: read_cstr(raw.arch, "arch")?,
            compiler: read_cstr(raw.compiler, "compiler")?,
            cxx_standard: raw.cxx_standard,
        })
    }
}

/// FNV-1a 32-bit, the Rust reference half of the cross-language handshake.
pub fn fnv1a_32(bytes: &[u8]) -> u32 {
    let mut hash: u32 = 0x811c_9dc5;
    for &byte in bytes {
        hash ^= u32::from(byte);
        hash = hash.wrapping_mul(0x0100_0193);
    }
    hash
}

/// Call into C++ and compare its checksum with the Rust reference.
pub fn self_test() -> Result<NativeSelfTest, NativeError> {
    let expected = fnv1a_32(SELF_TEST_PAYLOAD);

    let started = Instant::now();
    // SAFETY: pure computation, no arguments, no pointers.
    let native = unsafe { lume_native_self_test_checksum() };
    let elapsed = started.elapsed();

    Ok(NativeSelfTest {
        payload: String::from_utf8_lossy(SELF_TEST_PAYLOAD).into_owned(),
        expected_checksum: expected,
        native_checksum: native,
        passed: expected == native,
        elapsed_micros: elapsed.as_micros() as u64,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fnv1a_reference_vector() {
        // Standard FNV-1a 32-bit test vector for "hello".
        assert_eq!(fnv1a_32(b"hello"), 0x4f9f_2cab);
    }

    #[test]
    fn native_descriptor_is_valid() {
        let info = info().expect("native descriptor must be readable");
        assert_eq!(info.abi_version, EXPECTED_ABI_VERSION);
        assert_eq!(info.name, "lume-native");
        assert!(!info.version.is_empty());
        assert!(!info.platform.is_empty());
        assert!(!info.arch.is_empty());
        assert!(!info.compiler.is_empty());
        assert!(
            info.cxx_standard >= 201_703,
            "native module must be built as C++17 or newer, got {}",
            info.cxx_standard
        );
    }

    #[test]
    fn native_module_cross_language_checksum_matches() {
        let result = self_test().expect("self test must run");
        assert!(
            result.passed,
            "checksum mismatch: rust={:#010x} native={:#010x}",
            result.expected_checksum, result.native_checksum
        );
    }
}
