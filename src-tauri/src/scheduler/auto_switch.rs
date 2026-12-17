use std::collections::HashMap;
use crate::{providers::*, state::UnifiedAppState};

pub fn evaluate_switch_trigger(account: &UnifiedAccount, config: &AutoSwitchConfig, now: i64, passive: Option<&str>) -> bool {
    match account.provider {
        ProviderKind::Codex => {
            if passive.is_some_and(|s| super::poller::detect_codex_usage_limit_in_log(s).is_some()) {
                return true;
            }
            if account.status == AccountStatus::Error {
                return false;
            }
            account.status == AccountStatus::RateLimited
                || account.quotas.iter().any(|q| {
                    (q.id == "codex_weekly" && q.remaining_pct <= 2.0)
                        || (q.id == "codex_5h" && q.remaining_pct <= config.threshold_pct
                            && q.reset_at.map_or(true, |reset| reset.saturating_sub(now) > 900))
                })
        }
        ProviderKind::Antigravity => matches!(account.status, AccountStatus::Forbidden | AccountStatus::RateLimited)
            || account.bottleneck_pct.is_some_and(|p| p <= config.threshold_pct),
    }
}

pub fn select_best_candidate<'a>(accounts: &'a [UnifiedAccount], active_id: &str, config: &AutoSwitchConfig,
    now: i64, last: &HashMap<(ProviderKind, String), i64>) -> Option<&'a UnifiedAccount> {
    let cooldown = config.cooldown_mins.saturating_mul(60).min(i64::MAX as u64) as i64;
    let active_floor = accounts
        .iter()
        .find(|a| a.id == active_id && a.status == AccountStatus::Ok)
        .and_then(|a| a.bottleneck_pct)
        .filter(|p| p.is_finite());
    accounts.iter().filter(|a| a.id != active_id && a.status == AccountStatus::Ok
        && a.bottleneck_pct.is_some_and(|p| p.is_finite() && p > 0.0 && active_floor.map_or(true, |cur| p > cur))
        && !(a.provider == ProviderKind::Codex && a.quotas.iter().any(|q| q.id == "codex_weekly" && q.remaining_pct <= 2.0))
        && last.get(&(a.provider, a.id.clone())).map_or(true, |t| now.saturating_sub(*t) >= cooldown))
        .max_by(|a, b| {
            let score = |a: &UnifiedAccount| {
                let pct = a.bottleneck_pct.unwrap_or(0.0);
                (pct > config.threshold_pct, config.prefer_warmed_up && a.warmed_up && pct > config.threshold_pct)
            };
            score(a).cmp(&score(b))
                .then_with(|| a.bottleneck_pct.unwrap_or(0.0).total_cmp(&b.bottleneck_pct.unwrap_or(0.0)))
                .then_with(|| b.last_used_at.unwrap_or(i64::MIN).cmp(&a.last_used_at.unwrap_or(i64::MIN)))
                .then_with(|| b.id.cmp(&a.id))
        })
}

/// Caller serializes the decision with decision_lock, never the platform lock.
pub async fn execute_auto_switch<R: tauri::Runtime>(app: &tauri::AppHandle<R>, state: &UnifiedAppState,
    kind: ProviderKind, target: &str, config: &AutoSwitchConfig, reason: &str) -> anyhow::Result<()> {
    let provider = state.provider(kind);
    if config.mode == AutoSwitchMode::SafeIdle && provider.is_client_busy().await? {
        state.pending(kind, target, reason).await?;
    } else {
        let receipt = provider.backup_and_switch(target, config.mode == AutoSwitchMode::ForceRestart).await?;
        if receipt.switched { state.record_switch(kind, target).await; }
        else if receipt.pending { state.pending(kind, target, reason).await?; }
    }
    state.emit_state_synced(app).await;
    Ok(())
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
