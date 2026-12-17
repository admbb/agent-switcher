//! Thin adapter over the unmodified Antigravity account and switching flows.
use std::sync::{Arc, RwLock};
use anyhow::Result;
use async_trait::async_trait;
use tokio::sync::Mutex;
use am_core::{Account, ActiveHostStatus, AntigravityManager, QuotaBucket, QuotaSummary};
use super::{
    compute_bottleneck_pct, AccountProvider, AccountStatus, AntigravityTarget, ProviderKind,
    QuotaMetric, SwitchReceipt, UnifiedAccount,
};

const FIVE_HOUR_SECS: i64 = 5 * 3600;
const WEEKLY_SECS: i64 = 7 * 86_400;

pub struct AntigravityProvider {
    manager: AntigravityManager,
    lock: Arc<Mutex<()>>,
    active_target: Arc<RwLock<AntigravityTarget>>,
}

impl AntigravityProvider {
    pub fn new(lock: Arc<Mutex<()>>) -> Result<Self> {
        Self::with_target(lock, AntigravityTarget::default())
    }

    pub fn with_target(lock: Arc<Mutex<()>>, initial_target: AntigravityTarget) -> Result<Self> {
        Ok(Self {
            manager: AntigravityManager::new()?,
            lock,
            active_target: Arc::new(RwLock::new(initial_target)),
        })
    }

    pub fn manager(&self) -> &AntigravityManager {
        &self.manager
    }

    pub fn platform_lock(&self) -> Arc<Mutex<()>> {
        self.lock.clone()
    }

    pub fn target(&self) -> AntigravityTarget {
        *self.active_target.read().unwrap_or_else(|p| p.into_inner())
    }

    pub fn set_target(&self, target: AntigravityTarget) {
        *self.active_target.write().unwrap_or_else(|p| p.into_inner()) = target;
    }

    pub fn map_account(acc: &Account, active_hosts: &ActiveHostStatus) -> UnifiedAccount {
        map_account_for_target(acc, active_hosts, AntigravityTarget::Antigravity)
    }

    pub fn map_account_for_target(
        acc: &Account,
        active_hosts: &ActiveHostStatus,
        target: AntigravityTarget,
    ) -> UnifiedAccount {
        map_account_for_target(acc, active_hosts, target)
    }

    pub fn map_quota_summary(quota: &QuotaSummary) -> Vec<QuotaMetric> {
        map_quota_summary(quota)
    }

    pub async fn renew_due_accounts(&self) -> Result<()> {
        let now = chrono::Utc::now().timestamp();
        for account in self.manager.list_full_accounts()? {
            if account.is_restricted() || account.token.usable_at(now + 300) {
                continue;
            }
            let Ok(_guard) = self.lock.try_lock() else { break; };
            // Background checks must never open a login window.
            let _ = self.manager.renew_due_account(&account.id).await;
        }
        Ok(())
    }

    pub async fn start_oauth(&self, account_id: Option<&str>, gcp: Option<bool>) -> Result<UnifiedAccount> {
        let _guard = self.lock.lock().await;
        let account = self
            .manager
            .authorize_selected(account_id, gcp, |url| {
                let _ = webbrowser::open(url);
            })
            .await?;
        let target = self.target();
        Ok(map_account_for_target(
            &account,
            &self.manager.get_active_hosts(),
            target,
        ))
    }

    pub async fn import_refresh_token(
        &self,
        refresh_token: &str,
        label: Option<String>,
    ) -> Result<UnifiedAccount> {
        let _guard = self.lock.lock().await;
        // The native API persists tags; use it rather than altering upstream storage.
        let tags = label
            .into_iter()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect();
        let account = self
            .manager
            .add_account_by_token(refresh_token, tags)
            .await?;
        let target = self.target();
        Ok(map_account_for_target(
            &account,
            &self.manager.get_active_hosts(),
            target,
        ))
    }

    pub async fn delete_account(&self, account_id: &str) -> Result<()> {
        let _guard = self.lock.lock().await;
        self.manager.delete_account(account_id)?;
        Ok(())
    }

    pub async fn refresh_all_quotas(&self) -> Result<Vec<UnifiedAccount>> {
        let _guard = self.lock.lock().await;
        // am-core persists quota updates and permanent restrictions; transient
        // failures retain the last known quota in the returned account snapshot.
        self.manager.refresh_all_quotas().await?;
        self.list_accounts().await
    }

