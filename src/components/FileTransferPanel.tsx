import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type DragEvent, type MouseEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Panel, PanelGroup, PanelResizeHandle } from "react-resizable-panels";
import {
  ArrowLeft, ArrowRight, ArrowUpFromLine, ArrowDownToLine, ChevronLeft, ChevronRight,
  Check, ChevronDown, Copy, Crosshair, File as FileIcon, FilePlus2, Folder, FolderOpen, Pencil, RefreshCw, Trash2, X,
} from "lucide-react";
import { driver } from "../drivers";
import { useAppStore } from "../store";
import { clipboardWriteText } from "../clipboard";
import { currentSessionGeneration, ensureRemoteHome, remoteCwdSnapshot, remoteShell, requestEditorOpen, sessionCwd, subscribeRemoteCwd } from "../runtime";
import { posixShellPath } from "../shell-path";
import { remoteWriteKey, serializeRemoteFile, serializeRemoteWrite } from "../remote-write";
import { useModal } from "../useModal";
import { transferProtocolLabel } from "../protocols";
import type {
  RemoteFileEntry, TransferDirection, TransferProtocol, TransferStatus,
} from "../types";

const LOCAL_CWD_KEY = "mssh.localCwd";
const MAX_TRANSFER_BYTES = 64 * 1024 * 1024;
const MAX_DIRECTORY_ENTRIES = 5000;
const MAX_DIRECTORY_DEPTH = 32;
const MAX_DIR_HISTORY = 50;
let transferBusy = false;

const PROTOCOL_OPTIONS: Array<{ value: TransferProtocol; label: string; hint: string }> = [
  { value: "sftp", label: "SFTP", hint: "走当前 SSH 通道，无需再次登录" },
  { value: "ftps", label: "FTPS", hint: "加密 FTP · 端口 21" },
  { value: "ftps-implicit", label: "FTPS（隐式）", hint: "旧式加密 FTP · 端口 990" },
  { value: "ftp", label: "FTP", hint: "明文 FTP · 端口 21" },
];

interface DirHistory {
  past: string[];
  future: string[];
}

function pushDirHistory(history: DirHistory, from: string, to: string): DirHistory {
  if (!from || from === to) return history;
  return { past: [...history.past, from].slice(-MAX_DIR_HISTORY), future: [] };
}

function remoteCwdStorageKey(runtimeId: string, host: string, protocol: TransferProtocol): string {
  const session = useAppStore.getState().workspaces.find((w) => w.runtimeId === runtimeId)?.session;
  const identity = session ? `${session.host}:${session.port}:${session.username}` : host;
  const safe = identity.replace(/[^a-zA-Z0-9._:-]/g, "_");
  return protocol === "sftp" ? `mssh.remoteCwd.${safe}` : `mssh.remoteCwd.${safe}.${protocol}`;
}

interface Props {
  host: string;
  protocol: TransferProtocol;
  runtimeId: string;
}

interface Item {
  name: string;
  type: "dir" | "file";
  path: string;
  size?: string;
  modified?: string;
}

interface UploadRequest {
  name: string;
  dest: string;
  generation: number;
  size?: number;
  srcPath?: string;
  data?: string;
}

interface RenameRequest {
  side: "local" | "remote";
  item: Item;
  name: string;
  to: string;
  generation: number;
}

interface LocalRetry {
  label: string;
  run: () => Promise<void>;
}

interface ContextMenu {
  x: number;
  y: number;
  side: "local" | "remote";
  item: Item | null;
}

/** ArrayBuffer -> base64 */
function bytesToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

function joinPath(base: string, name: string): string {
  if (!base) return name;
  if (base.endsWith("/") || base.endsWith("\\")) return base + name;
  // 本地 Windows 路径用反斜杠，远程 POSIX 路径用正斜杠：混着写虽然能用，
  // 但显示在地址栏里不像一个正常路径
  const windows = /^[a-zA-Z]:/.test(base) || base.includes("\\");
  return base + (windows ? "\\" : "/") + name;
}

function isHomePath(path: string): boolean {
  return path === "~" || path.startsWith("~/") || path.startsWith("~\\");
}

function normalizeLocalPath(path: string): string {
  // 旧版本可能把 Windows 的 \\?\ 扩展路径前缀存进了 localStorage，这里一并清掉
  let value = path;
  if (value.startsWith("\\\\?\\UNC\\")) value = `\\\\${value.slice(8)}`;
  else if (value.startsWith("\\\\?\\")) value = value.slice(4);
  if (/^[a-zA-Z]:$/.test(value)) return `${value}\\`;
  if (/^[a-zA-Z]:[\\/]/.test(value)) return value.replace(/\//g, "\\");
  return value;
}

async function resolveLocalPath(path: string): Promise<string> {
  const normalized = normalizeLocalPath(path);
  if (!isHomePath(normalized)) return normalized;
  const home = normalizeLocalPath(await driver.fsHome());
  if (!home || isHomePath(home)) return normalized;
  const separator = home.includes("\\") ? "\\" : "/";
  const rest = normalized.slice(1).replace(/^[\\/]+/, "").replace(/[\\/]/g, separator);
  return rest ? joinPath(home, rest) : home;
}

/**
 * 只取最后一段文件名。
 *
 * 远端目录列表里的名字完全由服务器决定：恶意或被入侵的服务器可以返回
 * `..\..\Users\me\AppData\Roaming\...\startup\x.bat` 这类名字，直接拼进本地
 * 路径就会写到任意位置。落盘/上传前一律先过这一层，取不到合法名字就拒绝。
 *
 * 两个细节：
 * - 远端是 Unix，只按 `/` 分段，所以 `a\b.txt` 不会被切成 `b.txt`（静默改名同样是坑）；
 * - 但 `\` 在 Windows 本地是路径分隔符，含它的名字会写进子目录 —— 这种直接拒绝，
 *   由调用方提示"文件名不合法，已跳过"，而不是替用户猜一个名字。
 */
export function isWindowsLocalPath(path: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(path) || path.startsWith("\\\\");
}

export function isSafeWindowsChildName(name: string): boolean {
  if (!name || name === "." || name === ".." || name !== name.trim()) return false;
  if (name.endsWith(".") || /[<>:"|?*\x00-\x1f]/.test(name)) return false;
  const stem = name.split(".")[0].trimEnd().toUpperCase();
  return !["CON", "PRN", "AUX", "NUL"].includes(stem)
    && !/^(?:COM|LPT)[1-9¹²³]$/.test(stem);
}

export function childName(name: string, localBase?: string): string {
  const base = name.slice(name.lastIndexOf("/") + 1);
  // Never silently rewrite a server-supplied basename. Leading/trailing spaces
  // are rejected explicitly, while all other exact characters are preserved.
  if (!base || base !== base.trim() || base === "." || base === "..") return "";
  if (base.includes("\\") || /[\x00-\x1f]/.test(base)) return "";
  // Colons and DOS device names remain valid on POSIX servers, but must never
  // become Windows local components (including single-colon ADS spellings).
  if (localBase && isWindowsLocalPath(localBase) && !isSafeWindowsChildName(base)) return "";
  return base;
}

/** Build a locate command only for a shell whose quoting rules are known. */
export function remoteLocateCommand(
  shell: string | undefined,
  dir: string,
): { command: string } | { error: string } {
  if (/[\x00-\x1f\x7f-\x9f]/.test(dir)) {
    return { error: "路径包含控制字符，无法安全定位" };
  }
  if (shell === "powershell") {
    return { command: `Set-Location -LiteralPath '${dir.replace(/'/g, "''")}'` };
  }
  if (shell === "posix") {
    const quoted = posixShellPath(dir);
    return quoted ? { command: `cd ${quoted}` } : { error: "路径无法安全引用，已取消定位" };
  }
  return { error: "无法确认远端 shell（仅支持 POSIX 或 PowerShell），已取消定位" };
}

export function isLocalAccessDenied(error: unknown): boolean {
  const message = String(error);
  return message.includes("本地文件访问授权") && message.includes("取消");
}

export function filterHiddenNamedItems<T extends { name: string }>(items: T[], showHidden: boolean): T[] {
  return showHidden ? items : items.filter((item) => !item.name.startsWith("."));
}

export async function loadRemoteWithRetry<T>(
  load: () => Promise<T>,
  isCurrent: () => boolean,
  attempts = 3,
  wait: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => window.setTimeout(resolve, ms)),
): Promise<T | undefined> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (!isCurrent()) return undefined;
    try {
      return await load();
    } catch {
      if (!isCurrent() || attempt + 1 >= attempts) return undefined;
      await wait(200 * (attempt + 1));
    }
  }
  return undefined;
}

function isAbsoluteLocalPath(path: string): boolean {
  return path.startsWith("/") || path.startsWith("\\") || /^[A-Za-z]:[\\/]/.test(path);
}

function isAbsoluteRemotePath(path: string): boolean {
  return path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path);
}

function parentPath(path: string): string {
  if (/^[a-zA-Z]:$/.test(path)) return `${path}\\`;
  if (/^[a-zA-Z]:[\\/]+$/.test(path) || path === "/" || path === "\\" || path === "." || path === "~") return path;
  const trimmed = path.replace(/[\\/]+$/, "");
  const idx = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  if (idx < 0) return path.startsWith("/") ? "/" : "~";
  if (idx === 0) return trimmed[0];
  const parent = trimmed.slice(0, idx);
  return /^[a-zA-Z]:$/.test(parent) ? `${parent}\\` : parent;
}

