//! Local Cursor IDE multi-account manager (zero-proxy).
//!
//! Supports importing active sessions directly from Cursor's local SQLite
//! `state.vscdb`, importing `WorkosCursorSessionToken` / JWT access tokens,
//! querying usage/quota summaries, and switching accounts safely via SQLite
//! transaction + automatic backup.

use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::time::Duration;

use anyhow::{bail, Context, Result};
use base64::engine::general_purpose::{URL_SAFE, URL_SAFE_NO_PAD};
use base64::Engine;
use chrono::{DateTime, Utc};
use rusqlite::{Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{Emitter, Runtime};
use uuid::Uuid;

use crate::auth::switcher::atomic_write_auth;
use crate::providers::{AccountStatus, QuotaMetric};

pub const CURSOR_UPDATED_EVENT: &str = "cursor-updated";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CursorStore {
    pub version: u32,
    #[serde(default)]
    pub accounts: Vec<CursorAccount>,
    #[serde(default)]
    pub active_account_id: Option<String>,
}

impl Default for CursorStore {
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
pub struct CursorAccount {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub email: Option<String>,
    #[serde(default)]
    pub user_id: Option<String>,
    #[serde(default)]
    pub membership_type: Option<String>,
    pub access_token: String,
    #[serde(default)]
    pub refresh_token: Option<String>,
    #[serde(default)]
    pub session_token: Option<String>,
    #[serde(default)]
    pub plan_remaining_pct: Option<f64>,
    #[serde(default)]
    pub plan_used: Option<f64>,
    #[serde(default)]
    pub plan_limit: Option<f64>,
    #[serde(default)]
    pub on_demand_used: Option<f64>,
    #[serde(default)]
    pub on_demand_limit: Option<f64>,
    #[serde(default)]
    pub billing_cycle_end: Option<i64>,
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
pub struct CursorAccountView {
    pub id: String,
    pub name: String,
    pub email: Option<String>,
    pub user_id: Option<String>,
    pub membership_type: Option<String>,
    pub is_active: bool,
    pub status: AccountStatus,
    pub status_reason: Option<String>,
    pub quotas: Vec<QuotaMetric>,
    pub bottleneck_pct: Option<f64>,
    pub plan_used: Option<f64>,
    pub plan_limit: Option<f64>,
    pub on_demand_used: Option<f64>,
    pub on_demand_limit: Option<f64>,
    pub billing_cycle_end: Option<i64>,
    pub last_refreshed_at: Option<i64>,
    pub last_used_at: Option<i64>,
    pub created_at: i64,
}

fn store_path() -> Result<PathBuf> {
    Ok(crate::auth::get_config_dir()?.join("cursor-accounts.json"))
}

pub fn load_cursor_store() -> CursorStore {
    let Ok(path) = store_path() else {
        return CursorStore::default();
    };
    let Ok(bytes) = fs::read(&path) else {
        return CursorStore::default();
    };
    serde_json::from_slice(&bytes).unwrap_or_default()
}

pub fn save_cursor_store(store: &CursorStore) -> Result<()> {
    let dir = crate::auth::get_config_dir()?;
    fs::create_dir_all(&dir)?;
    let path = dir.join("cursor-accounts.json");
    let bytes = serde_json::to_vec_pretty(store)?;
    atomic_write_auth(&path, &bytes)
}

fn cursor_quota_metrics(acc: &CursorAccount) -> Vec<QuotaMetric> {
    let mut metrics = Vec::new();
    if let Some(pct) = acc.plan_remaining_pct {
        let label = match (acc.plan_used, acc.plan_limit) {
            (Some(used), Some(limit)) if limit > 0.0 => {
                format!("套餐额度 ({:.0}/{:.0})", (limit - used).max(0.0), limit)
            }
            _ => "套餐额度".to_string(),
        };
        metrics.push(QuotaMetric {
            id: "plan".to_string(),
            label,
            remaining_pct: pct.clamp(0.0, 100.0),
            reset_at: acc.billing_cycle_end,
            window_seconds: Some(30 * 86_400),
            status: Some(if pct <= 0.0 {
                AccountStatus::RateLimited
            } else {
                AccountStatus::Ok
            }),
        });
    }
    if let (Some(used), Some(limit)) = (acc.on_demand_used, acc.on_demand_limit) {
        if limit > 0.0 {
            let rem_pct = (((limit - used) / limit) * 100.0).clamp(0.0, 100.0);
            metrics.push(QuotaMetric {
                id: "on_demand".to_string(),
                label: format!("按需额度 (${:.2}/${:.2})", used, limit),
                remaining_pct: rem_pct,
                reset_at: acc.billing_cycle_end,
                window_seconds: Some(30 * 86_400),
                status: Some(AccountStatus::Ok),
            });
        }
    }
    metrics
}

pub fn to_view(acc: &CursorAccount, active_id: Option<&str>) -> CursorAccountView {
    let quotas = cursor_quota_metrics(acc);
    let bottleneck_pct = crate::providers::compute_bottleneck_pct(&quotas);
    CursorAccountView {
        id: acc.id.clone(),
        name: acc.name.clone(),
        email: acc.email.clone(),
        user_id: acc.user_id.clone(),
        membership_type: acc.membership_type.clone(),
        is_active: active_id == Some(acc.id.as_str()),
        status: acc.status,
        status_reason: acc.status_reason.clone(),
        quotas,
        bottleneck_pct,
        plan_used: acc.plan_used,
        plan_limit: acc.plan_limit,
        on_demand_used: acc.on_demand_used,
        on_demand_limit: acc.on_demand_limit,
        billing_cycle_end: acc.billing_cycle_end,
        last_refreshed_at: acc.last_refreshed_at,
        last_used_at: acc.last_used_at,
        created_at: acc.created_at,
    }
}

pub fn list_cursor_views() -> Vec<CursorAccountView> {
    let store = load_cursor_store();
    let active = store.active_account_id.as_deref();
    store
        .accounts
        .iter()
        .map(|a| to_view(a, active))
        .collect()
}

pub fn build_cursor_telemetry_snapshot() -> Value {
    let store = load_cursor_store();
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
                "planType": v.membership_type,
                "isActive": v.is_active,
                "status": v.status,
                "bottleneckPct": v.bottleneck_pct,
                "onDemandUsed": v.on_demand_used,
                "quotas": v.quotas,
                "subscriptionExpiresAt": expiries.get(&format!("cursor:{}", v.id)).cloned(),
                "updatedAt": v.last_refreshed_at.unwrap_or(v.created_at),
            })
        })
        .collect();
    json!({
        "updatedAt": Utc::now().timestamp(),
        "accounts": accounts,
    })
}

