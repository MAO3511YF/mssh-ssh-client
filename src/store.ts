import { create } from "zustand";
import { driver } from "./drivers";
import {
  appendSessionLog, clearRemoteCwd, configureRemoteCwd, consumeRemoteOutput,
  ensureRemoteHome, monitorRegistry, noteRemoteCommand, sessionLog, terminalRegistry,
} from "./runtime";
import { Monitor } from "./monitor";
import type {
  ConnectionStatus,
  EditorFile,
  EditorShortcutId,
  LayoutState,
  RemoteFileEntry,
  SavedCommand,
  SessionConfig,
  TabPane,
  Toast,
  TransferRecord,
  Workspace,
  Preferences,
} from "./types";
import { DEFAULT_EDITOR_SHORTCUTS, DEFAULT_PREFERENCES } from "./types";
import { DEFAULT_COMMANDS } from "./constants";
import { mergeDraftFiles } from "./drafts";
import { isTransferProtocol } from "./protocols";

const SESSIONS_KEY = "mssh.v2.sessions";
const FOLDERS_KEY = "mssh.v2.folders";
const COMMANDS_KEY = "mssh.v2.commands";
const REMOTE_KEY = "mssh.v2.remote";
const LEGACY_HISTORY_KEY = "mssh.v2.history";
const LEGACY_EDITOR_FILES_KEY = "mssh.v2.editorFiles";
// 布局开关沿用 v3 key 以保留用户已有的右侧面板状态；
// 左侧宽度现在可拖拽调宽但不可折叠，实际尺寸由 PanelGroup 的 mssh.layout.v4 自动保存
const LAYOUT_KEY = "mssh.v3.layout";
const PREFS_KEY = "mssh.v2.preferences";
const RECONNECT_MIGRATION_KEY = "mssh.v2.reconnectMigrated";

/** 草稿磁盘写入防抖句柄（模块级，避免随 store 状态重建） */
const draftPersistTimer: { current: number | null } = { current: null };
/** 草稿目录切换序号：快速连续切换时，只让最后一次异步迁移落盘 */
let draftDirSwitchSeq = 0;

const NUMERIC_PREFERENCE_BOUNDS: Partial<Record<keyof Preferences, {
  min: number; max: number; step?: number; allowed?: readonly number[];
}>> = {
  terminalScrollback: { min: 100, max: 20_000 },
  terminalFontSize: { min: 9, max: 28, step: 0.5 },
  editorFontSize: { min: 10, max: 22 },
  editorTabSize: { min: 2, max: 4, allowed: [2, 4] },
  brandFontSize: { min: 10, max: 40 },
  brandSpacing: { min: -2, max: 10, step: 0.5 },
};

/** Validate persisted or renderer-supplied numeric preferences against Settings. */
export function normalizeNumericPreference(key: keyof Preferences, value: unknown): number | undefined {
  const bounds = NUMERIC_PREFERENCE_BOUNDS[key];
  if (!bounds || typeof value !== "number" || !Number.isFinite(value)) return undefined;
  if (bounds.allowed) return bounds.allowed.includes(value) ? value : undefined;
  const clamped = Math.max(bounds.min, Math.min(bounds.max, value));
  const stepped = bounds.step
    ? Math.round((clamped - bounds.min) / bounds.step) * bounds.step + bounds.min
    : clamped;
  return Number(stepped.toFixed(4));
}

/**
 * 主动关闭 / 应用退出的会话标记。
 *
 * 后端在「用户主动断开」时同样会发 ssh://closed（mock 驱动一致），
 * 前端若不加区分，就会把用户自己关掉的连接当成意外掉线，
 * 弹出「连接已断开，正在重新连接…」——用户刚关标签又被提示重连，纯属噪音。
 * 这里记录"这次断开是我自己要求的"，让 closed / 写入失败回调直接忽略。
 */
const closingSessions = new Set<string>();
const sessionCancels = new Map<string, () => void>();
let appShuttingDown = false;
/** 打开工作区用的自增序号，保证同一毫秒内多次打开也得到唯一的 runtimeId */
let openSeq = 0;
/** 传输记录自增序号，配合时间戳生成运行期唯一 id */
let transferSeq = 0;

/** 该会话的掉线事件是否应被忽略（主动关闭或应用正在退出） */
function isIntentionalClose(runtimeId: string): boolean {
  return appShuttingDown || closingSessions.has(runtimeId);
}

function load<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    if (!raw || raw.length > 1024 * 1024) return fallback;
    const value: unknown = JSON.parse(raw);
    if (Array.isArray(fallback) && !Array.isArray(value)) return fallback;
    if (fallback && typeof fallback === "object" && !Array.isArray(fallback)
      && (!value || typeof value !== "object" || Array.isArray(value))) return fallback;
    return value as T;
  } catch {
    return fallback;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function isSessionConfig(value: unknown): value is SessionConfig {
  if (!isRecord(value)) return false;
  const stringFields = ["id", "name", "host", "username", "directory", "authMethod"] as const;
  if (stringFields.some((key) => typeof value[key] !== "string")) return false;
  const id = value.id as string;
  const host = value.host as string;
  if (!id || id.length > 256 || !host || host.length > 253) return false;
  const type = value.type as string;
  if (!["ssh", "transfer", "scp", "local"].includes(type)) return false;
  if (!Number.isInteger(value.port) || (value.port as number) < (type === "local" ? 0 : 1) || (value.port as number) > 65535) return false;
  if (!["password", "privateKey", "agent", "none"].includes(value.authMethod as string)) return false;
  if (typeof value.createdAt !== "number" || !Number.isFinite(value.createdAt)) return false;
  const optionalStrings = ["password", "keyPassphrase", "secretId", "privateKeyPath", "color", "localShell"] as const;
  if (optionalStrings.some((key) => value[key] !== undefined && typeof value[key] !== "string")) return false;
  if (value.localShell !== undefined && !["powershell", "cmd"].includes(value.localShell as string)) return false;
  const optionalNumbers = ["clientGeneration"] as const;
  if (optionalNumbers.some((key) => value[key] !== undefined
    && (typeof value[key] !== "number" || !Number.isInteger(value[key]) || (value[key] as number) < 0))) return false;
  if (value.protocol !== undefined && !isTransferProtocol(value.protocol)) return false;
  return true;
}

function loadCommands(): SavedCommand[] {
  const value = load<unknown>(COMMANDS_KEY, []);
  if (!Array.isArray(value)) return DEFAULT_COMMANDS;
  return value.filter((entry): entry is SavedCommand => isRecord(entry)
    && typeof entry.id === "string" && typeof entry.name === "string"
    && typeof entry.command === "string" && typeof entry.group === "string"
    && (entry.description === undefined || typeof entry.description === "string")).slice(0, 1000);
}

function loadRemoteFiles(): Record<string, RemoteFileEntry[]> {
  const value = load<unknown>(REMOTE_KEY, {});
  if (!isRecord(value)) return {};
  const result: Record<string, RemoteFileEntry[]> = Object.create(null) as Record<string, RemoteFileEntry[]>;
  let count = 0;
  let scrubbed = false;
  for (const [host, entries] of Object.entries(value)) {
    if (!Array.isArray(entries)) continue;
    const valid = entries.filter((entry): entry is RemoteFileEntry => isRecord(entry)
      && typeof entry.name === "string" && typeof entry.size === "string"
      && typeof entry.modified === "string" && (entry.type === "dir" || entry.type === "file")
      && (entry.path === undefined || typeof entry.path === "string")
      && (entry.content === undefined || typeof entry.content === "string"));
    count += valid.length;
    if (count > 10_000) break;
    if (valid.some((entry) => entry.content !== undefined)) scrubbed = true;
    result[host] = valid.map(({ content: _content, ...entry }) => entry);
  }
  if (scrubbed) save(REMOTE_KEY, result);
  return result;
}

function loadLayout(): LayoutState {
  const value = load<unknown>(LAYOUT_KEY, {});
  return isRecord(value)
    ? { leftCollapsed: value.leftCollapsed === true, rightCollapsed: value.rightCollapsed === true }
    : { leftCollapsed: false, rightCollapsed: true };
}

function loadPreferences(): Preferences {
  const value = load<unknown>(PREFS_KEY, {});
  if (!isRecord(value)) return { ...DEFAULT_PREFERENCES, editorShortcuts: { ...DEFAULT_EDITOR_SHORTCUTS } };
  const merged = { ...DEFAULT_PREFERENCES, editorShortcuts: { ...DEFAULT_EDITOR_SHORTCUTS } };
  const enums: Partial<Record<keyof Preferences, readonly unknown[]>> = {
    rightClick: ["menu", "copyPath"],
    terminalMiddleClick: ["none", "paste"],
    closeAction: ["ask", "quit", "tray"],
    maxPanes: [2, 3, 4],
    brandWeight: [400, 500, 600, 700, 800],
  };
  for (const key of Object.keys(DEFAULT_PREFERENCES) as (keyof Preferences)[]) {
    if (key === "editorShortcuts") continue;
    const candidate = value[key];
    if (candidate === undefined) continue;
    if (enums[key]?.includes(candidate)) {
      (merged as Record<keyof Preferences, unknown>)[key] = candidate;
    } else if (!enums[key] && typeof candidate === typeof DEFAULT_PREFERENCES[key]) {
      if (typeof candidate === "number") {
        const normalized = normalizeNumericPreference(key, candidate);
        if (normalized === undefined) continue;
        (merged as Record<keyof Preferences, unknown>)[key] = normalized;
        continue;
      }
      if (typeof candidate === "string" && candidate.length > 512) continue;
      (merged as Record<keyof Preferences, unknown>)[key] = candidate;
    }
  }
  if (isRecord(value.editorShortcuts)) {
    for (const key of Object.keys(DEFAULT_EDITOR_SHORTCUTS) as EditorShortcutId[]) {
      const shortcut = value.editorShortcuts[key];
      if (typeof shortcut === "string" && shortcut.length <= 128) merged.editorShortcuts[key] = shortcut;
    }
  }
  if (!localStorage.getItem(RECONNECT_MIGRATION_KEY)) {
    merged.terminalAutoReconnect = true;
    save(PREFS_KEY, merged);
    localStorage.setItem(RECONNECT_MIGRATION_KEY, "1");
  }
  return merged;
}
function save(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* ignore quota */
  }
}

