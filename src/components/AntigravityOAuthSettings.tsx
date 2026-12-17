import { useEffect, useState } from "react";
import { invokeBackend } from "../lib/platform";
import type { UnifiedAccount } from "../types";

const labels = {
  saved: "已保存到 Windows 凭据管理器",
  external: "正在使用环境变量或旧配置文件",
  missing: "凭据缺失",
};
type Status = keyof typeof labels;
const field = "w-full rounded-lg border border-gray-300 dark:border-gray-700 bg-white dark:bg-gray-900 px-2 py-2 text-sm";
const button = "rounded-lg bg-blue-600 px-3 py-2 font-medium text-white hover:bg-blue-700 disabled:opacity-50";

export function AntigravityOAuthSettings({ accounts }: { accounts: UnifiedAccount[] }) {
  const [gcp, setGcp] = useState(false);
  const [status, setStatus] = useState<Status>();
  const [clientId, setClientId] = useState("");
  const [secret, setSecret] = useState("");
  const [accountId, setAccountId] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [confirmClear, setConfirmClear] = useState(false);

  useEffect(() => {
    let current = true;
    invokeBackend<Status>("antigravity_oauth_settings", { gcp, action: "status" })
      .then(value => { if (current) setStatus(value); })
      .catch(e => { if (current) setError(String(e)); });
    return () => { current = false; };
  }, [gcp]);

  function reset() {
    setClientId("");
    setSecret("");
    setConfirmClear(false);
    setNotice("");
    setError("");
  }

  async function run(action: "save" | "clear" | "rebind") {
    setBusy(true);
    reset();
    try {
      if (action === "rebind") {
        setNotice("请在浏览器中登录所选 Google 账号，120 秒内完成授权。");
        const account = await invokeBackend<UnifiedAccount>("start_antigravity_oauth", { accountId });
        setNotice("已重新绑定 " + (account.email || account.name));
      } else {
        const next = await invokeBackend<Status>("antigravity_oauth_settings", {
          action, gcp, ...(action === "save" ? { clientId: clientId.trim(), clientSecret: secret.trim() } : {}),
        });
        setStatus(next);
        setNotice(action === "save" ? "已保存，可重试切号。" : "已移除本机保存的凭据。");
      }
    } catch (e) {
      setNotice("");
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <details className="rounded-xl border border-gray-200 p-3.5 text-xs text-gray-700 dark:border-gray-800 dark:text-gray-200"
      onToggle={e => { if (!e.currentTarget.open) reset(); }}>
      <summary className="cursor-pointer text-sm font-semibold">Antigravity OAuth</summary>
      <fieldset disabled={busy} className="mt-3 min-w-0 space-y-3">
        <label className="block">客户端类型
          <select className={field} value={gcp ? "gcp" : "standard"}
            onChange={e => { reset(); setStatus(undefined); setGcp(e.target.value === "gcp"); }}>
            <option value="standard">标准 / 个人</option>
            <option value="gcp">企业 / GCP</option>
          </select>
        </label>
        <p>{status ? labels[status] : error ? "状态不可用" : "读取中…"}</p>
        <p className="leading-5 text-gray-500 dark:text-gray-400">
          请使用原账号授权所用的 OAuth 客户端凭据。保存后优先在本机使用，不随局域网同步。保存时不会向 Google 验证。
        </p>
        <label className="block">Client ID
          <input className={field} autoComplete="off" spellCheck={false} value={clientId}
            onChange={e => setClientId(e.target.value)} />
        </label>
        <label className="block">Client Secret
          <input className={field} type="password" autoComplete="new-password" value={secret}
            onChange={e => setSecret(e.target.value)} />
        </label>
        <div className="flex flex-wrap items-center gap-3">
          <button type="button" className={button} disabled={!clientId.trim() || !secret.trim() || confirmClear}
            onClick={() => run("save")}>{status === "saved" ? "替换凭据" : "保存凭据"}</button>
          {status === "saved" && <button type="button" className="text-red-600 dark:text-red-400"
            onClick={() => confirmClear ? run("clear") : setConfirmClear(true)}>
            {confirmClear ? "确认移除本机凭据" : "移除"}</button>}
          {confirmClear && <button type="button" onClick={() => setConfirmClear(false)}>取消</button>}
        </div>
        {confirmClear && <p>移除后将回退到已有环境变量或旧配置文件。</p>}
        {accounts.length > 0 && <div className="space-y-2 border-t border-gray-200 pt-3 dark:border-gray-700">
          <label className="block">重新绑定已有账号
            <select className={field} value={accountId} onChange={e => { reset(); setAccountId(e.target.value); }}>
              <option value="">选择需要重新授权的账号</option>
              {accounts.map(a => <option key={a.id} value={a.id}>{a.email || a.name}</option>)}
            </select>
          </label>
          <p>自动使用该账号原有的客户端类型。请先保存对应凭据。</p>
          <button type="button" className={button} disabled={!accounts.some(a => a.id === accountId) || !!clientId || !!secret || confirmClear}
            onClick={() => run("rebind")}>通过 Google 重新授权</button>
        </div>}
      </fieldset>
      {notice && <p className="mt-2 break-words" role="status">{notice}</p>}
      {error && <p className="mt-2 break-words text-red-600 dark:text-red-400" role="alert">{error}</p>}
    </details>
  );
}
