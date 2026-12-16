import { useCallback, useEffect, useState } from "react";
import { invokeBackend, openExternalUrl } from "../lib/platform";

export interface WebServerStatus {
  running: boolean;
  port: number;
  localUrl: string;
  lanUrls: string[];
}

interface WebServerModalProps {
  status: WebServerStatus;
  onStatusChange: (next: WebServerStatus) => void;
  onClose: () => void;
  onToast: (msg: string) => void;
}

export function WebServerModal({
  status,
  onStatusChange,
  onClose,
  onToast,
}: WebServerModalProps) {
  const [portInput, setPortInput] = useState<string>(String(status.port || 14280));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refreshStatus = useCallback(async () => {
    try {
      const s = await invokeBackend<WebServerStatus>("web_server_status");
      onStatusChange(s);
      setPortInput(String(s.port || 14280));
    } catch {
      // ignore
    }
  }, [onStatusChange]);

  useEffect(() => {
    void refreshStatus();
  }, [refreshStatus]);

  const handleStart = async () => {
    setBusy(true);
    setError(null);
    const parsed = Number.parseInt(portInput, 10);
    const port = Number.isFinite(parsed) && parsed >= 1024 && parsed <= 65535 ? parsed : 14280;
    try {
      const next = await invokeBackend<WebServerStatus>("web_server_start", { port });
      onStatusChange(next);
      onToast(`网页端已启动：${next.lanUrls[0] || next.localUrl}`);
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleStop = async () => {
    setBusy(true);
    setError(null);
    try {
      const next = await invokeBackend<WebServerStatus>("web_server_stop");
      onStatusChange(next);
      onToast("已关闭本地网页端服务");
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  };

  const copyUrl = (url: string) => {
    void navigator.clipboard?.writeText(url);
    onToast(`已复制网址：${url}`);
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-xs"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="w-full max-w-md overflow-hidden rounded-2xl border border-gray-200 bg-white shadow-2xl dark:border-gray-800 dark:bg-gray-900">
        <div className="flex items-center justify-between gap-2 border-b border-gray-100 px-5 py-4 dark:border-gray-800">
          <div>
            <h2 className="text-base font-semibold text-gray-900 dark:text-gray-100">
              局域网网页端（Web UI）
            </h2>
            <p className="text-xs text-gray-500 dark:text-gray-400">
              开启后可在手机、平板或其他电脑的浏览器中直接访问并操作 Agent Switcher。
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg px-2.5 py-1 text-xs text-gray-500 hover:bg-gray-100 dark:text-gray-400 dark:hover:bg-gray-800"
          >
            ✕
          </button>
        </div>

        <div className="space-y-4 p-5">
          <div className="flex items-center justify-between rounded-xl border border-gray-200 bg-gray-50/70 px-3.5 py-3 dark:border-gray-800 dark:bg-gray-950/40">
            <div className="flex items-center gap-2">
              <span
                className={`h-2.5 w-2.5 rounded-full ${
                  status.running ? "bg-emerald-500" : "bg-gray-400"
                }`}
              />
              <span className="text-sm font-medium text-gray-900 dark:text-gray-100">
                {status.running ? `运行中（端口 ${status.port}）` : "未启动"}
              </span>
            </div>
            {status.running ? (
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleStop()}
                className="rounded-lg border border-red-200 bg-red-50 px-3 py-1.5 text-xs font-semibold text-red-700 hover:bg-red-100 disabled:opacity-50 dark:border-red-900/50 dark:bg-red-950/40 dark:text-red-300"
              >
                {busy ? "停止中..." : "关闭网页端"}
              </button>
            ) : (
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleStart()}
                className="rounded-lg bg-gray-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-gray-800 disabled:opacity-50 dark:bg-gray-100 dark:text-gray-900 dark:hover:bg-gray-200"
              >
                {busy ? "启动中..." : "开启网页端"}
              </button>
            )}
          </div>

          {!status.running && (
            <div className="flex items-center justify-between gap-3">
              <label className="text-xs font-medium text-gray-700 dark:text-gray-300">
                监听端口（默认 14280）
              </label>
              <input
                type="number"
                min={1024}
                max={65535}
                value={portInput}
                onChange={(e) => setPortInput(e.target.value)}
                className="w-28 rounded-lg border border-gray-300 bg-white px-2.5 py-1 text-center text-xs text-gray-900 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-100"
              />
            </div>
          )}

          {status.running && (
            <div className="space-y-2">
              <p className="text-xs font-semibold text-gray-700 dark:text-gray-300">
                可用访问地址
              </p>
              {[...status.lanUrls, status.localUrl].map((url) => (
                <div
                  key={url}
                  className="flex items-center justify-between gap-2 rounded-lg border border-gray-200 bg-white px-3 py-2 dark:border-gray-700 dark:bg-gray-800"
                >
                  <span className="truncate font-mono text-xs text-gray-900 dark:text-gray-100">
                    {url}
                  </span>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <button
                      type="button"
                      onClick={() => copyUrl(url)}
                      className="rounded-md border border-gray-200 px-2 py-1 text-[11px] text-gray-700 hover:bg-gray-100 dark:border-gray-600 dark:text-gray-200 dark:hover:bg-gray-700"
                    >
                      复制
                    </button>
                    <button
                      type="button"
                      onClick={() => void openExternalUrl(url)}
                      className="rounded-md bg-gray-900 px-2 py-1 text-[11px] font-medium text-white hover:bg-gray-800 dark:bg-gray-100 dark:text-gray-900"
                    >
                      打开
                    </button>
                  </div>
                </div>
              ))}
              <p className="text-[11px] text-gray-500 dark:text-gray-400">
                同一局域网下的手机或电脑直接访问上方局域网 IP 地址，即可查看全部平台并远程切号。
              </p>
            </div>
          )}

          {error && (
            <p role="alert" className="text-xs text-red-600 dark:text-red-300">
              {error}
            </p>
          )}
        </div>
      </div>
    </div>
  );
}