    pub async fn backup_and_switch_for_target(
        &self,
        target_id: &str,
        force: bool,
        target: AntigravityTarget,
    ) -> Result<SwitchReceipt> {
        let _guard = self.lock.lock().await;
        let manager = self.manager.clone();
        let (hosts, accounts) = tokio::task::spawn_blocking(move || -> Result<_> {
            Ok((manager.get_active_hosts(), manager.list_full_accounts()?))
        })
        .await??;
        anyhow::ensure!(accounts.iter().any(|a| a.id == target_id), "找不到目标账号");
        let from_account_id = accounts
            .iter()
            .find(|a| is_active_for_target(a, &hosts, target))
            .map(|a| a.id.clone());

        if target == AntigravityTarget::Cli {
            self.manager
                .switch_account_with_refresh(target_id, am_core::TargetHost::Agy, false)
                .await?;
            return Ok(SwitchReceipt {
                provider: self.kind(),
                from_account_id,
                to_account_id: target_id.into(),
                switched: true,
                pending: false,
                restarted_client: false,
                message: "Antigravity CLI (agy) account switched.".into(),
                pending_switch: None,
            });
        }

        let busy = hosts.ide_running || hosts.app_running;
        let pending = !force && busy;
        let mut restarted_client = false;
        if !pending {
            let sys_manager = self.manager.clone();
            let sys =
                tokio::task::spawn_blocking(move || sys_manager.get_system_info("")).await?;
            let targets = select_switch_targets(&sys, &hosts);
            let mut succeeded = 0usize;
            let mut last_err: Option<anyhow::Error> = None;
            for host_target in &targets {
                let target_restart = force
                    && match host_target {
                        am_core::TargetHost::Ide => hosts.ide_running,
                        am_core::TargetHost::App => hosts.app_running,
                        _ => false,
                    };
                match self
                    .manager
                    .switch_account_with_refresh(target_id, *host_target, target_restart)
                    .await
                {
                    Ok(_) => {
                        succeeded += 1;
                        if target_restart {
                            restarted_client = true;
                        }
                    }
                    Err(err) => last_err = Some(err),
                }
            }
            if succeeded == 0 {
                if let Some(err) = last_err {
                    return Err(err);
                }
            }
        }
        Ok(SwitchReceipt {
            provider: self.kind(),
            from_account_id,
            to_account_id: target_id.into(),
            switched: !pending,
            pending,
            restarted_client,
            message: if pending {
                "Antigravity is running; switch deferred until the client is idle."
            } else {
                "Antigravity account switched."
            }
            .into(),
            pending_switch: None,
        })
    }
}

#[async_trait]
impl AccountProvider for AntigravityProvider {
    fn kind(&self) -> ProviderKind {
        ProviderKind::Antigravity
    }

    async fn list_accounts(&self) -> Result<Vec<UnifiedAccount>> {
        let manager = self.manager.clone();
        let target = self.target();
        tokio::task::spawn_blocking(move || {
            let accounts = manager.list_full_accounts()?;
            let hosts = manager.get_active_hosts();
            Ok(accounts
                .iter()
                .map(|a| map_account_for_target(a, &hosts, target))
                .collect())
        })
        .await?
    }

    async fn fetch_quota(&self, account_id: &str) -> Result<Vec<QuotaMetric>> {
        let _guard = self.lock.lock().await;
        Ok(map_quota_summary(
            &self.manager.refresh_account_quota(account_id).await?,
        ))
    }

    async fn is_client_busy(&self) -> Result<bool> {
        if self.target() == AntigravityTarget::Cli {
            return Ok(false);
        }
        let manager = self.manager.clone();
        let hosts = tokio::task::spawn_blocking(move || manager.get_active_hosts()).await?;
        Ok(hosts.ide_running || hosts.app_running)
    }

    async fn backup_and_switch(&self, target_id: &str, force: bool) -> Result<SwitchReceipt> {
        let target = self.target();
        self.backup_and_switch_for_target(target_id, force, target)
            .await
    }
}

