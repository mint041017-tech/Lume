// Tauri commands exposed to the Vue frontend.
//
// Only state and control messages cross this boundary — never media frames.

use std::fs;
use std::path::PathBuf;
use std::sync::mpsc::TryRecvError;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::Engine as _;
use serde_json::Value;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::agora::{AgoraEngine, AgoraError, AgoraEvent, AgoraEventKind};
use crate::api::{
    AdminDmReportsResponse, ApiClient, ApiError, AppConfig, AttachmentInput, AuthResponse,
    AuthSettings, Channel, ChannelActivityResponse, ChatMessage, DownloadedAttachment,
    DownloadedMedia, DmBlockResult, DmMessage, DmMessagePage, DmNotice, DmReadResult,
    DmReportSubmitResult, DmResolveResult, DmThread, VoiceInvite, VoiceInviteAccepted,
    DissolveResult, FriendGroup, FriendRequestEntry, FriendUpdateResult, FriendsResponse, Group,
    GroupDetail, GroupModeration, Invite, JoinResult, ListMessagesQuery, MeResponse, MessagePage,
    PresenceSettings, ReportCreated, RtcToken, SearchGroup, SearchUser, User, UserProfile,
};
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

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchiveExportResult {
    pub path: String,
    pub file_count: usize,
    pub attachment_count: usize,
    pub failed_attachments: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredSession {
    token: String,
    user: User,
}

pub struct AppState {
    pub api: ApiClient,
    session: Mutex<Option<StoredSession>>,
    session_path: Option<PathBuf>,
    voice: Arc<Mutex<Option<VoiceSession>>>,
    dm_peer: Mutex<Option<String>>,
}

pub(crate) struct VoiceSession {
    engine: AgoraEngine,
    channel_id: String,
    group_id: String,
    group_name: String,
    channel_name: String,
    account: String,
    uid: Option<u32>,
    muted: bool,
    renewing: bool,
    api: ApiClient,
    auth_token: String,
    expires_at: i64,
    lease_id: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceJoinInfo {
    pub channel_id: String,
    pub group_id: String,
    pub channel_name: String,
    pub account: String,
    pub uid: Option<u32>,
    pub muted: bool,
    pub expires_at: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct VoiceEventPayload {
    kind: String,
    code: i32,
    reason: i32,
    elapsed_ms: i32,
    uid: u32,
    channel: Option<String>,
    user_account: Option<String>,
    message: Option<String>,
    channel_id: Option<String>,
    expires_at: Option<i64>,
}

impl AppState {
    pub fn new(api: ApiClient, session_path: Option<PathBuf>) -> Self {
        let session = session_path
            .as_ref()
            .and_then(|path| fs::read_to_string(path).ok())
            .and_then(|text| serde_json::from_str::<StoredSession>(&text).ok());
        Self {
            api,
            session: Mutex::new(session),
            session_path,
            voice: Arc::new(Mutex::new(None)),
            dm_peer: Mutex::new(None),
        }
    }

    pub(crate) fn voice_handle(&self) -> Arc<Mutex<Option<VoiceSession>>> {
        Arc::clone(&self.voice)
    }

    fn stop_voice(&self) {
        let previous = self.voice.lock().ok().and_then(|mut guard| guard.take());
        if let Some(session) = previous {
            let _ = session.engine.leave();
            notify_voice_left(session);
        }
    }

    fn token(&self) -> Result<String, ApiError> {
        self.session
            .lock()
            .ok()
            .and_then(|guard| guard.as_ref().map(|session| session.token.clone()))
            .ok_or_else(|| ApiError::new("unauthorized", "请先登录"))
    }

    fn store_session(&self, auth: AuthResponse) {
        let stored = StoredSession {
            token: auth.token,
            user: auth.user,
        };
        if let Some(path) = &self.session_path {
            if let Some(parent) = path.parent() {
                let _ = fs::create_dir_all(parent);
            }
            if let Ok(text) = serde_json::to_string(&stored) {
                let _ = fs::write(path, text);
            }
        }
        if let Ok(mut guard) = self.session.lock() {
            *guard = Some(stored);
        }
    }

    fn clear_session(&self) {
        if let Some(path) = &self.session_path {
            let _ = fs::remove_file(path);
        }
        if let Ok(mut guard) = self.session.lock() {
            *guard = None;
        }
    }

    fn store_user(&self, user: &User) {
        let mut snapshot: Option<StoredSession> = None;
        if let Ok(mut guard) = self.session.lock() {
            if let Some(session) = guard.as_mut() {
                session.user = user.clone();
                snapshot = Some(session.clone());
            }
        }
        if let (Some(path), Some(session)) = (&self.session_path, snapshot) {
            if let Ok(text) = serde_json::to_string(&session) {
                let _ = fs::write(path, text);
            }
        }
    }

    async fn with_token<T, F, Fut>(&self, call: F) -> Result<T, ApiError>
    where
        F: FnOnce(ApiClient, String) -> Fut,
        Fut: std::future::Future<Output = Result<T, ApiError>>,
    {
        let token = self.token()?;
        match call(self.api.clone(), token).await {
            Err(error) if error.code == "unauthorized" => {
                self.clear_session();
                self.stop_voice();
                Err(error)
            }
            other => other,
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegisterInput {
    pub username: String,
    pub password: String,
    pub display_name: String,
}

#[derive(Debug, Deserialize)]
pub struct LoginInput {
    pub username: String,
    pub password: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateGroupInput {
    pub name: String,
    pub description: String,
    pub visibility: String,
    pub retention_days: Option<i64>,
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

#[tauri::command]
pub fn api_base_url(state: State<'_, AppState>) -> String {
    state.api.base_url().to_owned()
}

#[tauri::command]
pub async fn app_config(state: State<'_, AppState>) -> Result<AppConfig, ApiError> {
    state.api.get_config().await
}

#[tauri::command]
pub async fn auth_register(
    state: State<'_, AppState>,
    input: RegisterInput,
) -> Result<User, ApiError> {
    let auth = state
        .api
        .register(&input.username, &input.password, &input.display_name)
        .await?;
    let user = auth.user.clone();
    state.store_session(auth);
    Ok(user)
}

#[tauri::command]
pub async fn auth_login(state: State<'_, AppState>, input: LoginInput) -> Result<User, ApiError> {
    let auth = state.api.login(&input.username, &input.password).await?;
    let user = auth.user.clone();
    state.store_session(auth);
    Ok(user)
}

#[tauri::command]
pub async fn auth_logout(state: State<'_, AppState>) -> Result<(), ApiError> {
    state.stop_voice();
    if let Ok(token) = state.token() {
        let _ = state.api.logout(&token).await;
    }
    state.clear_session();
    Ok(())
}

#[tauri::command]
pub async fn auth_delete_account(
    state: State<'_, AppState>,
    password: String,
) -> Result<(), ApiError> {
    let token = state.token()?;
    let result = state.api.delete_account(&token, &password).await;
    match result {
        Ok(()) => {
            state.stop_voice();
            state.clear_session();
            Ok(())
        }
        Err(error) if error.code == "unauthorized" => {
            state.stop_voice();
            state.clear_session();
            Err(error)
        }
        Err(error) => Err(error),
    }
}

#[tauri::command]
pub async fn auth_restore(state: State<'_, AppState>) -> Result<Option<User>, ApiError> {
    let Ok(token) = state.token() else {
        return Ok(None);
    };
    match state.api.me(&token).await {
        Ok(me) => {
            state.store_user(&me.user);
            Ok(Some(me.user))
        }
        Err(error) if error.code == "unauthorized" => {
            state.clear_session();
            Ok(None)
        }
        Err(error) => Err(error),
    }
}

#[tauri::command]
pub async fn auth_profile(state: State<'_, AppState>) -> Result<MeResponse, ApiError> {
    let me = state
        .with_token(|api, token| async move { api.me(&token).await })
        .await?;
    state.store_user(&me.user);
    Ok(me)
}

#[tauri::command]
pub async fn auth_update_profile(
    state: State<'_, AppState>,
    display_name: Option<String>,
    bio: Option<String>,
) -> Result<MeResponse, ApiError> {
    let me = state
        .with_token(|api, token| async move {
            api.update_profile(&token, display_name.as_deref(), bio.as_deref())
                .await
        })
        .await?;
    state.store_user(&me.user);
    Ok(me)
}

#[tauri::command]
pub async fn avatar_upload(
    state: State<'_, AppState>,
    content_type: Option<String>,
    data_base64: String,
) -> Result<MeResponse, ApiError> {
    let me = state
        .with_token(|api, token| async move {
            api.upload_avatar(&token, content_type.as_deref(), &data_base64)
                .await
        })
        .await?;
    state.store_user(&me.user);
    Ok(me)
}

#[tauri::command]
pub async fn avatar_delete(state: State<'_, AppState>) -> Result<MeResponse, ApiError> {
    let me = state
        .with_token(|api, token| async move { api.delete_avatar(&token).await })
        .await?;
    state.store_user(&me.user);
    Ok(me)
}

#[tauri::command]
pub async fn avatar_get(
    state: State<'_, AppState>,
    user_id: String,
) -> Result<DownloadedMedia, ApiError> {
    state
        .with_token(|api, token| async move { api.get_user_avatar(&token, &user_id).await })
        .await
}

#[tauri::command]
pub async fn group_icon_upload(
    state: State<'_, AppState>,
    group_id: String,
    content_type: Option<String>,
    data_base64: String,
) -> Result<GroupDetail, ApiError> {
    state
        .with_token(|api, token| async move {
            api.upload_group_icon(
                &token,
                &group_id,
                content_type.as_deref(),
                &data_base64,
            )
            .await
        })
        .await
}

#[tauri::command]
pub async fn group_icon_delete(
    state: State<'_, AppState>,
    group_id: String,
) -> Result<GroupDetail, ApiError> {
    state
        .with_token(|api, token| async move { api.delete_group_icon(&token, &group_id).await })
        .await
}

#[tauri::command]
pub async fn group_icon_get(
    state: State<'_, AppState>,
    group_id: String,
) -> Result<DownloadedMedia, ApiError> {
    state
        .with_token(|api, token| async move { api.get_group_icon(&token, &group_id).await })
        .await
}

#[tauri::command]
pub async fn auth_update_settings(
    state: State<'_, AppState>,
    allow_stranger_dm: Option<bool>,
    friend_request_policy: Option<String>,
) -> Result<AuthSettings, ApiError> {
    state
        .with_token(|api, token| async move {
            api.update_settings(
                &token,
                allow_stranger_dm,
                friend_request_policy.as_deref(),
            )
            .await
        })
        .await
}

#[tauri::command]
pub async fn presence_get(state: State<'_, AppState>) -> Result<PresenceSettings, ApiError> {
    state
        .with_token(|api, token| async move { api.get_presence(&token).await })
        .await
}

#[tauri::command]
pub async fn presence_update(
    state: State<'_, AppState>,
    status: Option<String>,
    voice_visible: Option<bool>,
) -> Result<PresenceSettings, ApiError> {
    state
        .with_token(|api, token| async move {
            api.update_presence(&token, status.as_deref(), voice_visible, true)
                .await
        })
        .await
}

#[tauri::command]
pub async fn presence_heartbeat(state: State<'_, AppState>) -> Result<PresenceSettings, ApiError> {
    state
        .with_token(|api, token| async move {
            api.update_presence(&token, None, None, true).await
        })
        .await
}

#[tauri::command]
pub async fn users_search(
    state: State<'_, AppState>,
    query: String,
) -> Result<Vec<SearchUser>, ApiError> {
    state
        .with_token(|api, token| async move { api.search_users(&token, &query).await })
        .await
}

#[tauri::command]
pub async fn user_profile(
    state: State<'_, AppState>,
    user_id: String,
) -> Result<UserProfile, ApiError> {
    state
        .with_token(|api, token| async move { api.get_user(&token, &user_id).await })
        .await
}

#[tauri::command]
pub async fn friends_list(state: State<'_, AppState>) -> Result<FriendsResponse, ApiError> {
    state
        .with_token(|api, token| async move { api.list_friends(&token).await })
        .await
}

#[tauri::command]
pub async fn friend_request_create(
    state: State<'_, AppState>,
    user_id: String,
) -> Result<FriendRequestEntry, ApiError> {
    state
        .with_token(|api, token| async move { api.create_friend_request(&token, &user_id).await })
        .await
}

#[tauri::command]
pub async fn friend_request_accept(
    state: State<'_, AppState>,
    request_id: String,
) -> Result<(), ApiError> {
    state
        .with_token(|api, token| async move {
            api.accept_friend_request(&token, &request_id).await
        })
        .await
}

#[tauri::command]
pub async fn friend_request_reject(
    state: State<'_, AppState>,
    request_id: String,
) -> Result<(), ApiError> {
    state
        .with_token(|api, token| async move {
            api.reject_friend_request(&token, &request_id).await
        })
        .await
}

#[tauri::command]
pub async fn friend_request_cancel(
    state: State<'_, AppState>,
    request_id: String,
) -> Result<(), ApiError> {
    state
        .with_token(|api, token| async move {
            api.cancel_friend_request(&token, &request_id).await
        })
        .await
}

#[tauri::command]
pub async fn friend_delete(state: State<'_, AppState>, friend_id: String) -> Result<(), ApiError> {
    state
        .with_token(|api, token| async move { api.delete_friend(&token, &friend_id).await })
        .await
}

#[tauri::command]
pub async fn friend_rejection_delete(
    state: State<'_, AppState>,
    applicant_id: String,
) -> Result<(), ApiError> {
    state
        .with_token(|api, token| async move { api.delete_rejection(&token, &applicant_id).await })
        .await
}

#[tauri::command]
pub async fn friend_update(
    state: State<'_, AppState>,
    friend_id: String,
    remark: Option<String>,
    group_id: Option<String>,
) -> Result<FriendUpdateResult, ApiError> {
    let remark = remark.map(|value| {
        let trimmed = value.trim();
        if trimmed.is_empty() {
            None
        } else {
            Some(trimmed.to_owned())
        }
    });
    let group = group_id.map(|value| {
        if value.trim().is_empty() {
            None
        } else {
            Some(value)
        }
    });
    state
        .with_token(|api, token| async move {
            api.update_friend(
                &token,
                &friend_id,
                remark.as_ref().map(|value| value.as_deref()),
                group.as_ref().map(|value| value.as_deref()),
            )
            .await
        })
        .await
}

#[tauri::command]
pub async fn friend_group_create(
    state: State<'_, AppState>,
    name: String,
) -> Result<FriendGroup, ApiError> {
    state
        .with_token(|api, token| async move { api.create_friend_group(&token, &name).await })
        .await
}

#[tauri::command]
pub async fn friend_group_update(
    state: State<'_, AppState>,
    group_id: String,
    name: String,
) -> Result<(), ApiError> {
    state
        .with_token(|api, token| async move {
            api.update_friend_group(&token, &group_id, &name).await
        })
        .await
}

#[tauri::command]
pub async fn friend_group_delete(
    state: State<'_, AppState>,
    group_id: String,
) -> Result<(), ApiError> {
    state
        .with_token(|api, token| async move { api.delete_friend_group(&token, &group_id).await })
        .await
}

#[tauri::command]
pub async fn dm_threads(state: State<'_, AppState>) -> Result<Vec<DmThread>, ApiError> {
    state
        .with_token(|api, token| async move { api.list_dms(&token).await })
        .await
}

#[tauri::command]
pub async fn channel_activity(
    state: State<'_, AppState>,
    since: Option<i64>,
) -> Result<ChannelActivityResponse, ApiError> {
    state
        .with_token(|api, token| async move { api.channel_activity(&token, since).await })
        .await
}

#[tauri::command]
pub async fn invite_friend_to_voice(
    state: State<'_, AppState>,
    friend_id: String,
    channel_id: String,
) -> Result<VoiceInvite, ApiError> {
    state
        .with_token(|api, token| async move {
            api.invite_friend_to_voice(&token, &friend_id, &channel_id)
                .await
        })
        .await
}

#[tauri::command]
pub async fn accept_voice_invite(
    state: State<'_, AppState>,
    invite_id: String,
) -> Result<VoiceInviteAccepted, ApiError> {
    state
        .with_token(|api, token| async move { api.accept_voice_invite(&token, &invite_id).await })
        .await
}

#[tauri::command]
pub async fn decline_voice_invite(
    state: State<'_, AppState>,
    invite_id: String,
) -> Result<(), ApiError> {
    state
        .with_token(|api, token| async move { api.decline_voice_invite(&token, &invite_id).await })
        .await
}

#[tauri::command]
pub async fn dm_messages(
    state: State<'_, AppState>,
    peer_id: String,
    before: Option<String>,
    after: Option<String>,
    limit: Option<i64>,
) -> Result<DmMessagePage, ApiError> {
    state
        .with_token(|api, token| async move {
            api.list_dm_messages(
                &token,
                &peer_id,
                before.as_deref(),
                after.as_deref(),
                limit,
            )
            .await
        })
        .await
}

#[tauri::command]
pub async fn dm_send(
    state: State<'_, AppState>,
    peer_id: String,
    content: String,
) -> Result<DmMessage, ApiError> {
    state
        .with_token(|api, token| async move {
            api.send_dm_message(&token, &peer_id, &content).await
        })
        .await
}

#[tauri::command]
pub async fn dm_mark_read(
    state: State<'_, AppState>,
    peer_id: String,
) -> Result<DmReadResult, ApiError> {
    state
        .with_token(|api, token| async move { api.mark_dm_read(&token, &peer_id).await })
        .await
}

#[tauri::command]
pub async fn dm_block_user(
    state: State<'_, AppState>,
    peer_id: String,
) -> Result<DmBlockResult, ApiError> {
    state
        .with_token(|api, token| async move { api.block_dm_user(&token, &peer_id).await })
        .await
}

#[tauri::command]
pub async fn dm_unblock_user(
    state: State<'_, AppState>,
    peer_id: String,
) -> Result<DmBlockResult, ApiError> {
    state
        .with_token(|api, token| async move { api.unblock_dm_user(&token, &peer_id).await })
        .await
}

#[tauri::command]
pub async fn dm_report_user(
    state: State<'_, AppState>,
    peer_id: String,
    category: String,
    note: String,
    message_id: Option<String>,
) -> Result<DmReportSubmitResult, ApiError> {
    state
        .with_token(|api, token| async move {
            api.report_dm_user(&token, &peer_id, &category, &note, message_id.as_deref())
                .await
        })
        .await
}

#[tauri::command]
pub async fn dm_notices(state: State<'_, AppState>) -> Result<Vec<DmNotice>, ApiError> {
    state
        .with_token(|api, token| async move { api.list_dm_notices(&token).await })
        .await
}

#[tauri::command]
pub async fn dm_notice_read(
    state: State<'_, AppState>,
    notice_id: String,
) -> Result<(), ApiError> {
    state
        .with_token(|api, token| async move { api.read_dm_notice(&token, &notice_id).await })
        .await
}

#[tauri::command]
pub async fn admin_dm_reports(
    state: State<'_, AppState>,
) -> Result<AdminDmReportsResponse, ApiError> {
    state
        .with_token(|api, token| async move { api.admin_dm_reports(&token).await })
        .await
}

#[tauri::command]
pub async fn admin_dm_report_resolve(
    state: State<'_, AppState>,
    report_id: String,
    decision: String,
    duration_seconds: Option<i64>,
    note: String,
) -> Result<DmResolveResult, ApiError> {
    state
        .with_token(|api, token| async move {
            api.resolve_dm_report(&token, &report_id, &decision, duration_seconds, &note)
                .await
        })
        .await
}

#[tauri::command]
pub async fn groups_list(state: State<'_, AppState>) -> Result<Vec<Group>, ApiError> {
    state
        .with_token(|api, token| async move { api.list_groups(&token).await })
        .await
}

#[tauri::command]
pub async fn groups_create(
    state: State<'_, AppState>,
    input: CreateGroupInput,
) -> Result<Group, ApiError> {
    state
        .with_token(|api, token| async move {
            api.create_group(
                &token,
                &input.name,
                &input.description,
                &input.visibility,
                input.retention_days,
            )
            .await
        })
        .await
}

#[tauri::command]
pub async fn group_set_retention(
    state: State<'_, AppState>,
    group_id: String,
    retention_days: Option<i64>,
) -> Result<Group, ApiError> {
    state
        .with_token(|api, token| async move {
            api.set_group_retention(&token, &group_id, retention_days)
                .await
        })
        .await
}

#[tauri::command]
pub async fn chat_messages(
    state: State<'_, AppState>,
    channel_id: String,
    query: Option<ListMessagesQuery>,
) -> Result<MessagePage, ApiError> {
    let query = query.unwrap_or_default();
    state
        .with_token(|api, token| async move { api.list_messages(&token, &channel_id, &query).await })
        .await
}

#[tauri::command]
pub async fn chat_send_message(
    state: State<'_, AppState>,
    channel_id: String,
    content: String,
    reply_to_id: Option<String>,
    attachments: Vec<AttachmentInput>,
) -> Result<ChatMessage, ApiError> {
    state
        .with_token(|api, token| async move {
            api.send_chat_message(
                &token,
                &channel_id,
                &content,
                reply_to_id.as_deref(),
                &attachments,
            )
            .await
        })
        .await
}

#[tauri::command]
pub async fn chat_download_attachment(
    state: State<'_, AppState>,
    attachment_id: String,
    file_name: String,
) -> Result<DownloadedAttachment, ApiError> {
    state
        .with_token(|api, token| async move {
            api.download_attachment(&token, &attachment_id, &file_name)
                .await
        })
        .await
}

#[tauri::command]
pub async fn groups_search(
    state: State<'_, AppState>,
    query: String,
) -> Result<Vec<SearchGroup>, ApiError> {
    state
        .with_token(|api, token| async move { api.search_groups(&token, &query).await })
        .await
}

#[tauri::command]
pub async fn group_detail(
    state: State<'_, AppState>,
    group_id: String,
) -> Result<GroupDetail, ApiError> {
    state
        .with_token(|api, token| async move { api.get_group(&token, &group_id).await })
        .await
}

#[tauri::command]
pub async fn group_schedule_dissolve(
    state: State<'_, AppState>,
    group_id: String,
    duration_seconds: i64,
) -> Result<DissolveResult, ApiError> {
    state
        .with_token(|api, token| async move {
            api.schedule_dissolution(&token, &group_id, duration_seconds)
                .await
        })
        .await
}

#[tauri::command]
pub async fn group_cancel_dissolve(
    state: State<'_, AppState>,
    group_id: String,
) -> Result<DissolveResult, ApiError> {
    state
        .with_token(|api, token| async move { api.cancel_dissolution(&token, &group_id).await })
        .await
}

fn sanitize_archive_file_name(raw: &str, fallback: &str) -> String {
    let cleaned: String = raw
        .chars()
        .filter(|ch| !ch.is_control() && !matches!(ch, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|'))
        .take(80)
        .collect();
    let trimmed = cleaned.trim().trim_matches('.').trim();
    if trimmed.is_empty() {
        fallback.to_string()
    } else {
        trimmed.to_string()
    }
}

#[tauri::command]
pub async fn group_archive_export(
    app: AppHandle,
    state: State<'_, AppState>,
    group_id: String,
) -> Result<ArchiveExportResult, ApiError> {
    let token = state.token()?;
    let mut archive = state.api.export_group_archive(&token, &group_id).await?;
    let group_name = archive
        .pointer("/group/name")
        .and_then(Value::as_str)
        .unwrap_or("group");
    let base_dir = app
        .path()
        .download_dir()
        .or_else(|_| app.path().app_data_dir())
        .map_err(|_| ApiError::new("archive_io_error", "无法确定归档保存目录"))?;
    let millis = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let folder = format!(
        "Lume-Archive-{}-{}",
        sanitize_archive_file_name(group_name, "group"),
        millis
    );
    let root = base_dir.join(folder);
    let attachments_dir = root.join("attachments");
    fs::create_dir_all(&attachments_dir)
        .map_err(|e| ApiError::new("archive_io_error", format!("无法创建归档目录：{e}")))?;

    let mut pending: Vec<(usize, usize, String, String)> = Vec::new();
    if let Some(messages) = archive.get("messages").and_then(Value::as_array) {
        for (message_index, message) in messages.iter().enumerate() {
            if let Some(attachments) = message.get("attachments").and_then(Value::as_array) {
                for (attachment_index, attachment) in attachments.iter().enumerate() {
                    let Some(id) = attachment.get("id").and_then(Value::as_str) else {
                        continue;
                    };
                    let file_name = attachment
                        .get("fileName")
                        .and_then(Value::as_str)
                        .unwrap_or("attachment");
                    pending.push((
                        message_index,
                        attachment_index,
                        id.to_string(),
                        file_name.to_string(),
                    ));
                }
            }
        }
    }

    let attachment_count = pending.len();
    let mut file_count = 0usize;
    let mut failed_attachments: Vec<String> = Vec::new();
    for (message_index, attachment_index, id, file_name) in pending {
        let id_part: String = id
            .chars()
            .filter(|ch| ch.is_ascii_alphanumeric() || *ch == '-' || *ch == '_')
            .collect();
        let safe_name = sanitize_archive_file_name(&file_name, "attachment");
        let disk_name = format!("{}-{}", id_part, safe_name);
        let downloaded = match state.api.download_attachment(&token, &id, &file_name).await {
            Ok(value) => value,
            Err(err) => {
                failed_attachments.push(format!("{}（{}）", file_name, err.message));
                continue;
            }
        };
        let bytes = match base64::engine::general_purpose::STANDARD
            .decode(downloaded.data_base64.trim())
        {
            Ok(bytes) => bytes,
            Err(_) => {
                failed_attachments.push(format!("{}（附件数据无效）", file_name));
                continue;
            }
        };
        if let Err(err) = fs::write(attachments_dir.join(&disk_name), &bytes) {
            failed_attachments.push(format!("{}（写入失败：{}）", file_name, err));
            continue;
        }
        if let Some(slot) =
            archive.pointer_mut(&format!("/messages/{}/attachments/{}", message_index, attachment_index))
        {
            if let Some(object) = slot.as_object_mut() {
                object.insert(
                    "localPath".to_string(),
                    Value::String(format!("attachments/{}", disk_name)),
                );
            }
        }
        file_count += 1;
    }

    let manifest = serde_json::to_string_pretty(&archive)
        .map_err(|e| ApiError::new("archive_io_error", format!("归档序列化失败：{e}")))?;
    fs::write(root.join("lume-group-archive.json"), manifest)
        .map_err(|e| ApiError::new("archive_io_error", format!("无法写入归档文件：{e}")))?;

    Ok(ArchiveExportResult {
        path: root.to_string_lossy().to_string(),
        file_count,
        attachment_count,
        failed_attachments,
    })
}

#[tauri::command]
pub async fn channel_create(
    state: State<'_, AppState>,
    group_id: String,
    name: String,
) -> Result<Channel, ApiError> {
    state
        .with_token(|api, token| async move { api.create_channel(&token, &group_id, &name).await })
        .await
}

#[tauri::command]
pub async fn invite_create(
    state: State<'_, AppState>,
    group_id: String,
) -> Result<Invite, ApiError> {
    state
        .with_token(|api, token| async move { api.create_invite(&token, &group_id).await })
        .await
}

#[tauri::command]
pub async fn invite_redeem(
    state: State<'_, AppState>,
    code: String,
) -> Result<JoinResult, ApiError> {
    state
        .with_token(|api, token| async move { api.redeem_invite(&token, &code).await })
        .await
}

#[tauri::command]
pub async fn groups_join(
    state: State<'_, AppState>,
    group_id: String,
) -> Result<JoinResult, ApiError> {
    state
        .with_token(|api, token| async move { api.join_public(&token, &group_id).await })
        .await
}

#[tauri::command]
pub async fn groups_leave(
    state: State<'_, AppState>,
    group_id: String,
) -> Result<(), ApiError> {
    state
        .with_token(|api, token| async move { api.leave_group(&token, &group_id).await })
        .await
}

#[tauri::command]
pub async fn groups_transfer(
    state: State<'_, AppState>,
    group_id: String,
    user_id: String,
) -> Result<(), ApiError> {
    state
        .with_token(|api, token| async move {
            api.transfer_ownership(&token, &group_id, &user_id).await
        })
        .await
}

#[tauri::command]
pub async fn member_remove(
    state: State<'_, AppState>,
    group_id: String,
    user_id: String,
) -> Result<(), ApiError> {
    state
        .with_token(|api, token| async move { api.remove_member(&token, &group_id, &user_id).await })
        .await
}

#[tauri::command]
pub async fn member_set_role(
    state: State<'_, AppState>,
    group_id: String,
    user_id: String,
    role: String,
) -> Result<(), ApiError> {
    state
        .with_token(|api, token| async move {
            api.set_member_role(&token, &group_id, &user_id, &role).await
        })
        .await
}

#[tauri::command]
pub async fn member_mute(
    state: State<'_, AppState>,
    group_id: String,
    user_id: String,
    duration_seconds: i64,
) -> Result<Option<i64>, ApiError> {
    state
        .with_token(|api, token| async move {
            api.mute_member(&token, &group_id, &user_id, duration_seconds)
                .await
        })
        .await
}

#[tauri::command]
pub async fn member_unmute(
    state: State<'_, AppState>,
    group_id: String,
    user_id: String,
) -> Result<(), ApiError> {
    state
        .with_token(|api, token| async move {
            api.unmute_member(&token, &group_id, &user_id).await
        })
        .await
}

#[tauri::command]
pub async fn member_report(
    state: State<'_, AppState>,
    group_id: String,
    user_id: String,
    category: String,
    detail: String,
    message_id: Option<String>,
) -> Result<ReportCreated, ApiError> {
    state
        .with_token(|api, token| async move {
            api.create_report(
                &token,
                &group_id,
                &user_id,
                &category,
                &detail,
                message_id.as_deref(),
            )
            .await
        })
        .await
}

#[tauri::command]
pub async fn group_moderation(
    state: State<'_, AppState>,
    group_id: String,
) -> Result<GroupModeration, ApiError> {
    state
        .with_token(|api, token| async move { api.group_moderation(&token, &group_id).await })
        .await
}

#[tauri::command]
pub async fn report_resolve(
    state: State<'_, AppState>,
    group_id: String,
    report_id: String,
    decision: String,
    note: String,
    duration_seconds: Option<i64>,
) -> Result<Option<i64>, ApiError> {
    state
        .with_token(|api, token| async move {
            api.resolve_report(
                &token,
                &group_id,
                &report_id,
                &decision,
                &note,
                duration_seconds,
            )
            .await
        })
        .await
}

#[tauri::command]
pub async fn moderation_note(
    state: State<'_, AppState>,
    group_id: String,
    user_id: String,
    note: String,
) -> Result<(), ApiError> {
    state
        .with_token(|api, token| async move {
            api.add_moderation_note(&token, &group_id, &user_id, &note)
                .await
        })
        .await
}

#[tauri::command]
pub async fn channel_rtc_token(
    state: State<'_, AppState>,
    channel_id: String,
) -> Result<RtcToken, ApiError> {
    state
        .with_token(|api, token| async move { api.create_rtc_token(&token, &channel_id).await })
        .await
}

fn voice_error(error: AgoraError) -> ApiError {
    ApiError::new("voice_unavailable", format!("语音组件不可用：{error}"))
}

/// Tell the backend that this device is leaving the voice channel. Fire and forget:
/// local media must stop immediately even when the network is unavailable.
fn notify_voice_left(session: VoiceSession) {
    let api = session.api.clone();
    let auth_token = session.auth_token.clone();
    let channel_id = session.channel_id.clone();
    let lease_id = session.lease_id.clone();
    tauri::async_runtime::spawn(async move {
        let _ = api.voice_leave(&auth_token, &channel_id, &lease_id).await;
    });
    drop(session);
}

fn voice_info(session: &VoiceSession) -> VoiceJoinInfo {
    VoiceJoinInfo {
        channel_id: session.channel_id.clone(),
        group_id: session.group_id.clone(),
        channel_name: session.channel_name.clone(),
        account: session.account.clone(),
        uid: session.uid,
        muted: session.muted,
        expires_at: session.expires_at,
    }
}

#[tauri::command]
pub async fn voice_join(
    state: State<'_, AppState>,
    channel_id: String,
    group_id: String,
    channel_name: String,
    group_name: Option<String>,
) -> Result<VoiceJoinInfo, ApiError> {
    let auth_token = state.token()?;
    let rtc = match state.api.create_rtc_token(&auth_token, &channel_id).await {
        Ok(rtc) => rtc,
        Err(error) => {
            if error.code == "unauthorized" {
                state.clear_session();
                state.stop_voice();
            }
            return Err(error);
        }
    };

    // Only one Agora engine can be live in this process.
    state.stop_voice();
    let channel_name = if channel_name.trim().is_empty() {
        rtc.channel_name.clone()
    } else {
        channel_name
    };
    let group_name = group_name.unwrap_or_default().trim().to_owned();
    let engine = AgoraEngine::create(&rtc.app_id).map_err(voice_error)?;
    engine
        .join(&rtc.token, &rtc.channel_name, &rtc.user_account)
        .map_err(voice_error)?;
    // Android shows the active call in a foreground-service notification;
    // desktop builds ignore this call.
    let _ = engine.update_foreground(&group_name, &channel_name, false);

    let session = VoiceSession {
        engine,
        channel_id: rtc.channel_name.clone(),
        group_id,
        group_name,
        channel_name,
        account: rtc.user_account.clone(),
        uid: None,
        muted: false,
        renewing: false,
        api: state.api.clone(),
        auth_token,
        expires_at: rtc.expires_at,
        lease_id: rtc.lease_id.clone(),
    };
    let info = voice_info(&session);
    let mut guard = state
        .voice
        .lock()
        .map_err(|_| ApiError::new("voice_unavailable", "语音状态异常"))?;
    *guard = Some(session);
    Ok(info)
}

#[tauri::command]
pub fn voice_leave(state: State<'_, AppState>) -> Result<(), ApiError> {
    let previous = state
        .voice
        .lock()
        .ok()
        .and_then(|mut guard| guard.take());
    if let Some(session) = previous {
        let _ = session.engine.leave();
        notify_voice_left(session);
    }
    Ok(())
}

#[tauri::command]
pub fn voice_set_muted(state: State<'_, AppState>, muted: bool) -> Result<(), ApiError> {
    let mut guard = state
        .voice
        .lock()
        .map_err(|_| ApiError::new("voice_unavailable", "语音状态异常"))?;
    let session = guard
        .as_mut()
        .ok_or_else(|| ApiError::new("voice_not_joined", "当前未加入语音"))?;
    session.engine.set_muted(muted).map_err(voice_error)?;
    session.muted = muted;
    let _ = session
        .engine
        .update_foreground(&session.group_name, &session.channel_name, muted);
    Ok(())
}

#[tauri::command]
pub fn voice_current(state: State<'_, AppState>) -> Result<Option<VoiceJoinInfo>, ApiError> {
    let guard = state
        .voice
        .lock()
        .map_err(|_| ApiError::new("voice_unavailable", "语音状态异常"))?;
    Ok(guard.as_ref().map(voice_info))
}

/// Persist the Android background-notification settings next to `session.json`
/// so the native foreground service can poll the same API while WebView timers
/// are paused. Desktop builds return Ok and write nothing.
#[tauri::command]
pub fn background_notify_sync(
    state: State<'_, AppState>,
    ignore_dnd: bool,
    cursor: Option<i64>,
) -> Result<(), ApiError> {
    let Some(session_path) = &state.session_path else {
        return Ok(());
    };
    let Some(dir) = session_path.parent() else {
        return Ok(());
    };
    let payload = serde_json::json!({
        "baseUrl": state.api.base_url(),
        "ignoreDnd": ignore_dnd,
        "cursor": cursor,
    });
    let text = serde_json::to_string(&payload)
        .map_err(|error| ApiError::new("notify_config", format!("序列化后台通知配置失败：{error}")))?;
    fs::create_dir_all(dir)
        .map_err(|error| ApiError::new("notify_config", format!("创建后台通知配置目录失败：{error}")))?;
    // Write to a sibling temp file first so the native service never reads a
    // half-written JSON document.
    let target = dir.join("lume-notify.json");
    let temp = dir.join("lume-notify.json.tmp");
    fs::write(&temp, &text)
        .map_err(|error| ApiError::new("notify_config", format!("写入后台通知配置失败：{error}")))?;
    fs::rename(&temp, &target)
        .map_err(|error| ApiError::new("notify_config", format!("更新后台通知配置失败：{error}")))?;
    Ok(())
}

fn voice_event_kind(kind: AgoraEventKind) -> &'static str {
    match kind {
        AgoraEventKind::JoinSuccess => "joinSuccess",
        AgoraEventKind::RejoinSuccess => "rejoinSuccess",
        AgoraEventKind::UserJoined => "userJoined",
        AgoraEventKind::UserOffline => "userOffline",
        AgoraEventKind::Left => "left",
        AgoraEventKind::Error => "error",
        AgoraEventKind::TokenExpiring => "tokenExpiring",
        AgoraEventKind::ConnectionState => "connectionState",
        AgoraEventKind::LocalAudioState => "localAudioState",
        AgoraEventKind::RemoteAudioState => "remoteAudioState",
        AgoraEventKind::AudioVolume => "audioVolume",
        AgoraEventKind::UserInfo => "userInfo",
        AgoraEventKind::AudioPublishState => "audioPublishState",
        AgoraEventKind::Unknown(_) => "unknown",
    }
}

/// Drain native SDK events from the active engine and forward them to Vue.
/// This thread only handles control/status events; audio never passes through.
pub(crate) fn spawn_voice_monitor(app: AppHandle, voice: Arc<Mutex<Option<VoiceSession>>>) {
    std::thread::spawn(move || loop {
        std::thread::sleep(Duration::from_millis(80));
        let event = {
            let Ok(guard) = voice.lock() else {
                break;
            };
            let Some(session) = guard.as_ref() else {
                continue;
            };
            match session.engine.try_recv() {
                Ok(event) => Some(event),
                Err(TryRecvError::Empty) | Err(TryRecvError::Disconnected) => None,
            }
        };
        if let Some(event) = event {
            dispatch_voice_event(&app, &voice, event);
        }
    });
}

/// Poll the Cloudflare voice lease while connected. The server is the source of
/// truth for "replaced by another device" and "membership/permission revoked",
/// neither of which Agora itself can know about.
pub(crate) fn spawn_voice_lease_monitor(
    app: AppHandle,
    voice: Arc<Mutex<Option<VoiceSession>>>,
) {
    std::thread::spawn(move || loop {
        std::thread::sleep(Duration::from_secs(5));
        let target = {
            let Ok(guard) = voice.lock() else {
                break;
            };
            guard.as_ref().map(|session| {
                (
                    session.api.clone(),
                    session.auth_token.clone(),
                    session.channel_id.clone(),
                    session.lease_id.clone(),
                )
            })
        };
        let Some((api, auth_token, channel_id, lease_id)) = target else {
            continue;
        };
        let result =
            tauri::async_runtime::block_on(api.voice_state(&auth_token, &channel_id, &lease_id));
        match result {
            Ok(state) if state.active => {}
            Ok(state) => {
                let message = match state.reason.as_deref() {
                    Some("replaced") => "语音会话已在其他设备接替，已退出语音",
                    Some("expired") => "语音会话已过期，请重新加入语音",
                    _ => "语音会话已结束，已退出语音",
                };
                end_voice_session(&app, &voice, &channel_id, &lease_id, message, "voiceLeaseEnded");
            }
            Err(error) => {
                let (message, kind) = match error.code.as_str() {
                    "voice_revoked" => ("你已不在该群组中，语音连接已断开", "voiceLeaseEnded"),
                    "muted" => ("你已被禁言，语音连接已断开", "voiceLeaseEnded"),
                    "unauthorized" => ("登录状态已失效，请重新登录", "unauthorized"),
                    _ => continue,
                };
                end_voice_session(&app, &voice, &channel_id, &lease_id, message, kind);
            }
        }
    });
}

fn end_voice_session(
    app: &AppHandle,
    voice: &Arc<Mutex<Option<VoiceSession>>>,
    channel_id: &str,
    lease_id: &str,
    message: &str,
    kind: &str,
) {
    let previous = {
        let Ok(mut guard) = voice.lock() else {
            return;
        };
        match guard.as_ref() {
            Some(session) if session.channel_id == channel_id && session.lease_id == lease_id => {
                guard.take()
            }
            _ => None,
        }
    };
    let Some(session) = previous else {
        return;
    };
    let _ = session.engine.leave();
    drop(session);
    let payload = VoiceEventPayload {
        kind: kind.to_owned(),
        code: 0,
        reason: 0,
        elapsed_ms: 0,
        uid: 0,
        channel: None,
        user_account: None,
        message: Some(message.to_owned()),
        channel_id: Some(channel_id.to_owned()),
        expires_at: None,
    };
    let _ = app.emit("voice-event", payload);
}

fn dispatch_voice_event(
    app: &AppHandle,
    voice: &Arc<Mutex<Option<VoiceSession>>>,
    event: AgoraEvent,
) {
    let event_kind = event.kind;
    let mut payload = VoiceEventPayload {
        kind: voice_event_kind(event_kind).to_owned(),
        code: event.code,
        reason: event.reason,
        elapsed_ms: event.elapsed_ms,
        uid: event.uid,
        channel: event.channel,
        user_account: event.user_account,
        message: event.message,
        channel_id: None,
        expires_at: None,
    };
    let mut request_renewal = false;
    if let Ok(mut guard) = voice.lock() {
        if let Some(session) = guard.as_mut() {
            payload.channel_id = Some(session.channel_id.clone());
            payload.expires_at = Some(session.expires_at);
            if event_kind == AgoraEventKind::JoinSuccess {
                session.uid = Some(event.uid);
            }
            if event_kind == AgoraEventKind::TokenExpiring && !session.renewing {
                session.renewing = true;
                request_renewal = true;
            }
        }
    }
    let _ = app.emit("voice-event", payload);
    if request_renewal {
        spawn_token_renewal(app.clone(), Arc::clone(voice));
    }
}

fn spawn_token_renewal(app: AppHandle, voice: Arc<Mutex<Option<VoiceSession>>>) {
    let (api, auth_token, channel_id) = match voice.lock() {
        Ok(guard) => match guard.as_ref() {
            Some(session) => (
                session.api.clone(),
                session.auth_token.clone(),
                session.channel_id.clone(),
            ),
            None => return,
        },
        Err(_) => return,
    };
    tauri::async_runtime::spawn(async move {
        let result = api.create_rtc_token(&auth_token, &channel_id).await;
        let mut active = false;
        let mut renewed_expires: Option<i64> = None;
        let mut failure: Option<String> = None;
        match result {
            Ok(rtc) => {
                if let Ok(mut guard) = voice.lock() {
                    if let Some(session) = guard.as_mut() {
                        if session.channel_id == channel_id {
                            active = true;
                            match session.engine.renew_token(&rtc.token) {
                                Ok(()) => {
                                    session.expires_at = rtc.expires_at;
                                    session.lease_id = rtc.lease_id.clone();
                                    renewed_expires = Some(rtc.expires_at);
                                }
                                Err(error) => {
                                    failure = Some(format!("语音令牌更新失败：{error}"));
                                }
                            }
                            session.renewing = false;
                        }
                    }
                }
            }
            Err(error) => {
                if let Ok(mut guard) = voice.lock() {
                    if let Some(session) = guard.as_mut() {
                        if session.channel_id == channel_id {
                            active = true;
                            session.renewing = false;
                        }
                    }
                }
                failure = Some(error.message);
            }
        }
        if !active {
            return;
        }
        let payload = VoiceEventPayload {
            kind: if failure.is_none() {
                "tokenRenewed".to_owned()
            } else {
                "tokenRenewFailed".to_owned()
            },
            code: 0,
            reason: 0,
            elapsed_ms: 0,
            uid: 0,
            channel: None,
            user_account: None,
            message: failure,
            channel_id: Some(channel_id),
            expires_at: renewed_expires,
        };
        let _ = app.emit("voice-event", payload);
    });
}

#[tauri::command]
pub async fn dm_window_open(
    app: AppHandle,
    state: State<'_, AppState>,
    peer_id: String,
) -> Result<(), String> {
    let peer_id = peer_id.trim().to_owned();
    if peer_id.is_empty() {
        return Err("缺少私聊对象".to_owned());
    }
    if let Ok(mut guard) = state.dm_peer.lock() {
        *guard = Some(peer_id.clone());
    }
    #[cfg(desktop)]
    {
        use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};
        if let Some(window) = app.get_webview_window("dm") {
            window
                .emit("dm-peer-changed", &peer_id)
                .map_err(|error| format!("切换私聊会话失败：{error}"))?;
            let _ = window.unminimize();
            let _ = window.show();
            return Ok(());
        }
        let window = WebviewWindowBuilder::new(&app, "dm", WebviewUrl::App("index.html".into()))
            .title("Lume · 私聊")
            .inner_size(440.0, 700.0)
            .min_inner_size(360.0, 520.0)
            .build()
            .map_err(|error| format!("打开私聊窗口失败：{error}"))?;
        let _ = window.set_always_on_top(false);
        Ok(())
    }
    #[cfg(not(desktop))]
    {
        let _ = app;
        Err("独立私聊窗口仅支持桌面端".to_owned())
    }
}

#[tauri::command]
pub fn dm_window_peer(state: State<'_, AppState>) -> Option<String> {
    state.dm_peer.lock().ok().and_then(|guard| guard.clone())
}

#[tauri::command]
pub async fn dm_window_pin(app: AppHandle, pinned: bool) -> Result<(), String> {
    #[cfg(desktop)]
    {
        use tauri::Manager;
        let window = app
            .get_webview_window("dm")
            .ok_or_else(|| "私聊窗口尚未打开".to_owned())?;
        window
            .set_always_on_top(pinned)
            .map_err(|error| format!("设置窗口置顶失败：{error}"))
    }
    #[cfg(not(desktop))]
    {
        let _ = (app, pinned);
        Err("独立私聊窗口仅支持桌面端".to_owned())
    }
}

#[tauri::command]
pub async fn dm_window_close(app: AppHandle) -> Result<(), String> {
    #[cfg(desktop)]
    {
        use tauri::Manager;
        if let Some(window) = app.get_webview_window("dm") {
            window
                .close()
                .map_err(|error| format!("关闭私聊窗口失败：{error}"))?;
        }
        Ok(())
    }
    #[cfg(not(desktop))]
    {
        let _ = app;
        Ok(())
    }
}
