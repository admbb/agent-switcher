//! End-to-end encrypted LAN synchronization engine for Agent Switcher.
//!
//! Encrypts local accounts and settings client-side with XChaCha20-Poly1305 +
//! PBKDF2-HMAC-SHA256 before uploading to a self-hosted Docker LAN sync server.
//! Never transmits plaintext credentials and never touches active IDE/CLI
//! session databases directly during background sync.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use anyhow::{anyhow, bail, Context, Result};
use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use chacha20poly1305::aead::{Aead, KeyInit};
use chacha20poly1305::{XChaCha20Poly1305, XNonce};
use chrono::Utc;
use flate2::read::ZlibDecoder;
use flate2::write::ZlibEncoder;
use flate2::Compression;
use pbkdf2::pbkdf2_hmac;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::Sha256;
use tauri::{Emitter, Manager, Runtime};
use tokio::sync::Mutex;

use crate::auth::switcher::atomic_write_auth;
use crate::commands::workbuddy::WORKBUDDY_UPDATED_EVENT;
use crate::copilot::{self, CopilotStore, COPILOT_UPDATED_EVENT};
use crate::cursor::{self, CursorStore, CURSOR_UPDATED_EVENT};
use crate::providers::ProviderKind;
use crate::state::UnifiedAppState;
use crate::types::{AccountsStore, AuthData, StoredAccount};

const SYNC_BUNDLE_VERSION: u32 = 1;
const SYNC_ENVELOPE_VERSION: u32 = 1;
const SYNC_ENVELOPE_ALG: &str = "xchacha20poly1305-pbkdf2-sha256-zlib";
const SYNC_SALT_LEN: usize = 16;
const SYNC_NONCE_LEN: usize = 24;
const SYNC_KDF_ITERATIONS: u32 = 100_000;
const MAX_DECOMPRESSED_BYTES: u64 = 32 * 1024 * 1024;
const MAX_LOCAL_BACKUPS: usize = 5;

static SYNC_RUN_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

fn sync_run_lock() -> &'static Mutex<()> {
    SYNC_RUN_LOCK.get_or_init(|| Mutex::new(()))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SyncConfig {
    pub enabled: bool,
    pub server_url: String,
    pub auth_token: String,
    pub passphrase: String,
    pub device_name: String,
    pub auto_sync: bool,
    pub interval_mins: u64,
    pub sync_codex: bool,
    pub sync_antigravity: bool,
    pub sync_workbuddy: bool,
    pub sync_copilot: bool,
    pub sync_cursor: bool,
    pub sync_settings: bool,
    pub coordinate_refresh: bool,
    pub report_telemetry: bool,
    pub allow_remote_control: bool,
    pub lan_update_enabled: bool,
    pub last_revision: u64,
    pub last_synced_at: Option<i64>,
    pub last_sync_mode: Option<String>,
    pub last_error: Option<String>,
}

