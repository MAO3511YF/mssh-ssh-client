import type {
  Driver, EditorFile, FileContent, LocalShell, MonitorSnapshot, RemoteFileEntry, SessionConfig, SshEventHandlers, TransferProtocol,
} from "../types";

const FILES: Record<string, string[]> = {
  "/": ["home/", "var/"],
  "/home": ["deploy/"],
  "/home/deploy": ["app/", "logs/", "README.md 1.2K", "docker-compose.yml 890B", "package.json 2.1K", "config.yaml 456B"],
  "/home/deploy/app": [],
  "/home/deploy/logs": [],
  "/var": ["log/"],
  "/var/log": ["syslog 12M", "nginx/ ", "auth.log 340K", "dmesg 88K"],
  "/var/log/nginx": [],
};

/** 浏览器本地 Mock 驱动，让前端在没有 Tauri 后端时也能演示。 */
export class MockDriver implements Driver {
  readonly kind = "mock" as const;
  private handlers = new Map<string, SshEventHandlers>();
  private cwd = new Map<string, string>();
  private previousCwd = new Map<string, string>();
  private lineBuf = new Map<string, string>();
  private localFiles = new Map<string, string>();
  private remoteFiles = new Map<string, string>();
  private localShells = new Map<string, LocalShell>();

  async connect(config: SessionConfig, handlers: SshEventHandlers) {
    this.handlers.set(config.id, handlers);
    this.cwd.set(config.id, "/home/deploy");
    this.previousCwd.delete(config.id);
    this.lineBuf.set(config.id, "");
    const localShell = config.type === "local" ? (config.localShell ?? "powershell") : null;
    if (localShell) this.localShells.set(config.id, localShell);
    else this.localShells.delete(config.id);
    handlers.onStatus(config.id, "connecting");
    await new Promise((r) => setTimeout(r, 420));
    if (this.handlers.get(config.id) !== handlers) return;
    handlers.onStatus(config.id, "connected");
    // 预览模式固定打印一条欢迎信息：真实 SSH 的提示符来自服务器，客户端不该伪造
    if (localShell) {
      const banner = localShell === "cmd"
        ? "Microsoft Windows [版本 10.0.26100.0]\r\n(c) Microsoft Corporation。保留所有权利。\r\n\r\n"
        : "PowerShell 7.5.0\r\n版权所有（C）Microsoft Corporation。保留所有权利。\r\n\r\n";
      handlers.onData(config.id, banner + this.localPrompt(localShell));
    } else {
      const banner = [
        `\x1b[38;2;79;124;255mSSH\x1b[0m 已连接到 \x1b[1m${config.username}@${config.host}\x1b[0m:${config.port}`,
        `工作区: ${config.directory}`,
        "",
      ].join("\r\n");
      handlers.onData(config.id, banner);
      handlers.onData(config.id, `\x1b]7;file://mock/home/deploy\x07deploy@mssh:/home/deploy$ `);
    }
  }

  async testConnection(config: SessionConfig): Promise<string> {
    await new Promise((r) => setTimeout(r, 420));
    if (config.type === "local") return "本地终端无需测试连接";
    return `连接成功：${config.host}:${config.port}（演示模式，${config.authMethod} 认证通过）`;
  }

  write(sessionId: string, data: string) {
    const h = this.handlers.get(sessionId);
    if (!h) return;
    let lastWasCr = false;
    for (const ch of data) {
      if (ch === "\r" || ch === "\n") {
        if (ch === "\n" && lastWasCr) { lastWasCr = false; continue; }
        h.onData(sessionId, "\r\n");
        const line = this.lineBuf.get(sessionId) ?? "";
        this.lineBuf.set(sessionId, "");
        this.execute(sessionId, line);
        lastWasCr = ch === "\r";
        continue;
      }
      lastWasCr = false;
      this.lineBuf.set(sessionId, (this.lineBuf.get(sessionId) ?? "") + ch);
      h.onData(sessionId, ch);
    }
  }

  private resolvePath(sessionId: string, path: string): string {
    const cwd = this.cwd.get(sessionId) ?? "/home/deploy";
    let raw = path.trim() || "/home/deploy";
    if (raw === "~") raw = "/home/deploy";
    else if (raw.startsWith("~/")) raw = `/home/deploy/${raw.slice(2)}`;
    const absolute = raw.startsWith("/") ? raw : `${cwd.replace(/\/+$/, "")}/${raw}`;
    const parts: string[] = [];
    for (const part of absolute.split("/")) {
      if (!part || part === ".") continue;
      if (part === "..") parts.pop();
      else parts.push(part);
    }
    return `/${parts.join("/")}`;
  }