pub fn apply_cached_cursor_telemetry(cached_provider: &Value) -> bool {
    let Some(arr) = cached_provider.get("accounts").and_then(Value::as_array) else {
        return false;
    };
    let mut store = load_cursor_store();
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
            acc.membership_type = Some(plan.to_string());
        }
        if let Some(od) = item.get("onDemandUsed").and_then(Value::as_f64) {
            acc.on_demand_used = Some(od);
        }
        if let Some(quotas) = item.get("quotas").and_then(Value::as_array) {
            for q in quotas {
                if q.get("id").and_then(Value::as_str) == Some("plan") {
                    acc.plan_remaining_pct = q.get("remainingPct").and_then(Value::as_f64);
                    if let Some(r) = q.get("resetAt").and_then(Value::as_i64) {
                        acc.billing_cycle_end = Some(r);
                    }
                }
            }
        }
        acc.last_refreshed_at = Some(remote_ts);
        changed = true;
    }
    if changed {
        let _ = save_cursor_store(&store);
    }
    changed
}

pub fn cursor_state_db_path() -> Result<PathBuf> {
    #[cfg(windows)]
    {
        let appdata = dirs::config_dir().context("无法定位 APPDATA 目录")?;
        return Ok(appdata.join("Cursor").join("User").join("globalStorage").join("state.vscdb"));
    }
    #[cfg(target_os = "macos")]
    {
        let home = dirs::home_dir().context("无法获取用户主目录")?;
        return Ok(home
            .join("Library")
            .join("Application Support")
            .join("Cursor")
            .join("User")
            .join("globalStorage")
            .join("state.vscdb"));
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let home = dirs::home_dir().context("无法获取用户主目录")?;
        return Ok(home
            .join(".config")
            .join("Cursor")
            .join("User")
            .join("globalStorage")
            .join("state.vscdb"));
    }
}

