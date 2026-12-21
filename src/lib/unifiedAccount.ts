import {
  DEFAULT_AUTO_SWITCH_CONFIG,
  type AccountStatus,
  type AutoSwitchConfig,
  type AutoSwitchStrategy,
  type ProviderKind,
  type ProviderSyncedSnapshot,
  type QuotaMetric,
  type StateSyncedPayload,
  type UnifiedAccount,
  type UnifiedTrayDisplayMode,
} from "../types/account.ts";
import type { AccountWithUsage, UsageInfo } from "../types/index.ts";

export const ACTIVE_PROVIDER_STORAGE_KEY = "active-provider";

export type ActivePlatform = "home" | ProviderKind | "workbuddy" | "copilot" | "cursor";

export function readActivePlatform(): ActivePlatform {
  if (typeof window === "undefined") return "home";
  try {
    const stored = window.localStorage.getItem(ACTIVE_PROVIDER_STORAGE_KEY);
    if (
      stored === "home" ||
      stored === "codex" ||
      stored === "antigravity" ||
      stored === "workbuddy" ||
      stored === "copilot" ||
      stored === "cursor"
    ) {
      return stored;
    }
    return "home";
  } catch {
    return "home";
  }
}

export function writeActivePlatform(platform: ActivePlatform): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(ACTIVE_PROVIDER_STORAGE_KEY, platform);
  } catch {
    // Ignore storage errors; selection still works for the current session.
  }
}

const VALID_TRAY_DISPLAY_MODES = new Set<UnifiedTrayDisplayMode>([
  "icon_and_session",
  "active_usage_text",
  "dual_compact",
  "hidden",
]);

export function readActiveProvider(): ProviderKind {
  if (typeof window === "undefined") return "codex";
  try {
    const stored = window.localStorage.getItem(ACTIVE_PROVIDER_STORAGE_KEY);
    return stored === "antigravity" ? "antigravity" : "codex";
  } catch {
    return "codex";
  }
}

export function writeActiveProvider(provider: ProviderKind): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(ACTIVE_PROVIDER_STORAGE_KEY, provider);
  } catch {
    // Ignore storage errors; selection still works for the current session.
  }
}

export function clampPct(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, value));
}

export function getBottleneckPct(quotas: QuotaMetric[]): number | null {
  let min: number | null = null;
  for (const metric of quotas) {
    if (typeof metric.remainingPct !== "number" || !Number.isFinite(metric.remainingPct)) {
      continue;
    }
    const clamped = clampPct(metric.remainingPct);
    min = min === null ? clamped : Math.min(min, clamped);
  }
  return min;
}

export function formatDualCompactTitle(
  codexPct: number | null | undefined,
  agPct: number | null | undefined
): string {
  const formatSegment = (value: number | null | undefined): string => {
    if (typeof value !== "number" || !Number.isFinite(value)) return "--";
    return `${Math.round(clampPct(value))}%`;
  };
  return `C:${formatSegment(codexPct)} A:${formatSegment(agPct)}`;
}

function parseIsoEpochSeconds(value: string | null | undefined): number | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : Math.floor(ms / 1000);
}

function inferCodexStatusFromError(error: string): AccountStatus {
  const lower = error.toLowerCase();
  if (lower.includes("429") || lower.includes("rate limit") || lower.includes("too many requests")) {
    return "rate_limited";
  }
  if (lower.includes("403") || lower.includes("forbidden")) {
    return "forbidden";
  }
  if (
    lower.includes("expired") ||
    lower.includes("invalid_grant") ||
    lower.includes("refresh_token_reused") ||
    lower.includes("refresh_token_expired") ||
    lower.includes("missing refresh token")
  ) {
    return "expired";
  }
  return "error";
}

