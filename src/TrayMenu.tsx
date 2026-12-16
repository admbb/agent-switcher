import { useCallback, useEffect, useState } from "react";
import {
  DEFAULT_AUTO_SWITCH_CONFIG,
  DEFAULT_WB_AUTO_ROTATE_CONFIG,
  STATE_SYNCED_EVENT,
  WORKBUDDY_UPDATED_EVENT,
  type AccountInfo,
  type AccountStatus,
  type AccountUsageStats,
  type AutoSwitchConfig,
  type DockDisplayMode,
  type PendingSwitch,
  type ProviderKind,
  type StateSyncedPayload,
  type SwitchReceipt,
  type UnifiedAccount,
  type UsageInfo,
  type WorkBuddySnapshot,
  type WorkBuddyTarget,
  type WorkBuddyVariant,
} from "./types";
import { invokeBackend, isTauriRuntime } from "./lib/platform";
import {
  applySyncedPayload,
  createDefaultSyncedState,
  extractAntigravityPoolSummary,
  getBottleneckPct,
  mergeUnifiedCodexAccountIntoUsage,
  normalizeAutoSwitchConfig,
} from "./lib/unifiedAccount";
import { formatSubscriptionExpiryInfo } from "./components/SubscriptionExpiryBadge";
import {
  formatCredits,
  getWorkBuddyAccountLabel,
  isCliActiveAccount,
  isDesktopActiveAccount,
  isExpiringWithin7Days,
  normalizeWorkBuddyVariant,
  sortWorkBuddyAccounts,
} from "./lib/workbuddy";
import {
  applyTheme,
  syncThemeFromStorage,
  THEME_CHANGED_EVENT,
  type ThemeMode,
} from "./lib/theme";
import {
  AUTO_WARMUP_ALL_CHANGED_EVENT,
  readAutoWarmupAllEnabled,
  writeAutoWarmupAllEnabled,
} from "./lib/autoWarmup";

const TRAY_REFRESH_EVENT = "tray-refresh";
const ACCOUNTS_CHANGED_EVENT = "accounts-changed";
const SWITCH_ACCOUNT_BLOCKED_EVENT = "switch-account-blocked";
// Mirrors the backend guard message in process.rs (ensure_codex_not_running).
const CODEX_RUNNING_PREFIX = "Cannot switch accounts while";

function formatError(err: unknown): string {
  if (!err) return "Unknown error";
  if (err instanceof Error && err.message) return err.message;
  if (typeof err === "string") return err;
  try {
    return JSON.stringify(err);
  } catch {
    return "Unknown error";
  }
}

// "plus" -> "Plus". Returns null when there is no usable plan label.
function formatPlan(plan: string | null): string | null {
  const trimmed = plan?.trim();
  if (!trimmed) return null;
  return trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
}

// Color classes for a rate-limit window based on remaining %, matching the main app.
function remainingTone(remaining: number): {
  text: string;
  bar: string;
  dot: string;
  badge: string;
} {
  if (remaining <= 10) {
    return {
      text: "text-red-500 dark:text-red-400",
      bar: "bg-red-500",
      dot: "bg-red-500",
      badge: "bg-red-50 text-red-700 dark:bg-red-900/30 dark:text-red-300",
    };
  }
  if (remaining <= 30) {
    return {
      text: "text-amber-500 dark:text-amber-400",
      bar: "bg-amber-500",
      dot: "bg-amber-500",
      badge: "bg-amber-50 text-amber-700 dark:bg-amber-900/30 dark:text-amber-300",
    };
  }
  return {
    text: "text-green-600 dark:text-green-400",
    bar: "bg-emerald-500",
    dot: "bg-emerald-500",
    badge: "bg-emerald-50 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300",
  };
}

function getRestrictedIndicator(status: AccountStatus): {
  label: string;
  className: string;
} | null {
  switch (status) {
    case "forbidden":
      return {
        label: "403",
        className: "bg-red-100 text-red-700 dark:bg-red-900/40 dark:text-red-300",
      };
    case "rate_limited":
      return {
        label: "429",
        className: "bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300",
      };
    case "expired":
      return {
        label: "EXP",
        className: "bg-orange-100 text-orange-700 dark:bg-orange-900/40 dark:text-orange-300",
      };
    case "error":
      return {
        label: "ERR",
        className: "bg-red-100 text-red-700 dark:bg-red-900/40 dark:text-red-300",
      };
    default:
      return null;
  }
}

// "time until reset" label, e.g. "4小时55分" / "4天18小时" / "即将重置".
function formatResetAt(resetAt: number | null | undefined): string | null {
  if (!resetAt) return null;

  const diff = resetAt - Math.floor(Date.now() / 1000);
  if (diff <= 0) return "即将重置";
  if (diff < 60) return `${diff}秒`;
  if (diff < 3600) return `${Math.floor(diff / 60)}分`;
  if (diff < 86_400) {
    return `${Math.floor(diff / 3600)}小时${Math.floor((diff % 3600) / 60)}分`;
  }
  return `${Math.floor(diff / 86_400)}天${Math.floor((diff % 86_400) / 3600)}小时`;
}

function formatExactResetTime(
  resetAt: number | null | undefined,
  isWeekly: boolean
): string | null {
  if (!resetAt) return null;

  const date = new Date(resetAt * 1000);
  const diff = resetAt - Math.floor(Date.now() / 1000);

  if (isWeekly && diff > 86_400) {
    return `${date.getMonth() + 1}月${date.getDate()}日`;
  }

  const hours = String(date.getHours()).padStart(2, "0");
  const minutes = String(date.getMinutes()).padStart(2, "0");

  return `${hours}:${minutes}`;
}

