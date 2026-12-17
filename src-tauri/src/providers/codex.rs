//! Codex adapter retaining the existing backup, refresh and switch command flow.
use std::collections::HashMap;
use std::sync::{Arc, RwLock};
use anyhow::{anyhow, Result};
use async_trait::async_trait;
use tokio::sync::Mutex;
use crate::types::{StoredAccount, UsageInfo};
use super::{compute_bottleneck_pct, AccountProvider, AccountStatus, ProviderKind, QuotaMetric, SwitchReceipt, UnifiedAccount};

pub struct CodexProvider {
    lock: Arc<Mutex<()>>,
    usage_cache: Arc<RwLock<HashMap<String, UsageInfo>>>,
}

impl CodexProvider {
    pub fn new(lock: Arc<Mutex<()>>) -> Self {
        Self { lock, usage_cache: Arc::new(RwLock::new(HashMap::new())) }
    }
    pub fn platform_lock(&self) -> Arc<Mutex<()>> { self.lock.clone() }
    pub fn ingest_usage(&self, usage: UsageInfo) {
        self.usage_cache.write().unwrap_or_else(|p| p.into_inner()).insert(usage.account_id.clone(), usage);
    }
    pub fn get_cached_usage(&self, account_id: &str) -> Option<UsageInfo> {
        self.usage_cache.read().unwrap_or_else(|p| p.into_inner()).get(account_id).cloned()
    }
}

#[async_trait]
impl AccountProvider for CodexProvider {
    fn kind(&self) -> ProviderKind { ProviderKind::Codex }
    async fn list_accounts(&self) -> Result<Vec<UnifiedAccount>> {
        let store = crate::auth::load_accounts()?;
        let warmup = crate::auto_warmup::load_state()?;
        Ok(store.accounts.iter().map(|account| {
            let warmed_up = warmup.ledger.get(&account.id).and_then(|e| e.last_successful_warmup_at).is_some();
            map_account(account, store.active_account_id.as_deref(), self.get_cached_usage(&account.id).as_ref(), warmed_up)
        }).collect())
    }
    async fn fetch_quota(&self, account_id: &str) -> Result<Vec<QuotaMetric>> {
        let _guard = self.lock.lock().await;
        let account = crate::auth::load_accounts()?.accounts.into_iter().find(|a| a.id == account_id)
            .ok_or_else(|| anyhow!("Account not found: {}", account_id))?;
        match crate::api::usage::get_account_usage(&account).await {
            Ok(usage) => {
                let quotas = map_usage(&usage);
                self.ingest_usage(usage);
                Ok(quotas)
            }
            Err(error) => {
                self.ingest_usage(UsageInfo::error(account_id.into(), error.to_string()));
                Err(error)
            }
        }
    }
    async fn is_client_busy(&self) -> Result<bool> {
        #[cfg(test)]
        { Ok(false) }
        #[cfg(not(test))]
        { Ok(crate::commands::process::ensure_codex_not_running().is_err()) }
    }
    async fn backup_and_switch(&self, target_id: &str, force: bool) -> Result<SwitchReceipt> {
        let _guard = self.lock.lock().await;
        let store = crate::auth::load_accounts()?;
        anyhow::ensure!(store.accounts.iter().any(|a| a.id == target_id), "Account not found: {}", target_id);
        let from_account_id = store.active_account_id;
        #[cfg(not(test))]
        let reopen_token = if force {
            crate::commands::kill_codex_processes(Some(true), Some(true)).await.map_err(|e| anyhow!(e))?.reopen_token
        } else { None };
        #[cfg(test)]
        let reopen_token: Option<String> = None;

        let switched = crate::commands::switch_account_by_id(target_id).await;
        // Restore a closed desktop even if the switch fails; reopening is best effort.
        let mut restarted_client = false;
        let mut reopen_warning = None;
        if let Some(token) = reopen_token {
            match crate::commands::reopen_closed_codex_desktop(token).await {
                Ok(()) => restarted_client = true,
                Err(error) => reopen_warning = Some(error),
            }
        }
        match switched {
            Ok(()) => Ok(SwitchReceipt {
                provider: self.kind(), from_account_id, to_account_id: target_id.into(),
                switched: true, pending: false, restarted_client,
                message: reopen_warning.map(|e| format!("Codex account switched; desktop reopen failed: {e}"))
                    .unwrap_or_else(|| "Codex account switched.".into()), pending_switch: None,
            }),
            Err(error) if !force && crate::commands::process::is_codex_running_switch_block(&error) => Ok(SwitchReceipt {
                provider: self.kind(), from_account_id, to_account_id: target_id.into(),
                switched: false, pending: true, restarted_client: false,
                message: error, pending_switch: None,
            }),
            Err(error) => Err(anyhow!(error)),
        }
    }
}