function buildCodexQuotas(usage: UsageInfo | undefined): QuotaMetric[] {
  if (!usage) return [];

  const quotas: QuotaMetric[] = [];
  if (
    usage.primary_used_percent !== null &&
    usage.primary_used_percent !== undefined &&
    Number.isFinite(usage.primary_used_percent)
  ) {
    const remainingPct = clampPct(100 - usage.primary_used_percent);
    quotas.push({
      id: "codex-session",
      label: "Session",
      remainingPct,
      resetAt: usage.primary_resets_at ?? null,
      windowSeconds:
        usage.primary_window_minutes !== null && usage.primary_window_minutes !== undefined
          ? usage.primary_window_minutes * 60
          : null,
      status: remainingPct <= 0 ? "rate_limited" : "ok",
    });
  }

  if (
    usage.secondary_used_percent !== null &&
    usage.secondary_used_percent !== undefined &&
    Number.isFinite(usage.secondary_used_percent)
  ) {
    const remainingPct = clampPct(100 - usage.secondary_used_percent);
    quotas.push({
      id: "codex-weekly",
      label: "Weekly",
      remainingPct,
      resetAt: usage.secondary_resets_at ?? null,
      windowSeconds:
        usage.secondary_window_minutes !== null && usage.secondary_window_minutes !== undefined
          ? usage.secondary_window_minutes * 60
          : null,
      status: remainingPct <= 0 ? "rate_limited" : "ok",
    });
  }

  return quotas;
}

export function codexAccountToUnified(
  account: AccountWithUsage,
  warmedUp = false,
  nowMs = Date.now()
): UnifiedAccount {
  const quotas = buildCodexQuotas(account.usage);
  const bottleneckPct = getBottleneckPct(quotas);

  let status: AccountStatus = "ok";
  let statusReason: string | null = null;

  if (account.usage?.error) {
    status = inferCodexStatusFromError(account.usage.error);
    statusReason = account.usage.error;
  } else if (account.subscription_expires_at) {
    const expiresMs = Date.parse(account.subscription_expires_at);
    if (!Number.isNaN(expiresMs) && expiresMs <= nowMs) {
      status = "expired";
      statusReason = "Subscription expired";
    }
  }

  if (status === "ok" && bottleneckPct !== null && bottleneckPct <= 0) {
    status = "rate_limited";
    statusReason = "Rate limit reached";
  }

  return {
    id: account.id,
    provider: "codex",
    name: account.name,
    email: account.email,
    planType: account.usage?.plan_type ?? account.plan_type,
    isActive: account.is_active,
    status,
    statusReason,
    quotas,
    bottleneckPct,
    warmedUp,
    lastUsedAt: parseIsoEpochSeconds(account.last_used_at),
    createdAt: parseIsoEpochSeconds(account.created_at),
    authMode: account.auth_mode,
    subscriptionExpiresAt: account.subscription_expires_at,
  };
}

const VALID_AUTO_SWITCH_STRATEGIES = new Set<AutoSwitchStrategy>([
  "highest_quota",
  "soonest_reset",
  "least_recently_used",
  "custom_priority",
]);

export function normalizeAutoSwitchConfig(
  config?: Partial<AutoSwitchConfig> | null
): AutoSwitchConfig {
  const thresholdRaw =
    typeof config?.thresholdPct === "number" && Number.isFinite(config.thresholdPct)
      ? config.thresholdPct
      : DEFAULT_AUTO_SWITCH_CONFIG.thresholdPct;
  const cooldownRaw =
    typeof config?.cooldownMins === "number" && Number.isFinite(config.cooldownMins)
      ? config.cooldownMins
      : DEFAULT_AUTO_SWITCH_CONFIG.cooldownMins;
  const pollRaw =
    typeof config?.pollIntervalSecs === "number" && Number.isFinite(config.pollIntervalSecs)
      ? config.pollIntervalSecs
      : DEFAULT_AUTO_SWITCH_CONFIG.pollIntervalSecs;
  const strategy: AutoSwitchStrategy =
    config?.strategy && VALID_AUTO_SWITCH_STRATEGIES.has(config.strategy)
      ? config.strategy
      : DEFAULT_AUTO_SWITCH_CONFIG.strategy;
  const seen = new Set<string>();
  const priorityOrder = Array.isArray(config?.priorityOrder)
    ? config.priorityOrder
        .filter((id): id is string => typeof id === "string")
        .map((id) => id.trim())
        .filter((id) => {
          if (!id || seen.has(id)) return false;
          seen.add(id);
          return true;
        })
    : [];

  return {
    enabled:
      typeof config?.enabled === "boolean"
        ? config.enabled
        : DEFAULT_AUTO_SWITCH_CONFIG.enabled,
    thresholdPct: Math.min(95, Math.max(1, Math.round(thresholdRaw))),
    cooldownMins: Math.max(1, Math.round(cooldownRaw)),
    pollIntervalSecs: Math.max(10, Math.round(pollRaw)),
    mode: config?.mode === "force_restart" ? "force_restart" : "safe_idle",
    preferWarmedUp:
      typeof config?.preferWarmedUp === "boolean"
        ? config.preferWarmedUp
        : DEFAULT_AUTO_SWITCH_CONFIG.preferWarmedUp,
    strategy,
    priorityOrder,
  };
}

