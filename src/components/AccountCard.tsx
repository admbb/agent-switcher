import { useCallback, useState, useRef, useEffect } from "react";
import type {
  AccountResetCredits,
  AccountStatus,
  AntigravityTarget,
  UnifiedAccount,
  UsageInfo,
} from "../types";
import { invokeBackend } from "../lib/platform";
import { AccountUsageStats } from "./AccountUsageStats";
import { ResetCreditsMenu } from "./ResetCreditsMenu";
import { getResetCreditsDisplayCount, queueResetCreditsCheck } from "../lib/resetCredits";
import { UsageBar } from "./UsageBar";
import { SubscriptionExpiryBadge } from "./SubscriptionExpiryBadge";

const RESET_CREDITS_REFRESH_INTERVAL_MS = 6 * 60 * 60 * 1000;
const USAGE_STATS_OPEN_STORAGE_KEY_PREFIX = "usage-stats-open:";

interface AccountCardProps {
  account: UnifiedAccount;
  /** Optional raw Codex usage payload for Codex error formatting, credits, and stats. */
  codexUsage?: UsageInfo;
  usageLoading?: boolean;
  onSwitch: () => void;
  onWarmup?: () => Promise<void>;
  onDelete: () => void;
  onRefresh: () => Promise<unknown>;
  onRename?: (newName: string) => Promise<void>;
  switching?: boolean;
  switchDisabled?: boolean;
  codexRunning?: boolean;
  warmingUp?: boolean;
  masked?: boolean;
  onToggleMask?: () => void;
  autoWarmupEnabled?: boolean;
  autoWarmupManagedByAll?: boolean;
  autoWarmupLabel?: string;
  onToggleAutoWarmup?: () => void;
  /** Active Antigravity switch target ("antigravity" | "cli"). */
  activeTarget?: AntigravityTarget;
  /** Optional custom subscription expiry override and save handler. */
  subscriptionExpiresAtOverride?: string | null;
  onSaveSubscriptionExpiry?: (expiresAt: string | null) => Promise<unknown>;
}

