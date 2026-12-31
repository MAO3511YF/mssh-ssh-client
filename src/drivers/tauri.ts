import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-dialog";
import { isStandaloneFtpProtocol } from "../protocols";
import type {
  ConnectionStatus, Driver, EditorFile, FileContent, MonitorSnapshot, ProcessWatchEvent,
  ProcessWatchStatus, RemoteFileEntry, SessionConfig, SshEventHandlers, TransferProtocol,
} from "../types";

/** Tauri 原生驱动，与后端 russh 通过 invoke/event 通信。 */
interface WriteQueue {
  generation: number;
  chunks: string[];
  chars: number;
  running: boolean;
  cancelled: boolean;
}

const MAX_QUEUED_CHARS = 1024 * 1024;

export class TauriDriver implements Driver {
  readonly kind = "tauri" as const;
  private handlers = new Map<string, SshEventHandlers>();
  private unlisteners: (() => void)[] = [];
  private listenerReady?: Promise<void>;
  private connectionGenerations = new Map<string, number>();
  private connectedSessions = new Set<string>();
  private ftpSessions = new Set<string>();
  private ftpCompanions = new Map<string, { sessionId: string; generation: number; protocol: TransferProtocol }>();
  private companionGenerations = new Map<string, number>();
  private localSessions = new Set<string>();
  private closing = new Set<string>();
  private writeQueues = new Map<string, WriteQueue>();
  private pendingResizes = new Map<string, { generation: number; cols: number; rows: number }>();

  private async registerListeners() {
    this.unlisteners.push(
      await listen<{ sessionId: string; generation: number; data: string }>("ssh://data", (e) => {
        if (this.connectionGenerations.get(e.payload.sessionId) !== e.payload.generation) return;
        this.handlers.get(e.payload.sessionId)?.onData(e.payload.sessionId, e.payload.data);
      }),
      await listen<{ sessionId: string; generation: number; status: ConnectionStatus; message?: string }>("ssh://status", (e) => {
        if (this.connectionGenerations.get(e.payload.sessionId) !== e.payload.generation) return;
        if (e.payload.status === "connected") {
          this.connectedSessions.add(e.payload.sessionId);
          const pendingResize = this.pendingResizes.get(e.payload.sessionId);
          if (pendingResize?.generation === e.payload.generation) {
            this.pendingResizes.delete(e.payload.sessionId);
            this.sendResize(e.payload.sessionId, pendingResize.generation, pendingResize.cols, pendingResize.rows);
          }
          const queue = this.writeQueues.get(e.payload.sessionId);
          if (queue && !queue.running && queue.chunks.length > 0) void this.flushWrites(e.payload.sessionId, queue);
        } else {
          this.connectedSessions.delete(e.payload.sessionId);
          this.pendingResizes.delete(e.payload.sessionId);
          if (e.payload.status === "closed" || e.payload.status === "error") {
            const queue = this.writeQueues.get(e.payload.sessionId);
            if (queue) { queue.chunks = []; queue.chars = 0; }
          }
        }
        this.handlers.get(e.payload.sessionId)?.onStatus(e.payload.sessionId, e.payload.status, e.payload.message);
      }),
      await listen<{ sessionId: string; generation: number }>("ssh://closed", (e) => {
        if (this.connectionGenerations.get(e.payload.sessionId) !== e.payload.generation) return;
        this.handlers.get(e.payload.sessionId)?.onClosed(e.payload.sessionId);
      }),
    );
  }

  private async ensureListeners() {
    if (!this.listenerReady) {
      this.listenerReady = this.registerListeners().catch((err) => {
        this.unlisteners.forEach((dispose) => dispose());
        this.unlisteners = [];
        this.listenerReady = undefined;
        throw err;
      });
    }
    await this.listenerReady;
  }

  async connect(config: SessionConfig, handlers: SshEventHandlers) {
    await this.ensureListeners();
    if (this.ftpCompanions.has(config.id)) await this.ftpDisconnectCompanion(config.id);
    const generation = (this.connectionGenerations.get(config.id) ?? 0) + 1;
    this.connectionGenerations.set(config.id, generation);
    this.connectedSessions.delete(config.id);
    this.pendingResizes.delete(config.id);
    this.closing.delete(config.id);
    const previousQueue = this.writeQueues.get(config.id);
    if (previousQueue) {
      previousQueue.cancelled = true;
      previousQueue.chunks = [];
      previousQueue.chars = 0;
    }
    this.writeQueues.delete(config.id);
    this.handlers.set(config.id, handlers);
    const isFtp = config.type === "transfer" && isStandaloneFtpProtocol(config.protocol);
    const isLocal = config.type === "local";
    if (isFtp) this.ftpSessions.add(config.id);
    else this.ftpSessions.delete(config.id);
    if (isLocal) this.localSessions.add(config.id);
    else this.localSessions.delete(config.id);
    try {
      await invoke(isFtp ? "ftp_connect" : isLocal ? "local_pty_connect" : "ssh_connect", {
        config: { ...config, clientGeneration: generation },
      });
    } catch (err) {
      if (this.connectionGenerations.get(config.id) === generation) {
        handlers.onStatus(config.id, "error", String(err));
        this.handlers.delete(config.id);
        this.ftpSessions.delete(config.id);
        this.localSessions.delete(config.id);
      }
      throw err;
    }
  }

