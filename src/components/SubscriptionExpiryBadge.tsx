import { useState } from "react";

interface SubscriptionExpiryBadgeProps {
  expiresAt?: string | null;
  editable?: boolean;
  compact?: boolean;
  onSave?: (nextIso: string | null) => Promise<unknown>;
}

export function formatSubscriptionExpiryInfo(timestamp: string | null | undefined): {
  label: string;
  shortLabel: string;
  toneClass: string;
  hasValue: boolean;
  isUrgent: boolean;
} {
  if (!timestamp) {
    return {
      label: "订阅有效期未设置",
      shortLabel: "未设置有效期",
      toneClass: "text-gray-400 dark:text-gray-500",
      hasValue: false,
      isUrgent: false,
    };
  }
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) {
    return {
      label: "订阅有效期未知",
      shortLabel: "有效期未知",
      toneClass: "text-gray-400 dark:text-gray-500",
      hasValue: false,
      isUrgent: false,
    };
  }

  const formatted = `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日`;
  const shortDate = `${date.getMonth() + 1}/${date.getDate()}`;
  const remainingMs = date.getTime() - Date.now();
  const days = Math.ceil(remainingMs / (24 * 3_600_000));

  if (remainingMs <= 0) {
    return {
      label: `订阅已于 ${formatted} 到期`,
      shortLabel: "已到期",
      toneClass: "text-red-600 dark:text-red-400",
      hasValue: true,
      isUrgent: true,
    };
  }
  if (days <= 3) {
    return {
      label: `有效期至 ${formatted}（剩 ${days} 天）`,
      shortLabel: `剩 ${days} 天`,
      toneClass: "text-red-600 dark:text-red-400",
      hasValue: true,
      isUrgent: true,
    };
  }
  if (days <= 7) {
    return {
      label: `有效期至 ${formatted}（剩 ${days} 天）`,
      shortLabel: `剩 ${days} 天`,
      toneClass: "text-amber-600 dark:text-amber-400",
      hasValue: true,
      isUrgent: true,
    };
  }
  return {
    label: `有效期至 ${formatted}`,
    shortLabel: `至 ${shortDate}`,
    toneClass: "text-gray-500 dark:text-gray-400",
    hasValue: true,
    isUrgent: false,
  };
}

function toDateInputValue(timestamp: string | null | undefined): string {
  if (!timestamp) return "";
  const d = new Date(timestamp);
  if (Number.isNaN(d.getTime())) return "";
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function SubscriptionExpiryBadge({
  expiresAt,
  editable = false,
  compact = false,
  onSave,
}: SubscriptionExpiryBadgeProps) {
  const [editing, setEditing] = useState(false);
  const [draftDate, setDraftDate] = useState(() => toDateInputValue(expiresAt));
  const [saving, setSaving] = useState(false);

  const info = formatSubscriptionExpiryInfo(expiresAt);

  if (editing && editable && onSave) {
    return (
      <span
        className="inline-flex items-center gap-1 rounded-md border border-gray-300 bg-white px-1.5 py-0.5 text-[11px] shadow-sm dark:border-gray-600 dark:bg-gray-800"
        onClick={(e) => e.stopPropagation()}
      >
        <input
          type="date"
          value={draftDate}
          onChange={(e) => setDraftDate(e.target.value)}
          disabled={saving}
          className="bg-transparent text-[11px] text-gray-800 focus:outline-none dark:text-gray-100"
        />
        <button
          type="button"
          disabled={saving}
          onClick={async () => {
            setSaving(true);
            try {
              const iso = draftDate
                ? new Date(`${draftDate}T23:59:59`).toISOString()
                : null;
              await onSave(iso);
              setEditing(false);
            } finally {
              setSaving(false);
            }
          }}
          className="rounded bg-gray-900 px-1.5 py-0.5 text-[10px] font-medium text-white hover:bg-gray-800 disabled:opacity-50 dark:bg-gray-100 dark:text-gray-900"
        >
          存
        </button>
        {info.hasValue && (
          <button
            type="button"
            disabled={saving}
            onClick={async () => {
              setSaving(true);
              try {
                await onSave(null);
                setDraftDate("");
                setEditing(false);
              } finally {
                setSaving(false);
              }
            }}
            className="text-[10px] text-red-500 hover:underline"
          >
            清
          </button>
        )}
        <button
          type="button"
          disabled={saving}
          onClick={() => setEditing(false)}
          className="text-[10px] text-gray-400 hover:text-gray-700 dark:hover:text-gray-200"
        >
          ✕
        </button>
      </span>
    );
  }

  if (!editable || !onSave) {
    return (
      <span className={`text-[11px] ${info.toneClass}`} title={info.label}>
        {compact ? info.shortLabel : info.label}
      </span>
    );
  }

  return (
    <button
      type="button"
      onClick={(e) => {
        e.stopPropagation();
        setDraftDate(toDateInputValue(expiresAt));
        setEditing(true);
      }}
      title={`${info.label}（点击编辑订阅有效期）`}
      className={`inline-flex items-center gap-1 rounded px-1 py-0.5 text-[11px] transition-colors hover:bg-gray-100 dark:hover:bg-gray-800 ${info.toneClass}`}
    >
      <span>{compact ? info.shortLabel : info.label}</span>
      <span className="text-[10px] opacity-60">✎</span>
    </button>
  );
}
