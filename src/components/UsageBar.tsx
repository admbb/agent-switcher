import type { AccountStatus, QuotaMetric, UsageInfo } from "../types";
import { formatUsageError } from "../lib/usageError";

interface UsageBarProps {
  quotas?: QuotaMetric[];
  usage?: UsageInfo;
  loading?: boolean;
  status?: AccountStatus;
  statusReason?: string | null;
  emptyLabel?: string;
}

function formatResetTime(resetAt: number | null | undefined): string {
  if (!resetAt) return "";
  const now = Math.floor(Date.now() / 1000);
  const diff = resetAt - now;
  if (diff <= 0) return "即将重置";
  if (diff < 60) return `${diff}秒`;
  if (diff < 3600) return `${Math.floor(diff / 60)}分`;
  if (diff < 86_400) {
    return `${Math.floor(diff / 3600)}小时${Math.floor((diff % 3600) / 60)}分`;
  }
  return `${Math.floor(diff / 86_400)}天${Math.floor((diff % 86_400) / 3600)}小时`;
}

function formatExactResetTime(resetAt: number | null | undefined): string {
  if (!resetAt) return "";

  const date = new Date(resetAt * 1000);
  const month = date.getMonth() + 1;
  const day = date.getDate();
  const hours = String(date.getHours()).padStart(2, "0");
  const minutes = String(date.getMinutes()).padStart(2, "0");

  return `${month}月${day}日 ${hours}:${minutes}`;
}

function formatWindowDurationSeconds(seconds: number | null | undefined): string {
  if (!seconds || seconds <= 0) return "";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}分钟`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}小时`;
  const days = Math.floor(hours / 24);
  if (days === 7) return "周";
  return `${days}天`;
}

function getQuotaLabel(metric: QuotaMetric): string {
  if (metric.id === "codex-session" || metric.id === "codex-weekly") {
    const windowLabel = formatWindowDurationSeconds(metric.windowSeconds);
    if (windowLabel) return `${windowLabel}额度`;
    return metric.id === "codex-weekly" ? "周额度" : "5小时额度";
  }
  if (metric.id === "codex_5h") return "5小时额度";
  if (metric.id === "codex_weekly") return "周额度";
  return metric.label;
}

function getMetricStatusPill(status: AccountStatus | undefined): {
  label: string;
  className: string;
} | null {
  switch (status) {
    case "rate_limited":
      return {
        label: "已限流",
        className:
          "bg-amber-50 text-amber-700 dark:bg-amber-900/30 dark:text-amber-300",
      };
    case "forbidden":
      return {
        label: "无权限",
        className: "bg-red-50 text-red-700 dark:bg-red-900/30 dark:text-red-300",
      };
    case "expired":
      return {
        label: "已过期",
        className:
          "bg-orange-50 text-orange-700 dark:bg-orange-900/30 dark:text-orange-300",
      };
    case "error":
      return {
        label: "异常",
        className: "bg-red-50 text-red-700 dark:bg-red-900/30 dark:text-red-300",
      };
    default:
      return null;
  }
}

function localizeUsageError(error: string): { title: string; message: string } {
  const formatted = formatUsageError(error);
  switch (formatted.title) {
    case "Switcher sign-in needs renewal":
      return {
        title: "登录凭证已失效",
        message: "请删除该账号后重新登录添加。",
      };
    case "Rate limited, try again later":
      return {
        title: "请求过于频繁，请稍后重试",
        message: formatted.message,
      };
    case "Usage check unsuccessful":
      return {
        title: "额度查询失败",
        message: formatted.message,
      };
    case "Usage format changed":
      return {
        title: "额度数据格式异常",
        message: formatted.message,
      };
    case "Usage unavailable":
      return {
        title: "暂无额度数据",
        message: formatted.message,
      };
    default:
      return formatted;
  }
}

function isAntigravityPoolMetric(metric: QuotaMetric): boolean {
  return (
    metric.id === "gemini_5h" ||
    metric.id === "gemini_weekly" ||
    metric.id === "claude_gpt_5h" ||
    metric.id === "claude_gpt_weekly"
  );
}

function getQuotaBarColorClass(remainingPercent: number): string {
  if (remainingPercent <= 10) return "bg-red-500";
  if (remainingPercent <= 30) return "bg-amber-500";
  return "bg-emerald-500";
}

