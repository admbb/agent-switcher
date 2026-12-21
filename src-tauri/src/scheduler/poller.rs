use std::{collections::HashMap, sync::Arc, time::{Duration, Instant}, path::PathBuf, io::{Read, Seek, SeekFrom}};
use notify::{Watcher, RecursiveMode};
use crate::{providers::*, state::UnifiedAppState};
use super::auto_switch::*;

fn detect_usage_limit_in_json(value: &serde_json::Value) -> Option<&'static str> {
    let code_candidates = [
        value.pointer("/error/code"),
        value.pointer("/code"),
        value.pointer("/payload/error/code"),
        value.pointer("/payload/code"),
        value.pointer("/response/error/code"),
    ];
    for candidate in code_candidates.into_iter().flatten() {
        if candidate.as_str() == Some("usage_limit_exceeded") {
            return Some("usage_limit_exceeded");
        }
    }

    let event_type = value
        .pointer("/payload/type")
        .and_then(|v| v.as_str())
        .or_else(|| value.get("type").and_then(|v| v.as_str()))
        .unwrap_or("");
    let is_error_event = matches!(
        event_type,
        "error" | "response.failed" | "turn.failed" | "rate_limit_exceeded" | "usage_limit_exceeded"
    ) || value.get("error").is_some_and(|e| e.is_object() || e.is_string())
        || value
            .pointer("/payload/error")
            .is_some_and(|e| e.is_object() || e.is_string())
        || value
            .pointer("/response/error")
            .is_some_and(|e| e.is_object() || e.is_string());

    if !is_error_event {
        return None;
    }

    let message_candidates = [
        value.pointer("/error/message"),
        value.pointer("/error"),
        value.pointer("/message"),
        value.pointer("/payload/error/message"),
        value.pointer("/payload/message"),
        value.pointer("/response/error/message"),
    ];
    for candidate in message_candidates.into_iter().flatten() {
        if let Some(text) = candidate.as_str() {
            if text.contains("usage_limit_exceeded") {
                return Some("usage_limit_exceeded");
            }
            if text.contains("You've hit your usage limit.") || text.contains("You’ve hit your usage limit.") {
                return Some("You've hit your usage limit.");
            }
        }
    }
    None
}

pub fn detect_codex_usage_limit_in_log(chunk: &str) -> Option<&'static str> {
    for raw_line in chunk.lines() {
        let line = raw_line.trim();
        if line.is_empty() {
            continue;
        }
        if line.starts_with('{') {
            if let Ok(value) = serde_json::from_str::<serde_json::Value>(line) {
                if let Some(reason) = detect_usage_limit_in_json(&value) {
                    return Some(reason);
                }
            }
            // Ignore malformed or non-error JSONL payloads (such as chat messages
            // or tool outputs quoting the rate-limit string).
            continue;
        }
        if line.contains("usage_limit_exceeded") {
            return Some("usage_limit_exceeded");
        }
        if line.contains("You've hit your usage limit.") || line.contains("You’ve hit your usage limit.") {
            return Some("You've hit your usage limit.");
        }
    }
    None
}

