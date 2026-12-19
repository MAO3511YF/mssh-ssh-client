import type { Terminal } from "@xterm/xterm";
import type { Monitor } from "./monitor";
import { driver } from "./drivers";
import {
  commandCwd, normalizeRemotePath, TerminalCwdParser, type CwdPromptContext, type CwdReport,
} from "./terminal-cwd";

/** 非序列化的运行时实例registry，与 zustand store 分离。 */
export const terminalRegistry = new Map<string, Terminal>();
export const monitorRegistry = new Map<string, Monitor>();

/**
 * 会话输出流水：标签在窗格间移动、分屏复制都会重建 xterm 实例，
 * 挂载时回放这里的内容，避免切一次窗格终端就变空白。
 */
export const sessionLog = new Map<string, string>();
const LOG_LIMIT = 60000;

export function appendSessionLog(id: string, data: string) {
  const next = (sessionLog.get(id) ?? "") + data;
  sessionLog.set(id, next.length > LOG_LIMIT ? next.slice(next.length - LOG_LIMIT) : next);
}

type CdListener = (path: string) => void;
const cdListeners = new Map<string, Set<CdListener>>();
const cwdSubscribers = new Map<string, Set<() => void>>();

export function subscribeRemoteCwd(sessionId: string, listener: () => void): () => void {
  let set = cwdSubscribers.get(sessionId);
  if (!set) { set = new Set(); cwdSubscribers.set(sessionId, set); }
  set.add(listener);
  return () => { set?.delete(listener); if (set?.size === 0) cwdSubscribers.delete(sessionId); };
}

function notifyCwdSubscribers(sessionId: string) {
  cwdSubscribers.get(sessionId)?.forEach((listener) => listener());
}

export function onRemoteCd(runtimeId: string, fn: CdListener): () => void {
  let set = cdListeners.get(runtimeId);
  if (!set) { set = new Set(); cdListeners.set(runtimeId, set); }
  set.add(fn);
  const known = sessionCwd.get(runtimeId);
  if (known) fn(known);
  return () => { set?.delete(fn); if (set?.size === 0) cdListeners.delete(runtimeId); };
}

export function emitRemoteCd(runtimeId: string, path: string) {
  cdListeners.get(runtimeId)?.forEach((fn) => fn(path));
  notifyCwdSubscribers(runtimeId);
}

/** 只记录 shell 通过 OSC 或提示符确认过的 cwd；文件面板浏览目录不会写入这里。 */
export const sessionCwd = new Map<string, string>();

export interface RemoteCwdSnapshot {
  path: string;
  revision: number;
}

const EMPTY_CWD_SNAPSHOT: RemoteCwdSnapshot = { path: "", revision: 0 };
const cwdSnapshots = new Map<string, RemoteCwdSnapshot>();

export function remoteCwdSnapshot(sessionId: string): RemoteCwdSnapshot {
  return cwdSnapshots.get(sessionId) ?? EMPTY_CWD_SNAPSHOT;
}

const cwdParsers = new Map<string, TerminalCwdParser>();
const cwdContexts = new Map<string, CwdPromptContext>();
const cwdGenerations = new Map<string, number>();
const remoteHome = new Map<string, string>();
const sessionShells = new Map<string, "posix" | "powershell">();
const pendingTilde = new Map<string, { path: string; revision: number }>();
const cwdRevisions = new Map<string, number>();
const forceCwd = new Set<string>();
const homeRequests = new Map<string, Promise<string | undefined>>();
let cwdGeneration = 0;

export function configureRemoteCwd(sessionId: string, context: CwdPromptContext) {
  cwdContexts.set(sessionId, context);
  cwdParsers.set(sessionId, new TerminalCwdParser(context));
  pendingTilde.delete(sessionId);
}

export function noteRemoteCommand(sessionId: string, line: string | null, acceptPrompt = true) {
  cwdParsers.get(sessionId)?.noteCommand(line, acceptPrompt);
  if (acceptPrompt && line && /^cd(?:\s|$)/.test(line.trim())) forceCwd.add(sessionId);
  // 本地键入的 cd 即时跟随：真实 shell 的自定义提示符（starship/oh-my-zsh 等）
  // 不会被 OSC/提示符解析器识别，这时用户亲自输入的 cd 就是唯一可信的 cwd 来源。
  // 只有推断出绝对路径才采纳，拿不准就交给远端上报，避免误判。
  const guessed = commandCwd(line, sessionCwd.get(sessionId) ?? "", remoteHome.get(sessionId));
  if (acceptPrompt && guessed) {
    acceptCwdReport(sessionId, { path: guessed, source: "command" });
  }
}

export function noteRemotePaste(sessionId: string) {
  cwdParsers.get(sessionId)?.notePaste();
}

