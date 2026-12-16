import { useEffect, useRef, useState } from "react";
import { invokeBackend, openExternalUrl } from "../lib/platform";
import type {
  CopilotAccountView,
  CopilotDeviceCodeResponse,
  CopilotOAuthPollResult,
} from "../types";
import { SubscriptionExpiryBadge } from "./SubscriptionExpiryBadge";

interface CopilotPanelProps {
  accounts: CopilotAccountView[];
  loading: boolean;
  refreshing: boolean;
  masked: boolean;
  subscriptionExpiries: Record<string, string>;
  onSaveSubscriptionExpiry: (accountId: string, expiresAt: string | null) => Promise<void>;
  onRefreshAll: (force?: boolean) => Promise<void>;
  onReload: () => Promise<void>;
  onToast: (message: string) => void;
}

function maskText(text: string, masked: boolean): string {
  if (!masked || !text) return text;
  if (text.length <= 3) return "***";
  return `${text.slice(0, 2)}***${text.slice(-2)}`;
}

function barColor(pct: number): string {
  if (pct <= 10) return "bg-red-500";
  if (pct <= 30) return "bg-amber-500";
  return "bg-emerald-500";
}

function formatReset(resetAt: number | null | undefined): string | null {
  if (!resetAt) return null;
  const d = new Date(resetAt * 1000);
  if (Number.isNaN(d.getTime())) return null;
  return `重置于 ${d.toLocaleDateString("zh-CN", { month: "2-digit", day: "2-digit" })}`;
}

