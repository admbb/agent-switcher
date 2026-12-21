import assert from "node:assert/strict";
import test from "node:test";
import {
  applySyncedPayload,
  codexAccountToUnified,
  createDefaultSyncedState,
  extractAntigravityPoolSummary,
  formatDualCompactTitle,
  getBottleneckPct,
  mergeUnifiedCodexAccountIntoUsage,
  normalizeAutoSwitchConfig,
} from "../src/lib/unifiedAccount.ts";
import {
  DEFAULT_AUTO_SWITCH_CONFIG,
  type QuotaMetric,
  type StateSyncedPayload,
} from "../src/types/account.ts";
import type { AccountWithUsage } from "../src/types/index.ts";

function makeCodexAccount(overrides: Partial<AccountWithUsage> = {}): AccountWithUsage {
  return {
    id: "codex-1",
    name: "Primary Codex",
    email: "dev@example.com",
    plan_type: "plus",
    subscription_expires_at: "2027-01-01T00:00:00Z",
    auth_mode: "chat_g_p_t",
    is_active: true,
    created_at: "2026-01-10T12:00:00Z",
    last_used_at: "2026-12-15T08:30:00Z",
    ...overrides,
  };
}

test("codexAccountToUnified converts used percentages to remaining QuotaMetric list and bottleneck", () => {
  const account = makeCodexAccount({
    usage: {
      account_id: "codex-1",
      plan_type: "pro",
      primary_used_percent: 18,
      primary_window_minutes: 300,
      primary_resets_at: 1_797_400_000,
      secondary_used_percent: 65,
      secondary_window_minutes: 10_080,
      secondary_resets_at: 1_797_900_000,
      has_credits: false,
      unlimited_credits: false,
      credits_balance: null,
      error: null,
    },
  });

  const unified = codexAccountToUnified(account, true, Date.parse("2026-12-16T00:00:00Z"));
  assert.equal(unified.provider, "codex");
  assert.equal(unified.planType, "pro");
  assert.equal(unified.isActive, true);
  assert.equal(unified.warmedUp, true);
  assert.equal(unified.status, "ok");
  assert.equal(unified.statusReason, null);
  assert.equal(unified.authMode, "chat_g_p_t");
  assert.equal(unified.subscriptionExpiresAt, "2027-01-01T00:00:00Z");
  assert.equal(unified.quotas.length, 2);
  assert.deepEqual(unified.quotas[0], {
    id: "codex-session",
    label: "Session",
    remainingPct: 82,
    resetAt: 1_797_400_000,
    windowSeconds: 18_000,
    status: "ok",
  });
  assert.deepEqual(unified.quotas[1], {
    id: "codex-weekly",
    label: "Weekly",
    remainingPct: 35,
    resetAt: 1_797_900_000,
    windowSeconds: 604_800,
    status: "ok",
  });
  assert.equal(unified.bottleneckPct, 35);
  assert.equal(unified.createdAt, Math.floor(Date.parse("2026-01-10T12:00:00Z") / 1000));
  assert.equal(unified.lastUsedAt, Math.floor(Date.parse("2026-12-15T08:30:00Z") / 1000));
});