// 命令与未保存草稿可能含凭据，只留在内存，并清除旧版本已写入的明文副本。
try {
  localStorage.removeItem(LEGACY_HISTORY_KEY);
  localStorage.removeItem(LEGACY_EDITOR_FILES_KEY);
} catch { /* storage unavailable */ }

/**
 * 保存连接列表。
 *
 * 密码绝不写进 localStorage（那会以明文落在 WebView2 的 leveldb 里）：
 * 带密码的条目先交给系统加密存储（Windows DPAPI），再从落盘副本里剥掉。
 * 连接时由 Rust 后端自行从凭据库取回，明文不再经过前端。
 */
function persistSessions(
  sessions: SessionConfig[],
  onSecretError?: (message: string, name?: string) => void,
): SessionConfig[] {
  const stripped = sessions.map((s) => {
    if (s.password) {
      void driver.secretSet(s.id, s.password, s.host, s.port, s.username).catch((e) => {
        // 加密失败 = 密码没有落到凭据库：本次连接不受影响，但下次取不到密码。
        // 必须明确告知用户，否则"以为记住了、下次却要重输"会像随机故障。
        onSecretError?.(
          `连接「${s.name}」的密码未能加密保存：${String(e)}。本次可用，下次需重新输入。`,
          s.name,
        );
      });
    }
    if (s.keyPassphrase && s.authMethod === "privateKey") {
      void driver.keyPassphraseSet(s.id, s.keyPassphrase, s.host, s.port, s.username).catch((e) => {
        onSecretError?.(
          `连接「${s.name}」的私钥口令未能加密保存：${String(e)}。本次可用，下次需重新输入。`,
          s.name,
        );
      });
    }
    const {
      password: _plaintext,
      keyPassphrase: _keyPlaintext,
      secretId: _secretId,
      trustNewHostKey: _trustNewHostKey,
      trustChangedHostKey: _trustChangedHostKey,
      ...rest
    } = s;
    return rest;
  });
  save(SESSIONS_KEY, stripped);
  return stripped;
}

/**
 * 升级迁移期的加密失败暂存。
 * initialSessions() 在 store 创建前运行，拿不到 showToast；而 secretSet 是异步的，
 * 失败回调往往在 store 建好之后才触发，所以先入队，再由 store 注册 flush 钩子统一提示。
 */
const pendingMigrationNames: string[] = [];
let flushMigrationErrors: (() => void) | null = null;

function queueMigrationError(_message: string, name?: string) {
  pendingMigrationNames.push(name ?? "未知连接");
  // 全量重发：Toast 是单条覆盖式，后一次提示始终包含所有失败连接。
  flushMigrationErrors?.();
}

interface HostKeyPrompt {
  id: string;
  runtimeId: string;
  name: string;
  host: string;
  port: number;
  fingerprint: string;
  kind: "new" | "changed";
}

interface AppConfirmPrompt {
  id: string;
  kind: string;
  title: string;
  message: string;
  detail?: string;
  hint?: string;
  tone: "info" | "warning";
  confirmLabel: string;
  cancelLabel: string;
}

interface AppState {
  sessions: SessionConfig[];
  workspaces: Workspace[];
  activeId: string | null;
  /** 视图窗格（1 或 2 个），每个窗格持有标签页 */
  panes: TabPane[];
  focusedPane: number;
  layout: LayoutState;
  preferences: Preferences;
  setPreference: <K extends keyof Preferences>(key: K, value: Preferences[K]) => void;
  folders: string[];
  commands: SavedCommand[];
  editorFiles: EditorFile[];
  remoteFiles: Record<string, RemoteFileEntry[]>;
  /** 本次运行期间的上传 / 下载记录，供右侧传输列表分类查看 */
  transfers: TransferRecord[];
  /** 开始一次传输：返回记录 id，并把“进行中”条目插到最前 */
  beginTransfer: (input: {
    direction: TransferRecord["direction"];
    name: string;
    host: string;
    source: string;
    destination: string;
    size?: number;
  }) => string;
  /** 结束一次传输：写入成功 / 失败状态、错误原因与实际大小 */
  finishTransfer: (id: string, status: TransferRecord["status"], details?: { error?: string; size?: number }) => void;
  /** 清空已结束的记录，进行中的任务保留 */
  clearTransfers: () => void;
  /** 前台完成的进程监控数量：直接显示在顶栏进程监控按钮的数字角标上 */
  processCompletedCount: number;
  /** 前台收到一次进程正常结束事件时累加角标 */
  incrementProcessCompleted: () => void;
  /** 用户打开进程监控窗口后清除未读数字角标 */
  clearProcessCompleted: () => void;
  commandHistory: string[];
  globalDraft: string;
  toast: Toast | null;
  seq: number;
  /** 当前显示的应用内主机指纹确认框（null 表示没有待确认的主机） */
  hostKeyPrompt: HostKeyPrompt | null;
  /** 同时有多台新主机等待确认时排队，逐个显示 */
  hostKeyQueue: HostKeyPrompt[];
  /** 后端握手请求用户核对指纹（由事件桥接写入） */
  presentHostKeyPrompt: (prompt: HostKeyPrompt) => void;
  /** 后端撤销某条确认（超时 / 连接被取消） */
  removeHostKeyPrompt: (promptId: string) => void;
  /** 用户在应用内弹窗点击「信任并连接」 */
  confirmHostKey: (promptId?: string) => void;
  /** 用户在应用内弹窗点击「取消」 */
  dismissHostKey: (promptId?: string) => void;
  /** 应用内统一授权确认框（本地文件访问 / SSH 凭据使用） */
  appConfirmPrompt: AppConfirmPrompt | null;
  appConfirmQueue: AppConfirmPrompt[];
  presentAppConfirm: (prompt: AppConfirmPrompt) => void;
  removeAppConfirm: (promptId: string) => void;
  confirmAppPrompt: (promptId?: string) => void;
  dismissAppPrompt: (promptId?: string) => void;
  // 会话
  upsertSession: (config: SessionConfig) => void;
  deleteSession: (id: string) => void;
  renameSession: (id: string, name: string) => void;

