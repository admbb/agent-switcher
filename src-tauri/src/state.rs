//! Shared desktop state. Adapter locks are acquired by adapters, never by callers.
use std::{collections::HashMap, sync::Arc};
use tokio::sync::{Mutex, Notify, RwLock};
use tauri::{Emitter, Manager, Runtime};
use serde::{Deserialize, Serialize};
use crate::providers::{*, codex::CodexProvider, antigravity::AntigravityProvider};

const MAX_AUTO_SWITCH_EVENTS: usize = 20;

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct PersistedAutoSwitchState {
    last_switch_at: HashMap<String, i64>,
    provider_last_switch_at: HashMap<ProviderKind, i64>,
    events: HashMap<ProviderKind, Vec<AutoSwitchEvent>>,
}

fn switch_key(kind: ProviderKind, id: &str) -> String {
    format!("{}:{id}", kind.as_str())
}

fn parse_switch_key(key: &str) -> Option<(ProviderKind, String)> {
    let (p, id) = key.split_once(':')?;
    let kind = match p {
        "codex" => ProviderKind::Codex,
        "antigravity" => ProviderKind::Antigravity,
        _ => return None,
    };
    Some((kind, id.to_string()))
}

pub struct UnifiedAppState {
    pub codex_lock: Arc<Mutex<()>>,
    pub antigravity_lock: Arc<Mutex<()>>,
    pub codex: CodexProvider,
    pub antigravity: AntigravityProvider,
    configs: RwLock<HashMap<ProviderKind, AutoSwitchConfig>>,
    pub pending_switches: RwLock<HashMap<ProviderKind, PendingSwitch>>,
    pub last_switch_at: RwLock<HashMap<(ProviderKind, String), i64>>,
    pub provider_last_switch_at: RwLock<HashMap<ProviderKind, i64>>,
    pub auto_switch_events: RwLock<HashMap<ProviderKind, Vec<AutoSwitchEvent>>>,
    pub codex_wakeup: Arc<Notify>,
    pub antigravity_wakeup: Arc<Notify>,
    // Serializes decisions and manual switches without re-entering adapter locks.
    pub codex_decision: Mutex<()>,
    pub antigravity_decision: Mutex<()>,
}

