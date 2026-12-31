// ===== 连接与会话 =====

export type ConnectionType = "ssh" | "transfer" | "scp" | "local";
export type LocalShell = "powershell" | "cmd";
export type TransferProtocol = "sftp" | "ftp" | "ftps" | "ftps-implicit";
export type ConnectionStatus = "idle" | "connecting" | "connected" | "error" | "closed";
export type AuthType = "password" | "privateKey" | "agent" | "none";

export interface SessionConfig {
  id: string;
  type: ConnectionType;
  name: string;
  host: string;
  port: number;
  username: string;
  /** 所属工作区（侧栏分组，必填） */
  directory: string;
  authMethod: AuthType;
  password?: string;
  /** 仅连接时临时传给后端：加密私钥的口令，绝不写入 localStorage */
  keyPassphrase?: string;
  privateKeyPath?: string;
  /** 仅连接时临时传给后端：凭据库中对应的原始连接 id（标签运行时 id 不带这个字段落盘） */
  secretId?: string;
  /** 仅连接时临时传给后端：用户已确认信任该主机的首个主机密钥 */
  trustNewHostKey?: boolean;
  /** 仅连接时临时传给后端：用户已确认「该主机指纹变了，替换旧记录」 */
  trustChangedHostKey?: boolean;
  protocol?: TransferProtocol;
  /** 仅 type=local：启动本机 PowerShell 或 CMD */
  localShell?: LocalShell;
  /** 侧栏 / 标签页的圆点颜色，用来区分不同环境或用途 */
  color?: string;
  createdAt: number;
}

export interface Workspace {
  runtimeId: string;
  session: SessionConfig;
  status: ConnectionStatus;
  statusMessage?: string;
  filesOpen: boolean;
}

/** 一次文件传输的方向：上传 = 本地 → 远端，下载 = 远端 → 本地 */
export type TransferDirection = "upload" | "download";
export type TransferStatus = "running" | "done" | "error";

/** 右侧传输列表中的一条运行期记录（不落盘，应用重启后清空） */
export interface TransferRecord {
  id: string;
  direction: TransferDirection;
  name: string;
  /** 远端主机名，用于区分不同连接的传输 */
  host: string;
  source: string;
  destination: string;
  size?: number;
  status: TransferStatus;
  error?: string;
  startedAt: number;
  finishedAt?: number;
}

/** 一个视图窗格：持有若干标签及当前激活的标签（VS Code editor group 风格） */
export interface TabPane {
  tabs: string[];
  activeTab: string | null;
}

// ===== 布局 / 提示 =====

export interface LayoutState {
  leftCollapsed: boolean;
  rightCollapsed: boolean;
}

/** 编辑器内可自定义的快捷键动作 */
export type EditorShortcutId =
  | "find" | "gotoLine" | "findNext" | "selectNext"
  | "findPrev" | "undo" | "redo" | "selectAll"
  | "toggleComment" | "deleteLine" | "indent" | "outdent";

/** 编辑器快捷键的展示顺序与名称 */
export const EDITOR_SHORTCUTS: { id: EditorShortcutId; label: string }[] = [
  { id: "find", label: "查找" },
  { id: "gotoLine", label: "跳转到行" },
  { id: "findNext", label: "查找下一个" },
  { id: "selectNext", label: "选择下一个匹配项" },
  { id: "findPrev", label: "查找上一个" },
  { id: "undo", label: "撤销" },
  { id: "redo", label: "重做" },
  { id: "selectAll", label: "全选" },
  { id: "toggleComment", label: "切换注释" },
  { id: "deleteLine", label: "删除当前行" },
  { id: "indent", label: "缩进或插入 Tab" },
  { id: "outdent", label: "反向缩进" },
];

