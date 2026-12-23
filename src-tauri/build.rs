use std::path::Path;

fn main() {
    compile_native_module();
    compile_agora_adapter();
    tauri_build::build();
}

/// Build the C++ modules with the `cc` crate and link them into the Rust
/// client. The modules are intentionally tiny and C++17-only:
/// - `lume_native` is the self-test/descriptor supplement;
/// - `lume_agora` is the narrow C ABI adapter over the Agora Windows SDK.
fn compile_native_module() {
    println!("cargo:rerun-if-changed=native/include/lume_native.h");
    println!("cargo:rerun-if-changed=native/src/lume_native.cpp");
    println!("cargo:rerun-if-changed=native/include/lume_agora.h");
    println!("cargo:rerun-if-changed=native/src/lume_agora.cpp");
    println!("cargo:rerun-if-changed=native/include/lume_voice_ext.h");
    println!("cargo:rerun-if-changed=native/src/lume_voice_ext.cpp");
    println!("cargo:rerun-if-changed=native/include/lume_share_ext.h");
    println!("cargo:rerun-if-changed=native/src/lume_share_ext.cpp");

    let target = std::env::var("TARGET").unwrap_or_default();
    let target_env = std::env::var("CARGO_CFG_TARGET_ENV").unwrap_or_default();

    let mut build = cc::Build::new();
    build
        .cpp(true)
        .std("c++17")
        .include("native/include")
        .file("native/src/lume_native.cpp")
        .warnings(true)
        .warnings_into_errors(true);

    if target_env == "msvc" {
        // Make MSVC report the real __cplusplus value so the descriptor is
        // consistent with Clang/GCC on the other platforms.
        // `/utf-8` lets the UTF-8 sources (Chinese comments) compile under
        // the default GBK code page without C4819 warnings.
        build.flag_if_supported("/Zc:__cplusplus");
        build.flag_if_supported("/utf-8");
    }

    if target.contains("android") {
        // Statically link libc++ so the APK does not need libc++_shared.so.
        build.cpp_link_stdlib("c++_static");
    } else if target.contains("apple") {
        build.cpp_link_stdlib(Some("c++"));
    } else if target.contains("windows-gnu") {
        build.cpp_link_stdlib(Some("stdc++"));
    } else if target.contains("linux") {
        build.cpp_link_stdlib(Some("stdc++"));
    }

    build.compile("lume_native");
}

/// Build the thin C ABI adapter over the Agora SDK. The SDK is C++-only on
/// Windows, so the adapter includes its headers; third-party header warnings
/// are not promoted to errors. The runtime DLL is loaded dynamically, so no
/// Agora import library is linked.
fn compile_agora_adapter() {
    let target = std::env::var("TARGET").unwrap_or_default();
    let target_env = std::env::var("CARGO_CFG_TARGET_ENV").unwrap_or_default();

    let mut build = cc::Build::new();
    build
        .cpp(true)
        .std("c++17")
        .include("native/include")
        .file("native/src/lume_agora.cpp")
        .file("native/src/lume_voice_ext.cpp")
        .file("native/src/lume_share_ext.cpp")
        .warnings(true);

    let agora_include = Path::new("vendor/agora/win-x64/sdk/high_level_api/include");
    let agora_header = agora_include.join("IAgoraRtcEngine.h");
    if target.contains("windows") && agora_header.exists() {
        build.include(agora_include);
        build.define("LUME_HAVE_AGORA_SDK", None);
        println!("cargo:rerun-if-changed={}", agora_header.display());
    }

    if target.contains("windows") {
        // Screen-source enumeration, HWND overlay management and DPI helpers use
        // Win32 directly; Agora itself is loaded dynamically.
        println!("cargo:rustc-link-lib=user32");
        println!("cargo:rustc-link-lib=gdi32");
        println!("cargo:rustc-link-lib=dwmapi");
        // Audio extensions (WASAPI loopback / process capture, WAV I/O, replay).
        println!("cargo:rustc-link-lib=ole32");
        println!("cargo:rustc-link-lib=winmm");
        println!("cargo:rustc-link-lib=avrt");
        println!("cargo:rustc-link-lib=uuid");
        println!("cargo:rustc-link-lib=propsys");
    }

    if target_env == "msvc" {
        build.flag_if_supported("/Zc:__cplusplus");
        build.flag_if_supported("/utf-8");
    }

    if target.contains("android") {
        build.cpp_link_stdlib("c++_static");
    } else if target.contains("apple") {
        build.cpp_link_stdlib(Some("c++"));
    } else if target.contains("windows-gnu") {
        build.cpp_link_stdlib(Some("stdc++"));
    } else if target.contains("linux") {
        build.cpp_link_stdlib(Some("stdc++"));
    }

    build.compile("lume_agora_adapter");
}
