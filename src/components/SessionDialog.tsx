import { useEffect, useMemo, useState } from "react";
import { Command, Eye, EyeOff, FolderOpen, PlugZap, Save, SquareTerminal, Terminal, X } from "lucide-react";
import { useAppStore } from "../store";
import { driver } from "../drivers";
import { AUTH_METHODS, COLOR_LABELS } from "../constants";
import {
  defaultTransferPort,
  initialConnectionChoice,
  type ConnectionDialogKind,
  type StandaloneFtpProtocol,
} from "../protocols";
import type { AuthType, LocalShell, SessionConfig } from "../types";
import { useModal } from "../useModal";

interface Props {
  editing?: SessionConfig;
  onClose: () => void;
}

export function SessionDialog({ editing, onClose }: Props) {
  const upsert = useAppStore((s) => s.upsertSession);
  const openWorkspace = useAppStore((s) => s.openWorkspace);
  const showToast = useAppStore((s) => s.showToast);
  const folders = useAppStore((s) => s.folders);
  const sessions = useAppStore((s) => s.sessions);
  const dialogRef = useModal<HTMLDivElement>(onClose);

  // 可选工作区 = 侧栏已有的工作区（含空工作区）+ 连接里出现过的工作区，去重保序
  const workspaceNames = useMemo(() => {
    const names: string[] = [];
    const push = (v?: string) => {
      const n = (v ?? "").trim();
      if (n && !names.includes(n)) names.push(n);
    };
    folders.forEach(push);
    sessions.forEach((s) => push(s.directory));
    push(editing?.directory);
    return names;
  }, [folders, sessions, editing]);

  const hasWorkspace = workspaceNames.length > 0;
  const legacyTransferEditing = editing?.type === "transfer";

  const initialChoice = initialConnectionChoice(editing);
  const [kind, setKind] = useState<ConnectionDialogKind>(initialChoice.kind);
  const [localShell, setLocalShell] = useState<LocalShell>(
    editing?.type === "local" ? (editing.localShell ?? "powershell") : "powershell",
  );
  const [ftpProtocol, setFtpProtocol] = useState<StandaloneFtpProtocol>(initialChoice.ftpProtocol);
  const [name, setName] = useState(editing?.name ?? "");
  const [directory, setDirectory] = useState(editing?.directory ?? workspaceNames[0] ?? "");
  const [host, setHost] = useState(editing?.host ?? "");
  const [port, setPort] = useState(String(
    editing?.port
      ?? (initialChoice.kind === "ftp" ? defaultTransferPort(initialChoice.ftpProtocol) : 22),
  ));
  const [username, setUsername] = useState(editing?.username ?? "root");
  const [auth, setAuth] = useState<AuthType>(editing?.authMethod ?? "password");
  const [password, setPassword] = useState(editing?.password ?? "");
  const [passphrase, setPassphrase] = useState(editing?.keyPassphrase ?? "");
  const [keyPath, setKeyPath] = useState(editing?.privateKeyPath ?? "");
  const [color, setColor] = useState(editing?.color ?? "#3b6ef5");
  const [showPwd, setShowPwd] = useState(false);
  const [showPassphrase, setShowPassphrase] = useState(false);
  const [hasSavedPassword, setHasSavedPassword] = useState(false);
  const [hasSavedPassphrase, setHasSavedPassphrase] = useState(false);
  const [testing, setTesting] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});

  // 只问后端"有没有存过密码"，不把明文取回前端
  useEffect(() => {
    let alive = true;
    if (editing?.id && auth === "password") {
      void driver.secretHas(editing.id)
        .then((v) => { if (alive) setHasSavedPassword(v); })
        .catch(() => { if (alive) setHasSavedPassword(false); });
    } else {
      setHasSavedPassword(false);
    }
    return () => { alive = false; };
  }, [editing?.id, auth]);

  useEffect(() => {
    let alive = true;
    if (editing?.id && auth === "privateKey") {
      void driver.keyPassphraseHas(editing.id)
        .then((v) => { if (alive) setHasSavedPassphrase(v); })
        .catch(() => { if (alive) setHasSavedPassphrase(false); });
    } else {
      setHasSavedPassphrase(false);
    }
    return () => { alive = false; };
  }, [editing?.id, auth]);

  const previousDefaultPort = () => (
    kind === "local" ? null : kind === "ssh" ? 22 : defaultTransferPort(ftpProtocol)
  );

  // 只在端口还是上一选项的默认值时跟着切换，手动改过的自定义端口保持不变。
  const followDefaultPort = (nextDefault: number) => {
    const previous = previousDefaultPort();
    if (port === "" || previous === null || port === String(previous)) setPort(String(nextDefault));
  };

  const chooseSsh = () => {
    if (kind === "local" && (name === "PowerShell" || name === "命令提示符")) setName("");
    followDefaultPort(22);
    setKind("ssh");
  };

  const chooseFile = (next: StandaloneFtpProtocol = ftpProtocol) => {
    if (kind === "local" && (name === "PowerShell" || name === "命令提示符")) setName("");
    followDefaultPort(defaultTransferPort(next));
    if (auth !== "none") setAuth("password");
    setKind("ftp");
    setFtpProtocol(next);
  };

  const chooseLocal = (shell: LocalShell) => {
    if (!name.trim()) setName(shell === "cmd" ? "命令提示符" : "PowerShell");
    setLocalShell(shell);
    setKind("local");
  };

  const validate = () => {
    const e: Record<string, string> = {};
    if (!name.trim()) e.name = "请输入名称";
    if (!directory.trim()) e.directory = "请先新建并选择一个工作区";
    if (kind !== "local") {
      if (!host.trim()) e.host = "请输入主机地址";
      if (!/^\d+$/.test(port) || +port < 1 || +port > 65535) e.port = "端口无效";
    }
    setErrors(e);
    return Object.keys(e).length === 0;
  };

  const build = (): SessionConfig => {
    if (kind === "local") {
      return {
        id: editing?.id ?? `local-${localShell}-${Date.now()}`,
        type: "local",
        name: name.trim(), directory: directory.trim(),
        host: "localhost", port: 0, username: "",
        authMethod: "none",
        localShell,
        color, createdAt: editing?.createdAt ?? Date.now(),
      };
    }
    const effectiveAuth = kind === "ftp" && auth !== "none" ? "password" : auth;
    return {
      id: editing?.id ?? `s-${Date.now()}`,
      type: kind === "ftp" ? "transfer" : "ssh",
      protocol: kind === "ftp" ? ftpProtocol : undefined,
      name: name.trim(), directory: directory.trim(),
      host: host.trim(), port: +port, username: username.trim(),
      authMethod: effectiveAuth,
      password: effectiveAuth === "password" ? password : undefined,
      keyPassphrase: kind === "ssh" && effectiveAuth === "privateKey" ? passphrase : undefined,
      privateKeyPath: kind === "ssh" && effectiveAuth === "privateKey" ? keyPath : undefined,
      color, createdAt: editing?.createdAt ?? Date.now(),
    };
  };

  const save = () => {
    if (!validate()) return;
    upsert(build());
    showToast("已保存连接配置", "success");
    onClose();
  };

  const saveAndConnect = () => {
    if (!validate()) return;
    const cfg = build();
    upsert(cfg);
    openWorkspace(cfg);
    onClose();
  };

  const test = async () => {
    if (!host.trim()) { showToast("请先填写主机地址", "error"); return; }
    if (!/^\d+$/.test(port) || +port < 1 || +port > 65535) { showToast("端口无效", "error"); return; }
    if (testing) return;
    setTesting(true);
    try {
      // 测试用表单当前值；编辑已保存连接且密码留空时，后端会从凭据库取回（带绑定校验）
      const cfg: SessionConfig = {
        ...build(),
        // build() 要求名称/工作区，但测试连接只需要地址与认证信息，这里放宽
        name: name.trim() || "测试连接",
        directory: directory.trim() || "测试",
        id: editing?.id ?? `test-${Date.now()}`,
        secretId: editing?.id,
      };
      const message = await driver.testConnection(cfg);
      showToast(message, "success");
    } catch (e) {
      showToast(`测试连接失败：${String(e)}`, "error");
    } finally {
      setTesting(false);
    }
  };

  const clearSavedPassword = () => {
    if (!editing) return;
    void driver.secretRemove(editing.id).then(() => {
      setHasSavedPassword(false);
      showToast("已清除该连接保存的密码", "success");
    }).catch((e) => showToast(`清除失败: ${String(e)}`, "error"));
  };

  const clearSavedPassphrase = () => {
    if (!editing) return;
    void driver.keyPassphraseRemove(editing.id).then(() => {
      setHasSavedPassphrase(false);
      showToast("已清除该连接保存的私钥口令", "success");
    }).catch((e) => showToast(`清除失败: ${String(e)}`, "error"));
  };

  return (
    <div className="modal-overlay" onPointerDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="modal" role="dialog" aria-modal="true" aria-labelledby="session-title" ref={dialogRef}>
        <div className="modal-head">
          <div>
            <h2 id="session-title">{editing ? "Edit Connection" : "New Connection"}</h2>
          </div>
          <button className="icon-btn" aria-label="关闭" onClick={onClose}><X size={18} /></button>
        </div>

        <div className="modal-body">
          <div className="form-grid">
            <div className="field wide">
              <span>连接方式</span>
              <div className="proto-choices" role="group" aria-label="连接方式">
                {legacyTransferEditing && (
                  <button
                    type="button"
                    className={`proto-choice ${kind === "ftp" ? "on" : ""}`}
                    aria-pressed={kind === "ftp"}
                    title="编辑旧版独立文件传输连接"
                    onClick={() => chooseFile()}
                  ><FolderOpen size={15} /> 文件传输</button>
                )}
                <button
                  type="button"
                  className={`proto-choice ${kind === "ssh" ? "on" : ""}`}
                  aria-pressed={kind === "ssh"}
                  onClick={chooseSsh}
                ><SquareTerminal size={15} /> SSH 连接</button>
                <button
                  type="button"
                  className={`proto-choice ${kind === "local" && localShell === "powershell" ? "on" : ""}`}
                  aria-pressed={kind === "local" && localShell === "powershell"}
                  onClick={() => chooseLocal("powershell")}
                ><Terminal size={15} /> PowerShell</button>
                <button
                  type="button"
                  className={`proto-choice ${kind === "local" && localShell === "cmd" ? "on" : ""}`}
                  aria-pressed={kind === "local" && localShell === "cmd"}
                  onClick={() => chooseLocal("cmd")}
                ><Command size={15} /> CMD</button>
              </div>
              {kind === "ftp" ? (
                <div className="proto-detail">
                  <span className="proto-detail-label">传输方式</span>
                  <div className="proto-subchoices" role="group" aria-label="传输方式">
                    <button
                      type="button"
                      className={`proto-subchoice ${ftpProtocol === "ftps" ? "on" : ""}`}
                      aria-pressed={ftpProtocol === "ftps"}
                      onClick={() => chooseFile("ftps")}
                    >FTPS 标准 · 推荐</button>
                    <button
                      type="button"
                      className={`proto-subchoice ${ftpProtocol === "ftps-implicit" ? "on" : ""}`}
                      aria-pressed={ftpProtocol === "ftps-implicit"}
                      onClick={() => chooseFile("ftps-implicit")}
                    >FTPS 隐式 · 旧设备</button>
                    <button
                      type="button"
                      className={`proto-subchoice ${ftpProtocol === "ftp" ? "on" : ""}`}
                      aria-pressed={ftpProtocol === "ftp"}
                      onClick={() => chooseFile("ftp")}
                    >FTP 明文 · 不加密</button>
                  </div>
                  <p className="proto-tip">
                    {ftpProtocol === "ftps"
                      ? "加密账号、密码和文件内容，大多数服务器都用它，端口 21。"
                      : ftpProtocol === "ftps-implicit"
                        ? "适用于少数旧服务器，连接开始就启用加密，端口通常是 990。"
                        : "不加密传输，账号和文件内容可能被截获，仅在服务器不支持 FTPS 时使用。"}
                  </p>
                </div>
              ) : kind === "ssh" ? (
                <p className="proto-tip">连接后自动打开内置文件面板，可随时在 SFTP、FTPS 和 FTP 之间切换。</p>
              ) : null}
            </div>

            <label className="field">
              <span>名称 <b>*</b></span>
              <input autoFocus value={name} onChange={(e) => { setName(e.target.value); setErrors((x) => ({ ...x, name: "" })); }} />
              {errors.name && <small className="err">{errors.name}</small>}
            </label>

            <label className="field">
              <span>工作区 <b>*</b></span>
              <select value={directory} onChange={(e) => { setDirectory(e.target.value); setErrors((x) => ({ ...x, directory: "" })); }} disabled={!hasWorkspace}>
                {!hasWorkspace && <option value="">尚无工作区，请先新建</option>}
                {workspaceNames.map((n) => <option key={n} value={n}>{n}</option>)}
              </select>
              {errors.directory && <small className="err">{errors.directory}</small>}
            </label>

            {kind === "local" ? (
              <div className="field wide">
                <div className="local-shell-note">
                  <span className="local-shell-icon"><Terminal size={17} /></span>
                  <div>
                    <b>本机 {localShell === "cmd" ? "命令提示符 (CMD)" : "PowerShell"}</b>
                    <small>直接在当前 Windows 用户下启动，无需填写主机、端口或密码。</small>
                  </div>
                </div>
              </div>
            ) : (
              <>
            <label className="field wide">
              <span>主机地址 <b>*</b></span>
              <input value={host} onChange={(e) => { setHost(e.target.value); setErrors((x) => ({ ...x, host: "" })); }} spellCheck={false} />
              {errors.host && <small className="err">{errors.host}</small>}
            </label>

            <label className="field">
              <span>端口</span>
              <input value={port} onChange={(e) => { setPort(e.target.value); setErrors((x) => ({ ...x, port: "" })); }} inputMode="numeric" />
              {errors.port && <small className="err">{errors.port}</small>}
            </label>

            <label className="field">
              <span>用户名</span>
              <input value={username} onChange={(e) => setUsername(e.target.value)} />
            </label>

            <div className="field wide">
              <span>认证方式</span>
              <div className="seg-group wrap">
                {AUTH_METHODS.filter((a) => kind === "ssh" || a.value === "password" || a.value === "none").map((a) => (
                  <button key={a.value} className={`seg ${auth === a.value ? "on" : ""}`} onClick={() => setAuth(a.value)}>{a.label}</button>
                ))}
              </div>
            </div>

            {auth === "password" && (
              <label className="field wide">
                <span>密码</span>
                <div className="input-with-action">
                  <input
                    type={showPwd ? "text" : "password"}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                  />
                  <button className="icon-btn" title={showPwd ? "隐藏" : "显示"} onClick={() => setShowPwd((v) => !v)}>
                    {showPwd ? <EyeOff size={16} /> : <Eye size={16} />}
                  </button>
                </div>
                {hasSavedPassword && (
                  <button type="button" className="link-btn" onClick={clearSavedPassword}>清除已保存密码</button>
                )}
              </label>
            )}

            {kind === "ssh" && auth === "privateKey" && (
              <>
                <label className="field wide">
                  <span>私钥路径</span>
                  <input value={keyPath} onChange={(e) => setKeyPath(e.target.value)} spellCheck={false} />
                </label>
                <label className="field wide">
                  <span>私钥口令</span>
                  <div className="input-with-action">
                    <input
                      type={showPassphrase ? "text" : "password"}
                      aria-label="私钥口令"
                      value={passphrase}
                      onChange={(e) => setPassphrase(e.target.value)}
                    />
                    <button type="button" className="icon-btn" title={showPassphrase ? "隐藏" : "显示"} onClick={() => setShowPassphrase((v) => !v)}>
                      {showPassphrase ? <EyeOff size={16} /> : <Eye size={16} />}
                    </button>
                  </div>
                  {hasSavedPassphrase && (
                    <button type="button" className="link-btn" onClick={clearSavedPassphrase}>清除已保存口令</button>
                  )}
                </label>
              </>
            )}
              </>
            )}

            <div className="field wide">
              <span>标记颜色</span>
              <div className="color-row">
                {COLOR_LABELS.map((c) => (
                  <button key={c.value} title={c.label} className={`color-dot ${color === c.value ? "on" : ""}`} style={{ background: c.value }} onClick={() => setColor(c.value)} />
                ))}
              </div>
            </div>
          </div>
        </div>

        <div className="modal-foot">
          {kind !== "local" && (
            <button className="btn ghost" onClick={() => void test()} disabled={testing}><PlugZap size={15} /> {testing ? "测试中…" : "测试连接"}</button>
          )}
          <span className="spacer" />
          <button className="btn secondary" onClick={onClose}>取消</button>
          <button className="btn secondary" onClick={save}><Save size={15} /> 保存</button>
          <button className="btn primary" onClick={saveAndConnect}>保存并连接</button>
        </div>
      </div>
    </div>
  );
}