pub fn map_usage(usage: &UsageInfo) -> Vec<QuotaMetric> {
    [
        ("codex_5h", "Codex 5h", usage.primary_used_percent, usage.primary_resets_at, usage.primary_window_minutes),
        ("codex_weekly", "Codex weekly", usage.secondary_used_percent, usage.secondary_resets_at, usage.secondary_window_minutes),
    ].into_iter().filter_map(|(id, label, used, reset_at, minutes)| {
        let remaining = (100.0 - used.filter(|p| p.is_finite())?).clamp(0.0, 100.0);
        Some(QuotaMetric { id: id.into(), label: label.into(), remaining_pct: remaining, reset_at,
            window_seconds: minutes.and_then(|m| m.checked_mul(60)),
            status: if remaining <= 0.0 { Some(AccountStatus::RateLimited) } else { None },
        })
    }).collect()
}

pub fn map_account(account: &StoredAccount, active_id: Option<&str>, usage: Option<&UsageInfo>, warmed_up: bool) -> UnifiedAccount {
    let quotas = usage.map(map_usage).unwrap_or_default();
    let reason = usage.and_then(|u| u.error.clone());
    let lower = reason.as_deref().unwrap_or("").to_ascii_lowercase();
    let status = if lower.starts_with("缓存") { AccountStatus::Error } else if quotas.iter().any(|q| q.remaining_pct <= 0.0) || lower.contains("usage limit") || lower.contains("429") {
        AccountStatus::RateLimited
    } else if ["401", "expired", "invalid_grant"].iter().any(|s| lower.contains(*s)) {
        AccountStatus::Expired
    } else if reason.is_some() { AccountStatus::Error } else { AccountStatus::Ok };
    UnifiedAccount {
        id: account.id.clone(), provider: ProviderKind::Codex, name: account.name.clone(), email: account.email.clone(),
        plan_type: usage.and_then(|u| u.plan_type.clone()).or_else(|| account.plan_type.clone()),
        is_active: active_id == Some(account.id.as_str()), status, status_reason: reason,
        bottleneck_pct: compute_bottleneck_pct(&quotas), quotas, warmed_up,
        last_used_at: account.last_used_at.map(|t| t.timestamp()), created_at: Some(account.created_at.timestamp()),
        auth_mode: Some(account.auth_mode.clone()),
        subscription_expires_at: crate::subscription_expiry::get_custom_subscription_expiry(
            "codex",
            &account.id,
        )
        .or_else(|| account.subscription_expires_at.map(|t| t.to_rfc3339())),
        active_hosts: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_map_remaining_reset_and_duration() {
        let mut usage = UsageInfo::error("a".into(), "unused".into());
        usage.error = None;
        usage.primary_used_percent = Some(25.0);
        usage.primary_resets_at = Some(1234);
        usage.primary_window_minutes = Some(300);
        usage.secondary_used_percent = Some(110.0);
        usage.secondary_window_minutes = Some(10080);
        let metrics = map_usage(&usage);
        assert_eq!(metrics[0].id, "codex_5h");
        assert_eq!(metrics[0].remaining_pct, 75.0);
        assert_eq!(metrics[0].reset_at, Some(1234));
        assert_eq!(metrics[0].window_seconds, Some(18000));
        assert_eq!(metrics[1].window_seconds, Some(604800));
        assert_eq!(metrics[1].status, Some(AccountStatus::RateLimited));
        assert_eq!(compute_bottleneck_pct(&metrics), Some(0.0));
        usage.primary_used_percent = Some(f64::NAN);
        assert_eq!(map_usage(&usage).len(), 1);
    }

    #[test]
    fn status_active_and_warmup_mapping() {
        let account = StoredAccount::new_api_key("Example".into(), "test-key".into());
        for (error, expected) in [("429 usage limit", AccountStatus::RateLimited), ("401", AccountStatus::Expired), ("invalid_grant", AccountStatus::Expired), ("expired", AccountStatus::Expired), ("network", AccountStatus::Error)] {
            let usage = UsageInfo::error(account.id.clone(), error.into());
            let mapped = map_account(&account, Some(&account.id), Some(&usage), true);
            assert_eq!(mapped.status, expected);
            assert!(mapped.is_active && mapped.warmed_up);
        }
        let mapped = map_account(&account, None, None, false);
        assert_eq!(mapped.status, AccountStatus::Ok);
        assert_eq!(mapped.bottleneck_pct, None);
        assert!(!mapped.warmed_up);
    }

    #[test]
    fn cache_is_updated_by_account_id() {
        let provider = CodexProvider::new(Arc::new(Mutex::new(())));
        assert!(provider.get_cached_usage("a").is_none());
        provider.ingest_usage(UsageInfo::error("a".into(), "401".into()));
        provider.ingest_usage(UsageInfo::error("a".into(), "429".into()));
        assert_eq!(provider.get_cached_usage("a").unwrap().error.as_deref(), Some("429"));
    }
}