  // 工作区
  /**
   * 打开一个连接。
   * 默认行为（点侧栏）是「已打开就聚焦」；`newSession: true` 时忽略已有标签，
   * 用同一个连接配置再建一个独立会话——同一台服务器开多个终端时互不影响。
   */
  openWorkspace: (config: SessionConfig, options?: { newSession?: boolean }) => void;
  closeWorkspace: (runtimeId: string) => Promise<void>;
  focusWorkspace: (runtimeId: string) => void;
  setStatus: (runtimeId: string, status: ConnectionStatus, message?: string) => void;
  toggleFiles: (runtimeId: string) => void;

  // 标签页 / 分屏
  setFocusedPane: (index: number) => void;
  splitWorkspace: (runtimeId: string) => void;
  /** 收起某个分屏：把该窗格里的标签并回相邻窗格（连接保持不断开） */
  unsplitPane: (paneIndex: number) => void;
  /** 按当前「最大分屏数量」把多余窗格并回，保持布局合法 */
  clampPanes: () => void;
  mergePanes: () => void;
  moveTabToPane: (runtimeId: string, paneIndex: number) => void;
  reorderTab: (runtimeId: string, paneIndex: number, toIndex: number) => void;

  // 布局
  toggleLeft: () => void;
  toggleRight: () => void;
  setLeftCollapsed: (v: boolean) => void;
  setRightCollapsed: (v: boolean) => void;

  // 文件夹
  addFolder: (name: string) => void;
  renameFolder: (oldName: string, newName: string) => void;
  /** 删除工作区目录；若该目录含连接，把连接迁移到 mergeTo（空则迁移到默认工作区） */
  deleteFolder: (name: string, mergeTo?: string) => void;
  // 命令仓库
  upsertCommand: (cmd: SavedCommand) => void;
  deleteCommand: (id: string) => void;
  // 编辑器
  upsertEditorFile: (file: EditorFile) => void;
  deleteEditorFile: (id: string) => void;
  /** 从磁盘草稿目录加载草稿（覆盖内存副本）；应用启动时调用一次 */
  hydrateDrafts: () => Promise<void>;
  /** 把当前草稿立即写入磁盘；草稿变更后由 action 自动触发 */
  persistDrafts: () => void;
  /** 草稿保存目录的解析结果（设置页展示真实绝对路径） */
  draftDirResolved: string;
  resolveDraftDir: () => Promise<void>;
  /** 清空远程文件元数据缓存（不删除本地草稿；草稿由草稿目录管理） */
  clearEditorCache: () => void;
  // 远端文件操作（文件面板右键/拖拽）
  addRemoteFile: (host: string, file: RemoteFileEntry) => void;
  renameRemoteFile: (host: string, oldName: string, newName: string) => void;
  deleteRemoteFile: (host: string, name: string) => void;

  // 命令 / 提示
  pushHistory: (command: string) => void;
  /** 清空仅保存在内存中的命令历史（可能含敏感参数） */
  clearHistory: () => void;
  setGlobalDraft: (command: string) => void;
  writeToWorkspace: (runtimeId: string, command: string, options?: { recordHistory?: boolean }) => boolean;
  showToast: (message: string, kind?: Toast["kind"]) => void;
  clearToast: () => void;
}

function initialSessions(): SessionConfig[] {
  const stored = load<unknown>(SESSIONS_KEY, []);
  const sessions = Array.isArray(stored) ? stored : [];
  // builtin-local-* 是旧版侧栏快捷按钮自动写入的 PowerShell / CMD 入口；
  // 现在本地终端只从「新建连接」创建（local-*），历史自动条目一并清掉。
  const kept = sessions.filter((session): session is SessionConfig =>
    isSessionConfig(session)
    && !session.id.startsWith("demo-")
    && !session.id.startsWith("builtin-local-"));
  // 老版本把密码明文写在 localStorage 里：迁移到加密存储并重写落盘副本
  const hasPlaintextPassword = kept.some((s) => s.password || s.keyPassphrase);
  const hasTransientFields = kept.some((s) => s.secretId !== undefined || s.trustNewHostKey !== undefined || s.trustChangedHostKey !== undefined);
  if (kept.length !== sessions.length || hasPlaintextPassword || hasTransientFields) {
    return persistSessions(kept, queueMigrationError);
  }
  return kept.map(({
    password: _plaintext,
    keyPassphrase: _keyPlaintext,
    secretId: _secretId,
    trustNewHostKey: _trustNewHostKey,
    trustChangedHostKey: _trustChangedHostKey,
    ...safe
  }) => safe);
}

/** 1.0.2 及更早版本首次运行会自动写入这六个示例工作区 */
const LEGACY_DEFAULT_FOLDERS = ["常用", "生产环境", "预发布", "开发环境", "测试环境", "监控运维"];

/**
 * 工作区列表：新装用户从零开始，由用户自己新建。
 *
 * 老版本会自动塞入六个示例工作区。若存下来的内容与默认值完全一致（顺序也一致），
 * 说明用户从未增删改过，那只是默认值而非用户自建，这里清掉；
 * 只要用户动过任意一项（改名、新增、删除），就原样保留，不会误删真实数据。
 */
function initialFolders(): string[] {
  const stored = load<unknown>(FOLDERS_KEY, []);
  if (!Array.isArray(stored)) return [];
  const folders = stored.filter((value): value is string => typeof value === "string" && !!value.trim()).slice(0, 1000);
  const untouchedLegacy =
    folders.length === LEGACY_DEFAULT_FOLDERS.length &&
    folders.every((v, i) => v === LEGACY_DEFAULT_FOLDERS[i]);
  if (untouchedLegacy) {
    save(FOLDERS_KEY, []);
    return [];
  }
  return folders;
}

/** 供标签/分屏操作复用的不可变空值，避免 zustand selector 死循环 */
const EMPTY_PANES: TabPane[] = [{ tabs: [], activeTab: null }];
const newPane = (): TabPane => ({ tabs: [], activeTab: null });

