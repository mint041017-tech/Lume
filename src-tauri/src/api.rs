// Lume 业务 API 客户端（Cloudflare Worker）。
//
// 所有网络请求、身份令牌与错误归一化都留在 Rust 侧；Vue 只经 Tauri IPC 读写业务状态。

use std::time::Duration;

use base64::Engine as _;
use reqwest::{Client, Method, StatusCode};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

pub const DEFAULT_PORT: u16 = 8787;

/// 供前端展示和调试的统一错误结构。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApiError {
    pub code: String,
    pub message: String,
    #[serde(flatten)]
    pub details: Map<String, Value>,
}

impl ApiError {
    pub fn new(code: &str, message: impl Into<String>) -> Self {
        Self {
            code: code.to_owned(),
            message: message.into(),
            details: Map::new(),
        }
    }

    fn from_server(value: Value) -> Self {
        let Some(obj) = value.as_object() else {
            return Self::new("internal_error", "服务返回了无法解析的错误响应");
        };
        let error = obj.get("error").and_then(Value::as_object);
        let Some(error) = error else {
            return Self::new("internal_error", "服务返回了无法解析的错误响应");
        };
        let code = error
            .get("code")
            .and_then(Value::as_str)
            .unwrap_or("internal_error")
            .to_owned();
        let message = error
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("请求失败")
            .to_owned();
        let mut details = error.clone();
        details.remove("code");
        details.remove("message");
        Self {
            code,
            message,
            details,
        }
    }
}

impl std::fmt::Display for ApiError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{} ({})", self.message, self.code)
    }
}

impl std::error::Error for ApiError {}

fn transport_error(error: reqwest::Error) -> ApiError {
    if error.is_timeout() {
        ApiError::new("network_timeout", "连接 Lume 服务超时，请稍后重试")
    } else if error.is_connect() {
        ApiError::new("network_unreachable", "无法连接 Lume 服务，请确认网络或服务状态")
    } else {
        ApiError::new("network_error", format!("请求 Lume 服务失败：{error}"))
    }
}

pub fn resolve_base_url() -> String {
    if let Ok(value) = std::env::var("LUME_API_BASE") {
        let trimmed = value.trim().trim_end_matches('/');
        if !trimmed.is_empty() {
            return trimmed.to_owned();
        }
    }
    #[cfg(target_os = "android")]
    {
        // Android 模拟器的 10.0.2.2 指向宿主机 loopback。
        format!("http://10.0.2.2:{DEFAULT_PORT}")
    }
    #[cfg(not(target_os = "android"))]
    {
        format!("http://127.0.0.1:{DEFAULT_PORT}")
    }
}

#[derive(Clone)]
pub struct ApiClient {
    base_url: String,
    http: Client,
}

impl ApiClient {
    pub fn new(base_url: String) -> Self {
        let http = Client::builder()
            .timeout(Duration::from_secs(15))
            .connect_timeout(Duration::from_secs(5))
            .user_agent(concat!("Lume/", env!("CARGO_PKG_VERSION")))
            .build()
            .expect("failed to build HTTP client");
        Self { base_url, http }
    }

    pub fn base_url(&self) -> &str {
        &self.base_url
    }

    fn status_error(status: StatusCode, value: Value) -> ApiError {
        if value.is_object() {
            let mut error = ApiError::from_server(value);
            if status == StatusCode::UNAUTHORIZED && error.code == "internal_error" {
                error.code = "unauthorized".to_owned();
            }
            return error;
        }
        ApiError::new(
            "http_error",
            format!("服务返回异常状态（HTTP {}）", status.as_u16()),
        )
    }

    async fn send<T: DeserializeOwned>(
        &self,
        builder: reqwest::RequestBuilder,
    ) -> Result<T, ApiError> {
        let response = builder.send().await.map_err(transport_error)?;

        let status = response.status();
        let text = response.text().await.unwrap_or_default();
        let value: Value = serde_json::from_str(&text).unwrap_or(Value::Null);

        if !status.is_success() {
            return Err(Self::status_error(status, value));
        }

        serde_json::from_value::<T>(value).map_err(|error| {
            ApiError::new(
                "invalid_response",
                format!("服务响应格式不符合预期：{error}"),
            )
        })
    }

    async fn request<T: DeserializeOwned>(
        &self,
        method: Method,
        path: &str,
        token: Option<&str>,
        body: Option<&Value>,
    ) -> Result<T, ApiError> {
        let url = format!("{}{}", self.base_url, path);
        let mut builder = self
            .http
            .request(method, &url)
            .header("accept", "application/json");
        if let Some(token) = token {
            builder = builder.bearer_auth(token);
        }
        if let Some(body) = body {
            builder = builder.json(body);
        }
        self.send(builder).await
    }

    async fn upload_media<T: DeserializeOwned>(
        &self,
        path: &str,
        token: &str,
        content_type: Option<&str>,
        data_base64: &str,
    ) -> Result<T, ApiError> {
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(data_base64.trim())
            .map_err(|_| ApiError::new("invalid_media", "图片数据无法解析"))?;
        let declared = content_type
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .unwrap_or("image/png");
        let (mime, file_name) = match declared {
            "image/jpeg" | "image/jpg" => ("image/jpeg", "image.jpg"),
            "image/webp" => ("image/webp", "image.webp"),
            _ => ("image/png", "image.png"),
        };
        let part = reqwest::multipart::Part::bytes(bytes)
            .file_name(file_name)
            .mime_str(mime)
            .map_err(|_| ApiError::new("invalid_media", "图片类型无效"))?;
        let form = reqwest::multipart::Form::new().part("file", part);
        let url = format!("{}{}", self.base_url, path);
        let builder = self
            .http
            .post(&url)
            .header("accept", "application/json")
            .bearer_auth(token)
            .multipart(form);
        self.send(builder).await
    }

    async fn fetch_media(&self, path: &str, token: &str) -> Result<DownloadedMedia, ApiError> {
        let url = format!("{}{}", self.base_url, path);
        let response = self
            .http
            .get(&url)
            .bearer_auth(token)
            .send()
            .await
            .map_err(transport_error)?;
        let status = response.status();
        if !status.is_success() {
            let text = response.text().await.unwrap_or_default();
            let value: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
            return Err(Self::status_error(status, value));
        }
        let content_type = response
            .headers()
            .get("content-type")
            .and_then(|value| value.to_str().ok())
            .unwrap_or("application/octet-stream")
            .to_owned();
        let bytes = response.bytes().await.map_err(transport_error)?;
        Ok(DownloadedMedia {
            content_type,
            data_base64: base64::engine::general_purpose::STANDARD.encode(bytes),
        })
    }
}