export const DEFAULT_EDITOR_SHORTCUTS: Record<EditorShortcutId, string> = {
  find: "Ctrl+F",
  gotoLine: "Ctrl+G",
  findNext: "F3",
  selectNext: "Ctrl+D",
  findPrev: "Shift+F3",
  undo: "Ctrl+Z",
  redo: "Ctrl+Y",
  selectAll: "Ctrl+A",
  toggleComment: "Ctrl+/",
  deleteLine: "Ctrl+Shift+K",
  indent: "Tab",
  outdent: "Shift+Tab",
};

/** 鼠标与快捷键偏好 */
export interface Preferences {
  /** 文件列表右键行为 */
  rightClick: "menu" | "copyPath";
  /** 终端右键直接粘贴 */
  terminalRightPaste: boolean;
  /** 断线自动重连 */
  terminalAutoReconnect: boolean;
  /** 选中终端文本自动复制 */
  terminalCopyOnSelect: boolean;
  /** 鼠标中键行为 */
  terminalMiddleClick: "none" | "paste";
  /** 允许从系统剪贴板读取并粘贴（所有粘贴方式统一接管） */
  terminalCtrlVPaste: boolean;
  /** 终端 cd 切换目录时，文件面板远端目录跟随跳转 */
  terminalFollowCd: boolean;
  /** 文件面板与编辑器是否显示以点开头的隐藏文件和目录 */
  showHiddenFiles: boolean;
  /** 最大缓存行数 */
  terminalScrollback: number;
  /** 终端字体 font-family（空串=内置等宽字体栈） */
  terminalFont: string;
  /** 终端字号 px */
  terminalFontSize: number;
  /** 编辑器字号 */
  editorFontSize: number;
  /** 编辑器 Tab 缩进空格数 */
  editorTabSize: number;
  /** 编辑器自动换行 */
  editorWordWrap: boolean;
  /** 本地草稿保存目录（空串=应用默认私有目录 drafts） */
  draftDir: string;
  /** 编辑器内快捷键（可在设置里逐项修改） */
  editorShortcuts: Record<EditorShortcutId, string>;
  /** 搜索命令 */
  search: string;
  /** 新建连接 */
  newConnection: string;
  /** 关闭标签 */
  closeTab: string;
  /** 点击窗口关闭按钮时的行为：每次询问 / 退出程序 / 隐藏到后台 */
  closeAction: "ask" | "quit" | "tray";
  /** 最多可分屏的窗格数量 */
  maxPanes: 2 | 3 | 4;
  /** 是否显示顶栏品牌文字（关闭即隐藏字样） */
  brandVisible: boolean;
  /** 品牌文字内容 */
  brandText: string;
  /** 品牌字体 font-family（空串=跟随系统 UI 字体） */
  brandFont: string;
  /** 品牌字号 px */
  brandFontSize: number;
  /** 品牌字重 */
  brandWeight: 400 | 500 | 600 | 700 | 800;
  /** 品牌文字颜色（空串=跟随主题文字色） */
  brandColor: string;
  /** 品牌字间距 px */
  brandSpacing: number;
}

export const DEFAULT_PREFERENCES: Preferences = {
  rightClick: "menu",
  terminalRightPaste: true,
  terminalAutoReconnect: true,
  terminalCopyOnSelect: false,
  terminalMiddleClick: "none",
  terminalCtrlVPaste: true,
  terminalFollowCd: true,
  showHiddenFiles: false,
  terminalScrollback: 3000,
  terminalFont: "",
  terminalFontSize: 12.5,
  editorFontSize: 12,
  editorTabSize: 2,
  editorWordWrap: true,
  draftDir: "",
  editorShortcuts: { ...DEFAULT_EDITOR_SHORTCUTS },
  search: "Ctrl+K",
  newConnection: "Ctrl+N",
  closeTab: "Ctrl+W",
  closeAction: "ask",
  maxPanes: 4,
  brandVisible: true,
  brandText: "MSSH",
  brandFont: "",
  brandFontSize: 13,
  brandWeight: 700,
  brandColor: "",
  brandSpacing: 0.3,
};

