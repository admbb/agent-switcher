import { useCallback, useEffect, useState } from "react";
import { invokeBackend, isTauriRuntime } from "../lib/platform";
import {
  DEFAULT_WB_AUTO_ROTATE_CONFIG,
  DEFAULT_WB_AUTO_TASKS_CONFIG,
  WORKBUDDY_UPDATED_EVENT,
  type WorkBuddyAccountTaskPolicy,
  type WorkBuddyAutoRotateConfig,
  type WorkBuddyAutoTasksConfig,
  type WorkBuddyCreditStatistics,
  type WorkBuddyGrowthTask,
  type WorkBuddyGrowthTaskClaimResult,
  type WorkBuddyOneClickSummary,
  type WorkBuddyRotateLog,
  type WorkBuddySnapshot,
  type WorkBuddyTarget,
  type WorkBuddyVariant,
} from "../types/workbuddy";
import { getAccountTaskPolicy } from "../lib/workbuddy";

const EMPTY_SNAPSHOT: WorkBuddySnapshot = {
  accounts: [],
  cnStatus: { variant: "cn", running: false, authFile: "", appPath: "", current: null },
  aiStatus: { variant: "ai", running: false, authFile: "", appPath: "", current: null },
  cliStatus: {},
  creditsById: {},
  checkinById: {},
  travelById: {},
  autoTasksConfig: DEFAULT_WB_AUTO_TASKS_CONFIG,
  autoRotateConfig: DEFAULT_WB_AUTO_ROTATE_CONFIG,
  rotateStatus: {},
  updatedAt: 0,
};