pub fn decode_jwt_claims(token: &str) -> Option<Value> {
    let parts: Vec<&str> = token.split('.').collect();
    if parts.len() < 2 {
        return None;
    }
    let payload = URL_SAFE_NO_PAD
        .decode(parts[1])
        .or_else(|_| URL_SAFE.decode(parts[1]))
        .ok()?;
    serde_json::from_slice(&payload).ok()
}

/// Parses either a `WorkosCursorSessionToken` (`user_01...::eyJ...` or `%3A%3A`)
/// or a plain JWT `accessToken`.
pub fn parse_cursor_token_input(raw: &str) -> (Option<String>, String, Option<String>) {
    let trimmed = raw.trim().trim_start_matches("WorkosCursorSessionToken=").trim();
    let decoded = trimmed.replace("%3A%3A", "::").replace("%3a%3a", "::");
    if let Some((uid, jwt)) = decoded.split_once("::") {
        let uid = uid.trim().to_string();
        let jwt = jwt.trim().to_string();
        let session = format!("{uid}::{jwt}");
        return (Some(uid), jwt, Some(session));
    }

    let user_id = decode_jwt_claims(&decoded)
        .and_then(|c| c.get("sub").and_then(Value::as_str).map(ToString::to_string))
        .map(|sub| sub.rsplit('|').next().unwrap_or(&sub).to_string());
    let session = user_id.as_ref().map(|uid| format!("{uid}::{decoded}"));
    (user_id, decoded, session)
}

fn parse_iso_or_epoch(val: &Value) -> Option<i64> {
    if let Some(n) = val.as_i64() {
        return Some(if n > 10_000_000_000 { n / 1000 } else { n });
    }
    let s = val.as_str()?;
    DateTime::parse_from_rfc3339(s).ok().map(|dt| dt.timestamp())
}

pub fn apply_cursor_usage_summary_json(acc: &mut CursorAccount, body: &Value) {
    if let Some(m) = body
        .get("membershipType")
        .or_else(|| body.get("membership_type"))
        .and_then(Value::as_str)
    {
        acc.membership_type = Some(m.to_string());
    }
    if let Some(end) = body
        .get("billingCycleEnd")
        .or_else(|| body.get("billing_cycle_end"))
        .and_then(parse_iso_or_epoch)
    {
        acc.billing_cycle_end = Some(end);
    }

    if let Some(plan) = body
        .get("individualUsage")
        .and_then(|u| u.get("plan"))
        .and_then(Value::as_object)
    {
        let used = plan.get("used").and_then(Value::as_f64);
        let limit = plan.get("limit").and_then(Value::as_f64);
        let pct_used = plan
            .get("totalPercentUsed")
            .or_else(|| plan.get("apiPercentUsed"))
            .and_then(Value::as_f64)
            .or_else(|| match (used, limit) {
                (Some(u), Some(l)) if l > 0.0 => Some((u / l) * 100.0),
                _ => None,
            });
        acc.plan_used = used;
        acc.plan_limit = limit;
        if let Some(pu) = pct_used {
            acc.plan_remaining_pct = Some((100.0 - pu).clamp(0.0, 100.0));
        }
    }

    if let Some(od) = body
        .get("individualUsage")
        .and_then(|u| u.get("onDemand"))
        .and_then(Value::as_object)
    {
        if let Some(u) = od.get("used").and_then(Value::as_f64) {
            acc.on_demand_used = Some(u / 100.0);
        }
        if let Some(l) = od.get("limit").and_then(Value::as_f64) {
            acc.on_demand_limit = Some(l / 100.0);
        }
    }

    // Legacy `cursor.com/api/usage` format (`gpt-4.numRequests` / `maxRequestUsage`)
    if acc.plan_remaining_pct.is_none() {
        if let Some(gpt4) = body.get("gpt-4").and_then(Value::as_object) {
            let used = gpt4.get("numRequests").and_then(Value::as_f64);
            let limit = gpt4.get("maxRequestUsage").and_then(Value::as_f64);
            acc.plan_used = used;
            acc.plan_limit = limit;
            if let (Some(u), Some(l)) = (used, limit) {
                if l > 0.0 {
                    acc.plan_remaining_pct = Some(((1.0 - (u / l)) * 100.0).clamp(0.0, 100.0));
                }
            }
        }
    }

    let bottleneck = crate::providers::compute_bottleneck_pct(&cursor_quota_metrics(acc));
    acc.status = if bottleneck.is_some_and(|p| p <= 0.0) {
        AccountStatus::RateLimited
    } else {
        AccountStatus::Ok
    };
    acc.status_reason = None;
    acc.last_refreshed_at = Some(Utc::now().timestamp());
}

