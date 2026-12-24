import { AntigravityOAuthSettings } from "./AntigravityOAuthSettings";
import { useCallback, useEffect, useRef, useState } from "react";
import type { DesktopReopenPreference } from "../lib/desktopReopen";
import type { CodexClosePreference } from "../lib/codexClosePreference";
import { CHECK_FOR_UPDATES_EVENT } from "./UpdateChecker";
import { LanSyncSection } from "./LanSyncSection";
import { invokeBackend, isTauriRuntime } from "../lib/platform";
import {
  DEFAULT_AUTO_SWITCH_CONFIG,
  DEFAULT_WB_AUTO_ROTATE_CONFIG,
  DEFAULT_WB_AUTO_TASKS_CONFIG,
  STATE_SYNCED_EVENT,
  type AutoSwitchConfig,
  type AutoSwitchEvent,
  type AutoSwitchMode,
  type AutoSwitchStrategy,
  type DockDisplayMode,
  type ProviderKind,
  type StateSyncedPayload,
  type UnifiedTrayDisplayMode,
  type WorkBuddyAutoRotateConfig,
  type WorkBuddyAutoTasksConfig,
  type WorkBuddyRotateLog,
} from "../types";
import { normalizeAutoSwitchConfig, type ActivePlatform } from "../lib/unifiedAccount";

interface DisplaySettings {
  tray_display_mode: UnifiedTrayDisplayMode;
  dock_display_mode: DockDisplayMode | null;
}

interface SettingsModalProps {
  agAccounts: import("../types").UnifiedAccount[];
  activeProvider: ActivePlatform;
  initialAutoSwitchConfigs?: Partial<Record<ProviderKind, AutoSwitchConfig>>;
  accountsByProvider?: Partial<Record<ProviderKind, import("../types").UnifiedAccount[]>>;
  autoSwitchEvents?: Partial<Record<ProviderKind, AutoSwitchEvent[]>>;
  onSaveAutoSwitchConfig?: (
    provider: ProviderKind,
    config: AutoSwitchConfig
  ) => Promise<AutoSwitchConfig>;
  reopenPreference: DesktopReopenPreference;
  onReopenPreferenceChange: (value: DesktopReopenPreference) => void;
  closePreference: CodexClosePreference;
  onClosePreferenceChange: (value: CodexClosePreference) => void;
  autoResumeSessions: boolean;
  onAutoResumeSessionsChange: (value: boolean) => void;
  onClose: () => void;
}

