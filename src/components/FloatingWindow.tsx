import { useEffect, useId, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";

export interface FloatingAnchor {
  top: number;
  right: number;
}

interface Props {
  title: string;
  icon: ReactNode;
  anchor: FloatingAnchor;
  onClose: () => void;
  /** 顶栏对应开关的 data-floating-toggle，点击它时交给按钮自己切换，避免先关后开 */
  toggleId: string;
  className?: string;
  headerActions?: ReactNode;
  children: ReactNode;
}

/** 顶栏按钮下方的小型悬浮窗口：不遮挡主区交互，点外部或按 Esc 关闭。 */
export function FloatingWindow({
  title,
  icon,
  anchor,
  onClose,
  toggleId,
  className = "",
  headerActions,
  children,
}: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as HTMLElement | null;
      if (!target) return;
      if (ref.current?.contains(target)) return;
      if (target.closest(`[data-floating-toggle="${toggleId}"]`)) return;
      onCloseRef.current();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onCloseRef.current();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [toggleId]);

  return createPortal(
    <div
      ref={ref}
      className={`floating-window ${className}`}
      style={{ top: anchor.top, right: anchor.right }}
      role="dialog"
      aria-modal="false"
      aria-labelledby={titleId}
      onContextMenu={(event) => event.preventDefault()}
    >
      <div className="floating-head">
        <div className="floating-title" id={titleId}>
          {icon}
          <span>{title}</span>
        </div>
        <div className="floating-head-actions">
          {headerActions}
          <button className="icon-btn tiny floating-close" type="button" title="关闭" aria-label={`关闭${title}`} onClick={onClose}>
            <X size={14} />
          </button>
        </div>
      </div>
      <div className="floating-body">{children}</div>
    </div>,
    document.body,
  );
}