fn active_targets_for_account(acc: &Account, hosts: &ActiveHostStatus) -> Vec<AntigravityTarget> {
    let mut active = Vec::new();
    let app_or_ide = [&hosts.ide_account, &hosts.app_account]
        .into_iter()
        .flatten()
        .any(|email| email.eq_ignore_ascii_case(&acc.email));
    if app_or_ide {
        active.push(AntigravityTarget::Antigravity);
    }
    let cli = hosts
        .agy_account
        .as_deref()
        .is_some_and(|email| email.eq_ignore_ascii_case(&acc.email));
    if cli {
        active.push(AntigravityTarget::Cli);
    }
    active
}

fn is_active_for_target(
    acc: &Account,
    hosts: &ActiveHostStatus,
    target: AntigravityTarget,
) -> bool {
    active_targets_for_account(acc, hosts).contains(&target)
}

pub(crate) fn select_switch_targets(
    sys: &am_core::SystemInfo,
    hosts: &ActiveHostStatus,
) -> Vec<am_core::TargetHost> {
    let mut targets = Vec::new();
    if hosts.ide_running || sys.ide_installed {
        targets.push(am_core::TargetHost::Ide);
    }
    if hosts.app_running || sys.app_installed {
        targets.push(am_core::TargetHost::App);
    }
    if targets.is_empty() {
        if hosts.agy_running || sys.cli_installed {
            targets.push(am_core::TargetHost::Agy);
        }
        if hosts.plugin_running || sys.plugin_installed {
            targets.push(am_core::TargetHost::Plugin);
        }
    }
    if targets.is_empty() {
        targets.push(am_core::TargetHost::Ide);
    }
    targets
}

pub fn map_account(acc: &Account, active_hosts: &ActiveHostStatus) -> UnifiedAccount {
    map_account_for_target(acc, active_hosts, AntigravityTarget::Antigravity)
}

pub fn map_account_for_target(
    acc: &Account,
    active_hosts: &ActiveHostStatus,
    target: AntigravityTarget,
) -> UnifiedAccount {
    let quotas = acc.quota.as_ref().map(map_quota_summary).unwrap_or_default();
    let bottleneck_pct = compute_bottleneck_pct(&quotas);
    let reason = acc.restriction_reason();
    let lower = reason.as_deref().unwrap_or("").to_ascii_lowercase();
    let status = if acc.banned
        || acc
            .quota
            .as_ref()
            .and_then(|q| q.is_forbidden)
            .unwrap_or(false)
    {
        AccountStatus::Forbidden
    } else if acc.disabled
        && ["invalid_grant", "revoked", "expired"]
            .iter()
            .any(|s| lower.contains(*s))
    {
        AccountStatus::Expired
    } else if lower.contains("429")
        || lower.contains("rate")
        || bottleneck_pct.is_some_and(|p| p <= 0.0)
    {
        AccountStatus::RateLimited
    } else if acc.is_restricted() {
        AccountStatus::Error
    } else {
        AccountStatus::Ok
    };
    let hosts_vec = active_targets_for_account(acc, active_hosts);
    let is_active = hosts_vec.contains(&target);
    UnifiedAccount {
        id: acc.id.clone(),
        provider: ProviderKind::Antigravity,
        name: acc
            .name
            .clone()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| acc.email.clone()),
        email: Some(acc.email.clone()),
        plan_type: acc
            .quota
            .as_ref()
            .and_then(|q| q.subscription_tier.clone()),
        is_active,
        status,
        status_reason: reason,
        bottleneck_pct,
        quotas,
        warmed_up: (acc.quota.is_some() && !acc.is_restricted()) || acc.last_used.is_some(),
        last_used_at: acc.last_used,
        created_at: acc.created_at,
        auth_mode: None,
        subscription_expires_at: crate::subscription_expiry::get_custom_subscription_expiry(
            "antigravity",
            &acc.id,
        ),
        active_hosts: Some(hosts_vec),
    }
}

fn parse_reset(value: Option<&str>) -> Option<i64> {
    value
        .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
        .map(|t| t.timestamp())
}

fn find_bucket<'a>(buckets: &'a [QuotaBucket], is_5h: bool) -> Option<&'a QuotaBucket> {
    if is_5h {
        buckets.iter().find(|b| {
            let w = b.window.as_deref().unwrap_or("").to_ascii_lowercase();
            let id = b.bucket_id.as_deref().unwrap_or("").to_ascii_lowercase();
            w == "5h" || id.ends_with("-5h") || id.contains("5h")
        })
    } else {
        buckets.iter().find(|b| {
            let w = b.window.as_deref().unwrap_or("").to_ascii_lowercase();
            let id = b.bucket_id.as_deref().unwrap_or("").to_ascii_lowercase();
            w == "weekly" || w == "7d" || id.ends_with("-weekly") || id.contains("weekly")
        })
    }
}

