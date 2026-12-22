//! Tauri IPC commands and background scheduler for WorkBuddy (CN & Global),
//! CodeBuddy CLI switching, credits/expiry tracking, daily check-in, cat travel,
//! growth tasks, auto-rotation, and official credit usage statistics.

use std::collections::HashMap;
use std::sync::{OnceLock, RwLock};
use std::time::Duration;

use serde_json::{json, Value};
use tauri::Emitter;
use wb_switch_core::modules::{
    account, auth_file, checkin, codebuddy_cli, config, credit_usage, credits, oauth, process,
    refresh, rotate, switch, travel, variant::WbVariant,
};

use crate::workbuddy_tasks::{self, WorkBuddyAutoTasksConfig};

pub const WORKBUDDY_UPDATED_EVENT: &str = "workbuddy-updated";

static CREDITS_CACHE: OnceLock<RwLock<HashMap<String, Value>>> = OnceLock::new();
static CHECKIN_CACHE: OnceLock<RwLock<HashMap<String, Value>>> = OnceLock::new();
static TRAVEL_LIVE_CACHE: OnceLock<RwLock<HashMap<String, Value>>> = OnceLock::new();

fn credits_cache() -> &'static RwLock<HashMap<String, Value>> {
    CREDITS_CACHE.get_or_init(|| RwLock::new(HashMap::new()))
}

fn cache_credit(id: String, mut credit: Value) {
    if let Some(obj) = credit.as_object_mut() {
        obj.insert("sampledAt".into(), json!(chrono::Utc::now().timestamp()));
    }
    if let Ok(mut guard) = credits_cache().write() {
        guard.insert(id, credit);
    }
}

pub(crate) fn cached_credit_summary(id: &str) -> Option<Value> {
    let cache = credits_cache().read().ok()?;
    let c = cache.get(id)?;
    if c["ok"] != true { return None; }
    let unlimited = c["unlimited"] == true;
    let remaining = c["totalRemaining"].as_f64();
    if !unlimited && remaining.is_none() { return None; }
    Some(json!({
        "availableCredits": if unlimited { None } else { remaining },
        "expiring7dCredits": c["expiringSoonRemaining"].as_f64(),
        "unlimited": unlimited,
        "updatedAt": c["sampledAt"].as_i64()?,
    }))
}

#[test]
fn workbuddy_credit_telemetry_is_scoped_and_redacted() {
    let id = "test-credit-summary";
    assert!(cached_credit_summary(id).is_none());
    cache_credit(id.into(), json!({"ok":true,"totalRemaining":0,"expiringSoonRemaining":0,"private":"hidden"}));
    let zero = cached_credit_summary(id).unwrap();
    assert_eq!(zero["availableCredits"], 0.0);
    assert!(zero.get("private").is_none());
    cache_credit(id.into(), json!({"ok":true,"totalRemaining":84.5,"expiringSoonRemaining":12}));
    let sample = cached_credit_summary(id).unwrap();
    assert_eq!(sample["availableCredits"], 84.5);
    assert_eq!(sample["expiring7dCredits"], 12.0);
    cache_credit(id.into(), json!({"ok":true,"unlimited":true}));
    assert!(cached_credit_summary(id).unwrap()["availableCredits"].is_null());
    cache_credit(id.into(), json!({"ok":false}));
    assert!(cached_credit_summary(id).is_none());
    credits_cache().write().unwrap().remove(id);
}

pub(crate) async fn refresh_remote_credits() -> (usize, usize) {
    let mut success = 0;
    let mut total = 0;
    for acc in account::load_accounts() {
        let Some(id) = acc.get("id").and_then(Value::as_str) else { continue };
        total += 1;
        cache_credit(id.into(), credits::get_credit_expiry(&acc).await);
        if cached_credit_summary(id).is_some() { success += 1; }
    }
    (success, total)
}

pub(crate) async fn refresh_remote_credit(id: &str) -> Result<(), String> {
    let acc = account::find_account(id).ok_or_else(|| "账号不存在".to_string())?;
    let credit = credits::get_credit_expiry(&acc).await;
    let ok = credit["ok"] == true;
    cache_credit(id.to_string(), credit);
    if ok { Ok(()) } else { Err("积分获取失败，请检查网络和授权".into()) }
}

