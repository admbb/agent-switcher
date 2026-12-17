//! All Codex quota callers (including tray, scheduler and web) share this gate.
use crate::types::{AuthData, StoredAccount, UsageInfo};
use crate::sync::{claim_refresh_or_use_cache, complete_refresh_and_report, RefreshLeaseDecision};
use anyhow::Result;
use chrono::{Local, Utc};
use serde::{Serialize, Deserialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{collections::HashMap, sync::{Arc, LazyLock, Mutex}, time::{Duration, Instant}};

#[derive(Clone, Serialize, Deserialize)]
struct Sample {
    at: i64,
    usage: UsageInfo,
}

#[derive(Default)]
struct Gate {
    sample: Option<Sample>,
    recent: Option<(Instant, UsageInfo)>,
}

type SharedGate = Arc<tokio::sync::Mutex<Gate>>;
static GATES: LazyLock<Mutex<HashMap<String, SharedGate>>> = LazyLock::new(Default::default);
static TIMES: LazyLock<Mutex<HashMap<String, i64>>> = LazyLock::new(Default::default);

pub fn sample_time(id: &str) -> Option<i64> {
    TIMES.lock().ok()?.get(id).copied()
}

fn scope(account: &StoredAccount) -> String {
    // Workspace IDs alone may be shared by several users.
    let workspace = match &account.auth_data {
        AuthData::ChatGPT { account_id, .. } => account_id.as_deref().unwrap_or_default(),
        _ => "",
    };
    let email = account.email.as_deref().unwrap_or_default().trim().to_ascii_lowercase();
    let identity = if workspace.is_empty() || email.is_empty() {
        format!("local:{}", account.id)
    } else {
        format!("{workspace}:{email}")
    };
    format!("usage-{:x}", Sha256::digest(identity.as_bytes()))
}

fn valid(u: &UsageInfo) -> bool {
    u.error.is_none() && [u.primary_used_percent, u.secondary_used_percent]
        .into_iter().flatten().any(|p| (0.0..=100.0).contains(&p))
}

fn from_server(data: &Value, account: &StoredAccount) -> Option<Sample> {
    let row = data.get("quotaSample")?;
    let at = row.get("updatedAt")?.as_i64()?;
    if at <= 0 || at > Utc::now().timestamp() + 60 { return None; }
    let mut usage = UsageInfo::error(account.id.clone(), String::new());
    usage.error = None;
    usage.plan_type = account.plan_type.clone();
    for q in row.get("quotas")?.as_array()? {
        let Some(p) = q["remainingPct"].as_f64().filter(|p| (0.0..=100.0).contains(p)) else { continue };
        let reset = q["resetAt"].as_i64();
        match q["id"].as_str() {
            Some("codex_5h") => {
                usage.primary_used_percent = Some(100.0 - p);
                usage.primary_resets_at = reset;
                usage.primary_window_minutes = Some(300);
            }
            Some("codex_weekly") => {
                usage.secondary_used_percent = Some(100.0 - p);
                usage.secondary_resets_at = reset;
                usage.secondary_window_minutes = Some(10080);
            }
            _ => {}
        }
    }
    valid(&usage).then_some(Sample { at, usage })
}

fn stale(sample: &Sample, reason: &str) -> UsageInfo {
    let mut u = sample.usage.clone();
    let time = chrono::DateTime::from_timestamp(sample.at, 0)
        .map(|t| t.with_timezone(&Local).format("%m-%d %H:%M").to_string()).unwrap_or_default();
    let reason = if reason.starts_with("Failed to send GET request") {
        "额度请求未连接成功"
    } else { reason };
    u.error = Some(format!("缓存 · {time} · {reason}"));
    u
}

fn remember(key: &str, sample: &Sample) {
    if let Ok(mut times) = TIMES.lock() { times.insert(sample.usage.account_id.clone(), sample.at); }
    if let (Ok(dir), Ok(bytes)) = (crate::auth::get_config_dir(), serde_json::to_vec(sample)) {
        if std::fs::create_dir_all(&dir).is_err() { return; }
        let _ = crate::auth::switcher::atomic_write_auth(&dir.join(format!("{key}.json")), &bytes);
    }
}

pub async fn fetch(account: &StoredAccount) -> Result<UsageInfo> {
    let key = scope(account);
    let gate = GATES.lock().unwrap_or_else(|e| e.into_inner()).entry(key.clone()).or_default().clone();
    let mut gate = gate.lock().await;
    if let Some((until, u)) = &gate.recent {
        if Instant::now() < *until {
            let mut u = u.clone();
            u.account_id = account.id.clone();
            return Ok(u);
        }
    }
    if gate.sample.is_none() {
        gate.sample = crate::auth::get_config_dir().ok()
            .and_then(|dir| std::fs::read(dir.join(format!("{key}.json"))).ok())
            .and_then(|bytes| serde_json::from_slice::<Sample>(&bytes).ok())
            .filter(|s| valid(&s.usage) && s.at <= Utc::now().timestamp() + 60);
    }
    if let Some(s) = &mut gate.sample {
        s.usage.account_id = account.id.clone();
        if let Ok(mut times) = TIMES.lock() { times.insert(account.id.clone(), s.at); }
    }
    let cfg = crate::sync::load_sync_config();
    let coordinated = cfg.enabled && cfg.coordinate_refresh && cfg.report_telemetry;
    let mut retries = 0;
    let (usage, delay) = loop {
        let decision = if coordinated {
            claim_refresh_or_use_cache("codex", &key, 60, false).await
        } else {
            RefreshLeaseDecision::Proceed { lease_id: None, cached_provider: None }
        };
        let (lease, skip, provider) = match decision {
            RefreshLeaseDecision::Proceed { lease_id, cached_provider } => (lease_id, None, cached_provider),
            RefreshLeaseDecision::SkipWithCache { reason, cached_provider } => (None, Some(reason), cached_provider),
        };
        let remote = provider.as_ref().and_then(|v| from_server(v, account));
        let remote_at = remote.as_ref().map(|s| s.at);
        if let Some(s) = remote.filter(|s| gate.sample.as_ref().is_none_or(|old| old.at < s.at)) {
            remember(&key, &s);
            gate.sample = Some(s);
        }
        if let Some(reason) = skip {
            if reason == "in_flight" && retries < 2 {
                retries += 1;
                tokio::time::sleep(Duration::from_millis(850)).await;
                continue;
            }
            let msg = match reason.as_str() {
                "in_flight" => "其他设备正在刷新",
                "retry_backoff" => "上次刷新失败，等待下次重试",
                _ => "等待局域网下次刷新",
            };
            let u = match &gate.sample {
                Some(s) if reason == "fresh_cache" && remote_at == Some(s.at)
                    && Utc::now().timestamp() - s.at <= 90 => s.usage.clone(),
                Some(s) => stale(s, msg),
                None => UsageInfo::error(account.id.clone(), msg.into()),
            };
            break (u, if reason == "in_flight" { 5 } else { 15 });
        }
        // If Docker is down, use a longer per-device fallback interval.
        if coordinated && lease.is_none() {
            if let Some(s) = gate.sample.as_ref().filter(|s| (0..300).contains(&(Utc::now().timestamp() - s.at))) {
                break (stale(s, "协调服务不可用"), 15);
            }
        }
        let result = super::usage::get_usage_with_chatgpt_auth(account).await
            .unwrap_or_else(|e| UsageInfo::error(account.id.clone(), e.to_string()));
        let success = valid(&result);
        let now = Utc::now().timestamp();
        if success {
            let s = Sample { at: now, usage: result.clone() };
            remember(&key, &s);
            gate.sample = Some(s);
        }
        if lease.is_some() {
            let snapshot = success.then(|| {
                let quotas = crate::providers::codex::map_usage(&result);
                let remaining = crate::providers::compute_bottleneck_pct(&quotas);
                json!({"updatedAt":now,"accounts":[{
                    "id":account.id, "name":account.name, "email":account.email,
                    "planType":result.plan_type, "quotas":quotas, "updatedAt":now,
                    "bottleneckPct":remaining, "status":if remaining == Some(0.0) {"rate_limited"} else {"ok"}
                }]})
            });
            complete_refresh_and_report("codex", &key, lease.as_deref(), success, snapshot).await;
        }
        if !success {
            if let Some(s) = &gate.sample {
                let delay = if coordinated && lease.is_none() { 300 } else { 60 };
                break (stale(s, result.error.as_deref().unwrap_or("本次未返回额度")), delay);
            }
        }
        let delay = if coordinated && lease.is_none() {
            300
        } else if coordinated && success {
            15
        } else {
            60
        };
        break (result, delay);
    };
    gate.recent = Some((Instant::now() + Duration::from_secs(delay), usage.clone()));
    Ok(usage)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn concurrent_calls_share_one_claim_and_restart_recovers_sample() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let _home = crate::auth::test_support::TestHome::new();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        crate::sync::persist_sync_config(crate::sync::SyncConfig {
            enabled: true, server_url: format!("http://{}", listener.local_addr().unwrap()),
            auth_token: "test".into(), ..Default::default()
        }).unwrap();
        let account = StoredAccount::new_chatgpt("test".into(), Some("test@example.org".into()),
            None, None, "".into(), "".into(), "".into(), Some(uuid::Uuid::new_v4().to_string()));
        let key = scope(&account);
        let server = tokio::spawn(async move {
            for reason in ["fresh_cache", "retry_backoff"] {
                let (mut stream, _) = listener.accept().await.unwrap();
                let mut buf = [0; 4096];
                let n = stream.read(&mut buf).await.unwrap();
                assert!(String::from_utf8_lossy(&buf[..n]).starts_with("POST /api/v1/coord/claim-refresh"));
                let mut body = json!({"granted":false, "reason":reason});
                if reason == "fresh_cache" {
                    body["cachedProvider"] = json!({"quotaSample":{"updatedAt":Utc::now().timestamp(),
                        "quotas":[{"id":"codex_5h","remainingPct":73,"resetAt":12345}]}});
                }
                let body = body.to_string();
                let msg = format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
                stream.write_all(msg.as_bytes()).await.unwrap();
            }
        });
        let (a,b) = tokio::join!(fetch(&account), fetch(&account));
        for u in [a.unwrap(), b.unwrap()] {
            assert_eq!(u.primary_used_percent, Some(27.0));
            assert_eq!(u.primary_resets_at, Some(12345));
            assert!(u.error.is_none());
        }
        GATES.lock().unwrap().remove(&key);
        let recovered = fetch(&account).await.unwrap();
        assert_eq!(recovered.primary_used_percent, Some(27.0));
        assert!(recovered.error.unwrap().starts_with("缓存"));
        server.await.unwrap();
        GATES.lock().unwrap().remove(&key);
        let offline = fetch(&account).await.unwrap();
        assert_eq!(offline.primary_used_percent, Some(27.0));
        assert!(offline.error.unwrap().contains("协调服务不可用"));
    }

    #[test]
    fn fallback_preserves_reading_and_marks_it_unfit_for_switching() {
        let mut usage = UsageInfo::error("id".into(), String::new());
        usage.error = None;
        assert!(!valid(&usage));
        usage.primary_used_percent = Some(0.0);
        assert!(valid(&usage));
        let sample = Sample { usage, at: 123 };
        let cached = stale(&sample, "offline");
        assert_eq!(cached.primary_used_percent, Some(0.0));
        assert!(cached.error.unwrap().starts_with("缓存"));
        assert!(valid(&sample.usage));
    }
}