function acceptCwdReport(sessionId: string, report: CwdReport) {
  const revision = (cwdRevisions.get(sessionId) ?? 0) + 1;
  cwdRevisions.set(sessionId, revision);
  if (report.shell) sessionShells.set(sessionId, report.shell);
  if (report.path !== "~" && !report.path.startsWith("~/")) pendingTilde.delete(sessionId);
  let path = report.path;
  if (path === "~" || path.startsWith("~/")) {
    const home = remoteHome.get(sessionId);
    if (!home) {
      pendingTilde.set(sessionId, { path, revision });
      void ensureRemoteHome(sessionId);
      return;
    }
    path = path === "~" ? home : `${home.replace(/\/+$/, "")}/${path.slice(2)}`;
  }
  path = normalizeRemotePath(path) ?? "";
  const force = forceCwd.delete(sessionId);
  if (!path || (!force && sessionCwd.get(sessionId) === path)) return;
  sessionCwd.set(sessionId, path);
  cwdSnapshots.set(sessionId, { path, revision });
  emitRemoteCd(sessionId, path);
}

export function consumeRemoteOutput(sessionId: string, data: string) {
  const reports = cwdParsers.get(sessionId)?.feed(data) ?? [];
  for (const report of reports) acceptCwdReport(sessionId, report);
}

/** 只通过 SFTP 解析 ~ 作为提示符展开基准，不把它当作 shell 当前目录。 */
export function ensureRemoteHome(sessionId: string): Promise<string | undefined> {
  const pending = homeRequests.get(sessionId);
  if (pending) return pending;
  const context = cwdContexts.get(sessionId);
  if (!context) return Promise.resolve(undefined);
  const generation = cwdGenerations.get(sessionId) ?? 0;
  const connectionGeneration = currentSessionGeneration(sessionId);
  const request = (async () => {
    let home: string | undefined;
    try {
      home = normalizeRemotePath(await driver.sftpCanonicalize(sessionId, "~", connectionGeneration));
    } catch {
      // 服务器可能不支持 expand-path@openssh.com；下面按 POSIX 约定兜底。
    }
    // 服务器返回未展开的 ~ 视为失败，不能当真实 home 用。
    if (home === "~") home = undefined;
    if (!home && /^[\w.-]+$/.test(context.username)) {
      // expand-path 不可用时的兜底：shell 提示符里的用户名是可信的，
      // POSIX 普通用户 home 为 /home/<user>，root 为 /root。
      // 只在拿不到服务器答案时用，且用户名必须是合法单段，避免路径注入。
      home = context.username === "root" ? "/root" : `/home/${context.username}`;
    }
    // '/' 只接受来自 expand_path("~") 的明确答复（chroot 场景），绝不兜底猜测。
    if (!home) return undefined;
    if ((cwdGenerations.get(sessionId) ?? 0) !== generation || currentSessionGeneration(sessionId) !== connectionGeneration) return undefined;
    remoteHome.set(sessionId, home);
    const tilde = pendingTilde.get(sessionId);
    if (tilde && tilde.revision === (cwdRevisions.get(sessionId) ?? 0)) {
      pendingTilde.delete(sessionId);
      acceptCwdReport(sessionId, { path: tilde.path, source: "prompt" });
    }
    return home;
  })().finally(() => {
    if (homeRequests.get(sessionId) === request) homeRequests.delete(sessionId);
  });
  homeRequests.set(sessionId, request);
  return request;
}

export function remoteShell(sessionId: string): "posix" | "powershell" | undefined {
  return sessionShells.get(sessionId);
}

export function currentSessionGeneration(sessionId: string): number {
  return driver.connectionGeneration?.(sessionId) ?? 0;
}

export function remoteSessionGeneration(sessionId: string): number {
  return cwdGenerations.get(sessionId) ?? 0;
}

export function clearRemoteCwd(sessionId: string) {
  cwdGeneration += 1;
  cwdGenerations.set(sessionId, cwdGeneration);
  cwdParsers.delete(sessionId);
  cwdContexts.delete(sessionId);
  homeRequests.delete(sessionId);
  remoteHome.delete(sessionId);
  sessionShells.delete(sessionId);
  pendingTilde.delete(sessionId);
  cwdRevisions.delete(sessionId);
  forceCwd.delete(sessionId);
  sessionCwd.delete(sessionId);
  cwdSnapshots.delete(sessionId);
  notifyCwdSubscribers(sessionId);
}

/**
 * 「在编辑器里打开这个远程文件」的一次性请求。
 *
 * 文件面板发起请求时，编辑器窗口还没挂载（要先由 App 切出工作台），
 * 所以先把请求放在这里，等编辑器挂载后再取走——用事件直接传参会丢。
 */
export interface EditorOpenRequest {
  runtimeId: string;
  path: string;
}

let pendingEditorOpen: EditorOpenRequest | null = null;

/** 通知 App 切到「工作台 → 编辑器」页 */
export const OPEN_EDITOR_EVENT = "mssh:open-editor";

export function requestEditorOpen(req: EditorOpenRequest) {
  pendingEditorOpen = req;
  window.dispatchEvent(new CustomEvent(OPEN_EDITOR_EVENT));
}

/** 取走待打开请求（只能消费一次） */
export function takeEditorOpen(): EditorOpenRequest | null {
  const req = pendingEditorOpen;
  pendingEditorOpen = null;
  return req;
}
