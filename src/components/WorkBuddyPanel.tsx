import { useMemo, useState } from "react";
import type {
  WorkBuddyAccountMeta,
  WorkBuddyAccountTaskPolicy,
  WorkBuddyCreditStatistics,
  WorkBuddyGrowthTask,
  WorkBuddyOneClickSummary,
  WorkBuddySnapshot,
  WorkBuddyTarget,
  WorkBuddyVariant,
} from "../types/workbuddy";
import {
  formatCredits,
  formatExpiryCountdown,
  formatExpiryDate,
  getAccountTaskPolicy,
  getCliStatusSummary,
  getExpiringSoonCredits,
  getWorkBuddyAccountLabel,
  isCheckedInToday,
  isCliActiveAccount,
  isDesktopActiveAccount,
  isExpiringWithin7Days,
  needsWorkBuddyRelogin,
  normalizeWorkBuddyVariant,
  sortWorkBuddyAccounts,
  type WorkBuddySortMode,
} from "../lib/workbuddy";
import { WorkBuddyStatsPanel } from "./WorkBuddyStatsPanel";
import { WorkBuddyTasksModal } from "./WorkBuddyTasksModal";
import { SubscriptionExpiryBadge } from "./SubscriptionExpiryBadge";

interface WorkBuddyPanelProps {
  snapshot: WorkBuddySnapshot;
  loading: boolean;
  refreshingCredits: boolean;
  statistics: WorkBuddyCreditStatistics | null;
  statsLoading: boolean;
  variant: WorkBuddyVariant;
  target: WorkBuddyTarget;
  searchQuery: string;
  masked: boolean;
  onVariantChange: (v: WorkBuddyVariant) => void;
  onTargetChange: (t: WorkBuddyTarget) => void;
  onOpenAddModal: () => void;
  onOpenSettings: () => void;
  onRefreshCredits: (accountId?: string, variant?: WorkBuddyVariant) => Promise<unknown>;
  onRefreshStatistics: () => Promise<unknown>;
  onSwitchAccount: (accountId: string, target: WorkBuddyTarget) => Promise<unknown>;
  onInstallCliHelper: () => Promise<unknown>;
  onDetachCliAuth?: () => Promise<unknown>;
  onDeleteAccount: (accountId: string) => Promise<unknown>;
  onCheckinAccount: (accountId: string) => Promise<unknown>;
  onCheckinAll: (variant?: WorkBuddyVariant) => Promise<unknown>;
  onDepartTravel: (accountId: string) => Promise<unknown>;
  onClaimTravel: (accountId: string) => Promise<unknown>;
  onListGrowthTasks: (accountId: string) => Promise<WorkBuddyGrowthTask[]>;
  onAcceptGrowthTasks: (accountId: string, codes: string[]) => Promise<number>;
  onClaimGrowthTask: (
    accountId: string,
    code: string
  ) => Promise<{ ok: boolean; credit: number | null; already: boolean }>;
  onRunOneClickTasks: (
    accountId?: string,
    variant?: WorkBuddyVariant
  ) => Promise<WorkBuddyOneClickSummary>;
  onToggleAccountTaskPolicy: (
    accountId: string,
    field: keyof WorkBuddyAccountTaskPolicy
  ) => Promise<unknown>;
  subscriptionExpiries?: Record<string, string>;
  onSaveSubscriptionExpiry?: (accountId: string, expiresAt: string | null) => Promise<unknown>;
  onToast: (message: string, isError?: boolean) => void;
}

function maskText(text: string): string {
  if (!text) return text;
  if (text.length <= 3) return "***";
  return `${text.slice(0, 2)}***${text.slice(-2)}`;
}

function resultMessage(res: unknown): string | null {
  if (!res || typeof res !== "object") return null;
  const msg = (res as Record<string, unknown>).message;
  return typeof msg === "string" && msg.trim().length > 0 ? msg.trim() : null;
}