impl UnifiedAppState {
    pub fn new() -> anyhow::Result<Self> {
        let dir = crate::auth::get_config_dir()?;
        let path = dir.join("auto-switch.json");
        let configs = match std::fs::read(&path) {
            Ok(bytes) => serde_json::from_slice(&bytes)?,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => HashMap::new(),
            Err(e) => return Err(e.into()),
        };
        let target_path = dir.join("antigravity-target.json");
        let initial_target = match std::fs::read(&target_path) {
            Ok(bytes) => serde_json::from_slice(&bytes).unwrap_or_default(),
            Err(_) => AntigravityTarget::default(),
        };
        let persisted_state = std::fs::read(dir.join("auto-switch-state.json"))
            .ok()
            .and_then(|bytes| serde_json::from_slice::<PersistedAutoSwitchState>(&bytes).ok())
            .unwrap_or_default();
        let last_switch_at = persisted_state
            .last_switch_at
            .into_iter()
            .filter_map(|(k, v)| parse_switch_key(&k).map(|pair| (pair, v)))
            .collect();
        let codex_lock = Arc::new(Mutex::new(()));
        let antigravity_lock = Arc::new(Mutex::new(()));
        Ok(Self {
            codex: CodexProvider::new(codex_lock.clone()),
            antigravity: AntigravityProvider::with_target(antigravity_lock.clone(), initial_target)?,
            codex_lock, antigravity_lock, configs: RwLock::new(configs),
            pending_switches: RwLock::new(HashMap::new()),
            last_switch_at: RwLock::new(last_switch_at),
            provider_last_switch_at: RwLock::new(persisted_state.provider_last_switch_at),
            auto_switch_events: RwLock::new(persisted_state.events),
            codex_wakeup: Arc::new(Notify::new()),
            antigravity_wakeup: Arc::new(Notify::new()),
            codex_decision: Mutex::new(()), antigravity_decision: Mutex::new(()),
        })
    }
    pub fn antigravity_target(&self) -> AntigravityTarget {
        self.antigravity.target()
    }
    pub async fn set_antigravity_target(&self, target: AntigravityTarget) -> anyhow::Result<AntigravityTarget> {
        self.antigravity.set_target(target);
        let dir = crate::auth::get_config_dir()?;
        std::fs::create_dir_all(&dir)?;
        crate::auth::switcher::atomic_write_auth(
            &dir.join("antigravity-target.json"),
            &serde_json::to_vec_pretty(&target)?,
        )?;
        self.pending_switches.write().await.remove(&ProviderKind::Antigravity);
        Ok(target)
    }
    pub async fn reload_from_disk(&self) -> anyhow::Result<()> {
        let dir = crate::auth::get_config_dir()?;
        let path = dir.join("auto-switch.json");
        if let Ok(bytes) = std::fs::read(&path) {
            if let Ok(parsed) = serde_json::from_slice::<HashMap<ProviderKind, AutoSwitchConfig>>(&bytes) {
                *self.configs.write().await = parsed;
            }
        }
        let target_path = dir.join("antigravity-target.json");
        if let Ok(bytes) = std::fs::read(&target_path) {
            if let Ok(target) = serde_json::from_slice::<AntigravityTarget>(&bytes) {
                self.antigravity.set_target(target);
            }
        }
        Ok(())
    }
    pub fn provider(&self, kind: ProviderKind) -> &dyn AccountProvider {
        match kind { ProviderKind::Codex => &self.codex, ProviderKind::Antigravity => &self.antigravity }
    }
    pub fn decision_lock(&self, kind: ProviderKind) -> &Mutex<()> {
        match kind { ProviderKind::Codex => &self.codex_decision, ProviderKind::Antigravity => &self.antigravity_decision }
    }
    pub async fn config(&self, kind: ProviderKind) -> AutoSwitchConfig {
        self.configs.read().await.get(&kind).cloned().unwrap_or_default()
    }
    pub fn wakeup_notify(&self, kind: ProviderKind) -> Arc<Notify> {
        match kind {
            ProviderKind::Codex => self.codex_wakeup.clone(),
            ProviderKind::Antigravity => self.antigravity_wakeup.clone(),
        }
    }
    pub fn wake_scheduler(&self, kind: ProviderKind) {
        self.wakeup_notify(kind).notify_one();
    }
    async fn persist_auto_switch_state(&self) {
        let Ok(dir) = crate::auth::get_config_dir() else { return; };
        let last_switch_at = self.last_switch_at.read().await
            .iter()
            .map(|((kind, id), ts)| (switch_key(*kind, id), *ts))
            .collect();
        let provider_last_switch_at = self.provider_last_switch_at.read().await.clone();
        let events = self.auto_switch_events.read().await.clone();
        let payload = PersistedAutoSwitchState {
            last_switch_at,
            provider_last_switch_at,
            events,
        };
        if std::fs::create_dir_all(&dir).is_ok() {
            if let Ok(bytes) = serde_json::to_vec_pretty(&payload) {
                let _ = crate::auth::switcher::atomic_write_auth(
                    &dir.join("auto-switch-state.json"),
                    &bytes,
                );
            }
        }
    }
    pub async fn set_config(&self, kind: ProviderKind, mut config: AutoSwitchConfig) -> anyhow::Result<AutoSwitchConfig> {
        anyhow::ensure!(config.threshold_pct.is_finite() && (0.0..=100.0).contains(&config.threshold_pct), "Threshold must be between 0 and 100");
        config.poll_interval_secs = config.poll_interval_secs.max(15);
        let mut seen = std::collections::HashSet::new();
        config.priority_order = config
            .priority_order
            .into_iter()
            .map(|id| id.trim().to_string())
            .filter(|id| !id.is_empty() && seen.insert(id.clone()))
            .collect();
        let mut configs = self.configs.write().await;
        let mut next = configs.clone();
        next.insert(kind, config.clone());
        let dir = crate::auth::get_config_dir()?;
        std::fs::create_dir_all(&dir)?;
        crate::auth::switcher::atomic_write_auth(&dir.join("auto-switch.json"), &serde_json::to_vec_pretty(&next)?)?;
        *configs = next;
        drop(configs);
        self.wake_scheduler(kind);
        Ok(config)
    }
    pub async fn record_switch(&self, kind: ProviderKind, id: &str) {
        let now = chrono::Utc::now().timestamp();
        self.last_switch_at.write().await.insert((kind, id.into()), now);
        self.provider_last_switch_at.write().await.insert(kind, now);
        self.pending_switches.write().await.remove(&kind);
        self.persist_auto_switch_state().await;
    }
    pub async fn record_auto_switch_event<R: Runtime>(
        &self,
        app: &tauri::AppHandle<R>,
        event: AutoSwitchEvent,
    ) {
        let should_skip_duplicate = {
            let events = self.auto_switch_events.read().await;
            events.get(&event.provider).and_then(|list| list.first()).is_some_and(|latest| {
                event.outcome == AutoSwitchOutcome::NoCandidate
                    && latest.outcome == AutoSwitchOutcome::NoCandidate
                    && latest.from_account_id == event.from_account_id
                    && latest.reason == event.reason
                    && event.created_at.saturating_sub(latest.created_at) < 600
            })
        };
        if should_skip_duplicate {
            return;
        }
        {
            let mut events = self.auto_switch_events.write().await;
            let list = events.entry(event.provider).or_default();
            list.insert(0, event.clone());
            list.truncate(MAX_AUTO_SWITCH_EVENTS);
        }
        self.persist_auto_switch_state().await;
        let _ = app.emit(AUTO_SWITCH_EVENT, event);
    }
    pub async fn pending(&self, kind: ProviderKind, target: &str, reason: &str) -> anyhow::Result<PendingSwitch> {
        self.pending_with_origin(kind, target, reason, false).await
    }
    pub async fn pending_with_origin(
        &self,
        kind: ProviderKind,
        target: &str,
        reason: &str,
        auto_triggered: bool,
    ) -> anyhow::Result<PendingSwitch> {
        let accounts = self.provider(kind).list_accounts().await?;
        let active = accounts.iter().find(|a| a.is_active);
        let target = accounts.iter().find(|a| a.id == target).ok_or_else(|| anyhow::anyhow!("Target account no longer exists"))?;
        let pending = PendingSwitch {
            provider: kind,
            from_account_id: active.map(|a| a.id.clone()),
            from_account_label: active.map(|a| a.name.clone()),
            target_account_id: target.id.clone(),
            target_account_label: target.name.clone(),
            reason: reason.into(),
            created_at: chrono::Utc::now().timestamp(),
            auto_triggered,
        };
        self.pending_switches.write().await.insert(kind, pending.clone());
        Ok(pending)
    }
    async fn snapshot(&self, kind: ProviderKind) -> ProviderSyncedSnapshot {
        let accounts = self.provider(kind).list_accounts().await.unwrap_or_else(|e| {
            eprintln!("[UnifiedState] {}: {e}", kind.as_str()); Vec::new()
        });
        let active = accounts.iter().find(|a| a.is_active);
        let auto_switch_events = self.auto_switch_events.read().await.get(&kind).cloned().unwrap_or_default();
        ProviderSyncedSnapshot {
            provider: kind,
            active_account_id: active.map(|a| a.id.clone()),
            bottleneck_pct: active.and_then(|a| a.bottleneck_pct),
            accounts,
            auto_switch_config: self.config(kind).await,
            pending_switch: self.pending_switches.read().await.get(&kind).cloned(),
            auto_switch_events,
        }
    }
    pub async fn build_synced_payload(&self) -> StateSyncedPayload {
        StateSyncedPayload { codex: self.snapshot(ProviderKind::Codex).await,
            antigravity: self.snapshot(ProviderKind::Antigravity).await,
            antigravity_target: self.antigravity_target(),
            tray_display_mode: crate::auth::load_app_settings().unwrap_or_default().tray_display_mode,
            updated_at: chrono::Utc::now().timestamp() }
    }
    pub async fn emit_state_synced<R: Runtime>(&self, app: &tauri::AppHandle<R>) {
        let payload = self.build_synced_payload().await;
        #[cfg(desktop)]
        {
            for account in &payload.codex.accounts {
                if let Some(usage) = self.codex.get_cached_usage(&account.id) {
                    crate::tray::cache_unified_usage(usage);
                }
            }
            crate::tray::update_dual_bottlenecks(payload.codex.bottleneck_pct, payload.antigravity.bottleneck_pct);
        }
        let _ = app.emit(STATE_SYNCED_EVENT, payload);
        #[cfg(desktop)]
        crate::tray::refresh(app);
    }
}

pub fn emit_managed<R: Runtime>(app: &tauri::AppHandle<R>) {
    if let Some(state) = app.try_state::<Arc<UnifiedAppState>>() {
        let state = state.inner().clone();
        let app = app.clone();
        tauri::async_runtime::spawn(async move { state.emit_state_synced(&app).await; });
    }
}
