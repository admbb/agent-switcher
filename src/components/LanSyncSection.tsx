import { useCallback, useEffect, useState } from "react";
import { invokeBackend } from "../lib/platform";
import {
  DEFAULT_SYNC_CONFIG,
  type SyncConfig,
  type SyncRunReceipt,
  type SyncServerMeta,
} from "../types";
import { CHECK_FOR_UPDATES_EVENT } from "./UpdateChecker";

function formatSyncTime(ts: number | null): string {
  if (!ts) return "尚未同步";
  const d = new Date(ts * 1000);
  if (Number.isNaN(d.getTime())) return "尚未同步";
  return d.toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function formatBytes(bytes: number): string {
  if (!bytes) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function LanSyncSection() {
  const [config, setConfig] = useState<SyncConfig>(DEFAULT_SYNC_CONFIG);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [reportingTelemetry, setReportingTelemetry] = useState(false);
  const [syncingMode, setSyncingMode] = useState<"merge" | "push" | "pull" | null>(null);
  const [showSecrets, setShowSecrets] = useState(false);
  const [showDeployHint, setShowDeployHint] = useState(false);
  const [showHaHint, setShowHaHint] = useState(false);
  const [confirmOverwrite, setConfirmOverwrite] = useState<"push" | "pull" | null>(null);
  const [meta, setMeta] = useState<SyncServerMeta | null>(null);
  const [receipt, setReceipt] = useState<SyncRunReceipt | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const loadConfig = useCallback(async () => {
    setLoading(true);
    try {
      const loaded = await invokeBackend<SyncConfig>("get_sync_config");
      if (loaded) {
        setConfig({ ...DEFAULT_SYNC_CONFIG, ...loaded });
      }
      setError(null);
    } catch (err) {
      setError(String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadConfig();
  }, [loadConfig]);

  const persistConfig = async (next: SyncConfig, silent = false): Promise<SyncConfig | null> => {
    setSaving(true);
    if (!silent) {
      setNotice(null);
      setError(null);
    }
    try {
      const saved = await invokeBackend<SyncConfig>("save_sync_config", { config: next });
      setConfig({ ...DEFAULT_SYNC_CONFIG, ...saved });
      if (!silent) {
        setNotice("同步配置已保存");
      }
      return saved;
    } catch (err) {
      setError(String(err));
      return null;
    } finally {
      setSaving(false);
    }
  };

  const handleTestConnection = async () => {
    setTesting(true);
    setError(null);
    setNotice(null);
    try {
      const result = await invokeBackend<SyncServerMeta>("sync_test_connection", {
        serverUrl: config.serverUrl,
        authToken: config.authToken,
      });
      setMeta(result);
      setNotice(
        result.exists
          ? `连接成功：云端版本 #${result.revision}（${formatBytes(result.sizeBytes)}，由 ${result.updatedBy || "未知设备"} 更新于 ${formatSyncTime(result.updatedAt)}）`
          : "连接成功：服务器正常在线（云端尚无备份，可点击“智能合并同步”首次上传）"
      );
    } catch (err) {
      setMeta(null);
      setError(String(err));
    } finally {
      setTesting(false);
    }
  };

  const handleReportTelemetry = async () => {
    setReportingTelemetry(true);
    setError(null);
    setNotice(null);
    try {
      const saved = await persistConfig(config, true);
      if (!saved) return;
      const res = await invokeBackend<{ summary?: { onlineDevices?: number; totalAccounts?: number } }>(
        "sync_report_telemetry"
      );
      const total = res?.summary?.totalAccounts ?? 0;
      const online = res?.summary?.onlineDevices ?? 1;
      setNotice(`状态已上报至 Docker（在线设备 ${online} 台，汇总账号 ${total} 个，Home Assistant 可立即读取）`);
    } catch (err) {
      setError(String(err));
    } finally {
      setReportingTelemetry(false);
    }
  };

  const handleRunSync = async (mode: "merge" | "push" | "pull") => {
    if ((mode === "push" || mode === "pull") && confirmOverwrite !== mode) {
      setConfirmOverwrite(mode);
      return;
    }
    setConfirmOverwrite(null);
    setSyncingMode(mode);
    setError(null);
    setNotice(null);
    try {
      const saved = await persistConfig(config, true);
      if (!saved) return;
      const res = await invokeBackend<SyncRunReceipt>("sync_now", { mode });
      setReceipt(res);
      setNotice(res.message);
      await loadConfig();
    } catch (err) {
      setError(String(err));
    } finally {
      setSyncingMode(null);
    }
  };

  const busy = loading || saving || testing || reportingTelemetry || syncingMode !== null;
  const inputClass =
    "w-full rounded-lg border border-gray-300 dark:border-gray-700 bg-white dark:bg-gray-800 px-3 py-1.5 text-xs text-gray-900 dark:text-gray-100 focus:outline-none focus:ring-2 focus:ring-gray-900/15 dark:focus:ring-gray-100/20 disabled:opacity-50";
  const normalizedBase = (config.serverUrl.trim() || "http://你的服务器IP:8787").replace(/\/+$/, "");

  return (
    <div className="space-y-3 rounded-xl border border-gray-200 bg-gray-50/70 p-3.5 dark:border-gray-800 dark:bg-gray-950/40">
      <div className="flex items-start justify-between gap-3">
        <div>
          <p className="text-sm font-medium text-gray-900 dark:text-gray-100">
            局域网多设备同步与协调（Docker + Home Assistant）
          </p>
          <p className="text-[11px] text-gray-500 dark:text-gray-400">
            凭证本地 XChaCha20-Poly1305 端到端加密同步；非敏感额度状态可上报至 Docker 供多端防重复刷新及 Home Assistant API 调用。
          </p>
        </div>
        <label className="inline-flex shrink-0 items-center gap-1.5 text-xs font-medium text-gray-800 dark:text-gray-200">
          <input
            type="checkbox"
            checked={config.enabled}
            disabled={busy}
            onChange={(e) => {
              const next = { ...config, enabled: e.target.checked };
              setConfig(next);
              void persistConfig(next, true);
            }}
            className="h-4 w-4 accent-emerald-600"
          />
          启用
        </label>
      </div>

      <div className="grid grid-cols-1 gap-2.5">
        <div>
          <label className="mb-1 block text-[11px] font-medium text-gray-700 dark:text-gray-300">
            同步服务器地址
          </label>
          <input
            type="text"
            value={config.serverUrl}
            disabled={busy}
            placeholder="例如 http://192.168.1.100:8787"
            onChange={(e) => setConfig((prev) => ({ ...prev, serverUrl: e.target.value }))}
            className={inputClass}
          />
        </div>

        <div className="grid grid-cols-2 gap-2.5">
          <div>
            <label className="mb-1 block text-[11px] font-medium text-gray-700 dark:text-gray-300">
              访问密钥（SYNC_TOKEN）
            </label>
            <input
              type={showSecrets ? "text" : "password"}
              value={config.authToken}
              disabled={busy}
              placeholder="与服务器 SYNC_TOKEN 一致"
              onChange={(e) => setConfig((prev) => ({ ...prev, authToken: e.target.value }))}
              className={inputClass}
            />
          </div>
          <div>
            <label className="mb-1 block text-[11px] font-medium text-gray-700 dark:text-gray-300">
              端到端加密口令（可选）
            </label>
            <input
              type={showSecrets ? "text" : "password"}
              value={config.passphrase}
              disabled={busy}
              placeholder="留空则默认由访问密钥派生"
              onChange={(e) => setConfig((prev) => ({ ...prev, passphrase: e.target.value }))}
              className={inputClass}
            />
          </div>
        </div>

        <div className="grid grid-cols-2 gap-2.5 items-end">
          <div>
            <label className="mb-1 block text-[11px] font-medium text-gray-700 dark:text-gray-300">
              本机设备名
            </label>
            <input
              type="text"
              value={config.deviceName}
              disabled={busy}
              placeholder="例如 MacBook-Pro"
              onChange={(e) => setConfig((prev) => ({ ...prev, deviceName: e.target.value }))}
              className={inputClass}
            />
          </div>
          <div className="flex flex-wrap items-center justify-end gap-2.5 pb-1">
            <label className="inline-flex items-center gap-1.5 text-[11px] text-gray-600 dark:text-gray-400 cursor-pointer">
              <input
                type="checkbox"
                checked={showSecrets}
                onChange={(e) => setShowSecrets(e.target.checked)}
                className="h-3.5 w-3.5 accent-gray-700"
              />
              显示密钥
            </label>
            <button
              type="button"
              onClick={() => setShowHaHint((v) => !v)}
              className="text-[11px] font-medium text-emerald-700 underline decoration-emerald-400 underline-offset-2 hover:text-emerald-900 dark:text-emerald-400"
            >
              {showHaHint ? "隐藏 HA API" : "Home Assistant API"}
            </button>
            <button
              type="button"
              onClick={() => setShowDeployHint((v) => !v)}
              className="text-[11px] font-medium text-gray-600 underline decoration-gray-400 underline-offset-2 hover:text-gray-900 dark:text-gray-400 dark:hover:text-gray-100"
            >
              {showDeployHint ? "隐藏部署" : "Docker 部署"}
            </button>
          </div>
        </div>

        {showHaHint && (
          <div className="rounded-lg border border-emerald-200 bg-white p-2.5 text-[11px] text-gray-700 dark:border-emerald-900/50 dark:bg-gray-900 dark:text-gray-300 space-y-1.5">
            <p className="font-semibold text-gray-900 dark:text-gray-100">
              Home Assistant / 外部设备只读 API 端点（支持 Bearer Token 或 ?token=）
            </p>
            <ul className="space-y-1 font-mono text-[10px] text-gray-700 dark:text-gray-300">
              <li>汇总 JSON：{normalizedBase}/api/v1/ha/summary</li>
              <li>传感器列表：{normalizedBase}/api/v1/ha/sensors</li>
              <li>单平台详情：{normalizedBase}/api/v1/providers/copilot（codex/antigravity/workbuddy/copilot/cursor）</li>
              <li>HA YAML 模板：{normalizedBase}/api/v1/ha/config-yaml</li>
              <li>多端协调状态：{normalizedBase}/api/v1/coord/status</li>
            </ul>
            <p className="text-[10px] text-gray-500 dark:text-gray-400">
              建议在 Docker 环境变量中额外设置只读 <code className="font-mono">READ_TOKEN</code> 给 Home Assistant 使用，与写入密钥隔离。
            </p>
          </div>
        )}

        {showDeployHint && (
          <div className="rounded-lg border border-gray-200 bg-white p-2.5 text-[11px] text-gray-600 dark:border-gray-800 dark:bg-gray-900 dark:text-gray-300 space-y-1">
            <p className="font-medium text-gray-800 dark:text-gray-200">
              在局域网 Linux / NAS 服务器上执行：
            </p>
            <pre className="overflow-x-auto rounded bg-gray-100 px-2 py-1.5 font-mono text-[10px] text-gray-800 dark:bg-gray-800 dark:text-gray-200">
{`docker compose pull && docker compose up -d`}
            </pre>
            <p className="text-[10px] text-gray-500 dark:text-gray-400">
              数据持久化至 /data（含 vault.json、history/ 与 telemetry.json），内置多客户端防重复刷新租约协调。
            </p>
          </div>
        )}

        <div>
          <p className="mb-1.5 text-[11px] font-medium text-gray-700 dark:text-gray-300">
            同步范围
          </p>
          <div className="flex flex-wrap gap-x-4 gap-y-1.5 text-xs text-gray-700 dark:text-gray-300">
            <label className="inline-flex items-center gap-1.5">
              <input
                type="checkbox"
                checked={config.syncCodex}
                disabled={busy}
                onChange={(e) => setConfig((prev) => ({ ...prev, syncCodex: e.target.checked }))}
                className="h-3.5 w-3.5 accent-emerald-600"
              />
              Codex
            </label>
            <label className="inline-flex items-center gap-1.5">
              <input
                type="checkbox"
                checked={config.syncAntigravity}
                disabled={busy}
                onChange={(e) =>
                  setConfig((prev) => ({ ...prev, syncAntigravity: e.target.checked }))
                }
                className="h-3.5 w-3.5 accent-emerald-600"
              />
              Antigravity
            </label>
            <label className="inline-flex items-center gap-1.5">
              <input
                type="checkbox"
                checked={config.syncWorkbuddy}
                disabled={busy}
                onChange={(e) =>
                  setConfig((prev) => ({ ...prev, syncWorkbuddy: e.target.checked }))
                }
                className="h-3.5 w-3.5 accent-emerald-600"
              />
              WorkBuddy
            </label>
            <label className="inline-flex items-center gap-1.5">
              <input
                type="checkbox"
                checked={config.syncCopilot}
                disabled={busy}
                onChange={(e) =>
                  setConfig((prev) => ({ ...prev, syncCopilot: e.target.checked }))
                }
                className="h-3.5 w-3.5 accent-emerald-600"
              />
              GitHub Copilot
            </label>
            <label className="inline-flex items-center gap-1.5">
              <input
                type="checkbox"
                checked={config.syncCursor}
                disabled={busy}
                onChange={(e) =>
                  setConfig((prev) => ({ ...prev, syncCursor: e.target.checked }))
                }
                className="h-3.5 w-3.5 accent-emerald-600"
              />
              Cursor
            </label>
            <label className="inline-flex items-center gap-1.5">
              <input
                type="checkbox"
                checked={config.syncSettings}
                disabled={busy}
                onChange={(e) =>
                  setConfig((prev) => ({ ...prev, syncSettings: e.target.checked }))
                }
                className="h-3.5 w-3.5 accent-emerald-600"
              />
              应用与切号设置
            </label>
          </div>
        </div>

        <div className="space-y-1.5 rounded-lg border border-gray-200/80 bg-white/70 p-2.5 dark:border-gray-800 dark:bg-gray-900/50">
          <label className="flex items-center gap-1.5 text-xs text-gray-800 dark:text-gray-200">
            <input
              type="checkbox"
              checked={config.coordinateRefresh}
              disabled={busy}
              onChange={(e) =>
                setConfig((prev) => ({ ...prev, coordinateRefresh: e.target.checked }))
              }
              className="h-3.5 w-3.5 accent-emerald-600"
            />
            多客户端协调刷新（Codex 按账号共享额度，需要同时开启下方状态上报）
          </label>
          <label className="flex items-center gap-1.5 text-xs text-gray-800 dark:text-gray-200">
            <input
              type="checkbox"
              checked={config.reportTelemetry}
              disabled={busy}
              onChange={(e) =>
                setConfig((prev) => ({ ...prev, reportTelemetry: e.target.checked }))
              }
              className="h-3.5 w-3.5 accent-emerald-600"
            />
            向 Docker 上报账号名称、邮箱和额度（供局域网设备复用，不含登录令牌）
          </label>
          <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
            <label className="flex items-center gap-1.5 text-xs text-gray-800 dark:text-gray-200">
              <input
                type="checkbox"
                checked={config.lanUpdateEnabled}
                disabled={busy}
                onChange={(e) =>
                  setConfig((prev) => ({ ...prev, lanUpdateEnabled: e.target.checked }))
                }
                className="h-3.5 w-3.5 accent-emerald-600"
              />
              优先从局域网同步服务检查热更新（自动校验签名，不可用时回退 GitHub）
            </label>
            <button
              type="button"
              disabled={busy || !config.serverUrl.trim()}
              onClick={async () => {
                const saved = await persistConfig(config, true);
                if (!saved) return;
                window.dispatchEvent(new Event(CHECK_FOR_UPDATES_EVENT));
              }}
              className="rounded-md border border-gray-300 bg-white px-2 py-0.5 text-[11px] font-medium text-gray-700 transition-colors hover:bg-gray-100 disabled:opacity-50 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-200 dark:hover:bg-gray-700"
            >
              立即检查更新
            </button>
          </div>
          {config.lanUpdateEnabled && (
            <p className="pl-5 text-[10px] font-mono text-gray-500 dark:text-gray-400 break-all">
              清单端点：{normalizedBase}/api/v1/updates/latest.json
            </p>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
          <label className="inline-flex items-center gap-1.5 text-xs text-gray-700 dark:text-gray-300">
            <input
              type="checkbox"
              checked={config.autoSync}
              disabled={busy}
              onChange={(e) => setConfig((prev) => ({ ...prev, autoSync: e.target.checked }))}
              className="h-3.5 w-3.5 accent-emerald-600"
            />
            启动与定时自动合并同步
          </label>
          <div className="inline-flex items-center gap-1.5 text-xs text-gray-600 dark:text-gray-400">
            <span>间隔</span>
            <input
              type="number"
              min={1}
              max={1440}
              value={config.intervalMins}
              disabled={busy || !config.autoSync}
              onChange={(e) => {
                const parsed = Number.parseInt(e.target.value, 10);
                setConfig((prev) => ({
                  ...prev,
                  intervalMins: Number.isFinite(parsed) ? Math.max(1, Math.min(1440, parsed)) : 10,
                }));
              }}
              className="w-16 rounded-md border border-gray-300 dark:border-gray-700 bg-white dark:bg-gray-800 px-2 py-0.5 text-xs text-center text-gray-900 dark:text-gray-100 disabled:opacity-50"
            />
            <span>分钟</span>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 pt-1">
          <button
            type="button"
            disabled={busy || !config.serverUrl.trim() || !config.authToken.trim()}
            onClick={() => void handleRunSync("merge")}
            className="rounded-lg bg-gray-900 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-gray-800 disabled:opacity-50 dark:bg-gray-100 dark:text-gray-900 dark:hover:bg-gray-200"
          >
            {syncingMode === "merge" ? "同步中..." : "立即智能合并同步"}
          </button>
          <button
            type="button"
            disabled={busy || !config.serverUrl.trim() || !config.authToken.trim()}
            onClick={() => void handleReportTelemetry()}
            className="rounded-lg border border-emerald-300 bg-emerald-50 px-2.5 py-1.5 text-xs font-medium text-emerald-800 transition-colors hover:bg-emerald-100 disabled:opacity-50 dark:border-emerald-800 dark:bg-emerald-950/40 dark:text-emerald-300 dark:hover:bg-emerald-900/40"
          >
            {reportingTelemetry ? "上报中..." : "上报状态给 HA"}
          </button>
          <button
            type="button"
            disabled={busy || !config.serverUrl.trim() || !config.authToken.trim()}
            onClick={() => void handleTestConnection()}
            className="rounded-lg border border-gray-300 bg-white px-2.5 py-1.5 text-xs font-medium text-gray-800 transition-colors hover:bg-gray-100 disabled:opacity-50 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-100 dark:hover:bg-gray-700"
          >
            {testing ? "测试中..." : "测试连接"}
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => void persistConfig(config)}
            className="rounded-lg border border-gray-300 bg-white px-2.5 py-1.5 text-xs font-medium text-gray-800 transition-colors hover:bg-gray-100 disabled:opacity-50 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-100 dark:hover:bg-gray-700"
          >
            {saving ? "保存中..." : "保存配置"}
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={busy || !config.serverUrl.trim() || !config.authToken.trim()}
            onClick={() => void handleRunSync("push")}
            className={`rounded-lg border px-2.5 py-1 text-[11px] font-medium transition-colors disabled:opacity-50 ${
              confirmOverwrite === "push"
                ? "border-amber-500 bg-amber-50 text-amber-800 dark:bg-amber-950/40 dark:text-amber-200"
                : "border-gray-200 bg-white text-gray-600 hover:bg-gray-100 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-300 dark:hover:bg-gray-700"
            }`}
          >
            {syncingMode === "push"
              ? "上传中..."
              : confirmOverwrite === "push"
                ? "再次点击确认：用本机覆盖云端"
                : "强制上传覆盖云端"}
          </button>
          <button
            type="button"
            disabled={busy || !config.serverUrl.trim() || !config.authToken.trim()}
            onClick={() => void handleRunSync("pull")}
            className={`rounded-lg border px-2.5 py-1 text-[11px] font-medium transition-colors disabled:opacity-50 ${
              confirmOverwrite === "pull"
                ? "border-amber-500 bg-amber-50 text-amber-800 dark:bg-amber-950/40 dark:text-amber-200"
                : "border-gray-200 bg-white text-gray-600 hover:bg-gray-100 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-300 dark:hover:bg-gray-700"
            }`}
          >
            {syncingMode === "pull"
              ? "拉取中..."
              : confirmOverwrite === "pull"
                ? "再次点击确认：用云端覆盖本机（会自动备份）"
                : "强制拉取覆盖本地"}
          </button>
          {confirmOverwrite && (
            <button
              type="button"
              onClick={() => setConfirmOverwrite(null)}
              className="text-[11px] text-gray-500 hover:text-gray-800 dark:text-gray-400 dark:hover:text-gray-200"
            >
              取消
            </button>
          )}
        </div>

        <div className="rounded-lg border border-gray-200/80 bg-white/80 px-2.5 py-1.5 text-[11px] text-gray-600 dark:border-gray-800 dark:bg-gray-900/70 dark:text-gray-400">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span>
              最近同步：{formatSyncTime(config.lastSyncedAt)}
              {config.lastRevision > 0 ? ` · 版本 #${config.lastRevision}` : ""}
            </span>
            {receipt && (
              <span className="text-emerald-700 dark:text-emerald-300">
                Codex {receipt.codexCount} · AG {receipt.antigravityCount} · WB{" "}
                {receipt.workbuddyCount} · CP {receipt.copilotCount} · Cur {receipt.cursorCount}
              </span>
            )}
            {!receipt && meta?.exists && <span>云端最新 #{meta.revision}</span>}
          </div>
          {config.lastError && !error && (
            <p className="mt-1 text-[11px] text-amber-700 dark:text-amber-300">
              上次同步异常：{config.lastError}
            </p>
          )}
        </div>

        {notice && (
          <p className="text-xs text-emerald-700 dark:text-emerald-300">{notice}</p>
        )}
        {error && (
          <p role="alert" className="text-xs text-red-600 dark:text-red-300">
            同步失败：{error}
          </p>
        )}
      </div>
    </div>
  );
}