fn checkin_cache() -> &'static RwLock<HashMap<String, Value>> {
    CHECKIN_CACHE.get_or_init(|| RwLock::new(HashMap::new()))
}

fn travel_live_cache() -> &'static RwLock<HashMap<String, Value>> {
    TRAVEL_LIVE_CACHE.get_or_init(|| RwLock::new(HashMap::new()))
}

fn emit_workbuddy_updated<R: tauri::Runtime>(app: &tauri::AppHandle<R>) {
    let _ = app.emit(WORKBUDDY_UPDATED_EVENT, json!({ "ts": config::now_ms() }));
}

fn build_variant_desktop_status(variant: WbVariant) -> Value {
    let auth = auth_file::read_auth_file(variant);
    let current = auth.as_ref().map(|a| {
        let acct = a.get("account").cloned().unwrap_or_else(|| json!({}));
        json!({
            "uid": account::display_value(&acct, "uid"),
            "nickname": account::display_value(&acct, "nickname"),
            "email": account::display_value(&acct, "email"),
        })
    });
    json!({
        "variant": variant.as_str(),
        "running": process::is_workbuddy_running(variant),
        "authFile": auth_file::auth_file_path(variant).to_string_lossy().to_string(),
        "appPath": auth_file::workbuddy_app_path(variant).to_string_lossy().to_string(),
        "current": current,
    })
}

#[tauri::command]
pub async fn wb_get_snapshot() -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let raw_accounts = account::load_accounts();
        let metas: Vec<Value> = raw_accounts.iter().map(account::account_meta).collect();
        let cn_status = build_variant_desktop_status(WbVariant::Cn);
        let ai_status = build_variant_desktop_status(WbVariant::Ai);
        let cli_status = codebuddy_cli::status();

        let credits_map = credits_cache()
            .read()
            .map(|g| g.clone())
            .unwrap_or_default();
        let checkin_map = checkin_cache()
            .read()
            .map(|g| g.clone())
            .unwrap_or_default();

        let mut travel_map = travel_live_cache()
            .read()
            .map(|g| g.clone())
            .unwrap_or_default();
        for acc in &raw_accounts {
            if let Some(id) = acc.get("id").and_then(Value::as_str) {
                travel_map
                    .entry(id.to_string())
                    .or_insert_with(|| travel::travel_display(id));
            }
        }

        let auto_tasks_config = workbuddy_tasks::load_auto_tasks_config();
        let auto_checkin_config = config::load_checkin_config();
        let auto_travel_config = config::load_travel_config();
        let auto_rotate_config = config::load_auto_rotate_config();
        let rotate_status = rotate::rotate_status();

        json!({
            "accounts": metas,
            "cnStatus": cn_status,
            "aiStatus": ai_status,
            "cliStatus": cli_status,
            "creditsById": credits_map,
            "checkinById": checkin_map,
            "travelById": travel_map,
            "autoTasksConfig": auto_tasks_config,
            "autoCheckinConfig": auto_checkin_config,
            "autoTravelConfig": auto_travel_config,
            "autoRotateConfig": auto_rotate_config,
            "rotateStatus": rotate_status,
            "updatedAt": config::now_ms(),
        })
    })
    .await
    .map_err(|e| format!("查询 WorkBuddy 状态失败: {e}"))
}

#[tauri::command]
pub async fn wb_oauth_start(variant: Option<String>) -> Result<Value, String> {
    oauth::oauth_start(WbVariant::parse(variant.as_deref())).await
}

#[tauri::command(rename_all = "camelCase")]
pub async fn wb_oauth_poll(app: tauri::AppHandle, login_id: String) -> Value {
    let result = oauth::oauth_poll(&login_id).await;
    let succeeded = result.get("done").and_then(Value::as_bool) == Some(true)
        && result.get("error").and_then(Value::as_str).is_none();
    if succeeded {
        emit_workbuddy_updated(&app);
    }
    result
}