/** 建立真实/模拟连接：驱动统一用 runtimeId 作为会话标识，与 terminal / monitor registry 对齐 */
function startSession(
  config: SessionConfig,
  runtimeId: string,
  get: () => AppState,
  set: (partial: Partial<AppState>) => void,
) {
  // 同一 runtimeId 重新建连（关闭后重开、断线重连）时清掉旧的"主动关闭"标记
  sessionCancels.get(runtimeId)?.();
  closingSessions.delete(runtimeId);
  clearRemoteCwd(runtimeId);
  if (config.type === "ssh") configureRemoteCwd(runtimeId, { username: config.username, host: config.host });
  sessionLog.delete(runtimeId);
  terminalRegistry.get(runtimeId)?.clear();
  // 断线事件与写入失败可能几乎同时到达；更关键的是打字时每个字符都会写失败，
  // 若每次都触发重连就会形成"重连风暴"、会话反复重建反而彻底打不了字。
  // 用 reconnecting 标志 + 单个 timer 双重去重：一次故障只重连一次，直到 connected 或明确失败才解锁。
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let reconnecting = false;
  let cancelled = false;
  const cancelReconnect = () => {
    cancelled = true;
    reconnecting = false;
    if (reconnectTimer !== null) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    if (sessionCancels.get(runtimeId) === cancelReconnect) sessionCancels.delete(runtimeId);
  };
  const scheduleReconnect = (message: string, delay: number) => {
    if (cancelled || reconnecting || reconnectTimer !== null) return;
    if (config.type === "local") return;
    // 用户主动关闭或程序正在退出：不重连、不提示
    if (isIntentionalClose(runtimeId)) return;
    if (!get().workspaces.some((w) => w.runtimeId === runtimeId)) return;
    reconnecting = true;
    get().showToast(message, "info");
    get().setStatus(runtimeId, "connecting");
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (cancelled || !get().workspaces.some((w) => w.runtimeId === runtimeId)) { reconnecting = false; return; }
      clearRemoteCwd(runtimeId);
      if (config.type === "ssh") configureRemoteCwd(runtimeId, { username: config.username, host: config.host });
      sessionLog.delete(runtimeId);
      terminalRegistry.get(runtimeId)?.clear();
      // secretId 指向原始连接：后端据此从 DPAPI 凭据库取密码，前端始终拿不到明文
      void driver.connect({ ...config, id: runtimeId, secretId: config.id }, handlers)
        .catch(() => {
          if (cancelled) return;
          reconnecting = false;
          if (get().workspaces.find((w) => w.runtimeId === runtimeId)?.status !== "error") {
            get().setStatus(runtimeId, "error", "重连失败，点击该会话可重试");
          }
        });
    }, delay);
  };

  const handlers = {
    onData: (sid: string, data: string) => {
      if (cancelled || isIntentionalClose(runtimeId)) return;
      consumeRemoteOutput(sid, data);
      appendSessionLog(sid, data);
      terminalRegistry.get(sid)?.write(data);
    },
    onStatus: (sid: string, status: ConnectionStatus, message?: string) => {
      if (cancelled || isIntentionalClose(runtimeId)) return;
      if (status === "connected") {
        // 重连成功：解锁，并取消可能还在排队的重连
        reconnecting = false;
        if (reconnectTimer !== null) { clearTimeout(reconnectTimer); reconnectTimer = null; }
      } else if (status === "error") {
        // 后端连接失败通常仍返回 Ok；必须在这里解锁，否则下一次失败会被永久去重。
        reconnecting = false;
        if (reconnectTimer !== null) { clearTimeout(reconnectTimer); reconnectTimer = null; }
      }
      get().setStatus(sid, status, message);
      if (status === "connected" && config.type === "ssh") void ensureRemoteHome(sid);
    },
    onClosed: () => {
      clearRemoteCwd(runtimeId);
      if (config.type === "local") {
        get().setStatus(runtimeId, "closed");
        return;
      }
      // 主动关闭的会话：后端也会发 closed，这里必须直接忽略，
      // 否则用户关掉标签后还会看到「正在重新连接」的提示。
      if (cancelled || isIntentionalClose(runtimeId)) return;
      if (!get().preferences.terminalAutoReconnect) {
        set({ toast: { id: Date.now(), message: "连接已关闭", kind: "info" } });
        return;
      }
      scheduleReconnect(`连接已断开，正在重新连接「${config.name}」…`, 900);
    },
    // 服务器重启/链路超时后，后端会话被移除，此时打字会因会话不存在而写入失败。
    // 这是"看着连着却无法输入"的直接原因：必须提示并主动重连，而不是静默丢弃。
    onWriteError: (_sid: string, _error: string) => {
      if (cancelled || isIntentionalClose(runtimeId)) return;
      if (config.type === "local") {
        get().setStatus(runtimeId, "closed", "本地终端已退出，双击会话可重新打开");
        return;
      }
      if (!get().preferences.terminalAutoReconnect) {
        get().setStatus(runtimeId, "error", "命令未能送达，连接已断开");
        get().showToast("命令未能送达，连接已断开", "error");
        return;
      }
      scheduleReconnect(`命令未能送达，连接已断开，正在重新连接「${config.name}」…`, 250);
    },
  };
  sessionCancels.set(runtimeId, cancelReconnect);
  void driver.connect(
    {
      ...config,
      id: runtimeId,
      secretId: config.id,
    },
    handlers,
  ).catch(() => {
    if (cancelled || isIntentionalClose(runtimeId)) return;
    reconnecting = false;
    if (get().workspaces.find((w) => w.runtimeId === runtimeId)?.status !== "error") {
      get().setStatus(runtimeId, "error", "连接失败，点击该会话可重试");
    }
  });
  // Monitor 必须复用：面板只按 sessionId 订阅一次，若重连时 dispose+new 一个新实例，
  // 旧订阅不会迁移过去，面板将永远停在"未连接"。实例只在首次创建，会话重连照常 tick 即可。
  if (config.type === "ssh" && !monitorRegistry.has(runtimeId)) {
    monitorRegistry.set(runtimeId, new Monitor(runtimeId));
  }
}


