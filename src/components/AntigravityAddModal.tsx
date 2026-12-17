import { useEffect, useState } from "react";
import type { UnifiedAccount } from "../types";

export type AntigravityAddTab = "oauth" | "token";

interface AntigravityAddModalProps {
  isOpen: boolean;
  initialTab?: AntigravityAddTab;
  onClose: () => void;
  onStartOAuth: (gcp?: boolean) => Promise<UnifiedAccount>;
  onImportRefreshToken: (
    refreshToken: string,
    label?: string | null
  ) => Promise<UnifiedAccount>;
}

function formatError(err: unknown): string {
  if (!err) return "Unknown error";
  if (err instanceof Error && err.message) return err.message;
  if (typeof err === "string") return err;
  try {
    return JSON.stringify(err);
  } catch {
    return "Unknown error";
  }
}

export function AntigravityAddModal({
  isOpen,
  initialTab = "oauth",
  onClose,
  onStartOAuth,
  onImportRefreshToken,
}: AntigravityAddModalProps) {
  const [activeTab, setActiveTab] = useState<AntigravityAddTab>(initialTab);
  const [channel, setChannel] = useState("auto");
  const [refreshToken, setRefreshToken] = useState("");
  const [label, setLabel] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (isOpen) {
      setActiveTab(initialTab);
      setError(null);
    }
  }, [initialTab, isOpen]);

  const resetForm = () => {
    setChannel("auto");
    setRefreshToken("");
    setLabel("");
    setError(null);
    setLoading(false);
  };

  const handleClose = () => {
    if (loading) return;
    resetForm();
    onClose();
  };

  const handleOAuthLogin = async () => {
    try {
      setLoading(true);
      setError(null);
      await onStartOAuth(channel === "auto" ? undefined : channel === "gcp");
      resetForm();
      onClose();
    } catch (err) {
      setError(formatError(err));
      setLoading(false);
    }
  };

  const handleImportToken = async () => {
    const trimmed = refreshToken.trim();
    if (!trimmed) {
      setError("请先粘贴 Refresh Token。");
      return;
    }

    try {
      setLoading(true);
      setError(null);
      await onImportRefreshToken(trimmed, label.trim() || null);
      resetForm();
      onClose();
    } catch (err) {
      setError(formatError(err));
      setLoading(false);
    }
  };

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="ag-add-title"
        className="bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-700 rounded-2xl w-full max-w-md mx-4 shadow-xl"
      >
        {/* Header */}
        <div className="flex items-center justify-between p-5 border-b border-gray-100 dark:border-gray-800">
          <h2
            id="ag-add-title"
            className="text-lg font-semibold text-gray-900 dark:text-gray-100"
          >
            添加 Antigravity 账号
          </h2>
          <button
            type="button"
            onClick={handleClose}
            disabled={loading}
            className="text-gray-400 hover:text-gray-600 dark:hover:text-gray-300 transition-colors disabled:opacity-40"
          >
            ✕
          </button>
        </div>

        {/* Tabs */}
        <div className="flex border-b border-gray-100 dark:border-gray-800">
          {(["oauth", "token"] as AntigravityAddTab[]).map((tab) => (
            <button
              key={tab}
              type="button"
              disabled={loading}
              onClick={() => {
                setActiveTab(tab);
                setError(null);
              }}
              className={`flex-1 px-4 py-3 text-sm font-medium transition-colors disabled:opacity-50 ${
                activeTab === tab
                  ? "text-gray-900 dark:text-gray-100 border-b-2 border-gray-900 dark:border-gray-100 -mb-px"
                  : "text-gray-400 dark:text-gray-500 hover:text-gray-600 dark:hover:text-gray-300"
              }`}
            >
              {tab === "oauth" ? "OAuth 登录" : "导入 Refresh Token"}
            </button>
          ))}
        </div>

        {/* Content */}
        <div className="p-5 space-y-4">
          {activeTab === "oauth" ? (
            <div className="text-sm text-gray-500 dark:text-gray-400">
              {loading ? (
                <div className="text-center py-5">
                  <div className="animate-spin h-8 w-8 border-2 border-gray-900 dark:border-gray-100 border-t-transparent rounded-full mx-auto mb-3"></div>
                  <p className="text-gray-700 dark:text-gray-200 font-medium mb-1">
                    等待浏览器完成登录...
                  </p>
                  <p className="text-xs text-gray-500 dark:text-gray-400">
                    请在浏览器中完成 Google 账号授权以绑定 Antigravity 账号。
                  </p>
                </div>
              ) : (
                <div className="space-y-2">
                  <p className="text-gray-700 dark:text-gray-300">
                    通过 Google 登录 Antigravity，已有账号可直接切换。
                  </p>
                  <p className="text-xs text-gray-400 dark:text-gray-500">
                    Windows 可使用本机运行的 Antigravity Tools 完成授权，无需填写密钥。自定义凭据可在设置中管理。
                  </p>
                  <select aria-label="授权通道" className="w-full rounded-lg border p-2 dark:bg-gray-900"
                    value={channel} onChange={e => setChannel(e.target.value)}>
                    <option value="auto">自动（跟随本机授权设置）</option>
                    <option value="standard">标准 Google 登录</option>
                    <option value="gcp">企业 Google Cloud / Vertex AI</option>
                  </select>
                </div>
              )}
            </div>
          ) : (
            <div className="space-y-4">
              <div>
                <label
                  htmlFor="ag-account-label"
                  className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1.5"
                >
                  账号标签（可选）
                </label>
                <input
                  id="ag-account-label"
                  type="text"
                  value={label}
                  disabled={loading}
                  onChange={(e) => setLabel(e.target.value)}
                  placeholder="留空则默认使用账号邮箱"
                  className="w-full px-4 py-2.5 bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-lg text-sm text-gray-900 dark:text-gray-100 placeholder-gray-400 dark:placeholder-gray-500 focus:outline-none focus:border-gray-400 dark:focus:border-gray-500 focus:ring-1 focus:ring-gray-400 dark:focus:ring-gray-500 transition-colors"
                />
              </div>

              <div>
                <label
                  htmlFor="ag-refresh-token"
                  className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1.5"
                >
                  Refresh Token
                </label>
                <textarea
                  id="ag-refresh-token"
                  rows={4}
                  value={refreshToken}
                  disabled={loading}
                  onChange={(e) => setRefreshToken(e.target.value)}
                  placeholder="1//0..."
                  className="w-full px-4 py-2.5 bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-lg font-mono text-xs text-gray-900 dark:text-gray-100 placeholder-gray-400 dark:placeholder-gray-500 focus:outline-none focus:border-gray-400 dark:focus:border-gray-500 focus:ring-1 focus:ring-gray-400 dark:focus:ring-gray-500 transition-colors"
                />
                <p className="text-xs text-gray-400 dark:text-gray-500 mt-1.5">
                  粘贴已有的 Google OAuth Refresh Token 直接导入账号。
                </p>
              </div>
            </div>
          )}

          {error && (
            <div className="p-3 bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-700 rounded-lg text-red-600 dark:text-red-300 text-sm">
              {error}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex gap-3 p-5 border-t border-gray-100 dark:border-gray-800">
          <button
            type="button"
            onClick={handleClose}
            disabled={loading}
            className="flex-1 px-4 py-2.5 text-sm font-medium rounded-lg bg-gray-100 hover:bg-gray-200 dark:bg-gray-800 dark:hover:bg-gray-700 text-gray-700 dark:text-gray-200 transition-colors disabled:opacity-50"
          >
            取消
          </button>
          <button
            type="button"
            onClick={() =>
              void (activeTab === "oauth" ? handleOAuthLogin() : handleImportToken())
            }
            disabled={loading}
            className="flex-1 px-4 py-2.5 text-sm font-medium rounded-lg bg-gray-900 hover:bg-gray-800 dark:bg-gray-100 dark:hover:bg-gray-200 text-white dark:text-gray-900 transition-colors disabled:opacity-50"
          >
            {loading
              ? activeTab === "oauth"
                ? "等待中..."
                : "导入中..."
              : activeTab === "oauth"
                ? "开始 OAuth 登录"
                : "导入 Token"}
          </button>
        </div>
      </div>
    </div>
  );
}
