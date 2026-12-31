import { useEffect, useRef, useState, type MouseEvent as ReactMouseEvent } from "react";
import { Panel, PanelGroup, PanelResizeHandle } from "react-resizable-panels";
import { ArrowUpDown, Copy, ListChecks, Minus, PanelLeft, PanelLeftClose, PanelRight, PanelRightClose, Settings2, Square, X } from "lucide-react";
import { useAppStore, shutdownAllSessions } from "./store";
import { matchShortcut } from "./shortcuts";
import { OPEN_EDITOR_EVENT } from "./runtime";
import { loadTheme } from "./theme";
import { Sidebar } from "./components/Sidebar";
import { WorkspaceView } from "./components/WorkspaceView";
import { MonitorPanel } from "./components/MonitorPanel";
import { GlobalCommandBar } from "./components/GlobalCommandBar";
import { SessionDialog } from "./components/SessionDialog";
import { FolderDialog } from "./components/FolderDialog";
import { WorkspaceToolsDialog, type ToolsTab } from "./components/WorkspaceToolsDialog";
import { SettingsDialog } from "./components/SettingsDialog";
import { Toast } from "./components/Toast";
import { EmptyState } from "./components/EmptyState";
import { CloseDialog } from "./components/CloseDialog";
import { HostKeyDialog } from "./components/HostKeyDialog";
import { UserConfirmDialog } from "./components/UserConfirmDialog";
import { WindowOverlay } from "./components/WindowOverlay";
import { DeleteFolderDialog, DeleteSessionDialog, RenameDialog } from "./components/LibraryDialogs";
import { TransfersPanel } from "./components/TransfersPanel";
import { ProcessMonitorWindow } from "./components/ProcessMonitorWindow";
import type { FloatingAnchor } from "./components/FloatingWindow";
import {
  hideWindow, isTauri, isWindowMaximized, keepWindowReachable, minimizeWindow,
  onNativeCloseRequested, onWindowMaximizedChange, quitWindow, startWindowDrag, toggleMaximize,
  type WindowState,
} from "./windowControl";

type DialogState =
  | { kind: "none" }
  | { kind: "new" }
  | { kind: "edit"; id: string }
  | { kind: "renameSession"; id: string }
  | { kind: "deleteSession"; id: string }
  | { kind: "folder" }
  | { kind: "renameFolder"; name: string }
  | { kind: "deleteFolder"; name: string }
  | { kind: "tools"; tab: ToolsTab }
  | { kind: "settings" }
  | { kind: "close" };

