// Android backend: JNI bridge to Kotlin `com.lume.client.AgoraVoice`.
//
// The Java engine is created once per AgoraEngine on the Kotlin side; SDK
// callbacks are queued there and drained by Rust through `pollEvents()`.
// Rust remains the owner of room state, token renewal and UI events.

use super::{AgoraError, AgoraEvent, kind_from_code};
use jni::objects::{GlobalRef, JClass, JObject, JString, JValue};
use jni::{JNIEnv, JavaVM};
use ndk_context::android_context;
use serde::Deserialize;
use std::collections::VecDeque;
use std::sync::Mutex;
use std::sync::mpsc::{RecvTimeoutError, TryRecvError};
use std::time::{Duration, Instant};

const VOICE_CLASS: &str = "com/lume/client/AgoraVoice";

/// If a Java exception is pending, convert it to a readable string and clear it.
fn take_java_exception(env: &mut JNIEnv<'_>) -> Option<String> {
    if !env.exception_check().unwrap_or(false) {
        return None;
    }
    let throwable = env.exception_occurred().ok()?;
    let _ = env.exception_clear();
    let text = env
        .call_method(&throwable, "toString", "()Ljava/lang/String;", &[])
        .ok()?
        .l()
        .ok()?;
    if text.is_null() {
        return None;
    }
    let jstring = JString::from(text);
    env.get_string(&jstring).ok().map(Into::into)
}

fn jni_error(env: &mut JNIEnv<'_>, error: jni::errors::Error) -> AgoraError {
    if let Some(message) = take_java_exception(env) {
        return AgoraError::Native {
            code: -702,
            message: format!("Java exception: {message}"),
        };
    }
    AgoraError::from(error)
}

