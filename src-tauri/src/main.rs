// Prevents an additional console window on Windows in release builds.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // Piik 的编码子进程入口：主进程带参数重启自己来跑编码 worker。
    if matches!(piik_native::capture::worker_entry(), Ok(true)) {
        return;
    }
    // WinRT 的 MTA 需在进程入口常驻（在异步运行时之外）。
    let _capture_runtime = piik_native::capture::Runtime::new();
    lume_lib::run();
}