#[tauri::command]
pub fn wb_import_local(app: tauri::AppHandle, variant: Option<String>) -> Result<Value, String> {
    let acc = account::import_local(WbVariant::parse(variant.as_deref()))?;
    emit_workbuddy_updated(&app);
    Ok(json!({ "ok": true, "account": acc }))
}

#[tauri::command(rename_all = "camelCase")]
pub fn wb_delete_account(app: tauri::AppHandle, account_id: String) -> Result<Value, String> {
    let mut accounts = account::load_accounts();
    let before = accounts.len();
    accounts.retain(|a| a.get("id").and_then(Value::as_str) != Some(account_id.as_str()));
    if accounts.len() == before {
        return Err("账号不存在".to_string());
    }
    account::save_accounts(&accounts).map_err(|e| e.to_string())?;
    if let Ok(mut guard) = credits_cache().write() {
        guard.remove(&account_id);
    }
    if let Ok(mut guard) = checkin_cache().write() {
        guard.remove(&account_id);
    }
    if let Ok(mut guard) = travel_live_cache().write() {
        guard.remove(&account_id);
    }
    emit_workbuddy_updated(&app);
    Ok(json!({ "ok": true }))
}

#[tauri::command(rename_all = "camelCase")]
pub fn wb_update_account_display(
    app: tauri::AppHandle,
    account_id: String,
    patch: Value,
) -> Result<Value, String> {
    let result = account::update_account_display(&account_id, &patch)?;
    emit_workbuddy_updated(&app);
    Ok(result)
}

#[tauri::command(rename_all = "camelCase")]
pub async fn wb_switch_account(
    app: tauri::AppHandle,
    account_id: String,
    target: Option<String>,
    restart: Option<bool>,
) -> Result<Value, String> {
    if account_id.trim().is_empty() {
        return Err("缺少 accountId".to_string());
    }
    let normalized_target = target
        .as_deref()
        .unwrap_or("workbuddy")
        .trim()
        .to_ascii_lowercase();

    let result = match normalized_target.as_str() {
        "cli" | "codebuddy_cli" => {
            codebuddy_cli::prepare_cli_switch(&account_id).await?;
            tauri::async_runtime::spawn_blocking(move || {
                codebuddy_cli::switch_active_account(&account_id)
            })
            .await
            .map_err(|e| e.to_string())??
        }
        _ => {
            let restart = restart.unwrap_or(true);
            let app_clone = app.clone();
            let progress: switch::ProgressFn = Box::new(move |message| {
                let _ = app_clone.emit("wb-switch-progress", json!({ "message": message }));
            });
            tauri::async_runtime::spawn_blocking(move || {
                switch::switch_account(Some(&progress), &account_id, restart, false, &[], &[])
            })
            .await
            .map_err(|e| e.to_string())??
        }
    };

    emit_workbuddy_updated(&app);
    Ok(result)
}

#[tauri::command]
pub async fn wb_install_cli_helper(app: tauri::AppHandle) -> Result<Value, String> {
    let result = tauri::async_runtime::spawn_blocking(codebuddy_cli::install_helper)
        .await
        .map_err(|e| e.to_string())??;
    emit_workbuddy_updated(&app);
    Ok(result)
}

#[tauri::command]
pub async fn wb_detach_cli_auth(app: tauri::AppHandle) -> Result<Value, String> {
    let result = tauri::async_runtime::spawn_blocking(codebuddy_cli::detach_cli_auth)
        .await
        .map_err(|e| e.to_string())??;
    emit_workbuddy_updated(&app);
    Ok(result)
}