async fn cycle<R: tauri::Runtime>(app: &tauri::AppHandle<R>, state: &UnifiedAppState, kind: ProviderKind,
    refresh_standby: bool, passive: Option<&str>) -> anyhow::Result<()> {
    let _decision = state.decision_lock(kind).lock().await;
    let config = state.config(kind).await;
    let provider = state.provider(kind);
    let accounts = provider.list_accounts().await?;
    // A deferred manual request is retried even when automatic selection is disabled.
    let pending = state.pending_switches.read().await.get(&kind).cloned();
    let mut pending_busy = false;
    if let Some(pending) = pending {
        let current = accounts.iter().find(|a| a.is_active).map(|a| a.id.clone());
        let target_exists = accounts.iter().any(|a| a.id == pending.target_account_id);
        let auto_disabled = pending.auto_triggered && !config.enabled;
        if current != pending.from_account_id || !target_exists || auto_disabled {
            state.pending_switches.write().await.remove(&kind);
        } else if !provider.is_client_busy().await? {
            let _ = provider.fetch_quota(&pending.target_account_id).await;
            let refreshed_accounts = provider.list_accounts().await?;
            let target_valid = refreshed_accounts
                .iter()
                .find(|a| a.id == pending.target_account_id)
                .is_some_and(|a| {
                    a.status == AccountStatus::Ok
                        && a.bottleneck_pct.map_or(true, |p| p.is_finite() && p > 0.0)
                });
            if !target_valid {
                state.pending_switches.write().await.remove(&kind);
                state.emit_state_synced(app).await;
                return Ok(());
            }
            let mut safe = config.clone(); safe.mode = AutoSwitchMode::SafeIdle;
            execute_auto_switch(
                app,
                state,
                kind,
                &pending.target_account_id,
                &safe,
                &pending.reason,
                pending.auto_triggered,
            ).await?;
            return Ok(());
        } else {
            pending_busy = true;
        }
    }
    let scope = if refresh_standby { "all" } else { "active" };
    let mut lease_id: Option<String> = None;
    let mut should_poll_upstream = true;
    if passive.is_none() && kind != ProviderKind::Codex {
        match crate::sync::claim_refresh_or_use_cache(
            kind.as_str(),
            scope,
            config.poll_interval_secs.max(15),
            false,
        )
        .await
        {
            crate::sync::RefreshLeaseDecision::Proceed { lease_id: lid, .. } => {
                lease_id = lid;
            }
            crate::sync::RefreshLeaseDecision::SkipWithCache { .. } => {
                should_poll_upstream = false;
            }
        }
    }
    if should_poll_upstream {
        for a in &accounts {
            if a.is_active || refresh_standby {
                let _ = provider.fetch_quota(&a.id).await;
            }
        }
    }
    let accounts = provider.list_accounts().await?;
    if should_poll_upstream && kind != ProviderKind::Codex {
        let telemetry = crate::sync::build_unified_provider_telemetry(&accounts, kind.as_str());
        crate::sync::complete_refresh_and_report(
            kind.as_str(),
            scope,
            lease_id.as_deref(),
            true,
            Some(telemetry),
        )
        .await;
    }
    let now = chrono::Utc::now().timestamp();
    if config.enabled && !pending_busy {
        if let Some(active) = accounts.iter().find(|a| a.is_active) {
            let cooldown = config.cooldown_mins.saturating_mul(60).min(i64::MAX as u64) as i64;
            let cooling = state.provider_last_switch_at.read().await.get(&kind)
                .is_some_and(|last| now.saturating_sub(*last) < cooldown);
            let hard_trigger = is_hard_switch_trigger(active, passive);
            let passive_limit_hit = kind == ProviderKind::Codex
                && passive.is_some_and(|s| detect_codex_usage_limit_in_log(s).is_some());
            if (!cooling || hard_trigger) && evaluate_switch_trigger(active, &config, now, passive) {
                let mut refreshed = std::collections::HashSet::new();
                for a in accounts.iter().filter(|a| !a.is_active) {
                    if provider.fetch_quota(&a.id).await.is_ok() { refreshed.insert(a.id.clone()); }
                }
                let mut fresh = provider.list_accounts().await?;
                fresh.retain(|a| a.id == active.id || refreshed.contains(&a.id));
                let last = state.last_switch_at.read().await;
                let target = select_best_candidate_with_options(
                    &fresh,
                    &active.id,
                    &config,
                    now,
                    &last,
                    passive_limit_hit,
                )
                .map(|a| a.id.clone());
                drop(last);
                let reason = passive.unwrap_or(match active.status {
                    AccountStatus::Expired => "当前账号授权已过期",
                    AccountStatus::Forbidden => "当前账号已被限制",
                    AccountStatus::RateLimited => "当前账号已触达额度上限",
                    _ => "当前账号剩余额度低于阈值",
                });
                if let Some(target) = target {
                    execute_auto_switch(app, state, kind, &target, &config, reason, true).await?;
                } else {
                    state
                        .record_auto_switch_event(
                            app,
                            AutoSwitchEvent {
                                provider: kind,
                                from_account_id: Some(active.id.clone()),
                                from_account_label: Some(active.name.clone()),
                                to_account_id: None,
                                to_account_label: None,
                                reason: reason.to_string(),
                                outcome: AutoSwitchOutcome::NoCandidate,
                                message: "未找到可用的健康备用账号（均已耗尽、冷却中或采集失败）".into(),
                                created_at: now,
                            },
                        )
                        .await;
                }
            }
        }
    }
    state.emit_state_synced(app).await;
    Ok(())
}

pub fn spawn_scheduler<R: tauri::Runtime>(app: tauri::AppHandle<R>, state: Arc<UnifiedAppState>) {
    let (tx, mut rx) = tokio::sync::mpsc::channel::<&'static str>(16);
    watch_logs(tx);
    #[cfg(windows)]
    {
        let state = state.clone();
        tauri::async_runtime::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_secs(60)).await;
                let _ = state.antigravity.renew_due_accounts().await;
            }
        });
    }
    for kind in [ProviderKind::Codex, ProviderKind::Antigravity] {
        let (app, state) = (app.clone(), state.clone());
        let wakeup = state.wakeup_notify(kind);
        tauri::async_runtime::spawn(async move {
            let mut count = 0u64;
            loop {
                let start = Instant::now();
                if let Err(e) = cycle(&app, &state, kind, count % 5 == 0, None).await { eprintln!("[Scheduler] {}: {e}", kind.as_str()); }
                count = count.wrapping_add(1);
                let interval = state.config(kind).await.poll_interval_secs.max(15);
                tokio::select! {
                    _ = tokio::time::sleep(Duration::from_secs(interval)) => {}
                    _ = wakeup.notified() => {
                        let _ = start.elapsed();
                    }
                }
            }
        });
    }
    tauri::async_runtime::spawn(async move {
        while let Some(reason) = rx.recv().await {
            while rx.try_recv().is_ok() {}
            if let Err(e) = cycle(&app, &state, ProviderKind::Codex, false, Some(reason)).await { eprintln!("[LogWatcher] {e}"); }
        }
    });
}