test("codexAccountToUnified maps rate_limited, forbidden, expired, and error statuses", () => {
  const nowMs = Date.parse("2026-12-16T00:00:00Z");

  const rateLimitedByError = codexAccountToUnified(
    makeCodexAccount({
      usage: {
        account_id: "codex-1",
        plan_type: "plus",
        primary_used_percent: null,
        primary_window_minutes: null,
        primary_resets_at: null,
        secondary_used_percent: null,
        secondary_window_minutes: null,
        secondary_resets_at: null,
        has_credits: null,
        unlimited_credits: null,
        credits_balance: null,
        error: "API error: 429 Too Many Requests",
      },
    }),
    false,
    nowMs
  );
  assert.equal(rateLimitedByError.status, "rate_limited");
  assert.equal(rateLimitedByError.quotas.length, 0);
  assert.equal(rateLimitedByError.bottleneckPct, null);

  const rateLimitedByUsage = codexAccountToUnified(
    makeCodexAccount({
      usage: {
        account_id: "codex-1",
        plan_type: "plus",
        primary_used_percent: 100,
        primary_window_minutes: 300,
        primary_resets_at: 1_797_400_000,
        secondary_used_percent: 40,
        secondary_window_minutes: 10_080,
        secondary_resets_at: 1_797_900_000,
        has_credits: null,
        unlimited_credits: null,
        credits_balance: null,
        error: null,
      },
    }),
    false,
    nowMs
  );
  assert.equal(rateLimitedByUsage.status, "rate_limited");
  assert.equal(rateLimitedByUsage.bottleneckPct, 0);
  assert.equal(rateLimitedByUsage.quotas[0]?.status, "rate_limited");

  const forbidden = codexAccountToUnified(
    makeCodexAccount({
      usage: {
        account_id: "codex-1",
        plan_type: "plus",
        primary_used_percent: null,
        primary_window_minutes: null,
        primary_resets_at: null,
        secondary_used_percent: null,
        secondary_window_minutes: null,
        secondary_resets_at: null,
        has_credits: null,
        unlimited_credits: null,
        credits_balance: null,
        error: "API error: 403 Forbidden",
      },
    }),
    false,
    nowMs
  );
  assert.equal(forbidden.status, "forbidden");

  const expiredByToken = codexAccountToUnified(
    makeCodexAccount({
      usage: {
        account_id: "codex-1",
        plan_type: "plus",
        primary_used_percent: null,
        primary_window_minutes: null,
        primary_resets_at: null,
        secondary_used_percent: null,
        secondary_window_minutes: null,
        secondary_resets_at: null,
        has_credits: null,
        unlimited_credits: null,
        credits_balance: null,
        error: 'Token refresh failed: 400 Bad Request - {"error":"invalid_grant"}',
      },
    }),
    false,
    nowMs
  );
  assert.equal(expiredByToken.status, "expired");

  const expiredBySubscription = codexAccountToUnified(
    makeCodexAccount({
      subscription_expires_at: "2026-12-01T00:00:00Z",
    }),
    false,
    nowMs
  );
  assert.equal(expiredBySubscription.status, "expired");
  assert.equal(expiredBySubscription.statusReason, "Subscription expired");

  const genericError = codexAccountToUnified(
    makeCodexAccount({
      usage: {
        account_id: "codex-1",
        plan_type: "plus",
        primary_used_percent: null,
        primary_window_minutes: null,
        primary_resets_at: null,
        secondary_used_percent: null,
        secondary_window_minutes: null,
        secondary_resets_at: null,
        has_credits: null,
        unlimited_credits: null,
        credits_balance: null,
        error: "connection refused",
      },
    }),
    false,
    nowMs
  );
  assert.equal(genericError.status, "error");
});

test("getBottleneckPct handles empty arrays, non-finite values, clamping, and multi-pool minimum", () => {
  assert.equal(getBottleneckPct([]), null);

  const nonFiniteOnly: QuotaMetric[] = [
    { id: "a", label: "A", remainingPct: Number.NaN },
    { id: "b", label: "B", remainingPct: Number.POSITIVE_INFINITY },
    { id: "c", label: "C", remainingPct: Number.NEGATIVE_INFINITY },
  ];
  assert.equal(getBottleneckPct(nonFiniteOnly), null);

  const multiPool: QuotaMetric[] = [
    { id: "gemini-pro", label: "Gemini Pro", remainingPct: 84 },
    { id: "gemini-flash", label: "Gemini Flash", remainingPct: 97 },
    { id: "claude", label: "Claude", remainingPct: 42 },
    { id: "ignored", label: "Broken", remainingPct: Number.NaN },
  ];
  assert.equal(getBottleneckPct(multiPool), 42);

  assert.equal(
    getBottleneckPct([
      { id: "over", label: "Over", remainingPct: 145 },
      { id: "high", label: "High", remainingPct: 112 },
    ]),
    100
  );
  assert.equal(
    getBottleneckPct([
      { id: "under", label: "Under", remainingPct: -15 },
      { id: "ok", label: "Ok", remainingPct: 20 },
    ]),
    0
  );
});