impl From<jni::errors::Error> for AgoraError {
    fn from(error: jni::errors::Error) -> Self {
        AgoraError::Native {
            code: -700,
            message: format!("Agora JNI error: {error}"),
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct JavaEvent {
    #[serde(rename = "type")]
    event_type: i32,
    #[serde(default)]
    code: i32,
    #[serde(default)]
    reason: i32,
    #[serde(default)]
    elapsed: i32,
    #[serde(default)]
    uid: u32,
    #[serde(default)]
    channel: Option<String>,
    #[serde(default)]
    user_account: Option<String>,
    #[serde(default)]
    message: Option<String>,
    #[serde(default)]
    source_type: Option<i32>,
    #[serde(default)]
    width: i32,
    #[serde(default)]
    height: i32,
}

impl JavaEvent {
    fn into_event(self) -> AgoraEvent {
        AgoraEvent {
            kind: kind_from_code(self.event_type),
            code: self.code,
            reason: self.reason,
            elapsed_ms: self.elapsed,
            uid: self.uid,
            channel: self.channel,
            user_account: self.user_account,
            message: self.message,
            source_type: self.source_type.unwrap_or(-1),
            width: self.width,
            height: self.height,
        }
    }
}

pub struct AgoraEngine {
    vm: JavaVM,
    voice: GlobalRef,
    pending: Mutex<VecDeque<AgoraEvent>>,
}

impl AgoraEngine {
    /// Resolve the bridge class through the application's own ClassLoader.
    ///
    /// Native threads attached with `AttachCurrentThread` use the system class
    /// loader for `FindClass`, which cannot see the app's Kotlin classes.
    fn voice_class_with<'local>(
        env: &mut JNIEnv<'local>,
    ) -> Result<JClass<'local>, AgoraError> {
        let context = android_context();
        // SAFETY: the ndk-context application context is a global JNI ref.
        let jctx = unsafe { JObject::from_raw(context.context().cast()) };
        let loader = match env.call_method(&jctx, "getClassLoader", "()Ljava/lang/ClassLoader;", &[]) {
            Ok(value) => value.l().map_err(|error| jni_error(env, error))?,
            Err(error) => return Err(jni_error(env, error)),
        };
        let name = env
            .new_string(VOICE_CLASS.replace('/', "."))
            .map_err(|error| jni_error(env, error))?;
        let class = match env.call_method(
            &loader,
            "loadClass",
            "(Ljava/lang/String;)Ljava/lang/Class;",
            &[JValue::Object(&name)],
        ) {
            Ok(value) => value.l().map_err(|error| jni_error(env, error))?,
            Err(error) => return Err(jni_error(env, error)),
        };
        Ok(JClass::from(class))
    }

    pub fn create(app_id: &str) -> Result<Self, AgoraError> {
        let context = android_context();
        // SAFETY: ndk-context receives these from tao during process startup;
        // the JavaVM and application context outlive every AgoraEngine.
        let vm = unsafe { JavaVM::from_raw(context.vm().cast()) }
            .map_err(AgoraError::from)?;
        let mut env = vm
            .attach_current_thread_permanently()
            .map_err(AgoraError::from)?;
        let voice = env.with_local_frame(16, |env| -> Result<GlobalRef, AgoraError> {
            // SAFETY: the ndk-context application context is a global JNI ref.
            let jctx = unsafe { JObject::from_raw(context.context().cast()) };
            let japp = env.new_string(app_id)?;
            let app_ref: &JObject = &japp;
            let class = Self::voice_class_with(env)?;
            let created = env
                .call_static_method(
                    class,
                    "create",
                    "(Landroid/content/Context;Ljava/lang/String;)Lcom/lume/client/AgoraVoice;",
                    &[JValue::Object(&jctx), JValue::Object(app_ref)],
                )
                .map_err(|error| jni_error(env, error))?
                .l()
                .map_err(|error| jni_error(env, error))?;
            if created.is_null() {
                let message = Self::last_error_with(env)
                    .filter(|value| !value.is_empty())
                    .unwrap_or_else(|| "AgoraVoice.create returned null".to_owned());
                return Err(AgoraError::Native {
                    code: -1,
                    message,
                });
            }
            env.new_global_ref(created).map_err(AgoraError::from)
        })?;
        Ok(Self {
            vm,
            voice,
            pending: Mutex::new(VecDeque::new()),
        })
    }

    pub fn join(&self, token: &str, channel: &str, account: &str) -> Result<(), AgoraError> {
        self.call_int(
            "join",
            "(Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;)I",
            &[token, channel, account],
        )
    }

    pub fn renew_token(&self, token: &str) -> Result<(), AgoraError> {
        self.call_int("renewToken", "(Ljava/lang/String;)I", &[token])
    }

    pub fn leave(&self) -> Result<(), AgoraError> {
        self.call_int("leave", "()I", &[])
    }

    pub fn set_muted(&self, muted: bool) -> Result<(), AgoraError> {
        self.call_bool("setMuted", muted)
    }

    /// Refresh the Android foreground-service notification with the channel's
    /// display names and the current local mute state.
    pub fn update_foreground(
        &self,
        group: &str,
        channel: &str,
        muted: bool,
    ) -> Result<(), AgoraError> {
        let mut env = self.attach()?;
        env.with_local_frame(16, |env| -> Result<(), AgoraError> {
            let jgroup = env
                .new_string(group)
                .map_err(|error| jni_error(env, error))?;
            let jchannel = env
                .new_string(channel)
                .map_err(|error| jni_error(env, error))?;
            let group_obj: &JObject = jgroup.as_ref();
            let channel_obj: &JObject = jchannel.as_ref();
            let result = env
                .call_method(
                    self.voice.as_obj(),
                    "updateForeground",
                    "(Ljava/lang/String;Ljava/lang/String;Z)I",
                    &[
                        JValue::Object(group_obj),
                        JValue::Object(channel_obj),
                        JValue::Bool(u8::from(muted)),
                    ],
                )
                .map_err(|error| jni_error(env, error))?;
            let code = result.i()?;
            if code == 0 {
                Ok(())
            } else {
                let message = Self::last_error_with(env)
                    .filter(|value| !value.is_empty())
                    .unwrap_or_else(|| {
                        format!("AgoraVoice.updateForeground returned code {code}")
                    });
                Err(AgoraError::Native { code, message })
            }
        })
    }

    pub fn set_speaker_enabled(&self, enabled: bool) -> Result<(), AgoraError> {
        self.call_bool("setSpeakerEnabled", enabled)
    }

    fn call_int_arg(&self, method: &str, value: i32) -> Result<(), AgoraError> {
        let mut env = self.attach()?;
        env.with_local_frame(8, |env| -> Result<(), AgoraError> {
            let result = env
                .call_method(self.voice.as_obj(), method, "(I)I", &[JValue::Int(value)])
                .map_err(|error| jni_error(env, error))?;
            let code = result.i()?;
            if code == 0 {
                Ok(())
            } else {
                let message = Self::last_error_with(env)
                    .filter(|value| !value.is_empty())
                    .unwrap_or_else(|| format!("AgoraVoice.{method} returned code {code}"));
                Err(AgoraError::Native { code, message })
            }
        })
    }

    pub fn set_recording_volume(&self, volume: i32) -> Result<(), AgoraError> {
        self.call_int_arg("setRecordingVolume", volume.clamp(0, 400))
    }

    pub fn set_playback_volume(&self, volume: i32) -> Result<(), AgoraError> {
        self.call_int_arg("setPlaybackVolume", volume.clamp(0, 400))
    }

    pub fn set_user_playback_volume(&self, uid: u32, volume: i32) -> Result<(), AgoraError> {
        self.call_user_playback_volume(uid, volume)
    }

    fn call_user_playback_volume(&self, uid: u32, volume: i32) -> Result<(), AgoraError> {
        let mut env = self.attach()?;
        env.with_local_frame(8, |env| -> Result<(), AgoraError> {
            let result = env
                .call_method(
                    self.voice.as_obj(),
                    "setUserPlaybackVolume",
                    "(II)I",
                    &[
                        JValue::Int(uid as i32),
                        JValue::Int(volume.clamp(0, 400)),
                    ],
                )
                .map_err(|error| jni_error(env, error))?;
            let code = result.i()?;
            if code == 0 {
                Ok(())
            } else {
                let message = Self::last_error_with(env)
                    .filter(|value| !value.is_empty())
                    .unwrap_or_else(|| {
                        format!("AgoraVoice.setUserPlaybackVolume returned code {code}")
                    });
                Err(AgoraError::Native { code, message })
            }
        })
    }

    /// Agora AI noise suppression for the local microphone.
    ///
    /// `mode`: 0 = balanced, 1 = aggressive, 2 = aggressive + low latency.
    pub fn set_noise_suppression(&self, enabled: bool, mode: u8) -> Result<(), AgoraError> {
        let mut env = self.attach()?;
        env.with_local_frame(8, |env| -> Result<(), AgoraError> {
            let result = env
                .call_method(
                    self.voice.as_obj(),
                    "setNoiseSuppression",
                    "(ZI)I",
                    &[JValue::Bool(u8::from(enabled)), JValue::Int(i32::from(mode))],
                )
                .map_err(|error| jni_error(env, error))?;
            let code = result.i()?;
            if code == 0 {
                Ok(())
            } else {
                let message = Self::last_error_with(env)
                    .filter(|value| !value.is_empty())
                    .unwrap_or_else(|| {
                        format!("AgoraVoice.setNoiseSuppression returned code {code}")
                    });
                Err(AgoraError::Native { code, message })
            }
        })
    }

    /// S14: positional payload for the native screen-share overlay. The JSON
    /// object carries viewId/uid/x/y/width/height/visible/zoom/panX/panY in
    /// CSS pixels relative to the WebView viewport.
    pub fn screen_view_sync(&self, payload_json: &str) -> Result<(), AgoraError> {
        self.call_int(
            "screenViewSync",
            "(Ljava/lang/String;)I",
            &[payload_json],
        )
    }

    pub fn screen_view_clear(&self, view_id: &str) -> Result<(), AgoraError> {
        self.call_int("screenViewClear", "(Ljava/lang/String;)I", &[view_id])
    }

    pub fn screen_view_clear_all(&self) -> Result<(), AgoraError> {
        self.call_int("screenViewClearAll", "()I", &[])
    }

    pub fn try_recv(&self) -> Result<AgoraEvent, TryRecvError> {
        if let Some(event) = self.pop() {
            return Ok(event);
        }
        if let Err(error) = self.poll_java_events() {
            log::debug!("poll Agora events failed: {error}");
        }
        self.pop().ok_or(TryRecvError::Empty)
    }

    pub fn recv_timeout(&self, timeout: Duration) -> Result<AgoraEvent, RecvTimeoutError> {
        let deadline = Instant::now() + timeout;
        loop {
            if let Some(event) = self.pop() {
                return Ok(event);
            }
            if let Err(error) = self.poll_java_events() {
                log::debug!("poll Agora events failed: {error}");
            }
            if let Some(event) = self.pop() {
                return Ok(event);
            }
            let now = Instant::now();
            if now >= deadline {
                return Err(RecvTimeoutError::Timeout);
            }
            std::thread::sleep((deadline - now).min(Duration::from_millis(20)));
        }
    }

    fn attach(&self) -> Result<JNIEnv<'_>, AgoraError> {
        self.vm
            .attach_current_thread_permanently()
            .map_err(AgoraError::from)
    }