// ---------------------------------------------------------------------------
// 数据模型（与 server/src/index.ts 的 camelCase 字段一致）
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct User {
    pub id: String,
    pub username: String,
    pub display_name: String,
    #[serde(default)]
    pub bio: String,
    pub created_at: i64,
    #[serde(default)]
    pub avatar_updated_at: i64,
    #[serde(default)]
    pub is_admin: bool,
    #[serde(default)]
    pub dm_restricted_until: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthSettings {
    pub allow_stranger_dm: bool,
    pub friend_request_policy: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PresenceSettings {
    pub status: String,
    pub voice_visible: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MeResponse {
    pub user: User,
    pub settings: AuthSettings,
    #[serde(default)]
    pub presence: Option<PresenceSettings>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthResponse {
    pub token: String,
    pub user: User,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Group {
    pub id: String,
    pub name: String,
    pub description: String,
    pub visibility: String,
    pub owner_id: String,
    pub role: String,
    pub member_count: i64,
    pub created_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub channel_count: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub joined_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_active_at: Option<i64>,
    #[serde(default)]
    pub retention_days: Option<i64>,
    #[serde(default)]
    pub dissolve_at: Option<i64>,
    #[serde(default)]
    pub dissolve_revoked: bool,
    #[serde(default)]
    pub can_revoke_dissolve: Option<bool>,
    #[serde(default)]
    pub icon_updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Channel {
    pub id: String,
    pub name: String,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Member {
    pub id: String,
    pub username: String,
    pub display_name: String,
    #[serde(default)]
    pub avatar_updated_at: i64,
    pub role: String,
    pub joined_at: i64,
    #[serde(default)]
    pub in_voice: bool,
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub muted_until: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MuteMemberResponse {
    #[serde(default)]
    muted_until: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModerationUser {
    pub id: String,
    pub username: String,
    pub display_name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReportMessagePreview {
    pub id: String,
    #[serde(default)]
    pub content: Option<String>,
    #[serde(default)]
    pub created_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GroupReport {
    pub id: String,
    pub category: String,
    pub detail: String,
    pub status: String,
    #[serde(default)]
    pub decision: Option<String>,
    #[serde(default)]
    pub decision_note: String,
    pub created_at: i64,
    #[serde(default)]
    pub resolved_at: Option<i64>,
    #[serde(default)]
    pub resolved_by: Option<String>,
    pub reporter: ModerationUser,
    pub target: ModerationUser,
    #[serde(default)]
    pub message: Option<ReportMessagePreview>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModerationLogEntry {
    pub id: String,
    #[serde(default)]
    pub report_id: Option<String>,
    pub action: String,
    #[serde(default)]
    pub note: String,
    #[serde(default)]
    pub duration_seconds: Option<i64>,
    pub created_at: i64,
    pub actor: ModerationUser,
    #[serde(default)]
    pub target: Option<ModerationUser>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GroupModeration {
    #[serde(default)]
    pub reports: Vec<GroupReport>,
    #[serde(default)]
    pub log: Vec<ModerationLogEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReportCreated {
    pub id: String,
    pub group_id: String,
    pub target_user_id: String,
    #[serde(default)]
    pub message_id: Option<String>,
    pub category: String,
    pub detail: String,
    pub status: String,
    pub created_at: i64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReportResponse {
    report: ReportCreated,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ResolveReportResponse {
    #[serde(default)]
    muted_until: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GroupEvent {
    pub id: String,
    pub channel_id: String,
    pub content: String,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GroupDetail {
    pub group: Group,
    pub channels: Vec<Channel>,
    pub members: Vec<Member>,
    pub events: Vec<GroupEvent>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DissolveResult {
    #[serde(default)]
    pub dissolve_at: Option<i64>,
    #[serde(default)]
    pub dissolve_revoked: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchGroup {
    pub id: String,
    pub name: String,
    pub description: String,
    pub member_count: i64,
    pub joined: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Invite {
    pub id: String,
    pub code: String,
    pub url: String,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JoinResult {
    pub already_member: bool,
    pub group: Group,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RtcToken {
    pub app_id: String,
    pub channel_name: String,
    pub user_account: String,
    pub token: String,
    pub issued_at: i64,
    pub expires_at: i64,
    pub ttl_seconds: i64,
    pub lease_id: String,
    #[serde(default)]
    pub replaced: bool,
    #[serde(default)]
    pub left_channel_id: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceState {
    pub active: bool,
    #[serde(default)]
    pub reason: Option<String>,
    #[serde(default)]
    pub channel_id: Option<String>,
    #[serde(default)]
    pub lease_id: Option<String>,
    #[serde(default)]
    pub expires_at: Option<i64>,
}

#[derive(Debug, Deserialize)]
struct RtcTokenResponse {
    rtc: RtcToken,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageAuthor {
    pub id: String,
    pub username: String,
    pub display_name: String,
    #[serde(default)]
    pub avatar_updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplyTo {
    pub id: String,
    #[serde(default)]
    pub expired: bool,
    #[serde(default)]
    pub author_name: Option<String>,
    #[serde(default)]
    pub preview: Option<String>,
    #[serde(default)]
    pub created_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentInfo {
    pub id: String,
    pub file_name: String,
    pub content_type: String,
    pub size_bytes: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatMessage {
    pub id: String,
    pub channel_id: String,
    pub group_id: String,
    pub kind: String,
    #[serde(default)]
    pub content: Option<String>,
    #[serde(default)]
    pub system: Option<Value>,
    #[serde(default)]
    pub author: Option<MessageAuthor>,
    #[serde(default)]
    pub reply_to: Option<ReplyTo>,
    #[serde(default)]
    pub attachments: Vec<AttachmentInfo>,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessagePage {
    pub messages: Vec<ChatMessage>,
    #[serde(default)]
    pub next_cursor: Option<String>,
    #[serde(default)]
    pub has_more: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppConfig {
    pub message_max_bytes: i64,
    pub message_max_chars: i64,
    pub retention_options: Vec<i64>,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ListMessagesQuery {
    #[serde(default)]
    pub q: Option<String>,
    #[serde(default)]
    pub author_id: Option<String>,
    #[serde(default)]
    pub from: Option<i64>,
    #[serde(default)]
    pub to: Option<i64>,
    #[serde(default)]
    pub before: Option<String>,
    #[serde(default)]
    pub after: Option<String>,
    #[serde(default)]
    pub limit: Option<i64>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentInput {
    pub file_name: String,
    #[serde(default)]
    pub content_type: Option<String>,
    pub data_base64: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadedAttachment {
    pub file_name: String,
    pub content_type: String,
    pub data_base64: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadedMedia {
    pub content_type: String,
    pub data_base64: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PublicGroup {
    pub id: String,
    pub name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PublicUser {
    pub id: String,
    pub username: String,
    pub display_name: String,
    #[serde(default)]
    pub bio: String,
    #[serde(default)]
    pub avatar_updated_at: i64,
    #[serde(default)]
    pub public_groups: Vec<PublicGroup>,
    #[serde(default)]
    pub in_voice: bool,
    #[serde(default)]
    pub status: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchUser {
    pub id: String,
    pub username: String,
    pub display_name: String,
    #[serde(default)]
    pub bio: String,
    #[serde(default)]
    pub public_groups: Vec<PublicGroup>,
    #[serde(default)]
    pub in_voice: bool,
    pub relation: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UserProfile {
    pub id: String,
    pub username: String,
    pub display_name: String,
    #[serde(default)]
    pub bio: String,
    #[serde(default)]
    pub avatar_updated_at: i64,
    #[serde(default)]
    pub public_groups: Vec<PublicGroup>,
    #[serde(default)]
    pub in_voice: bool,
    pub relation: String,
    #[serde(default)]
    pub remark: Option<String>,
    #[serde(default)]
    pub group_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FriendEntry {
    pub user: PublicUser,
    #[serde(default)]
    pub remark: Option<String>,
    #[serde(default)]
    pub group_id: Option<String>,
    pub in_voice: bool,
    pub since: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FriendGroup {
    pub id: String,
    pub name: String,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FriendRequestEntry {
    pub id: String,
    pub status: String,
    pub created_at: i64,
    #[serde(default)]
    pub responded_at: Option<i64>,
    pub profile: PublicUser,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RejectedForMe {
    pub request_id: String,
    pub profile: PublicUser,
    pub rejected_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FriendsResponse {
    pub friends: Vec<FriendEntry>,
    pub groups: Vec<FriendGroup>,
    pub incoming: Vec<FriendRequestEntry>,
    pub outgoing: Vec<FriendRequestEntry>,
    pub rejected_for_me: Vec<RejectedForMe>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FriendUpdateResult {
    #[serde(default)]
    pub remark: Option<String>,
    #[serde(default)]
    pub group_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DmLastMessage {
    pub id: String,
    pub sender_id: String,
    pub content: String,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DmThread {
    pub id: String,
    pub peer: PublicUser,
    pub is_friend: bool,
    #[serde(default)]
    pub remark: Option<String>,
    pub stranger: bool,
    pub last_message: DmLastMessage,
    pub last_message_at: i64,
    pub unread_count: i64,
    #[serde(default)]
    pub peer_read_at: Option<i64>,
    #[serde(default)]
    pub blocked_by_me: bool,
    #[serde(default)]
    pub blocked_me: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelActivityMessage {
    pub id: String,
    pub group_id: String,
    pub group_name: String,
    pub channel_id: String,
    pub channel_name: String,
    pub author_id: String,
    pub author_name: String,
    pub content: String,
    pub has_attachment: bool,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelActivityResponse {
    pub cursor: i64,
    #[serde(default)]
    pub messages: Vec<ChannelActivityMessage>,
    #[serde(default)]
    pub voice_invites: Vec<VoiceInvite>,
    #[serde(default)]
    pub dm_notices: Vec<DmNotice>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceInvite {
    pub id: String,
    pub group_id: String,
    pub group_name: String,
    pub channel_id: String,
    pub channel_name: String,
    pub from_user_id: String,
    pub from_user_name: String,
    pub created_at: i64,
    pub expires_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceInviteEnvelope {
    pub invite: VoiceInvite,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceInviteAccepted {
    pub group_id: String,
    pub group_name: String,
    pub channel_id: String,
    pub channel_name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DmMessage {
    pub id: String,
    pub sender_id: String,
    pub content: String,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DmMessagePage {
    pub messages: Vec<DmMessage>,
    #[serde(default)]
    pub next_cursor: Option<String>,
    pub has_more: bool,
    pub peer: PublicUser,
    pub is_friend: bool,
    pub stranger: bool,
    #[serde(default)]
    pub peer_read_at: Option<i64>,
    #[serde(default)]
    pub blocked_by_me: bool,
    #[serde(default)]
    pub blocked_me: bool,
    #[serde(default)]
    pub my_restricted_until: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DmReadResult {
    pub ok: bool,
    #[serde(default)]
    pub last_read_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DmBlockResult {
    pub blocked: bool,
    #[serde(default)]
    pub blocked_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DmReportSubmitResult {
    pub id: String,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DmNotice {
    pub id: String,
    pub kind: String,
    pub content: String,
    pub created_at: i64,
    #[serde(default)]
    pub read_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AdminDmReport {
    pub id: String,
    pub thread_id: String,
    pub reporter_id: String,
    pub reported_id: String,
    #[serde(default)]
    pub reporter: Option<PublicUser>,
    #[serde(default)]
    pub reported: Option<PublicUser>,
    #[serde(default)]
    pub message_id: Option<String>,
    pub category: String,
    #[serde(default)]
    pub note: String,
    pub created_at: i64,
    pub status: String,
    #[serde(default)]
    pub resolved_at: Option<i64>,
    #[serde(default)]
    pub resolved_by: Option<String>,
    #[serde(default)]
    pub resolution: Option<String>,
    #[serde(default)]
    pub resolution_note: String,
    #[serde(default)]
    pub reported_restricted_until: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DmReportFlagUser {
    pub user: PublicUser,
    pub open_count: i64,
    pub latest_report_at: i64,
    pub restricted_until: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AdminDmReportSummary {
    pub open_reports: i64,
    pub resolved_reports: i64,
    pub threshold: i64,
    #[serde(default)]
    pub flagged_users: Vec<DmReportFlagUser>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AdminDmReportsResponse {
    pub summary: AdminDmReportSummary,
    #[serde(default)]
    pub reports: Vec<AdminDmReport>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DmResolveResult {
    pub ok: bool,
    pub resolution: String,
    #[serde(default)]
    pub restricted_until: Option<i64>,
}

#[derive(Debug, Deserialize)]
struct DmNoticesResponse {
    notices: Vec<DmNotice>,
}

#[derive(Debug, Deserialize)]
struct MessageResponse {
    message: ChatMessage,
}

#[derive(Debug, Deserialize)]
struct UserSearchResponse {
    users: Vec<SearchUser>,
}

#[derive(Debug, Deserialize)]
struct UserProfileResponse {
    profile: UserProfile,
}

#[derive(Debug, Deserialize)]
struct FriendRequestResponse {
    request: FriendRequestEntry,
}

#[derive(Debug, Deserialize)]
struct FriendGroupResponse {
    group: FriendGroup,
}

#[derive(Debug, Deserialize)]
struct DmThreadsResponse {
    threads: Vec<DmThread>,
}

#[derive(Debug, Deserialize)]
struct DmSendResponse {
    message: DmMessage,
}

#[derive(Debug, Deserialize)]
struct SettingsResponse {
    settings: AuthSettings,
}

#[derive(Debug, Deserialize)]
struct PresenceResponse {
    presence: PresenceSettings,
}

#[derive(Debug, Deserialize)]
struct GroupsResponse {
    groups: Vec<Group>,
}

#[derive(Debug, Deserialize)]
struct SearchResponse {
    groups: Vec<SearchGroup>,
}

#[derive(Debug, Deserialize)]
struct GroupResponse {
    group: Group,
}

#[derive(Debug, Deserialize)]
struct ChannelResponse {
    channel: Channel,
}

#[derive(Debug, Deserialize)]
struct InviteResponse {
    invite: Invite,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct RegisterPayload<'a> {
    username: &'a str,
    password: &'a str,
    display_name: &'a str,
}

#[derive(Debug, Serialize)]
struct LoginPayload<'a> {
    username: &'a str,
    password: &'a str,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct CreateGroupPayload<'a> {
    name: &'a str,
    description: &'a str,
    visibility: &'a str,
    retention_days: Option<i64>,
}

// ---------------------------------------------------------------------------
// API 调用
// ---------------------------------------------------------------------------

fn to_value<T: Serialize>(value: &T) -> Value {
    serde_json::to_value(value).unwrap_or(Value::Null)
}

impl ApiClient {
    pub async fn health(&self) -> Result<Value, ApiError> {
        self.request::<Value>(Method::GET, "/api/health", None, None)
            .await
    }

    pub async fn register(
        &self,
        username: &str,
        password: &str,
        display_name: &str,
    ) -> Result<AuthResponse, ApiError> {
        let payload = to_value(&RegisterPayload {
            username,
            password,
            display_name,
        });
        self.request(Method::POST, "/api/auth/register", None, Some(&payload))
            .await
    }

    pub async fn login(&self, username: &str, password: &str) -> Result<AuthResponse, ApiError> {
        let payload = to_value(&LoginPayload { username, password });
        self.request(Method::POST, "/api/auth/login", None, Some(&payload))
            .await
    }

    pub async fn logout(&self, token: &str) -> Result<(), ApiError> {
        let _: Value = self
            .request(Method::POST, "/api/auth/logout", Some(token), None)
            .await?;
        Ok(())
    }

    pub async fn delete_account(&self, token: &str, password: &str) -> Result<(), ApiError> {
        let payload = serde_json::json!({ "password": password });
        let _: Value = self
            .request(Method::DELETE, "/api/auth/me", Some(token), Some(&payload))
            .await?;
        Ok(())
    }

    pub async fn me(&self, token: &str) -> Result<MeResponse, ApiError> {
        self.request(Method::GET, "/api/auth/me", Some(token), None)
            .await
    }

    pub async fn list_groups(&self, token: &str) -> Result<Vec<Group>, ApiError> {
        let response: GroupsResponse = self
            .request(Method::GET, "/api/groups", Some(token), None)
            .await?;
        Ok(response.groups)
    }

    pub async fn create_group(
        &self,
        token: &str,
        name: &str,
        description: &str,
        visibility: &str,
        retention_days: Option<i64>,
    ) -> Result<Group, ApiError> {
        let payload = to_value(&CreateGroupPayload {
            name,
            description,
            visibility,
            retention_days,
        });
        let response: GroupResponse = self
            .request(Method::POST, "/api/groups", Some(token), Some(&payload))
            .await?;
        Ok(response.group)
    }

    pub async fn search_groups(&self, token: &str, query: &str) -> Result<Vec<SearchGroup>, ApiError> {
        let path = format!("/api/groups/search?q={}", url_encode(query));
        let response: SearchResponse = self
            .request(Method::GET, &path, Some(token), None)
            .await?;
        Ok(response.groups)
    }

    pub async fn get_group(&self, token: &str, group_id: &str) -> Result<GroupDetail, ApiError> {
        self.request(
            Method::GET,
            &format!("/api/groups/{}", url_encode(group_id)),
            Some(token),
            None,
        )
        .await
    }

    pub async fn schedule_dissolution(
        &self,
        token: &str,
        group_id: &str,
        duration_seconds: i64,
    ) -> Result<DissolveResult, ApiError> {
        let payload = serde_json::json!({ "durationSeconds": duration_seconds });
        self.request(
            Method::POST,
            &format!("/api/groups/{}/dissolve", url_encode(group_id)),
            Some(token),
            Some(&payload),
        )
        .await
    }

    pub async fn cancel_dissolution(
        &self,
        token: &str,
        group_id: &str,
    ) -> Result<DissolveResult, ApiError> {
        self.request(
            Method::POST,
            &format!("/api/groups/{}/dissolve/cancel", url_encode(group_id)),
            Some(token),
            None,
        )
        .await
    }

    pub async fn export_group_archive(
        &self,
        token: &str,
        group_id: &str,
    ) -> Result<Value, ApiError> {
        self.request(
            Method::GET,
            &format!("/api/groups/{}/archive", url_encode(group_id)),
            Some(token),
            None,
        )
        .await
    }

    pub async fn create_channel(
        &self,
        token: &str,
        group_id: &str,
        name: &str,
    ) -> Result<Channel, ApiError> {
        let payload = serde_json::json!({ "name": name });
        let response: ChannelResponse = self
            .request(
                Method::POST,
                &format!("/api/groups/{}/channels", url_encode(group_id)),
                Some(token),
                Some(&payload),
            )
            .await?;
        Ok(response.channel)
    }

    pub async fn create_invite(&self, token: &str, group_id: &str) -> Result<Invite, ApiError> {
        let response: InviteResponse = self
            .request(
                Method::POST,
                &format!("/api/groups/{}/invites", url_encode(group_id)),
                Some(token),
                None,
            )
            .await?;
        Ok(response.invite)
    }

    pub async fn redeem_invite(&self, token: &str, code: &str) -> Result<JoinResult, ApiError> {
        self.request(
            Method::POST,
            &format!("/api/invites/{}/redeem", url_encode(code)),
            Some(token),
            None,
        )
        .await
    }

    pub async fn join_public(&self, token: &str, group_id: &str) -> Result<JoinResult, ApiError> {
        self.request(
            Method::POST,
            &format!("/api/groups/{}/join", url_encode(group_id)),
            Some(token),
            None,
        )
        .await
    }

    pub async fn leave_group(&self, token: &str, group_id: &str) -> Result<(), ApiError> {
        let _: Value = self
            .request(
                Method::POST,
                &format!("/api/groups/{}/leave", url_encode(group_id)),
                Some(token),
                None,
            )
            .await?;
        Ok(())
    }

    pub async fn transfer_ownership(
        &self,
        token: &str,
        group_id: &str,
        user_id: &str,
    ) -> Result<(), ApiError> {
        let payload = serde_json::json!({ "userId": user_id });
        let _: Value = self
            .request(
                Method::POST,
                &format!("/api/groups/{}/transfer", url_encode(group_id)),
                Some(token),
                Some(&payload),
            )
            .await?;
        Ok(())
    }

    pub async fn remove_member(
        &self,
        token: &str,
        group_id: &str,
        user_id: &str,
    ) -> Result<(), ApiError> {
        let _: Value = self
            .request(
                Method::DELETE,
                &format!(
                    "/api/groups/{}/members/{}",
                    url_encode(group_id),
                    url_encode(user_id)
                ),
                Some(token),
                None,
            )
            .await?;
        Ok(())
    }

    pub async fn set_member_role(
        &self,
        token: &str,
        group_id: &str,
        user_id: &str,
        role: &str,
    ) -> Result<(), ApiError> {
        let payload = serde_json::json!({ "role": role });
        let _: Value = self
            .request(
                Method::POST,
                &format!(
                    "/api/groups/{}/members/{}/role",
                    url_encode(group_id),
                    url_encode(user_id)
                ),
                Some(token),
                Some(&payload),
            )
            .await?;
        Ok(())
    }

    pub async fn mute_member(
        &self,
        token: &str,
        group_id: &str,
        user_id: &str,
        duration_seconds: i64,
    ) -> Result<Option<i64>, ApiError> {
        let payload = serde_json::json!({ "durationSeconds": duration_seconds });
        let response: MuteMemberResponse = self
            .request(
                Method::POST,
                &format!(
                    "/api/groups/{}/members/{}/mute",
                    url_encode(group_id),
                    url_encode(user_id)
                ),
                Some(token),
                Some(&payload),
            )
            .await?;
        Ok(response.muted_until)
    }

    pub async fn unmute_member(
        &self,
        token: &str,
        group_id: &str,
        user_id: &str,
    ) -> Result<(), ApiError> {
        let _: Value = self
            .request(
                Method::DELETE,
                &format!(
                    "/api/groups/{}/members/{}/mute",
                    url_encode(group_id),
                    url_encode(user_id)
                ),
                Some(token),
                None,
            )
            .await?;
        Ok(())
    }

    pub async fn create_report(
        &self,
        token: &str,
        group_id: &str,
        target_user_id: &str,
        category: &str,
        detail: &str,
        message_id: Option<&str>,
    ) -> Result<ReportCreated, ApiError> {
        let mut payload = serde_json::json!({
            "targetUserId": target_user_id,
            "category": category,
            "detail": detail,
        });
        if let Some(message_id) = message_id {
            payload["messageId"] = serde_json::json!(message_id);
        }
        let response: ReportResponse = self
            .request(
                Method::POST,
                &format!("/api/groups/{}/reports", url_encode(group_id)),
                Some(token),
                Some(&payload),
            )
            .await?;
        Ok(response.report)
    }

    pub async fn group_moderation(
        &self,
        token: &str,
        group_id: &str,
    ) -> Result<GroupModeration, ApiError> {
        self.request(
            Method::GET,
            &format!("/api/groups/{}/moderation", url_encode(group_id)),
            Some(token),
            None,
        )
        .await
    }

    pub async fn resolve_report(
        &self,
        token: &str,
        group_id: &str,
        report_id: &str,
        decision: &str,
        note: &str,
        duration_seconds: Option<i64>,
    ) -> Result<Option<i64>, ApiError> {
        let mut payload = serde_json::json!({ "decision": decision, "note": note });
        if let Some(duration_seconds) = duration_seconds {
            payload["durationSeconds"] = serde_json::json!(duration_seconds);
        }
        let response: ResolveReportResponse = self
            .request(
                Method::POST,
                &format!(
                    "/api/groups/{}/reports/{}/resolve",
                    url_encode(group_id),
                    url_encode(report_id)
                ),
                Some(token),
                Some(&payload),
            )
            .await?;
        Ok(response.muted_until)
    }

    pub async fn add_moderation_note(
        &self,
        token: &str,
        group_id: &str,
        target_user_id: &str,
        note: &str,
    ) -> Result<(), ApiError> {
        let payload = serde_json::json!({
            "targetUserId": target_user_id,
            "note": note,
        });
        let _: Value = self
            .request(
                Method::POST,
                &format!("/api/groups/{}/moderation-notes", url_encode(group_id)),
                Some(token),
                Some(&payload),
            )
            .await?;
        Ok(())
    }

    pub async fn create_rtc_token(
        &self,
        token: &str,
        channel_id: &str,
    ) -> Result<RtcToken, ApiError> {
        let response: RtcTokenResponse = self
            .request(
                Method::POST,
                &format!("/api/channels/{}/token", url_encode(channel_id)),
                Some(token),
                None,
            )
            .await?;
        Ok(response.rtc)
    }

    pub async fn voice_state(
        &self,
        token: &str,
        channel_id: &str,
        lease_id: &str,
    ) -> Result<VoiceState, ApiError> {
        self.request(
            Method::GET,
            &format!(
                "/api/channels/{}/voice/state?leaseId={}",
                url_encode(channel_id),
                url_encode(lease_id)
            ),
            Some(token),
            None,
        )
        .await
    }

    pub async fn voice_leave(
        &self,
        token: &str,
        channel_id: &str,
        lease_id: &str,
    ) -> Result<(), ApiError> {
        let body = serde_json::json!({ "leaseId": lease_id });
        let _: Value = self
            .request(
                Method::POST,
                &format!("/api/channels/{}/voice/leave", url_encode(channel_id)),
                Some(token),
                Some(&body),
            )
            .await?;
        Ok(())
    }

    pub async fn get_config(&self) -> Result<AppConfig, ApiError> {
        self.request(Method::GET, "/api/config", None, None).await
    }

    pub async fn set_group_retention(
        &self,
        token: &str,
        group_id: &str,
        retention_days: Option<i64>,
    ) -> Result<Group, ApiError> {
        let payload = serde_json::json!({ "retentionDays": retention_days });
        let response: GroupResponse = self
            .request(
                Method::POST,
                &format!("/api/groups/{}/retention", url_encode(group_id)),
                Some(token),
                Some(&payload),
            )
            .await?;
        Ok(response.group)
    }

    pub async fn list_messages(
        &self,
        token: &str,
        channel_id: &str,
        query: &ListMessagesQuery,
    ) -> Result<MessagePage, ApiError> {
        let mut params: Vec<String> = Vec::new();
        if let Some(q) = query.q.as_deref().map(str::trim).filter(|q| !q.is_empty()) {
            params.push(format!("q={}", url_encode(q)));
        }
        if let Some(author) = query
            .author_id
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
        {
            params.push(format!("authorId={}", url_encode(author)));
        }
        if let Some(from) = query.from {
            params.push(format!("from={from}"));
        }
        if let Some(to) = query.to {
            params.push(format!("to={to}"));
        }
        if let Some(before) = query
            .before
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
        {
            params.push(format!("before={}", url_encode(before)));
        }
        if let Some(after) = query
            .after
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
        {
            params.push(format!("after={}", url_encode(after)));
        }
        if let Some(limit) = query.limit {
            params.push(format!("limit={limit}"));
        }
        let path = if params.is_empty() {
            format!("/api/channels/{}/messages", url_encode(channel_id))
        } else {
            format!(
                "/api/channels/{}/messages?{}",
                url_encode(channel_id),
                params.join("&")
            )
        };
        self.request(Method::GET, &path, Some(token), None).await
    }

    pub async fn send_chat_message(
        &self,
        token: &str,
        channel_id: &str,
        content: &str,
        reply_to_id: Option<&str>,
        attachments: &[AttachmentInput],
    ) -> Result<ChatMessage, ApiError> {
        let url = format!(
            "{}/api/channels/{}/messages",
            self.base_url,
            url_encode(channel_id)
        );
        let mut builder = self
            .http
            .post(&url)
            .header("accept", "application/json")
            .bearer_auth(token);
        if attachments.is_empty() {
            let mut payload = serde_json::json!({ "content": content });
            if let Some(reply) = reply_to_id.filter(|value| !value.is_empty()) {
                payload["replyToId"] = Value::String(reply.to_owned());
            }
            builder = builder.json(&payload);
        } else {
            let mut form = reqwest::multipart::Form::new().text("content", content.to_owned());
            if let Some(reply) = reply_to_id.filter(|value| !value.is_empty()) {
                form = form.text("replyToId", reply.to_owned());
            }
            for attachment in attachments {
                let bytes = base64::engine::general_purpose::STANDARD
                    .decode(attachment.data_base64.trim())
                    .map_err(|_| ApiError::new("invalid_attachment", "附件数据无法解析"))?;
                let content_type = attachment
                    .content_type
                    .as_deref()
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                    .unwrap_or("application/octet-stream");
                let part = reqwest::multipart::Part::bytes(bytes)
                    .file_name(attachment.file_name.clone())
                    .mime_str(content_type)
                    .map_err(|_| ApiError::new("invalid_attachment", "附件类型无效"))?;
                form = form.part("files", part);
            }
            builder = builder.multipart(form);
        }
        let response: MessageResponse = self.send(builder).await?;
        Ok(response.message)
    }

    pub async fn download_attachment(
        &self,
        token: &str,
        attachment_id: &str,
        file_name: &str,
    ) -> Result<DownloadedAttachment, ApiError> {
        let url = format!(
            "{}/api/attachments/{}",
            self.base_url,
            url_encode(attachment_id)
        );
        let response = self
            .http
            .get(&url)
            .bearer_auth(token)
            .send()
            .await
            .map_err(transport_error)?;
        let status = response.status();
        if !status.is_success() {
            let text = response.text().await.unwrap_or_default();
            let value: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
            return Err(Self::status_error(status, value));
        }
        let content_type = response
            .headers()
            .get("content-type")
            .and_then(|value| value.to_str().ok())
            .unwrap_or("application/octet-stream")
            .to_owned();
        let bytes = response.bytes().await.map_err(transport_error)?;
        Ok(DownloadedAttachment {
            file_name: file_name.to_owned(),
            content_type,
            data_base64: base64::engine::general_purpose::STANDARD.encode(bytes),
        })
    }

    pub async fn update_profile(
        &self,
        token: &str,
        display_name: Option<&str>,
        bio: Option<&str>,
    ) -> Result<MeResponse, ApiError> {
        let mut map = Map::new();
        if let Some(value) = display_name {
            map.insert("displayName".to_owned(), Value::String(value.to_owned()));
        }
        if let Some(value) = bio {
            map.insert("bio".to_owned(), Value::String(value.to_owned()));
        }
        let body = Value::Object(map);
        self.request(Method::PATCH, "/api/auth/me", Some(token), Some(&body))
            .await
    }

    pub async fn upload_avatar(
        &self,
        token: &str,
        content_type: Option<&str>,
        data_base64: &str,
    ) -> Result<MeResponse, ApiError> {
        self.upload_media("/api/auth/me/avatar", token, content_type, data_base64)
            .await
    }

    pub async fn delete_avatar(&self, token: &str) -> Result<MeResponse, ApiError> {
        self.request::<MeResponse>(Method::DELETE, "/api/auth/me/avatar", Some(token), None)
            .await
    }

    pub async fn get_user_avatar(
        &self,
        token: &str,
        user_id: &str,
    ) -> Result<DownloadedMedia, ApiError> {
        self.fetch_media(
            &format!("/api/users/{}/avatar", url_encode(user_id)),
            token,
        )
        .await
    }

    pub async fn upload_group_icon(
        &self,
        token: &str,
        group_id: &str,
        content_type: Option<&str>,
        data_base64: &str,
    ) -> Result<GroupDetail, ApiError> {
        let response: GroupDetail = self
            .upload_media(
                &format!("/api/groups/{}/icon", url_encode(group_id)),
                token,
                content_type,
                data_base64,
            )
            .await?;
        Ok(response)
    }

    pub async fn delete_group_icon(
        &self,
        token: &str,
        group_id: &str,
    ) -> Result<GroupDetail, ApiError> {
        let response: GroupDetail = self
            .request(
                Method::DELETE,
                &format!("/api/groups/{}/icon", url_encode(group_id)),
                Some(token),
                None,
            )
            .await?;
        Ok(response)
    }

    pub async fn get_group_icon(
        &self,
        token: &str,
        group_id: &str,
    ) -> Result<DownloadedMedia, ApiError> {
        self.fetch_media(
            &format!("/api/groups/{}/icon", url_encode(group_id)),
            token,
        )
        .await
    }

    pub async fn update_settings(
        &self,
        token: &str,
        allow_stranger_dm: Option<bool>,
        friend_request_policy: Option<&str>,
    ) -> Result<AuthSettings, ApiError> {
        let mut map = Map::new();
        if let Some(value) = allow_stranger_dm {
            map.insert("allowStrangerDm".to_owned(), Value::Bool(value));
        }
        if let Some(value) = friend_request_policy {
            map.insert(
                "friendRequestPolicy".to_owned(),
                Value::String(value.to_owned()),
            );
        }
        let body = Value::Object(map);
        let response: SettingsResponse = self
            .request(
                Method::PATCH,
                "/api/auth/me/settings",
                Some(token),
                Some(&body),
            )
            .await?;
        Ok(response.settings)
    }

    pub async fn get_presence(&self, token: &str) -> Result<PresenceSettings, ApiError> {
        let response: PresenceResponse = self
            .request(Method::GET, "/api/auth/presence", Some(token), None)
            .await?;
        Ok(response.presence)
    }

    pub async fn update_presence(
        &self,
        token: &str,
        status: Option<&str>,
        voice_visible: Option<bool>,
        heartbeat: bool,
    ) -> Result<PresenceSettings, ApiError> {
        let mut map = Map::new();
        if let Some(value) = status {
            map.insert("status".to_owned(), Value::String(value.to_owned()));
        }
        if let Some(value) = voice_visible {
            map.insert("voiceVisible".to_owned(), Value::Bool(value));
        }
        if heartbeat {
            map.insert("heartbeat".to_owned(), Value::Bool(true));
        }
        let body = Value::Object(map);
        let response: PresenceResponse = self
            .request(
                Method::PUT,
                "/api/auth/presence",
                Some(token),
                Some(&body),
            )
            .await?;
        Ok(response.presence)
    }

    pub async fn search_users(&self, token: &str, query: &str) -> Result<Vec<SearchUser>, ApiError> {
        let response: UserSearchResponse = self
            .request(
                Method::GET,
                &format!("/api/users/search?q={}", url_encode(query)),
                Some(token),
                None,
            )
            .await?;
        Ok(response.users)
    }

    pub async fn get_user(&self, token: &str, user_id: &str) -> Result<UserProfile, ApiError> {
        let response: UserProfileResponse = self
            .request(
                Method::GET,
                &format!("/api/users/{}", url_encode(user_id)),
                Some(token),
                None,
            )
            .await?;
        Ok(response.profile)
    }

    pub async fn list_friends(&self, token: &str) -> Result<FriendsResponse, ApiError> {
        self.request(Method::GET, "/api/friends", Some(token), None)
            .await
    }

    pub async fn create_friend_request(
        &self,
        token: &str,
        user_id: &str,
    ) -> Result<FriendRequestEntry, ApiError> {
        let body = serde_json::json!({ "userId": user_id });
        let response: FriendRequestResponse = self
            .request(
                Method::POST,
                "/api/friends/requests",
                Some(token),
                Some(&body),
            )
            .await?;
        Ok(response.request)
    }

    pub async fn accept_friend_request(&self, token: &str, request_id: &str) -> Result<(), ApiError> {
        let _: Value = self
            .request(
                Method::POST,
                &format!("/api/friends/requests/{}/accept", url_encode(request_id)),
                Some(token),
                None,
            )
            .await?;
        Ok(())
    }

    pub async fn reject_friend_request(&self, token: &str, request_id: &str) -> Result<(), ApiError> {
        let _: Value = self
            .request(
                Method::POST,
                &format!("/api/friends/requests/{}/reject", url_encode(request_id)),
                Some(token),
                None,
            )
            .await?;
        Ok(())
    }

    pub async fn cancel_friend_request(&self, token: &str, request_id: &str) -> Result<(), ApiError> {
        let _: Value = self
            .request(
                Method::DELETE,
                &format!("/api/friends/requests/{}", url_encode(request_id)),
                Some(token),
                None,
            )
            .await?;
        Ok(())
    }

    pub async fn delete_friend(&self, token: &str, friend_id: &str) -> Result<(), ApiError> {
        let _: Value = self
            .request(
                Method::DELETE,
                &format!("/api/friends/{}", url_encode(friend_id)),
                Some(token),
                None,
            )
            .await?;
        Ok(())
    }

    pub async fn delete_rejection(&self, token: &str, applicant_id: &str) -> Result<(), ApiError> {
        let _: Value = self
            .request(
                Method::DELETE,
                &format!("/api/friends/rejections/{}", url_encode(applicant_id)),
                Some(token),
                None,
            )
            .await?;
        Ok(())
    }

    pub async fn update_friend(
        &self,
        token: &str,
        friend_id: &str,
        remark: Option<Option<&str>>,
        group_id: Option<Option<&str>>,
    ) -> Result<FriendUpdateResult, ApiError> {
        let mut map = Map::new();
        if let Some(value) = remark {
            map.insert(
                "remark".to_owned(),
                value.map_or(Value::Null, |text| Value::String(text.to_owned())),
            );
        }
        if let Some(value) = group_id {
            map.insert(
                "groupId".to_owned(),
                value.map_or(Value::Null, |text| Value::String(text.to_owned())),
            );
        }
        let body = Value::Object(map);
        self.request(
            Method::PATCH,
            &format!("/api/friends/{}", url_encode(friend_id)),
            Some(token),
            Some(&body),
        )
        .await
    }

    pub async fn create_friend_group(&self, token: &str, name: &str) -> Result<FriendGroup, ApiError> {
        let body = serde_json::json!({ "name": name });
        let response: FriendGroupResponse = self
            .request(
                Method::POST,
                "/api/friend-groups",
                Some(token),
                Some(&body),
            )
            .await?;
        Ok(response.group)
    }

    pub async fn update_friend_group(
        &self,
        token: &str,
        group_id: &str,
        name: &str,
    ) -> Result<(), ApiError> {
        let body = serde_json::json!({ "name": name });
        let _: Value = self
            .request(
                Method::PATCH,
                &format!("/api/friend-groups/{}", url_encode(group_id)),
                Some(token),
                Some(&body),
            )
            .await?;
        Ok(())
    }

    pub async fn delete_friend_group(&self, token: &str, group_id: &str) -> Result<(), ApiError> {
        let _: Value = self
            .request(
                Method::DELETE,
                &format!("/api/friend-groups/{}", url_encode(group_id)),
                Some(token),
                None,
            )
            .await?;
        Ok(())
    }

    pub async fn list_dms(&self, token: &str) -> Result<Vec<DmThread>, ApiError> {
        let response: DmThreadsResponse = self
            .request(Method::GET, "/api/dms", Some(token), None)
            .await?;
        Ok(response.threads)
    }

    pub async fn list_dm_messages(
        &self,
        token: &str,
        peer_id: &str,
        before: Option<&str>,
        after: Option<&str>,
        limit: Option<i64>,
    ) -> Result<DmMessagePage, ApiError> {
        let mut params: Vec<String> = Vec::new();
        if let Some(value) = before.filter(|value| !value.is_empty()) {
            params.push(format!("before={}", url_encode(value)));
        }
        if let Some(value) = after.filter(|value| !value.is_empty()) {
            params.push(format!("after={}", url_encode(value)));
        }
        if let Some(value) = limit {
            params.push(format!("limit={value}"));
        }
        let path = if params.is_empty() {
            format!("/api/dms/{}/messages", url_encode(peer_id))
        } else {
            format!(
                "/api/dms/{}/messages?{}",
                url_encode(peer_id),
                params.join("&")
            )
        };
        self.request(Method::GET, &path, Some(token), None).await
    }

    pub async fn send_dm_message(&self, token: &str, peer_id: &str, content: &str) -> Result<DmMessage, ApiError> {
        let body = serde_json::json!({ "content": content });
        let response: DmSendResponse = self
            .request(
                Method::POST,
                &format!("/api/dms/{}/messages", url_encode(peer_id)),
                Some(token),
                Some(&body),
            )
            .await?;
        Ok(response.message)
    }

    pub async fn mark_dm_read(&self, token: &str, peer_id: &str) -> Result<DmReadResult, ApiError> {
        self.request(
            Method::POST,
            &format!("/api/dms/{}/read", url_encode(peer_id)),
            Some(token),
            None,
        )
        .await
    }

    pub async fn block_dm_user(
        &self,
        token: &str,
        peer_id: &str,
    ) -> Result<DmBlockResult, ApiError> {
        self.request(
            Method::POST,
            &format!("/api/dms/{}/block", url_encode(peer_id)),
            Some(token),
            None,
        )
        .await
    }

    pub async fn unblock_dm_user(
        &self,
        token: &str,
        peer_id: &str,
    ) -> Result<DmBlockResult, ApiError> {
        self.request(
            Method::DELETE,
            &format!("/api/dms/{}/block", url_encode(peer_id)),
            Some(token),
            None,
        )
        .await
    }

    pub async fn report_dm_user(
        &self,
        token: &str,
        peer_id: &str,
        category: &str,
        note: &str,
        message_id: Option<&str>,
    ) -> Result<DmReportSubmitResult, ApiError> {
        let mut body = serde_json::json!({ "category": category, "note": note });
        if let Some(message_id) = message_id.filter(|value| !value.is_empty()) {
            body["messageId"] = Value::String(message_id.to_owned());
        }
        self.request(
            Method::POST,
            &format!("/api/dms/{}/reports", url_encode(peer_id)),
            Some(token),
            Some(&body),
        )
        .await
    }

    pub async fn list_dm_notices(&self, token: &str) -> Result<Vec<DmNotice>, ApiError> {
        let response: DmNoticesResponse = self
            .request(Method::GET, "/api/dm/notices", Some(token), None)
            .await?;
        Ok(response.notices)
    }

    pub async fn read_dm_notice(&self, token: &str, notice_id: &str) -> Result<(), ApiError> {
        let _: Value = self
            .request(
                Method::POST,
                &format!("/api/dm/notices/{}/read", url_encode(notice_id)),
                Some(token),
                None,
            )
            .await?;
        Ok(())
    }

    pub async fn admin_dm_reports(&self, token: &str) -> Result<AdminDmReportsResponse, ApiError> {
        self.request(Method::GET, "/api/admin/dm-reports", Some(token), None)
            .await
    }

    pub async fn resolve_dm_report(
        &self,
        token: &str,
        report_id: &str,
        decision: &str,
        duration_seconds: Option<i64>,
        note: &str,
    ) -> Result<DmResolveResult, ApiError> {
        let mut body = serde_json::json!({ "decision": decision, "note": note });
        if let Some(seconds) = duration_seconds {
            body["durationSeconds"] = Value::from(seconds);
        }
        self.request(
            Method::POST,
            &format!("/api/admin/dm-reports/{}/resolve", url_encode(report_id)),
            Some(token),
            Some(&body),
        )
        .await
    }

    pub async fn channel_activity(
        &self,
        token: &str,
        since: Option<i64>,
    ) -> Result<ChannelActivityResponse, ApiError> {
        let path = match since {
            Some(value) => format!("/api/channels/activity?since={value}"),
            None => "/api/channels/activity".to_string(),
        };
        self.request(Method::GET, &path, Some(token), None).await
    }

    pub async fn invite_friend_to_voice(
        &self,
        token: &str,
        friend_id: &str,
        channel_id: &str,
    ) -> Result<VoiceInvite, ApiError> {
        let body = serde_json::json!({ "channelId": channel_id });
        let envelope: VoiceInviteEnvelope = self
            .request(
                Method::POST,
                &format!("/api/friends/{}/voice-invite", url_encode(friend_id)),
                Some(token),
                Some(&body),
            )
            .await?;
        Ok(envelope.invite)
    }

    pub async fn accept_voice_invite(
        &self,
        token: &str,
        invite_id: &str,
    ) -> Result<VoiceInviteAccepted, ApiError> {
        self.request(
            Method::POST,
            &format!("/api/voice-invites/{}/accept", url_encode(invite_id)),
            Some(token),
            None,
        )
        .await
    }

    pub async fn decline_voice_invite(&self, token: &str, invite_id: &str) -> Result<(), ApiError> {
        let _: Value = self
            .request(
                Method::DELETE,
                &format!("/api/voice-invites/{}", url_encode(invite_id)),
                Some(token),
                None,
            )
            .await?;
        Ok(())
    }
}

fn url_encode(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.as_bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(*byte as char)
            }
            _ => out.push_str(&format!("%{:02X}", byte)),
        }
    }
    out
}
