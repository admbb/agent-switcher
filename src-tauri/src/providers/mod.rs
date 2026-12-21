//! Unified provider trait and shared cross-platform account/quota data contracts.

pub mod antigravity;
pub mod codex;

use anyhow::Result;
use async_trait::async_trait;
use serde::{Deserialize, Serialize};

use crate::types::TrayDisplayMode;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProviderKind {
    Codex,
    Antigravity,
}

impl ProviderKind {
    pub fn as_str(self) -> &'static str {
        match self {
            ProviderKind::Codex => "codex",
            ProviderKind::Antigravity => "antigravity",
        }
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AntigravityTarget {
    #[default]
    Antigravity,
    Cli,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AccountStatus {
    #[default]
    Ok,
    RateLimited,
    Forbidden,
    Expired,
    Error,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuotaMetric {
    pub id: String,
    pub label: String,
    /// Remaining quota percentage in [0.0, 100.0].
    pub remaining_pct: f64,
    /// Unix epoch seconds when this quota window resets, if known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reset_at: Option<i64>,
    /// Window duration in seconds (e.g. 18000 for 5h, 604800 for 7d).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub window_seconds: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<AccountStatus>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnifiedAccount {
    pub id: String,
    pub provider: ProviderKind,
    pub name: String,
    pub email: Option<String>,
    pub plan_type: Option<String>,
    pub is_active: bool,
    pub status: AccountStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status_reason: Option<String>,
    pub quotas: Vec<QuotaMetric>,
    /// Minimum remaining percentage across primary quota pools (0..100).
    pub bottleneck_pct: Option<f64>,
    pub warmed_up: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_used_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub created_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auth_mode: Option<crate::types::AuthMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subscription_expires_at: Option<String>,
    /// Active Antigravity hosts for this account (e.g. ["antigravity"], ["cli"]).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_hosts: Option<Vec<AntigravityTarget>>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AutoSwitchMode {
    #[default]
    SafeIdle,
    ForceRestart,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AutoSwitchStrategy {
    #[default]
    HighestQuota,
    SoonestReset,
    LeastRecentlyUsed,
    CustomPriority,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct AutoSwitchConfig {
    pub enabled: bool,
    pub threshold_pct: f64,
    pub cooldown_mins: u64,
    pub poll_interval_secs: u64,
    pub mode: AutoSwitchMode,
    pub prefer_warmed_up: bool,
    pub strategy: AutoSwitchStrategy,
    pub priority_order: Vec<String>,
}

impl Default for AutoSwitchConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            threshold_pct: 15.0,
            cooldown_mins: 15,
            poll_interval_secs: 60,
            mode: AutoSwitchMode::SafeIdle,
            prefer_warmed_up: true,
            strategy: AutoSwitchStrategy::HighestQuota,
            priority_order: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingSwitch {
    pub provider: ProviderKind,
    pub from_account_id: Option<String>,
    pub from_account_label: Option<String>,
    pub target_account_id: String,
    pub target_account_label: String,
    pub reason: String,
    pub created_at: i64,
    #[serde(default)]
    pub auto_triggered: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AutoSwitchOutcome {
    Switched,
    Pending,
    NoCandidate,
    Failed,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutoSwitchEvent {
    pub provider: ProviderKind,
    pub from_account_id: Option<String>,
    pub from_account_label: Option<String>,
    pub to_account_id: Option<String>,
    pub to_account_label: Option<String>,
    pub reason: String,
    pub outcome: AutoSwitchOutcome,
    pub message: String,
    pub created_at: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SwitchReceipt {
    pub provider: ProviderKind,
    pub from_account_id: Option<String>,
    pub to_account_id: String,
    pub switched: bool,
    pub pending: bool,
    pub restarted_client: bool,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending_switch: Option<PendingSwitch>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderSyncedSnapshot {
    pub provider: ProviderKind,
    pub accounts: Vec<UnifiedAccount>,
    pub active_account_id: Option<String>,
    pub auto_switch_config: AutoSwitchConfig,
    pub pending_switch: Option<PendingSwitch>,
    #[serde(default)]
    pub auto_switch_events: Vec<AutoSwitchEvent>,
    pub bottleneck_pct: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StateSyncedPayload {
    pub codex: ProviderSyncedSnapshot,
    pub antigravity: ProviderSyncedSnapshot,
    #[serde(default)]
    pub antigravity_target: AntigravityTarget,
    pub tray_display_mode: TrayDisplayMode,
    pub updated_at: i64,
}

pub const STATE_SYNCED_EVENT: &str = "state-synced";
pub const AUTO_SWITCH_EVENT: &str = "auto-switch-event";

/// Compute the bottleneck remaining percentage across quota metrics.
pub fn compute_bottleneck_pct(quotas: &[QuotaMetric]) -> Option<f64> {
    quotas
        .iter()
        .filter(|q| q.remaining_pct.is_finite())
        .map(|q| q.remaining_pct.clamp(0.0, 100.0))
        .fold(None, |acc, val| Some(acc.map_or(val, |a| a.min(val))))
}

#[async_trait]
pub trait AccountProvider: Send + Sync {
    fn kind(&self) -> ProviderKind;
    async fn list_accounts(&self) -> Result<Vec<UnifiedAccount>>;
    async fn fetch_quota(&self, account_id: &str) -> Result<Vec<QuotaMetric>>;
    async fn is_client_busy(&self) -> Result<bool>;
    async fn backup_and_switch(&self, target_id: &str, force: bool) -> Result<SwitchReceipt>;
}
