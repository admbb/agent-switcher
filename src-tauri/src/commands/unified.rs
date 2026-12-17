use std::sync::Arc;
use tauri::{AppHandle, State, Manager};
use crate::{providers::*, state::UnifiedAppState};
type Shared<'a> = State<'a, Arc<UnifiedAppState>>;

#[tauri::command]
pub async fn list_unified_accounts(state: Shared<'_>, provider: ProviderKind) -> Result<Vec<UnifiedAccount>, String> {
    state.provider(provider).list_accounts().await.map_err(|e| e.to_string())
}
#[tauri::command]
pub async fn fetch_unified_quota(app: AppHandle, state: Shared<'_>, provider: ProviderKind, account_id: String) -> Result<Vec<QuotaMetric>, String> {
    let result = state.provider(provider).fetch_quota(&account_id).await.map_err(|e| e.to_string());
    state.emit_state_synced(&app).await;
    result
}
#[tauri::command]
pub async fn refresh_provider_quotas(app: AppHandle, state: Shared<'_>, provider: ProviderKind) -> Result<Vec<UnifiedAccount>, String> {
    let accounts = match provider {
        ProviderKind::Antigravity => {
            state.antigravity.refresh_all_quotas().await.map_err(|e| e.to_string())?
        }
        ProviderKind::Codex => {
            let _guard = state.codex_lock.lock().await;
            let store = crate::auth::load_accounts().map_err(|e| e.to_string())?;
            let usages = crate::api::usage::refresh_all_usage(&store.accounts).await;
            for usage in &usages {
                state.codex.ingest_usage(usage.clone());
                #[cfg(desktop)]
                crate::tray::cache_unified_usage(usage.clone());
            }
            drop(_guard);
            state.codex.list_accounts().await.map_err(|e| e.to_string())?
        }
    };
    state.emit_state_synced(&app).await;
    Ok(accounts)
}
async fn switch_inner(app: &AppHandle, state: &UnifiedAppState, provider: ProviderKind, target_id: &str, force: bool, ag_target: Option<AntigravityTarget>) -> Result<SwitchReceipt, String> {
    let mut receipt = match (provider, ag_target) {
        (ProviderKind::Antigravity, Some(target)) => {
            state.antigravity.backup_and_switch_for_target(target_id, force, target).await.map_err(|e| e.to_string())?
        }
        _ => state.provider(provider).backup_and_switch(target_id, force).await.map_err(|e| e.to_string())?,
    };
    if receipt.pending {
        receipt.pending_switch = Some(state.pending(provider, target_id, &receipt.message).await.map_err(|e| e.to_string())?);
    } else if receipt.switched { state.record_switch(provider, target_id).await; }
    state.emit_state_synced(app).await;
    Ok(receipt)
}
#[tauri::command]
pub async fn switch_unified_account(app: AppHandle, state: Shared<'_>, provider: ProviderKind, target_id: String, force: Option<bool>, target: Option<AntigravityTarget>) -> Result<SwitchReceipt, String> {
    let _decision = state.decision_lock(provider).lock().await;
    switch_inner(&app, &state, provider, &target_id, force.unwrap_or(false), target).await
}
#[tauri::command]
pub async fn get_antigravity_target(state: Shared<'_>) -> Result<AntigravityTarget, String> {
    Ok(state.antigravity_target())
}
#[tauri::command]
pub async fn set_antigravity_target(app: AppHandle, state: Shared<'_>, target: AntigravityTarget) -> Result<AntigravityTarget, String> {
    let _decision = state.decision_lock(ProviderKind::Antigravity).lock().await;
    let saved = state.set_antigravity_target(target).await.map_err(|e| e.to_string())?;
    state.emit_state_synced(&app).await;
    Ok(saved)
}
#[tauri::command]
pub async fn get_auto_switch_config(state: Shared<'_>, provider: ProviderKind) -> Result<AutoSwitchConfig, String> { Ok(state.config(provider).await) }
#[tauri::command]
pub async fn set_auto_switch_config(app: AppHandle, state: Shared<'_>, provider: ProviderKind, config: AutoSwitchConfig) -> Result<AutoSwitchConfig, String> {
    let config = state.set_config(provider, config).await.map_err(|e| e.to_string())?;
    state.emit_state_synced(&app).await;
    Ok(config)
}
#[tauri::command]
pub async fn get_pending_switch(state: Shared<'_>, provider: ProviderKind) -> Result<Option<PendingSwitch>, String> { Ok(state.pending_switches.read().await.get(&provider).cloned()) }
#[tauri::command]
pub async fn confirm_pending_switch(app: AppHandle, state: Shared<'_>, provider: ProviderKind, force: Option<bool>) -> Result<SwitchReceipt, String> {
    let _decision = state.decision_lock(provider).lock().await;
    let pending = state.pending_switches.read().await.get(&provider).cloned().ok_or("No pending switch")?;
    switch_inner(&app, &state, provider, &pending.target_account_id, force.unwrap_or(true), None).await
}
#[tauri::command]
pub async fn dismiss_pending_switch(app: AppHandle, state: Shared<'_>, provider: ProviderKind) -> Result<(), String> {
    let _decision = state.decision_lock(provider).lock().await;
    state.pending_switches.write().await.remove(&provider);
    state.emit_state_synced(&app).await;
    Ok(())
}
#[tauri::command]
pub async fn get_synced_state(state: Shared<'_>) -> Result<StateSyncedPayload, String> { Ok(state.build_synced_payload().await) }
#[tauri::command]
pub async fn start_antigravity_oauth(app: AppHandle, state: Shared<'_>, account_id: Option<String>, gcp: Option<bool>) -> Result<UnifiedAccount, String> {
    let result = state.antigravity.start_oauth(account_id.as_deref(), gcp).await.map_err(|e| e.to_string())?;
    state.emit_state_synced(&app).await;
    Ok(result)
}
#[tauri::command]
pub async fn import_antigravity_refresh_token(app: AppHandle, state: Shared<'_>, refresh_token: String, label: Option<String>) -> Result<UnifiedAccount, String> {
    let result = state.antigravity.import_refresh_token(&refresh_token, label).await.map_err(|e| e.to_string())?;
    state.emit_state_synced(&app).await;
    Ok(result)
}
#[tauri::command]
pub async fn delete_antigravity_account(app: AppHandle, state: Shared<'_>, account_id: String) -> Result<(), String> {
    let _decision = state.decision_lock(ProviderKind::Antigravity).lock().await;
    state.antigravity.delete_account(&account_id).await.map_err(|e| e.to_string())?;
    state.pending_switches.write().await.remove(&ProviderKind::Antigravity);
    state.emit_state_synced(&app).await;
    Ok(())
}

// Desktop wrappers preserve the app-free signatures used by agent-web.
#[tauri::command]
pub async fn switch_account(app: AppHandle, account_id: String) -> Result<(), String> {
    if let Some(state) = app.try_state::<Arc<UnifiedAppState>>() {
        let _decision = state.decision_lock(ProviderKind::Codex).lock().await;
        let _guard = state.codex_lock.lock().await;
        crate::commands::account::switch_account(account_id.clone()).await?;
        state.record_switch(ProviderKind::Codex, &account_id).await;
        drop(_guard);
        state.emit_state_synced(&app).await;
        Ok(())
    } else { crate::commands::account::switch_account(account_id).await }
}
#[tauri::command]
pub async fn delete_account(app: AppHandle, account_id: String) -> Result<(), String> {
    if let Some(state) = app.try_state::<Arc<UnifiedAppState>>() {
        let _decision = state.decision_lock(ProviderKind::Codex).lock().await;
        let _guard = state.codex_lock.lock().await;
        crate::commands::account::delete_account(account_id).await?;
        state.pending_switches.write().await.remove(&ProviderKind::Codex);
        drop(_guard);
        state.emit_state_synced(&app).await;
        Ok(())
    } else { crate::commands::account::delete_account(account_id).await }
}
#[tauri::command]
pub async fn refresh_all_accounts_usage(app: AppHandle) -> Result<Vec<crate::types::UsageInfo>, String> {
    if let Some(state) = app.try_state::<Arc<UnifiedAppState>>() {
        let _guard = state.codex_lock.lock().await;
        let usages = crate::commands::usage::refresh_all_accounts_usage().await?;
        for usage in &usages {
            state.codex.ingest_usage(usage.clone());
            #[cfg(desktop)]
            crate::tray::cache_unified_usage(usage.clone());
        }
        drop(_guard);
        state.emit_state_synced(&app).await;
        Ok(usages)
    } else {
        let usages = crate::commands::usage::refresh_all_accounts_usage().await?;
        #[cfg(desktop)]
        crate::tray::ingest_usage(&app, usages.clone());
        Ok(usages)
    }
}

#[tauri::command]
pub fn antigravity_auth_profiles(state: Shared<'_>) -> Result<std::collections::HashMap<String, String>, String> {
    let accounts = state.antigravity.manager().list_full_accounts().map_err(|e| e.to_string())?;
    Ok(accounts.into_iter().map(|a| {
        let label = if a.token.is_gcp_client() {
            "企业 · GCP"
        } else if a.quota.as_ref().and_then(|q| q.subscription_tier.as_deref())
            .is_some_and(|tier| tier.to_ascii_lowercase().contains("enterprise")) {
            "企业 · 标准授权"
        } else {
            "标准授权"
        };
        (a.id, label.to_owned())
    }).collect())
}

#[tauri::command]
pub fn antigravity_oauth_settings(
    gcp: bool, action: String, client_id: Option<String>, client_secret: Option<String>,
) -> Result<String, String> {
    #[cfg(windows)]
    {
        use am_core::auth::{windows_store, OAuthClient, BUILTIN_GCP_CLIENT_KEY, BUILTIN_STANDARD_CLIENT_KEY};
        let key = if gcp { BUILTIN_GCP_CLIENT_KEY } else { BUILTIN_STANDARD_CLIENT_KEY };
        match action.as_str() {
            "save" => windows_store::save(key, client_id.as_deref().unwrap_or_default(), client_secret.as_deref().unwrap_or_default()),
            "clear" => windows_store::clear(key),
            "status" => Ok(()),
            _ => return Err("未知凭据操作".into()),
        }.map_err(|e| format!("Windows 凭据管理器：{e}"))?;
        let pair = windows_store::load(key).map_err(|e| e.to_string())?;
        if let Some((id, secret)) = pair {
            return Ok(if id.trim().is_empty() || secret.trim().is_empty() { "missing" } else { "saved" }.into());
        }
        let (_, id, secret, _) = OAuthClient::resolve_client_credentials(Some(key));
        let status = if OAuthClient::credentials(Some(key)).is_err() { "missing" }
            else if !id.is_empty() && !secret.is_empty() { "external" }
            else { "automatic" };
        Ok(status.into())
    }
    #[cfg(not(windows))]
    {
        let _ = (gcp, action, client_id, client_secret);
        Err("仅支持 Windows 凭据管理器".into())
    }
}