    fn call_int(
        &self,
        method: &str,
        signature: &str,
        strings: &[&str],
    ) -> Result<(), AgoraError> {
        let mut env = self.attach()?;
        env.with_local_frame(16, |env| -> Result<(), AgoraError> {
            let jstrings = strings
                .iter()
                .map(|value| env.new_string(value))
                .collect::<Result<Vec<_>, _>>()?;
            let args: Vec<JValue> = jstrings
                .iter()
                .map(|value| {
                    let object: &JObject = value.as_ref();
                    JValue::Object(object)
                })
                .collect();
            let result = env
                .call_method(self.voice.as_obj(), method, signature, &args)
                .map_err(|error| jni_error(env, error))?;
            let code = result.i()?;
            if code == 0 {
                Ok(())
            } else {
                let message = Self::last_error_with(env)
                    .filter(|value| !value.is_empty())
                    .unwrap_or_else(|| format!("AgoraVoice.{method} returned code {code}"));
                Err(AgoraError::Native { code, message })
            }
        })
    }

    fn call_bool(&self, method: &str, value: bool) -> Result<(), AgoraError> {
        let mut env = self.attach()?;
        env.with_local_frame(8, |env| -> Result<(), AgoraError> {
            let result = env
                .call_method(
                    self.voice.as_obj(),
                    method,
                    "(Z)I",
                    &[JValue::Bool(u8::from(value))],
                )
                .map_err(|error| jni_error(env, error))?;
            let code = result.i()?;
            if code == 0 {
                Ok(())
            } else {
                let message = Self::last_error_with(env)
                    .filter(|value| !value.is_empty())
                    .unwrap_or_else(|| format!("AgoraVoice.{method} returned code {code}"));
                Err(AgoraError::Native { code, message })
            }
        })
    }