fn build_http_client() -> Result<reqwest::Client> {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(20))
        .user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/135.0.0.0 Safari/537.36")
        .build()
        .context("创建 Cursor HTTP 客户端失败")
}

async fn refresh_single_cursor_network(client: &reqwest::Client, acc: &mut CursorAccount) -> Result<()> {
    let cookie_val = acc.session_token.clone().or_else(|| {
        acc.user_id
            .as_ref()
            .map(|uid| format!("{uid}::{}", acc.access_token))
    });

    // 1. Primary: cursor.com/api/usage-summary with WorkosCursorSessionToken
    if let Some(ref session) = cookie_val {
        let cookie_header = format!("WorkosCursorSessionToken={}", session.replace("::", "%3A%3A"));
        if let Ok(resp) = client
            .get("https://cursor.com/api/usage-summary")
            .header("Cookie", &cookie_header)
            .header("Accept", "application/json")
            .send()
            .await
        {
            if resp.status().is_success() {
                if let Ok(body) = resp.json::<Value>().await {
                    apply_cursor_usage_summary_json(acc, &body);
                    return Ok(());
                }
            } else if resp.status().as_u16() == 401 {
                acc.status = AccountStatus::Expired;
                acc.status_reason = Some("Cursor 会话已过期（401），请重新导入".to_string());
                acc.last_refreshed_at = Some(Utc::now().timestamp());
                return Ok(());
            }
        }

        // 2. Fallback: legacy cursor.com/api/usage?user=<uid>
        if let Some(ref uid) = acc.user_id {
            if let Ok(resp) = client
                .get(format!("https://cursor.com/api/usage?user={}", urlencoding::encode(uid)))
                .header("Cookie", &cookie_header)
                .header("Accept", "application/json")
                .send()
                .await
            {
                if resp.status().is_success() {
                    if let Ok(body) = resp.json::<Value>().await {
                        apply_cursor_usage_summary_json(acc, &body);
                        return Ok(());
                    }
                }
            }
        }
    }

    // 3. Fallback: api2.cursor.sh stripe profile with Bearer access_token
    if !acc.access_token.is_empty() && !acc.access_token.starts_with("cursor-safe-storage:") {
        let resp = client
            .get("https://api2.cursor.sh/auth/full_stripe_profile")
            .bearer_auth(&acc.access_token)
            .header("Accept", "application/json")
            .send()
            .await
            .context("请求 Cursor 额度接口失败")?;
        let status = resp.status();
        if status.is_success() {
            let body: Value = resp.json().await.context("解析 Cursor 套餐信息失败")?;
            apply_cursor_usage_summary_json(acc, &body);
            return Ok(());
        }
        if status.as_u16() == 401 {
            acc.status = AccountStatus::Expired;
            acc.status_reason = Some("Cursor Token 已失效（401）".to_string());
            acc.last_refreshed_at = Some(Utc::now().timestamp());
            return Ok(());
        }
        acc.status = AccountStatus::Error;
        acc.status_reason = Some(format!("Cursor 接口返回 HTTP {}", status.as_u16()));
        acc.last_refreshed_at = Some(Utc::now().timestamp());
        return Ok(());
    }

    acc.status = AccountStatus::Error;
    acc.status_reason = Some("缺少可用的 WorkosCursorSessionToken 或明文 AccessToken".to_string());
    acc.last_refreshed_at = Some(Utc::now().timestamp());
    Ok(())
}

