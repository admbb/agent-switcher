import { useMemo, useState } from "react";
import type {
  WorkBuddyAccountMeta,
  WorkBuddyCreditExpiry,
  WorkBuddyCreditStatistics,
  WorkBuddyVariant,
} from "../types/workbuddy";
import {
  filterOfficialUsageByVariant,
  formatCredits,
  getExpiringSoonCredits,
  normalizeWorkBuddyVariant,
} from "../lib/workbuddy";

type StatsTab = "overview" | "trend" | "models" | "accounts";
type VariantScope = "current" | "all";

interface WorkBuddyStatsPanelProps {
  statistics: WorkBuddyCreditStatistics | null;
  loading: boolean;
  activeVariant: WorkBuddyVariant;
  accounts: WorkBuddyAccountMeta[];
  creditsById: Record<string, WorkBuddyCreditExpiry>;
  onRefresh: () => Promise<unknown>;
}

const PAGE_SIZE = 20;

export function WorkBuddyStatsPanel({
  statistics,
  loading,
  activeVariant,
  accounts,
  creditsById,
  onRefresh,
}: WorkBuddyStatsPanelProps) {
  const [activeTab, setActiveTab] = useState<StatsTab>("overview");
  const [scope, setScope] = useState<VariantScope>("current");
  const [hoveredDate, setHoveredDate] = useState<string | null>(null);
  const [filterAccountId, setFilterAccountId] = useState<string>("all");
  const [filterModel, setFilterModel] = useState<string>("all");
  const [detailPage, setDetailPage] = useState(1);

  const variantFilter: "all" | WorkBuddyVariant = scope === "all" ? "all" : activeVariant;

  const official = useMemo(
    () =>
      filterOfficialUsageByVariant(
        statistics?.officialUsage,
        variantFilter,
        accounts
      ),
    [statistics?.officialUsage, variantFilter, accounts]
  );

  const scopedAccounts = useMemo(
    () =>
      variantFilter === "all"
        ? accounts
        : accounts.filter((a) => normalizeWorkBuddyVariant(a.variant) === variantFilter),
    [accounts, variantFilter]
  );

  const liveCreditsSummary = useMemo(() => {
    let remaining = 0;
    let capacity = 0;
    let expiringSoon = 0;
    for (const acc of scopedAccounts) {
      const c = creditsById[acc.id];
      if (c?.ok) {
        remaining += c.totalRemaining ?? 0;
        capacity += c.totalCapacity ?? 0;
        expiringSoon += getExpiringSoonCredits(c);
      }
    }
    if (remaining === 0 && capacity === 0 && statistics?.summary && scope === "all") {
      remaining = statistics.summary.currentRemaining ?? 0;
      capacity = statistics.summary.currentCapacity ?? 0;
    }
    return { remaining, capacity, expiringSoon };
  }, [scopedAccounts, creditsById, statistics?.summary, scope]);

  const totalRequests = useMemo(() => {
    if (!official) return 0;
    return official.models.reduce((sum, m) => sum + (m.requestCount ?? 0), 0);
  }, [official]);

  const total30dCredits = useMemo(() => {
    if (!official) return 0;
    return official.daily.reduce((sum, d) => sum + (d.usage ?? 0), 0);
  }, [official]);

  const dailySeries = useMemo(() => official?.daily ?? [], [official]);
  const maxDailyUsage = useMemo(
    () => Math.max(...dailySeries.map((d) => d.usage ?? 0), 1),
    [dailySeries]
  );
  const peakDay = useMemo(() => {
    if (dailySeries.length === 0) return null;
    return dailySeries.reduce(
      (best, cur) => (cur.usage > best.usage ? cur : best),
      dailySeries[0]
    );
  }, [dailySeries]);

  const hoveredPoint = useMemo(() => {
    if (!hoveredDate) return null;
    return dailySeries.find((d) => d.date === hoveredDate) ?? null;
  }, [hoveredDate, dailySeries]);

  const totalModelCredits = useMemo(
    () => (official?.models ?? []).reduce((sum, m) => sum + (m.credit ?? 0), 0),
    [official]
  );

  const uniqueModels = useMemo(() => {
    const set = new Set<string>();
    for (const row of official?.requests ?? []) {
      if (row.model) set.add(row.model);
    }
    return Array.from(set).sort();
  }, [official]);

  const filteredRequests = useMemo(() => {
    const list = official?.requests ?? [];
    return list.filter((row) => {
      if (filterAccountId !== "all" && row.accountId !== filterAccountId) return false;
      if (filterModel !== "all" && row.model !== filterModel) return false;
      return true;
    });
  }, [official, filterAccountId, filterModel]);

  const totalPages = Math.max(1, Math.ceil(filteredRequests.length / PAGE_SIZE));
  const safePage = Math.min(detailPage, totalPages);
  const pagedRequests = filteredRequests.slice(
    (safePage - 1) * PAGE_SIZE,
    safePage * PAGE_SIZE
  );

  const collectedLabel = official?.collectedAt
    ? new Date(official.collectedAt).toLocaleString("zh-CN", {
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
      })
    : null;

  return (
    <section
      aria-label="WorkBuddy 积分统计"
      className="mt-6 rounded-xl border border-gray-200 bg-white p-4 dark:border-gray-800 dark:bg-gray-900"
    >
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-gray-100 dark:border-gray-800">
        <div className="flex items-center gap-2 flex-wrap">
          <h2 className="text-sm font-semibold text-gray-900 dark:text-gray-100">
            积分统计 · 官方请求用量
          </h2>
          {official?.rangeStart && official?.rangeEnd && (
            <span className="rounded-md bg-gray-100 px-2 py-0.5 text-[11px] font-medium text-gray-600 dark:bg-gray-800 dark:text-gray-300">
              {official.rangeStart} ~ {official.rangeEnd}
            </span>
          )}
          {collectedLabel && (
            <span className="text-[11px] text-gray-400 dark:text-gray-500">
              更新于 {collectedLabel}
            </span>
          )}
        </div>

        <div className="flex items-center gap-2">
          <div className="inline-flex items-center rounded-lg border border-gray-200 bg-gray-100 p-0.5 dark:border-gray-700 dark:bg-gray-800">
            {(
              [
                {
                  id: "current",
                  label: activeVariant === "cn" ? "仅国内版" : "仅国际版",
                },
                { id: "all", label: "全部版本" },
              ] as const
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => {
                  setScope(opt.id);
                  setFilterAccountId("all");
                  setDetailPage(1);
                }}
                className={`rounded-md px-2 py-0.5 text-[11px] font-medium transition-colors ${
                  scope === opt.id
                    ? "bg-white text-gray-900 shadow-sm dark:bg-gray-900 dark:text-gray-100"
                    : "text-gray-600 hover:text-gray-900 dark:text-gray-400 dark:hover:text-gray-100"
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>

          <button
            type="button"
            disabled={loading}
            onClick={() => void onRefresh()}
            className="inline-flex items-center gap-1 rounded-lg border border-gray-200 bg-gray-50 px-2.5 py-1 text-xs font-medium text-gray-700 transition-colors hover:bg-gray-100 disabled:opacity-50 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-200 dark:hover:bg-gray-700"
          >
            <span className={loading ? "inline-block animate-spin" : ""}>↻</span>
            <span>{loading ? "拉取中..." : "刷新统计"}</span>
          </button>
        </div>
      </div>

      {/* Sub-navigation Tabs */}
      <div className="mt-3 flex flex-wrap items-center gap-1.5">
        {(
          [
            { id: "overview", label: "总览" },
            { id: "trend", label: "近 30 天趋势" },
            { id: "models", label: "模型分类" },
            { id: "accounts", label: "账号消耗与明细" },
          ] as const
        ).map((tab) => {
          const selected = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => setActiveTab(tab.id)}
              className={`rounded-lg px-3 py-1.5 text-xs font-medium transition-colors ${
                selected
                  ? "bg-gray-900 text-white dark:bg-gray-100 dark:text-gray-900"
                  : "bg-gray-100 text-gray-600 hover:bg-gray-200 hover:text-gray-900 dark:bg-gray-800 dark:text-gray-300 dark:hover:bg-gray-700"
              }`}
            >
              {tab.label}
            </button>
          );
        })}
      </div>

      {/* Tab Content */}
      <div className="mt-4">
        {activeTab === "overview" && (
          <div className="space-y-4">
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              <div className="rounded-lg border border-gray-200 bg-gray-50/70 p-3 dark:border-gray-800 dark:bg-gray-950/40">
                <p className="text-[11px] text-gray-500 dark:text-gray-400">可用剩余积分</p>
                <p className="mt-1 text-lg font-bold tabular-nums text-gray-900 dark:text-gray-100">
                  {formatCredits(liveCreditsSummary.remaining)}
                </p>
                <p className="mt-0.5 text-[11px] text-gray-400 dark:text-gray-500">
                  总额度 {formatCredits(liveCreditsSummary.capacity)}
                </p>
              </div>
              <div className="rounded-lg border border-gray-200 bg-gray-50/70 p-3 dark:border-gray-800 dark:bg-gray-950/40">
                <p className="text-[11px] text-gray-500 dark:text-gray-400">今日官方消耗</p>
                <p className="mt-1 text-lg font-bold tabular-nums text-gray-900 dark:text-gray-100">
                  {formatCredits(official?.summary.usageToday ?? 0)}
                </p>
                <p className="mt-0.5 text-[11px] text-gray-400 dark:text-gray-500">
                  近 7 天 {formatCredits(official?.summary.usage7Days ?? 0)}
                </p>
              </div>
              <div className="rounded-lg border border-gray-200 bg-gray-50/70 p-3 dark:border-gray-800 dark:bg-gray-950/40">
                <p className="text-[11px] text-gray-500 dark:text-gray-400">近 30 天消耗</p>
                <p className="mt-1 text-lg font-bold tabular-nums text-gray-900 dark:text-gray-100">
                  {formatCredits(total30dCredits)}
                </p>
                <p className="mt-0.5 text-[11px] text-gray-400 dark:text-gray-500">
                  本月 {formatCredits(official?.summary.usageThisMonth ?? 0)} · {totalRequests} 次请求
                </p>
              </div>
              <div
                className={`rounded-lg border p-3 ${
                  liveCreditsSummary.expiringSoon > 0
                    ? "border-amber-200 bg-amber-50/70 dark:border-amber-800/70 dark:bg-amber-950/30"
                    : "border-gray-200 bg-gray-50/70 dark:border-gray-800 dark:bg-gray-950/40"
                }`}
              >
                <p className="text-[11px] text-gray-500 dark:text-gray-400">7 天内临期积分</p>
                <p
                  className={`mt-1 text-lg font-bold tabular-nums ${
                    liveCreditsSummary.expiringSoon > 0
                      ? "text-amber-700 dark:text-amber-300"
                      : "text-gray-900 dark:text-gray-100"
                  }`}
                >
                  {formatCredits(liveCreditsSummary.expiringSoon)}
                </p>
                <p className="mt-0.5 text-[11px] text-gray-400 dark:text-gray-500">
                  今日已签到 {statistics?.summary.todayCheckedInAccounts ?? 0} 个账号
                </p>
              </div>
            </div>

            {official && official.models.length > 0 ? (
              <div className="rounded-lg border border-gray-200 p-3 dark:border-gray-800">
                <div className="mb-2 flex items-center justify-between text-xs">
                  <span className="font-medium text-gray-700 dark:text-gray-200">
                    热门模型消耗占比（Top 5）
                  </span>
                  <button
                    type="button"
                    onClick={() => setActiveTab("models")}
                    className="text-[11px] text-gray-500 hover:text-gray-900 dark:text-gray-400 dark:hover:text-gray-100"
                  >
                    查看全部 →
                  </button>
                </div>
                <div className="space-y-2">
                  {official.models.slice(0, 5).map((item) => {
                    const share =
                      totalModelCredits > 0 ? (item.credit / totalModelCredits) * 100 : 0;
                    return (
                      <div key={item.model} className="space-y-1">
                        <div className="flex items-center justify-between text-xs">
                          <span className="truncate font-medium text-gray-800 dark:text-gray-200">
                            {item.model}
                          </span>
                          <span className="shrink-0 tabular-nums text-gray-500 dark:text-gray-400">
                            {formatCredits(item.credit)} 积分 · {item.requestCount} 次 (
                            {share.toFixed(1)}%)
                          </span>
                        </div>
                        <div className="h-1.5 w-full overflow-hidden rounded-full bg-gray-100 dark:bg-gray-800">
                          <div
                            className="h-full rounded-full bg-emerald-500 dark:bg-emerald-400"
                            style={{ width: `${Math.max(share, 2)}%` }}
                          />
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            ) : (
              <div className="rounded-lg border border-dashed border-gray-200 px-4 py-6 text-center text-xs text-gray-500 dark:border-gray-800 dark:text-gray-400">
                {loading
                  ? "正在从官方拉取近 30 天请求用量..."
                  : "暂无官方请求用量数据，请点击右上角「刷新统计」拉取最新记录。"}
              </div>
            )}
          </div>
        )}

        {activeTab === "trend" && (
          <div className="space-y-3">
            {dailySeries.length === 0 ? (
              <div className="rounded-lg border border-dashed border-gray-200 px-4 py-8 text-center text-xs text-gray-500 dark:border-gray-800 dark:text-gray-400">
                暂无近 30 天趋势数据，请点击「刷新统计」获取。
              </div>
            ) : (
              <>
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-gray-500 dark:text-gray-400">
                  <span>
                    近 {dailySeries.length} 天累计消耗{" "}
                    <strong className="text-gray-900 dark:text-gray-100">
                      {formatCredits(total30dCredits)}
                    </strong>{" "}
                    积分 · 日均{" "}
                    <strong className="text-gray-900 dark:text-gray-100">
                      {formatCredits(total30dCredits / Math.max(dailySeries.length, 1))}
                    </strong>
                  </span>
                  {peakDay && peakDay.usage > 0 && (
                    <span>
                      单日峰值：{peakDay.date}（{formatCredits(peakDay.usage)} 积分）
                    </span>
                  )}
                </div>

                {/* Bar chart */}
                <div className="rounded-lg border border-gray-200 bg-gray-50/50 p-3 dark:border-gray-800 dark:bg-gray-950/40">
                  <div className="flex h-40 items-end gap-1">
                    {dailySeries.map((point) => {
                      const ratio = maxDailyUsage > 0 ? point.usage / maxDailyUsage : 0;
                      const heightPct = point.usage > 0 ? Math.max(ratio * 100, 4) : 2;
                      const isHovered = hoveredDate === point.date;
                      return (
                        <button
                          key={point.date}
                          type="button"
                          onMouseEnter={() => setHoveredDate(point.date)}
                          onMouseLeave={() => setHoveredDate(null)}
                          onFocus={() => setHoveredDate(point.date)}
                          title={`${point.date}：${formatCredits(point.usage)} 积分`}
                          className="group relative flex h-full flex-1 flex-col justify-end"
                        >
                          <span
                            className={`w-full rounded-t transition-all ${
                              point.usage > 0
                                ? isHovered
                                  ? "bg-emerald-600 dark:bg-emerald-400"
                                  : "bg-emerald-500/80 dark:bg-emerald-500/75"
                                : "bg-gray-200 dark:bg-gray-800"
                            }`}
                            style={{ height: `${heightPct}%` }}
                          />
                        </button>
                      );
                    })}
                  </div>
                  <div className="mt-2 flex items-center justify-between text-[10px] text-gray-400 dark:text-gray-500">
                    <span>{dailySeries[0]?.date}</span>
                    <span>{dailySeries[Math.floor(dailySeries.length / 2)]?.date}</span>
                    <span>{dailySeries[dailySeries.length - 1]?.date}</span>
                  </div>
                </div>

                {/* Hover detail */}
                <div className="rounded-lg border border-gray-200 px-3 py-2 text-xs dark:border-gray-800">
                  {hoveredPoint ? (
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-medium text-gray-900 dark:text-gray-100">
                        {hoveredPoint.date} · 消耗 {formatCredits(hoveredPoint.usage)} 积分
                      </span>
                      <span className="text-[11px] text-gray-500 dark:text-gray-400">
                        {hoveredPoint.models.length > 0
                          ? hoveredPoint.models
                              .slice(0, 4)
                              .map((m) => `${m.model}: ${formatCredits(m.credit)}`)
                              .join(" / ")
                          : "当日无请求消耗"}
                      </span>
                    </div>
                  ) : (
                    <span className="text-gray-500 dark:text-gray-400">
                      将鼠标悬停在柱状图上可查看对应日期的消耗与模型分解。
                    </span>
                  )}
                </div>
              </>
            )}
          </div>
        )}

        {activeTab === "models" && (
          <div className="space-y-2">
            {!official || official.models.length === 0 ? (
              <div className="rounded-lg border border-dashed border-gray-200 px-4 py-8 text-center text-xs text-gray-500 dark:border-gray-800 dark:text-gray-400">
                暂无模型消耗记录，请点击「刷新统计」拉取数据。
              </div>
            ) : (
              <div className="overflow-x-auto rounded-lg border border-gray-200 dark:border-gray-800">
                <table className="w-full text-left text-xs">
                  <thead className="bg-gray-50 text-[11px] text-gray-500 dark:bg-gray-800/60 dark:text-gray-400">
                    <tr>
                      <th className="px-3 py-2 font-medium">模型</th>
                      <th className="px-3 py-2 text-right font-medium">请求次数</th>
                      <th className="px-3 py-2 text-right font-medium">消耗积分</th>
                      <th className="px-3 py-2 text-right font-medium">占比</th>
                      <th className="w-36 px-3 py-2 font-medium">分布</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-100 dark:divide-gray-800">
                    {official.models.map((item) => {
                      const share =
                        totalModelCredits > 0 ? (item.credit / totalModelCredits) * 100 : 0;
                      return (
                        <tr
                          key={item.model}
                          className="hover:bg-gray-50/70 dark:hover:bg-gray-800/40"
                        >
                          <td className="px-3 py-2 font-medium text-gray-900 dark:text-gray-100">
                            {item.model}
                          </td>
                          <td className="px-3 py-2 text-right tabular-nums text-gray-600 dark:text-gray-300">
                            {item.requestCount.toLocaleString("zh-CN")}
                          </td>
                          <td className="px-3 py-2 text-right font-semibold tabular-nums text-gray-900 dark:text-gray-100">
                            {formatCredits(item.credit)}
                          </td>
                          <td className="px-3 py-2 text-right tabular-nums text-gray-500 dark:text-gray-400">
                            {share.toFixed(1)}%
                          </td>
                          <td className="px-3 py-2">
                            <div className="h-1.5 w-full overflow-hidden rounded-full bg-gray-100 dark:bg-gray-800">
                              <div
                                className="h-full rounded-full bg-emerald-500 dark:bg-emerald-400"
                                style={{ width: `${Math.max(share, 2)}%` }}
                              />
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}

        {activeTab === "accounts" && (
          <div className="space-y-4">
            {/* Per-account summary table */}
            <div>
              <h3 className="mb-2 text-xs font-semibold text-gray-700 dark:text-gray-300">
                账号消耗汇总
              </h3>
              {!official || official.accounts.length === 0 ? (
                <div className="rounded-lg border border-dashed border-gray-200 px-4 py-6 text-center text-xs text-gray-500 dark:border-gray-800 dark:text-gray-400">
                  暂无账号消耗数据，请点击「刷新统计」拉取数据。
                </div>
              ) : (
                <div className="overflow-x-auto rounded-lg border border-gray-200 dark:border-gray-800">
                  <table className="w-full text-left text-xs">
                    <thead className="bg-gray-50 text-[11px] text-gray-500 dark:bg-gray-800/60 dark:text-gray-400">
                      <tr>
                        <th className="px-3 py-2 font-medium">账号</th>
                        <th className="px-3 py-2 text-right font-medium">今日</th>
                        <th className="px-3 py-2 text-right font-medium">近 7 天</th>
                        <th className="px-3 py-2 text-right font-medium">本月</th>
                        <th className="px-3 py-2 text-right font-medium">请求数</th>
                        <th className="px-3 py-2 font-medium">主力模型 / 状态</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-gray-100 dark:divide-gray-800">
                      {official.accounts.map((acc) => (
                        <tr
                          key={acc.accountId}
                          className="hover:bg-gray-50/70 dark:hover:bg-gray-800/40"
                        >
                          <td className="px-3 py-2 font-medium text-gray-900 dark:text-gray-100">
                            {acc.accountName}
                          </td>
                          <td className="px-3 py-2 text-right tabular-nums text-gray-700 dark:text-gray-200">
                            {acc.ok ? formatCredits(acc.usageToday) : "--"}
                          </td>
                          <td className="px-3 py-2 text-right tabular-nums text-gray-700 dark:text-gray-200">
                            {acc.ok ? formatCredits(acc.usage7Days) : "--"}
                          </td>
                          <td className="px-3 py-2 text-right font-semibold tabular-nums text-gray-900 dark:text-gray-100">
                            {acc.ok ? formatCredits(acc.usageThisMonth) : "--"}
                          </td>
                          <td className="px-3 py-2 text-right tabular-nums text-gray-500 dark:text-gray-400">
                            {acc.ok ? acc.requestCount.toLocaleString("zh-CN") : "--"}
                          </td>
                          <td className="px-3 py-2 text-gray-500 dark:text-gray-400">
                            {acc.ok ? (
                              acc.models[0]?.model ? (
                                <span>
                                  {acc.models[0].model} ({formatCredits(acc.models[0].credit)})
                                </span>
                              ) : (
                                "无消耗"
                              )
                            ) : (
                              <span className="text-red-600 dark:text-red-400">
                                {acc.error || "拉取失败"}
                              </span>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>

            {/* Official Request Details */}
            <div>
              <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-xs font-semibold text-gray-700 dark:text-gray-300">
                  官方请求明细（共 {filteredRequests.length} 条）
                </h3>
                <div className="flex flex-wrap items-center gap-2">
                  <select
                    value={filterAccountId}
                    onChange={(e) => {
                      setFilterAccountId(e.target.value);
                      setDetailPage(1);
                    }}
                    className="rounded-lg border border-gray-200 bg-white px-2 py-1 text-xs text-gray-700 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-200"
                  >
                    <option value="all">全部账号</option>
                    {(official?.accounts ?? []).map((a) => (
                      <option key={a.accountId} value={a.accountId}>
                        {a.accountName}
                      </option>
                    ))}
                  </select>
                  <select
                    value={filterModel}
                    onChange={(e) => {
                      setFilterModel(e.target.value);
                      setDetailPage(1);
                    }}
                    className="rounded-lg border border-gray-200 bg-white px-2 py-1 text-xs text-gray-700 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-200"
                  >
                    <option value="all">全部模型</option>
                    {uniqueModels.map((m) => (
                      <option key={m} value={m}>
                        {m}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              {pagedRequests.length === 0 ? (
                <div className="rounded-lg border border-dashed border-gray-200 px-4 py-6 text-center text-xs text-gray-500 dark:border-gray-800 dark:text-gray-400">
                  暂无符合条件的请求明细。
                </div>
              ) : (
                <>
                  <div className="overflow-x-auto rounded-lg border border-gray-200 dark:border-gray-800">
                    <table className="w-full text-left text-xs">
                      <thead className="bg-gray-50 text-[11px] text-gray-500 dark:bg-gray-800/60 dark:text-gray-400">
                        <tr>
                          <th className="px-3 py-2 font-medium">时间</th>
                          <th className="px-3 py-2 font-medium">账号</th>
                          <th className="px-3 py-2 font-medium">模型</th>
                          <th className="px-3 py-2 font-medium">客户端</th>
                          <th className="px-3 py-2 text-right font-medium">消耗积分</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-gray-100 dark:divide-gray-800">
                        {pagedRequests.map((req, idx) => (
                          <tr
                            key={`${req.requestId}-${idx}`}
                            className="hover:bg-gray-50/70 dark:hover:bg-gray-800/40"
                          >
                            <td className="whitespace-nowrap px-3 py-1.5 font-mono text-[11px] text-gray-500 dark:text-gray-400">
                              {req.requestTime}
                            </td>
                            <td className="max-w-[140px] truncate px-3 py-1.5 text-gray-800 dark:text-gray-200">
                              {req.accountName}
                            </td>
                            <td className="px-3 py-1.5 font-medium text-gray-900 dark:text-gray-100">
                              {req.model}
                            </td>
                            <td className="px-3 py-1.5 text-gray-500 dark:text-gray-400">
                              {req.client || "--"}
                            </td>
                            <td className="px-3 py-1.5 text-right font-semibold tabular-nums text-gray-900 dark:text-gray-100">
                              {formatCredits(req.credit)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>

                  {totalPages > 1 && (
                    <div className="mt-2 flex items-center justify-between text-xs text-gray-500 dark:text-gray-400">
                      <span>
                        第 {safePage} / {totalPages} 页
                      </span>
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          disabled={safePage <= 1}
                          onClick={() => setDetailPage((p) => Math.max(1, p - 1))}
                          className="rounded-md border border-gray-200 px-2 py-0.5 hover:bg-gray-100 disabled:opacity-40 dark:border-gray-700 dark:hover:bg-gray-800"
                        >
                          上一页
                        </button>
                        <button
                          type="button"
                          disabled={safePage >= totalPages}
                          onClick={() => setDetailPage((p) => Math.min(totalPages, p + 1))}
                          className="rounded-md border border-gray-200 px-2 py-0.5 hover:bg-gray-100 disabled:opacity-40 dark:border-gray-700 dark:hover:bg-gray-800"
                        >
                          下一页
                        </button>
                      </div>
                    </div>
                  )}
                </>
              )}
            </div>
          </div>
        )}
      </div>
    </section>
  );
}