  private execute(sessionId: string, line: string) {
    const h = this.handlers.get(sessionId);
    if (!h) return;
    const localShell = this.localShells.get(sessionId);
    if (localShell) {
      this.executeLocal(sessionId, localShell, line);
      return;
    }
    if (!line.trim()) {
      const cwd = this.cwd.get(sessionId) ?? "/home/deploy";
      h.onData(sessionId, `deploy@mssh:${cwd}$ `);
      return;
    }
    const [cmd, ...args] = line.split(/\s+/);
    let out = "";
    switch (cmd.toLowerCase()) {
      case "help":
        out = [
          "可用命令:",
          "  help        显示帮助",
          "  ls [路径]    列出目录",
          "  pwd         显示当前目录",
          "  cd <路径>    切换目录",
          "  echo <文本>  输出文本",
          "  whoami      当前用户",
          "  clear       清屏",
          "  exit        断开连接",
        ].join("\r\n");
        break;
      case "pwd":
        out = this.cwd.get(sessionId) ?? "/";
        break;
      case "ls": {
        const p = this.resolvePath(sessionId, args[0] ?? ".");
        out = FILES[p]?.join("\r\n") ?? `ls: 无法访问 '${p}': 无此文件或目录`;
        break;
      }
      case "cd": {
        let target = args.join(" ").trim();
        if ((target.startsWith('"') && target.endsWith('"')) || (target.startsWith("'") && target.endsWith("'"))) {
          target = target.slice(1, -1);
        }
        if (target === "-") {
          const previous = this.previousCwd.get(sessionId);
          if (!previous) { out = "cd: OLDPWD 未设置"; break; }
          this.previousCwd.set(sessionId, this.cwd.get(sessionId) ?? "/home/deploy");
          this.cwd.set(sessionId, previous);
          break;
        }
        const p = this.resolvePath(sessionId, target || "~");
        if (FILES[p] === undefined) {
          out = `cd: ${target || "~"}: 无此文件或目录`;
          break;
        }
        this.previousCwd.set(sessionId, this.cwd.get(sessionId) ?? "/home/deploy");
        this.cwd.set(sessionId, p);
        break;
      }
      case "echo":
        out = args.join(" ");
        break;
      case "whoami":
        out = "deploy";
        break;
      case "clear":
        h.onData(sessionId, "\x1b[2J\x1b[H");
        out = "";
        break;
      case "exit":
        h.onStatus(sessionId, "closed");
        h.onClosed(sessionId);
        out = "连接已关闭。";
        break;
      default:
        out = `${cmd}: command not found`;
    }
    if (out) h.onData(sessionId, out + "\r\n");
    const cwd = this.cwd.get(sessionId) ?? "/home/deploy";
    h.onData(sessionId, `\x1b]7;file://mock${cwd}\x07`);
    h.onData(sessionId, `deploy@mssh:${cwd}$ `);
  }

  private localPrompt(shell: LocalShell): string {
    return shell === "cmd" ? "C:\\Users\\Mao> " : "PS C:\\Users\\Mao> ";
  }