test("formatDualCompactTitle formats both providers, rounds/clamps values, and handles missing values", () => {
  assert.equal(formatDualCompactTitle(82, 65), "C:82% A:65%");
  assert.equal(formatDualCompactTitle(82.4, 64.6), "C:82% A:65%");
  assert.equal(formatDualCompactTitle(130, -10), "C:100% A:0%");
  assert.equal(formatDualCompactTitle(82, null), "C:82% A:--");
  assert.equal(formatDualCompactTitle(null, 65), "C:-- A:65%");
  assert.equal(formatDualCompactTitle(undefined, Number.NaN), "C:-- A:--");
});

test("AutoSwitchConfig defaults, normalization, and applySyncedPayload merge per-provider state cleanly", () => {
  const initial = createDefaultSyncedState();
  assert.deepEqual(initial.codex.autoSwitchConfig, DEFAULT_AUTO_SWITCH_CONFIG);
  assert.deepEqual(initial.antigravity.autoSwitchConfig, DEFAULT_AUTO_SWITCH_CONFIG);
  assert.equal(initial.trayDisplayMode, "icon_and_session");

  const normalized = normalizeAutoSwitchConfig({
    enabled: true,
    thresholdPct: 200,
    cooldownMins: 0,
    pollIntervalSecs: 2,
    mode: "force_restart",
    preferWarmedUp: false,
    strategy: "custom_priority",
    priorityOrder: [" acc-1 ", "", "acc-2", "acc-1"],
  });
  assert.deepEqual(normalized, {
    enabled: true,
    thresholdPct: 95,
    cooldownMins: 1,
    pollIntervalSecs: 10,
    mode: "force_restart",
    preferWarmedUp: false,
    strategy: "custom_priority",
    priorityOrder: ["acc-1", "acc-2"],
  });

  const invalidStrategy = normalizeAutoSwitchConfig({
    strategy: "unknown_strategy" as unknown as "highest_quota",
  });
  assert.equal(invalidStrategy.strategy, "highest_quota");
  assert.deepEqual(invalidStrategy.priorityOrder, []);

  // Update only antigravity via partial StateSyncedPayload; codex stays untouched.
  const firstMerge = applySyncedPayload(initial, {
    antigravity: {
      provider: "antigravity",
      accounts: [
        {
          id: "ag-1",
          provider: "antigravity",
          name: "AG Pro",
          email: "ag@example.com",
          planType: "PRO",
          isActive: true,
          status: "ok",
          quotas: [
            { id: "gemini-pro", label: "Gemini Pro", remainingPct: 80 },
            { id: "claude", label: "Claude", remainingPct: 55 },
          ],
          bottleneckPct: null,
          warmedUp: false,
        },
      ],
      activeAccountId: "ag-1",
      autoSwitchConfig: {
        ...DEFAULT_AUTO_SWITCH_CONFIG,
        enabled: true,
        thresholdPct: 20,
        mode: "force_restart",
      },
      pendingSwitch: {
        provider: "antigravity",
        fromAccountId: "ag-1",
        fromAccountLabel: "ag@example.com",
        targetAccountId: "ag-2",
        targetAccountLabel: "backup@example.com",
        reason: "Quota below 20%",
        createdAt: 1_797_400_123,
      },
      bottleneckPct: 55,
    },
    trayDisplayMode: "dual_compact",
    updatedAt: 1_797_400_500,
  });

  assert.equal(firstMerge.trayDisplayMode, "dual_compact");
  assert.equal(firstMerge.updatedAt, 1_797_400_500);
  assert.equal(firstMerge.codex.autoSwitchConfig.enabled, false);
  assert.equal(firstMerge.antigravity.autoSwitchConfig.enabled, true);
  assert.equal(firstMerge.antigravity.autoSwitchConfig.thresholdPct, 20);
  assert.equal(firstMerge.antigravity.accounts[0]?.bottleneckPct, 55);
  assert.equal(firstMerge.antigravity.pendingSwitch?.targetAccountId, "ag-2");

  // Full payload update preserves per-provider independence and clears pendingSwitch when null.
  const fullIncoming: StateSyncedPayload = {
    codex: {
      provider: "codex",
      accounts: [],
      activeAccountId: null,
      autoSwitchConfig: {
        ...DEFAULT_AUTO_SWITCH_CONFIG,
        enabled: true,
        thresholdPct: 12,
        cooldownMins: 30,
      },
      pendingSwitch: null,
      bottleneckPct: 82,
    },
    antigravity: {
      ...firstMerge.antigravity,
      pendingSwitch: null,
    },
    trayDisplayMode: "dual_compact",
    updatedAt: 1_797_400_999,
  };

  const secondMerge = applySyncedPayload(firstMerge, fullIncoming);
  assert.equal(secondMerge.codex.autoSwitchConfig.enabled, true);
  assert.equal(secondMerge.codex.autoSwitchConfig.thresholdPct, 12);
  assert.equal(secondMerge.codex.autoSwitchConfig.cooldownMins, 30);
  assert.equal(secondMerge.antigravity.autoSwitchConfig.enabled, true);
  assert.equal(secondMerge.antigravity.autoSwitchConfig.thresholdPct, 20);
  assert.equal(secondMerge.antigravity.pendingSwitch, null);
  assert.equal(
    formatDualCompactTitle(secondMerge.codex.bottleneckPct, secondMerge.antigravity.bottleneckPct),
    "C:82% A:55%"
  );
});

