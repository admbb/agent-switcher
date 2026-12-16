import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  EXPIRING_SOON_WINDOW_MS,
  filterOfficialUsageByVariant,
  formatCredits,
  formatExpiryCountdown,
  getAccountTaskPolicy,
  isExpiringWithin7Days,
  normalizeWorkBuddyVariant,
  sortWorkBuddyAccounts,
} from "../src/lib/workbuddy.ts";
import type {
  OfficialUsageProjection,
  WorkBuddyAccountMeta,
  WorkBuddyCreditExpiry,
} from "../src/types/workbuddy.ts";

describe("WorkBuddy expiry highlight and 7-day priority sorting", () => {
  const now = 1_750_000_000_000;
  const day = 24 * 3_600_000;

  it("highlights accounts with remaining credits expiring within 7 days", () => {
    const expiringSoon: WorkBuddyCreditExpiry = {
      ok: true,
      totalRemaining: 120,
      soonestExpireAt: now + 3 * day,
      expiringSoon: true,
      expiringSoonRemaining: 50,
    };
    const farFuture: WorkBuddyCreditExpiry = {
      ok: true,
      totalRemaining: 500,
      soonestExpireAt: now + 30 * day,
      expiringSoon: false,
      expiringSoonRemaining: 0,
    };
    const zeroRemaining: WorkBuddyCreditExpiry = {
      ok: true,
      totalRemaining: 0,
      soonestExpireAt: now + 2 * day,
      expiringSoon: true,
      expiringSoonRemaining: 0,
    };

    assert.equal(isExpiringWithin7Days(expiringSoon, now), true);
    assert.equal(isExpiringWithin7Days(farFuture, now), false);
    assert.equal(isExpiringWithin7Days(zeroRemaining, now), false);
    assert.equal(EXPIRING_SOON_WINDOW_MS, 7 * day);
  });

  it("sorts 7-day expiring accounts first ordered by soonest expiry", () => {
    const accounts: WorkBuddyAccountMeta[] = [
      { id: "far", nickname: "长期号", variant: "cn" },
      { id: "soon-5d", nickname: "5天到期", variant: "cn" },
      { id: "soon-2d", nickname: "2天到期", variant: "cn" },
      { id: "no-expiry", nickname: "无期限高余额", variant: "cn" },
    ];
    const creditsById: Record<string, WorkBuddyCreditExpiry> = {
      far: { ok: true, totalRemaining: 300, soonestExpireAt: now + 20 * day, expiringSoon: false },
      "soon-5d": {
        ok: true,
        totalRemaining: 80,
        soonestExpireAt: now + 5 * day,
        expiringSoon: true,
        expiringSoonRemaining: 80,
      },
      "soon-2d": {
        ok: true,
        totalRemaining: 40,
        soonestExpireAt: now + 2 * day,
        expiringSoon: true,
        expiringSoonRemaining: 40,
      },
      "no-expiry": { ok: true, totalRemaining: 1000, soonestExpireAt: null, expiringSoon: false },
    };

    const sorted = sortWorkBuddyAccounts(accounts, creditsById, "expiry_asc", now);
    assert.deepEqual(
      sorted.map((a) => a.id),
      ["soon-2d", "soon-5d", "far", "no-expiry"]
    );
  });

  it("normalizes variants and formats countdown/credits cleanly", () => {
    assert.equal(normalizeWorkBuddyVariant("cn"), "cn");
    assert.equal(normalizeWorkBuddyVariant("ai"), "ai");
    assert.equal(normalizeWorkBuddyVariant("intl"), "ai");
    assert.equal(normalizeWorkBuddyVariant("global"), "ai");
    assert.equal(normalizeWorkBuddyVariant(undefined), "cn");

    assert.equal(formatExpiryCountdown(now + 2 * day, now), "剩 2 天");
    assert.equal(formatExpiryCountdown(now + 5 * 3_600_000, now), "剩 5 小时");
    assert.equal(formatExpiryCountdown(now - 1000, now), "已过期");
    assert.equal(formatCredits(12.5), "12.5");
    assert.equal(formatCredits(null), "--");
  });

  it("defaults per-account auto-task policy to enabled unless explicitly overridden", () => {
    const policy = getAccountTaskPolicy(
      {
        enabled: true,
        autoCheckinEnabled: true,
        autoTravelEnabled: true,
        autoGrowthTasksEnabled: true,
        perAccount: {
          "acc-1": { autoCheckin: true, autoTravel: false, autoGrowthTasks: true },
        },
      },
      "acc-1"
    );
    assert.equal(policy.autoCheckin, true);
    assert.equal(policy.autoTravel, false);
    assert.equal(policy.autoGrowthTasks, true);

    const fallback = getAccountTaskPolicy(null, "acc-2");
    assert.deepEqual(fallback, { autoCheckin: true, autoTravel: true, autoGrowthTasks: true });
  });

  it("filters official usage statistics cleanly by WorkBuddy variant", () => {
    const accounts: WorkBuddyAccountMeta[] = [
      { id: "cn-1", nickname: "CN", variant: "cn" },
      { id: "ai-1", nickname: "AI", variant: "ai" },
    ];
    const official: OfficialUsageProjection = {
      status: "complete",
      rangeStart: "2026-11-01",
      rangeEnd: "2026-12-01",
      collectedAt: now,
      summary: { usageToday: 15, usage7Days: 35, usageThisMonth: 55 },
      daily: [
        { date: "2026-12-01", usage: 15, models: [] },
      ],
      models: [
        { model: "glm-5", requestCount: 5, credit: 10 },
        { model: "claude", requestCount: 2, credit: 5 },
      ],
      accounts: [
        {
          accountId: "cn-1",
          accountName: "CN",
          ok: true,
          requestCount: 5,
          detailTruncated: false,
          usageToday: 10,
          usage7Days: 20,
          usageThisMonth: 30,
          error: null,
          reportedTotal: 5,
          fetchedCount: 5,
          models: [{ model: "glm-5", requestCount: 5, credit: 10 }],
          daily: [{ date: "2026-12-01", usage: 10, models: [{ model: "glm-5", requestCount: 5, credit: 10 }] }],
        },
        {
          accountId: "ai-1",
          accountName: "AI",
          ok: true,
          requestCount: 2,
          detailTruncated: false,
          usageToday: 5,
          usage7Days: 15,
          usageThisMonth: 25,
          error: null,
          reportedTotal: 2,
          fetchedCount: 2,
          models: [{ model: "claude", requestCount: 2, credit: 5 }],
          daily: [{ date: "2026-12-01", usage: 5, models: [{ model: "claude", requestCount: 2, credit: 5 }] }],
        },
      ],
      requests: [
        {
          accountId: "cn-1",
          accountName: "CN",
          requestId: "r1",
          credit: 10,
          model: "glm-5",
          client: "workbuddy",
          requestTime: "2026-12-01 10:00:00",
        },
        {
          accountId: "ai-1",
          accountName: "AI",
          requestId: "r2",
          credit: 5,
          model: "claude",
          client: "cli",
          requestTime: "2026-12-01 11:00:00",
        },
      ],
    };

    const cnOnly = filterOfficialUsageByVariant(official, "cn", accounts);
    assert.ok(cnOnly);
    assert.equal(cnOnly.summary.usageToday, 10);
    assert.equal(cnOnly.accounts.length, 1);
    assert.equal(cnOnly.requests.length, 1);
    assert.equal(cnOnly.models[0]?.model, "glm-5");
  });
});