fn read_vscdb_key(conn: &Connection, key: &str) -> Option<String> {
    conn.query_row(
        "SELECT value FROM ItemTable WHERE key = ?1",
        [key],
        |row| row.get::<_, String>(0),
    )
    .optional()
    .ok()
    .flatten()
    .map(|s| s.trim().to_string())
    .filter(|s| !s.is_empty())
}

fn write_cursor_vscdb(acc: &CursorAccount) -> Result<()> {
    let db_path = cursor_state_db_path()?;
    if !db_path.exists() {
        bail!("未检测到本机 Cursor 数据库：{}", db_path.display());
    }

    // Backup before modifying Cursor state.vscdb
    let backup_path = db_path.with_extension("vscdb.agent-switcher.bak");
    let _ = fs::copy(&db_path, &backup_path);

    let mut conn = Connection::open(&db_path)
        .with_context(|| format!("打开 Cursor state.vscdb 失败: {}", db_path.display()))?;
    let tx = conn.transaction()?;
    tx.execute(
        "INSERT OR REPLACE INTO ItemTable (key, value) VALUES (?1, ?2)",
        ("cursorAuth/accessToken", &acc.access_token),
    )?;
    if let Some(ref rt) = acc.refresh_token {
        tx.execute(
            "INSERT OR REPLACE INTO ItemTable (key, value) VALUES (?1, ?2)",
            ("cursorAuth/refreshToken", rt),
        )?;
    }
    if let Some(ref email) = acc.email {
        tx.execute(
            "INSERT OR REPLACE INTO ItemTable (key, value) VALUES (?1, ?2)",
            ("cursorAuth/cachedEmail", email),
        )?;
    }
    if let Some(ref plan) = acc.membership_type {
        tx.execute(
            "INSERT OR REPLACE INTO ItemTable (key, value) VALUES (?1, ?2)",
            ("cursorAuth/stripeMembershipType", plan),
        )?;
    }
    tx.commit()?;
    Ok(())
}

fn emit_cursor_updated<R: Runtime>(app: &tauri::AppHandle<R>) {
    let _ = app.emit(CURSOR_UPDATED_EVENT, json!({ "ts": Utc::now().timestamp() }));
}

#[tauri::command]
pub async fn cursor_list_accounts() -> Result<Vec<CursorAccountView>, String> {
    Ok(list_cursor_views())
}

#[tauri::command]
pub async fn cursor_import_local<R: Runtime>(
    app: tauri::AppHandle<R>,
) -> Result<CursorAccountView, String> {
    let db_path = cursor_state_db_path().map_err(|e| e.to_string())?;
    if !db_path.exists() {
        return Err(format!(
            "未检测到本机 Cursor state.vscdb（{}），请先在本机登录 Cursor 或使用 Cookie/Token 导入",
            db_path.display()
        ));
    }

    let conn = Connection::open_with_flags(&db_path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|e| format!("读取 Cursor 数据库失败: {e}"))?;
    let access_token = read_vscdb_key(&conn, "cursorAuth/accessToken")
        .ok_or_else(|| "Cursor state.vscdb 中未找到 cursorAuth/accessToken，请先登录 Cursor".to_string())?;
    let refresh_token = read_vscdb_key(&conn, "cursorAuth/refreshToken");
    let cached_email = read_vscdb_key(&conn, "cursorAuth/cachedEmail");
    let membership = read_vscdb_key(&conn, "cursorAuth/stripeMembershipType");
    drop(conn);

    let (user_id, clean_access, session_token) = parse_cursor_token_input(&access_token);
    let claims = decode_jwt_claims(&clean_access);
    let email = cached_email.or_else(|| {
        claims
            .as_ref()
            .and_then(|c| c.get("email").and_then(Value::as_str).map(ToString::to_string))
    });
    let id = user_id
        .clone()
        .or_else(|| email.clone())
        .unwrap_or_else(|| Uuid::new_v4().to_string());
    let name = email
        .clone()
        .or_else(|| user_id.clone())
        .unwrap_or_else(|| "Cursor 账号".to_string());
    let now = Utc::now().timestamp();

    let mut store = load_cursor_store();
    let existing_idx = store.accounts.iter().position(|a| {
        a.id == id
            || (email.is_some()
                && a.email
                    .as_deref()
                    .is_some_and(|e| e.eq_ignore_ascii_case(email.as_deref().unwrap_or(""))))
    });

    let mut account = if let Some(idx) = existing_idx {
        let mut prev = store.accounts[idx].clone();
        prev.access_token = clean_access;
        if refresh_token.is_some() {
            prev.refresh_token = refresh_token;
        }
        if session_token.is_some() {
            prev.session_token = session_token;
        }
        if email.is_some() {
            prev.email = email;
        }
        if membership.is_some() {
            prev.membership_type = membership;
        }
        prev
    } else {
        CursorAccount {
            id,
            name,
            email,
            user_id,
            membership_type: membership,
            access_token: clean_access,
            refresh_token,
            session_token,
            plan_remaining_pct: None,
            plan_used: None,
            plan_limit: None,
            on_demand_used: None,
            on_demand_limit: None,
            billing_cycle_end: None,
            status: AccountStatus::Ok,
            status_reason: None,
            last_refreshed_at: None,
            last_used_at: Some(now),
            created_at: now,
        }
    };

    if let Ok(client) = build_http_client() {
        let _ = refresh_single_cursor_network(&client, &mut account).await;
    }

    let acc_id = account.id.clone();
    if let Some(idx) = existing_idx {
        store.accounts[idx] = account.clone();
    } else {
        store.accounts.push(account.clone());
    }
    store.active_account_id = Some(acc_id);
    save_cursor_store(&store).map_err(|e| e.to_string())?;

    let view = to_view(&account, store.active_account_id.as_deref());
    emit_cursor_updated(&app);
    crate::sync::spawn_telemetry_report_provider("cursor", build_cursor_telemetry_snapshot());
    Ok(view)
}

