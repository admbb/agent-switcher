import { useCallback, useEffect, useMemo, useState } from "react";
import { invokeBackend } from "../lib/platform";

interface LanDevice {
  deviceId: string;
  deviceName: string;
  lastSeenAt: number | null;
  online: boolean;
  remoteControl?: boolean | null;
  providers: string[];
  activeAccounts?: Record<string, { accounts?: { id: string; name?: string; email?: string | null }[]; updatedAt?: number }>;
}

interface LanAccountSummary {
  id: string;
  name: string;
  email: string | null;
  planType: string | null;
  isActive: boolean;
  status: string;
  bottleneckPct: number | null;
}

interface LanCommandRecord {
  id: string;
  targetDeviceId: string;
  action: string;
  provider: string | null;
  accountId: string | null;
  target: string | null;
  issuedBy: string;
  status: "pending" | "succeeded" | "failed" | "expired" | string;
  createdAt: number;
  resultMessage: string | null;
  completedAt: number | null;
}

interface LanDevicesResponse {
  ok: boolean;
  selfDeviceId?: string;
  allowRemoteControl?: boolean;
  devices: LanDevice[];
  accountsByProvider: Record<string, LanAccountSummary[]>;
  recentCommands: LanCommandRecord[];
}

interface LanControlModalProps {
  onClose: () => void;
  onOpenSettings: () => void;
}

const PROVIDER_LABELS: Record<string, string> = {
  codex: "Codex",
  antigravity: "Antigravity",
  workbuddy: "WorkBuddy",
  copilot: "GitHub Copilot",
  cursor: "Cursor",
};

function formatRelative(ts: number | null): string {
  if (!ts) return "未知";
  const diff = Math.max(0, Math.floor(Date.now() / 1000) - ts);
  if (diff < 15) return "刚刚在线";
  if (diff < 60) return `${diff} 秒前`;
  if (diff < 3600) return `${Math.floor(diff / 60)} 分钟前`;
  return `${Math.floor(diff / 3600)} 小时前`;
}

