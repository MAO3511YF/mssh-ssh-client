import { memo, useCallback, useEffect, useMemo, useState } from "react";
import { Activity, BellPlus, Check, CircleAlert, LoaderCircle, Terminal, Trash2 } from "lucide-react";
import { driver } from "../drivers";
import { parsePidInput } from "../process-watch";
import { useAppStore } from "../store";
import type { ProcessWatchStatus } from "../types";
import { FloatingWindow, type FloatingAnchor } from "./FloatingWindow";

interface Props {
  open: boolean;
  anchor: FloatingAnchor | null;
  onClose: () => void;
}

function watchOrder(id: string): number {
  const matched = /^w(\d+)$/.exec(id);
  return matched ? Number(matched[1]) : Number.MAX_SAFE_INTEGER;
}

function sortWatches(list: ProcessWatchStatus[]): ProcessWatchStatus[] {
  return [...list].sort((a, b) => watchOrder(a.id) - watchOrder(b.id) || a.id.localeCompare(b.id));
}

function upsertWatch(prev: ProcessWatchStatus[], watch: ProcessWatchStatus): ProcessWatchStatus[] {
  const exists = prev.some((item) => item.id === watch.id);
  const next = exists ? prev.map((item) => (item.id === watch.id ? watch : item)) : [...prev, watch];
  return sortWatches(next);
}

interface WatchRowProps {
  watch: ProcessWatchStatus;
  onRemove: (id: string) => void | Promise<void>;
}

const WatchRow = memo(function WatchRow({ watch, onRemove }: WatchRowProps) {
  return (
    <article className={`pw-item is-${watch.state}`} role="listitem">
      <div className="pw-item-main">
        <div className="pw-item-top">
          <span className="pw-pid">PID {watch.pid}</span>
          {watch.label !== `PID ${watch.pid}` && (
            <span className="pw-label" title={watch.label}>{watch.label}</span>
          )}
        </div>
        <div className="pw-detail" title={watch.detail ?? undefined}>
          {watch.detail ?? (watch.state === "watching" ? "正在确认进程…" : "已结束")}
        </div>
        {watch.state === "watching" && (
          <div className="pw-progress" role="progressbar" aria-label={`正在监控 PID ${watch.pid}`}>
            <i />
          </div>
        )}
      </div>
      <div className="pw-item-tail">
        <button
          type="button"
          className="pw-remove"
          title="移除监控"
          aria-label={`移除 PID ${watch.pid} 的监控`}
          onClick={() => void onRemove(watch.id)}
        >
          <Trash2 size={13} />
        </button>
        <span className={`pw-state ${watch.state}`}>
          {watch.state === "watching" ? "监控中" : watch.state === "finished" ? "已完成" : "已停止"}
        </span>
        {watch.state === "finished" ? (
          <Check size={17} strokeWidth={2.6} className="pw-done-check" aria-label="已完成" />
        ) : watch.state === "error" ? (
          <CircleAlert size={15} className="pw-fail-icon" aria-label="监控已停止" />
        ) : (
          <LoaderCircle size={15} className="pw-spin" aria-label="监控中" />
        )}
      </div>
    </article>
  );
});

/**
 * 全局进程监控：组件常驻，即使悬浮窗口收起也持续接收后端结束事件，
 * 这样后台能通知、前台能及时在顶栏监控按钮上亮完成数字。
 */
