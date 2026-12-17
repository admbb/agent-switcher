import { useCallback, useEffect, useRef, useState } from "react";
import {
  DEFAULT_AUTO_SWITCH_CONFIG,
  STATE_SYNCED_EVENT,
  type AntigravityTarget,
  type AutoSwitchConfig,
  type PendingSwitch,
  type ProviderKind,
  type ProviderSyncedSnapshot,
  type QuotaMetric,
  type StateSyncedPayload,
  type SwitchReceipt,
  type UnifiedAccount,
} from "../types";
import { invokeBackend, isTauriRuntime } from "../lib/platform";
import {
  applySyncedPayload,
  createDefaultSyncedState,
  getBottleneckPct,
  normalizeAutoSwitchConfig,
} from "../lib/unifiedAccount";

export interface UseUnifiedStateResult {
  syncedState: StateSyncedPayload;
  loading: boolean;
  error: string | null;
  refreshingProviders: Record<ProviderKind, boolean>;
  refreshingAccountIds: Set<string>;
  refreshState: () => Promise<StateSyncedPayload | null>;
  refreshProvider: (
    provider: ProviderKind,
    options?: { fetchQuotas?: boolean }
  ) => Promise<UnifiedAccount[]>;
  fetchAccountQuota: (provider: ProviderKind, accountId: string) => Promise<QuotaMetric[]>;
  switchUnifiedAccount: (
    provider: ProviderKind,
    targetId: string,
    force?: boolean,
    target?: AntigravityTarget
  ) => Promise<SwitchReceipt>;
  setAntigravityTarget: (target: AntigravityTarget) => Promise<AntigravityTarget>;
  updateAutoSwitchConfig: (
    provider: ProviderKind,
    config: AutoSwitchConfig
  ) => Promise<AutoSwitchConfig>;
  confirmPendingSwitch: (
    provider: ProviderKind,
    force?: boolean
  ) => Promise<SwitchReceipt>;
  dismissPendingSwitch: (provider: ProviderKind) => Promise<void>;
  startAntigravityOAuth: (gcp?: boolean) => Promise<UnifiedAccount>;
  importAntigravityRefreshToken: (
    refreshToken: string,
    label?: string | null
  ) => Promise<UnifiedAccount>;
  deleteAntigravityAccount: (accountId: string) => Promise<void>;
}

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

async function loadProviderSnapshotFallback(
  provider: ProviderKind
): Promise<ProviderSyncedSnapshot> {
  const [accountsRes, configRes, pendingRes] = await Promise.allSettled([
    invokeBackend<UnifiedAccount[]>("list_unified_accounts", { provider }),
    invokeBackend<AutoSwitchConfig>("get_auto_switch_config", { provider }),
    invokeBackend<PendingSwitch | null>("get_pending_switch", { provider }),
  ]);

  const accounts = accountsRes.status === "fulfilled" && Array.isArray(accountsRes.value)
    ? accountsRes.value
    : [];
  const autoSwitchConfig =
    configRes.status === "fulfilled" && configRes.value
      ? normalizeAutoSwitchConfig(configRes.value)
      : { ...DEFAULT_AUTO_SWITCH_CONFIG };
  const pendingSwitch =
    pendingRes.status === "fulfilled" ? pendingRes.value ?? null : null;
  const active = accounts.find((account) => account.isActive) ?? null;

  return {
    provider,
    accounts,
    activeAccountId: active?.id ?? null,
    autoSwitchConfig,
    pendingSwitch,
    bottleneckPct: active ? active.bottleneckPct ?? getBottleneckPct(active.quotas) : null,
  };
}