    fn last_error_with(env: &mut JNIEnv<'_>) -> Option<String> {
        let class = Self::voice_class_with(env).ok()?;
        let result = env
            .call_static_method(class, "lastError", "()Ljava/lang/String;", &[])
            .ok()?;
        let object = result.l().ok()?;
        if object.is_null() {
            return None;
        }
        let jstring = JString::from(object);
        let text = env.get_string(&jstring).ok()?;
        Some(String::from(text))
    }

    fn poll_java_events(&self) -> Result<(), AgoraError> {
        let mut env = self.attach()?;
        let json = env.with_local_frame(16, |env| -> Result<String, AgoraError> {
            let result =
                env.call_method(self.voice.as_obj(), "pollEvents", "()Ljava/lang/String;", &[])?;
            let object = result.l()?;
            if object.is_null() {
                return Ok("[]".to_owned());
            }
            let jstring = JString::from(object);
            let text = env.get_string(&jstring)?;
            Ok(String::from(text))
        })?;
        let parsed: Vec<JavaEvent> = serde_json::from_str(&json).map_err(|error| {
            AgoraError::Native {
                code: -701,
                message: format!("AgoraVoice events JSON: {error}"),
            }
        })?;
        if parsed.is_empty() {
            return Ok(());
        }
        let mut pending = self.pending.lock().unwrap_or_else(|error| error.into_inner());
        for item in parsed {
            pending.push_back(item.into_event());
        }
        Ok(())
    }

    fn pop(&self) -> Option<AgoraEvent> {
        self.pending
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .pop_front()
    }
}

impl Drop for AgoraEngine {
    fn drop(&mut self) {
        let _ = self.call_int("release", "()I", &[]);
    }
}