test("extractAntigravityPoolSummary extracts Gemini and Claude/GPT 5h/weekly pools and minimums", () => {
  const summary = extractAntigravityPoolSummary([
    { id: "gemini_5h", label: "Gemini 5h", remainingPct: 94 },
    { id: "gemini_weekly", label: "Gemini Weekly", remainingPct: 87 },
    { id: "claude_gpt_5h", label: "Claude / GPT 5h", remainingPct: 60 },
    { id: "claude_gpt_weekly", label: "Claude / GPT Weekly", remainingPct: 75 },
  ]);
  assert.deepEqual(summary, {
    gemini5h: 94,
    geminiWeekly: 87,
    claudeGpt5h: 60,
    claudeGptWeekly: 75,
    geminiMin: 87,
    claudeGptMin: 60,
  });
});

test("mergeUnifiedCodexAccountIntoUsage merges fresh scheduler quotas without discarding credits", () => {
  const prev = {
    account_id: "codex-1",
    plan_type: "plus",
    primary_used_percent: 10,
    primary_window_minutes: 300,
    primary_resets_at: 1000,
    secondary_used_percent: 20,
    secondary_window_minutes: 10_080,
    secondary_resets_at: 2000,
    has_credits: true,
    unlimited_credits: false,
    credits_balance: "$12.00",
    error: null,
  };
  const merged = mergeUnifiedCodexAccountIntoUsage(prev, {
    id: "codex-1",
    provider: "codex",
    name: "Primary",
    email: "dev@example.com",
    planType: "pro",
    isActive: true,
    status: "ok",
    quotas: [
      { id: "codex_5h", label: "Codex 5h", remainingPct: 70, resetAt: 1500, windowSeconds: 18_000 },
      { id: "codex_weekly", label: "Codex weekly", remainingPct: 45, resetAt: 2500, windowSeconds: 604_800 },
    ],
    bottleneckPct: 45,
    warmedUp: true,
  });
  assert.equal(merged?.plan_type, "pro");
  assert.equal(merged?.primary_used_percent, 30);
  assert.equal(merged?.primary_resets_at, 1500);
  assert.equal(merged?.secondary_used_percent, 55);
  assert.equal(merged?.secondary_resets_at, 2500);
  assert.equal(merged?.credits_balance, "$12.00");
  assert.equal(merged?.error, null);

  // Empty quotas with status "ok" preserve existing cached usage instead of wiping it.
  const preserved = mergeUnifiedCodexAccountIntoUsage(prev, {
    id: "codex-1",
    provider: "codex",
    name: "Primary",
    email: "dev@example.com",
    planType: "plus",
    isActive: true,
    status: "ok",
    quotas: [],
    bottleneckPct: null,
    warmedUp: false,
  });
  assert.equal(preserved, prev);
});