function formatLastRefresh(date: Date | null): string {
  if (!date) return "从未刷新";
  const now = new Date();
  const diff = Math.floor((now.getTime() - date.getTime()) / 1000);
  if (diff < 5) return "刚刚";
  if (diff < 60) return `${diff}秒前`;
  if (diff < 3600) return `${Math.floor(diff / 60)}分钟前`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}小时前`;
  return date.toLocaleDateString("zh-CN");
}

function getAccountStatusBadge(status: AccountStatus): {
  label: string;
  className: string;
} | null {
  switch (status) {
    case "forbidden":
      return {
        label: "无权限",
        className:
          "bg-red-50 text-red-700 border-red-200 dark:bg-red-900/30 dark:text-red-300 dark:border-red-700",
      };
    case "rate_limited":
      return {
        label: "已限流",
        className:
          "bg-amber-50 text-amber-700 border-amber-200 dark:bg-amber-900/30 dark:text-amber-300 dark:border-amber-700",
      };
    case "expired":
      return {
        label: "已过期",
        className:
          "bg-orange-50 text-orange-700 border-orange-200 dark:bg-orange-900/30 dark:text-orange-300 dark:border-orange-700",
      };
    case "error":
      return {
        label: "异常",
        className:
          "bg-red-50 text-red-700 border-red-200 dark:bg-red-900/30 dark:text-red-300 dark:border-red-700",
      };
    default:
      return null;
  }
}

function formatPlanDisplay(account: UnifiedAccount): string {
  const raw = account.planType?.trim();
  if (raw) {
    return raw.charAt(0).toUpperCase() + raw.slice(1).toLowerCase();
  }
  if (account.provider === "antigravity") {
    return "Free";
  }
  return account.authMode === "api_key" ? "API Key" : "未知";
}

function BlurredText({ children, blur }: { children: React.ReactNode; blur: boolean }) {
  return (
    <span
      className={`transition-all duration-200 select-none ${blur ? "blur-sm" : ""}`}
      style={blur ? { userSelect: "none" } : undefined}
    >
      {children}
    </span>
  );
}

export function AccountCard({
  account,
  codexUsage,
  usageLoading = false,
  onSwitch,
  onWarmup,
  onDelete,
  onRefresh,
  onRename,
  switching,
  switchDisabled,
  codexRunning = false,
  warmingUp,
  masked = false,
  onToggleMask,
  autoWarmupEnabled = false,
  autoWarmupManagedByAll = false,
  autoWarmupLabel,
  onToggleAutoWarmup,
  activeTarget = "antigravity",
  subscriptionExpiresAtOverride,
  onSaveSubscriptionExpiry,
}: AccountCardProps) {
  const isCodex = account.provider === "codex";
  const isAntigravity = account.provider === "antigravity";

  const [isRefreshing, setIsRefreshing] = useState(false);
  const [lastRefresh, setLastRefresh] = useState<Date | null>(
    (codexUsage && !codexUsage.error) || account.quotas.length > 0 ? new Date() : null
  );
  const [isEditing, setIsEditing] = useState(false);
  const [editName, setEditName] = useState(account.name);
  const [resetCredits, setResetCredits] = useState<AccountResetCredits | null>(null);
  const [resetCreditsError, setResetCreditsError] = useState(false);
  const [resetCreditsFailures, setResetCreditsFailures] = useState(0);
  const [resetCreditsLoading, setResetCreditsLoading] = useState(false);
  const [statsOpen, setStatsOpen] = useState<boolean>(() => {
    if (!isCodex) return false;
    if (typeof window === "undefined") return account.isActive;
    try {
      const stored = window.localStorage.getItem(
        `${USAGE_STATS_OPEN_STORAGE_KEY_PREFIX}${account.id}`
      );
      if (stored !== null) return stored === "1";
    } catch {
      // Fall back to default.
    }
    return account.isActive;
  });
  const inputRef = useRef<HTMLInputElement>(null);
  const resetRequestSeq = useRef(0);

  const toggleStatsOpen = () => {
    setStatsOpen((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem(
          `${USAGE_STATS_OPEN_STORAGE_KEY_PREFIX}${account.id}`,
          next ? "1" : "0"
        );
      } catch {
        // Ignore storage errors; stats still toggle for the current session.
      }
      return next;
    });
  };

  useEffect(() => {
    if (isEditing && inputRef.current) {
      inputRef.current.focus();
      inputRef.current.select();
    }
  }, [isEditing]);

  useEffect(() => {
    if ((codexUsage && !codexUsage.error) || account.quotas.length > 0) {
      setLastRefresh(new Date());
    }
  }, [codexUsage, account.quotas]);

  const loadResetCredits = useCallback(async () => {
    const requestId = ++resetRequestSeq.current;

    if (!isCodex || account.authMode !== "chat_g_p_t") {
      setResetCredits(null);
      setResetCreditsError(false);
      return;
    }

    setResetCreditsLoading(true);
    try {
      const credits = await queueResetCreditsCheck(() =>
        invokeBackend<AccountResetCredits>("get_account_reset_credits", {
          accountId: account.id,
        })
      );
      if (requestId !== resetRequestSeq.current) return;
      setResetCredits(credits);
      setResetCreditsError(false);
      setResetCreditsFailures(0);
    } catch (error) {
      if (requestId !== resetRequestSeq.current) return;
      console.warn("Could not check reset credits:", error);
      // Preserve the last confirmed count rather than implying zero resets.
      setResetCreditsError(true);
      setResetCreditsFailures((failures) => Math.min(failures + 1, 4));
    } finally {
      if (requestId === resetRequestSeq.current) setResetCreditsLoading(false);
    }
  }, [account.authMode, account.id, isCodex]);

  const handleRefresh = async () => {
    setIsRefreshing(true);
    try {
      await onRefresh();
      setLastRefresh(new Date());
      if (isCodex) {
        void loadResetCredits();
      }
    } finally {
      setIsRefreshing(false);
    }
  };

  const handleRename = async () => {
    if (!onRename) {
      setIsEditing(false);
      return;
    }
    const trimmed = editName.trim();
    if (trimmed && trimmed !== account.name) {
      try {
        await onRename(trimmed);
      } catch {
        setEditName(account.name);
      }
    } else {
      setEditName(account.name);
    }
    setIsEditing(false);
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Enter") {
      void handleRename();
    } else if (e.key === "Escape") {
      setEditName(account.name);
      setIsEditing(false);
    }
  };

  const planDisplay = formatPlanDisplay(account);

  const planColors: Record<string, string> = {
    ultra:
      "bg-fuchsia-50 text-fuchsia-700 border-fuchsia-200 dark:bg-fuchsia-900/30 dark:text-fuchsia-300 dark:border-fuchsia-700",
    pro: "bg-indigo-50 text-indigo-700 border-indigo-200 dark:bg-indigo-900/30 dark:text-indigo-300 dark:border-indigo-700",
    plus: "bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-900/30 dark:text-emerald-300 dark:border-emerald-700",
    team: "bg-blue-50 text-blue-700 border-blue-200 dark:bg-blue-900/30 dark:text-blue-300 dark:border-blue-700",
    enterprise:
      "bg-amber-50 text-amber-700 border-amber-200 dark:bg-amber-900/30 dark:text-amber-300 dark:border-amber-700",
    free: "bg-gray-50 text-gray-600 border-gray-200 dark:bg-gray-800 dark:text-gray-300 dark:border-gray-700",
    api_key:
      "bg-orange-50 text-orange-700 border-orange-200 dark:bg-orange-900/30 dark:text-orange-300 dark:border-orange-700",
  };

  const planKey = account.planType?.toLowerCase() || (isCodex ? "api_key" : "free");
  const planColorClass = planColors[planKey] || planColors.free;
  const statusBadge = isAntigravity ? getAccountStatusBadge(account.status) : null;
  const compactResetCredits = !account.isActive;
  const hasResetCredits = isCodex && getResetCreditsDisplayCount(resetCredits) > 0;
  const canRename = Boolean(onRename);

  useEffect(() => {
    if (!isCodex) return;

    setResetCredits(null);
    setResetCreditsError(false);
    setResetCreditsFailures(0);

    void loadResetCredits();
    const timer = window.setInterval(() => {
      void loadResetCredits();
    }, RESET_CREDITS_REFRESH_INTERVAL_MS);

    return () => {
      resetRequestSeq.current += 1;
      window.clearInterval(timer);
    };
  }, [isCodex, loadResetCredits]);

  useEffect(() => {
    if (!isCodex) return;
    if (!resetCreditsError || resetCreditsFailures < 1 || resetCreditsFailures > 3) return;
    // Bound transient retries (5m, 15m, 30m); the ordinary 6h poll still runs.
    const delays = [5, 15, 30] as const;
    const timer = window.setTimeout(
      () => void loadResetCredits(),
      (delays[resetCreditsFailures - 1] ?? 30) * 60 * 1000
    );
    return () => window.clearTimeout(timer);
  }, [isCodex, loadResetCredits, resetCreditsError, resetCreditsFailures]);

  const showEmailSubtitle =
    Boolean(account.email) && account.email !== account.name;

  return (
    <div
      className={`relative rounded-xl border p-5 transition-all duration-200 ${
        account.isActive
          ? "bg-white dark:bg-gray-900 border-emerald-400 dark:border-emerald-500/70 shadow-sm"
          : "bg-white dark:bg-gray-900 border-gray-200 dark:border-gray-700 hover:border-gray-300 dark:hover:border-gray-600"
      }`}
    >
      {/* Header: only action buttons and plan/status badges reserve space beside the name. */}
      <div className="mb-3 min-w-0">
        <div className="mb-1 flex min-w-0 flex-wrap items-center gap-2">
          <div className="flex min-w-0 flex-1 items-center gap-2">
            {account.isActive && (
              <span className="flex h-2 w-2 shrink-0">
                <span className="relative inline-flex h-2 w-2 rounded-full bg-emerald-500"></span>
              </span>
            )}
            {isEditing && canRename ? (
              <input
                ref={inputRef}
                type="text"
                value={editName}
                onChange={(e) => setEditName(e.target.value)}
                onBlur={() => void handleRename()}
                onKeyDown={handleKeyDown}
                className="min-w-0 w-full rounded border border-gray-300 bg-gray-100 px-2 py-0.5 font-semibold text-gray-900 focus:border-gray-500 focus:outline-none dark:border-gray-700 dark:bg-gray-800 dark:text-gray-100 dark:focus:border-gray-500"
              />
            ) : (
              <h3
                className={`min-w-0 flex-1 truncate font-semibold text-gray-900 dark:text-gray-100 ${
                  canRename
                    ? "cursor-pointer hover:text-gray-600 dark:hover:text-gray-300"
                    : ""
                }`}
                onClick={() => {
                  if (!canRename || masked) return;
                  setEditName(account.name);
                  setIsEditing(true);
                }}
                title={
                  masked
                    ? undefined
                    : canRename
                      ? `${account.name} — 点击重命名`
                      : account.name
                }
              >
                <BlurredText blur={masked}>{account.name}</BlurredText>
              </h3>
            )}
          </div>

          <div className="flex shrink-0 items-center justify-end gap-2">
            {/* Refresh */}
            <button
              onClick={() => void handleRefresh()}
              disabled={isRefreshing}
              className="p-1 text-gray-400 dark:text-gray-500 hover:text-gray-600 dark:hover:text-gray-300 transition-colors disabled:opacity-50"
              title="刷新额度"
            >
              <span
                className={`inline-block h-4 w-4 text-base leading-none ${
                  isRefreshing ? "animate-spin" : ""
                }`}
              >
                ↻
              </span>
            </button>
            {/* Eye toggle */}
            {onToggleMask && (
              <button
                onClick={onToggleMask}
                className="p-1 text-gray-400 dark:text-gray-500 hover:text-gray-600 dark:hover:text-gray-300 transition-colors"
                title={masked ? "显示账号信息" : "隐藏账号信息"}
              >
                {masked ? (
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
                    <path
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      strokeWidth={2}
                      d="M15 12a3 3 0 11-6 0 3 3 0 016 0z"
                    />
                    <path
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      strokeWidth={2}
                      d="M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z"
                    />
                  </svg>
                )}
              </button>
            )}
            {/* Status badge (Antigravity restricted / error states) */}
            {statusBadge && (
              <span
                className={`px-2 py-0.5 text-[11px] font-medium rounded-full border whitespace-nowrap shrink-0 ${statusBadge.className}`}
                title={account.statusReason ?? statusBadge.label}
              >
                {statusBadge.label}
              </span>
            )}
            {/* Active host pills (Antigravity IDE/App & CLI) */}
            {isAntigravity && account.activeHosts && account.activeHosts.length > 0 && (
              <div className="flex items-center gap-1">
                {account.activeHosts.includes("antigravity") && (
                  <span
                    className={`rounded-full border px-2 py-0.5 text-[11px] font-medium whitespace-nowrap shrink-0 ${
                      activeTarget === "antigravity"
                        ? "border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300"
                        : "border-gray-200 bg-gray-50 text-gray-600 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-300"
                    }`}
                  >
                    AG
                  </span>
                )}
                {account.activeHosts.includes("cli") && (
                  <span
                    className={`rounded-full border px-2 py-0.5 text-[11px] font-medium whitespace-nowrap shrink-0 ${
                      activeTarget === "cli"
                        ? "border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300"
                        : "border-gray-200 bg-gray-50 text-gray-600 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-300"
                    }`}
                  >
                    CLI
                  </span>
                )}
              </div>
            )}
            <span
              className={`px-2.5 py-1 text-xs font-medium rounded-full border whitespace-nowrap shrink-0 ${planColorClass}`}
            >
              {planDisplay}
            </span>
          </div>

          {hasResetCredits && !compactResetCredits && (
            <div className="flex basis-full justify-end md:basis-auto">
              <ResetCreditsMenu compact={false} resetCredits={resetCredits} />
            </div>
          )}
        </div>

        {showEmailSubtitle && (
          <p className="min-w-0 truncate text-sm text-gray-500 dark:text-gray-400">
            <BlurredText blur={masked}>{account.email}</BlurredText>
          </p>
        )}
        {hasResetCredits && compactResetCredits && (
          <div className="mt-1 flex min-w-0 justify-end">
            <ResetCreditsMenu compact={compactResetCredits} resetCredits={resetCredits} />
          </div>
        )}
        {isCodex && resetCreditsError && (
          <button
            type="button"
            onClick={() => void loadResetCredits()}
            disabled={resetCreditsLoading}
            title="无法检查重置次数，当前显示可能已过期。"
            className="mt-1 text-[11px] text-amber-700 underline decoration-dotted disabled:opacity-50 dark:text-amber-300"
          >
            {resetCreditsLoading ? "正在检查重置次数…" : "重置次数未校验 · 重试"}
          </button>
        )}
      </div>

      {/* Unified Multi-Dimensional Quota Bars */}
      <div className="mb-3">
        <UsageBar
          quotas={isCodex && !codexUsage ? undefined : account.quotas}
          usage={codexUsage}
          loading={isRefreshing || usageLoading}
          status={account.status}
          statusReason={account.statusReason}
          emptyLabel={isAntigravity ? "暂无额度数据，点击右上角刷新" : "暂无额度数据"}
        />
      </div>

      {/* Last refresh time & unified subscription expiry */}
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs mb-3">
        <div className="text-gray-400 dark:text-gray-500">
          {(codexUsage?.error || account.statusReason)?.startsWith("缓存") ? "上次成功的额度" : `上次更新：${formatLastRefresh(lastRefresh)}`}
        </div>
        <div className="flex flex-wrap items-center justify-end gap-2">
          <SubscriptionExpiryBadge
            expiresAt={subscriptionExpiresAtOverride ?? account.subscriptionExpiresAt}
            editable={Boolean(onSaveSubscriptionExpiry)}
            onSave={onSaveSubscriptionExpiry}
          />
          {isAntigravity && account.bottleneckPct !== null && (
            <span className="text-right text-gray-400 dark:text-gray-500">
              · 最低池 {Math.round(account.bottleneckPct)}%
            </span>
          )}
        </div>
      </div>

      {/* Actions */}
      <div className="flex gap-2 mt-3">
        {account.isActive ? (
          <button
            disabled
            className="flex-1 px-4 py-2 text-sm font-medium rounded-lg bg-gray-100 dark:bg-gray-800 text-gray-500 dark:text-gray-400 border border-gray-200 dark:border-gray-700 cursor-default whitespace-nowrap"
          >
            {isAntigravity
              ? activeTarget === "cli"
                ? "✓ 当前使用 (CLI)"
                : "✓ 当前使用 (Antigravity)"
              : "✓ 当前使用"}
          </button>
        ) : (
          <button
            onClick={onSwitch}
            disabled={switching || switchDisabled}
            className={`flex-1 flex items-center justify-center gap-1.5 px-4 py-2 text-sm font-medium rounded-lg whitespace-nowrap transition-colors disabled:opacity-50 disabled:cursor-not-allowed ${
              isCodex && codexRunning
                ? "bg-blue-100 hover:bg-blue-200 dark:bg-blue-900/30 dark:hover:bg-blue-900/50 text-blue-800 dark:text-blue-300"
                : "bg-gray-900 hover:bg-gray-800 dark:bg-gray-100 dark:hover:bg-gray-200 text-white dark:text-gray-900"
            }`}
            title={
              isCodex && codexRunning
                ? "关闭运行中的 Codex 进程并切换账号"
                : isAntigravity
                  ? activeTarget === "cli"
                    ? "切换 Antigravity CLI (agy) 账号"
                    : "切换 Antigravity 桌面端 / IDE 账号"
                  : undefined
            }
          >
            {isCodex && codexRunning && !switching && (
              <svg
                className="h-4 w-4"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth={2}
                aria-hidden="true"
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  d="M12 9v4m0 4h.01M10.3 3.9 1.8 18.1A2 2 0 003.5 21h17a2 2 0 001.7-2.9L13.7 3.9a2 2 0 00-3.4 0Z"
                />
              </svg>
            )}
            {switching
              ? "切换中..."
              : isAntigravity
                ? activeTarget === "cli"
                  ? "切换 CLI"
                  : "切换 Antigravity"
                : "切换账号"}
          </button>
        )}

        {isCodex && onWarmup && (
          <button
            onClick={() => {
              void onWarmup();
            }}
            disabled={warmingUp}
            className={`px-3 py-2 text-sm rounded-lg transition-colors ${
              warmingUp
                ? "bg-amber-100 dark:bg-amber-900/30 text-amber-500 dark:text-amber-300"
                : "bg-amber-50 dark:bg-amber-900/20 hover:bg-amber-100 dark:hover:bg-amber-900/40 text-amber-700 dark:text-amber-300"
            }`}
            title={warmingUp ? "正在发送预热请求..." : "发送最小预热请求"}
          >
            ⚡
          </button>
        )}

        {isCodex && onToggleAutoWarmup && (
          <button
            onClick={onToggleAutoWarmup}
            disabled={autoWarmupManagedByAll}
            className={`px-3 py-2 text-xs font-medium rounded-lg transition-colors whitespace-nowrap ${
              autoWarmupEnabled
                ? "bg-emerald-50 dark:bg-emerald-900/20 text-emerald-700 dark:text-emerald-300"
                : "bg-gray-100 dark:bg-gray-800 hover:bg-gray-200 dark:hover:bg-gray-700 text-gray-600 dark:text-gray-300"
            } disabled:opacity-60`}
            title={
              autoWarmupManagedByAll
                ? "已为全部账号开启自动预热"
                : autoWarmupEnabled
                  ? "关闭该账号的自动预热"
                  : "开启该账号的自动预热"
            }
          >
            <span className="flex items-center gap-1">
              <span>♻</span>
              <span>{autoWarmupLabel ?? (autoWarmupEnabled ? "开" : "关")}</span>
            </span>
          </button>
        )}

        {isCodex && (
          <button
            onClick={toggleStatsOpen}
            className={`px-3 py-2 text-sm rounded-lg transition-colors ${
              statsOpen
                ? "bg-indigo-50 dark:bg-indigo-900/20 hover:bg-indigo-100 dark:hover:bg-indigo-900/40 text-indigo-600 dark:text-indigo-300"
                : "bg-gray-100 dark:bg-gray-800 hover:bg-gray-200 dark:hover:bg-gray-700 text-gray-600 dark:text-gray-300"
            }`}
            title={statsOpen ? "隐藏用量统计" : "显示用量统计"}
          >
            <svg
              className="h-4 w-4"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
            >
              <path d="M4 19V5" strokeLinecap="round" />
              <path d="M4 19h16" strokeLinecap="round" />
              <path d="M8 15l3-4 3 2 4-6" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </button>
        )}

        <button
          onClick={onDelete}
          className="px-3 py-2 text-sm rounded-lg whitespace-nowrap shrink-0 bg-red-50 dark:bg-red-900/20 hover:bg-red-100 dark:hover:bg-red-900/40 text-red-600 dark:text-red-300 transition-colors"
          title="删除账号"
        >
          ✕
        </button>
      </div>

      {isCodex && (
        <AccountUsageStats
          accountId={account.id}
          enabled={account.authMode === "chat_g_p_t"}
          open={statsOpen}
          usage={codexUsage}
          usageLoading={usageLoading}
        />
      )}
    </div>
  );
}
