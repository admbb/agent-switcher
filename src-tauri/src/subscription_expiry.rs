//! Unified per-account subscription expiry storage across Codex, Antigravity, and WorkBuddy.
//!
//! Stores optional user-defined or synchronized ISO-8601 expiry timestamps in
//! `~/.agent-switcher/subscription-expiry.json`, keyed by `"{provider}:{account_id}"`.

use std::collections::HashMap;
use std::path::PathBuf;

const SUBSCRIPTION_EXPIRY_FILE: &str = "subscription-expiry.json";

fn expiry_store_path() -> anyhow::Result<PathBuf> {
    Ok(crate::auth::get_config_dir()?.join(SUBSCRIPTION_EXPIRY_FILE))
}

pub fn make_key(provider: &str, account_id: &str) -> String {
    format!("{}:{}", provider.trim().to_ascii_lowercase(), account_id.trim())
}

pub fn load_all_subscription_expiries() -> HashMap<String, String> {
    let Ok(path) = expiry_store_path() else {
        return HashMap::new();
    };
    let Ok(bytes) = std::fs::read(&path) else {
        return HashMap::new();
    };
    serde_json::from_slice(&bytes).unwrap_or_default()
}

pub fn get_custom_subscription_expiry(provider: &str, account_id: &str) -> Option<String> {
    let map = load_all_subscription_expiries();
    map.get(&make_key(provider, account_id))
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

pub fn set_custom_subscription_expiry(
    provider: &str,
    account_id: &str,
    expires_at: Option<String>,
) -> anyhow::Result<HashMap<String, String>> {
    let path = expiry_store_path()?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let mut map = load_all_subscription_expiries();
    let key = make_key(provider, account_id);
    match expires_at.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()) {
        Some(value) => {
            map.insert(key, value);
        }
        None => {
            map.remove(&key);
        }
    }
    crate::auth::switcher::atomic_write_auth(&path, &serde_json::to_vec_pretty(&map)?)?;
    Ok(map)
}

#[tauri::command]
pub fn get_subscription_expiries() -> HashMap<String, String> {
    load_all_subscription_expiries()
}

#[tauri::command(rename_all = "camelCase")]
pub async fn set_subscription_expiry(
    app: tauri::AppHandle,
    state: tauri::State<'_, std::sync::Arc<crate::state::UnifiedAppState>>,
    provider: String,
    account_id: String,
    expires_at: Option<String>,
) -> Result<HashMap<String, String>, String> {
    let updated = set_custom_subscription_expiry(&provider, &account_id, expires_at)
        .map_err(|e| e.to_string())?;
    state.emit_state_synced(&app).await;
    Ok(updated)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn make_key_normalizes_provider_and_trims() {
        assert_eq!(make_key("Antigravity ", " acc-1 "), "antigravity:acc-1");
        assert_eq!(make_key("CODEX", "u1"), "codex:u1");
        assert_eq!(make_key("workbuddy", "wb-9"), "workbuddy:wb-9");
    }
}