export function WorkBuddyPanel({
  snapshot,
  loading,
  refreshingCredits,
  statistics,
  statsLoading,
  variant,
  target,
  searchQuery,
  masked,
  onVariantChange,
  onTargetChange,
  onOpenAddModal,
  onOpenSettings,
  onRefreshCredits,
  onRefreshStatistics,
  onSwitchAccount,
  onInstallCliHelper,
  onDetachCliAuth,
  onDeleteAccount,
  onCheckinAccount,
  onCheckinAll,
  onDepartTravel,
  onClaimTravel,
  onListGrowthTasks,
  onAcceptGrowthTasks,
  onClaimGrowthTask,
  onRunOneClickTasks,
  onToggleAccountTaskPolicy,
  subscriptionExpiries = {},
  onSaveSubscriptionExpiry,
  onToast,
}: WorkBuddyPanelProps) {
  const [sortMode, setSortMode] = useState<WorkBuddySortMode>("expiry_asc");
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [deleteConfirmId, setDeleteConfirmId] = useState<string | null>(null);
  const [expandedPackagesId, setExpandedPackagesId] = useState<string | null>(null);
  const [tasksModalAccount, setTasksModalAccount] = useState<WorkBuddyAccountMeta | null>(null);

  const cnCount = useMemo(
    () =>
      snapshot.accounts.filter((a) => normalizeWorkBuddyVariant(a.variant) === "cn").length,
    [snapshot.accounts]
  );
  const aiCount = useMemo(
    () =>
      snapshot.accounts.filter((a) => normalizeWorkBuddyVariant(a.variant) === "ai").length,
    [snapshot.accounts]
  );

  const variantAccounts = useMemo(() => {
    const normalizedQuery = searchQuery.trim().toLowerCase();
    const filtered = snapshot.accounts.filter((acc) => {
      if (normalizeWorkBuddyVariant(acc.variant) !== variant) return false;
      if (!normalizedQuery) return true;
      const label = getWorkBuddyAccountLabel(acc).toLowerCase();
      return (
        label.includes(normalizedQuery) ||
        (acc.email ?? "").toLowerCase().includes(normalizedQuery) ||
        (acc.uid ?? "").toLowerCase().includes(normalizedQuery)
      );
    });
    return sortWorkBuddyAccounts(filtered, snapshot.creditsById, sortMode);
  }, [snapshot.accounts, snapshot.creditsById, variant, searchQuery, sortMode]);

  const expiringSummary = useMemo(() => {
    let count = 0;
    let totalCredits = 0;
    for (const acc of variantAccounts) {
      const credit = snapshot.creditsById[acc.id];
      if (isExpiringWithin7Days(credit)) {
        count += 1;
        totalCredits += getExpiringSoonCredits(credit);
      }
    }
    return { count, totalCredits };
  }, [variantAccounts, snapshot.creditsById]);

  const activeDesktopStatus = variant === "cn" ? snapshot.cnStatus : snapshot.aiStatus;
  const cliSummary = useMemo(
    () => getCliStatusSummary(snapshot.cliStatus),
    [snapshot.cliStatus]
  );
  const showCliBanner =
    target === "cli" && (cliSummary.warningText !== null || cliSummary.needsSetup);
  const [detachConfirm, setDetachConfirm] = useState(false);

  const withBusy = async (key: string, action: () => Promise<void>) => {
    setBusyKey(key);
    try {
      await action();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setBusyKey(null);
    }
  };

  const handleRunAllOneClick = () =>
    void withBusy("one-click-all", async () => {
      const summary = await onRunOneClickTasks(undefined, variant);
      const parts: string[] = [];
      if (summary.checkedInCount > 0) parts.push(`签到 ${summary.checkedInCount} 个`);
      if (summary.travelClaimedCount > 0) parts.push(`猫猫领奖 ${summary.travelClaimedCount} 个`);
      if (summary.travelDepartedCount > 0) parts.push(`派发猫猫 ${summary.travelDepartedCount} 个`);
      if (summary.tasksAcceptedCount > 0) parts.push(`接取任务 ${summary.tasksAcceptedCount} 个`);
      if (summary.tasksClaimedCount > 0) parts.push(`领取任务奖 ${summary.tasksClaimedCount} 个`);
      if (summary.totalClaimedCredits > 0) {
        parts.push(`共获 +${formatCredits(summary.totalClaimedCredits)} 积分`);
      }
      onToast(
        parts.length > 0
          ? `一键任务完成：${parts.join("，")}。`
          : `已检查 ${summary.processedAccounts} 个账号，当前无可领/可派任务。`
      );
    });

  return (
    <div className="space-y-4">
      {/* Control Strip */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-gray-200 bg-white p-3 dark:border-gray-800 dark:bg-gray-900">
        <div className="flex flex-wrap items-center gap-2">
          {/* Variant Switcher: CN vs Global */}
          <div
            role="group"
            aria-label="WorkBuddy 版本切换"
            className="inline-flex items-center rounded-lg border border-gray-200 bg-gray-100 p-0.5 dark:border-gray-700 dark:bg-gray-800"
          >
            {(
              [
                { id: "cn", label: `国内版 (${cnCount})` },
                { id: "ai", label: `国际版 (${aiCount})` },
              ] as const
            ).map((opt) => {
              const selected = variant === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => onVariantChange(opt.id)}
                  className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-semibold transition-colors ${
                    selected
                      ? "bg-white text-gray-900 shadow-sm dark:bg-gray-900 dark:text-gray-100"
                      : "text-gray-600 hover:text-gray-900 dark:text-gray-400 dark:hover:text-gray-100"
                  }`}
                >
                  {selected && <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />}
                  <span>{opt.label}</span>
                </button>
              );
            })}
          </div>

          {/* Target Switcher: WorkBuddy Desktop vs CodeBuddy CLI */}
          <div
            role="group"
            aria-label="切换目标"
            className="inline-flex items-center rounded-lg border border-gray-200 bg-gray-100 p-0.5 dark:border-gray-700 dark:bg-gray-800"
          >
            {(
              [
                { id: "workbuddy", label: "WorkBuddy" },
                { id: "cli", label: "CodeBuddy CLI" },
              ] as const
            ).map((opt) => {
              const selected = target === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => onTargetChange(opt.id)}
                  className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-semibold transition-colors ${
                    selected
                      ? "bg-white text-gray-900 shadow-sm dark:bg-gray-900 dark:text-gray-100"
                      : "text-gray-600 hover:text-gray-900 dark:text-gray-400 dark:hover:text-gray-100"
                  }`}
                >
                  {selected && <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />}
                  <span>{opt.label}</span>
                </button>
              );
            })}
          </div>

          {/* Running Status Badge */}
          {target === "workbuddy" ? (
            <span
              className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-medium ${
                activeDesktopStatus?.running
                  ? "border-amber-200 bg-amber-50 text-amber-700 dark:border-amber-800 dark:bg-amber-900/30 dark:text-amber-300"
                  : "border-gray-200 bg-gray-50 text-gray-600 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-300"
              }`}
            >
              <span
                className={`h-1.5 w-1.5 rounded-full ${
                  activeDesktopStatus?.running ? "bg-amber-500" : "bg-emerald-500"
                }`}
              />
              {activeDesktopStatus?.running ? "桌面端运行中" : "桌面端未运行"}
            </span>
          ) : (
            <span
              className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-medium ${
                cliSummary.tone === "error"
                  ? "border-red-200 bg-red-50 text-red-700 dark:border-red-800 dark:bg-red-900/30 dark:text-red-300"
                  : cliSummary.tone === "warn"
                    ? "border-amber-200 bg-amber-50 text-amber-700 dark:border-amber-800 dark:bg-amber-900/30 dark:text-amber-300"
                    : "border-gray-200 bg-gray-50 text-gray-600 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-300"
              }`}
            >
              <span
                className={`h-1.5 w-1.5 rounded-full ${
                  cliSummary.tone === "error"
                    ? "bg-red-500"
                    : cliSummary.tone === "warn"
                      ? "bg-amber-500"
                      : cliSummary.tone === "ok"
                        ? "bg-emerald-500"
                        : "bg-gray-400"
                }`}
              />
              CLI：{cliSummary.badgeText}
            </span>
          )}
        </div>

        {/* Right Actions */}
        <div className="flex flex-wrap items-center gap-1.5">
          {variant === "cn" && (
            <>
              <button
                type="button"
                disabled={busyKey !== null || variantAccounts.length === 0}
                onClick={handleRunAllOneClick}
                className="rounded-lg bg-gray-900 px-2.5 py-1.5 text-xs font-medium text-white transition-colors hover:bg-gray-800 disabled:opacity-50 dark:bg-gray-100 dark:text-gray-900 dark:hover:bg-gray-200"
              >
                {busyKey === "one-click-all" ? "执行中..." : "一键做任务"}
              </button>
              <button
                type="button"
                disabled={busyKey !== null || variantAccounts.length === 0}
                onClick={() =>
                  void withBusy("checkin-all", async () => {
                    await onCheckinAll("cn");
                    onToast("已执行全部国内版账号每日签到。");
                  })
                }
                className="rounded-lg border border-gray-200 bg-gray-50 px-2.5 py-1.5 text-xs font-medium text-gray-700 transition-colors hover:bg-gray-100 disabled:opacity-50 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-200 dark:hover:bg-gray-700"
              >
                {busyKey === "checkin-all" ? "签到中..." : "一键签到"}
              </button>
            </>
          )}

          <button
            type="button"
            disabled={refreshingCredits || variantAccounts.length === 0}
            onClick={() =>
              void withBusy("refresh-credits", async () => {
                await onRefreshCredits(undefined, variant);
                onToast("已刷新积分余量与到期时间。");
              })
            }
            className="rounded-lg border border-gray-200 bg-gray-50 px-2.5 py-1.5 text-xs font-medium text-gray-700 transition-colors hover:bg-gray-100 disabled:opacity-50 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-200 dark:hover:bg-gray-700"
          >
            {refreshingCredits ? "刷新中..." : "刷新积分"}
          </button>

          <button
            type="button"
            onClick={onOpenSettings}
            className="rounded-lg border border-gray-200 bg-gray-50 px-2.5 py-1.5 text-xs font-medium text-gray-700 transition-colors hover:bg-gray-100 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-200 dark:hover:bg-gray-700"
          >
            轮换/自动任务{snapshot.autoRotateConfig.enabled ? " · 已开" : ""}
          </button>

          <button
            type="button"
            onClick={onOpenAddModal}
            className="rounded-lg bg-gray-900 px-3 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-gray-800 dark:bg-gray-100 dark:text-gray-900 dark:hover:bg-gray-200"
          >
            + 添加账号
          </button>
        </div>
      </div>

      {/* CLI Status / Setup / Detach Notice */}
      {showCliBanner && (
        <div
          className={`flex flex-wrap items-center justify-between gap-2 rounded-xl border px-3.5 py-2.5 text-xs ${
            cliSummary.tone === "error"
              ? "border-red-200 bg-red-50 text-red-900 dark:border-red-800/70 dark:bg-red-950/30 dark:text-red-200"
              : cliSummary.tone === "neutral"
                ? "border-gray-200 bg-gray-50 text-gray-700 dark:border-gray-700 dark:bg-gray-800/60 dark:text-gray-200"
                : "border-amber-200 bg-amber-50 text-amber-900 dark:border-amber-800/70 dark:bg-amber-950/30 dark:text-amber-200"
          }`}
        >
          <span>{cliSummary.warningText}</span>
          <div className="flex shrink-0 items-center gap-1.5">
            {cliSummary.needsSetup && (
              <button
                type="button"
                disabled={busyKey === "install-cli"}
                onClick={() =>
                  void withBusy("install-cli", async () => {
                    const res = await onInstallCliHelper();
                    onToast(resultMessage(res) ?? "CodeBuddy CLI 认证配置已更新。");
                  })
                }
                className="rounded-lg bg-amber-600 px-3 py-1 text-xs font-semibold text-white hover:bg-amber-700 disabled:opacity-50"
              >
                {busyKey === "install-cli" ? "处理中..." : cliSummary.actionLabel}
              </button>
            )}
            {cliSummary.canDetach && onDetachCliAuth && (
              <button
                type="button"
                disabled={busyKey === "detach-cli"}
                onClick={() => {
                  if (!detachConfirm) {
                    setDetachConfirm(true);
                    setTimeout(() => setDetachConfirm(false), 3000);
                    return;
                  }
                  void withBusy("detach-cli", async () => {
                    const res = await onDetachCliAuth();
                    setDetachConfirm(false);
                    onToast(
                      resultMessage(res) ??
                        "已解除 CodeBuddy CLI 托管，请新开会话执行 /login。"
                    );
                  });
                }}
                className={`rounded-lg px-2.5 py-1 text-xs font-medium transition-colors disabled:opacity-50 ${
                  detachConfirm
                    ? "bg-red-600 text-white hover:bg-red-700"
                    : "border border-current/25 bg-white/70 hover:bg-white dark:bg-gray-900/50 dark:hover:bg-gray-900"
                }`}
              >
                {busyKey === "detach-cli"
                  ? "解除中..."
                  : detachConfirm
                    ? "确认解除托管"
                    : "解除托管（用 /login）"}
              </button>
            )}
          </div>
        </div>
      )}

      {/* Quick Detach action when CLI is managed and healthy */}
      {target === "cli" && !showCliBanner && cliSummary.canDetach && onDetachCliAuth && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-gray-200 bg-gray-50/70 px-3.5 py-2 text-xs text-gray-600 dark:border-gray-800 dark:bg-gray-900/60 dark:text-gray-300">
          <span>
            当前由 Agent Switcher 托管 CodeBuddy CLI 认证（如遇 401 且刷新无效，请先重新授权或解除托管改用原生 /login）。
          </span>
          <button
            type="button"
            disabled={busyKey === "detach-cli"}
            onClick={() => {
              if (!detachConfirm) {
                setDetachConfirm(true);
                setTimeout(() => setDetachConfirm(false), 3000);
                return;
              }
              void withBusy("detach-cli", async () => {
                const res = await onDetachCliAuth();
                setDetachConfirm(false);
                onToast(
                  resultMessage(res) ??
                    "已解除 CodeBuddy CLI 托管，请新开会话执行 /login。"
                );
              });
            }}
            className={`shrink-0 rounded-lg px-2.5 py-1 text-xs font-medium transition-colors disabled:opacity-50 ${
              detachConfirm
                ? "bg-red-600 text-white hover:bg-red-700"
                : "border border-gray-300 bg-white text-gray-700 hover:bg-gray-100 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-200 dark:hover:bg-gray-700"
            }`}
          >
            {busyKey === "detach-cli"
              ? "解除中..."
              : detachConfirm
                ? "确认解除托管"
                : "解除托管（用 /login）"}
          </button>
        </div>
      )}

      {/* 7-Day Expiring Credits Alert */}
      {expiringSummary.count > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-200 bg-amber-50/80 px-3.5 py-2.5 text-xs text-amber-900 dark:border-amber-800/70 dark:bg-amber-950/30 dark:text-amber-200">
          <div className="flex items-center gap-2">
            <span className="h-2 w-2 shrink-0 rounded-full bg-amber-500" />
            <span>
              <strong>{expiringSummary.count} 个账号</strong> 有积分将在 <strong>7 天内到期</strong>
              （合计临期 <strong>{formatCredits(expiringSummary.totalCredits)}</strong> 积分），已自动高亮并置顶排序。
            </span>
          </div>
          {sortMode !== "expiry_asc" && (
            <button
              type="button"
              onClick={() => setSortMode("expiry_asc")}
              className="shrink-0 rounded-md bg-amber-600 px-2 py-0.5 text-[11px] font-medium text-white hover:bg-amber-700"
            >
              按临期优先排序
            </button>
          )}
        </div>
      )}

      {/* Account List Header & Sort */}
      <div className="flex items-center justify-between gap-2 px-0.5">
        <h2 className="text-xs font-semibold uppercase tracking-wide text-gray-500 dark:text-gray-400">
          {variant === "cn" ? "WorkBuddy 国内版账号" : "WorkBuddy 国际版账号"}（
          {variantAccounts.length}）
        </h2>
        <select
          value={sortMode}
          onChange={(e) => setSortMode(e.target.value as WorkBuddySortMode)}
          className="rounded-lg border border-gray-200 bg-white px-2.5 py-1 text-xs text-gray-700 dark:border-gray-700 dark:bg-gray-900 dark:text-gray-200"
        >
          <option value="expiry_asc">排序：7 天内临期优先</option>
          <option value="credits_desc">排序：可用积分从高到低</option>
          <option value="credits_asc">排序：可用积分从低到高</option>
          <option value="name_asc">排序：按名称 A-Z</option>
        </select>
      </div>

      {/* Accounts List */}
      {loading && snapshot.accounts.length === 0 ? (
        <div className="rounded-xl border border-gray-200 bg-white p-10 text-center text-sm text-gray-500 dark:border-gray-800 dark:bg-gray-900 dark:text-gray-400">
          正在加载 WorkBuddy 账号...
        </div>
      ) : variantAccounts.length === 0 ? (
        <div className="rounded-xl border border-dashed border-gray-300 bg-white p-10 text-center dark:border-gray-700 dark:bg-gray-900">
          <p className="text-sm font-medium text-gray-700 dark:text-gray-200">
            暂无 WorkBuddy {variant === "cn" ? "国内版" : "国际版"}账号
          </p>
          <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
            支持官方网页 OAuth 授权登录，或一键导入本机已登录的 WorkBuddy 账号。
          </p>
          <button
            type="button"
            onClick={onOpenAddModal}
            className="mt-4 rounded-lg bg-gray-900 px-4 py-2 text-xs font-semibold text-white hover:bg-gray-800 dark:bg-gray-100 dark:text-gray-900 dark:hover:bg-gray-200"
          >
            + 添加 {variant === "cn" ? "国内版" : "国际版"}账号
          </button>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
          {variantAccounts.map((acc) => {
            const labelRaw = getWorkBuddyAccountLabel(acc);
            const label = masked ? maskText(labelRaw) : labelRaw;
            const emailText = acc.email ? (masked ? maskText(acc.email) : acc.email) : null;
            const desktopActive = isDesktopActiveAccount(acc, snapshot.cnStatus, snapshot.aiStatus);
            const cliActive = isCliActiveAccount(acc, snapshot.cliStatus);
            const isTargetActive = target === "cli" ? cliActive : desktopActive;
            const reloginRequired = needsWorkBuddyRelogin(acc);
            const cliSwitchBlocked = target === "cli" && reloginRequired;

            const credit = snapshot.creditsById[acc.id];
            const expiringSoon = isExpiringWithin7Days(credit);
            const expiringAmount = getExpiringSoonCredits(credit);
            const remaining = credit?.ok ? (credit.totalRemaining ?? 0) : null;
            const capacity = credit?.ok ? (credit.totalCapacity ?? 0) : null;
            const pct =
              remaining !== null && capacity !== null && capacity > 0
                ? Math.min(100, Math.max(0, (remaining / capacity) * 100))
                : null;
            const soonestCountdown = formatExpiryCountdown(credit?.soonestExpireAt);
            const soonestDate = formatExpiryDate(credit?.soonestExpireAt);

            const checkinStatus = snapshot.checkinById[acc.id];
            const checkedIn = isCheckedInToday(checkinStatus);
            const travel = snapshot.travelById[acc.id];
            const travelState = travel?.state ?? travel?.status ?? "";
            const policy = getAccountTaskPolicy(snapshot.autoTasksConfig, acc.id);
            const isCn = normalizeWorkBuddyVariant(acc.variant) === "cn";
            const isExpanded = expandedPackagesId === acc.id;

            const barTone =
              expiringSoon
                ? "bg-amber-500"
                : pct !== null && pct <= 10
                  ? "bg-red-500"
                  : pct !== null && pct <= 30
                    ? "bg-amber-500"
                    : "bg-emerald-500";

            return (
              <div
                key={acc.id}
                className={`rounded-xl border p-4 transition-all ${
                  reloginRequired
                    ? "border-red-300 bg-red-50/30 dark:border-red-800/80 dark:bg-red-950/15"
                    : expiringSoon
                      ? "border-amber-300 bg-amber-50/30 dark:border-amber-700/80 dark:bg-amber-950/15"
                      : isTargetActive
                        ? "border-gray-900 bg-white shadow-sm dark:border-gray-200 dark:bg-gray-900"
                        : "border-gray-200 bg-white dark:border-gray-800 dark:bg-gray-900"
                }`}
              >
                {/* Top Header */}
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="truncate text-sm font-semibold text-gray-900 dark:text-gray-100">
                        {label}
                      </span>
                      <span className="rounded bg-gray-100 px-1.5 py-0.5 text-[10px] font-medium text-gray-600 dark:bg-gray-800 dark:text-gray-300">
                        {isCn ? "国内版" : "国际版"}
                      </span>
                      {acc.isEnterprise && (
                        <span className="rounded bg-gray-100 px-1.5 py-0.5 text-[10px] font-medium text-gray-700 dark:bg-gray-800 dark:text-gray-300">
                          企业版
                        </span>
                      )}
                      {desktopActive && (
                        <span className="rounded bg-emerald-50 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300">
                          桌面端当前
                        </span>
                      )}
                      {cliActive && (
                        <span className="rounded bg-emerald-50 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300">
                          CLI 当前
                        </span>
                      )}
                      {reloginRequired && (
                        <span className="rounded bg-red-100 px-1.5 py-0.5 text-[10px] font-semibold text-red-700 dark:bg-red-900/40 dark:text-red-300">
                          需重新登录
                        </span>
                      )}
                    </div>
                    {emailText && emailText !== label && (
                      <p className="mt-0.5 truncate text-xs text-gray-500 dark:text-gray-400">
                        {emailText}
                      </p>
                    )}
                    <div className="mt-1">
                      <SubscriptionExpiryBadge
                        expiresAt={subscriptionExpiries[`workbuddy:${acc.id}`] ?? null}
                        editable={Boolean(onSaveSubscriptionExpiry)}
                        onSave={
                          onSaveSubscriptionExpiry
                            ? (iso) => onSaveSubscriptionExpiry(acc.id, iso)
                            : undefined
                        }
                      />
                    </div>
                  </div>

                  {/* Primary Actions */}
                  <div className="flex shrink-0 items-center gap-1">
                    <button
                      type="button"
                      disabled={busyKey !== null || isTargetActive || cliSwitchBlocked}
                      title={
                        cliSwitchBlocked
                          ? acc.needsReloginReason || "授权已失效，请点击「+ 添加账号」重新登录"
                          : undefined
                      }
                      onClick={() =>
                        void withBusy(`switch-${acc.id}`, async () => {
                          const res = await onSwitchAccount(acc.id, target);
                          onToast(
                            resultMessage(res) ??
                              (target === "cli"
                                ? `已切换 CodeBuddy CLI 至 ${labelRaw}。`
                                : `已切换 WorkBuddy 至 ${labelRaw}。`)
                          );
                        })
                      }
                      className={`rounded-lg px-2.5 py-1 text-xs font-semibold transition-colors disabled:opacity-50 ${
                        isTargetActive
                          ? "bg-emerald-50 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300"
                          : cliSwitchBlocked
                            ? "bg-red-100 text-red-700 dark:bg-red-900/40 dark:text-red-300"
                            : "bg-gray-900 text-white hover:bg-gray-800 dark:bg-gray-100 dark:text-gray-900 dark:hover:bg-gray-200"
                      }`}
                    >
                      {busyKey === `switch-${acc.id}`
                        ? "切换中..."
                        : isTargetActive
                          ? "当前使用"
                          : cliSwitchBlocked
                            ? "需重登"
                            : target === "cli"
                              ? "切至 CLI"
                              : "切至桌面端"}
                    </button>
                    <button
                      type="button"
                      disabled={busyKey !== null}
                      onClick={() =>
                        void withBusy(`refresh-${acc.id}`, async () => {
                          await onRefreshCredits(acc.id);
                        })
                      }
                      title="刷新该账号积分与任务状态"
                      className="flex h-7 w-7 items-center justify-center rounded-lg border border-gray-200 text-gray-500 hover:bg-gray-100 hover:text-gray-900 disabled:opacity-50 dark:border-gray-700 dark:text-gray-400 dark:hover:bg-gray-800 dark:hover:text-gray-100"
                    >
                      <span className={busyKey === `refresh-${acc.id}` ? "animate-spin" : ""}>
                        ↻
                      </span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        if (deleteConfirmId !== acc.id) {
                          setDeleteConfirmId(acc.id);
                          setTimeout(() => setDeleteConfirmId(null), 3000);
                          return;
                        }
                        void withBusy(`delete-${acc.id}`, async () => {
                          await onDeleteAccount(acc.id);
                          setDeleteConfirmId(null);
                          onToast(`已删除账号 ${labelRaw}。`);
                        });
                      }}
                      className={`rounded-lg px-2 py-1 text-xs font-medium transition-colors ${
                        deleteConfirmId === acc.id
                          ? "bg-red-600 text-white hover:bg-red-700"
                          : "border border-gray-200 text-gray-500 hover:border-red-200 hover:bg-red-50 hover:text-red-600 dark:border-gray-700 dark:text-gray-400 dark:hover:border-red-800 dark:hover:bg-red-900/20 dark:hover:text-red-300"
                      }`}
                    >
                      {deleteConfirmId === acc.id ? "确认删" : "删除"}
                    </button>
                  </div>
                </div>

                {/* Auth Expiry / Revocation Warning */}
                {reloginRequired && (
                  <div className="mt-2.5 flex items-start justify-between gap-2 rounded-lg border border-red-200 bg-red-50/80 px-2.5 py-2 text-[11px] text-red-800 dark:border-red-900/70 dark:bg-red-950/30 dark:text-red-200">
                    <span className="min-w-0 break-words">
                      授权已失效：{acc.needsReloginReason || "Token 已被吊销或过期，请重新 OAuth 登录"}
                    </span>
                    <button
                      type="button"
                      onClick={onOpenAddModal}
                      className="shrink-0 rounded bg-red-600 px-2 py-0.5 font-semibold text-white hover:bg-red-700"
                    >
                      重新登录
                    </button>
                  </div>
                )}

                {/* Credits & Expiry Section */}
                <div className="mt-3 border-t border-gray-100 pt-2.5 dark:border-gray-800">
                  {credit ? (
                    credit.ok ? (
                      <div className="space-y-1.5">
                        <div className="flex items-center justify-between gap-2 text-xs">
                          <span className="font-medium text-gray-700 dark:text-gray-200">
                            可用积分：
                            <strong className="tabular-nums text-gray-900 dark:text-gray-100">
                              {formatCredits(remaining)}
                            </strong>
                            {capacity !== null && capacity > 0 && (
                              <span className="text-gray-400 dark:text-gray-500">
                                {" "}
                                / {formatCredits(capacity)}
                              </span>
                            )}
                          </span>
                          <span
                            className={`text-[11px] font-medium ${
                              expiringSoon
                                ? "text-amber-700 dark:text-amber-300"
                                : "text-gray-500 dark:text-gray-400"
                            }`}
                          >
                            {credit.soonestExpireAt
                              ? `最早到期 ${soonestDate}${soonestCountdown ? ` (${soonestCountdown})` : ""}`
                              : "长期有效"}
                          </span>
                        </div>

                        {pct !== null && (
                          <div className="h-1.5 w-full overflow-hidden rounded-full bg-gray-100 dark:bg-gray-800">
                            <div
                              className={`h-full rounded-full transition-all ${barTone}`}
                              style={{ width: `${Math.max(pct, remaining && remaining > 0 ? 2 : 0)}%` }}
                            />
                          </div>
                        )}

                        <div className="flex flex-wrap items-center justify-between gap-1.5 pt-0.5">
                          {expiringSoon ? (
                            <span className="inline-flex items-center gap-1 rounded-md bg-amber-100 px-2 py-0.5 text-[11px] font-semibold text-amber-800 dark:bg-amber-900/40 dark:text-amber-200">
                              ⚠ 7 天内临期：{formatCredits(expiringAmount)} 积分
                            </span>
                          ) : (
                            <span className="text-[11px] text-gray-400 dark:text-gray-500">
                              7 天内无临期积分
                            </span>
                          )}

                          {Array.isArray(credit.resources) && credit.resources.length > 0 && (
                            <button
                              type="button"
                              onClick={() =>
                                setExpandedPackagesId(isExpanded ? null : acc.id)
                              }
                              className="text-[11px] text-gray-500 hover:text-gray-900 dark:text-gray-400 dark:hover:text-gray-100"
                            >
                              {isExpanded
                                ? "收起资源包 ▲"
                                : `查看 ${credit.resources.length} 个资源包 ▼`}
                            </button>
                          )}
                        </div>

                        {isExpanded && Array.isArray(credit.resources) && (
                          <div className="mt-1.5 space-y-1 rounded-lg bg-gray-50 p-2 text-[11px] dark:bg-gray-950/50">
                            {credit.resources.map((pkg, i) => (
                              <div
                                key={`${pkg.packageCode ?? i}-${i}`}
                                className="flex items-center justify-between gap-2"
                              >
                                <span className="truncate text-gray-700 dark:text-gray-300">
                                  {pkg.packageName || pkg.packageCode || `资源包 #${i + 1}`}
                                </span>
                                <span
                                  className={`shrink-0 tabular-nums ${
                                    pkg.expiringSoon && pkg.remaining > 0
                                      ? "font-semibold text-amber-700 dark:text-amber-300"
                                      : "text-gray-500 dark:text-gray-400"
                                  }`}
                                >
                                  余 {formatCredits(pkg.remaining)} / {formatCredits(pkg.total)} ·{" "}
                                  {formatExpiryDate(pkg.expireAt)}
                                </span>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    ) : (
                      <p className="text-xs text-red-600 dark:text-red-400">
                        积分查询失败：{credit.error || "请点击刷新重试"}
                      </p>
                    )
                  ) : (
                    <div className="flex items-center justify-between text-xs text-gray-400 dark:text-gray-500">
                      <span>尚未查询积分余量与到期时间</span>
                      <button
                        type="button"
                        onClick={() =>
                          void withBusy(`refresh-${acc.id}`, async () => {
                            await onRefreshCredits(acc.id);
                          })
                        }
                        className="text-gray-600 underline hover:text-gray-900 dark:text-gray-300 dark:hover:text-gray-100"
                      >
                        立即查询
                      </button>
                    </div>
                  )}
                </div>

                {/* CN Tasks, Check-in, Cat Travel & Per-Account Auto-Task Config */}
                {isCn && (
                  <div className="mt-3 space-y-2 border-t border-gray-100 pt-2.5 dark:border-gray-800">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        disabled={busyKey !== null || checkedIn}
                        onClick={() =>
                          void withBusy(`checkin-${acc.id}`, async () => {
                            await onCheckinAccount(acc.id);
                            onToast(`${labelRaw} 已完成今日签到。`);
                          })
                        }
                        className={`rounded-md px-2 py-1 text-[11px] font-medium transition-colors disabled:opacity-60 ${
                          checkedIn
                            ? "bg-emerald-50 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300"
                            : "border border-gray-200 bg-gray-50 text-gray-700 hover:bg-gray-100 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-200"
                        }`}
                      >
                        {busyKey === `checkin-${acc.id}`
                          ? "签到中..."
                          : checkedIn
                            ? "✓ 已签到"
                            : "每日签到"}
                      </button>

                      {travelState === "arrived" ? (
                        <button
                          type="button"
                          disabled={busyKey !== null}
                          onClick={() =>
                            void withBusy(`travel-claim-${acc.id}`, async () => {
                              await onClaimTravel(acc.id);
                              onToast(`${labelRaw} 已领取猫猫旅行奖励。`);
                            })
                          }
                          className="rounded-md bg-emerald-600 px-2 py-1 text-[11px] font-medium text-white hover:bg-emerald-700 disabled:opacity-50"
                        >
                          {busyKey === `travel-claim-${acc.id}` ? "领奖中..." : "猫猫领奖"}
                        </button>
                      ) : (
                        <button
                          type="button"
                          disabled={
                            busyKey !== null ||
                            travelState === "traveling" ||
                            travel?.dailyLimitReached === true
                          }
                          onClick={() =>
                            void withBusy(`travel-depart-${acc.id}`, async () => {
                              await onDepartTravel(acc.id);
                              onToast(`${labelRaw} 已派发猫猫旅行。`);
                            })
                          }
                          className="rounded-md border border-gray-200 bg-gray-50 px-2 py-1 text-[11px] font-medium text-gray-700 hover:bg-gray-100 disabled:opacity-50 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-200"
                        >
                          {busyKey === `travel-depart-${acc.id}`
                            ? "派发中..."
                            : travelState === "traveling"
                              ? "猫猫旅行中"
                              : travel?.dailyLimitReached
                                ? "猫猫今日已满"
                                : "猫猫旅行"}
                        </button>
                      )}

                      <button
                        type="button"
                        onClick={() => setTasksModalAccount(acc)}
                        className="rounded-md border border-gray-200 bg-gray-50 px-2 py-1 text-[11px] font-medium text-gray-700 hover:bg-gray-100 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-200"
                      >
                        任务与领奖
                      </button>

                      <button
                        type="button"
                        disabled={busyKey !== null}
                        onClick={() =>
                          void withBusy(`oneclick-${acc.id}`, async () => {
                            const res = await onRunOneClickTasks(acc.id);
                            onToast(
                              `${labelRaw} 一键任务完成${
                                res.totalClaimedCredits > 0
                                  ? `，获得 +${formatCredits(res.totalClaimedCredits)} 积分`
                                  : ""
                              }。`
                            );
                          })
                        }
                        className="ml-auto rounded-md bg-gray-100 px-2 py-1 text-[11px] font-semibold text-gray-800 hover:bg-gray-200 disabled:opacity-50 dark:bg-gray-800 dark:text-gray-200 dark:hover:bg-gray-700"
                      >
                        {busyKey === `oneclick-${acc.id}` ? "执行中..." : "一键领奖"}
                      </button>
                    </div>

                    {/* Per-account Auto-Task Config Toggles */}
                    <div className="flex flex-wrap items-center gap-1.5 text-[10px]">
                      <span className="text-gray-400 dark:text-gray-500">自动任务：</span>
                      {(
                        [
                          { field: "autoCheckin", label: "自动签到" },
                          { field: "autoTravel", label: "自动旅行" },
                          { field: "autoGrowthTasks", label: "自动领任务" },
                        ] as const
                      ).map(({ field, label: itemLabel }) => {
                        const active = policy[field];
                        return (
                          <button
                            key={field}
                            type="button"
                            onClick={() =>
                              void onToggleAccountTaskPolicy(acc.id, field).catch((err) =>
                                onToast(String(err), true)
                              )
                            }
                            className={`rounded px-1.5 py-0.5 font-medium transition-colors ${
                              active
                                ? "bg-emerald-50 text-emerald-700 hover:bg-emerald-100 dark:bg-emerald-900/30 dark:text-emerald-300"
                                : "bg-gray-100 text-gray-400 hover:bg-gray-200 dark:bg-gray-800 dark:text-gray-500"
                            }`}
                            title={`按账号配置：${active ? "已开启" : "已关闭"}${itemLabel}`}
                          >
                            {itemLabel} {active ? "开" : "关"}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Official Request Usage & Credit Statistics — Explicitly placed below accounts */}
      <WorkBuddyStatsPanel
        statistics={statistics}
        loading={statsLoading}
        activeVariant={variant}
        accounts={snapshot.accounts}
        creditsById={snapshot.creditsById}
        onRefresh={onRefreshStatistics}
      />

      {/* Per-account Growth Tasks & Rewards Modal */}
      <WorkBuddyTasksModal
        account={tasksModalAccount}
        checkinStatus={
          tasksModalAccount ? snapshot.checkinById[tasksModalAccount.id] : undefined
        }
        travelStatus={
          tasksModalAccount ? snapshot.travelById[tasksModalAccount.id] : undefined
        }
        onClose={() => setTasksModalAccount(null)}
        onLoadTasks={onListGrowthTasks}
        onAcceptTasks={onAcceptGrowthTasks}
        onClaimTask={onClaimGrowthTask}
        onCheckin={onCheckinAccount}
        onDepartTravel={onDepartTravel}
        onClaimTravel={onClaimTravel}
        onRunOneClick={(id) => onRunOneClickTasks(id)}
      />
    </div>
  );
}
