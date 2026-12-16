//! WorkBuddy CN Growth Tasks, Manual Cat Travel actions, One-Click Task Runner,
//! and Per-Account Auto-Task configuration.
//!
//! Uses `wb-switch-core` auth headers, token refresh, check-in, travel, and credit APIs
//! directly without introducing any proxy layer.

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use wb_switch_core::modules::{
    account, checkin, config, credits, refresh, travel, variant::WbVariant,
};

const GROWTH_TASKS_LIST_PATH: &str = "/v2/activity/growth/tasks";
const GROWTH_TASKS_ACCEPT_PATH: &str = "/activity/growth/tasks/accept";
const TRAVEL_API_PREFIX: &str = config::TRAVEL_API_PREFIX;
const AUTO_TASKS_FILE: &str = "workbuddy-auto-tasks.json";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkBuddyAccountTaskPolicy {
    #[serde(default = "default_true")]
    pub auto_checkin: bool,
    #[serde(default = "default_true")]
    pub auto_travel: bool,
    #[serde(default = "default_true")]
    pub auto_growth_tasks: bool,
}

fn default_true() -> bool {
    true
}

impl Default for WorkBuddyAccountTaskPolicy {
    fn default() -> Self {
        Self {
            auto_checkin: true,
            auto_travel: true,
            auto_growth_tasks: true,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct WorkBuddyAutoTasksConfig {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub auto_checkin_enabled: bool,
    #[serde(default)]
    pub auto_travel_enabled: bool,
    #[serde(default)]
    pub auto_growth_tasks_enabled: bool,
    #[serde(default)]
    pub per_account: HashMap<String, WorkBuddyAccountTaskPolicy>,
}

impl WorkBuddyAutoTasksConfig {
    pub fn policy_for(&self, account_id: &str) -> WorkBuddyAccountTaskPolicy {
        self.per_account
            .get(account_id)
            .cloned()
            .unwrap_or_default()
    }

    pub fn should_auto_checkin(&self, account_id: &str) -> bool {
        self.enabled && self.auto_checkin_enabled && self.policy_for(account_id).auto_checkin
    }

    pub fn should_auto_travel(&self, account_id: &str) -> bool {
        self.enabled && self.auto_travel_enabled && self.policy_for(account_id).auto_travel
    }

    pub fn should_auto_growth_tasks(&self, account_id: &str) -> bool {
        self.enabled
            && self.auto_growth_tasks_enabled
            && self.policy_for(account_id).auto_growth_tasks
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct GrowthTaskItem {
    pub code: String,
    pub title: String,
    pub description: String,
    pub status: String,
    pub claimed: bool,
    pub locked: bool,
    pub claimable: bool,
    pub current: Option<f64>,
    pub target: Option<f64>,
    pub reward_credit: Option<f64>,
    pub reward_energy: Option<f64>,
    pub has_reward: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct GrowthTaskClaimResult {
    pub code: String,
    pub ok: bool,
    pub already: bool,
    pub credit: Option<f64>,
    pub energy: Option<f64>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TravelLiveStatus {
    pub ok: bool,
    pub supported: bool,
    pub state: String,
    pub location_id: Option<Value>,
    pub location_name: String,
    pub depart_at: i64,
    pub arrive_at: i64,
    pub server_now: i64,
    pub daily_limit_reached: bool,
    pub record_id: i64,
    pub reward_credit: Option<f64>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OneClickAccountResult {
    pub account_id: String,
    pub account_name: String,
    pub variant: String,
    pub checkin_status: String,
    pub checkin_credit: Option<f64>,
    pub travel_action: String,
    pub travel_credit: Option<f64>,
    pub tasks_accepted: usize,
    pub tasks_claimed: usize,
    pub tasks_credit: f64,
    pub errors: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OneClickTasksSummary {
    pub total_accounts: usize,
    pub processed_accounts: usize,
    pub checked_in_count: usize,
    pub travel_departed_count: usize,
    pub travel_claimed_count: usize,
    pub tasks_accepted_count: usize,
    pub tasks_claimed_count: usize,
    pub total_claimed_credits: f64,
    pub results: Vec<OneClickAccountResult>,
}

fn auto_tasks_config_path() -> anyhow::Result<PathBuf> {
    let dir = crate::auth::get_config_dir()?;
    Ok(dir.join(AUTO_TASKS_FILE))
}

pub fn load_auto_tasks_config() -> WorkBuddyAutoTasksConfig {
    let checkin_cfg = config::load_checkin_config();
    let travel_cfg = config::load_travel_config();
    let default_checkin_enabled = checkin_cfg
        .get("enabled")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let default_travel_enabled = travel_cfg
        .get("enabled")
        .and_then(Value::as_bool)
        .unwrap_or(false);

    let mut cfg = auto_tasks_config_path()
        .ok()
        .and_then(|path| std::fs::read(&path).ok())
        .and_then(|bytes| serde_json::from_slice::<WorkBuddyAutoTasksConfig>(&bytes).ok())
        .unwrap_or_else(|| WorkBuddyAutoTasksConfig {
            enabled: default_checkin_enabled || default_travel_enabled,
            auto_checkin_enabled: default_checkin_enabled,
            auto_travel_enabled: default_travel_enabled,
            auto_growth_tasks_enabled: false,
            per_account: HashMap::new(),
        });

    // Sync any excluded_account_ids from wb-switch-core checkin config if not overridden
    if let Some(excluded) = checkin_cfg
        .get("excluded_account_ids")
        .and_then(Value::as_array)
    {
        for id in excluded.iter().filter_map(Value::as_str) {
            cfg.per_account
                .entry(id.to_string())
                .or_default()
                .auto_checkin = false;
        }
    }

    cfg
}

pub fn save_auto_tasks_config(
    cfg: &WorkBuddyAutoTasksConfig,
) -> anyhow::Result<WorkBuddyAutoTasksConfig> {
    let path = auto_tasks_config_path()?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    crate::auth::switcher::atomic_write_auth(&path, &serde_json::to_vec_pretty(cfg)?)?;

    // Mirror global + per-account auto_checkin into wb-switch-core's checkin config
    let mut checkin_cfg = config::load_checkin_config();
    checkin_cfg["enabled"] = json!(cfg.enabled && cfg.auto_checkin_enabled);
    let excluded: Vec<String> = cfg
        .per_account
        .iter()
        .filter(|(_, policy)| !policy.auto_checkin)
        .map(|(id, _)| id.clone())
        .collect();
    checkin_cfg["excluded_account_ids"] = json!(excluded);
    let _ = config::save_checkin_config(&checkin_cfg);

    // Mirror global auto_travel into wb-switch-core's travel config
    let _ = config::save_travel_config(&json!({
        "enabled": cfg.enabled && cfg.auto_travel_enabled,
    }));

    Ok(cfg.clone())
}

fn validate_task_code(code: &str) -> Result<&str, String> {
    let trimmed = code.trim();
    if trimmed.is_empty() || trimmed.len() > 100 || trimmed.contains("..") {
        return Err("成长任务标识无效".to_string());
    }
    if !trimmed
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'))
    {
        return Err("成长任务标识包含非法字符".to_string());
    }
    Ok(trimmed)
}

fn parse_optional_amount(value: Option<&Value>) -> Option<f64> {
    let num = match value {
        Some(Value::Number(n)) => n.as_f64(),
        Some(Value::String(s)) if !s.trim().is_empty() => s.trim().parse::<f64>().ok(),
        _ => None,
    }?;
    if num.is_finite() && num >= 0.0 {
        Some(num)
    } else {
        None
    }
}

fn clean_text(value: Option<&Value>, limit: usize) -> String {
    let Some(raw) = value.and_then(Value::as_str) else {
        return String::new();
    };
    raw.chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .take(limit)
        .collect::<String>()
        .trim()
        .to_string()
}

fn build_growth_headers(acc: &Value) -> HashMap<String, String> {
    let mut headers = account::build_auth_headers(acc);
    headers.insert("x-client-platform".to_string(), "web".to_string());
    headers.insert(
        "origin".to_string(),
        config::WORKBUDDY_API_ENDPOINT.to_string(),
    );
    headers.insert(
        "referer".to_string(),
        format!("{}/profile/growth-center", config::WORKBUDDY_API_ENDPOINT),
    );
    headers
}

fn is_success_code(resp: &Value) -> bool {
    match resp.get("code") {
        Some(Value::Number(n)) => matches!(n.as_i64(), Some(0) | Some(200)),
        Some(Value::String(s)) => matches!(s.trim(), "0" | "200"),
        _ => false,
    }
}

fn is_unauthorized(resp: &Value) -> bool {
    let code = resp.get("code").and_then(Value::as_i64).unwrap_or(-1);
    if matches!(code, 401 | 403 | 12153) {
        return true;
    }
    let msg = resp
        .get("message")
        .or_else(|| resp.get("msg"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_ascii_lowercase();
    ["unauthorized", "401", "登录", "失效", "过期", "token"]
        .iter()
        .any(|needle| msg.contains(needle))
}

fn response_error_message(resp: &Value) -> String {
    resp.get("message")
        .or_else(|| resp.get("msg"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.chars().take(180).collect())
        .unwrap_or_else(|| {
            let code = resp.get("code").and_then(Value::as_i64).unwrap_or(-1);
            format!("请求失败 (code={code})")
        })
}

async fn growth_request(
    acc: &Value,
    path: &str,
    method: &str,
    body: Option<Value>,
) -> Result<Value, String> {
    if account::variant_of(acc) != WbVariant::Cn {
        return Err("成长任务与猫猫旅行目前仅支持 WorkBuddy 国内版账号".to_string());
    }
    if let Some(err) = account::envelope_token_error(acc) {
        return Err(err);
    }

    let checkin_cfg = config::load_checkin_config();
    let mut working = refresh::ensure_fresh_token(acc.clone(), &checkin_cfg).await;
    let url = format!("{}{}", config::WORKBUDDY_API_ENDPOINT, path);
    let headers = build_growth_headers(&working);
    let mut resp = config::http_request(&url, method, body.clone(), Some(&headers)).await;

    if is_unauthorized(&resp)
        && !working
            .get("refresh_token")
            .and_then(Value::as_str)
            .unwrap_or("")
            .is_empty()
    {
        working = refresh::refresh_account_token(working).await;
        let refreshed_headers = build_growth_headers(&working);
        resp = config::http_request(&url, method, body, Some(&refreshed_headers)).await;
    }

    if is_success_code(&resp) {
        Ok(resp.get("data").cloned().unwrap_or_else(|| json!({})))
    } else {
        Err(response_error_message(&resp))
    }
}

pub fn parse_growth_tasks(data: &Value) -> Result<Vec<GrowthTaskItem>, String> {
    let Some(tasks) = data.get("tasks").and_then(Value::as_array) else {
        return Err("成长任务列表返回了未知格式".to_string());
    };
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for raw in tasks.iter().take(200) {
        let Some(code_raw) = raw.get("task_code").and_then(Value::as_str) else {
            continue;
        };
        let Ok(code) = validate_task_code(code_raw) else {
            continue;
        };
        if !seen.insert(code.to_string()) {
            continue;
        }
        let status = match raw.get("accept_status").and_then(Value::as_str) {
            Some(
                s @ ("not_accepted" | "accepted" | "in_progress" | "completed" | "claimed"),
            ) => s.to_string(),
            _ => "unknown".to_string(),
        };
        let claimed = raw.get("claimed").and_then(Value::as_bool) == Some(true)
            || status == "claimed";
        let locked = raw.get("locked").and_then(Value::as_bool) == Some(true)
            || raw.get("is_locked").and_then(Value::as_bool) == Some(true);
        let claimable = !claimed
            && !locked
            && (raw.get("claimable").and_then(Value::as_bool) == Some(true)
                || (raw.get("claimable").and_then(Value::as_bool) != Some(false)
                    && status == "completed"));

        let title = {
            let t = clean_text(raw.get("title"), 120);
            if t.is_empty() {
                code.to_string()
            } else {
                t
            }
        };
        let description = clean_text(
            raw.get("task_desc").or_else(|| raw.get("description")),
            500,
        );
        let progress = raw.get("progress");
        out.push(GrowthTaskItem {
            code: code.to_string(),
            title,
            description,
            status,
            claimed,
            locked,
            claimable,
            current: parse_optional_amount(progress.and_then(|p| p.get("current"))),
            target: parse_optional_amount(progress.and_then(|p| p.get("target"))),
            reward_credit: parse_optional_amount(raw.get("reward_credit")),
            reward_energy: parse_optional_amount(raw.get("reward_energy")),
            has_reward: raw.get("has_reward").and_then(Value::as_bool) != Some(false),
        });
    }
    Ok(out)
}

pub async fn list_growth_tasks(account_id: &str) -> Result<Vec<GrowthTaskItem>, String> {
    let acc = account::find_account(account_id).ok_or_else(|| "账号不存在".to_string())?;
    let data = growth_request(&acc, GROWTH_TASKS_LIST_PATH, "GET", None).await?;
    parse_growth_tasks(&data)
}

pub async fn accept_growth_tasks(
    account_id: &str,
    codes: &[String],
) -> Result<usize, String> {
    if codes.is_empty() || codes.len() > 200 {
        return Err("成长任务选择无效".to_string());
    }
    let acc = account::find_account(account_id).ok_or_else(|| "账号不存在".to_string())?;
    let mut selected = Vec::new();
    let mut seen = HashSet::new();
    for code in codes {
        let valid = validate_task_code(code)?;
        if seen.insert(valid.to_string()) {
            selected.push(valid.to_string());
        }
    }
    let count = selected.len();
    growth_request(
        &acc,
        GROWTH_TASKS_ACCEPT_PATH,
        "POST",
        Some(json!({ "task_codes": selected })),
    )
    .await?;
    Ok(count)
}

pub async fn claim_growth_task(
    account_id: &str,
    code: &str,
) -> Result<GrowthTaskClaimResult, String> {
    let valid_code = validate_task_code(code)?;
    let acc = account::find_account(account_id).ok_or_else(|| "账号不存在".to_string())?;
    let path = format!(
        "/activity/growth/tasks/{}/claim",
        urlencoding::encode(valid_code)
    );
    let data = growth_request(&acc, &path, "POST", Some(json!({}))).await?;
    let already = data.get("already_claimed").and_then(Value::as_bool) == Some(true);
    let credit = if already {
        None
    } else {
        parse_optional_amount(data.get("credit").or_else(|| data.get("reward_credit")))
    };
    let energy = if already {
        None
    } else {
        parse_optional_amount(data.get("energy").or_else(|| data.get("reward_energy")))
    };
    Ok(GrowthTaskClaimResult {
        code: valid_code.to_string(),
        ok: true,
        already,
        credit,
        energy,
        error: None,
    })
}

pub async fn fetch_travel_live_status(account_id: &str) -> TravelLiveStatus {
    let Some(acc) = account::find_account(account_id) else {
        return TravelLiveStatus {
            ok: false,
            supported: false,
            state: "unknown".to_string(),
            location_id: None,
            location_name: String::new(),
            depart_at: 0,
            arrive_at: 0,
            server_now: 0,
            daily_limit_reached: false,
            record_id: 0,
            reward_credit: None,
            error: Some("账号不存在".to_string()),
        };
    };
    if account::variant_of(&acc) != WbVariant::Cn {
        return TravelLiveStatus {
            ok: true,
            supported: false,
            state: "unsupported".to_string(),
            location_id: None,
            location_name: String::new(),
            depart_at: 0,
            arrive_at: 0,
            server_now: 0,
            daily_limit_reached: false,
            record_id: 0,
            reward_credit: None,
            error: None,
        };
    }

    match growth_request(&acc, &format!("{TRAVEL_API_PREFIX}/status"), "GET", None).await {
        Ok(data) => {
            let state = data
                .get("state")
                .and_then(Value::as_str)
                .unwrap_or("unknown")
                .trim()
                .to_ascii_lowercase();
            let reward_credit = parse_optional_amount(
                data.get("reward_credit")
                    .or_else(|| data.get("rewardCredit"))
                    .or_else(|| data.get("credit")),
            );
            TravelLiveStatus {
                ok: true,
                supported: true,
                state,
                location_id: data.get("location").and_then(|l| l.get("id")).cloned(),
                location_name: clean_text(data.get("location").and_then(|l| l.get("name")), 80),
                depart_at: data.get("depart_at").and_then(Value::as_i64).unwrap_or(0),
                arrive_at: data.get("arrive_at").and_then(Value::as_i64).unwrap_or(0),
                server_now: data.get("server_now").and_then(Value::as_i64).unwrap_or(0),
                daily_limit_reached: data
                    .get("daily_limit_reached")
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
                record_id: data.get("record_id").and_then(Value::as_i64).unwrap_or(0),
                reward_credit,
                error: None,
            }
        }
        Err(error) => TravelLiveStatus {
            ok: false,
            supported: true,
            state: "error".to_string(),
            location_id: None,
            location_name: String::new(),
            depart_at: 0,
            arrive_at: 0,
            server_now: 0,
            daily_limit_reached: false,
            record_id: 0,
            reward_credit: None,
            error: Some(error),
        },
    }
}

pub async fn depart_travel_now(account_id: &str) -> Result<Value, String> {
    let acc = account::find_account(account_id).ok_or_else(|| "账号不存在".to_string())?;
    if account::variant_of(&acc) != WbVariant::Cn {
        return Err("猫猫旅行目前仅支持 WorkBuddy 国内版账号".to_string());
    }
    let result = travel::depart_travel_for_account(&acc).await;
    Ok(result)
}

pub async fn claim_travel_now(account_id: &str) -> Result<Value, String> {
    let acc = account::find_account(account_id).ok_or_else(|| "账号不存在".to_string())?;
    if account::variant_of(&acc) != WbVariant::Cn {
        return Err("猫猫旅行目前仅支持 WorkBuddy 国内版账号".to_string());
    }
    let live = fetch_travel_live_status(account_id).await;
    let payload = if live.record_id > 0 {
        json!({ "record_id": live.record_id })
    } else {
        json!({})
    };
    let data = growth_request(
        &acc,
        &format!("{TRAVEL_API_PREFIX}/claim"),
        "POST",
        Some(payload),
    )
    .await?;
    let reward_credit = parse_optional_amount(
        data.get("reward_credit")
            .or_else(|| data.get("rewardCredit"))
            .or_else(|| data.get("credit")),
    );
    // Keep wb-switch-core's travel cache reconciled
    travel::reconcile_due_travel(Some(account_id)).await;
    Ok(json!({
        "ok": true,
        "accountId": account_id,
        "rewardCredit": reward_credit,
    }))
}

pub async fn run_one_click_tasks(
    target_account_id: Option<&str>,
    variant_filter: Option<WbVariant>,
    respect_auto_policy: bool,
) -> OneClickTasksSummary {
    let cfg = load_auto_tasks_config();
    let accounts: Vec<Value> = account::load_accounts()
        .into_iter()
        .filter(|acc| {
            let id = acc.get("id").and_then(Value::as_str).unwrap_or("");
            if let Some(target) = target_account_id {
                return id == target;
            }
            if let Some(v) = variant_filter {
                if account::variant_of(acc) != v {
                    return false;
                }
            }
            // Growth tasks, daily check-in, and cat travel are CN-only features
            account::variant_of(acc) == WbVariant::Cn
        })
        .collect();

    let total_accounts = accounts.len();
    let mut processed_accounts = 0usize;
    let mut checked_in_count = 0usize;
    let mut travel_departed_count = 0usize;
    let mut travel_claimed_count = 0usize;
    let mut tasks_accepted_count = 0usize;
    let mut tasks_claimed_count = 0usize;
    let mut total_claimed_credits = 0.0f64;
    let mut results = Vec::new();

    for acc in accounts {
        let account_id = acc
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        if account_id.is_empty() {
            continue;
        }
        let account_name = account::account_display_name(&acc);
        let variant = account::variant_of(&acc);
        let policy = cfg.policy_for(&account_id);

        if variant != WbVariant::Cn {
            results.push(OneClickAccountResult {
                account_id,
                account_name,
                variant: variant.as_str().to_string(),
                checkin_status: "unsupported".to_string(),
                checkin_credit: None,
                travel_action: "unsupported".to_string(),
                travel_credit: None,
                tasks_accepted: 0,
                tasks_claimed: 0,
                tasks_credit: 0.0,
                errors: vec!["国际版暂不支持每日签到、猫猫旅行与成长任务".to_string()],
            });
            continue;
        }

        processed_accounts += 1;
        let mut errors = Vec::new();

        // 1. Daily check-in
        let mut checkin_status = "skipped".to_string();
        let mut checkin_credit = None;
        if !respect_auto_policy || policy.auto_checkin {
            let res = checkin::checkin_account(&acc).await;
            let status_str = res
                .get("status")
                .and_then(Value::as_str)
                .unwrap_or("error")
                .to_string();
            if status_str == "success" {
                checked_in_count += 1;
                checkin_credit = parse_optional_amount(
                    res.get("credit")
                        .or_else(|| res.get("rewardCredit"))
                        .or_else(|| res.get("reward_credit")),
                );
                if let Some(c) = checkin_credit {
                    total_claimed_credits += c;
                }
            } else if status_str != "already" && status_str != "skipped" {
                if let Some(err) = res.get("error").and_then(Value::as_str) {
                    errors.push(format!("签到: {err}"));
                }
            }
            checkin_status = status_str;
        }

        // 2. Cat travel: claim if arrived, depart if idle & not daily-limited
        let mut travel_action = "skipped".to_string();
        let mut travel_credit = None;
        if !respect_auto_policy || policy.auto_travel {
            let live = fetch_travel_live_status(&account_id).await;
            if live.ok && live.supported {
                match live.state.as_str() {
                    "arrived" => match claim_travel_now(&account_id).await {
                        Ok(claimed) => {
                            travel_claimed_count += 1;
                            travel_action = "claimed".to_string();
                            travel_credit = parse_optional_amount(claimed.get("rewardCredit"));
                            if let Some(c) = travel_credit {
                                total_claimed_credits += c;
                            }
                            // After claiming, try departing if daily limit allows
                            let after = fetch_travel_live_status(&account_id).await;
                            if after.ok && after.state == "idle" && !after.daily_limit_reached {
                                let dep = travel::depart_travel_for_account(&acc).await;
                                if dep.get("ok").and_then(Value::as_bool) == Some(true) {
                                    travel_departed_count += 1;
                                    travel_action = "claimed_and_departed".to_string();
                                }
                            }
                        }
                        Err(e) => {
                            travel_action = "error".to_string();
                            errors.push(format!("猫猫领奖: {e}"));
                        }
                    },
                    "idle" if !live.daily_limit_reached => {
                        let dep = travel::depart_travel_for_account(&acc).await;
                        if dep.get("ok").and_then(Value::as_bool) == Some(true) {
                            travel_departed_count += 1;
                            travel_action = "departed".to_string();
                        } else if let Some(skip) = dep.get("skip").and_then(Value::as_str) {
                            travel_action = skip.to_string();
                        } else {
                            travel_action = "error".to_string();
                            if let Some(msg) = dep
                                .get("error")
                                .or_else(|| dep.get("message"))
                                .and_then(Value::as_str)
                            {
                                errors.push(format!("猫猫派发: {msg}"));
                            }
                        }
                    }
                    "idle" => {
                        travel_action = "daily_limit_reached".to_string();
                    }
                    "traveling" => {
                        travel_action = "traveling".to_string();
                    }
                    other => {
                        travel_action = other.to_string();
                    }
                }
            } else if let Some(err) = live.error {
                travel_action = "error".to_string();
                errors.push(format!("猫猫状态: {err}"));
            }
        }

        // 3. Growth tasks: accept all unlocked not_accepted, claim all claimable
        let mut acc_tasks_accepted = 0usize;
        let mut acc_tasks_claimed = 0usize;
        let mut acc_tasks_credit = 0.0f64;
        if !respect_auto_policy || policy.auto_growth_tasks {
            match list_growth_tasks(&account_id).await {
                Ok(mut tasks) => {
                    let to_accept: Vec<String> = tasks
                        .iter()
                        .filter(|t| !t.locked && !t.claimed && t.status == "not_accepted")
                        .map(|t| t.code.clone())
                        .collect();
                    if !to_accept.is_empty() {
                        match accept_growth_tasks(&account_id, &to_accept).await {
                            Ok(accepted) => {
                                acc_tasks_accepted += accepted;
                                tasks_accepted_count += accepted;
                                // Re-fetch tasks to pick up any immediately claimable ones
                                if let Ok(refreshed) = list_growth_tasks(&account_id).await {
                                    tasks = refreshed;
                                }
                            }
                            Err(e) => errors.push(format!("接取成长任务: {e}")),
                        }
                    }

                    for task in tasks.iter().filter(|t| t.claimable) {
                        match claim_growth_task(&account_id, &task.code).await {
                            Ok(claimed) => {
                                if !claimed.already {
                                    acc_tasks_claimed += 1;
                                    tasks_claimed_count += 1;
                                    let c = claimed
                                        .credit
                                        .or(task.reward_credit)
                                        .unwrap_or(0.0);
                                    acc_tasks_credit += c;
                                    total_claimed_credits += c;
                                }
                            }
                            Err(e) => errors.push(format!("领取任务 {}: {e}", task.title)),
                        }
                    }
                }
                Err(e) => errors.push(format!("成长任务列表: {e}")),
            }
        }

        // 4. Refresh credits snapshot after actions
        let _ = credits::get_credit_expiry(&acc).await;

        results.push(OneClickAccountResult {
            account_id,
            account_name,
            variant: variant.as_str().to_string(),
            checkin_status,
            checkin_credit,
            travel_action,
            travel_credit,
            tasks_accepted: acc_tasks_accepted,
            tasks_claimed: acc_tasks_claimed,
            tasks_credit: acc_tasks_credit,
            errors,
        });
    }

    OneClickTasksSummary {
        total_accounts,
        processed_accounts,
        checked_in_count,
        travel_departed_count,
        travel_claimed_count,
        tasks_accepted_count,
        tasks_claimed_count,
        total_claimed_credits,
        results,
    }
}

/// Background periodic cycle for per-account auto-tasks (growth tasks + per-account travel).
pub async fn run_background_auto_tasks_cycle() {
    let cfg = load_auto_tasks_config();
    if !cfg.enabled {
        return;
    }

    let cn_accounts: Vec<Value> = account::load_accounts()
        .into_iter()
        .filter(|acc| account::variant_of(acc) == WbVariant::Cn)
        .collect();

    for acc in cn_accounts {
        let Some(account_id) = acc.get("id").and_then(Value::as_str) else {
            continue;
        };

        if cfg.should_auto_travel(account_id) {
            let live = fetch_travel_live_status(account_id).await;
            if live.ok && live.supported {
                if live.state == "arrived" {
                    let _ = claim_travel_now(account_id).await;
                    let after = fetch_travel_live_status(account_id).await;
                    if after.ok && after.state == "idle" && !after.daily_limit_reached {
                        let _ = travel::depart_travel_for_account(&acc).await;
                    }
                } else if live.state == "idle" && !live.daily_limit_reached {
                    let _ = travel::depart_travel_for_account(&acc).await;
                }
            }
        }

        if cfg.should_auto_growth_tasks(account_id) {
            if let Ok(mut tasks) = list_growth_tasks(account_id).await {
                let to_accept: Vec<String> = tasks
                    .iter()
                    .filter(|t| !t.locked && !t.claimed && t.status == "not_accepted")
                    .map(|t| t.code.clone())
                    .collect();
                if !to_accept.is_empty() && accept_growth_tasks(account_id, &to_accept).await.is_ok()
                {
                    if let Ok(refreshed) = list_growth_tasks(account_id).await {
                        tasks = refreshed;
                    }
                }
                for task in tasks.iter().filter(|t| t.claimable) {
                    let _ = claim_growth_task(account_id, &task.code).await;
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_growth_tasks_extracts_valid_and_dedupes() {
        let data = json!({
            "tasks": [
                {
                    "task_code": "daily_chat_1",
                    "title": "完成一次对话",
                    "task_desc": "发送 1 条消息",
                    "accept_status": "not_accepted",
                    "claimed": false,
                    "locked": false,
                    "progress": { "current": 0, "target": 1 },
                    "reward_credit": 20,
                    "reward_energy": 5
                },
                {
                    "task_code": "daily_chat_1",
                    "title": "重复项应忽略",
                    "accept_status": "completed"
                },
                {
                    "task_code": "weekly_done",
                    "title": "每周任务",
                    "accept_status": "completed",
                    "claimable": true,
                    "reward_credit": "50"
                },
                {
                    "task_code": "../invalid",
                    "title": "非法路径"
                }
            ]
        });

        let parsed = parse_growth_tasks(&data).expect("valid growth tasks payload");
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0].code, "daily_chat_1");
        assert_eq!(parsed[0].status, "not_accepted");
        assert!(!parsed[0].claimable);
        assert_eq!(parsed[0].reward_credit, Some(20.0));
        assert_eq!(parsed[1].code, "weekly_done");
        assert!(parsed[1].claimable);
        assert_eq!(parsed[1].reward_credit, Some(50.0));
    }

    #[test]
    fn validate_task_code_rejects_traversal_and_empty() {
        assert!(validate_task_code("task_01.a-b").is_ok());
        assert!(validate_task_code("").is_err());
        assert!(validate_task_code("foo..bar").is_err());
        assert!(validate_task_code("foo/bar").is_err());
    }

    #[test]
    fn auto_tasks_config_respects_global_and_per_account_policy() {
        let mut per_account = HashMap::new();
        per_account.insert(
            "acc-disabled-travel".to_string(),
            WorkBuddyAccountTaskPolicy {
                auto_checkin: true,
                auto_travel: false,
                auto_growth_tasks: true,
            },
        );
        let cfg = WorkBuddyAutoTasksConfig {
            enabled: true,
            auto_checkin_enabled: true,
            auto_travel_enabled: true,
            auto_growth_tasks_enabled: false,
            per_account,
        };
        assert!(cfg.should_auto_checkin("acc-new"));
        assert!(cfg.should_auto_travel("acc-new"));
        assert!(!cfg.should_auto_growth_tasks("acc-new"));
        assert!(!cfg.should_auto_travel("acc-disabled-travel"));
        assert!(cfg.should_auto_checkin("acc-disabled-travel"));
    }
}
