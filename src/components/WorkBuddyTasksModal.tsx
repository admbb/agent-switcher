import { useCallback, useEffect, useState } from "react";
import type {
  WorkBuddyAccountMeta,
  WorkBuddyCheckinStatus,
  WorkBuddyGrowthTask,
  WorkBuddyTravelStatus,
} from "../types/workbuddy";
import {
  formatCredits,
  getWorkBuddyAccountLabel,
  isCheckedInToday,
} from "../lib/workbuddy";

interface WorkBuddyTasksModalProps {
  account: WorkBuddyAccountMeta | null;
  checkinStatus?: WorkBuddyCheckinStatus;
  travelStatus?: WorkBuddyTravelStatus;
  onClose: () => void;
  onLoadTasks: (accountId: string) => Promise<WorkBuddyGrowthTask[]>;
  onAcceptTasks: (accountId: string, codes: string[]) => Promise<number>;
  onClaimTask: (accountId: string, code: string) => Promise<{ ok: boolean; credit: number | null; already: boolean }>;
  onCheckin: (accountId: string) => Promise<unknown>;
  onDepartTravel: (accountId: string) => Promise<unknown>;
  onClaimTravel: (accountId: string) => Promise<unknown>;
  onRunOneClick: (accountId: string) => Promise<unknown>;
}

const STATUS_LABELS: Record<string, string> = {
  not_accepted: "未接取",
  accepted: "已接取",
  in_progress: "进行中",
  completed: "待领奖",
  claimed: "已领奖",
};

