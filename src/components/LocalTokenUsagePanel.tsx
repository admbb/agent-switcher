import { useCallback, useEffect, useMemo, useState } from "react";
import { invokeBackend } from "../lib/platform";
import type { LocalTokenUsageReport, LocalUsagePreset } from "../types/localTokenUsage";

interface LocalTokenUsagePanelProps {
  source: "antigravity" | "codex" | "workbuddy";
}

type PanelTab = "trend" | "models" | "sessions";

export function formatTokenCompact(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return "--";
  const abs = Math.abs(n);
  if (abs >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`;
  if (abs >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (abs >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(Math.round(n));
}

export function LocalTokenUsagePanel({ source }: LocalTokenUsagePanelProps) {
  const [preset, setPreset] = useState<LocalUsagePreset>("30d");
  const [activeTab, setActiveTab] = useState<PanelTab>("trend");
  const [report, setReport] = useState<LocalTokenUsageReport | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [hoveredDate, setHoveredDate] = useState<string | null>(null);

  const isAg = source === "antigravity";
  const isWb = source === "workbuddy";
  const [wbSource, setWbSource] = useState("workbuddy");
  const label = isAg ? "Antigravity" : isWb ? "WorkBuddy / CodeBuddy" : "Codex";

  const load = useCallback(
    async (targetPreset: LocalUsagePreset) => {
      setLoading(true);
      setError(null);
      try {
        const cmd = isWb ? "get_workbuddy_local_token_usage" : isAg
          ? "get_antigravity_local_token_usage"
          : "get_codex_local_token_usage";
        const data = await invokeBackend<LocalTokenUsageReport>(cmd, {
          preset: targetPreset,
          ...(isWb ? { source: wbSource } : {}),
        });
        setReport(data);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setLoading(false);
      }
    },
    [isAg, isWb, wbSource]
  );

  useEffect(() => {
    void load(preset);
  }, [load, preset]);

  const daily = report?.daily ?? [];
  const maxDailyTokens = useMemo(
    () => Math.max(...daily.map((d) => d.totals.totalTokens), 1),
    [daily]
  );
  const hoveredPoint = useMemo(
    () => (hoveredDate ? daily.find((d) => d.date === hoveredDate) ?? null : null),
    [daily, hoveredDate]
  );

  const totals = report?.totals;
  const inputIncludingCache = (totals?.inputTokens ?? 0) + (totals?.cacheReadTokens ?? 0);
  const cacheHitRate = inputIncludingCache > 0 ? 100 * (totals?.cacheReadTokens ?? 0) / inputIncludingCache : 0;
  const outputPlusThinking = (totals?.outputTokens ?? 0) + (totals?.thinkingTokens ?? 0);
  const thinkingShare =
    outputPlusThinking > 0 ? ((totals?.thinkingTokens ?? 0) / outputPlusThinking) * 100 : 0;
  const outputShare = outputPlusThinking > 0 ? 100 - thinkingShare : 0;

  return (
    <section
      aria-label={`${label} 本机会话 Token 用量`}
      className="mt-6 rounded-xl border border-gray-200 bg-white p-4 dark:border-gray-800 dark:bg-gray-900"
    >
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-gray-100 pb-3 dark:border-gray-800">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-sm font-semibold text-gray-900 dark:text-gray-100">
            {label} 本机会话 Token 用量
          </h2>
          <span className="rounded-md bg-gray-100 px-2 py-0.5 text-[11px] font-medium text-gray-600 dark:bg-gray-800 dark:text-gray-300">
            {isAg ? "只读 ~/.gemini/antigravity" : isWb ? "只读本机会话日志" : "只读 ~/.codex/sessions"}
          </span>
          {isWb && <select aria-label="统计来源" value={wbSource} onChange={e => setWbSource(e.target.value)} className="rounded border border-gray-200 bg-transparent px-2 py-1 text-xs dark:border-gray-700"><option value="workbuddy">WorkBuddy 国内版</option><option value="workbuddy-ai">WorkBuddy 国际版</option><option value="codebuddy-cli">CodeBuddy CLI</option><option value="codebuddy-ide">CodeBuddy IDE</option></select>}
          {isAg && (
            <span className="rounded-md bg-emerald-50 px-2 py-0.5 text-[11px] font-medium text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300">
              严格区分 Thinking 与 Output
            </span>
          )}
        </div>

        <div className="flex items-center gap-2">
          <div className="inline-flex items-center rounded-lg border border-gray-200 bg-gray-100 p-0.5 dark:border-gray-700 dark:bg-gray-800">
            {(
              [
                { id: "today", label: "今日" },
                { id: "7d", label: "近 7 天" },
                { id: "30d", label: "近 30 天" },
                { id: "all", label: "全部" },
              ] as const
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => setPreset(opt.id)}
                className={`rounded-md px-2 py-0.5 text-[11px] font-medium transition-colors ${
                  preset === opt.id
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
            onClick={() => void load(preset)}
            className="inline-flex items-center gap-1 rounded-lg border border-gray-200 bg-gray-50 px-2.5 py-1 text-xs font-medium text-gray-700 transition-colors hover:bg-gray-100 disabled:opacity-50 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-200 dark:hover:bg-gray-700"
          >
            <span className={loading ? "inline-block animate-spin" : ""}>↻</span>
            <span>{loading ? "扫描中..." : "刷新"}</span>
          </button>
        </div>
      </div>

      {error && (
        <div className="mt-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700 dark:border-red-800/70 dark:bg-red-950/30 dark:text-red-300">
          读取本机会话用量失败：{error}
        </div>
      )}

      {/* KPI Strip */}
      <div className="mt-3 grid grid-cols-2 gap-2.5 sm:grid-cols-3 lg:grid-cols-6">
        <div className="rounded-lg border border-gray-200 bg-gray-50/70 p-2.5 dark:border-gray-800 dark:bg-gray-950/40">
          <p className="text-[11px] text-gray-500 dark:text-gray-400">总 Token</p>
          <p className="mt-1 text-base font-bold tabular-nums text-gray-900 dark:text-gray-100">
            {formatTokenCompact(totals?.totalTokens ?? 0)}
          </p>
          <p className="mt-0.5 text-[10px] text-gray-400 dark:text-gray-500">
            {report?.sessionCount ?? 0} 会话 · {report?.turnCount ?? 0} 轮
          </p>
        </div>
        <div className="rounded-lg border border-gray-200 bg-gray-50/70 p-2.5 dark:border-gray-800 dark:bg-gray-950/40">
          <p className="text-[11px] text-gray-500 dark:text-gray-400">Input（输入）</p>
          <p className="mt-1 text-base font-bold tabular-nums text-gray-900 dark:text-gray-100">
            {formatTokenCompact(totals?.inputTokens ?? 0)}
          </p>
          <p className="mt-0.5 text-[10px] text-gray-400 dark:text-gray-500">非缓存输入</p>
        </div>
        <div className="rounded-lg border border-emerald-200 bg-emerald-50/50 p-2.5 dark:border-emerald-900/60 dark:bg-emerald-950/25">
          <p className="text-[11px] text-emerald-700 dark:text-emerald-300">
            {isWb ? "Output（输出）" : "Output（纯输出）"}
          </p>
          <p className="mt-1 text-base font-bold tabular-nums text-emerald-800 dark:text-emerald-200">
            {formatTokenCompact(totals?.outputTokens ?? 0)}
          </p>
          <p className="mt-0.5 text-[10px] text-emerald-600/80 dark:text-emerald-400/80">
            {isWb ? "包含可能的推理用量" : "不含 Thinking"}
          </p>
        </div>
        {!isWb && <div className="rounded-lg border border-amber-200 bg-amber-50/50 p-2.5 dark:border-amber-900/60 dark:bg-amber-950/25">
          <p className="text-[11px] text-amber-700 dark:text-amber-300">
            {isAg ? "Thinking（思考）" : "Reasoning（推理）"}
          </p>
          <p className="mt-1 text-base font-bold tabular-nums text-amber-800 dark:text-amber-200">
            {formatTokenCompact(totals?.thinkingTokens ?? 0)}
          </p>
          <p className="mt-0.5 text-[10px] text-amber-600/80 dark:text-amber-400/80">
            占生成 {thinkingShare.toFixed(1)}%
          </p>
        </div>}
        <div className="rounded-lg border border-gray-200 bg-gray-50/70 p-2.5 dark:border-gray-800 dark:bg-gray-950/40">
          <p className="text-[11px] text-gray-500 dark:text-gray-400">缓存读取</p>
          <p className="mt-1 text-base font-bold tabular-nums text-gray-900 dark:text-gray-100">
            {formatTokenCompact(totals?.cacheReadTokens ?? 0)}
          </p>
          <p className="mt-0.5 text-[10px] text-gray-400 dark:text-gray-500">{isWb ? `命中率 ${cacheHitRate.toFixed(1)}%` : "Cache Read"}</p>
        </div>
        <div className="rounded-lg border border-gray-200 bg-gray-50/70 p-2.5 dark:border-gray-800 dark:bg-gray-950/40">
          <p className="text-[11px] text-gray-500 dark:text-gray-400">缓存写入</p>
          <p className="mt-1 text-base font-bold tabular-nums text-gray-900 dark:text-gray-100">
            {formatTokenCompact(totals?.cacheWriteTokens ?? 0)}
          </p>
          <p className="mt-0.5 text-[10px] text-gray-400 dark:text-gray-500">Cache Write</p>
        </div>
      </div>

      {/* Thinking vs Output Ratio Strip */}
      {!isWb && outputPlusThinking > 0 && (
        <div className="mt-3 rounded-lg border border-gray-100 bg-gray-50/60 px-3 py-2 dark:border-gray-800 dark:bg-gray-950/30">
          <div className="mb-1 flex items-center justify-between text-[11px]">
            <span className="font-medium text-gray-700 dark:text-gray-300">
              生成构成（严格分离 Thinking 与 Output）
            </span>
            <span className="tabular-nums text-gray-500 dark:text-gray-400">
              Output {outputShare.toFixed(1)}% ({formatTokenCompact(totals?.outputTokens)}) ·{" "}
              {isAg ? "Thinking" : "Reasoning"} {thinkingShare.toFixed(1)}% (
              {formatTokenCompact(totals?.thinkingTokens)})
            </span>
          </div>
          <div className="flex h-2 w-full overflow-hidden rounded-full bg-gray-200 dark:bg-gray-800">
            <div
              className="h-full bg-emerald-500"
              style={{ width: `${outputShare}%` }}
              title={`Output: ${formatTokenCompact(totals?.outputTokens)}`}
            />
            <div
              className="h-full bg-amber-500"
              style={{ width: `${thinkingShare}%` }}
              title={`Thinking: ${formatTokenCompact(totals?.thinkingTokens)}`}
            />
          </div>
        </div>
      )}

      {/* Sub Tabs */}
      <div className="mt-3 flex items-center gap-1.5">
        {(
          [
            { id: "trend", label: "每日趋势" },
            { id: "models", label: "模型分类" },
            { id: "sessions", label: "最近会话" },
          ] as const
        ).map((tab) => (
          <button
            key={tab.id}
            type="button"
            onClick={() => setActiveTab(tab.id)}
            className={`rounded-lg px-3 py-1 text-xs font-medium transition-colors ${
              activeTab === tab.id
                ? "bg-gray-900 text-white dark:bg-gray-100 dark:text-gray-900"
                : "bg-gray-100 text-gray-600 hover:bg-gray-200 dark:bg-gray-800 dark:text-gray-300 dark:hover:bg-gray-700"
            }`}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {/* Tab Body */}
      <div className="mt-3">
        {report?.note && (totals?.totalTokens ?? 0) === 0 ? (
          <div className="rounded-lg border border-dashed border-gray-200 px-4 py-6 text-center text-xs text-gray-500 dark:border-gray-800 dark:text-gray-400">
            {report.note}
          </div>
        ) : activeTab === "trend" ? (
          daily.length === 0 ? (
            <div className="rounded-lg border border-dashed border-gray-200 px-4 py-6 text-center text-xs text-gray-500 dark:border-gray-800 dark:text-gray-400">
              当前时间范围内暂无本机会话 Token 记录。
            </div>
          ) : (
            <div className="space-y-2">
              <div className="rounded-lg border border-gray-200 bg-gray-50/50 p-3 dark:border-gray-800 dark:bg-gray-950/40">
                <div className="flex h-32 items-end gap-1">
                  {daily.map((point) => {
                    const heightPct =
                      point.totals.totalTokens > 0
                        ? Math.max((point.totals.totalTokens / maxDailyTokens) * 100, 4)
                        : 2;
                    const active = hoveredDate === point.date;
                    return (
                      <button
                        key={point.date}
                        type="button"
                        onMouseEnter={() => setHoveredDate(point.date)}
                        onMouseLeave={() => setHoveredDate(null)}
                        title={`${point.date}：总计 ${formatTokenCompact(point.totals.totalTokens)}`}
                        className="flex h-full flex-1 flex-col justify-end"
                      >
                        <span
                          className={`w-full rounded-t transition-all ${
                            active
                              ? "bg-emerald-600 dark:bg-emerald-400"
                              : "bg-emerald-500/80 dark:bg-emerald-500/75"
                          }`}
                          style={{ height: `${heightPct}%` }}
                        />
                      </button>
                    );
                  })}
                </div>
                <div className="mt-1.5 flex items-center justify-between text-[10px] text-gray-400 dark:text-gray-500">
                  <span>{daily[0]?.date}</span>
                  <span>{daily[daily.length - 1]?.date}</span>
                </div>
              </div>
              <div className="rounded-lg border border-gray-200 px-3 py-2 text-xs dark:border-gray-800">
                {hoveredPoint ? (
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-medium text-gray-900 dark:text-gray-100">
                      {hoveredPoint.date} · 总计 {formatTokenCompact(hoveredPoint.totals.totalTokens)}（
                      {hoveredPoint.turnCount} 轮）
                    </span>
                    <span className="tabular-nums text-[11px] text-gray-500 dark:text-gray-400">
                      Input {formatTokenCompact(hoveredPoint.totals.inputTokens)} · Output{" "}
                      {formatTokenCompact(hoveredPoint.totals.outputTokens)} ·{" "}
                      {!isWb && <>{isAg ? "Thinking" : "Reasoning"}{" "}{formatTokenCompact(hoveredPoint.totals.thinkingTokens)} · </>}Cache{" "}
                      {formatTokenCompact(hoveredPoint.totals.cacheReadTokens)}
                    </span>
                  </div>
                ) : (
                  <span className="text-gray-500 dark:text-gray-400">
                    悬停柱状图可查看当日 Input / Output / {!isWb && `${isAg ? "Thinking" : "Reasoning"} / `}Cache 拆分。
                  </span>
                )}
              </div>
            </div>
          )
        ) : activeTab === "models" ? (
          (report?.byModel ?? []).length === 0 ? (
            <div className="rounded-lg border border-dashed border-gray-200 px-4 py-6 text-center text-xs text-gray-500 dark:border-gray-800 dark:text-gray-400">
              暂无模型用量数据。
            </div>
          ) : (
            <div className="overflow-x-auto rounded-lg border border-gray-200 dark:border-gray-800">
              <table className="w-full text-left text-xs">
                <thead className="bg-gray-50 text-[11px] text-gray-500 dark:bg-gray-800/60 dark:text-gray-400">
                  <tr>
                    <th className="px-3 py-2 font-medium">模型</th>
                    <th className="px-3 py-2 text-right font-medium">Input</th>
                    <th className="px-3 py-2 text-right font-medium">Output</th>
                    {!isWb && <th className="px-3 py-2 text-right font-medium">
                      {isAg ? "Thinking" : "Reasoning"}
                    </th>}
                    <th className="px-3 py-2 text-right font-medium">缓存读</th>
                    <th className="px-3 py-2 text-right font-medium">总 Token</th>
                    <th className="px-3 py-2 text-right font-medium">占比</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100 dark:divide-gray-800">
                  {(report?.byModel ?? []).map((row) => (
                    <tr
                      key={row.model}
                      className="hover:bg-gray-50/70 dark:hover:bg-gray-800/40"
                    >
                      <td className="px-3 py-2 font-medium text-gray-900 dark:text-gray-100">
                        {row.model}
                      </td>
                      <td className="px-3 py-2 text-right tabular-nums text-gray-600 dark:text-gray-300">
                        {formatTokenCompact(row.totals.inputTokens)}
                      </td>
                      <td className="px-3 py-2 text-right tabular-nums text-emerald-700 dark:text-emerald-300">
                        {formatTokenCompact(row.totals.outputTokens)}
                      </td>
                      {!isWb && <td className="px-3 py-2 text-right tabular-nums text-amber-700 dark:text-amber-300">
                        {formatTokenCompact(row.totals.thinkingTokens)}
                      </td>}
                      <td className="px-3 py-2 text-right tabular-nums text-gray-500 dark:text-gray-400">
                        {formatTokenCompact(row.totals.cacheReadTokens)}
                      </td>
                      <td className="px-3 py-2 text-right font-semibold tabular-nums text-gray-900 dark:text-gray-100">
                        {formatTokenCompact(row.totals.totalTokens)}
                      </td>
                      <td className="px-3 py-2 text-right tabular-nums text-gray-500 dark:text-gray-400">
                        {row.sharePercent.toFixed(1)}%
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )
        ) : (report?.sessions ?? []).length === 0 ? (
          <div className="rounded-lg border border-dashed border-gray-200 px-4 py-6 text-center text-xs text-gray-500 dark:border-gray-800 dark:text-gray-400">
            暂无会话明细。
          </div>
        ) : (
          <div className="overflow-x-auto rounded-lg border border-gray-200 dark:border-gray-800">
            <table className="w-full text-left text-xs">
              <thead className="bg-gray-50 text-[11px] text-gray-500 dark:bg-gray-800/60 dark:text-gray-400">
                <tr>
                  <th className="px-3 py-2 font-medium">会话</th>
                  <th className="px-3 py-2 font-medium">主模型</th>
                  <th className="px-3 py-2 text-right font-medium">轮次</th>
                  <th className="px-3 py-2 text-right font-medium">Output</th>
                  {!isWb && <th className="px-3 py-2 text-right font-medium">
                    {isAg ? "Thinking" : "Reasoning"}
                  </th>}
                  <th className="px-3 py-2 text-right font-medium">总 Token</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100 dark:divide-gray-800">
                {(report?.sessions ?? []).slice(0, 20).map((sess) => (
                  <tr
                    key={sess.sessionId}
                    className="hover:bg-gray-50/70 dark:hover:bg-gray-800/40"
                  >
                    <td
                      className="max-w-[200px] truncate px-3 py-1.5 font-medium text-gray-900 dark:text-gray-100"
                      title={sess.workspace ? `${sess.title} — ${sess.workspace}` : sess.title}
                    >
                      {sess.title}
                    </td>
                    <td className="px-3 py-1.5 text-gray-600 dark:text-gray-300">
                      {sess.primaryModel}
                    </td>
                    <td className="px-3 py-1.5 text-right tabular-nums text-gray-500 dark:text-gray-400">
                      {sess.turnCount}
                    </td>
                    <td className="px-3 py-1.5 text-right tabular-nums text-emerald-700 dark:text-emerald-300">
                      {formatTokenCompact(sess.totals.outputTokens)}
                    </td>
                    {!isWb && <td className="px-3 py-1.5 text-right tabular-nums text-amber-700 dark:text-amber-300">
                      {formatTokenCompact(sess.totals.thinkingTokens)}
                    </td>}
                    <td className="px-3 py-1.5 text-right font-semibold tabular-nums text-gray-900 dark:text-gray-100">
                      {formatTokenCompact(sess.totals.totalTokens)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </section>
  );
}
