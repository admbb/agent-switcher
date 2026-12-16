import { useEffect, useRef, useState } from "react";
import type { WorkBuddyVariant } from "../types/workbuddy";
import { isTauriRuntime } from "../lib/platform";

interface WorkBuddyAddModalProps {
  isOpen: boolean;
  defaultVariant: WorkBuddyVariant;
  onClose: () => void;
  onStartOAuth: (variant: WorkBuddyVariant) => Promise<{
    login_id?: string;
    loginId?: string;
    verificationUri?: string;
    verification_uri?: string;
    auth_url?: string;
    authUrl?: string;
    url?: string;
    expiresIn?: number;
  }>;
  onPollOAuth: (loginId: string) => Promise<{
    done?: boolean;
    result?: Record<string, unknown> | null;
    error?: string | null;
    status?: string;
    message?: string;
  }>;
  onImportLocal: (variant: WorkBuddyVariant) => Promise<Record<string, unknown>>;
  onAdded: (message: string) => void;
}

export function WorkBuddyAddModal({
  isOpen,
  defaultVariant,
  onClose,
  onStartOAuth,
  onPollOAuth,
  onImportLocal,
  onAdded,
}: WorkBuddyAddModalProps) {
  const [variant, setVariant] = useState<WorkBuddyVariant>(defaultVariant);
  const [tab, setTab] = useState<"oauth" | "local">("oauth");
  const [authUrl, setAuthUrl] = useState<string | null>(null);
  const [loginId, setLoginId] = useState<string | null>(null);
  const [polling, setPolling] = useState(false);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pollTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  useEffect(() => {
    setVariant(defaultVariant);
  }, [defaultVariant, isOpen]);

  useEffect(() => {
    return () => {
      if (pollTimerRef.current) clearInterval(pollTimerRef.current);
    };
  }, []);

  if (!isOpen) return null;

  const stopPolling = () => {
    if (pollTimerRef.current) {
      clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
    setPolling(false);
  };

  const handleClose = () => {
    stopPolling();
    setAuthUrl(null);
    setLoginId(null);
    setError(null);
    onClose();
  };

  const openExternal = async (url: string) => {
    try {
      if (isTauriRuntime()) {
        const { openUrl } = await import("@tauri-apps/plugin-opener");
        await openUrl(url);
      } else {
        window.open(url, "_blank", "noopener,noreferrer");
      }
    } catch {
      // Fallback: user can click Copy Link
    }
  };

  const handleStartOAuth = async () => {
    stopPolling();
    setBusy(true);
    setError(null);
    try {
      const res = await onStartOAuth(variant);
      const id = res.loginId ?? res.login_id ?? null;
      const url =
        res.verificationUri ??
        res.verification_uri ??
        res.authUrl ??
        res.auth_url ??
        res.url ??
        null;
      if (!id || !url) {
        throw new Error("未获取到有效的登录授权链接");
      }
      setLoginId(id);
      setAuthUrl(url);
      setPolling(true);
      void openExternal(url);

      pollTimerRef.current = setInterval(async () => {
        try {
          const poll = await onPollOAuth(id);
          if ((poll?.done === true && !poll?.error) || poll?.status === "success") {
            stopPolling();
            onAdded(
              `已添加 WorkBuddy ${variant === "cn" ? "国内版" : "国际版"}账号。`
            );
            handleClose();
          } else if (
            (poll?.done === true && Boolean(poll?.error)) ||
            poll?.status === "error" ||
            poll?.status === "expired"
          ) {
            stopPolling();
            setError(poll.error || poll.message || "登录已超时或取消，请重试。");
          }
        } catch (pollErr) {
          stopPolling();
          setError(pollErr instanceof Error ? pollErr.message : String(pollErr));
        }
      }, 2000);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleImportLocal = async () => {
    setBusy(true);
    setError(null);
    try {
      await onImportLocal(variant);
      onAdded(
        `已导入本机 WorkBuddy ${variant === "cn" ? "国内版" : "国际版"}当前账号。`
      );
      handleClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
      <div
        role="dialog"
        aria-modal="true"
        className="w-full max-w-md rounded-2xl border border-gray-200 bg-white shadow-xl dark:border-gray-700 dark:bg-gray-900"
      >
        <div className="flex items-center justify-between border-b border-gray-100 px-5 py-4 dark:border-gray-800">
          <h2 className="text-base font-semibold text-gray-900 dark:text-gray-100">
            添加 WorkBuddy 账号
          </h2>
          <button
            type="button"
            onClick={handleClose}
            className="text-gray-400 hover:text-gray-700 dark:hover:text-gray-200"
          >
            ✕
          </button>
        </div>

        <div className="space-y-4 p-5">
          {/* Variant selection */}
          <div>
            <p className="mb-1.5 text-xs font-medium text-gray-600 dark:text-gray-400">
              选择账号版本
            </p>
            <div className="grid grid-cols-2 gap-2">
              {(
                [
                  { id: "cn", title: "WorkBuddy 国内版", desc: "codebuddy.cn · 支持签到/旅行/任务" },
                  { id: "ai", title: "WorkBuddy 国际版", desc: "workbuddy.ai · 全球节点" },
                ] as const
              ).map((item) => {
                const selected = variant === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    disabled={polling || busy}
                    onClick={() => setVariant(item.id)}
                    className={`rounded-xl border p-2.5 text-left transition-colors ${
                      selected
                        ? "border-gray-900 bg-gray-900 text-white dark:border-gray-100 dark:bg-gray-100 dark:text-gray-900"
                        : "border-gray-200 bg-gray-50 text-gray-800 hover:bg-gray-100 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-200 dark:hover:bg-gray-700"
                    }`}
                  >
                    <p className="text-xs font-semibold">{item.title}</p>
                    <p
                      className={`mt-0.5 text-[10px] ${
                        selected
                          ? "text-gray-300 dark:text-gray-600"
                          : "text-gray-500 dark:text-gray-400"
                      }`}
                    >
                      {item.desc}
                    </p>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Method tabs */}
          <div className="inline-flex w-full rounded-lg bg-gray-100 p-1 dark:bg-gray-800">
            <button
              type="button"
              onClick={() => {
                setTab("oauth");
                setError(null);
              }}
              className={`flex-1 rounded-md py-1.5 text-xs font-medium transition-colors ${
                tab === "oauth"
                  ? "bg-white text-gray-900 shadow-sm dark:bg-gray-900 dark:text-gray-100"
                  : "text-gray-600 dark:text-gray-400"
              }`}
            >
              网页授权登录（推荐）
            </button>
            <button
              type="button"
              onClick={() => {
                stopPolling();
                setTab("local");
                setError(null);
              }}
              className={`flex-1 rounded-md py-1.5 text-xs font-medium transition-colors ${
                tab === "local"
                  ? "bg-white text-gray-900 shadow-sm dark:bg-gray-900 dark:text-gray-100"
                  : "text-gray-600 dark:text-gray-400"
              }`}
            >
              导入本机当前登录
            </button>
          </div>

          {tab === "oauth" ? (
            <div className="space-y-3">
              <p className="text-xs text-gray-500 dark:text-gray-400">
                通过官方网页登录获取独立授权令牌，可用于查询积分到期、自动签到、猫猫旅行、成长任务与 CodeBuddy CLI 切换。
              </p>

              {authUrl && loginId ? (
                <div className="space-y-2 rounded-xl border border-emerald-200 bg-emerald-50/60 p-3 dark:border-emerald-800/70 dark:bg-emerald-950/30">
                  <div className="flex items-center justify-between text-xs font-medium text-emerald-800 dark:text-emerald-200">
                    <span>等待浏览器完成登录授权...</span>
                    <span className="h-2 w-2 animate-ping rounded-full bg-emerald-500" />
                  </div>
                  <p className="break-all rounded bg-white/80 px-2 py-1 font-mono text-[10px] text-gray-600 dark:bg-gray-900/80 dark:text-gray-300">
                    {authUrl}
                  </p>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => void openExternal(authUrl)}
                      className="rounded-lg bg-gray-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-gray-800 dark:bg-gray-100 dark:text-gray-900"
                    >
                      重新打开浏览器
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        void navigator.clipboard?.writeText(authUrl);
                        setCopied(true);
                        setTimeout(() => setCopied(false), 1800);
                      }}
                      className="rounded-lg border border-gray-300 bg-white px-3 py-1.5 text-xs font-medium text-gray-700 hover:bg-gray-50 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-200"
                    >
                      {copied ? "已复制" : "复制链接"}
                    </button>
                  </div>
                </div>
              ) : (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleStartOAuth()}
                  className="w-full rounded-xl bg-gray-900 py-2.5 text-xs font-semibold text-white transition-colors hover:bg-gray-800 disabled:opacity-50 dark:bg-gray-100 dark:text-gray-900 dark:hover:bg-gray-200"
                >
                  {busy
                    ? "正在创建授权会话..."
                    : `发起 ${variant === "cn" ? "国内版" : "国际版"} 网页登录`}
                </button>
              )}
            </div>
          ) : (
            <div className="space-y-3">
              <p className="text-xs text-gray-500 dark:text-gray-400">
                读取本机 WorkBuddy {variant === "cn" ? "国内版" : "国际版"} 客户端当前已登录的凭证并保存到账号库中。
              </p>
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleImportLocal()}
                className="w-full rounded-xl bg-gray-900 py-2.5 text-xs font-semibold text-white transition-colors hover:bg-gray-800 disabled:opacity-50 dark:bg-gray-100 dark:text-gray-900 dark:hover:bg-gray-200"
              >
                {busy
                  ? "正在导入..."
                  : `导入本机 ${variant === "cn" ? "国内版" : "国际版"} 当前账号`}
              </button>
            </div>
          )}

          {error && (
            <p className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700 dark:border-red-800/70 dark:bg-red-950/40 dark:text-red-300">
              {error}
            </p>
          )}
        </div>
      </div>
    </div>
  );
}