#[tauri::command(rename_all = "camelCase")]
pub async fn cursor_import_token<R: Runtime>(
    app: tauri::AppHandle<R>,
    token: String,
    refresh_token: Option<String>,
    email: Option<String>,
    label: Option<String>,
) -> Result<CursorAccountView, String> {
    if token.trim().is_empty() {
        return Err("请填写 WorkosCursorSessionToken 或 Cursor AccessToken".to_string());
    }
    let (user_id, clean_access, session_token) = parse_cursor_token_input(&token);
    let claims = decode_jwt_claims(&clean_access);
    let resolved_email = email
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .or_else(|| {
            claims
                .as_ref()
                .and_then(|c| c.get("email").and_then(Value::as_str).map(ToString::to_string))
        });
    let id = user_id
        .clone()
        .or_else(|| resolved_email.clone())
        .unwrap_or_else(|| Uuid::new_v4().to_string());
    let name = label
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .or_else(|| resolved_email.clone())
        .or_else(|| user_id.clone())
        .unwrap_or_else(|| "Cursor 账号".to_string());
    let now = Utc::now().timestamp();

    let mut store = load_cursor_store();
    let existing_idx = store.accounts.iter().position(|a| a.id == id);
    let mut account = if let Some(idx) = existing_idx {
        let mut prev = store.accounts[idx].clone();
        prev.name = name;
        prev.access_token = clean_access;
        if refresh_token.as_ref().is_some_and(|s| !s.trim().is_empty()) {
            prev.refresh_token = refresh_token.map(|s| s.trim().to_string());
        }
        if session_token.is_some() {
            prev.session_token = session_token;
        }
        if resolved_email.is_some() {
            prev.email = resolved_email;
        }
        prev
    } else {
        CursorAccount {
            id,
            name,
            email: resolved_email,
            user_id,
            membership_type: None,
            access_token: clean_access,
            refresh_token: refresh_token
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty()),
            session_token,
            plan_remaining_pct: None,
            plan_used: None,
            plan_limit: None,
            on_demand_used: None,
            on_demand_limit: None,
            billing_cycle_end: None,
            status: AccountStatus::Ok,
            status_reason: None,
            last_refreshed_at: None,
            last_used_at: None,
            created_at: now,
        }
    };

    if let Ok(client) = build_http_client() {
        let _ = refresh_single_cursor_network(&client, &mut account).await;
    }

    let acc_id = account.id.clone();
    if let Some(idx) = existing_idx {
        store.accounts[idx] = account.clone();
    } else {
        store.accounts.push(account.clone());
    }
    if store.active_account_id.is_none() {
        store.active_account_id = Some(acc_id);
    }
    save_cursor_store(&store).map_err(|e| e.to_string())?;

    let view = to_view(&account, store.active_account_id.as_deref());
    emit_cursor_updated(&app);
    crate::sync::spawn_telemetry_report_provider("cursor", build_cursor_telemetry_snapshot());
    Ok(view)
}

