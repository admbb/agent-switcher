import type {
  WorkBuddyAccountMeta,
  WorkBuddyAccountTaskPolicy,
  WorkBuddyAutoTasksConfig,
  WorkBuddyCheckinStatus,
  WorkBuddyCreditExpiry,
  WorkBuddyDesktopStatus,
  WorkBuddyVariant,
  CodeBuddyCliStatus,
  OfficialUsageProjection,
} from "../types/workbuddy";

export const EXPIRING_SOON_WINDOW_MS = 7 * 24 * 3600 * 1000;
export type WorkBuddySortMode =
  | "expiry_asc"
  | "credits_desc"
  | "credits_asc"
  | "name_asc";

export function normalizeWorkBuddyVariant(raw: string | null | undefined): WorkBuddyVariant {
  const lower = (raw ?? "").trim().toLowerCase();
  if (lower === "ai" || lower === "intl" || lower === "global") {
    return "ai";
  }
  return "cn";
}

export function getWorkBuddyAccountLabel(account: WorkBuddyAccountMeta): string {
  const candidates = [
    account.displayName,
    account.remark,
    account.nickname,
    account.email,
    account.uid,
    account.id,
  ];
  for (const item of candidates) {
    if (typeof item === "string" && item.trim().length > 0) {
      return item.trim();
    }
  }
  return "WorkBuddy 账号";
}

export function isExpiringWithin7Days(
  credit: WorkBuddyCreditExpiry | null | undefined,
  nowMs: number = Date.now()
): boolean {
  if (!credit || !credit.ok) return false;
  if ((credit.totalRemaining ?? 0) <= 0) return false;
  if (credit.expiringSoon === true && (credit.expiringSoonRemaining ?? 0) > 0) {
    return true;
  }
  if (typeof credit.soonestExpireAt === "number" && credit.soonestExpireAt > nowMs) {
    return credit.soonestExpireAt - nowMs <= EXPIRING_SOON_WINDOW_MS;
  }
  return false;
}

export function getExpiringSoonCredits(
  credit: WorkBuddyCreditExpiry | null | undefined,
  nowMs: number = Date.now()
): number {
  if (!credit || !credit.ok) return 0;
  if (typeof credit.expiringSoonRemaining === "number" && credit.expiringSoonRemaining > 0) {
    return credit.expiringSoonRemaining;
  }
  if (Array.isArray(credit.resources)) {
    return credit.resources.reduce((sum, item) => {
      const expireAt = item.expireAt;
      const soon =
        item.expiringSoon ||
        (typeof expireAt === "number" &&
          expireAt > nowMs &&
          expireAt - nowMs <= EXPIRING_SOON_WINDOW_MS);
      return soon && item.remaining > 0 ? sum + item.remaining : sum;
    }, 0);
  }
  return 0;
}

export function formatCredits(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "--";
  if (Math.abs(value) >= 1000) {
    return value.toLocaleString("zh-CN", {
      maximumFractionDigits: Number.isInteger(value) ? 0 : 1,
    });
  }
  if (Number.isInteger(value)) return String(value);
  return value.toFixed(value < 10 ? 2 : 1).replace(/\.?0+$/, "");
}

