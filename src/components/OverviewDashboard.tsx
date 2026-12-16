import { useCallback, useEffect, useMemo, useState } from "react";
import type {
  AccountWithUsage,
  AntigravityTarget,
  CopilotAccountView,
  CursorAccountView,
  UnifiedAccount,
  WorkBuddySnapshot,
  WorkBuddyTarget,
  WorkBuddyVariant,
} from "../types";
import type { LocalTokenUsageReport, LocalUsagePreset } from "../types/localTokenUsage";
import { invokeBackend } from "../lib/platform";
import {
  codexAccountToUnified,
  extractAntigravityPoolSummary,
  type ActivePlatform,
} from "../lib/unifiedAccount";
import {
  formatCredits,
  formatExpiryCountdown,
  formatExpiryDate,
  getExpiringSoonCredits,
  getWorkBuddyAccountLabel,
  isCliActiveAccount,
  isDesktopActiveAccount,
  isExpiringWithin7Days,
  normalizeWorkBuddyVariant,
  sortWorkBuddyAccounts,
} from "../lib/workbuddy";
import { formatSubscriptionExpiryInfo } from "./SubscriptionExpiryBadge";
import { formatTokenCompact } from "./LocalTokenUsagePanel";

interface OverviewDashboardProps {
  codexAccounts: AccountWithUsage[];
  agAccounts: UnifiedAccount[];
  agTarget: AntigravityTarget;
  wbSnapshot: WorkBuddySnapshot;
  wbVariant: WorkBuddyVariant;
  wbTarget: WorkBuddyTarget;
  copilotAccounts: CopilotAccountView[];
  cursorAccounts: CursorAccountView[];
  subscriptionExpiries: Record<string, string>;
  masked: boolean;
  onNavigate: (tab: ActivePlatform) => void;
  onRefreshCodex: () => Promise<unknown>;
  onRefreshAg: () => Promise<unknown>;
  onRefreshWb: () => Promise<unknown>;
  onRefreshCopilot: () => Promise<unknown>;
  onRefreshCursor: () => Promise<unknown>;
  onSwitchCodex: (accountId: string) => void;
  onSwitchAg: (accountId: string) => void;
  onSwitchWb: (accountId: string, target: WorkBuddyTarget) => Promise<unknown>;
  onSwitchCopilot: (accountId: string) => Promise<unknown>;
  onSwitchCursor: (accountId: string) => Promise<unknown>;
  onSetAgTarget: (target: AntigravityTarget) => Promise<unknown>;
  onSetWbVariant: (v: WorkBuddyVariant) => void;
  onSetWbTarget: (t: WorkBuddyTarget) => void;
}

function maskLabel(text: string, masked: boolean): string {
  if (!masked || !text) return text;
  if (text.length <= 3) return "***";
  return `${text.slice(0, 2)}***${text.slice(-2)}`;
}

function barColor(pct: number): string {
  if (pct <= 10) return "bg-red-500";
  if (pct <= 30) return "bg-amber-500";
  return "bg-emerald-500";
}

function pctTextColor(pct: number): string {
  if (pct <= 10) return "text-red-600 dark:text-red-400";
  if (pct <= 30) return "text-amber-600 dark:text-amber-400";
  return "text-emerald-600 dark:text-emerald-400";
}

function formatResetShort(resetAt: number | null | undefined): string | null {
  if (!resetAt) return null;
  const diff = resetAt - Math.floor(Date.now() / 1000);
  if (diff <= 0) return "已重置";
  if (diff < 3600) return `${Math.max(1, Math.floor(diff / 60))}分后重置`;
  if (diff < 86_400) return `${Math.floor(diff / 3600)}小时后重置`;
  return `${Math.floor(diff / 86_400)}天后重置`;
}

function findQuotaReset(quotas: UnifiedAccount["quotas"], id: string): number | null {
  return quotas.find((q) => q.id === id)?.resetAt ?? null;
}

function SlimQuotaRow({
  label,
  pct,
  resetAt,
}: {
  label: string;
  pct: number | null;
  resetAt?: number | null;
}) {
  if (pct === null) return null;
  const clamped = Math.min(100, Math.max(0, Math.round(pct)));
  const resetText = formatResetShort(resetAt);
  return (
    <div className="space-y-0.5">
      <div className="flex items-center justify-between text-[11px]">
        <span className="text-gray-600 dark:text-gray-300">{label}</span>
        <span className={`font-semibold tabular-nums ${pctTextColor(clamped)}`}>{clamped}%</span>
      </div>
      <div className="h-1.5 w-full overflow-hidden rounded-full bg-gray-200/80 dark:bg-gray-800">
        <div
          className={`h-full rounded-full transition-all ${barColor(clamped)}`}
          style={{ width: `${Math.max(clamped, clamped > 0 ? 2 : 0)}%` }}
        />
      </div>
      {resetText && (
        <p className="text-right text-[10px] text-gray-400 dark:text-gray-500">{resetText}</p>
      )}
    </div>
  );
}

