// Tauri commands exposed to the Vue frontend.
//
// Only state and control messages cross this boundary — never media frames.

use std::fs;
use std::path::PathBuf;
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use tauri::State;

use crate::api::{
    ApiClient, ApiError, AuthResponse, Channel, Group, GroupDetail, Invite, JoinResult, RtcToken,
    SearchGroup, User,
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

    async fn with_token<T, F, Fut>(&self, call: F) -> Result<T, ApiError>
    where
        F: FnOnce(ApiClient, String) -> Fut,
        Fut: std::future::Future<Output = Result<T, ApiError>>,
    {
        let token = self.token()?;
        match call(self.api.clone(), token).await {
            Err(error) if error.code == "unauthorized" => {
                self.clear_session();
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
    if let Ok(token) = state.token() {
        let _ = state.api.logout(&token).await;
    }
    state.clear_session();
    Ok(())
}

#[tauri::command]
pub async fn auth_restore(state: State<'_, AppState>) -> Result<Option<User>, ApiError> {
    let Ok(token) = state.token() else {
        return Ok(None);
    };
    match state.api.me(&token).await {
        Ok(user) => {
            if let Ok(mut guard) = state.session.lock() {
                if let Some(session) = guard.as_mut() {
                    session.user = user.clone();
                }
            }
            Ok(Some(user))
        }
        Err(error) if error.code == "unauthorized" => {
            state.clear_session();
            Ok(None)
        }
        Err(error) => Err(error),
    }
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
            api.create_group(&token, &input.name, &input.description, &input.visibility)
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
pub async fn channel_rtc_token(
    state: State<'_, AppState>,
    channel_id: String,
) -> Result<RtcToken, ApiError> {
    state
        .with_token(|api, token| async move { api.create_rtc_token(&token, &channel_id).await })
        .await
}