export function useUnifiedState(): UseUnifiedStateResult {
  const [syncedState, setSyncedState] = useState<StateSyncedPayload>(createDefaultSyncedState);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [refreshingProviders, setRefreshingProviders] = useState<Record<ProviderKind, boolean>>({
    codex: false,
    antigravity: false,
  });
  const [refreshingAccountIds, setRefreshingAccountIds] = useState<Set<string>>(new Set());
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const refreshState = useCallback(async (): Promise<StateSyncedPayload | null> => {
    try {
      const payload = await invokeBackend<StateSyncedPayload>("get_synced_state", {});
      if (!mountedRef.current) return payload;
      setSyncedState((prev) => applySyncedPayload(prev, payload));
      setError(null);
      return payload;
    } catch (primaryErr) {
      // Gracefully fall back to per-provider IPC calls (e.g. in browser/dev mode).
      try {
        const [codex, antigravity] = await Promise.all([
          loadProviderSnapshotFallback("codex"),
          loadProviderSnapshotFallback("antigravity"),
        ]);
        const fallbackPayload: Partial<StateSyncedPayload> = {
          codex,
          antigravity,
          updatedAt: Math.floor(Date.now() / 1000),
        };
        if (mountedRef.current) {
          setSyncedState((prev) => applySyncedPayload(prev, fallbackPayload));
          setError(null);
        }
        return null;
      } catch {
        if (mountedRef.current) {
          setError(formatError(primaryErr));
        }
        return null;
      }
    } finally {
      if (mountedRef.current) {
        setLoading(false);
      }
    }
  }, []);

  const fetchAccountQuota = useCallback(
    async (provider: ProviderKind, accountId: string): Promise<QuotaMetric[]> => {
      setRefreshingAccountIds((prev) => new Set(prev).add(accountId));
      try {
        const quotas = await invokeBackend<QuotaMetric[]>("fetch_unified_quota", {
          provider,
          accountId,
        });
        const bottleneckPct = getBottleneckPct(quotas);
        if (mountedRef.current) {
          setSyncedState((prev) => {
            const snapshot = prev[provider];
            const accounts = snapshot.accounts.map((account) =>
              account.id === accountId
                ? { ...account, quotas, bottleneckPct }
                : account
            );
            const active = accounts.find((account) => account.isActive) ?? null;
            return {
              ...prev,
              [provider]: {
                ...snapshot,
                accounts,
                bottleneckPct: active?.bottleneckPct ?? snapshot.bottleneckPct,
              },
              updatedAt: Math.floor(Date.now() / 1000),
            };
          });
        }
        return quotas;
      } finally {
        if (mountedRef.current) {
          setRefreshingAccountIds((prev) => {
            const next = new Set(prev);
            next.delete(accountId);
            return next;
          });
        }
      }
    },
    []
  );

  const refreshProvider = useCallback(
    async (
      provider: ProviderKind,
      options?: { fetchQuotas?: boolean }
    ): Promise<UnifiedAccount[]> => {
      setRefreshingProviders((prev) => ({ ...prev, [provider]: true }));
      try {
        let updatedAccounts: UnifiedAccount[];
        let configRes: AutoSwitchConfig | null = null;
        let pendingRes: PendingSwitch | null = null;

        if (options?.fetchQuotas) {
          try {
            const [refreshedAccounts, cfg, pending] = await Promise.all([
              invokeBackend<UnifiedAccount[]>("refresh_provider_quotas", { provider }),
              invokeBackend<AutoSwitchConfig>("get_auto_switch_config", { provider }).catch(
                () => null
              ),
              invokeBackend<PendingSwitch | null>("get_pending_switch", { provider }).catch(
                () => null
              ),
            ]);
            updatedAccounts = refreshedAccounts;
            configRes = cfg;
            pendingRes = pending;
          } catch {
            // Fallback for older/mock backends without batch refresh_provider_quotas.
            const [accounts, cfg, pending] = await Promise.all([
              invokeBackend<UnifiedAccount[]>("list_unified_accounts", { provider }),
              invokeBackend<AutoSwitchConfig>("get_auto_switch_config", { provider }).catch(
                () => null
              ),
              invokeBackend<PendingSwitch | null>("get_pending_switch", { provider }).catch(
                () => null
              ),
            ]);
            configRes = cfg;
            pendingRes = pending;
            if (accounts.length > 0) {
              const quotaResults = await Promise.allSettled(
                accounts.map((account) =>
                  invokeBackend<QuotaMetric[]>("fetch_unified_quota", {
                    provider,
                    accountId: account.id,
                  })
                )
              );
              updatedAccounts = accounts.map((account, index) => {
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
            } else {
              updatedAccounts = accounts;
            }
          }
        } else {
          const [accounts, cfg, pending] = await Promise.all([
            invokeBackend<UnifiedAccount[]>("list_unified_accounts", { provider }),
            invokeBackend<AutoSwitchConfig>("get_auto_switch_config", { provider }).catch(
              () => null
            ),
            invokeBackend<PendingSwitch | null>("get_pending_switch", { provider }).catch(
              () => null
            ),
          ]);
          updatedAccounts = accounts;
          configRes = cfg;
          pendingRes = pending;
        }

        const active = updatedAccounts.find((account) => account.isActive) ?? null;
        if (mountedRef.current) {
          setSyncedState((prev) =>
            applySyncedPayload(prev, {
              [provider]: {
                provider,
                accounts: updatedAccounts,
                activeAccountId: active?.id ?? null,
                autoSwitchConfig: configRes
                  ? normalizeAutoSwitchConfig(configRes)
                  : prev[provider].autoSwitchConfig,
                pendingSwitch: pendingRes ?? null,
                bottleneckPct: active
                  ? active.bottleneckPct ?? getBottleneckPct(active.quotas)
                  : null,
              },
              updatedAt: Math.floor(Date.now() / 1000),
            })
          );
          setError(null);
        }

        return updatedAccounts;
      } catch (err) {
        if (mountedRef.current) {
          setError(formatError(err));
        }
        throw err;
      } finally {
        if (mountedRef.current) {
          setRefreshingProviders((prev) => ({ ...prev, [provider]: false }));
        }
      }
    },
    []
  );

  const switchUnifiedAccount = useCallback(
    async (
      provider: ProviderKind,
      targetId: string,
      force?: boolean,
      target?: AntigravityTarget
    ): Promise<SwitchReceipt> => {
      const args: Record<string, unknown> = { provider, targetId };
      if (force !== undefined) {
        args.force = force;
      }
      if (target !== undefined && provider === "antigravity") {
        args.target = target;
      }
      const receipt = await invokeBackend<SwitchReceipt>("switch_unified_account", args);
      if (mountedRef.current) {
        setSyncedState((prev) => {
          const snapshot = prev[provider];
          const nextAccounts = receipt.switched
            ? snapshot.accounts.map((account) => ({
                ...account,
                isActive: account.id === receipt.toAccountId,
              }))
            : snapshot.accounts;
          const active = nextAccounts.find((account) => account.isActive) ?? null;
          return {
            ...prev,
            [provider]: {
              ...snapshot,
              accounts: nextAccounts,
              activeAccountId: active?.id ?? snapshot.activeAccountId,
              bottleneckPct: active?.bottleneckPct ?? snapshot.bottleneckPct,
              pendingSwitch: receipt.pending
                ? receipt.pendingSwitch ?? snapshot.pendingSwitch
                : receipt.switched
                  ? null
                  : snapshot.pendingSwitch,
            },
            updatedAt: Math.floor(Date.now() / 1000),
          };
        });
      }
      if (receipt.switched) {
        void refreshState();
      }
      return receipt;
    },
    [refreshState]
  );

  const updateAutoSwitchConfig = useCallback(
    async (
      provider: ProviderKind,
      config: AutoSwitchConfig
    ): Promise<AutoSwitchConfig> => {
      const normalized = normalizeAutoSwitchConfig(config);
      const saved = await invokeBackend<AutoSwitchConfig>("set_auto_switch_config", {
        provider,
        config: normalized,
      });
      const resolved = normalizeAutoSwitchConfig(saved ?? normalized);
      if (mountedRef.current) {
        setSyncedState((prev) => ({
          ...prev,
          [provider]: {
            ...prev[provider],
            autoSwitchConfig: resolved,
          },
          updatedAt: Math.floor(Date.now() / 1000),
        }));
      }
      return resolved;
    },
    []
  );

  const confirmPendingSwitch = useCallback(
    async (provider: ProviderKind, force?: boolean): Promise<SwitchReceipt> => {
      const args: Record<string, unknown> = { provider };
      if (force !== undefined) {
        args.force = force;
      }
      const receipt = await invokeBackend<SwitchReceipt>("confirm_pending_switch", args);
      if (mountedRef.current) {
        setSyncedState((prev) => {
          const snapshot = prev[provider];
          const nextAccounts = receipt.switched
            ? snapshot.accounts.map((account) => ({
                ...account,
                isActive: account.id === receipt.toAccountId,
              }))
            : snapshot.accounts;
          const active = nextAccounts.find((account) => account.isActive) ?? null;
          return {
            ...prev,
            [provider]: {
              ...snapshot,
              accounts: nextAccounts,
              activeAccountId: active?.id ?? snapshot.activeAccountId,
              bottleneckPct: active?.bottleneckPct ?? snapshot.bottleneckPct,
              pendingSwitch: receipt.pending
                ? receipt.pendingSwitch ?? snapshot.pendingSwitch
                : null,
            },
            updatedAt: Math.floor(Date.now() / 1000),
          };
        });
      }
      void refreshState();
      return receipt;
    },
    [refreshState]
  );

  const dismissPendingSwitch = useCallback(async (provider: ProviderKind): Promise<void> => {
    await invokeBackend<void>("dismiss_pending_switch", { provider });
    if (mountedRef.current) {
      setSyncedState((prev) => ({
        ...prev,
        [provider]: {
          ...prev[provider],
          pendingSwitch: null,
        },
        updatedAt: Math.floor(Date.now() / 1000),
      }));
    }
  }, []);

  const startAntigravityOAuth = useCallback(async (gcp?: boolean): Promise<UnifiedAccount> => {
    const account = await invokeBackend<UnifiedAccount>("start_antigravity_oauth", { gcp });
    await refreshProvider("antigravity");
    return account;
  }, [refreshProvider]);

  const importAntigravityRefreshToken = useCallback(
    async (refreshToken: string, label?: string | null): Promise<UnifiedAccount> => {
      const account = await invokeBackend<UnifiedAccount>(
        "import_antigravity_refresh_token",
        {
          refreshToken,
          label: label?.trim() ? label.trim() : null,
        }
      );
      await refreshProvider("antigravity");
      return account;
    },
    [refreshProvider]
  );

  const setAntigravityTarget = useCallback(
    async (target: AntigravityTarget): Promise<AntigravityTarget> => {
      const saved = await invokeBackend<AntigravityTarget>("set_antigravity_target", { target });
      const resolved: AntigravityTarget = saved === "cli" ? "cli" : "antigravity";
      if (mountedRef.current) {
        setSyncedState((prev) => ({
          ...prev,
          antigravityTarget: resolved,
          updatedAt: Math.floor(Date.now() / 1000),
        }));
      }
      await refreshState();
      return resolved;
    },
    [refreshState]
  );

  const deleteAntigravityAccount = useCallback(
    async (accountId: string): Promise<void> => {
      await invokeBackend<void>("delete_antigravity_account", { accountId });
      if (mountedRef.current) {
        setSyncedState((prev) => {
          const remaining = prev.antigravity.accounts.filter(
            (account) => account.id !== accountId
          );
          const active = remaining.find((account) => account.isActive) ?? null;
          return {
            ...prev,
            antigravity: {
              ...prev.antigravity,
              accounts: remaining,
              activeAccountId: active?.id ?? null,
              bottleneckPct: active?.bottleneckPct ?? null,
            },
            updatedAt: Math.floor(Date.now() / 1000),
          };
        });
      }
      await refreshProvider("antigravity");
    },
    [refreshProvider]
  );

  // Initial state load.
  useEffect(() => {
    void refreshState();
  }, [refreshState]);

  // Subscribe to global Tauri state-synced events for instant dual-window sync.
  useEffect(() => {
    if (!isTauriRuntime()) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;

    void import("@tauri-apps/api/event")
      .then(async ({ listen }) => {
        const stop = await listen<StateSyncedPayload>(STATE_SYNCED_EVENT, ({ payload }) => {
          if (!disposed && payload) {
            setSyncedState((prev) => applySyncedPayload(prev, payload));
            setLoading(false);
          }
        });
        if (disposed) {
          stop();
        } else {
          unlisten = stop;
        }
      })
      .catch((err) => {
        console.error("Failed to listen for state-synced events:", err);
      });

    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  return {
    syncedState,
    loading,
    error,
    refreshingProviders,
    refreshingAccountIds,
    refreshState,
    refreshProvider,
    fetchAccountQuota,
    switchUnifiedAccount,
    setAntigravityTarget,
    updateAutoSwitchConfig,
    confirmPendingSwitch,
    dismissPendingSwitch,
    startAntigravityOAuth,
    importAntigravityRefreshToken,
    deleteAntigravityAccount,
  };
}
