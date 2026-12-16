import { useState } from "react";
import { invokeBackend } from "../lib/platform";
import type { CursorAccountView } from "../types";
import { SubscriptionExpiryBadge } from "./SubscriptionExpiryBadge";

interface CursorPanelProps {
  accounts: CursorAccountView[];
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
  return `周期截止 ${d.toLocaleDateString("zh-CN", { month: "2-digit", day: "2-digit" })}`;
}

export function CursorPanel({
  accounts,
  loading,
  refreshing,
  masked,
  subscriptionExpiries,
  onSaveSubscriptionExpiry,
  onRefreshAll,
  onReload,
  onToast,
}: CursorPanelProps) {
  const [busyId, setBusyId] = useState<string | null>(null);
  const [importingLocal, setImportingLocal] = useState(false);
  const [showAddToken, setShowAddToken] = useState(false);
  const [tokenInput, setTokenInput] = useState("");
  const [refreshTokenInput, setRefreshTokenInput] = useState("");
  const [emailInput, setEmailInput] = useState("");
  const [labelInput, setLabelInput] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleImportLocal = async () => {
    setImportingLocal(true);
    setError(null);
    try {
      const acc = await invokeBackend<CursorAccountView>("cursor_import_local");
      onToast(`已导入本机 Cursor 账号：${acc.name}`);
      await onReload();
    } catch (err) {
      setError(String(err));
    } finally {
      setImportingLocal(false);
    }
  };

  const handleImportToken = async () => {
    if (!tokenInput.trim()) return;
    setSubmitting(true);
    setError(null);
    try {
      const acc = await invokeBackend<CursorAccountView>("cursor_import_token", {
        token: tokenInput.trim(),
        refreshToken: refreshTokenInput.trim() || null,
        email: emailInput.trim() || null,
        label: labelInput.trim() || null,
      });
      setTokenInput("");
      setRefreshTokenInput("");
      setEmailInput("");
      setLabelInput("");
      setShowAddToken(false);
      onToast(`已导入 Cursor 账号：${acc.name}`);
      await onReload();
    } catch (err) {
      setError(String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleSwitch = async (id: string) => {
    setBusyId(id);
    setError(null);
    try {
      const acc = await invokeBackend<CursorAccountView>("cursor_switch_account", {
        accountId: id,
      });
      onToast(`已切换 Cursor 账号至 ${acc.name}（重启 Cursor 生效）`);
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
      await invokeBackend<CursorAccountView>("cursor_refresh_quota", {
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

  const handleDelete = async (id: string, name: string) => {
    setBusyId(id);
    setError(null);
    try {
      await invokeBackend("cursor_delete_account", { accountId: id });
      onToast(`已删除 Cursor 账号：${name}`);
      await onReload();
    } catch (err) {
      setError(String(err));
    } finally {
      setBusyId(null);
    }
  };

  const activeAccount = accounts.find((a) => a.isActive) ?? null;
  const otherAccounts = accounts.filter((a) => !a.isActive);

  const renderCard = (acc: CursorAccountView) => {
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
                {maskText(acc.name, masked)}
              </span>
              {acc.membershipType && (
                <span className="rounded-md bg-gray-100 px-1.5 py-0.5 text-[10px] font-medium uppercase text-gray-700 dark:bg-gray-800 dark:text-gray-300">
                  {acc.membershipType}
                </span>
              )}
              {acc.isActive && (
                <span className="rounded-md bg-emerald-100 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300">
                  当前激活
                </span>
              )}
            </div>
            {acc.email && acc.email !== acc.name && (
              <p className="mt-0.5 truncate text-xs text-gray-500 dark:text-gray-400">
                {maskText(acc.email, masked)}
              </p>
            )}
            <div className="mt-1">
              <SubscriptionExpiryBadge
                expiresAt={subscriptionExpiries[`cursor:${acc.id}`] ?? null}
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
              onClick={() => void handleDelete(acc.id, acc.name)}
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
              {acc.statusReason || "暂无额度快照，点击刷新获取"}
            </p>
          )}
          <div className="flex items-center justify-between text-[11px] text-gray-400 dark:text-gray-500">
            <span>
              {acc.onDemandUsed !== null && acc.onDemandUsed > 0
                ? `按需已消耗 $${acc.onDemandUsed.toFixed(2)}`
                : ""}
            </span>
            <span>{formatReset(acc.billingCycleEnd) || ""}</span>
          </div>
        </div>
      </div>
    );
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-gray-200 bg-white p-3.5 dark:border-gray-800 dark:bg-gray-900">
        <div>
          <h2 className="text-sm font-semibold text-gray-900 dark:text-gray-100">
            Cursor 账号管理
          </h2>
          <p className="text-xs text-gray-500 dark:text-gray-400">
            支持一键读取本机 Cursor state.vscdb 或导入 WorkosCursorSessionToken，并自动备份切号。
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={importingLocal}
            onClick={() => void handleImportLocal()}
            className="rounded-lg bg-gray-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-gray-800 disabled:opacity-50 dark:bg-gray-100 dark:text-gray-900 dark:hover:bg-gray-200"
          >
            {importingLocal ? "读取中..." : "+ 导入本机 Cursor"}
          </button>
          <button
            type="button"
            onClick={() => setShowAddToken((v) => !v)}
            className="rounded-lg border border-gray-300 bg-white px-2.5 py-1.5 text-xs font-medium text-gray-800 hover:bg-gray-100 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-100 dark:hover:bg-gray-700"
          >
            Cookie / Token 导入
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

      {showAddToken && (
        <div className="rounded-2xl border border-gray-200 bg-white p-4 space-y-2.5 dark:border-gray-800 dark:bg-gray-900">
          <p className="text-xs font-semibold text-gray-900 dark:text-gray-100">
            导入 WorkosCursorSessionToken 或 AccessToken
          </p>
          <p className="text-[11px] text-gray-500 dark:text-gray-400">
            在浏览器登录 cursor.com 后，从开发者工具 Cookie 复制 <code className="font-mono">WorkosCursorSessionToken</code>（格式 <code className="font-mono">user_01...%3A%3AeyJ...</code>）直接粘贴即可。
          </p>
          <input
            type="password"
            value={tokenInput}
            onChange={(e) => setTokenInput(e.target.value)}
            placeholder="粘贴 WorkosCursorSessionToken 或 JWT AccessToken"
            className="w-full rounded-lg border border-gray-300 bg-white px-3 py-1.5 text-xs text-gray-900 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-100"
          />
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
            <input
              type="text"
              value={emailInput}
              onChange={(e) => setEmailInput(e.target.value)}
              placeholder="邮箱（可选）"
              className="rounded-lg border border-gray-300 bg-white px-3 py-1.5 text-xs text-gray-900 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-100"
            />
            <input
              type="text"
              value={labelInput}
              onChange={(e) => setLabelInput(e.target.value)}
              placeholder="备注名（可选）"
              className="rounded-lg border border-gray-300 bg-white px-3 py-1.5 text-xs text-gray-900 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-100"
            />
            <input
              type="password"
              value={refreshTokenInput}
              onChange={(e) => setRefreshTokenInput(e.target.value)}
              placeholder="RefreshToken（可选）"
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
              disabled={submitting || !tokenInput.trim()}
              onClick={() => void handleImportToken()}
              className="rounded-lg bg-gray-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-gray-800 disabled:opacity-50 dark:bg-gray-100 dark:text-gray-900"
            >
              {submitting ? "导入中..." : "导入并查询额度"}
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
          正在加载 Cursor 账号...
        </div>
      ) : accounts.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-gray-300 bg-white p-10 text-center dark:border-gray-700 dark:bg-gray-900">
          <p className="text-sm font-medium text-gray-700 dark:text-gray-200">
            尚未添加 Cursor 账号
          </p>
          <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
            点击上方「导入本机 Cursor」或「Cookie / Token 导入」快速开始。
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