export function CopilotPanel({
  accounts,
  loading,
  refreshing,
  masked,
  subscriptionExpiries,
  onSaveSubscriptionExpiry,
  onRefreshAll,
  onReload,
  onToast,
}: CopilotPanelProps) {
  const [busyId, setBusyId] = useState<string | null>(null);
  const [importingLocal, setImportingLocal] = useState(false);
  const [showAddToken, setShowAddToken] = useState(false);
  const [tokenInput, setTokenInput] = useState("");
  const [labelInput, setLabelInput] = useState("");
  const [submittingToken, setSubmittingToken] = useState(false);
  const [oauthState, setOauthState] = useState<CopilotDeviceCodeResponse | null>(null);
  const [oauthStatusMsg, setOauthStatusMsg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const pollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (pollTimerRef.current) clearTimeout(pollTimerRef.current);
    };
  }, []);

  const stopOAuth = () => {
    if (pollTimerRef.current) clearTimeout(pollTimerRef.current);
    pollTimerRef.current = null;
    setOauthState(null);
    setOauthStatusMsg(null);
  };

  const handleStartOAuth = async () => {
    setError(null);
    try {
      const res = await invokeBackend<CopilotDeviceCodeResponse>("copilot_oauth_start");
      setOauthState(res);
      setOauthStatusMsg("请在浏览器中打开下方链接并输入验证码完成 GitHub 授权...");
      void openExternalUrl(res.verificationUri);

      const pollOnce = async (delaySecs: number) => {
        pollTimerRef.current = setTimeout(async () => {
          try {
            const polled = await invokeBackend<CopilotOAuthPollResult>("copilot_oauth_poll", {
              deviceCode: res.deviceCode,
            });
            if (polled.status === "completed") {
              stopOAuth();
              onToast(polled.message || "已添加 GitHub Copilot 账号");
              await onReload();
              return;
            }
            if (polled.status === "pending") {
              setOauthStatusMsg(polled.message || "等待授权中...");
              void pollOnce(polled.interval ?? delaySecs);
              return;
            }
            setError(polled.message || "GitHub 授权未完成");
            stopOAuth();
          } catch (err) {
            setError(String(err));
            stopOAuth();
          }
        }, Math.max(3, delaySecs) * 1000);
      };
      void pollOnce(res.interval || 5);
    } catch (err) {
      setError(String(err));
    }
  };

  const handleImportLocal = async () => {
    setImportingLocal(true);
    setError(null);
    try {
      const acc = await invokeBackend<CopilotAccountView>("copilot_import_local");
      onToast(`已导入本机 Copilot 账号：${acc.login}`);
      await onReload();
    } catch (err) {
      setError(String(err));
    } finally {
      setImportingLocal(false);
    }
  };

  const handleImportToken = async () => {
    if (!tokenInput.trim()) return;
    setSubmittingToken(true);
    setError(null);
    try {
      const acc = await invokeBackend<CopilotAccountView>("copilot_import_token", {
        token: tokenInput.trim(),
        label: labelInput.trim() || null,
      });
      setTokenInput("");
      setLabelInput("");
      setShowAddToken(false);
      onToast(`已导入 Copilot 账号：${acc.login}`);
      await onReload();
    } catch (err) {
      setError(String(err));
    } finally {
      setSubmittingToken(false);
    }
  };

  const handleSwitch = async (id: string) => {
    setBusyId(id);
    setError(null);
    try {
      const acc = await invokeBackend<CopilotAccountView>("copilot_switch_account", {
        accountId: id,
      });
      onToast(`已切换 GitHub Copilot 账号至 ${acc.login}`);
      await onReload();
    } catch (err) {
      setError(String(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleRefreshOne = async (id: string) => {
    setBusyId(id);
    setError(null);
    try {
      await invokeBackend<CopilotAccountView>("copilot_refresh_quota", {
        accountId: id,
        force: true,
      });
      await onReload();
    } catch (err) {
      setError(String(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async (id: string, login: string) => {
    setBusyId(id);
    setError(null);
    try {
      await invokeBackend("copilot_delete_account", { accountId: id });
      onToast(`已删除 Copilot 账号：${login}`);
      await onReload();
    } catch (err) {
      setError(String(err));
    } finally {
      setBusyId(null);
    }
  };

  const activeAccount = accounts.find((a) => a.isActive) ?? null;
  const otherAccounts = accounts.filter((a) => !a.isActive);

  const renderCard = (acc: CopilotAccountView) => {
    const busy = busyId === acc.id;
    return (
      <div
        key={acc.id}
        className={`rounded-2xl border p-4 transition-all ${
          acc.isActive
            ? "border-emerald-300 bg-white shadow-sm dark:border-emerald-700/60 dark:bg-gray-900"
            : "border-gray-200 bg-white dark:border-gray-800 dark:bg-gray-900"
        }`}
      >
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <span className="truncate text-sm font-semibold text-gray-900 dark:text-gray-100">
                {maskText(acc.name || acc.login, masked)}
              </span>
              {acc.planType && (
                <span className="rounded-md bg-gray-100 px-1.5 py-0.5 text-[10px] font-medium uppercase text-gray-700 dark:bg-gray-800 dark:text-gray-300">
                  {acc.planType.replace(/^individual_/, "")}
                </span>
              )}
              {acc.isActive && (
                <span className="rounded-md bg-emerald-100 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300">
                  当前激活
                </span>
              )}
            </div>
            <p className="mt-0.5 truncate text-xs text-gray-500 dark:text-gray-400">
              @{maskText(acc.login, masked)}
              {acc.email ? ` · ${maskText(acc.email, masked)}` : ""}
            </p>
            <div className="mt-1">
              <SubscriptionExpiryBadge
                expiresAt={subscriptionExpiries[`copilot:${acc.id}`] ?? null}
                onSave={(val) => onSaveSubscriptionExpiry(acc.id, val)}
              />
            </div>
          </div>

          <div className="flex items-center gap-1.5">
            {!acc.isActive && (
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleSwitch(acc.id)}
                className="rounded-lg bg-gray-900 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-gray-800 disabled:opacity-50 dark:bg-gray-100 dark:text-gray-900 dark:hover:bg-gray-200"
              >
                切换
              </button>
            )}
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleRefreshOne(acc.id)}
              className="rounded-lg border border-gray-200 px-2 py-1.5 text-xs text-gray-700 hover:bg-gray-100 disabled:opacity-50 dark:border-gray-700 dark:text-gray-300 dark:hover:bg-gray-800"
              title="刷新额度"
            >
              <span className={busy ? "inline-block animate-spin" : ""}>↻</span>
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleDelete(acc.id, acc.login)}
              className="rounded-lg border border-gray-200 px-2 py-1.5 text-xs text-red-600 hover:bg-red-50 disabled:opacity-50 dark:border-gray-700 dark:text-red-400 dark:hover:bg-red-950/30"
              title="删除账号"
            >
              删除
            </button>
          </div>
        </div>

        <div className="mt-3 space-y-2">
          {acc.quotas.length > 0 ? (
            acc.quotas.map((q) => {
              const pct = Math.min(100, Math.max(0, Math.round(q.remainingPct)));
              return (
                <div key={q.id} className="space-y-1">
                  <div className="flex items-center justify-between text-xs">
                    <span className="text-gray-600 dark:text-gray-300">{q.label}</span>
                    <span className="font-semibold tabular-nums text-gray-900 dark:text-gray-100">
                      剩余 {pct}%
                    </span>
                  </div>
                  <div className="h-1.5 w-full overflow-hidden rounded-full bg-gray-100 dark:bg-gray-800">
                    <div
                      className={`h-full rounded-full ${barColor(pct)}`}
                      style={{ width: `${Math.max(pct, pct > 0 ? 2 : 0)}%` }}
                    />
                  </div>
                </div>
              );
            })
          ) : (
            <p className="text-xs text-gray-400 dark:text-gray-500">
              {acc.statusReason || "暂无额度快照，点击右上角刷新获取"}
            </p>
          )}
          {formatReset(acc.quotaResetAt) && (
            <p className="text-right text-[11px] text-gray-400 dark:text-gray-500">
              {formatReset(acc.quotaResetAt)}
            </p>
          )}
        </div>
      </div>
    );
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-gray-200 bg-white p-3.5 dark:border-gray-800 dark:bg-gray-900">
        <div>
          <h2 className="text-sm font-semibold text-gray-900 dark:text-gray-100">
            GitHub Copilot 账号管理
          </h2>
          <p className="text-xs text-gray-500 dark:text-gray-400">
            纯本地切换 hosts.json / apps.json，支持多端 Docker 协同防重复刷新与 Home Assistant 状态同步。
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => void handleStartOAuth()}
            className="rounded-lg bg-gray-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-gray-800 dark:bg-gray-100 dark:text-gray-900 dark:hover:bg-gray-200"
          >
            + GitHub 授权登录
          </button>
          <button
            type="button"
            disabled={importingLocal}
            onClick={() => void handleImportLocal()}
            className="rounded-lg border border-gray-300 bg-white px-2.5 py-1.5 text-xs font-medium text-gray-800 hover:bg-gray-100 disabled:opacity-50 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-100 dark:hover:bg-gray-700"
          >
            {importingLocal ? "导入中..." : "导入本机登录"}
          </button>
          <button
            type="button"
            onClick={() => setShowAddToken((v) => !v)}
            className="rounded-lg border border-gray-300 bg-white px-2.5 py-1.5 text-xs font-medium text-gray-800 hover:bg-gray-100 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-100 dark:hover:bg-gray-700"
          >
            Token 导入
          </button>
          <button
            type="button"
            disabled={refreshing}
            onClick={() => void onRefreshAll(true)}
            className="rounded-lg border border-gray-300 bg-white px-2.5 py-1.5 text-xs font-medium text-gray-800 hover:bg-gray-100 disabled:opacity-50 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-100 dark:hover:bg-gray-700"
          >
            {refreshing ? "刷新中..." : "↻ 刷新全部"}
          </button>
        </div>
      </div>

      {oauthState && (
        <div className="rounded-2xl border border-emerald-300 bg-emerald-50/70 p-4 dark:border-emerald-700/60 dark:bg-emerald-950/30">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <p className="text-xs font-semibold text-emerald-900 dark:text-emerald-200">
                GitHub Device Flow 授权验证码
              </p>
              <p className="mt-1 font-mono text-lg font-bold tracking-widest text-gray-900 dark:text-white">
                {oauthState.userCode}
              </p>
              <p className="mt-1 text-xs text-emerald-800 dark:text-emerald-300">
                {oauthStatusMsg}
              </p>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => {
                  void navigator.clipboard?.writeText(oauthState.userCode);
                  onToast("已复制验证码");
                }}
                className="rounded-lg bg-gray-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-gray-800 dark:bg-gray-100 dark:text-gray-900"
              >
                复制验证码
              </button>
              <button
                type="button"
                onClick={() => void openExternalUrl(oauthState.verificationUri)}
                className="rounded-lg border border-gray-300 bg-white px-3 py-1.5 text-xs font-medium text-gray-800 hover:bg-gray-100 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-100"
              >
                打开授权页
              </button>
              <button
                type="button"
                onClick={stopOAuth}
                className="rounded-lg px-2.5 py-1.5 text-xs text-gray-600 hover:text-gray-900 dark:text-gray-400"
              >
                取消
              </button>
            </div>
          </div>
        </div>
      )}

      {showAddToken && (
        <div className="rounded-2xl border border-gray-200 bg-white p-4 space-y-2.5 dark:border-gray-800 dark:bg-gray-900">
          <p className="text-xs font-semibold text-gray-900 dark:text-gray-100">
            通过 GitHub OAuth Token 导入
          </p>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
            <input
              type="password"
              value={tokenInput}
              onChange={(e) => setTokenInput(e.target.value)}
              placeholder="粘贴 gho_... / ghu_... Token"
              className="sm:col-span-2 rounded-lg border border-gray-300 bg-white px-3 py-1.5 text-xs text-gray-900 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-100"
            />
            <input
              type="text"
              value={labelInput}
              onChange={(e) => setLabelInput(e.target.value)}
              placeholder="备注名称（可选）"
              className="rounded-lg border border-gray-300 bg-white px-3 py-1.5 text-xs text-gray-900 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-100"
            />
          </div>
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setShowAddToken(false)}
              className="rounded-lg px-3 py-1.5 text-xs text-gray-600 hover:bg-gray-100 dark:text-gray-400 dark:hover:bg-gray-800"
            >
              取消
            </button>
            <button
              type="button"
              disabled={submittingToken || !tokenInput.trim()}
              onClick={() => void handleImportToken()}
              className="rounded-lg bg-gray-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-gray-800 disabled:opacity-50 dark:bg-gray-100 dark:text-gray-900"
            >
              {submittingToken ? "验证中..." : "导入并查询额度"}
            </button>
          </div>
        </div>
      )}

      {error && (
        <div
          role="alert"
          className="rounded-xl border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs text-red-700 dark:border-red-900/50 dark:bg-red-950/30 dark:text-red-300"
        >
          {error}
        </div>
      )}

      {loading && accounts.length === 0 ? (
        <div className="rounded-2xl border border-gray-200 bg-white p-10 text-center text-xs text-gray-500 dark:border-gray-800 dark:bg-gray-900">
          正在加载 GitHub Copilot 账号...
        </div>
      ) : accounts.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-gray-300 bg-white p-10 text-center dark:border-gray-700 dark:bg-gray-900">
          <p className="text-sm font-medium text-gray-700 dark:text-gray-200">
            尚未添加 GitHub Copilot 账号
          </p>
          <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
            点击上方「GitHub 授权登录」或「导入本机登录」快速开始。
          </p>
        </div>
      ) : (
        <div className="space-y-3">
          {activeAccount && renderCard(activeAccount)}
          {otherAccounts.length > 0 && (
            <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
              {otherAccounts.map((acc) => renderCard(acc))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
