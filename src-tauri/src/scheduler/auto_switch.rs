use std::collections::HashMap;
use crate::{providers::*, state::UnifiedAppState};

pub fn is_hard_switch_trigger(account: &UnifiedAccount, passive: Option<&str>) -> bool {
    if account.provider == ProviderKind::Codex
        && passive.is_some_and(|s| super::poller::detect_codex_usage_limit_in_log(s).is_some())
    {
        return true;
    }
    if matches!(
        account.status,
        AccountStatus::RateLimited | AccountStatus::Expired | AccountStatus::Forbidden
    ) {
        return true;
    }
    account.provider == ProviderKind::Codex
        && account
            .quotas
            .iter()
            .any(|q| (q.id == "codex_5h" || q.id == "codex_weekly") && q.remaining_pct <= 0.0)
}

pub fn evaluate_switch_trigger(account: &UnifiedAccount, config: &AutoSwitchConfig, now: i64, passive: Option<&str>) -> bool {
    match account.provider {
        ProviderKind::Codex => {
            if passive.is_some_and(|s| super::poller::detect_codex_usage_limit_in_log(s).is_some()) {
                return true;
            }
            if account.status == AccountStatus::Error {
                return false;
            }
            matches!(
                account.status,
                AccountStatus::RateLimited | AccountStatus::Expired | AccountStatus::Forbidden
            ) || account.quotas.iter().any(|q| {
                let not_resetting_soon = q.reset_at.map_or(true, |reset| reset.saturating_sub(now) > 900);
                (q.id == "codex_weekly" && q.remaining_pct <= 2.0 && not_resetting_soon)
                    || (q.id == "codex_5h" && q.remaining_pct <= config.threshold_pct && not_resetting_soon)
            })
        }
        ProviderKind::Antigravity => matches!(account.status, AccountStatus::Forbidden | AccountStatus::RateLimited)
            || account.bottleneck_pct.is_some_and(|p| p <= config.threshold_pct),
    }
}

pub fn select_best_candidate<'a>(accounts: &'a [UnifiedAccount], active_id: &str, config: &AutoSwitchConfig,
    now: i64, last: &HashMap<(ProviderKind, String), i64>) -> Option<&'a UnifiedAccount> {
    select_best_candidate_with_options(accounts, active_id, config, now, last, false)
}

fn earliest_future_reset(account: &UnifiedAccount, now: i64) -> Option<i64> {
    account
        .quotas
        .iter()
        .filter_map(|q| q.reset_at)
        .filter(|&reset| reset > now)
        .min()
}

fn priority_rank(account_id: &str, order: &[String]) -> usize {
    order.iter().position(|id| id == account_id).unwrap_or(usize::MAX)
}

