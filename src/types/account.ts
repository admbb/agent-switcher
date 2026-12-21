export type ProviderKind = "codex" | "antigravity";

export type AntigravityTarget = "antigravity" | "cli";

export type AccountStatus =
  | "ok"
  | "rate_limited"
  | "forbidden"
  | "expired"
  | "error";

export interface QuotaMetric {
  id: string;
  label: string;
  /** Remaining quota percentage in [0, 100]. */
  remainingPct: number;
  /** Unix epoch seconds when this quota window resets, if known. */
  resetAt?: number | null;
  /** Window duration in seconds (e.g. 18000 for 5h, 604800 for 7d). */
  windowSeconds?: number | null;
  status?: AccountStatus;
}

export interface UnifiedAccount {
  id: string;
  provider: ProviderKind;
  name: string;
  email: string | null;
  planType: string | null;
  isActive: boolean;
  status: AccountStatus;
  statusReason?: string | null;
  quotas: QuotaMetric[];
  /** Minimum remaining percentage across primary quota pools (0..100). */
  bottleneckPct: number | null;
  warmedUp: boolean;
  /** Unix epoch seconds. */
  lastUsedAt?: number | null;
  /** Unix epoch seconds. */
  createdAt?: number | null;
  /** Codex-specific metadata for preserving existing Codex features. */
  authMode?: "api_key" | "chat_g_p_t" | null;
  subscriptionExpiresAt?: string | null;
  /** Active Antigravity targets for this account (e.g. ["antigravity"], ["cli"]). */
  activeHosts?: AntigravityTarget[] | null;
}

export type AutoSwitchMode = "safe_idle" | "force_restart";

export type AutoSwitchStrategy =
  | "highest_quota"
  | "soonest_reset"
  | "least_recently_used"
  | "custom_priority";

export interface AutoSwitchConfig {
  enabled: boolean;
  thresholdPct: number;
  cooldownMins: number;
  pollIntervalSecs: number;
  mode: AutoSwitchMode;
  preferWarmedUp: boolean;
  strategy: AutoSwitchStrategy;
  priorityOrder: string[];
}

export interface PendingSwitch {
  provider: ProviderKind;
  fromAccountId: string | null;
  fromAccountLabel: string | null;
  targetAccountId: string;
  targetAccountLabel: string;
  reason: string;
  createdAt: number;
  autoTriggered?: boolean;
}

export type AutoSwitchOutcome = "switched" | "pending" | "no_candidate" | "failed";

export interface AutoSwitchEvent {
  provider: ProviderKind;
  fromAccountId: string | null;
  fromAccountLabel: string | null;
  toAccountId: string | null;
  toAccountLabel: string | null;
  reason: string;
  outcome: AutoSwitchOutcome;
  message: string;
  createdAt: number;
}

export interface SwitchReceipt {
  provider: ProviderKind;
  fromAccountId: string | null;
  toAccountId: string;
  switched: boolean;
  pending: boolean;
  restartedClient: boolean;
  message: string;
  pendingSwitch?: PendingSwitch | null;
}

export type UnifiedTrayDisplayMode =
  | "icon_and_session"
  | "active_usage_text"
  | "dual_compact"
  | "hidden";

export interface ProviderSyncedSnapshot {
  provider: ProviderKind;
  accounts: UnifiedAccount[];
  activeAccountId: string | null;
  autoSwitchConfig: AutoSwitchConfig;
  pendingSwitch: PendingSwitch | null;
  autoSwitchEvents?: AutoSwitchEvent[];
  bottleneckPct: number | null;
}

export interface StateSyncedPayload {
  codex: ProviderSyncedSnapshot;
  antigravity: ProviderSyncedSnapshot;
  antigravityTarget?: AntigravityTarget;
  trayDisplayMode: UnifiedTrayDisplayMode;
  updatedAt: number;
}

export const STATE_SYNCED_EVENT = "state-synced";
export const AUTO_SWITCH_EVENT = "auto-switch-event";

export const DEFAULT_AUTO_SWITCH_CONFIG: AutoSwitchConfig = {
  enabled: false,
  thresholdPct: 15,
  cooldownMins: 15,
  pollIntervalSecs: 60,
  mode: "safe_idle",
  preferWarmedUp: true,
  strategy: "highest_quota",
  priorityOrder: [],
};