fn metric_from_bucket(
    bucket: &QuotaBucket,
    id: &str,
    label: &str,
    window_seconds: i64,
    status: Option<AccountStatus>,
) -> QuotaMetric {
    let pct = bucket
        .remaining_fraction
        .filter(|v| v.is_finite())
        .map(|f| (f * 100.0).clamp(0.0, 100.0))
        .unwrap_or(100.0);
    QuotaMetric {
        id: id.into(),
        label: label.into(),
        remaining_pct: pct,
        reset_at: parse_reset(bucket.reset_time.as_deref()),
        window_seconds: Some(window_seconds),
        status: status.or_else(|| (pct <= 0.0).then_some(AccountStatus::RateLimited)),
    }
}

/// Maps upstream Antigravity `QuotaSummary` into original pool/window metrics:
/// - Gemini: separate `gemini_5h` ("Gemini 5h") and `gemini_weekly` ("Gemini Weekly")
/// - Claude / GPT (3P): separate `claude_gpt_5h` ("Claude / GPT 5h") and `claude_gpt_weekly` ("Claude / GPT Weekly")
pub fn map_quota_summary(quota: &QuotaSummary) -> Vec<QuotaMetric> {
    let status = if quota.is_forbidden == Some(true) {
        Some(AccountStatus::Forbidden)
    } else {
        None
    };
    let now = chrono::Utc::now().timestamp();
    let mut metrics = Vec::new();

    if let Some(groups) = quota.quota_groups.as_deref().filter(|g| !g.is_empty()) {
        // 1. Gemini Models (5h + Weekly)
        if let Some(gemini_group) = groups.iter().find(|g| {
            let name = g.display_name.as_deref().unwrap_or("").to_lowercase();
            let desc = g.description.as_deref().unwrap_or("").to_lowercase();
            (name.contains("gemini") || desc.contains("gemini")) && !name.contains("argon")
        }) {
            if !gemini_group.buckets.is_empty() {
                let b5 = find_bucket(&gemini_group.buckets, true);
                let b7 = find_bucket(&gemini_group.buckets, false);
                if let Some(b) = b5 {
                    metrics.push(metric_from_bucket(
                        b,
                        "gemini_5h",
                        "Gemini 5h",
                        FIVE_HOUR_SECS,
                        status,
                    ));
                }
                if let Some(b) = b7 {
                    metrics.push(metric_from_bucket(
                        b,
                        "gemini_weekly",
                        "Gemini Weekly",
                        WEEKLY_SECS,
                        status,
                    ));
                }
                if b5.is_none() && b7.is_none() {
                    let first = &gemini_group.buckets[0];
                    let is_long = parse_reset(first.reset_time.as_deref())
                        .is_some_and(|ts| ts - now > 86_400);
                    if is_long {
                        metrics.push(metric_from_bucket(
                            first,
                            "gemini_weekly",
                            "Gemini Weekly",
                            WEEKLY_SECS,
                            status,
                        ));
                    } else {
                        metrics.push(metric_from_bucket(
                            first,
                            "gemini_5h",
                            "Gemini 5h",
                            FIVE_HOUR_SECS,
                            status,
                        ));
                    }
                }
            }
        }

        // 2. Claude / GPT (3P) group (5h + Weekly)
        if let Some(claude_group) = groups.iter().find(|g| {
            let name = g.display_name.as_deref().unwrap_or("").to_lowercase();
            let desc = g.description.as_deref().unwrap_or("").to_lowercase();
            name.contains("claude")
                || desc.contains("claude")
                || name.contains("3p")
                || desc.contains("3p")
                || name.contains("gpt")
                || desc.contains("gpt")
        }) {
            if !claude_group.buckets.is_empty() {
                let b5 = find_bucket(&claude_group.buckets, true);
                let b7 = find_bucket(&claude_group.buckets, false);
                if let Some(b) = b5 {
                    metrics.push(metric_from_bucket(
                        b,
                        "claude_gpt_5h",
                        "Claude / GPT 5h",
                        FIVE_HOUR_SECS,
                        status,
                    ));
                }
                if let Some(b) = b7 {
                    metrics.push(metric_from_bucket(
                        b,
                        "claude_gpt_weekly",
                        "Claude / GPT Weekly",
                        WEEKLY_SECS,
                        status,
                    ));
                }
                if b5.is_none() && b7.is_none() {
                    let first = &claude_group.buckets[0];
                    let is_long = parse_reset(first.reset_time.as_deref())
                        .is_some_and(|ts| ts - now > 86_400);
                    if is_long {
                        metrics.push(metric_from_bucket(
                            first,
                            "claude_gpt_weekly",
                            "Claude / GPT Weekly",
                            WEEKLY_SECS,
                            status,
                        ));
                    } else {
                        metrics.push(metric_from_bucket(
                            first,
                            "claude_gpt_5h",
                            "Claude / GPT 5h",
                            FIVE_HOUR_SECS,
                            status,
                        ));
                    }
                }
            }
        }

        if !metrics.is_empty() {
            return metrics;
        }
    }

    // Legacy fallback when authoritative quota_groups are absent:
    // derive Gemini (5h/weekly) and Claude / GPT (5h/weekly) from models + summary percentages.
    let active_models: Vec<_> = quota
        .models
        .iter()
        .filter(|m| !m.name.to_ascii_lowercase().contains("disabled"))
        .collect();

    let gemini_models: Vec<_> = active_models
        .iter()
        .copied()
        .filter(|m| m.name.to_ascii_lowercase().contains("gemini"))
        .collect();
    if let Some(gemini_pct) = quota.calculate_gemini_percentage().filter(|p| p.is_finite()) {
        let m5h = gemini_models.iter().find(|m| {
            parse_reset(m.reset_time.as_deref())
                .is_some_and(|ts| ts > now && ts - now <= 86_400)
        });
        let m7d = gemini_models
            .iter()
            .find(|m| parse_reset(m.reset_time.as_deref()).is_some_and(|ts| ts - now > 86_400));
        if let Some(m) = m5h {
            metrics.push(QuotaMetric {
                id: "gemini_5h".into(),
                label: "Gemini 5h".into(),
                remaining_pct: m.percentage.clamp(0.0, 100.0),
                reset_at: parse_reset(m.reset_time.as_deref()),
                window_seconds: Some(FIVE_HOUR_SECS),
                status,
            });
        }
        if let Some(m) = m7d {
            metrics.push(QuotaMetric {
                id: "gemini_weekly".into(),
                label: "Gemini Weekly".into(),
                remaining_pct: m.percentage.clamp(0.0, 100.0),
                reset_at: parse_reset(m.reset_time.as_deref()),
                window_seconds: Some(WEEKLY_SECS),
                status,
            });
        }
        if m5h.is_none() && m7d.is_none() {
            let earliest = gemini_models
                .iter()
                .filter_map(|m| parse_reset(m.reset_time.as_deref()))
                .min();
            metrics.push(QuotaMetric {
                id: "gemini_5h".into(),
                label: "Gemini".into(),
                remaining_pct: gemini_pct.clamp(0.0, 100.0),
                reset_at: earliest,
                window_seconds: None,
                status,
            });
        }
    }

    let claude_models: Vec<_> = active_models
        .iter()
        .copied()
        .filter(|m| {
            let lower = m.name.to_ascii_lowercase();
            lower.contains("claude") || lower.contains("gpt")
        })
        .collect();
    if let Some(claude_pct) = quota.calculate_claude_percentage().filter(|p| p.is_finite()) {
        let m5h = claude_models.iter().find(|m| {
            parse_reset(m.reset_time.as_deref())
                .is_some_and(|ts| ts > now && ts - now <= 86_400)
        });
        let m7d = claude_models
            .iter()
            .find(|m| parse_reset(m.reset_time.as_deref()).is_some_and(|ts| ts - now > 86_400));
        if let Some(m) = m5h {
            metrics.push(QuotaMetric {
                id: "claude_gpt_5h".into(),
                label: "Claude / GPT 5h".into(),
                remaining_pct: m.percentage.clamp(0.0, 100.0),
                reset_at: parse_reset(m.reset_time.as_deref()),
                window_seconds: Some(FIVE_HOUR_SECS),
                status,
            });
        }
        if let Some(m) = m7d {
            metrics.push(QuotaMetric {
                id: "claude_gpt_weekly".into(),
                label: "Claude / GPT Weekly".into(),
                remaining_pct: m.percentage.clamp(0.0, 100.0),
                reset_at: parse_reset(m.reset_time.as_deref()),
                window_seconds: Some(WEEKLY_SECS),
                status,
            });
        }
        if m5h.is_none() && m7d.is_none() {
            let earliest = claude_models
                .iter()
                .filter_map(|m| parse_reset(m.reset_time.as_deref()))
                .min();
            metrics.push(QuotaMetric {
                id: "claude_gpt_5h".into(),
                label: "Claude / GPT".into(),
                remaining_pct: claude_pct.clamp(0.0, 100.0),
                reset_at: earliest,
                window_seconds: None,
                status,
            });
        }
    }

    if metrics.is_empty() {
        metrics.extend(
            quota
                .models
                .iter()
                .filter(|m| m.percentage.is_finite())
                .map(|m| QuotaMetric {
                    id: m.name.clone(),
                    label: m.display_name.clone().unwrap_or_else(|| m.name.clone()),
                    remaining_pct: m.percentage.clamp(0.0, 100.0),
                    reset_at: parse_reset(m.reset_time.as_deref()),
                    window_seconds: None,
                    status,
                }),
        );
    }
    metrics
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn account_status_precedence_and_active_hosts_by_target() {
        let mut acc: Account = serde_json::from_value(json!({
            "id": "a",
            "email": "USER@example.com",
            "name": " ",
            "token": {"access_token": "test", "refresh_token": "test"}
        }))
        .unwrap();
        let hosts = ActiveHostStatus {
            ide_account: Some("user@example.com".into()),
            agy_account: Some("other@example.com".into()),
            ..Default::default()
        };
        let mapped_ag = map_account_for_target(&acc, &hosts, AntigravityTarget::Antigravity);
        assert!(mapped_ag.is_active);
        assert_eq!(mapped_ag.active_hosts, Some(vec![AntigravityTarget::Antigravity]));
        assert_eq!(mapped_ag.name, acc.email);
        assert!(!mapped_ag.warmed_up);

        let mapped_cli = map_account_for_target(&acc, &hosts, AntigravityTarget::Cli);
        assert!(!mapped_cli.is_active);

        let cli_hosts = ActiveHostStatus {
            agy_account: Some("user@example.com".into()),
            ..Default::default()
        };
        let mapped_cli_active = map_account_for_target(&acc, &cli_hosts, AntigravityTarget::Cli);
        assert!(mapped_cli_active.is_active);
        assert_eq!(mapped_cli_active.active_hosts, Some(vec![AntigravityTarget::Cli]));

        acc.disabled = true;
        for (reason, status) in [
            ("invalid_grant", AccountStatus::Expired),
            ("429 rate limit", AccountStatus::RateLimited),
            ("unknown", AccountStatus::Error),
        ] {
            acc.disabled_reason = Some(reason.into());
            assert_eq!(map_account(&acc, &hosts).status, status);
        }
        acc.banned = true;
        assert_eq!(map_account(&acc, &hosts).status, AccountStatus::Forbidden);
    }

    #[test]
    fn quota_groups_emit_separate_gemini_and_claude_gpt_5h_and_weekly_metrics() {
        let quota: QuotaSummary = serde_json::from_value(json!({
            "gemini_percentage": 80,
            "claude_percentage": 60,
            "quota_groups": [
                {
                    "displayName": "Gemini Models",
                    "description": "Models within this group: Gemini 4 Neon, Gemini 4 Argon",
                    "buckets": [
                        { "bucketId": "gemini-weekly", "window": "weekly", "remainingFraction": 0.87, "resetTime": "2026-12-22T00:00:00Z" },
                        { "bucketId": "gemini-5h", "window": "5h", "remainingFraction": 0.94, "resetTime": "2026-12-16T12:00:00Z" }
                    ]
                },
                {
                    "displayName": "Claude and GPT models",
                    "buckets": [
                        { "bucketId": "3p-5h", "window": "5h", "remainingFraction": 0.60, "resetTime": "2026-12-16T11:00:00Z" },
                        { "bucketId": "3p-weekly", "window": "weekly", "remainingFraction": 0.75, "resetTime": "2026-12-21T00:00:00Z" }
                    ]
                }
            ]
        }))
        .unwrap();
        let metrics = map_quota_summary(&quota);
        assert_eq!(metrics.len(), 4);
        assert_eq!(metrics[0].id, "gemini_5h");
        assert_eq!(metrics[0].label, "Gemini 5h");
        assert!((metrics[0].remaining_pct - 94.0).abs() < 1e-6);
        assert_eq!(metrics[0].window_seconds, Some(FIVE_HOUR_SECS));

        assert_eq!(metrics[1].id, "gemini_weekly");
        assert_eq!(metrics[1].label, "Gemini Weekly");
        assert!((metrics[1].remaining_pct - 87.0).abs() < 1e-6);
        assert_eq!(metrics[1].window_seconds, Some(WEEKLY_SECS));

        assert_eq!(metrics[2].id, "claude_gpt_5h");
        assert_eq!(metrics[2].label, "Claude / GPT 5h");
        assert!((metrics[2].remaining_pct - 60.0).abs() < 1e-6);

        assert_eq!(metrics[3].id, "claude_gpt_weekly");
        assert_eq!(metrics[3].label, "Claude / GPT Weekly");
        assert!((metrics[3].remaining_pct - 75.0).abs() < 1e-6);

        assert_eq!(compute_bottleneck_pct(&metrics), Some(60.0));
    }

    #[test]
    fn zero_pct_pool_marks_metric_and_account_rate_limited() {
        let acc: Account = serde_json::from_value(json!({
            "id": "z",
            "email": "zero@example.com",
            "token": {"access_token": "t", "refresh_token": "r"},
            "quota": {
                "quota_groups": [
                    {
                        "displayName": "Gemini Models",
                        "buckets": [
                            { "bucketId": "gemini-5h", "window": "5h", "remainingFraction": 0.90 }
                        ]
                    },
                    {
                        "displayName": "Claude and GPT models",
                        "buckets": [
                            { "bucketId": "3p-5h", "window": "5h", "remainingFraction": 0.0 }
                        ]
                    }
                ]
            }
        }))
        .unwrap();
        let mapped = map_account(&acc, &ActiveHostStatus::default());
        assert_eq!(mapped.status, AccountStatus::RateLimited);
        assert_eq!(mapped.bottleneck_pct, Some(0.0));
        assert_eq!(mapped.quotas[0].status, None);
        assert_eq!(mapped.quotas[1].status, Some(AccountStatus::RateLimited));
    }

    #[test]
    fn unknown_models_fall_back_and_clamp() {
        let quota: QuotaSummary = serde_json::from_value(json!({
            "models": [{"name": "other", "percentage": 120, "reset_time": "invalid"}]
        }))
        .unwrap();
        let metrics = map_quota_summary(&quota);
        assert_eq!(metrics[0].id, "other");
        assert_eq!(metrics[0].remaining_pct, 100.0);
        assert_eq!(metrics[0].reset_at, None);
    }

    #[test]
    fn select_switch_targets_respects_single_client_installs() {
        let base_sys = || am_core::SystemInfo {
            app_version: String::new(),
            platform: "windows".into(),
            am_cli_path: None,
            am_in_path: false,
            db_size_bytes: 0,
            db_size_formatted: String::new(),
            total_logged_requests: 0,
            memory_usage_mb: 0.0,
            config_path: String::new(),
            app_installed: false,
            app_path: String::new(),
            app_live: false,
            ide_installed: false,
            ide_path: String::new(),
            ide_live: false,
            plugin_installed: false,
            plugin_path: String::new(),
            plugin_live: false,
            cli_installed: false,
            cli_path: String::new(),
            cli_live: false,
        };
        let mut ide_only = base_sys();
        ide_only.ide_installed = true;
        assert_eq!(
            select_switch_targets(&ide_only, &ActiveHostStatus::default()),
            vec![am_core::TargetHost::Ide]
        );
        let mut app_only = base_sys();
        app_only.app_installed = true;
        assert_eq!(
            select_switch_targets(&app_only, &ActiveHostStatus::default()),
            vec![am_core::TargetHost::App]
        );
        let mut both = base_sys();
        both.ide_installed = true;
        both.app_installed = true;
        assert_eq!(
            select_switch_targets(&both, &ActiveHostStatus::default()),
            vec![am_core::TargetHost::Ide, am_core::TargetHost::App]
        );
    }
}