pub fn select_best_candidate_with_options<'a>(
    accounts: &'a [UnifiedAccount],
    active_id: &str,
    config: &AutoSwitchConfig,
    now: i64,
    last: &HashMap<(ProviderKind, String), i64>,
    ignore_active_floor: bool,
) -> Option<&'a UnifiedAccount> {
    let cooldown = config.cooldown_mins.saturating_mul(60).min(i64::MAX as u64) as i64;
    let active_floor = if ignore_active_floor {
        None
    } else {
        accounts
            .iter()
            .find(|a| a.id == active_id && a.status == AccountStatus::Ok)
            .and_then(|a| a.bottleneck_pct)
            .filter(|p| p.is_finite())
    };
    accounts.iter().filter(|a| a.id != active_id && a.status == AccountStatus::Ok
        && a.bottleneck_pct.is_some_and(|p| p.is_finite() && p > 0.0 && active_floor.map_or(true, |cur| p > cur))
        && !(a.provider == ProviderKind::Codex && a.quotas.iter().any(|q| q.id == "codex_weekly" && q.remaining_pct <= 2.0))
        && last.get(&(a.provider, a.id.clone())).map_or(true, |t| now.saturating_sub(*t) >= cooldown))
        .max_by(|a, b| {
            let a_pct = a.bottleneck_pct.unwrap_or(0.0);
            let b_pct = b.bottleneck_pct.unwrap_or(0.0);
            let a_above = a_pct > config.threshold_pct;
            let b_above = b_pct > config.threshold_pct;
            let a_warm = config.prefer_warmed_up && a.warmed_up && a_above;
            let b_warm = config.prefer_warmed_up && b.warmed_up && b_above;
            let a_last = a.last_used_at.unwrap_or(i64::MIN);
            let b_last = b.last_used_at.unwrap_or(i64::MIN);
            let a_rank = priority_rank(&a.id, &config.priority_order);
            let b_rank = priority_rank(&b.id, &config.priority_order);

            let base = a_above.cmp(&b_above);
            let ordered = match config.strategy {
                AutoSwitchStrategy::HighestQuota => base
                    .then_with(|| a_warm.cmp(&b_warm))
                    .then_with(|| a_pct.total_cmp(&b_pct))
                    .then_with(|| b_last.cmp(&a_last))
                    .then_with(|| b_rank.cmp(&a_rank)),
                AutoSwitchStrategy::SoonestReset => {
                    let a_reset = earliest_future_reset(a, now).unwrap_or(i64::MAX);
                    let b_reset = earliest_future_reset(b, now).unwrap_or(i64::MAX);
                    base.then_with(|| a_warm.cmp(&b_warm))
                        .then_with(|| b_reset.cmp(&a_reset))
                        .then_with(|| a_pct.total_cmp(&b_pct))
                        .then_with(|| b_last.cmp(&a_last))
                        .then_with(|| b_rank.cmp(&a_rank))
                }
                AutoSwitchStrategy::LeastRecentlyUsed => base
                    .then_with(|| a_warm.cmp(&b_warm))
                    .then_with(|| b_last.cmp(&a_last))
                    .then_with(|| a_pct.total_cmp(&b_pct))
                    .then_with(|| b_rank.cmp(&a_rank)),
                AutoSwitchStrategy::CustomPriority => base
                    // Explicit account priority order overrides warmed-up preference.
                    .then_with(|| b_rank.cmp(&a_rank))
                    .then_with(|| a_pct.total_cmp(&b_pct))
                    .then_with(|| b_last.cmp(&a_last)),
            };
            ordered.then_with(|| b.id.cmp(&a.id))
        })
}