#[tauri::command(rename_all = "camelCase")]
pub async fn wb_refresh_credits(
    app: tauri::AppHandle,
    account_id: Option<String>,
    variant: Option<String>,
) -> Result<Value, String> {
    let variant_filter = variant.as_deref().map(|v| WbVariant::parse(Some(v)));
    let accounts: Vec<Value> = if let Some(id) = account_id {
        vec![account::find_account(&id).ok_or_else(|| "账号不存在".to_string())?]
    } else {
        account::load_accounts()
            .into_iter()
            .filter(|acc| {
                variant_filter
                    .map(|v| account::variant_of(acc) == v)
                    .unwrap_or(true)
            })
            .collect()
    };

    let mut credits_results = serde_json::Map::new();
    let mut checkin_results = serde_json::Map::new();
    let mut travel_results = serde_json::Map::new();

    for acc in accounts {
        let Some(id) = acc.get("id").and_then(Value::as_str).map(String::from) else {
            continue;
        };
        let credit = credits::get_credit_expiry(&acc).await;
        cache_credit(id.clone(), credit.clone());
        credits_results.insert(id.clone(), credit);

        if account::variant_of(&acc) == WbVariant::Cn {
            let mut checkin_status = checkin::get_checkin_status_for_display(&acc).await;
            checkin_status["variant"] = json!("cn");
            if let Ok(mut guard) = checkin_cache().write() {
                guard.insert(id.clone(), checkin_status.clone());
            }
            checkin_results.insert(id.clone(), checkin_status);

            let travel_live = workbuddy_tasks::fetch_travel_live_status(&id).await;
            let travel_val = serde_json::to_value(&travel_live).unwrap_or_else(|_| json!({}));
            if let Ok(mut guard) = travel_live_cache().write() {
                guard.insert(id.clone(), travel_val.clone());
            }
            travel_results.insert(id.clone(), travel_val);
        }
    }

    emit_workbuddy_updated(&app);
    Ok(json!({
        "creditsById": credits_results,
        "checkinById": checkin_results,
        "travelById": travel_results,
    }))
}

#[tauri::command(rename_all = "camelCase")]
pub async fn wb_checkin(app: tauri::AppHandle, account_id: String) -> Result<Value, String> {
    let acc = account::find_account(&account_id).ok_or_else(|| "账号不存在".to_string())?;
    let res = checkin::checkin_account(&acc).await;
    let status = checkin::get_checkin_status_for_display(&acc).await;
    if let Ok(mut guard) = checkin_cache().write() {
        guard.insert(account_id.clone(), status);
    }
    let credit = credits::get_credit_expiry(&acc).await;
    cache_credit(account_id, credit);
    emit_workbuddy_updated(&app);
    Ok(res)
}

#[tauri::command]
pub async fn wb_checkin_all(app: tauri::AppHandle, variant: Option<String>) -> Value {
    let variant_filter = variant.as_deref().map(|v| WbVariant::parse(Some(v)));
    let res = checkin::run_checkin_all(variant_filter, false).await;
    for acc in account::load_accounts() {
        if account::variant_of(&acc) == WbVariant::Cn {
            if let Some(id) = acc.get("id").and_then(Value::as_str).map(String::from) {
                let status = checkin::get_checkin_status_for_display(&acc).await;
                if let Ok(mut guard) = checkin_cache().write() {
                    guard.insert(id, status);
                }
            }
        }
    }
    emit_workbuddy_updated(&app);
    res
}

#[tauri::command(rename_all = "camelCase")]
pub async fn wb_get_travel_status(account_id: String) -> Result<Value, String> {
    let live = workbuddy_tasks::fetch_travel_live_status(&account_id).await;
    let val = serde_json::to_value(&live).map_err(|e| e.to_string())?;
    if let Ok(mut guard) = travel_live_cache().write() {
        guard.insert(account_id, val.clone());
    }
    Ok(val)
}

#[tauri::command(rename_all = "camelCase")]
pub async fn wb_depart_travel(app: tauri::AppHandle, account_id: String) -> Result<Value, String> {
    let res = workbuddy_tasks::depart_travel_now(&account_id).await?;
    let live = workbuddy_tasks::fetch_travel_live_status(&account_id).await;
    if let Ok(val) = serde_json::to_value(&live) {
        if let Ok(mut guard) = travel_live_cache().write() {
            guard.insert(account_id, val);
        }
    }
    emit_workbuddy_updated(&app);
    Ok(res)
}