export default function App() {
  const [dialog, setDialog] = useState<DialogState>({ kind: "none" });
  const [themeId, setThemeId] = useState(() => loadTheme().id);
  const [windowState, setWindowState] = useState<WindowState>("normal");
  const [maximized, setMaximized] = useState(false);
  /** 顶栏按钮下方的小型悬浮窗口位置（null 表示关闭） */
  const [transferAnchor, setTransferAnchor] = useState<FloatingAnchor | null>(null);
  const [processAnchor, setProcessAnchor] = useState<FloatingAnchor | null>(null);
  /** 顶栏标签插槽：单窗格时把标签栏 portal 到顶栏，和窗口开关排成一行 */
  const [tabsSlot, setTabsSlot] = useState<HTMLDivElement | null>(null);
  const runningTransfers = useAppStore((s) =>
    s.transfers.reduce((count, item) => count + (item.status === "running" ? 1 : 0), 0));
  const processCompletedCount = useAppStore((s) => s.processCompletedCount);
  const clearProcessCompleted = useAppStore((s) => s.clearProcessCompleted);
  const preferences = useAppStore((s) => s.preferences);
  const layout = useAppStore((s) => s.layout);
  const setRightCollapsed = useAppStore((s) => s.setRightCollapsed);
  const setLeftCollapsed = useAppStore((s) => s.setLeftCollapsed);
  const workspaces = useAppStore((s) => s.workspaces);
  const activeId = useAppStore((s) => s.activeId);
  const sessions = useAppStore((s) => s.sessions);
  const hostKeyPrompt = useAppStore((s) => s.hostKeyPrompt);
  const appConfirmPrompt = useAppStore((s) => s.appConfirmPrompt);
  useEffect(() => {
    const syncInert = () => {
      const blocked = dialog.kind !== "none" || windowState !== "normal" || !!document.querySelector(".modal-overlay");
      document.querySelectorAll<HTMLElement>(".app-body, .global-bar").forEach((element) => { element.inert = blocked; });
    };
    syncInert();
    // File-panel confirmations are portaled outside .app-body. Observe their
    // mount/unmount so keyboard and pointer users cannot reach the background.
    const observer = new MutationObserver(syncInert);
    observer.observe(document.body, { childList: true, subtree: true });
    return () => {
      observer.disconnect();
      document.querySelectorAll<HTMLElement>(".app-body, .global-bar").forEach((element) => { element.inert = false; });
    };
  }, [dialog.kind, windowState]);

  const rightRef = useRef<import("react-resizable-panels").ImperativePanelHandle>(null);
  const leftRef = useRef<import("react-resizable-panels").ImperativePanelHandle>(null);
  const topbarRef = useRef<HTMLElement>(null);

  // 展开/收起动画：只在点击开关的短暂窗口内给面板挂 flex-grow 过渡类。
  // 库的尺寸通知来自 layout state（不是 CSS 渲染宽度），过渡中途 onResize 不会收到中间值，
  // 因此这里不会把"恢复宽度"记成动画中间尺寸；动画结束即撤掉类，避免拖拽时产生滞后感。
  const [animating, setAnimating] = useState<"left" | "right" | "both" | null>(null);
  const animTimer = useRef<number | null>(null);
  const animatePanel = (which: "left" | "right", flip: () => void) => {
    flip();
    setAnimating(which);
    if (animTimer.current !== null) window.clearTimeout(animTimer.current);
    animTimer.current = window.setTimeout(() => { setAnimating(null); animTimer.current = null; }, 240);
  };

  // 右侧资源监控由顶栏按钮控制：折叠状态由面板实例驱动，尺寸变化再回写 store
  const lastRightSize = useRef(22);
  const toggleRightPanel = () => {
    const p = rightRef.current;
    if (!p) return;
    if (p.isCollapsed()) {
      animatePanel("right", () => p.resize(lastRightSize.current));
    } else {
      animatePanel("right", () => p.collapse());
    }
  };

  const anchorFromEvent = (event: ReactMouseEvent<HTMLButtonElement>): FloatingAnchor => {
    const rect = event.currentTarget.getBoundingClientRect();
    return {
      top: Math.round(rect.bottom) + 6,
      right: Math.max(8, Math.round(window.innerWidth - rect.right)),
    };
  };
  const toggleTransferPopup = (event: ReactMouseEvent<HTMLButtonElement>) => {
    if (transferAnchor) {
      setTransferAnchor(null);
      return;
    }
    setProcessAnchor(null);
    setTransferAnchor(anchorFromEvent(event));
  };
  const toggleProcessPopup = (event: ReactMouseEvent<HTMLButtonElement>) => {
    if (processAnchor) {
      setProcessAnchor(null);
      return;
    }
    setTransferAnchor(null);
    clearProcessCompleted();
    setProcessAnchor(anchorFromEvent(event));
  };
  // 打开正式弹窗（设置、新建连接等）时收起顶栏悬浮小窗，避免层级冲突。
  useEffect(() => {
    if (dialog.kind === "none") return;
    setTransferAnchor(null);
    setProcessAnchor(null);
  }, [dialog.kind]);

  // 左侧栏同监控面板：顶栏按钮控制折叠，尺寸变化回写 store
  const lastLeftSize = useRef(20);
  const flipLeft = () => animatePanel("left", () => {
    const p = leftRef.current;
    if (p?.isCollapsed()) p.resize(lastLeftSize.current);
    else p?.collapse();
  });

  const closeDialog = () => setDialog({ kind: "none" });
  const activeWs = workspaces.find((w) => w.runtimeId === activeId) ?? null;

  // 文件面板发起「在编辑器打开」：切到工作台的编辑器页。
  // 要打开的文件本身由运行时里的待办请求带过去（编辑器挂载后才取得到）。
  useEffect(() => {
    const onOpen = () => setDialog({ kind: "tools", tab: "editor" });
    window.addEventListener(OPEN_EDITOR_EVENT, onOpen);
    return () => window.removeEventListener(OPEN_EDITOR_EVENT, onOpen);
  }, []);

  // 窗口控制：Tauri 走原生，浏览器预览走可见模拟
  const doMinimize = () => { void minimizeWindow().then((ok) => { if (!ok) setWindowState("minimized"); }); };
  const doMaximize = () => {
    void toggleMaximize()
      .then(() => isWindowMaximized())
      .then((value) => setMaximized(value));
  };
  // 同步原生窗口最大化 / 贴靠状态；浏览器预览仍用全屏事件模拟
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void onWindowMaximizedChange((value) => {
      if (!disposed) setMaximized(value);
    }).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    });
    const onChange = () => { if (!isTauri()) setMaximized(Boolean(document.fullscreenElement)); };
    document.addEventListener("fullscreenchange", onChange);
    return () => {
      disposed = true;
      unlisten?.();
      document.removeEventListener("fullscreenchange", onChange);
    };
  }, []);
  // 拖到任务栏下方 / 屏幕外侧时自动把顶栏拉回可见区域，避免窗口“拖不动”
  useEffect(() => {
    let disposed = false;
    let dispose: (() => void) | undefined;
    void keepWindowReachable().then((fn) => {
      if (disposed) fn();
      else dispose = fn;
    });
    return () => {
      disposed = true;
      dispose?.();
    };
  }, []);
  // 顶栏空白区域显式发起原生拖动；按钮、标签、输入框保持各自交互。
  // 标签栏通过 portal 进入顶栏，React 合成事件不会沿 DOM 冒泡到 header，
  // 所以这里用原生监听，才能覆盖 portal 出来的空白标签区。
  useEffect(() => {
    const element = topbarRef.current;
    if (!element) return;
    const interactive = (target: EventTarget | null): boolean => {
      const node = target as HTMLElement | null;
      if (!node) return true;
      return !!node.closest(
        "button, input, textarea, select, a, [role='button'], [data-no-drag], .wtab, .tabbar-actions, .window-controls",
      );
    };
    const handleMouseDown = (event: MouseEvent) => {
      if (event.button !== 0 || event.defaultPrevented) return;
      // 双击的第二下不再发起拖动，留给 dblclick 做最大化 / 还原切换
      if (event.detail > 1) return;
      if (interactive(event.target)) return;
      if (!isTauri()) return;
      event.preventDefault();
      void startWindowDrag();
    };
    const handleDoubleClick = (event: MouseEvent) => {
      if (interactive(event.target)) return;
      doMaximize();
    };
    element.addEventListener("mousedown", handleMouseDown);
    element.addEventListener("dblclick", handleDoubleClick);
    return () => {
      element.removeEventListener("mousedown", handleMouseDown);
      element.removeEventListener("dblclick", handleDoubleClick);
    };
  }, []);
  // 退出前先优雅断开所有会话：置 "正在退出" 标记（屏蔽重连提示），再逐个走 SSH 断开，
  // 避免服务器侧留下半开连接、也避免退出瞬间闪一条"正在重新连接"。
  const doQuit = () => {
    setDialog({ kind: "none" });
    void shutdownAllSessions()
      .then(() => quitWindow())
      .then((ok) => { if (!ok) setWindowState("quit"); });
  };
  const doHide = () => { setDialog({ kind: "none" }); void hideWindow().then((ok) => { if (!ok) setWindowState("hidden"); }); };
  const onWindowClose = () => {
    if (preferences.closeAction === "quit") doQuit();
    else if (preferences.closeAction === "tray") doHide();
    else setDialog({ kind: "close" });
  };
  // 系统级关闭（Alt+F4 / 任务栏关闭）也走同一套流程，避免直接销毁窗口导致会话被硬掐
  const windowCloseRef = useRef(onWindowClose);
  windowCloseRef.current = onWindowClose;
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let disposed = false;
    void onNativeCloseRequested(() => windowCloseRef.current()).then((fn) => {
      if (disposed) fn(); else unlisten = fn;
    });
    return () => { disposed = true; unlisten?.(); };
  }, []);
  const restoreWindow = () => {
    if (windowState === "quit") { window.location.reload(); return; }
    setWindowState("normal");
  };

  // 启动时加载磁盘草稿（本地草稿现在真正落盘，不再只存内存）
  useEffect(() => {
    void useAppStore.getState().hydrateDrafts();
  }, []);

  // 启动时恢复左右面板状态（面板实例有时要等一帧才就绪）
  useEffect(() => {
    const restore = () => {
      if (useAppStore.getState().layout.rightCollapsed) rightRef.current?.collapse();
      else rightRef.current?.resize(lastRightSize.current);
      if (useAppStore.getState().layout.leftCollapsed) leftRef.current?.collapse();
      else leftRef.current?.resize(lastLeftSize.current);
    };
    restore();
    const t = window.setTimeout(restore, 60);
    return () => window.clearTimeout(t);
  }, []);

  // 全局快捷键（可在「设置 → 鼠标与快捷键」里改）：新建连接 / 搜索命令 / 关闭标签。
  // 关闭标签刻意排除终端内的按键——Ctrl+W 在 shell 里是删一个词，抢过来会打断输入。
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const prefs = useAppStore.getState().preferences;
      const target = e.target as HTMLElement | null;
      const typing = !!target?.closest("input, textarea, select, .xterm");
      const modalOpen = !!document.querySelector(".modal-overlay");
      const modified = e.ctrlKey || e.metaKey || e.altKey;
      if (modified && matchShortcut(e, prefs.newConnection)) {
        if (modalOpen) return;
        e.preventDefault();
        setDialog({ kind: "new" });
        return;
      }
      if (modified && matchShortcut(e, prefs.search)) {
        if (modalOpen) return;
        e.preventDefault();
        setDialog({ kind: "tools", tab: "commands" });
        // 面板挂载后把焦点放到搜索框，敲键即可筛选
        requestAnimationFrame(() => {
          document.querySelector<HTMLInputElement>(".repo-toolbar input")?.focus();
        });
        return;
      }
      if (!typing && matchShortcut(e, prefs.closeTab)) {
        const state = useAppStore.getState();
        if (modalOpen || !state.activeId) return;
        e.preventDefault();
        void state.closeWorkspace(state.activeId);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const editingSession = dialog.kind === "edit" ? sessions.find((s) => s.id === dialog.id) : undefined;
  const renameSessionTarget = dialog.kind === "renameSession" ? sessions.find((s) => s.id === dialog.id) : undefined;
  const deleteSessionTarget = dialog.kind === "deleteSession" ? sessions.find((s) => s.id === dialog.id) : undefined;

  return (
    <div
      className={`app ${maximized ? "is-maximized" : ""}`}
      // 全局禁用 webview 原生右键菜单（含"打印 / 检查"等），侧栏自定义菜单照常工作
      onContextMenu={(e) => e.preventDefault()}
    >
      <div className="app-body">
        {/* v5：左侧栏占满整个高度（顶栏已移入主区），宽度可拖拽、也可由顶栏按钮折叠 */}
        <PanelGroup direction="horizontal" autoSaveId="mssh.layout.v5">
          <Panel
            ref={leftRef}
            order={1}
            defaultSize={layout.leftCollapsed ? 0 : lastLeftSize.current}
            minSize={14}
            maxSize={38}
            collapsible
            collapsedSize={0}
            onResize={(size) => {
              if (size >= 1) lastLeftSize.current = size;
              setLeftCollapsed(size < 1);
            }}
            className={`pg-side ${animating === "left" || animating === "both" ? "panel-animating" : ""}`}
          >
            <Sidebar
              onNew={() => setDialog({ kind: "new" })}
              onFolder={() => setDialog({ kind: "folder" })}
              onRepo={() => setDialog({ kind: "tools", tab: "commands" })}
              onEditor={() => setDialog({ kind: "tools", tab: "editor" })}
              onEditSession={(id) => setDialog({ kind: "edit", id })}
              onRenameSession={(id) => setDialog({ kind: "renameSession", id })}
              onDeleteSession={(id) => setDialog({ kind: "deleteSession", id })}
              onRenameFolder={(name) => setDialog({ kind: "renameFolder", name })}
              onDeleteFolder={(name) => setDialog({ kind: "deleteFolder", name })}
            />
          </Panel>

          {/* 左侧分隔条：侧栏折叠时整条隐藏，避免窗口边缘留下一条突兀的缝；展开时线条保持低调 */}
          <PanelResizeHandle className={`resize-handle vertical side-handle ${layout.leftCollapsed ? "is-hidden" : ""}`}>
            <div className="resize-line" />
          </PanelResizeHandle>

          <Panel order={2} defaultSize={80} minSize={30} className="pg-main">
            {/* 顶栏只覆盖主区与监控区，从侧栏右边缘开始；侧栏自己占满整个左侧高度 */}
            <header className="topbar" ref={topbarRef}>
              <button
                className={`icon-btn panel-toggle ${layout.leftCollapsed ? "" : "on"}`}
                onClick={flipLeft}
                title={layout.leftCollapsed ? "显示侧栏" : "隐藏侧栏"}
                aria-label={layout.leftCollapsed ? "显示侧栏" : "隐藏侧栏"}
                aria-pressed={!layout.leftCollapsed}
              >
                {layout.leftCollapsed ? <PanelLeft size={16} /> : <PanelLeftClose size={16} />}
              </button>
              <div className="topbar-tabs-slot" ref={setTabsSlot} />
              <div className="topbar-right">
                <button
                  className={`icon-btn panel-toggle ${!layout.rightCollapsed ? "on" : ""}`}
                  onClick={toggleRightPanel}
                  title="资源监控"
                  aria-label="资源监控"
                  aria-pressed={!layout.rightCollapsed}
                >
                  {layout.rightCollapsed ? <PanelRight size={16} /> : <PanelRightClose size={16} />}
                </button>
                <button
                  className={`icon-btn panel-toggle transfer-toggle ${transferAnchor ? "on" : ""}`}
                  data-floating-toggle="transfers"
                  onClick={toggleTransferPopup}
                  title="传输记录"
                  aria-label="传输记录"
                  aria-haspopup="dialog"
                  aria-expanded={!!transferAnchor}
                >
                  <ArrowUpDown size={16} />
                  {runningTransfers > 0 && (
                    <span className="topbar-badge" aria-hidden="true">{runningTransfers > 99 ? "99+" : runningTransfers}</span>
                  )}
                </button>
                <button
                  className={`icon-btn panel-toggle process-toggle ${processAnchor ? "on" : ""}`}
                  data-floating-toggle="process"
                  onClick={toggleProcessPopup}
                  title={processCompletedCount > 0 ? `进程监控 · 前台已完成 ${processCompletedCount} 个` : "进程监控"}
                  aria-label={processCompletedCount > 0 ? `进程监控，前台已完成 ${processCompletedCount} 个` : "进程监控"}
                  aria-haspopup="dialog"
                  aria-expanded={!!processAnchor}
                >
                  <ListChecks size={16} />
                  {processCompletedCount > 0 && (
                    <span className="topbar-badge complete" aria-hidden="true">
                      {processCompletedCount > 99 ? "99+" : processCompletedCount}
                    </span>
                  )}
                </button>
                <button className="icon-btn" onClick={() => setDialog({ kind: "settings" })} title="设置"><Settings2 size={16} /></button>
                <div className="window-controls">
                  <button className="win-btn" onClick={doMinimize} title="最小化" aria-label="最小化"><Minus size={15} /></button>
                  <button className="win-btn" onClick={doMaximize} title={maximized ? "还原窗口" : "最大化"} aria-label="最大化或还原">
                    {maximized ? <Copy size={12} /> : <Square size={11} />}
                  </button>
                  <button className="win-btn close" onClick={onWindowClose} title="关闭" aria-label="关闭"><X size={15} /></button>
                </div>
              </div>
            </header>
            <main className="main-area">
              {workspaces.length === 0 ? (
                <EmptyState onNew={() => setDialog({ kind: "new" })} />
              ) : (
                <WorkspaceView tabsSlot={tabsSlot} />
              )}
            </main>
            <GlobalCommandBar />
          </Panel>

          {/* 右侧监控面板：顶栏按钮负责展开/收起，展开后可用分隔条拖动调宽 */}
          <PanelResizeHandle
            className={`resize-handle vertical right-handle ${layout.rightCollapsed ? "is-hidden" : ""}`}
          >
            <div className="resize-line" />
            <span className="right-handle-grip" aria-hidden="true" />
          </PanelResizeHandle>
          <Panel
            ref={rightRef}
            order={3}
            defaultSize={layout.rightCollapsed ? 0 : lastRightSize.current}
            minSize={16}
            maxSize={34}
            collapsible
            collapsedSize={0}
            onResize={(size) => {
              if (size >= 1) lastRightSize.current = size;
              setRightCollapsed(size < 1);
            }}
            className={`pg-monitor ${animating === "right" || animating === "both" ? "panel-animating" : ""}`}
          >
            <MonitorPanel
              sessionId={activeWs?.session.type === "ssh" ? activeWs.runtimeId : null}
              host={activeWs?.session.host}
              status={activeWs?.status}
              statusMessage={activeWs?.statusMessage}
            />
          </Panel>
        </PanelGroup>
      </div>

      {transferAnchor && (
        <TransfersPanel anchor={transferAnchor} onClose={() => setTransferAnchor(null)} />
      )}
      <ProcessMonitorWindow
        open={!!processAnchor}
        anchor={processAnchor}
        onClose={() => setProcessAnchor(null)}
      />

      {dialog.kind === "new" && <SessionDialog onClose={closeDialog} />}
      {dialog.kind === "edit" && editingSession && <SessionDialog editing={editingSession} onClose={closeDialog} />}
      {dialog.kind === "renameSession" && renameSessionTarget && (
        <RenameDialog
          title="重命名连接"
          label="连接名称"
          initial={renameSessionTarget.name}
          entityId={renameSessionTarget.id}
          target="session"
          onClose={closeDialog}
        />
      )}
      {dialog.kind === "deleteSession" && deleteSessionTarget && (
        <DeleteSessionDialog session={deleteSessionTarget} onClose={closeDialog} />
      )}
      {dialog.kind === "folder" && <FolderDialog onClose={closeDialog} />}
      {dialog.kind === "renameFolder" && (
        <RenameDialog
          title="重命名工作区"
          label="工作区名称"
          initial={dialog.name}
          target="folder"
          onClose={closeDialog}
        />
      )}
      {dialog.kind === "deleteFolder" && <DeleteFolderDialog name={dialog.name} onClose={closeDialog} />}
      {dialog.kind === "tools" && (
        <WorkspaceToolsDialog
          tab={dialog.tab}
          onTab={(tab) => setDialog({ kind: "tools", tab })}
          onClose={closeDialog}
        />
      )}
      {dialog.kind === "settings" && <SettingsDialog currentId={themeId} onApply={setThemeId} onClose={closeDialog} />}
      {dialog.kind === "close" && <CloseDialog onClose={closeDialog} onQuit={doQuit} onHide={doHide} />}
      {hostKeyPrompt && <HostKeyDialog />}
      {appConfirmPrompt && <UserConfirmDialog />}
      {windowState !== "normal" && <WindowOverlay state={windowState} onRestore={restoreWindow} />}
      <Toast />
    </div>
  );
}
