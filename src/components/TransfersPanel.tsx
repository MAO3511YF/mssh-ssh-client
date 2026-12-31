import { memo, useMemo, useState } from "react";
import {
  ArrowDownToLine, ArrowUpDown, ArrowUpFromLine, Check, CircleAlert, LoaderCircle, Trash2,
} from "lucide-react";
import { useAppStore } from "../store";
import type { TransferRecord } from "../types";
import { FloatingWindow, type FloatingAnchor } from "./FloatingWindow";

type Filter = "all" | "upload" | "download" | "running" | "done" | "error";

const FILTERS: Array<{ id: Filter; label: string }> = [
  { id: "all", label: "全部" },
  { id: "upload", label: "上传" },
  { id: "download", label: "下载" },
  { id: "running", label: "进行中" },
  { id: "done", label: "成功" },
  { id: "error", label: "失败" },
];

function matches(record: TransferRecord, filter: Filter): boolean {
  if (filter === "all") return true;
  if (filter === "upload" || filter === "download") return record.direction === filter;
  return record.status === filter;
}

function formatBytes(size?: number): string {
  if (size === undefined || !Number.isFinite(size) || size < 0) return "";
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(size < 10 * 1024 ? 1 : 0)} KB`;
  if (size < 1024 * 1024 * 1024) return `${(size / 1024 / 1024).toFixed(1)} MB`;
  return `${(size / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

function formatClock(timestamp: number): string {
  const date = new Date(timestamp);
  return [date.getHours(), date.getMinutes(), date.getSeconds()]
    .map((value) => String(value).padStart(2, "0"))
    .join(":");
}

function emptyTitle(filter: Filter): string {
  if (filter === "upload") return "还没有上传记录";
  if (filter === "download") return "还没有下载记录";
  if (filter === "running") return "当前没有进行中的传输";
  if (filter === "done") return "还没有成功的传输";
  if (filter === "error") return "没有失败的传输";
  return "还没有传输记录";
}

interface Props {
  anchor: FloatingAnchor;
  onClose: () => void;
}

const TransferRow = memo(function TransferRow({ item }: { item: TransferRecord }) {
  return (
    <article className={`transfer-item is-${item.status}`} role="listitem">
      <span className={`transfer-dir ${item.direction}`} aria-hidden="true">
        {item.direction === "upload" ? <ArrowUpFromLine size={14} /> : <ArrowDownToLine size={14} />}
      </span>
      <div className="transfer-main">
        <div className="transfer-top">
          <span className="transfer-name" title={item.name}>{item.name}</span>
          <span className={`transfer-status ${item.status}`}>
            {item.status === "running"
              ? <LoaderCircle size={11} className="spin" />
              : item.status === "done"
                ? <Check size={11} />
                : <CircleAlert size={11} />}
            {item.status === "running" ? "进行中" : item.status === "done" ? "成功" : "失败"}
          </span>
        </div>
        <div className="transfer-meta">
          <span>{item.direction === "upload" ? "上传" : "下载"} · {item.host}</span>
          {item.size !== undefined && <span>{formatBytes(item.size)}</span>}
          <span>{formatClock(item.startedAt)}</span>
        </div>
        <div className="transfer-path" title={`${item.source} → ${item.destination}`}>
          {item.source} → {item.destination}
        </div>
        {item.status === "error" && item.error && (
          <div className="transfer-error" title={item.error}>{item.error}</div>
        )}
        {item.status === "running" && (
          <div
            className="transfer-progress"
            role="progressbar"
            aria-label={`${item.direction === "upload" ? "上传" : "下载"} ${item.name} 进行中`}
          >
            <i />
          </div>
        )}
      </div>
    </article>
  );
});

/** 顶栏悬浮传输记录窗口：按方向与状态分类查看上传 / 下载 / 成功 / 失败记录。 */
export function TransfersPanel({ anchor, onClose }: Props) {
  const transfers = useAppStore((s) => s.transfers);
  const clearTransfers = useAppStore((s) => s.clearTransfers);
  const [filter, setFilter] = useState<Filter>("all");

  const counts = useMemo(() => {
    const result: Record<Filter, number> = { all: 0, upload: 0, download: 0, running: 0, done: 0, error: 0 };
    for (const item of transfers) {
      result.all += 1;
      result[item.direction] += 1;
      result[item.status] += 1;
    }
    return result;
  }, [transfers]);

  const visible = useMemo(
    () => transfers.filter((item) => matches(item, filter)),
    [filter, transfers],
  );
  const finished = counts.done + counts.error;

  return (
    <FloatingWindow
      title="传输记录"
      icon={<ArrowUpDown size={15} />}
      anchor={anchor}
      onClose={onClose}
      toggleId="transfers"
      className="transfer-window"
      headerActions={(
        <>
          {counts.running > 0 && <span className="transfers-run-pill">{counts.running} 个进行中</span>}
          <button
            className="icon-btn tiny"
            type="button"
            title="清除已结束的记录"
            aria-label="清除已结束的记录"
            disabled={finished === 0}
            onClick={clearTransfers}
          >
            <Trash2 size={14} />
          </button>
        </>
      )}
    >
      <div className="transfers-chips" role="tablist" aria-label="按类型或状态筛选传输记录">
        {FILTERS.map((item) => (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={filter === item.id}
            className={`transfers-chip ${item.id} ${filter === item.id ? "on" : ""}`}
            onClick={() => setFilter(item.id)}
          >
            <span>{item.label}</span>
            <span className="transfers-chip-count">{counts[item.id]}</span>
          </button>
        ))}
      </div>

      <div className="transfers-summary">
        <span><i className="transfers-dot done" />成功 {counts.done}</span>
        <span><i className="transfers-dot error" />失败 {counts.error}</span>
        <span className="transfers-summary-note">仅保留本次运行</span>
      </div>

      <div className="transfers-list" role="list">
        {visible.length === 0 ? (
          <div className="transfers-empty">
            <span className="transfers-empty-ico"><ArrowUpDown size={18} /></span>
            <b>{emptyTitle(filter)}</b>
            <small>在文件列表里右键文件，或点击文件行右侧浮现的箭头即可上传 / 下载。</small>
          </div>
        ) : visible.map((item) => <TransferRow key={item.id} item={item} />)}
      </div>
    </FloatingWindow>
  );
}