  connectionGeneration(sessionId: string): number {
    return this.currentGeneration(sessionId);
  }

  private currentGeneration(sessionId: string): number {
    return this.connectionGenerations.get(sessionId) ?? 0;
  }

  testConnection(config: SessionConfig): Promise<string> {
    if (config.type === "local") return Promise.resolve("本地终端无需测试连接");
    return invoke<string>(
      config.type === "transfer" && isStandaloneFtpProtocol(config.protocol) ? "ftp_test" : "ssh_test",
      { config },
    );
  }

  write(sessionId: string, data: string) {
    if (this.ftpSessions.has(sessionId)) return;
    if (this.closing.has(sessionId)) return;
    const generation = this.connectionGenerations.get(sessionId) ?? 0;
    let queue = this.writeQueues.get(sessionId);
    if (!queue || queue.generation !== generation) {
      queue = { generation, chunks: [], chars: 0, running: false, cancelled: false };
      this.writeQueues.set(sessionId, queue);
    }
    if (queue.chars + data.length > MAX_QUEUED_CHARS) {
      queue.cancelled = true;
      queue.chunks = [];
      queue.chars = 0;
      this.connectedSessions.delete(sessionId);
      this.handlers.get(sessionId)?.onWriteError?.(sessionId, "终端输入队列积压，连接已重置");
      void this.disconnect(sessionId).catch(() => {});
      return;
    }
    queue.chunks.push(data);
    queue.chars += data.length;
    if (!queue.running) void this.flushWrites(sessionId, queue);
  }

  private async flushWrites(sessionId: string, queue: WriteQueue) {
    queue.running = true;
    try {
      if (!this.connectedSessions.has(sessionId)) return;
      while (!queue.cancelled && queue.chunks.length > 0 && !this.closing.has(sessionId) && this.connectedSessions.has(sessionId)) {
        if (this.connectionGenerations.get(sessionId) !== queue.generation) break;
        const data = queue.chunks.join("");
        queue.chunks = [];
        queue.chars = 0;
        try {
          await invoke(this.localSessions.has(sessionId) ? "local_pty_write" : "ssh_write", {
            sessionId, generation: queue.generation, data,
          });
        } catch (err) {
          if (this.connectionGenerations.get(sessionId) === queue.generation && !this.closing.has(sessionId)) {
            this.handlers.get(sessionId)?.onWriteError?.(sessionId, String(err));
          }
          break;
        }
      }
    } finally {
      queue.running = false;
      if (this.writeQueues.get(sessionId) === queue && queue.chars === 0) this.writeQueues.delete(sessionId);
    }
  }

  resize(sessionId: string, cols: number, rows: number) {
    if (this.ftpSessions.has(sessionId)) return;
    const generation = this.connectionGenerations.get(sessionId) ?? 0;
    if (!generation || this.closing.has(sessionId)) return;
    if (!this.connectedSessions.has(sessionId)) {
      this.pendingResizes.set(sessionId, { generation, cols, rows });
      return;
    }
    this.sendResize(sessionId, generation, cols, rows);
  }

  private sendResize(sessionId: string, generation: number, cols: number, rows: number) {
    void invoke(this.localSessions.has(sessionId) ? "local_pty_resize" : "ssh_resize", {
      sessionId, generation, cols, rows,
    }).catch(() => {
      // A resize races connection startup and must never be treated as a lost write.
    });
  }

  async disconnect(sessionId: string) {
    if (this.ftpCompanions.has(sessionId)) await this.ftpDisconnectCompanion(sessionId);
    const generation = this.connectionGenerations.get(sessionId) ?? 0;
    this.closing.add(sessionId);
    this.connectedSessions.delete(sessionId);
    this.pendingResizes.delete(sessionId);
    const queue = this.writeQueues.get(sessionId);
    if (queue) { queue.cancelled = true; queue.chunks = []; queue.chars = 0; }
    const ftp = this.ftpSessions.has(sessionId);
    const local = this.localSessions.has(sessionId);
    try {
      await invoke(ftp ? "ftp_disconnect" : local ? "local_pty_disconnect" : "ssh_disconnect", { sessionId, generation });
    } finally {
      if (this.connectionGenerations.get(sessionId) === generation) {
        this.handlers.delete(sessionId);
        this.ftpSessions.delete(sessionId);
        this.localSessions.delete(sessionId);
        this.writeQueues.delete(sessionId);
        this.closing.delete(sessionId);
      }
    }
  }

