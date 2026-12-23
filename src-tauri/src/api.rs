// Lume 房间 API 客户端（Cloudflare Worker）。
//
// 只保留核心能力：房间（房间码）、声网 Token（主/备双套凭据）、房间状态。
// 没有账号、登录、群组、好友、私信。所有网络请求都在 Rust 侧完成。

use std::time::Duration;

use percent_encoding::{utf8_percent_encode, NON_ALPHANUMERIC};
use reqwest::{Client, Method, StatusCode};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

pub const DEFAULT_PORT: u16 = 8787;
pub const PRODUCTION_BASE_URL: &str = "https://chimu-claw.xyz";

/// 供前端展示和调试的统一错误结构。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApiError {
    pub code: String,
    pub message: String,
}

impl ApiError {
    pub fn new(code: &str, message: impl Into<String>) -> Self {
        Self {
            code: code.to_owned(),
            message: message.into(),
        }
    }

    fn from_server(status: StatusCode, value: Value) -> Self {
        let obj = value.as_object();
        // 新服务端：{ "error": "room_not_found", "message": "..." }
        if let Some(code) = obj.and_then(|o| o.get("error")).and_then(Value::as_str) {
            let message = obj
                .and_then(|o| o.get("message"))
                .and_then(Value::as_str)
                .unwrap_or("请求失败")
                .to_owned();
            return Self::new(code, message);
        }
        Self::new(
            "http_error",
            format!("服务返回异常状态（HTTP {}）", status.as_u16()),
        )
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
    if let Some(value) = option_env!("LUME_API_BASE") {
        let trimmed = value.trim().trim_end_matches('/');
        if !trimmed.is_empty() {
            return trimmed.to_owned();
        }
    }
    #[cfg(all(target_os = "android", debug_assertions))]
    {
        // Android 调试包默认连线上服务；模拟器/局域网联调可用 LUME_API_BASE 覆盖。
        PRODUCTION_BASE_URL.to_owned()
    }
    #[cfg(all(not(target_os = "android"), debug_assertions))]
    {
        format!("http://127.0.0.1:{DEFAULT_PORT}")
    }
    #[cfg(not(debug_assertions))]
    {
        PRODUCTION_BASE_URL.to_owned()
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgoraCredentialInfo {
    /// "primary" 或 "backup"
    pub credential: String,
    pub app_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppConfig {
    pub ok: bool,
    pub product: String,
    #[serde(default)]
    pub stun_servers: Vec<String>,
    #[serde(default)]
    pub agora_credentials: Vec<AgoraCredentialInfo>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoomCreated {
    pub ok: bool,
    pub code: String,
    #[serde(default)]
    pub created_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PeerInfo {
    pub user_id: String,
    pub name: String,
    #[serde(default)]
    pub role: String,
    #[serde(default)]
    pub joined_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ShareInfo {
    #[serde(default)]
    pub active: bool,
    #[serde(default)]
    pub sharer_id: Option<String>,
    #[serde(default)]
    pub sharer_name: Option<String>,
    #[serde(default)]
    pub mode: String,
    #[serde(default)]
    pub source_name: Option<String>,
    #[serde(default)]
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoomStatus {
    #[serde(default)]
    pub ok: bool,
    pub code: String,
    #[serde(default)]
    pub created_at: Option<i64>,
    #[serde(default)]
    pub peers: Vec<PeerInfo>,
    #[serde(default)]
    pub share: Option<ShareInfo>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoomToken {
    #[serde(default)]
    pub ok: bool,
    pub app_id: String,
    /// "primary" 或 "backup"
    pub credential: String,
    pub token: String,
    pub channel_name: String,
    pub user_account: String,
    pub role: String,
    #[serde(default)]
    pub issued_at: i64,
    #[serde(default)]
    pub expires_at: i64,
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

    async fn send<T: DeserializeOwned>(
        &self,
        method: Method,
        path: &str,
        body: Option<Value>,
    ) -> Result<T, ApiError> {
        let url = format!("{}{}", self.base_url, path);
        let mut builder = self.http.request(method, url);
        if let Some(body) = body {
            builder = builder.json(&body);
        }
        let response = builder.send().await.map_err(transport_error)?;
        let status = response.status();
        let text = response.text().await.unwrap_or_default();
        let value: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
        if !status.is_success() {
            return Err(ApiError::from_server(status, value));
        }
        serde_json::from_value(value)
            .map_err(|error| ApiError::new("invalid_response", format!("服务端响应无法解析：{error}")))
    }

    pub async fn health(&self) -> Result<Value, ApiError> {
        self.send(Method::GET, "/api/health", None).await
    }

    pub async fn config(&self) -> Result<AppConfig, ApiError> {
        self.send(Method::GET, "/api/config", None).await
    }

    pub async fn create_room(&self, code: &str) -> Result<RoomCreated, ApiError> {
        self.send(Method::POST, "/api/rooms", Some(json!({ "code": code })))
            .await
    }

    pub async fn get_room(&self, code: &str) -> Result<RoomStatus, ApiError> {
        let encoded = utf8_percent_encode(code, NON_ALPHANUMERIC).to_string();
        self.send(Method::GET, &format!("/api/rooms/{encoded}"), None)
            .await
    }

    pub async fn room_token(
        &self,
        code: &str,
        user_id: &str,
        role: &str,
        credential: Option<&str>,
    ) -> Result<RoomToken, ApiError> {
        let encoded = utf8_percent_encode(code, NON_ALPHANUMERIC).to_string();
        let mut body = json!({ "userId": user_id, "role": role });
        if let Some(cred) = credential {
            body["credential"] = Value::String(cred.to_owned());
        }
        self.send(
            Method::POST,
            &format!("/api/rooms/{encoded}/token"),
            Some(body),
        )
        .await
    }
}

pub fn encode_component(value: &str) -> String {
    utf8_percent_encode(value, NON_ALPHANUMERIC).to_string()
}