function PoolWindowRow({ metric }: { metric: QuotaMetric }) {
  const remainingPercent = Number.isFinite(metric.remainingPct)
    ? Math.min(100, Math.max(0, metric.remainingPct))
    : 0;
  const isWeekly =
    metric.id.endsWith("_weekly") ||
    (metric.windowSeconds !== null &&
      metric.windowSeconds !== undefined &&
      metric.windowSeconds > 86_400);
  const barClass = getQuotaBarColorClass(remainingPercent);
  const resetLabel = formatResetTime(metric.resetAt);
  const exactResetLabel = formatExactResetTime(metric.resetAt);
  const statusPill = getMetricStatusPill(metric.status);

  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between gap-2 text-xs text-gray-500 dark:text-gray-400">
        <span className="flex min-w-0 items-center gap-1.5">
          <span className="truncate">{isWeekly ? "周额度" : "5小时额度"}</span>
          {statusPill && (
            <span
              className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium ${statusPill.className}`}
            >
              {statusPill.label}
            </span>
          )}
        </span>
        <span className="shrink-0 whitespace-nowrap tabular-nums">
          剩余 {remainingPercent.toFixed(0)}%
          {resetLabel &&
            (resetLabel === "即将重置" ? ` · ${resetLabel}` : ` · ${resetLabel}后重置`)}
          {resetLabel && exactResetLabel && ` (${exactResetLabel})`}
        </span>
      </div>
      <div className="h-1.5 bg-gray-100 dark:bg-gray-800 rounded-full overflow-hidden">
        <div
          className={`h-full rounded-full transition-all duration-300 ${barClass}`}
          style={{ width: `${remainingPercent}%` }}
        />
      </div>
    </div>
  );
}

function AntigravityPoolGroup({
  title,
  metrics,
  withDivider = false,
}: {
  title: string;
  metrics: QuotaMetric[];
  withDivider?: boolean;
}) {
  if (metrics.length === 0) return null;

  return (
    <div
      className={
        withDivider
          ? "border-t border-gray-100 pt-2.5 dark:border-gray-800"
          : undefined
      }
    >
      <div className="mb-1.5 flex items-center justify-between gap-2">
        <span className="text-[11px] font-semibold uppercase tracking-wider text-gray-500 dark:text-gray-400">
          {title}
        </span>
      </div>
      <div className="space-y-2">
        {metrics.map((metric) => (
          <PoolWindowRow key={metric.id} metric={metric} />
        ))}
      </div>
    </div>
  );
}

function QuotaMetricBar({ metric }: { metric: QuotaMetric }) {
  const remainingPercent = Number.isFinite(metric.remainingPct)
    ? Math.min(100, Math.max(0, metric.remainingPct))
    : 0;

  // Color based on remaining (emerald = plenty left, amber = low, red = critical)
  const colorClass = getQuotaBarColorClass(remainingPercent);

  const label = getQuotaLabel(metric);
  const resetLabel = formatResetTime(metric.resetAt);
  const exactResetLabel = formatExactResetTime(metric.resetAt);
  const statusPill = getMetricStatusPill(metric.status);

  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between gap-2 text-xs text-gray-500 dark:text-gray-400">
        <span className="flex min-w-0 items-center gap-1.5">
          <span className="truncate">{label}</span>
          {statusPill && (
            <span
              className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium ${statusPill.className}`}
            >
              {statusPill.label}
            </span>
          )}
        </span>
        <span className="shrink-0 whitespace-nowrap tabular-nums">
          剩余 {remainingPercent.toFixed(0)}%
          {resetLabel &&
            (resetLabel === "即将重置" ? ` · ${resetLabel}` : ` · ${resetLabel}后重置`)}
          {resetLabel && exactResetLabel && ` (${exactResetLabel})`}
        </span>
      </div>
      <div className="h-1.5 bg-gray-100 dark:bg-gray-800 rounded-full overflow-hidden">
        <div
          className={`h-full rounded-full transition-all duration-300 ${colorClass}`}
          style={{ width: `${remainingPercent}%` }}
        ></div>
      </div>
    </div>
  );
}

