export interface SyncConfig {
  enabled: boolean;
  serverUrl: string;
  authToken: string;
  passphrase: string;
  deviceName: string;
  autoSync: boolean;
  intervalMins: number;
  syncCodex: boolean;
  syncAntigravity: boolean;
  syncWorkbuddy: boolean;
  syncCopilot: boolean;
  syncCursor: boolean;
  syncSettings: boolean;
  coordinateRefresh: boolean;
  reportTelemetry: boolean;
  allowRemoteControl: boolean;
  lanUpdateEnabled: boolean;
  lastRevision: number;
  lastSyncedAt: number | null;
  lastSyncMode: string | null;
  lastError: string | null;
}

export interface SyncServerMeta {
  ok: boolean;
  exists: boolean;
  revision: number;
  updatedAt: number | null;
  updatedBy: string | null;
  sizeBytes: number;
  sha256: string | null;
}

export interface SyncRunReceipt {
  mode: "merge" | "push" | "pull" | string;
  revision: number;
  syncedAt: number;
  pushed: boolean;
  pulled: boolean;
  codexCount: number;
  antigravityCount: number;
  workbuddyCount: number;
  copilotCount: number;
  cursorCount: number;
  settingsSynced: boolean;
  message: string;
}

export const DEFAULT_SYNC_CONFIG: SyncConfig = {
  enabled: false,
  serverUrl: "",
  authToken: "",
  passphrase: "",
  deviceName: "",
  autoSync: false,
  intervalMins: 10,
  syncCodex: true,
  syncAntigravity: true,
  syncWorkbuddy: true,
  syncCopilot: true,
  syncCursor: true,
  syncSettings: true,
  coordinateRefresh: true,
  reportTelemetry: true,
  allowRemoteControl: true,
  lanUpdateEnabled: true,
  lastRevision: 0,
  lastSyncedAt: null,
  lastSyncMode: null,
  lastError: null,
};