export function LanControlModal({ onClose, onOpenSettings }: LanControlModalProps) {
  const [data, setData] = useState<LanDevicesResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [togglingAllow, setTogglingAllow] = useState(false);
  const [trackedCmdId, setTrackedCmdId] = useState<string | null>(null);

  const [targetDeviceId, setTargetDeviceId] = useState<string>("");
  const [provider, setProvider] = useState<string>("codex");
  const [accountId, setAccountId] = useState<string>("");
  const [wbTarget, setWbTarget] = useState<"workbuddy" | "cli">("workbuddy");
  const [forceSwitch, setForceSwitch] = useState(false);

  const loadDevices = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const res = await invokeBackend<LanDevicesResponse>("lan_get_devices");
      setData(res);
      setError(null);
      if (res.devices.length > 0) {
        setTargetDeviceId((prev) => {
          if (prev && (prev === "all" || res.devices.some((d) => d.deviceId === prev))) {
            return prev;
          }
          const remoteOnlineControllable = res.devices.find(
            (d) => d.deviceId !== res.selfDeviceId && d.online && d.remoteControl !== false
          );
          const anyOnlineControllable = res.devices.find(
            (d) => d.online && d.remoteControl !== false
          );
          const remote = res.devices.find((d) => d.deviceId !== res.selfDeviceId);
          return (
            remoteOnlineControllable?.deviceId ||
            anyOnlineControllable?.deviceId ||
            remote?.deviceId ||
            res.devices[0].deviceId
          );
        });
      }
    } catch (err) {
      setError(String(err));
    } finally {
      if (!silent) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadDevices();
    const timer = window.setInterval(() => {
      void loadDevices(true);
    }, 3000);
    return () => window.clearInterval(timer);
  }, [loadDevices]);

  const accountsForProvider = useMemo(
    () => data?.accountsByProvider?.[provider] ?? [],
    [data, provider]
  );

  useEffect(() => {
    if (accountsForProvider.length > 0) {
      setAccountId((prev) =>
        accountsForProvider.some((a) => a.id === prev) ? prev : accountsForProvider[0].id
      );
    } else {
      setAccountId("");
    }
  }, [accountsForProvider]);

  const handleToggleAllow = async (allow: boolean) => {
    setTogglingAllow(true);
    setError(null);
    try {
      await invokeBackend("lan_set_remote_control", { allow });
      setData((prev) => (prev ? { ...prev, allowRemoteControl: allow } : prev));
      setNotice(allow ? "已开启：允许局域网其他设备远程切换本机账号" : "已关闭：本机不再执行来自其他设备的远程指令");
    } catch (err) {
      setError(String(err));
    } finally {
      setTogglingAllow(false);
    }
  };

  const selectedDevice = useMemo(
    () => (targetDeviceId && targetDeviceId !== "all" ? data?.devices.find((d) => d.deviceId === targetDeviceId) ?? null : null),
    [data, targetDeviceId]
  );

  const selectedDeviceActiveIds = useMemo(() => {
    const ids = new Set<string>();
    const list = selectedDevice?.activeAccounts?.[provider]?.accounts ?? [];
    for (const acc of list) {
      if (acc?.id) ids.add(acc.id);
    }
    return ids;
  }, [selectedDevice, provider]);

  useEffect(() => {
    if (!trackedCmdId || !data?.recentCommands) return;
    const match = data.recentCommands.find((c) => c.id === trackedCmdId);
    if (!match || match.status === "pending") return;
    if (match.status === "succeeded") {
      setError(null);
      setNotice(`执行成功：${match.resultMessage || "已完成"}`);
    } else if (match.status === "failed") {
      setNotice(null);
      setError(`执行失败：${match.resultMessage || "未知原因"}`);
    } else if (match.status === "expired") {
      setNotice(null);
      setError("指令已过期（目标设备可能离线或未开启远程控制）");
    }
    setTrackedCmdId(null);
  }, [trackedCmdId, data]);

  const sendCommand = async (action: "switch_account" | "refresh_all" | "sync_now") => {
    if (!targetDeviceId) {
      setError("请先选择目标设备");
      return;
    }
    if (selectedDevice && !selectedDevice.online) {
      setError(`目标设备「${selectedDevice.deviceName}」当前离线，请等待上线后再试`);
      return;
    }
    if (selectedDevice && selectedDevice.remoteControl === false) {
      setError(`目标设备「${selectedDevice.deviceName}」已关闭远程控制，请先在该设备开启`);
      return;
    }
    if (action === "switch_account" && !accountId) {
      setError("当前平台暂无可切换账号（请先在任一设备上点击同步或上报状态）");
      return;
    }
    setSending(true);
    setError(null);
    setNotice(null);
    try {
      const resp = await invokeBackend<{
        command?: { id?: string };
        warningMessage?: string;
      }>("lan_send_command", {
        targetDeviceId,
        action,
        provider: action === "sync_now" ? null : provider,
        accountId: action === "switch_account" ? accountId : null,
        target: provider === "workbuddy" ? wbTarget : null,
        force: forceSwitch,
      });
      if (resp?.command?.id) {
        setTrackedCmdId(resp.command.id);
      }
      const targetLabel =
        targetDeviceId === "all" ? "全部在线设备" : selectedDevice?.deviceName || targetDeviceId;
      if (resp?.warningMessage) {
        setNotice(`已入队（提示：${resp.warningMessage}）`);
      } else {
        setNotice(
          action === "switch_account"
            ? `已向「${targetLabel}」下发远程切号指令，正在等待回执（约 1~4 秒）...`
            : action === "refresh_all"
              ? `已向「${targetLabel}」下发远程刷新指令，正在等待回执...`
              : `已向「${targetLabel}」下发远程同步指令，正在等待回执...`
        );
      }
      await loadDevices(true);
    } catch (err) {
      setError(String(err));
    } finally {
      setSending(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-xs"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="flex max-h-[88vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-gray-200 bg-white shadow-2xl dark:border-gray-800 dark:bg-gray-900">
        <div className="flex items-center justify-between gap-3 border-b border-gray-100 px-5 py-4 dark:border-gray-800">
          <div>
            <h2 className="text-base font-semibold text-gray-900 dark:text-gray-100">
              局域网多设备远程控制
            </h2>
            <p className="text-xs text-gray-500 dark:text-gray-400">
              通过局域网 Docker 服务器，直接远程控制其他电脑切换账号、刷新额度或同步数据。
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg px-2.5 py-1 text-xs text-gray-500 hover:bg-gray-100 hover:text-gray-900 dark:text-gray-400 dark:hover:bg-gray-800 dark:hover:text-gray-100"
          >
            ✕
          </button>
        </div>

        <div className="flex-1 space-y-4 overflow-y-auto p-5">
          {error && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs text-red-700 dark:border-red-900/50 dark:bg-red-950/30 dark:text-red-300">
              <span>{error}</span>
              <button
                type="button"
                onClick={() => {
                  onClose();
                  onOpenSettings();
                }}
                className="rounded-md bg-white px-2.5 py-1 text-xs font-medium text-gray-900 shadow-xs hover:bg-gray-100 dark:bg-gray-800 dark:text-gray-100"
              >
                去配置同步服务器
              </button>
            </div>
          )}

          {notice && (
            <div className="rounded-xl border border-emerald-200 bg-emerald-50 px-3.5 py-2 text-xs text-emerald-800 dark:border-emerald-900/50 dark:bg-emerald-950/30 dark:text-emerald-300">
              {notice}
            </div>
          )}

          {data && (
            <>
              {/* Self acceptance toggle */}
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-gray-200 bg-gray-50/70 px-3.5 py-2.5 dark:border-gray-800 dark:bg-gray-950/40">
                <div className="text-xs text-gray-700 dark:text-gray-300">
                  本机标识：<span className="font-semibold text-gray-900 dark:text-gray-100">{data.selfDeviceId || "本机"}</span>
                </div>
                <label className="inline-flex items-center gap-1.5 text-xs font-medium text-gray-800 dark:text-gray-200">
                  <input
                    type="checkbox"
                    disabled={togglingAllow}
                    checked={Boolean(data.allowRemoteControl)}
                    onChange={(e) => void handleToggleAllow(e.target.checked)}
                    className="h-4 w-4 accent-emerald-600"
                  />
                  允许本机接收其他设备的远程切号控制
                </label>
              </div>

              {/* Online devices chips */}
              <div>
                <div className="mb-2 flex items-center justify-between">
                  <p className="text-xs font-semibold text-gray-700 dark:text-gray-300">
                    局域网设备列表（{data.devices.length} 台）
                  </p>
                  <button
                    type="button"
                    onClick={() => void loadDevices()}
                    className="text-[11px] text-gray-500 hover:text-gray-900 dark:text-gray-400 dark:hover:text-gray-100"
                  >
                    ↻ 刷新设备
                  </button>
                </div>
                {data.devices.length === 0 ? (
                  <p className="rounded-xl border border-dashed border-gray-200 p-4 text-center text-xs text-gray-400 dark:border-gray-800">
                    暂未发现在线设备，请先在各台电脑的「设置 → 局域网多设备同步」中启用同步。
                  </p>
                ) : (
                  <div className="flex flex-wrap gap-2">
                    {data.devices.map((dev) => {
                      const selected = targetDeviceId === dev.deviceId;
                      return (
                        <button
                          key={dev.deviceId}
                          type="button"
                          onClick={() => setTargetDeviceId(dev.deviceId)}
                          className={`inline-flex items-center gap-2 rounded-xl border px-3 py-1.5 text-xs transition-colors ${
                            selected
                              ? "border-gray-900 bg-gray-900 text-white dark:border-gray-100 dark:bg-gray-100 dark:text-gray-900"
                              : "border-gray-200 bg-white text-gray-800 hover:bg-gray-50 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-200"
                          }`}
                        >
                          <span
                            className={`h-2 w-2 rounded-full ${
                              dev.online ? "bg-emerald-500" : "bg-gray-400"
                            }`}
                          />
                          <span className="font-medium">{dev.deviceName}</span>
                          {dev.deviceId === data.selfDeviceId && (
                            <span className="text-[10px] opacity-75">(本机)</span>
                          )}
                          <span
                            className={`rounded px-1 py-0.5 text-[10px] ${
                              dev.remoteControl === true
                                ? "bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300"
                                : dev.remoteControl === false
                                  ? "bg-red-100 text-red-700 dark:bg-red-900/40 dark:text-red-300"
                                  : "bg-gray-200/80 text-gray-600 dark:bg-gray-700 dark:text-gray-300"
                            }`}
                          >
                            {dev.remoteControl === true ? "可控制" : dev.remoteControl === false ? "控制关闭" : "未上报"}
                          </span>
                          <span className="text-[10px] opacity-70">
                            {formatRelative(dev.lastSeenAt)}
                          </span>
                        </button>
                      );
                    })}
                    <button
                      type="button"
                      onClick={() => setTargetDeviceId("all")}
                      className={`inline-flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-medium transition-colors ${
                        targetDeviceId === "all"
                          ? "border-gray-900 bg-gray-900 text-white dark:border-gray-100 dark:bg-gray-100 dark:text-gray-900"
                          : "border-gray-200 bg-white text-gray-700 hover:bg-gray-50 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-300"
                      }`}
                    >
                      全部在线设备
                    </button>
                  </div>
                )}
              </div>

              {/* Remote Switch Controls */}
              <div className="space-y-3 rounded-xl border border-gray-200 bg-white p-3.5 dark:border-gray-800 dark:bg-gray-950/30">
                <p className="text-xs font-semibold text-gray-800 dark:text-gray-200">
                  远程控制目标：{targetDeviceId === "all" ? "全部在线设备" : selectedDevice?.deviceName || targetDeviceId || "未选择"}
                </p>
                {selectedDevice && (!selectedDevice.online || selectedDevice.remoteControl === false) && (
                  <p className="rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-1.5 text-[11px] text-amber-800 dark:border-amber-900/50 dark:bg-amber-950/30 dark:text-amber-200">
                    {!selectedDevice.online
                      ? "该设备当前离线，无法立即执行指令。"
                      : "该设备已关闭远程控制，请先在目标设备上勾选「允许本机接收其他设备的远程切号控制」。"}
                  </p>
                )}

                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                  <div>
                    <label className="mb-1 block text-[11px] text-gray-500 dark:text-gray-400">
                      目标平台
                    </label>
                    <select
                      value={provider}
                      onChange={(e) => setProvider(e.target.value)}
                      className="w-full rounded-lg border border-gray-300 bg-white px-2.5 py-1.5 text-xs text-gray-900 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-100"
                    >
                      {Object.entries(PROVIDER_LABELS).map(([k, label]) => (
                        <option key={k} value={k}>
                          {label} ({data.accountsByProvider?.[k]?.length ?? 0})
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="mb-1 block text-[11px] text-gray-500 dark:text-gray-400">
                      目标账号
                    </label>
                    <select
                      value={accountId}
                      onChange={(e) => setAccountId(e.target.value)}
                      disabled={accountsForProvider.length === 0}
                      className="w-full rounded-lg border border-gray-300 bg-white px-2.5 py-1.5 text-xs text-gray-900 disabled:opacity-50 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-100"
                    >
                      {accountsForProvider.length === 0 ? (
                        <option value="">暂无已上报账号</option>
                      ) : (
                        accountsForProvider.map((acc) => {
                          const isCurrentOnTarget =
                            selectedDevice !== null && selectedDeviceActiveIds.has(acc.id);
                          return (
                            <option key={acc.id} value={acc.id}>
                              {acc.name}
                              {acc.bottleneckPct !== null ? ` · 剩余 ${Math.round(acc.bottleneckPct)}%` : ""}
                              {isCurrentOnTarget ? " (该设备当前)" : targetDeviceId === "all" && acc.isActive ? " (部分设备当前)" : ""}
                            </option>
                          );
                        })
                      )}
                    </select>
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-3">
                    {provider === "workbuddy" && (
                      <select
                        value={wbTarget}
                        onChange={(e) => setWbTarget(e.target.value as "workbuddy" | "cli")}
                        className="rounded-lg border border-gray-300 bg-white px-2 py-1 text-xs text-gray-800 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-200"
                      >
                        <option value="workbuddy">WorkBuddy 桌面端</option>
                        <option value="cli">CodeBuddy CLI</option>
                      </select>
                    )}
                    <label className="inline-flex items-center gap-1.5 text-xs text-gray-600 dark:text-gray-400">
                      <input
                        type="checkbox"
                        checked={forceSwitch}
                        onChange={(e) => setForceSwitch(e.target.checked)}
                        className="h-3.5 w-3.5 accent-amber-600"
                      />
                      强制切换（关闭运行中客户端）
                    </label>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      disabled={sending || !targetDeviceId || !accountId}
                      onClick={() => void sendCommand("switch_account")}
                      className="rounded-lg bg-gray-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-gray-800 disabled:opacity-50 dark:bg-gray-100 dark:text-gray-900 dark:hover:bg-gray-200"
                    >
                      {sending ? "发送中..." : "远程切换账号"}
                    </button>
                    <button
                      type="button"
                      disabled={sending || !targetDeviceId}
                      onClick={() => void sendCommand("refresh_all")}
                      className="rounded-lg border border-gray-300 bg-white px-2.5 py-1.5 text-xs font-medium text-gray-800 hover:bg-gray-100 disabled:opacity-50 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-100"
                    >
                      远程刷新额度
                    </button>
                    <button
                      type="button"
                      disabled={sending || !targetDeviceId}
                      onClick={() => void sendCommand("sync_now")}
                      className="rounded-lg border border-gray-300 bg-white px-2.5 py-1.5 text-xs font-medium text-gray-800 hover:bg-gray-100 disabled:opacity-50 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-100"
                    >
                      远程合并同步
                    </button>
                  </div>
                </div>
              </div>

              {/* Recent command executions */}
              <div>
                <p className="mb-1.5 text-xs font-semibold text-gray-700 dark:text-gray-300">
                  最近远程控制记录
                </p>
                {data.recentCommands.length === 0 ? (
                  <p className="text-xs text-gray-400 dark:text-gray-500">暂无远程控制记录</p>
                ) : (
                  <div className="max-h-44 space-y-1.5 overflow-y-auto">
                    {data.recentCommands.slice(0, 10).map((cmd) => (
                      <div
                        key={cmd.id}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-gray-100 bg-gray-50/70 px-3 py-1.5 text-[11px] dark:border-gray-800 dark:bg-gray-950/40"
                      >
                        <div className="min-w-0">
                          <span className="font-semibold text-gray-900 dark:text-gray-100">
                            {cmd.issuedBy} → {cmd.targetDeviceId === "all" ? "全部设备" : cmd.targetDeviceId}
                          </span>
                          <span className="ml-2 text-gray-600 dark:text-gray-400">
                            {cmd.action === "switch_account"
                              ? `切换 ${PROVIDER_LABELS[cmd.provider || ""] || cmd.provider}`
                              : cmd.action === "refresh_all"
                                ? `刷新 ${PROVIDER_LABELS[cmd.provider || ""] || "全部"}`
                                : "合并同步"}
                          </span>
                          {cmd.resultMessage && (
                            <p
                              className="break-words text-[10px] text-gray-500 dark:text-gray-400"
                              title={cmd.resultMessage}
                            >
                              {cmd.resultMessage}
                            </p>
                          )}
                        </div>
                        <span
                          className={`rounded px-1.5 py-0.5 text-[10px] font-medium whitespace-nowrap ${
                            cmd.status === "succeeded"
                              ? "bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300"
                              : cmd.status === "failed"
                                ? "bg-red-100 text-red-700 dark:bg-red-900/40 dark:text-red-300"
                                : cmd.status === "pending"
                                  ? "bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300"
                                  : "bg-gray-200 text-gray-600 dark:bg-gray-800 dark:text-gray-400"
                          }`}
                        >
                          {cmd.status === "succeeded"
                            ? "已执行"
                            : cmd.status === "failed"
                              ? "失败"
                              : cmd.status === "pending"
                                ? "等待执行"
                                : "已过期"}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </>
          )}

          {loading && !data && !error && (
            <p className="py-8 text-center text-xs text-gray-500">正在连接局域网同步服务器...</p>
          )}
        </div>
      </div>
    </div>
  );
}
