import { useEffect, useRef, useState } from "react";

const storageKey = "agent-switcher.memo.v1";

export function Memo({ onClose }: { onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [original] = useState(() => localStorage.getItem(storageKey) ?? "");
  const [content, setContent] = useState(original);
  const [error, setError] = useState("");
  useEffect(() => { dialog.current?.showModal(); }, []);

  function close() {
    if (content === original || window.confirm("放弃未保存的修改？")) onClose();
  }

  function save() {
    try {
      localStorage.setItem(storageKey, content);
      onClose();
    } catch {
      setError("保存失败，请检查本机存储空间后重试。");
    }
  }

  return (
    <dialog ref={dialog} aria-labelledby="memo-title"
      onCancel={event => { event.preventDefault(); close(); }}
      className="m-auto w-[min(32rem,92vw)] space-y-4 rounded-2xl bg-white p-5 text-gray-900 shadow-xl backdrop:bg-black/40 dark:bg-gray-900 dark:text-gray-100">
      <h2 id="memo-title" className="font-semibold">备忘录</h2>
      <textarea autoFocus aria-label="备忘录内容" spellCheck={false} rows={10}
        placeholder="记录平台、账号、密码或备注…" value={content} onChange={event => setContent(event.target.value)}
        className="w-full rounded-lg border border-gray-300 bg-transparent p-2 text-sm dark:border-gray-600" />
      {error && <p role="alert" className="text-sm text-red-600">{error}</p>}
      <div className="flex items-center gap-3 text-sm">
        <span className="mr-auto text-xs text-gray-500">仅在本机明文保存</span>
        <button type="button" onClick={close}>关闭</button>
        <button type="button" onClick={save} className="rounded-lg bg-gray-900 px-4 py-2 text-white dark:bg-gray-100 dark:text-gray-900">保存</button>
      </div>
    </dialog>
  );
}
