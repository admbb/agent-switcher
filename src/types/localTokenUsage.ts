export type LocalUsagePreset = "today" | "7d" | "30d" | "all";

export interface LocalTokenTotals {
  inputTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
}

export interface LocalDailyTokenPoint {
  date: string;
  turnCount: number;
  totals: LocalTokenTotals;
}

export interface LocalModelTokenRow {
  model: string;
  turnCount: number;
  sessionCount: number;
  totals: LocalTokenTotals;
  sharePercent: number;
}

export interface LocalSessionTokenRow {
  sessionId: string;
  title: string;
  workspace: string;
  primaryModel: string;
  lastActiveAt: string | null;
  turnCount: number;
  totals: LocalTokenTotals;
}

export interface LocalTokenUsageReport {
  source: "antigravity" | "codex" | string;
  dataDir: string;
  available: boolean;
  preset: string;
  rangeStart: string | null;
  rangeEnd: string | null;
  generatedAt: number;
  sessionCount: number;
  turnCount: number;
  totals: LocalTokenTotals;
  daily: LocalDailyTokenPoint[];
  byModel: LocalModelTokenRow[];
  dailyByModel?: Record<string, Record<string, LocalTokenTotals>>;
  sessions: LocalSessionTokenRow[];
  note: string | null;
}