interface DirectoryTransferStats {
  files: number;
  dirs: number;
  bytes: number;
  failed: string[];
}

function newDirectoryTransferStats(): DirectoryTransferStats {
  return { files: 0, dirs: 0, bytes: 0, failed: [] };
}

function transferErrorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function directorySuccessText(action: "上传" | "下载", stats: DirectoryTransferStats): string {
  const subdirs = Math.max(0, stats.dirs - 1);
  return `已${action} ${stats.files} 个文件${subdirs > 0 ? `、${subdirs} 个子目录` : ""}`;
}

function directoryFailureText(
  action: "上传" | "下载",
  stats: DirectoryTransferStats,
  cause?: unknown,
): string {
  if (stats.failed.length > 0) {
    const shown = stats.failed.slice(0, 2).join("；");
    const more = stats.failed.length > 2 ? ` 等 ${stats.failed.length} 项` : "";
    return `${directorySuccessText(action, stats)}，但有 ${stats.failed.length} 项失败：${shown}${more}`;
  }
  if (cause !== undefined) {
    const message = transferErrorText(cause);
    return stats.files > 0 || stats.dirs > 1
      ? `${directorySuccessText(action, stats)}后中断：${message}`
      : message;
  }
  return `目录${action}失败`;
}

function assertTransferGeneration(sessionId: string, generation: number) {
  if (currentSessionGeneration(sessionId) !== generation) {
    throw new Error("会话已重连，传输已取消");
  }
}

/** 递归上传本地目录：逐项新建远端目录、逐文件 create-new 写入，不覆盖任何已有内容。 */
async function uploadLocalDirectoryTree(
  localDir: string,
  remoteDir: string,
  depth: number,
  sessionId: string,
  generation: number,
  stats: DirectoryTransferStats,
): Promise<void> {
  const entries = await driver.fsList(localDir);
  for (const entry of entries) {
    assertTransferGeneration(sessionId, generation);
    if (stats.files + stats.dirs >= MAX_DIRECTORY_ENTRIES) {
      throw new Error(`目录内容超过 ${MAX_DIRECTORY_ENTRIES} 项，已停止传输`);
    }
    const safe = childName(entry.name);
    if (!safe || safe !== entry.name) {
      stats.failed.push(`${entry.name || "（未命名）"}：名称不合法，已跳过`);
      continue;
    }
    const localPath = entry.path ?? joinPath(localDir, safe);
    const remotePath = joinPath(remoteDir, safe);
    if (entry.type === "dir") {
      if (depth >= MAX_DIRECTORY_DEPTH) {
        stats.failed.push(`${safe}：目录层级超过 ${MAX_DIRECTORY_DEPTH} 层，已跳过`);
        continue;
      }
      try {
        await driver.sftpCreate(sessionId, remotePath, true, generation);
        stats.dirs += 1;
        await uploadLocalDirectoryTree(localPath, remotePath, depth + 1, sessionId, generation, stats);
      } catch (error) {
        assertTransferGeneration(sessionId, generation);
        stats.failed.push(`${safe}：${transferErrorText(error)}`);
      }
      continue;
    }
    try {
      const content = await driver.fsRead(localPath);
      assertTransferGeneration(sessionId, generation);
      if (content.size > MAX_TRANSFER_BYTES) throw new Error("文件超过 64 MB，未上传");
      await driver.fsValidateUpload(safe, content.contentBase64);
      await serializeRemoteWrite(remoteWriteKey(sessionId, remotePath), () =>
        driver.sftpWriteNew(sessionId, remotePath, content.contentBase64, generation));
      stats.files += 1;
      stats.bytes += content.size;
    } catch (error) {
      assertTransferGeneration(sessionId, generation);
      stats.failed.push(`${safe}：${transferErrorText(error)}`);
    }
  }
}

/** 递归下载远端目录：逐项在本地新建目录，并以 create-new 写入每个文件，不覆盖已有内容。 */
async function downloadRemoteDirectoryTree(
  remoteDir: string,
  localDir: string,
  depth: number,
  sessionId: string,
  generation: number,
  stats: DirectoryTransferStats,
): Promise<void> {
  const entries = await driver.sftpList(sessionId, remoteDir, generation);
  for (const entry of entries) {
    assertTransferGeneration(sessionId, generation);
    if (stats.files + stats.dirs >= MAX_DIRECTORY_ENTRIES) {
      throw new Error(`目录内容超过 ${MAX_DIRECTORY_ENTRIES} 项，已停止传输`);
    }
    const safe = childName(entry.name, localDir);
    if (!safe || safe !== entry.name) {
      stats.failed.push(`${entry.name || "（未命名）"}：名称不合法，已跳过`);
      continue;
    }
    const remotePath = entry.path ?? joinPath(remoteDir, safe);
    const localPath = joinPath(localDir, safe);
    if (entry.type === "dir") {
      if (depth >= MAX_DIRECTORY_DEPTH) {
        stats.failed.push(`${safe}：目录层级超过 ${MAX_DIRECTORY_DEPTH} 层，已跳过`);
        continue;
      }
      try {
        await driver.fsCreate(localPath, true);
        stats.dirs += 1;
        await downloadRemoteDirectoryTree(remotePath, localPath, depth + 1, sessionId, generation, stats);
      } catch (error) {
        assertTransferGeneration(sessionId, generation);
        if (isLocalAccessDenied(error)) throw error;
        stats.failed.push(`${safe}：${transferErrorText(error)}`);
      }
      continue;
    }
    try {
      const content = await serializeRemoteFile(remoteWriteKey(sessionId, remotePath), () =>
        driver.sftpReadTransfer(sessionId, remotePath, generation));
      assertTransferGeneration(sessionId, generation);
      await driver.fsWriteNew(localPath, content.contentBase64);
      stats.files += 1;
      stats.bytes += content.size;
    } catch (error) {
      assertTransferGeneration(sessionId, generation);
      if (isLocalAccessDenied(error)) throw error;
      stats.failed.push(`${safe}：${transferErrorText(error)}`);
    }
  }
}