#[tauri::command(rename_all = "camelCase")]
pub async fn wb_claim_travel(app: tauri::AppHandle, account_id: String) -> Result<Value, String> {
    let res = workbuddy_tasks::claim_travel_now(&account_id).await?;
    let live = workbuddy_tasks::fetch_travel_live_status(&account_id).await;
    if let Ok(val) = serde_json::to_value(&live) {
        if let Ok(mut guard) = travel_live_cache().write() {
            guard.insert(account_id.clone(), val);
        }
    }
    if let Some(acc) = account::find_account(&account_id) {
        let credit = credits::get_credit_expiry(&acc).await;
        cache_credit(account_id, credit);
    }
    emit_workbuddy_updated(&app);
    Ok(res)
}

#[tauri::command(rename_all = "camelCase")]
pub async fn wb_list_growth_tasks(
    account_id: String,
) -> Result<Vec<workbuddy_tasks::GrowthTaskItem>, String> {
    workbuddy_tasks::list_growth_tasks(&account_id).await
}

#[tauri::command(rename_all = "camelCase")]
pub async fn wb_accept_growth_tasks(
    app: tauri::AppHandle,
    account_id: String,
    codes: Vec<String>,
) -> Result<usize, String> {
    let accepted = workbuddy_tasks::accept_growth_tasks(&account_id, &codes).await?;
    emit_workbuddy_updated(&app);
    Ok(accepted)
}

#[tauri::command(rename_all = "camelCase")]
pub async fn wb_claim_growth_task(
    app: tauri::AppHandle,
    account_id: String,
    code: String,
) -> Result<workbuddy_tasks::GrowthTaskClaimResult, String> {
    let res = workbuddy_tasks::claim_growth_task(&account_id, &code).await?;
    if let Some(acc) = account::find_account(&account_id) {
        let credit = credits::get_credit_expiry(&acc).await;
        cache_credit(account_id, credit);
    }
    emit_workbuddy_updated(&app);
    Ok(res)
}

#[tauri::command(rename_all = "camelCase")]
pub async fn wb_run_one_click_tasks(
    app: tauri::AppHandle,
    account_id: Option<String>,
    variant: Option<String>,
) -> workbuddy_tasks::OneClickTasksSummary {
    let variant_filter = variant.as_deref().map(|v| WbVariant::parse(Some(v)));
    let summary =
        workbuddy_tasks::run_one_click_tasks(account_id.as_deref(), variant_filter, false).await;

    // Refresh caches for processed accounts
    for item in &summary.results {
        if let Some(acc) = account::find_account(&item.account_id) {
            let credit = credits::get_credit_expiry(&acc).await;
            cache_credit(item.account_id.clone(), credit);
            if account::variant_of(&acc) == WbVariant::Cn {
                let status = checkin::get_checkin_status_for_display(&acc).await;
                if let Ok(mut guard) = checkin_cache().write() {
                    guard.insert(item.account_id.clone(), status);
                }
                let live = workbuddy_tasks::fetch_travel_live_status(&item.account_id).await;
                if let Ok(val) = serde_json::to_value(&live) {
                    if let Ok(mut guard) = travel_live_cache().write() {
                        guard.insert(item.account_id.clone(), val);
                    }
                }
            }
        }
    }
    emit_workbuddy_updated(&app);
    summary
}

#[tauri::command]
pub fn wb_get_auto_tasks_config() -> WorkBuddyAutoTasksConfig {
    workbuddy_tasks::load_auto_tasks_config()
}

#[tauri::command]
pub fn wb_save_auto_tasks_config(
    app: tauri::AppHandle,
    config: WorkBuddyAutoTasksConfig,
) -> Result<WorkBuddyAutoTasksConfig, String> {
    let saved = workbuddy_tasks::save_auto_tasks_config(&config).map_err(|e| e.to_string())?;
    emit_workbuddy_updated(&app);
    Ok(saved)
}

#[tauri::command]
pub fn wb_get_auto_rotate_config() -> Value {
    config::load_auto_rotate_config()
}