export function useWorkBuddy(enabled: boolean = true) {
  const [snapshot, setSnapshot] = useState<WorkBuddySnapshot>(EMPTY_SNAPSHOT);
  const [loading, setLoading] = useState(false);
  const [refreshingCredits, setRefreshingCredits] = useState(false);
  const [statistics, setStatistics] = useState<WorkBuddyCreditStatistics | null>(null);
  const [statsLoading, setStatsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadSnapshot = useCallback(async () => {
    setLoading(true);
    try {
      const data = await invokeBackend<WorkBuddySnapshot>("wb_get_snapshot");
      if (data) {
        setSnapshot({
          ...EMPTY_SNAPSHOT,
          ...data,
          autoTasksConfig: data.autoTasksConfig ?? DEFAULT_WB_AUTO_TASKS_CONFIG,
          autoRotateConfig: data.autoRotateConfig ?? DEFAULT_WB_AUTO_ROTATE_CONFIG,
        });
      }
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  const refreshCredits = useCallback(
    async (accountId?: string, variant?: WorkBuddyVariant) => {
      setRefreshingCredits(true);
      try {
        await invokeBackend("wb_refresh_credits", {
          accountId: accountId ?? null,
          variant: variant ?? null,
        });
        await loadSnapshot();
      } finally {
        setRefreshingCredits(false);
      }
    },
    [loadSnapshot]
  );

  const loadStatistics = useCallback(async (refresh: boolean = false) => {
    setStatsLoading(true);
    try {
      const data = await invokeBackend<WorkBuddyCreditStatistics>("wb_get_credit_statistics", {
        refresh,
      });
      setStatistics(data);
      return data;
    } finally {
      setStatsLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!enabled) return;
    void loadSnapshot();
    void loadStatistics(false);
  }, [enabled, loadSnapshot, loadStatistics]);

  useEffect(() => {
    if (!isTauriRuntime()) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;

    void import("@tauri-apps/api/event")
      .then(async ({ listen }) => {
        const stop = await listen(WORKBUDDY_UPDATED_EVENT, () => {
          if (!disposed) {
            void loadSnapshot();
          }
        });
        if (disposed) {
          stop();
        } else {
          unlisten = stop;
        }
      })
      .catch(() => {});

    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [loadSnapshot]);

  const switchAccount = useCallback(
    async (accountId: string, target: WorkBuddyTarget, restart: boolean = true) => {
      const res = await invokeBackend<Record<string, unknown>>("wb_switch_account", {
        accountId,
        target,
        restart,
      });
      await loadSnapshot();
      return res;
    },
    [loadSnapshot]
  );

  const installCliHelper = useCallback(async () => {
    const res = await invokeBackend<Record<string, unknown>>("wb_install_cli_helper");
    await loadSnapshot();
    return res;
  }, [loadSnapshot]);

  const detachCliAuth = useCallback(async () => {
    const res = await invokeBackend<Record<string, unknown>>("wb_detach_cli_auth");
    await loadSnapshot();
    return res;
  }, [loadSnapshot]);

  const startOAuth = useCallback(async (variant: WorkBuddyVariant) => {
    return invokeBackend<{
      login_id?: string;
      loginId?: string;
      verificationUri?: string;
      verification_uri?: string;
      auth_url?: string;
      authUrl?: string;
      url?: string;
      expiresIn?: number;
    }>("wb_oauth_start", { variant });
  }, []);

  const pollOAuth = useCallback(
    async (loginId: string) => {
      const res = await invokeBackend<{
        done?: boolean;
        result?: Record<string, unknown> | null;
        error?: string | null;
        status?: string;
        message?: string;
      }>("wb_oauth_poll", { loginId });
      if ((res?.done === true && !res?.error) || res?.status === "success") {
        await loadSnapshot();
      }
      return res;
    },
    [loadSnapshot]
  );

  const importLocal = useCallback(
    async (variant: WorkBuddyVariant) => {
      const res = await invokeBackend<Record<string, unknown>>("wb_import_local", { variant });
      await loadSnapshot();
      return res;
    },
    [loadSnapshot]
  );

  const deleteAccount = useCallback(
    async (accountId: string) => {
      await invokeBackend("wb_delete_account", { accountId });
      await loadSnapshot();
    },
    [loadSnapshot]
  );

  const checkinAccount = useCallback(
    async (accountId: string) => {
      const res = await invokeBackend<Record<string, unknown>>("wb_checkin", { accountId });
      await loadSnapshot();
      return res;
    },
    [loadSnapshot]
  );

  const checkinAll = useCallback(
    async (variant?: WorkBuddyVariant) => {
      const res = await invokeBackend<Record<string, unknown>>("wb_checkin_all", {
        variant: variant ?? null,
      });
      await loadSnapshot();
      return res;
    },
    [loadSnapshot]
  );

  const departTravel = useCallback(
    async (accountId: string) => {
      const res = await invokeBackend<Record<string, unknown>>("wb_depart_travel", { accountId });
      await loadSnapshot();
      return res;
    },
    [loadSnapshot]
  );

  const claimTravel = useCallback(
    async (accountId: string) => {
      const res = await invokeBackend<Record<string, unknown>>("wb_claim_travel", { accountId });
      await loadSnapshot();
      return res;
    },
    [loadSnapshot]
  );

  const listGrowthTasks = useCallback(async (accountId: string) => {
    return invokeBackend<WorkBuddyGrowthTask[]>("wb_list_growth_tasks", { accountId });
  }, []);

  const acceptGrowthTasks = useCallback(
    async (accountId: string, codes: string[]) => {
      const count = await invokeBackend<number>("wb_accept_growth_tasks", {
        accountId,
        codes,
      });
      await loadSnapshot();
      return count;
    },
    [loadSnapshot]
  );

  const claimGrowthTask = useCallback(
    async (accountId: string, code: string) => {
      const res = await invokeBackend<WorkBuddyGrowthTaskClaimResult>("wb_claim_growth_task", {
        accountId,
        code,
      });
      await loadSnapshot();
      return res;
    },
    [loadSnapshot]
  );

  const runOneClickTasks = useCallback(
    async (accountId?: string, variant?: WorkBuddyVariant) => {
      const summary = await invokeBackend<WorkBuddyOneClickSummary>("wb_run_one_click_tasks", {
        accountId: accountId ?? null,
        variant: variant ?? null,
      });
      await loadSnapshot();
      return summary;
    },
    [loadSnapshot]
  );

  const saveAutoTasksConfig = useCallback(
    async (config: WorkBuddyAutoTasksConfig) => {
      const saved = await invokeBackend<WorkBuddyAutoTasksConfig>("wb_save_auto_tasks_config", {
        config,
      });
      setSnapshot((prev) => ({ ...prev, autoTasksConfig: saved }));
      return saved;
    },
    []
  );

  const toggleAccountTaskPolicy = useCallback(
    async (accountId: string, field: keyof WorkBuddyAccountTaskPolicy) => {
      const currentCfg = snapshot.autoTasksConfig ?? DEFAULT_WB_AUTO_TASKS_CONFIG;
      const currentPolicy = getAccountTaskPolicy(currentCfg, accountId);
      const nextPolicy: WorkBuddyAccountTaskPolicy = {
        ...currentPolicy,
        [field]: !currentPolicy[field],
      };
      const nextCfg: WorkBuddyAutoTasksConfig = {
        ...currentCfg,
        perAccount: {
          ...currentCfg.perAccount,
          [accountId]: nextPolicy,
        },
      };
      return saveAutoTasksConfig(nextCfg);
    },
    [snapshot.autoTasksConfig, saveAutoTasksConfig]
  );

  const saveAutoRotateConfig = useCallback(async (config: WorkBuddyAutoRotateConfig) => {
    const saved = await invokeBackend<WorkBuddyAutoRotateConfig>("wb_save_auto_rotate_config", {
      config,
    });
    setSnapshot((prev) => ({ ...prev, autoRotateConfig: saved }));
    return saved;
  }, []);

  const runRotateNow = useCallback(async () => {
    const res = await invokeBackend<Record<string, unknown>>("wb_run_rotate");
    await loadSnapshot();
    return res;
  }, [loadSnapshot]);

  const loadRotateLogs = useCallback(async () => {
    const res = await invokeBackend<{ logs?: WorkBuddyRotateLog[] }>("wb_get_rotate_logs");
    return res?.logs ?? [];
  }, []);

  return {
    snapshot,
    loading,
    refreshingCredits,
    statistics,
    statsLoading,
    error,
    loadSnapshot,
    refreshCredits,
    loadStatistics,
    switchAccount,
    installCliHelper,
    detachCliAuth,
    startOAuth,
    pollOAuth,
    importLocal,
    deleteAccount,
    checkinAccount,
    checkinAll,
    departTravel,
    claimTravel,
    listGrowthTasks,
    acceptGrowthTasks,
    claimGrowthTask,
    runOneClickTasks,
    saveAutoTasksConfig,
    toggleAccountTaskPolicy,
    saveAutoRotateConfig,
    runRotateNow,
    loadRotateLogs,
  };
}