fn watch_logs(tx: tokio::sync::mpsc::Sender<&'static str>) {
    std::thread::spawn(move || {
        let Ok(home) = crate::auth::get_codex_home() else { return; };
        let (events_tx, events_rx) = std::sync::mpsc::channel();
        let Ok(mut watcher) = notify::recommended_watcher(move |event: notify::Result<notify::Event>| { let _ = events_tx.send(event); }) else { return; };
        let mut offsets: HashMap<PathBuf, (u64, String)> = HashMap::new();
        fn seed(path: &std::path::Path, offsets: &mut HashMap<PathBuf, (u64, String)>) {
            if let Ok(entries) = std::fs::read_dir(path) {
                for entry in entries.flatten() {
                    let path = entry.path();
                    if entry.file_type().is_ok_and(|t| t.is_dir()) { seed(&path, offsets); }
                    else if let Ok(meta) = entry.metadata() { offsets.insert(path, (meta.len(), String::new())); }
                }
            }
        }
        for dir in [home.join("sessions"), home.join("log")] {
            if dir.is_dir() {
                seed(&dir, &mut offsets);
                if let Err(e) = watcher.watch(&dir, RecursiveMode::Recursive) { eprintln!("[LogWatcher] {e}"); }
            }
        }
        for event in events_rx.into_iter().flatten() {
            if !matches!(event.kind, notify::EventKind::Create(_) | notify::EventKind::Modify(_)) { continue; }
            for path in event.paths {
                if !matches!(path.extension().and_then(|s| s.to_str()), Some("jsonl" | "log" | "txt")) { continue; }
                let Ok(mut file) = std::fs::File::open(&path) else { continue; };
                let entry = offsets.entry(path).or_default();
                if file.metadata().is_ok_and(|m| m.len() < entry.0) { *entry = Default::default(); }
                if file.seek(SeekFrom::Start(entry.0)).is_err() { continue; }
                loop {
                    let mut bytes = [0u8; 8192];
                    let Ok(n) = file.read(&mut bytes) else { break; };
                    if n == 0 { break; }
                    entry.0 += n as u64;
                    let text = format!("{}{}", entry.1, String::from_utf8_lossy(&bytes[..n]));
                    let (complete, remainder) = match text.rfind('\n') {
                        Some(idx) => (&text[..=idx], &text[idx + 1..]),
                        None => ("", text.as_str()),
                    };
                    if !complete.is_empty() {
                        if let Some(reason) = detect_codex_usage_limit_in_log(complete) {
                            let _ = tx.try_send(reason);
                        }
                    }
                    // Buffer trailing incomplete line (capped at 64 KiB) so JSONL
                    // lines split across chunks parse cleanly on the next event.
                    entry.1 = if remainder.len() > 65_536 {
                        String::new()
                    } else {
                        remainder.to_string()
                    };
                }
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn detects_usage_limit_code() { assert_eq!(detect_codex_usage_limit_in_log("error usage_limit_exceeded"), Some("usage_limit_exceeded")); }
    #[test]
    fn detects_usage_limit_message() {
        assert!(detect_codex_usage_limit_in_log("You've hit your usage limit.").is_some());
        assert!(detect_codex_usage_limit_in_log("You’ve hit your usage limit.").is_some());
    }
    #[test]
    fn detects_jsonl_event() { assert!(detect_codex_usage_limit_in_log(r#"{"type":"error","error":{"code":"usage_limit_exceeded"}}"#).is_some()); }
    #[test]
    fn detects_nested_payload_error_event() {
        assert_eq!(
            detect_codex_usage_limit_in_log(r#"{"type":"event_msg","payload":{"type":"error","message":"You've hit your usage limit."}}"#),
            Some("You've hit your usage limit.")
        );
    }
    #[test]
    fn ignores_quoted_limit_in_jsonl_messages_and_tool_outputs() {
        assert_eq!(
            detect_codex_usage_limit_in_log(r#"{"type":"message","role":"user","content":"Fix usage_limit_exceeded and You've hit your usage limit."}"#),
            None
        );
        assert_eq!(
            detect_codex_usage_limit_in_log(r#"{"type":"response_item","payload":{"type":"function_call_output","output":"detect_codex_usage_limit_in_log(\"usage_limit_exceeded\")"}}"#),
            None
        );
    }
    #[test]
    fn ignores_ordinary_output() { assert_eq!(detect_codex_usage_limit_in_log("response completed successfully"), None); }
}