export const useAppStore = create<AppState>((set, get) => ({
  sessions: initialSessions(),
  workspaces: [],
  activeId: null,
  panes: EMPTY_PANES,
  focusedPane: 0,
  layout: loadLayout(),
  // 旧版本把自动重连默认关掉，导致断线后无法再输入（会话已失效但界面看着还连着）。
  // 一次性迁移：仅首次把历史 false 翻成 true，之后用户可在设置里自行开关，不再被覆盖。
  preferences: loadPreferences(),
  setPreference: (key, value) => {
    const numericDefault = DEFAULT_PREFERENCES[key];
    const next = typeof numericDefault === "number"
      ? normalizeNumericPreference(key, value) ?? numericDefault
      : value;
    set((state) => ({ preferences: { ...state.preferences, [key]: next } }));
    // 必须先落库再广播：set 的 updater 里派发事件时新值还没合并进 store，
    // 监听方（终端字体/字号、回滚行数）读到的仍是旧值，表现为"设置改了但界面没变"。
    save(PREFS_KEY, get().preferences);
    window.dispatchEvent(new Event("mssh:prefs-changed"));
    // 草稿目录改动：重新解析真实路径，把当前草稿迁移到新目录，并保留目标目录已有草稿
    if (key === "draftDir") {
      const seq = ++draftDirSwitchSeq;
      void (async () => {
        await get().resolveDraftDir();
        if (seq !== draftDirSwitchSeq) return;
        const target = get().preferences.draftDir;
        let incoming: EditorFile[] = [];
        try {
          const loaded = await driver.draftLoad(target);
          if (Array.isArray(loaded)) incoming = loaded;
        } catch {
          // 目标目录暂无草稿或 drafts.json 不可读：仍然把当前草稿迁过去
        }
        if (seq !== draftDirSwitchSeq) return;
        const merged = mergeDraftFiles(get().editorFiles, incoming);
        set({ editorFiles: merged });
        // 取消尚未触发的旧防抖写，由下面这次立即写统一落盘
        if (draftPersistTimer.current !== null) {
          window.clearTimeout(draftPersistTimer.current);
          draftPersistTimer.current = null;
        }
        try {
          await driver.draftSave(target, merged);
        } catch {
          if (seq === draftDirSwitchSeq) {
            get().showToast("草稿目录写入失败，请检查文件夹权限", "error");
            get().persistDrafts();
          }
        }
      })();
    }
  },
  folders: initialFolders(),
  commands: loadCommands(),
  editorFiles: [],
  draftDirResolved: "",
  remoteFiles: loadRemoteFiles(),
  transfers: [],
  beginTransfer: (input) => {
    const id = `transfer-${Date.now().toString(36)}-${++transferSeq}`;
    const record: TransferRecord = {
      ...input,
      id,
      status: "running",
      startedAt: Date.now(),
    };
    set((state) => ({ transfers: [record, ...state.transfers].slice(0, 200) }));
    return id;
  },
  finishTransfer: (id, status, details) => {
    set((state) => ({
      transfers: state.transfers.map((item) => (
        item.id === id
          ? {
              ...item,
              status,
              error: details?.error,
              size: details?.size ?? item.size,
              finishedAt: Date.now(),
            }
          : item
      )),
    }));
  },
  clearTransfers: () => {
    set((state) => ({ transfers: state.transfers.filter((item) => item.status === "running") }));
  },
  processCompletedCount: 0,
  incrementProcessCompleted: () => {
    set((state) => ({ processCompletedCount: state.processCompletedCount + 1 }));
  },
  clearProcessCompleted: () => {
    set({ processCompletedCount: 0 });
  },
  commandHistory: [],
  globalDraft: "",
  toast: null,
  seq: 0,
  hostKeyPrompt: null,
  hostKeyQueue: [],
  presentHostKeyPrompt: (prompt) => {
    const state = get();
    if (state.hostKeyPrompt?.id === prompt.id || state.hostKeyQueue.some((p) => p.id === prompt.id)) return;
    if (!state.hostKeyPrompt) {
      set({ hostKeyPrompt: prompt });
      return;
    }
    set({ hostKeyQueue: [...state.hostKeyQueue, prompt] });
  },
  removeHostKeyPrompt: (promptId) => {
    const { hostKeyPrompt, hostKeyQueue } = get();
    if (hostKeyPrompt?.id === promptId) {
      const [next, ...rest] = hostKeyQueue;
      set({ hostKeyPrompt: next ?? null, hostKeyQueue: rest });
    } else if (hostKeyQueue.some((p) => p.id === promptId)) {
      set({ hostKeyQueue: hostKeyQueue.filter((p) => p.id !== promptId) });
    }
  },
  confirmHostKey: (promptId) => {
    const { hostKeyPrompt, hostKeyQueue } = get();
    if (!hostKeyPrompt || (promptId && promptId !== hostKeyPrompt.id)) return;
    const [next, ...rest] = hostKeyQueue;
    set({ hostKeyPrompt: next ?? null, hostKeyQueue: rest });
    void respondHostKey(hostKeyPrompt.id, true);
  },
  dismissHostKey: (promptId) => {
    const { hostKeyPrompt, hostKeyQueue } = get();
    if (!hostKeyPrompt || (promptId && promptId !== hostKeyPrompt.id)) return;
    const [next, ...rest] = hostKeyQueue;
    set({ hostKeyPrompt: next ?? null, hostKeyQueue: rest });
    void respondHostKey(hostKeyPrompt.id, false);
  },
  appConfirmPrompt: null,
  appConfirmQueue: [],
  presentAppConfirm: (prompt) => {
    const state = get();
    if (state.appConfirmPrompt?.id === prompt.id || state.appConfirmQueue.some((p) => p.id === prompt.id)) return;
    if (!state.appConfirmPrompt) {
      set({ appConfirmPrompt: prompt });
      return;
    }
    set({ appConfirmQueue: [...state.appConfirmQueue, prompt] });
  },
  removeAppConfirm: (promptId) => {
    const { appConfirmPrompt, appConfirmQueue } = get();
    if (appConfirmPrompt?.id === promptId) {
      const [next, ...rest] = appConfirmQueue;
      set({ appConfirmPrompt: next ?? null, appConfirmQueue: rest });
    } else if (appConfirmQueue.some((p) => p.id === promptId)) {
      set({ appConfirmQueue: appConfirmQueue.filter((p) => p.id !== promptId) });
    }
  },
  confirmAppPrompt: (promptId) => {
    const { appConfirmPrompt, appConfirmQueue } = get();
    if (!appConfirmPrompt || (promptId && promptId !== appConfirmPrompt.id)) return;
    const [next, ...rest] = appConfirmQueue;
    set({ appConfirmPrompt: next ?? null, appConfirmQueue: rest });
    void respondAppConfirm(appConfirmPrompt.id, true);
  },
  dismissAppPrompt: (promptId) => {
    const { appConfirmPrompt, appConfirmQueue } = get();
    if (!appConfirmPrompt || (promptId && promptId !== appConfirmPrompt.id)) return;
    const [next, ...rest] = appConfirmQueue;
    set({ appConfirmPrompt: next ?? null, appConfirmQueue: rest });
    void respondAppConfirm(appConfirmPrompt.id, false);
  },

  upsertSession: (config) => {
    // 改成密钥/agent/免密认证后，旧的密码凭据不再有用，立刻清掉避免长期残留
    if (config.authMethod !== "password") {
      void driver.secretRemove(config.id).catch(() => {});
    } else if (config.password) {
      void driver.secretSet(config.id, config.password, config.host, config.port, config.username)
        .catch((e) => get().showToast(`密码加密保存失败：${String(e)}`, "error"));
    }
    if (config.authMethod !== "privateKey") {
      void driver.keyPassphraseRemove(config.id).catch(() => {});
    } else if (config.keyPassphrase) {
      void driver.keyPassphraseSet(config.id, config.keyPassphrase, config.host, config.port, config.username)
        .catch((e) => get().showToast(`私钥口令加密保存失败：${String(e)}`, "error"));
    }
    const {
      password: _plaintext,
      keyPassphrase: _keyPlaintext,
      secretId: _secretId,
      trustNewHostKey: _trustNewHostKey,
      trustChangedHostKey: _trustChangedHostKey,
      ...safeConfig
    } = config;
    set((state) => {
      const idx = state.sessions.findIndex((s) => s.id === safeConfig.id);
      const sessions = idx >= 0 ? state.sessions.map((s) => (s.id === safeConfig.id ? safeConfig : s)) : [...state.sessions, safeConfig];
      persistSessions(sessions);
      return { sessions };
    });
  },

  deleteSession: (id) => {
    // 连接删除时一并清掉它的加密密码，别在凭据库里留孤儿条目
    void driver.secretRemove(id).catch(() => {});
    void driver.keyPassphraseRemove(id).catch(() => {});
    set((state) => {
      const sessions = state.sessions.filter((s) => s.id !== id);
      persistSessions(sessions, (m) => get().showToast(m, "error"));
      return { sessions };
    });
  },

  renameSession: (id, name) => {
    const v = name.trim();
    if (!v) return;
    set((state) => {
      const sessions = state.sessions.map((s) => (s.id === id ? { ...s, name: v } : s));
      // 已打开工作区里的会话副本也同步，避免标签仍显示旧名
      const workspaces = state.workspaces.map((w) =>
        w.session.id === id ? { ...w, session: { ...w.session, name: v } } : w,
      );
      persistSessions(sessions, (m) => get().showToast(m, "error"));
      return { sessions, workspaces };
    });
  },

  openWorkspace: (config, options) => {
    const {
      password,
      keyPassphrase,
      secretId: _secretId,
      ...safeConfig
    } = config;
    if (password) {
      void driver.secretSet(config.id, password, config.host, config.port, config.username)
        .then(() => get().openWorkspace(safeConfig, options))
        .catch((e) => get().showToast(`密码加密保存失败：${String(e)}`, "error"));
      return;
    }
    if (keyPassphrase) {
      void driver.keyPassphraseSet(config.id, keyPassphrase, config.host, config.port, config.username)
        .then(() => get().openWorkspace(safeConfig, options))
        .catch((e) => get().showToast(`私钥口令加密保存失败：${String(e)}`, "error"));
      return;
    }
    config = safeConfig;
    const existing = options?.newSession
      ? undefined
      : get().workspaces.find((w) => w.session.id === config.id);
    if (existing) {
      set((state) => {
        const paneIndex = Math.max(0, state.panes.findIndex((p) => p.tabs.includes(existing.runtimeId)));
        return {
          activeId: existing.runtimeId,
          focusedPane: paneIndex,
          panes: state.panes.map((p, i) => (i === paneIndex && !p.tabs.includes(existing.runtimeId)
            ? { tabs: [...p.tabs, existing.runtimeId], activeTab: existing.runtimeId }
            : i === paneIndex ? { ...p, activeTab: existing.runtimeId } : p)),
        };
      });
      // 已关闭/异常的工作区只切焦点会导致后端会话已不存在、SFTP 与监控持续报错，
      // 且旧界面没有重连入口，只能刷新整页。这里复用原 runtimeId 直接重建连接。
      if (existing.status === "closed" || existing.status === "error") {
        startSession(config, existing.runtimeId, get, set);
        get().showToast(`正在重新连接「${config.name}」…`, "info");
      }
      return;
    }
    // 同一毫秒内连点两次「再开一个终端」也要拿到不同 id，否则两个工作区撞 key
    const runtimeId = `${config.id}-${Date.now()}-${(openSeq += 1)}`;
    const workspace: Workspace = {
      runtimeId,
      session: config,
      status: "idle",
      // SSH 建连后自动打开下方文件面板；FTP 本身就是文件会话，同样直接展开。
      filesOpen: config.type !== "local",
    };
    set((state) => {
      const panes = state.panes.map((p, i) => (i === state.focusedPane
        ? { tabs: [...p.tabs, runtimeId], activeTab: runtimeId }
        : p));
      return { workspaces: [...state.workspaces, workspace], activeId: runtimeId, panes };
    });
    startSession(config, runtimeId, get, set);
  },

  closeWorkspace: async (runtimeId) => {
    // 先登记为"主动关闭"：后端断开时会回发 ssh://closed，
    // 不登记就会被当作异常掉线并弹「正在重新连接」。
    closingSessions.add(runtimeId);
    sessionCancels.get(runtimeId)?.();
    clearRemoteCwd(runtimeId);
    try {
      await Promise.race([
        driver.disconnect(runtimeId),
        new Promise<void>((resolve) => window.setTimeout(resolve, 2500)),
      ]);
    } catch {
      // 后端会话可能已经不存在（例如程序重启后），关闭流程不能被它卡住
    }
    terminalRegistry.get(runtimeId)?.dispose();
    terminalRegistry.delete(runtimeId);
    monitorRegistry.get(runtimeId)?.dispose();
    monitorRegistry.delete(runtimeId);
    sessionLog.delete(runtimeId);
    set((state) => {
      const workspaces = state.workspaces.filter((w) => w.runtimeId !== runtimeId);
      let panes = state.panes.map((p) => {
        if (!p.tabs.includes(runtimeId)) return p;
        const tabs = p.tabs.filter((t) => t !== runtimeId);
        let activeTab = p.activeTab;
        if (activeTab === runtimeId) {
          const removedAt = p.tabs.indexOf(runtimeId);
          activeTab = tabs[Math.min(removedAt, tabs.length - 1)] ?? null;
        }
        return { tabs, activeTab };
      });
      panes = panes.filter((p) => p.tabs.length > 0 || panes.length === 1);
      if (panes.length === 0) panes = [newPane()];
      const focusedPane = Math.min(state.focusedPane, panes.length - 1);
      const activeId = state.activeId === runtimeId
        ? (panes[focusedPane]?.activeTab ?? panes[focusedPane]?.tabs[0] ?? workspaces[workspaces.length - 1]?.runtimeId ?? null)
        : state.activeId;
      // 这条连接正在等待指纹确认时，标签都关了就别再显示它的确认框
      const remainingPrompts = [state.hostKeyPrompt, ...state.hostKeyQueue]
        .filter((p): p is HostKeyPrompt => !!p && p.runtimeId !== runtimeId);
      return {
        workspaces, activeId, focusedPane, panes,
        hostKeyPrompt: remainingPrompts[0] ?? null,
        hostKeyQueue: remainingPrompts.slice(1),
      };
    });
    // closed 事件的 IPC 送达可能晚于这里，标记多留几秒再清理，避免迟到事件又触发重连提示
    window.setTimeout(() => closingSessions.delete(runtimeId), 5000);
  },

  focusWorkspace: (runtimeId) => set((state) => {
    const paneIndex = state.panes.findIndex((p) => p.tabs.includes(runtimeId));
    if (paneIndex < 0) return { activeId: runtimeId };
    return {
      activeId: runtimeId,
      focusedPane: paneIndex,
      panes: state.panes.map((p, i) => (i === paneIndex ? { ...p, activeTab: runtimeId } : p)),
    };
  }),

  setFocusedPane: (index) => set((state) => {
    if (index < 0 || index >= state.panes.length) return {};
    const pane = state.panes[index];
    const activeId = pane.activeTab ?? pane.tabs[0] ?? null;
    return {
      focusedPane: index,
      activeId,
      panes: state.panes.map((p, i) => (i === index && p.activeTab !== activeId ? { ...p, activeTab: activeId } : p)),
    };
  }),

  splitWorkspace: (runtimeId) => {
    const state = get();
    const src = state.panes.findIndex((p) => p.tabs.includes(runtimeId));
    if (src < 0) return;
    const srcPane = state.panes[src];
    const maxPanes = Math.max(2, Math.min(4, state.preferences.maxPanes ?? 4));

    if (state.panes.length >= maxPanes) {
      get().showToast(`最多 ${maxPanes} 屏`, "info");
      return;
    }

    // 窗格里只剩这一个终端时，分屏只会把同一个会话复制一份 —— 不做这种分屏
    if (srcPane.tabs.length <= 1) {
      get().showToast("该窗格只有一个终端，请先打开另一个终端再分屏", "info");
      return;
    }

    const restTabs = srcPane.tabs.filter((t) => t !== runtimeId);
    const restActive = srcPane.activeTab === runtimeId ? (restTabs[0] ?? null) : srcPane.activeTab;
    const panes = [
      ...state.panes.map((p, i) => (i === src ? { tabs: restTabs, activeTab: restActive } : p)),
      { tabs: [runtimeId], activeTab: runtimeId },
    ];
    set({ panes, focusedPane: panes.length - 1, activeId: runtimeId });
  },

  unsplitPane: (paneIndex) => set((state) => {
    if (state.panes.length <= 1) return {};
    const i = Math.max(0, Math.min(paneIndex, state.panes.length - 1));
    // 优先并回左邻窗格；第一屏则并到右邻
    const targetIndex = i === 0 ? 1 : i - 1;
    const target = state.panes[targetIndex];
    const removed = state.panes[i];
    const tabs = [...target.tabs, ...removed.tabs.filter((t) => !target.tabs.includes(t))];
    if (tabs.length === 0) return {};
    const activeTab = removed.activeTab ?? target.activeTab ?? tabs[0] ?? null;
    const panes = state.panes
      .map((p, idx) => (idx === targetIndex ? { tabs, activeTab } : p))
      .filter((_, idx) => idx !== i);
    // 第一屏被收起时相邻窗格左移到 0，否则目标窗格位置不变
    return { panes, focusedPane: Math.min(i === 0 ? 0 : i - 1, panes.length - 1), activeId: activeTab };
  }),

  clampPanes: () => set((state) => {
    const max = Math.max(2, Math.min(4, state.preferences.maxPanes ?? 4));
    if (state.panes.length <= max) return {};
    const kept = state.panes.slice(0, max).map((p) => ({ ...p }));
    const extra = state.panes.slice(max).flatMap((p) => p.tabs);
    const last = kept[kept.length - 1];
    last.tabs = [...last.tabs, ...extra];
    if (!last.activeTab) last.activeTab = last.tabs[0] ?? null;
    return { panes: kept, focusedPane: Math.min(state.focusedPane, max - 1) };
  }),

  mergePanes: () => set((state) => {
    if (state.panes.length <= 1) return {};
    const tabs = state.panes.flatMap((p) => p.tabs);
    const activeTab = state.activeId && tabs.includes(state.activeId) ? state.activeId : (tabs[0] ?? null);
    return { panes: [{ tabs, activeTab }], focusedPane: 0, activeId: activeTab };
  }),

  moveTabToPane: (runtimeId, paneIndex) => set((state) => {
    if (paneIndex < 0 || paneIndex >= state.panes.length) return {};
    const src = state.panes.findIndex((p) => p.tabs.includes(runtimeId));
    if (src < 0 || src === paneIndex) return {};
    let panes = state.panes.map((p, i) => {
      if (i === src) {
        const tabs = p.tabs.filter((t) => t !== runtimeId);
        return { tabs, activeTab: p.activeTab === runtimeId ? (tabs[0] ?? null) : p.activeTab };
      }
      if (i === paneIndex) return { tabs: [...p.tabs, runtimeId], activeTab: runtimeId };
      return p;
    });
    panes = panes.filter((p) => p.tabs.length > 0 || panes.length === 1);
    if (panes.length === 0) panes = [newPane()];
    return { panes, focusedPane: Math.min(paneIndex, panes.length - 1), activeId: runtimeId };
  }),

  reorderTab: (runtimeId, paneIndex, toIndex) => set((state) => {
    const pane = state.panes[paneIndex];
    if (!pane || !pane.tabs.includes(runtimeId)) return {};
    const tabs = pane.tabs.filter((t) => t !== runtimeId);
    const idx = Math.max(0, Math.min(toIndex, tabs.length));
    tabs.splice(idx, 0, runtimeId);
    return { panes: state.panes.map((p, i) => (i === paneIndex ? { ...p, tabs } : p)) };
  }),

  setStatus: (runtimeId, status, message) => {
    set((state) => ({
      workspaces: state.workspaces.map((w) => (w.runtimeId === runtimeId ? { ...w, status, statusMessage: message } : w)),
    }));
  },

  toggleFiles: (runtimeId) => {
    set((state) => ({
      workspaces: state.workspaces.map((w) => (w.runtimeId === runtimeId ? { ...w, filesOpen: !w.filesOpen } : w)),
    }));
  },

  toggleLeft: () => {
    set((state) => {
      const layout = { ...state.layout, leftCollapsed: !state.layout.leftCollapsed };
      save(LAYOUT_KEY, layout);
      return { layout };
    });
  },
  toggleRight: () => {
    set((state) => {
      const layout = { ...state.layout, rightCollapsed: !state.layout.rightCollapsed };
      save(LAYOUT_KEY, layout);
      return { layout };
    });
  },
  setLeftCollapsed: (v) => {
    if (get().layout.leftCollapsed === v) return;
    set((state) => {
      const layout = { ...state.layout, leftCollapsed: v };
      save(LAYOUT_KEY, layout);
      return { layout };
    });
  },
  setRightCollapsed: (v) => {
    if (get().layout.rightCollapsed === v) return;
    set((state) => {
      const layout = { ...state.layout, rightCollapsed: v };
      save(LAYOUT_KEY, layout);
      return { layout };
    });
  },

  addFolder: (name) => {
    set((state) => {
      if (state.folders.includes(name) || !name.trim()) return state;
      const folders = [...state.folders, name.trim()];
      save(FOLDERS_KEY, folders);
      return { folders };
    });
  },

  renameFolder: (oldName, newName) => {
    const next = newName.trim();
    if (!next || next === oldName) return;
    set((state) => {
      const folders = state.folders.includes(oldName)
        ? state.folders.map((f) => (f === oldName ? next : f))
        : [...state.folders, next];
      const sessions = state.sessions.map((s) =>
        (s.directory?.trim() || "默认工作区") === oldName ? { ...s, directory: next } : s,
      );
      const workspaces = state.workspaces.map((w) =>
        (w.session.directory?.trim() || "默认工作区") === oldName
          ? { ...w, session: { ...w.session, directory: next } }
          : w,
      );
      save(FOLDERS_KEY, folders);
      persistSessions(sessions, (m) => get().showToast(m, "error"));
      return { folders, sessions, workspaces };
    });
  },

  deleteFolder: (name, mergeTo) => {
    set((state) => {
      const folders = state.folders.filter((f) => f !== name);
      // 目标工作区不存在时自动补建，避免连接落到不存在的分组
      const target = (mergeTo?.trim() || "默认工作区");
      if (!folders.includes(target)) folders.push(target);
      const sessions = state.sessions.map((s) =>
        (s.directory?.trim() || "默认工作区") === name ? { ...s, directory: target } : s,
      );
      const workspaces = state.workspaces.map((w) =>
        (w.session.directory?.trim() || "默认工作区") === name
          ? { ...w, session: { ...w.session, directory: target } }
          : w,
      );
      save(FOLDERS_KEY, folders);
      persistSessions(sessions, (m) => get().showToast(m, "error"));
      return { folders, sessions, workspaces };
    });
  },

  upsertCommand: (cmd) => {
    set((state) => {
      const idx = state.commands.findIndex((c) => c.id === cmd.id);
      const commands = idx >= 0 ? state.commands.map((c) => (c.id === cmd.id ? cmd : c)) : [...state.commands, cmd];
      save(COMMANDS_KEY, commands);
      return { commands };
    });
  },
  deleteCommand: (id) => {
    set((state) => {
      const commands = state.commands.filter((c) => c.id !== id);
      save(COMMANDS_KEY, commands);
      return { commands };
    });
  },

  upsertEditorFile: (file) => {
    set((state) => {
      const idx = state.editorFiles.findIndex((f) => f.id === file.id);
      const editorFiles = idx >= 0 ? state.editorFiles.map((f) => (f.id === file.id ? file : f)) : [...state.editorFiles, file];
      return { editorFiles };
    });
    get().persistDrafts();
  },
  deleteEditorFile: (id) => {
    set((state) => {
      const editorFiles = state.editorFiles.filter((f) => f.id !== id);
      return { editorFiles };
    });
    get().persistDrafts();
  },
  resolveDraftDir: async () => {
    const configured = get().preferences.draftDir;
    let resolved = configured.trim();
    if (!resolved) {
      try { resolved = await driver.draftDirDefault(); } catch { resolved = ""; }
    }
    set({ draftDirResolved: resolved });
  },
  hydrateDrafts: async () => {
    const seq = draftDirSwitchSeq;
    await get().resolveDraftDir();
    if (seq !== draftDirSwitchSeq) return;
    try {
      const files = await driver.draftLoad(get().preferences.draftDir);
      if (seq !== draftDirSwitchSeq) return;
      // 合并而不是覆盖：启动加载期间用户新建的草稿不能被磁盘旧列表冲掉
      if (Array.isArray(files)) set({ editorFiles: mergeDraftFiles(get().editorFiles, files) });
    } catch {
      // 草稿目录不可读时保留已有内存草稿，不阻断启动
    }
  },
  persistDrafts: () => {
    // 防抖：连续输入时合并成一次磁盘写入，避免频繁 IO
    const timer = draftPersistTimer as { current: number | null };
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => {
      timer.current = null;
      const files = get().editorFiles;
      void driver.draftSave(get().preferences.draftDir, files).catch(() => {});
    }, 400);
  },
  clearEditorCache: () => {
    // 只清远程文件元数据缓存；本地草稿由草稿目录单独落盘，不能因清缓存被误删
    save(REMOTE_KEY, {});
    set({ remoteFiles: {} });
  },

  addRemoteFile: (host, file) => {
    set((state) => {
      const hostFiles = state.remoteFiles[host] ?? [];
      if (hostFiles.some((f) => f.name === file.name)) {
        return {};
      }
      const remoteFiles = { ...state.remoteFiles, [host]: [file, ...hostFiles] };
      save(REMOTE_KEY, remoteFiles);
      return { remoteFiles };
    });
  },
  renameRemoteFile: (host, oldName, newName) => {
    set((state) => {
      const hostFiles = state.remoteFiles[host] ?? [];
      const remoteFiles = {
        ...state.remoteFiles,
        [host]: hostFiles.map((f) => (f.name === oldName ? { ...f, name: newName } : f)),
      };
      save(REMOTE_KEY, remoteFiles);
      return { remoteFiles };
    });
  },
  deleteRemoteFile: (host, name) => {
    set((state) => {
      const hostFiles = state.remoteFiles[host] ?? [];
      const remoteFiles = {
        ...state.remoteFiles,
        [host]: hostFiles.filter((f) => f.name !== name),
      };
      save(REMOTE_KEY, remoteFiles);
      return { remoteFiles };
    });
  },

  pushHistory: (command) => {
    set((state) => {
      const commandHistory = [...state.commandHistory, command].slice(-100);
      return { commandHistory };
    });
  },
  clearHistory: () => {
    set({ commandHistory: [] });
  },
  setGlobalDraft: (command) => set({ globalDraft: command }),
  writeToWorkspace: (runtimeId, command, options) => {
    const ws = get().workspaces.find((w) => w.runtimeId === runtimeId);
    if (!ws) return false;
    if (ws.session.type === "transfer" || ws.session.type === "scp") {
      get().showToast("文件连接不能执行终端命令", "error");
      return false;
    }
    if (ws.status !== "connected") {
      get().showToast("该连接尚未就绪", "error");
      return false;
    }
    if (ws.session.type === "ssh") {
      if (/[\r\n]/.test(command)) noteRemoteCommand(runtimeId, null);
      else noteRemoteCommand(runtimeId, command);
    }
    driver.write(runtimeId, command + "\r");
    // 群发时由调用方决定只记录一次历史，避免同一命令重复入栈
    if (options?.recordHistory !== false) get().pushHistory(command);
    return true;
  },
  showToast: (message, kind = "info") => set({ toast: { id: Date.now(), message, kind } }),
  clearToast: () => set({ toast: null }),

}));