export function formatExpiryDate(expireAtMs: number | null | undefined): string {
  if (!expireAtMs || !Number.isFinite(expireAtMs)) return "长期有效";
  const d = new Date(expireAtMs);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function formatExpiryCountdown(
  expireAtMs: number | null | undefined,
  nowMs: number = Date.now()
): string | null {
  if (!expireAtMs || !Number.isFinite(expireAtMs)) return null;
  const diff = expireAtMs - nowMs;
  if (diff <= 0) return "已过期";
  const hours = Math.floor(diff / 3_600_000);
  if (hours < 24) {
    return `剩 ${Math.max(1, hours)} 小时`;
  }
  const days = Math.ceil(diff / (24 * 3_600_000));
  return `剩 ${days} 天`;
}

export function isCheckedInToday(status: WorkBuddyCheckinStatus | null | undefined): boolean {
  if (!status) return false;
  return (
    status.checked_in === true ||
    status.checkedIn === true ||
    status.todayCheckedIn === true ||
    status.status === "already" ||
    status.status === "success" ||
    status.status === "checked_in"
  );
}

export function isDesktopActiveAccount(
  account: WorkBuddyAccountMeta,
  cnStatus: WorkBuddyDesktopStatus | null | undefined,
  aiStatus: WorkBuddyDesktopStatus | null | undefined
): boolean {
  const variant = normalizeWorkBuddyVariant(account.variant);
  const status = variant === "ai" ? aiStatus : cnStatus;
  const current = status?.current;
  if (!current) return false;
  if (account.uid && current.uid && account.uid === current.uid) return true;
  if (
    account.email &&
    current.email &&
    account.email.toLowerCase() === current.email.toLowerCase()
  ) {
    return true;
  }
  return false;
}

export function isCliActiveAccount(
  account: WorkBuddyAccountMeta,
  cliStatus: CodeBuddyCliStatus | null | undefined
): boolean {
  if (!cliStatus?.activeAccountId) return false;
  return cliStatus.activeAccountId === account.id;
}

export function needsWorkBuddyRelogin(
  account: Pick<WorkBuddyAccountMeta, "needsRelogin"> | null | undefined
): boolean {
  return account?.needsRelogin === true;
}

export interface CliStatusSummary {
  badgeText: string;
  needsSetup: boolean;
  canDetach: boolean;
  warningText: string | null;
  actionLabel: string;
  tone: "ok" | "warn" | "error" | "neutral";
}

export function getCliStatusSummary(
  cliStatus: CodeBuddyCliStatus | null | undefined
): CliStatusSummary {
  if (!cliStatus) {
    return {
      badgeText: "状态未知",
      needsSetup: false,
      canDetach: false,
      warningText: null,
      actionLabel: "接入 CLI",
      tone: "neutral",
    };
  }
  const mode = cliStatus.authMode;
  const configured =
    typeof cliStatus.configured === "boolean"
      ? cliStatus.configured
      : mode === "settings-env" || mode === "api-key-helper";
  const envOverride = cliStatus.environmentOverride === true || mode === "process-env";
  const canDetach =
    mode === "settings-env" ||
    mode === "api-key-helper" ||
    cliStatus.syncPending === true ||
    cliStatus.helperPresent === true;

  if (envOverride) {
    return {
      badgeText: "环境变量覆盖登录",
      needsSetup: false,
      canDetach,
      warningText:
        "检测到系统/用户环境变量设置了 CODEBUDDY_AUTH_TOKEN，它会覆盖 settings.json；请先删除该环境变量并重启应用与 CodeBuddy CLI。",
      actionLabel: "重新检查",
      tone: "error",
    };
  }
  if (cliStatus.syncPending === true) {
    return {
      badgeText: "认证脱节 · 待同步",
      needsSetup: true,
      canDetach: true,
      warningText:
        "settings.json 中的 CLI Token 与账号库不一致，点击更新认证即可同步，或解除托管改用原生 /login。",
      actionLabel: "更新 CLI 认证",
      tone: "warn",
    };
  }
  if (cliStatus.syncInProgress === true) {
    return {
      badgeText: "认证同步中...",
      needsSetup: false,
      canDetach: true,
      warningText: "后台正在刷新并同步 CLI 认证信息，请稍候片刻。",
      actionLabel: "更新 CLI 认证",
      tone: "neutral",
    };
  }
  if (cliStatus.migrationRequired === true) {
    return {
      badgeText: "需升级 CLI 配置",
      needsSetup: true,
      canDetach: true,
      warningText:
        "检测到旧版 CodeBuddy CLI 切号配置，请点击更新以迁移到当前认证模式。",
      actionLabel: "更新 CLI 认证",
      tone: "warn",
    };
  }
  if (mode === "unmanaged" || !configured || cliStatus.helperInstalled === false) {
    return {
      badgeText: "未托管 · 原生 /login",
      needsSetup: true,
      canDetach: false,
      warningText:
        "尚未将 CodeBuddy CLI 接入当前工具；如需切号请点击接入，若要继续原生登录可直接在 CodeBuddy 中执行 /login。",
      actionLabel: "接入 CLI",
      tone: "warn",
    };
  }
  return {
    badgeText: cliStatus.activeAccountName || "已托管（未匹配账号）",
    needsSetup: false,
    canDetach: true,
    warningText: null,
    actionLabel: "更新 CLI 认证",
    tone: cliStatus.activeAccountId ? "ok" : "neutral",
  };
}

export function getAccountTaskPolicy(
  config: WorkBuddyAutoTasksConfig | null | undefined,
  accountId: string
): WorkBuddyAccountTaskPolicy {
  const existing = config?.perAccount?.[accountId];
  return {
    autoCheckin: existing?.autoCheckin ?? true,
    autoTravel: existing?.autoTravel ?? true,
    autoGrowthTasks: existing?.autoGrowthTasks ?? true,
  };
}

/**
 * Sorts WorkBuddy accounts.
 * Default `"expiry_asc"` places accounts expiring within 7 days (with remaining credits)
 * at the very top ordered by soonest expiry timestamp, followed by other accounts with
 * an expiry date, then remaining credits descending.
 */
export function sortWorkBuddyAccounts(
  accounts: WorkBuddyAccountMeta[],
  creditsById: Record<string, WorkBuddyCreditExpiry>,
  sortMode: WorkBuddySortMode,
  nowMs: number = Date.now()
): WorkBuddyAccountMeta[] {
  return [...accounts].sort((a, b) => {
    const ca = creditsById[a.id];
    const cb = creditsById[b.id];
    const remA = ca?.ok ? (ca.totalRemaining ?? 0) : -1;
    const remB = cb?.ok ? (cb.totalRemaining ?? 0) : -1;

    if (sortMode === "name_asc") {
      return getWorkBuddyAccountLabel(a).localeCompare(getWorkBuddyAccountLabel(b), "zh-CN");
    }
    if (sortMode === "credits_desc") {
      if (remB !== remA) return remB - remA;
      return getWorkBuddyAccountLabel(a).localeCompare(getWorkBuddyAccountLabel(b), "zh-CN");
    }
    if (sortMode === "credits_asc") {
      const valA = remA < 0 ? Number.POSITIVE_INFINITY : remA;
      const valB = remB < 0 ? Number.POSITIVE_INFINITY : remB;
      if (valA !== valB) return valA - valB;
      return getWorkBuddyAccountLabel(a).localeCompare(getWorkBuddyAccountLabel(b), "zh-CN");
    }

    // Default: expiry_asc — 7-day expiring soon first, sorted by soonestExpireAt ascending
    const soonA = isExpiringWithin7Days(ca, nowMs);
    const soonB = isExpiringWithin7Days(cb, nowMs);
    if (soonA !== soonB) return soonA ? -1 : 1;

    const expA =
      ca?.ok && (ca.totalRemaining ?? 0) > 0 && typeof ca.soonestExpireAt === "number"
        ? ca.soonestExpireAt
        : Number.POSITIVE_INFINITY;
    const expB =
      cb?.ok && (cb.totalRemaining ?? 0) > 0 && typeof cb.soonestExpireAt === "number"
        ? cb.soonestExpireAt
        : Number.POSITIVE_INFINITY;
    if (expA !== expB) return expA - expB;

    if (remB !== remA) return remB - remA;
    return getWorkBuddyAccountLabel(a).localeCompare(getWorkBuddyAccountLabel(b), "zh-CN");
  });
}

export function filterOfficialUsageByVariant(
  official: OfficialUsageProjection | null | undefined,
  variantFilter: "all" | WorkBuddyVariant,
  accounts: WorkBuddyAccountMeta[]
): OfficialUsageProjection | null {
  if (!official) return null;
  if (variantFilter === "all") return official;

  const allowedIds = new Set(
    accounts
      .filter((acc) => normalizeWorkBuddyVariant(acc.variant) === variantFilter)
      .map((acc) => acc.id)
  );

  const filteredAccounts = official.accounts.filter((acc) => allowedIds.has(acc.accountId));
  const filteredRequests = official.requests.filter((req) => allowedIds.has(req.accountId));

  // Re-aggregate summary, daily, and models from the filtered accounts
  let usageToday = 0;
  let usage7Days = 0;
  let usageThisMonth = 0;
  const modelMap = new Map<string, { requestCount: number; credit: number }>();
  const dailyMap = new Map<
    string,
    { usage: number; models: Map<string, { requestCount: number; credit: number }> }
  >();

  for (const point of official.daily) {
    dailyMap.set(point.date, { usage: 0, models: new Map() });
  }

  for (const acc of filteredAccounts) {
    if (!acc.ok) continue;
    usageToday += acc.usageToday ?? 0;
    usage7Days += acc.usage7Days ?? 0;
    usageThisMonth += acc.usageThisMonth ?? 0;

    for (const m of acc.models ?? []) {
      const entry = modelMap.get(m.model) ?? { requestCount: 0, credit: 0 };
      entry.requestCount += m.requestCount;
      entry.credit += m.credit;
      modelMap.set(m.model, entry);
    }

    for (const d of acc.daily ?? []) {
      const dayEntry = dailyMap.get(d.date) ?? { usage: 0, models: new Map() };
      dayEntry.usage += d.usage ?? 0;
      for (const m of d.models ?? []) {
        const me = dayEntry.models.get(m.model) ?? { requestCount: 0, credit: 0 };
        me.requestCount += m.requestCount;
        me.credit += m.credit;
        dayEntry.models.set(m.model, me);
      }
      dailyMap.set(d.date, dayEntry);
    }
  }

  const models = Array.from(modelMap.entries())
    .map(([model, v]) => ({ model, requestCount: v.requestCount, credit: v.credit }))
    .sort((a, b) => b.credit - a.credit);

  const daily = Array.from(dailyMap.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, v]) => ({
      date,
      usage: v.usage,
      models: Array.from(v.models.entries())
        .map(([model, mv]) => ({ model, requestCount: mv.requestCount, credit: mv.credit }))
        .sort((a, b) => b.credit - a.credit),
    }));

  return {
    ...official,
    summary: { usageToday, usage7Days, usageThisMonth },
    daily,
    models,
    accounts: filteredAccounts,
    requests: filteredRequests,
  };
}
