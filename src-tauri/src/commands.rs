// Tauri commands exposed to the Vue frontend.
//
// Only state and control messages cross this boundary — never media frames.

use serde::Serialize;

use crate::native;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppInfo {
    pub name: &'static str,
    pub version: &'static str,
    pub platform: &'static str,
    pub arch: &'static str,
    pub debug: bool,
}

#[tauri::command]
pub fn app_info() -> AppInfo {
    AppInfo {
        name: "Lume",
        version: env!("CARGO_PKG_VERSION"),
        platform: std::env::consts::OS,
        arch: std::env::consts::ARCH,
        debug: cfg!(debug_assertions),
    }
}

#[tauri::command]
pub fn native_info() -> Result<native::NativeInfo, String> {
    native::info().map_err(|error| error.to_string())
}

#[tauri::command]
pub fn native_self_test() -> Result<native::NativeSelfTest, String> {
    native::self_test().map_err(|error| error.to_string())
}