  // ===== SFTP 文件传输 =====
  private remoteCommand(sessionId: string, sftpCommand: string, ftpCommand: string): string {
    return this.ftpSessions.has(sessionId) ? ftpCommand : sftpCommand;
  }
  sftpCanonicalize(sessionId: string, path: string, generation?: number) {
    return invoke<string>(this.remoteCommand(sessionId, "sftp_canonicalize", "ftp_canonicalize"), { sessionId, generation: generation ?? this.currentGeneration(sessionId), path });
  }
  sftpList(sessionId: string, path: string, generation?: number) {
    return invoke<RemoteFileEntry[]>(this.remoteCommand(sessionId, "sftp_list", "ftp_list"), { sessionId, generation: generation ?? this.currentGeneration(sessionId), path });
  }
  sftpRead(sessionId: string, path: string, generation?: number) {
    return invoke<FileContent>(this.remoteCommand(sessionId, "sftp_read", "ftp_read"), { sessionId, generation: generation ?? this.currentGeneration(sessionId), path });
  }
  sftpReadTransfer(sessionId: string, path: string, generation?: number) {
    return invoke<FileContent>(this.remoteCommand(sessionId, "sftp_read_transfer", "ftp_read_transfer"), { sessionId, generation: generation ?? this.currentGeneration(sessionId), path });
  }
  sftpWrite(sessionId: string, path: string, data: string, generation?: number) {
    return invoke<number>(this.remoteCommand(sessionId, "sftp_write", "ftp_write"), { sessionId, generation: generation ?? this.currentGeneration(sessionId), path, data });
  }
  sftpWriteNew(sessionId: string, path: string, data: string, generation?: number) {
    return invoke<number>(this.remoteCommand(sessionId, "sftp_write_new", "ftp_write_new"), { sessionId, generation: generation ?? this.currentGeneration(sessionId), path, data });
  }
  sftpRename(sessionId: string, from: string, to: string, generation?: number, overwrite = false) {
    return invoke<void>(this.remoteCommand(sessionId, "sftp_rename", "ftp_rename"), { sessionId, generation: generation ?? this.currentGeneration(sessionId), from, to, overwrite });
  }
  sftpRemove(sessionId: string, path: string, isDir: boolean, generation?: number) {
    return invoke<void>(this.remoteCommand(sessionId, "sftp_remove", "ftp_remove"), { sessionId, generation: generation ?? this.currentGeneration(sessionId), path, isDir });
  }
  sftpCreate(sessionId: string, path: string, isDir: boolean, generation?: number) {
    return invoke<void>(this.remoteCommand(sessionId, "sftp_create", "ftp_create"), { sessionId, generation: generation ?? this.currentGeneration(sessionId), path, isDir });
  }

  async ftpConnectCompanion(sshSessionId: string, protocol: TransferProtocol): Promise<string> {
    if (protocol === "sftp") return sshSessionId;
    await this.ftpDisconnectCompanion(sshSessionId);
    const sessionId = `${sshSessionId}::ftp`;
    const generation = (this.companionGenerations.get(sessionId) ?? 0) + 1;
    this.companionGenerations.set(sessionId, generation);
    this.connectionGenerations.set(sessionId, generation);
    this.ftpSessions.add(sessionId);
    try {
      await this.ensureListeners();
      await invoke("ftp_connect_companion", { sshSessionId, protocol, generation });
    } catch (error) {
      this.connectionGenerations.delete(sessionId);
      this.ftpSessions.delete(sessionId);
      this.connectedSessions.delete(sessionId);
      this.handlers.delete(sessionId);
      throw error;
    }
    this.ftpCompanions.set(sshSessionId, { sessionId, generation, protocol });
    return sessionId;
  }

  async ftpDisconnectCompanion(sshSessionId: string): Promise<void> {
    const companion = this.ftpCompanions.get(sshSessionId);
    if (!companion) return;
    this.ftpCompanions.delete(sshSessionId);
    this.ftpSessions.delete(companion.sessionId);
    this.connectedSessions.delete(companion.sessionId);
    this.pendingResizes.delete(companion.sessionId);
    try {
      await invoke("ftp_disconnect", {
        sessionId: companion.sessionId,
        generation: companion.generation,
      });
    } catch {
      // SSH 已断开时后端可能已经清理掉辅助会话，关闭流程不应因此失败。
    } finally {
      this.connectionGenerations.delete(companion.sessionId);
      this.handlers.delete(companion.sessionId);
    }
  }