#[tauri::command]
pub fn wb_save_auto_rotate_config(app: tauri::AppHandle, config: Value) -> Result<Value, String> {
    config::save_auto_rotate_config(&config).map_err(|e| e.to_string())?;
    emit_workbuddy_updated(&app);
    Ok(config::load_auto_rotate_config())
}

#[tauri::command]
pub fn wb_rotate_status() -> Value {
    rotate::rotate_status()
}

#[tauri::command]
pub async fn wb_run_rotate(app: tauri::AppHandle) -> Value {
    let result = rotate::run_rotate_cycle().await;
    emit_workbuddy_updated(&app);
    result
}

#[tauri::command]
pub fn wb_get_rotate_logs() -> Value {
    json!({ "logs": rotate::rotate_logs() })
}

#[tauri::command]
pub async fn wb_get_credit_statistics(refresh: Option<bool>) -> Value {
    credit_usage::get_statistics(refresh.unwrap_or(false)).await
}

#[tauri::command(rename_all = "camelCase")]
pub async fn wb_refresh_token(app: tauri::AppHandle, account_id: String) -> Result<Value, String> {
    let acc = account::find_account(&account_id).ok_or_else(|| "账号不存在".to_string())?;
    let fresh = refresh::refresh_account_token(acc).await;
    if let Some(error) = fresh.get("refresh_error").and_then(Value::as_str) {
        return Err(error.to_string());
    }
    emit_workbuddy_updated(&app);
    Ok(account::account_meta(&fresh))
}

/// Spawns lightweight WorkBuddy background loops (auto check-in, per-account auto-tasks & cat travel,
/// CodeBuddy CLI auto-rotation, and daily token keepalive). Zero proxy servers.
pub fn spawn_workbuddy_background_loops<R: tauri::Runtime + 'static>(app: tauri::AppHandle<R>) {
    // Non-destructive legacy WorkBuddy store copy (`~/.wb-switch` -> `~/.wb-switch-plus`) if needed
    let _ = config::migrate_legacy_store();

    // 1. Auto check-in loop
    let checkin_app = app.clone();
    tauri::async_runtime::spawn(async move {
        let _ = config::compact_checkin_logs();
        let _ = checkin::run_checkin_cycle(checkin::CheckinCycleMode::StartupVerify).await;
        emit_workbuddy_updated(&checkin_app);
        loop {
            tokio::time::sleep(checkin::next_cycle_delay()).await;
            let _ = checkin::run_checkin_cycle(checkin::CheckinCycleMode::PeriodicRecovery).await;
            emit_workbuddy_updated(&checkin_app);
        }
    });

    // 2. Per-account auto cat travel & growth tasks loop (every 20 minutes after startup)
    let tasks_app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_secs(12)).await;
        workbuddy_tasks::run_background_auto_tasks_cycle().await;
        emit_workbuddy_updated(&tasks_app);
        loop {
            tokio::time::sleep(Duration::from_secs(20 * 60)).await;
            workbuddy_tasks::run_background_auto_tasks_cycle().await;
            emit_workbuddy_updated(&tasks_app);
        }
    });

    // 3. Auto-rotation + daily keepalive loop
    let rotate_app = app;
    tauri::async_runtime::spawn(async move {
        let mut last_keepalive_day = String::new();
        let mut last_rotate_at: i64 = 0;
        loop {
            let rotate_cfg = config::load_auto_rotate_config();
            if rotate_cfg.get("enabled").and_then(Value::as_bool) == Some(true) {
                let interval_minutes = rotate_cfg
                    .get("check_interval_minutes")
                    .and_then(Value::as_i64)
                    .unwrap_or(5)
                    .max(1);
                let now = config::now_ms();
                if now - last_rotate_at >= interval_minutes * 60_000 {
                    last_rotate_at = now;
                    let _ = rotate::run_rotate_cycle().await;
                    emit_workbuddy_updated(&rotate_app);
                }
            }
            let today = checkin::date_str(None);
            if today != last_keepalive_day {
                last_keepalive_day = today;
                let _ = refresh::run_keepalive_cycle().await;
                emit_workbuddy_updated(&rotate_app);
            }
            tokio::time::sleep(Duration::from_secs(30)).await;
        }
    });
}