  private executeLocal(sessionId: string, shell: LocalShell, line: string) {
    const h = this.handlers.get(sessionId);
    if (!h) return;
    const input = line.trim();
    if (!input) { h.onData(sessionId, this.localPrompt(shell)); return; }
    const [cmd] = input.split(/\s+/);
    let out = "";
    switch (cmd.toLowerCase()) {
      case "echo":
        out = input.slice(cmd.length).trim();
        break;
      case "clear":
      case "cls":
        h.onData(sessionId, "\x1b[2J\x1b[H");
        break;
      case "pwd":
        out = "C:\\Users\\Mao";
        break;
      case "whoami":
        out = "desktop-mao\\mao";
        break;
      case "dir":
      case "ls":
        out = shell === "cmd"
          ? " 驱动器 C 中的卷没有标签。\r\n C:\\Users\\Mao 的目录\r\n\r\n2026/12/29  09:00    <DIR>          Desktop\r\n2026/12/29  09:00    <DIR>          Documents\r\n2026/12/29  09:00    <DIR>          Downloads"
          : "\r\n    Directory: C:\\Users\\Mao\r\n\r\nMode                 LastWriteTime         Length Name\r\n----                 -------------         ------ ----\r\nd----          2026/12/29     09:00                Desktop\r\nd----          2026/12/29     09:00                Documents\r\nd----          2026/12/29     09:00                Downloads";
        break;
      case "date":
        out = new Date().toLocaleString("zh-CN");
        break;
      case "exit":
        h.onStatus(sessionId, "closed");
        h.onClosed(sessionId);
        return;
      default:
        out = shell === "cmd"
          ? `'${cmd}' 不是内部或外部命令，也不是可运行的程序\r\n或批处理文件。`
          : `${cmd} : 无法将“${cmd}”项识别为 cmdlet、函数、脚本文件或可运行程序的名称。`;
    }
    if (out) h.onData(sessionId, out + "\r\n");
    h.onData(sessionId, this.localPrompt(shell));
  }

  resize() {
    // Mock 无需处理
  }

  async disconnect(sessionId: string) {
    const h = this.handlers.get(sessionId);
    h?.onStatus(sessionId, "closed");
    this.handlers.delete(sessionId);
    this.cwd.delete(sessionId);
    this.previousCwd.delete(sessionId);
    this.lineBuf.delete(sessionId);
    this.localShells.delete(sessionId);
  }

  // ===== SFTP：浏览器演示用本地假数据 =====
  async sftpCanonicalize(sessionId: string, path: string): Promise<string> {
    const real = this.resolvePath(sessionId, path || "~");
    if (FILES[real] === undefined && !this.remoteFiles.has(real)) throw new Error(`路径不存在: ${real}`);
    return real;
  }
  async sftpList(sessionId: string, path: string): Promise<RemoteFileEntry[]> {
    const real = this.resolvePath(sessionId, path || "~");
    const names = FILES[real];
    if (!names) throw new Error(`路径不存在: ${real}`);
    return names.map((raw) => {
      const isDir = raw.trim().endsWith("/");
      const parts = raw.trim().split(/\s+/);
      const name = isDir ? raw.trim().replace(/\/$/, "") : parts[0];
      return {
        name,
        size: isDir || parts.length < 2 ? "—" : parts.slice(1).join(" "),
        modified: new Date().toLocaleString("zh-CN", { hour12: false }),
        type: isDir ? "dir" : "file",
        path: `${real === "/" ? "" : real}/${name}`,
      } as RemoteFileEntry;
    });
  }
  async sftpRead(sessionId: string, path: string): Promise<FileContent> {
    const canonicalPath = this.resolvePath(sessionId, path || "~");
    const stored = this.remoteFiles.get(canonicalPath);
    const content = stored
      ? { contentBase64: stored, size: atob(stored).length }
      : {
          contentBase64: btoa(unescape(encodeURIComponent(`# ${canonicalPath}\n\n浏览器演示模式：这是本地模拟内容。\n安装桌面端后将读取真实远程文件。`))),
          size: 0,
        };
    return {
      path: canonicalPath,
      contentBase64: content.contentBase64,
      isText: true,
      size: stored ? content.size : atob(content.contentBase64).length,
    };
  }
  async sftpReadTransfer(_sessionId: string, path: string): Promise<FileContent> {
    await new Promise((r) => setTimeout(r, 620));
    return this.sftpRead(_sessionId, path);
  }
  async sftpWrite(sessionId: string, path: string, data: string): Promise<number> {
    await new Promise((r) => setTimeout(r, 520));
    const real = this.resolvePath(sessionId, path);
    this.remoteFiles.set(real, data);
    return atob(data).length;
  }
  async sftpWriteNew(sessionId: string, path: string, data: string): Promise<number> {
    await new Promise((r) => setTimeout(r, 520));
    const real = this.resolvePath(sessionId, path);
    if (FILES[real] !== undefined || this.remoteFiles.has(real)) throw new Error("远端文件已存在，默认上传拒绝覆盖");
    this.remoteFiles.set(real, data);
    return atob(data).length;
  }
  async sftpRename(): Promise<void> { /* noop */ }
  async sftpRemove(): Promise<void> { /* noop */ }
  async sftpCreate(): Promise<void> { /* noop */ }
  async ftpConnectCompanion(sshSessionId: string, protocol: TransferProtocol): Promise<string> {
    if (protocol === "sftp") return sshSessionId;
    return `${sshSessionId}::ftp`;
  }
  async ftpDisconnectCompanion(): Promise<void> { /* browser demo */ }