/// Caller serializes the decision with decision_lock, never the platform lock.
pub async fn execute_auto_switch<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    state: &UnifiedAppState,
    kind: ProviderKind,
    target: &str,
    config: &AutoSwitchConfig,
    reason: &str,
    auto_triggered: bool,
) -> anyhow::Result<()> {
    let provider = state.provider(kind);
    let snapshot_accounts = provider.list_accounts().await.unwrap_or_default();
    let from = snapshot_accounts.iter().find(|a| a.is_active);
    let to = snapshot_accounts.iter().find(|a| a.id == target);
    let from_id = from.map(|a| a.id.clone());
    let from_label = from.map(|a| a.name.clone());
    let to_id = to.map(|a| a.id.clone()).or_else(|| Some(target.to_string()));
    let to_label = to.map(|a| a.name.clone()).or_else(|| Some(target.to_string()));
    let now = chrono::Utc::now().timestamp();

    let result = if config.mode == AutoSwitchMode::SafeIdle && provider.is_client_busy().await? {
        state.pending_with_origin(kind, target, reason, auto_triggered).await?;
        if auto_triggered {
            state
                .record_auto_switch_event(
                    app,
                    AutoSwitchEvent {
                        provider: kind,
                        from_account_id: from_id.clone(),
                        from_account_label: from_label.clone(),
                        to_account_id: to_id.clone(),
                        to_account_label: to_label.clone(),
                        reason: reason.to_string(),
                        outcome: AutoSwitchOutcome::Pending,
                        message: format!(
                            "检测到客户端正在运行，已挂起切换至 {}",
                            to_label.as_deref().unwrap_or(target)
                        ),
                        created_at: now,
                    },
                )
                .await;
        }
        Ok(())
    } else {
        match provider
            .backup_and_switch(target, config.mode == AutoSwitchMode::ForceRestart)
            .await
        {
            Ok(receipt) if receipt.switched => {
                state.record_switch(kind, target).await;
                if auto_triggered {
                    state
                        .record_auto_switch_event(
                            app,
                            AutoSwitchEvent {
                                provider: kind,
                                from_account_id: from_id,
                                from_account_label: from_label,
                                to_account_id: to_id,
                                to_account_label: to_label.clone(),
                                reason: reason.to_string(),
                                outcome: AutoSwitchOutcome::Switched,
                                message: format!(
                                    "已自动切换至 {}",
                                    to_label.as_deref().unwrap_or(target)
                                ),
                                created_at: now,
                            },
                        )
                        .await;
                }
                Ok(())
            }
            Ok(receipt) if receipt.pending => {
                state.pending_with_origin(kind, target, reason, auto_triggered).await?;
                if auto_triggered {
                    state
                        .record_auto_switch_event(
                            app,
                            AutoSwitchEvent {
                                provider: kind,
                                from_account_id: from_id,
                                from_account_label: from_label,
                                to_account_id: to_id,
                                to_account_label: to_label.clone(),
                                reason: reason.to_string(),
                                outcome: AutoSwitchOutcome::Pending,
                                message: receipt.message,
                                created_at: now,
                            },
                        )
                        .await;
                }
                Ok(())
            }
            Ok(_) => Ok(()),
            Err(err) => {
                if auto_triggered {
                    state
                        .record_auto_switch_event(
                            app,
                            AutoSwitchEvent {
                                provider: kind,
                                from_account_id: from_id,
                                from_account_label: from_label,
                                to_account_id: to_id,
                                to_account_label: to_label,
                                reason: reason.to_string(),
                                outcome: AutoSwitchOutcome::Failed,
                                message: err.to_string(),
                                created_at: now,
                            },
                        )
                        .await;
                }
                Err(err)
            }
        }
    };
    state.emit_state_synced(app).await;
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    fn account(id: &str, pct: f64) -> UnifiedAccount {
        serde_json::from_value(serde_json::json!({"id":id,"provider":"codex","name":id,
            "email":null,"planType":null,"isActive":false,"status":"ok","quotas":[
                {"id":"codex_5h","label":"5h","remainingPct":pct}],"bottleneckPct":pct,"warmedUp":false})).unwrap()
    }
    #[test]
    fn thresholds_and_statuses() {
        let c = AutoSwitchConfig::default();
        let mut a = account("a", 15.0);
        assert!(evaluate_switch_trigger(&a, &c, 1000, None));
        a.quotas[0].remaining_pct = 80.0;
        assert!(!evaluate_switch_trigger(&a, &c, 1000, None));
        a.quotas[0].id = "codex_weekly".into();
        a.quotas[0].remaining_pct = 2.0;
        assert!(evaluate_switch_trigger(&a, &c, 1000, None));
        a.provider = ProviderKind::Antigravity;
        assert!(evaluate_switch_trigger(&a, &c, 1000, None));
        a.bottleneck_pct = Some(80.0);
        assert!(!evaluate_switch_trigger(&a, &c, 1000, None));
        for status in [AccountStatus::Forbidden, AccountStatus::RateLimited] {
            a.status = status;
            assert!(evaluate_switch_trigger(&a, &c, 1000, None));
        }
        a.provider = ProviderKind::Codex;
        assert!(evaluate_switch_trigger(&a, &c, 1000, None));
    }
    #[test]
    fn stale_quota_does_not_trigger_or_qualify_for_automatic_switching() {
        let mut stale = account("cached", 0.0);
        stale.status = AccountStatus::Error;
        let config = AutoSwitchConfig::default();
        assert!(!evaluate_switch_trigger(&stale, &config, 1000, None));
        stale.bottleneck_pct = Some(90.0);
        assert!(select_best_candidate(&[stale], "active", &config, 1000, &HashMap::new()).is_none());
    }
    #[test]
    fn critical_reset_protection() {
        let mut a = account("a", 10.0);
        for (reset, expected) in [(Some(1800), false), (Some(1900), false), (Some(1901), true), (None, true)] {
            a.quotas[0].reset_at = reset;
            assert_eq!(evaluate_switch_trigger(&a, &AutoSwitchConfig::default(), 1000, None), expected);
        }
        assert!(evaluate_switch_trigger(&a, &AutoSwitchConfig::default(), 1000, Some("usage_limit_exceeded")));

        // Weekly reset protection applies the same 15-minute window.
        let mut weekly = account("w", 2.0);
        weekly.quotas[0].id = "codex_weekly".into();
        for (reset, expected) in [(Some(1800), false), (Some(1900), false), (Some(1901), true), (None, true)] {
            weekly.quotas[0].reset_at = reset;
            assert_eq!(evaluate_switch_trigger(&weekly, &AutoSwitchConfig::default(), 1000, None), expected);
        }
    }

    #[test]
    fn codex_expired_forbidden_and_hard_triggers() {
        let c = AutoSwitchConfig::default();
        let mut expired = account("exp", 80.0);
        expired.status = AccountStatus::Expired;
        assert!(evaluate_switch_trigger(&expired, &c, 1000, None));
        assert!(is_hard_switch_trigger(&expired, None));

        let mut forbidden = account("forb", 80.0);
        forbidden.status = AccountStatus::Forbidden;
        assert!(evaluate_switch_trigger(&forbidden, &c, 1000, None));
        assert!(is_hard_switch_trigger(&forbidden, None));

        let soft_low = account("low", 15.0);
        assert!(evaluate_switch_trigger(&soft_low, &c, 1000, None));
        assert!(!is_hard_switch_trigger(&soft_low, None));

        let healthy = account("ok", 50.0);
        assert!(is_hard_switch_trigger(&healthy, Some("usage_limit_exceeded")));
    }

    #[test]
    fn passive_limit_hit_ignores_stale_active_floor() {
        let c = AutoSwitchConfig::default();
        let active = account("active", 20.0);
        let standby = account("standby", 18.0);
        let list = vec![active, standby];
        // Normal soft evaluation won't move to a lower cached percentage.
        assert!(select_best_candidate(&list, "active", &c, 1000, &HashMap::new()).is_none());
        // Passive log hit bypasses stale cached active floor while still enforcing per-target cooldown.
        assert_eq!(
            select_best_candidate_with_options(&list, "active", &c, 1000, &HashMap::new(), true)
                .unwrap()
                .id,
            "standby"
        );
        let recent_target = HashMap::from([((ProviderKind::Codex, "standby".into()), 900)]);
        assert!(
            select_best_candidate_with_options(&list, "active", &c, 1000, &recent_target, true)
                .is_none()
        );
    }

    #[test]
    fn switch_priority_strategies_and_custom_order() {
        let mut active = account("active", 5.0);
        active.last_used_at = Some(900);

        let mut high = account("high", 90.0);
        high.last_used_at = Some(800);
        high.quotas[0].reset_at = Some(5000);

        let mut soon = account("soon", 60.0);
        soon.last_used_at = Some(700);
        soon.quotas[0].reset_at = Some(2000);

        let mut lru = account("lru", 40.0);
        lru.last_used_at = Some(100);
        lru.quotas[0].reset_at = Some(9000);
        lru.warmed_up = false;

        let mut pinned = account("pinned", 35.0);
        pinned.last_used_at = Some(850);
        pinned.warmed_up = false;

        let mut warmed_high = account("warmed_high", 85.0);
        warmed_high.warmed_up = true;

        let accounts = vec![active, high, soon, lru, pinned, warmed_high];
        let mut c = AutoSwitchConfig::default();
        c.prefer_warmed_up = false;

        c.strategy = AutoSwitchStrategy::HighestQuota;
        assert_eq!(select_best_candidate(&accounts, "active", &c, 1000, &HashMap::new()).unwrap().id, "high");

        c.strategy = AutoSwitchStrategy::SoonestReset;
        assert_eq!(select_best_candidate(&accounts, "active", &c, 1000, &HashMap::new()).unwrap().id, "soon");

        c.strategy = AutoSwitchStrategy::LeastRecentlyUsed;
        // Never-used (warmed_high has None -> i64::MIN) beats used accounts.
        assert_eq!(select_best_candidate(&accounts, "active", &c, 1000, &HashMap::new()).unwrap().id, "warmed_high");

        c.strategy = AutoSwitchStrategy::CustomPriority;
        c.prefer_warmed_up = true; // explicit order overrides warmed-up preference
        c.priority_order = vec!["deleted-id".into(), "pinned".into(), "soon".into()];
        assert_eq!(select_best_candidate(&accounts, "active", &c, 1000, &HashMap::new()).unwrap().id, "pinned");

        // Unlisted accounts fall back behind prioritized ones by quota descending.
        c.priority_order = vec!["missing".into()];
        assert_eq!(select_best_candidate(&accounts, "active", &c, 1000, &HashMap::new()).unwrap().id, "high");
    }
    #[test]
    fn cooldown_boundary() {
        let accounts = vec![account("a", 90.0)];
        let last = HashMap::from([((ProviderKind::Codex, "a".into()), 1000)]);
        let c = AutoSwitchConfig::default();
        assert!(select_best_candidate(&accounts, "active", &c, 1899, &last).is_none());
        assert!(select_best_candidate(&accounts, "active", &c, 1900, &last).is_some());
    }
    #[test]
    fn scoring_and_exclusions() {
        let mut accounts = vec![account("active", 10.0), account("cold", 90.0), account("warm", 70.0)];
        accounts[2].warmed_up = true;
        for status in [AccountStatus::Expired, AccountStatus::Forbidden, AccountStatus::RateLimited, AccountStatus::Error] {
            let mut a = account("bad", 100.0); a.status = status; accounts.push(a);
        }
        let mut weekly = account("weekly", 100.0);
        weekly.quotas[0].id = "codex_weekly".into(); weekly.quotas[0].remaining_pct = 2.0;
        accounts.push(weekly);
        let mut c = AutoSwitchConfig::default();
        assert_eq!(select_best_candidate(&accounts, "active", &c, 1000, &HashMap::new()).unwrap().id, "warm");
        c.prefer_warmed_up = false;
        assert_eq!(select_best_candidate(&accounts, "active", &c, 1000, &HashMap::new()).unwrap().id, "cold");
        accounts[2].bottleneck_pct = Some(90.0);
        accounts[1].last_used_at = Some(500); accounts[2].last_used_at = Some(100);
        assert_eq!(select_best_candidate(&accounts, "active", &c, 1000, &HashMap::new()).unwrap().id, "warm");
    }

    #[test]
    fn never_switches_to_exhausted_or_worse_account() {
        let c = AutoSwitchConfig::default();
        let worse_only = vec![account("active", 10.0), account("worse", 1.0), account("empty", 0.0)];
        assert!(select_best_candidate(&worse_only, "active", &c, 1000, &HashMap::new()).is_none());

        let mut forbidden_active = account("active", 50.0);
        forbidden_active.status = AccountStatus::Forbidden;
        let with_forbidden = vec![forbidden_active, account("standby", 12.0), account("empty", 0.0)];
        assert_eq!(select_best_candidate(&with_forbidden, "active", &c, 1000, &HashMap::new()).unwrap().id, "standby");
    }
    #[tokio::test]
    async fn platform_mutex_has_zero_overlap() {
        use std::sync::{Arc, atomic::{AtomicUsize, Ordering}};
        let lock = Arc::new(tokio::sync::Mutex::new(()));
        let inside = Arc::new(AtomicUsize::new(0));
        let barrier = Arc::new(tokio::sync::Barrier::new(2));
        let mut tasks = Vec::new();
        for _ in 0..2 {
            let (lock, inside, barrier) = (lock.clone(), inside.clone(), barrier.clone());
            tasks.push(tokio::spawn(async move {
                barrier.wait().await;
                let _guard = lock.lock().await;
                assert_eq!(inside.fetch_add(1, Ordering::SeqCst), 0);
                tokio::task::yield_now().await;
                assert_eq!(inside.fetch_sub(1, Ordering::SeqCst), 1);
            }));
        }
        for task in tasks { task.await.unwrap(); }
        assert_eq!(inside.load(Ordering::SeqCst), 0);
    }
}