// store 已就绪：注册迁移期的失败提示钩子。secretSet 是异步的，回调可能在此之后才触发，
// 因此保留钩子持续消费队列；每次全量重发，保证用户看到的是含所有失败连接的完整提示。
flushMigrationErrors = () => {
  if (!pendingMigrationNames.length) return;
  const names = [...new Set(pendingMigrationNames)].join("、");
  useAppStore.getState().showToast(
    `密码加密迁移失败：${names}。请编辑这些连接重新输入密码。`,
    "error",
  );
};
flushMigrationErrors();

interface HostKeyPromptEvent {
  id?: unknown;
  sessionId?: unknown;
  host?: unknown;
  port?: unknown;
  fingerprint?: unknown;
  changed?: unknown;
}

/** 回传给后端对当前待确认请求的选择（后端只接受仍在等待的请求 id）。 */
async function respondHostKey(id: string, accept: boolean) {
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    await invoke("hostkey_respond", { id, accept });
  } catch {
    // 请求已超时或连接已取消，无需处理
  }
}

/**
 * 主机指纹确认事件桥：后端在 SSH 握手需要用户核对指纹时发 ssh://hostkey-prompt，
 * 前端显示与设置同风格的应用内弹窗，点击后经 hostkey_respond 回传结果。
 * 浏览器预览（Mock）没有这些事件，直接跳过。
 */