export function OverviewDashboard({
  codexAccounts,
  agAccounts,
  agTarget,
  wbSnapshot,
  wbVariant,
  wbTarget,
  copilotAccounts,
  cursorAccounts,
  subscriptionExpiries,
  masked,
  onNavigate,
  onRefreshCodex,
  onRefreshAg,
  onRefreshWb,
  onRefreshCopilot,
  onRefreshCursor,
  onSwitchCodex,
  onSwitchAg,
  onSwitchWb,
  onSwitchCopilot,
  onSwitchCursor,
  onSetAgTarget,
  onSetWbVariant,
  onSetWbTarget,
}: OverviewDashboardProps) {
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [tokenPreset, setTokenPreset] = useState<LocalUsagePreset>("7d");
  const [agLocalUsage, setAgLocalUsage] = useState<LocalTokenUsageReport | null>(null);
  const [codexLocalUsage, setCodexLocalUsage] = useState<LocalTokenUsageReport | null>(null);
  const [loadingLocalUsage, setLoadingLocalUsage] = useState(false);

  const loadLocalUsage = useCallback(async (preset: LocalUsagePreset) => {
    setLoadingLocalUsage(true);
    try {
      const [ag, codex] = await Promise.all([
        invokeBackend<LocalTokenUsageReport>("get_antigravity_local_token_usage", { preset }),
        invokeBackend<LocalTokenUsageReport>("get_codex_local_token_usage", { preset }),
      ]);
      setAgLocalUsage(ag);
      setCodexLocalUsage(codex);
    } catch {
      // Non-blocking on dashboard
    } finally {
      setLoadingLocalUsage(false);
    }
  }, []);

  useEffect(() => {
    void loadLocalUsage(tokenPreset);
  }, [loadLocalUsage, tokenPreset]);

  // Codex active & recommended
  const unifiedCodex = useMemo(
    () =>
      codexAccounts.map((acc) => {
        const u = codexAccountToUnified(acc);
        const customExp = subscriptionExpiries[`codex:${acc.id}`];
        return customExp ? { ...u, subscriptionExpiresAt: customExp } : u;
      }),
    [codexAccounts, subscriptionExpiries]
  );
  const activeCodex = unifiedCodex.find((a) => a.isActive) ?? null;
  const recommendedCodex = useMemo(() => {
    const candidates = unifiedCodex
      .filter((a) => !a.isActive && a.status !== "forbidden" && a.status !== "expired")
      .sort((a, b) => (b.bottleneckPct ?? -1) - (a.bottleneckPct ?? -1));
    return candidates[0] ?? null;
  }, [unifiedCodex]);

  // Antigravity active & recommended
  const activeAg = agAccounts.find((a) => a.isActive) ?? null;
  const recommendedAg = useMemo(() => {
    const candidates = agAccounts
      .filter((a) => !a.isActive && a.status !== "forbidden" && a.status !== "expired")
      .sort((a, b) => (b.bottleneckPct ?? -1) - (a.bottleneckPct ?? -1));
    return candidates[0] ?? null;
  }, [agAccounts]);

  // WorkBuddy active & recommended
  const wbVariantAccounts = useMemo(
    () =>
      sortWorkBuddyAccounts(
        wbSnapshot.accounts.filter((a) => normalizeWorkBuddyVariant(a.variant) === wbVariant),
        wbSnapshot.creditsById,
        "expiry_asc"
      ),
    [wbSnapshot.accounts, wbSnapshot.creditsById, wbVariant]
  );
  const activeWb = useMemo(
    () =>
      wbVariantAccounts.find((acc) =>
        wbTarget === "cli"
          ? isCliActiveAccount(acc, wbSnapshot.cliStatus)
          : isDesktopActiveAccount(acc, wbSnapshot.cnStatus, wbSnapshot.aiStatus)
      ) ?? null,
    [wbVariantAccounts, wbTarget, wbSnapshot.cliStatus, wbSnapshot.cnStatus, wbSnapshot.aiStatus]
  );
  const recommendedWb = useMemo(
    () =>
      wbVariantAccounts.find((acc) => {
        if (activeWb && acc.id === activeWb.id) return false;
        const credit = wbSnapshot.creditsById[acc.id];
        return !credit || !credit.ok || (credit.totalRemaining ?? 0) > 0;
      }) ?? null,
    [wbVariantAccounts, activeWb, wbSnapshot.creditsById]
  );

  const runRefresh = async (key: string, fn: () => Promise<unknown>) => {
    setBusyKey(key);
    try {
      await fn();
    } finally {
      setBusyKey(null);
    }
  };

  const renderPlanBadge = (plan: string | null | undefined) => {
    const trimmed = plan?.trim();
    if (!trimmed) return null;
    const formatted = trimmed.charAt(0).toUpperCase() + trimmed.slice(1).toLowerCase();
    return (
      <span className="rounded bg-gray-900 px-1.5 py-0.5 text-[10px] font-semibold text-white dark:bg-gray-100 dark:text-gray-900">
        {formatted}
      </span>
    );
  };

  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
      {/* 1. Antigravity Overview Card */}
      <div className="flex flex-col rounded-2xl border border-gray-200 bg-white shadow-sm dark:border-gray-800 dark:bg-gray-900">
        <div className="flex items-center justify-between gap-2 border-b border-gray-100 px-4 py-3 dark:border-gray-800">
          <div className="flex items-center gap-2">
            <span className="flex h-6 w-6 items-center justify-center rounded-lg bg-gray-900 text-xs font-bold text-white dark:bg-gray-100 dark:text-gray-900">
              A
            </span>
            <h2 className="text-sm font-semibold text-gray-900 dark:text-gray-100">Antigravity</h2>
            <span className="rounded-md bg-gray-100 px-1.5 py-0.5 text-[10px] font-medium text-gray-500 dark:bg-gray-800 dark:text-gray-400">
              {agAccounts.length}
            </span>
          </div>
          <div className="flex items-center gap-1.5">
            <div className="inline-flex rounded-md border border-gray-200 bg-gray-100 p-0.5 dark:border-gray-700 dark:bg-gray-800">
              {(
                [
                  { id: "antigravity", label: "AG" },
                  { id: "cli", label: "CLI" },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => void onSetAgTarget(opt.id)}
                  className={`rounded px-1.5 py-0.5 text-[10px] font-semibold transition-colors ${
                    agTarget === opt.id
                      ? "bg-white text-gray-900 shadow-sm dark:bg-gray-900 dark:text-gray-100"
                      : "text-gray-500 hover:text-gray-900 dark:text-gray-400"
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
            <button
              type="button"
              disabled={busyKey === "ag"}
              onClick={() => void runRefresh("ag", onRefreshAg)}
              className="rounded-lg border border-gray-200 px-2 py-1 text-xs text-gray-600 whitespace-nowrap shrink-0 hover:bg-gray-100 disabled:opacity-50 dark:border-gray-700 dark:text-gray-300 dark:hover:bg-gray-800"
            >
              <span className={busyKey === "ag" ? "inline-block animate-spin" : ""}>↻</span> 刷新
            </button>
          </div>
        </div>

        <div className="grid flex-1 grid-cols-1 divide-y divide-gray-100 sm:grid-cols-2 sm:divide-x sm:divide-y-0 dark:divide-gray-800">
          {/* Active */}
          <div className="p-3.5">
            <p className="mb-2 text-[11px] font-medium text-gray-500 dark:text-gray-400">
              ◎ 当前账户
            </p>
            {activeAg ? (
              (() => {
                const pools = extractAntigravityPoolSummary(activeAg.quotas);
                const exp = formatSubscriptionExpiryInfo(
                  subscriptionExpiries[`antigravity:${activeAg.id}`] ??
                    activeAg.subscriptionExpiresAt
                );
                return (
                  <div className="space-y-2 rounded-xl border border-gray-100 bg-gray-50/70 p-3 dark:border-gray-800 dark:bg-gray-950/40">
                    <div className="flex items-center justify-between gap-1.5">
                      <span className="truncate text-xs font-semibold text-gray-900 dark:text-gray-100">
                        {maskLabel(activeAg.email || activeAg.name, masked)}
                      </span>
                      {renderPlanBadge(activeAg.planType)}
                    </div>
                    <p className={`text-[10px] ${exp.toneClass}`}>{exp.label}</p>
                    <div className="space-y-1.5 pt-1">
                      <SlimQuotaRow
                        label="Claude / GPT (5h)"
                        pct={pools.claudeGpt5h}
                        resetAt={findQuotaReset(activeAg.quotas, "claude_gpt_5h")}
                      />
                      <SlimQuotaRow
                        label="Claude / GPT (周)"
                        pct={pools.claudeGptWeekly}
                        resetAt={findQuotaReset(activeAg.quotas, "claude_gpt_weekly")}
                      />
                      <SlimQuotaRow
                        label="Gemini (5h)"
                        pct={pools.gemini5h}
                        resetAt={findQuotaReset(activeAg.quotas, "gemini_5h")}
                      />
                      <SlimQuotaRow
                        label="Gemini (周)"
                        pct={pools.geminiWeekly}
                        resetAt={findQuotaReset(activeAg.quotas, "gemini_weekly")}
                      />
                    </div>
                  </div>
                );
              })()
            ) : (
              <div className="flex h-36 items-center justify-center rounded-xl bg-gray-50 text-xs text-gray-400 dark:bg-gray-950/40 dark:text-gray-500">
                无账号
              </div>
            )}
          </div>

          {/* Recommended */}
          <div className="p-3.5">
            <p className="mb-2 text-[11px] font-medium text-gray-500 dark:text-gray-400">
              ✦ 推荐账号
            </p>
            {recommendedAg ? (
              (() => {
                const pools = extractAntigravityPoolSummary(recommendedAg.quotas);
                const exp = formatSubscriptionExpiryInfo(
                  subscriptionExpiries[`antigravity:${recommendedAg.id}`] ??
                    recommendedAg.subscriptionExpiresAt
                );
                return (
                  <div className="flex h-full flex-col justify-between space-y-2 rounded-xl border border-gray-100 bg-gray-50/70 p-3 dark:border-gray-800 dark:bg-gray-950/40">
                    <div className="space-y-2">
                      <div className="flex items-center justify-between gap-1.5">
                        <span className="truncate text-xs font-semibold text-gray-900 dark:text-gray-100">
                          {maskLabel(recommendedAg.email || recommendedAg.name, masked)}
                        </span>
                        {renderPlanBadge(recommendedAg.planType)}
                      </div>
                      <p className={`text-[10px] ${exp.toneClass}`}>{exp.label}</p>
                      <div className="space-y-1.5 pt-1">
                        <SlimQuotaRow
                          label="Claude / GPT (5h)"
                          pct={pools.claudeGpt5h}
                          resetAt={findQuotaReset(recommendedAg.quotas, "claude_gpt_5h")}
                        />
                        <SlimQuotaRow
                          label="Gemini (5h)"
                          pct={pools.gemini5h}
                          resetAt={findQuotaReset(recommendedAg.quotas, "gemini_5h")}
                        />
                        <SlimQuotaRow
                          label="Gemini (周)"
                          pct={pools.geminiWeekly}
                          resetAt={findQuotaReset(recommendedAg.quotas, "gemini_weekly")}
                        />
                      </div>
                    </div>
                    <div className="flex justify-end pt-1">
                      <button
                        type="button"
                        onClick={() => onSwitchAg(recommendedAg.id)}
                        className="rounded-lg bg-gray-900 px-2.5 py-1 text-[11px] font-semibold text-white whitespace-nowrap shrink-0 hover:bg-gray-800 dark:bg-gray-100 dark:text-gray-900"
                      >
                        ▷ 切换
                      </button>
                    </div>
                  </div>
                );
              })()
            ) : (
              <div className="flex h-36 items-center justify-center rounded-xl bg-gray-50 text-xs text-gray-400 dark:bg-gray-950/40 dark:text-gray-500">
                暂无更好推荐
              </div>
            )}
          </div>
        </div>

        <div className="border-t border-gray-100 p-2.5 dark:border-gray-800">
          <button
            type="button"
            onClick={() => onNavigate("antigravity")}
            className="w-full rounded-xl bg-gray-100 py-2 text-xs font-semibold text-gray-800 transition-colors hover:bg-gray-200 dark:bg-gray-800 dark:text-gray-100 dark:hover:bg-gray-700"
          >
            查看所有账号
          </button>
        </div>
      </div>

      {/* 2. Codex Overview Card */}
      <div className="flex flex-col rounded-2xl border border-gray-200 bg-white shadow-sm dark:border-gray-800 dark:bg-gray-900">
        <div className="flex items-center justify-between gap-2 border-b border-gray-100 px-4 py-3 dark:border-gray-800">
          <div className="flex items-center gap-2">
            <span className="flex h-6 w-6 items-center justify-center rounded-lg bg-gray-900 text-xs font-bold text-white dark:bg-gray-100 dark:text-gray-900">
              C
            </span>
            <h2 className="text-sm font-semibold text-gray-900 dark:text-gray-100">Codex</h2>
            <span className="rounded-md bg-gray-100 px-1.5 py-0.5 text-[10px] font-medium text-gray-500 dark:bg-gray-800 dark:text-gray-400">
              {codexAccounts.length}
            </span>
          </div>
          <button
            type="button"
            disabled={busyKey === "codex"}
            onClick={() => void runRefresh("codex", onRefreshCodex)}
            className="rounded-lg border border-gray-200 px-2 py-1 text-xs text-gray-600 hover:bg-gray-100 disabled:opacity-50 dark:border-gray-700 dark:text-gray-300 dark:hover:bg-gray-800"
          >
            <span className={busyKey === "codex" ? "inline-block animate-spin" : ""}>↻</span> 刷新
          </button>
        </div>

        <div className="grid flex-1 grid-cols-1 divide-y divide-gray-100 sm:grid-cols-2 sm:divide-x sm:divide-y-0 dark:divide-gray-800">
          {/* Active Codex */}
          <div className="p-3.5">
            <p className="mb-2 text-[11px] font-medium text-gray-500 dark:text-gray-400">
              ◎ 当前账户
            </p>
            {activeCodex ? (
              (() => {
                const exp = formatSubscriptionExpiryInfo(activeCodex.subscriptionExpiresAt);
                return (
                  <div className="space-y-2 rounded-xl border border-gray-100 bg-gray-50/70 p-3 dark:border-gray-800 dark:bg-gray-950/40">
                    <div className="flex items-center justify-between gap-1.5">
                      <span className="truncate text-xs font-semibold text-gray-900 dark:text-gray-100">
                        {maskLabel(activeCodex.name, masked)}
                      </span>
                      {renderPlanBadge(activeCodex.planType)}
                    </div>
                    <p className={`text-[10px] ${exp.toneClass}`}>{exp.label}</p>
                    <div className="space-y-1.5 pt-1">
                      {activeCodex.quotas.length > 0 ? (
                        activeCodex.quotas.map((q) => (
                          <SlimQuotaRow
                            key={q.id}
                            label={q.label}
                            pct={q.remainingPct}
                            resetAt={q.resetAt}
                          />
                        ))
                      ) : (
                        <p className="text-[11px] text-gray-400">暂无额度数据，请刷新</p>
                      )}
                    </div>
                  </div>
                );
              })()
            ) : (
              <div className="flex h-36 items-center justify-center rounded-xl bg-gray-50 text-xs text-gray-400 dark:bg-gray-950/40 dark:text-gray-500">
                无账号
              </div>
            )}
          </div>

          {/* Recommended Codex */}
          <div className="p-3.5">
            <p className="mb-2 text-[11px] font-medium text-gray-500 dark:text-gray-400">
              ✦ 推荐账号
            </p>
            {recommendedCodex ? (
              (() => {
                const exp = formatSubscriptionExpiryInfo(recommendedCodex.subscriptionExpiresAt);
                return (
                  <div className="flex h-full flex-col justify-between space-y-2 rounded-xl border border-gray-100 bg-gray-50/70 p-3 dark:border-gray-800 dark:bg-gray-950/40">
                    <div className="space-y-2">
                      <div className="flex items-center justify-between gap-1.5">
                        <span className="truncate text-xs font-semibold text-gray-900 dark:text-gray-100">
                          {maskLabel(recommendedCodex.name, masked)}
                        </span>
                        {renderPlanBadge(recommendedCodex.planType)}
                      </div>
                      <p className={`text-[10px] ${exp.toneClass}`}>{exp.label}</p>
                      <div className="space-y-1.5 pt-1">
                        {recommendedCodex.quotas.map((q) => (
                          <SlimQuotaRow
                            key={q.id}
                            label={q.label}
                            pct={q.remainingPct}
                            resetAt={q.resetAt}
                          />
                        ))}
                      </div>
                    </div>
                    <div className="flex justify-end pt-1">
                      <button
                        type="button"
                        onClick={() => onSwitchCodex(recommendedCodex.id)}
                        className="rounded-lg bg-gray-900 px-2.5 py-1 text-[11px] font-semibold text-white whitespace-nowrap shrink-0 hover:bg-gray-800 dark:bg-gray-100 dark:text-gray-900"
                      >
                        ▷ 切换
                      </button>
                    </div>
                  </div>
                );
              })()
            ) : (
              <div className="flex h-36 items-center justify-center rounded-xl bg-gray-50 text-xs text-gray-400 dark:bg-gray-950/40 dark:text-gray-500">
                暂无更好推荐
              </div>
            )}
          </div>
        </div>

        <div className="border-t border-gray-100 p-2.5 dark:border-gray-800">
          <button
            type="button"
            onClick={() => onNavigate("codex")}
            className="w-full rounded-xl bg-gray-100 py-2 text-xs font-semibold text-gray-800 transition-colors hover:bg-gray-200 dark:bg-gray-800 dark:text-gray-100 dark:hover:bg-gray-700"
          >
            查看所有账号
          </button>
        </div>
      </div>

      {/* 3. WorkBuddy Overview Card */}
      <div className="flex flex-col rounded-2xl border border-gray-200 bg-white shadow-sm dark:border-gray-800 dark:bg-gray-900">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-gray-100 px-4 py-3 dark:border-gray-800">
          <div className="flex items-center gap-2">
            <span className="flex h-6 w-6 items-center justify-center rounded-lg bg-gray-900 text-xs font-bold text-white dark:bg-gray-100 dark:text-gray-900">
              W
            </span>
            <h2 className="text-sm font-semibold text-gray-900 dark:text-gray-100">WorkBuddy</h2>
            <span className="rounded-md bg-gray-100 px-1.5 py-0.5 text-[10px] font-medium text-gray-500 dark:bg-gray-800 dark:text-gray-400">
              {wbVariantAccounts.length}
            </span>
          </div>
          <div className="flex items-center gap-1.5">
            <div className="inline-flex rounded-md border border-gray-200 bg-gray-100 p-0.5 dark:border-gray-700 dark:bg-gray-800">
              {(
                [
                  { id: "cn", label: "国内" },
                  { id: "ai", label: "国际" },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => onSetWbVariant(opt.id)}
                  className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                    wbVariant === opt.id
                      ? "bg-white text-gray-900 shadow-sm dark:bg-gray-900 dark:text-gray-100"
                      : "text-gray-500 dark:text-gray-400"
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
            <div className="inline-flex rounded-md border border-gray-200 bg-gray-100 p-0.5 dark:border-gray-700 dark:bg-gray-800">
              {(
                [
                  { id: "workbuddy", label: "桌面" },
                  { id: "cli", label: "CLI" },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => onSetWbTarget(opt.id)}
                  className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                    wbTarget === opt.id
                      ? "bg-white text-gray-900 shadow-sm dark:bg-gray-900 dark:text-gray-100"
                      : "text-gray-500 dark:text-gray-400"
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
            <button
              type="button"
              disabled={busyKey === "wb"}
              onClick={() => void runRefresh("wb", onRefreshWb)}
              className="rounded-lg border border-gray-200 px-2 py-1 text-xs text-gray-600 whitespace-nowrap shrink-0 hover:bg-gray-100 disabled:opacity-50 dark:border-gray-700 dark:text-gray-300 dark:hover:bg-gray-800"
            >
              <span className={busyKey === "wb" ? "inline-block animate-spin" : ""}>↻</span> 刷新
            </button>
          </div>
        </div>

        <div className="grid flex-1 grid-cols-1 divide-y divide-gray-100 sm:grid-cols-2 sm:divide-x sm:divide-y-0 dark:divide-gray-800">
          {[
            { title: "◎ 当前账户", acc: activeWb, isRec: false },
            { title: "✦ 推荐账号", acc: recommendedWb, isRec: true },
          ].map(({ title, acc, isRec }) => {
            const credit = acc ? wbSnapshot.creditsById[acc.id] : undefined;
            const soon = isExpiringWithin7Days(credit);
            const customExp = acc ? subscriptionExpiries[`workbuddy:${acc.id}`] : null;
            const subInfo = customExp ? formatSubscriptionExpiryInfo(customExp) : null;
            return (
              <div key={title} className="p-3.5">
                <p className="mb-2 text-[11px] font-medium text-gray-500 dark:text-gray-400">
                  {title}
                </p>
                {acc ? (
                  <div className="flex h-full flex-col justify-between space-y-2 rounded-xl border border-gray-100 bg-gray-50/70 p-3 dark:border-gray-800 dark:bg-gray-950/40">
                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between gap-1.5">
                        <span className="truncate text-xs font-semibold text-gray-900 dark:text-gray-100">
                          {maskLabel(getWorkBuddyAccountLabel(acc), masked)}
                        </span>
                        <span className="rounded bg-gray-200 px-1.5 py-0.5 text-[10px] font-medium text-gray-700 dark:bg-gray-800 dark:text-gray-200">
                          {wbVariant === "cn" ? "国内版" : "国际版"}
                        </span>
                      </div>
                      <p
                        className={`text-[10px] ${
                          subInfo
                            ? subInfo.toneClass
                            : soon
                              ? "text-amber-600 dark:text-amber-400"
                              : "text-gray-500 dark:text-gray-400"
                        }`}
                      >
                        {subInfo
                          ? subInfo.label
                          : credit?.soonestExpireAt
                            ? `最早到期 ${formatExpiryDate(credit.soonestExpireAt)} (${formatExpiryCountdown(credit.soonestExpireAt) ?? ""})`
                            : "订阅有效期未设置"}
                      </p>
                      <div className="pt-1">
                        <div className="flex items-center justify-between text-[11px]">
                          <span className="text-gray-600 dark:text-gray-300">可用积分</span>
                          <span className="font-semibold tabular-nums text-gray-900 dark:text-gray-100">
                            {credit?.ok ? formatCredits(credit.totalRemaining) : "--"}
                          </span>
                        </div>
                        {soon && (
                          <p className="mt-1 text-[10px] font-medium text-amber-700 dark:text-amber-300">
                            ⚠ 7天内临期：{formatCredits(getExpiringSoonCredits(credit))} 积分
                          </p>
                        )}
                      </div>
                    </div>
                    {isRec && (
                      <div className="flex justify-end pt-1">
                        <button
                          type="button"
                          onClick={() => void onSwitchWb(acc.id, wbTarget)}
                          className="rounded-lg bg-gray-900 px-2.5 py-1 text-[11px] font-semibold text-white whitespace-nowrap shrink-0 hover:bg-gray-800 dark:bg-gray-100 dark:text-gray-900"
                        >
                          ▷ 切换{wbTarget === "cli" ? " CLI" : ""}
                        </button>
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="flex h-36 items-center justify-center rounded-xl bg-gray-50 text-xs text-gray-400 dark:bg-gray-950/40 dark:text-gray-500">
                    {isRec ? "暂无更好推荐" : "无账号"}
                  </div>
                )}
              </div>
            );
          })}
        </div>

        <div className="border-t border-gray-100 p-2.5 dark:border-gray-800">
          <button
            type="button"
            onClick={() => onNavigate("workbuddy")}
            className="w-full rounded-xl bg-gray-100 py-2 text-xs font-semibold text-gray-800 transition-colors hover:bg-gray-200 dark:bg-gray-800 dark:text-gray-100 dark:hover:bg-gray-700"
          >
            查看所有账号
          </button>
        </div>
      </div>

      {/* 4. GitHub Copilot Card */}
      {(() => {
        const activeCp = copilotAccounts.find((a) => a.isActive) ?? copilotAccounts[0] ?? null;
        const recCp =
          copilotAccounts
            .filter((a) => !a.isActive && a.status !== "forbidden" && a.status !== "expired")
            .sort((a, b) => (b.bottleneckPct ?? -1) - (a.bottleneckPct ?? -1))[0] ?? null;
        return (
          <div className="flex flex-col rounded-2xl border border-gray-200 bg-white shadow-sm dark:border-gray-800 dark:bg-gray-900">
            <div className="flex items-center justify-between gap-2 border-b border-gray-100 px-4 py-3 dark:border-gray-800">
              <div className="flex items-center gap-2">
                <span className="flex h-6 w-6 items-center justify-center rounded-lg bg-gray-900 text-xs font-bold text-white dark:bg-gray-100 dark:text-gray-900">
                  G
                </span>
                <h2 className="text-sm font-semibold text-gray-900 dark:text-gray-100">
                  GitHub Copilot
                </h2>
                <span className="text-[11px] text-gray-400 dark:text-gray-500">
                  ({copilotAccounts.length})
                </span>
              </div>
              <button
                type="button"
                disabled={busyKey === "copilot"}
                onClick={() => void runRefresh("copilot", onRefreshCopilot)}
                className="rounded-lg border border-gray-200 px-2 py-1 text-xs text-gray-600 whitespace-nowrap shrink-0 hover:bg-gray-100 disabled:opacity-50 dark:border-gray-700 dark:text-gray-300 dark:hover:bg-gray-800"
              >
                <span className={busyKey === "copilot" ? "inline-block animate-spin" : ""}>↻</span> 刷新
              </button>
            </div>
            <div className="grid flex-1 grid-cols-1 divide-y divide-gray-100 sm:grid-cols-2 sm:divide-x sm:divide-y-0 dark:divide-gray-800">
              {[
                { title: "◎ 当前账户", acc: activeCp, isRec: false },
                { title: "✦ 推荐账号", acc: recCp, isRec: true },
              ].map(({ title, acc, isRec }) => {
                const subInfo = acc
                  ? formatSubscriptionExpiryInfo(subscriptionExpiries[`copilot:${acc.id}`] ?? null)
                  : null;
                return (
                  <div key={title} className="p-3.5">
                    <p className="mb-2 text-[11px] font-medium text-gray-500 dark:text-gray-400">
                      {title}
                    </p>
                    {acc ? (
                      <div className="flex h-full flex-col justify-between space-y-2 rounded-xl border border-gray-100 bg-gray-50/70 p-3 dark:border-gray-800 dark:bg-gray-950/40">
                        <div className="space-y-1.5">
                          <div className="flex items-center justify-between gap-1.5">
                            <span className="truncate text-xs font-semibold text-gray-900 dark:text-gray-100">
                              {maskLabel(acc.name || acc.login, masked)}
                            </span>
                            {acc.planType && (
                              <span className="rounded bg-gray-200 px-1.5 py-0.5 text-[10px] font-medium uppercase text-gray-700 dark:bg-gray-800 dark:text-gray-200">
                                {acc.planType.replace(/^individual_/, "")}
                              </span>
                            )}
                          </div>
                          {subInfo && (
                            <p className={`text-[10px] ${subInfo.toneClass}`}>{subInfo.label}</p>
                          )}
                          <div className="space-y-1.5 pt-1">
                            {acc.quotas.length > 0 ? (
                              acc.quotas.slice(0, 2).map((q) => (
                                <SlimQuotaRow
                                  key={q.id}
                                  label={q.label}
                                  pct={q.remainingPct}
                                  resetAt={q.resetAt}
                                />
                              ))
                            ) : (
                              <p className="text-[11px] text-gray-400 dark:text-gray-500">
                                暂无额度快照
                              </p>
                            )}
                          </div>
                        </div>
                        {isRec && (
                          <div className="flex justify-end pt-1">
                            <button
                              type="button"
                              onClick={() => void onSwitchCopilot(acc.id)}
                              className="rounded-lg bg-gray-900 px-2.5 py-1 text-[11px] font-semibold text-white whitespace-nowrap shrink-0 hover:bg-gray-800 dark:bg-gray-100 dark:text-gray-900"
                            >
                              ▷ 切换
                            </button>
                          </div>
                        )}
                      </div>
                    ) : (
                      <div className="flex h-36 items-center justify-center rounded-xl bg-gray-50 text-xs text-gray-400 dark:bg-gray-950/40 dark:text-gray-500">
                        {isRec ? "暂无更好推荐" : "无账号"}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
            <div className="border-t border-gray-100 p-2.5 dark:border-gray-800">
              <button
                type="button"
                onClick={() => onNavigate("copilot")}
                className="w-full rounded-xl bg-gray-100 py-2 text-xs font-semibold text-gray-800 transition-colors hover:bg-gray-200 dark:bg-gray-800 dark:text-gray-100 dark:hover:bg-gray-700"
              >
                查看所有账号
              </button>
            </div>
          </div>
        );
      })()}

      {/* 5. Cursor Card */}
      {(() => {
        const activeCur = cursorAccounts.find((a) => a.isActive) ?? cursorAccounts[0] ?? null;
        const recCur =
          cursorAccounts
            .filter((a) => !a.isActive && a.status !== "forbidden" && a.status !== "expired")
            .sort((a, b) => (b.bottleneckPct ?? -1) - (a.bottleneckPct ?? -1))[0] ?? null;
        return (
          <div className="flex flex-col rounded-2xl border border-gray-200 bg-white shadow-sm dark:border-gray-800 dark:bg-gray-900">
            <div className="flex items-center justify-between gap-2 border-b border-gray-100 px-4 py-3 dark:border-gray-800">
              <div className="flex items-center gap-2">
                <span className="flex h-6 w-6 items-center justify-center rounded-lg bg-gray-900 text-xs font-bold text-white dark:bg-gray-100 dark:text-gray-900">
                  C
                </span>
                <h2 className="text-sm font-semibold text-gray-900 dark:text-gray-100">
                  Cursor
                </h2>
                <span className="text-[11px] text-gray-400 dark:text-gray-500">
                  ({cursorAccounts.length})
                </span>
              </div>
              <button
                type="button"
                disabled={busyKey === "cursor"}
                onClick={() => void runRefresh("cursor", onRefreshCursor)}
                className="rounded-lg border border-gray-200 px-2 py-1 text-xs text-gray-600 whitespace-nowrap shrink-0 hover:bg-gray-100 disabled:opacity-50 dark:border-gray-700 dark:text-gray-300 dark:hover:bg-gray-800"
              >
                <span className={busyKey === "cursor" ? "inline-block animate-spin" : ""}>↻</span> 刷新
              </button>
            </div>
            <div className="grid flex-1 grid-cols-1 divide-y divide-gray-100 sm:grid-cols-2 sm:divide-x sm:divide-y-0 dark:divide-gray-800">
              {[
                { title: "◎ 当前账户", acc: activeCur, isRec: false },
                { title: "✦ 推荐账号", acc: recCur, isRec: true },
              ].map(({ title, acc, isRec }) => {
                const subInfo = acc
                  ? formatSubscriptionExpiryInfo(subscriptionExpiries[`cursor:${acc.id}`] ?? null)
                  : null;
                return (
                  <div key={title} className="p-3.5">
                    <p className="mb-2 text-[11px] font-medium text-gray-500 dark:text-gray-400">
                      {title}
                    </p>
                    {acc ? (
                      <div className="flex h-full flex-col justify-between space-y-2 rounded-xl border border-gray-100 bg-gray-50/70 p-3 dark:border-gray-800 dark:bg-gray-950/40">
                        <div className="space-y-1.5">
                          <div className="flex items-center justify-between gap-1.5">
                            <span className="truncate text-xs font-semibold text-gray-900 dark:text-gray-100">
                              {maskLabel(acc.name, masked)}
                            </span>
                            {acc.membershipType && (
                              <span className="rounded bg-gray-200 px-1.5 py-0.5 text-[10px] font-medium uppercase text-gray-700 dark:bg-gray-800 dark:text-gray-200">
                                {acc.membershipType}
                              </span>
                            )}
                          </div>
                          {subInfo && (
                            <p className={`text-[10px] ${subInfo.toneClass}`}>{subInfo.label}</p>
                          )}
                          <div className="space-y-1.5 pt-1">
                            {acc.quotas.length > 0 ? (
                              acc.quotas.slice(0, 2).map((q) => (
                                <SlimQuotaRow
                                  key={q.id}
                                  label={q.label}
                                  pct={q.remainingPct}
                                  resetAt={q.resetAt}
                                />
                              ))
                            ) : (
                              <p className="text-[11px] text-gray-400 dark:text-gray-500">
                                暂无额度快照
                              </p>
                            )}
                          </div>
                        </div>
                        {isRec && (
                          <div className="flex justify-end pt-1">
                            <button
                              type="button"
                              onClick={() => void onSwitchCursor(acc.id)}
                              className="rounded-lg bg-gray-900 px-2.5 py-1 text-[11px] font-semibold text-white whitespace-nowrap shrink-0 hover:bg-gray-800 dark:bg-gray-100 dark:text-gray-900"
                            >
                              ▷ 切换
                            </button>
                          </div>
                        )}
                      </div>
                    ) : (
                      <div className="flex h-36 items-center justify-center rounded-xl bg-gray-50 text-xs text-gray-400 dark:bg-gray-950/40 dark:text-gray-500">
                        {isRec ? "暂无更好推荐" : "无账号"}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
            <div className="border-t border-gray-100 p-2.5 dark:border-gray-800">
              <button
                type="button"
                onClick={() => onNavigate("cursor")}
                className="w-full rounded-xl bg-gray-100 py-2 text-xs font-semibold text-gray-800 transition-colors hover:bg-gray-200 dark:bg-gray-800 dark:text-gray-100 dark:hover:bg-gray-700"
              >
                查看所有账号
              </button>
            </div>
          </div>
        );
      })()}

      {/* 6. Local Session Token Usage Summary Card (Antigravity + Codex) */}
      <div className="flex flex-col rounded-2xl border border-gray-200 bg-white shadow-sm dark:border-gray-800 dark:bg-gray-900">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-gray-100 px-4 py-3 dark:border-gray-800">
          <div className="flex items-center gap-2">
            <span className="flex h-6 w-6 items-center justify-center rounded-lg bg-gray-900 text-xs font-bold text-white dark:bg-gray-100 dark:text-gray-900">
              T
            </span>
            <h2 className="text-sm font-semibold text-gray-900 dark:text-gray-100">
              本机会话 Token 用量
            </h2>
          </div>
          <div className="flex items-center gap-1.5">
            <div className="inline-flex rounded-md border border-gray-200 bg-gray-100 p-0.5 dark:border-gray-700 dark:bg-gray-800">
              {(
                [
                  { id: "today", label: "今日" },
                  { id: "7d", label: "7天" },
                  { id: "30d", label: "30天" },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setTokenPreset(opt.id)}
                  className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                    tokenPreset === opt.id
                      ? "bg-white text-gray-900 shadow-sm dark:bg-gray-900 dark:text-gray-100"
                      : "text-gray-500 dark:text-gray-400"
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
            <button
              type="button"
              disabled={loadingLocalUsage}
              onClick={() => void loadLocalUsage(tokenPreset)}
              className="rounded-lg border border-gray-200 px-2 py-1 text-xs text-gray-600 whitespace-nowrap shrink-0 hover:bg-gray-100 disabled:opacity-50 dark:border-gray-700 dark:text-gray-300 dark:hover:bg-gray-800"
            >
              <span className={loadingLocalUsage ? "inline-block animate-spin" : ""}>↻</span> 刷新
            </button>
          </div>
        </div>

        <div className="grid flex-1 grid-cols-1 divide-y divide-gray-100 sm:grid-cols-2 sm:divide-x sm:divide-y-0 dark:divide-gray-800">
          {/* Antigravity local DB summary */}
          <div className="p-3.5">
            <p className="mb-2 text-[11px] font-medium text-gray-500 dark:text-gray-400">
              Antigravity（~/.gemini/antigravity）
            </p>
            <div className="space-y-2 rounded-xl border border-gray-100 bg-gray-50/70 p-3 dark:border-gray-800 dark:bg-gray-950/40">
              <div className="flex items-baseline justify-between">
                <span className="text-lg font-bold tabular-nums text-gray-900 dark:text-gray-100">
                  {formatTokenCompact(agLocalUsage?.totals.totalTokens ?? 0)}
                </span>
                <span className="text-[10px] text-gray-400">
                  {agLocalUsage?.sessionCount ?? 0} 会话 · {agLocalUsage?.turnCount ?? 0} 轮
                </span>
              </div>
              <div className="grid grid-cols-2 gap-1.5 text-[11px]">
                <div className="rounded bg-white px-2 py-1 dark:bg-gray-900">
                  <span className="text-gray-400">Output</span>
                  <p className="font-semibold tabular-nums text-emerald-700 dark:text-emerald-300">
                    {formatTokenCompact(agLocalUsage?.totals.outputTokens ?? 0)}
                  </p>
                </div>
                <div className="rounded bg-white px-2 py-1 dark:bg-gray-900">
                  <span className="text-gray-400">Thinking</span>
                  <p className="font-semibold tabular-nums text-amber-700 dark:text-amber-300">
                    {formatTokenCompact(agLocalUsage?.totals.thinkingTokens ?? 0)}
                  </p>
                </div>
              </div>
              <p className="truncate text-[10px] text-gray-500 dark:text-gray-400">
                Input {formatTokenCompact(agLocalUsage?.totals.inputTokens ?? 0)} · Cache{" "}
                {formatTokenCompact(agLocalUsage?.totals.cacheReadTokens ?? 0)}
              </p>
            </div>
          </div>

          {/* Codex local JSONL summary */}
          <div className="p-3.5">
            <p className="mb-2 text-[11px] font-medium text-gray-500 dark:text-gray-400">
              Codex（~/.codex/sessions）
            </p>
            <div className="space-y-2 rounded-xl border border-gray-100 bg-gray-50/70 p-3 dark:border-gray-800 dark:bg-gray-950/40">
              <div className="flex items-baseline justify-between">
                <span className="text-lg font-bold tabular-nums text-gray-900 dark:text-gray-100">
                  {formatTokenCompact(codexLocalUsage?.totals.totalTokens ?? 0)}
                </span>
                <span className="text-[10px] text-gray-400">
                  {codexLocalUsage?.sessionCount ?? 0} 会话 · {codexLocalUsage?.turnCount ?? 0} 轮
                </span>
              </div>
              <div className="grid grid-cols-2 gap-1.5 text-[11px]">
                <div className="rounded bg-white px-2 py-1 dark:bg-gray-900">
                  <span className="text-gray-400">Output</span>
                  <p className="font-semibold tabular-nums text-emerald-700 dark:text-emerald-300">
                    {formatTokenCompact(codexLocalUsage?.totals.outputTokens ?? 0)}
                  </p>
                </div>
                <div className="rounded bg-white px-2 py-1 dark:bg-gray-900">
                  <span className="text-gray-400">缓存读</span>
                  <p className="font-semibold tabular-nums text-gray-700 dark:text-gray-200">
                    {formatTokenCompact(codexLocalUsage?.totals.cacheReadTokens ?? 0)}
                  </p>
                </div>
              </div>
              <p className="truncate text-[10px] text-gray-500 dark:text-gray-400">
                Input {formatTokenCompact(codexLocalUsage?.totals.inputTokens ?? 0)} · Reasoning{" "}
                {formatTokenCompact(codexLocalUsage?.totals.thinkingTokens ?? 0)}
              </p>
            </div>
          </div>
        </div>

        <div className="grid grid-cols-2 gap-2 border-t border-gray-100 p-2.5 dark:border-gray-800">
          <button
            type="button"
            onClick={() => onNavigate("antigravity")}
            className="rounded-xl bg-gray-100 py-2 text-xs font-semibold text-gray-800 transition-colors hover:bg-gray-200 dark:bg-gray-800 dark:text-gray-100 dark:hover:bg-gray-700"
          >
            Antigravity 用量明细
          </button>
          <button
            type="button"
            onClick={() => onNavigate("codex")}
            className="rounded-xl bg-gray-100 py-2 text-xs font-semibold text-gray-800 transition-colors hover:bg-gray-200 dark:bg-gray-800 dark:text-gray-100 dark:hover:bg-gray-700"
          >
            Codex 用量明细
          </button>
        </div>
      </div>
    </div>
  );
}
