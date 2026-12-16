//! Shared desktop state. Adapter locks are acquired by adapters, never by callers.
use std::{collections::HashMap, sync::Arc};
use tokio::sync::{Mutex, RwLock};
use tauri::{Emitter, Manager, Runtime};
use crate::providers::{*, codex::CodexProvider, antigravity::AntigravityProvider};

pub struct UnifiedAppState {
    pub codex_lock: Arc<Mutex<()>>,
    pub antigravity_lock: Arc<Mutex<()>>,
    pub codex: CodexProvider,
    pub antigravity: AntigravityProvider,
    configs: RwLock<HashMap<ProviderKind, AutoSwitchConfig>>,
    pub pending_switches: RwLock<HashMap<ProviderKind, PendingSwitch>>,
    pub last_switch_at: RwLock<HashMap<(ProviderKind, String), i64>>,
    pub provider_last_switch_at: RwLock<HashMap<ProviderKind, i64>>,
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
        let codex_lock = Arc::new(Mutex::new(()));
        let antigravity_lock = Arc::new(Mutex::new(()));
        Ok(Self {
            codex: CodexProvider::new(codex_lock.clone()),
            antigravity: AntigravityProvider::with_target(antigravity_lock.clone(), initial_target)?,
            codex_lock, antigravity_lock, configs: RwLock::new(configs),
            pending_switches: RwLock::new(HashMap::new()),
            last_switch_at: RwLock::new(HashMap::new()),
            provider_last_switch_at: RwLock::new(HashMap::new()),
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
    pub async fn set_config(&self, kind: ProviderKind, mut config: AutoSwitchConfig) -> anyhow::Result<AutoSwitchConfig> {
        anyhow::ensure!(config.threshold_pct.is_finite() && (0.0..=100.0).contains(&config.threshold_pct), "Threshold must be between 0 and 100");
        config.poll_interval_secs = config.poll_interval_secs.max(15);
        let mut configs = self.configs.write().await;
        let mut next = configs.clone();
        next.insert(kind, config.clone());
        let dir = crate::auth::get_config_dir()?;
        std::fs::create_dir_all(&dir)?;
        crate::auth::switcher::atomic_write_auth(&dir.join("auto-switch.json"), &serde_json::to_vec_pretty(&next)?)?;
        *configs = next;
        Ok(config)
    }
    pub async fn record_switch(&self, kind: ProviderKind, id: &str) {
        let now = chrono::Utc::now().timestamp();
        self.last_switch_at.write().await.insert((kind, id.into()), now);
        self.provider_last_switch_at.write().await.insert(kind, now);
        self.pending_switches.write().await.remove(&kind);
    }
    pub async fn pending(&self, kind: ProviderKind, target: &str, reason: &str) -> anyhow::Result<PendingSwitch> {
        let accounts = self.provider(kind).list_accounts().await?;
        let active = accounts.iter().find(|a| a.is_active);
        let target = accounts.iter().find(|a| a.id == target).ok_or_else(|| anyhow::anyhow!("Target account no longer exists"))?;
        let pending = PendingSwitch { provider: kind, from_account_id: active.map(|a| a.id.clone()),
            from_account_label: active.map(|a| a.name.clone()), target_account_id: target.id.clone(),
            target_account_label: target.name.clone(), reason: reason.into(), created_at: chrono::Utc::now().timestamp() };
        self.pending_switches.write().await.insert(kind, pending.clone());
        Ok(pending)
    }
    async fn snapshot(&self, kind: ProviderKind) -> ProviderSyncedSnapshot {
        let accounts = self.provider(kind).list_accounts().await.unwrap_or_else(|e| {
            eprintln!("[UnifiedState] {}: {e}", kind.as_str()); Vec::new()
        });
        let active = accounts.iter().find(|a| a.is_active);
        ProviderSyncedSnapshot { provider: kind, active_account_id: active.map(|a| a.id.clone()),
            bottleneck_pct: active.and_then(|a| a.bottleneck_pct), accounts,
            auto_switch_config: self.config(kind).await,
            pending_switch: self.pending_switches.read().await.get(&kind).cloned() }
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