function FileConfirmationDialog({ id, title, children, confirmLabel, onClose, onConfirm }: {
  id: string;
  title: string;
  children: ReactNode;
  confirmLabel: string;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const ref = useModal<HTMLDivElement>(onClose);
  return createPortal(
    <div className="modal-overlay" onPointerDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="modal small" role="dialog" aria-modal="true" aria-labelledby={id} ref={ref}>
        <div className="modal-head">
          <div><h2 id={id}>{title}</h2></div>
          <button className="icon-btn" aria-label="关闭" onClick={onClose}><X size={18} /></button>
        </div>
        <div className="modal-body">{children}</div>
        <div className="modal-foot">
          <span className="spacer" />
          <button className="btn secondary" autoFocus onClick={onClose}>取消</button>
          <button className="btn danger-solid" onClick={onConfirm}>{confirmLabel}</button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

export function FileTransferPanel({ host, protocol, runtimeId }: Props) {
  const writeToWorkspace = useAppStore((s) => s.writeToWorkspace);
  const showToast = useAppStore((s) => s.showToast);
  const preferences = useAppStore((s) => s.preferences);
  // 只有会话真正 connected 时后端 SESSIONS 里才有它；未连接就请求会报「会话不存在」
  const connected = useAppStore((s) =>
    s.workspaces.find((w) => w.runtimeId === runtimeId)?.status === "connected");
  const sessionType = useAppStore((s) =>
    s.workspaces.find((w) => w.runtimeId === runtimeId)?.session?.type);
  const subscribeShellCwd = useCallback((listener: () => void) => subscribeRemoteCwd(runtimeId, listener), [runtimeId]);
  const getShellCwdSnapshot = useCallback(() => remoteCwdSnapshot(runtimeId), [runtimeId]);
  const shellCwd = useSyncExternalStore(subscribeShellCwd, getShellCwdSnapshot, getShellCwdSnapshot);
  const observedShellRevisionRef = useRef(shellCwd.revision);

  const canSwitchRemoteProtocol = sessionType === "ssh";
  const [remoteProtocol, setRemoteProtocol] = useState<TransferProtocol>(protocol);
  const protocolPropRef = useRef(protocol);
  const [protocolMenu, setProtocolMenu] = useState<{ x: number; y: number } | null>(null);
  const [companionSessionId, setCompanionSessionId] = useState<string | null>(null);
  const [companionConnecting, setCompanionConnecting] = useState(false);
  const [companionError, setCompanionError] = useState("");
  const [companionRetry, setCompanionRetry] = useState(0);
  const companionSeq = useRef(0);
  const isCompanion = canSwitchRemoteProtocol && remoteProtocol !== "sftp";
  const remoteSessionId = isCompanion ? (companionSessionId ?? "") : runtimeId;
  const remoteReady = connected && (!isCompanion || !!companionSessionId);

  const [selected, setSelected] = useState<{ side: "local" | "remote"; item: Item } | null>(null);
  const [menu, setMenu] = useState<ContextMenu | null>(null);
  const [renaming, setRenaming] = useState<{ side: "local" | "remote"; item: Item } | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [pendingRename, setPendingRename] = useState<RenameRequest | null>(null);
  const [creating, setCreating] = useState<"local" | "remote" | null>(null);
  const [createValue, setCreateValue] = useState("");
  const [createDir, setCreateDir] = useState(false);
  const [dragOver, setDragOver] = useState<"local" | "remote" | null>(null);
  const [busy, setBusy] = useState(false);
  /** 待确认的删除项：目录会被递归删除，必须先问一次 */
  const [pendingDelete, setPendingDelete] = useState<{
    side: "local" | "remote";
    item: Item;
    generation: number;
  } | null>(null);
  /** Uploads are create-new by default; collisions wait here for explicit overwrite approval. */
  const [pendingUploads, setPendingUploads] = useState<UploadRequest[]>([]);

  // 两侧的当前目录与历史栈。本地默认落桌面，并记住上次用过的目录
  const [localCwd, setLocalCwd] = useState<string>(() => {
    const saved = localStorage.getItem(LOCAL_CWD_KEY);
    return saved && !isHomePath(saved) ? normalizeLocalPath(saved) : "";
  });
  const [remoteCwd, setRemoteCwd] = useState<string>(() => sessionCwd.get(runtimeId) ?? "");
  const [localItems, setLocalItems] = useState<Item[]>([]);
  const [remoteItems, setRemoteItems] = useState<Item[]>([]);
  // 地址栏可编辑草稿：两端都显示当前路径，用户可直接输入路径回车/点箭头跳转
  const [remotePathDraft, setRemotePathDraft] = useState<string>(() => sessionCwd.get(runtimeId) ?? "");
  const [localPathDraft, setLocalPathDraft] = useState<string>("");
  const [localHistory, setLocalHistory] = useState<DirHistory>({ past: [], future: [] });
  const [remoteHistory, setRemoteHistory] = useState<DirHistory>({ past: [], future: [] });

  const remoteCwdRef = useRef(remoteCwd);
  const shellCwdSeenRef = useRef(sessionCwd.has(runtimeId));
  const localCwdRef = useRef(localCwd);
  localCwdRef.current = localCwd;
  const remoteNavSeq = useRef(0);
  const remoteLoadSeq = useRef(0);
  const localLoadSeq = useRef(0);
  const localNavSeq = useRef(0);
  const localHistoryRef = useRef(localHistory);
  localHistoryRef.current = localHistory;
  const remoteHistoryRef = useRef(remoteHistory);
  remoteHistoryRef.current = remoteHistory;
  const deniedLocalPathsRef = useRef(new Set<string>());
  const localRetryRef = useRef<LocalRetry | null>(null);
  const [localRetryLabel, setLocalRetryLabel] = useState<string | null>(null);
  const aliveRef = useRef(true);
  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      remoteLoadSeq.current += 1;
      remoteNavSeq.current += 1;
    };
  }, []);

  useEffect(() => {
    if (!isCompanion) {
      setCompanionSessionId(null);
      setCompanionConnecting(false);
      setCompanionError("");
      return;
    }
    if (!connected) {
      setCompanionSessionId(null);
      setCompanionConnecting(false);
      setCompanionError("");
      void driver.ftpDisconnectCompanion(runtimeId);
      return;
    }
    let cancelled = false;
    const seq = ++companionSeq.current;
    setCompanionSessionId(null);
    setCompanionConnecting(true);
    setCompanionError("");
    void driver.ftpConnectCompanion(runtimeId, remoteProtocol)
      .then((sessionId) => {
        if (cancelled || seq !== companionSeq.current) {
          void driver.ftpDisconnectCompanion(runtimeId);
          return;
        }
        setCompanionSessionId(sessionId);
        setCompanionConnecting(false);
      })
      .catch((error) => {
        if (cancelled || seq !== companionSeq.current) return;
        setCompanionConnecting(false);
        setCompanionError(String(error));
      });
    return () => {
      cancelled = true;
      void driver.ftpDisconnectCompanion(runtimeId);
    };
  }, [canSwitchRemoteProtocol, companionRetry, connected, isCompanion, remoteProtocol, runtimeId]);

  useEffect(() => {
    if (protocolPropRef.current === protocol) return;
    protocolPropRef.current = protocol;
    setRemoteProtocol(protocol);
  }, [protocol]);

  useEffect(() => {
    if (canSwitchRemoteProtocol) return;
    setRemoteProtocol(protocol);
  }, [canSwitchRemoteProtocol, protocol]);

  useEffect(() => {
    remoteNavSeq.current += 1;
    remoteLoadSeq.current += 1;
    remoteCwdRef.current = "";
    setRemoteCwd("");
    setRemotePathDraft("");
    setRemoteItems([]);
    setRemoteHistory({ past: [], future: [] });
    setSelected((current) => (current?.side === "remote" ? null : current));
    setRenaming((current) => (current?.side === "remote" ? null : current));
    setCreating((current) => (current === "remote" ? null : current));
    setPendingRename((current) => (current?.side === "remote" ? null : current));
    setPendingDelete((current) => (current?.side === "remote" ? null : current));
    setPendingUploads([]);
    setMenu(null);
  }, [remoteProtocol]);
  const beginTransfer = (
    direction: TransferDirection,
    name: string,
    source: string,
    destination: string,
    size?: number,
  ) => {
    if (transferBusy) { showToast("已有传输正在进行", "info"); return null; }
    transferBusy = true;
    setBusy(true);
    return useAppStore.getState().beginTransfer({ direction, name, host, source, destination, size });
  };
  const settleTransfer = (
    id: string,
    phase: TransferStatus,
    details?: { error?: string; size?: number },
  ) => {
    useAppStore.getState().finishTransfer(id, phase, details);
  };
  const endTransfer = () => {
    transferBusy = false;
    setBusy(false);
  };

  const menuRef = useRef<HTMLDivElement>(null);

  const toItem = (e: RemoteFileEntry): Item => ({
    name: e.name,
    type: e.type,
    path: e.path ?? e.name,
    size: e.size,
    modified: e.modified,
  });

  const loadLocal = useCallback(async (path: string) => {
    const seq = ++localLoadSeq.current;
    if (deniedLocalPathsRef.current.has(path)) {
      if (seq === localLoadSeq.current) setLocalItems([]);
      return;
    }
    try {
      const list = await driver.fsList(path);
      if (seq === localLoadSeq.current && localCwdRef.current === path) setLocalItems(list.map(toItem));
    } catch (e) {
      if (seq !== localLoadSeq.current || localCwdRef.current !== path) return;
      if (isLocalAccessDenied(e)) {
        deniedLocalPathsRef.current.add(path);
        showToast("未授权读取该本地目录；点击刷新可重新授权", "error");
      } else {
        showToast(`读取本地目录失败: ${String(e)}`, "error");
      }
    }
  }, [showToast]);

  const retryLocal = useCallback(async (path: string) => {
    deniedLocalPathsRef.current.delete(path);
    try { await driver.fsClearLocalDenial(path, "浏览"); } catch { /* retry still fails closed in the backend */ }
    await loadLocal(path);
  }, [loadLocal]);

  const rememberLocalRetry = useCallback((
    path: string,
    operation: "读取" | "写入" | "重命名" | "删除",
    label: string,
    action: () => Promise<void>,
  ) => {
    const retry = {
      label: `${label}：${path}`,
      run: async () => {
        deniedLocalPathsRef.current.delete(path);
        try { await driver.fsClearLocalDenial(path, operation); } catch { /* backend remains fail-closed */ }
        await action();
      },
    };
    localRetryRef.current = retry;
    setLocalRetryLabel(retry.label);
  }, []);

  const runLocalAccess = useCallback(async <T,>(
    path: string,
    operation: "读取" | "写入" | "重命名" | "删除",
    label: string,
    action: () => Promise<T>,
  ): Promise<T> => {
    try {
      return await action();
    } catch (error) {
      if (isLocalAccessDenied(error)) {
        rememberLocalRetry(path, operation, label, async () => { await action(); });
      }
      throw error;
    }
  }, [rememberLocalRetry]);

  const retryLocalAccess = useCallback(async () => {
    const retry = localRetryRef.current;
    if (!retry) return;
    localRetryRef.current = null;
    setLocalRetryLabel(null);
    try { await retry.run(); }
    catch (error) { showToast(`重试失败: ${String(error)}`, "error"); }
  }, [showToast]);

  const showLocalDirectory = useCallback((path: string, record = true) => {
    // Invalidate both an in-flight navigation validation and an older listing.
    localNavSeq.current += 1;
    localLoadSeq.current += 1;
    if (record) {
      const previous = localCwdRef.current;
      setLocalHistory((h) => pushDirHistory(h, previous, path));
    }
    localCwdRef.current = path;
    setLocalCwd(path);
    setLocalPathDraft(path);
    setLocalItems([]);
  }, []);

  const loadRemote = useCallback(async (path: string) => {
    const seq = ++remoteLoadSeq.current;
    const status = useAppStore.getState().workspaces.find((w) => w.runtimeId === runtimeId)?.status;
    if (!path || !remoteReady || !remoteSessionId || status !== "connected") {
      if (seq === remoteLoadSeq.current) setRemoteItems([]);
      return;
    }
    const generation = currentSessionGeneration(remoteSessionId);
    const isCurrent = () => aliveRef.current
      && seq === remoteLoadSeq.current
      && currentSessionGeneration(remoteSessionId) === generation
      && useAppStore.getState().workspaces.find((w) => w.runtimeId === runtimeId)?.status === "connected";
    const list = await loadRemoteWithRetry(
      () => driver.sftpList(remoteSessionId, path, generation),
      isCurrent,
    );
    if (!isCurrent()) return;
    if (list) setRemoteItems(list.map(toItem));
    else setRemoteItems([]);
  }, [remoteReady, remoteSessionId, runtimeId]);

  const showRemoteDirectory = useCallback((path: string, record = true) => {
    if (!isAbsoluteRemotePath(path)) return;
    remoteNavSeq.current += 1;
    remoteLoadSeq.current += 1;
    if (record) {
      const previous = remoteCwdRef.current;
      setRemoteHistory((h) => pushDirHistory(h, previous, path));
    }
    remoteCwdRef.current = path;
    setRemoteCwd(path);
    setRemotePathDraft(path);
    setRemoteItems([]);
    // 按连接记住最后所在目录：收起再展开 SFTP 面板、或重连后回到这里
    try { localStorage.setItem(remoteCwdStorageKey(runtimeId, host, remoteProtocol), path); } catch { /* 忽略存储不可用 */ }
    // 显式加载而不依赖 remoteCwd 状态变化：协议切换时旧目录状态可能先于清空渲染，
    // 写回同一路径不会触发 state 变化，若只靠 effect 会把这次加载漏掉。
    void loadRemote(path);
  }, [loadRemote, runtimeId, host, remoteProtocol]);

  /** 文件面板自己的浏览跳转，与 shell cwd 分开；相对路径以面板当前目录为基准。 */
  const navigateRemote = useCallback(async (input: string) => {
    const raw = input.trim();
    if (!raw) return;
    if (!remoteReady || !remoteSessionId) {
      showToast("远端文件连接尚未就绪", "error");
      return;
    }
    const base = remoteCwdRef.current;
    if (!base && !raw.startsWith("/") && !raw.startsWith("~") && !/^[A-Za-z]:[\\/]/.test(raw)) {
      showToast("终端目录尚未就绪", "error");
      return;
    }
    const absolute = raw.startsWith("/") || raw.startsWith("~") || /^[A-Za-z]:[\\/]/.test(raw);
    const candidate = absolute
      ? raw
      : `${base.replace(/[\\/]+$/, "")}${base.includes("\\") ? "\\" : "/"}${raw}`;
    const seq = ++remoteNavSeq.current;
    const generation = currentSessionGeneration(remoteSessionId);
    try {
      const real = await driver.sftpCanonicalize(remoteSessionId, candidate, generation);
      if (currentSessionGeneration(remoteSessionId) !== generation || seq !== remoteNavSeq.current) return;
      if (useAppStore.getState().workspaces.find((w) => w.runtimeId === runtimeId)?.status !== "connected") return;
      showRemoteDirectory(real);
    } catch {
      if (seq !== remoteNavSeq.current) return;
      showToast(`目录不存在或不可访问: ${raw}`, "error");
      setRemotePathDraft(remoteCwdRef.current);
    }
  }, [remoteReady, remoteSessionId, runtimeId, showToast, showRemoteDirectory]);

  /** 本地跳转：输入路径（可为绝对/相对/~），用 fsList 校验是目录后才切换 */
  const navigateLocal = useCallback(async (input: string) => {
    const raw = input.trim();
    if (!raw) return;
    const base = localCwdRef.current;
    const candidate = isHomePath(raw) || raw.includes(":") || raw.startsWith("/") || raw.startsWith("\\")
      ? raw
      : joinPath(base, raw);
    const seq = ++localNavSeq.current;
    try {
      deniedLocalPathsRef.current.delete(candidate);
      await driver.fsClearLocalDenial(candidate, "浏览");
      const resolved = await resolveLocalPath(candidate);
      const list = await driver.fsList(resolved);
      if (seq !== localNavSeq.current) return;
      showLocalDirectory(resolved);
      setLocalItems(list.map(toItem));
    } catch (e) {
      if (seq !== localNavSeq.current) return;
      if (isLocalAccessDenied(e)) {
        deniedLocalPathsRef.current.add(candidate);
        showToast("未授权读取该本地目录；点击刷新可重新授权", "error");
      } else {
        showToast(`本地目录不存在或不可访问: ${raw}`, "error");
      }
      setLocalPathDraft(localCwdRef.current);
    }
  }, [showLocalDirectory, showToast]);

  useEffect(() => {
    const saved = localStorage.getItem(LOCAL_CWD_KEY);
    // 已经是真实绝对路径就直接用；只有旧版本留下的 "~" / "~/xxx" 需要换成绝对路径，
    // 否则地址栏会一直显示 shell 风格的 ~，在 Windows 上看着不像路径。
    if (saved && !isHomePath(saved)) return;
    let alive = true;
    const seq = ++localNavSeq.current;
    (async () => {
      let path = "";
      if (saved && isHomePath(saved)) {
        try { path = await resolveLocalPath(saved); } catch { /* 取不到就按默认落点重新解析 */ }
      }
      if (!path || isHomePath(path)) {
        try { path = normalizeLocalPath(await driver.fsDesktop()); } catch { /* 回落 home */ }
        if (!path) { try { path = normalizeLocalPath(await driver.fsHome()); } catch { /* 保持空路径 */ } }
      }
      if (alive && seq === localNavSeq.current) {
        localLoadSeq.current += 1;
        localCwdRef.current = path;
        setLocalCwd(path);
      }
    })();
    return () => { alive = false; };
  }, []);

  // 记住本地目录，下次打开直接回到这里
  useEffect(() => {
    if (localCwd && localCwd !== "~") localStorage.setItem(LOCAL_CWD_KEY, localCwd);
    if (localCwd) void loadLocal(localCwd);
  }, [localCwd, loadLocal]);
  // SFTP 初始目录只认 shell 报告的 pwd；FTP/FTPS 则从服务器当前目录开始。
  useEffect(() => {
    if (!remoteReady || !remoteSessionId) {
      remoteNavSeq.current += 1;
      remoteLoadSeq.current += 1;
      remoteCwdRef.current = "";
      setRemoteCwd("");
      setRemotePathDraft("");
      setRemoteItems([]);
      return;
    }
    const known = remoteProtocol === "sftp" ? sessionCwd.get(runtimeId) : undefined;
    if (known) {
      if (remoteCwdRef.current !== known) showRemoteDirectory(known);
      else void loadRemote(known);
    } else {
      shellCwdSeenRef.current = false;
      const seq = ++remoteNavSeq.current;
      remoteLoadSeq.current += 1;
      remoteCwdRef.current = "";
      setRemoteCwd("");
      setRemotePathDraft("");
      setRemoteItems([]);
      let alive = true;
      let saved = "";
      try { saved = localStorage.getItem(remoteCwdStorageKey(runtimeId, host, remoteProtocol)) ?? ""; } catch { /* 忽略存储不可用 */ }
      void (async () => {
        let target = "";
        const generation = currentSessionGeneration(remoteSessionId);
        if (saved) {
          try {
            target = await driver.sftpCanonicalize(remoteSessionId, saved, generation);
          } catch { /* 目录已删除或不可访问，回退 home */ }
        }
        if (!target) {
          if (remoteProtocol === "sftp") target = (await ensureRemoteHome(runtimeId)) ?? "";
          else {
            try { target = await driver.sftpCanonicalize(remoteSessionId, "~", generation); }
            catch { target = ""; }
          }
        }
        if (!alive || !target || seq !== remoteNavSeq.current || remoteCwdRef.current
          || currentSessionGeneration(remoteSessionId) !== generation) return;
        showRemoteDirectory(target, false);
      })();
      return () => { alive = false; };
    }
  }, [remoteReady, remoteSessionId, remoteProtocol, runtimeId, host, showRemoteDirectory]);

  // 目录变化时同步两端地址栏草稿（双击进入、返回上级、cd 跟随都会更新）
  useEffect(() => { setRemotePathDraft(remoteCwd); }, [remoteCwd]);
  useEffect(() => { setLocalPathDraft(localCwd); }, [localCwd]);

  // useSyncExternalStore 会重放最新快照，避免 shell 输出早于面板 effect 订阅时漏掉首次 cwd。
  useEffect(() => {
    if (remoteProtocol !== "sftp") return;
    observedShellRevisionRef.current = shellCwd.revision;
    if (!shellCwd.path) return;
    const firstShellCwd = !shellCwdSeenRef.current;
    shellCwdSeenRef.current = true;
    if (preferences.terminalFollowCd || firstShellCwd) showRemoteDirectory(shellCwd.path);
  }, [remoteProtocol, shellCwd, preferences.terminalFollowCd, showRemoteDirectory]);

  // 低频 revision 兜底：即使 WebView 调度丢失一次 store 通知，也不会漏掉后续 cd。
  useEffect(() => {
    if (!preferences.terminalFollowCd || remoteProtocol !== "sftp") return;
    const sync = () => {
      const snapshot = remoteCwdSnapshot(runtimeId);
      if (snapshot.revision === observedShellRevisionRef.current) return;
      observedShellRevisionRef.current = snapshot.revision;
      if (snapshot.path) showRemoteDirectory(snapshot.path);
    };
    const timer = window.setInterval(sync, 300);
    return () => window.clearInterval(timer);
  }, [runtimeId, preferences.terminalFollowCd, remoteProtocol, showRemoteDirectory]);

  useEffect(() => {
    if (!menu && !protocolMenu) return;
    const close = () => { setMenu(null); setProtocolMenu(null); };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") { setMenu(null); setProtocolMenu(null); } };
    document.addEventListener("click", close);
    document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("click", close); document.removeEventListener("keydown", onKey); };
  }, [menu, protocolMenu]);

  const itemsOf = (side: "local" | "remote") => (side === "local" ? localItems : remoteItems);
  const visibleItemsOf = (side: "local" | "remote") => filterHiddenNamedItems(itemsOf(side), preferences.showHiddenFiles);
  const cwdOf = (side: "local" | "remote") => (side === "local" ? localCwd : remoteCwd);
  const refresh = (side: "local" | "remote") => {
    if (side === "local") void loadLocal(localCwdRef.current);
    else void loadRemote(remoteCwdRef.current);
  };

  const copyText = async (text: string, label: string) => {
    try {
      await clipboardWriteText(text);
      showToast(`已复制${label}: ${text}`, "success");
    } catch {
      const ta = document.createElement("textarea");
      ta.value = text; ta.style.position = "fixed"; ta.style.opacity = "0";
      document.body.appendChild(ta); ta.select();
      try { document.execCommand("copy"); showToast(`已复制${label}: ${text}`, "success"); }
      catch { showToast("复制失败", "error"); }
      document.body.removeChild(ta);
    }
  };

  const openItem = (side: "local" | "remote", item: Item) => {
    if (item.type !== "dir") return;
    if (side === "local") showLocalDirectory(item.path);
    else showRemoteDirectory(item.path);
    setSelected(null);
  };
  const goUp = (side: "local" | "remote") => {
    const current = cwdOf(side);
    if (!current) return;
    const p = parentPath(current);
    if (p === current) return; // 已在根上，没有上级可去
    if (side === "local") showLocalDirectory(p);
    else showRemoteDirectory(p);
  };

  const goHistory = (side: "local" | "remote", direction: "back" | "forward") => {
    const isLocal = side === "local";
    const state = isLocal ? localHistoryRef.current : remoteHistoryRef.current;
    const setter = isLocal ? setLocalHistory : setRemoteHistory;
    const stack = direction === "back" ? state.past : state.future;
    if (!stack.length) return;
    const target = stack[stack.length - 1];
    const current = cwdOf(side);
    setter({
      past: direction === "back"
        ? state.past.slice(0, -1)
        : [...state.past, current].filter(Boolean).slice(-MAX_DIR_HISTORY),
      future: direction === "back"
        ? (current ? [...state.future, current].slice(-MAX_DIR_HISTORY) : state.future)
        : state.future.slice(0, -1),
    });
    if (isLocal) showLocalDirectory(target, false);
    else showRemoteDirectory(target, false);
  };

  const onContextMenu = (e: MouseEvent, side: "local" | "remote", item: Item | null) => {
    e.preventDefault();
    e.stopPropagation();
    setSelected(item ? { side, item } : null);
    if (item && preferences.rightClick === "copyPath") {
      void copyText(item.path, "绝对路径");
      return;
    }
    setMenu({ x: Math.min(e.clientX, window.innerWidth - 210), y: Math.min(e.clientY, window.innerHeight - 280), side, item });
  };

  const startRename = () => {
    if (!menu?.item) return;
    setRenaming({ side: menu.side, item: menu.item });
    setRenameValue(menu.item.name);
    setMenu(null);
  };
  const performRename = async (request: RenameRequest, overwrite: boolean) => {
    const { side, item, to } = request;
    if (side === "remote" && (!remoteReady || !remoteSessionId
      || currentSessionGeneration(remoteSessionId) !== request.generation)) {
      setPendingRename(null);
      setRenaming(null);
      showToast("会话已重连，重命名已取消", "error");
      return;
    }
    try {
      const action = async () => {
        if (side === "remote") {
          await driver.sftpRename(remoteSessionId, item.path, to, request.generation, overwrite);
        } else {
          await driver.fsRename(item.path, to, overwrite);
        }
        refresh(side);
        setSelected(null);
      };
      if (side === "local") await runLocalAccess(item.path, "重命名", "重命名", action);
      else await action();
      setPendingRename(null);
      setRenaming(null);
    } catch (error) {
      const message = String(error);
      if (!overwrite && message.includes("重命名目标已存在")) {
        setPendingRename(request);
        setRenaming(null);
        showToast("重命名目标已存在；如需替换，请明确确认", "info");
      } else {
        if (side === "local" && isLocalAccessDenied(error)) {
          const targetDenied = message.includes("重命名目标授权失败");
          rememberLocalRetry(
            targetDenied ? to : item.path,
            targetDenied ? "写入" : "重命名",
            "重命名",
            async () => { await performRename(request, overwrite); },
          );
        }
        showToast(`重命名失败: ${message}`, "error");
        setRenaming(null);
      }
    }
  };

  const commitRename = async () => {
    if (!renaming) return;
    const name = renameValue.trim();
    const old = renaming.item;
    if (!name || name === old.name) { setRenaming(null); return; }
    const localBase = renaming.side === "local" ? parentPath(old.path) : undefined;
    if (childName(name, localBase) !== name) {
      showToast(localBase && isWindowsLocalPath(localBase)
        ? "名称包含 Windows 不安全的字符、ADS 或设备名"
        : "名称不能包含路径分隔符", "error");
      return;
    }
    await performRename({
      side: renaming.side,
      item: old,
      name,
      to: joinPath(parentPath(old.path), name),
      generation: renaming.side === "remote" && remoteSessionId ? currentSessionGeneration(remoteSessionId) : 0,
    }, false);
  };

  const confirmCreate = async () => {
    if (!creating) return;
    if (creating === "remote" && (!remoteReady || !remoteSessionId)) {
      showToast("远端文件连接尚未就绪", "error");
      setCreateValue(""); setCreating(null); setCreateDir(false);
      return;
    }
    const name = createValue.trim();
    if (!name) { setCreating(null); return; }
    const localBase = creating === "local" ? localCwdRef.current : undefined;
    if (childName(name, localBase) !== name) {
      showToast(localBase && isWindowsLocalPath(localBase)
        ? "名称包含 Windows 不安全的字符、ADS 或设备名"
        : "名称不能包含路径分隔符", "error");
      return;
    }
    if (creating === "remote" && !isAbsoluteRemotePath(remoteCwdRef.current)) { showToast("远端目录尚未就绪", "error"); return; }
    if (creating === "local" && !isAbsoluteLocalPath(localCwdRef.current)) { showToast("本地目录尚未就绪", "error"); return; }
    const full = joinPath(cwdOf(creating), name);
    try {
      const action = async () => {
        if (creating === "remote") await driver.sftpCreate(remoteSessionId, full, createDir, currentSessionGeneration(remoteSessionId));
        else await driver.fsCreate(full, createDir);
        refresh(creating);
      };
      if (creating === "local") await runLocalAccess(full, "写入", "新建", action);
      else await action();
    } catch (e) { showToast(`新建失败: ${String(e)}`, "error"); }
    setCreateValue(""); setCreating(null); setMenu(null); setCreateDir(false);
  };

  /** 右键删除只弹确认框：目录是递归删除，误点不可恢复 */
  const askDelete = () => {
    if (!menu?.item) return;
    setPendingDelete({
      side: menu.side,
      item: menu.item,
      generation: menu.side === "remote" && remoteSessionId ? currentSessionGeneration(remoteSessionId) : 0,
    });
    setMenu(null);
  };

  const runDelete = async () => {
    if (!pendingDelete) return;
    const { side, item, generation } = pendingDelete;
    setPendingDelete(null);
    if (side === "remote" && (!remoteReady || !remoteSessionId
      || currentSessionGeneration(remoteSessionId) !== generation)) {
      showToast("会话已重连，删除已取消", "error");
      return;
    }
    try {
      const action = async () => {
        if (side === "remote") await driver.sftpRemove(remoteSessionId, item.path, item.type === "dir", generation);
        else await driver.fsRemove(item.path, item.type === "dir");
        refresh(side);
        setSelected(null);
      };
      if (side === "local") await runLocalAccess(item.path, "删除", "删除", action);
      else await action();
    } catch (e) { showToast(`删除失败: ${String(e)}`, "error"); }
  };

  const locateDir = () => {
    if (!menu?.item || menu.side !== "remote") return;
    if (remoteProtocol !== "sftp" || !canSwitchRemoteProtocol) {
      setMenu(null);
      showToast("只有 SFTP 模式可以定位到 SSH 终端目录", "info");
      return;
    }
    const dir = menu.item.type === "dir" ? menu.item.path : parentPath(menu.item.path);
    const result = remoteLocateCommand(remoteShell(runtimeId), dir);
    setMenu(null);
    if ("error" in result) {
      showToast(result.error, "error");
      return;
    }
    writeToWorkspace(runtimeId, result.command);
    showToast(`已在终端执行 cd`, "success");
  };

  /** Uploads never overwrite unless the user confirms the exact destination. */
  const performUpload = async (request: UploadRequest, overwrite: boolean) => {
    const safe = childName(request.name);
    if (!safe || safe !== request.name) {
      showToast("文件名不合法（不能包含路径分隔符、控制字符或首尾空格），已跳过", "error");
      return;
    }
    if (!isAbsoluteRemotePath(parentPath(request.dest))) {
      showToast("远端目录尚未就绪", "error");
      return;
    }
    if (!remoteReady || !remoteSessionId) {
      showToast("远端文件连接尚未就绪", "error");
      return;
    }
    const targetSession = remoteSessionId;
    if (currentSessionGeneration(targetSession) !== request.generation) {
      showToast("会话已重连，传输已取消", "error");
      return;
    }
    const transferId = beginTransfer(
      "upload",
      safe,
      request.srcPath ?? "（选中内容）",
      request.dest,
      request.size,
    );
    if (!transferId) return;
    let phase: TransferStatus = "error";
    let readingLocal = false;
    let measuredSize = request.size;
    let failure = "";
    try {
      let data = request.data;
      let size = request.size ?? 0;
      if (data === undefined) {
        if (!request.srcPath) throw new Error("上传来源无效");
        readingLocal = true;
        const content = await driver.fsRead(request.srcPath);
        readingLocal = false;
        data = content.contentBase64;
        size = content.size;
        measuredSize = size;
      }
      if (currentSessionGeneration(targetSession) !== request.generation) throw new Error("会话已重连，传输已取消");
      if (size > MAX_TRANSFER_BYTES) {
        failure = "文件超过 64 MB，未上传";
        showToast("文件超过 64 MB，不上传", "error");
        return;
      }
      await driver.fsValidateUpload(safe, data);
      const write = overwrite
        ? () => driver.sftpWrite(targetSession, request.dest, data!, request.generation)
        : () => driver.sftpWriteNew(targetSession, request.dest, data!, request.generation);
      await serializeRemoteWrite(remoteWriteKey(targetSession, request.dest), write);
      phase = "done";
      refresh("remote");
    } catch (e) {
      failure = String(e);
      if (readingLocal && request.srcPath && isLocalAccessDenied(e)) {
        rememberLocalRetry(request.srcPath, "读取", "上传读取", async () => {
          await performUpload(request, overwrite);
        });
      }
      if (!overwrite && String(e).includes("远端文件已存在")) {
        setPendingUploads((queue) => [...queue, request]);
        failure = "远端文件已存在，等待覆盖确认";
        showToast(`远端文件已存在：${request.dest}；请确认是否覆盖`, "info");
      } else {
        showToast(`上传失败: ${String(e)}`, "error");
      }
    } finally {
      settleTransfer(transferId, phase, {
        error: phase === "error" ? failure || undefined : undefined,
        size: measuredSize,
      });
      endTransfer();
    }
  };

  /** 上传：本地文件 -> 远端当前目录 */
  const uploadFile = async (srcPath: string, name: string) => {
    if (!remoteReady || !remoteSessionId) { showToast("远端文件连接尚未就绪", "error"); return; }
    const safe = childName(name, parentPath(srcPath));
    if (!safe) {
      showToast("文件名不合法（不能包含路径分隔符、控制字符或首尾空格），已跳过", "error");
      return;
    }
    if (!isAbsoluteRemotePath(remoteCwdRef.current)) { showToast("远端目录尚未就绪", "error"); return; }
    await performUpload({
      name: safe,
      srcPath,
      dest: joinPath(remoteCwdRef.current, safe),
      generation: currentSessionGeneration(remoteSessionId),
    }, false);
  };

  /** 下载：远端文件 -> 本地当前目录 */
  const downloadFile = async (srcPath: string, name: string, destination?: string) => {
    if (!remoteReady || !remoteSessionId) { showToast("远端文件连接尚未就绪", "error"); return; }
    // 名字来自远端服务器，只取最后一段，避免 ..\..\ 写到目录外
    const localBase = destination ? parentPath(destination) : localCwdRef.current;
    const safe = childName(name, localBase);
    if (!safe) {
      showToast("文件名不合法（不能包含路径分隔符、控制字符或首尾空格），已跳过", "error");
      return;
    }
    if (!isAbsoluteLocalPath(localCwdRef.current)) { showToast("本地目录尚未就绪", "error"); return; }
    const generation = currentSessionGeneration(remoteSessionId);
    const dest = destination ?? joinPath(localCwdRef.current, safe);
    const transferId = beginTransfer("download", safe, srcPath, dest);
    if (!transferId) return;
    let phase: TransferStatus = "error";
    let writingLocal = false;
    let measuredSize: number | undefined;
    let failure = "";
    try {
      const content = await serializeRemoteFile(remoteWriteKey(remoteSessionId, srcPath), () => driver.sftpReadTransfer(remoteSessionId, srcPath, generation));
      measuredSize = content.size;
      if (currentSessionGeneration(remoteSessionId) !== generation) throw new Error("会话已重连，传输已取消");
      // The backend publishes a complete owner-restricted temp file with an
      // atomic create-new operation; no fsExists/fsWrite race remains.
      writingLocal = true;
      await driver.fsWriteNew(dest, content.contentBase64);
      writingLocal = false;
      phase = "done";
      refresh("local");
    } catch (e) {
      failure = String(e);
      if (writingLocal && isLocalAccessDenied(e)) {
        rememberLocalRetry(dest, "写入", "下载写入", async () => {
          await downloadFile(srcPath, safe, dest);
        });
      }
      showToast(`下载失败: ${String(e)}`, "error");
    }
    finally {
      settleTransfer(transferId, phase, {
        error: phase === "error" ? failure || undefined : undefined,
        size: measuredSize,
      });
      endTransfer();
    }
  };

  /** 上传目录：本地目录 -> 远端当前目录，递归创建目录并逐个文件写入。 */
  const uploadDirectory = async (srcPath: string, name: string) => {
    if (!remoteReady || !remoteSessionId) { showToast("远端文件连接尚未就绪", "error"); return; }
    const safe = childName(name, parentPath(srcPath));
    if (!safe) {
      showToast("目录名不合法（不能包含路径分隔符、控制字符或首尾空格），已跳过", "error");
      return;
    }
    const remoteBase = remoteCwdRef.current;
    if (!isAbsoluteRemotePath(remoteBase)) { showToast("远端目录尚未就绪", "error"); return; }
    const targetSession = remoteSessionId;
    const generation = currentSessionGeneration(targetSession);
    const destRoot = joinPath(remoteBase, safe);
    const transferId = beginTransfer("upload", `${safe}/`, srcPath, destRoot);
    if (!transferId) return;
    let phase: TransferStatus = "error";
    let failure = "";
    const stats = newDirectoryTransferStats();
    try {
      // 目录传输采用 create-new：同名目录/文件一律不覆盖，避免把已有内容悄悄盖掉。
      const existing = await driver.sftpList(targetSession, remoteBase, generation);
      assertTransferGeneration(targetSession, generation);
      if (existing.some((entry) => entry.name === safe)) {
        throw new Error(`远端已存在同名文件或目录：${destRoot}`);
      }
      await driver.sftpCreate(targetSession, destRoot, true, generation);
      stats.dirs = 1;
      await uploadLocalDirectoryTree(srcPath, destRoot, 0, targetSession, generation, stats);
      if (stats.failed.length > 0) {
        failure = directoryFailureText("上传", stats);
        showToast(`目录上传部分失败：${failure}`, "error");
      } else {
        phase = "done";
        showToast(`目录上传完成，${directorySuccessText("上传", stats)}`, "success");
      }
      refresh("remote");
    } catch (error) {
      failure = directoryFailureText("上传", stats, error);
      showToast(`目录上传失败：${failure}`, "error");
    } finally {
      settleTransfer(transferId, phase, {
        error: phase === "error" ? failure || undefined : undefined,
        size: stats.bytes,
      });
      endTransfer();
    }
  };

  /** 下载目录：远端目录 -> 本地当前目录，递归创建目录并逐个文件写入。 */
  const downloadDirectory = async (srcPath: string, name: string, destination?: string) => {
    if (!remoteReady || !remoteSessionId) { showToast("远端文件连接尚未就绪", "error"); return; }
    const localBase = destination ? parentPath(destination) : localCwdRef.current;
    const safe = childName(name, localBase);
    if (!safe) {
      showToast("目录名不合法（不能包含路径分隔符、控制字符或首尾空格），已跳过", "error");
      return;
    }
    if (!isAbsoluteLocalPath(localCwdRef.current)) { showToast("本地目录尚未就绪", "error"); return; }
    const targetSession = remoteSessionId;
    const generation = currentSessionGeneration(targetSession);
    const destRoot = destination ?? joinPath(localCwdRef.current, safe);
    const transferId = beginTransfer("download", `${safe}/`, srcPath, destRoot);
    if (!transferId) return;
    let phase: TransferStatus = "error";
    let failure = "";
    let rootCreated = false;
    const stats = newDirectoryTransferStats();
    try {
      if (await driver.fsExists(destRoot)) {
        throw new Error(`本地已存在同名文件或目录：${destRoot}`);
      }
      assertTransferGeneration(targetSession, generation);
      await driver.fsCreate(destRoot, true);
      rootCreated = true;
      stats.dirs = 1;
      await downloadRemoteDirectoryTree(srcPath, destRoot, 0, targetSession, generation, stats);
      if (stats.failed.length > 0) {
        failure = directoryFailureText("下载", stats);
        showToast(`目录下载部分失败：${failure}`, "error");
      } else {
        phase = "done";
        showToast(`目录下载完成，${directorySuccessText("下载", stats)}`, "success");
      }
      refresh("local");
    } catch (error) {
      failure = directoryFailureText("下载", stats, error);
      if (!rootCreated && isLocalAccessDenied(error)) {
        rememberLocalRetry(destRoot, "写入", "目录下载写入", async () => {
          await downloadDirectory(srcPath, safe, destRoot);
        });
      }
      showToast(`目录下载失败：${failure}`, "error");
    } finally {
      settleTransfer(transferId, phase, {
        error: phase === "error" ? failure || undefined : undefined,
        size: stats.bytes,
      });
      endTransfer();
    }
  };

  /** 在编辑器打开远端文本文件：编辑器直接用 SFTP 读写这个真实文件，
   *  不再把内容复制成一份与服务器脱钩的本地草稿（那样改完根本不知道写回哪）。 */
  const openInEditor = (item: Item) => {
    requestEditorOpen({ runtimeId, path: item.path });
    setMenu(null);
  };

  // 拖拽：本地文件行 -> 远端列 = 上传；远端文件行 -> 本地列 = 下载；OS 文件 -> 远端 = 上传
  const onDrop = (e: DragEvent, target: "local" | "remote") => {
    e.preventDefault(); setDragOver(null);
    const files = Array.from(e.dataTransfer.files ?? []);
    if (files.length && target === "remote") {
      if (!remoteReady || !remoteSessionId) { showToast("远端文件连接尚未就绪", "error"); return; }
      const totalSize = files.reduce((sum, file) => sum + file.size, 0);
      if (totalSize > MAX_TRANSFER_BYTES) {
        showToast("拖入文件总大小超过 64 MB，已取消", "error");
        return;
      }
      if (!isAbsoluteRemotePath(remoteCwdRef.current)) { showToast("远端目录尚未就绪", "error"); return; }
      const destDir = remoteCwdRef.current;
      const targetSession = remoteSessionId;
      const generation = currentSessionGeneration(targetSession);
      void (async () => {
        for (const file of files) {
          const safe = childName(file.name);
          if (!safe) {
            showToast("文件名不合法（不能包含路径分隔符、控制字符或首尾空格），已跳过", "error");
            continue;
          }
          if (file.size > MAX_TRANSFER_BYTES) { showToast("文件超过 64 MB，已跳过", "error"); continue; }
          const dest = joinPath(destDir, safe);
          try {
            const buf = await file.arrayBuffer();
            if (buf.byteLength > MAX_TRANSFER_BYTES) throw new Error("文件超过 64 MB");
            if (currentSessionGeneration(targetSession) !== generation) throw new Error("会话已重连，传输已取消");
            const data = bytesToBase64(buf);
            await performUpload({ name: safe, dest, generation, size: buf.byteLength, data }, false);
          } catch (err) {
            showToast(`上传失败: ${String(err)}`, "error");
          }
        }
      })();
      return;
    }
    const raw = e.dataTransfer.getData("text/x-mssh-file");
    if (!raw) return;
    try {
      const { side, item } = JSON.parse(raw) as { side: "local" | "remote"; item: Item };
      if (side === target) return;
      if (target === "remote") {
        if (item.type === "dir") void uploadDirectory(item.path, item.name);
        else void uploadFile(item.path, item.name);
      } else if (item.type === "dir") {
        void downloadDirectory(item.path, item.name);
      } else {
        void downloadFile(item.path, item.name);
      }
    } catch { /* ignore */ }
  };
  const onDragStart = (e: DragEvent, side: "local" | "remote", item: Item) => {
    e.dataTransfer.setData("text/x-mssh-file", JSON.stringify({ side, item }));
    e.dataTransfer.effectAllowed = "copy";
  };

  const renderRows = (side: "local" | "remote") => {
    const cwd = cwdOf(side);
    // 后端 sftp/read_dir 会过滤掉 . 与 ..，这里补一行显式的上级目录入口。
    // 与普通目录行保持一致：单击只选中，双击才返回上级——避免误点时整列跳走。
    const parent = parentPath(cwd);
    // 盘根 / 远程根都没有可返回的上级
    const atRoot = !cwd || parent === cwd || /^[a-zA-Z]:[\\/]?$/.test(cwd);
    const showParent = !atRoot;
    const upRow = showParent ? (
      <button
        key={`${side}-up`}
        className="tf-row tf-up-row"
        onClick={() => setSelected(null)}
        onDoubleClick={() => goUp(side)}
        title={`双击返回上级目录: ${parent}`}
      >
        <Folder size={15} className="tf-ico dir" />
        <span className="tf-name">..</span>
      </button>
    ) : null;
    return (
      <>
        {upRow}
        {visibleItemsOf(side).map((f) => (
          <div
            key={`${side}-${f.path}`}
            className="tf-row-wrap has-quick"
          >
            {renaming?.side === side && renaming.item.path === f.path ? (
              <div className="tf-rename">
                <input
                  value={renameValue} autoFocus
                  onChange={(e) => setRenameValue(e.target.value)}
                  onKeyDown={(e) => { if (e.key === "Enter") void commitRename(); if (e.key === "Escape") setRenaming(null); }}
                  onBlur={() => void commitRename()}
                />
              </div>
            ) : (
              <>
              <button
                className={`tf-row ${selected?.side === side && selected.item.path === f.path ? "selected" : ""}`}
                draggable
                onDragStart={(e) => onDragStart(e, side, f)}
                onClick={() => setSelected({ side, item: f })}
                onDoubleClick={() => openItem(side, f)}
                onContextMenu={(e) => onContextMenu(e, side, f)}
                title={f.path}
              >
                {f.type === "dir" ? <Folder size={15} className="tf-ico dir" /> : <FileIcon size={15} className="tf-ico file" />}
                <span className="tf-name">{f.name}</span>
                {f.size && <span className="tf-size">{f.size}</span>}
              </button>
              <button
                type="button"
                className={`tf-row-quick ${side}`}
                disabled={busy || !remoteReady}
                title={
                  busy
                    ? "已有传输正在进行"
                    : !remoteReady
                      ? "远端文件连接尚未就绪"
                      : side === "local"
                        ? `${f.type === "dir" ? "上传目录" : "上传"} ${f.name} 到远端目录`
                        : `${f.type === "dir" ? "下载目录" : "下载"} ${f.name} 到本地目录`
                }
                aria-label={
                  side === "local"
                    ? `${f.type === "dir" ? "上传目录" : "上传"} ${f.name}`
                    : `${f.type === "dir" ? "下载目录" : "下载"} ${f.name}`
                }
                onClick={(e) => {
                  e.stopPropagation();
                  setSelected({ side, item: f });
                  if (side === "local") {
                    if (f.type === "dir") void uploadDirectory(f.path, f.name);
                    else void uploadFile(f.path, f.name);
                  } else if (f.type === "dir") {
                    void downloadDirectory(f.path, f.name);
                  } else {
                    void downloadFile(f.path, f.name);
                  }
                }}
              >
                {side === "local" ? <ArrowUpFromLine size={13} /> : <ArrowDownToLine size={13} />}
              </button>
              </>
            )}
          </div>
        ))}
      </>
    );
  };

  const renderColumn = (side: "local" | "remote") => {
    const cwd = cwdOf(side);
    const label = side === "local" ? "本地" : transferProtocolLabel(remoteProtocol);
    const draft = side === "local" ? localPathDraft : remotePathDraft;
    const setDraft = side === "local" ? setLocalPathDraft : setRemotePathDraft;
    const navigate = side === "local" ? navigateLocal : navigateRemote;
    const history = side === "local" ? localHistory : remoteHistory;
    return (
      <div
        className={`tf-col ${dragOver === side ? "drop-active" : ""}`}
        onDragOver={(e) => { e.preventDefault(); setDragOver(side); }}
        onDragLeave={() => setDragOver(null)}
        onDrop={(e) => onDrop(e, side)}
        onContextMenu={(e) => onContextMenu(e, side, null)}
      >
        <div className="tf-col-head">
          <button className="tf-nav-up" title="后退" disabled={!history.past.length} onClick={() => goHistory(side, "back")}><ChevronLeft size={14} /></button>
          <button className="tf-nav-up" title="前进" disabled={!history.future.length} onClick={() => goHistory(side, "forward")}><ChevronRight size={14} /></button>
          <button className="tf-nav-up" title="返回上级" onClick={() => goUp(side)}><ArrowLeft size={14} /></button>
          <div className="tf-path-edit" title="输入路径后按回车或点箭头跳转到该目录">
            {side === "remote" && canSwitchRemoteProtocol ? (
              <button
                type="button"
                className="tf-path-tag remote tf-proto-trigger"
                title="切换远程文件协议"
                aria-haspopup="menu"
                aria-expanded={!!protocolMenu}
                onClick={(e) => {
                  e.stopPropagation();
                  const rect = e.currentTarget.getBoundingClientRect();
                  setProtocolMenu({
                    x: Math.min(rect.left, window.innerWidth - 286),
                    y: Math.min(rect.bottom + 8, window.innerHeight - 286),
                  });
                }}
              >
                {transferProtocolLabel(remoteProtocol)}
                <ChevronDown size={11} />
              </button>
            ) : (
              <span className={`tf-path-tag ${side}`}>{label}</span>
            )}
            <input
              className="tf-path-input"
              aria-label={side === "local" ? "本地路径" : "远程路径"}
              value={draft}
              spellCheck={false}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") { e.preventDefault(); void navigate(draft); }
                if (e.key === "Escape") { setDraft(cwd); (e.target as HTMLInputElement).blur(); }
              }}
            />
            <button className="tf-path-go" title="跳转到该目录" onClick={() => void navigate(draft)}><ArrowRight size={13} /></button>
            <button className="tf-path-copy-btn" title="复制当前路径" onClick={() => void copyText(cwd, side === "local" ? "本地路径" : "远程路径")}><Copy size={12} /></button>
          </div>
          <button className="icon-btn tiny tf-refresh" title="刷新" disabled={side === "remote" && (!remoteReady || companionConnecting)} onClick={() => {
            if (side === "local") void retryLocal(localCwdRef.current);
            else void loadRemote(remoteCwdRef.current);
          }}><RefreshCw size={14} /></button>
        </div>
        <div className="tf-list">
          {side === "remote" && companionConnecting && (
            <div className="tf-state">
              <RefreshCw size={18} className="tf-state-spin" />
              <span>正在通过 SSH 主机连接 {transferProtocolLabel(remoteProtocol)}…</span>
            </div>
          )}
          {side === "remote" && !companionConnecting && companionError && (
            <div className="tf-state error">
              <span>{companionError}</span>
              <button className="btn tiny secondary" onClick={() => setCompanionRetry((value) => value + 1)}>
                <RefreshCw size={13} /> 重试
              </button>
            </div>
          )}
          {side === "remote" && !companionConnecting && !companionError && !remoteReady && (
            <div className="tf-state"><span>SSH 连接就绪后自动加载远端目录</span></div>
          )}
          {creating === side && (
            <div className="tf-create">
              <input value={createValue} autoFocus aria-label={createDir ? "目录名" : "文件名"}
                onChange={(e) => setCreateValue(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Enter") void confirmCreate(); if (e.key === "Escape") setCreating(null); }}
                onBlur={() => void confirmCreate()}
              />
            </div>
          )}
          {renderRows(side)}
        </div>
      </div>
    );
  };

  return (
    <div className="tf-root">
      <PanelGroup direction="horizontal" className="tf-split">
        <Panel defaultSize={50} minSize={22} className="tf-col-panel">
          {renderColumn("local")}
        </Panel>
        {/* 命中区不外扩：分隔槽本身 6px，光标进入槽内才变成列宽箭头，和看到的那条线对齐 */}
        <PanelResizeHandle className="resize-handle vertical tf-col-resize" hitAreaMargins={{ fine: 0, coarse: 8 }}>
          <div className="resize-line" />
        </PanelResizeHandle>
        <Panel defaultSize={50} minSize={22} className="tf-col-panel">
          {renderColumn("remote")}
        </Panel>
      </PanelGroup>

      {localRetryLabel && (
        <div className="tf-retry-bar">
          <span className="tf-retry-text">本地文件访问受限，授权后可重新执行刚才的操作</span>
          <button
            type="button"
            className="tf-retry-btn"
            title={localRetryLabel}
            disabled={busy}
            onClick={() => void retryLocalAccess()}
          >
            <RefreshCw size={11} /> 重试授权
          </button>
        </div>
      )}

      {protocolMenu && createPortal(
        <div
          className="tf-proto-menu"
          role="menu"
          style={{ left: protocolMenu.x, top: protocolMenu.y }}
          onClick={(e) => e.stopPropagation()}
        >
          <div className="tf-proto-menu-title">远程文件协议</div>
          {PROTOCOL_OPTIONS.map((option) => (
            <button
              key={option.value}
              type="button"
              role="menuitemradio"
              aria-checked={remoteProtocol === option.value}
              className={`tf-proto-option ${remoteProtocol === option.value ? "on" : ""}`}
              onClick={() => {
                setProtocolMenu(null);
                if (option.value !== remoteProtocol) setRemoteProtocol(option.value);
              }}
            >
              <span className="tf-proto-check">{remoteProtocol === option.value && <Check size={12} />}</span>
              <span>
                <b>{option.label}</b>
                <small>{option.hint}</small>
              </span>
            </button>
          ))}
          <p className="tf-proto-note">FTP/FTPS 连接同一主机，并复用当前 SSH 连接保存的密码。</p>
        </div>,
        document.body,
      )}

      {menu && (
        <div className="tf-context" ref={menuRef} style={{ left: menu.x, top: menu.y }} onClick={(e) => e.stopPropagation()}>
          {menu.item ? (
            <>
              <div className="tf-context-title">{menu.item.name}</div>
              <>
                <button
                  className={`tf-context-item transfer ${menu.side}`}
                  disabled={busy || !remoteReady}
                  title={!remoteReady ? "远端文件连接尚未就绪" : undefined}
                  onClick={() => {
                    const item = menu.item!;
                    const side = menu.side;
                    setMenu(null);
                    if (side === "local") {
                      if (item.type === "dir") void uploadDirectory(item.path, item.name);
                      else void uploadFile(item.path, item.name);
                    } else if (item.type === "dir") {
                      void downloadDirectory(item.path, item.name);
                    } else {
                      void downloadFile(item.path, item.name);
                    }
                  }}
                >
                  {menu.side === "local" ? <ArrowUpFromLine size={14} /> : <ArrowDownToLine size={14} />}
                  {menu.side === "local"
                    ? (menu.item.type === "dir" ? "上传目录到远端" : "上传到远端")
                    : (menu.item.type === "dir" ? "下载目录到本地" : "下载到本地")}
                </button>
                <div className="tf-context-sep" />
              </>
              <button className="tf-context-item" onClick={() => { void copyText(menu.item!.path, "绝对路径"); setMenu(null); }}>
                <Copy size={14} /> 复制绝对路径
              </button>
              <button className="tf-context-item" onClick={() => { void copyText(menu.item!.name, "相对路径"); setMenu(null); }}>
                <Copy size={14} /> 复制相对路径
              </button>
              <div className="tf-context-sep" />
              {menu.side === "remote" && remoteProtocol === "sftp" && menu.item.type === "file" && (
                <button className="tf-context-item" onClick={() => void openInEditor(menu.item!)}>
                  <FileIcon size={14} /> 在编辑器打开
                </button>
              )}
              {menu.side === "remote" && remoteProtocol === "sftp" && (
                <button className="tf-context-item" onClick={locateDir}><Crosshair size={14} /> 定位到所在目录</button>
              )}
              <button className="tf-context-item" onClick={startRename}><Pencil size={14} /> 重命名</button>
              <button className="tf-context-item danger" onClick={askDelete}><Trash2 size={14} /> 删除</button>
            </>
          ) : (
            <>
              <div className="tf-context-title">{menu.side === "local" ? "本地目录" : "远程目录"}</div>
              <button className="tf-context-item" disabled={menu.side === "remote" && !remoteReady} onClick={() => { if (menu.side === "remote" && !remoteReady) return; setCreating(menu.side); setCreateDir(false); setCreateValue(""); setMenu(null); }}>
                <FilePlus2 size={14} /> 新建文件
              </button>
              <button className="tf-context-item" disabled={menu.side === "remote" && !remoteReady} onClick={() => { if (menu.side === "remote" && !remoteReady) return; setCreating(menu.side); setCreateDir(true); setCreateValue(""); setMenu(null); }}>
                <FolderOpen size={14} /> 新建目录
              </button>
              <button className="tf-context-item" onClick={() => { void copyText(cwdOf(menu.side), "路径"); setMenu(null); }}>
                <FolderOpen size={14} /> 复制当前路径
              </button>
            </>
          )}
        </div>
      )}

      {pendingRename ? (
        <FileConfirmationDialog
          key={`rename-${pendingRename.to}`}
          id="tf-rename-overwrite-title"
          title="覆盖重命名目标"
          confirmLabel="确认覆盖并重命名"
          onClose={() => setPendingRename(null)}
          onConfirm={() => { void performRename(pendingRename, true); }}
        >
          <p className="confirm-text">目标已经存在，是否用 <b>{pendingRename.item.name}</b> 覆盖它？</p>
          <p className="confirm-hint">{pendingRename.item.path} → {pendingRename.to}</p>
        </FileConfirmationDialog>
      ) : pendingDelete ? (
        <FileConfirmationDialog
          key={`delete-${pendingDelete.item.path}`}
          id="tf-delete-title"
          title={`删除${pendingDelete.item.type === "dir" ? "目录" : "文件"}`}
          confirmLabel="删除"
          onClose={() => setPendingDelete(null)}
          onConfirm={() => { void runDelete(); }}
        >
          <p className="confirm-text">
            确定删除{pendingDelete.side === "remote" ? "远端" : "本地"}的 <b>{pendingDelete.item.name}</b> 吗？
          </p>
          <p className="confirm-hint">{pendingDelete.item.path}</p>
          {pendingDelete.item.type === "dir" && (
            <p className="confirm-hint">
              <b>
                {pendingDelete.side === "local"
                  ? "本地目录会被递归删除，里面的所有内容无法恢复。"
                  : "远端只能删除空目录；非空目录请先在终端里处理。"}
              </b>
            </p>
          )}
        </FileConfirmationDialog>
      ) : pendingUploads[0] ? (
        <FileConfirmationDialog
          key={`upload-${pendingUploads[0].dest}`}
          id="tf-upload-overwrite-title"
          title="覆盖远端文件"
          confirmLabel="覆盖上传"
          onClose={() => setPendingUploads((queue) => queue.slice(1))}
          onConfirm={() => {
            const request = pendingUploads[0];
            setPendingUploads((queue) => queue.slice(1));
            void performUpload(request, true);
          }}
        >
          <p className="confirm-text">远端文件已存在，是否覆盖？</p>
          <p className="confirm-hint">{pendingUploads[0].dest}</p>
        </FileConfirmationDialog>
      ) : null}
    </div>
  );
}