export function createDefaultProviderSnapshot(provider: ProviderKind): ProviderSyncedSnapshot {
  return {
    provider,
    accounts: [],
    activeAccountId: null,
    autoSwitchConfig: { ...DEFAULT_AUTO_SWITCH_CONFIG },
    pendingSwitch: null,
    autoSwitchEvents: [],
    bottleneckPct: null,
  };
}

export function createDefaultSyncedState(): StateSyncedPayload {
  return {
    codex: createDefaultProviderSnapshot("codex"),
    antigravity: createDefaultProviderSnapshot("antigravity"),
    antigravityTarget: "antigravity",
    trayDisplayMode: "icon_and_session",
    updatedAt: 0,
  };
}

function normalizeProviderSnapshot(
  provider: ProviderKind,
  prev: ProviderSyncedSnapshot,
  incoming?: Partial<ProviderSyncedSnapshot> | null
): ProviderSyncedSnapshot {
  if (!incoming) return prev;

  const accounts = Array.isArray(incoming.accounts)
    ? incoming.accounts.map((account) => ({
        ...account,
        provider: account.provider ?? provider,
        quotas: Array.isArray(account.quotas) ? account.quotas : [],
        bottleneckPct:
          typeof account.bottleneckPct === "number" && Number.isFinite(account.bottleneckPct)
            ? clampPct(account.bottleneckPct)
            : getBottleneckPct(Array.isArray(account.quotas) ? account.quotas : []),
      }))
    : prev.accounts;

  const activeAccount = accounts.find((account) => account.isActive) ?? null;
  const activeAccountId =
    incoming.activeAccountId !== undefined
      ? incoming.activeAccountId
      : activeAccount?.id ?? prev.activeAccountId;

  const bottleneckPct =
    incoming.bottleneckPct !== undefined
      ? typeof incoming.bottleneckPct === "number" && Number.isFinite(incoming.bottleneckPct)
        ? clampPct(incoming.bottleneckPct)
        : null
      : activeAccount?.bottleneckPct ?? null;

  return {
    provider,
    accounts,
    activeAccountId,
    autoSwitchConfig:
      incoming.autoSwitchConfig !== undefined
        ? normalizeAutoSwitchConfig(incoming.autoSwitchConfig)
        : prev.autoSwitchConfig,
    pendingSwitch:
      incoming.pendingSwitch !== undefined ? incoming.pendingSwitch : prev.pendingSwitch,
    autoSwitchEvents: Array.isArray(incoming.autoSwitchEvents)
      ? incoming.autoSwitchEvents
      : prev.autoSwitchEvents ?? [],
    bottleneckPct,
  };
}

export function applySyncedPayload(
  prev: StateSyncedPayload,
  incoming?: Partial<StateSyncedPayload> | null
): StateSyncedPayload {
  if (!incoming) return prev;

  const trayDisplayMode =
    incoming.trayDisplayMode && VALID_TRAY_DISPLAY_MODES.has(incoming.trayDisplayMode)
      ? incoming.trayDisplayMode
      : prev.trayDisplayMode;

  const updatedAt =
    typeof incoming.updatedAt === "number" && Number.isFinite(incoming.updatedAt)
      ? incoming.updatedAt
      : Date.now();

  const antigravityTarget =
    incoming.antigravityTarget === "cli" || incoming.antigravityTarget === "antigravity"
      ? incoming.antigravityTarget
      : prev.antigravityTarget ?? "antigravity";

  return {
    codex: normalizeProviderSnapshot("codex", prev.codex, incoming.codex),
    antigravity: normalizeProviderSnapshot(
      "antigravity",
      prev.antigravity,
      incoming.antigravity
    ),
    antigravityTarget,
    trayDisplayMode,
    updatedAt,
  };
}

