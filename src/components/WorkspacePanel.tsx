import { useEffect } from "react";
import { Panel, PanelGroup, PanelResizeHandle } from "react-resizable-panels";
import { ChevronDown, ChevronUp } from "lucide-react";
import { terminalRegistry } from "../runtime";
import { useAppStore } from "../store";
import type { Workspace } from "../types";
import { TerminalView } from "./TerminalView";
import { FileTransferPanel } from "./FileTransferPanel";

interface Props {
  workspace: Workspace;
  active: boolean;
}

export function WorkspacePanel({ workspace, active }: Props) {
  const { runtimeId, session, filesOpen } = workspace;
  const toggleFiles = useAppStore((s) => s.toggleFiles);

  useEffect(() => {
    if (active) terminalRegistry.get(runtimeId)?.focus();
  }, [active, runtimeId]);

  return (
    <PanelGroup direction="vertical" className="wpanel-group">
      <Panel defaultSize={filesOpen ? 62 : 100} minSize={20} className="wpanel-stage">
        <div className="wpanel-term">
          <TerminalView sessionId={runtimeId} />
        </div>
        {/* 收起态：终端底部一条与终端同色的切换条，常亮按钮占布局高度，不覆盖终端文字 */}
        {!filesOpen && (
          <div className="files-toggle-bar">
            <button className="files-grip" onClick={() => toggleFiles(runtimeId)} title="展开文件面板">
              <ChevronUp size={14} />
            </button>
          </div>
        )}
      </Panel>

      {filesOpen && (
        <>
          <div className="files-toggle-bar">
            <button className="files-grip" onClick={() => toggleFiles(runtimeId)} title="收起文件面板">
              <ChevronDown size={14} />
            </button>
            <PanelResizeHandle className="resize-handle horizontal files-handle" hitAreaMargins={{ fine: 0, coarse: 0 }} />
          </div>
          <Panel defaultSize={38} minSize={15} className="wpanel-files-panel">
            <FileTransferPanel key={runtimeId} host={session.host} protocol={session.protocol ?? "sftp"} runtimeId={runtimeId} />
          </Panel>
        </>
      )}
    </PanelGroup>
  );
}
