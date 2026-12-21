import type { LocalTokenTotals, LocalTokenUsageReport } from "../types/localTokenUsage";

export interface AgentTokenUsageInput {
  id: string;
  label: string;
  report: LocalTokenUsageReport | null;
}

export interface AgentTokenShare {
  id: string;
  label: string;
  totalTokens: number;
  sharePct: number;
}

export interface CombinedLocalTokenUsage {
  hasData: boolean;
  includedLabels: string[];
  missingLabels: string[];
  sessionCount: number;
  turnCount: number;
  totals: LocalTokenTotals;
  shares: AgentTokenShare[];
}

export function emptyTokenTotals(): LocalTokenTotals {
  return {
    inputTokens: 0,
    outputTokens: 0,
    thinkingTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 0,
  };
}

export function sumTokenTotals(items: readonly LocalTokenTotals[]): LocalTokenTotals {
  const acc = emptyTokenTotals();
  for (const item of items) {
    acc.inputTokens += item.inputTokens;
    acc.outputTokens += item.outputTokens;
    acc.thinkingTokens += item.thinkingTokens;
    acc.cacheReadTokens += item.cacheReadTokens;
    acc.cacheWriteTokens += item.cacheWriteTokens;
    acc.totalTokens += item.totalTokens;
  }
  return acc;
}

export function combineLocalTokenUsage(
  entries: readonly AgentTokenUsageInput[]
): CombinedLocalTokenUsage {
  const availableEntries = entries.filter(
    (entry): entry is AgentTokenUsageInput & { report: LocalTokenUsageReport } =>
      Boolean(entry.report && entry.report.available)
  );
  const includedLabels = availableEntries.map((entry) => entry.label);
  const missingLabels = entries
    .filter((entry) => !entry.report || !entry.report.available)
    .map((entry) => entry.label);

  const totals = sumTokenTotals(availableEntries.map((entry) => entry.report.totals));
  const sessionCount = availableEntries.reduce((sum, entry) => sum + entry.report.sessionCount, 0);
  const turnCount = availableEntries.reduce((sum, entry) => sum + entry.report.turnCount, 0);

  const shares: AgentTokenShare[] = availableEntries.map((entry) => ({
    id: entry.id,
    label: entry.label,
    totalTokens: entry.report.totals.totalTokens,
    sharePct:
      totals.totalTokens > 0
        ? (entry.report.totals.totalTokens / totals.totalTokens) * 100
        : 0,
  }));

  return {
    hasData: availableEntries.length > 0,
    includedLabels,
    missingLabels,
    sessionCount,
    turnCount,
    totals,
    shares,
  };
}

export function formatCombinedInclusionLabel(summary: CombinedLocalTokenUsage): string {
  if (!summary.hasData) return "暂无可用数据";
  if (summary.missingLabels.length === 0) {
    return summary.includedLabels.join(" + ");
  }
  return `仅含 ${summary.includedLabels.join(" + ")} · ${summary.missingLabels.join("、")} 不可用`;
}
