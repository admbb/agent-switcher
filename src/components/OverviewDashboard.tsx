import { compactAccountLabel } from "../lib/accountLabel";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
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
  isCliActiveAccount,
  isDesktopActiveAccount,
  isExpiringWithin7Days,
  normalizeWorkBuddyVariant,
  sortWorkBuddyAccounts,
} from "../lib/workbuddy";
import { formatSubscriptionExpiryInfo } from "./SubscriptionExpiryBadge";
import { formatTokenCompact } from "./LocalTokenUsagePanel";
import {
  combineLocalTokenUsage,
  formatCombinedInclusionLabel,
} from "../lib/localTokenUsageSummary";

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
  if (text.length <= 4) return "***";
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

const platformCardClass =
  "min-w-0 flex flex-col rounded-2xl border border-gray-200 bg-white shadow-sm dark:border-gray-800 dark:bg-gray-900";

function TokenChart({ ag, codex, preset, mode }: {
  ag: LocalTokenUsageReport | null;
  codex: LocalTokenUsageReport | null;
  preset: LocalUsagePreset;
  mode: "stacked" | "grouped";
}) {
  const series = [
    { id: "antigravity", label: "Antigravity", color: "bg-indigo-500", report: ag },
    { id: "codex", label: "Codex", color: "bg-emerald-500", report: codex },
  ];
  const combined = combineLocalTokenUsage(series);
  const end = ag?.rangeEnd ?? codex?.rangeEnd;
  if (!end || !combined.hasData) {
    return <p className="p-4 text-center text-xs text-gray-500">暂无本机会话数据</p>;
  }
  const count = preset === "30d" ? 30 : preset === "7d" ? 7 : 1;
  const days = Array.from({ length: count }, (_, index) => {
    const day = new Date(end + "T00:00:00Z");
    day.setUTCDate(day.getUTCDate() - count + 1 + index);
    const date = day.toISOString().slice(0, 10);
    const values = series.map(({ report }) => !report ? null : count === 1
      ? report.totals.totalTokens
      : report.daily.find(point => point.date === date)?.totals.totalTokens ?? 0);
    const total = values.reduce<number>((sum, value) => sum + (value ?? 0), 0);
    return { date, values, total };
  });
  const peak = Math.max(
    0,
    ...days.map(day => mode === "stacked" ? day.total : Math.max(0, ...day.values.map(value => value ?? 0)))
  );
  return (
    <figure className="min-w-0 px-4 pt-3 text-xs tabular-nums">
      <figcaption className="mb-3 flex flex-wrap items-center gap-x-5 gap-y-1">
        <strong>{count === 1 ? "今日用量" : "每日用量"}</strong>
        <span className="flex items-center gap-1.5 rounded-md bg-gray-100 px-2 py-0.5 font-semibold text-gray-900 dark:bg-gray-800 dark:text-gray-100">
          合计
          <b title={combined.totals.totalTokens.toLocaleString()}>{formatTokenCompact(combined.totals.totalTokens)}</b>
        </span>
        {series.map(({ label, color, report }) => (
          <span key={label} className="flex items-center gap-1.5">
            <span className={`size-2 rounded-sm ${color}`} />{label}
            <b title={report?.totals.totalTokens.toLocaleString()}>{report ? formatTokenCompact(report.totals.totalTokens) : "不可用"}</b>
          </span>
        ))}
      </figcaption>
      {peak === 0 ? <p className="py-4 text-center text-gray-500">所选时段暂无用量</p> :
        <div className="flex gap-2">
          <div className="flex h-28 flex-col justify-between text-right text-[10px] text-gray-500 dark:text-gray-400">
            <span>{formatTokenCompact(peak)}</span><span>{formatTokenCompact(peak / 2)}</span><span>0</span>
          </div>
          <div className="relative flex flex-1">
            {[0, 56, 112].map(top => <div key={top} style={{ top }} className="absolute inset-x-0 border-t border-gray-100 dark:border-gray-800" />)}
            {days.map(({ date, values, total }, i) => {
              const text = [
                date,
                "合计 " + total.toLocaleString(),
                ...series.map(({ label }, j) =>
                  label + " " + (values[j]?.toLocaleString() ?? "不可用")),
              ].join(" · ");
              return (
                <div key={date} role="img" aria-label={text} title={text}
                  className="relative min-w-0 flex-1 hover:bg-gray-100/60 dark:hover:bg-gray-800/60">
                  {mode === "stacked" ? (
                    <div className="flex h-28 items-end justify-center">
                      <div
                        className="flex w-[70%] max-w-14 flex-col-reverse overflow-hidden rounded-t-sm"
                        style={{ height: (total / peak * 100) + "%", minHeight: total > 0 ? 1 : 0 }}
                      >
                        {series.map(({ label, color }, j) => {
                          const value = values[j] ?? 0;
                          if (value <= 0 || total <= 0) return null;
                          return (
                            <div
                              key={label}
                              className={`w-full ${color}`}
                              style={{ height: (value / total * 100) + "%" }}
                            />
                          );
                        })}
                      </div>
                    </div>
                  ) : (
                    <div className="flex h-28 items-end justify-center gap-[4%]">
                      {series.map(({ label, color }, j) => (
                        <div key={label} className={`w-[35%] max-w-12 rounded-t-sm ${color}`}
                          style={{ height: ((values[j] ?? 0) / peak * 100) + "%", minHeight: values[j] ? 1 : 0 }} />
                      ))}
                    </div>
                  )}
                  <div className="mt-1 h-4 text-center text-[10px] text-gray-500 dark:text-gray-400">
                    {count < 30 ? date.slice(5) : (i % 5 === 0 || i === 29) ? date.slice(8) : ""}
                  </div>
                </div>
              );
            })}
          </div>
        </div>}
    </figure>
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
  const [tokenChartMode, setTokenChartMode] = useState<"stacked" | "grouped">("stacked");
  const [agLocalUsage, setAgLocalUsage] = useState<LocalTokenUsageReport | null>(null);
  const [codexLocalUsage, setCodexLocalUsage] = useState<LocalTokenUsageReport | null>(null);
  const [loadingLocalUsage, setLoadingLocalUsage] = useState(false);

  const combinedLocalUsage = useMemo(
    () =>
      combineLocalTokenUsage([
        { id: "antigravity", label: "Antigravity", report: agLocalUsage },
        { id: "codex", label: "Codex", report: codexLocalUsage },
      ]),
    [agLocalUsage, codexLocalUsage]
  );

  const usageRequest = useRef(0);
  const loadLocalUsage = useCallback(async (preset: LocalUsagePreset) => {
    const request = ++usageRequest.current;
    setLoadingLocalUsage(true);
    const [ag, codex] = await Promise.allSettled([
      invokeBackend<LocalTokenUsageReport>("get_antigravity_local_token_usage", { preset }),
      invokeBackend<LocalTokenUsageReport>("get_codex_local_token_usage", { preset }),
    ]);
    if (usageRequest.current !== request) return;
    setAgLocalUsage(ag.status === "fulfilled" && ag.value?.available ? ag.value : null);
    setCodexLocalUsage(codex.status === "fulfilled" && codex.value?.available ? codex.value : null);
    setLoadingLocalUsage(false);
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
      <div className={platformCardClass}>
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-gray-100 px-4 py-3 dark:border-gray-800">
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
          <div className="flex min-w-0 flex-col p-3.5">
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
                      <span className="min-w-0 [overflow-wrap:anywhere] text-xs font-semibold text-gray-900 dark:text-gray-100">
                        {maskLabel(compactAccountLabel(activeAg), masked)}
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
          <div className="flex min-w-0 flex-col p-3.5">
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
                  <div className="flex flex-1 flex-col justify-between space-y-2 rounded-xl border border-gray-100 bg-gray-50/70 p-3 dark:border-gray-800 dark:bg-gray-950/40">
                    <div className="space-y-2">
                      <div className="flex items-center justify-between gap-1.5">
                        <span className="min-w-0 [overflow-wrap:anywhere] text-xs font-semibold text-gray-900 dark:text-gray-100">
                          {maskLabel(compactAccountLabel(recommendedAg), masked)}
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
      <div className={platformCardClass}>
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-gray-100 px-4 py-3 dark:border-gray-800">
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
          <div className="flex min-w-0 flex-col p-3.5">
            <p className="mb-2 text-[11px] font-medium text-gray-500 dark:text-gray-400">
              ◎ 当前账户
            </p>
            {activeCodex ? (
              (() => {
                const exp = formatSubscriptionExpiryInfo(activeCodex.subscriptionExpiresAt);
                return (
                  <div className="space-y-2 rounded-xl border border-gray-100 bg-gray-50/70 p-3 dark:border-gray-800 dark:bg-gray-950/40">
                    <div className="flex items-center justify-between gap-1.5">
                      <span className="min-w-0 [overflow-wrap:anywhere] text-xs font-semibold text-gray-900 dark:text-gray-100">
                        {maskLabel(compactAccountLabel(activeCodex), masked)}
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
          <div className="flex min-w-0 flex-col p-3.5">
            <p className="mb-2 text-[11px] font-medium text-gray-500 dark:text-gray-400">
              ✦ 推荐账号
            </p>
            {recommendedCodex ? (
              (() => {
                const exp = formatSubscriptionExpiryInfo(recommendedCodex.subscriptionExpiresAt);
                return (
                  <div className="flex flex-1 flex-col justify-between space-y-2 rounded-xl border border-gray-100 bg-gray-50/70 p-3 dark:border-gray-800 dark:bg-gray-950/40">
                    <div className="space-y-2">
                      <div className="flex items-center justify-between gap-1.5">
                        <span className="min-w-0 [overflow-wrap:anywhere] text-xs font-semibold text-gray-900 dark:text-gray-100">
                          {maskLabel(compactAccountLabel(recommendedCodex), masked)}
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
      <div className={platformCardClass}>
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
              <div key={title} className="flex min-w-0 flex-col p-3.5">
                <p className="mb-2 text-[11px] font-medium text-gray-500 dark:text-gray-400">
                  {title}
                </p>
                {acc ? (
                  <div className="flex flex-1 flex-col justify-between space-y-2 rounded-xl border border-gray-100 bg-gray-50/70 p-3 dark:border-gray-800 dark:bg-gray-950/40">
                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between gap-1.5">
                        <span className="min-w-0 [overflow-wrap:anywhere] text-xs font-semibold text-gray-900 dark:text-gray-100">
                          {maskLabel(compactAccountLabel(acc), masked)}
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
          <div className={platformCardClass}>
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-gray-100 px-4 py-3 dark:border-gray-800">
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
                  <div key={title} className="flex min-w-0 flex-col p-3.5">
                    <p className="mb-2 text-[11px] font-medium text-gray-500 dark:text-gray-400">
                      {title}
                    </p>
                    {acc ? (
                      <div className="flex flex-1 flex-col justify-between space-y-2 rounded-xl border border-gray-100 bg-gray-50/70 p-3 dark:border-gray-800 dark:bg-gray-950/40">
                        <div className="space-y-1.5">
                          <div className="flex items-center justify-between gap-1.5">
                            <span className="min-w-0 [overflow-wrap:anywhere] text-xs font-semibold text-gray-900 dark:text-gray-100">
                              {maskLabel(compactAccountLabel(acc), masked)}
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
          <div className={platformCardClass}>
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-gray-100 px-4 py-3 dark:border-gray-800">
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
                  <div key={title} className="flex min-w-0 flex-col p-3.5">
                    <p className="mb-2 text-[11px] font-medium text-gray-500 dark:text-gray-400">
                      {title}
                    </p>
                    {acc ? (
                      <div className="flex flex-1 flex-col justify-between space-y-2 rounded-xl border border-gray-100 bg-gray-50/70 p-3 dark:border-gray-800 dark:bg-gray-950/40">
                        <div className="space-y-1.5">
                          <div className="flex items-center justify-between gap-1.5">
                            <span className="min-w-0 [overflow-wrap:anywhere] text-xs font-semibold text-gray-900 dark:text-gray-100">
                              {maskLabel(compactAccountLabel(acc), masked)}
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
      <div className="min-w-0 flex flex-col rounded-2xl border border-gray-200 bg-white shadow-sm dark:border-gray-800 dark:bg-gray-900 col-span-full">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-gray-100 px-4 py-3 dark:border-gray-800">
          <div className="flex items-center gap-2">
            <span className="flex h-6 w-6 items-center justify-center rounded-lg bg-gray-900 text-xs font-bold text-white dark:bg-gray-100 dark:text-gray-900">
              T
            </span>
            <h2 className="text-sm font-semibold text-gray-900 dark:text-gray-100">
              本机会话 Token 用量
            </h2>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <div className="inline-flex rounded-md border border-gray-200 bg-gray-100 p-0.5 dark:border-gray-700 dark:bg-gray-800">
              {(
                [
                  { id: "stacked", label: "堆叠汇总" },
                  { id: "grouped", label: "分项对比" },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setTokenChartMode(opt.id)}
                  className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                    tokenChartMode === opt.id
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

        {loadingLocalUsage ? (
          <p role="status" className="p-6 text-center text-xs text-gray-500">正在读取本机会话…</p>
        ) : (
          <>
            <TokenChart
              ag={agLocalUsage}
              codex={codexLocalUsage}
              preset={tokenPreset}
              mode={tokenChartMode}
            />
            {combinedLocalUsage.hasData && (
              <div className="border-t border-gray-100 px-3.5 py-3 dark:border-gray-800">
                <div className="rounded-xl border border-indigo-200/70 bg-gradient-to-r from-indigo-50/50 via-white to-emerald-50/50 p-3 dark:border-indigo-900/50 dark:from-indigo-950/20 dark:via-gray-950/40 dark:to-emerald-950/20">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-xs font-semibold text-gray-900 dark:text-gray-100">
                        合计（汇总）
                      </span>
                      <span className="rounded bg-white/90 px-1.5 py-0.5 text-[10px] font-medium text-gray-600 ring-1 ring-gray-200 dark:bg-gray-900 dark:text-gray-300 dark:ring-gray-700">
                        {formatCombinedInclusionLabel(combinedLocalUsage)}
                      </span>
                    </div>
                    <span className="text-[11px] text-gray-500 dark:text-gray-400">
                      {combinedLocalUsage.sessionCount} 会话 · {combinedLocalUsage.turnCount} 轮
                    </span>
                  </div>
                  <div className="mt-1.5 flex flex-wrap items-baseline justify-between gap-2">
                    <span
                      title={combinedLocalUsage.totals.totalTokens.toLocaleString()}
                      className="text-xl font-bold tabular-nums text-gray-900 dark:text-gray-100"
                    >
                      {formatTokenCompact(combinedLocalUsage.totals.totalTokens)}
                    </span>
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] tabular-nums text-gray-600 dark:text-gray-300">
                      {combinedLocalUsage.shares.map((share) => (
                        <span key={share.id} className="inline-flex items-center gap-1">
                          <span
                            className={`size-2 rounded-sm ${
                              share.id === "antigravity" ? "bg-indigo-500" : "bg-emerald-500"
                            }`}
                          />
                          {share.label} {share.sharePct.toFixed(1)}%
                        </span>
                      ))}
                    </div>
                  </div>
                  {combinedLocalUsage.totals.totalTokens > 0 && (
                    <div className="mt-2 flex h-2 w-full overflow-hidden rounded-full bg-gray-200/80 dark:bg-gray-800">
                      {combinedLocalUsage.shares.map((share) => (
                        <div
                          key={share.id}
                          title={`${share.label}: ${share.totalTokens.toLocaleString()} (${share.sharePct.toFixed(1)}%)`}
                          className={`h-full ${
                            share.id === "antigravity" ? "bg-indigo-500" : "bg-emerald-500"
                          }`}
                          style={{ width: `${share.sharePct}%` }}
                        />
                      ))}
                    </div>
                  )}
                  <dl className="mt-2.5 grid grid-cols-2 gap-2 text-xs sm:grid-cols-5">
                    {([
                      ["输入", combinedLocalUsage.totals.inputTokens],
                      ["输出", combinedLocalUsage.totals.outputTokens],
                      ["缓存读取", combinedLocalUsage.totals.cacheReadTokens],
                      ["缓存写入", combinedLocalUsage.totals.cacheWriteTokens],
                      ["推理", combinedLocalUsage.totals.thinkingTokens],
                    ] as const).map(([label, value]) => (
                      <div key={label}>
                        <dt className="text-gray-500 dark:text-gray-400">{label}</dt>
                        <dd
                          title={value.toLocaleString()}
                          className="mt-0.5 font-semibold tabular-nums text-gray-900 dark:text-gray-100"
                        >
                          {formatTokenCompact(value)}
                        </dd>
                      </div>
                    ))}
                  </dl>
                </div>
              </div>
            )}
            <div className="grid flex-1 divide-y divide-gray-100 border-t border-gray-100 sm:grid-cols-2 sm:divide-x sm:divide-y-0 dark:divide-gray-800 dark:border-gray-800">
              {[
                { name: "Antigravity", path: "~/.gemini/antigravity", report: agLocalUsage },
                { name: "Codex", path: "~/.codex/sessions", report: codexLocalUsage },
              ].map(({ name, path, report }) => (
                <div key={name} className="min-w-0 p-3.5">
                  <p className="mb-2 text-[11px] font-medium text-gray-500 dark:text-gray-400">
                    {name}（{path}）
                  </p>
                  {!report ? <p className="text-xs text-gray-500">本机数据不可用</p> : (
                    <div className="rounded-xl border border-gray-100 bg-gray-50/70 p-3 dark:border-gray-800 dark:bg-gray-950/40">
                      <div className="flex flex-wrap items-baseline justify-between gap-1">
                        <span className="text-lg font-bold tabular-nums">{formatTokenCompact(report.totals.totalTokens)}</span>
                        <span className="text-[11px] text-gray-500 dark:text-gray-400">
                          {report.sessionCount} 会话 · {report.turnCount} 轮
                        </span>
                      </div>
                      <dl className="mt-2 grid grid-cols-2 gap-2 text-xs lg:grid-cols-4">
                        {([
                          ["输入", report.totals.inputTokens],
                          ["输出", report.totals.outputTokens],
                          ["缓存读取", report.totals.cacheReadTokens],
                          ["推理", report.totals.thinkingTokens],
                        ] as const).map(([label, value]) => (
                          <div key={label}>
                            <dt className="text-gray-500 dark:text-gray-400">{label}</dt>
                            <dd title={value.toLocaleString()} className="mt-1 font-semibold tabular-nums">
                              {formatTokenCompact(value)}
                            </dd>
                          </div>
                        ))}
                      </dl>
                    </div>
                  )}
                </div>
              ))}
            </div>
          </>
        )}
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