function initHostKeyBridge() {
  if (typeof window === "undefined" || !("__TAURI_INTERNALS__" in window)) return;
  void (async () => {
    try {
      const { listen } = await import("@tauri-apps/api/event");
      await listen<HostKeyPromptEvent>("ssh://hostkey-prompt", (event) => {
        const p = event.payload;
        if (!p || typeof p.id !== "string" || !p.id) return;
        if (typeof p.sessionId !== "string" || typeof p.host !== "string" || !p.host) return;
        if (typeof p.fingerprint !== "string" || !p.fingerprint) return;
        const port = typeof p.port === "number" && Number.isInteger(p.port) ? p.port : 22;
        const state = useAppStore.getState();
        const name = state.workspaces.find((w) => w.runtimeId === p.sessionId)?.session.name
          ?? state.sessions.find((s) => s.id === p.sessionId)?.name
          ?? p.host;
        state.presentHostKeyPrompt({
          id: p.id,
          runtimeId: p.sessionId,
          name,
          host: p.host,
          port,
          fingerprint: p.fingerprint,
          kind: p.changed === true ? "changed" : "new",
        });
      });
      await listen<{ id?: unknown }>("ssh://hostkey-dismiss", (event) => {
        const id = event.payload?.id;
        if (typeof id === "string" && id) useAppStore.getState().removeHostKeyPrompt(id);
      });
    } catch {
      // 事件桥不可用时后端请求会超时并拒绝，不会静默信任未知主机
    }
  })();
}
initHostKeyBridge();

