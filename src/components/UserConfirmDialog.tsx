import { ShieldAlert, ShieldCheck, X } from "lucide-react";
import { useAppStore } from "../store";
import { useModal } from "../useModal";

/**
 * 应用内统一授权确认框：本地文件访问授权、SSH 凭据使用授权都走这里，
 * 与设置、主机指纹等弹窗共用同一套主题外观与键盘交互。
 */
export function UserConfirmDialog() {
  const prompt = useAppStore((s) => s.appConfirmPrompt);
  const queued = useAppStore((s) => s.appConfirmQueue.length);
  const confirm = useAppStore((s) => s.confirmAppPrompt);
  const dismiss = useAppStore((s) => s.dismissAppPrompt);
  const cancel = () => { if (prompt) dismiss(prompt.id); };
  const ref = useModal<HTMLDivElement>(cancel);
  if (!prompt) return null;

  const warning = prompt.tone === "warning";
  const detailLabel = prompt.kind === "local-access" ? "目标路径" : prompt.kind === "credential" ? "使用凭据" : "详情";

  return (
    <div className="modal-overlay" onPointerDown={(e) => { if (e.target === e.currentTarget) cancel(); }}>
      <div className="modal small app-confirm-dialog" role="dialog" aria-modal="true" aria-labelledby="app-confirm-title" ref={ref}>
        <div className="modal-head">
          <div><h2 id="app-confirm-title">{prompt.title}</h2></div>
          <button className="icon-btn" aria-label="关闭" onClick={cancel}><X size={18} /></button>
        </div>
        <div className="modal-body">
          <div className={`app-confirm-lead ${warning ? "warning" : "info"}`}>
            <span className="app-confirm-icon">
              {warning ? <ShieldAlert size={19} /> : <ShieldCheck size={19} />}
            </span>
            <div className="app-confirm-copy">
              <p className="confirm-text app-confirm-message">{prompt.message}</p>
              {prompt.hint && <p className="confirm-hint app-confirm-hint">{prompt.hint}</p>}
            </div>
          </div>
          {prompt.detail && (
            <div className="app-confirm-detail-wrap">
              <span className="app-confirm-detail-label">{detailLabel}</span>
              <code className="fingerprint app-confirm-detail">{prompt.detail}</code>
            </div>
          )}
          {queued > 0 && (
            <p className="confirm-hint">另有 {queued} 项授权等待确认，这项处理完会接着显示。</p>
          )}
        </div>
        <div className="modal-foot">
          <span className="spacer" />
          <button className="btn secondary" onClick={cancel} autoFocus>{prompt.cancelLabel}</button>
          <button className="btn primary" onClick={() => confirm(prompt.id)}>
            {warning ? <ShieldAlert size={15} /> : <ShieldCheck size={15} />}
            {prompt.confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
