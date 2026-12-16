import { useState } from "react";
import type { PendingSwitch, ProviderKind } from "../types";

interface PendingSwitchBannerProps {
  pendingSwitches: PendingSwitch[];
  activeProvider: ProviderKind;
  confirmingProvider: ProviderKind | null;
  dismissingProvider: ProviderKind | null;
  onConfirm: (provider: ProviderKind, force: boolean) => Promise<void>;
  onDismiss: (provider: ProviderKind) => Promise<void>;
}

function providerLabel(provider: ProviderKind): string {
  return provider === "antigravity" ? "Antigravity" : "Codex";
}

function providerBadgeClass(_provider: ProviderKind): string {
  return "bg-white/90 text-gray-800 border-amber-300/80 dark:bg-gray-900/70 dark:text-gray-100 dark:border-amber-700/70";
}

export function PendingSwitchBanner({
  pendingSwitches,
  activeProvider,
  confirmingProvider,
  dismissingProvider,
  onConfirm,
  onDismiss,
}: PendingSwitchBannerProps) {
  const [forceByProvider, setForceByProvider] = useState<Record<ProviderKind, boolean>>({
    codex: true,
    antigravity: true,
  });

  if (pendingSwitches.length === 0) return null;

  const ordered = [...pendingSwitches].sort((a, b) => {
    if (a.provider === activeProvider && b.provider !== activeProvider) return -1;
    if (b.provider === activeProvider && a.provider !== activeProvider) return 1;
    return b.createdAt - a.createdAt;
  });

  return (
    <div className="mb-4 space-y-2.5" role="region" aria-label="待确认切号">
      {ordered.map((pending) => {
        const isConfirming = confirmingProvider === pending.provider;
        const isDismissing = dismissingProvider === pending.provider;
        const busy = isConfirming || isDismissing;
        const force = forceByProvider[pending.provider];
        const isOtherProvider = pending.provider !== activeProvider;

        return (
          <div
            key={`${pending.provider}:${pending.targetAccountId}`}
            className="rounded-xl border border-amber-300 bg-amber-50/90 px-4 py-3 text-amber-950 shadow-sm dark:border-amber-700/80 dark:bg-amber-950/35 dark:text-amber-100"
          >
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span
                    className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-semibold ${providerBadgeClass(
                      pending.provider
                    )}`}
                  >
                    {providerLabel(pending.provider)}
                  </span>
                  <span className="text-xs font-semibold tracking-wide text-amber-800 dark:text-amber-300">
                    待确认切号
                  </span>
                  {isOtherProvider && (
                    <span className="text-[11px] text-amber-700/80 dark:text-amber-300/80">
                      （其他平台）
                    </span>
                  )}
                </div>
                <p className="text-sm font-medium text-amber-950 dark:text-amber-50">
                  <span className="truncate">{pending.fromAccountLabel ?? "当前账号"}</span>
                  <span className="mx-1.5 text-amber-600 dark:text-amber-400">→</span>
                  <span className="font-semibold">{pending.targetAccountLabel}</span>
                </p>
                {pending.reason && (
                  <p className="text-xs text-amber-800 dark:text-amber-200/90">
                    {pending.reason}
                  </p>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-2 shrink-0">
                <label className="inline-flex items-center gap-1.5 rounded-lg border border-amber-300/80 bg-white/70 px-2.5 py-1.5 text-xs font-medium text-amber-900 dark:border-amber-700/70 dark:bg-amber-900/30 dark:text-amber-100">
                  <input
                    type="checkbox"
                    checked={force}
                    disabled={busy}
                    onChange={(event) =>
                      setForceByProvider((prev) => ({
                        ...prev,
                        [pending.provider]: event.target.checked,
                      }))
                    }
                    className="h-3.5 w-3.5 accent-amber-600"
                  />
                  强制重启
                </label>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void onConfirm(pending.provider, force)}
                  className="rounded-lg bg-amber-600 px-3 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-amber-700 disabled:opacity-50"
                >
                  {isConfirming ? "切换中..." : "确认并切换"}
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void onDismiss(pending.provider)}
                  className="rounded-lg border border-amber-300 bg-white/80 px-3 py-1.5 text-xs font-medium text-amber-900 transition-colors hover:bg-white disabled:opacity-50 dark:border-amber-700 dark:bg-transparent dark:text-amber-200 dark:hover:bg-amber-900/40"
                >
                  {isDismissing ? "忽略中..." : "忽略"}
                </button>
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}