#[tauri::command(rename_all = "camelCase")]
pub async fn cursor_refresh_quota<R: Runtime>(
    app: tauri::AppHandle<R>,
    account_id: String,
    force: Option<bool>,
) -> Result<CursorAccountView, String> {
    let force_flag = force.unwrap_or(false);
    let lease = crate::sync::claim_refresh_or_use_cache("cursor", &account_id, 60, force_flag).await;
    if let crate::sync::RefreshLeaseDecision::SkipWithCache { cached_provider, .. } = lease {
        if let Some(ref cached) = cached_provider {
            if apply_cached_cursor_telemetry(cached) {
                emit_cursor_updated(&app);
            }
        }
        let store = load_cursor_store();
        let active = store.active_account_id.as_deref();
        return store
            .accounts
            .iter()
            .find(|a| a.id == account_id)
            .map(|a| to_view(a, active))
            .ok_or_else(|| format!("未找到 Cursor 账号: {account_id}"));
    }
    let lease_id = match lease {
        crate::sync::RefreshLeaseDecision::Proceed { lease_id, .. } => lease_id,
        _ => None,
    };

    let mut store = load_cursor_store();
    let idx = store
        .accounts
        .iter()
        .position(|a| a.id == account_id)
        .ok_or_else(|| format!("未找到 Cursor 账号: {account_id}"))?;
    let client = build_http_client().map_err(|e| e.to_string())?;
    if let Err(err) = refresh_single_cursor_network(&client, &mut store.accounts[idx]).await {
        crate::sync::complete_refresh_and_report("cursor", &account_id, lease_id.as_deref(), false, None).await;
        return Err(err.to_string());
    }

    save_cursor_store(&store).map_err(|e| e.to_string())?;
    let view = to_view(&store.accounts[idx], store.active_account_id.as_deref());
    emit_cursor_updated(&app);
    crate::sync::complete_refresh_and_report(
        "cursor",
        &account_id,
        lease_id.as_deref(),
        true,
        Some(build_cursor_telemetry_snapshot()),
    )
    .await;
    Ok(view)
}

#[tauri::command(rename_all = "camelCase")]
pub async fn cursor_refresh_all<R: Runtime>(
    app: tauri::AppHandle<R>,
    force: Option<bool>,
) -> Result<Vec<CursorAccountView>, String> {
    let force_flag = force.unwrap_or(false);
    let lease = crate::sync::claim_refresh_or_use_cache("cursor", "all", 60, force_flag).await;
    if let crate::sync::RefreshLeaseDecision::SkipWithCache { cached_provider, .. } = lease {
        if let Some(ref cached) = cached_provider {
            if apply_cached_cursor_telemetry(cached) {
                emit_cursor_updated(&app);
            }
        }
        return Ok(list_cursor_views());
    }
    let lease_id = match lease {
        crate::sync::RefreshLeaseDecision::Proceed { lease_id, .. } => lease_id,
        _ => None,
    };

    let mut store = load_cursor_store();
    let client = build_http_client().map_err(|e| e.to_string())?;
    for acc in &mut store.accounts {
        let _ = refresh_single_cursor_network(&client, acc).await;
    }
    save_cursor_store(&store).map_err(|e| e.to_string())?;
    emit_cursor_updated(&app);
    crate::sync::complete_refresh_and_report(
        "cursor",
        "all",
        lease_id.as_deref(),
        true,
        Some(build_cursor_telemetry_snapshot()),
    )
    .await;
    Ok(list_cursor_views())
}