interface AppConfirmPromptEvent {
  id?: unknown;
  kind?: unknown;
  title?: unknown;
  message?: unknown;
  detail?: unknown;
  hint?: unknown;
  tone?: unknown;
  confirmLabel?: unknown;
  cancelLabel?: unknown;
}

async function respondAppConfirm(id: string, accept: boolean) {
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    await invoke("app_confirm_respond", { id, accept });
  } catch {
    // 请求已超时、操作已取消或应用正在退出，无需处理
  }
}

/**
 * 统一授权确认事件桥：后端在本地文件授权 / SSH 凭据授权时发 app://confirm-prompt，
 * 前端用与设置一致的主题弹窗展示，再把结果回传给正在等待的命令。
 */
function initAppConfirmBridge() {
  if (typeof window === "undefined" || !("__TAURI_INTERNALS__" in window)) return;
  void (async () => {
    try {
      const { listen } = await import("@tauri-apps/api/event");
      await listen<AppConfirmPromptEvent>("app://confirm-prompt", (event) => {
        const p = event.payload;
        if (!p || typeof p.id !== "string" || !p.id) return;
        if (typeof p.title !== "string" || !p.title || typeof p.message !== "string" || !p.message) return;
        useAppStore.getState().presentAppConfirm({
          id: p.id,
          kind: typeof p.kind === "string" ? p.kind : "confirm",
          title: p.title,
          message: p.message,
          detail: typeof p.detail === "string" && p.detail ? p.detail : undefined,
          hint: typeof p.hint === "string" && p.hint ? p.hint : undefined,
          tone: p.tone === "warning" ? "warning" : "info",
          confirmLabel: typeof p.confirmLabel === "string" && p.confirmLabel ? p.confirmLabel : "允许",
          cancelLabel: typeof p.cancelLabel === "string" && p.cancelLabel ? p.cancelLabel : "取消",
        });
      });
      await listen<{ id?: unknown }>("app://confirm-dismiss", (event) => {
        const id = event.payload?.id;
        if (typeof id === "string" && id) useAppStore.getState().removeAppConfirm(id);
      });
    } catch {
      // 事件桥不可用时后端等待会超时并按取消处理，不会静默授权
    }
  })();
}
initAppConfirmBridge();

/**
 * 退出程序前主动断开所有会话。
 *
 * 之前直接 destroy 窗口，后端会话随进程一起被丢弃：服务器侧要等到 TCP 超时
 * 才能回收，且断开瞬间前端还会收到 closed 事件、闪一条"正在重新连接"。
 * 现在先置退出标记（屏蔽所有重连提示），再逐个走正常 SSH 断开。
 * 最多等 1.2 秒，网络卡住也不能让窗口关不掉。
 */
export async function shutdownAllSessions(): Promise<void> {
  appShuttingDown = true;
  const ids = useAppStore.getState().workspaces.map((w) => w.runtimeId);
  if (!ids.length) return;
  ids.forEach((id) => sessionCancels.get(id)?.());
  await Promise.race([
    Promise.allSettled(ids.map((id) => driver.disconnect(id))),
    new Promise<void>((resolve) => window.setTimeout(resolve, 1200)),
  ]);
}