impl Default for SyncConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            server_url: String::new(),
            auth_token: String::new(),
            passphrase: String::new(),
            device_name: default_device_name(),
            auto_sync: false,
            interval_mins: 10,
            sync_codex: true,
            sync_antigravity: true,
            sync_workbuddy: true,
            sync_copilot: true,
            sync_cursor: true,
            sync_settings: true,
            coordinate_refresh: true,
            report_telemetry: true,
            allow_remote_control: true,
            lan_update_enabled: true,
            last_revision: 0,
            last_synced_at: None,
            last_sync_mode: None,
            last_error: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncServerMeta {
    pub ok: bool,
    pub exists: bool,
    pub revision: u64,
    pub updated_at: Option<i64>,
    pub updated_by: Option<String>,
    pub size_bytes: u64,
    pub sha256: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncRunReceipt {
    pub mode: String,
    pub revision: u64,
    pub synced_at: i64,
    pub pushed: bool,
    pub pulled: bool,
    pub codex_count: usize,
    pub antigravity_count: usize,
    pub workbuddy_count: usize,
    pub copilot_count: usize,
    pub cursor_count: usize,
    pub settings_synced: bool,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EncryptedEnvelope {
    pub v: u32,
    pub alg: String,
    pub salt: String,
    pub nonce: String,
    pub ciphertext: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AntigravitySyncData {
    pub index: Option<Value>,
    pub accounts: BTreeMap<String, Value>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct WorkBuddySyncData {
    pub accounts: Vec<Value>,
    pub auto_checkin_config: Option<Value>,
    pub auto_travel_config: Option<Value>,
    pub auto_rotate_config: Option<Value>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SettingsSyncData {
    pub app_settings: Option<Value>,
    pub auto_switch: Option<Value>,
    pub antigravity_target: Option<Value>,
    pub subscription_expiry: Option<BTreeMap<String, String>>,
    pub workbuddy_auto_tasks: Option<Value>,
    pub antigravity_oauth: Option<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncBundle {
    pub version: u32,
    pub exported_at: i64,
    pub device_name: String,
    #[serde(default)]
    pub codex: Option<AccountsStore>,
    #[serde(default)]
    pub antigravity: Option<AntigravitySyncData>,
    #[serde(default)]
    pub workbuddy: Option<WorkBuddySyncData>,
    #[serde(default)]
    pub copilot: Option<CopilotStore>,
    #[serde(default)]
    pub cursor: Option<CursorStore>,
    #[serde(default)]
    pub settings: Option<SettingsSyncData>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoteVaultRecord {
    revision: u64,
    #[allow(dead_code)]
    updated_at: Option<i64>,
    #[allow(dead_code)]
    updated_by: Option<String>,
    payload: EncryptedEnvelope,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemotePutResponse {
    revision: u64,
    updated_at: Option<i64>,
}

fn default_device_name() -> String {
    let host = std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "desktop".to_string());
    format!("{}-{}", host, std::env::consts::OS)
}

fn is_safe_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id != "."
        && id != ".."
        && !id.contains("..")
        && !id.contains('/')
        && !id.contains('\\')
        && !id.chars().any(|c| c.is_control())
}

pub fn normalize_server_url(raw: &str) -> Result<String> {
    let cleaned = raw
        .replace('：', ":")
        .replace('／', "/")
        .replace(['\u{200b}', '\u{feff}'], "");
    let trimmed = cleaned.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        bail!("请先填写同步服务器地址（例如 http://192.168.1.100:8787）");
    }
    let with_scheme = if trimmed.contains("://") {
        trimmed.to_string()
    } else {
        format!("http://{trimmed}")
    };
    let parsed = url::Url::parse(&with_scheme)
        .with_context(|| format!("同步服务器地址格式无效: {with_scheme}"))?;
    match parsed.scheme() {
        "http" | "https" => {}
        other => bail!("不支持的协议: {other}（仅支持 http 或 https）"),
    }
    if parsed.host_str().is_none() {
        bail!("同步服务器地址缺少主机名或 IP");
    }
    Ok(with_scheme.trim_end_matches('/').to_string())
}

fn effective_passphrase(config: &SyncConfig) -> Result<String> {
    let custom = config.passphrase.trim();
    if !custom.is_empty() {
        return Ok(custom.to_string());
    }
    let token = config.auth_token.trim();
    if !token.is_empty() {
        return Ok(format!("agent-switcher-sync-v1::{token}"));
    }
    bail!("请填写访问密钥或端到端加密口令")
}

fn sync_config_path() -> Result<PathBuf> {
    Ok(crate::auth::get_config_dir()?.join("sync-config.json"))
}

pub fn load_sync_config() -> SyncConfig {
    let Ok(path) = sync_config_path() else {
        return SyncConfig::default();
    };
    let Ok(bytes) = fs::read(&path) else {
        return SyncConfig::default();
    };
    let mut cfg: SyncConfig = serde_json::from_slice(&bytes).unwrap_or_default();
    if cfg.device_name.trim().is_empty() {
        cfg.device_name = default_device_name();
    }
    cfg.interval_mins = cfg.interval_mins.clamp(1, 1440);
    cfg
}

pub fn persist_sync_config(mut config: SyncConfig) -> Result<SyncConfig> {
    config.server_url = config.server_url.trim().trim_end_matches('/').to_string();
    config.auth_token = config.auth_token.trim().to_string();
    config.passphrase = config.passphrase.trim().to_string();
    if config.device_name.trim().is_empty() {
        config.device_name = default_device_name();
    } else {
        config.device_name = config.device_name.trim().chars().take(64).collect();
    }
    config.interval_mins = config.interval_mins.clamp(1, 1440);

    let dir = crate::auth::get_config_dir()?;
    fs::create_dir_all(&dir)?;
    let path = dir.join("sync-config.json");
    let bytes = serde_json::to_vec_pretty(&config)?;
    atomic_write_auth(&path, &bytes)?;
    Ok(config)
}

fn derive_key(passphrase: &str, salt: &[u8]) -> [u8; 32] {
    let mut key = [0u8; 32];
    pbkdf2_hmac::<Sha256>(passphrase.as_bytes(), salt, SYNC_KDF_ITERATIONS, &mut key);
    key
}

pub fn encrypt_bundle(bundle: &SyncBundle, passphrase: &str) -> Result<EncryptedEnvelope> {
    let json_bytes = serde_json::to_vec(bundle).context("序列化同步数据失败")?;
    let mut encoder = ZlibEncoder::new(Vec::new(), Compression::best());
    encoder.write_all(&json_bytes)?;
    let compressed = encoder.finish().context("压缩同步数据失败")?;

    let mut salt = [0u8; SYNC_SALT_LEN];
    rand::rng().fill_bytes(&mut salt);
    let mut nonce = [0u8; SYNC_NONCE_LEN];
    rand::rng().fill_bytes(&mut nonce);

    let key = derive_key(passphrase, &salt);
    let cipher = XChaCha20Poly1305::new((&key).into());
    let ciphertext = cipher
        .encrypt(XNonce::from_slice(&nonce), compressed.as_slice())
        .map_err(|_| anyhow!("加密同步数据失败"))?;

    Ok(EncryptedEnvelope {
        v: SYNC_ENVELOPE_VERSION,
        alg: SYNC_ENVELOPE_ALG.to_string(),
        salt: BASE64.encode(salt),
        nonce: BASE64.encode(nonce),
        ciphertext: BASE64.encode(ciphertext),
    })
}

pub fn decrypt_bundle(envelope: &EncryptedEnvelope, passphrase: &str) -> Result<SyncBundle> {
    if envelope.v != SYNC_ENVELOPE_VERSION {
        bail!("不支持的同步信封版本: {}", envelope.v);
    }
    let salt = BASE64
        .decode(envelope.salt.trim())
        .context("同步数据 salt 解码失败")?;
    let nonce = BASE64
        .decode(envelope.nonce.trim())
        .context("同步数据 nonce 解码失败")?;
    let ciphertext = BASE64
        .decode(envelope.ciphertext.trim())
        .context("同步数据密文解码失败")?;

    if nonce.len() != SYNC_NONCE_LEN {
        bail!("同步数据 nonce 长度无效");
    }

    let key = derive_key(passphrase, &salt);
    let cipher = XChaCha20Poly1305::new((&key).into());
    let compressed = cipher
        .decrypt(XNonce::from_slice(&nonce), ciphertext.as_slice())
        .map_err(|_| anyhow!("解密同步数据失败：请确认所有电脑的“加密口令”与“访问密钥”一致"))?;

    let mut decoder = ZlibDecoder::new(compressed.as_slice());
    let mut limited = decoder.by_ref().take(MAX_DECOMPRESSED_BYTES + 1);
    let mut plain = Vec::new();
    limited
        .read_to_end(&mut plain)
        .context("解压同步数据失败")?;
    if plain.len() as u64 > MAX_DECOMPRESSED_BYTES {
        bail!("同步数据体积超出限制");
    }

    let bundle: SyncBundle = serde_json::from_slice(&plain).context("解析同步数据失败")?;
    Ok(bundle)
}

fn read_json_file(path: &Path) -> Option<Value> {
    let text = fs::read_to_string(path).ok()?;
    if text.trim().is_empty() {
        return None;
    }
    serde_json::from_str(&text).ok()
}

fn antigravity_dir() -> Result<PathBuf> {
    let home = dirs::home_dir().context("无法获取用户主目录")?;
    Ok(home.join(".antigravity_tools"))
}

fn workbuddy_dir() -> PathBuf {
    wb_switch_core::modules::config::store_dir()
}

fn collect_local_bundle(config: &SyncConfig) -> Result<SyncBundle> {
    let cfg_dir = crate::auth::get_config_dir()?;

    let codex = if config.sync_codex {
        let store = crate::auth::load_accounts().unwrap_or_default();
        Some(store)
    } else {
        None
    };

    let antigravity = if config.sync_antigravity {
        let ag_dir = antigravity_dir()?;
        let index = read_json_file(&ag_dir.join("accounts.json"));
        let mut accounts = BTreeMap::new();
        let acc_dir = ag_dir.join("accounts");
        if acc_dir.is_dir() {
            if let Ok(entries) = fs::read_dir(&acc_dir) {
                for entry in entries.flatten() {
                    let path = entry.path();
                    if path.extension().and_then(|e| e.to_str()) != Some("json") {
                        continue;
                    }
                    let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
                        continue;
                    };
                    if !is_safe_id(stem) {
                        continue;
                    }
                    if let Some(val) = read_json_file(&path) {
                        accounts.insert(stem.to_string(), val);
                    }
                }
            }
        }
        Some(AntigravitySyncData { index, accounts })
    } else {
        None
    };

    let workbuddy = if config.sync_workbuddy {
        let wb_dir = workbuddy_dir();
        let accounts = wb_switch_core::modules::account::load_accounts();
        let auto_checkin_config = read_json_file(&wb_dir.join("auto_checkin_config.json"));
        let auto_travel_config = read_json_file(&wb_dir.join("auto_travel_config.json"));
        let auto_rotate_config = read_json_file(&wb_dir.join("auto_rotate_config.json"));
        Some(WorkBuddySyncData {
            accounts,
            auto_checkin_config,
            auto_travel_config,
            auto_rotate_config,
        })
    } else {
        None
    };

    let copilot = if config.sync_copilot {
        Some(copilot::load_copilot_store())
    } else {
        None
    };

    let cursor = if config.sync_cursor {
        Some(cursor::load_cursor_store())
    } else {
        None
    };

    let settings = if config.sync_settings {
        let subscription_expiry = fs::read_to_string(cfg_dir.join("subscription-expiry.json"))
            .ok()
            .and_then(|s| serde_json::from_str::<BTreeMap<String, String>>(&s).ok());
        Some(SettingsSyncData {
            app_settings: read_json_file(&cfg_dir.join("settings.json")),
            auto_switch: read_json_file(&cfg_dir.join("auto-switch.json")),
            antigravity_target: read_json_file(&cfg_dir.join("antigravity-target.json")),
            subscription_expiry,
            workbuddy_auto_tasks: read_json_file(&cfg_dir.join("workbuddy-auto-tasks.json")),
            antigravity_oauth: read_json_file(&cfg_dir.join("antigravity-oauth.json")),
        })
    } else {
        None
    };

    Ok(SyncBundle {
        version: SYNC_BUNDLE_VERSION,
        exported_at: Utc::now().timestamp(),
        device_name: config.device_name.clone(),
        codex,
        antigravity,
        workbuddy,
        copilot,
        cursor,
        settings,
    })
}

fn codex_account_freshness(acc: &StoredAccount) -> (i64, i64, usize) {
    let last_used = acc.last_used_at.map(|d| d.timestamp()).unwrap_or(0);
    let created = acc.created_at.timestamp();
    let token_len = match &acc.auth_data {
        AuthData::ChatGPT {
            refresh_token,
            access_token,
            ..
        } => refresh_token.len() + access_token.len(),
        AuthData::ApiKey { key } => key.len(),
    };
    (last_used, created, token_len)
}

fn codex_identity_key(acc: &StoredAccount) -> Option<String> {
    let email = acc
        .email
        .as_deref()
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty());
    match (&acc.auth_data, email) {
        (AuthData::ChatGPT { account_id, .. }, Some(email)) => Some(format!(
            "chatgpt:{}:{}",
            email,
            account_id.as_deref().unwrap_or("")
        )),
        _ => None,
    }
}

pub fn merge_codex_stores(local: &AccountsStore, remote: &AccountsStore) -> AccountsStore {
    let mut by_id: HashMap<String, StoredAccount> = HashMap::new();
    let mut order: Vec<String> = Vec::new();
    let mut identity_to_id: HashMap<String, String> = HashMap::new();

    for acc in &local.accounts {
        order.push(acc.id.clone());
        if let Some(key) = codex_identity_key(acc) {
            identity_to_id.insert(key, acc.id.clone());
        }
        by_id.insert(acc.id.clone(), acc.clone());
    }

    for r_acc in &remote.accounts {
        let existing_id = if by_id.contains_key(&r_acc.id) {
            Some(r_acc.id.clone())
        } else {
            codex_identity_key(r_acc).and_then(|k| identity_to_id.get(&k).cloned())
        };

        if let Some(id) = existing_id {
            if let Some(l_acc) = by_id.get(&id) {
                if codex_account_freshness(r_acc) > codex_account_freshness(l_acc) {
                    let mut updated = r_acc.clone();
                    updated.id = id.clone();
                    by_id.insert(id, updated);
                }
            }
        } else {
            order.push(r_acc.id.clone());
            if let Some(key) = codex_identity_key(r_acc) {
                identity_to_id.insert(key, r_acc.id.clone());
            }
            by_id.insert(r_acc.id.clone(), r_acc.clone());
        }
    }

    let accounts: Vec<StoredAccount> = order
        .into_iter()
        .filter_map(|id| by_id.remove(&id))
        .collect();
    let valid_ids: HashSet<&str> = accounts.iter().map(|a| a.id.as_str()).collect();

    let active_account_id = local
        .active_account_id
        .as_ref()
        .filter(|id| valid_ids.contains(id.as_str()))
        .cloned()
        .or_else(|| {
            remote
                .active_account_id
                .as_ref()
                .filter(|id| valid_ids.contains(id.as_str()))
                .cloned()
        });

    let mut masked_set: HashSet<String> = local
        .masked_account_ids
        .iter()
        .chain(remote.masked_account_ids.iter())
        .filter(|id| valid_ids.contains(id.as_str()))
        .cloned()
        .collect();
    let mut masked_account_ids: Vec<String> = masked_set.drain().collect();
    masked_account_ids.sort();

    AccountsStore {
        version: local.version.max(remote.version).max(1),
        accounts,
        active_account_id,
        masked_account_ids,
    }
}

fn ag_account_freshness(val: &Value) -> (i64, i64, i64) {
    let last_used = val.get("last_used").and_then(Value::as_i64).unwrap_or(0);
    let quota_ts = val
        .get("quota")
        .and_then(|q| q.get("last_updated"))
        .and_then(Value::as_i64)
        .unwrap_or(0);
    let created = val.get("created_at").and_then(Value::as_i64).unwrap_or(0);
    (last_used, quota_ts, created)
}

fn build_ag_summary(id: &str, acc: &Value) -> Value {
    json!({
        "id": id,
        "email": acc.get("email").and_then(Value::as_str).unwrap_or(""),
        "name": acc.get("name").cloned().unwrap_or(Value::Null),
        "created_at": acc.get("created_at").and_then(Value::as_i64).unwrap_or(0),
        "last_used": acc.get("last_used").and_then(Value::as_i64).unwrap_or(0),
    })
}

pub fn merge_antigravity_data(
    local: &AntigravitySyncData,
    remote: &AntigravitySyncData,
) -> AntigravitySyncData {
    let mut accounts = local.accounts.clone();

    for (id, r_val) in &remote.accounts {
        if !is_safe_id(id) {
            continue;
        }
        match accounts.get(id) {
            Some(l_val) => {
                if ag_account_freshness(r_val) > ag_account_freshness(l_val) {
                    accounts.insert(id.clone(), r_val.clone());
                }
            }
            None => {
                accounts.insert(id.clone(), r_val.clone());
            }
        }
    }

    let mut index_obj = local
        .index
        .as_ref()
        .and_then(Value::as_object)
        .cloned()
        .or_else(|| remote.index.as_ref().and_then(Value::as_object).cloned())
        .unwrap_or_default();

    index_obj
        .entry("version".to_string())
        .or_insert_with(|| Value::String("2.0".to_string()));

    let mut summary_by_id: HashMap<String, Value> = HashMap::new();
    let mut order: Vec<String> = Vec::new();
    for src_index in [&local.index, &remote.index] {
        if let Some(arr) = src_index
            .as_ref()
            .and_then(|v| v.get("accounts"))
            .and_then(Value::as_array)
        {
            for item in arr {
                if let Some(id) = item.get("id").and_then(Value::as_str) {
                    if accounts.contains_key(id) && !summary_by_id.contains_key(id) {
                        order.push(id.to_string());
                        summary_by_id.insert(id.to_string(), item.clone());
                    }
                }
            }
        }
    }
    for id in accounts.keys() {
        if !summary_by_id.contains_key(id) {
            order.push(id.clone());
        }
    }

    let summaries: Vec<Value> = order
        .into_iter()
        .filter_map(|id| {
            let acc = accounts.get(&id)?;
            Some(build_ag_summary(&id, acc))
        })
        .collect();
    index_obj.insert("accounts".to_string(), Value::Array(summaries));

    // Preserve local current_account_id if it still exists in merged accounts
    let current_valid = index_obj
        .get("current_account_id")
        .and_then(Value::as_str)
        .is_some_and(|id| accounts.contains_key(id));
    if !current_valid {
        let fallback = remote
            .index
            .as_ref()
            .and_then(|v| v.get("current_account_id"))
            .and_then(Value::as_str)
            .filter(|id| accounts.contains_key(*id))
            .map(|s| Value::String(s.to_string()))
            .unwrap_or(Value::Null);
        index_obj.insert("current_account_id".to_string(), fallback);
    }

    AntigravitySyncData {
        index: Some(Value::Object(index_obj)),
        accounts,
    }
}

fn wb_account_key(acc: &Value) -> Option<String> {
    acc.get("id")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .map(|s| format!("id:{s}"))
        .or_else(|| {
            acc.get("uid")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .map(|s| format!("uid:{s}"))
        })
}

fn wb_account_freshness(acc: &Value) -> (i64, i64, i64) {
    let updated = acc
        .get("updatedAt")
        .or_else(|| acc.get("updated_at"))
        .and_then(Value::as_i64)
        .unwrap_or(0);
    let saved = acc
        .get("savedAt")
        .or_else(|| acc.get("saved_at"))
        .and_then(Value::as_i64)
        .unwrap_or(0);
    let created = acc
        .get("createdAt")
        .or_else(|| acc.get("created_at"))
        .and_then(Value::as_i64)
        .unwrap_or(0);
    (updated, saved, created)
}

pub fn merge_workbuddy_data(
    local: &WorkBuddySyncData,
    remote: &WorkBuddySyncData,
) -> WorkBuddySyncData {
    let mut by_key: HashMap<String, Value> = HashMap::new();
    let mut order: Vec<String> = Vec::new();
    let mut anon: Vec<Value> = Vec::new();

    for acc in &local.accounts {
        if let Some(key) = wb_account_key(acc) {
            if !by_key.contains_key(&key) {
                order.push(key.clone());
            }
            by_key.insert(key, acc.clone());
        } else {
            anon.push(acc.clone());
        }
    }

    for r_acc in &remote.accounts {
        if let Some(key) = wb_account_key(r_acc) {
            match by_key.get(&key) {
                Some(l_acc) => {
                    if wb_account_freshness(r_acc) > wb_account_freshness(l_acc) {
                        by_key.insert(key, r_acc.clone());
                    }
                }
                None => {
                    order.push(key.clone());
                    by_key.insert(key, r_acc.clone());
                }
            }
        }
    }

    let mut accounts: Vec<Value> = order.into_iter().filter_map(|k| by_key.remove(&k)).collect();
    accounts.extend(anon);

    WorkBuddySyncData {
        accounts,
        auto_checkin_config: remote
            .auto_checkin_config
            .clone()
            .or_else(|| local.auto_checkin_config.clone()),
        auto_travel_config: remote
            .auto_travel_config
            .clone()
            .or_else(|| local.auto_travel_config.clone()),
        auto_rotate_config: remote
            .auto_rotate_config
            .clone()
            .or_else(|| local.auto_rotate_config.clone()),
    }
}

fn merge_settings_data(
    local: &SettingsSyncData,
    remote: &SettingsSyncData,
    remote_newer: bool,
) -> SettingsSyncData {
    let pick = |l: &Option<Value>, r: &Option<Value>| -> Option<Value> {
        if remote_newer {
            r.clone().or_else(|| l.clone())
        } else {
            l.clone().or_else(|| r.clone())
        }
    };

    let subscription_expiry = match (&local.subscription_expiry, &remote.subscription_expiry) {
        (Some(l), Some(r)) => {
            let mut merged = if remote_newer { l.clone() } else { r.clone() };
            let overlay = if remote_newer { r } else { l };
            for (k, v) in overlay {
                merged.insert(k.clone(), v.clone());
            }
            Some(merged)
        }
        (Some(l), None) => Some(l.clone()),
        (None, Some(r)) => Some(r.clone()),
        (None, None) => None,
    };

    SettingsSyncData {
        app_settings: pick(&local.app_settings, &remote.app_settings),
        auto_switch: pick(&local.auto_switch, &remote.auto_switch),
        antigravity_target: pick(&local.antigravity_target, &remote.antigravity_target),
        subscription_expiry,
        workbuddy_auto_tasks: pick(&local.workbuddy_auto_tasks, &remote.workbuddy_auto_tasks),
        antigravity_oauth: pick(&local.antigravity_oauth, &remote.antigravity_oauth),
    }
}

pub fn merge_bundles(local: &SyncBundle, remote: &SyncBundle, config: &SyncConfig) -> SyncBundle {
    let remote_newer = remote.exported_at >= local.exported_at;

    let codex = if config.sync_codex {
        match (&local.codex, &remote.codex) {
            (Some(l), Some(r)) => Some(merge_codex_stores(l, r)),
            (Some(l), None) => Some(l.clone()),
            (None, Some(r)) => Some(r.clone()),
            (None, None) => None,
        }
    } else {
        remote.codex.clone()
    };

    let antigravity = if config.sync_antigravity {
        match (&local.antigravity, &remote.antigravity) {
            (Some(l), Some(r)) => Some(merge_antigravity_data(l, r)),
            (Some(l), None) => Some(l.clone()),
            (None, Some(r)) => Some(r.clone()),
            (None, None) => None,
        }
    } else {
        remote.antigravity.clone()
    };

    let workbuddy = if config.sync_workbuddy {
        match (&local.workbuddy, &remote.workbuddy) {
            (Some(l), Some(r)) => Some(merge_workbuddy_data(l, r)),
            (Some(l), None) => Some(l.clone()),
            (None, Some(r)) => Some(r.clone()),
            (None, None) => None,
        }
    } else {
        remote.workbuddy.clone()
    };

    let copilot = if config.sync_copilot {
        match (&local.copilot, &remote.copilot) {
            (Some(l), Some(r)) => Some(copilot::merge_copilot_stores(l, r)),
            (Some(l), None) => Some(l.clone()),
            (None, Some(r)) => Some(r.clone()),
            (None, None) => None,
        }
    } else {
        remote.copilot.clone()
    };

    let cursor = if config.sync_cursor {
        match (&local.cursor, &remote.cursor) {
            (Some(l), Some(r)) => Some(cursor::merge_cursor_stores(l, r)),
            (Some(l), None) => Some(l.clone()),
            (None, Some(r)) => Some(r.clone()),
            (None, None) => None,
        }
    } else {
        remote.cursor.clone()
    };

    let settings = if config.sync_settings {
        match (&local.settings, &remote.settings) {
            (Some(l), Some(r)) => Some(merge_settings_data(l, r, remote_newer)),
            (Some(l), None) => Some(l.clone()),
            (None, Some(r)) => Some(r.clone()),
            (None, None) => None,
        }
    } else {
        remote.settings.clone()
    };

    SyncBundle {
        version: SYNC_BUNDLE_VERSION,
        exported_at: Utc::now().timestamp(),
        device_name: config.device_name.clone(),
        codex,
        antigravity,
        workbuddy,
        copilot,
        cursor,
        settings,
    }
}

fn save_pre_sync_backup(local_bundle: &SyncBundle) -> Result<()> {
    let backup_dir = crate::auth::get_config_dir()?.join("sync-backups");
    fs::create_dir_all(&backup_dir)?;
    let ts = Utc::now().format("%Y%m%d-%H%M%S");
    let path = backup_dir.join(format!("pre-sync-{ts}.json"));
    let bytes = serde_json::to_vec_pretty(local_bundle)?;
    atomic_write_auth(&path, &bytes)?;

    // Prune older local backups
    let mut entries: Vec<PathBuf> = fs::read_dir(&backup_dir)?
        .flatten()
        .map(|e| e.path())
        .filter(|p| {
            p.file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|n| n.starts_with("pre-sync-") && n.ends_with(".json"))
        })
        .collect();
    entries.sort();
    if entries.len() > MAX_LOCAL_BACKUPS {
        for stale in &entries[..entries.len() - MAX_LOCAL_BACKUPS] {
            let _ = fs::remove_file(stale);
        }
    }
    Ok(())
}

fn write_json_atomic(path: &Path, val: &Value) -> Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let bytes = serde_json::to_vec_pretty(val)?;
    atomic_write_auth(path, &bytes)
}

fn apply_bundle_to_local(
    bundle: &SyncBundle,
    config: &SyncConfig,
    overwrite_ag_files: bool,
) -> Result<()> {
    let cfg_dir = crate::auth::get_config_dir()?;
    fs::create_dir_all(&cfg_dir)?;

    if config.sync_codex {
        if let Some(store) = &bundle.codex {
            crate::auth::save_accounts(store).context("写入 Codex 账号库失败")?;
        }
    }

    if config.sync_antigravity {
        if let Some(ag) = &bundle.antigravity {
            let ag_dir = antigravity_dir()?;
            let acc_dir = ag_dir.join("accounts");
            fs::create_dir_all(&acc_dir)?;

            if overwrite_ag_files {
                if let Ok(entries) = fs::read_dir(&acc_dir) {
                    for entry in entries.flatten() {
                        let path = entry.path();
                        if path.extension().and_then(|e| e.to_str()) == Some("json") {
                            let stem = path.file_stem().and_then(|s| s.to_str()).unwrap_or("");
                            if !ag.accounts.contains_key(stem) {
                                let _ = fs::remove_file(&path);
                            }
                        }
                    }
                }
            }

            for (id, val) in &ag.accounts {
                if !is_safe_id(id) {
                    continue;
                }
                write_json_atomic(&acc_dir.join(format!("{id}.json")), val)?;
            }
            if let Some(index) = &ag.index {
                write_json_atomic(&ag_dir.join("accounts.json"), index)?;
            }
        }
    }

    if config.sync_workbuddy {
        if let Some(wb) = &bundle.workbuddy {
            let wb_dir = workbuddy_dir();
            fs::create_dir_all(&wb_dir)?;
            write_json_atomic(&wb_dir.join("accounts.json"), &Value::Array(wb.accounts.clone()))?;
            if let Some(v) = &wb.auto_checkin_config {
                write_json_atomic(&wb_dir.join("auto_checkin_config.json"), v)?;
            }
            if let Some(v) = &wb.auto_travel_config {
                write_json_atomic(&wb_dir.join("auto_travel_config.json"), v)?;
            }
            if let Some(v) = &wb.auto_rotate_config {
                write_json_atomic(&wb_dir.join("auto_rotate_config.json"), v)?;
            }
        }
    }

    if config.sync_copilot {
        if let Some(cp) = &bundle.copilot {
            copilot::save_copilot_store(cp).context("写入 GitHub Copilot 账号库失败")?;
        }
    }

    if config.sync_cursor {
        if let Some(cur) = &bundle.cursor {
            cursor::save_cursor_store(cur).context("写入 Cursor 账号库失败")?;
        }
    }

    if config.sync_settings {
        if let Some(s) = &bundle.settings {
            if let Some(v) = &s.app_settings {
                write_json_atomic(&cfg_dir.join("settings.json"), v)?;
            }
            if let Some(v) = &s.auto_switch {
                write_json_atomic(&cfg_dir.join("auto-switch.json"), v)?;
            }
            if let Some(v) = &s.antigravity_target {
                write_json_atomic(&cfg_dir.join("antigravity-target.json"), v)?;
            }
            if let Some(map) = &s.subscription_expiry {
                let bytes = serde_json::to_vec_pretty(map)?;
                atomic_write_auth(&cfg_dir.join("subscription-expiry.json"), &bytes)?;
            }
            if let Some(v) = &s.workbuddy_auto_tasks {
                write_json_atomic(&cfg_dir.join("workbuddy-auto-tasks.json"), v)?;
            }
            if let Some(v) = &s.antigravity_oauth {
                write_json_atomic(&cfg_dir.join("antigravity-oauth.json"), v)?;
            }
        }
    }

    Ok(())
}

fn build_http_client() -> Result<reqwest::Client> {
    reqwest::Client::builder()
        .http1_only()
        .pool_max_idle_per_host(0)
        .timeout(Duration::from_secs(25))
        .connect_timeout(Duration::from_secs(10))
        .no_proxy()
        .build()
        .context("创建 HTTP 客户端失败")
}

fn format_network_error(action: &str, base: &str, err: reqwest::Error) -> anyhow::Error {
    let mut chain = err.to_string();
    let mut source = std::error::Error::source(&err);
    while let Some(s) = source {
        let msg = s.to_string();
        if !chain.contains(&msg) {
            chain.push_str(" -> ");
            chain.push_str(&msg);
        }
        source = s.source();
    }
    let lower = chain.to_ascii_lowercase();
    let mac_hint = if cfg!(target_os = "macos")
        && (lower.contains("no route to host")
            || lower.contains("operation not permitted")
            || lower.contains("os error 65")
            || lower.contains("os error 1"))
    {
        "；macOS 拦截了局域网访问，请前往「系统设置 → 隐私与安全性 → 本地网络」允许 Agent Switcher 后重试"
    } else {
        ""
    };
    anyhow!("{action} ({base}): {chain}{mac_hint}")
}

async fn fetch_remote_meta(server_url: &str, auth_token: &str) -> Result<SyncServerMeta> {
    let base = normalize_server_url(server_url)?;
    let token = auth_token.trim();
    if token.is_empty() {
        bail!("请填写访问密钥（与服务端 SYNC_TOKEN 一致）");
    }

    let client = build_http_client()?;
    let resp = client
        .get(format!("{base}/api/v1/vault/meta"))
        .bearer_auth(token)
        .send()
        .await
        .map_err(|e| format_network_error("无法连接同步服务器", &base, e))?;

    if resp.status().as_u16() == 401 {
        bail!("鉴权失败（401）：访问密钥与服务器 SYNC_TOKEN 不匹配");
    }
    if !resp.status().is_success() {
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        bail!("同步服务器返回错误 {status}: {text}");
    }

    let val: Value = resp.json().await.context("解析服务器元数据失败")?;
    Ok(SyncServerMeta {
        ok: true,
        exists: val.get("exists").and_then(Value::as_bool).unwrap_or(false),
        revision: val.get("revision").and_then(Value::as_u64).unwrap_or(0),
        updated_at: val.get("updatedAt").and_then(Value::as_i64),
        updated_by: val
            .get("updatedBy")
            .and_then(Value::as_str)
            .map(ToString::to_string),
        size_bytes: val.get("sizeBytes").and_then(Value::as_u64).unwrap_or(0),
        sha256: val
            .get("sha256")
            .and_then(Value::as_str)
            .map(ToString::to_string),
    })
}

async fn fetch_remote_vault(
    client: &reqwest::Client,
    base: &str,
    token: &str,
) -> Result<Option<RemoteVaultRecord>> {
    let resp = client
        .get(format!("{base}/api/v1/vault"))
        .bearer_auth(token)
        .send()
        .await
        .map_err(|e| format_network_error("无法获取云端数据", base, e))?;

    if resp.status().as_u16() == 404 {
        return Ok(None);
    }
    if resp.status().as_u16() == 401 {
        bail!("鉴权失败（401）：访问密钥与服务器 SYNC_TOKEN 不匹配");
    }
    if !resp.status().is_success() {
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        bail!("拉取云端数据失败 ({status}): {text}");
    }

    let rec: RemoteVaultRecord = resp.json().await.context("解析云端同步记录失败")?;
    Ok(Some(rec))
}

enum PutOutcome {
    Ok(RemotePutResponse),
    Conflict,
}

async fn put_remote_vault(
    client: &reqwest::Client,
    base: &str,
    token: &str,
    updated_by: &str,
    expected_revision: Option<u64>,
    force: bool,
    payload: &EncryptedEnvelope,
) -> Result<PutOutcome> {
    let mut body = json!({
        "updatedBy": updated_by,
        "force": force,
        "payload": payload,
    });
    if let Some(rev) = expected_revision {
        body["expectedRevision"] = json!(rev);
    }

    let resp = client
        .put(format!("{base}/api/v1/vault"))
        .bearer_auth(token)
        .json(&body)
        .send()
        .await
        .map_err(|e| format_network_error("无法上传数据到同步服务器", base, e))?;

    if resp.status().as_u16() == 409 {
        return Ok(PutOutcome::Conflict);
    }
    if resp.status().as_u16() == 401 {
        bail!("鉴权失败（401）：访问密钥与服务器 SYNC_TOKEN 不匹配");
    }
    if !resp.status().is_success() {
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        bail!("上传同步数据失败 ({status}): {text}");
    }

    let parsed: RemotePutResponse = resp.json().await.context("解析上传响应失败")?;
    Ok(PutOutcome::Ok(parsed))
}

async fn execute_sync<R: Runtime>(
    app: &tauri::AppHandle<R>,
    mode: &str,
) -> Result<SyncRunReceipt> {
    let _run_guard = sync_run_lock().lock().await;

    let mut config = load_sync_config();
    let base = normalize_server_url(&config.server_url)?;
    let token = config.auth_token.trim().to_string();
    if token.is_empty() {
        bail!("请先填写访问密钥（SYNC_TOKEN）");
    }
    let passphrase = effective_passphrase(&config)?;
    let client = build_http_client()?;

    let outcome: Result<SyncRunReceipt> = async {
        match mode {
            "push" => {
                let local = collect_local_bundle(&config)?;
                let envelope = encrypt_bundle(&local, &passphrase)?;
                let put = match put_remote_vault(
                    &client,
                    &base,
                    &token,
                    &config.device_name,
                    None,
                    true,
                    &envelope,
                )
                .await?
                {
                    PutOutcome::Ok(r) => r,
                    PutOutcome::Conflict => bail!("强制上传发生意外冲突"),
                };
                let synced_at = put.updated_at.unwrap_or_else(|| Utc::now().timestamp());
                Ok(SyncRunReceipt {
                    mode: "push".to_string(),
                    revision: put.revision,
                    synced_at,
                    pushed: true,
                    pulled: false,
                    codex_count: local.codex.as_ref().map(|c| c.accounts.len()).unwrap_or(0),
                    antigravity_count: local
                        .antigravity
                        .as_ref()
                        .map(|a| a.accounts.len())
                        .unwrap_or(0),
                    workbuddy_count: local
                        .workbuddy
                        .as_ref()
                        .map(|w| w.accounts.len())
                        .unwrap_or(0),
                    copilot_count: local.copilot.as_ref().map(|c| c.accounts.len()).unwrap_or(0),
                    cursor_count: local.cursor.as_ref().map(|c| c.accounts.len()).unwrap_or(0),
                    settings_synced: local.settings.is_some(),
                    message: format!("已上传覆盖至云端版本 #{}", put.revision),
                })
            }
            "pull" => {
                let remote_rec = fetch_remote_vault(&client, &base, &token)
                    .await?
                    .ok_or_else(|| anyhow!("同步服务器上暂无任何备份数据，请先在一台电脑上上传"))?;
                let remote_bundle = decrypt_bundle(&remote_rec.payload, &passphrase)?;
                let local_snapshot = collect_local_bundle(&config)?;
                let _ = save_pre_sync_backup(&local_snapshot);

                let _auth_guard = crate::auth::AUTH_OPERATION_LOCK.lock().await;
                apply_bundle_to_local(&remote_bundle, &config, true)?;
                drop(_auth_guard);

                Ok(SyncRunReceipt {
                    mode: "pull".to_string(),
                    revision: remote_rec.revision,
                    synced_at: Utc::now().timestamp(),
                    pushed: false,
                    pulled: true,
                    codex_count: remote_bundle
                        .codex
                        .as_ref()
                        .map(|c| c.accounts.len())
                        .unwrap_or(0),
                    antigravity_count: remote_bundle
                        .antigravity
                        .as_ref()
                        .map(|a| a.accounts.len())
                        .unwrap_or(0),
                    workbuddy_count: remote_bundle
                        .workbuddy
                        .as_ref()
                        .map(|w| w.accounts.len())
                        .unwrap_or(0),
                    copilot_count: remote_bundle
                        .copilot
                        .as_ref()
                        .map(|c| c.accounts.len())
                        .unwrap_or(0),
                    cursor_count: remote_bundle
                        .cursor
                        .as_ref()
                        .map(|c| c.accounts.len())
                        .unwrap_or(0),
                    settings_synced: remote_bundle.settings.is_some(),
                    message: format!("已拉取云端版本 #{} 并覆盖本地", remote_rec.revision),
                })
            }
            "merge" => {
                for attempt in 0..2 {
                    let local = collect_local_bundle(&config)?;
                    let remote_opt = fetch_remote_vault(&client, &base, &token).await?;

                    match remote_opt {
                        None => {
                            let envelope = encrypt_bundle(&local, &passphrase)?;
                            match put_remote_vault(
                                &client,
                                &base,
                                &token,
                                &config.device_name,
                                Some(0),
                                false,
                                &envelope,
                            )
                            .await?
                            {
                                PutOutcome::Ok(put) => {
                                    let synced_at =
                                        put.updated_at.unwrap_or_else(|| Utc::now().timestamp());
                                    return Ok(SyncRunReceipt {
                                        mode: "merge".to_string(),
                                        revision: put.revision,
                                        synced_at,
                                        pushed: true,
                                        pulled: false,
                                        codex_count: local
                                            .codex
                                            .as_ref()
                                            .map(|c| c.accounts.len())
                                            .unwrap_or(0),
                                        antigravity_count: local
                                            .antigravity
                                            .as_ref()
                                            .map(|a| a.accounts.len())
                                            .unwrap_or(0),
                                        workbuddy_count: local
                                            .workbuddy
                                            .as_ref()
                                            .map(|w| w.accounts.len())
                                            .unwrap_or(0),
                                        copilot_count: local
                                            .copilot
                                            .as_ref()
                                            .map(|c| c.accounts.len())
                                            .unwrap_or(0),
                                        cursor_count: local
                                            .cursor
                                            .as_ref()
                                            .map(|c| c.accounts.len())
                                            .unwrap_or(0),
                                        settings_synced: local.settings.is_some(),
                                        message: format!(
                                            "云端尚无数据，已初始化上传为版本 #{}",
                                            put.revision
                                        ),
                                    });
                                }
                                PutOutcome::Conflict if attempt == 0 => continue,
                                PutOutcome::Conflict => {
                                    bail!("检测到其他设备同时同步，请稍后重试");
                                }
                            }
                        }
                        Some(remote_rec) => {
                            let remote_bundle = decrypt_bundle(&remote_rec.payload, &passphrase)?;
                            let merged = merge_bundles(&local, &remote_bundle, &config);
                            let envelope = encrypt_bundle(&merged, &passphrase)?;

                            match put_remote_vault(
                                &client,
                                &base,
                                &token,
                                &config.device_name,
                                Some(remote_rec.revision),
                                false,
                                &envelope,
                            )
                            .await?
                            {
                                PutOutcome::Ok(put) => {
                                    let _ = save_pre_sync_backup(&local);
                                    let _auth_guard = crate::auth::AUTH_OPERATION_LOCK.lock().await;
                                    apply_bundle_to_local(&merged, &config, false)?;
                                    drop(_auth_guard);

                                    let synced_at =
                                        put.updated_at.unwrap_or_else(|| Utc::now().timestamp());
                                    return Ok(SyncRunReceipt {
                                        mode: "merge".to_string(),
                                        revision: put.revision,
                                        synced_at,
                                        pushed: true,
                                        pulled: true,
                                        codex_count: merged
                                            .codex
                                            .as_ref()
                                            .map(|c| c.accounts.len())
                                            .unwrap_or(0),
                                        antigravity_count: merged
                                            .antigravity
                                            .as_ref()
                                            .map(|a| a.accounts.len())
                                            .unwrap_or(0),
                                        workbuddy_count: merged
                                            .workbuddy
                                            .as_ref()
                                            .map(|w| w.accounts.len())
                                            .unwrap_or(0),
                                        copilot_count: merged
                                            .copilot
                                            .as_ref()
                                            .map(|c| c.accounts.len())
                                            .unwrap_or(0),
                                        cursor_count: merged
                                            .cursor
                                            .as_ref()
                                            .map(|c| c.accounts.len())
                                            .unwrap_or(0),
                                        settings_synced: merged.settings.is_some(),
                                        message: format!(
                                            "双向合并完成，云端已更新至版本 #{}",
                                            put.revision
                                        ),
                                    });
                                }
                                PutOutcome::Conflict if attempt == 0 => continue,
                                PutOutcome::Conflict => {
                                    bail!("同步版本冲突（其他设备刚提交更新），请再点击一次同步");
                                }
                            }
                        }
                    }
                }
                bail!("同步重试失败")
            }
            other => bail!("未知同步模式: {other}"),
        }
    }
    .await;

    match outcome {
        Ok(receipt) => {
            config.last_revision = receipt.revision;
            config.last_synced_at = Some(receipt.synced_at);
            config.last_sync_mode = Some(receipt.mode.clone());
            config.last_error = None;
            let _ = persist_sync_config(config);

            if receipt.pulled {
                if let Some(state) = app.try_state::<Arc<UnifiedAppState>>() {
                    let _ = state.reload_from_disk().await;
                    state.emit_state_synced(app).await;
                }
                let _ = app.emit("accounts-changed", ());
                let _ = app.emit(
                    WORKBUDDY_UPDATED_EVENT,
                    json!({ "ts": Utc::now().timestamp_millis() }),
                );
                let _ = app.emit(COPILOT_UPDATED_EVENT, json!({ "ts": Utc::now().timestamp() }));
                let _ = app.emit(CURSOR_UPDATED_EVENT, json!({ "ts": Utc::now().timestamp() }));
            }
            if let Some(state) = app.try_state::<Arc<UnifiedAppState>>() {
                let state_clone = state.inner().clone();
                tauri::async_runtime::spawn(async move {
                    let _ = report_all_telemetry(Some(&state_clone)).await;
                });
            }
            Ok(receipt)
        }
        Err(err) => {
            config.last_error = Some(err.to_string());
            let _ = persist_sync_config(config);
            Err(err)
        }
    }
}

pub fn spawn_auto_sync_loop<R: Runtime>(app: tauri::AppHandle<R>) {
    tauri::async_runtime::spawn(async move {
        // Brief startup grace delay so local state & network stack settle first
        tokio::time::sleep(Duration::from_secs(12)).await;

        loop {
            let cfg = load_sync_config();
            let interval_mins = cfg.interval_mins.clamp(1, 1440);
            if cfg.enabled
                && cfg.auto_sync
                && !cfg.server_url.trim().is_empty()
                && !cfg.auth_token.trim().is_empty()
            {
                if let Err(err) = execute_sync(&app, "merge").await {
                    eprintln!("[Sync] background auto-sync failed: {err}");
                }
            } else if cfg.enabled
                && cfg.report_telemetry
                && !cfg.server_url.trim().is_empty()
                && !cfg.auth_token.trim().is_empty()
            {
                let state = app.try_state::<Arc<UnifiedAppState>>().map(|s| s.inner().clone());
                let _ = report_all_telemetry(state.as_deref()).await;
            }
            tokio::time::sleep(Duration::from_secs(interval_mins * 60)).await;
        }
    });
}

#[tauri::command]
pub async fn get_sync_config() -> Result<SyncConfig, String> {
    Ok(load_sync_config())
}

#[tauri::command(rename_all = "camelCase")]
pub async fn save_sync_config(config: SyncConfig) -> Result<SyncConfig, String> {
    if config.enabled && !config.server_url.trim().is_empty() {
        normalize_server_url(&config.server_url).map_err(|e| e.to_string())?;
    }
    persist_sync_config(config).map_err(|e| e.to_string())
}

#[tauri::command(rename_all = "camelCase")]
pub async fn sync_test_connection(
    server_url: String,
    auth_token: String,
) -> Result<SyncServerMeta, String> {
    fetch_remote_meta(&server_url, &auth_token)
        .await
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command(rename_all = "camelCase")]
pub async fn sync_now<R: Runtime>(
    app: tauri::AppHandle<R>,
    mode: Option<String>,
) -> Result<SyncRunReceipt, String> {
    let resolved = mode.unwrap_or_else(|| "merge".to_string());
    execute_sync(&app, resolved.trim())
        .await
        .map_err(|e| format!("{e:#}"))
}

#[derive(Debug, Clone)]
pub enum RefreshLeaseDecision {
    Proceed {
        cached_provider: Option<Value>,
        lease_id: Option<String>,
    },
    SkipWithCache {
        reason: String,
        cached_provider: Option<Value>,
    },
}

pub async fn claim_refresh_or_use_cache(
    provider: &str,
    scope: &str,
    min_interval_secs: u64,
    force: bool,
) -> RefreshLeaseDecision {
    let cfg = load_sync_config();
    if !cfg.enabled
        || !cfg.coordinate_refresh
        || cfg.server_url.trim().is_empty()
        || cfg.auth_token.trim().is_empty()
    {
        return RefreshLeaseDecision::Proceed { lease_id: None, cached_provider: None };
    }
    let Ok(base) = normalize_server_url(&cfg.server_url) else {
        return RefreshLeaseDecision::Proceed { lease_id: None, cached_provider: None };
    };
    let Ok(client) = build_http_client() else {
        return RefreshLeaseDecision::Proceed { lease_id: None, cached_provider: None };
    };

    let body = json!({
        "provider": provider,
        "scope": scope,
        "deviceId": cfg.device_name,
        "deviceName": cfg.device_name,
        "ttlSecs": if provider == "codex" { 120 } else { 60 },
        "minIntervalSecs": min_interval_secs.max(15),
        "force": force,
    });

    let Ok(resp) = client
        .post(format!("{base}/api/v1/coord/claim-refresh"))
        .timeout(Duration::from_secs(4))
        .bearer_auth(cfg.auth_token.trim())
        .json(&body)
        .send()
        .await
    else {
        return RefreshLeaseDecision::Proceed { lease_id: None, cached_provider: None };
    };

    if !resp.status().is_success() {
        return RefreshLeaseDecision::Proceed { lease_id: None, cached_provider: None };
    }
    let Ok(val) = resp.json::<Value>().await else {
        return RefreshLeaseDecision::Proceed { lease_id: None, cached_provider: None };
    };
    if val.get("granted").and_then(Value::as_bool) == Some(false) {
        return RefreshLeaseDecision::SkipWithCache {
            reason: val
                .get("reason")
                .and_then(Value::as_str)
                .unwrap_or("cached")
                .to_string(),
            cached_provider: val.get("cachedProvider").cloned().filter(|v| !v.is_null()),
        };
    }

    RefreshLeaseDecision::Proceed {
        cached_provider: val.get("cachedProvider").cloned(),
        lease_id: val
            .get("leaseId")
            .and_then(Value::as_str)
            .map(ToString::to_string),
    }
}

pub async fn complete_refresh_and_report(
    provider: &str,
    scope: &str,
    lease_id: Option<&str>,
    success: bool,
    snapshot: Option<Value>,
) {
    let cfg = load_sync_config();
    if !cfg.enabled
        || (!cfg.coordinate_refresh && !cfg.report_telemetry)
        || cfg.server_url.trim().is_empty()
        || cfg.auth_token.trim().is_empty()
    {
        return;
    }
    let Ok(base) = normalize_server_url(&cfg.server_url) else {
        return;
    };
    let Ok(client) = build_http_client() else {
        return;
    };
    let mut body = json!({
        "provider": provider,
        "scope": scope,
        "deviceId": cfg.device_name,
        "deviceName": cfg.device_name,
        "success": success,
    });
    if let Some(lid) = lease_id {
        body["leaseId"] = json!(lid);
    }
    if cfg.report_telemetry {
        if let Some(snap) = snapshot {
            body["snapshot"] = snap;
        }
    }
    let _ = client
        .post(format!("{base}/api/v1/coord/complete-refresh"))
        .timeout(Duration::from_secs(4))
        .bearer_auth(cfg.auth_token.trim())
        .json(&body)
        .send()
        .await;
}

pub fn spawn_telemetry_report_provider(provider: &'static str, snapshot: Value) {
    tauri::async_runtime::spawn(async move {
        let cfg = load_sync_config();
        if !cfg.enabled
            || !cfg.report_telemetry
            || cfg.server_url.trim().is_empty()
            || cfg.auth_token.trim().is_empty()
        {
            return;
        }
        let Ok(base) = normalize_server_url(&cfg.server_url) else {
            return;
        };
        let Ok(client) = build_http_client() else {
            return;
        };
        let mut providers = serde_json::Map::new();
        providers.insert(provider.to_string(), snapshot);
        let body = json!({
            "deviceId": cfg.device_name,
            "deviceName": cfg.device_name,
            "providers": Value::Object(providers),
        });
        let _ = client
            .post(format!("{base}/api/v1/telemetry/report"))
            .bearer_auth(cfg.auth_token.trim())
            .json(&body)
            .send()
            .await;
    });
}

fn load_antigravity_quota_updated_at() -> HashMap<String, i64> {
    am_core::storage::StorageManager::new()
        .ok()
        .and_then(|s| s.list_full_accounts().ok())
        .map(|accounts| {
            accounts
                .into_iter()
                .filter_map(|acc| {
                    let ts = acc.quota.as_ref().and_then(|q| q.last_updated)?;
                    (ts > 0).then_some((acc.id, ts))
                })
                .collect()
        })
        .unwrap_or_default()
}

pub fn build_unified_provider_telemetry(
    accounts: &[crate::providers::UnifiedAccount],
    provider_prefix: &str,
) -> Value {
    let expiries = crate::subscription_expiry::load_all_subscription_expiries();
    let ag_updated_at = if provider_prefix == "antigravity" {
        load_antigravity_quota_updated_at()
    } else {
        HashMap::new()
    };
    let now = Utc::now().timestamp();
    let list: Vec<Value> = accounts
        .iter()
        .map(|acc| {
            let updated_at = if provider_prefix == "codex" {
                crate::api::quota_cache::sample_time(&acc.id).unwrap_or(0)
            } else if provider_prefix == "antigravity" {
                ag_updated_at.get(&acc.id).copied().unwrap_or(0)
            } else {
                now
            };
            json!({
                "id": acc.id,
                "name": acc.name,
                "email": acc.email,
                "planType": acc.plan_type,
                "isActive": acc.is_active,
                "status": acc.status,
                "bottleneckPct": acc.bottleneck_pct,
                "quotas": acc.quotas,
                "subscriptionExpiresAt": expiries
                    .get(&format!("{provider_prefix}:{}", acc.id))
                    .cloned()
                    .or_else(|| acc.subscription_expires_at.clone()),
                "updatedAt": updated_at,
            })
        })
        .collect();
    json!({
        "updatedAt": now,
        "accounts": list,
    })
}

fn build_workbuddy_telemetry_snapshot() -> Value {
    let raw = wb_switch_core::modules::account::load_accounts();
    let now = Utc::now().timestamp();
    let cn_uid = wb_switch_core::modules::auth_file::read_auth_file(
        wb_switch_core::modules::variant::WbVariant::Cn,
    )
    .and_then(|a| {
        a.get("account")
            .and_then(|ac| ac.get("uid"))
            .and_then(Value::as_str)
            .map(ToString::to_string)
    });
    let accounts: Vec<Value> = raw
        .iter()
        .map(|acc| {
            let id = acc.get("id").and_then(Value::as_str).unwrap_or("");
            let uid = acc.get("uid").and_then(Value::as_str).unwrap_or("");
            let name = acc
                .get("nickname")
                .or_else(|| acc.get("email"))
                .or_else(|| acc.get("uid"))
                .and_then(Value::as_str)
                .unwrap_or(id);
            let is_active = cn_uid.as_deref().is_some_and(|u| !u.is_empty() && u == uid);
            let mut row = json!({
                "id": id,
                "name": name,
                "email": acc.get("email").and_then(Value::as_str),
                "planType": acc.get("variant").and_then(Value::as_str).unwrap_or("cn"),
                "isActive": is_active,
                "status": "ok",
                "updatedAt": now,
            });
            if let Some(Value::Object(summary)) = crate::commands::workbuddy::cached_credit_summary(id) {
                row.as_object_mut().unwrap().extend(summary);
            }
            row
        })
        .collect();
    json!({
        "updatedAt": now,
        "accounts": accounts,
    })
}

pub async fn report_all_telemetry(state: Option<&UnifiedAppState>) -> Result<Value> {
    let cfg = load_sync_config();
    let base = normalize_server_url(&cfg.server_url)?;
    let token = cfg.auth_token.trim();
    if token.is_empty() {
        bail!("请先填写访问密钥（SYNC_TOKEN）");
    }

    let mut providers = serde_json::Map::new();
    if let Some(st) = state {
        if let Ok(codex_accounts) = st.provider(ProviderKind::Codex).list_accounts().await {
            providers.insert(
                "codex".to_string(),
                build_unified_provider_telemetry(&codex_accounts, "codex"),
            );
        }
        if let Ok(ag_accounts) = st.provider(ProviderKind::Antigravity).list_accounts().await {
            providers.insert(
                "antigravity".to_string(),
                build_unified_provider_telemetry(&ag_accounts, "antigravity"),
            );
        }
    }
    providers.insert("workbuddy".to_string(), build_workbuddy_telemetry_snapshot());
    providers.insert("copilot".to_string(), copilot::build_copilot_telemetry_snapshot());
    providers.insert("cursor".to_string(), cursor::build_cursor_telemetry_snapshot());

    // Local session scans can be expensive. Share a five-minute snapshot across reports.
    static TOKEN_USAGE: std::sync::LazyLock<tokio::sync::Mutex<Option<(std::time::Instant, Value)>>> =
        std::sync::LazyLock::new(|| tokio::sync::Mutex::new(None));
    let token_usage = {
        let mut cached = TOKEN_USAGE.lock().await;
        if cached.as_ref().is_none_or(|(at, _)| at.elapsed() >= std::time::Duration::from_secs(300)) {
            let snapshot = tauri::async_runtime::spawn_blocking(|| {
                let mut reports = serde_json::Map::new();
                for (name, report) in [
                    ("antigravity", crate::local_token_usage::scan_antigravity_local_usage("30d")),
                    ("codex", crate::local_token_usage::scan_codex_local_usage("30d")),
                ] {
                    reports.insert(name.to_string(), json!({
                        "available": report.available,
                        "daily": report.daily,
                        "byModel": report.by_model,
                        "dailyByModel": report.daily_by_model,
                        "generatedAt": report.generated_at,
                    }));
                }
                for report in crate::local_token_usage::scan_workbuddy_local_usage("30d") {
                    reports.insert(report.source.clone(), json!({"available": report.available, "daily": report.daily, "byModel": report.by_model, "dailyByModel": report.daily_by_model, "generatedAt": report.generated_at}));
                }
                Value::Object(reports)
            }).await.map_err(|e| anyhow::anyhow!("本机会话统计失败: {e}"))?;
            *cached = Some((std::time::Instant::now(), snapshot));
        }
        cached.as_ref().map(|(_, value)| value.clone()).unwrap_or(Value::Null)
    };
    let client = build_http_client()?;
    let resp = client
        .post(format!("{base}/api/v1/telemetry/report"))
        .bearer_auth(token)
        .json(&json!({
            "deviceId": cfg.device_name,
            "deviceName": cfg.device_name,
            "providers": Value::Object(providers),
            "tokenUsage": token_usage,
        }))
        .send()
        .await
        .map_err(|e| format_network_error("上报状态失败", &base, e))?;

    if !resp.status().is_success() {
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        bail!("上报状态失败 ({status}): {text}");
    }
    resp.json::<Value>().await.context("解析状态上报响应失败")
}

#[tauri::command]
pub async fn sync_report_telemetry(
    state: tauri::State<'_, Arc<UnifiedAppState>>,
) -> Result<Value, String> {
    report_all_telemetry(Some(state.inner().as_ref()))
        .await
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub async fn sync_get_ha_summary() -> Result<Value, String> {
    let cfg = load_sync_config();
    let base = normalize_server_url(&cfg.server_url).map_err(|e| e.to_string())?;
    let token = cfg.auth_token.trim();
    if token.is_empty() {
        return Err("请先填写访问密钥（SYNC_TOKEN）".to_string());
    }
    let client = build_http_client().map_err(|e| e.to_string())?;
    let resp = client
        .get(format!("{base}/api/v1/ha/summary"))
        .bearer_auth(token)
        .send()
        .await
        .map_err(|e| format_network_error("获取 Docker 状态汇总失败", &base, e).to_string())?;
    if !resp.status().is_success() {
        return Err(format!("获取 Docker 状态汇总失败 ({})", resp.status()));
    }
    resp.json::<Value>().await.map_err(|e| e.to_string())
}

fn is_missing_account_error(msg: &str) -> bool {
    let lower = msg.to_ascii_lowercase();
    lower.contains("account not found")
        || lower.contains("not found")
        || msg.contains("找不到目标账号")
        || msg.contains("未找到")
        || msg.contains("账号不存在")
}

async fn execute_remote_switch_once<R: Runtime>(
    app: &tauri::AppHandle<R>,
    provider: &str,
    account_id: &str,
    target: &str,
    force: bool,
) -> Result<String> {
    match provider {
        "codex" => {
            let state = app
                .try_state::<Arc<UnifiedAppState>>()
                .ok_or_else(|| anyhow!("桌面状态未初始化"))?;
            let receipt = state
                .provider(ProviderKind::Codex)
                .backup_and_switch(account_id, force)
                .await?;
            if !receipt.switched {
                bail!("未完成切换：{}", receipt.message);
            }
            state.record_switch(ProviderKind::Codex, account_id).await;
            state.emit_state_synced(app).await;
            let _ = app.emit("accounts-changed", ());
            Ok(receipt.message)
        }
        "antigravity" => {
            let state = app
                .try_state::<Arc<UnifiedAppState>>()
                .ok_or_else(|| anyhow!("桌面状态未初始化"))?;
            let receipt = state
                .provider(ProviderKind::Antigravity)
                .backup_and_switch(account_id, force)
                .await?;
            if !receipt.switched {
                bail!("{}（请勾选「强制切换」后重试）", receipt.message);
            }
            state.record_switch(ProviderKind::Antigravity, account_id).await;
            state.emit_state_synced(app).await;
            Ok(receipt.message)
        }
        "workbuddy" => {
            let acc_id = account_id.to_string();
            let is_cli = matches!(
                target.trim().to_ascii_lowercase().as_str(),
                "cli" | "codebuddy_cli"
            );
            if is_cli {
                wb_switch_core::modules::codebuddy_cli::prepare_cli_switch(&acc_id)
                    .await
                    .map_err(|e| anyhow!(e))?;
            }
            let target_label = if is_cli { "CodeBuddy CLI" } else { "WorkBuddy" };
            tauri::async_runtime::spawn_blocking(move || -> std::result::Result<(), String> {
                if is_cli {
                    wb_switch_core::modules::codebuddy_cli::switch_active_account(&acc_id)
                        .map(|_| ())
                } else {
                    wb_switch_core::modules::switch::switch_account(
                        None, &acc_id, true, false, &[], &[],
                    )
                    .map(|_| ())
                }
            })
            .await
            .map_err(|e| anyhow!("{target_label} 切号任务失败: {e}"))?
            .map_err(|e| anyhow!(e))?;
            let _ = app.emit(
                WORKBUDDY_UPDATED_EVENT,
                json!({ "ts": Utc::now().timestamp_millis() }),
            );
            Ok(format!("已远程切换 {target_label} 账号至 {account_id}"))
        }
        "copilot" => {
            let view = copilot::copilot_switch_account(app.clone(), account_id.to_string())
                .await
                .map_err(|e| anyhow!(e))?;
            Ok(format!("已远程切换 Copilot 账号至 {}", view.login))
        }
        "cursor" => {
            let view = cursor::cursor_switch_account(app.clone(), account_id.to_string())
                .await
                .map_err(|e| anyhow!(e))?;
            Ok(format!("已远程切换 Cursor 账号至 {}", view.name))
        }
        other => bail!("不支持的远程切号平台: {other}"),
    }
}

async fn execute_remote_command<R: Runtime>(
    app: &tauri::AppHandle<R>,
    cmd: &Value,
) -> Result<String> {
    let action = cmd.get("action").and_then(Value::as_str).unwrap_or("");
    let provider = cmd.get("provider").and_then(Value::as_str).unwrap_or("");
    let account_id = cmd
        .get("accountId")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let target = cmd.get("target").and_then(Value::as_str).unwrap_or("");
    let force = cmd.get("force").and_then(Value::as_bool).unwrap_or(false);

    match action {
        "refresh_account" => {
            if account_id.is_empty() { bail!("缺少账号"); }
            match provider {
                "codex" | "antigravity" => {
                    let state = app.try_state::<Arc<UnifiedAppState>>().ok_or_else(|| anyhow!("客户端尚未就绪"))?;
                    let kind = if provider == "codex" { ProviderKind::Codex } else { ProviderKind::Antigravity };
                    if provider == "antigravity" {
                        let lease = claim_refresh_or_use_cache(provider, account_id, 60, false).await;
                        match lease {
                            RefreshLeaseDecision::SkipWithCache { .. } => return Ok("协调中或使用缓存，暂未请求上游".into()),
                            RefreshLeaseDecision::Proceed { lease_id, .. } => {
                                let result = state.provider(kind).fetch_quota(account_id).await;
                                complete_refresh_and_report(provider, account_id, lease_id.as_deref(), result.is_ok(), None).await;
                                result?;
                            }
                        }
                    } else { state.provider(kind).fetch_quota(account_id).await?; }
                    state.emit_state_synced(app).await;
                }
                "copilot" => { copilot::copilot_refresh_quota(app.clone(), account_id.into(), Some(false)).await.map_err(|e| anyhow!(e))?; }
                "cursor" => { cursor::cursor_refresh_quota(app.clone(), account_id.into(), Some(false)).await.map_err(|e| anyhow!(e))?; }
                "workbuddy" => {
                    let lease = claim_refresh_or_use_cache(provider, account_id, 60, false).await;
                    match lease {
                        RefreshLeaseDecision::SkipWithCache { .. } => return Ok("协调中或使用缓存，暂未请求上游".into()),
                        RefreshLeaseDecision::Proceed { lease_id, .. } => {
                            let result = crate::commands::workbuddy::refresh_remote_credit(account_id).await;
                            complete_refresh_and_report(provider, account_id, lease_id.as_deref(), result.is_ok(), None).await;
                            result.map_err(|e| anyhow!(e))?;
                        }
                    }
                }
                _ => bail!("不支持的平台"),
            }
            Ok("已处理单账号刷新，结果可能来自缓存".into())
        }
        "sync_now" => {
            let receipt = execute_sync(app, "merge").await?;
            Ok(receipt.message)
        }
        "refresh_all" => {
            match provider {
                "codex" => {
                    if let Some(state) = app.try_state::<Arc<UnifiedAppState>>() {
                        let list = state.provider(ProviderKind::Codex).list_accounts().await?;
                        for a in &list {
                            let _ = state.provider(ProviderKind::Codex).fetch_quota(&a.id).await;
                        }
                        state.emit_state_synced(app).await;
                    }
                    Ok("已远程刷新 Codex 额度".to_string())
                }
                "antigravity" => {
                    if let Some(state) = app.try_state::<Arc<UnifiedAppState>>() {
                        let list = state.provider(ProviderKind::Antigravity).list_accounts().await?;
                        for a in &list {
                            let _ = state.provider(ProviderKind::Antigravity).fetch_quota(&a.id).await;
                        }
                        state.emit_state_synced(app).await;
                    }
                    Ok("已远程刷新 Antigravity 额度".to_string())
                }
                "copilot" => {
                    let list = copilot::copilot_refresh_all(app.clone(), Some(true))
                        .await
                        .map_err(|e| anyhow!(e))?;
                    Ok(format!("已远程刷新 {} 个 Copilot 账号额度", list.len()))
                }
                "cursor" => {
                    let list = cursor::cursor_refresh_all(app.clone(), Some(true))
                        .await
                        .map_err(|e| anyhow!(e))?;
                    Ok(format!("已远程刷新 {} 个 Cursor 账号额度", list.len()))
                }
                "workbuddy" => {
                    let (success, total) = crate::commands::workbuddy::refresh_remote_credits().await;
                    let _ = app.emit(
                        WORKBUDDY_UPDATED_EVENT,
                        json!({ "ts": Utc::now().timestamp_millis() }),
                    );
                    if total == 0 { bail!("本机没有 WorkBuddy 账号"); }
                    if success == 0 { bail!("WorkBuddy 积分刷新失败，请检查账号授权或网络"); }
                    Ok(format!("WorkBuddy 积分刷新成功 {success}/{total}"))
                }
                _ => {
                    let state = app.try_state::<Arc<UnifiedAppState>>().map(|s| s.inner().clone());
                    let _ = report_all_telemetry(state.as_deref()).await;
                    Ok("已上报全部平台最新状态".to_string())
                }
            }
        }
        "switch_account" => {
            if account_id.is_empty() {
                bail!("远程切号缺少 accountId");
            }
            match execute_remote_switch_once(app, provider, account_id, target, force).await {
                Ok(msg) => Ok(msg),
                Err(err) => {
                    let msg = format!("{err:#}");
                    if is_missing_account_error(&msg) {
                        // Target device may not have pulled the latest encrypted vault yet.
                        if execute_sync(app, "merge").await.is_ok() {
                            return execute_remote_switch_once(app, provider, account_id, target, force)
                                .await
                                .map(|m| format!("{m}（已自动先同步账号库）"));
                        }
                    }
                    Err(err)
                }
            }
        }
        other => bail!("不支持的远程指令: {other}"),
    }
}

async fn send_command_ack(
    client: &reqwest::Client,
    base: &str,
    token: &str,
    cmd_id: &str,
    device_name: &str,
    status: &str,
    message: &str,
) -> bool {
    let url = format!("{base}/api/v1/coord/commands/{cmd_id}/ack");
    for attempt in 0..3 {
        if let Ok(resp) = client
            .post(&url)
            .bearer_auth(token)
            .json(&json!({
                "deviceId": device_name,
                "deviceName": device_name,
                "status": status,
                "message": message,
            }))
            .send()
            .await
        {
            if resp.status().is_success() || resp.status() == reqwest::StatusCode::NOT_FOUND {
                return true;
            }
        }
        if attempt < 2 {
            tokio::time::sleep(Duration::from_millis(400 * (attempt + 1) as u64)).await;
        }
    }
    false
}

pub fn spawn_remote_command_loop<R: Runtime>(app: tauri::AppHandle<R>) {
    tauri::async_runtime::spawn(async move {
        use std::collections::VecDeque;

        tokio::time::sleep(Duration::from_secs(6)).await;
        let mut completed_acks: HashMap<String, (&'static str, String)> = HashMap::new();
        let mut completed_order: VecDeque<String> = VecDeque::new();

        loop {
            let cfg = load_sync_config();
            if cfg.enabled
                && !cfg.server_url.trim().is_empty()
                && !cfg.auth_token.trim().is_empty()
            {
                if let (Ok(base), Ok(client)) =
                    (normalize_server_url(&cfg.server_url), build_http_client())
                {
                    let dev = urlencoding::encode(&cfg.device_name);
                    let url = format!(
                        "{base}/api/v1/coord/commands?deviceId={dev}&deviceName={dev}&remoteControl={}", cfg.allow_remote_control
                    );
                    if let Ok(resp) = client
                        .get(&url)
                        .bearer_auth(cfg.auth_token.trim())
                        .send()
                        .await
                    {
                        if resp.status().is_success() {
                            if let Ok(body) = resp.json::<Value>().await {
                                if let Some(cmds) = body.get("commands").and_then(Value::as_array).filter(|_| cfg.allow_remote_control && load_sync_config().enabled && load_sync_config().allow_remote_control) {
                                    for cmd in cmds {
                                        if !load_sync_config().allow_remote_control || !load_sync_config().enabled { break; }
                                        let Some(cmd_id) = cmd.get("id").and_then(Value::as_str) else {
                                            continue;
                                        };
                                        if let Some((prev_status, prev_msg)) = completed_acks.get(cmd_id).cloned() {
                                            let _ = send_command_ack(
                                                &client,
                                                &base,
                                                cfg.auth_token.trim(),
                                                cmd_id,
                                                &cfg.device_name,
                                                prev_status,
                                                &prev_msg,
                                            )
                                            .await;
                                            continue;
                                        }
                                        let (status, message) = match execute_remote_command(&app, cmd).await {
                                            Ok(msg) => ("succeeded", msg),
                                            Err(err) => ("failed", format!("{err:#}")),
                                        };
                                        completed_acks.insert(cmd_id.to_string(), (status, message.clone()));
                                        completed_order.push_back(cmd_id.to_string());
                                        while completed_order.len() > 200 {
                                            if let Some(old_id) = completed_order.pop_front() {
                                                completed_acks.remove(&old_id);
                                            }
                                        }
                                        let _ = send_command_ack(
                                            &client,
                                            &base,
                                            cfg.auth_token.trim(),
                                            cmd_id,
                                            &cfg.device_name,
                                            status,
                                            &message,
                                        )
                                        .await;
                                        let state = app
                                            .try_state::<Arc<UnifiedAppState>>()
                                            .map(|s| s.inner().clone());
                                        tauri::async_runtime::spawn(async move {
                                            let _ = report_all_telemetry(state.as_deref()).await;
                                        });
                                    }
                                }
                            }
                        }
                    }
                }
            }
            tokio::time::sleep(Duration::from_secs(3)).await;
        }
    });
}

#[tauri::command]
pub async fn lan_get_devices() -> Result<Value, String> {
    let cfg = load_sync_config();
    if cfg.server_url.trim().is_empty() || cfg.auth_token.trim().is_empty() {
        return Err("请先在「设置 → 局域网多设备同步」配置并启用同步服务器地址与访问密钥".to_string());
    }
    let base = normalize_server_url(&cfg.server_url).map_err(|e| format!("{e:#}"))?;
    let client = build_http_client().map_err(|e| format!("{e:#}"))?;
    let resp = client
        .get(format!("{base}/api/v1/coord/devices"))
        .bearer_auth(cfg.auth_token.trim())
        .send()
        .await
        .map_err(|e| format_network_error("读取局域网设备列表失败", &base, e).to_string())?;
    if !resp.status().is_success() {
        return Err(format!("读取局域网设备列表失败 ({})", resp.status()));
    }
    let mut val: Value = resp.json().await.map_err(|e| e.to_string())?;
    if let Some(obj) = val.as_object_mut() {
        obj.insert("selfDeviceId".to_string(), json!(cfg.device_name));
        obj.insert("allowRemoteControl".to_string(), json!(cfg.allow_remote_control));
    }
    Ok(val)
}

#[tauri::command(rename_all = "camelCase")]
pub async fn lan_send_command(
    target_device_id: String,
    action: String,
    provider: Option<String>,
    account_id: Option<String>,
    target: Option<String>,
    force: Option<bool>,
) -> Result<Value, String> {
    let cfg = load_sync_config();
    if cfg.server_url.trim().is_empty() || cfg.auth_token.trim().is_empty() {
        return Err("请先在「设置 → 局域网多设备同步」配置同步服务器地址与访问密钥".to_string());
    }
    let base = normalize_server_url(&cfg.server_url).map_err(|e| format!("{e:#}"))?;
    let client = build_http_client().map_err(|e| format!("{e:#}"))?;
    let resp = client
        .post(format!("{base}/api/v1/coord/command"))
        .bearer_auth(cfg.auth_token.trim())
        .json(&json!({
            "targetDeviceId": target_device_id,
            "action": action,
            "provider": provider,
            "accountId": account_id,
            "target": target,
            "force": force.unwrap_or(false),
            "issuedBy": cfg.device_name,
        }))
        .send()
        .await
        .map_err(|e| format_network_error("发送局域网控制指令失败", &base, e).to_string())?;
    if !resp.status().is_success() {
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        return Err(format!("发送局域网控制指令失败 ({status}): {text}"));
    }
    resp.json::<Value>().await.map_err(|e| e.to_string())
}

#[tauri::command(rename_all = "camelCase")]
pub async fn lan_set_remote_control(allow: bool) -> Result<SyncConfig, String> {
    let mut cfg = load_sync_config();
    cfg.allow_remote_control = allow;
    persist_sync_config(cfg).map_err(|e| format!("{e:#}"))
}

#[cfg(desktop)]
pub const LAN_UPDATE_PROGRESS_EVENT: &str = "lan-update-progress";

pub fn resolve_lan_update_endpoint(config: &SyncConfig) -> Option<String> {
    if !config.lan_update_enabled || config.server_url.trim().is_empty() {
        return None;
    }
    let base = normalize_server_url(&config.server_url).ok()?;
    Some(format!("{base}/api/v1/updates/latest.json"))
}

#[cfg(desktop)]
#[tauri::command]
pub async fn lan_check_update(app: tauri::AppHandle) -> Result<Value, String> {
    use tauri_plugin_updater::UpdaterExt;

    let cfg = load_sync_config();
    if !cfg.lan_update_enabled {
        return Ok(json!({
            "enabled": false,
            "configured": !cfg.server_url.trim().is_empty(),
            "available": false,
            "reason": "disabled",
        }));
    }
    let Some(endpoint) = resolve_lan_update_endpoint(&cfg) else {
        return Ok(json!({
            "enabled": true,
            "configured": false,
            "available": false,
            "reason": if cfg.server_url.trim().is_empty() { "unconfigured" } else { "invalid_url" },
        }));
    };

    let token = cfg.auth_token.trim().to_string();
    let probe_client = reqwest::Client::builder()
        .timeout(Duration::from_secs(6))
        .build()
        .map_err(|e| format!("初始化局域网更新探测客户端失败: {e}"))?;
    let mut probe_req = probe_client.get(&endpoint);
    if !token.is_empty() {
        probe_req = probe_req.bearer_auth(&token);
    }
    let probe_resp = probe_req
        .send()
        .await
        .map_err(|e| format!("连接局域网更新服务器失败 ({endpoint}): {e}"))?;
    let status = probe_resp.status();
    if status == reqwest::StatusCode::NOT_FOUND || status == reqwest::StatusCode::NO_CONTENT {
        return Ok(json!({
            "enabled": true,
            "configured": true,
            "available": false,
            "reason": "no_lan_update",
            "endpoint": endpoint,
        }));
    }
    if !status.is_success() {
        return Err(format!("局域网更新清单请求失败 ({status})"));
    }

    let parsed_url =
        url::Url::parse(&endpoint).map_err(|e| format!("局域网更新地址无效 ({endpoint}): {e}"))?;
    let mut builder = app
        .updater_builder()
        .endpoints(vec![parsed_url])
        .map_err(|e| format!("设置局域网更新地址失败: {e}"))?
        .timeout(Duration::from_secs(15));
    if !token.is_empty() {
        builder = builder
            .header("Authorization", format!("Bearer {token}"))
            .map_err(|e| format!("设置局域网更新鉴权头失败: {e}"))?;
    }
    let updater = builder
        .build()
        .map_err(|e| format!("初始化局域网更新器失败: {e}"))?;

    match updater
        .check()
        .await
        .map_err(|e| format!("局域网检查更新失败: {e}"))?
    {
        Some(update) => Ok(json!({
            "enabled": true,
            "configured": true,
            "available": true,
            "version": update.version,
            "currentVersion": update.current_version,
            "body": update.body,
            "date": update.date.map(|d| d.to_string()),
            "endpoint": endpoint,
        })),
        None => Ok(json!({
            "enabled": true,
            "configured": true,
            "available": false,
            "reason": "up_to_date",
            "endpoint": endpoint,
        })),
    }
}

#[cfg(not(desktop))]
#[tauri::command]
pub async fn lan_check_update(_app: tauri::AppHandle) -> Result<Value, String> {
    Ok(json!({
        "enabled": false,
        "configured": false,
        "available": false,
        "reason": "unsupported_platform",
    }))
}

#[cfg(desktop)]
#[tauri::command]
pub async fn lan_install_update(app: tauri::AppHandle) -> Result<Value, String> {
    use tauri_plugin_updater::UpdaterExt;

    let cfg = load_sync_config();
    let endpoint = resolve_lan_update_endpoint(&cfg)
        .ok_or_else(|| "未启用或未配置局域网热更新服务器地址".to_string())?;
    let token = cfg.auth_token.trim().to_string();
    let parsed_url =
        url::Url::parse(&endpoint).map_err(|e| format!("局域网更新地址无效 ({endpoint}): {e}"))?;

    let mut builder = app
        .updater_builder()
        .endpoints(vec![parsed_url])
        .map_err(|e| format!("设置局域网更新地址失败: {e}"))?
        .timeout(Duration::from_secs(120));
    if !token.is_empty() {
        builder = builder
            .header("Authorization", format!("Bearer {token}"))
            .map_err(|e| format!("设置局域网更新鉴权头失败: {e}"))?;
    }
    let updater = builder
        .build()
        .map_err(|e| format!("初始化局域网更新器失败: {e}"))?;
    let update = updater
        .check()
        .await
        .map_err(|e| format!("局域网检查更新失败: {e}"))?
        .ok_or_else(|| "局域网暂无可安装的新版本".to_string())?;

    let version = update.version.clone();
    let app_for_progress = app.clone();
    let app_for_finish = app.clone();
    let mut started = false;

    update
        .download_and_install(
            move |chunk_length, content_length| {
                if !started {
                    started = true;
                    let _ = app_for_progress.emit(
                        LAN_UPDATE_PROGRESS_EVENT,
                        json!({
                            "event": "Started",
                            "data": { "contentLength": content_length },
                        }),
                    );
                }
                let _ = app_for_progress.emit(
                    LAN_UPDATE_PROGRESS_EVENT,
                    json!({
                        "event": "Progress",
                        "data": { "chunkLength": chunk_length },
                    }),
                );
            },
            move || {
                let _ = app_for_finish.emit(
                    LAN_UPDATE_PROGRESS_EVENT,
                    json!({ "event": "Finished" }),
                );
            },
        )
        .await
        .map_err(|e| format!("局域网下载或安装更新失败: {e}"))?;

    Ok(json!({
        "ok": true,
        "version": version,
        "source": "lan",
    }))
}

#[cfg(not(desktop))]
#[tauri::command]
pub async fn lan_install_update(_app: tauri::AppHandle) -> Result<Value, String> {
    Err("当前平台不支持局域网热更新".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;

    fn sample_codex_account(id: &str, email: &str, last_used_ts: i64, refresh: &str) -> StoredAccount {
        let mut acc = StoredAccount::new_chatgpt(
            email.to_string(),
            Some(email.to_string()),
            Some("plus".to_string()),
            None,
            "id-tok".to_string(),
            "access-tok".to_string(),
            refresh.to_string(),
            Some("acct-1".to_string()),
        );
        acc.id = id.to_string();
        acc.created_at = Utc.timestamp_opt(1_700_000_000, 0).unwrap();
        acc.last_used_at = Some(Utc.timestamp_opt(last_used_ts, 0).unwrap());
        acc
    }

    #[test]
    fn encrypt_decrypt_roundtrip_and_wrong_passphrase() {
        let bundle = SyncBundle {
            version: SYNC_BUNDLE_VERSION,
            exported_at: 1_700_000_100,
            device_name: "pc-a".to_string(),
            codex: Some(AccountsStore {
                version: 1,
                accounts: vec![sample_codex_account("c1", "a@example.com", 100, "rt1")],
                active_account_id: Some("c1".to_string()),
                masked_account_ids: vec![],
            }),
            antigravity: None,
            workbuddy: None,
            copilot: None,
            cursor: None,
            settings: Some(SettingsSyncData {
                subscription_expiry: Some(BTreeMap::from([("codex:c1".into(), "2027-01-01".into())])),
                ..Default::default()
            }),
        };

        let env = encrypt_bundle(&bundle, "super-secret-pass").unwrap();
        assert_eq!(env.v, 1);
        assert!(!env.ciphertext.contains("a@example.com"));

        let decoded = decrypt_bundle(&env, "super-secret-pass").unwrap();
        assert_eq!(decoded.device_name, "pc-a");
        assert_eq!(decoded.codex.unwrap().accounts.len(), 1);
        assert_eq!(
            decoded.settings.unwrap().subscription_expiry.unwrap().get("codex:c1").map(String::as_str),
            Some("2027-01-01")
        );

        assert!(decrypt_bundle(&env, "wrong-pass").is_err());
    }

    #[test]
    fn merge_codex_unions_accounts_and_prefers_newer_tokens() {
        let local = AccountsStore {
            version: 1,
            accounts: vec![
                sample_codex_account("c1", "shared@example.com", 100, "old-rt"),
                sample_codex_account("c2", "local@example.com", 200, "local-rt"),
            ],
            active_account_id: Some("c2".to_string()),
            masked_account_ids: vec!["c1".to_string()],
        };
        let remote = AccountsStore {
            version: 1,
            accounts: vec![
                sample_codex_account("c1", "shared@example.com", 500, "fresh-rt"),
                sample_codex_account("c3", "remote@example.com", 300, "remote-rt"),
            ],
            active_account_id: Some("c3".to_string()),
            masked_account_ids: vec![],
        };

        let merged = merge_codex_stores(&local, &remote);
        assert_eq!(merged.accounts.len(), 3);
        assert_eq!(merged.active_account_id.as_deref(), Some("c2"));
        let c1 = merged.accounts.iter().find(|a| a.id == "c1").unwrap();
        match &c1.auth_data {
            AuthData::ChatGPT { refresh_token, .. } => assert_eq!(refresh_token, "fresh-rt"),
            _ => panic!("expected ChatGPT auth"),
        }
    }

    #[test]
    fn merge_antigravity_and_workbuddy_union_correctly() {
        let ag_local = AntigravitySyncData {
            index: Some(json!({ "version": "2.0", "current_account_id": "ag1", "accounts": [] })),
            accounts: BTreeMap::from([
                ("ag1".to_string(), json!({ "id": "ag1", "email": "a@g.com", "last_used": 100 })),
            ]),
        };
        let ag_remote = AntigravitySyncData {
            index: Some(json!({ "version": "2.0", "current_account_id": "ag2", "accounts": [] })),
            accounts: BTreeMap::from([
                ("ag1".to_string(), json!({ "id": "ag1", "email": "a@g.com", "last_used": 200 })),
                ("ag2".to_string(), json!({ "id": "ag2", "email": "b@g.com", "last_used": 150 })),
                ("../escape".to_string(), json!({ "id": "../escape" })),
            ]),
        };
        let ag_merged = merge_antigravity_data(&ag_local, &ag_remote);
        assert_eq!(ag_merged.accounts.len(), 2);
        assert!(!ag_merged.accounts.contains_key("../escape"));
        assert_eq!(ag_merged.accounts["ag1"]["last_used"], 200);
        assert_eq!(ag_merged.index.unwrap()["current_account_id"], "ag1");

        let wb_local = WorkBuddySyncData {
            accounts: vec![json!({ "id": "w1", "email": "1@wb.cn", "updatedAt": 100 })],
            ..Default::default()
        };
        let wb_remote = WorkBuddySyncData {
            accounts: vec![
                json!({ "id": "w1", "email": "1@wb.cn", "updatedAt": 300 }),
                json!({ "id": "w2", "email": "2@wb.cn", "updatedAt": 200 }),
            ],
            ..Default::default()
        };
        let wb_merged = merge_workbuddy_data(&wb_local, &wb_remote);
        assert_eq!(wb_merged.accounts.len(), 2);
        assert_eq!(wb_merged.accounts[0]["updatedAt"], 300);
    }

    #[test]
    fn normalize_server_url_handles_missing_scheme_and_slashes() {
        assert_eq!(
            normalize_server_url("192.168.100.159:8787/").unwrap(),
            "http://192.168.100.159:8787"
        );
        assert_eq!(
            normalize_server_url("https://sync.lan:9443///").unwrap(),
            "https://sync.lan:9443"
        );
        assert!(normalize_server_url("").is_err());
        assert!(normalize_server_url("ftp://192.168.1.1").is_err());
    }

    #[test]
    fn missing_account_error_matches_expected_messages() {
        assert!(is_missing_account_error("Account not found: c1"));
        assert!(is_missing_account_error("找不到目标账号"));
        assert!(is_missing_account_error("未找到 Cursor 账号: x"));
        assert!(!is_missing_account_error("Codex 正在运行，请先关闭"));
    }

    #[test]
    fn resolve_lan_update_endpoint_respects_toggle_and_url() {
        let mut cfg = SyncConfig::default();
        assert_eq!(resolve_lan_update_endpoint(&cfg), None);

        cfg.server_url = "192.168.100.159:8787/".to_string();
        assert_eq!(
            resolve_lan_update_endpoint(&cfg).as_deref(),
            Some("http://192.168.100.159:8787/api/v1/updates/latest.json")
        );

        cfg.lan_update_enabled = false;
        assert_eq!(resolve_lan_update_endpoint(&cfg), None);
    }
}
