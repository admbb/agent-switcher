export type WorkBuddyVariant = "cn" | "ai";

export type WorkBuddyTarget = "workbuddy" | "cli";

export const WORKBUDDY_UPDATED_EVENT = "workbuddy-updated";

export interface WorkBuddyAccountMeta {
  id: string;
  uid?: string | null;
  nickname?: string | null;
  email?: string | null;
  remark?: string | null;
  displayName?: string | null;
  domain?: string | null;
  variant: WorkBuddyVariant | string;
  isEnterprise?: boolean;
  enterpriseName?: string | null;
  authMode?: string | null;
  expiresAt?: string | number | null;
  refreshExpiresAt?: string | number | null;
  refreshedAt?: string | number | null;
  needsRelogin?: boolean;
  needsReloginReason?: string | null;
  createdAt?: string | number | null;
  updatedAt?: string | number | null;
}

export interface WorkBuddyDesktopStatus {
  variant: WorkBuddyVariant | string;
  running: boolean;
  authFile: string;
  appPath: string;
  current: {
    uid?: string | null;
    nickname?: string | null;
    email?: string | null;
  } | null;
}

export interface CodeBuddyCliStatus {
  configured?: boolean;
  authMode?: string;
  environmentOverride?: boolean;
  helperCurrent?: boolean;
  migrationRequired?: boolean;
  syncPending?: boolean;
  syncInProgress?: boolean;
  settingsPresent?: boolean;
  helperPresent?: boolean;
  helperSupportsAccountIds?: boolean;
  activeIndex?: number | null;
  activeAccountId?: string | null;
  activeAccountName?: string | null;
  activeAccountVariant?: string | null;
  accountCount?: number;
  installed?: boolean;
  helperInstalled?: boolean;
  helperUpToDate?: boolean;
  activeVariant?: string | null;
  settingsPath?: string | null;
  statePath?: string | null;
  hasLiveSession?: boolean;
  error?: string | null;
}

export interface WorkBuddyCreditResource {
  packageCode?: string | null;
  packageName?: string | null;
  total: number;
  remaining: number;
  used: number;
  status?: number | null;
  expireAt?: number | null;
  expired: boolean;
  expiringSoon: boolean;
}

export interface WorkBuddyCreditExpiry {
  ok: boolean;
  accountId?: string | null;
  accountName?: string | null;
  updatedAt?: number | null;
  totalCapacity?: number;
  totalRemaining?: number;
  expiringSoonRemaining?: number;
  expiredRemaining?: number;
  soonestExpireAt?: number | null;
  expiringSoon?: boolean;
  expired?: boolean;
  resources?: WorkBuddyCreditResource[];
  error?: string | null;
}

export interface WorkBuddyCheckinStatus {
  checked_in?: boolean;
  checkedIn?: boolean;
  todayCheckedIn?: boolean;
  status?: string | null;
  message?: string | null;
  error?: string | null;
  variant?: string | null;
  credit?: number | null;
}

export interface WorkBuddyTravelStatus {
  ok?: boolean;
  supported?: boolean;
  state?: string | null;
  status?: string | null;
  label?: string | null;
  reason?: string | null;
  locationName?: string | null;
  departAt?: number | null;
  arriveAt?: number | null;
  serverNow?: number | null;
  dailyLimitReached?: boolean;
  recordId?: number | null;
  rewardCredit?: number | null;
  error?: string | null;
}

export interface WorkBuddyGrowthTask {
  code: string;
  title: string;
  description: string;
  status: string;
  claimed: boolean;
  locked: boolean;
  claimable: boolean;
  current: number | null;
  target: number | null;
  rewardCredit: number | null;
  rewardEnergy: number | null;
  hasReward: boolean;
}

export interface WorkBuddyGrowthTaskClaimResult {
  code: string;
  ok: boolean;
  already: boolean;
  credit: number | null;
  energy: number | null;
  error: string | null;
}

export interface WorkBuddyAccountTaskPolicy {
  autoCheckin: boolean;
  autoTravel: boolean;
  autoGrowthTasks: boolean;
}

export interface WorkBuddyAutoTasksConfig {
  enabled: boolean;
  autoCheckinEnabled: boolean;
  autoTravelEnabled: boolean;
  autoGrowthTasksEnabled: boolean;
  perAccount: Record<string, WorkBuddyAccountTaskPolicy>;
}

export interface WorkBuddyAutoRotateConfig {
  enabled: boolean;
  check_interval_minutes: number;
  cooldown_minutes: number;
  min_gap_hours: number;
  min_urgency_hours: number;
  active_guard_minutes?: number;
  min_remaining_credits: number;
}

