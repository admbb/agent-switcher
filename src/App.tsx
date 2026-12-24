import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { useAccounts } from "./hooks/useAccounts";
import { useUnifiedState } from "./hooks/useUnifiedState";
import { useWorkBuddy } from "./hooks/useWorkBuddy";
import { useDesktopReopen } from "./hooks/useDesktopReopen";
import { useCodexClosePreference } from "./hooks/useCodexClosePreference";
import { SessionRecoveryPanel } from "./components/SessionRecoveryPanel";
import { SettingsModal } from "./components/SettingsModal";
import { CopilotPanel } from "./components/CopilotPanel";
import { CursorPanel } from "./components/CursorPanel";
import { LanControlModal } from "./components/LanControlModal";
import { Memo } from "./components/Memo";
import { WebServerModal, type WebServerStatus } from "./components/WebServerModal";
import { finishForceClose, type DesktopReopenPreference } from "./lib/desktopReopen";
import type { CodexClosePreference } from "./lib/codexClosePreference";
import { useForceCloseCodexProcesses } from "./hooks/useForceCloseCodexProcesses";
import {
  AccountCard,
  AddAccountModal,
  AntigravityAddModal,
  LocalTokenUsagePanel,
  OverviewDashboard,
  PendingSwitchBanner,
  UpdateChecker,
  WindowResizeBorders,
  WorkBuddyAddModal,
  WorkBuddyPanel,
} from "./components";
import type { AntigravityAddTab } from "./components/AntigravityAddModal";
import {
  AUTO_SWITCH_EVENT,
  STATE_SYNCED_EVENT,
  type AccountWithUsage,
  type AutoSwitchEvent,
  type CodexProcessInfo,
  type CopilotAccountView,
  type CursorAccountView,
  type DockDisplayMode,
  type PendingSwitch,
  type ProviderKind,
  type StateSyncedPayload,
  type UsageInfo,
  type WorkBuddyTarget,
  type WorkBuddyVariant,
} from "./types";
import {
  codexAccountToUnified,
  extractAntigravityPoolSummary,
  readActivePlatform,
  writeActivePlatform,
  type ActivePlatform,
} from "./lib/unifiedAccount";
import {
  exportFullBackupFile,
  importFullBackupFile,
  isTauriRuntime,
  invokeBackend,
} from "./lib/platform";
import {
  applyTheme,
  readStoredTheme,
  THEME_CHANGED_EVENT,
  THEME_STORAGE_KEY,
  type ThemeMode,
} from "./lib/theme";
import {
  AUTO_WARMUP_ACCOUNTS_STORAGE_KEY,
  AUTO_WARMUP_ALL_CHANGED_EVENT,
  AUTO_WARMUP_LEDGER_STORAGE_KEY,
  TIMED_WARMUP_LEDGER_STORAGE_KEY,
  normalizeTimedWarmupTimes,
  readAutoWarmupAllEnabled,
  readTimedWarmupEnabled,
  readTimedWarmupTimes,
  writeAutoWarmupAllEnabled,
  writeTimedWarmupEnabled,
  writeTimedWarmupTimes,
} from "./lib/autoWarmup";
import {
  getAutoWarmupWindowKey,
  getAutoWarmupWindowKind,
  getDueAutoWarmupWindow,
  type AutoWarmupWindow,
  type AutoWarmupWindowKind,
} from "./lib/autoWarmupPolicy";
import { getTauriWindow } from "./lib/tauriWindow";
import { readAutoResumeSessions, writeAutoResumeSessions, type RecoveryState, type RecoveryProgress, type RecoveryReport } from "./lib/sessionRecovery";
import "./App.css";

const AUTO_WARMUP_CHECK_INTERVAL_MS = 30 * 1000;
const AUTO_WARMUP_RETRY_BACKOFF_MS = 60 * 1000;
const LIMIT_FULL_THRESHOLD = 99.5;
const ACCOUNT_SEARCH_THRESHOLD = 8;
const SWITCH_ACCOUNT_BLOCKED_EVENT = "switch-account-blocked";
const CLOSE_BEHAVIOR_REQUESTED_EVENT = "close-behavior-requested";
interface SwitchAccountBlockedPayload {
  accountId?: string;
  error?: string;
}
interface CloseBehaviorRequestedPayload {
  requestId?: number;
}
type AutoWarmupLedger = Record<
  string,
  {
    lastSuccessfulWarmupAt?: number;
    lastAutoWindowKey?: string;
    lastAutoWindowKind?: AutoWarmupWindowKind;
  }
>;
// Desktop auto warm-ups run in the native scheduler (src-tauri/src/auto_warmup.rs)
// because macOS suspends this webview while the window is closed to the menu bar.
const NATIVE_AUTO_WARMUP_STARTED_EVENT = "auto-warmup-started";
const NATIVE_AUTO_WARMUP_FINISHED_EVENT = "auto-warmup-finished";
interface NativeAutoWarmupStartedPayload {
  accountId: string;
}
interface NativeAutoWarmupFinishedPayload {
  accountId: string;
  accountName: string;
  kind: AutoWarmupWindowKind;
  entry: AutoWarmupLedger[string] | null;
  error: string | null;
}
const isMacOs =
  typeof navigator !== "undefined" &&
  /(Mac|iPhone|iPod|iPad)/i.test(navigator.userAgent);

function readStoredStringArray(key: string): string[] {
  if (typeof window === "undefined") return [];
  try {
    const parsed = JSON.parse(window.localStorage.getItem(key) ?? "[]");
    return Array.isArray(parsed) ? parsed.filter((item) => typeof item === "string") : [];
  } catch {
    return [];
  }
}

function readStoredAutoWarmupLedger(): AutoWarmupLedger {
  if (typeof window === "undefined") return {};
  try {
    const parsed = JSON.parse(window.localStorage.getItem(AUTO_WARMUP_LEDGER_STORAGE_KEY) ?? "{}");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};

    const entries: Array<[string, AutoWarmupLedger[string]]> = [];
    for (const [accountId, value] of Object.entries(parsed)) {
      if (!value || typeof value !== "object" || Array.isArray(value)) continue;

      const entry: AutoWarmupLedger[string] = {};
      if (
        "lastSuccessfulWarmupAt" in value &&
        typeof value.lastSuccessfulWarmupAt === "number"
      ) {
        entry.lastSuccessfulWarmupAt = value.lastSuccessfulWarmupAt;
      }
      if ("lastAutoWindowKey" in value && typeof value.lastAutoWindowKey === "string") {
        entry.lastAutoWindowKey = value.lastAutoWindowKey;
      }
      if (
        "lastAutoWindowKind" in value &&
        (value.lastAutoWindowKind === "session" || value.lastAutoWindowKind === "weekly")
      ) {
        entry.lastAutoWindowKind = value.lastAutoWindowKind;
      }

      if (Object.keys(entry).length > 0) entries.push([accountId, entry]);
    }
    return Object.fromEntries(entries);
  } catch {
    return {};
  }
}

function readStoredTimedWarmupLedger(): Record<string, string> {
  if (typeof window === "undefined") return {};
  try {
    const parsed = JSON.parse(window.localStorage.getItem(TIMED_WARMUP_LEDGER_STORAGE_KEY) ?? "{}");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return Object.fromEntries(
      Object.entries(parsed).filter(
        (entry): entry is [string, string] =>
          typeof entry[0] === "string" && typeof entry[1] === "string"
      )
    );
  } catch {
    return {};
  }
}

function isLimitFull(usedPercent: number | null | undefined): boolean {
  return usedPercent !== null && usedPercent !== undefined && usedPercent >= LIMIT_FULL_THRESHOLD;
}

function getPreferredUsedPercent(usage: UsageInfo | undefined): number | null | undefined {
  return usage?.primary_used_percent ?? usage?.secondary_used_percent;
}

function getPreferredResetsAt(usage: UsageInfo | undefined): number | null | undefined {
  return usage?.primary_resets_at ?? usage?.secondary_resets_at;
}

function getTimedWarmupTargets(accounts: AccountWithUsage[]): AccountWithUsage[] {
  return accounts.filter(
    (account) =>
      account.usage &&
      !account.usageLoading &&
      !account.usage.error &&
      !isLimitFull(account.usage.secondary_used_percent)
  );
}

function matchesAccountSearch(
  account: AccountWithUsage,
  normalizedQuery: string
): boolean {
  if (!normalizedQuery) return true;

  return (
    account.name.toLowerCase().includes(normalizedQuery) ||
    account.email?.toLowerCase().includes(normalizedQuery) === true
  );
}

