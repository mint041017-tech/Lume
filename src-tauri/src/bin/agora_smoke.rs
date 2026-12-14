// Headless smoke check for the desktop Agora adapter.
//
// Environment:
//   LUME_AGORA_APP_ID   Agora App ID
//   LUME_AGORA_TOKEN    RTC token for the channel/account
//   LUME_AGORA_CHANNEL  channel name (Lume channel id)
//   LUME_AGORA_ACCOUNT  user account (Lume user id)
//   LUME_AGORA_SECONDS  observation window (default 8)
//   LUME_AGORA_RUNTIME_DIR  optional override for the DLL directory

#![cfg(not(target_os = "android"))]

use std::time::{Duration, Instant};

use lume_lib::agora::{load_default_runtime, AgoraEngine, AgoraEventKind};

fn env_required(name: &str) -> String {
    match std::env::var(name) {
        Ok(value) if !value.trim().is_empty() => value,
        _ => {
            eprintln!("missing environment variable {name}");
            std::process::exit(2);
        }
    }
}

fn main() {
    let app_id = env_required("LUME_AGORA_APP_ID");
    let token = env_required("LUME_AGORA_TOKEN");
    let channel = env_required("LUME_AGORA_CHANNEL");
    let account = env_required("LUME_AGORA_ACCOUNT");
    let seconds: u64 = std::env::var("LUME_AGORA_SECONDS")
        .ok()
        .and_then(|value| value.parse().ok())
        .unwrap_or(8);

    let runtime = match load_default_runtime() {
        Ok(dir) => dir,
        Err(error) => {
            eprintln!("runtime load failed: {error}");
            std::process::exit(3);
        }
    };
    println!("runtime={}", runtime.display());

    let engine = match AgoraEngine::create(&app_id) {
        Ok(engine) => engine,
        Err(error) => {
            eprintln!("engine create failed: {error}");
            std::process::exit(4);
        }
    };
    println!("engine=created");

    if let Err(error) = engine.join(&token, &channel, &account) {
        eprintln!("join call failed: {error}");
        std::process::exit(5);
    }
    println!("join=requested");

    let deadline = Instant::now() + Duration::from_secs(seconds);
    let mut joined = false;
    while Instant::now() < deadline {
        match engine.recv_timeout(Duration::from_millis(250)) {
            Ok(event) => {
                println!(
                    "event kind={:?} code={} reason={} uid={} elapsed={} channel={:?} account={:?} message={:?}",
                    event.kind, event.code, event.reason, event.uid, event.elapsed_ms,
                    event.channel, event.user_account, event.message
                );
                match event.kind {
                    AgoraEventKind::JoinSuccess => {
                        joined = true;
                        if let Err(error) = engine.set_muted(false) {
                            eprintln!("unmute failed: {error}");
                        }
                    }
                    AgoraEventKind::Error => {
                        if event.code == 110 || event.code == 109 {
                            // Token / app credential rejection: no point waiting.
                            break;
                        }
                    }
                    _ => {}
                }
            }
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
        }
    }

    if let Err(error) = engine.leave() {
        eprintln!("leave failed: {error}");
    }
    println!("joined={joined}");
    drop(engine);
    if joined {
        std::process::exit(0);
    } else {
        std::process::exit(6);
    }
}