export interface WorkBuddyRotateStatus {
  enabled?: boolean;
  lastCheckAt?: number | null;
  lastSwitchAt?: number | null;
  running?: boolean;
}

export interface WorkBuddyRotateLog {
  ts?: number;
  time?: string;
  action?: string;
  reason?: string;
  fromAccount?: string;
  toAccount?: string;
  targetName?: string;
  detail?: string;
}

export interface OfficialModelUsage {
  model: string;
  requestCount: number;
  credit: number;
}

export interface OfficialDailyPoint {
  date: string;
  usage: number;
  models: OfficialModelUsage[];
}

export interface OfficialAccountUsage {
  accountId: string;
  accountName: string;
  ok: boolean;
  requestCount: number;
  detailTruncated: boolean;
  usageToday: number | null;
  usage7Days: number | null;
  usageThisMonth: number | null;
  error: string | null;
  reportedTotal: number | null;
  fetchedCount: number;
  models: OfficialModelUsage[];
  daily: OfficialDailyPoint[];
}

export interface OfficialRequestRow {
  accountId: string;
  accountName: string;
  requestId: string;
  credit: number;
  model: string;
  client: string;
  requestTime: string;
}

export interface OfficialUsageProjection {
  status: "complete" | "partial" | "unavailable" | string;
  rangeStart: string;
  rangeEnd: string;
  collectedAt: number;
  summary: {
    usageToday: number;
    usage7Days: number;
    usageThisMonth: number;
  };
  daily: OfficialDailyPoint[];
  accounts: OfficialAccountUsage[];
  requests: OfficialRequestRow[];
  models: OfficialModelUsage[];
  detailLimitPerAccount?: number;
  errors?: Array<{ accountId: string; accountName: string; error: string }>;
}

export interface WorkBuddyCreditStatistics {
  generatedAt: number;
  retentionDays?: number;
  coverageStartAt?: number | null;
  summary: {
    currentRemaining: number;
    currentCapacity: number;
    usageToday: number;
    usage7Days: number;
    usageThisMonth: number;
    todayCheckedInAccounts: number;
    todaySuccess: number;
    todayAlready: number;
    todayFailed: number;
  };
  daily?: Array<{ date: string; usage: number }>;
  accounts?: Array<{
    accountId: string;
    accountName: string;
    variant?: string;
    currentRemaining?: number;
    currentCapacity?: number;
    usageToday?: number;
    usage7Days?: number;
    usageThisMonth?: number;
  }>;
  officialUsage?: OfficialUsageProjection | null;
}

export interface WorkBuddyOneClickAccountResult {
  accountId: string;
  accountName: string;
  variant: string;
  checkinStatus: string;
  checkinCredit: number | null;
  travelAction: string;
  travelCredit: number | null;
  tasksAccepted: number;
  tasksClaimed: number;
  tasksCredit: number;
  errors: string[];
}

export interface WorkBuddyOneClickSummary {
  totalAccounts: number;
  processedAccounts: number;
  checkedInCount: number;
  travelDepartedCount: number;
  travelClaimedCount: number;
  tasksAcceptedCount: number;
  tasksClaimedCount: number;
  totalClaimedCredits: number;
  results: WorkBuddyOneClickAccountResult[];
}

export interface WorkBuddySnapshot {
  accounts: WorkBuddyAccountMeta[];
  cnStatus: WorkBuddyDesktopStatus;
  aiStatus: WorkBuddyDesktopStatus;
  cliStatus: CodeBuddyCliStatus;
  creditsById: Record<string, WorkBuddyCreditExpiry>;
  checkinById: Record<string, WorkBuddyCheckinStatus>;
  travelById: Record<string, WorkBuddyTravelStatus>;
  autoTasksConfig: WorkBuddyAutoTasksConfig;
  autoRotateConfig: WorkBuddyAutoRotateConfig;
  rotateStatus: WorkBuddyRotateStatus;
  updatedAt: number;
}

export const DEFAULT_WB_AUTO_TASKS_CONFIG: WorkBuddyAutoTasksConfig = {
  enabled: false,
  autoCheckinEnabled: false,
  autoTravelEnabled: false,
  autoGrowthTasksEnabled: false,
  perAccount: {},
};

export const DEFAULT_WB_AUTO_ROTATE_CONFIG: WorkBuddyAutoRotateConfig = {
  enabled: false,
  check_interval_minutes: 5,
  cooldown_minutes: 120,
  min_gap_hours: 24,
  min_urgency_hours: 72,
  min_remaining_credits: 0,
};