export function ProcessMonitorWindow({ open, anchor, onClose }: Props) {
  const [watches, setWatches] = useState<ProcessWatchStatus[]>([]);
  const [pidInput, setPidInput] = useState("");
  const [labelInput, setLabelInput] = useState("");
  const [watchError, setWatchError] = useState("");
  const [adding, setAdding] = useState(false);

  const activeWs = useAppStore((s) => s.workspaces.find((w) => w.runtimeId === s.activeId) ?? null);
  const showToast = useAppStore((s) => s.showToast);
  const activeSessionId = activeWs?.session.type === "ssh" ? activeWs.runtimeId : null;
  const activeHost = activeWs?.session.host ?? "";
  const activeReady = !!activeSessionId && activeWs?.status === "connected";

  useEffect(() => {
    let active = true;

    void driver.processWatchList().then((list) => {
      if (!active) return;
      setWatches((prev) => {
        // 列表请求返回前可能已经收到实时事件，保留状态更新更靠后的那份。
        const merged = new Map(list.map((item) => [item.id, item]));
        for (const item of prev) merged.set(item.id, item);
        return sortWatches([...merged.values()]);
      });
    }).catch(() => {});

    const dispose = driver.processWatchSubscribe((event) => {
      if (!active) return;
      setWatches((prev) => upsertWatch(prev, event.watch));
      if (event.type !== "finished") return;
      if (event.foreground) {
        // 前台完成不弹系统通知，直接在监控按钮上累计数字角标。
        if (event.watch.state === "finished") {
          useAppStore.getState().incrementProcessCompleted();
        } else {
          useAppStore.getState().showToast(
            `${event.watch.label}（PID ${event.watch.pid}）${event.watch.detail ?? "监控已停止"}`,
            "error",
          );
        }
        return;
      }
      // 后台系统通知失败时兜底提示，避免完成信息完全丢失。
      if (!event.notified) {
        useAppStore.getState().showToast(
          `${event.watch.label}（PID ${event.watch.pid}）${event.watch.detail ?? "已结束"}`,
          "info",
        );
      }
    });

    return () => {
      active = false;
      dispose();
    };
  }, []);

  const runningCount = useMemo(
    () => watches.reduce((count, item) => count + (item.state === "watching" ? 1 : 0), 0),
    [watches],
  );

  const addWatch = async () => {
    setWatchError("");
    const raw = pidInput.trim();
    const pid = parsePidInput(raw);
    if (pid === null) {
      setWatchError("PID 只能输入 1 - 4294967295 的数字");
      return;
    }
    if (!activeSessionId) {
      setWatchError("进程监控需要通过 SSH 连接使用，请先切换到已连接的 SSH 会话");
      return;
    }
    if (!activeReady) {
      setWatchError("当前 SSH 会话尚未连接，请稍后再试");
      return;
    }
    const generation = driver.connectionGeneration?.(activeSessionId) ?? 0;
    if (!generation) {
      setWatchError("连接尚未就绪，请稍后再试");
      return;
    }
    setAdding(true);
    try {
      const label = labelInput.trim();
      const id = await driver.processWatchAdd(activeSessionId, generation, raw, label);
      setWatches((prev) => prev.some((item) => item.id === id) ? prev : sortWatches([...prev, {
        id,
        sessionId: activeSessionId,
        pid,
        label: label || `PID ${raw}`,
        state: "watching",
        detail: "正在确认进程…",
      }]));
      setPidInput("");
      setLabelInput("");
    } catch (e) {
      setWatchError(e instanceof Error ? e.message : String(e));
    } finally {
      setAdding(false);
    }
  };

  const removeWatch = useCallback(async (id: string) => {
    try {
      await driver.processWatchRemove(id);
      setWatches((prev) => prev.filter((item) => item.id !== id));
    } catch (e) {
      showToast(`移除监控失败：${e instanceof Error ? e.message : String(e)}`, "error");
    }
  }, [showToast]);

  if (!open || !anchor) return null;

  return (
    <FloatingWindow
      title="进程监控"
      icon={<Activity size={15} />}
      anchor={anchor}
      onClose={onClose}
      toggleId="process"
      className="process-window"
      headerActions={runningCount > 0 ? <span className="pw-running-pill">{runningCount} 个监控中</span> : null}
    >
      <div className="pw-body">
        <div className={`pw-context ${activeReady ? "on" : "off"}`}>
          <Terminal size={13} />
          {activeReady ? (
            <span>当前 SSH 连接：<b>{activeHost || "已连接会话"}</b></span>
          ) : activeSessionId ? (
            <span>当前 SSH 会话尚未连接，连接建立后才能添加监控</span>
          ) : (
            <span>请先切换到已连接的 SSH 会话，再输入远程进程 PID</span>
          )}
        </div>

        <div className="pw-add-row">
          <input
            className="pw-input pw-pid"
            inputMode="numeric"
            placeholder="PID"
            value={pidInput}
            onChange={(e) => setPidInput(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") void addWatch(); }}
            aria-label="进程 PID"
          />
          <input
            className="pw-input pw-label-input"
            placeholder="备注（可选）"
            value={labelInput}
            onChange={(e) => setLabelInput(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") void addWatch(); }}
            aria-label="进程备注"
          />
          <button className="btn tiny primary pw-add" type="button" onClick={() => void addWatch()} disabled={adding}>
            <BellPlus size={13} /> 监控
          </button>
        </div>
        {watchError && <div className="pw-error" role="alert">{watchError}</div>}

        <div className="pw-list-head">
          <span>监控列表</span>
          <small>{watches.length === 0 ? "暂无记录" : `共 ${watches.length} 项 · ${runningCount} 个进行中`}</small>
        </div>

        <div className="pw-list" role="list">
          {watches.length === 0 ? (
            <div className="pw-empty">
              <Activity size={20} />
              <b>还没有监控记录</b>
              <span>输入远程进程 PID 开始监控。进程结束后这里会显示对勾，前台完成时顶栏按钮会亮起完成数量。</span>
            </div>
          ) : watches.map((watch) => (
            <WatchRow key={watch.id} watch={watch} onRemove={removeWatch} />
          ))}
        </div>
      </div>
    </FloatingWindow>
  );
}