export function SettingsModal({
  agAccounts,
  activeProvider,
  initialAutoSwitchConfigs,
  accountsByProvider,
  autoSwitchEvents,
  onSaveAutoSwitchConfig,
  reopenPreference,
  onReopenPreferenceChange,
  closePreference,
  onClosePreferenceChange,
  autoResumeSessions,
  onAutoResumeSessionsChange,
  onClose,
}: SettingsModalProps) {
  const [displaySettings, setDisplaySettings] = useState<DisplaySettings | null>(null);
  const [saving, setSaving] = useState(false);
  const [appVersion, setAppVersion] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [selectedProvider, setSelectedProvider] = useState<ProviderKind | "workbuddy">(
    activeProvider === "codex" || activeProvider === "antigravity" || activeProvider === "workbuddy"
      ? activeProvider
      : "codex"
  );
  const [autoSwitchConfigs, setAutoSwitchConfigs] = useState<
    Record<ProviderKind, AutoSwitchConfig>
  >(() => ({
    codex: normalizeAutoSwitchConfig(initialAutoSwitchConfigs?.codex),
    antigravity: normalizeAutoSwitchConfig(initialAutoSwitchConfigs?.antigravity),
  }));
  const [wbRotateConfig, setWbRotateConfig] = useState<WorkBuddyAutoRotateConfig>(
    DEFAULT_WB_AUTO_ROTATE_CONFIG
  );
  const [wbTasksConfig, setWbTasksConfig] = useState<WorkBuddyAutoTasksConfig>(
    DEFAULT_WB_AUTO_TASKS_CONFIG
  );
  const [wbRotateLogs, setWbRotateLogs] = useState<WorkBuddyRotateLog[]>([]);
  const [wbRunningRotate, setWbRunningRotate] = useState(false);
  const [wbRotateMsg, setWbRotateMsg] = useState<string | null>(null);
  const [autoSwitchLoading, setAutoSwitchLoading] = useState(false);
  const [autoSwitchSaving, setAutoSwitchSaving] = useState(false);
  const [autoSwitchSaved, setAutoSwitchSaved] = useState(false);
  const [autoSwitchError, setAutoSwitchError] = useState<string | null>(null);

  const requestId = useRef(0);
  const autoSwitchRequestId = useRef(0);
  const savedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const desktop = isTauriRuntime();

  useEffect(() => {
    return () => {
      if (savedTimerRef.current) clearTimeout(savedTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!desktop) return;
    let active = true;
    void import("@tauri-apps/api/app")
      .then(({ getVersion }) => getVersion())
      .then((version) => {
        if (active) setAppVersion(version);
      })
      .catch((err) => console.error("Failed to read app version:", err));
    return () => {
      active = false;
    };
  }, [desktop]);

  const handleCheckForUpdates = () => {
    window.dispatchEvent(new Event(CHECK_FOR_UPDATES_EVENT));
    onClose();
  };

  const loadDisplaySettings = useCallback(async () => {
    const currentRequest = ++requestId.current;
    try {
      const settings = await invokeBackend<DisplaySettings>("get_display_settings");
      if (currentRequest === requestId.current) {
        setDisplaySettings(settings);
        setError(null);
      }
    } catch (err) {
      if (currentRequest === requestId.current) setError(String(err));
    }
  }, []);

  const loadAutoSwitchConfig = useCallback(async (provider: ProviderKind) => {
    const currentRequest = ++autoSwitchRequestId.current;
    setAutoSwitchLoading(true);
    try {
      const config = await invokeBackend<AutoSwitchConfig>("get_auto_switch_config", {
        provider,
      });
      if (currentRequest === autoSwitchRequestId.current) {
        setAutoSwitchConfigs((prev) => ({
          ...prev,
          [provider]: normalizeAutoSwitchConfig(config),
        }));
        setAutoSwitchError(null);
      }
    } catch (err) {
      if (currentRequest === autoSwitchRequestId.current) {
        setAutoSwitchError(String(err));
      }
    } finally {
      if (currentRequest === autoSwitchRequestId.current) {
        setAutoSwitchLoading(false);
      }
    }
  }, []);

  const loadWorkBuddySettings = useCallback(async () => {
    setAutoSwitchLoading(true);
    try {
      const [rot, tasks, logsRes] = await Promise.all([
        invokeBackend<WorkBuddyAutoRotateConfig>("wb_get_auto_rotate_config"),
        invokeBackend<WorkBuddyAutoTasksConfig>("wb_get_auto_tasks_config"),
        invokeBackend<{ logs?: WorkBuddyRotateLog[] }>("wb_get_rotate_logs"),
      ]);
      if (rot) setWbRotateConfig({ ...DEFAULT_WB_AUTO_ROTATE_CONFIG, ...rot });
      if (tasks) setWbTasksConfig({ ...DEFAULT_WB_AUTO_TASKS_CONFIG, ...tasks });
      setWbRotateLogs(logsRes?.logs ?? []);
      setAutoSwitchError(null);
    } catch (err) {
      setAutoSwitchError(String(err));
    } finally {
      setAutoSwitchLoading(false);
    }
  }, []);

  useEffect(() => {
    if (selectedProvider === "workbuddy") {
      void loadWorkBuddySettings();
    } else {
      void loadAutoSwitchConfig(selectedProvider);
    }
  }, [loadAutoSwitchConfig, loadWorkBuddySettings, selectedProvider]);

  useEffect(() => {
    if (!desktop) return;
    let disposed = false;
    let unlistenSettings: (() => void) | undefined;
    let unlistenSynced: (() => void) | undefined;

    void import("@tauri-apps/api/event")
      .then(async ({ listen }) => {
        const stopSettings = await listen("app-settings-changed", () => {
          void loadDisplaySettings();
        });
        const stopSynced = await listen<StateSyncedPayload>(
          STATE_SYNCED_EVENT,
          ({ payload }) => {
            if (disposed || !payload) return;
            setAutoSwitchConfigs({
              codex: normalizeAutoSwitchConfig(payload.codex?.autoSwitchConfig),
              antigravity: normalizeAutoSwitchConfig(
                payload.antigravity?.autoSwitchConfig
              ),
            });
            setDisplaySettings((prev) =>
              prev
                ? {
                    ...prev,
                    tray_display_mode: payload.trayDisplayMode ?? prev.tray_display_mode,
                  }
                : prev
            );
          }
        );

        if (disposed) {
          stopSettings();
          stopSynced();
        } else {
          unlistenSettings = stopSettings;
          unlistenSynced = stopSynced;
          void loadDisplaySettings();
        }
      })
      .catch((err) => {
        if (!disposed) setError(String(err));
      });

    return () => {
      disposed = true;
      requestId.current += 1;
      unlistenSettings?.();
      unlistenSynced?.();
    };
  }, [desktop, loadDisplaySettings]);

  const changeDisplaySetting = async (command: string, mode: string) => {
    setSaving(true);
    setError(null);
    try {
      await invokeBackend(command, { mode });
      // Changing tray visibility can also adjust the Dock mode, and vice versa.
      await loadDisplaySettings();
    } catch (err) {
      requestId.current += 1;
      setError(String(err));
    } finally {
      setSaving(false);
    }
  };

  const persistAutoSwitchConfig = async (
    provider: ProviderKind,
    nextConfig: AutoSwitchConfig
  ) => {
    const normalized = normalizeAutoSwitchConfig(nextConfig);
    setAutoSwitchConfigs((prev) => ({ ...prev, [provider]: normalized }));
    setAutoSwitchSaving(true);
    setAutoSwitchError(null);
    setAutoSwitchSaved(false);
    try {
      const saved = onSaveAutoSwitchConfig
        ? await onSaveAutoSwitchConfig(provider, normalized)
        : await invokeBackend<AutoSwitchConfig>("set_auto_switch_config", {
            provider,
            config: normalized,
          });
      setAutoSwitchConfigs((prev) => ({
        ...prev,
        [provider]: normalizeAutoSwitchConfig(saved ?? normalized),
      }));
      setAutoSwitchSaved(true);
      if (savedTimerRef.current) clearTimeout(savedTimerRef.current);
      savedTimerRef.current = setTimeout(() => setAutoSwitchSaved(false), 1800);
    } catch (err) {
      setAutoSwitchError(err instanceof Error ? err.message : String(err));
    } finally {
      setAutoSwitchSaving(false);
    }
  };

  const currentAutoSwitch =
    selectedProvider === "workbuddy"
      ? DEFAULT_AUTO_SWITCH_CONFIG
      : (autoSwitchConfigs[selectedProvider] ?? DEFAULT_AUTO_SWITCH_CONFIG);

  const updateDraftAutoSwitch = (patch: Partial<AutoSwitchConfig>) => {
    if (selectedProvider === "workbuddy") return;
    setAutoSwitchConfigs((prev) => ({
      ...prev,
      [selectedProvider]: {
        ...prev[selectedProvider],
        ...patch,
      },
    }));
  };

  const persistWbRotateConfig = async (next: WorkBuddyAutoRotateConfig) => {
    setWbRotateConfig(next);
    setAutoSwitchSaving(true);
    setAutoSwitchError(null);
    setAutoSwitchSaved(false);
    try {
      const saved = await invokeBackend<WorkBuddyAutoRotateConfig>("wb_save_auto_rotate_config", {
        config: next,
      });
      if (saved) setWbRotateConfig({ ...DEFAULT_WB_AUTO_ROTATE_CONFIG, ...saved });
      setAutoSwitchSaved(true);
      if (savedTimerRef.current) clearTimeout(savedTimerRef.current);
      savedTimerRef.current = setTimeout(() => setAutoSwitchSaved(false), 1800);
    } catch (err) {
      setAutoSwitchError(err instanceof Error ? err.message : String(err));
    } finally {
      setAutoSwitchSaving(false);
    }
  };

  const persistWbTasksConfig = async (next: WorkBuddyAutoTasksConfig) => {
    setWbTasksConfig(next);
    setAutoSwitchSaving(true);
    setAutoSwitchError(null);
    setAutoSwitchSaved(false);
    try {
      const saved = await invokeBackend<WorkBuddyAutoTasksConfig>("wb_save_auto_tasks_config", {
        config: next,
      });
      if (saved) setWbTasksConfig({ ...DEFAULT_WB_AUTO_TASKS_CONFIG, ...saved });
      setAutoSwitchSaved(true);
      if (savedTimerRef.current) clearTimeout(savedTimerRef.current);
      savedTimerRef.current = setTimeout(() => setAutoSwitchSaved(false), 1800);
    } catch (err) {
      setAutoSwitchError(err instanceof Error ? err.message : String(err));
    } finally {
      setAutoSwitchSaving(false);
    }
  };

  const handleRunWbRotateNow = async () => {
    setWbRunningRotate(true);
    setWbRotateMsg(null);
    try {
      const res = await invokeBackend<Record<string, unknown>>("wb_run_rotate");
      const logsRes = await invokeBackend<{ logs?: WorkBuddyRotateLog[] }>("wb_get_rotate_logs");
      setWbRotateLogs(logsRes?.logs ?? []);
      const status = typeof res?.status === "string" ? res.status : "done";
      const reason = typeof res?.reason === "string" ? res.reason : "";
      setWbRotateMsg(reason ? `${status}：${reason}` : `轮换检测已完成（${status}）`);
    } catch (err) {
      setAutoSwitchError(err instanceof Error ? err.message : String(err));
    } finally {
      setWbRunningRotate(false);
    }
  };

  const selectClassName =
    "w-full rounded-lg border border-gray-300 dark:border-gray-700 bg-white dark:bg-gray-800 px-3 py-2 text-sm text-gray-900 dark:text-gray-100 disabled:opacity-50";
  const inputClassName =
    "w-full rounded-lg border border-gray-300 dark:border-gray-700 bg-white dark:bg-gray-800 px-3 py-1.5 text-sm text-gray-900 dark:text-gray-100 disabled:opacity-50";

  return (
    <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="settings-title"
        className="bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-700 rounded-2xl w-full max-w-md mx-4 shadow-xl"
      >
        <div className="p-5 border-b border-gray-100 dark:border-gray-800">
          <h2
            id="settings-title"
            className="text-lg font-semibold text-gray-900 dark:text-gray-100"
          >
            设置
          </h2>
        </div>
        <div className="p-5 space-y-3 max-h-[65vh] overflow-y-auto">
          {desktop && navigator.userAgent.includes("Windows") && (
            <AntigravityOAuthSettings accounts={agAccounts} />
          )}
          {/* Auto-Switch Section (independent per provider) */}
          <div className="space-y-3 rounded-xl border border-gray-200 bg-gray-50/70 p-3.5 dark:border-gray-800 dark:bg-gray-950/40">
            <div className="flex items-center justify-between gap-2">
              <div>
                <p className="text-sm font-semibold text-gray-900 dark:text-gray-100">
                  自动切号
                </p>
                <p className="text-xs text-gray-500 dark:text-gray-400">
                  按平台独立保存配置
                </p>
              </div>
              <div className="inline-flex rounded-lg border border-gray-200 bg-white p-0.5 dark:border-gray-700 dark:bg-gray-900">
                {(["codex", "antigravity", "workbuddy"] as Array<ProviderKind | "workbuddy">).map((provider) => (
                  <button
                    key={provider}
                    type="button"
                    onClick={() => setSelectedProvider(provider)}
                    className={`rounded-md px-2 py-1 text-xs font-medium transition-colors ${
                      selectedProvider === provider
                        ? "bg-gray-900 text-white dark:bg-gray-100 dark:text-gray-900"
                        : "text-gray-600 hover:text-gray-900 dark:text-gray-400 dark:hover:text-gray-100"
                    }`}
                  >
                    {provider === "codex"
                      ? "Codex"
                      : provider === "antigravity"
                        ? "Antigravity"
                        : "WorkBuddy"}
                  </button>
                ))}
              </div>
            </div>

            {selectedProvider === "workbuddy" ? (
              <div className="space-y-3">
                <label className="flex items-center justify-between gap-3 text-sm font-medium text-gray-900 dark:text-gray-100">
                  <span>启用 CodeBuddy CLI 临期积分自动轮换</span>
                  <input
                    type="checkbox"
                    checked={wbRotateConfig.enabled}
                    disabled={autoSwitchLoading || autoSwitchSaving}
                    onChange={(event) =>
                      void persistWbRotateConfig({
                        ...wbRotateConfig,
                        enabled: event.target.checked,
                      })
                    }
                    className="h-4 w-4 accent-emerald-600"
                  />
                </label>

                <div className="grid grid-cols-2 gap-2.5">
                  <div>
                    <label className="mb-1 block text-xs font-medium text-gray-700 dark:text-gray-300">
                      检测间隔（分钟）
                    </label>
                    <input
                      type="number"
                      min={1}
                      max={1440}
                      value={wbRotateConfig.check_interval_minutes}
                      onChange={(e) =>
                        setWbRotateConfig((prev) => ({
                          ...prev,
                          check_interval_minutes: Math.max(1, Number(e.target.value) || 5),
                        }))
                      }
                      className={inputClassName}
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-xs font-medium text-gray-700 dark:text-gray-300">
                      切换冷却（分钟）
                    </label>
                    <input
                      type="number"
                      min={1}
                      max={1440}
                      value={wbRotateConfig.cooldown_minutes}
                      onChange={(e) =>
                        setWbRotateConfig((prev) => ({
                          ...prev,
                          cooldown_minutes: Math.max(1, Number(e.target.value) || 120),
                        }))
                      }
                      className={inputClassName}
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-xs font-medium text-gray-700 dark:text-gray-300">
                      临期紧迫阈值（小时）
                    </label>
                    <input
                      type="number"
                      min={0}
                      max={720}
                      value={wbRotateConfig.min_urgency_hours}
                      onChange={(e) =>
                        setWbRotateConfig((prev) => ({
                          ...prev,
                          min_urgency_hours: Math.max(0, Number(e.target.value) || 0),
                        }))
                      }
                      className={inputClassName}
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-xs font-medium text-gray-700 dark:text-gray-300">
                      最小到期差（小时）
                    </label>
                    <input
                      type="number"
                      min={0}
                      max={720}
                      value={wbRotateConfig.min_gap_hours}
                      onChange={(e) =>
                        setWbRotateConfig((prev) => ({
                          ...prev,
                          min_gap_hours: Math.max(0, Number(e.target.value) || 0),
                        }))
                      }
                      className={inputClassName}
                    />
                  </div>
                </div>

                <div>
                  <label className="mb-1 block text-xs font-medium text-gray-700 dark:text-gray-300">
                    目标账号最小剩余积分（0 表示不限）
                  </label>
                  <input
                    type="number"
                    min={0}
                    value={wbRotateConfig.min_remaining_credits}
                    onChange={(e) =>
                      setWbRotateConfig((prev) => ({
                        ...prev,
                        min_remaining_credits: Math.max(0, Number(e.target.value) || 0),
                      }))
                    }
                    className={inputClassName}
                  />
                </div>

                <div className="flex items-center justify-between gap-2">
                  <button
                    type="button"
                    disabled={wbRunningRotate || autoSwitchSaving}
                    onClick={() => void handleRunWbRotateNow()}
                    className="rounded-lg border border-gray-300 bg-white px-2.5 py-1 text-xs font-medium text-gray-800 hover:bg-gray-100 disabled:opacity-50 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-100"
                  >
                    {wbRunningRotate ? "检测中..." : "立即检测轮换"}
                  </button>
                  <button
                    type="button"
                    disabled={autoSwitchSaving}
                    onClick={() => void persistWbRotateConfig(wbRotateConfig)}
                    className="rounded-lg bg-gray-900 px-2.5 py-1 text-xs font-medium text-white hover:bg-gray-800 disabled:opacity-50 dark:bg-gray-100 dark:text-gray-900"
                  >
                    保存轮换配置
                  </button>
                </div>

                {wbRotateMsg && (
                  <p className="text-xs text-emerald-700 dark:text-emerald-300">{wbRotateMsg}</p>
                )}

                {wbRotateLogs.length > 0 && (
                  <div className="max-h-24 space-y-1 overflow-y-auto rounded-lg border border-gray-200 bg-white p-2 text-[11px] dark:border-gray-800 dark:bg-gray-900">
                    {wbRotateLogs.slice(0, 5).map((log, idx) => (
                      <div key={idx} className="truncate text-gray-600 dark:text-gray-300">
                        {log.time || (log.ts ? new Date(log.ts).toLocaleTimeString("zh-CN") : "")}{" "}
                        · {log.action || "检查"} {log.reason || log.detail || ""}
                      </div>
                    ))}
                  </div>
                )}

                <div className="border-t border-gray-200 pt-3 dark:border-gray-800 space-y-2">
                  <p className="text-xs font-semibold text-gray-800 dark:text-gray-200">
                    WorkBuddy 自动任务（全局开关）
                  </p>
                  <label className="flex items-center justify-between text-xs text-gray-700 dark:text-gray-300">
                    <span>启用后台自动任务总开关</span>
                    <input
                      type="checkbox"
                      checked={wbTasksConfig.enabled}
                      onChange={(e) =>
                        void persistWbTasksConfig({
                          ...wbTasksConfig,
                          enabled: e.target.checked,
                        })
                      }
                      className="h-4 w-4 accent-emerald-600"
                    />
                  </label>
                  <div className="grid grid-cols-3 gap-1.5 text-xs">
                    <label className="flex items-center gap-1.5 text-gray-700 dark:text-gray-300">
                      <input
                        type="checkbox"
                        checked={wbTasksConfig.autoCheckinEnabled}
                        disabled={!wbTasksConfig.enabled}
                        onChange={(e) =>
                          void persistWbTasksConfig({
                            ...wbTasksConfig,
                            autoCheckinEnabled: e.target.checked,
                          })
                        }
                        className="h-3.5 w-3.5 accent-emerald-600"
                      />
                      自动签到
                    </label>
                    <label className="flex items-center gap-1.5 text-gray-700 dark:text-gray-300">
                      <input
                        type="checkbox"
                        checked={wbTasksConfig.autoTravelEnabled}
                        disabled={!wbTasksConfig.enabled}
                        onChange={(e) =>
                          void persistWbTasksConfig({
                            ...wbTasksConfig,
                            autoTravelEnabled: e.target.checked,
                          })
                        }
                        className="h-3.5 w-3.5 accent-emerald-600"
                      />
                      自动猫猫
                    </label>
                    <label className="flex items-center gap-1.5 text-gray-700 dark:text-gray-300">
                      <input
                        type="checkbox"
                        checked={wbTasksConfig.autoGrowthTasksEnabled}
                        disabled={!wbTasksConfig.enabled}
                        onChange={(e) =>
                          void persistWbTasksConfig({
                            ...wbTasksConfig,
                            autoGrowthTasksEnabled: e.target.checked,
                          })
                        }
                        className="h-3.5 w-3.5 accent-emerald-600"
                      />
                      自动领任务
                    </label>
                  </div>
                  <p className="text-[11px] text-gray-500 dark:text-gray-400">
                    可在 WorkBuddy 账号卡片上为每个国内版账号单独开启或关闭各项自动任务。
                  </p>
                </div>
              </div>
            ) : (
              <>

            <label className="flex items-center justify-between gap-2 text-sm font-medium text-gray-900 dark:text-gray-100">
              <span>启用自动切号</span>
              <input
                type="checkbox"
                checked={currentAutoSwitch.enabled}
                disabled={autoSwitchLoading || autoSwitchSaving}
                onChange={(event) => {
                  const next = {
                    ...currentAutoSwitch,
                    enabled: event.target.checked,
                  };
                  void persistAutoSwitchConfig(selectedProvider, next);
                }}
                className="h-4 w-4 accent-emerald-600"
              />
            </label>

            <div className="space-y-1">
              <div className="flex items-center justify-between text-xs font-medium text-gray-700 dark:text-gray-300">
                <label htmlFor="auto-switch-threshold">触发阈值（剩余额度 %）</label>
                <span>{currentAutoSwitch.thresholdPct}%</span>
              </div>
              <div className="flex items-center gap-2">
                <input
                  id="auto-switch-threshold-range"
                  type="range"
                  min={1}
                  max={95}
                  value={currentAutoSwitch.thresholdPct}
                  disabled={autoSwitchLoading || autoSwitchSaving}
                  onChange={(event) => {
                    updateDraftAutoSwitch({ thresholdPct: Number(event.target.value) });
                  }}
                  onMouseUp={(event) => {
                    const value = Number((event.target as HTMLInputElement).value);
                    void persistAutoSwitchConfig(selectedProvider, {
                      ...currentAutoSwitch,
                      thresholdPct: value,
                    });
                  }}
                  onTouchEnd={(event) => {
                    const value = Number((event.target as HTMLInputElement).value);
                    void persistAutoSwitchConfig(selectedProvider, {
                      ...currentAutoSwitch,
                      thresholdPct: value,
                    });
                  }}
                  className="flex-1 accent-emerald-600"
                />
                <input
                  id="auto-switch-threshold"
                  type="number"
                  min={1}
                  max={95}
                  value={currentAutoSwitch.thresholdPct}
                  disabled={autoSwitchLoading || autoSwitchSaving}
                  onChange={(event) => {
                    const parsed = Number(event.target.value);
                    if (!Number.isNaN(parsed)) {
                      updateDraftAutoSwitch({ thresholdPct: parsed });
                    }
                  }}
                  onBlur={() => {
                    void persistAutoSwitchConfig(selectedProvider, currentAutoSwitch);
                  }}
                  className="w-16 rounded-lg border border-gray-300 dark:border-gray-700 bg-white dark:bg-gray-800 px-2 py-1 text-right text-sm text-gray-900 dark:text-gray-100 disabled:opacity-50"
                />
              </div>
            </div>

            <div className="grid grid-cols-2 gap-2.5">
              <div>
                <label
                  htmlFor="auto-switch-cooldown"
                  className="mb-1 block text-xs font-medium text-gray-700 dark:text-gray-300"
                >
                  冷却防抖（分钟）
                </label>
                <input
                  id="auto-switch-cooldown"
                  type="number"
                  min={1}
                  value={currentAutoSwitch.cooldownMins}
                  disabled={autoSwitchLoading || autoSwitchSaving}
                  onChange={(event) => {
                    const parsed = Number(event.target.value);
                    if (!Number.isNaN(parsed)) {
                      updateDraftAutoSwitch({ cooldownMins: parsed });
                    }
                  }}
                  onBlur={() => {
                    void persistAutoSwitchConfig(selectedProvider, currentAutoSwitch);
                  }}
                  className={inputClassName}
                />
              </div>
              <div>
                <label
                  htmlFor="auto-switch-poll"
                  className="mb-1 block text-xs font-medium text-gray-700 dark:text-gray-300"
                >
                  轮询间隔（秒）
                </label>
                <input
                  id="auto-switch-poll"
                  type="number"
                  min={10}
                  value={currentAutoSwitch.pollIntervalSecs}
                  disabled={autoSwitchLoading || autoSwitchSaving}
                  onChange={(event) => {
                    const parsed = Number(event.target.value);
                    if (!Number.isNaN(parsed)) {
                      updateDraftAutoSwitch({ pollIntervalSecs: parsed });
                    }
                  }}
                  onBlur={() => {
                    void persistAutoSwitchConfig(selectedProvider, currentAutoSwitch);
                  }}
                  className={inputClassName}
                />
              </div>
            </div>

            <div>
              <label
                htmlFor="auto-switch-mode"
                className="mb-1 block text-xs font-medium text-gray-700 dark:text-gray-300"
              >
                切号模式
              </label>
              <select
                id="auto-switch-mode"
                value={currentAutoSwitch.mode}
                disabled={autoSwitchLoading || autoSwitchSaving}
                onChange={(event) => {
                  const next = {
                    ...currentAutoSwitch,
                    mode: event.target.value as AutoSwitchMode,
                  };
                  void persistAutoSwitchConfig(selectedProvider, next);
                }}
                className={selectClassName}
              >
                <option value="safe_idle">空闲静默切换（忙碌时提醒）</option>
                <option value="force_restart">强制重启切换</option>
              </select>
            </div>

            {selectedProvider === "codex" && (
              <p className="rounded-lg bg-gray-50 px-2.5 py-2 text-[11px] leading-relaxed text-gray-600 dark:bg-gray-800/70 dark:text-gray-300">
                触发条件：5h 剩余 ≤ 阈值或周额度 ≤ 2%（距重置不足 15 分钟时暂缓）、授权过期（401）、或本机会话日志实时检测到额度耗尽；保存配置后会立即触发一次检查，并持久化冷却与最近记录。
              </p>
            )}

            <label className="flex items-center gap-2 text-xs font-medium text-gray-700 dark:text-gray-300">
              <input
                type="checkbox"
                checked={currentAutoSwitch.preferWarmedUp}
                disabled={autoSwitchLoading || autoSwitchSaving}
                onChange={(event) => {
                  const next = {
                    ...currentAutoSwitch,
                    preferWarmedUp: event.target.checked,
                  };
                  void persistAutoSwitchConfig(selectedProvider, next);
                }}
                className="h-4 w-4 accent-emerald-600"
              />
              <span>
                优先选择已预热账号
                {currentAutoSwitch.strategy === "custom_priority" && (
                  <span className="ml-1 text-[10px] font-normal text-gray-400 dark:text-gray-500">
                    （自定义顺序优先时忽略）
                  </span>
                )}
              </span>
            </label>

            <div className="space-y-2 border-t border-gray-100 pt-2.5 dark:border-gray-800">
              <div>
                <label
                  htmlFor="auto-switch-strategy"
                  className="mb-1 block text-xs font-medium text-gray-700 dark:text-gray-300"
                >
                  切号优先级策略
                </label>
                <select
                  id="auto-switch-strategy"
                  value={currentAutoSwitch.strategy}
                  disabled={autoSwitchLoading || autoSwitchSaving}
                  onChange={(event) => {
                    const next = {
                      ...currentAutoSwitch,
                      strategy: event.target.value as AutoSwitchStrategy,
                    };
                    void persistAutoSwitchConfig(selectedProvider, next);
                  }}
                  className={selectClassName}
                >
                  <option value="highest_quota">剩余额度最高优先（默认）</option>
                  <option value="soonest_reset">最先重置优先（减少窗口浪费）</option>
                  <option value="least_recently_used">最久未使用优先（均衡轮换）</option>
                  <option value="custom_priority">自定义账号顺序优先</option>
                </select>
              </div>

              {(() => {
                const providerAccounts =
                  accountsByProvider?.[selectedProvider] ??
                  (selectedProvider === "antigravity" ? agAccounts : []);
                if (providerAccounts.length === 0) return null;

                const byId = new Map(providerAccounts.map((acc) => [acc.id, acc]));
                const orderedIds = [
                  ...currentAutoSwitch.priorityOrder.filter((id) => byId.has(id)),
                  ...providerAccounts
                    .map((acc) => acc.id)
                    .filter((id) => !currentAutoSwitch.priorityOrder.includes(id)),
                ];

                const commitOrder = (nextOrder: string[]) => {
                  void persistAutoSwitchConfig(selectedProvider, {
                    ...currentAutoSwitch,
                    priorityOrder: nextOrder,
                  });
                };

                return (
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[11px] font-medium text-gray-700 dark:text-gray-300">
                        账号优先级顺序
                      </span>
                      <span className="text-[10px] text-gray-400 dark:text-gray-500">
                        {currentAutoSwitch.strategy === "custom_priority"
                          ? "优先生效（高于已预热偏好）"
                          : "当前作为同分决胜顺序"}
                      </span>
                    </div>
                    <div className="max-h-40 space-y-1 overflow-y-auto pr-0.5">
                      {orderedIds.map((id, idx) => {
                        const acc = byId.get(id);
                        if (!acc) return null;
                        const pct =
                          typeof acc.bottleneckPct === "number" && Number.isFinite(acc.bottleneckPct)
                            ? `${Math.round(acc.bottleneckPct)}%`
                            : "--";
                        return (
                          <div
                            key={id}
                            className="flex items-center justify-between gap-2 rounded-lg border border-gray-100 bg-gray-50/80 px-2 py-1 text-[11px] dark:border-gray-800 dark:bg-gray-900/60"
                          >
                            <div className="flex min-w-0 items-center gap-1.5">
                              <span className="w-5 shrink-0 text-[10px] font-semibold tabular-nums text-gray-400 dark:text-gray-500">
                                #{idx + 1}
                              </span>
                              <span
                                className="truncate font-medium text-gray-800 dark:text-gray-100"
                                title={acc.email || acc.name}
                              >
                                {acc.name || acc.email || acc.id}
                              </span>
                              {acc.isActive && (
                                <span className="shrink-0 rounded bg-emerald-50 px-1 py-0.5 text-[9px] font-semibold text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300">
                                  当前
                                </span>
                              )}
                            </div>
                            <div className="flex shrink-0 items-center gap-1">
                              <span className="mr-0.5 text-[10px] tabular-nums text-gray-500 dark:text-gray-400">
                                {pct}
                              </span>
                              <button
                                type="button"
                                disabled={autoSwitchLoading || autoSwitchSaving || idx === 0}
                                title="置顶"
                                onClick={() => {
                                  const next = [
                                    id,
                                    ...orderedIds.filter((item) => item !== id),
                                  ];
                                  commitOrder(next);
                                }}
                                className="rounded border border-gray-200 bg-white px-1 py-0.5 text-[10px] text-gray-600 hover:bg-gray-100 disabled:opacity-35 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-300 dark:hover:bg-gray-700"
                              >
                                顶
                              </button>
                              <button
                                type="button"
                                disabled={autoSwitchLoading || autoSwitchSaving || idx === 0}
                                title="上移"
                                aria-label="上移"
                                onClick={() => {
                                  const next = [...orderedIds];
                                  [next[idx - 1], next[idx]] = [next[idx], next[idx - 1]];
                                  commitOrder(next);
                                }}
                                className="rounded border border-gray-200 bg-white px-1 py-0.5 text-[10px] text-gray-600 hover:bg-gray-100 disabled:opacity-35 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-300 dark:hover:bg-gray-700"
                              >
                                ↑
                              </button>
                              <button
                                type="button"
                                disabled={
                                  autoSwitchLoading ||
                                  autoSwitchSaving ||
                                  idx === orderedIds.length - 1
                                }
                                title="下移"
                                aria-label="下移"
                                onClick={() => {
                                  const next = [...orderedIds];
                                  [next[idx + 1], next[idx]] = [next[idx], next[idx + 1]];
                                  commitOrder(next);
                                }}
                                className="rounded border border-gray-200 bg-white px-1 py-0.5 text-[10px] text-gray-600 hover:bg-gray-100 disabled:opacity-35 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-300 dark:hover:bg-gray-700"
                              >
                                ↓
                              </button>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                );
              })()}
            </div>

            <div className="flex items-center justify-between pt-1">
              <span className="text-[11px] text-gray-500 dark:text-gray-400">
                {autoSwitchSaving
                  ? "保存中..."
                  : autoSwitchSaved
                    ? "已保存"
                    : autoSwitchLoading
                      ? "加载中..."
                      : ""}
              </span>
              <button
                type="button"
                disabled={autoSwitchLoading || autoSwitchSaving}
                onClick={() =>
                  void persistAutoSwitchConfig(selectedProvider, currentAutoSwitch)
                }
                className="rounded-lg border border-gray-300 bg-white px-2.5 py-1 text-xs font-medium text-gray-800 transition-colors hover:bg-gray-100 disabled:opacity-50 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-100 dark:hover:bg-gray-700"
              >
                保存自动切号配置
              </button>
            </div>
              </>
            )}

            {autoSwitchError && (
              <p role="alert" className="text-xs text-red-600 dark:text-red-300">
                自动切号配置更新失败：{autoSwitchError}
              </p>
            )}

            {selectedProvider !== "workbuddy" &&
              (autoSwitchEvents?.[selectedProvider]?.length ?? 0) > 0 && (
                <div className="space-y-1.5 border-t border-gray-100 pt-2.5 dark:border-gray-800">
                  <p className="text-[11px] font-medium text-gray-600 dark:text-gray-300">
                    最近自动切号记录
                  </p>
                  <div className="max-h-36 space-y-1.5 overflow-y-auto pr-0.5">
                    {(autoSwitchEvents?.[selectedProvider] ?? []).slice(0, 5).map((ev, idx) => {
                      const badge =
                        ev.outcome === "switched"
                          ? {
                              label: "已切换",
                              cls: "bg-emerald-50 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300",
                            }
                          : ev.outcome === "pending"
                            ? {
                                label: "已挂起",
                                cls: "bg-amber-50 text-amber-700 dark:bg-amber-900/30 dark:text-amber-300",
                              }
                            : ev.outcome === "no_candidate"
                              ? {
                                  label: "无备用号",
                                  cls: "bg-gray-100 text-gray-600 dark:bg-gray-800 dark:text-gray-300",
                                }
                              : {
                                  label: "失败",
                                  cls: "bg-red-50 text-red-700 dark:bg-red-900/30 dark:text-red-300",
                                };
                      return (
                        <div
                          key={`${ev.createdAt}-${ev.outcome}-${idx}`}
                          className="rounded-lg border border-gray-100 bg-gray-50/70 px-2.5 py-1.5 text-[11px] dark:border-gray-800 dark:bg-gray-900/50"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${badge.cls}`}>
                              {badge.label}
                            </span>
                            <span className="text-[10px] tabular-nums text-gray-400 dark:text-gray-500">
                              {new Date(ev.createdAt * 1000).toLocaleString("zh-CN", {
                                month: "2-digit",
                                day: "2-digit",
                                hour: "2-digit",
                                minute: "2-digit",
                              })}
                            </span>
                          </div>
                          <p className="mt-1 text-gray-700 dark:text-gray-200">{ev.message}</p>
                          <p className="mt-0.5 text-[10px] text-gray-500 dark:text-gray-400">
                            {ev.fromAccountLabel ?? "当前账号"}
                            {ev.toAccountLabel ? ` → ${ev.toAccountLabel}` : ""} · {ev.reason}
                          </p>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
          </div>

          <div className="border-t border-gray-100 dark:border-gray-800" />

          <LanSyncSection />

          <div className="border-t border-gray-100 dark:border-gray-800" />

          {desktop && (
            <>
              {displaySettings ? (
                <>
                  <label
                    htmlFor="tray-display-mode"
                    className="block text-sm font-medium text-gray-900 dark:text-gray-100"
                  >
                    系统托盘显示
                  </label>
                  <select
                    id="tray-display-mode"
                    value={displaySettings.tray_display_mode}
                    disabled={saving}
                    onChange={(event) =>
                      void changeDisplaySetting("set_tray_display_mode", event.target.value)
                    }
                    className={selectClassName}
                  >
                    <option value="icon_and_session">图标 + 5小时剩余额度</option>
                    <option value="active_usage_text">5小时 + 周额度文本</option>
                    <option value="dual_compact">双平台精简 (C &amp; A)</option>
                    <option value="hidden">隐藏托盘图标</option>
                  </select>
                  {displaySettings.dock_display_mode !== null && (
                    <>
                      <label
                        htmlFor="dock-display-mode"
                        className="block text-sm font-medium text-gray-900 dark:text-gray-100"
                      >
                        程序坞 (Dock) 图标
                      </label>
                      <select
                        id="dock-display-mode"
                        value={displaySettings.dock_display_mode}
                        disabled={saving}
                        onChange={(event) =>
                          void changeDisplaySetting("set_dock_display_mode", event.target.value)
                        }
                        className={selectClassName}
                      >
                        <option value="show_in_dock">在程序坞中显示</option>
                        <option value="menu_bar_only">仅显示在菜单栏</option>
                      </select>
                      <p className="text-xs text-gray-500 dark:text-gray-400">
                        程序坞与托盘图标至少保留一个可见，确保随时可重新打开 Agent Switcher。
                      </p>
                    </>
                  )}
                </>
              ) : (
                !error && (
                  <p className="text-sm text-gray-500 dark:text-gray-400">
                    正在加载显示设置...
                  </p>
                )
              )}
              {error && (
                <p role="alert" className="text-sm text-red-600 dark:text-red-300">
                  显示设置更新失败：{error}
                </p>
              )}
              <div className="border-t border-gray-100 dark:border-gray-800" />
            </>
          )}
          {desktop && (
            <>
              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <p className="text-sm font-medium text-gray-900 dark:text-gray-100">
                    应用版本与更新
                  </p>
                  <p className="text-xs text-gray-500 dark:text-gray-400">
                    {appVersion ? `当前版本 v${appVersion}。` : ""}纯本地运行，支持手动检查更新。
                  </p>
                </div>
                <button
                  type="button"
                  onClick={handleCheckForUpdates}
                  className="shrink-0 rounded-lg border border-gray-300 dark:border-gray-700 px-3 py-2 text-xs font-medium text-gray-900 dark:text-gray-100 hover:bg-gray-100 dark:hover:bg-gray-800"
                >
                  检查更新
                </button>
              </div>
              <div className="border-t border-gray-100 dark:border-gray-800" />
            </>
          )}
          <label
            htmlFor="codex-close-preference"
            className="block text-sm font-medium text-gray-900 dark:text-gray-100"
          >
            Codex 关闭方式
          </label>
          <select
            id="codex-close-preference"
            value={closePreference}
            onChange={(event) =>
              onClosePreferenceChange(event.target.value as CodexClosePreference)
            }
            className={selectClassName}
          >
            <option value="ask">每次询问</option>
            <option value="graceful">温和关闭</option>
            <option value="force">强制关闭</option>
          </select>
          <p className="text-sm text-gray-500 dark:text-gray-400">
            温和关闭会等待 Codex 正常退出；强制关闭会立即终止进程，可能丢失未保存的工作。
          </p>
          <label
            htmlFor="desktop-reopen-preference"
            className="block text-sm font-medium text-gray-900 dark:text-gray-100"
          >
            关闭后重新打开 Codex 桌面端
          </label>
          <select
            id="desktop-reopen-preference"
            value={reopenPreference}
            onChange={(event) =>
              onReopenPreferenceChange(event.target.value as DesktopReopenPreference)
            }
            className={selectClassName}
          >
            <option value="ask">每次询问</option>
            <option value="always">自动重新打开</option>
            <option value="never">保持关闭</option>
          </select>
          <p className="text-sm text-gray-500 dark:text-gray-400">
            适用于 macOS 与 Windows 上检测到的 Codex 桌面应用。切号成功后将自动重新打开。
          </p>
          <label className="flex items-center gap-2 text-sm font-medium text-gray-900 dark:text-gray-100">
            <input
              type="checkbox"
              checked={autoResumeSessions}
              onChange={(event) => onAutoResumeSessionsChange(event.target.checked)}
              className="h-4 w-4 accent-orange-600"
            />
            切号后自动恢复中断的对话
          </label>
          <p className="text-sm text-gray-500 dark:text-gray-400">
            开启桌面端重开后，自动续写近期因额度耗尽而中断的对话（macOS 和 Windows 同时支持重启中断的运行中对话）。
          </p>
          <div className="border-t border-gray-100 dark:border-gray-800 pt-3">
            <p className="text-xs font-medium text-gray-700 dark:text-gray-300">开源致谢</p>
            <p className="mt-1 text-[11px] leading-relaxed text-gray-500 dark:text-gray-400">
              本工具纯本地运行、零代理，集成了 Antigravity-Manager (am-core)、
              Hyact/workbuddy-switch-plus (wb-switch-core, MIT)，并参考了 WorkBuddy Switch
              (koi128bit, github.com/koi128bit/WorkBuddy-Switch) 与 Cockpit Tools
              (jlcodes99/cockpit-tools) 的只读本机 Token 用量及总览首页设计。
            </p>
          </div>
        </div>
        <div className="flex justify-end p-5 border-t border-gray-100 dark:border-gray-800">
          <button
            onClick={onClose}
            disabled={saving || autoSwitchSaving}
            className="px-4 py-2 text-sm font-medium rounded-lg bg-gray-100 dark:bg-gray-800 hover:bg-gray-200 dark:hover:bg-gray-700 text-gray-700 dark:text-gray-200 disabled:opacity-50"
          >
            完成
          </button>
        </div>
      </div>
    </div>
  );
}
