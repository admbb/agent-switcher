import test from "node:test";
import assert from "node:assert/strict";
import {
  combineLocalTokenUsage,
  formatCombinedInclusionLabel,
  sumTokenTotals,
} from "../src/lib/localTokenUsageSummary.ts";
import type { LocalTokenUsageReport } from "../src/types/localTokenUsage.ts";

function makeReport(
  source: string,
  overrides: Partial<LocalTokenUsageReport> = {}
): LocalTokenUsageReport {
  return {
    source,
    dataDir: `/mock/${source}`,
    available: true,
    preset: "7d",
    rangeStart: "2026-12-15",
    rangeEnd: "2026-12-21",
    generatedAt: 1700000000,
    sessionCount: 2,
    turnCount: 10,
    totals: {
      inputTokens: 100,
      outputTokens: 20,
      thinkingTokens: 5,
      cacheReadTokens: 40,
      cacheWriteTokens: 10,
      totalTokens: 175,
    },
    daily: [],
    byModel: [],
    sessions: [],
    note: null,
    ...overrides,
  };
}

test("sumTokenTotals accumulates all six token buckets", () => {
  const result = sumTokenTotals([
    {
      inputTokens: 10,
      outputTokens: 2,
      thinkingTokens: 3,
      cacheReadTokens: 4,
      cacheWriteTokens: 5,
      totalTokens: 24,
    },
    {
      inputTokens: 20,
      outputTokens: 8,
      thinkingTokens: 7,
      cacheReadTokens: 6,
      cacheWriteTokens: 0,
      totalTokens: 28, // preserves report's own total rather than recomputing
    },
  ]);

  assert.deepEqual(result, {
    inputTokens: 30,
    outputTokens: 10,
    thinkingTokens: 10,
    cacheReadTokens: 10,
    cacheWriteTokens: 5,
    totalTokens: 52,
  });
});

test("combineLocalTokenUsage merges multiple available agents and computes shares", () => {
  const ag = makeReport("antigravity", {
    sessionCount: 3,
    turnCount: 12,
    totals: {
      inputTokens: 100,
      outputTokens: 50,
      thinkingTokens: 25,
      cacheReadTokens: 200,
      cacheWriteTokens: 25,
      totalTokens: 400,
    },
  });
  const codex = makeReport("codex", {
    sessionCount: 4,
    turnCount: 8,
    totals: {
      inputTokens: 80,
      outputTokens: 20,
      thinkingTokens: 10,
      cacheReadTokens: 50,
      cacheWriteTokens: 0,
      totalTokens: 100,
    },
  });

  const combined = combineLocalTokenUsage([
    { id: "antigravity", label: "Antigravity", report: ag },
    { id: "codex", label: "Codex", report: codex },
  ]);

  assert.equal(combined.hasData, true);
  assert.deepEqual(combined.includedLabels, ["Antigravity", "Codex"]);
  assert.deepEqual(combined.missingLabels, []);
  assert.equal(combined.sessionCount, 7);
  assert.equal(combined.turnCount, 20);
  assert.deepEqual(combined.totals, {
    inputTokens: 180,
    outputTokens: 70,
    thinkingTokens: 35,
    cacheReadTokens: 250,
    cacheWriteTokens: 25,
    totalTokens: 500,
  });
  assert.equal(combined.shares.length, 2);
  assert.equal(combined.shares[0].sharePct, 80);
  assert.equal(combined.shares[1].sharePct, 20);
  assert.equal(formatCombinedInclusionLabel(combined), "Antigravity + Codex");
});

test("combineLocalTokenUsage handles one missing or unavailable agent clearly", () => {
  const codex = makeReport("codex");
  const unavailableAg = makeReport("antigravity", { available: false });

  const combined = combineLocalTokenUsage([
    { id: "antigravity", label: "Antigravity", report: unavailableAg },
    { id: "codex", label: "Codex", report: codex },
  ]);

  assert.equal(combined.hasData, true);
  assert.deepEqual(combined.includedLabels, ["Codex"]);
  assert.deepEqual(combined.missingLabels, ["Antigravity"]);
  assert.equal(combined.totals.totalTokens, 175);
  assert.equal(combined.shares.length, 1);
  assert.equal(combined.shares[0].sharePct, 100);
  assert.equal(
    formatCombinedInclusionLabel(combined),
    "仅含 Codex · Antigravity 不可用"
  );
});

test("combineLocalTokenUsage returns safe zero state when no data or zero totals", () => {
  const empty = combineLocalTokenUsage([
    { id: "antigravity", label: "Antigravity", report: null },
    { id: "codex", label: "Codex", report: null },
  ]);
  assert.equal(empty.hasData, false);
  assert.equal(empty.totals.totalTokens, 0);
  assert.deepEqual(empty.shares, []);
  assert.equal(formatCombinedInclusionLabel(empty), "暂无可用数据");

  const zero = combineLocalTokenUsage([
    {
      id: "antigravity",
      label: "Antigravity",
      report: makeReport("antigravity", {
        sessionCount: 0,
        turnCount: 0,
        totals: {
          inputTokens: 0,
          outputTokens: 0,
          thinkingTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          totalTokens: 0,
        },
      }),
    },
  ]);
  assert.equal(zero.hasData, true);
  assert.equal(zero.shares[0].sharePct, 0);
  assert.equal(Number.isNaN(zero.shares[0].sharePct), false);
});
