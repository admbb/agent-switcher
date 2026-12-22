import { useState, useEffect, useCallback, useRef } from "react";
import type { DownloadEvent, Update } from "@tauri-apps/plugin-updater";
import { isTauriRuntime } from "../lib/platform";
import { installUpdate, type UpdateInstallationStatus } from "../lib/updateInstallation";

export const CHECK_FOR_UPDATES_EVENT = "agent-switcher:check-for-updates";
const LAN_UPDATE_PROGRESS_EVENT = "lan-update-progress";
const UPDATE_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;

interface LanCheckUpdateResult {
  enabled: boolean;
  configured: boolean;
  available: boolean;
  version?: string;
  currentVersion?: string;
  body?: string | null;
  date?: string | null;
  endpoint?: string;
  reason?: string;
}

type UpdateStatus =
  | { kind: "idle" }
  | { kind: "checking"; manual: boolean }
  | { kind: "up-to-date"; source?: "lan" | "github" }
  | { kind: "available"; source: "github"; version: string; body?: string; update: Update }
  | { kind: "available"; source: "lan"; version: string; body?: string }
  | UpdateInstallationStatus
  | { kind: "error"; message: string };

export function UpdateChecker() {
  const [status, setStatus] = useState<UpdateStatus>({ kind: "idle" });
  const [dismissed, setDismissed] = useState(false);
  const checkInFlightRef = useRef(false);
  const manualRequestedRef = useRef(false);

  const checkForUpdate = useCallback(async (manual = false) => {
    if (!isTauriRuntime()) return;

    if (manual) {
      // A user request joins an automatic check already in flight, if any.
      manualRequestedRef.current = true;
      setDismissed(false);
      setStatus({ kind: "checking", manual: true });
    }
    if (checkInFlightRef.current) return;

    checkInFlightRef.current = true;
    if (!manual) {
      setStatus({ kind: "checking", manual: false });
      setDismissed(false);
    }

    let lanError: string | null = null;
    let lanUpToDate = false;

    try {
      // 1. Prefer LAN sync server hot-update when enabled and configured.
      try {
        const { invoke } = await import("@tauri-apps/api/core");
        const lan = await invoke<LanCheckUpdateResult>("lan_check_update");
        if (lan?.available && lan.version) {
          setDismissed(false);
          setStatus({
            kind: "available",
            source: "lan",
            version: lan.version,
            body: lan.body ?? undefined,
          });
          return;
        }
        if (lan?.reason === "up_to_date") {
          lanUpToDate = true;
        }
      } catch (err) {
        lanError = err instanceof Error ? err.message : String(err);
        console.warn("LAN update check failed, falling back to GitHub:", err);
      }

      // 2. Fallback to official GitHub Releases endpoint.
      const { check } = await import("@tauri-apps/plugin-updater");
      // Bound checks on offline or unresponsive update endpoints.
      const update = await check({ timeout: lanUpToDate ? 12000 : 30000 });
      if (update) {
        // Dismissing progress must not hide a discovered update.
        setDismissed(false);
        setStatus({
          kind: "available",
          source: "github",
          version: update.version,
          body: update.body ?? undefined,
          update,
        });
      } else {
        setStatus(
          manualRequestedRef.current
            ? { kind: "up-to-date", source: lanUpToDate ? "lan" : "github" }
            : { kind: "idle" }
        );
      }
    } catch (err) {
      console.error("Update check failed:", err);
      if (lanUpToDate) {
        setStatus(
          manualRequestedRef.current
            ? { kind: "up-to-date", source: "lan" }
            : { kind: "idle" }
        );
      } else if (manualRequestedRef.current) {
        const githubMessage = err instanceof Error ? err.message : String(err);
        setStatus({
          kind: "error",
          message: lanError
            ? `局域网：${lanError}；GitHub：${githubMessage}`
            : githubMessage,
        });
      } else {
        setStatus({ kind: "idle" });
      }
    } finally {
      manualRequestedRef.current = false;
      checkInFlightRef.current = false;
    }
  }, []);

  useEffect(() => {
    if (!isTauriRuntime()) return;

    const handleManualCheck = () => { void checkForUpdate(true); };
    window.addEventListener(CHECK_FOR_UPDATES_EVENT, handleManualCheck);
    void checkForUpdate();

    const interval = window.setInterval(() => {
      void checkForUpdate();
    }, UPDATE_CHECK_INTERVAL_MS);

    return () => {
      window.clearInterval(interval);
      window.removeEventListener(CHECK_FOR_UPDATES_EVENT, handleManualCheck);
    };
  }, [checkForUpdate]);

  useEffect(() => {
    if (status.kind !== "up-to-date" || dismissed) return;
    const timer = window.setTimeout(() => setDismissed(true), 6000);
    return () => window.clearTimeout(timer);
  }, [status.kind, dismissed]);

  const handleDownloadAndInstall = async () => {
    if (status.kind !== "available") return;

    try {
      if (!isTauriRuntime()) return;
      if (status.source === "lan") {
        const lanUpdater: Pick<Update, "downloadAndInstall"> = {
          async downloadAndInstall(onEvent) {
            const { invoke } = await import("@tauri-apps/api/core");
            const { listen } = await import("@tauri-apps/api/event");
            const unlisten = await listen<DownloadEvent>(LAN_UPDATE_PROGRESS_EVENT, (event) => {
              onEvent?.(event.payload);
            });
            try {
              await invoke("lan_install_update");
            } finally {
              unlisten();
            }
          },
        };
        await installUpdate(lanUpdater, setStatus);
      } else {
        await installUpdate(status.update, setStatus);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error("Update install failed:", err);
      setStatus({ kind: "error", message });
    }
  };

  const handleRelaunch = async () => {
    try {
      if (!isTauriRuntime()) return;
      const { relaunch } = await import("@tauri-apps/plugin-process");
      await relaunch();
    } catch (err) {
      console.error("Relaunch failed:", err);
    }
  };

  if (!isTauriRuntime()) {
    return null;
  }

  if (status.kind === "idle" || (status.kind === "checking" && !status.manual) || dismissed) {
    return null;
  }

  const formatBytes = (bytes: number) => {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  };

  return (
    <div className="fixed bottom-6 left-1/2 -translate-x-1/2 z-50 max-w-md w-full px-4">
      <div className="bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-700 rounded-xl shadow-xl p-4">
        {status.kind === "checking" && (
          <div className="flex items-center justify-between gap-3">
            <p className="text-sm font-medium text-gray-900 dark:text-gray-100" role="status">
              正在检查更新...
            </p>
            <button type="button" onClick={() => setDismissed(true)} className="px-3 py-1.5 text-xs font-medium rounded-lg bg-gray-100 hover:bg-gray-200 dark:bg-gray-800 dark:hover:bg-gray-700 text-gray-600 dark:text-gray-300">
              关闭
            </button>
          </div>
        )}
        {status.kind === "up-to-date" && (
          <div className="flex items-center justify-between gap-3">
            <p className="text-sm font-medium text-gray-900 dark:text-gray-100" role="status">
              Agent Switcher 已是最新版本{status.source === "lan" ? "（局域网校验）" : ""}。
            </p>
            <button onClick={() => setDismissed(true)} className="px-3 py-1.5 text-xs font-medium rounded-lg bg-gray-100 hover:bg-gray-200 dark:bg-gray-800 dark:hover:bg-gray-700 text-gray-600 dark:text-gray-300">
              关闭
            </button>
          </div>
        )}
        {status.kind === "available" && (
          <div className="flex items-start gap-3">
            <div className="flex-1 min-w-0">
              <p className="text-sm font-medium text-gray-900 dark:text-gray-100">
                发现新版本：v{status.version}
                <span className="ml-1.5 text-[11px] font-normal text-emerald-600 dark:text-emerald-400">
                  {status.source === "lan" ? "局域网热更新" : "GitHub"}
                </span>
              </p>
              {status.body && (
                <p className="text-xs text-gray-500 dark:text-gray-400 mt-0.5 truncate">
                  {status.body}
                </p>
              )}
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <button
                onClick={() => setDismissed(true)}
                className="px-3 py-1.5 text-xs font-medium rounded-lg bg-gray-100 hover:bg-gray-200 dark:bg-gray-800 dark:hover:bg-gray-700 text-gray-600 dark:text-gray-300 transition-colors"
              >
                稍后
              </button>
              <button
                onClick={handleDownloadAndInstall}
                className="px-3 py-1.5 text-xs font-medium rounded-lg bg-gray-900 hover:bg-gray-800 dark:bg-gray-100 dark:hover:bg-gray-200 text-white dark:text-gray-900 transition-colors"
              >
                立即更新
              </button>
            </div>
          </div>
        )}

        {status.kind === "downloading" && (
          <div>
            <div className="flex items-center justify-between mb-2">
              <p className="text-sm font-medium text-gray-900 dark:text-gray-100">正在下载更新...</p>
              <p className="text-xs text-gray-500 dark:text-gray-400">
                {formatBytes(status.downloaded)}
                {status.total ? ` / ${formatBytes(status.total)}` : ""}
              </p>
            </div>
            <div className="w-full bg-gray-100 dark:bg-gray-800 rounded-full h-1.5">
              <div
                className="bg-gray-900 dark:bg-gray-100 h-1.5 rounded-full transition-all duration-300"
                style={{
                  width:
                    status.total && status.total > 0
                      ? `${Math.min(100, (status.downloaded / status.total) * 100)}%`
                      : "50%",
                }}
              />
            </div>
          </div>
        )}

        {status.kind === "installing" && (
          <p className="text-sm font-medium text-gray-900 dark:text-gray-100" role="status">
            正在安装更新，请在系统弹出的授权提示中确认...
          </p>
        )}

        {status.kind === "ready" && (
          <div className="flex items-center justify-between">
            <p className="text-sm font-medium text-gray-900 dark:text-gray-100">
              更新已就绪，重启应用即可生效。
            </p>
            <div className="flex items-center gap-2 shrink-0">
              <button
                onClick={() => setDismissed(true)}
                className="px-3 py-1.5 text-xs font-medium rounded-lg bg-gray-100 hover:bg-gray-200 dark:bg-gray-800 dark:hover:bg-gray-700 text-gray-600 dark:text-gray-300 transition-colors"
              >
                稍后
              </button>
              <button
                onClick={handleRelaunch}
                className="px-3 py-1.5 text-xs font-medium rounded-lg bg-gray-900 hover:bg-gray-800 dark:bg-gray-100 dark:hover:bg-gray-200 text-white dark:text-gray-900 transition-colors"
              >
                立即重启
              </button>
            </div>
          </div>
        )}

        {status.kind === "error" && (
          <div className="flex items-center justify-between">
            <p className="text-sm text-red-600 dark:text-red-300">
              检查更新失败：{status.message}
            </p>
            <button
              onClick={() => setDismissed(true)}
              className="px-3 py-1.5 text-xs font-medium rounded-lg bg-gray-100 hover:bg-gray-200 dark:bg-gray-800 dark:hover:bg-gray-700 text-gray-600 dark:text-gray-300 transition-colors shrink-0 ml-2"
            >
              关闭
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
