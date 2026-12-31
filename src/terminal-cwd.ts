export interface CwdPromptContext {
  username: string;
  host: string;
}

export type CwdSource = "osc7" | "osc1337" | "osc633" | "osc9" | "integration" | "prompt" | "command";

export interface CwdReport {
  path: string;
  source: CwdSource;
  shell?: "posix" | "powershell";
}

const MAX_OSC_BYTES = 16 * 1024;
const MAX_PROMPT_TAIL = 16 * 1024;

function stripAnsi(value: string): string {
  return value
    .replace(/\x1b\][\s\S]*?(?:\x07|\x1b\\)/g, "")
    .replace(/\x9d[\s\S]*?(?:\x07|\x9c)/g, "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b[@-_]/g, "");
}

function normalizePosix(path: string): string {
  const parts: string[] = [];
  for (const part of path.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return `/${parts.join("/")}`;
}

function normalizeWindowsPath(path: string): string {
  const normalized = path.replace(/\//g, "\\");
  const prefix = normalized.slice(0, 3);
  const parts: string[] = [];
  for (const part of normalized.slice(3).split("\\")) {
    if (!part || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return prefix + parts.join("\\");
}

export function normalizeRemotePath(raw: string): string | undefined {
  if (!raw || /[\x00-\x1f\x7f-\x9f]/.test(raw)) return undefined;
  if (raw === "~" || raw.startsWith("~/")) return raw;
  if (raw.startsWith("/")) return normalizePosix(raw);
  if (/^[A-Za-z]:[\\/]/.test(raw)) return normalizeWindowsPath(raw);
  return undefined;
}

/** 归一化 tilde 路径：把 ~ 当 home 占位符，折叠其中的 . 与 .. */
function normalizeTildePath(path: string): string | undefined {
  if (path === "~") return "~";
  if (!path.startsWith("~/")) return normalizeRemotePath(path);
  const parts: string[] = [];
  for (const part of path.slice(2).split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") { parts.pop(); continue; }
    parts.push(part);
  }
  return parts.length ? `~/${parts.join("/")}` : "~";
}

/**
 * 从用户主动输入的 cd 命令里即时推断目标目录。
 *
 * 这条路径刻意不依赖远端提示符/OSC：真实 shell 用 starship、oh-my-zsh 等
 * 自定义提示符时，前端正则拿不到 cwd，但用户敲的 cd 本身就是可信输入。
 * 只要有可信的相对基准就返回路径（可能仍是 ~/xxx 的 tilde 形式），拿不准才返回
 * undefined，继续等远端提示符/OSC 上报，避免误判。
 *
 * home 可能尚未解析（服务器不支持 expand-path，或 SFTP 还没就绪）。此时不能放弃：
 * 用 tilde 形式（~、~/xxx）推进，等 home 到位后由 runtime 统一展开成绝对路径。
 */
export function commandCwd(
  line: string | null,
  currentPath: string,
  home: string | undefined,
): string | undefined {
  if (!line) return undefined;
  const command = line.trim();
  const match = command.match(/^(?:cd|pushd|set-location)\s+(.+)$/i);
  if (!match) return undefined;
  let arg = match[1].trim();
  if ((arg.startsWith('"') && arg.endsWith('"')) || (arg.startsWith("'") && arg.endsWith("'"))) {
    arg = arg.slice(1, -1);
  }
  // 复合命令、变量、通配符等交给远端真实上报，避免静态误判
  if (!arg || /[;&|<>()`$*?\[\]]/.test(arg)) return undefined;
  if (arg === "-") return undefined;

  const base = normalizeRemotePath(currentPath);
  let candidate: string | undefined;
  if (arg === "~") {
    candidate = home ?? "~";
  } else if (arg.startsWith("~/")) {
    candidate = home ? `${home.replace(/\/+$/, "")}/${arg.slice(2)}` : normalizeTildePath(arg);
  } else if (arg.startsWith("/") || /^[A-Za-z]:[\\/]/.test(arg)) {
    candidate = arg;
  } else {
    // 相对路径。基准优先级：当前 cwd（绝对或 tilde 形式）> 已知 home > ~（登录目录）。
    // 都缺失时用 ~ 作基准 —— SSH 登录后默认就在 home，所以 ~/arg 是可信推断。
    let anchor = base || "";
    if (!anchor && home) anchor = home;
    if (!anchor) anchor = "~";
    if (anchor === "~" || anchor.startsWith("~/")) {
      candidate = normalizeTildePath(`${anchor}/${arg}`);
    } else if (/^(\/|[A-Za-z]:[\\/])/.test(anchor)) {
      const separator = anchor.includes("\\") ? "\\" : "/";
      candidate = `${anchor.replace(/[\\/]+$/, "")}${separator}${arg}`;
    }
  }
  if (!candidate) return undefined;
  // tilde 形式单独归一，不让 normalizeRemotePath 原样放行后带残留的 ../
  return candidate === "~" || candidate.startsWith("~/")
    ? normalizeTildePath(candidate)
    : normalizeRemotePath(candidate);
}

function decodePath(raw: string): string | undefined {
  try {
    return normalizeRemotePath(decodeURIComponent(raw));
  } catch {
    return undefined;
  }
}

interface Osc7Path {
  path: string;
  authority: string;
}

function osc7Path(payload: string): Osc7Path | undefined {
  if (!payload.startsWith("file://")) return undefined;
  const rest = payload.slice("file://".length);
  const slash = rest.indexOf("/");
  if (slash < 0) return undefined;
  const path = decodePath(rest.slice(slash));
  if (!path) return undefined;
  return { path, authority: rest.slice(0, slash) };
}

function isIpAddress(host: string): boolean {
  return /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || host.includes(":");
}

function hostMatches(actual: string, expected: string): boolean {
  const normalize = (value: string) => value.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  const a = normalize(actual);
  const e = normalize(expected);
  return !!a && !!e && a === e;
}

interface PromptMatch {
  path: string;
  end: number;
  shell: "posix" | "powershell";
}

interface SubmittedCommand {
  line: string | null;
  acceptPrompt: boolean;
  allowResync: boolean;
}

export class TerminalCwdParser {
  private context: CwdPromptContext;
  private osc = "";
  private inOsc = false;
  private oscOverflow = false;
  private oscEsc = false;
  private plainEsc = false;
  private promptTail = "";
  private expectPrompt = true;
  private pendingPrompts = 1;
  private commandQueue: SubmittedCommand[] = [];
  private trustedHost = "";
  private promptHost = "";
  private commandActive = true;
  private hasSubmittedCommand = false;
  private oscCommandStarted = false;
  private unmatchedDirectory: string | null = null;
  private lastPath = "";
  private initialPromptPending = true;

  constructor(context: CwdPromptContext) {
    this.context = context;
  }

  setContext(context: CwdPromptContext) {
    if (context.host !== this.context.host || context.username !== this.context.username) {
      this.trustedHost = "";
      this.promptHost = "";
    }
    this.context = context;
  }

  noteCommand(line: string | null, acceptPrompt = true) {
    this.enqueueCommand(line, acceptPrompt, false);
  }

  notePaste() {
    this.enqueueCommand(null, true, true);
  }

  private enqueueCommand(line: string | null, acceptPrompt: boolean, allowResync: boolean) {
    if (this.commandQueue.length >= 256) this.commandQueue.shift();
    if (this.unmatchedDirectory && this.commandQueue.length === 0) this.unmatchedDirectory = null;
    this.commandQueue.push({ line, acceptPrompt, allowResync });
    this.hasSubmittedCommand = true;
    this.commandActive = true;
    this.oscCommandStarted = false;
    this.pendingPrompts = Math.min(this.pendingPrompts + 1, 257);
    this.expectPrompt = true;
    this.promptTail = "";
  }

  reset() {
    this.osc = "";
    this.inOsc = false;
    this.oscOverflow = false;
    this.oscEsc = false;
    this.plainEsc = false;
    this.promptTail = "";
    this.expectPrompt = true;
    this.pendingPrompts = 1;
    this.commandQueue = [];
    this.trustedHost = "";
    this.promptHost = "";
    this.commandActive = true;
    this.hasSubmittedCommand = false;
    this.oscCommandStarted = false;
    this.unmatchedDirectory = null;
    this.lastPath = "";
    this.initialPromptPending = true;
  }

  feed(data: string): CwdReport[] {
    const reports: CwdReport[] = [];
    let plain = "";
    let i = 0;
    while (i < data.length) {
      const ch = data[i];
      if (!this.inOsc && this.plainEsc) {
        this.plainEsc = false;
        if (ch === "]") {
          this.inOsc = true;
          this.osc = "";
          this.oscOverflow = false;
          this.oscEsc = false;
          i += 1;
          continue;
        }
        plain += "\x1b";
      }
      if (!this.inOsc && ch === "\x1b") {
        if (data[i + 1] === "]") {
          this.inOsc = true;
          this.osc = "";
          this.oscOverflow = false;
          this.oscEsc = false;
          i += 2;
          continue;
        }
        if (i + 1 === data.length) {
          this.plainEsc = true;
          i += 1;
          continue;
        }
      }
      if (!this.inOsc && ch === "\x9d") {
        this.inOsc = true;
        this.osc = "";
        this.oscOverflow = false;
        this.oscEsc = false;
        i += 1;
        continue;
      }
      if (!this.inOsc) {
        plain += ch;
        i += 1;
        continue;
      }
      if (this.oscEsc) {
        if (ch === "\\") {
          this.finishOsc(reports);
          i += 1;
          continue;
        }
        this.oscEsc = false;
        if (this.osc.length < MAX_OSC_BYTES) this.osc += "\x1b";
        else this.oscOverflow = true;
      }
      if (ch === "\x07" || ch === "\x9c") {
        this.finishOsc(reports);
        i += 1;
        continue;
      }
      if (ch === "\x1b") {
        if (data[i + 1] === "\\") {
          this.finishOsc(reports);
          i += 2;
          continue;
        }
        if (i + 1 === data.length) {
          this.oscEsc = true;
          i += 1;
          continue;
        }
      }
      if (this.osc.length < MAX_OSC_BYTES) this.osc += ch;
      else this.oscOverflow = true;
      i += 1;
    }

    this.promptTail = (this.promptTail + plain).slice(-MAX_PROMPT_TAIL);
    if (this.expectPrompt) this.parsePrompts(reports);
    return reports;
  }

  private acceptOscAuthority(authority: string): boolean {
    const host = authority.trim().toLowerCase();
    const localAuthority = !host || host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
    if (localAuthority) return !this.commandActive;
    if (this.trustedHost) return hostMatches(host, this.trustedHost);
    if (hostMatches(host, this.context.host)) {
      this.trustedHost = authority;
      return true;
    }
    if (!this.commandActive && this.pendingPrompts === 1 && this.commandQueue.length === 0 && isIpAddress(this.context.host)) {
      this.trustedHost = authority;
      return true;
    }
    return false;
  }

  private finishOsc(reports: CwdReport[]) {
    const payload = this.osc;
    const overflow = this.oscOverflow;
    this.osc = "";
    this.inOsc = false;
    this.oscOverflow = false;
    this.oscEsc = false;
    if (overflow) return;

    // MSSH 在 bash/zsh/fish 的每次提示符前由远端 shell 直接上报 $PWD。
    // 这是服务端确认值，不受自定义提示符、别名、复合命令或失败的 cd 影响。
    if (payload.startsWith("6973;MSSH_CWD;")) {
      const path = normalizeRemotePath(payload.slice("6973;MSSH_CWD;".length));
      if (path) reports.push({ path, source: "integration" });
      return;
    }
    if (payload.startsWith("7;")) {
      const value = osc7Path(payload.slice(2));
      if ((!this.commandActive || !this.hasSubmittedCommand) && value && this.acceptOscAuthority(value.authority)) {
        reports.push({ path: value.path, source: "osc7" });
      }
      return;
    }
    if (payload.startsWith("1337;")) {
      const value = payload.slice("1337;".length);
      if (!this.commandActive && value.startsWith("CurrentDir=")) {
        const path = decodePath(value.slice("CurrentDir=".length));
        if (path) reports.push({ path, source: "osc1337" });
      }
      return;
    }
    if (payload.startsWith("633;")) {
      if (!this.commandActive) {
        for (const field of payload.slice("633;".length).split(";")) {
          if (field.startsWith("Cwd=")) {
            const path = decodePath(field.slice(4));
            if (path) reports.push({ path, source: "osc633" });
            break;
          }
        }
      }
      return;
    }
    if (payload.startsWith("9;9;")) {
      if (!this.commandActive || !this.hasSubmittedCommand) {
        let raw = payload.slice(4);
        if ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))) raw = raw.slice(1, -1);
        const path = normalizeRemotePath(raw);
        if (path) reports.push({ path, source: "osc9" });
      }
      return;
    }
    if (payload.startsWith("133;")) {
      const marker = payload.charAt(4);
      if (marker === "C") {
        this.commandActive = true;
        this.oscCommandStarted = true;
        this.expectPrompt = false;
      }
      if (marker === "D" && this.oscCommandStarted) {
        this.oscCommandStarted = false;
        this.commandActive = false;
        if (this.pendingPrompts > 0) this.pendingPrompts -= 1;
        this.commandQueue.shift();
        this.unmatchedDirectory = null;
        this.promptTail = "";
        this.expectPrompt = this.pendingPrompts > 0;
      }
      if (marker === "B") {
        if (!this.hasSubmittedCommand) this.commandActive = false;
        this.expectPrompt = true;
      }
    }
  }

  private isDirectoryCommand(line: string | null): boolean {
    if (!line) return false;
    const command = line.trim();
    if (!/^(?:cd|pushd|popd|set-location)(?:\s|$)/i.test(command)) return false;
    return !/[;&|<>()`$*?\[\]]/.test(command);
  }

  private expectedAbsolutePath(line: string | null): string | undefined {
    if (!line) return undefined;
    const match = line.trim().match(/^cd\s+(.+)$/i);
    if (!match) return undefined;
    let arg = match[1].trim();
    if ((arg.startsWith('"') && arg.endsWith('"')) || (arg.startsWith("'") && arg.endsWith("'"))) arg = arg.slice(1, -1);
    if (!arg || arg === "-" || /[;&|<>()`$*?\[\]]/.test(arg)) return undefined;
    if (arg.startsWith("~")) return undefined;
    if (/^[A-Za-z]:[\\/]/.test(arg)) return normalizeRemotePath(arg);
    if (!arg.startsWith("/") && (!this.lastPath || this.lastPath.startsWith("~"))) return undefined;
    const separator = this.lastPath.includes("\\") ? "\\" : "/";
    const candidate = arg.startsWith("/") ? arg : `${this.lastPath.replace(/[\\/]+$/, "")}${separator}${arg}`;
    const path = normalizeRemotePath(candidate);
    return path && (path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path)) ? path : undefined;
  }

  private parsePrompts(reports: CwdReport[]) {
    const clean = stripAnsi(this.promptTail).replace(/\r/g, "\n");
    const lines = clean.split("\n");
    let consumed = -1;
    let reported = false;
    let consumedUnknown = false;
    for (let i = 0; i < lines.length && (this.pendingPrompts > 0 || this.unmatchedDirectory !== null); i += 1) {
      const line = lines[i].trimEnd();
      const match = this.matchPrompt(line);
      if (!match) continue;
      if (this.initialPromptPending) {
        reports.push({ path: match.path, source: "prompt", shell: match.shell });
        this.lastPath = match.path;
        this.initialPromptPending = false;
        reported = true;
        consumed = i;
        if (this.pendingPrompts > 0) this.pendingPrompts -= 1;
        continue;
      }
      const command = this.commandQueue[0];
      if (command === undefined && this.unmatchedDirectory) {
        const expectedPath = this.expectedAbsolutePath(this.unmatchedDirectory);
        const actualPath = normalizeRemotePath(match.path);
        if (expectedPath && actualPath === expectedPath) {
          reports.push({ path: match.path, source: "prompt", shell: match.shell });
          this.lastPath = match.path;
            this.unmatchedDirectory = null;
          reported = true;
          consumed = i;
        }
        continue;
      }
      const rest = line.slice(match.end).trimStart();
      const expectedEcho = command ? command.line : undefined;
      if (rest && expectedEcho !== null && (expectedEcho === undefined || !expectedEcho.startsWith(rest))) continue;
      // 命令行未知（Tab 补全、↑ 历史回放、粘贴等）时拿不到命令文本，不能靠命令反推目录；
      // 但命令执行完停在输出末尾的提示符就是 shell 的新 cwd，应当采纳，否则文件面板永远
      // 停在旧目录。只认「行尾提示符」：提示符后没有其他内容、后面也没有非空行，避免把
      // 命令输出里碰巧同形的行（如 cat 的文件末尾）当成提示符。
      const unknownTailPrompt = command !== undefined
        && command.line === null
        && !rest
        && lines.slice(i + 1).every((later) => !later.trim());
      const directoryCommand = this.isDirectoryCommand(command?.line ?? null);
      const canReport = command === undefined
        ? !this.hasSubmittedCommand
        : command.acceptPrompt && (directoryCommand || unknownTailPrompt);
      if (canReport) {
        const expectedPath = this.expectedAbsolutePath(command?.line ?? null);
        const actualPath = normalizeRemotePath(match.path);
        const homePrefixes = [`/home/${this.context.username}`, `/Users/${this.context.username}`];
        if (this.context.username === "root") homePrefixes.push("/root");
        const tildeMatches = !!actualPath?.startsWith("~/")
          && homePrefixes.some((home) => expectedPath === `${home}${actualPath.slice(1)}`);
        if (expectedPath && actualPath && expectedPath !== actualPath && !tildeMatches) {
          const previousPath = normalizeRemotePath(this.lastPath);
          const unchanged = actualPath === previousPath
            || (!!actualPath.startsWith("~/") && homePrefixes.some((home) => previousPath === `${home}${actualPath.slice(1)}`))
            || (!!previousPath?.startsWith("~/") && homePrefixes.some((home) => actualPath === `${home}${previousPath.slice(1)}`));
          if (!unchanged) {
            this.unmatchedDirectory = command?.line ?? null;
            this.commandQueue.shift();
            consumed = i;
            if (this.pendingPrompts > 0) this.pendingPrompts -= 1;
            continue;
          }
        }
        reports.push({ path: match.path, source: "prompt", shell: match.shell });
        this.lastPath = match.path;
        this.unmatchedDirectory = null;
        reported = true;
      }
      if (command?.allowResync) consumedUnknown = true;
      this.commandQueue.shift();
      consumed = i;
      if (this.pendingPrompts > 0) this.pendingPrompts -= 1;
    }
    if (consumed >= 0) this.promptTail = lines.slice(consumed + 1).join("\n");
    if (consumed >= 0) {
      this.expectPrompt = this.pendingPrompts > 0 || this.unmatchedDirectory !== null;
      // Unknown/pasted input cannot itself prove a cwd. Once its trusted prompt
      // boundary is consumed, however, later host-bound OSC metadata may resync.
      this.commandActive = this.expectPrompt || (!reported && !consumedUnknown);
    }
  }

  private acceptPromptHost(user: string | null, host: string): boolean {
    if (hostMatches(host, this.promptHost || this.context.host)) {
      if (!this.promptHost) this.promptHost = host;
      return true;
    }
    if (!this.promptHost && this.pendingPrompts === 1 && this.commandQueue.length === 0 && (user === null || user === this.context.username) && isIpAddress(this.context.host)) {
      this.promptHost = host;
      return true;
    }
    return false;
  }

  private matchPrompt(line: string): PromptMatch | undefined {
    let match = line.match(/^(?:\[[^\]]*\]\s*)?([\w.-]+)@((?:\[[0-9A-Fa-f:.]+\]|[0-9A-Fa-f:.]+|[\w.-]+)):(.+?)([$#%>])(?=\s|$)/);
    if (match) {
      const [, user, host, rawPath] = match;
      if (!this.acceptPromptHost(user, host)) return undefined;
      const path = normalizeRemotePath(rawPath.trim());
      if (path) return { path, end: match[0].length, shell: "posix" as const };
      return undefined;
    }

    match = line.match(/^\[([\w.-]+)@((?:\[[0-9A-Fa-f:.]+\]|[0-9A-Fa-f:.]+|[\w.-]+))\s+(.+?)\]([$#%>])?(?=\s|$)/);
    if (match) {
      const [, user, host, rawPath] = match;
      if (!this.acceptPromptHost(user, host)) return undefined;
      const path = normalizeRemotePath(rawPath.trim());
      if (path) return { path, end: match[0].length, shell: "posix" as const };
      return undefined;
    }

    match = line.match(/^PS\s+([A-Za-z]:[\\/][^>]*?)>(?=\s|$)/);
    if (match) {
      const path = normalizeRemotePath(match[1].trim());
      if (path) {
        return { path, end: match[0].length, shell: "powershell" as const };
      }
    }

    match = line.match(/^(?:\[[^\]]*\]\s*)?((?:\[[0-9A-Fa-f:.]+\]|[0-9A-Fa-f:.]+|[\w.-]+)):(.+?)([$#%>])(?=\s|$)/);
    if (match) {
      const [, host, rawPath] = match;
      if (!this.acceptPromptHost(null, host)) return undefined;
      const path = normalizeRemotePath(rawPath.trim());
      if (path) return { path, end: match[0].length, shell: "posix" as const };
    }
    return undefined;
  }
}