export interface AntigravityPoolSummary {
  gemini5h: number | null;
  geminiWeekly: number | null;
  claudeGpt5h: number | null;
  claudeGptWeekly: number | null;
  geminiMin: number | null;
  claudeGptMin: number | null;
}

export function extractAntigravityPoolSummary(
  quotas: QuotaMetric[]
): AntigravityPoolSummary {
  const findPct = (id: string): number | null => {
    const metric = quotas.find((q) => q.id === id);
    if (!metric || !Number.isFinite(metric.remainingPct)) return null;
    return clampPct(metric.remainingPct);
  };
  const minPair = (a: number | null, b: number | null): number | null => {
    if (a !== null && b !== null) return Math.min(a, b);
    return a ?? b;
  };
  const gemini5h = findPct("gemini_5h");
  const geminiWeekly = findPct("gemini_weekly");
  const claudeGpt5h = findPct("claude_gpt_5h");
  const claudeGptWeekly = findPct("claude_gpt_weekly");
  return {
    gemini5h,
    geminiWeekly,
    claudeGpt5h,
    claudeGptWeekly,
    geminiMin: minPair(gemini5h, geminiWeekly),
    claudeGptMin: minPair(claudeGpt5h, claudeGptWeekly),
  };
}

export function mergeUnifiedCodexAccountIntoUsage(
  prev: UsageInfo | undefined,
  unified: UnifiedAccount
): UsageInfo | undefined {
  if (unified.provider !== "codex") return prev;

  const sessionMetric = unified.quotas.find(
    (q) => q.id === "codex_5h" || q.id === "codex-session"
  );
  const weeklyMetric = unified.quotas.find(
    (q) => q.id === "codex_weekly" || q.id === "codex-weekly"
  );

  if (!sessionMetric && !weeklyMetric) {
    if (unified.status !== "ok" && unified.statusReason) {
      return {
        account_id: unified.id,
        plan_type: unified.planType ?? prev?.plan_type ?? null,
        primary_used_percent: prev?.primary_used_percent ?? null,
        primary_window_minutes: prev?.primary_window_minutes ?? null,
        primary_resets_at: prev?.primary_resets_at ?? null,
        secondary_used_percent: prev?.secondary_used_percent ?? null,
        secondary_window_minutes: prev?.secondary_window_minutes ?? null,
        secondary_resets_at: prev?.secondary_resets_at ?? null,
        has_credits: prev?.has_credits ?? null,
        unlimited_credits: prev?.unlimited_credits ?? null,
        credits_balance: prev?.credits_balance ?? null,
        error: unified.statusReason,
      };
    }
    return prev;
  }

  return {
    account_id: unified.id,
    plan_type: unified.planType ?? prev?.plan_type ?? null,
    primary_used_percent: sessionMetric
      ? clampPct(100 - sessionMetric.remainingPct)
      : prev?.primary_used_percent ?? null,
    primary_window_minutes:
      sessionMetric?.windowSeconds != null
        ? Math.round(sessionMetric.windowSeconds / 60)
        : prev?.primary_window_minutes ?? null,
    primary_resets_at:
      sessionMetric !== undefined
        ? sessionMetric.resetAt ?? null
        : prev?.primary_resets_at ?? null,
    secondary_used_percent: weeklyMetric
      ? clampPct(100 - weeklyMetric.remainingPct)
      : prev?.secondary_used_percent ?? null,
    secondary_window_minutes:
      weeklyMetric?.windowSeconds != null
        ? Math.round(weeklyMetric.windowSeconds / 60)
        : prev?.secondary_window_minutes ?? null,
    secondary_resets_at:
      weeklyMetric !== undefined
        ? weeklyMetric.resetAt ?? null
        : prev?.secondary_resets_at ?? null,
    has_credits: prev?.has_credits ?? null,
    unlimited_credits: prev?.unlimited_credits ?? null,
    credits_balance: prev?.credits_balance ?? null,
    error: unified.status === "error" || unified.status === "expired"
      ? unified.statusReason ?? null
      : null,
  };
}
