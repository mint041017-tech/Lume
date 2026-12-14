fn main() {
    compile_native_module();
    tauri_build::build();
}

/// Build the C++ supplement module with the `cc` crate and link it into the
/// Rust client. The module is kept intentionally tiny and C++17-only.
fn compile_native_module() {
    println!("cargo:rerun-if-changed=native/include/lume_native.h");
    println!("cargo:rerun-if-changed=native/src/lume_native.cpp");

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