function App() {
  const {
    accounts,
    loading,
    error,
    loadAccounts,
    applyUnifiedCodexSnapshot,
    refreshUsage,
    refreshSingleUsage,
    warmupAccount,
    warmupAllAccounts,
    switchAccount,
    deleteAccount,
    renameAccount,
    importFromFile,
    exportAccountsSlimText,
    importAccountsSlimText,
    startOAuthLogin,
    completeOAuthLogin,
    cancelOAuthLogin,
    loadMaskedAccountIds,
    saveMaskedAccountIds,
  } = useAccounts();

  const {
    syncedState,
    loading: unifiedLoading,
    error: unifiedError,
    refreshingProviders,
    refreshingAccountIds,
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
  } = useUnifiedState();

  const [activeProvider, setActiveProvider] = useState<ActivePlatform>(readActivePlatform);
  const [wbVariant, setWbVariant] = useState<WorkBuddyVariant>("cn");
  const [wbTarget, setWbTarget] = useState<WorkBuddyTarget>("workbuddy");
  const [wbSearchQuery, setWbSearchQuery] = useState("");
  const [isWbAddModalOpen, setIsWbAddModalOpen] = useState(false);
  const [subscriptionExpiries, setSubscriptionExpiries] = useState<Record<string, string>>({});
  const workbuddy = useWorkBuddy(true);
  const [copilotAccounts, setCopilotAccounts] = useState<CopilotAccountView[]>([]);
  const [copilotLoading, setCopilotLoading] = useState(false);
  const [copilotRefreshing, setCopilotRefreshing] = useState(false);
  const [cursorAccounts, setCursorAccounts] = useState<CursorAccountView[]>([]);
  const [cursorLoading, setCursorLoading] = useState(false);
  const [cursorRefreshing, setCursorRefreshing] = useState(false);
  const [isLanControlOpen, setIsLanControlOpen] = useState(false);
  const [memoOpen, setMemoOpen] = useState(false);
  const [isWebServerModalOpen, setIsWebServerModalOpen] = useState(false);
  const [webServerStatus, setWebServerStatus] = useState<WebServerStatus>({
    running: false,
    port: 14280,
    localUrl: "http://127.0.0.1:14280",
    lanUrls: [],
  });

  useEffect(() => {
    if (!isTauriRuntime()) return;
    void invokeBackend<WebServerStatus>("web_server_status")
      .then((s) => {
        if (s) setWebServerStatus(s);
      })
      .catch(() => {});
  }, []);

  const loadCopilotAccounts = useCallback(async () => {
    setCopilotLoading(true);
    try {
      const list = await invokeBackend<CopilotAccountView[]>("copilot_list_accounts");
      if (Array.isArray(list)) setCopilotAccounts(list);
    } catch {
      // ignore
    } finally {
      setCopilotLoading(false);
    }
  }, []);

  const loadCursorAccounts = useCallback(async () => {
    setCursorLoading(true);
    try {
      const list = await invokeBackend<CursorAccountView[]>("cursor_list_accounts");
      if (Array.isArray(list)) setCursorAccounts(list);
    } catch {
      // ignore
    } finally {
      setCursorLoading(false);
    }
  }, []);

  const handleRefreshCopilotAll = useCallback(
    async (force = false) => {
      setCopilotRefreshing(true);
      try {
        const list = await invokeBackend<CopilotAccountView[]>("copilot_refresh_all", { force });
        if (Array.isArray(list)) setCopilotAccounts(list);
      } finally {
        setCopilotRefreshing(false);
      }
    },
    []
  );

  const handleRefreshCursorAll = useCallback(
    async (force = false) => {
      setCursorRefreshing(true);
      try {
        const list = await invokeBackend<CursorAccountView[]>("cursor_refresh_all", { force });
        if (Array.isArray(list)) setCursorAccounts(list);
      } finally {
        setCursorRefreshing(false);
      }
    },
    []
  );

  useEffect(() => {
    void loadCopilotAccounts();
    void loadCursorAccounts();
    if (!isTauriRuntime()) return;
    let disposed = false;
    const unlisteners: Array<() => void> = [];
    void import("@tauri-apps/api/event").then(async ({ listen }) => {
      const u1 = await listen("copilot-updated", () => {
        if (!disposed) void loadCopilotAccounts();
      });
      const u2 = await listen("cursor-updated", () => {
        if (!disposed) void loadCursorAccounts();
      });
      if (disposed) {
        u1();
        u2();
      } else {
        unlisteners.push(u1, u2);
      }
    });
    return () => {
      disposed = true;
      for (const stop of unlisteners) stop();
    };
  }, [loadCopilotAccounts, loadCursorAccounts]);

  useEffect(() => {
    void invokeBackend<Record<string, string>>("get_subscription_expiries")
      .then((map) => {
        if (map && typeof map === "object") setSubscriptionExpiries(map);
      })
      .catch(() => {});
  }, []);

  const handleSaveSubscriptionExpiry = useCallback(
    async (
      provider: "codex" | "antigravity" | "workbuddy" | "copilot" | "cursor",
      accountId: string,
      expiresAt: string | null
    ) => {
      const updated = await invokeBackend<Record<string, string>>("set_subscription_expiry", {
        provider,
        accountId,
        expiresAt,
      });
      if (updated && typeof updated === "object") {
        setSubscriptionExpiries(updated);
      }
    },
    []
  );
  const [isAddModalOpen, setIsAddModalOpen] = useState(false);
  const [isAgAddModalOpen, setIsAgAddModalOpen] = useState(false);
  const [agAddModalTab, setAgAddModalTab] = useState<AntigravityAddTab>("oauth");
  const [agSort, setAgSort] = useState<
    "bottleneck_desc" | "gemini_desc" | "claude_desc" | "name_asc"
  >("bottleneck_desc");
  const [agSearchQuery, setAgSearchQuery] = useState("");
  const [agSwitchingId, setAgSwitchingId] = useState<string | null>(null);
  const [confirmingPendingProvider, setConfirmingPendingProvider] =
    useState<ProviderKind | null>(null);
  const [dismissingPendingProvider, setDismissingPendingProvider] =
    useState<ProviderKind | null>(null);
  const [isConfigModalOpen, setIsConfigModalOpen] = useState(false);
  const [configModalMode, setConfigModalMode] = useState<"slim_export" | "slim_import">(
    "slim_export"
  );
  const [configPayload, setConfigPayload] = useState("");
  const [configModalError, setConfigModalError] = useState<string | null>(null);
  const [configCopied, setConfigCopied] = useState(false);
  const [switchingId, setSwitchingId] = useState<string | null>(null);
  const [deleteConfirmId, setDeleteConfirmId] = useState<string | null>(null);
  const [processInfo, setProcessInfo] = useState<CodexProcessInfo | null>(null);
  const [pendingSwitchAccountId, setPendingSwitchAccountId] = useState<string | null>(null);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [isOpeningCodex, setIsOpeningCodex] = useState(false);
  const [isExportingSlim, setIsExportingSlim] = useState(false);
  const [isImportingSlim, setIsImportingSlim] = useState(false);
  const [isExportingFull, setIsExportingFull] = useState(false);
  const [isImportingFull, setIsImportingFull] = useState(false);
  const [isWarmingAll, setIsWarmingAll] = useState(false);
  const [warmingUpId, setWarmingUpId] = useState<string | null>(null);
  const [refreshSuccess, setRefreshSuccess] = useState(false);
  const [warmupToast, setWarmupToast] = useState<{
    message: string;
    isError: boolean;
  } | null>(null);
  const [autoWarmupAllEnabled, setAutoWarmupAllEnabled] = useState(() => {
    return readAutoWarmupAllEnabled();
  });
  const [autoWarmupAccountIds, setAutoWarmupAccountIds] = useState<Set<string>>(
    () => new Set(readStoredStringArray(AUTO_WARMUP_ACCOUNTS_STORAGE_KEY))
  );
  const [autoWarmupLedger, setAutoWarmupLedger] =
    useState<AutoWarmupLedger>(() => readStoredAutoWarmupLedger());
  const [autoWarmupRunningIds, setAutoWarmupRunningIds] = useState<Set<string>>(
    new Set()
  );
  const [timedWarmupEnabled, setTimedWarmupEnabled] = useState(() =>
    readTimedWarmupEnabled()
  );
  const [timedWarmupTimes, setTimedWarmupTimes] = useState<string[]>(() =>
    readTimedWarmupTimes()
  );
  const [isTimedWarmupOpen, setIsTimedWarmupOpen] = useState(false);
  const [timedWarmupRunning, setTimedWarmupRunning] = useState(false);
  const [timedWarmupDraft, setTimedWarmupDraft] = useState("");
  const [maskedAccounts, setMaskedAccounts] = useState<Set<string>>(new Set());
  const [accountSearchQuery, setAccountSearchQuery] = useState("");
  const [isAccountSearchOpen, setIsAccountSearchOpen] = useState(false);
  const isCodexSearchEnabled = accounts.length >= ACCOUNT_SEARCH_THRESHOLD;
  const isAgSearchEnabled = syncedState.antigravity.accounts.length >= ACCOUNT_SEARCH_THRESHOLD;
  const isWbSearchEnabled = workbuddy.snapshot.accounts.length >= 2;
  const isActiveSearchEnabled =
    activeProvider === "home"
      ? false
      : activeProvider === "antigravity"
        ? isAgSearchEnabled
        : activeProvider === "workbuddy"
          ? isWbSearchEnabled
          : isCodexSearchEnabled;
  const [otherAccountsSort, setOtherAccountsSort] = useState<
    | "deadline_asc"
    | "deadline_desc"
    | "remaining_desc"
    | "remaining_asc"
    | "subscription_asc"
    | "subscription_desc"
  >("deadline_asc");
  const [isActionsMenuOpen, setIsActionsMenuOpen] = useState(false);
  const [isNavMenuOpen, setIsNavMenuOpen] = useState(false);
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [autoResumeSessions, setAutoResumeSessions] = useState(() => readAutoResumeSessions());
  const [recoveryState, setRecoveryState] = useState<RecoveryState | null>(null);
  const [isCompletingForceClose, setIsCompletingForceClose] = useState(false);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const forceCloseInFlightRef = useRef(false);

  useEffect(() => {
    if (!isTauriRuntime()) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void import("@tauri-apps/api/event").then(async ({ listen }) => {
      const stop = await listen("desktop-reopen-settings-requested", () => {
        setIsSettingsOpen(true);
      });
      if (disposed) stop();
      else unlisten = stop;
    }).catch((err) => console.error("Failed to listen for settings requests:", err));
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  const actionsMenuRef = useRef<HTMLDivElement | null>(null);
  const navMenuRef = useRef<HTMLDivElement | null>(null);
  const [themeMode, setThemeMode] = useState<ThemeMode>(readStoredTheme);
  const [isWindowMaximized, setIsWindowMaximized] = useState(false);
  const [closeBehaviorPromptOpen, setCloseBehaviorPromptOpen] = useState(false);
  const [closeBehaviorDontAskAgain, setCloseBehaviorDontAskAgain] = useState(false);
  const [isCompletingCloseBehavior, setIsCompletingCloseBehavior] = useState(false);
  const accountsRef = useRef(accounts);
  const autoWarmupAccountIdsRef = useRef(autoWarmupAccountIds);
  const autoWarmupLedgerRef = useRef(autoWarmupLedger);
  const autoWarmupRunningIdsRef = useRef(autoWarmupRunningIds);
  const autoWarmupRetryAfterRef = useRef<Record<string, number>>({});
  const timedWarmupRunningRef = useRef(timedWarmupRunning);
  // Tracks the last calendar date (YYYY-MM-DD) each scheduled time fired on,
  // so each time triggers at most once per day.
  const timedWarmupLastFireRef = useRef<Record<string, string>>(readStoredTimedWarmupLedger());

  useEffect(() => {
    accountsRef.current = accounts;
  }, [accounts]);

  useEffect(() => {
    if (!isCodexSearchEnabled && accountSearchQuery) {
      setAccountSearchQuery("");
    }
  }, [accountSearchQuery, isCodexSearchEnabled]);

  useEffect(() => {
    if (!isAgSearchEnabled && agSearchQuery) {
      setAgSearchQuery("");
    }
  }, [agSearchQuery, isAgSearchEnabled]);

  useEffect(() => {
    autoWarmupAccountIdsRef.current = autoWarmupAccountIds;
  }, [autoWarmupAccountIds]);

  useEffect(() => {
    autoWarmupRunningIdsRef.current = autoWarmupRunningIds;
  }, [autoWarmupRunningIds]);

  useEffect(() => {
    timedWarmupRunningRef.current = timedWarmupRunning;
  }, [timedWarmupRunning]);

  useEffect(() => {
    try {
      writeTimedWarmupEnabled(timedWarmupEnabled);
    } catch {
      // Ignore storage errors; timed warm-up still works for the current session.
    }
  }, [timedWarmupEnabled]);

  useEffect(() => {
    try {
      writeTimedWarmupTimes(timedWarmupTimes);
    } catch {
      // Ignore storage errors; timed warm-up still works for the current session.
    }
  }, [timedWarmupTimes]);

  useEffect(() => {
    if (loading || error) return;

    const validAccountIds = new Set(accounts.map((account) => account.id));

    setAutoWarmupAccountIds((prev) => {
      const next = new Set(Array.from(prev).filter((id) => validAccountIds.has(id)));
      return next.size === prev.size ? prev : next;
    });

    setAutoWarmupLedger((prev) => {
      const next = Object.fromEntries(
        Object.entries(prev).filter(([accountId]) => validAccountIds.has(accountId))
      );
      return Object.keys(next).length === Object.keys(prev).length ? prev : next;
    });

    for (const accountId of Object.keys(autoWarmupRetryAfterRef.current)) {
      if (!validAccountIds.has(accountId)) {
        delete autoWarmupRetryAfterRef.current[accountId];
      }
    }
  }, [accounts, error, loading]);

  useEffect(() => {
    autoWarmupLedgerRef.current = autoWarmupLedger;
    try {
      window.localStorage.setItem(
        AUTO_WARMUP_LEDGER_STORAGE_KEY,
        JSON.stringify(autoWarmupLedger)
      );
    } catch {
      // Ignore storage errors; auto warm-up still works for the current session.
    }
  }, [autoWarmupLedger]);

  useEffect(() => {
    try {
      writeAutoWarmupAllEnabled(autoWarmupAllEnabled);
    } catch {
      // Ignore storage errors; auto warm-up still works for the current session.
    }

    if (isTauriRuntime()) {
      void import("@tauri-apps/api/event")
        .then(({ emit }) => emit(AUTO_WARMUP_ALL_CHANGED_EVENT, autoWarmupAllEnabled))
        .catch((err) => console.error("Failed to sync tray auto warm-up:", err));
      // The ledger rides along so history from older builds migrates in the
      // same write that enables the native scheduler (newer entries win).
      void invokeBackend("set_auto_warmup_config", {
        enabledAll: autoWarmupAllEnabled,
        ledger: autoWarmupLedgerRef.current,
      }).catch((err) => console.error("Failed to sync native auto warm-up:", err));
    }
  }, [autoWarmupAllEnabled]);

  useEffect(() => {
    try {
      window.localStorage.setItem(
        AUTO_WARMUP_ACCOUNTS_STORAGE_KEY,
        JSON.stringify(Array.from(autoWarmupAccountIds))
      );
    } catch {
      // Ignore storage errors; auto warm-up still works for the current session.
    }

    if (isTauriRuntime()) {
      void invokeBackend("set_auto_warmup_config", {
        accountIds: Array.from(autoWarmupAccountIds),
        ledger: autoWarmupLedgerRef.current,
      }).catch((err) => console.error("Failed to sync native auto warm-up:", err));
    }
  }, [autoWarmupAccountIds]);

  const handleTitlebarDrag = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      if (!isTauriRuntime() || event.button !== 0) return;
      void getTauriWindow()?.startDragging();
    },
    []
  );

  const handleTitlebarDoubleClick = useCallback(() => {
    if (!isTauriRuntime()) return;
    void getTauriWindow()?.toggleMaximize();
  }, []);

  const toggleMask = (accountId: string) => {
    setMaskedAccounts((prev) => {
      const next = new Set(prev);
      if (next.has(accountId)) {
        next.delete(accountId);
      } else {
        next.add(accountId);
      }
      void saveMaskedAccountIds(Array.from(next));
      return next;
    });
  };

  useEffect(() => {
    writeActivePlatform(activeProvider);
    setIsActionsMenuOpen(false);
    setIsNavMenuOpen(false);
    setIsTimedWarmupOpen(false);
  }, [activeProvider]);

  useEffect(() => {
    if (!isTauriRuntime()) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void import("@tauri-apps/api/event")
      .then(async ({ listen }) => {
        const stop = await listen<StateSyncedPayload>(STATE_SYNCED_EVENT, ({ payload }) => {
          if (disposed) return;
          void invokeBackend<Record<string, string>>("get_subscription_expiries")
            .then((map) => {
              if (!disposed && map && typeof map === "object") setSubscriptionExpiries(map);
            })
            .catch(() => {});
          const incomingCodex = payload?.codex?.accounts;
          if (Array.isArray(incomingCodex) && incomingCodex.length > 0) {
            const currentIds = new Set(accountsRef.current.map((a) => a.id));
            const membershipChanged =
              incomingCodex.length !== accountsRef.current.length ||
              incomingCodex.some((a) => !currentIds.has(a.id));
            if (membershipChanged) {
              void loadAccounts(true).then(() => {
                if (!disposed) applyUnifiedCodexSnapshot(incomingCodex);
              });
            } else {
              applyUnifiedCodexSnapshot(incomingCodex);
            }
          } else {
            void loadAccounts(true);
          }
        });
        if (disposed) stop();
        else unlisten = stop;
      })
      .catch((err) => console.error("Failed to listen for state-synced:", err));
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [applyUnifiedCodexSnapshot, loadAccounts]);

  const activeProviderAccounts =
    activeProvider === "home"
      ? [...accounts, ...syncedState.antigravity.accounts, ...workbuddy.snapshot.accounts]
      : activeProvider === "antigravity"
        ? syncedState.antigravity.accounts
        : activeProvider === "workbuddy"
          ? workbuddy.snapshot.accounts
          : accounts;

  const allMasked =
    activeProviderAccounts.length > 0 &&
    activeProviderAccounts.every((account) => maskedAccounts.has(account.id));

  const toggleMaskAll = () => {
    setMaskedAccounts((prev) => {
      const targetIds = activeProviderAccounts.map((account) => account.id);
      const shouldMaskAll = !targetIds.every((id) => prev.has(id));
      const next = new Set(prev);
      for (const id of targetIds) {
        if (shouldMaskAll) next.add(id);
        else next.delete(id);
      }
      void saveMaskedAccountIds(Array.from(next));
      return next;
    });
  };

  const checkProcesses = useCallback(async () => {
    try {
      const info = await invokeBackend<CodexProcessInfo>("check_codex_processes");
      setProcessInfo((prev) => {
        if (
          prev &&
          prev.can_switch === info.can_switch &&
          prev.count === info.count &&
          prev.background_count === info.background_count &&
          prev.pids.length === info.pids.length &&
          prev.pids.every((pid, index) => pid === info.pids[index])
        ) {
          return prev;
        }
        return info;
      });
      return info;
    } catch (err) {
      console.error("Failed to check processes:", err);
      return null;
    }
  }, []);

  // Check processes on mount and periodically
  useEffect(() => {
    checkProcesses();
    const interval = setInterval(checkProcesses, 5000);
    return () => clearInterval(interval);
  }, [checkProcesses]);

  // Load masked accounts from storage on mount
  useEffect(() => {
    loadMaskedAccountIds().then((ids) => {
      if (ids.length > 0) {
        setMaskedAccounts(new Set(ids));
      }
    });
  }, [loadMaskedAccountIds]);

  useEffect(() => {
    if (!isActionsMenuOpen) return;

    const handleClickOutside = (event: MouseEvent) => {
      if (!actionsMenuRef.current) return;
      if (!actionsMenuRef.current.contains(event.target as Node)) {
        setIsActionsMenuOpen(false);
      }
    };

    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, [isActionsMenuOpen]);

  useEffect(() => {
    if (!isNavMenuOpen) return;

    const handleClickOutside = (event: MouseEvent) => {
      if (!navMenuRef.current) return;
      if (!navMenuRef.current.contains(event.target as Node)) {
        setIsNavMenuOpen(false);
      }
    };

    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, [isNavMenuOpen]);

  useEffect(() => {
    if (!isTimedWarmupOpen) return;

    const handleClickOutside = (event: MouseEvent) => {
      if (!navMenuRef.current) return;
      if (!navMenuRef.current.contains(event.target as Node)) {
        setIsTimedWarmupOpen(false);
      }
    };

    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, [isTimedWarmupOpen]);

  useEffect(() => {
    applyTheme(themeMode);
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, themeMode);
    } catch {
      // Ignore storage errors; theme still works for current session.
    }

    if (isTauriRuntime()) {
      void import("@tauri-apps/api/event")
        .then(({ emit }) => emit(THEME_CHANGED_EVENT, themeMode))
        .catch((err) => console.error("Failed to sync tray theme:", err));
    }
  }, [themeMode]);

  useEffect(() => {
    if (!isTauriRuntime() || isMacOs) return;

    const appWindow = getTauriWindow();
    if (!appWindow) return;

    let unlisten: (() => void) | undefined;

    const syncMaximizedState = async () => {
      try {
        setIsWindowMaximized(await appWindow.isMaximized());
      } catch (err) {
        console.error("Failed to read window state:", err);
      }
    };

    void syncMaximizedState();

    appWindow
      .onResized(() => {
        void syncMaximizedState();
      })
      .then((fn) => {
        unlisten = fn;
      })
      .catch((err) => {
        console.error("Failed to watch window resize:", err);
      });

    return () => {
      unlisten?.();
    };
  }, []);

  const handleSwitch = async (accountId: string) => {
    try {
      setSwitchingId(accountId);
      const latestProcessInfo = await checkProcesses();
      if (!latestProcessInfo) {
        showWarmupToast("Could not check running Codex processes. Try again.", true);
        return;
      }
      if (!latestProcessInfo.can_switch) {
        setPendingSwitchAccountId(accountId);
        setForceCloseConfirmOpen(true);
        return;
      }

      await switchAccount(accountId);
    } catch (err) {
      console.error("Failed to switch account:", err);
      const latestProcessInfo = await checkProcesses();
      if (latestProcessInfo && !latestProcessInfo.can_switch) {
        setPendingSwitchAccountId(accountId);
        setForceCloseConfirmOpen(true);
      } else {
        showWarmupToast(`Switch failed: ${formatWarmupError(err)}`, true);
      }
    } finally {
      setSwitchingId(null);
    }
  };

  const handleDelete = async (accountId: string) => {
    if (deleteConfirmId !== accountId) {
      setDeleteConfirmId(accountId);
      setTimeout(() => setDeleteConfirmId(null), 3000);
      return;
    }

    try {
      await deleteAccount(accountId);
      setDeleteConfirmId(null);
    } catch (err) {
      console.error("Failed to delete account:", err);
    }
  };

  const handleRefresh = async () => {
    setIsRefreshing(true);
    setRefreshSuccess(false);
    try {
      await refreshUsage(undefined, { refreshMetadata: true });
      setRefreshSuccess(true);
      setTimeout(() => setRefreshSuccess(false), 2000);
    } finally {
      setIsRefreshing(false);
    }
  };

  const showWarmupToast = useCallback((message: string, isError = false) => {
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    setWarmupToast({ message, isError });
    toastTimerRef.current = setTimeout(() => setWarmupToast(null), isError ? 10000 : 2500);
  }, []);

  const formatWarmupError = useCallback((err: unknown) => {
    if (!err) return "Unknown error";
    if (err instanceof Error && err.message) return err.message;
    if (typeof err === "string") return err;
    try {
      return JSON.stringify(err);
    } catch {
      return "Unknown error";
    }
  }, []);

  const markSuccessfulWarmup = useCallback(
    (accountId: string, timestamp = Date.now(), window?: AutoWarmupWindow) => {
      delete autoWarmupRetryAfterRef.current[accountId];
      setAutoWarmupLedger((prev) => ({
        ...prev,
        [accountId]: {
          lastSuccessfulWarmupAt: timestamp,
          ...(window
            ? {
                lastAutoWindowKey: getAutoWarmupWindowKey(window),
                lastAutoWindowKind: window.kind,
              }
            : {}),
        },
      }));
    },
    []
  );

  const {
    forceCloseConfirmOpen,
    setForceCloseConfirmOpen,
    isForceClosingCodex: isKillingCodex,
    closeCodexProcesses,
  } = useForceCloseCodexProcesses({
    processCount: processInfo?.count ?? 0,
    checkProcesses,
    showToast: showWarmupToast,
    formatError: formatWarmupError,
  });
  const isForceClosingCodex = isKillingCodex || isCompletingForceClose;
  const desktopReopen = useDesktopReopen(forceCloseConfirmOpen);
  const codexClose = useCodexClosePreference(forceCloseConfirmOpen);
  const saveDesktopReopenPreference = (value: DesktopReopenPreference) => {
    try {
      desktopReopen.savePreference(value);
    } catch (err) {
      showWarmupToast(`Could not save preference: ${formatWarmupError(err)}`, true);
    }
  };
  const saveCodexClosePreference = (value: CodexClosePreference) => {
    try {
      codexClose.savePreference(value);
    } catch (err) {
      showWarmupToast(`Could not save close preference: ${formatWarmupError(err)}`, true);
    }
  };


  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let unlistenAutoWarmup: (() => void) | undefined;
    let unlistenCloseBehavior: (() => void) | undefined;
    let unlistenAutoSwitchEvent: (() => void) | undefined;

    void (async () => {
      if (!isTauriRuntime()) return;
      const { listen } = await import("@tauri-apps/api/event");
      unlisten = await listen<SwitchAccountBlockedPayload>(
        SWITCH_ACCOUNT_BLOCKED_EVENT,
        async (event) => {
          if (forceCloseInFlightRef.current) return;
          const latestProcessInfo = await checkProcesses();
          const accountId = event.payload?.accountId;

          if (accountId && latestProcessInfo && !latestProcessInfo.can_switch) {
            setPendingSwitchAccountId(accountId);
            setForceCloseConfirmOpen(true);
            return;
          }

          if (accountId && latestProcessInfo?.can_switch) {
            try {
              setSwitchingId(accountId);
              await switchAccount(accountId);
              setPendingSwitchAccountId(null);
              showWarmupToast("Switched account from tray.");
            } catch (err) {
              console.error("Failed to retry tray account switch:", err);
              showWarmupToast(`Switch failed: ${formatWarmupError(err)}`, true);
            } finally {
              setSwitchingId(null);
            }
            return;
          }

          showWarmupToast(
            event.payload?.error || "Account switch was blocked.",
            true
          );
        }
      );
      unlistenAutoWarmup = await listen<boolean>(
        AUTO_WARMUP_ALL_CHANGED_EVENT,
        ({ payload }) => {
          if (typeof payload === "boolean") {
            setAutoWarmupAllEnabled(payload);
          }
        }
      );
      unlistenCloseBehavior = await listen<CloseBehaviorRequestedPayload>(
        CLOSE_BEHAVIOR_REQUESTED_EVENT,
        ({ payload }) => {
          const requestId = payload?.requestId;
          if (typeof requestId === "number") {
            void invokeBackend("ack_close_behavior_prompt", { requestId });
          }
          setCloseBehaviorDontAskAgain(false);
          setCloseBehaviorPromptOpen(true);
        }
      );
      unlistenAutoSwitchEvent = await listen<AutoSwitchEvent>(
        AUTO_SWITCH_EVENT,
        ({ payload }) => {
          const label = payload.provider === "codex" ? "Codex" : "Antigravity";
          const isError = payload.outcome === "failed" || payload.outcome === "no_candidate";
          showWarmupToast(`${label} 自动切号：${payload.message}`, isError);
        }
      );
    })();

    return () => {
      unlisten?.();
      unlistenAutoWarmup?.();
      unlistenCloseBehavior?.();
      unlistenAutoSwitchEvent?.();
    };
  }, [checkProcesses, formatWarmupError, setForceCloseConfirmOpen, showWarmupToast, switchAccount]);

  const handleCloseBehaviorChoice = useCallback(
    async (mode: DockDisplayMode) => {
      try {
        setIsCompletingCloseBehavior(true);
        await invokeBackend("complete_close_behavior", {
          mode,
          dontAskAgain: closeBehaviorDontAskAgain,
        });
        setCloseBehaviorPromptOpen(false);
      } catch (err) {
        console.error("Failed to complete close behavior:", err);
        showWarmupToast(`Close failed: ${formatWarmupError(err)}`, true);
      } finally {
        setIsCompletingCloseBehavior(false);
      }
    },
    [closeBehaviorDontAskAgain, formatWarmupError, showWarmupToast]
  );

  const saveAutoResumeSessions = (enabled: boolean) => {
    try {
      writeAutoResumeSessions(enabled);
      setAutoResumeSessions(enabled);
    } catch (err) {
      showWarmupToast(`Could not save auto-resume preference: ${formatWarmupError(err)}`, true);
    }
  };

  const handleForceCloseConfirm = async () => {
    if (forceCloseInFlightRef.current || desktopReopen.checking) return;
    forceCloseInFlightRef.current = true;
    const accountId = pendingSwitchAccountId;
    const shouldReopen = desktopReopen.available && desktopReopen.reopen;
    let preparedRecoveryCount = 0;
    let reopened = false;
    let closeStarted = false;
    setIsCompletingForceClose(true);
    try {
      if (accountId && autoResumeSessions && shouldReopen) {
        preparedRecoveryCount = await invokeBackend<number>("prepare_codex_session_recovery");
      }
      try {
        desktopReopen.rememberSelection();
      } catch (err) {
        showWarmupToast(`Could not save preference: ${formatWarmupError(err)}`, true);
      }
      try {
        codexClose.rememberSelection();
      } catch (err) {
        showWarmupToast(`Could not save close preference: ${formatWarmupError(err)}`, true);
      }
      closeStarted = true;
      const result = await closeCodexProcesses(shouldReopen, codexClose.forceClose);
      if (!result?.processInfo?.can_switch) {
        if (preparedRecoveryCount > 0) {
          await invokeBackend("cancel_codex_session_recovery").catch(() => undefined);
        }
        return;
      }

      await finishForceClose(
        { canSwitch: true, reopenToken: result.reopenToken },
        accountId ? async () => {
          setSwitchingId(accountId);
          await switchAccount(accountId);
          showWarmupToast(`Switched account after ${codexClose.forceClose ? "force closing" : "closing"} Codex.`);
        } : null,
        async (token) => {
          try {
            await invokeBackend("reopen_closed_codex_desktop", { token });
            reopened = true;
            showWarmupToast(accountId ? "Account switched. Codex desktop reopened." : "Codex desktop reopened.");
          } catch (err) {
            showWarmupToast(`Codex closed${accountId ? " and account switched" : ""}, but reopening failed: ${formatWarmupError(err)}`, true);
          }
        },
      );
      if (preparedRecoveryCount > 0 && reopened) {
        setRecoveryState({ status: "running", progress: { completed: 0, total: preparedRecoveryCount, current_session_id: null } });
        let acceptingProgress = true;
        try {
          const { Channel } = await import("@tauri-apps/api/core");
          const onProgress = new Channel<RecoveryProgress>((progress) => {
            if (acceptingProgress) setRecoveryState({ status: "running", progress });
          });
          const report = await invokeBackend<RecoveryReport>("resume_codex_session_recovery", { onProgress });
          acceptingProgress = false;
          setRecoveryState({ status: "complete", report });
        } catch (err) {
          acceptingProgress = false;
          setRecoveryState({ status: "error", message: `账号已切换，但自动恢复会话失败：${formatWarmupError(err)}` });
        }
      } else if (preparedRecoveryCount > 0) {
        await invokeBackend("cancel_codex_session_recovery").catch(() => undefined);
      } else if (accountId && autoResumeSessions && reopened) {
        setRecoveryState({ status: "complete", report: { resumed: [], skipped: [], failed: [], timed_out: false } });
      }
      if (shouldReopen && !result.reopenToken) {
        showWarmupToast("未识别到可重新打开的桌面应用，请手动打开 Codex。", true);
      }
    } catch (err) {
      if (preparedRecoveryCount > 0) {
        await invokeBackend("cancel_codex_session_recovery").catch(() => undefined);
      }
      setForceCloseConfirmOpen(false);
      console.error("Failed to close Codex and switch account:", err);
      showWarmupToast(closeStarted ? `关闭 Codex 后切号失败：${formatWarmupError(err)}` : `无法检查运行中的对话，Codex 保持打开且未切换账号：${formatWarmupError(err)}`, true);
    } finally {
      setPendingSwitchAccountId(null);
      setSwitchingId(null);
      setIsCompletingForceClose(false);
      forceCloseInFlightRef.current = false;
      void checkProcesses();
    }
  };

  const handleWarmupAccount = async (accountId: string, accountName: string) => {
    try {
      setWarmingUpId(accountId);
      await warmupAccount(accountId);
      markSuccessfulWarmup(accountId);
      showWarmupToast(`已为 ${accountName} 发送预热请求`);
    } catch (err) {
      console.error("Failed to warm up account:", err);
      showWarmupToast(
        `${accountName} 预热失败：${formatWarmupError(err)}`,
        true
      );
    } finally {
      setWarmingUpId(null);
    }
  };

  const handleWarmupAll = async () => {
    try {
      setIsWarmingAll(true);
      const summary = await warmupAllAccounts();
      if (summary.total_accounts === 0) {
        showWarmupToast("暂无可预热的账号", true);
        return;
      }

      const warmedAt = Date.now();
      const failedAccountIds = new Set(summary.failed_account_ids);
      accounts.forEach((account) => {
        if (!failedAccountIds.has(account.id)) {
          markSuccessfulWarmup(account.id, warmedAt);
        }
      });

      if (summary.failed_account_ids.length === 0) {
        showWarmupToast(`已为全部 ${summary.warmed_accounts} 个账号发送预热请求`);
      } else {
        showWarmupToast(
          `预热完成 ${summary.warmed_accounts}/${summary.total_accounts}，失败 ${summary.failed_account_ids.length} 个`,
          true
        );
      }
    } catch (err) {
      console.error("Failed to warm up all accounts:", err);
      showWarmupToast(`一键预热失败：${formatWarmupError(err)}`, true);
    } finally {
      setIsWarmingAll(false);
    }
  };

  const toggleAutoWarmupAccount = (accountId: string) => {
    setAutoWarmupAccountIds((prev) => {
      const next = new Set(prev);
      if (next.has(accountId)) {
        next.delete(accountId);
      } else {
        next.add(accountId);
      }
      return next;
    });
  };

  const getDueAutoWarmupForAccount = useCallback(
    (accountId: string, usage: UsageInfo | undefined) => {
      return getDueAutoWarmupWindow(usage, autoWarmupLedgerRef.current[accountId]);
    },
    []
  );

  const formatWindowDuration = (minutes: number | null | undefined): string => {
    if (!minutes || minutes <= 0) return "";
    if (minutes < 24 * 60) {
      return `${Math.ceil(minutes / 60)}h`;
    }
    return `${Math.ceil(minutes / (24 * 60))}d`;
  };

  const getAutoWarmupLabel = useCallback(
    (
      usage: UsageInfo | undefined,
      isEnabled: boolean,
      isRunning: boolean
    ) => {
      if (isRunning) return "预热中...";
      if (!isEnabled) return "关";
      if (!usage || usage.error) return "开";

      const windowKind = getAutoWarmupWindowKind(usage);
      if (windowKind === "session" && isLimitFull(usage.secondary_used_percent)) {
        const weeklyDuration = formatWindowDuration(usage.secondary_window_minutes);
        return weeklyDuration ? `等待 ${weeklyDuration}` : "等待重置";
      }
      if (windowKind === "session") {
        return formatWindowDuration(usage.primary_window_minutes) || "5h";
      }
      if (windowKind === "weekly") {
        return formatWindowDuration(usage.secondary_window_minutes) || "7d";
      }

      return "开";
    },
    []
  );

  const headerAutoWarmupLabel = useMemo(() => {
    if (autoWarmupRunningIds.size > 0) return "预热中...";
    return autoWarmupAllEnabled || autoWarmupAccountIds.size > 0
      ? "开"
      : "关";
  }, [autoWarmupAccountIds.size, autoWarmupAllEnabled, autoWarmupRunningIds]);

  const timedWarmupTargetsReady = useMemo(
    () =>
      accounts.length > 0 &&
      accounts.every((account) => account.usage && !account.usageLoading),
    [accounts]
  );

  const timedWarmupTargetCount = useMemo(
    () => getTimedWarmupTargets(accounts).length,
    [accounts]
  );

  const backOffAutoWarmupRetry = useCallback((accountId: string) => {
    autoWarmupRetryAfterRef.current[accountId] =
      Date.now() + AUTO_WARMUP_RETRY_BACKOFF_MS;
  }, []);

  const runAutoWarmupForAccount = useCallback(
    async (accountId: string, accountName: string) => {
      setAutoWarmupRunningIds((prev) => new Set(prev).add(accountId));

      try {
        let freshUsage: UsageInfo;
        try {
          freshUsage = await refreshSingleUsage(accountId);
        } catch (err) {
          console.error("Auto warm-up usage refresh failed:", err);
          backOffAutoWarmupRetry(accountId);
          return;
        }

        const window = getDueAutoWarmupForAccount(accountId, freshUsage);
        if (!window) return;

        await warmupAccount(accountId);
        markSuccessfulWarmup(accountId, Date.now(), window);
        const modeLabel = window.kind === "session" ? "5小时" : "周额度";
        showWarmupToast(`已为 ${accountName} 自动发送${modeLabel}预热`);
      } catch (err) {
        console.error("Auto warm-up failed:", err);
        backOffAutoWarmupRetry(accountId);
        showWarmupToast(
          `${accountName} 自动预热失败：${formatWarmupError(err)}`,
          true
        );
      } finally {
        setAutoWarmupRunningIds((prev) => {
          const next = new Set(prev);
          next.delete(accountId);
          return next;
        });
      }
    },
    [
      backOffAutoWarmupRetry,
      formatWarmupError,
      getDueAutoWarmupForAccount,
      markSuccessfulWarmup,
      refreshSingleUsage,
      showWarmupToast,
      warmupAccount,
    ]
  );

  // Mirror the native scheduler's progress (it keeps running while this
  // webview is suspended, so these events may arrive late, after a wake-up).
  useEffect(() => {
    if (!isTauriRuntime()) return;
    let disposed = false;
    const unlisteners: Array<() => void> = [];

    void (async () => {
      const { listen } = await import("@tauri-apps/api/event");
      const unlistenStarted = await listen<NativeAutoWarmupStartedPayload>(
        NATIVE_AUTO_WARMUP_STARTED_EVENT,
        ({ payload }) => {
          setAutoWarmupRunningIds((prev) => new Set(prev).add(payload.accountId));
        }
      );
      const unlistenFinished = await listen<NativeAutoWarmupFinishedPayload>(
        NATIVE_AUTO_WARMUP_FINISHED_EVENT,
        ({ payload }) => {
          setAutoWarmupRunningIds((prev) => {
            const next = new Set(prev);
            next.delete(payload.accountId);
            return next;
          });

          if (payload.error) {
            showWarmupToast(
              `${payload.accountName} 自动预热失败：${payload.error}`,
              true
            );
            return;
          }

          const entry = payload.entry;
          if (entry) {
            setAutoWarmupLedger((prev) => ({ ...prev, [payload.accountId]: entry }));
          }
          const modeLabel = payload.kind === "session" ? "5小时" : "周额度";
          showWarmupToast(`已为 ${payload.accountName} 自动发送${modeLabel}预热`);
          void refreshSingleUsage(payload.accountId).catch(() => {});
        }
      );

      if (disposed) {
        unlistenStarted();
        unlistenFinished();
      } else {
        unlisteners.push(unlistenStarted, unlistenFinished);
      }
    })();

    return () => {
      disposed = true;
      unlisteners.forEach((unlisten) => unlisten());
    };
  }, [refreshSingleUsage, showWarmupToast]);

  useEffect(() => {
    // The desktop app hands auto warm-up to the native scheduler.
    if (isTauriRuntime()) return;
    if (!autoWarmupAllEnabled && autoWarmupAccountIds.size === 0) return;

    const checkAutoWarmup = () => {
      for (const account of accountsRef.current) {
        const autoEnabled =
          autoWarmupAllEnabled || autoWarmupAccountIdsRef.current.has(account.id);
        if (!autoEnabled || autoWarmupRunningIdsRef.current.has(account.id)) continue;

        const retryAfter = autoWarmupRetryAfterRef.current[account.id];
        if (retryAfter && Date.now() < retryAfter) continue;

        if (!getDueAutoWarmupForAccount(account.id, account.usage)) continue;

        void runAutoWarmupForAccount(account.id, account.name);
      }
    };

    checkAutoWarmup();
    const interval = window.setInterval(
      checkAutoWarmup,
      AUTO_WARMUP_CHECK_INTERVAL_MS
    );

    return () => window.clearInterval(interval);
  }, [
    autoWarmupAccountIds.size,
    autoWarmupAllEnabled,
    getDueAutoWarmupForAccount,
    runAutoWarmupForAccount,
  ]);

  const runTimedWarmup = useCallback(async () => {
    const targets = getTimedWarmupTargets(accountsRef.current);
    if (targets.length === 0) return;

    setTimedWarmupRunning(true);
    try {
      const warmedAt = Date.now();
      let warmed = 0;
      let failed = 0;
      for (const account of targets) {
        try {
          await warmupAccount(account.id);
          markSuccessfulWarmup(account.id, warmedAt);
          warmed += 1;
        } catch (err) {
          console.error("Timed warm-up failed:", err);
          failed += 1;
        }
      }

      if (failed === 0) {
        showWarmupToast(`已为 ${warmed} 个账号完成定时预热`);
      } else {
        showWarmupToast(`定时预热：成功 ${warmed} 个，失败 ${failed} 个`, true);
      }
    } finally {
      setTimedWarmupRunning(false);
    }
  }, [markSuccessfulWarmup, showWarmupToast, warmupAccount]);

  useEffect(() => {
    if (!timedWarmupEnabled || timedWarmupTimes.length === 0) return;

    const checkTimedWarmup = () => {
      if (timedWarmupRunningRef.current) return;

      const now = new Date();
      const todayKey = `${now.getFullYear()}-${now.getMonth()}-${now.getDate()}`;
      const currentTime = `${String(now.getHours()).padStart(2, "0")}:${String(
        now.getMinutes()
      ).padStart(2, "0")}`;

      // Only fire during the scheduled minute itself; a missed time (e.g. while
      // asleep) is skipped rather than warmed late at the wrong moment.
      if (!timedWarmupTimes.includes(currentTime)) return;
      if (timedWarmupLastFireRef.current[currentTime] === todayKey) return;
      if (!timedWarmupTargetsReady || timedWarmupTargetCount === 0) return;

      // Mark before running so a slow warm-up can't double-fire on the next tick.
      timedWarmupLastFireRef.current[currentTime] = todayKey;
      try {
        window.localStorage.setItem(
          TIMED_WARMUP_LEDGER_STORAGE_KEY,
          JSON.stringify(timedWarmupLastFireRef.current)
        );
      } catch {
        // Ignore storage errors; timed warm-up still works for the current session.
      }
      void runTimedWarmup();
    };

    checkTimedWarmup();
    const interval = window.setInterval(
      checkTimedWarmup,
      AUTO_WARMUP_CHECK_INTERVAL_MS
    );

    return () => window.clearInterval(interval);
  }, [
    timedWarmupEnabled,
    timedWarmupTimes,
    timedWarmupTargetsReady,
    timedWarmupTargetCount,
    runTimedWarmup,
  ]);

  const handleAddTimedWarmupTime = useCallback(() => {
    const normalized = normalizeTimedWarmupTimes([timedWarmupDraft]);
    if (normalized.length === 0) return;
    setTimedWarmupTimes((prev) =>
      normalizeTimedWarmupTimes([...prev, normalized[0]])
    );
    setTimedWarmupDraft("");
  }, [timedWarmupDraft]);

  const handleRemoveTimedWarmupTime = useCallback((time: string) => {
    setTimedWarmupTimes((prev) => prev.filter((entry) => entry !== time));
  }, []);

  const timedWarmupLabel = useMemo(() => {
    if (timedWarmupRunning) return "预热中...";
    if (!timedWarmupEnabled || timedWarmupTimes.length === 0) return "关";

    const now = new Date();
    const nowMinutes = now.getHours() * 60 + now.getMinutes();
    const upcoming = timedWarmupTimes.find((time) => {
      const [hours, minutes] = time.split(":").map(Number);
      return hours * 60 + minutes > nowMinutes;
    });
    return upcoming ?? timedWarmupTimes[0];
  }, [timedWarmupEnabled, timedWarmupRunning, timedWarmupTimes]);

  const handleExportSlimText = async () => {
    setConfigModalMode("slim_export");
    setConfigModalError(null);
    setConfigPayload("");
    setConfigCopied(false);
    setIsConfigModalOpen(true);

    try {
      setIsExportingSlim(true);
      const payload = await exportAccountsSlimText();
      setConfigPayload(payload);
      showWarmupToast(`精简配置文本已导出（共 ${accounts.length} 个账号）。`);
    } catch (err) {
      console.error("Failed to export slim text:", err);
      const message = err instanceof Error ? err.message : String(err);
      setConfigModalError(message);
      showWarmupToast("精简导出失败", true);
    } finally {
      setIsExportingSlim(false);
    }
  };

  const openImportSlimTextModal = () => {
    setConfigModalMode("slim_import");
    setConfigModalError(null);
    setConfigPayload("");
    setConfigCopied(false);
    setIsConfigModalOpen(true);
  };

  const handleImportSlimText = async () => {
    if (!configPayload.trim()) {
      setConfigModalError("请先粘贴精简配置字符串。");
      return;
    }

    try {
      setIsImportingSlim(true);
      setConfigModalError(null);
      const summary = await importAccountsSlimText(configPayload);
      setMaskedAccounts(new Set());
      setIsConfigModalOpen(false);
      showWarmupToast(
        `已导入 ${summary.imported_count} 个，跳过 ${summary.skipped_count} 个（共 ${summary.total_in_payload} 个）`
      );
    } catch (err) {
      console.error("Failed to import slim text:", err);
      const message = err instanceof Error ? err.message : String(err);
      setConfigModalError(message);
      showWarmupToast("精简导入失败", true);
    } finally {
      setIsImportingSlim(false);
    }
  };

  const handleExportFullFile = async () => {
    try {
      setIsExportingFull(true);
      const exported = await exportFullBackupFile();
      if (!exported) return;
      showWarmupToast("完整加密备份已导出。");
    } catch (err) {
      console.error("Failed to export full encrypted file:", err);
      showWarmupToast("完整备份导出失败", true);
    } finally {
      setIsExportingFull(false);
    }
  };

  const handleImportFullFile = async () => {
    try {
      setIsImportingFull(true);
      const summary = await importFullBackupFile();
      if (!summary) return;
      const accountList = await loadAccounts();
      await refreshUsage(accountList);
      const maskedIds = await loadMaskedAccountIds();
      setMaskedAccounts(new Set(maskedIds));
      showWarmupToast(
        `已导入 ${summary.imported_count} 个，跳过 ${summary.skipped_count} 个（共 ${summary.total_in_payload} 个）`
      );
    } catch (err) {
      console.error("Failed to import full encrypted file:", err);
      showWarmupToast("完整备份导入失败", true);
    } finally {
      setIsImportingFull(false);
    }
  };

  const handleOpenCodexApp = async () => {
    try {
      setIsOpeningCodex(true);
      await invokeBackend("open_codex_app");
      showWarmupToast("已打开 Codex 客户端。");
      setTimeout(() => {
        void checkProcesses();
      }, 1500);
    } catch (err) {
      console.error("Failed to open Codex app:", err);
      showWarmupToast(`打开 Codex 失败：${formatWarmupError(err)}`, true);
    } finally {
      setIsOpeningCodex(false);
    }
  };

  const handleConfirmPendingSwitch = async (provider: ProviderKind, force: boolean) => {
    try {
      setConfirmingPendingProvider(provider);
      const receipt = await confirmPendingSwitch(provider, force);
      if (provider === "codex" && receipt.switched) {
        await loadAccounts(true);
      }
      showWarmupToast(
        receipt.switched
          ? `已切换 ${provider === "antigravity" ? "Antigravity" : "Codex"} 账号。`
          : receipt.message || "切号仍在等待中。",
        !receipt.switched && !receipt.pending
      );
    } catch (err) {
      console.error("Failed to confirm pending switch:", err);
      showWarmupToast(`切号失败：${formatWarmupError(err)}`, true);
    } finally {
      setConfirmingPendingProvider(null);
    }
  };

  const handleDismissPendingSwitch = async (provider: ProviderKind) => {
    try {
      setDismissingPendingProvider(provider);
      await dismissPendingSwitch(provider);
      showWarmupToast("已忽略待确认切号。");
    } catch (err) {
      console.error("Failed to dismiss pending switch:", err);
      showWarmupToast(`忽略失败：${formatWarmupError(err)}`, true);
    } finally {
      setDismissingPendingProvider(null);
    }
  };

  const handleAgRefreshAll = async () => {
    setRefreshSuccess(false);
    try {
      await refreshProvider("antigravity", { fetchQuotas: true });
      setRefreshSuccess(true);
      setTimeout(() => setRefreshSuccess(false), 2000);
    } catch (err) {
      console.error("Failed to refresh Antigravity quotas:", err);
      showWarmupToast(`刷新失败：${formatWarmupError(err)}`, true);
    }
  };

  const handleAgSwitch = async (accountId: string) => {
    try {
      setAgSwitchingId(accountId);
      const activeTarget = syncedState.antigravityTarget ?? "antigravity";
      const receipt = await switchUnifiedAccount("antigravity", accountId, undefined, activeTarget);
      if (receipt.pending) {
        showWarmupToast(
          "Antigravity 正在运行，请在上方待确认横幅中确认或强制切换。"
        );
      } else if (receipt.switched) {
        showWarmupToast(
          activeTarget === "cli"
            ? "已切换 Antigravity CLI (agy) 账号。"
            : "已切换 Antigravity 账号。"
        );
      }
    } catch (err) {
      console.error("Failed to switch Antigravity account:", err);
      showWarmupToast(`切号失败：${formatWarmupError(err)}`, true);
    } finally {
      setAgSwitchingId(null);
    }
  };

  const handleAgDelete = async (accountId: string) => {
    if (deleteConfirmId !== accountId) {
      setDeleteConfirmId(accountId);
      setTimeout(() => setDeleteConfirmId(null), 3000);
      return;
    }

    try {
      await deleteAntigravityAccount(accountId);
      setDeleteConfirmId(null);
      showWarmupToast("已删除 Antigravity 账号。");
    } catch (err) {
      console.error("Failed to delete Antigravity account:", err);
      showWarmupToast(`删除失败：${formatWarmupError(err)}`, true);
    }
  };

  const handleAgStartOAuth = async (gcp?: boolean) => {
    const account = await startAntigravityOAuth(gcp);
    showWarmupToast(`已添加 Antigravity 账号 ${account.email || account.name}。`);
    return account;
  };

  const handleAgImportRefreshToken = async (
    refreshToken: string,
    label?: string | null
  ) => {
    const account = await importAntigravityRefreshToken(refreshToken, label);
    showWarmupToast(`已导入 Antigravity 账号 ${account.email || account.name}。`);
    return account;
  };

  const openAgAddModal = (tab: AntigravityAddTab) => {
    setAgAddModalTab(tab);
    setIsAgAddModalOpen(true);
  };

  const pendingSwitches: PendingSwitch[] = [
    syncedState.codex.pendingSwitch,
    syncedState.antigravity.pendingSwitch,
  ].filter((item): item is PendingSwitch => item !== null);

  const agAccounts = syncedState.antigravity.accounts;
  const activeAgTarget = syncedState.antigravityTarget ?? "antigravity";
  const activeAgAccount = agAccounts.find((account) => account.isActive);
  const normalizedAgSearchQuery = agSearchQuery.trim().toLowerCase();
  const matchesAgSearch = (account: (typeof agAccounts)[number]) => {
    if (!normalizedAgSearchQuery) return true;
    return (
      account.name.toLowerCase().includes(normalizedAgSearchQuery) ||
      account.email?.toLowerCase().includes(normalizedAgSearchQuery) === true
    );
  };
  const allOtherAgAccounts = agAccounts.filter((account) => !account.isActive);
  const visibleActiveAgAccount =
    activeAgAccount && matchesAgSearch(activeAgAccount) ? activeAgAccount : undefined;
  const otherAgAccounts = useMemo(() => {
    const filtered = allOtherAgAccounts.filter((account) => {
      if (!normalizedAgSearchQuery) return true;
      return (
        account.name.toLowerCase().includes(normalizedAgSearchQuery) ||
        account.email?.toLowerCase().includes(normalizedAgSearchQuery) === true
      );
    });
    return [...filtered].sort((a, b) => {
      if (agSort === "name_asc") {
        return (a.email || a.name).localeCompare(b.email || b.name);
      }
      if (agSort === "gemini_desc") {
        const ga = extractAntigravityPoolSummary(a.quotas).geminiMin ?? -1;
        const gb = extractAntigravityPoolSummary(b.quotas).geminiMin ?? -1;
        if (gb !== ga) return gb - ga;
      } else if (agSort === "claude_desc") {
        const ca = extractAntigravityPoolSummary(a.quotas).claudeGptMin ?? -1;
        const cb = extractAntigravityPoolSummary(b.quotas).claudeGptMin ?? -1;
        if (cb !== ca) return cb - ca;
      }
      const ba = a.bottleneckPct ?? -1;
      const bb = b.bottleneckPct ?? -1;
      if (bb !== ba) return bb - ba;
      return (a.email || a.name).localeCompare(b.email || b.name);
    });
  }, [allOtherAgAccounts, agSort, normalizedAgSearchQuery]);
  const hasNoMatchingAgAccounts =
    normalizedAgSearchQuery.length > 0 && !visibleActiveAgAccount && otherAgAccounts.length === 0;
  const isAgRefreshing = refreshingProviders.antigravity;

  const activeAccount = accounts.find((a) => a.is_active);
  const otherAccounts = accounts.filter((a) => !a.is_active);
  const hasRunningProcesses = processInfo && processInfo.count > 0;
  const pendingSwitchAccount = useMemo(
    () => accounts.find((account) => account.id === pendingSwitchAccountId),
    [accounts, pendingSwitchAccountId]
  );
  const closeConfirmLabel = pendingSwitchAccount
    ? "关闭并切换账号"
    : "关闭 Codex";

  const sortedOtherAccounts = useMemo(() => {
    const getResetDeadline = (resetAt: number | null | undefined) =>
      resetAt ?? Number.POSITIVE_INFINITY;

    const getSubscriptionDeadline = (expiresAt: string | null | undefined) => {
      if (!expiresAt) return null;
      const timestamp = new Date(expiresAt).getTime();
      return Number.isNaN(timestamp) ? null : timestamp;
    };

    const compareOptionalNumber = (
      aValue: number | null,
      bValue: number | null,
      direction: "asc" | "desc"
    ) => {
      if (aValue === null && bValue === null) return 0;
      if (aValue === null) return 1;
      if (bValue === null) return -1;
      return direction === "asc" ? aValue - bValue : bValue - aValue;
    };

    const getRemainingPercent = (usedPercent: number | null | undefined) => {
      if (usedPercent === null || usedPercent === undefined) {
        return Number.NEGATIVE_INFINITY;
      }
      return Math.max(0, 100 - usedPercent);
    };

    return [...otherAccounts].sort((a, b) => {
      if (
        otherAccountsSort === "subscription_asc" ||
        otherAccountsSort === "subscription_desc"
      ) {
        const subscriptionDiff = compareOptionalNumber(
          getSubscriptionDeadline(a.subscription_expires_at),
          getSubscriptionDeadline(b.subscription_expires_at),
          otherAccountsSort === "subscription_asc" ? "asc" : "desc"
        );
        if (subscriptionDiff !== 0) return subscriptionDiff;

        const deadlineDiff =
          getResetDeadline(getPreferredResetsAt(a.usage)) -
          getResetDeadline(getPreferredResetsAt(b.usage));
        if (deadlineDiff !== 0) return deadlineDiff;

        const remainingDiff =
          getRemainingPercent(getPreferredUsedPercent(b.usage)) -
          getRemainingPercent(getPreferredUsedPercent(a.usage));
        if (remainingDiff !== 0) return remainingDiff;

        return a.name.localeCompare(b.name);
      }

      if (otherAccountsSort === "deadline_asc" || otherAccountsSort === "deadline_desc") {
        const deadlineDiff =
          getResetDeadline(getPreferredResetsAt(a.usage)) -
          getResetDeadline(getPreferredResetsAt(b.usage));
        if (deadlineDiff !== 0) {
          return otherAccountsSort === "deadline_asc" ? deadlineDiff : -deadlineDiff;
        }
        const remainingDiff =
          getRemainingPercent(getPreferredUsedPercent(b.usage)) -
          getRemainingPercent(getPreferredUsedPercent(a.usage));
        if (remainingDiff !== 0) return remainingDiff;
        return a.name.localeCompare(b.name);
      }

      const remainingDiff =
        getRemainingPercent(getPreferredUsedPercent(b.usage)) -
        getRemainingPercent(getPreferredUsedPercent(a.usage));
      if (otherAccountsSort === "remaining_desc" && remainingDiff !== 0) {
        return remainingDiff;
      }
      if (otherAccountsSort === "remaining_asc" && remainingDiff !== 0) {
        return -remainingDiff;
      }
      const deadlineDiff =
        getResetDeadline(getPreferredResetsAt(a.usage)) -
        getResetDeadline(getPreferredResetsAt(b.usage));
      if (deadlineDiff !== 0) return deadlineDiff;
      return a.name.localeCompare(b.name);
    });
  }, [otherAccounts, otherAccountsSort]);

  const normalizedAccountSearchQuery = isCodexSearchEnabled
    ? accountSearchQuery.trim().toLowerCase()
    : "";
  const hasMatchingActiveAccount =
    activeAccount !== undefined &&
    matchesAccountSearch(activeAccount, normalizedAccountSearchQuery);
  const visibleOtherAccounts = useMemo(
    () =>
      sortedOtherAccounts.filter((account) =>
        matchesAccountSearch(account, normalizedAccountSearchQuery)
      ),
    [normalizedAccountSearchQuery, sortedOtherAccounts]
  );
  const hasNoMatchingAccounts =
    normalizedAccountSearchQuery.length > 0 &&
    !hasMatchingActiveAccount &&
    visibleOtherAccounts.length === 0;

  return (
    <div className="min-h-screen bg-gray-50 text-gray-900 dark:bg-gray-950 dark:text-gray-100">
      <WindowResizeBorders isMaximized={isWindowMaximized} />
      <header className="sticky top-0 z-40 border-b border-gray-200 bg-white dark:border-gray-800 dark:bg-gray-900">
        <div className="flex h-9 items-center bg-white px-3 dark:bg-gray-900">
          <div
            onMouseDown={handleTitlebarDrag}
            onDoubleClick={handleTitlebarDoubleClick}
            className={`h-full flex-1 select-none cursor-default ${isMacOs ? "ml-18 mr-2" : "mr-3"}`}
          />
          {isTauriRuntime() && !isMacOs && (
            <div className="flex items-center gap-1">
              <button
                onClick={() => {
                  void getTauriWindow()?.minimize();
                }}
                className="flex h-8 w-8 items-center justify-center rounded-md text-gray-500 transition-colors hover:bg-gray-100 hover:text-gray-900 dark:text-gray-400 dark:hover:bg-gray-800 dark:hover:text-gray-100"
                title="最小化"
              >
                <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor">
                  <path d="M5 12h14" strokeWidth="2" strokeLinecap="round" />
                </svg>
              </button>
              <button
                onClick={() => {
                  void getTauriWindow()?.toggleMaximize();
                }}
                className="flex h-8 w-8 items-center justify-center rounded-md text-gray-500 transition-colors hover:bg-gray-100 hover:text-gray-900 dark:text-gray-400 dark:hover:bg-gray-800 dark:hover:text-gray-100"
                title={isWindowMaximized ? "还原" : "最大化"}
              >
                {isWindowMaximized ? (
                  <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor">
                    <path d="M9 9h10v10H9z" strokeWidth="2" />
                    <path d="M5 15V5h10" strokeWidth="2" strokeLinecap="round" />
                  </svg>
                ) : (
                  <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor">
                    <rect x="5" y="5" width="14" height="14" strokeWidth="2" />
                  </svg>
                )}
              </button>
              <button
                onClick={() => {
                  void getTauriWindow()?.close();
                }}
                className="flex h-8 w-8 items-center justify-center rounded-md text-gray-500 transition-colors hover:bg-red-500 hover:text-white dark:text-gray-400 dark:hover:bg-red-500 dark:hover:text-white"
                title="关闭"
              >
                <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor">
                  <path d="M6 6l12 12M18 6L6 18" strokeWidth="2" strokeLinecap="round" />
                </svg>
              </button>
            </div>
          )}
        </div>

        <div className="max-w-5xl mx-auto px-4 sm:px-6 py-3 space-y-2.5">
          {/* Row 1: Brand, platform status pills, and utility actions */}
          <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
            <div className="flex flex-wrap items-center gap-2 min-w-0">
              <h1 className="text-lg sm:text-xl font-bold text-gray-900 dark:text-gray-100 tracking-tight whitespace-nowrap shrink-0">
                Agent Switcher
              </h1>
              {activeProvider === "codex" && processInfo && (
                <div className="inline-flex items-center gap-1.5 shrink-0">
                  <span
                    className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-md text-xs border whitespace-nowrap shrink-0 ${
                      hasRunningProcesses
                        ? "bg-amber-50 text-amber-700 border-amber-200 dark:bg-amber-900/30 dark:text-amber-300 dark:border-amber-700"
                        : "bg-green-50 text-green-700 border-green-200 dark:bg-green-900/30 dark:text-green-300 dark:border-green-700"
                    }`}
                  >
                    <span
                      className={`inline-block w-1.5 h-1.5 rounded-full shrink-0 ${
                        hasRunningProcesses ? "bg-amber-500" : "bg-green-500"
                      }`}
                    />
                    <span>
                      {hasRunningProcesses
                        ? `${processInfo.count} 个 Codex 运行中`
                        : "Codex 未运行"}
                    </span>
                  </span>
                  {hasRunningProcesses && (
                    <button
                      onClick={() => {
                        setPendingSwitchAccountId(null);
                        setForceCloseConfirmOpen(true);
                      }}
                      disabled={isForceClosingCodex}
                      className="inline-flex items-center rounded-md border border-red-200 bg-red-50 px-2.5 py-0.5 text-xs font-medium text-red-700 whitespace-nowrap shrink-0 transition-colors hover:bg-red-100 disabled:opacity-50 dark:border-red-800 dark:bg-red-900/20 dark:text-red-300 dark:hover:bg-red-900/30"
                      title="关闭运行中的 Codex 进程"
                    >
                      关闭
                    </button>
                  )}
                </div>
              )}
              {activeProvider === "codex" &&
                isTauriRuntime() &&
                processInfo &&
                !hasRunningProcesses && (
                  <button
                    onClick={handleOpenCodexApp}
                    disabled={isOpeningCodex || isCompletingForceClose || switchingId !== null}
                    className="inline-flex items-center rounded-md border border-green-200 bg-green-50 px-2.5 py-0.5 text-xs font-medium text-green-700 whitespace-nowrap shrink-0 transition-colors hover:bg-green-100 disabled:opacity-50 dark:border-green-800 dark:bg-green-900/20 dark:text-green-300 dark:hover:bg-green-900/30"
                    title="打开 Codex 客户端"
                  >
                    {isOpeningCodex ? "正在打开..." : "打开 Codex"}
                  </button>
                )}
              {activeProvider === "antigravity" && (
                <div className="inline-flex flex-wrap items-center gap-2 shrink-0">
                  <span className="inline-flex items-center gap-1 rounded-md border border-gray-200 bg-gray-50 px-2.5 py-0.5 text-xs font-medium text-gray-600 whitespace-nowrap shrink-0 dark:border-gray-700 dark:bg-gray-800/80 dark:text-gray-300">
                    {agAccounts.length} 个账号
                  </span>
                  <div
                    role="group"
                    aria-label="Antigravity switch target"
                    className="inline-flex items-center rounded-lg border border-gray-200 bg-gray-100 p-0.5 shrink-0 dark:border-gray-700 dark:bg-gray-800"
                  >
                    {(
                      [
                        { id: "antigravity", label: "Antigravity" },
                        { id: "cli", label: "CLI (agy)" },
                      ] as const
                    ).map((opt) => {
                      const selected =
                        (syncedState.antigravityTarget ?? "antigravity") === opt.id;
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={() => {
                            if (!selected) {
                              void setAntigravityTarget(opt.id);
                            }
                          }}
                          className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-0.5 text-xs font-semibold whitespace-nowrap shrink-0 transition-colors ${
                            selected
                              ? "bg-white text-gray-900 shadow-sm dark:bg-gray-900 dark:text-gray-100"
                              : "text-gray-600 hover:text-gray-900 dark:text-gray-400 dark:hover:text-gray-100"
                          }`}
                        >
                          {selected && (
                            <span className="h-1.5 w-1.5 rounded-full bg-emerald-500 shrink-0" />
                          )}
                          <span>{opt.label}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>

            <div className="flex items-center gap-1.5 shrink-0">
              <button
                onClick={toggleMaskAll}
                className="flex h-10 w-10 items-center justify-center rounded-lg bg-gray-100 text-gray-700 transition-colors hover:bg-gray-200 dark:bg-gray-800 dark:text-gray-200 dark:hover:bg-gray-700 shrink-0"
                title={allMasked ? "显示所有账号名和邮箱" : "隐藏所有账号名和邮箱"}
              >
                {allMasked ? (
                  <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      strokeWidth={2}
                      d="M13.875 18.825A10.05 10.05 0 0112 19c-4.478 0-8.268-2.943-9.543-7a9.97 9.97 0 011.563-3.029m5.858.908a3 3 0 114.243 4.243M9.878 9.878l4.242 4.242M9.88 9.88l-3.29-3.29m7.532 7.532l3.29 3.29M3 3l3.59 3.59m0 0A9.953 9.953 0 0112 5c4.478 0 8.268 2.943 9.543 7a10.025 10.025 0 01-4.132 5.411m0 0L21 21"
                    />
                  </svg>
                ) : (
                  <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z" />
                  </svg>
                )}
              </button>
              <button
                onClick={() =>
                  void (activeProvider === "home"
                    ? Promise.all([
                        handleRefresh(),
                        handleAgRefreshAll(),
                        workbuddy.refreshCredits(undefined, wbVariant),
                        handleRefreshCopilotAll(false),
                        handleRefreshCursorAll(false),
                      ])
                    : activeProvider === "antigravity"
                      ? handleAgRefreshAll()
                      : activeProvider === "workbuddy"
                        ? workbuddy.refreshCredits(undefined, wbVariant)
                        : activeProvider === "copilot"
                          ? handleRefreshCopilotAll(true)
                          : activeProvider === "cursor"
                            ? handleRefreshCursorAll(true)
                            : handleRefresh())
                }
                disabled={
                  activeProvider === "home"
                    ? isRefreshing ||
                      isAgRefreshing ||
                      workbuddy.refreshingCredits ||
                      copilotRefreshing ||
                      cursorRefreshing
                    : activeProvider === "antigravity"
                      ? isAgRefreshing
                      : activeProvider === "workbuddy"
                        ? workbuddy.refreshingCredits
                        : activeProvider === "copilot"
                          ? copilotRefreshing
                          : activeProvider === "cursor"
                            ? cursorRefreshing
                            : isRefreshing
                }
                className="flex h-10 w-10 items-center justify-center rounded-lg bg-gray-100 text-gray-700 transition-colors hover:bg-gray-200 disabled:opacity-50 dark:bg-gray-800 dark:text-gray-200 dark:hover:bg-gray-700 shrink-0"
                title={
                  (activeProvider === "antigravity"
                    ? isAgRefreshing
                    : activeProvider === "workbuddy"
                      ? workbuddy.refreshingCredits
                      : isRefreshing)
                    ? "正在刷新全部额度"
                    : "刷新全部额度"
                }
              >
                <span
                  className={
                    (activeProvider === "antigravity"
                      ? isAgRefreshing
                      : activeProvider === "workbuddy"
                        ? workbuddy.refreshingCredits
                        : isRefreshing)
                      ? "animate-spin inline-block"
                      : ""
                  }
                >
                  ↻
                </span>
              </button>
              {activeProvider === "codex" && (
                <button
                  onClick={() => void handleWarmupAll()}
                  disabled={isWarmingAll || accounts.length === 0}
                  className={`flex h-10 w-10 items-center justify-center rounded-lg transition-colors disabled:opacity-50 shrink-0 ${
                    isWarmingAll
                      ? "bg-amber-100 text-amber-500 dark:bg-amber-900/30 dark:text-amber-300"
                      : "bg-amber-50 text-amber-700 hover:bg-amber-100 dark:bg-amber-900/20 dark:text-amber-300 dark:hover:bg-amber-900/40"
                  }`}
                  title={isWarmingAll ? "正在预热全部账号" : "一键预热全部账号"}
                >
                  <span className={isWarmingAll ? "animate-pulse" : ""}>⚡</span>
                </button>
              )}
              {isActiveSearchEnabled && (
                <button
                  onClick={() => {
                    if (isAccountSearchOpen) {
                      setAccountSearchQuery("");
                      setAgSearchQuery("");
                      setWbSearchQuery("");
                    }
                    setIsAccountSearchOpen((prev) => !prev);
                  }}
                  className={`flex h-10 w-10 items-center justify-center rounded-lg transition-colors shrink-0 ${
                    isAccountSearchOpen
                      ? "bg-gray-900 text-white hover:bg-gray-800 dark:bg-black dark:text-white dark:hover:bg-neutral-900"
                      : "bg-gray-100 text-gray-700 hover:bg-gray-200 dark:bg-gray-800 dark:text-gray-200 dark:hover:bg-gray-700"
                  }`}
                  title={isAccountSearchOpen ? "隐藏搜索栏" : "搜索账号"}
                >
                  <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                    <circle cx="11" cy="11" r="7" />
                    <path d="m20 20-3.5-3.5" strokeLinecap="round" />
                  </svg>
                </button>
              )}

              <div className="relative" ref={navMenuRef}>
                <button
                  onClick={() => {
                    setIsTimedWarmupOpen(false);
                    setIsNavMenuOpen((prev) => !prev);
                  }}
                  className={`flex h-10 w-10 items-center justify-center rounded-lg transition-colors shrink-0 ${
                    isNavMenuOpen
                      ? "bg-gray-900 text-white hover:bg-gray-800 dark:bg-black dark:text-white dark:hover:bg-neutral-900"
                      : "bg-gray-100 text-gray-700 hover:bg-gray-200 dark:bg-gray-800 dark:text-gray-200 dark:hover:bg-gray-700"
                  }`}
                  title="更多菜单"
                >
                  <svg className="h-4 w-4" viewBox="0 0 24 24" fill="currentColor">
                    <circle cx="12" cy="5" r="1.6" />
                    <circle cx="12" cy="12" r="1.6" />
                    <circle cx="12" cy="19" r="1.6" />
                  </svg>
                </button>
                {isNavMenuOpen && (
                  <div className="absolute right-0 z-50 mt-2 w-64 rounded-xl border border-gray-200 bg-white p-2 text-gray-700 shadow-xl dark:border-neutral-800 dark:bg-black dark:text-white">
                    <button
                      onClick={() => {
                        setIsNavMenuOpen(false);
                        setIsSettingsOpen(true);
                      }}
                      className="flex w-full items-center justify-between gap-2 rounded-lg px-3 py-2 text-left text-sm transition-colors hover:bg-gray-100 dark:text-white dark:hover:bg-neutral-900"
                    >
                      设置
                    </button>
                    {(activeProvider === "codex" ||
                      activeProvider === "antigravity" ||
                      activeProvider === "workbuddy") && (
                      <button
                        onClick={() => {
                          setIsNavMenuOpen(false);
                          if (activeProvider === "workbuddy") {
                            const currentRot = workbuddy.snapshot.autoRotateConfig;
                            void workbuddy
                              .saveAutoRotateConfig({
                                ...currentRot,
                                enabled: !currentRot.enabled,
                              })
                              .catch((err) => {
                                showWarmupToast(`更新自动轮换失败：${formatWarmupError(err)}`, true);
                              });
                            return;
                          }
                          const current = syncedState[activeProvider].autoSwitchConfig;
                          void updateAutoSwitchConfig(activeProvider, {
                            ...current,
                            enabled: !current.enabled,
                          }).catch((err) => {
                            showWarmupToast(`更新自动切号失败：${formatWarmupError(err)}`, true);
                          });
                        }}
                        className="flex w-full items-center justify-between gap-2 rounded-lg px-3 py-2 text-left text-sm transition-colors hover:bg-gray-100 dark:text-white dark:hover:bg-neutral-900"
                      >
                        <span>{activeProvider === "workbuddy" ? "自动轮换" : "自动切号"}</span>
                        <span
                          className={`rounded-md px-1.5 py-0.5 text-[11px] font-medium ${
                            (activeProvider === "workbuddy"
                              ? workbuddy.snapshot.autoRotateConfig.enabled
                              : syncedState[activeProvider].autoSwitchConfig.enabled)
                              ? "bg-emerald-50 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300"
                              : "bg-gray-100 text-gray-500 dark:bg-gray-800 dark:text-gray-400"
                          }`}
                        >
                          {(activeProvider === "workbuddy"
                            ? workbuddy.snapshot.autoRotateConfig.enabled
                            : syncedState[activeProvider].autoSwitchConfig.enabled)
                            ? "开"
                            : "关"}
                        </span>
                      </button>
                    )}
                    {activeProvider === "codex" && (
                      <>
                        <button
                          onClick={() => {
                            setIsNavMenuOpen(false);
                            setAutoWarmupAllEnabled((prev) => !prev);
                          }}
                          disabled={accounts.length === 0}
                          className="flex w-full items-center justify-between gap-2 rounded-lg px-3 py-2 text-left text-sm transition-colors hover:bg-gray-100 disabled:opacity-50 dark:text-white dark:hover:bg-neutral-900"
                        >
                          <span>自动预热</span>
                          <span
                            className={`rounded-md px-1.5 py-0.5 text-[11px] font-medium ${
                              autoWarmupAllEnabled
                                ? "bg-emerald-50 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300"
                                : "bg-gray-100 text-gray-500 dark:bg-gray-800 dark:text-gray-400"
                            }`}
                          >
                            {headerAutoWarmupLabel}
                          </span>
                        </button>
                        <button
                          onClick={() => {
                            setIsNavMenuOpen(false);
                            setIsTimedWarmupOpen((prev) => !prev);
                          }}
                          className="flex w-full items-center justify-between gap-2 rounded-lg px-3 py-2 text-left text-sm transition-colors hover:bg-gray-100 dark:text-white dark:hover:bg-neutral-900"
                        >
                          <span>定时预热</span>
                          <span
                            className={`rounded-md px-1.5 py-0.5 text-[11px] font-medium ${
                              timedWarmupEnabled
                                ? "bg-emerald-50 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300"
                                : "bg-gray-100 text-gray-500 dark:bg-gray-800 dark:text-gray-400"
                            }`}
                          >
                            {timedWarmupLabel}
                          </span>
                        </button>
                      </>
                    )}
                    <button
                      onClick={() => {
                        setIsNavMenuOpen(false);
                        setThemeMode((prev) => (prev === "dark" ? "light" : "dark"));
                      }}
                      className="flex w-full items-center justify-between gap-2 rounded-lg px-3 py-2 text-left text-sm transition-colors hover:bg-gray-100 dark:text-white dark:hover:bg-neutral-900"
                    >
                      <span>外观主题</span>
                      <span className="text-[11px] text-gray-400 dark:text-gray-500">
                        {themeMode === "dark" ? "☾ 深色" : "☀ 浅色"}
                      </span>
                    </button>
                  </div>
                )}
                {isTimedWarmupOpen && (
                  <div className="absolute right-0 z-20 mt-2 w-64 rounded-lg border border-gray-200 bg-white p-3 shadow-lg dark:border-gray-700 dark:bg-gray-900">
                    <label className="flex items-center justify-between text-sm font-medium text-gray-800 dark:text-gray-100">
                      <span>定时预热</span>
                      <input
                        type="checkbox"
                        checked={timedWarmupEnabled}
                        onChange={(e) => setTimedWarmupEnabled(e.target.checked)}
                        className="h-4 w-4 accent-emerald-600"
                      />
                    </label>
                    <div className="mt-3 space-y-1">
                      {timedWarmupTimes.length === 0 ? (
                        <p className="text-xs italic text-gray-400 dark:text-gray-500">
                          暂未添加定时时间。
                        </p>
                      ) : (
                        timedWarmupTimes.map((time) => (
                          <div
                            key={time}
                            className="flex items-center justify-between rounded-md bg-gray-50 px-2 py-1 text-sm dark:bg-gray-800"
                          >
                            <span className="font-mono text-gray-800 dark:text-gray-100">
                              {time}
                            </span>
                            <button
                              onClick={() => handleRemoveTimedWarmupTime(time)}
                              className="text-gray-400 transition-colors hover:text-red-500"
                              title={`删除 ${time}`}
                            >
                              ✕
                            </button>
                          </div>
                        ))
                      )}
                    </div>

                    <div className="mt-3 flex items-center gap-2">
                      <input
                        type="time"
                        value={timedWarmupDraft}
                        onChange={(e) => setTimedWarmupDraft(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") handleAddTimedWarmupTime();
                        }}
                        className="h-8 flex-1 rounded-md border border-gray-300 bg-white px-2 text-sm text-gray-800 dark:border-gray-600 dark:bg-gray-800 dark:text-gray-100"
                      />
                      <button
                        onClick={handleAddTimedWarmupTime}
                        disabled={!timedWarmupDraft}
                        className="h-8 rounded-md bg-gray-900 px-3 text-xs font-semibold text-white transition-colors hover:bg-gray-800 disabled:opacity-50 dark:bg-black dark:hover:bg-neutral-900"
                      >
                        添加
                      </button>
                    </div>
                  </div>
                )}
              </div>
              <div className="relative" ref={actionsMenuRef}>
                <button
                  onClick={() => setIsActionsMenuOpen((prev) => !prev)}
                  className="h-10 px-4 py-2 text-sm font-medium rounded-lg bg-gray-900 text-white transition-colors hover:bg-gray-800 dark:bg-black dark:hover:bg-neutral-900 shrink-0 whitespace-nowrap"
                >
                  账号 ▾
                </button>
                {isActionsMenuOpen && (
                  <div className="absolute right-0 z-50 mt-2 w-56 rounded-xl border border-gray-200 bg-white p-2 text-gray-700 shadow-xl dark:border-neutral-800 dark:bg-black dark:text-white">
                    {activeProvider === "workbuddy" ? (
                      <>
                        <button
                          onClick={() => {
                            setIsActionsMenuOpen(false);
                            setIsWbAddModalOpen(true);
                          }}
                          className="w-full rounded-lg px-3 py-2 text-left text-sm transition-colors hover:bg-gray-100 dark:text-white dark:hover:bg-neutral-900"
                        >
                          + 网页授权登录
                        </button>
                        <button
                          onClick={() => {
                            setIsActionsMenuOpen(false);
                            void workbuddy
                              .importLocal(wbVariant)
                              .then(() =>
                                showWarmupToast(
                                  `已导入本机 WorkBuddy ${wbVariant === "cn" ? "国内版" : "国际版"}当前账号。`
                                )
                              )
                              .catch((err) =>
                                showWarmupToast(`导入失败：${formatWarmupError(err)}`, true)
                              );
                          }}
                          className="w-full rounded-lg px-3 py-2 text-left text-sm transition-colors hover:bg-gray-100 dark:text-white dark:hover:bg-neutral-900"
                        >
                          导入本机当前登录
                        </button>
                      </>
                    ) : activeProvider === "antigravity" ? (
                      <>
                        <button
                          onClick={() => {
                            setIsActionsMenuOpen(false);
                            openAgAddModal("oauth");
                          }}
                          className="w-full rounded-lg px-3 py-2 text-left text-sm transition-colors hover:bg-gray-100 dark:text-white dark:hover:bg-neutral-900"
                        >
                          + OAuth 登录
                        </button>
                        <button
                          onClick={() => {
                            setIsActionsMenuOpen(false);
                            openAgAddModal("token");
                          }}
                          className="w-full rounded-lg px-3 py-2 text-left text-sm transition-colors hover:bg-gray-100 dark:text-white dark:hover:bg-neutral-900"
                        >
                          导入 Refresh Token
                        </button>
                      </>
                    ) : (
                      <>
                        <button
                          onClick={() => {
                            setIsActionsMenuOpen(false);
                            setIsAddModalOpen(true);
                          }}
                          className="w-full rounded-lg px-3 py-2 text-left text-sm transition-colors hover:bg-gray-100 dark:text-white dark:hover:bg-neutral-900"
                        >
                          + 添加账号
                        </button>
                        <button
                          onClick={() => {
                            setIsActionsMenuOpen(false);
                            void handleExportSlimText();
                          }}
                          disabled={isExportingSlim}
                          className="w-full rounded-lg px-3 py-2 text-left text-sm transition-colors hover:bg-gray-100 disabled:opacity-50 dark:text-white dark:hover:bg-neutral-900"
                        >
                          {isExportingSlim ? "导出中..." : "导出精简文本"}
                        </button>
                        <button
                          onClick={() => {
                            setIsActionsMenuOpen(false);
                            openImportSlimTextModal();
                          }}
                          disabled={isImportingSlim}
                          className="w-full rounded-lg px-3 py-2 text-left text-sm transition-colors hover:bg-gray-100 disabled:opacity-50 dark:text-white dark:hover:bg-neutral-900"
                        >
                          {isImportingSlim ? "导入中..." : "导入精简文本"}
                        </button>
                        <button
                          onClick={() => {
                            setIsActionsMenuOpen(false);
                            void handleExportFullFile();
                          }}
                          disabled={isExportingFull}
                          className="w-full rounded-lg px-3 py-2 text-left text-sm transition-colors hover:bg-gray-100 disabled:opacity-50 dark:text-white dark:hover:bg-neutral-900"
                        >
                          {isExportingFull ? "导出中..." : "导出完整加密文件"}
                        </button>
                        <button
                          onClick={() => {
                            setIsActionsMenuOpen(false);
                            void handleImportFullFile();
                          }}
                          disabled={isImportingFull}
                          className="w-full rounded-lg px-3 py-2 text-left text-sm transition-colors hover:bg-gray-100 disabled:opacity-50 dark:text-white dark:hover:bg-neutral-900"
                        >
                          {isImportingFull ? "导入中..." : "导入完整加密文件"}
                        </button>
                      </>
                    )}
                  </div>
                )}
              </div>
            </div>
          </div>

          {/* Row 2: Responsive multi-platform tab navigation + LAN Control & Web UI buttons */}
          <div className="flex flex-wrap items-center justify-between gap-2 pb-0.5">
            <div className="max-w-full overflow-x-auto">
              <div
                role="tablist"
                aria-label="Account provider"
                className="inline-flex h-9 items-center gap-0.5 rounded-lg border border-gray-200 bg-gray-100 p-1 dark:border-gray-700 dark:bg-gray-800 shrink-0"
              >
                {(
                  [
                    { id: "home", label: "首页" },
                    { id: "codex", label: "Codex" },
                    { id: "antigravity", label: "Antigravity" },
                    { id: "workbuddy", label: "WorkBuddy" },
                    { id: "copilot", label: "Copilot" },
                    { id: "cursor", label: "Cursor" },
                  ] as const
                ).map((tab) => {
                  const selected = activeProvider === tab.id;
                  const hasPending =
                    (tab.id === "codex" || tab.id === "antigravity") &&
                    syncedState[tab.id].pendingSwitch !== null;
                  return (
                    <button
                      key={tab.id}
                      type="button"
                      role="tab"
                      aria-selected={selected}
                      onClick={() => setActiveProvider(tab.id)}
                      className={`inline-flex h-7 items-center gap-1.5 rounded-md px-3 text-xs font-semibold whitespace-nowrap shrink-0 transition-colors ${
                        selected
                          ? "bg-white text-gray-900 shadow-sm dark:bg-gray-900 dark:text-gray-100"
                          : "text-gray-600 hover:text-gray-900 dark:text-gray-400 dark:hover:text-gray-100"
                      }`}
                    >
                      <span>{tab.label}</span>
                      {hasPending && (
                        <span
                          className="h-1.5 w-1.5 rounded-full bg-amber-500 shrink-0"
                          title="待确认切号"
                        />
                      )}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="flex items-center gap-1.5 shrink-0">
              {isTauriRuntime() && <button type="button" onClick={() => setMemoOpen(true)}
                className="h-9 rounded-lg border border-gray-200 bg-white px-3 text-xs font-medium whitespace-nowrap hover:bg-gray-100 dark:border-gray-700 dark:bg-gray-800 dark:hover:bg-gray-700">备忘录</button>}
              <button
                type="button"
                onClick={() => setIsLanControlOpen(true)}
                className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-gray-200 bg-white px-3 text-xs font-medium text-gray-800 whitespace-nowrap shrink-0 transition-colors hover:bg-gray-100 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-100 dark:hover:bg-gray-700"
                title="局域网远程控制其他设备切换账号"
              >
                <span className="inline-block h-1.5 w-1.5 rounded-full bg-emerald-500 shrink-0" />
                <span>局域网控制</span>
              </button>
              {isTauriRuntime() && (
                <button
                  type="button"
                  onClick={() => setIsWebServerModalOpen(true)}
                  className={`inline-flex h-9 items-center gap-1.5 rounded-lg border px-3 text-xs font-medium whitespace-nowrap shrink-0 transition-colors ${
                    webServerStatus.running
                      ? "border-emerald-300 bg-emerald-50 text-emerald-800 hover:bg-emerald-100 dark:border-emerald-700/60 dark:bg-emerald-950/40 dark:text-emerald-300"
                      : "border-gray-200 bg-white text-gray-800 hover:bg-gray-100 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-100 dark:hover:bg-gray-700"
                  }`}
                  title={
                    webServerStatus.running
                      ? `网页端已开启（端口 ${webServerStatus.port}）`
                      : "开启局域网网页端（Web UI）"
                  }
                >
                  <span
                    className={`inline-block h-1.5 w-1.5 rounded-full shrink-0 ${
                      webServerStatus.running ? "bg-emerald-500 animate-pulse" : "bg-gray-400"
                    }`}
                  />
                  <span>{webServerStatus.running ? `网页端 :${webServerStatus.port}` : "网页端"}</span>
                </button>
              )}
            </div>
          </div>
        </div>
      </header>

      {/* Main Content */}
      <main className="max-w-5xl mx-auto px-4 sm:px-6 pt-4 pb-8">
        <PendingSwitchBanner
          pendingSwitches={pendingSwitches}
          activeProvider={
            activeProvider === "antigravity" ? "antigravity" : "codex"
          }
          confirmingProvider={confirmingPendingProvider}
          dismissingProvider={dismissingPendingProvider}
          onConfirm={handleConfirmPendingSwitch}
          onDismiss={handleDismissPendingSwitch}
        />
        {activeProvider === "codex" && recoveryState && (
          <SessionRecoveryPanel state={recoveryState} onDismiss={() => setRecoveryState(null)} />
        )}
        {activeProvider === "home" ? (
          <OverviewDashboard
            codexAccounts={accounts}
            agAccounts={agAccounts}
            agTarget={activeAgTarget}
            wbSnapshot={workbuddy.snapshot}
            wbVariant={wbVariant}
            wbTarget={wbTarget}
            copilotAccounts={copilotAccounts}
            cursorAccounts={cursorAccounts}
            subscriptionExpiries={subscriptionExpiries}
            masked={allMasked}
            onNavigate={setActiveProvider}
            onRefreshCodex={handleRefresh}
            onRefreshAg={handleAgRefreshAll}
            onRefreshWb={() => workbuddy.refreshCredits(undefined, wbVariant)}
            onRefreshCopilot={() => handleRefreshCopilotAll(true)}
            onRefreshCursor={() => handleRefreshCursorAll(true)}
            onSwitchCodex={(id) => void handleSwitch(id)}
            onSwitchAg={(id) => void handleAgSwitch(id)}
            onSwitchWb={async (id, target) => {
              const res = await workbuddy.switchAccount(id, target);
              const msg =
                res && typeof res === "object" && typeof res.message === "string" && res.message.trim()
                  ? res.message.trim()
                  : null;
              showWarmupToast(
                msg ?? (target === "cli" ? "已切换 CodeBuddy CLI 账号。" : "已切换 WorkBuddy 账号。")
              );
            }}
            onSwitchCopilot={async (id) => {
              const acc = await invokeBackend<CopilotAccountView>("copilot_switch_account", { accountId: id });
              showWarmupToast(`已切换 GitHub Copilot 账号至 ${acc.login}。`);
              await loadCopilotAccounts();
            }}
            onSwitchCursor={async (id) => {
              const acc = await invokeBackend<CursorAccountView>("cursor_switch_account", { accountId: id });
              showWarmupToast(`已切换 Cursor 账号至 ${acc.name}（重启 Cursor 生效）。`);
              await loadCursorAccounts();
            }}
            onSetAgTarget={setAntigravityTarget}
            onSetWbVariant={setWbVariant}
            onSetWbTarget={setWbTarget}
          />
        ) : activeProvider === "copilot" ? (
          <CopilotPanel
            accounts={copilotAccounts}
            loading={copilotLoading}
            refreshing={copilotRefreshing}
            masked={allMasked}
            subscriptionExpiries={subscriptionExpiries}
            onSaveSubscriptionExpiry={(id, exp) =>
              handleSaveSubscriptionExpiry("copilot", id, exp)
            }
            onRefreshAll={handleRefreshCopilotAll}
            onReload={loadCopilotAccounts}
            onToast={(msg) => showWarmupToast(msg)}
          />
        ) : activeProvider === "cursor" ? (
          <CursorPanel
            accounts={cursorAccounts}
            loading={cursorLoading}
            refreshing={cursorRefreshing}
            masked={allMasked}
            subscriptionExpiries={subscriptionExpiries}
            onSaveSubscriptionExpiry={(id, exp) =>
              handleSaveSubscriptionExpiry("cursor", id, exp)
            }
            onRefreshAll={handleRefreshCursorAll}
            onReload={loadCursorAccounts}
            onToast={(msg) => showWarmupToast(msg)}
          />
        ) : activeProvider === "workbuddy" ? (
          <>
            {isAccountSearchOpen && isWbSearchEnabled && (
              <div className="mb-4">
                <input
                  type="text"
                  value={wbSearchQuery}
                  onChange={(e) => setWbSearchQuery(e.target.value)}
                  placeholder="按名称、邮箱或 UID 搜索 WorkBuddy 账号..."
                  className="w-full rounded-xl border border-gray-200 bg-white px-4 py-2.5 text-sm text-gray-900 placeholder-gray-400 focus:border-gray-400 focus:outline-none dark:border-gray-700 dark:bg-gray-900 dark:text-gray-100"
                />
              </div>
            )}
            <WorkBuddyPanel
              snapshot={workbuddy.snapshot}
              loading={workbuddy.loading}
              refreshingCredits={workbuddy.refreshingCredits}
              statistics={workbuddy.statistics}
              statsLoading={workbuddy.statsLoading}
              variant={wbVariant}
              target={wbTarget}
              searchQuery={wbSearchQuery}
              masked={allMasked}
              onVariantChange={setWbVariant}
              onTargetChange={setWbTarget}
              onOpenAddModal={() => setIsWbAddModalOpen(true)}
              onOpenSettings={() => setIsSettingsOpen(true)}
              onRefreshCredits={workbuddy.refreshCredits}
              onRefreshStatistics={() => workbuddy.loadStatistics(true)}
              onSwitchAccount={workbuddy.switchAccount}
              onInstallCliHelper={workbuddy.installCliHelper}
              onDetachCliAuth={workbuddy.detachCliAuth}
              onDeleteAccount={workbuddy.deleteAccount}
              onCheckinAccount={workbuddy.checkinAccount}
              onCheckinAll={workbuddy.checkinAll}
              onDepartTravel={workbuddy.departTravel}
              onClaimTravel={workbuddy.claimTravel}
              onListGrowthTasks={workbuddy.listGrowthTasks}
              onAcceptGrowthTasks={workbuddy.acceptGrowthTasks}
              onClaimGrowthTask={workbuddy.claimGrowthTask}
              onRunOneClickTasks={workbuddy.runOneClickTasks}
              onToggleAccountTaskPolicy={workbuddy.toggleAccountTaskPolicy}
              subscriptionExpiries={subscriptionExpiries}
              onSaveSubscriptionExpiry={(id, iso) =>
                handleSaveSubscriptionExpiry("workbuddy", id, iso)
              }
              onToast={showWarmupToast}
            />
            <LocalTokenUsagePanel source="workbuddy" />
          </>
        ) : activeProvider === "antigravity" ? (
          unifiedLoading && agAccounts.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-20">
              <div className="animate-spin h-10 w-10 border-2 border-gray-900 dark:border-gray-100 border-t-transparent rounded-full mb-4"></div>
              <p className="text-gray-500 dark:text-gray-400">
                正在加载 Antigravity 账号...
              </p>
            </div>
          ) : unifiedError && agAccounts.length === 0 ? (
            <div className="text-center py-20">
              <div className="text-red-600 dark:text-red-300 mb-2">
                加载 Antigravity 账号失败
              </div>
              <p className="text-sm text-gray-500 dark:text-gray-400 mb-4">{unifiedError}</p>
              <button
                type="button"
                onClick={() => void handleAgRefreshAll()}
                className="px-4 py-2 text-sm font-medium rounded-lg bg-gray-900 hover:bg-gray-800 dark:bg-gray-100 dark:hover:bg-gray-200 text-white dark:text-gray-900 transition-colors"
              >
                重试
              </button>
            </div>
          ) : agAccounts.length === 0 ? (
            <div className="text-center py-20">
              <div className="h-16 w-16 rounded-2xl bg-gray-100 dark:bg-gray-800 flex items-center justify-center mx-auto mb-4">
                <span className="text-2xl font-bold text-gray-700 dark:text-gray-200">
                  AG
                </span>
              </div>
              <h2 className="text-xl font-semibold text-gray-900 dark:text-gray-100 mb-2">
                暂无 Antigravity 账号
              </h2>
              <p className="text-gray-500 dark:text-gray-400 mb-6">
                通过 Google OAuth 登录或导入 Refresh Token 即可管理多池额度与切号。
              </p>
              <div className="flex flex-wrap items-center justify-center gap-3">
                <button
                  type="button"
                  onClick={() => openAgAddModal("oauth")}
                  className="px-6 py-3 text-sm font-medium rounded-lg bg-gray-900 hover:bg-gray-800 dark:bg-gray-100 dark:hover:bg-gray-200 text-white dark:text-gray-900 transition-colors"
                >
                  OAuth 登录
                </button>
                <button
                  type="button"
                  onClick={() => openAgAddModal("token")}
                  className="px-6 py-3 text-sm font-medium rounded-lg border border-gray-300 bg-white hover:bg-gray-50 dark:border-gray-700 dark:bg-gray-900 dark:hover:bg-gray-800 text-gray-800 dark:text-gray-100 transition-colors"
                >
                  导入 Refresh Token
                </button>
              </div>
            </div>
          ) : (
            <div className="space-y-4">
              {hasNoMatchingAgAccounts && (
                <div className="rounded-2xl border border-dashed border-gray-300 px-6 py-12 text-center dark:border-gray-700">
                  <h2 className="text-base font-semibold text-gray-900 dark:text-gray-100">
                    未找到匹配的账号
                  </h2>
                  <p className="mt-1 text-sm text-gray-500 dark:text-gray-400">
                    请尝试输入其他账号备注名或邮箱。
                  </p>
                </div>
              )}

              {isAgSearchEnabled && isAccountSearchOpen && (
                <div className="relative w-full">
                  <span className="pointer-events-none absolute inset-y-0 left-3 flex items-center text-gray-400 dark:text-gray-500">
                    <svg
                      className="h-4 w-4"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2"
                      aria-hidden="true"
                    >
                      <circle cx="11" cy="11" r="7" />
                      <path d="m20 20-3.5-3.5" strokeLinecap="round" />
                    </svg>
                  </span>
                  <input
                    type="search"
                    value={agSearchQuery}
                    onChange={(event) => setAgSearchQuery(event.target.value)}
                    placeholder="按账号名或邮箱搜索"
                    aria-label="搜索账号"
                    autoFocus
                    className="w-full rounded-xl border border-gray-300 bg-white py-2.5 pl-10 pr-10 text-sm text-gray-900 shadow-sm transition-colors placeholder:text-gray-400 focus:border-gray-400 focus:outline-none focus:ring-2 focus:ring-gray-200 dark:border-gray-700 dark:bg-gray-900 dark:text-gray-100 dark:placeholder:text-gray-500 dark:focus:border-gray-600 dark:focus:ring-gray-800"
                  />
                  {agSearchQuery.length > 0 && (
                    <button
                      type="button"
                      onClick={() => setAgSearchQuery("")}
                      aria-label="清空搜索"
                      className="absolute inset-y-0 right-2 flex items-center px-2 text-gray-400 transition-colors hover:text-gray-700 dark:text-gray-500 dark:hover:text-gray-200"
                    >
                      <svg
                        className="h-4 w-4"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2"
                        aria-hidden="true"
                      >
                        <path d="m8 8 8 8M16 8l-8 8" strokeLinecap="round" />
                      </svg>
                    </button>
                  )}
                </div>
              )}

              {visibleActiveAgAccount ? (
                <section>
                  <h2 className="text-sm font-medium text-gray-500 dark:text-gray-400 tracking-wider mb-4">
                    当前激活账号 · {activeAgTarget === "cli" ? "CLI (agy)" : "Antigravity"}
                  </h2>
                  <AccountCard
                    account={visibleActiveAgAccount}
                    activeTarget={activeAgTarget}
                    usageLoading={refreshingAccountIds.has(visibleActiveAgAccount.id)}
                    onSwitch={() => {}}
                    onDelete={() => void handleAgDelete(visibleActiveAgAccount.id)}
                    onRefresh={() =>
                      fetchAccountQuota("antigravity", visibleActiveAgAccount.id)
                    }
                    switching={agSwitchingId === visibleActiveAgAccount.id}
                    switchDisabled={agSwitchingId !== null}
                    masked={maskedAccounts.has(visibleActiveAgAccount.id)}
                    onToggleMask={() => toggleMask(visibleActiveAgAccount.id)}
                    subscriptionExpiresAtOverride={
                      subscriptionExpiries[`antigravity:${visibleActiveAgAccount.id}`] ?? null
                    }
                    onSaveSubscriptionExpiry={(iso) =>
                      handleSaveSubscriptionExpiry(
                        "antigravity",
                        visibleActiveAgAccount.id,
                        iso
                      )
                    }
                  />
                </section>
              ) : !activeAgAccount ? (
                <div className="rounded-xl border border-dashed border-gray-300 bg-white/70 px-4 py-3 text-xs text-gray-500 dark:border-gray-700 dark:bg-gray-900/50 dark:text-gray-400">
                  当前未检测到已激活的{" "}
                  <span className="font-semibold text-gray-700 dark:text-gray-200">
                    {activeAgTarget === "cli" ? "CLI (agy)" : "Antigravity"}
                  </span>{" "}
                  账号，请在下方选择要切换的账号。
                </div>
              ) : null}

              {otherAgAccounts.length > 0 && (
                <section>
                  <div className="flex items-center justify-between gap-3 mb-4">
                    <h2 className="text-sm font-medium text-gray-500 dark:text-gray-400 tracking-wider">
                      其他账号（
                      {normalizedAgSearchQuery
                        ? `${otherAgAccounts.length} / ${allOtherAgAccounts.length}`
                        : otherAgAccounts.length}
                      ）
                    </h2>
                    {allOtherAgAccounts.length > 1 && (
                      <div className="flex items-center gap-2">
                        <label
                          htmlFor="ag-accounts-sort"
                          className="text-xs text-gray-500 dark:text-gray-400"
                        >
                          排序
                        </label>
                        <div className="relative">
                          <select
                            id="ag-accounts-sort"
                            aria-label="Antigravity 账号排序"
                            value={agSort}
                            onChange={(e) =>
                              setAgSort(
                                e.target.value as
                                  | "bottleneck_desc"
                                  | "gemini_desc"
                                  | "claude_desc"
                                  | "name_asc"
                              )
                            }
                            className="appearance-none font-sans text-xs sm:text-sm font-medium pl-3 pr-9 py-2 rounded-xl border border-gray-300 dark:border-gray-700 bg-gradient-to-b from-white to-gray-50 dark:from-gray-900 dark:to-gray-800 text-gray-700 dark:text-gray-200 shadow-sm hover:border-gray-400 dark:hover:border-gray-600 hover:shadow focus:outline-none focus:ring-2 focus:ring-gray-300 dark:focus:ring-gray-600 focus:border-gray-400 dark:focus:border-gray-600 transition-all"
                          >
                            <option value="bottleneck_desc">剩余额度：从高到低</option>
                            <option value="gemini_desc">Gemini 额度：从高到低</option>
                            <option value="claude_desc">Claude / GPT 额度：从高到低</option>
                            <option value="name_asc">名称：A 到 Z</option>
                          </select>
                          <svg
                            className="pointer-events-none absolute right-3 top-1/2 h-4 w-4 -translate-y-1/2 text-gray-400 dark:text-gray-500"
                            viewBox="0 0 20 20"
                            fill="currentColor"
                            aria-hidden="true"
                          >
                            <path
                              fillRule="evenodd"
                              d="M5.23 7.21a.75.75 0 011.06.02L10 11.168l3.71-3.938a.75.75 0 111.08 1.04l-4.25 4.5a.75.75 0 01-1.08 0l-4.25-4.5a.75.75 0 01.02-1.06z"
                              clipRule="evenodd"
                            />
                          </svg>
                        </div>
                      </div>
                    )}
                  </div>
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                    {otherAgAccounts.map((account) => (
                      <AccountCard
                        key={account.id}
                        account={account}
                        activeTarget={activeAgTarget}
                        usageLoading={refreshingAccountIds.has(account.id)}
                        onSwitch={() => void handleAgSwitch(account.id)}
                        onDelete={() => void handleAgDelete(account.id)}
                        onRefresh={() =>
                          fetchAccountQuota("antigravity", account.id)
                        }
                        switching={agSwitchingId === account.id}
                        switchDisabled={agSwitchingId !== null}
                        masked={maskedAccounts.has(account.id)}
                        onToggleMask={() => toggleMask(account.id)}
                        subscriptionExpiresAtOverride={
                          subscriptionExpiries[`antigravity:${account.id}`] ?? null
                        }
                        onSaveSubscriptionExpiry={(iso) =>
                          handleSaveSubscriptionExpiry("antigravity", account.id, iso)
                        }
                      />
                    ))}
                  </div>
                </section>
              )}
              <LocalTokenUsagePanel source="antigravity" />
            </div>
          )
        ) : loading && accounts.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-20">
            <div className="animate-spin h-10 w-10 border-2 border-gray-900 dark:border-gray-100 border-t-transparent rounded-full mb-4"></div>
            <p className="text-gray-500 dark:text-gray-400">正在加载账号...</p>
          </div>
        ) : error ? (
          <div className="text-center py-20">
            <div className="text-red-600 dark:text-red-300 mb-2">加载账号失败</div>
            <p className="text-sm text-gray-500 dark:text-gray-400">{error}</p>
          </div>
        ) : accounts.length === 0 ? (
          <div className="text-center py-20">
            <div className="h-16 w-16 rounded-2xl bg-gray-100 dark:bg-gray-800 flex items-center justify-center mx-auto mb-4">
              <span className="text-3xl">👤</span>
            </div>
            <h2 className="text-xl font-semibold text-gray-900 dark:text-gray-100 mb-2">
              暂无 Codex 账号
            </h2>
            <p className="text-gray-500 dark:text-gray-400 mb-6">
              添加你的第一个 Codex 账号以开始使用
            </p>
            <button
              onClick={() => setIsAddModalOpen(true)}
              className="px-6 py-3 text-sm font-medium rounded-lg bg-gray-900 hover:bg-gray-800 dark:bg-gray-100 dark:hover:bg-gray-200 text-white dark:text-gray-900 transition-colors"
            >
              添加账号
            </button>
          </div>
        ) : (
          <div className="space-y-4">
            {hasNoMatchingAccounts && (
              <div className="rounded-2xl border border-dashed border-gray-300 px-6 py-12 text-center dark:border-gray-700">
                <h2 className="text-base font-semibold text-gray-900 dark:text-gray-100">
                  未找到匹配的账号
                </h2>
                <p className="mt-1 text-sm text-gray-500 dark:text-gray-400">
                  请尝试输入其他账号备注名或邮箱。
                </p>
              </div>
            )}

            {isCodexSearchEnabled && isAccountSearchOpen && (
              <div className="relative w-full">
                <span className="pointer-events-none absolute inset-y-0 left-3 flex items-center text-gray-400 dark:text-gray-500">
                  <svg
                    className="h-4 w-4"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    aria-hidden="true"
                  >
                    <circle cx="11" cy="11" r="7" />
                    <path d="m20 20-3.5-3.5" strokeLinecap="round" />
                  </svg>
                </span>
                <input
                  type="search"
                  value={accountSearchQuery}
                  onChange={(event) => setAccountSearchQuery(event.target.value)}
                  placeholder="按账号名或邮箱搜索"
                  aria-label="搜索账号"
                  autoFocus
                  className="w-full rounded-xl border border-gray-300 bg-white py-2.5 pl-10 pr-10 text-sm text-gray-900 shadow-sm transition-colors placeholder:text-gray-400 focus:border-gray-400 focus:outline-none focus:ring-2 focus:ring-gray-200 dark:border-gray-700 dark:bg-gray-900 dark:text-gray-100 dark:placeholder:text-gray-500 dark:focus:border-gray-600 dark:focus:ring-gray-800"
                />
                {accountSearchQuery.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setAccountSearchQuery("")}
                    aria-label="清空搜索"
                    className="absolute inset-y-0 right-2 flex items-center px-2 text-gray-400 transition-colors hover:text-gray-700 dark:text-gray-500 dark:hover:text-gray-200"
                  >
                    <svg
                      className="h-4 w-4"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2"
                      aria-hidden="true"
                    >
                      <path d="m8 8 8 8M16 8l-8 8" strokeLinecap="round" />
                    </svg>
                  </button>
                )}
              </div>
            )}

            {/* Active Account */}
            {activeAccount &&
              matchesAccountSearch(activeAccount, normalizedAccountSearchQuery) && (
                <section>
                  <h2 className="text-sm font-medium text-gray-500 dark:text-gray-400 tracking-wider mb-4">
                    当前激活账号
                  </h2>
                  <AccountCard
                    account={codexAccountToUnified(
                      activeAccount,
                      Boolean(autoWarmupLedger[activeAccount.id]?.lastSuccessfulWarmupAt)
                    )}
                    codexUsage={activeAccount.usage}
                    usageLoading={activeAccount.usageLoading}
                    onSwitch={() => { }}
                    onWarmup={() =>
                      handleWarmupAccount(activeAccount.id, activeAccount.name)
                    }
                    onDelete={() => handleDelete(activeAccount.id)}
                    onRefresh={() =>
                      refreshSingleUsage(activeAccount.id, { refreshMetadata: true })
                    }
                    onRename={(newName) => renameAccount(activeAccount.id, newName)}
                    switching={switchingId === activeAccount.id}
                    switchDisabled={switchingId !== null || isForceClosingCodex}
                    codexRunning={hasRunningProcesses ?? false}
                    warmingUp={
                      isWarmingAll ||
                      warmingUpId === activeAccount.id ||
                      autoWarmupRunningIds.has(activeAccount.id)
                    }
                    masked={maskedAccounts.has(activeAccount.id)}
                    onToggleMask={() => toggleMask(activeAccount.id)}
                    subscriptionExpiresAtOverride={
                      subscriptionExpiries[`codex:${activeAccount.id}`] ?? null
                    }
                    onSaveSubscriptionExpiry={(iso) =>
                      handleSaveSubscriptionExpiry("codex", activeAccount.id, iso)
                    }
                    autoWarmupEnabled={
                      autoWarmupAllEnabled || autoWarmupAccountIds.has(activeAccount.id)
                    }
                    autoWarmupManagedByAll={autoWarmupAllEnabled}
                    autoWarmupLabel={getAutoWarmupLabel(
                      activeAccount.usage,
                      autoWarmupAllEnabled || autoWarmupAccountIds.has(activeAccount.id),
                      autoWarmupRunningIds.has(activeAccount.id)
                    )}
                    onToggleAutoWarmup={() => toggleAutoWarmupAccount(activeAccount.id)}
                  />
                </section>
              )}

            {/* Other Accounts */}
            {visibleOtherAccounts.length > 0 && (
              <section>
                <div className="flex items-center justify-between gap-3 mb-4">
                  <h2 className="text-sm font-medium text-gray-500 dark:text-gray-400 tracking-wider">
                    其他账号（{
                      normalizedAccountSearchQuery
                        ? `${visibleOtherAccounts.length} / ${otherAccounts.length}`
                        : otherAccounts.length
                    }）
                  </h2>
                  <div className="flex items-center gap-2">
                    <label htmlFor="other-accounts-sort" className="text-xs text-gray-500 dark:text-gray-400">
                      排序
                    </label>
                    <div className="relative">
                      <select
                        id="other-accounts-sort"
                        value={otherAccountsSort}
                        onChange={(e) =>
                          setOtherAccountsSort(
                            e.target.value as
                              | "deadline_asc"
                              | "deadline_desc"
                              | "remaining_desc"
                              | "remaining_asc"
                              | "subscription_asc"
                              | "subscription_desc"
                          )
                        }
                        className="appearance-none font-sans text-xs sm:text-sm font-medium pl-3 pr-9 py-2 rounded-xl border border-gray-300 dark:border-gray-700 bg-gradient-to-b from-white to-gray-50 dark:from-gray-900 dark:to-gray-800 text-gray-700 dark:text-gray-200 shadow-sm hover:border-gray-400 dark:hover:border-gray-600 hover:shadow focus:outline-none focus:ring-2 focus:ring-gray-300 dark:focus:ring-gray-600 focus:border-gray-400 dark:focus:border-gray-600 transition-all"
                      >
                        <option value="deadline_asc">重置时间：由近到远</option>
                        <option value="deadline_desc">重置时间：由远到近</option>
                        <option value="remaining_desc">
                          剩余额度：从高到低
                        </option>
                        <option value="remaining_asc">
                          剩余额度：从低到高
                        </option>
                        <option value="subscription_asc">
                          到期时间：由近到远
                        </option>
                        <option value="subscription_desc">
                          到期时间：由远到近
                        </option>
                      </select>
                      <span className="pointer-events-none absolute inset-y-0 right-3 flex items-center text-gray-500 dark:text-gray-400">
                        <svg
                          className="h-4 w-4"
                          viewBox="0 0 20 20"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="2"
                        >
                          <path d="M6 8l4 4 4-4" strokeLinecap="round" strokeLinejoin="round" />
                        </svg>
                      </span>
                    </div>
                  </div>
                </div>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  {visibleOtherAccounts.map((account) => (
                    <AccountCard
                      key={account.id}
                      account={codexAccountToUnified(
                        account,
                        Boolean(autoWarmupLedger[account.id]?.lastSuccessfulWarmupAt)
                      )}
                      codexUsage={account.usage}
                      usageLoading={account.usageLoading}
                      onSwitch={() => handleSwitch(account.id)}
                      onWarmup={() => handleWarmupAccount(account.id, account.name)}
                      onDelete={() => handleDelete(account.id)}
                      onRefresh={() =>
                        refreshSingleUsage(account.id, { refreshMetadata: true })
                      }
                      onRename={(newName) => renameAccount(account.id, newName)}
                      switching={switchingId === account.id}
                      switchDisabled={switchingId !== null || isForceClosingCodex}
                      codexRunning={hasRunningProcesses ?? false}
                      warmingUp={
                        isWarmingAll ||
                        warmingUpId === account.id ||
                        autoWarmupRunningIds.has(account.id)
                      }
                      masked={maskedAccounts.has(account.id)}
                      onToggleMask={() => toggleMask(account.id)}
                      autoWarmupEnabled={
                        autoWarmupAllEnabled || autoWarmupAccountIds.has(account.id)
                      }
                      autoWarmupManagedByAll={autoWarmupAllEnabled}
                      autoWarmupLabel={getAutoWarmupLabel(
                        account.usage,
                        autoWarmupAllEnabled || autoWarmupAccountIds.has(account.id),
                        autoWarmupRunningIds.has(account.id)
                      )}
                      onToggleAutoWarmup={() => toggleAutoWarmupAccount(account.id)}
                      subscriptionExpiresAtOverride={
                        subscriptionExpiries[`codex:${account.id}`] ?? null
                      }
                      onSaveSubscriptionExpiry={(iso) =>
                        handleSaveSubscriptionExpiry("codex", account.id, iso)
                      }
                    />
                  ))}
                </div>
              </section>
            )}
            <LocalTokenUsagePanel source="codex" />
          </div>
        )}
      </main>

      {/* Refresh Success Toast */}
      {refreshSuccess && (
        <div className="fixed bottom-6 left-1/2 -translate-x-1/2 px-4 py-3 bg-green-600 text-white rounded-lg shadow-lg text-sm flex items-center gap-2">
          <span>✓</span> 额度刷新成功
        </div>
      )}

      {/* Warm-up Toast */}
      {warmupToast && (
        <div
          className={`fixed bottom-20 left-1/2 -translate-x-1/2 px-4 py-3 rounded-lg shadow-lg text-sm ${
            warmupToast.isError
              ? "bg-red-600 text-white"
              : "bg-amber-100 text-amber-900 border border-amber-300 dark:bg-amber-900/30 dark:text-amber-200 dark:border-amber-700"
          }`}
        >
          {warmupToast.message}
        </div>
      )}

      {/* Delete Confirmation Toast */}
      {deleteConfirmId && (
        <div className="fixed bottom-6 left-1/2 -translate-x-1/2 px-4 py-3 bg-red-600 text-white rounded-lg shadow-lg text-sm">
          再次点击删除按钮以确认移除该账号
        </div>
      )}

      {isSettingsOpen && (
        <SettingsModal
          agAccounts={agAccounts}
          activeProvider={activeProvider}
          initialAutoSwitchConfigs={{
            codex: syncedState.codex.autoSwitchConfig,
            antigravity: syncedState.antigravity.autoSwitchConfig,
          }}
          accountsByProvider={{
            codex: syncedState.codex.accounts,
            antigravity: syncedState.antigravity.accounts,
          }}
          autoSwitchEvents={{
            codex: syncedState.codex.autoSwitchEvents ?? [],
            antigravity: syncedState.antigravity.autoSwitchEvents ?? [],
          }}
          onSaveAutoSwitchConfig={updateAutoSwitchConfig}
          reopenPreference={desktopReopen.preference}
          onReopenPreferenceChange={saveDesktopReopenPreference}
          closePreference={codexClose.preference}
          onClosePreferenceChange={saveCodexClosePreference}
          autoResumeSessions={autoResumeSessions}
          onAutoResumeSessionsChange={saveAutoResumeSessions}
          onClose={() => setIsSettingsOpen(false)}
        />
      )}

      {forceCloseConfirmOpen && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50">
          <div className="bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-700 rounded-2xl w-full max-w-md max-h-[calc(100dvh-2rem)] flex flex-col mx-4 shadow-xl">
            <div className="p-5 border-b border-gray-100 dark:border-gray-800">
              <h2 className="text-lg font-semibold text-gray-900 dark:text-gray-100">
                关闭运行中的 Codex 进程？
              </h2>
            </div>
            <div className="p-5 space-y-3 overflow-y-auto">
              <p className="text-sm text-gray-600 dark:text-gray-300">
                即将{codexClose.forceClose ? "强制关闭" : "温和关闭"} {processInfo?.count ?? 0} 个正在阻止账号切换的 Codex 进程。
              </p>
              <div className="space-y-2 rounded-lg border border-gray-200 bg-gray-50 p-3 dark:border-gray-700 dark:bg-gray-800">
                {codexClose.preference !== "ask" ? (
                  <p className="text-sm text-gray-500 dark:text-gray-400">
                    将采用{codexClose.forceClose ? "强制关闭" : "温和关闭"}方式，可在设置中修改。
                  </p>
                ) : (
                  <>
                    <label className="flex items-center gap-2 text-sm text-gray-700 dark:text-gray-200">
                      <input type="checkbox" checked={codexClose.forceClose} onChange={(event) => codexClose.setForceClose(event.target.checked)} disabled={isForceClosingCodex} className="h-4 w-4 accent-red-600" />
                      强制关闭 Codex
                    </label>
                    <label className="flex items-center gap-2 text-sm text-gray-500 dark:text-gray-400">
                      <input type="checkbox" checked={codexClose.remember} onChange={(event) => codexClose.setRemember(event.target.checked)} disabled={isForceClosingCodex} className="h-4 w-4 accent-orange-600" />
                      记住此选择
                    </label>
                    <p className="text-xs text-gray-500 dark:text-gray-400">
                      {codexClose.forceClose
                        ? "立即终止 Codex 进程，未保存的工作可能会丢失。"
                        : "请求 Codex 正常退出以完成收尾清理。"}
                    </p>
                  </>
                )}
              </div>
              {pendingSwitchAccount && (
                <p className="text-sm text-gray-600 dark:text-gray-300">
                  关闭 Codex 后，Agent Switcher 将切换至{" "}
                  <span className="font-medium text-gray-900 dark:text-gray-100">
                    {pendingSwitchAccount.name}
                  </span>
                  。
                </p>
              )}
              <div className="space-y-2 rounded-lg bg-gray-50 dark:bg-gray-800 p-3">
                {desktopReopen.checking ? (
                  <p className="text-sm text-gray-500 dark:text-gray-400">正在检测可重新打开的桌面应用...</p>
                ) : desktopReopen.available && desktopReopen.preference !== "ask" ? (
                  <p className="text-sm text-gray-500 dark:text-gray-400">
                    {desktopReopen.preference === "always"
                      ? "Codex 桌面端将自动重新打开。"
                      : "Codex 桌面端将保持关闭。"}{" "}
                    可在设置中修改。
                  </p>
                ) : desktopReopen.available ? (
                  <>
                    <label className="flex items-center gap-2 text-sm text-gray-700 dark:text-gray-200">
                      <input type="checkbox" checked={desktopReopen.reopen} onChange={(event) => desktopReopen.setReopen(event.target.checked)} disabled={isForceClosingCodex} className="h-4 w-4 accent-orange-600" />
                      关闭后重新打开 Codex 桌面端
                    </label>
                    <label className="flex items-center gap-2 text-sm text-gray-500 dark:text-gray-400">
                      <input type="checkbox" checked={desktopReopen.remember} onChange={(event) => desktopReopen.setRemember(event.target.checked)} disabled={isForceClosingCodex} className="h-4 w-4 accent-orange-600" />
                      记住此选择
                    </label>
                    <p className="text-xs text-gray-500 dark:text-gray-400">后续可在设置中更改，终端与 IDE 会话不会自动重开。</p>
                  </>
                ) : (
                  <p className="text-sm text-gray-500 dark:text-gray-400">未检测到支持的桌面端应用，仅关闭当前 Codex 进程。</p>
                )}
              </div>
              {pendingSwitchAccount && (
                <div className="space-y-2 rounded-lg bg-gray-50 dark:bg-gray-800 p-3">
                  <label className="flex items-start gap-2 text-sm font-medium text-gray-900 dark:text-gray-100">
                    <input
                      type="checkbox"
                      checked={autoResumeSessions}
                      onChange={(event) => saveAutoResumeSessions(event.target.checked)}
                      disabled={isCompletingForceClose || desktopReopen.checking || !desktopReopen.available || !desktopReopen.reopen}
                      className="mt-0.5 h-4 w-4 shrink-0 accent-orange-600 disabled:opacity-50"
                    />
                    切号后自动恢复中断的对话
                  </label>
                  <p className="text-xs text-gray-500 dark:text-gray-400">
                    {desktopReopen.checking
                      ? "正在检测 Codex 桌面端是否可重新打开…"
                      : !desktopReopen.available
                        ? "需要检测到受支持的 Codex 桌面端才能自动恢复。"
                        : !desktopReopen.reopen
                          ? "请先勾选重新打开桌面端以启用自动恢复对话。"
                          : "自动续写因额度耗尽中断的对话（macOS 和 Windows 同时支持重启中断的运行中对话），此偏好将保存至设置。"}
                  </p>
                </div>
              )}
              {codexClose.forceClose && (
                <p className="text-sm text-red-600 dark:text-red-300">未保存的 Codex 工作可能会丢失。</p>
              )}
            </div>
            <div className="flex shrink-0 justify-end gap-3 p-5 border-t border-gray-100 dark:border-gray-800">
              <button
                onClick={() => {
                  setPendingSwitchAccountId(null);
                  setForceCloseConfirmOpen(false);
                }}
                disabled={isForceClosingCodex}
                className="px-4 py-2.5 text-sm font-medium rounded-lg bg-gray-100 hover:bg-gray-200 dark:bg-gray-800 dark:hover:bg-gray-700 text-gray-700 dark:text-gray-200 transition-colors disabled:opacity-50"
              >
                取消
              </button>
              <button
                onClick={() => {
                  void handleForceCloseConfirm();
                }}
                disabled={isForceClosingCodex || desktopReopen.checking}
                className={`px-4 py-2.5 text-sm font-medium rounded-lg text-white transition-colors disabled:opacity-50 ${codexClose.forceClose ? "bg-red-600 hover:bg-red-700" : "bg-orange-600 hover:bg-orange-700"}`}
              >
                {isForceClosingCodex
                  ? (codexClose.forceClose ? "正在强制关闭..." : "正在关闭...")
                  : closeConfirmLabel}
              </button>
            </div>
          </div>
        </div>
      )}

      {closeBehaviorPromptOpen && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50">
          <div className="bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-700 rounded-2xl w-full max-w-md mx-4 shadow-xl">
            <div className="p-5 border-b border-gray-100 dark:border-gray-800">
              <h2 className="text-lg font-semibold text-gray-900 dark:text-gray-100">
                在程序坞 (Dock) 中保留 Agent Switcher？
              </h2>
            </div>
            <div className="p-5 space-y-4">
              <p className="text-sm text-gray-600 dark:text-gray-300">
                关闭窗口后，Agent Switcher 可以继续保留在程序坞，或仅显示在顶部菜单栏。
              </p>
              <p className="text-sm text-gray-600 dark:text-gray-300">
                你随时可以在托盘弹窗中修改此设置。
              </p>
              <label className="flex items-center gap-2 text-sm text-gray-700 dark:text-gray-200">
                <input
                  type="checkbox"
                  checked={closeBehaviorDontAskAgain}
                  onChange={(event) => setCloseBehaviorDontAskAgain(event.target.checked)}
                  className="h-4 w-4 accent-gray-900 dark:accent-gray-100"
                />
                <span>不再询问</span>
              </label>
            </div>
            <div className="flex flex-col gap-2 p-5 border-t border-gray-100 dark:border-gray-800 sm:flex-row sm:justify-end">
              <button
                onClick={() => setCloseBehaviorPromptOpen(false)}
                disabled={isCompletingCloseBehavior}
                className="px-4 py-2.5 text-sm font-medium rounded-lg bg-gray-100 hover:bg-gray-200 dark:bg-gray-800 dark:hover:bg-gray-700 text-gray-700 dark:text-gray-200 transition-colors disabled:opacity-50"
              >
                取消
              </button>
              <button
                onClick={() => void handleCloseBehaviorChoice("show_in_dock")}
                disabled={isCompletingCloseBehavior}
                className="px-4 py-2.5 text-sm font-medium rounded-lg bg-gray-100 hover:bg-gray-200 dark:bg-gray-800 dark:hover:bg-gray-700 text-gray-700 dark:text-gray-200 transition-colors disabled:opacity-50"
              >
                保留在程序坞
              </button>
              <button
                onClick={() => void handleCloseBehaviorChoice("menu_bar_only")}
                disabled={isCompletingCloseBehavior}
                className="px-4 py-2.5 text-sm font-medium rounded-lg bg-gray-900 hover:bg-gray-800 dark:bg-gray-100 dark:hover:bg-gray-200 text-white dark:text-gray-900 transition-colors disabled:opacity-50"
              >
                仅显示在菜单栏
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Add Account Modal */}
      <AddAccountModal
        isOpen={isAddModalOpen}
        onClose={() => setIsAddModalOpen(false)}
        onImportFile={importFromFile}
        onStartOAuth={startOAuthLogin}
        onCompleteOAuth={completeOAuthLogin}
        onCancelOAuth={cancelOAuthLogin}
      />

      {/* Add Antigravity Account Modal */}
      <AntigravityAddModal
        isOpen={isAgAddModalOpen}
        initialTab={agAddModalTab}
        onClose={() => setIsAgAddModalOpen(false)}
        onStartOAuth={handleAgStartOAuth}
        onImportRefreshToken={handleAgImportRefreshToken}
      />

      {/* Add WorkBuddy Account Modal */}
      <WorkBuddyAddModal
        isOpen={isWbAddModalOpen}
        defaultVariant={wbVariant}
        onClose={() => setIsWbAddModalOpen(false)}
        onStartOAuth={workbuddy.startOAuth}
        onPollOAuth={workbuddy.pollOAuth}
        onImportLocal={workbuddy.importLocal}
        onAdded={(msg) => showWarmupToast(msg)}
      />

      {/* Import/Export Config Modal */}
      {isConfigModalOpen && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50">
          <div className="bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-700 rounded-2xl w-full max-w-2xl mx-4 shadow-xl">
            <div className="flex items-center justify-between p-5 border-b border-gray-100 dark:border-gray-800">
              <h2 className="text-lg font-semibold text-gray-900 dark:text-gray-100">
                {configModalMode === "slim_export" ? "导出精简配置文本" : "导入精简配置文本"}
              </h2>
              <button
                onClick={() => setIsConfigModalOpen(false)}
                className="text-gray-400 hover:text-gray-600 dark:hover:text-gray-300 transition-colors"
              >
                ✕
              </button>
            </div>
            <div className="p-5 space-y-4">
              {configModalMode === "slim_import" ? (
                <p className="text-sm text-amber-700 dark:text-amber-200 bg-amber-50 dark:bg-amber-900/30 border border-amber-200 dark:border-amber-700 rounded-lg px-3 py-2">
                  已有账号将保持不变，仅导入本地缺失的账号。
                </p>
              ) : (
                <p className="text-sm text-gray-500 dark:text-gray-400">
                  该精简字符串包含账号凭证密钥，请妥善保管切勿泄露。
                </p>
              )}
              <textarea
                value={configPayload}
                onChange={(e) => setConfigPayload(e.target.value)}
                readOnly={configModalMode === "slim_export"}
                placeholder={
                  configModalMode === "slim_export"
                    ? isExportingSlim
                      ? "正在生成..."
                      : "导出的配置字符串将显示在这里"
                    : "在此粘贴配置字符串"
                }
                className="w-full h-48 px-4 py-3 bg-gray-50 dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-lg text-sm text-gray-800 dark:text-gray-100 placeholder-gray-400 dark:placeholder-gray-500 focus:outline-none focus:border-gray-400 dark:focus:border-gray-500 focus:ring-1 focus:ring-gray-400 dark:focus:ring-gray-500 font-mono"
              />
              {configModalError && (
                <div className="p-3 bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-700 rounded-lg text-red-600 dark:text-red-300 text-sm">
                  {configModalError}
                </div>
              )}
            </div>
            <div className="flex gap-3 p-5 border-t border-gray-100 dark:border-gray-800">
              <button
                onClick={() => setIsConfigModalOpen(false)}
                className="px-4 py-2.5 text-sm font-medium rounded-lg bg-gray-100 hover:bg-gray-200 dark:bg-gray-800 dark:hover:bg-gray-700 text-gray-700 dark:text-gray-200 transition-colors"
              >
                关闭
              </button>
              {configModalMode === "slim_export" ? (
                <button
                  onClick={async () => {
                    if (!configPayload) return;
                    try {
                      await navigator.clipboard.writeText(configPayload);
                      setConfigCopied(true);
                      setTimeout(() => setConfigCopied(false), 1500);
                    } catch {
                      setConfigModalError("无法访问剪贴板，请手动复制。");
                    }
                  }}
                  disabled={!configPayload || isExportingSlim}
                  className="px-4 py-2.5 text-sm font-medium rounded-lg bg-gray-900 hover:bg-gray-800 dark:bg-gray-100 dark:hover:bg-gray-200 text-white dark:text-gray-900 transition-colors disabled:opacity-50"
                >
                  {configCopied ? "已复制" : "复制字符串"}
                </button>
              ) : (
                <button
                  onClick={handleImportSlimText}
                  disabled={isImportingSlim}
                  className="px-4 py-2.5 text-sm font-medium rounded-lg bg-gray-900 hover:bg-gray-800 dark:bg-gray-100 dark:hover:bg-gray-200 text-white dark:text-gray-900 transition-colors disabled:opacity-50"
                >
                  {isImportingSlim ? "导入中..." : "导入缺失账号"}
                </button>
              )}
            </div>
          </div>
        </div>
      )}
      {memoOpen && <Memo onClose={() => setMemoOpen(false)} />}
      {isLanControlOpen && (
        <LanControlModal
          onClose={() => setIsLanControlOpen(false)}
          onOpenSettings={() => setIsSettingsOpen(true)}
        />
      )}
      {isWebServerModalOpen && (
        <WebServerModal
          status={webServerStatus}
          onStatusChange={setWebServerStatus}
          onClose={() => setIsWebServerModalOpen(false)}
          onToast={(msg) => showWarmupToast(msg)}
        />
      )}
      <UpdateChecker />

    </div>
  );
}

export default App;
