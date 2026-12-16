import type { AccountStatus, QuotaMetric } from "./account";

export interface CopilotAccountView {
  id: string;
  login: string;
  name: string;
  email: string | null;
  planType: string | null;
  isActive: boolean;
  status: AccountStatus;
  statusReason: string | null;
  quotas: QuotaMetric[];
  bottleneckPct: number | null;
  premiumRemaining: number | null;
  premiumEntitlement: number | null;
  quotaResetAt: number | null;
  lastRefreshedAt: number | null;
  lastUsedAt: number | null;
  createdAt: number;
}

export interface CopilotDeviceCodeResponse {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  expiresIn: number;
  interval: number;
}

export interface CopilotOAuthPollResult {
  status: "pending" | "completed" | "expired" | "denied" | "error" | string;
  message: string | null;
  interval: number | null;
  account: CopilotAccountView | null;
}

export interface CursorAccountView {
  id: string;
  name: string;
  email: string | null;
  userId: string | null;
  membershipType: string | null;
  isActive: boolean;
  status: AccountStatus;
  statusReason: string | null;
  quotas: QuotaMetric[];
  bottleneckPct: number | null;
  planUsed: number | null;
  planLimit: number | null;
  onDemandUsed: number | null;
  onDemandLimit: number | null;
  billingCycleEnd: number | null;
  lastRefreshedAt: number | null;
  lastUsedAt: number | null;
  createdAt: number;
}
