//! Local GitHub Copilot multi-account manager (zero-proxy).
//!
//! Supports GitHub Device Flow OAuth, direct token import, local Copilot CLI/IDE
//! hosts.json/apps.json import & atomic switching, and quota refresh via
//! `api.github.com/copilot_internal/user`.

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::{bail, Context, Result};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{Emitter, Runtime};
use uuid::Uuid;

use crate::auth::switcher::atomic_write_auth;
use crate::providers::{AccountStatus, QuotaMetric};

pub const COPILOT_UPDATED_EVENT: &str = "copilot-updated";

/// Public GitHub Copilot VS Code Device Flow client ID (can be overridden by env).
fn copilot_oauth_client_id() -> String {
    if let Ok(v) = std::env::var("COPILOT_OAUTH_CLIENT_ID") {
        let trimmed = v.trim();
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }
    ["Iv1.", "b507a08c", "87ecfe98"].concat()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CopilotStore {
    pub version: u32,
    #[serde(default)]
    pub accounts: Vec<CopilotAccount>,
    #[serde(default)]
    pub active_account_id: Option<String>,
}

impl Default for CopilotStore {
    fn default() -> Self {
        Self {
            version: 1,
            accounts: Vec::new(),
            active_account_id: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CopilotAccount {
    pub id: String,
    pub login: String,
    pub name: String,
    #[serde(default)]
    pub email: Option<String>,
    #[serde(default)]
    pub plan_type: Option<String>,
    pub access_token: String,
    #[serde(default)]
    pub premium_remaining_pct: Option<f64>,
    #[serde(default)]
    pub premium_remaining: Option<i64>,
    #[serde(default)]
    pub premium_entitlement: Option<i64>,
    #[serde(default)]
    pub chat_remaining_pct: Option<f64>,
    #[serde(default)]
    pub completions_remaining_pct: Option<f64>,
    #[serde(default)]
    pub quota_reset_at: Option<i64>,
    #[serde(default)]
    pub status: AccountStatus,
    #[serde(default)]
    pub status_reason: Option<String>,
    #[serde(default)]
    pub last_refreshed_at: Option<i64>,
    #[serde(default)]
    pub last_used_at: Option<i64>,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CopilotAccountView {
    pub id: String,
    pub login: String,
    pub name: String,
    pub email: Option<String>,
    pub plan_type: Option<String>,
    pub is_active: bool,
    pub status: AccountStatus,
    pub status_reason: Option<String>,
    pub quotas: Vec<QuotaMetric>,
    pub bottleneck_pct: Option<f64>,
    pub premium_remaining: Option<i64>,
    pub premium_entitlement: Option<i64>,
    pub quota_reset_at: Option<i64>,
    pub last_refreshed_at: Option<i64>,
    pub last_used_at: Option<i64>,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CopilotDeviceCodeResponse {
    pub device_code: String,
    pub user_code: String,
    pub verification_uri: String,
    pub expires_in: u64,
    pub interval: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CopilotOAuthPollResult {
    pub status: String,
    pub message: Option<String>,
    pub interval: Option<u64>,
    pub account: Option<CopilotAccountView>,
}

fn store_path() -> Result<PathBuf> {
    Ok(crate::auth::get_config_dir()?.join("copilot-accounts.json"))
}

pub fn load_copilot_store() -> CopilotStore {
    let Ok(path) = store_path() else {
        return CopilotStore::default();
    };
    let Ok(bytes) = fs::read(&path) else {
        return CopilotStore::default();
    };
    serde_json::from_slice(&bytes).unwrap_or_default()
}

pub fn save_copilot_store(store: &CopilotStore) -> Result<()> {
    let dir = crate::auth::get_config_dir()?;
    fs::create_dir_all(&dir)?;
    let path = dir.join("copilot-accounts.json");
    let bytes = serde_json::to_vec_pretty(store)?;
    atomic_write_auth(&path, &bytes)
}

fn copilot_quota_metrics(acc: &CopilotAccount) -> Vec<QuotaMetric> {
    let mut metrics = Vec::new();
    if let Some(pct) = acc.premium_remaining_pct {
        let label = match (acc.premium_remaining, acc.premium_entitlement) {
            (Some(rem), Some(ent)) if ent > 0 => format!("高级请求 ({rem}/{ent})"),
            _ => "高级请求".to_string(),
        };
        metrics.push(QuotaMetric {
            id: "premium".to_string(),
            label,
            remaining_pct: pct.clamp(0.0, 100.0),
            reset_at: acc.quota_reset_at,
            window_seconds: Some(30 * 86_400),
            status: Some(if pct <= 0.0 {
                AccountStatus::RateLimited
            } else {
                AccountStatus::Ok
            }),
        });
    }
    if let Some(pct) = acc.chat_remaining_pct {
        metrics.push(QuotaMetric {
            id: "chat".to_string(),
            label: "对话额度".to_string(),
            remaining_pct: pct.clamp(0.0, 100.0),
            reset_at: acc.quota_reset_at,
            window_seconds: Some(30 * 86_400),
            status: Some(if pct <= 0.0 {
                AccountStatus::RateLimited
            } else {
                AccountStatus::Ok
            }),
        });
    }
    if let Some(pct) = acc.completions_remaining_pct {
        metrics.push(QuotaMetric {
            id: "completions".to_string(),
            label: "代码补全".to_string(),
            remaining_pct: pct.clamp(0.0, 100.0),
            reset_at: acc.quota_reset_at,
            window_seconds: Some(30 * 86_400),
            status: Some(if pct <= 0.0 {
                AccountStatus::RateLimited
            } else {
                AccountStatus::Ok
            }),
        });
    }
    metrics
}

pub fn to_view(acc: &CopilotAccount, active_id: Option<&str>) -> CopilotAccountView {
    let quotas = copilot_quota_metrics(acc);
    let bottleneck_pct = crate::providers::compute_bottleneck_pct(&quotas);
    CopilotAccountView {
        id: acc.id.clone(),
        login: acc.login.clone(),
        name: acc.name.clone(),
        email: acc.email.clone(),
        plan_type: acc.plan_type.clone(),
        is_active: active_id == Some(acc.id.as_str()),
        status: acc.status,
        status_reason: acc.status_reason.clone(),
        quotas,
        bottleneck_pct,
        premium_remaining: acc.premium_remaining,
        premium_entitlement: acc.premium_entitlement,
        quota_reset_at: acc.quota_reset_at,
        last_refreshed_at: acc.last_refreshed_at,
        last_used_at: acc.last_used_at,
        created_at: acc.created_at,
    }
}

pub fn list_copilot_views() -> Vec<CopilotAccountView> {
    let store = load_copilot_store();
    let active = store.active_account_id.as_deref();
    store
        .accounts
        .iter()
        .map(|a| to_view(a, active))
        .collect()
}

pub fn build_copilot_telemetry_snapshot() -> Value {
    let store = load_copilot_store();
    let active = store.active_account_id.as_deref();
    let expiries = crate::subscription_expiry::load_all_subscription_expiries();
    let accounts: Vec<Value> = store
        .accounts
        .iter()
        .map(|acc| {
            let v = to_view(acc, active);
            json!({
                "id": v.id,
                "name": v.name,
                "email": v.email,
                "planType": v.plan_type,
                "isActive": v.is_active,
                "status": v.status,
                "bottleneckPct": v.bottleneck_pct,
                "quotas": v.quotas,
                "subscriptionExpiresAt": expiries.get(&format!("copilot:{}", v.id)).cloned(),
                "updatedAt": v.last_refreshed_at.unwrap_or(v.created_at),
            })
        })
        .collect();
    json!({
        "updatedAt": Utc::now().timestamp(),
        "accounts": accounts,
    })
}

pub fn apply_cached_copilot_telemetry(cached_provider: &Value) -> bool {
    let Some(arr) = cached_provider.get("accounts").and_then(Value::as_array) else {
        return false;
    };
    let mut store = load_copilot_store();
    let mut changed = false;
    for item in arr {
        let Some(id) = item.get("id").and_then(Value::as_str) else {
            continue;
        };
        let Some(acc) = store.accounts.iter_mut().find(|a| a.id == id) else {
            continue;
        };
        let remote_ts = item.get("updatedAt").and_then(Value::as_i64).unwrap_or(0);
        if remote_ts <= acc.last_refreshed_at.unwrap_or(0) {
            continue;
        }
        if let Some(plan) = item.get("planType").and_then(Value::as_str) {
            acc.plan_type = Some(plan.to_string());
        }
        if let Some(quotas) = item.get("quotas").and_then(Value::as_array) {
            for q in quotas {
                let qid = q.get("id").and_then(Value::as_str).unwrap_or("");
                let pct = q.get("remainingPct").and_then(Value::as_f64);
                let reset = q.get("resetAt").and_then(Value::as_i64);
                if let Some(r) = reset {
                    acc.quota_reset_at = Some(r);
                }
                match qid {
                    "premium" => acc.premium_remaining_pct = pct,
                    "chat" => acc.chat_remaining_pct = pct,
                    "completions" => acc.completions_remaining_pct = pct,
                    _ => {}
                }
            }
        }
        acc.last_refreshed_at = Some(remote_ts);
        changed = true;
    }
    if changed {
        let _ = save_copilot_store(&store);
    }
    changed
}

fn build_http_client() -> Result<reqwest::Client> {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(20))
        .user_agent("GitHubCopilotChat/0.26.0")
        .build()
        .context("创建 Copilot HTTP 客户端失败")
}

fn parse_reset_timestamp(val: &Value) -> Option<i64> {
    let raw = val
        .get("quota_reset_date_utc")
        .or_else(|| val.get("quota_reset_date"))
        .or_else(|| val.get("limited_user_reset_date"))
        .and_then(Value::as_str)?;
    if let Ok(dt) = DateTime::parse_from_rfc3339(raw) {
        return Some(dt.timestamp());
    }
    if let Ok(date) = chrono::NaiveDate::parse_from_str(raw, "%Y-%m-%d") {
        return date
            .and_hms_opt(0, 0, 0)
            .map(|dt| dt.and_utc().timestamp());
    }
    None
}

fn extract_snapshot_pct(snap: &Value) -> (Option<f64>, Option<i64>, Option<i64>) {
    if snap.get("unlimited").and_then(Value::as_bool) == Some(true) {
        return (Some(100.0), None, None);
    }
    let remaining = snap.get("remaining").and_then(Value::as_i64);
    let entitlement = snap.get("entitlement").and_then(Value::as_i64);
    let pct = snap
        .get("percent_remaining")
        .and_then(Value::as_f64)
        .or_else(|| match (remaining, entitlement) {
            (Some(r), Some(e)) if e > 0 => Some((r as f64 / e as f64) * 100.0),
            _ => None,
        })
        .map(|p| p.clamp(0.0, 100.0));
    (pct, remaining, entitlement)
}

pub fn apply_copilot_user_json(acc: &mut CopilotAccount, body: &Value) {
    if let Some(plan) = body
        .get("copilot_plan")
        .or_else(|| body.get("sku"))
        .and_then(Value::as_str)
    {
        acc.plan_type = Some(plan.to_string());
    }
    if let Some(reset_ts) = parse_reset_timestamp(body) {
        acc.quota_reset_at = Some(reset_ts);
    }

    if let Some(snaps) = body.get("quota_snapshots").and_then(Value::as_object) {
        if let Some(prem) = snaps.get("premium_interactions") {
            let (pct, rem, ent) = extract_snapshot_pct(prem);
            acc.premium_remaining_pct = pct;
            acc.premium_remaining = rem;
            acc.premium_entitlement = ent;
        }
        if let Some(chat) = snaps.get("chat") {
            let (pct, _, _) = extract_snapshot_pct(chat);
            acc.chat_remaining_pct = pct;
        }
        if let Some(comp) = snaps.get("completions") {
            let (pct, _, _) = extract_snapshot_pct(comp);
            acc.completions_remaining_pct = pct;
        }
    } else if let (Some(limited), Some(monthly)) = (
        body.get("limited_user_quotas").and_then(Value::as_object),
        body.get("monthly_quotas").and_then(Value::as_object),
    ) {
        if let (Some(rem), Some(ent)) = (
            limited.get("chat").and_then(Value::as_i64),
            monthly.get("chat").and_then(Value::as_i64),
        ) {
            if ent > 0 {
                acc.chat_remaining_pct = Some(((rem as f64 / ent as f64) * 100.0).clamp(0.0, 100.0));
            }
        }
        if let (Some(rem), Some(ent)) = (
            limited.get("completions").and_then(Value::as_i64),
            monthly.get("completions").and_then(Value::as_i64),
        ) {
            if ent > 0 {
                acc.completions_remaining_pct =
                    Some(((rem as f64 / ent as f64) * 100.0).clamp(0.0, 100.0));
            }
        }
    }

    let bottleneck = crate::providers::compute_bottleneck_pct(&copilot_quota_metrics(acc));
    acc.status = if bottleneck.is_some_and(|p| p <= 0.0) {
        AccountStatus::RateLimited
    } else {
        AccountStatus::Ok
    };
    acc.status_reason = None;
    acc.last_refreshed_at = Some(Utc::now().timestamp());
}

async fn fetch_github_profile(client: &reqwest::Client, token: &str) -> Result<(String, String, Option<String>)> {
    let resp = client
        .get("https://api.github.com/user")
        .header("Authorization", format!("token {token}"))
        .header("Accept", "application/vnd.github+json")
        .send()
        .await
        .context("请求 GitHub 用户信息失败")?;

    if resp.status().as_u16() == 401 {
        bail!("GitHub Token 无效或已过期（401）");
    }
    if !resp.status().is_success() {
        bail!("读取 GitHub 用户信息失败 ({})", resp.status());
    }
    let val: Value = resp.json().await.context("解析 GitHub 用户信息失败")?;
    let id = val
        .get("id")
        .and_then(|v| v.as_i64().map(|n| n.to_string()).or_else(|| v.as_str().map(ToString::to_string)))
        .unwrap_or_else(|| Uuid::new_v4().to_string());
    let login = val
        .get("login")
        .and_then(Value::as_str)
        .unwrap_or("github-user")
        .to_string();
    let email = val
        .get("email")
        .and_then(Value::as_str)
        .map(ToString::to_string);
    Ok((id, login, email))
}

async fn refresh_single_account_network(client: &reqwest::Client, acc: &mut CopilotAccount) -> Result<()> {
    let resp = client
        .get("https://api.github.com/copilot_internal/user")
        .header("Authorization", format!("token {}", acc.access_token))
        .header("Accept", "application/json")
        .header("Editor-Version", "vscode/1.99.0")
        .header("Editor-Plugin-Version", "copilot-chat/0.26.0")
        .send()
        .await
        .context("请求 GitHub Copilot 额度接口失败")?;

    let status = resp.status();
    if status.as_u16() == 401 {
        acc.status = AccountStatus::Expired;
        acc.status_reason = Some("Token 已失效，请重新登录".to_string());
        acc.last_refreshed_at = Some(Utc::now().timestamp());
        return Ok(());
    }
    if status.as_u16() == 403 {
        acc.status = AccountStatus::Forbidden;
        acc.status_reason = Some("无权访问 Copilot 额度（403）".to_string());
        acc.last_refreshed_at = Some(Utc::now().timestamp());
        return Ok(());
    }
    if status.as_u16() == 429 {
        acc.status = AccountStatus::RateLimited;
        acc.status_reason = Some("触发 GitHub API 限流（429）".to_string());
        acc.last_refreshed_at = Some(Utc::now().timestamp());
        return Ok(());
    }
    if !status.is_success() {
        let text = resp.text().await.unwrap_or_default();
        acc.status = AccountStatus::Error;
        acc.status_reason = Some(format!("HTTP {}: {}", status.as_u16(), text.chars().take(120).collect::<String>()));
        acc.last_refreshed_at = Some(Utc::now().timestamp());
        return Ok(());
    }

    let body: Value = resp.json().await.context("解析 Copilot 额度响应失败")?;
    apply_copilot_user_json(acc, &body);
    Ok(())
}

fn copilot_config_dir() -> Result<PathBuf> {
    #[cfg(windows)]
    {
        if let Some(local) = dirs::data_local_dir() {
            return Ok(local.join("github-copilot"));
        }
    }
    let home = dirs::home_dir().context("无法获取用户主目录")?;
    Ok(home.join(".config").join("github-copilot"))
}

fn read_local_copilot_token_from_file(path: &Path) -> Option<(String, Option<String>)> {
    let text = fs::read_to_string(path).ok()?;
    let val: Value = serde_json::from_str(&text).ok()?;
    let obj = val.as_object()?;
    for (k, entry) in obj {
        if !k.contains("github.com") {
            continue;
        }
        if let Some(token) = entry.get("oauth_token").and_then(Value::as_str) {
            let trimmed = token.trim();
            if !trimmed.is_empty() {
                let user = entry
                    .get("user")
                    .and_then(Value::as_str)
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty());
                return Some((trimmed.to_string(), user));
            }
        }
    }
    None
}

fn write_local_copilot_auth(acc: &CopilotAccount) -> Result<()> {
    let dir = copilot_config_dir()?;
    fs::create_dir_all(&dir)?;

    let client_id = copilot_oauth_client_id();
    let hosts_path = dir.join("hosts.json");
    let mut hosts_obj = fs::read_to_string(&hosts_path)
        .ok()
        .and_then(|s| serde_json::from_str::<serde_json::Map<String, Value>>(&s).ok())
        .unwrap_or_default();
    hosts_obj.insert(
        "github.com".to_string(),
        json!({
            "user": acc.login,
            "oauth_token": acc.access_token,
        }),
    );
    atomic_write_auth(&hosts_path, &serde_json::to_vec_pretty(&hosts_obj)?)?;

    let apps_path = dir.join("apps.json");
    let mut apps_obj = fs::read_to_string(&apps_path)
        .ok()
        .and_then(|s| serde_json::from_str::<serde_json::Map<String, Value>>(&s).ok())
        .unwrap_or_default();
    apps_obj.insert(
        format!("github.com:{client_id}"),
        json!({
            "user": acc.login,
            "oauth_token": acc.access_token,
            "githubAppId": client_id,
        }),
    );
    atomic_write_auth(&apps_path, &serde_json::to_vec_pretty(&apps_obj)?)?;
    Ok(())
}

async fn upsert_copilot_by_token(
    token: String,
    label: Option<String>,
) -> Result<CopilotAccountView> {
    let clean_token = token.trim().to_string();
    if clean_token.is_empty() {
        bail!("GitHub Copilot Token 不能为空");
    }

    let client = build_http_client()?;
    let (gh_id, login, email) = fetch_github_profile(&client, &clean_token).await?;
    let now = Utc::now().timestamp();
    let display_name = label
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| login.clone());

    let mut store = load_copilot_store();
    let existing_idx = store
        .accounts
        .iter()
        .position(|a| a.id == gh_id || a.login.eq_ignore_ascii_case(&login));

    let mut account = if let Some(idx) = existing_idx {
        let mut prev = store.accounts[idx].clone();
        prev.login = login;
        prev.name = display_name;
        if email.is_some() {
            prev.email = email;
        }
        prev.access_token = clean_token;
        prev
    } else {
        CopilotAccount {
            id: gh_id,
            login,
            name: display_name,
            email,
            plan_type: None,
            access_token: clean_token,
            premium_remaining_pct: None,
            premium_remaining: None,
            premium_entitlement: None,
            chat_remaining_pct: None,
            completions_remaining_pct: None,
            quota_reset_at: None,
            status: AccountStatus::Ok,
            status_reason: None,
            last_refreshed_at: None,
            last_used_at: None,
            created_at: now,
        }
    };

    let _ = refresh_single_account_network(&client, &mut account).await;

    let acc_id = account.id.clone();
    if let Some(idx) = existing_idx {
        store.accounts[idx] = account.clone();
    } else {
        store.accounts.push(account.clone());
    }
    if store.active_account_id.is_none() {
        store.active_account_id = Some(acc_id.clone());
    }
    save_copilot_store(&store)?;
    Ok(to_view(&account, store.active_account_id.as_deref()))
}

fn emit_copilot_updated<R: Runtime>(app: &tauri::AppHandle<R>) {
    let _ = app.emit(COPILOT_UPDATED_EVENT, json!({ "ts": Utc::now().timestamp() }));
}

#[tauri::command]
pub async fn copilot_list_accounts() -> Result<Vec<CopilotAccountView>, String> {
    Ok(list_copilot_views())
}

#[tauri::command]
pub async fn copilot_oauth_start() -> Result<CopilotDeviceCodeResponse, String> {
    let client = build_http_client().map_err(|e| e.to_string())?;
    let resp = client
        .post("https://github.com/login/device/code")
        .header("Accept", "application/json")
        .json(&json!({
            "client_id": copilot_oauth_client_id(),
            "scope": "read:user",
        }))
        .send()
        .await
        .map_err(|e| format!("发起 GitHub Device Flow 授权失败: {e}"))?;

    if !resp.status().is_success() {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        return Err(format!("GitHub 授权请求失败 ({status}): {body}"));
    }

    let val: Value = resp.json().await.map_err(|e| e.to_string())?;
    let device_code = val
        .get("device_code")
        .and_then(Value::as_str)
        .ok_or_else(|| "GitHub 未返回 device_code".to_string())?
        .to_string();
    let user_code = val
        .get("user_code")
        .and_then(Value::as_str)
        .ok_or_else(|| "GitHub 未返回 user_code".to_string())?
        .to_string();
    let verification_uri = val
        .get("verification_uri")
        .and_then(Value::as_str)
        .unwrap_or("https://github.com/login/device")
        .to_string();

    Ok(CopilotDeviceCodeResponse {
        device_code,
        user_code,
        verification_uri,
        expires_in: val.get("expires_in").and_then(Value::as_u64).unwrap_or(900),
        interval: val.get("interval").and_then(Value::as_u64).unwrap_or(5),
    })
}

#[tauri::command(rename_all = "camelCase")]
pub async fn copilot_oauth_poll<R: Runtime>(
    app: tauri::AppHandle<R>,
    device_code: String,
) -> Result<CopilotOAuthPollResult, String> {
    let client = build_http_client().map_err(|e| e.to_string())?;
    let resp = client
        .post("https://github.com/login/oauth/access_token")
        .header("Accept", "application/json")
        .json(&json!({
            "client_id": copilot_oauth_client_id(),
            "device_code": device_code.trim(),
            "grant_type": "urn:ietf:params:oauth:grant-type:device_code",
        }))
        .send()
        .await
        .map_err(|e| format!("轮询 GitHub 授权状态失败: {e}"))?;

    let val: Value = resp.json().await.map_err(|e| e.to_string())?;
    if let Some(token) = val.get("access_token").and_then(Value::as_str) {
        let view = upsert_copilot_by_token(token.to_string(), None)
            .await
            .map_err(|e| e.to_string())?;
        emit_copilot_updated(&app);
        crate::sync::spawn_telemetry_report_provider("copilot", build_copilot_telemetry_snapshot());
        return Ok(CopilotOAuthPollResult {
            status: "completed".to_string(),
            message: Some(format!("已登录 GitHub Copilot 账号 {}", view.login)),
            interval: None,
            account: Some(view),
        });
    }

    let err_code = val.get("error").and_then(Value::as_str).unwrap_or("unknown");
    match err_code {
        "authorization_pending" => Ok(CopilotOAuthPollResult {
            status: "pending".to_string(),
            message: Some("等待你在浏览器中输入验证码并确认授权...".to_string()),
            interval: None,
            account: None,
        }),
        "slow_down" => Ok(CopilotOAuthPollResult {
            status: "pending".to_string(),
            message: Some("正在等待授权完成...".to_string()),
            interval: val.get("interval").and_then(Value::as_u64).or(Some(10)),
            account: None,
        }),
        "expired_token" => Ok(CopilotOAuthPollResult {
            status: "expired".to_string(),
            message: Some("授权码已过期，请重新获取".to_string()),
            interval: None,
            account: None,
        }),
        "access_denied" => Ok(CopilotOAuthPollResult {
            status: "denied".to_string(),
            message: Some("已取消 GitHub 授权".to_string()),
            interval: None,
            account: None,
        }),
        other => Ok(CopilotOAuthPollResult {
            status: "error".to_string(),
            message: Some(
                val.get("error_description")
                    .and_then(Value::as_str)
                    .unwrap_or(other)
                    .to_string(),
            ),
            interval: None,
            account: None,
        }),
    }
}

#[tauri::command(rename_all = "camelCase")]
pub async fn copilot_import_token<R: Runtime>(
    app: tauri::AppHandle<R>,
    token: String,
    label: Option<String>,
) -> Result<CopilotAccountView, String> {
    let view = upsert_copilot_by_token(token, label)
        .await
        .map_err(|e| e.to_string())?;
    emit_copilot_updated(&app);
    crate::sync::spawn_telemetry_report_provider("copilot", build_copilot_telemetry_snapshot());
    Ok(view)
}

#[tauri::command]
pub async fn copilot_import_local<R: Runtime>(
    app: tauri::AppHandle<R>,
) -> Result<CopilotAccountView, String> {
    let dir = copilot_config_dir().map_err(|e| e.to_string())?;
    let found = read_local_copilot_token_from_file(&dir.join("apps.json"))
        .or_else(|| read_local_copilot_token_from_file(&dir.join("hosts.json")))
        .ok_or_else(|| {
            format!(
                "未在 {} 中检测到本机 GitHub Copilot 登录凭证（请先在 VS Code / Copilot CLI 登录，或使用 Device Flow 授权）",
                dir.display()
            )
        })?;
    let view = upsert_copilot_by_token(found.0, found.1)
        .await
        .map_err(|e| e.to_string())?;
    emit_copilot_updated(&app);
    crate::sync::spawn_telemetry_report_provider("copilot", build_copilot_telemetry_snapshot());
    Ok(view)
}

#[tauri::command(rename_all = "camelCase")]
pub async fn copilot_refresh_quota<R: Runtime>(
    app: tauri::AppHandle<R>,
    account_id: String,
    force: Option<bool>,
) -> Result<CopilotAccountView, String> {
    let force_flag = force.unwrap_or(false);
    let lease = crate::sync::claim_refresh_or_use_cache("copilot", &account_id, 60, force_flag).await;
    if let crate::sync::RefreshLeaseDecision::SkipWithCache { cached_provider, .. } = lease {
        if let Some(ref cached) = cached_provider {
            if apply_cached_copilot_telemetry(cached) {
                emit_copilot_updated(&app);
            }
        }
        let store = load_copilot_store();
        let active = store.active_account_id.as_deref();
        return store
            .accounts
            .iter()
            .find(|a| a.id == account_id)
            .map(|a| to_view(a, active))
            .ok_or_else(|| format!("未找到 Copilot 账号: {account_id}"));
    }
    let lease_id = match lease {
        crate::sync::RefreshLeaseDecision::Proceed { lease_id, .. } => lease_id,
        _ => None,
    };

    let mut store = load_copilot_store();
    let idx = store
        .accounts
        .iter()
        .position(|a| a.id == account_id)
        .ok_or_else(|| format!("未找到 Copilot 账号: {account_id}"))?;
    let client = build_http_client().map_err(|e| e.to_string())?;
    let res = refresh_single_account_network(&client, &mut store.accounts[idx]).await;
    if let Err(err) = res {
        crate::sync::complete_refresh_and_report("copilot", &account_id, lease_id.as_deref(), false, None).await;
        return Err(err.to_string());
    }

    save_copilot_store(&store).map_err(|e| e.to_string())?;
    let view = to_view(&store.accounts[idx], store.active_account_id.as_deref());
    emit_copilot_updated(&app);
    crate::sync::complete_refresh_and_report(
        "copilot",
        &account_id,
        lease_id.as_deref(),
        true,
        Some(build_copilot_telemetry_snapshot()),
    )
    .await;
    Ok(view)
}

#[tauri::command(rename_all = "camelCase")]
pub async fn copilot_refresh_all<R: Runtime>(
    app: tauri::AppHandle<R>,
    force: Option<bool>,
) -> Result<Vec<CopilotAccountView>, String> {
    let force_flag = force.unwrap_or(false);
    let lease = crate::sync::claim_refresh_or_use_cache("copilot", "all", 60, force_flag).await;
    if let crate::sync::RefreshLeaseDecision::SkipWithCache { cached_provider, .. } = lease {
        if let Some(ref cached) = cached_provider {
            if apply_cached_copilot_telemetry(cached) {
                emit_copilot_updated(&app);
            }
        }
        return Ok(list_copilot_views());
    }
    let lease_id = match lease {
        crate::sync::RefreshLeaseDecision::Proceed { lease_id, .. } => lease_id,
        _ => None,
    };

    let mut store = load_copilot_store();
    let client = build_http_client().map_err(|e| e.to_string())?;
    for acc in &mut store.accounts {
        let _ = refresh_single_account_network(&client, acc).await;
    }
    save_copilot_store(&store).map_err(|e| e.to_string())?;
    emit_copilot_updated(&app);
    crate::sync::complete_refresh_and_report(
        "copilot",
        "all",
        lease_id.as_deref(),
        true,
        Some(build_copilot_telemetry_snapshot()),
    )
    .await;
    Ok(list_copilot_views())
}

#[tauri::command(rename_all = "camelCase")]
pub async fn copilot_switch_account<R: Runtime>(
    app: tauri::AppHandle<R>,
    account_id: String,
) -> Result<CopilotAccountView, String> {
    let mut store = load_copilot_store();
    let idx = store
        .accounts
        .iter()
        .position(|a| a.id == account_id)
        .ok_or_else(|| format!("未找到 Copilot 账号: {account_id}"))?;

    write_local_copilot_auth(&store.accounts[idx])
        .map_err(|e| format!("写入本机 Copilot 凭证失败: {e}"))?;
    store.accounts[idx].last_used_at = Some(Utc::now().timestamp());
    store.active_account_id = Some(account_id);
    save_copilot_store(&store).map_err(|e| e.to_string())?;

    let view = to_view(&store.accounts[idx], store.active_account_id.as_deref());
    emit_copilot_updated(&app);
    crate::sync::spawn_telemetry_report_provider("copilot", build_copilot_telemetry_snapshot());
    Ok(view)
}

#[tauri::command(rename_all = "camelCase")]
pub async fn copilot_delete_account<R: Runtime>(
    app: tauri::AppHandle<R>,
    account_id: String,
) -> Result<(), String> {
    let mut store = load_copilot_store();
    let prev_len = store.accounts.len();
    store.accounts.retain(|a| a.id != account_id);
    if store.accounts.len() == prev_len {
        return Err(format!("未找到 Copilot 账号: {account_id}"));
    }
    if store.active_account_id.as_deref() == Some(account_id.as_str()) {
        store.active_account_id = store.accounts.first().map(|a| a.id.clone());
    }
    save_copilot_store(&store).map_err(|e| e.to_string())?;
    emit_copilot_updated(&app);
    crate::sync::spawn_telemetry_report_provider("copilot", build_copilot_telemetry_snapshot());
    Ok(())
}

pub fn merge_copilot_stores(local: &CopilotStore, remote: &CopilotStore) -> CopilotStore {
    let mut by_id: HashMap<String, CopilotAccount> = HashMap::new();
    let mut order: Vec<String> = Vec::new();

    for acc in &local.accounts {
        order.push(acc.id.clone());
        by_id.insert(acc.id.clone(), acc.clone());
    }
    for r_acc in &remote.accounts {
        match by_id.get(&r_acc.id) {
            Some(l_acc) => {
                let r_ts = (
                    r_acc.last_refreshed_at.unwrap_or(0),
                    r_acc.last_used_at.unwrap_or(0),
                    r_acc.created_at,
                );
                let l_ts = (
                    l_acc.last_refreshed_at.unwrap_or(0),
                    l_acc.last_used_at.unwrap_or(0),
                    l_acc.created_at,
                );
                if r_ts > l_ts {
                    by_id.insert(r_acc.id.clone(), r_acc.clone());
                }
            }
            None => {
                order.push(r_acc.id.clone());
                by_id.insert(r_acc.id.clone(), r_acc.clone());
            }
        }
    }

    let accounts: Vec<CopilotAccount> = order.into_iter().filter_map(|id| by_id.remove(&id)).collect();
    let active_account_id = local
        .active_account_id
        .as_ref()
        .filter(|id| accounts.iter().any(|a| &a.id == *id))
        .cloned()
        .or_else(|| {
            remote
                .active_account_id
                .as_ref()
                .filter(|id| accounts.iter().any(|a| &a.id == *id))
                .cloned()
        });

    CopilotStore {
        version: local.version.max(remote.version).max(1),
        accounts,
        active_account_id,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_copilot_quota_snapshots_and_free_quotas() {
        let mut acc = CopilotAccount {
            id: "1".into(),
            login: "octocat".into(),
            name: "octocat".into(),
            email: None,
            plan_type: None,
            access_token: "tok".into(),
            premium_remaining_pct: None,
            premium_remaining: None,
            premium_entitlement: None,
            chat_remaining_pct: None,
            completions_remaining_pct: None,
            quota_reset_at: None,
            status: AccountStatus::Ok,
            status_reason: None,
            last_refreshed_at: None,
            last_used_at: None,
            created_at: 100,
        };

        let payload = json!({
            "copilot_plan": "individual_pro",
            "quota_reset_date_utc": "2027-01-01T00:00:00Z",
            "quota_snapshots": {
                "premium_interactions": {
                    "entitlement": 300,
                    "remaining": 210,
                    "percent_remaining": 70.0,
                    "unlimited": false
                },
                "chat": { "unlimited": true },
                "completions": { "unlimited": true }
            }
        });
        apply_copilot_user_json(&mut acc, &payload);
        assert_eq!(acc.plan_type.as_deref(), Some("individual_pro"));
        assert_eq!(acc.premium_remaining_pct, Some(70.0));
        assert_eq!(acc.premium_remaining, Some(210));
        assert_eq!(acc.chat_remaining_pct, Some(100.0));
        assert!(acc.quota_reset_at.is_some());
        let view = to_view(&acc, Some("1"));
        assert_eq!(view.bottleneck_pct, Some(70.0));
        assert!(view.is_active);
    }

    #[test]
    fn merges_copilot_stores_keeping_newer_refresh() {
        let mk = |id: &str, pct: f64, ts: i64| CopilotAccount {
            id: id.into(),
            login: format!("u-{id}"),
            name: format!("u-{id}"),
            email: None,
            plan_type: Some("pro".into()),
            access_token: format!("tok-{id}"),
            premium_remaining_pct: Some(pct),
            premium_remaining: None,
            premium_entitlement: None,
            chat_remaining_pct: None,
            completions_remaining_pct: None,
            quota_reset_at: None,
            status: AccountStatus::Ok,
            status_reason: None,
            last_refreshed_at: Some(ts),
            last_used_at: None,
            created_at: 10,
        };
        let local = CopilotStore {
            version: 1,
            accounts: vec![mk("1", 50.0, 100), mk("2", 80.0, 100)],
            active_account_id: Some("2".into()),
        };
        let remote = CopilotStore {
            version: 1,
            accounts: vec![mk("1", 35.0, 200), mk("3", 95.0, 150)],
            active_account_id: Some("3".into()),
        };
        let merged = merge_copilot_stores(&local, &remote);
        assert_eq!(merged.accounts.len(), 3);
        assert_eq!(merged.active_account_id.as_deref(), Some("2"));
        assert_eq!(
            merged.accounts.iter().find(|a| a.id == "1").unwrap().premium_remaining_pct,
            Some(35.0)
        );
    }
}