function formatTokens(tokens: number | null | undefined): string {
  if (tokens === null || tokens === undefined || !Number.isFinite(tokens)) return "--";
  const abs = Math.abs(tokens);
  if (abs >= 1_000_000_000) return `${(tokens / 1_000_000_000).toFixed(1)}B`;
  if (abs >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (abs >= 1_000) return `${(tokens / 1_000).toFixed(1)}K`;
  return `${tokens}`;
}

function dayKey(offset: number): string {
  const date = new Date();
  date.setDate(date.getDate() - offset);
  const year = date.getFullYear();
  const month = `${date.getMonth() + 1}`.padStart(2, "0");
  const day = `${date.getDate()}`.padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function sumDailyTokens(stats: AccountUsageStats, days: number): number {
  const keys = new Set(Array.from({ length: days }, (_, index) => dayKey(index)));
  return stats.daily.reduce((total, day) => (keys.has(day.date) ? total + day.tokens : total), 0);
}

function retainUsageForAccounts(
  usageById: Record<string, UsageInfo>,
  accounts: AccountInfo[]
): Record<string, UsageInfo> {
  return Object.fromEntries(
    accounts.flatMap((account) =>
      usageById[account.id] ? [[account.id, usageById[account.id]]] : []
    )
  );
}

type TrayTab = ProviderKind | "workbuddy";

function TrayMenu() {
  const [activeTab, setActiveTab] = useState<TrayTab>("codex");
  const [wbVariant, setWbVariant] = useState<WorkBuddyVariant>("cn");
  const [wbTarget, setWbTarget] = useState<WorkBuddyTarget>("workbuddy");
  const [wbSnapshot, setWbSnapshot] = useState<WorkBuddySnapshot | null>(null);
  const [wbLoading, setWbLoading] = useState(false);
  const [accounts, setAccounts] = useState<AccountInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [switchingId, setSwitchingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [usageById, setUsageById] = useState<Record<string, UsageInfo>>({});
  const [statsById, setStatsById] = useState<Record<string, AccountUsageStats>>({});
  const [refreshing, setRefreshing] = useState(false);
  const [autoWarmupAllEnabled, setAutoWarmupAllEnabled] = useState(readAutoWarmupAllEnabled);
  const [dockDisplayMode, setDockDisplayMode] = useState<DockDisplayMode | null>(null);

  const [syncedState, setSyncedState] = useState<StateSyncedPayload>(createDefaultSyncedState);
  const [agLoading, setAgLoading] = useState(true);
  const [togglingAutoSwitch, setTogglingAutoSwitch] = useState(false);
  const [pendingActionBusy, setPendingActionBusy] = useState(false);

  // Fetch each Codex account's rate-limit usage in parallel; rows fill in as they land.
  const loadUsage = useCallback(async (list: AccountInfo[]) => {
    await Promise.all(
      list.map(async (account) => {
        try {
          const usage = await invokeBackend<UsageInfo>("get_usage", {
            accountId: account.id,
          });
          setUsageById((prev) => ({ ...prev, [account.id]: usage }));
        } catch (err) {
          setUsageById((prev) => ({
            ...prev,
            [account.id]: {
              account_id: account.id,
              plan_type: account.plan_type,
              primary_used_percent: null,
              primary_window_minutes: null,
              primary_resets_at: null,
              secondary_used_percent: null,
              secondary_window_minutes: null,
              secondary_resets_at: null,
              has_credits: null,
              unlimited_credits: null,
              credits_balance: null,
              error: formatError(err),
            },
          }));
        }
      })
    );
  }, []);

  const loadActiveStats = useCallback(async (list: AccountInfo[]) => {
    const active = list.find((account) => account.is_active);
    if (!active) return;

    try {
      const stats = await invokeBackend<AccountUsageStats>("get_account_usage_stats", {
        accountId: active.id,
      });
      setStatsById((prev) => ({ ...prev, [active.id]: stats }));
    } catch (err) {
      setStatsById((prev) => ({
        ...prev,
        [active.id]: {
          account_id: active.id,
          available: false,
          source: "Codex usage stats via ChatGPT backend",
          generated_at: null,
          stats_as_of: null,
          summary: {
            lifetime_tokens: null,
            peak_daily_tokens: null,
            longest_task_seconds: null,
            current_streak_days: null,
            longest_streak_days: null,
          },
          activity: {
            fast_mode_percent: null,
            reasoning_effort: null,
            reasoning_effort_percent: null,
            skills_explored: null,
            total_skills_used: null,
            total_threads: null,
          },
          daily: [],
          top_invocations: [],
          reset_credits: null,
          error: formatError(err),
        },
      }));
    }
  }, []);

  const loadDockDisplayMode = useCallback(async () => {
    try {
      const mode = await invokeBackend<DockDisplayMode | null>("get_dock_display_mode");
      setDockDisplayMode(mode);
    } catch {
      setDockDisplayMode(null);
    }
  }, []);

  const loadUnifiedState = useCallback(async () => {
    try {
      const payload = await invokeBackend<StateSyncedPayload>("get_synced_state", {});
      setSyncedState((prev) => applySyncedPayload(prev, payload));
    } catch {
      // Fallback to individual unified IPC calls when get_synced_state isn't available.
      try {
        const [agAccountsRes, codexCfgRes, agCfgRes, codexPendingRes, agPendingRes] =
          await Promise.allSettled([
            invokeBackend<UnifiedAccount[]>("list_unified_accounts", {
              provider: "antigravity",
            }),
            invokeBackend<AutoSwitchConfig>("get_auto_switch_config", {
              provider: "codex",
            }),
            invokeBackend<AutoSwitchConfig>("get_auto_switch_config", {
              provider: "antigravity",
            }),
            invokeBackend<PendingSwitch | null>("get_pending_switch", {
              provider: "codex",
            }),
            invokeBackend<PendingSwitch | null>("get_pending_switch", {
              provider: "antigravity",
            }),
          ]);

        setSyncedState((prev) =>
          applySyncedPayload(prev, {
            codex: {
              ...prev.codex,
              autoSwitchConfig:
                codexCfgRes.status === "fulfilled"
                  ? normalizeAutoSwitchConfig(codexCfgRes.value)
                  : prev.codex.autoSwitchConfig,
              pendingSwitch:
                codexPendingRes.status === "fulfilled"
                  ? codexPendingRes.value ?? null
                  : prev.codex.pendingSwitch,
            },
            antigravity: {
              ...prev.antigravity,
              accounts:
                agAccountsRes.status === "fulfilled" && Array.isArray(agAccountsRes.value)
                  ? agAccountsRes.value
                  : prev.antigravity.accounts,
              autoSwitchConfig:
                agCfgRes.status === "fulfilled"
                  ? normalizeAutoSwitchConfig(agCfgRes.value)
                  : prev.antigravity.autoSwitchConfig,
              pendingSwitch:
                agPendingRes.status === "fulfilled"
                  ? agPendingRes.value ?? null
                  : prev.antigravity.pendingSwitch,
            },
          })
        );
      } catch {
        // Ignore fallback failure; existing Codex tray continues working.
      }
    } finally {
      setAgLoading(false);
    }
  }, []);

  const load = useCallback(async () => {
    try {
      void loadDockDisplayMode();
      void loadUnifiedState();
      const list = await invokeBackend<AccountInfo[]>("list_accounts");
      setAccounts(list);
      setUsageById((prev) => retainUsageForAccounts(prev, list));
      setError(null);
      void loadUsage(list); // Don't block the list render on the usage calls.
      void loadActiveStats(list);
    } catch (err) {
      setError(formatError(err));
    } finally {
      setLoading(false);
    }
  }, [loadActiveStats, loadDockDisplayMode, loadUnifiedState, loadUsage]);

  // Initial load on mount.
  useEffect(() => {
    void load();
  }, [load]);

  // Manual refresh: re-pull active provider accounts and fetch fresh usage/quotas.
  const handleRefresh = useCallback(async () => {
    setRefreshing(true);
    try {
      if (activeTab === "workbuddy") {
        await invokeBackend("wb_refresh_credits", { variant: wbVariant });
        const snap = await invokeBackend<WorkBuddySnapshot>("wb_get_snapshot");
        setWbSnapshot(snap);
        setError(null);
      } else if (activeTab === "antigravity") {
        let enriched: UnifiedAccount[];
        try {
          enriched = await invokeBackend<UnifiedAccount[]>("refresh_provider_quotas", {
            provider: "antigravity",
          });
        } catch {
          const agList = await invokeBackend<UnifiedAccount[]>("list_unified_accounts", {
            provider: "antigravity",
          });
          const quotaResults = await Promise.allSettled(
            agList.map((account) =>
              invokeBackend<UnifiedAccount["quotas"]>("fetch_unified_quota", {
                provider: "antigravity",
                accountId: account.id,
              })
            )
          );
          enriched = agList.map((account, index) => {
            const result = quotaResults[index];
            if (result?.status === "fulfilled") {
              return {
                ...account,
                quotas: result.value,
                bottleneckPct: getBottleneckPct(result.value),
              };
            }
            return account;
          });
        }
        setSyncedState((prev) =>
          applySyncedPayload(prev, {
            antigravity: {
              ...prev.antigravity,
              accounts: enriched,
            },
          })
        );
        setError(null);
      } else {
        const list = await invokeBackend<AccountInfo[]>("list_accounts");
        setAccounts(list);
        setUsageById((prev) => retainUsageForAccounts(prev, list));
        setError(null);
        await Promise.all([loadUsage(list), loadActiveStats(list)]);
      }
      void loadUnifiedState();
    } catch (err) {
      setError(formatError(err));
    } finally {
      setRefreshing(false);
    }
  }, [activeTab, loadActiveStats, loadUnifiedState, loadUsage]);

  const handleAutoWarmupToggle = useCallback(async () => {
    const next = !autoWarmupAllEnabled;
    setAutoWarmupAllEnabled(next);
    try {
      if (isTauriRuntime()) {
        // The main window may be suspended, so tell the native scheduler directly.
        await invokeBackend("set_auto_warmup_config", { enabledAll: next });
      }
      writeAutoWarmupAllEnabled(next);
      if (isTauriRuntime()) {
        const { emit } = await import("@tauri-apps/api/event");
        await emit(AUTO_WARMUP_ALL_CHANGED_EVENT, next);
      }
    } catch (err) {
      setAutoWarmupAllEnabled(!next);
      setError(formatError(err));
    }
  }, [autoWarmupAllEnabled]);

  const loadWorkBuddy = useCallback(async () => {
    setWbLoading(true);
    try {
      const snap = await invokeBackend<WorkBuddySnapshot>("wb_get_snapshot");
      setWbSnapshot(snap);
    } catch {
      // Ignore transient errors in tray
    } finally {
      setWbLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadWorkBuddy();
  }, [loadWorkBuddy]);

  const handleToggleAutoSwitch = useCallback(async () => {
    if (activeTab === "workbuddy") {
      const currentRot = wbSnapshot?.autoRotateConfig ?? DEFAULT_WB_AUTO_ROTATE_CONFIG;
      const nextRot = { ...currentRot, enabled: !currentRot.enabled };
      setTogglingAutoSwitch(true);
      setError(null);
      try {
        const saved = await invokeBackend<typeof nextRot>("wb_save_auto_rotate_config", {
          config: nextRot,
        });
        setWbSnapshot((prev) => (prev ? { ...prev, autoRotateConfig: saved ?? nextRot } : prev));
      } catch (err) {
        setError(formatError(err));
      } finally {
        setTogglingAutoSwitch(false);
      }
      return;
    }
    const currentConfig =
      syncedState[activeTab]?.autoSwitchConfig ?? DEFAULT_AUTO_SWITCH_CONFIG;
    const nextConfig: AutoSwitchConfig = {
      ...currentConfig,
      enabled: !currentConfig.enabled,
    };
    setTogglingAutoSwitch(true);
    setError(null);
    setSyncedState((prev) => ({
      ...prev,
      [activeTab]: {
        ...prev[activeTab],
        autoSwitchConfig: nextConfig,
      },
    }));
    try {
      const saved = await invokeBackend<AutoSwitchConfig>("set_auto_switch_config", {
        provider: activeTab,
        config: nextConfig,
      });
      setSyncedState((prev) => ({
        ...prev,
        [activeTab]: {
          ...prev[activeTab],
          autoSwitchConfig: normalizeAutoSwitchConfig(saved ?? nextConfig),
        },
      }));
    } catch (err) {
      setSyncedState((prev) => ({
        ...prev,
        [activeTab]: {
          ...prev[activeTab],
          autoSwitchConfig: currentConfig,
        },
      }));
      setError(formatError(err));
    } finally {
      setTogglingAutoSwitch(false);
    }
  }, [activeTab, syncedState, wbSnapshot]);

  const handleDockDisplayMode = useCallback(
    async (mode: DockDisplayMode) => {
      const previous = dockDisplayMode;
      setDockDisplayMode(mode);
      try {
        const next = await invokeBackend<DockDisplayMode | null>("set_dock_display_mode", {
          mode,
        });
        setDockDisplayMode(next);
      } catch (err) {
        setDockDisplayMode(previous);
        setError(formatError(err));
      }
    },
    [dockDisplayMode]
  );

  // Reload when the tray is reopened or state/accounts change elsewhere.
  useEffect(() => {
    if (!isTauriRuntime()) return;
    let disposed = false;
    let unlistenRefresh: (() => void) | undefined;
    let unlistenChanged: (() => void) | undefined;
    let unlistenTheme: (() => void) | undefined;
    let unlistenAutoWarmup: (() => void) | undefined;
    let unlistenStateSynced: (() => void) | undefined;
    let unlistenWorkBuddy: (() => void) | undefined;

    void (async () => {
      const { listen } = await import("@tauri-apps/api/event");
      const stopRefresh = await listen(TRAY_REFRESH_EVENT, () => {
        syncThemeFromStorage();
        setAutoWarmupAllEnabled(readAutoWarmupAllEnabled());
        void load();
        void loadWorkBuddy();
      });
      const stopWorkBuddy = await listen(WORKBUDDY_UPDATED_EVENT, () => {
        if (!disposed) void loadWorkBuddy();
      });
      const stopChanged = await listen(ACCOUNTS_CHANGED_EVENT, () => void load());
      const stopTheme = await listen<ThemeMode>(THEME_CHANGED_EVENT, ({ payload }) => {
        if (payload === "light" || payload === "dark") {
          applyTheme(payload);
        }
      });
      const stopAutoWarmup = await listen<boolean>(
        AUTO_WARMUP_ALL_CHANGED_EVENT,
        ({ payload }) => {
          if (typeof payload === "boolean") {
            setAutoWarmupAllEnabled(payload);
          }
        }
      );
      const stopStateSynced = await listen<StateSyncedPayload>(
        STATE_SYNCED_EVENT,
        ({ payload }) => {
          if (disposed || !payload) return;
          setSyncedState((prev) => applySyncedPayload(prev, payload));
          setAgLoading(false);
          const codexAccounts = payload.codex?.accounts ?? [];
          if (codexAccounts.length > 0) {
            setUsageById((prev) => {
              let changed = false;
              const next = { ...prev };
              for (const unified of codexAccounts) {
                const merged = mergeUnifiedCodexAccountIntoUsage(prev[unified.id], unified);
                if (merged && JSON.stringify(merged) !== JSON.stringify(prev[unified.id])) {
                  next[unified.id] = merged;
                  changed = true;
                }
              }
              return changed ? next : prev;
            });
          }
          void invokeBackend<AccountInfo[]>("list_accounts")
            .then((list) => {
              if (!disposed) {
                setAccounts(list);
                setUsageById((prev) => retainUsageForAccounts(prev, list));
              }
            })
            .catch(() => {});
        }
      );

      if (disposed) {
        stopRefresh();
        stopChanged();
        stopTheme();
        stopAutoWarmup();
        stopStateSynced();
        stopWorkBuddy();
      } else {
        unlistenRefresh = stopRefresh;
        unlistenChanged = stopChanged;
        unlistenTheme = stopTheme;
        unlistenAutoWarmup = stopAutoWarmup;
        unlistenStateSynced = stopStateSynced;
        unlistenWorkBuddy = stopWorkBuddy;
      }
    })();

    return () => {
      disposed = true;
      unlistenRefresh?.();
      unlistenChanged?.();
      unlistenTheme?.();
      unlistenAutoWarmup?.();
      unlistenStateSynced?.();
      unlistenWorkBuddy?.();
    };
  }, [load, loadWorkBuddy]);

  const handleSwitch = useCallback(async (account: AccountInfo) => {
    if (account.is_active) {
      void invokeBackend("hide_tray_window");
      return;
    }
    try {
      setSwitchingId(account.id);
      setError(null);
      await invokeBackend("switch_account", { accountId: account.id });
      // Notify the main window immediately so its active-account state stays in
      // sync without waiting on the backend accounts-file watcher (~1s poll).
      if (isTauriRuntime()) {
        const { emit } = await import("@tauri-apps/api/event");
        await emit(ACCOUNTS_CHANGED_EVENT);
      }
      void invokeBackend("hide_tray_window");
    } catch (err) {
      const message = formatError(err);
      // Codex is running: hand off to the main window's force-close flow.
      if (message.startsWith(CODEX_RUNNING_PREFIX)) {
        if (isTauriRuntime()) {
          const { emit } = await import("@tauri-apps/api/event");
          await emit(SWITCH_ACCOUNT_BLOCKED_EVENT, {
            accountId: account.id,
            error: message,
          });
        }
        void invokeBackend("open_main_window"); // focus main + hide tray
        return;
      }
      setError(message);
    } finally {
      setSwitchingId(null);
    }
  }, []);

  const activeAgTarget = syncedState.antigravityTarget ?? "antigravity";

  const handleSetAgTarget = useCallback(
    async (target: "antigravity" | "cli") => {
      if (target === activeAgTarget) return;
      try {
        const saved = await invokeBackend<"antigravity" | "cli">("set_antigravity_target", {
          target,
        });
        setSyncedState((prev) => ({
          ...prev,
          antigravityTarget: saved === "cli" ? "cli" : "antigravity",
        }));
        void load();
      } catch (err) {
        setError(formatError(err));
      }
    },
    [activeAgTarget, load]
  );

  const handleSwitchAg = useCallback(
    async (account: UnifiedAccount) => {
      if (account.isActive) {
        void invokeBackend("hide_tray_window");
        return;
      }
      try {
        setSwitchingId(account.id);
        setError(null);
        const receipt = await invokeBackend<SwitchReceipt>("switch_unified_account", {
          provider: "antigravity",
          targetId: account.id,
          target: activeAgTarget,
        });
        if (receipt.pending && receipt.pendingSwitch) {
          setSyncedState((prev) => ({
            ...prev,
            antigravity: {
              ...prev.antigravity,
              pendingSwitch: receipt.pendingSwitch ?? prev.antigravity.pendingSwitch,
            },
          }));
          return;
        }
        if (receipt.switched) {
          setSyncedState((prev) => ({
            ...prev,
            antigravity: {
              ...prev.antigravity,
              accounts: prev.antigravity.accounts.map((item) => ({
                ...item,
                isActive: item.id === receipt.toAccountId,
              })),
              activeAccountId: receipt.toAccountId,
              pendingSwitch: null,
            },
          }));
          void invokeBackend("hide_tray_window");
        }
      } catch (err) {
        setError(formatError(err));
      } finally {
        setSwitchingId(null);
      }
    },
    [activeAgTarget]
  );

  const handleSwitchWb = useCallback(
    async (accountId: string) => {
      try {
        setSwitchingId(accountId);
        setError(null);
        await invokeBackend("wb_switch_account", {
          accountId,
          target: wbTarget,
          restart: true,
        });
        await loadWorkBuddy();
        void invokeBackend("hide_tray_window");
      } catch (err) {
        setError(formatError(err));
      } finally {
        setSwitchingId(null);
      }
    },
    [wbTarget, loadWorkBuddy]
  );

  const handleQuickConfirmPending = useCallback(async () => {
    if (activeTab === "workbuddy") return;
    setPendingActionBusy(true);
    setError(null);
    try {
      const receipt = await invokeBackend<SwitchReceipt>("confirm_pending_switch", {
        provider: activeTab,
        force: true,
      });
      if (receipt.switched) {
        void load();
        void invokeBackend("hide_tray_window");
      } else if (receipt.message) {
        setError(receipt.message);
      }
    } catch (err) {
      setError(formatError(err));
    } finally {
      setPendingActionBusy(false);
    }
  }, [activeTab, load]);

  const handleQuickDismissPending = useCallback(async () => {
    if (activeTab === "workbuddy") return;
    setPendingActionBusy(true);
    setError(null);
    try {
      await invokeBackend<void>("dismiss_pending_switch", { provider: activeTab });
      setSyncedState((prev) => ({
        ...prev,
        [activeTab]: {
          ...prev[activeTab],
          pendingSwitch: null,
        },
      }));
    } catch (err) {
      setError(formatError(err));
    } finally {
      setPendingActionBusy(false);
    }
  }, [activeTab]);

  const sortedCodexAccounts = [...accounts].sort(
    (a, b) => Number(b.is_active) - Number(a.is_active)
  );
  const agAccounts = [...syncedState.antigravity.accounts].sort(
    (a, b) => Number(b.isActive) - Number(a.isActive)
  );
  const wbAccounts = wbSnapshot
    ? sortWorkBuddyAccounts(
        wbSnapshot.accounts.filter((a) => normalizeWorkBuddyVariant(a.variant) === wbVariant),
        wbSnapshot.creditsById,
        "expiry_asc"
      ).sort((a, b) => {
        const aAct =
          wbTarget === "cli"
            ? isCliActiveAccount(a, wbSnapshot.cliStatus)
            : isDesktopActiveAccount(a, wbSnapshot.cnStatus, wbSnapshot.aiStatus);
        const bAct =
          wbTarget === "cli"
            ? isCliActiveAccount(b, wbSnapshot.cliStatus)
            : isDesktopActiveAccount(b, wbSnapshot.cnStatus, wbSnapshot.aiStatus);
        return Number(bAct) - Number(aAct);
      })
    : [];
  const activePendingSwitch =
    activeTab === "workbuddy" ? null : syncedState[activeTab].pendingSwitch;
  const activeAutoSwitchEnabled =
    activeTab === "workbuddy"
      ? (wbSnapshot?.autoRotateConfig?.enabled ?? false)
      : syncedState[activeTab].autoSwitchConfig.enabled;

  return (
    <div className="flex h-screen w-screen flex-col overflow-hidden rounded-xl border border-gray-200 bg-white text-gray-900 shadow-2xl dark:border-gray-700 dark:bg-gray-900 dark:text-gray-100">
      {/* Header with Mini Segmented Tab Switcher */}
      <div className="flex items-center gap-1.5 border-b border-gray-100 px-2.5 py-2 dark:border-gray-800">
        <div
          role="tablist"
          aria-label="Tray platform"
          className="inline-flex items-center rounded-lg bg-gray-100 p-0.5 dark:bg-gray-800"
        >
          {(
            [
              { id: "codex", label: "Codex" },
              { id: "antigravity", label: "AG" },
              { id: "workbuddy", label: "WB" },
            ] as const
          ).map((tab) => {
            const selected = activeTab === tab.id;
            const hasPending =
              tab.id !== "workbuddy" && syncedState[tab.id].pendingSwitch !== null;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={selected}
                onClick={() => {
                  setActiveTab(tab.id);
                  setError(null);
                }}
                className={`inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-semibold transition-colors ${
                  selected
                    ? "bg-white text-gray-900 shadow-sm dark:bg-gray-900 dark:text-gray-100"
                    : "text-gray-600 hover:text-gray-900 dark:text-gray-400 dark:hover:text-gray-100"
                }`}
              >
                <span>{tab.label}</span>
                {hasPending && (
                  <span className="h-1.5 w-1.5 rounded-full bg-amber-500" />
                )}
              </button>
            );
          })}
        </div>

        <div className="ml-auto flex items-center gap-1">
          {activeTab === "workbuddy" && (
            <>
              <div className="inline-flex items-center rounded-md bg-gray-100 p-0.5 dark:bg-gray-800">
                {(
                  [
                    { id: "cn", label: "国内" },
                    { id: "ai", label: "国际" },
                  ] as const
                ).map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => setWbVariant(opt.id)}
                    className={`rounded px-1.5 py-0.5 text-[10px] font-semibold transition-colors ${
                      wbVariant === opt.id
                        ? "bg-white text-gray-900 shadow-sm dark:bg-gray-900 dark:text-gray-100"
                        : "text-gray-600 dark:text-gray-400"
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
              <div className="inline-flex items-center rounded-md bg-gray-100 p-0.5 dark:bg-gray-800">
                {(
                  [
                    { id: "workbuddy", label: "桌面" },
                    { id: "cli", label: "CLI" },
                  ] as const
                ).map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => setWbTarget(opt.id)}
                    className={`rounded px-1.5 py-0.5 text-[10px] font-semibold transition-colors ${
                      wbTarget === opt.id
                        ? "bg-white text-gray-900 shadow-sm dark:bg-gray-900 dark:text-gray-100"
                        : "text-gray-600 dark:text-gray-400"
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </>
          )}
          {activeTab === "antigravity" && (
            <div
              role="group"
              aria-label="Antigravity target"
              className="inline-flex items-center rounded-md bg-gray-100 p-0.5 dark:bg-gray-800"
            >
              {(
                [
                  { id: "antigravity", label: "AG" },
                  { id: "cli", label: "CLI" },
                ] as const
              ).map((opt) => {
                const selected = activeAgTarget === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => void handleSetAgTarget(opt.id)}
                    className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-semibold transition-colors ${
                      selected
                        ? "bg-white text-gray-900 shadow-sm dark:bg-gray-900 dark:text-gray-100"
                        : "text-gray-600 hover:text-gray-900 dark:text-gray-400 dark:hover:text-gray-100"
                    }`}
                  >
                    {selected && <span className="h-1 w-1 rounded-full bg-emerald-500" />}
                    <span>{opt.label}</span>
                  </button>
                );
              })}
            </div>
          )}
          {activeTab === "codex" && (
            <button
              onClick={() => void handleAutoWarmupToggle()}
              disabled={accounts.length === 0}
              title={
                autoWarmupAllEnabled
                  ? "关闭所有 Codex 账号的自动预热"
                  : "开启所有 Codex 账号的自动预热"
              }
              className={`rounded-md px-2 py-1 text-[11px] font-semibold transition-colors disabled:opacity-50 ${
                autoWarmupAllEnabled
                  ? "bg-emerald-50 text-emerald-700 hover:bg-emerald-100 dark:bg-emerald-900/20 dark:text-emerald-300 dark:hover:bg-emerald-900/30"
                  : "bg-gray-100 text-gray-700 hover:bg-gray-200 dark:bg-gray-800 dark:text-gray-200 dark:hover:bg-gray-700"
              }`}
            >
              ⚡ {autoWarmupAllEnabled ? "开" : "关"}
            </button>
          )}
          <button
            onClick={() => void handleRefresh()}
            disabled={refreshing}
            title="刷新额度"
            className="flex h-6 w-6 items-center justify-center rounded-md text-gray-500 transition-colors hover:bg-gray-100 hover:text-gray-900 disabled:opacity-50 dark:text-gray-400 dark:hover:bg-gray-800 dark:hover:text-gray-100"
          >
            <span
              className={`text-base leading-none ${
                refreshing ? "inline-block animate-spin" : ""
              }`}
            >
              ↻
            </span>
          </button>
        </div>
      </div>

      {/* Compact single-line PendingSwitch notice */}
      {activePendingSwitch && (
        <div className="flex items-center gap-1.5 border-b border-amber-200 bg-amber-50 px-2.5 py-1.5 text-[11px] text-amber-900 dark:border-amber-800/70 dark:bg-amber-950/40 dark:text-amber-200">
          <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-500" />
          <span
            className="min-w-0 flex-1 truncate font-medium"
            title={`${activePendingSwitch.reason} → ${activePendingSwitch.targetAccountLabel}`}
          >
            切至 → {activePendingSwitch.targetAccountLabel}
          </span>
          <button
            type="button"
            disabled={pendingActionBusy}
            onClick={() => void handleQuickConfirmPending()}
            className="shrink-0 rounded bg-amber-600 px-1.5 py-0.5 text-[10px] font-semibold text-white hover:bg-amber-700 disabled:opacity-50"
          >
            切换
          </button>
          <button
            type="button"
            disabled={pendingActionBusy}
            onClick={() => void handleQuickDismissPending()}
            className="shrink-0 rounded bg-amber-200/70 px-1.5 py-0.5 text-[10px] font-medium text-amber-900 hover:bg-amber-200 disabled:opacity-50 dark:bg-amber-900/50 dark:text-amber-200 dark:hover:bg-amber-900/70"
          >
            忽略
          </button>
        </div>
      )}

      {/* Account List — fills remaining tray height cleanly with sleek thin scrollbar */}
      <div className="tray-scroll flex-1 min-h-0 overflow-y-auto px-2 py-1.5">
        {activeTab === "workbuddy" ? (
          wbLoading && !wbSnapshot ? (
            <div className="px-2 py-6 text-center text-xs text-gray-500 dark:text-gray-400">
              加载 WorkBuddy 账号中...
            </div>
          ) : wbAccounts.length === 0 ? (
            <div className="px-2 py-6 text-center text-xs text-gray-500 dark:text-gray-400">
              暂无 WorkBuddy {wbVariant === "cn" ? "国内版" : "国际版"}账号
            </div>
          ) : (
            <div className="space-y-0.5">
              {wbAccounts.map((acc) => {
                const label = getWorkBuddyAccountLabel(acc);
                const desktopActive = isDesktopActiveAccount(
                  acc,
                  wbSnapshot?.cnStatus,
                  wbSnapshot?.aiStatus
                );
                const cliActive = isCliActiveAccount(acc, wbSnapshot?.cliStatus);
                const isActive = wbTarget === "cli" ? cliActive : desktopActive;
                const credit = wbSnapshot?.creditsById[acc.id];
                const expiringSoon = isExpiringWithin7Days(credit);
                const remaining = credit?.ok ? credit.totalRemaining : null;
                return (
                  <button
                    key={acc.id}
                    type="button"
                    disabled={switchingId !== null}
                    onClick={() => void handleSwitchWb(acc.id)}
                    className={`flex w-full items-center gap-1.5 rounded-lg px-2 py-1.5 text-left transition-colors disabled:opacity-60 ${
                      isActive
                        ? "bg-gray-100 dark:bg-gray-800"
                        : "hover:bg-gray-100 dark:hover:bg-gray-800"
                    }`}
                  >
                    <span className="flex h-4 w-4 shrink-0 items-center justify-center">
                      {isActive && (
                        <svg
                          className="h-4 w-4 text-emerald-500"
                          viewBox="0 0 20 20"
                          fill="currentColor"
                        >
                          <path
                            fillRule="evenodd"
                            d="M16.7 5.3a1 1 0 010 1.4l-7.5 7.5a1 1 0 01-1.4 0L3.3 9.7a1 1 0 011.4-1.4l3.3 3.3 6.8-6.8a1 1 0 011.4 0z"
                            clipRule="evenodd"
                          />
                        </svg>
                      )}
                    </span>
                    <span className="min-w-0 flex-1 truncate text-xs font-medium text-gray-900 dark:text-gray-100">
                      {label}
                    </span>
                    {expiringSoon && (
                      <span
                        className="shrink-0 rounded bg-amber-100 px-1 py-0.5 text-[9px] font-semibold text-amber-800 dark:bg-amber-900/40 dark:text-amber-300"
                        title="7 天内有积分到期"
                      >
                        临期
                      </span>
                    )}
                    <span className="shrink-0 rounded bg-gray-100 px-1.5 py-0.5 font-mono text-[11px] font-semibold tabular-nums text-gray-700 dark:bg-gray-800 dark:text-gray-200">
                      {remaining !== null && remaining !== undefined
                        ? formatCredits(remaining)
                        : "--"}
                    </span>
                    {switchingId === acc.id && (
                      <span className="shrink-0 text-xs text-gray-400">...</span>
                    )}
                  </button>
                );
              })}
            </div>
          )
        ) : activeTab === "codex" ? (
          loading ? (
            <div className="px-2 py-6 text-center text-xs text-gray-500 dark:text-gray-400">
              加载中...
            </div>
          ) : accounts.length === 0 ? (
            <div className="px-2 py-6 text-center text-xs text-gray-500 dark:text-gray-400">
              暂无已配置的账号
            </div>
          ) : (
            sortedCodexAccounts.map((account) => {
              const plan = formatPlan(account.plan_type);
              const subInfo = account.subscription_expires_at
                ? formatSubscriptionExpiryInfo(account.subscription_expires_at)
                : null;
              const usage = usageById[account.id];
              const stats = statsById[account.id];
              const windows =
                usage && !usage.error
                  ? ([
                      {
                        label: "5小时",
                        used: usage.primary_used_percent,
                        resetAt: usage.primary_resets_at,
                      },
                      {
                        label: "周额度",
                        used: usage.secondary_used_percent,
                        resetAt: usage.secondary_resets_at,
                      },
                    ].filter((w) => w.used != null) as {
                      label: string;
                      used: number;
                      resetAt: number | null;
                    }[])
                  : [];

              return (
                <button
                  key={account.id}
                  onClick={() => void handleSwitch(account)}
                  disabled={switchingId !== null}
                  className={`flex w-full items-start gap-2 rounded-lg px-2 py-1.5 text-left transition-colors disabled:opacity-60 ${
                    account.is_active
                      ? "bg-gray-100 dark:bg-gray-800"
                      : "hover:bg-gray-100 dark:hover:bg-gray-800"
                  }`}
                >
                  <span className="mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center">
                    {account.is_active && (
                      <svg
                        className="h-4 w-4 text-emerald-500"
                        viewBox="0 0 20 20"
                        fill="currentColor"
                      >
                        <path
                          fillRule="evenodd"
                          d="M16.7 5.3a1 1 0 010 1.4l-7.5 7.5a1 1 0 01-1.4 0L3.3 9.7a1 1 0 011.4-1.4l3.3 3.3 6.8-6.8a1 1 0 011.4 0z"
                          clipRule="evenodd"
                        />
                      </svg>
                    )}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-1.5">
                      <span className="min-w-0 flex-1 truncate text-[13px] font-medium">
                        {account.name}
                      </span>
                      {subInfo && subInfo.hasValue && (
                        <span
                          className={`shrink-0 text-[10px] font-medium ${subInfo.toneClass}`}
                          title={subInfo.label}
                        >
                          {subInfo.shortLabel}
                        </span>
                      )}
                      {plan && (
                        <span className="shrink-0 rounded bg-gray-200 px-1.5 py-0.5 text-[10px] font-medium text-gray-700 dark:bg-gray-700 dark:text-gray-200">
                          {plan}
                        </span>
                      )}
                    </span>
                    {windows.length > 0 ? (
                      <span className="mt-1.5 block space-y-1.5">
                        {windows.map((w) => {
                          const remaining = Math.max(0, 100 - w.used);
                          const tone = remainingTone(remaining);
                          const reset = formatResetAt(w.resetAt);
                          const exactReset = formatExactResetTime(
                            w.resetAt,
                            w.label === "周额度"
                          );
                          return (
                            <span key={w.label} className="block">
                              <span className="flex items-center gap-1">
                                <span className="text-[11px] font-medium text-gray-700 dark:text-gray-200">
                                  {w.label}
                                </span>
                                <span
                                  className={`h-1.5 w-1.5 rounded-full ${tone.dot}`}
                                />
                              </span>
                              <span className="mt-0.5 block h-1.5 w-full overflow-hidden rounded-full bg-gray-200 dark:bg-gray-800">
                                <span
                                  className={`block h-full rounded-full ${tone.bar}`}
                                  style={{ width: `${Math.min(remaining, 100)}%` }}
                                />
                              </span>
                              <span className="mt-0.5 flex justify-between text-[11px] text-gray-500 dark:text-gray-400">
                                <span className={tone.text}>
                                  剩余 {remaining.toFixed(0)}%
                                </span>
                                {reset && (
                                  <span className="shrink-0 whitespace-nowrap">
                                    {reset === "即将重置" ? "即将重置" : `${reset}后重置`}
                                    {exactReset && ` · ${exactReset}`}
                                  </span>
                                )}
                              </span>
                            </span>
                          );
                        })}
                      </span>
                    ) : usage?.error ? (
                      <span className="block truncate text-xs text-red-500 dark:text-red-400">
                        额度不可用
                      </span>
                    ) : account.email ? (
                      <span className="block truncate text-xs text-gray-500 dark:text-gray-400">
                        {account.email}
                      </span>
                    ) : null}
                    {account.is_active && stats?.available && (
                      <span className="mt-2 grid grid-cols-2 gap-1.5">
                        <span className="rounded-md bg-white px-2 py-1 text-[11px] text-gray-600 shadow-sm dark:bg-gray-950 dark:text-gray-300">
                          <span className="block font-medium text-gray-900 dark:text-gray-100">
                            {formatTokens(sumDailyTokens(stats, 1))}
                          </span>
                          <span>今日</span>
                        </span>
                        <span className="rounded-md bg-white px-2 py-1 text-[11px] text-gray-600 shadow-sm dark:bg-gray-950 dark:text-gray-300">
                          <span className="block font-medium text-gray-900 dark:text-gray-100">
                            {formatTokens(sumDailyTokens(stats, 7))}
                          </span>
                          <span>近 7 天</span>
                        </span>
                      </span>
                    )}
                  </span>
                  {switchingId === account.id && (
                    <span className="shrink-0 text-xs text-gray-400">...</span>
                  )}
                </button>
              );
            })
          )
        ) : agLoading && agAccounts.length === 0 ? (
          <div className="px-2 py-6 text-center text-xs text-gray-500 dark:text-gray-400">
            加载中...
          </div>
        ) : agAccounts.length === 0 ? (
          <div className="px-2 py-6 text-center text-xs text-gray-500 dark:text-gray-400">
            暂无 Antigravity 账号
          </div>
        ) : (
          <div className="space-y-0.5">
            {agAccounts.map((account) => {
              const lowestPct =
                account.bottleneckPct ?? getBottleneckPct(account.quotas);
              const tone = lowestPct !== null ? remainingTone(lowestPct) : null;
              const restricted = getRestrictedIndicator(account.status);
              const displayLabel = account.email || account.name;
              const pools = extractAntigravityPoolSummary(account.quotas);
              const otherHostActive =
                activeAgTarget === "cli"
                  ? account.activeHosts?.includes("antigravity")
                  : account.activeHosts?.includes("cli");
              const quotaTooltipParts = [
                pools.gemini5h !== null ? `Gemini 5h:${Math.round(pools.gemini5h)}%` : null,
                pools.geminiWeekly !== null ? `7d:${Math.round(pools.geminiWeekly)}%` : null,
                pools.claudeGpt5h !== null ? `Claude/GPT 5h:${Math.round(pools.claudeGpt5h)}%` : null,
                pools.claudeGptWeekly !== null ? `7d:${Math.round(pools.claudeGptWeekly)}%` : null,
              ].filter(Boolean);
              const rowTitle =
                account.statusReason ??
                (quotaTooltipParts.length > 0
                  ? `${displayLabel} — ${quotaTooltipParts.join(" · ")}`
                  : displayLabel);

              return (
                <button
                  key={account.id}
                  onClick={() => void handleSwitchAg(account)}
                  disabled={switchingId !== null}
                  title={rowTitle}
                  className={`flex w-full items-center gap-1.5 rounded-lg px-2 py-1.5 text-left transition-colors disabled:opacity-60 ${
                    account.isActive
                      ? "bg-gray-100 dark:bg-gray-800"
                      : "hover:bg-gray-100 dark:hover:bg-gray-800"
                  }`}
                >
                  <span className="flex h-4 w-4 shrink-0 items-center justify-center">
                    {account.isActive && (
                      <svg
                        className="h-4 w-4 text-emerald-500"
                        viewBox="0 0 20 20"
                        fill="currentColor"
                      >
                        <path
                          fillRule="evenodd"
                          d="M16.7 5.3a1 1 0 010 1.4l-7.5 7.5a1 1 0 01-1.4 0L3.3 9.7a1 1 0 011.4-1.4l3.3 3.3 6.8-6.8a1 1 0 011.4 0z"
                          clipRule="evenodd"
                        />
                      </svg>
                    )}
                  </span>
                  <span className="min-w-0 flex-1 truncate text-xs font-medium text-gray-900 dark:text-gray-100">
                    {displayLabel}
                  </span>
                  {otherHostActive && (
                    <span
                      className="shrink-0 rounded bg-gray-200/80 px-1 py-0.5 text-[9px] font-semibold text-gray-600 dark:bg-gray-700 dark:text-gray-300"
                      title={
                        activeAgTarget === "cli"
                          ? "当前激活于 Antigravity 桌面端 / IDE"
                          : "当前激活于 CLI (agy)"
                      }
                    >
                      {activeAgTarget === "cli" ? "AG" : "CLI"}
                    </span>
                  )}
                  {restricted && (
                    <span
                      className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-semibold ${restricted.className}`}
                    >
                      {restricted.label}
                    </span>
                  )}
                  {pools.geminiMin !== null && pools.claudeGptMin !== null ? (
                    <span className="shrink-0 inline-flex items-center gap-1 font-mono text-[10px] font-semibold tabular-nums">
                      <span
                        className={`rounded px-1 py-0.5 ${remainingTone(pools.geminiMin).badge}`}
                      >
                        G:{Math.round(pools.geminiMin)}%
                      </span>
                      <span
                        className={`rounded px-1 py-0.5 ${remainingTone(pools.claudeGptMin).badge}`}
                      >
                        C:{Math.round(pools.claudeGptMin)}%
                      </span>
                    </span>
                  ) : (
                    <span
                      className={`shrink-0 rounded px-1.5 py-0.5 text-[11px] font-semibold tabular-nums ${
                        tone
                          ? tone.badge
                          : "bg-gray-100 text-gray-500 dark:bg-gray-800 dark:text-gray-400"
                      }`}
                    >
                      {lowestPct !== null ? `${Math.round(lowestPct)}%` : "--%"}
                    </span>
                  )}
                  {switchingId === account.id && (
                    <span className="shrink-0 text-xs text-gray-400">...</span>
                  )}
                </button>
              );
            })}
          </div>
        )}
      </div>

      {error && (
        <div className="border-t border-gray-100 px-3 py-2 text-xs text-red-600 dark:border-gray-800 dark:text-red-400">
          {error}
        </div>
      )}

      {dockDisplayMode && (
        <div className="flex items-center gap-1 border-t border-gray-100 px-1.5 py-1.5 dark:border-gray-800">
          <span className="px-1.5 text-[11px] font-medium text-gray-500 dark:text-gray-400">
            程序坞
          </span>
          <button
            onClick={() => void handleDockDisplayMode("show_in_dock")}
            className={`rounded-md px-2 py-1 text-[11px] font-semibold transition-colors ${
              dockDisplayMode === "show_in_dock"
                ? "bg-gray-900 text-white dark:bg-gray-100 dark:text-gray-900"
                : "bg-gray-100 text-gray-700 hover:bg-gray-200 dark:bg-gray-800 dark:text-gray-200 dark:hover:bg-gray-700"
            }`}
          >
            显示
          </button>
          <button
            onClick={() => void handleDockDisplayMode("menu_bar_only")}
            className={`rounded-md px-2 py-1 text-[11px] font-semibold transition-colors ${
              dockDisplayMode === "menu_bar_only"
                ? "bg-gray-900 text-white dark:bg-gray-100 dark:text-gray-900"
                : "bg-gray-100 text-gray-700 hover:bg-gray-200 dark:bg-gray-800 dark:text-gray-200 dark:hover:bg-gray-700"
            }`}
          >
            仅菜单栏
          </button>
        </div>
      )}

      {/* Footer: One-Click Auto-Switch Toggle + Open Main Window + Quit */}
      <div className="flex items-center gap-1 border-t border-gray-100 p-1.5 dark:border-gray-800">
        <button
          type="button"
          onClick={() => void handleToggleAutoSwitch()}
          disabled={togglingAutoSwitch}
          title={
            activeTab === "workbuddy"
              ? activeAutoSwitchEnabled
                ? "关闭 WorkBuddy CLI 自动轮换"
                : "开启 WorkBuddy CLI 自动轮换"
              : activeAutoSwitchEnabled
                ? `关闭 ${activeTab === "antigravity" ? "Antigravity" : "Codex"} 自动切号`
                : `开启 ${activeTab === "antigravity" ? "Antigravity" : "Codex"} 自动切号`
          }
          className={`shrink-0 rounded-lg px-2 py-1.5 text-xs font-semibold transition-colors disabled:opacity-50 ${
            activeAutoSwitchEnabled
              ? "bg-emerald-50 text-emerald-700 hover:bg-emerald-100 dark:bg-emerald-900/25 dark:text-emerald-300 dark:hover:bg-emerald-900/40"
              : "bg-gray-100 text-gray-600 hover:bg-gray-200 dark:bg-gray-800 dark:text-gray-300 dark:hover:bg-gray-700"
          }`}
        >
          {activeTab === "workbuddy" ? "自动轮换" : "自动切号"}：
          {activeAutoSwitchEnabled ? "开" : "关"}
        </button>
        <button
          onClick={() => void invokeBackend("open_main_window")}
          className="flex-1 truncate rounded-lg px-2 py-1.5 text-left text-xs font-medium transition-colors hover:bg-gray-100 dark:hover:bg-gray-800"
        >
          打开主窗口
        </button>
        <button
          onClick={() => void invokeBackend("quit_app")}
          className="shrink-0 rounded-lg px-2 py-1.5 text-xs font-medium text-gray-500 transition-colors hover:bg-gray-100 hover:text-red-600 dark:text-gray-400 dark:hover:bg-gray-800 dark:hover:text-red-400"
        >
          退出
        </button>
      </div>
    </div>
  );
}

export default TrayMenu;