export interface Toast {
  id: number;
  message: string;
  kind: "info" | "success" | "error";
}

// ===== 命令仓库 =====

export interface SavedCommand {
  id: string;
  name: string;
  command: string;
  group: string;
  description?: string;
}

// ===== 编辑器 / 远程文件 =====

export interface EditorFile {
  id: string;
  name: string;
  language: string;
  content: string;
}

export interface RemoteFileEntry {
  name: string;
  size: string;
  modified: string;
  type: "dir" | "file";
  path?: string;
  content?: string;
}

/** sftp_read 返回：base64 字节 + 是否文本文件 */
export interface FileContent {
  path: string;
  contentBase64: string;
  isText: boolean;
  size: number;
}

// ===== 监控 =====

export interface ProcessEntry {
  pid: number;
  user: string;
  cpu: number;
  mem: number;
  command: string;
}

export interface NetConnection {
  proto: string;
  local: string;
  remote: string;
  state: string;
}

export interface FilesystemEntry {
  mount: string;
  used: number;
  total: number;
}

/** 真实 GPU 信息（后端 nvidia-smi 采集）；采集不到时为 null */
export interface GpuInfo {
  name: string;
  utilization: number;
  memUsed: number;
  memTotal: number;
  temperature: number | null;
  power: number | null;
}

export interface MonitorSnapshot {
  sessionId: string;
  uptime: string;
  load: [number, number, number];
  cpu: number;
  cpuCores: number;
  memUsed: number;
  memTotal: number;
  memApp: number;
  memCache: number;
  swapUsed: number;
  swapTotal: number;
  filesystems: FilesystemEntry[];
  gpu: GpuInfo | null;
  diskRead: number;
  diskWrite: number;
  netIn: number;
  netOut: number;
  processes: ProcessEntry[];
  connections: NetConnection[];
  history: number[];
  netHistory: number[];
}

/** 进程结束监控项（后端 process_watch 模块推送） */
export interface ProcessWatchStatus {
  id: string;
  sessionId: string;
  pid: number;
  label: string;
  /** watching / finished / error */
  state: string;
  detail: string | null;
}

export type ProcessWatchEvent =
  | { type: "update"; watch: ProcessWatchStatus }
  | { type: "finished"; watch: ProcessWatchStatus; notified: boolean; foreground: boolean };

// ===== 驱动事件 =====

export interface SshEventHandlers {
  onData: (sessionId: string, data: string) => void;
  onStatus: (sessionId: string, status: ConnectionStatus, message?: string) => void;
  onClosed: (sessionId: string) => void;
  /** 写入失败（会话已失效）：后端拒绝写入时触发，界面据此提示并自动重连 */
  onWriteError?: (sessionId: string, error: string) => void;
}

/** 驱动适配层统一接口：Mock 与 Tauri 实现同一契约。 */
export interface Driver {
  readonly kind: "mock" | "tauri";
  connect(config: SessionConfig, handlers: SshEventHandlers): Promise<void>;
  /** 真实测试连接：建连 + 认证后立即断开，返回可读结果 */
  testConnection(config: SessionConfig): Promise<string>;
  write(sessionId: string, data: string): void;
  resize(sessionId: string, cols: number, rows: number): void;
  disconnect(sessionId: string): Promise<void>;
  connectionGeneration?(sessionId: string): number;