export function WorkBuddyTasksModal({
  account,
  checkinStatus,
  travelStatus,
  onClose,
  onLoadTasks,
  onAcceptTasks,
  onClaimTask,
  onCheckin,
  onDepartTravel,
  onClaimTravel,
  onRunOneClick,
}: WorkBuddyTasksModalProps) {
  const [tasks, setTasks] = useState<WorkBuddyGrowthTask[]>([]);
  const [loading, setLoading] = useState(false);
  const [busyCode, setBusyCode] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!account) return;
    setLoading(true);
    setError(null);
    try {
      const list = await onLoadTasks(account.id);
      setTasks(list);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [account, onLoadTasks]);

  useEffect(() => {
    if (account) {
      setNotice(null);
      void load();
    }
  }, [account, load]);

  if (!account) return null;

  const checkedIn = isCheckedInToday(checkinStatus);
  const travelState = travelStatus?.state ?? travelStatus?.status ?? "unknown";
  const unacceptedCodes = tasks
    .filter((t) => !t.locked && !t.claimed && t.status === "not_accepted")
    .map((t) => t.code);
  const claimableTasks = tasks.filter((t) => t.claimable);

  const runAction = async (key: string, fn: () => Promise<void>) => {
    setBusyCode(key);
    setError(null);
    setNotice(null);
    try {
      await fn();
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyCode(null);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
      <div
        role="dialog"
        aria-modal="true"
        className="flex max-h-[82vh] w-full max-w-xl flex-col rounded-2xl border border-gray-200 bg-white shadow-xl dark:border-gray-700 dark:bg-gray-900"
      >
        <div className="flex items-center justify-between border-b border-gray-100 px-5 py-4 dark:border-gray-800">
          <div>
            <h2 className="text-base font-semibold text-gray-900 dark:text-gray-100">
              积分任务与领奖 · {getWorkBuddyAccountLabel(account)}
            </h2>
            <p className="text-xs text-gray-500 dark:text-gray-400">
              每日签到、猫猫旅行、成长任务一键接取与奖励领取
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="text-gray-400 hover:text-gray-700 dark:hover:text-gray-200"
          >
            ✕
          </button>
        </div>

        <div className="flex-1 space-y-4 overflow-y-auto p-5">
          {/* Quick summary actions */}
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
            <div className="rounded-xl border border-gray-200 bg-gray-50/70 p-3 dark:border-gray-800 dark:bg-gray-950/40">
              <p className="text-[11px] text-gray-500 dark:text-gray-400">每日签到</p>
              <p className="mt-1 text-xs font-semibold text-gray-900 dark:text-gray-100">
                {checkedIn ? "今日已签到" : "今日未签到"}
              </p>
              <button
                type="button"
                disabled={busyCode !== null || checkedIn}
                onClick={() =>
                  void runAction("checkin", async () => {
                    await onCheckin(account.id);
                    setNotice("已完成今日签到。");
                  })
                }
                className="mt-2 w-full rounded-lg border border-gray-300 bg-white py-1 text-xs font-medium text-gray-800 hover:bg-gray-100 disabled:opacity-50 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-200"
              >
                {busyCode === "checkin" ? "签到中..." : checkedIn ? "已完成" : "立即签到"}
              </button>
            </div>

            <div className="rounded-xl border border-gray-200 bg-gray-50/70 p-3 dark:border-gray-800 dark:bg-gray-950/40">
              <p className="text-[11px] text-gray-500 dark:text-gray-400">猫猫旅行</p>
              <p className="mt-1 text-xs font-semibold text-gray-900 dark:text-gray-100">
                {travelState === "arrived"
                  ? "已到达 · 可领奖"
                  : travelState === "traveling"
                    ? `旅行中${travelStatus?.locationName ? ` (${travelStatus.locationName})` : ""}`
                    : travelStatus?.dailyLimitReached
                      ? "今日次数已满"
                      : travelState === "idle"
                        ? "空闲待派发"
                        : travelStatus?.label || "待查询"}
              </p>
              <div className="mt-2 flex gap-1.5">
                {travelState === "arrived" ? (
                  <button
                    type="button"
                    disabled={busyCode !== null}
                    onClick={() =>
                      void runAction("travel-claim", async () => {
                        await onClaimTravel(account.id);
                        setNotice("已领取猫猫旅行奖励。");
                      })
                    }
                    className="w-full rounded-lg bg-emerald-600 py-1 text-xs font-medium text-white hover:bg-emerald-700 disabled:opacity-50"
                  >
                    {busyCode === "travel-claim" ? "领奖中..." : "领取奖励"}
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={
                      busyCode !== null ||
                      travelState === "traveling" ||
                      travelStatus?.dailyLimitReached === true
                    }
                    onClick={() =>
                      void runAction("travel-depart", async () => {
                        await onDepartTravel(account.id);
                        setNotice("已派发猫猫出发旅行。");
                      })
                    }
                    className="w-full rounded-lg border border-gray-300 bg-white py-1 text-xs font-medium text-gray-800 hover:bg-gray-100 disabled:opacity-50 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-200"
                  >
                    {busyCode === "travel-depart" ? "派发中..." : "派猫猫出发"}
                  </button>
                )}
              </div>
            </div>

            <div className="rounded-xl border border-gray-200 bg-gray-50/70 p-3 dark:border-gray-800 dark:bg-gray-950/40">
              <p className="text-[11px] text-gray-500 dark:text-gray-400">一键执行</p>
              <p className="mt-1 text-xs font-semibold text-gray-900 dark:text-gray-100">
                可接 {unacceptedCodes.length} · 可领 {claimableTasks.length}
              </p>
              <button
                type="button"
                disabled={busyCode !== null}
                onClick={() =>
                  void runAction("one-click", async () => {
                    await onRunOneClick(account.id);
                    setNotice("已完成该账号的一键签到、猫猫旅行与任务领奖。");
                  })
                }
                className="mt-2 w-full rounded-lg bg-gray-900 py-1 text-xs font-semibold text-white hover:bg-gray-800 disabled:opacity-50 dark:bg-gray-100 dark:text-gray-900"
              >
                {busyCode === "one-click" ? "执行中..." : "一键全领"}
              </button>
            </div>
          </div>

          {notice && (
            <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-800 dark:border-emerald-800/70 dark:bg-emerald-950/40 dark:text-emerald-200">
              {notice}
            </div>
          )}
          {error && (
            <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700 dark:border-red-800/70 dark:bg-red-950/40 dark:text-red-300">
              {error}
            </div>
          )}

          {/* Growth Tasks list */}
          <div>
            <div className="mb-2 flex items-center justify-between">
              <h3 className="text-xs font-semibold text-gray-700 dark:text-gray-300">
                成长任务列表（{tasks.length}）
              </h3>
              <div className="flex items-center gap-1.5">
                {unacceptedCodes.length > 0 && (
                  <button
                    type="button"
                    disabled={busyCode !== null}
                    onClick={() =>
                      void runAction("accept-all", async () => {
                        const n = await onAcceptTasks(account.id, unacceptedCodes);
                        setNotice(`已一键接取 ${n} 个成长任务。`);
                      })
                    }
                    className="rounded-md border border-gray-300 bg-white px-2 py-1 text-[11px] font-medium text-gray-700 hover:bg-gray-100 disabled:opacity-50 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-200"
                  >
                    一键接取 ({unacceptedCodes.length})
                  </button>
                )}
                <button
                  type="button"
                  disabled={loading}
                  onClick={() => void load()}
                  className="rounded-md border border-gray-200 px-2 py-1 text-[11px] text-gray-600 hover:bg-gray-100 dark:border-gray-700 dark:text-gray-300 dark:hover:bg-gray-800"
                >
                  {loading ? "加载中..." : "刷新"}
                </button>
              </div>
            </div>

            {loading && tasks.length === 0 ? (
              <div className="py-8 text-center text-xs text-gray-500 dark:text-gray-400">
                正在查询官方成长任务...
              </div>
            ) : tasks.length === 0 ? (
              <div className="rounded-lg border border-dashed border-gray-200 py-6 text-center text-xs text-gray-500 dark:border-gray-800 dark:text-gray-400">
                暂无成长任务数据。
              </div>
            ) : (
              <div className="space-y-2">
                {tasks.map((task) => (
                  <div
                    key={task.code}
                    className="flex items-start justify-between gap-3 rounded-xl border border-gray-200 p-3 dark:border-gray-800"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-xs font-semibold text-gray-900 dark:text-gray-100">
                          {task.title}
                        </span>
                        <span
                          className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${
                            task.claimable
                              ? "bg-emerald-50 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300"
                              : task.claimed
                                ? "bg-gray-100 text-gray-500 dark:bg-gray-800 dark:text-gray-400"
                                : "bg-amber-50 text-amber-700 dark:bg-amber-900/30 dark:text-amber-300"
                          }`}
                        >
                          {task.locked
                            ? "未解锁"
                            : STATUS_LABELS[task.status] ?? task.status}
                        </span>
                        {task.rewardCredit !== null && task.rewardCredit > 0 && (
                          <span className="rounded bg-emerald-50 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300">
                            +{formatCredits(task.rewardCredit)} 积分
                          </span>
                        )}
                      </div>
                      {task.description && (
                        <p className="mt-1 text-[11px] text-gray-500 dark:text-gray-400">
                          {task.description}
                        </p>
                      )}
                      {task.current !== null && task.target !== null && (
                        <p className="mt-1 text-[11px] tabular-nums text-gray-400 dark:text-gray-500">
                          进度：{task.current} / {task.target}
                        </p>
                      )}
                    </div>

                    <div className="shrink-0">
                      {task.claimable ? (
                        <button
                          type="button"
                          disabled={busyCode !== null}
                          onClick={() =>
                            void runAction(`claim-${task.code}`, async () => {
                              const res = await onClaimTask(account.id, task.code);
                              setNotice(
                                res.already
                                  ? `「${task.title}」已领取过奖励。`
                                  : `已领取「${task.title}」奖励${res.credit ? ` +${formatCredits(res.credit)} 积分` : ""}。`
                              );
                            })
                          }
                          className="rounded-lg bg-emerald-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-emerald-700 disabled:opacity-50"
                        >
                          {busyCode === `claim-${task.code}` ? "领取中..." : "领奖"}
                        </button>
                      ) : !task.locked && !task.claimed && task.status === "not_accepted" ? (
                        <button
                          type="button"
                          disabled={busyCode !== null}
                          onClick={() =>
                            void runAction(`accept-${task.code}`, async () => {
                              await onAcceptTasks(account.id, [task.code]);
                              setNotice(`已接取「${task.title}」。`);
                            })
                          }
                          className="rounded-lg border border-gray-300 bg-white px-2.5 py-1 text-xs font-medium text-gray-700 hover:bg-gray-100 disabled:opacity-50 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-200"
                        >
                          {busyCode === `accept-${task.code}` ? "接取中..." : "接取"}
                        </button>
                      ) : (
                        <span className="text-[11px] text-gray-400 dark:text-gray-500">
                          {task.claimed ? "已领" : "--"}
                        </span>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>

        <div className="flex justify-end border-t border-gray-100 px-5 py-3 dark:border-gray-800">
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg bg-gray-100 px-4 py-1.5 text-xs font-medium text-gray-700 hover:bg-gray-200 dark:bg-gray-800 dark:text-gray-200 dark:hover:bg-gray-700"
          >
            关闭
          </button>
        </div>
      </div>
    </div>
  );
}