  // ===== 本地文件系统：浏览器演示用假数据 =====
  async fsHome(): Promise<string> { return "C:\\Users\\Demo"; }
  async fsDesktop(): Promise<string> { return "C:\\Users\\Demo\\Desktop"; }
  async fsClearLocalDenial(): Promise<void> { /* browser demo */ }
  async fsExists(path: string): Promise<boolean> { return this.localFiles.has(path); }
  async fsList(path: string): Promise<RemoteFileEntry[]> {
    const prefix = path.endsWith("/") || path.endsWith("\\")
      ? path
      : `${path}${path.includes("\\") ? "\\" : "/"}`;
    return [
      { name: "Documents", size: "—", modified: "—", type: "dir", path: `${prefix}Documents` },
      { name: "deploy.sh", size: "1.2K", modified: "—", type: "file", path: `${prefix}deploy.sh` },
      { name: "config.local.yaml", size: "456B", modified: "—", type: "file", path: `${prefix}config.local.yaml` },
    ] as RemoteFileEntry[];
  }
  async fsRead(p: string): Promise<FileContent> {
    await new Promise((r) => setTimeout(r, 420));
    return { path: p, contentBase64: "", isText: true, size: 0 };
  }
  async fsValidateUpload(): Promise<void> { /* browser demo */ }
  async fsWrite(path: string, data: string): Promise<number> {
    await new Promise((r) => setTimeout(r, 420));
    this.localFiles.set(path, data);
    return 0;
  }
  async fsWriteNew(path: string, data: string): Promise<number> {
    await new Promise((r) => setTimeout(r, 420));
    if (this.localFiles.has(path)) throw new Error("目标文件已存在，拒绝覆盖");
    this.localFiles.set(path, data);
    return 0;
  }
  async fsRename(): Promise<void> { /* noop */ }
  async fsRemove(): Promise<void> { /* noop */ }
  async fsCreate(): Promise<void> { /* noop */ }
  private drafts: EditorFile[] = [];
  async draftDirDefault(): Promise<string> { return "C:\\Users\\Demo\\AppData\\Roaming\\com.mssh.desktop\\drafts"; }
  async draftLoad(): Promise<EditorFile[]> { return this.drafts; }
  async draftSave(_dir: string, files: EditorFile[]): Promise<void> { this.drafts = files; }
  async draftPickDir(): Promise<string | null> { return "C:\\Users\\Demo\\Documents\\MSSH-Drafts"; }

  // ===== 监控：复用本地随机生成器，保持浏览器演示 =====
  async collectMonitor(sessionId: string): Promise<MonitorSnapshot> {
    const { mockSnapshot } = await import("../monitor");
    return mockSnapshot(sessionId);
  }

  // ===== 进程结束监控：浏览器演示环境没有系统通知，只提供空实现 =====
  async processWatchAdd(): Promise<string> {
    throw new Error("演示模式不支持进程监控");
  }
  async processWatchRemove(): Promise<void> {}
  async processWatchList() {
    return [];
  }
  processWatchSubscribe(): () => void {
    return () => {};
  }

  // ===== 凭据：浏览器演示环境只放内存，不落盘 =====
  private mockSecrets = new Map<string, string>();
  private mockPassphrases = new Map<string, string>();
  async secretSet(id: string, password: string, _host: string, _port: number, _username: string): Promise<void> {
    this.mockSecrets.set(id, password);
  }
  async secretHas(id: string): Promise<boolean> {
    return this.mockSecrets.has(id);
  }
  async secretRemove(id: string): Promise<void> {
    this.mockSecrets.delete(id);
  }
  async keyPassphraseSet(id: string, passphrase: string, _host: string, _port: number, _username: string): Promise<void> {
    this.mockPassphrases.set(id, passphrase);
  }
  async keyPassphraseHas(id: string): Promise<boolean> {
    return this.mockPassphrases.has(id);
  }
  async keyPassphraseRemove(id: string): Promise<void> {
    this.mockPassphrases.delete(id);
  }
}