#[tauri::command(rename_all = "camelCase")]
pub async fn cursor_switch_account<R: Runtime>(
    app: tauri::AppHandle<R>,
    account_id: String,
) -> Result<CursorAccountView, String> {
    let mut store = load_cursor_store();
    let idx = store
        .accounts
        .iter()
        .position(|a| a.id == account_id)
        .ok_or_else(|| format!("未找到 Cursor 账号: {account_id}"))?;

    write_cursor_vscdb(&store.accounts[idx])
        .map_err(|e| format!("写入 Cursor 本地状态库失败（请先关闭 Cursor 再重试）: {e}"))?;
    store.accounts[idx].last_used_at = Some(Utc::now().timestamp());
    store.active_account_id = Some(account_id);
    save_cursor_store(&store).map_err(|e| e.to_string())?;

    let view = to_view(&store.accounts[idx], store.active_account_id.as_deref());
    emit_cursor_updated(&app);
    crate::sync::spawn_telemetry_report_provider("cursor", build_cursor_telemetry_snapshot());
    Ok(view)
}

#[tauri::command(rename_all = "camelCase")]
pub async fn cursor_delete_account<R: Runtime>(
    app: tauri::AppHandle<R>,
    account_id: String,
) -> Result<(), String> {
    let mut store = load_cursor_store();
    let prev_len = store.accounts.len();
    store.accounts.retain(|a| a.id != account_id);
    if store.accounts.len() == prev_len {
        return Err(format!("未找到 Cursor 账号: {account_id}"));
    }
    if store.active_account_id.as_deref() == Some(account_id.as_str()) {
        store.active_account_id = store.accounts.first().map(|a| a.id.clone());
    }
    save_cursor_store(&store).map_err(|e| e.to_string())?;
    emit_cursor_updated(&app);
    crate::sync::spawn_telemetry_report_provider("cursor", build_cursor_telemetry_snapshot());
    Ok(())
}

pub fn merge_cursor_stores(local: &CursorStore, remote: &CursorStore) -> CursorStore {
    let mut by_id: HashMap<String, CursorAccount> = HashMap::new();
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

    let accounts: Vec<CursorAccount> = order.into_iter().filter_map(|id| by_id.remove(&id)).collect();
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

    CursorStore {
        version: local.version.max(remote.version).max(1),
        accounts,
        active_account_id,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_workos_session_token_encoded_and_raw() {
        let (uid, jwt, sess) = parse_cursor_token_input("user_01ABC%3A%3AeyJhbGciOiJIUzI1NiJ9.e30.sig");
        assert_eq!(uid.as_deref(), Some("user_01ABC"));
        assert_eq!(jwt, "eyJhbGciOiJIUzI1NiJ9.e30.sig");
        assert_eq!(sess.as_deref(), Some("user_01ABC::eyJhbGciOiJIUzI1NiJ9.e30.sig"));
    }

    #[test]
    fn parses_usage_summary_individual_plan_and_on_demand() {
        let mut acc = CursorAccount {
            id: "u1".into(),
            name: "dev@cursor.sh".into(),
            email: Some("dev@cursor.sh".into()),
            user_id: Some("u1".into()),
            membership_type: None,
            access_token: "tok".into(),
            refresh_token: None,
            session_token: None,
            plan_remaining_pct: None,
            plan_used: None,
            plan_limit: None,
            on_demand_used: None,
            on_demand_limit: None,
            billing_cycle_end: None,
            status: AccountStatus::Ok,
            status_reason: None,
            last_refreshed_at: None,
            last_used_at: None,
            created_at: 100,
        };
        let payload = json!({
            "membershipType": "pro",
            "billingCycleEnd": "2027-01-15T00:00:00Z",
            "individualUsage": {
                "plan": { "used": 200, "limit": 500, "totalPercentUsed": 40.0 },
                "onDemand": { "used": 250, "limit": 1000 }
            }
        });
        apply_cursor_usage_summary_json(&mut acc, &payload);
        assert_eq!(acc.membership_type.as_deref(), Some("pro"));
        assert_eq!(acc.plan_remaining_pct, Some(60.0));
        assert_eq!(acc.on_demand_used, Some(2.5));
        assert_eq!(acc.on_demand_limit, Some(10.0));
        let view = to_view(&acc, Some("u1"));
        assert_eq!(view.bottleneck_pct, Some(60.0));
    }
}