  // ===== 本地文件系统 =====
  fsHome() {
    return invoke<string>("fs_home");
  }
  fsDesktop() {
    return invoke<string>("fs_desktop");
  }
  fsClearLocalDenial(path: string, operation: "浏览" | "读取" | "写入" | "重命名" | "删除" = "浏览") {
    return invoke<void>("fs_clear_local_denial", { path, operation });
  }
  fsExists(path: string) {
    return invoke<boolean>("fs_exists", { path });
  }
  fsList(path: string) {
    return invoke<RemoteFileEntry[]>("fs_list", { path });
  }
  fsRead(path: string) {
    return invoke<FileContent>("fs_read", { path });
  }
  fsValidateUpload(name: string, dataBase64: string) {
    return invoke<void>("fs_validate_upload", { name, data: dataBase64 });
  }
  fsWrite(path: string, data: string) {
    return invoke<number>("fs_write", { path, data });
  }
  fsWriteNew(path: string, data: string) {
    // Use the registered command's explicit create-new mode; never check then write.
    return invoke<number>("fs_write", { path, data, createNew: true });
  }
  fsRename(from: string, to: string, overwrite = false) {
    return invoke<void>("fs_rename", { from, to, overwrite });
  }
  fsRemove(path: string, isDir: boolean) {
    return invoke<void>("fs_remove", { path, isDir });
  }
  fsCreate(path: string, isDir: boolean) {
    return invoke<void>("fs_create", { path, isDir });
  }
  draftDirDefault() {
    return invoke<string>("draft_dir_default");
  }
  draftLoad(dir: string) {
    return invoke<EditorFile[]>("draft_load", { dir });
  }
  draftSave(dir: string, files: EditorFile[]) {
    return invoke<void>("draft_save", { dir, files });
  }
  async draftPickDir(current: string): Promise<string | null> {
    const picked = await open({
      directory: true,
      multiple: false,
      defaultPath: current || undefined,
      title: "选择本地草稿保存文件夹",
    });
    return typeof picked === "string" && picked ? picked : null;
  }

  // ===== 资源监控 =====
  collectMonitor(sessionId: string, generation?: number) {
    return invoke<MonitorSnapshot>("monitor_collect", { sessionId, generation: generation ?? this.currentGeneration(sessionId) });
  }

  // ===== 进程结束监控 =====
  processWatchAdd(sessionId: string, generation: number, pid: string, label: string) {
    return invoke<string>("process_watch_add", { sessionId, generation, pid, label });
  }
  processWatchRemove(id: string) {
    return invoke<void>("process_watch_remove", { id });
  }
  processWatchList() {
    return invoke<ProcessWatchStatus[]>("process_watch_list");
  }
  processWatchSubscribe(listener: (event: ProcessWatchEvent) => void): () => void {
    let disposed = false;
    let unlisteners: Array<() => void> = [];
    const registers = Promise.all([
      listen<{ watch: ProcessWatchStatus }>("process://watch", (e) => {
        listener({ type: "update", watch: e.payload.watch });
      }),
      listen<{ watch: ProcessWatchStatus; notified: boolean; foreground: boolean }>("process://finished", (e) => {
        listener({
          type: "finished",
          watch: e.payload.watch,
          notified: e.payload.notified,
          foreground: e.payload.foreground,
        });
      }),
    ]);
    void registers.then((fns) => {
      if (disposed) fns.forEach((fn) => fn());
      else unlisteners = fns;
    }).catch(() => {});
    return () => {
      disposed = true;
      unlisteners.forEach((fn) => fn());
      unlisteners = [];
    };
  }

  // ===== 凭据：密码交给后端 DPAPI 加密，明文不回传前端 =====
  secretSet(id: string, password: string, host: string, port: number, username: string) {
    return invoke<void>("secret_set", { id, password, host, port, username });
  }
  secretHas(id: string) {
    return invoke<boolean>("secret_has", { id });
  }
  secretRemove(id: string) {
    return invoke<void>("secret_remove", { id });
  }
  keyPassphraseSet(id: string, passphrase: string, host: string, port: number, username: string) {
    return invoke<void>("key_passphrase_set", { id, passphrase, host, port, username });
  }
  keyPassphraseHas(id: string) {
    return invoke<boolean>("key_passphrase_has", { id });
  }
  keyPassphraseRemove(id: string) {
    return invoke<void>("key_passphrase_remove", { id });
  }
}