  // ===== SFTP 文件传输 =====
  /** 把远端路径解析为服务器真实绝对路径（不存在会报错） */
  sftpCanonicalize(sessionId: string, path: string, generation?: number): Promise<string>;
  sftpList(sessionId: string, path: string, generation?: number): Promise<RemoteFileEntry[]>;
  sftpRead(sessionId: string, path: string, generation?: number): Promise<FileContent>;
  sftpReadTransfer(sessionId: string, path: string, generation?: number): Promise<FileContent>;
  /** data 为原始字节的 base64 编码（用 btoa/atob 处理） */
  sftpWrite(sessionId: string, path: string, dataBase64: string, generation?: number): Promise<number>;
  sftpWriteNew(sessionId: string, path: string, dataBase64: string, generation?: number): Promise<number>;
  sftpRename(sessionId: string, from: string, to: string, generation?: number, overwrite?: boolean): Promise<void>;
  sftpRemove(sessionId: string, path: string, isDir: boolean, generation?: number): Promise<void>;
  sftpCreate(sessionId: string, path: string, isDir: boolean, generation?: number): Promise<void>;
  /** 在既有 SSH 会话上派生同一主机的 FTP/FTPS 文件会话，返回远端操作使用的会话 id。 */
  ftpConnectCompanion(sshSessionId: string, protocol: TransferProtocol): Promise<string>;
  /** 关闭由该 SSH 会话派生的 FTP/FTPS 辅助会话（没有时无操作）。 */
  ftpDisconnectCompanion(sshSessionId: string): Promise<void>;

  // ===== 本地文件系统 =====
  fsHome(): Promise<string>;
  /** 当前用户桌面目录（本地文件面板默认落点，动态解析而非硬编码） */
  fsDesktop(): Promise<string>;
  /** Clear a session-local denial only after an explicit user retry. */
  fsClearLocalDenial(path: string, operation?: "浏览" | "读取" | "写入" | "重命名" | "删除"): Promise<void>;
  fsExists(path: string): Promise<boolean>;
  fsList(path: string): Promise<RemoteFileEntry[]>;
  fsRead(path: string): Promise<FileContent>;
  fsValidateUpload(name: string, dataBase64: string): Promise<void>;
  fsWrite(path: string, data: string): Promise<number>;
  /** Atomic create-new local write; rejects an existing path instead of replacing it. */
  fsWriteNew(path: string, data: string): Promise<number>;
  fsRename(from: string, to: string, overwrite?: boolean): Promise<void>;
  fsRemove(path: string, isDir: boolean): Promise<void>;
  fsCreate(path: string, isDir: boolean): Promise<void>;

  // ===== 本地草稿持久化（应用私有目录，无需文件授权） =====
  draftDirDefault(): Promise<string>;
  draftLoad(dir: string): Promise<EditorFile[]>;
  draftSave(dir: string, files: EditorFile[]): Promise<void>;
  /** 弹系统文件夹选择器；用户取消返回 null。current 仅作默认定位目录 */
  draftPickDir(current: string): Promise<string | null>;

  // ===== 资源监控 =====
  collectMonitor(sessionId: string, generation?: number): Promise<MonitorSnapshot>;

  // ===== 进程结束监控 =====
  /** pid 传字符串由后端严格校验；返回监控 id */
  processWatchAdd(sessionId: string, generation: number, pid: string, label: string): Promise<string>;
  processWatchRemove(id: string): Promise<void>;
  processWatchList(): Promise<ProcessWatchStatus[]>;
  /** 订阅后端状态更新与结束事件，返回取消订阅函数 */
  processWatchSubscribe(listener: (event: ProcessWatchEvent) => void): () => void;

  // ===== 凭据（密码不落 localStorage）=====
  /** 把密码交给系统加密存储（Windows DPAPI），只在当前用户下可解密 */
  /** 保存密码，并把密码与该连接的 host/port/username 绑定（后端连接时会校验） */
  secretSet(id: string, password: string, host: string, port: number, username: string): Promise<void>;
  /** 是否保存过密码（只回布尔值，明文不回传前端） */
  secretHas(id: string): Promise<boolean>;
  /** 删除该连接保存的密码 */
  secretRemove(id: string): Promise<void>;
  /** 保存加密私钥口令（同样经系统加密存储，并与连接绑定） */
  keyPassphraseSet(id: string, passphrase: string, host: string, port: number, username: string): Promise<void>;
  keyPassphraseHas(id: string): Promise<boolean>;
  keyPassphraseRemove(id: string): Promise<void>;
}