function buildFallbackQuotas(usage: UsageInfo): QuotaMetric[] {
  const result: QuotaMetric[] = [];
  if (usage.primary_used_percent !== null && usage.primary_used_percent !== undefined) {
    result.push({
      id: "codex-session",
      label: "5h Limit",
      remainingPct: Math.max(0, 100 - usage.primary_used_percent),
      resetAt: usage.primary_resets_at,
      windowSeconds:
        usage.primary_window_minutes !== null && usage.primary_window_minutes !== undefined
          ? usage.primary_window_minutes * 60
          : null,
    });
  }
  if (usage.secondary_used_percent !== null && usage.secondary_used_percent !== undefined) {
    result.push({
      id: "codex-weekly",
      label: "Weekly Limit",
      remainingPct: Math.max(0, 100 - usage.secondary_used_percent),
      resetAt: usage.secondary_resets_at,
      windowSeconds:
        usage.secondary_window_minutes !== null && usage.secondary_window_minutes !== undefined
          ? usage.secondary_window_minutes * 60
          : null,
    });
  }
  return result;
}

export function UsageBar({
  quotas,
  usage,
  loading,
  status,
  statusReason,
  emptyLabel,
}: UsageBarProps) {
  const resolvedQuotas =
    quotas && quotas.length > 0
      ? quotas
      : usage
        ? buildFallbackQuotas(usage)
        : [];

  if (loading && resolvedQuotas.length === 0 && !usage?.error) {
    return (
      <div className="space-y-2">
        <div className="text-xs text-gray-400 dark:text-gray-500 italic animate-pulse">
          正在获取额度...
        </div>
        <div className="h-1.5 bg-gray-100 dark:bg-gray-800 rounded-full overflow-hidden animate-pulse">
          <div className="h-full w-2/3 bg-gray-200 dark:bg-gray-700"></div>
        </div>
      </div>
    );
  }

  if (usage?.error && resolvedQuotas.length === 0) {
    const { title, message } = localizeUsageError(usage.error);
    return (
      <div className="py-1 text-xs text-gray-500 dark:text-gray-400" role="status">
        <div className="font-medium text-gray-700 dark:text-gray-300">{title}</div>
        <div>{message}</div>
      </div>
    );
  }

  if (resolvedQuotas.length === 0) {
    if (status && status !== "ok" && statusReason) {
      return (
        <div className="py-1 text-xs text-gray-500 dark:text-gray-400" role="status">
          <div className="font-medium text-gray-700 dark:text-gray-300">
            {status === "forbidden"
              ? "账号访问受限 (403)"
              : status === "rate_limited"
                ? "账号已限流"
                : status === "expired"
                  ? "登录凭证已过期"
                  : "额度获取失败"}
          </div>
          <div>{statusReason}</div>
        </div>
      );
    }

    if (!usage && quotas === undefined) {
      return (
        <div className="text-xs text-gray-400 dark:text-gray-500 italic py-1 animate-pulse">
          正在获取额度...
        </div>
      );
    }

    return (
      <div className="text-xs text-gray-400 dark:text-gray-500 italic py-1">
        {emptyLabel ?? "暂无额度数据"}
      </div>
    );
  }

  const hasAntigravityPools = resolvedQuotas.some(isAntigravityPoolMetric);
  if (hasAntigravityPools) {
    const geminiMetrics = resolvedQuotas.filter(
      (m) => m.id === "gemini_5h" || m.id === "gemini_weekly"
    );
    const claudeGptMetrics = resolvedQuotas.filter(
      (m) => m.id === "claude_gpt_5h" || m.id === "claude_gpt_weekly"
    );
    const otherMetrics = resolvedQuotas.filter((m) => !isAntigravityPoolMetric(m));

    return (
      <div className="space-y-2.5">
        <AntigravityPoolGroup title="Gemini" metrics={geminiMetrics} />
        <AntigravityPoolGroup
          title="Claude / GPT"
          metrics={claudeGptMetrics}
          withDivider={geminiMetrics.length > 0}
        />
        {otherMetrics.length > 0 && (
          <div className="space-y-2 border-t border-gray-100 pt-2.5 dark:border-gray-800">
            {otherMetrics.map((metric) => (
              <QuotaMetricBar key={metric.id} metric={metric} />
            ))}
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="space-y-2">
      {(usage?.error || statusReason)?.startsWith("缓存") && (
        <div className="text-xs text-amber-600 dark:text-amber-400" role="status">{usage?.error || statusReason}</div>
      )}
      {resolvedQuotas.map((metric) => (
        <QuotaMetricBar key={metric.id} metric={metric} />
      ))}
      {usage?.credits_balance && (
        <div className="text-xs text-gray-500 dark:text-gray-400">
          余额：{usage.credits_balance}
        </div>
      )}
    </div>
  );
}
