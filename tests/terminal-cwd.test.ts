import assert from "node:assert/strict";
import test from "node:test";
import { TerminalCwdParser, normalizeRemotePath, commandCwd } from "../src/terminal-cwd.ts";

const context = { username: "ubuntu", host: "VM-0-10-ubuntu" };

test("OSC 7 supports BEL, ST, fragmentation and percent decoding", () => {
  const parser = new TerminalCwdParser(context);
  parser.feed("ubuntu@VM-0-10-ubuntu:/home/ubuntu$ ");
  assert.deepEqual(parser.feed("\x1b]7;file://vm-0-10-ubuntu/home/ubuntu/log%20files\x07"), [
    { path: "/home/ubuntu/log files", source: "osc7" },
  ]);
  assert.deepEqual(parser.feed("\x1b]7;file://vm-0-10-ubuntu/var/log\x1b"), []);
  assert.deepEqual(parser.feed("\\"), [{ path: "/var/log", source: "osc7" }]);
  assert.deepEqual(parser.feed("\x1b"), []);
  assert.deepEqual(parser.feed("]7;file://vm-0-10-ubuntu/opt/app\x07"), [
    { path: "/opt/app", source: "osc7" },
  ]);
});

test("OSC compatibility formats stay bound to the remote session", () => {
  const parser = new TerminalCwdParser(context);
  parser.feed("ubuntu@VM-0-10-ubuntu:/home/ubuntu$ ");
  assert.deepEqual(parser.feed("\x1b]1337;CurrentDir=/srv/app\x1b\\"), [
    { path: "/srv/app", source: "osc1337" },
  ]);
  assert.deepEqual(parser.feed("\x1b]633;P;Cwd=/home/ubuntu/project\x07"), [
    { path: "/home/ubuntu/project", source: "osc633" },
  ]);
  assert.deepEqual(parser.feed("\x1b]9;9;C:\\work\\app\x07"), [
    { path: "C:\\work\\app", source: "osc9" },
  ]);
  assert.deepEqual(parser.feed("\x9d7;file://vm-0-10-ubuntu/tmp\x9c"), [
    { path: "/tmp", source: "osc7" },
  ]);
});

test("malformed and control-character paths are rejected", () => {
  const parser = new TerminalCwdParser(context);
  assert.deepEqual(parser.feed("\x1b]7;file://remote/%ZZ\x07"), []);
  assert.deepEqual(parser.feed("\x1b]7;file://remote/tmp%00x\x07"), []);
  assert.deepEqual(parser.feed("\x1b]7;https://remote/tmp\x07"), []);
  assert.equal(normalizeRemotePath("/tmp/\x80escape"), undefined);
  assert.equal(normalizeRemotePath("relative/path"), undefined);
  assert.equal(normalizeRemotePath("/tmp/../var/log"), "/var/log");
});

test("default Ubuntu prompt is parsed without injecting commands", () => {
  const parser = new TerminalCwdParser(context);
  parser.noteCommand("cd /var/log");
  assert.deepEqual(parser.feed("\r\nubuntu@VM-0-10-ubuntu:/var/log$ "), [
    { path: "/var/log", source: "prompt", shell: "posix" },
  ]);
});

test("ANSI colors, tilde prompts and prompt-plus-echo chunks are supported", () => {
  const parser = new TerminalCwdParser(context);
  parser.feed("ubuntu@VM-0-10-ubuntu:/home/ubuntu$ ");
  parser.noteCommand("cd project");
  assert.deepEqual(parser.feed("\r\n\x1b[01;32mubuntu@VM-0-10-ubuntu\x1b[0m:\x1b[01;34m~/project\x1b[0m$ cd project"), [
    { path: "~/project", source: "prompt", shell: "posix" },
  ]);
});

test("ordinary command output cannot masquerade as a prompt", () => {
  const parser = new TerminalCwdParser(context);
  assert.deepEqual(parser.feed("ubuntu@VM-0-10-ubuntu:/home/ubuntu$ "), [
    { path: "/home/ubuntu", source: "prompt", shell: "posix" },
  ]);
  assert.deepEqual(parser.feed("ubuntu@VM-0-10-ubuntu:/tmp$ "), []);
  parser.noteCommand("printf hello");
  assert.deepEqual(parser.feed("hello\r\nubuntu@VM-0-10-ubuntu:/tmp$ "), []);
  assert.deepEqual(parser.feed("\x1b]1337;CurrentDir=/tmp\x1b\\"), []);
});

test("consecutive submitted commands wait for their matching prompts", () => {
  const parser = new TerminalCwdParser(context);
  assert.deepEqual(parser.feed("ubuntu@VM-0-10-ubuntu:/home/ubuntu$ "), [
    { path: "/home/ubuntu", source: "prompt", shell: "posix" },
  ]);
  parser.noteCommand("cd /var/log");
  parser.noteCommand("cd /tmp");
  assert.deepEqual(parser.feed("ubuntu@VM-0-10-ubuntu:/var/log$ "), [
    { path: "/var/log", source: "prompt", shell: "posix" },
  ]);
  assert.deepEqual(parser.feed("ubuntu@VM-0-10-ubuntu:/tmp$ "), [
    { path: "/tmp", source: "prompt", shell: "posix" },
  ]);
  assert.deepEqual(parser.feed("ubuntu@VM-0-10-ubuntu:/not-a-prompt$ "), []);
});

test("oversized OSC sequences are discarded without losing later output", () => {
  const parser = new TerminalCwdParser(context);
  parser.feed("ubuntu@VM-0-10-ubuntu:/home/ubuntu$ ");
  assert.deepEqual(parser.feed(`\x1b]7;file://remote/${"x".repeat(20 * 1024)}\x07`), []);
  assert.deepEqual(parser.feed("\x1b]7;file://vm-0-10-ubuntu/safe\x07"), [
    { path: "/safe", source: "osc7" },
  ]);
});

test("unknown edited input cannot spoof cwd state", () => {
  const parser = new TerminalCwdParser(context);
  parser.feed("ubuntu@VM-0-10-ubuntu:/home/ubuntu$ ");
  parser.noteCommand(null);
  assert.deepEqual(parser.feed("ubuntu@VM-0-10-ubuntu:/tmp$ cd /tmp"), []);
  assert.deepEqual(parser.feed("\x1b]7;file://vm-0-10-ubuntu/tmp\x07"), []);
});

test("a complete prompt followed by partial output in one packet is not missed", () => {
  const parser = new TerminalCwdParser(context);
  parser.noteCommand("cd /tmp");
  assert.deepEqual(parser.feed("ubuntu@VM-0-10-ubuntu:/tmp$ \r\npartial"), [
    { path: "/tmp", source: "prompt", shell: "posix" },
  ]);
});

test("multiple prompts coalesced into one packet are consumed in order", () => {
  const parser = new TerminalCwdParser(context);
  parser.feed("ubuntu@VM-0-10-ubuntu:/home/ubuntu$ ");
  parser.noteCommand("cd /var/log");
  parser.noteCommand("cd /tmp");
  assert.deepEqual(parser.feed("ubuntu@VM-0-10-ubuntu:/var/log$ \r\nubuntu@VM-0-10-ubuntu:/tmp$ "), [
    { path: "/var/log", source: "prompt", shell: "posix" },
    { path: "/tmp", source: "prompt", shell: "posix" },
  ]);
});

test("command output cannot inject hostless cwd metadata", () => {
  const parser = new TerminalCwdParser(context);
  assert.deepEqual(parser.feed("ubuntu@VM-0-10-ubuntu:/home/ubuntu$ "), [
    { path: "/home/ubuntu", source: "prompt", shell: "posix" },
  ]);
  parser.noteCommand("cd /home/ubuntu");
  assert.deepEqual(parser.feed("\x1b]1337;CurrentDir=/tmp\x1b\\"), []);
  assert.deepEqual(parser.feed("\x1b]7;file://vm-0-10-ubuntu/attacker\x07"), []);
  assert.deepEqual(parser.feed("\x1b]7;file://localhost/tmp\x07"), []);
  assert.deepEqual(parser.feed("\x1b]133;D;0\x1b\\\x1b]1337;CurrentDir=/srv/app\x1b\\"), []);
  assert.deepEqual(parser.feed("\r\nubuntu@VM-0-10-ubuntu:/home/ubuntu$ "), [
    { path: "/home/ubuntu", source: "prompt", shell: "posix" },
  ]);
  assert.deepEqual(parser.feed("\x1b]1337;CurrentDir=/srv/app\x1b\\"), [
    { path: "/srv/app", source: "osc1337" },
  ]);
});

test("one unknown pasted submission resynchronizes on later trusted OSC metadata", () => {
  const parser = new TerminalCwdParser(context);
  parser.feed("ubuntu@VM-0-10-ubuntu:/home/ubuntu$ ");
  parser.notePaste();
  assert.deepEqual(parser.feed("cd /var/log\r\ncd /tmp\r\nubuntu@VM-0-10-ubuntu:/tmp$ partial"), []);
  assert.deepEqual(parser.feed("\x1b]7;file://vm-0-10-ubuntu/tmp\x07"), [
    { path: "/tmp", source: "osc7" },
  ]);
});

test("unknown command line (tab completion or history recall) follows the tail prompt", () => {
  const parser = new TerminalCwdParser(context);
  parser.feed("ubuntu@VM-0-10-ubuntu:/home/ubuntu$ ");
  parser.noteCommand(null);
  assert.deepEqual(parser.feed("\r\nubuntu@VM-0-10-ubuntu:~/wenku$ "), [
    { path: "~/wenku", source: "prompt", shell: "posix" },
  ]);
});

test("unknown command line only trusts a prompt that ends the output", () => {
  const parser = new TerminalCwdParser(context);
  parser.feed("ubuntu@VM-0-10-ubuntu:/home/ubuntu$ ");
  parser.noteCommand(null);
  // 命令输出里出现同形文字但后面还有内容：不算完成提示符，必须忽略
  assert.deepEqual(parser.feed("ubuntu@VM-0-10-ubuntu:/tmp$ still output\r\n"), []);
  // 提示符行后面没有非空行时仍可采纳
  parser.noteCommand(null);
  assert.deepEqual(parser.feed("\r\nubuntu@VM-0-10-ubuntu:~/wenku$ "), [
    { path: "~/wenku", source: "prompt", shell: "posix" },
  ]);
});

test("a single-line paste remains unknown when subsequently submitted", () => {
  const parser = new TerminalCwdParser(context);
  parser.feed("ubuntu@VM-0-10-ubuntu:/home/ubuntu$ ");
  parser.notePaste();
  assert.deepEqual(parser.feed("ubuntu@VM-0-10-ubuntu:/tmp$ cd /tmp"), []);
  assert.deepEqual(parser.feed("\x1b]7;file://vm-0-10-ubuntu/tmp\x07"), [
    { path: "/tmp", source: "osc7" },
  ]);
});

test("alternate-screen commands cannot change the outer shell cwd", () => {
  const parser = new TerminalCwdParser(context);
  parser.feed("ubuntu@VM-0-10-ubuntu:/home/ubuntu$ ");
  parser.noteCommand("cd /tmp", false);
  assert.deepEqual(parser.feed("ubuntu@VM-0-10-ubuntu:/tmp$ "), []);
  assert.deepEqual(parser.feed("\x1b]1337;CurrentDir=/tmp\x1b\\"), []);
});

test("a forged cd prompt is ignored without stalling later commands", () => {
  const parser = new TerminalCwdParser(context);
  parser.feed("ubuntu@VM-0-10-ubuntu:/home/ubuntu$ ");
  parser.noteCommand("cd /tmp");
  assert.deepEqual(parser.feed("ubuntu@VM-0-10-ubuntu:/attacker$ "), []);
  assert.deepEqual(parser.feed("\x1b]1337;CurrentDir=/attacker\x1b\\"), []);
  parser.noteCommand("cd /tmp");
  assert.deepEqual(parser.feed("\r\nubuntu@VM-0-10-ubuntu:/tmp$ "), [
    { path: "/tmp", source: "prompt", shell: "posix" },
  ]);
});

test("a failed cd consumes its prompt and keeps tracking", () => {
  const parser = new TerminalCwdParser(context);
  parser.feed("ubuntu@VM-0-10-ubuntu:/home/ubuntu$ ");
  parser.noteCommand("cd /missing");
  assert.deepEqual(parser.feed("ubuntu@VM-0-10-ubuntu:/home/ubuntu$ "), [
    { path: "/home/ubuntu", source: "prompt", shell: "posix" },
  ]);
  parser.noteCommand("cd /tmp");
  assert.deepEqual(parser.feed("ubuntu@VM-0-10-ubuntu:/tmp$ "), [
    { path: "/tmp", source: "prompt", shell: "posix" },
  ]);
});

test("PowerShell prompt identifies shell for safe path quoting", () => {
  const parser = new TerminalCwdParser(context);
  assert.deepEqual(parser.feed("PS C:\\work\\app> "), [
    { path: "C:\\work\\app", source: "prompt", shell: "powershell" },
  ]);
});

test("PowerShell drive and relative cd paths are tracked", () => {
  const parser = new TerminalCwdParser(context);
  parser.feed("PS C:\\work> ");
  parser.noteCommand("cd C:\\tmp");
  assert.deepEqual(parser.feed("PS C:\\tmp> "), [
    { path: "C:\\tmp", source: "prompt", shell: "powershell" },
  ]);
  parser.noteCommand("cd logs");
  assert.deepEqual(parser.feed("PS C:\\tmp\\logs> "), [
    { path: "C:\\tmp\\logs", source: "prompt", shell: "powershell" },
  ]);
});

test("look-alike OSC authorities are rejected", () => {
  const parser = new TerminalCwdParser({ username: "ubuntu", host: "build" });
  parser.feed("ubuntu@build:/home/ubuntu$ ");
  parser.noteCommand("cd /tmp");
  parser.feed("ubuntu@build:/tmp$ ");
  assert.deepEqual(parser.feed("\x1b]7;file://build.evil.invalid/attacker\x07"), []);
});

test("IPv6 prompt hosts are recognized", () => {
  const parser = new TerminalCwdParser({ username: "ubuntu", host: "::1" });
  assert.deepEqual(parser.feed("ubuntu@[::1]:/home/ubuntu$ "), [
    { path: "/home/ubuntu", source: "prompt", shell: "posix" },
  ]);
  parser.noteCommand("cd /tmp");
  assert.deepEqual(parser.feed("ubuntu@::1:/tmp$ "), [
    { path: "/tmp", source: "prompt", shell: "posix" },
  ]);
});

test("quoted Windows Terminal OSC 9 can bootstrap cwd", () => {
  const parser = new TerminalCwdParser({ username: "ubuntu", host: "windows" });
  assert.deepEqual(parser.feed("\x1b]9;9;\"C:\\work\\app\"\x07"), [
    { path: "C:\\work\\app", source: "osc9" },
  ]);
});

test("matching-host OSC 7 bootstraps custom prompts", () => {
  const parser = new TerminalCwdParser(context);
  assert.deepEqual(parser.feed("\x1b]7;file://vm-0-10-ubuntu/home/ubuntu\x07"), [
    { path: "/home/ubuntu", source: "osc7" },
  ]);
});

test("OSC 9 cannot override a cwd during command output", () => {
  const parser = new TerminalCwdParser(context);
  parser.feed("\x1b]7;file://vm-0-10-ubuntu/home/ubuntu\x07");
  parser.noteCommand("echo hello");
  assert.deepEqual(parser.feed("\x1b]9;9;/attacker\x07"), []);
});

test("commands typed before the first prompt keep queue alignment", () => {
  const parser = new TerminalCwdParser(context);
  parser.noteCommand("cd /tmp");
  assert.deepEqual(parser.feed("ubuntu@VM-0-10-ubuntu:/home/ubuntu$ cd /tmp"), [
    { path: "/home/ubuntu", source: "prompt", shell: "posix" },
  ]);
  assert.deepEqual(parser.feed("ubuntu@VM-0-10-ubuntu:/tmp$ "), [
    { path: "/tmp", source: "prompt", shell: "posix" },
  ]);
});

test("PowerShell cd dot segments are normalized", () => {
  const parser = new TerminalCwdParser(context);
  parser.feed("PS C:\\work> ");
  parser.noteCommand("cd ..");
  assert.deepEqual(parser.feed("PS C:\\> "), [
    { path: "C:\\", source: "prompt", shell: "powershell" },
  ]);
});

test("compound commands cannot clear the cwd execution gate", () => {
  const parser = new TerminalCwdParser(context);
  parser.feed("ubuntu@VM-0-10-ubuntu:/home/ubuntu$ ");
  parser.noteCommand("cd /tmp; printf payload");
  assert.deepEqual(parser.feed("ubuntu@VM-0-10-ubuntu:/tmp$ "), []);
  assert.deepEqual(parser.feed("\x1b]7;file://vm-0-10-ubuntu/tmp\x07"), []);
});

test("cwd metadata cannot switch to an untrusted host", () => {
  const parser = new TerminalCwdParser(context);
  assert.deepEqual(parser.feed("ubuntu@VM-0-10-ubuntu:/home/ubuntu$ "), [
    { path: "/home/ubuntu", source: "prompt", shell: "posix" },
  ]);
  parser.noteCommand("cd /tmp");
  assert.deepEqual(parser.feed("\x1b]7;file://evil.example/tmp\x07"), []);
  assert.deepEqual(parser.feed("ubuntu@evil.example:/tmp$ "), []);
  assert.deepEqual(parser.feed("\r\nubuntu@VM-0-10-ubuntu:/tmp$ "), [
    { path: "/tmp", source: "prompt", shell: "posix" },
  ]);
});

test("first-command OSC 9 cannot spoof cwd before a trusted prompt", () => {
  const parser = new TerminalCwdParser(context);
  parser.noteCommand("printf payload");
  assert.deepEqual(parser.feed("\x1b]9;9;/attacker\x07"), []);
});

test("a forged prompt cannot consume a later type-ahead cd result", () => {
  const parser = new TerminalCwdParser(context);
  parser.feed("ubuntu@VM-0-10-ubuntu:/home/ubuntu$ ");
  parser.noteCommand("printf 'ubuntu@VM-0-10-ubuntu:/tmp$ '");
  parser.noteCommand("cd /var/log");
  assert.deepEqual(parser.feed("ubuntu@VM-0-10-ubuntu:/tmp$ "), []);
  assert.deepEqual(parser.feed("\r\nubuntu@VM-0-10-ubuntu:/tmp$ "), []);
  assert.deepEqual(parser.feed("\r\nubuntu@VM-0-10-ubuntu:/var/log$ "), [
    { path: "/var/log", source: "prompt", shell: "posix" },
  ]);
});

test("OSC 133 command boundaries unlock trusted cwd metadata", () => {
  const parser = new TerminalCwdParser(context);
  parser.feed("ubuntu@VM-0-10-ubuntu:/home/ubuntu$ ");
  parser.noteCommand("cd /tmp");
  assert.deepEqual(parser.feed("\x1b]133;C\x1b\\\x1b]9;9;/attacker\x07"), []);
  assert.deepEqual(parser.feed("\x1b]133;D;0\x1b\\\x1b]7;file://vm-0-10-ubuntu/tmp\x07"), [
    { path: "/tmp", source: "osc7" },
  ]);
});

test("startup prompt text cannot establish OSC host trust", () => {
  const parser = new TerminalCwdParser({ username: "ubuntu", host: "192.0.2.10" });
  parser.feed("ubuntu@login.example:/home/ubuntu$ ");
  assert.deepEqual(parser.feed("\x1b]7;file://login.example/attacker\x07"), []);
});

test("host-only POSIX prompt tracks the screenshot initial cwd and relative cd", () => {
  const parser = new TerminalCwdParser({ username: "ubuntu", host: "10-ubuntu" });
  assert.deepEqual(parser.feed("10-ubuntu:~$ "), [
    { path: "~", source: "prompt", shell: "posix" },
  ]);
  parser.noteCommand("cd wenku/");
  assert.deepEqual(parser.feed("\r\n10-ubuntu:~/wenku$ "), [
    { path: "~/wenku", source: "prompt", shell: "posix" },
  ]);
  parser.noteCommand("cd /var/log");
  assert.deepEqual(parser.feed("\r\n10-ubuntu:/var/log$ "), [
    { path: "/var/log", source: "prompt", shell: "posix" },
  ]);
});

test("host-only prompt rejects look-alike hosts", () => {
  const parser = new TerminalCwdParser({ username: "ubuntu", host: "10-ubuntu" });
  assert.deepEqual(parser.feed("11-ubuntu:~$ "), []);
  assert.deepEqual(parser.feed("10-ubuntu.evil.example:~$ "), []);
});

test("host-only prompt accepts a reverse-resolved hostname for an IP connection", () => {
  const parser = new TerminalCwdParser({ username: "ubuntu", host: "101.254.216.182" });
  assert.deepEqual(parser.feed("10-ubuntu:~$ "), [
    { path: "~", source: "prompt", shell: "posix" },
  ]);
});

test("local cd input resolves absolute, tilde and relative targets immediately", () => {
  const home = "/home/ubuntu";
  assert.equal(commandCwd("cd /var/log", home, home), "/var/log");
  assert.equal(commandCwd("cd ~/project", home, home), "/home/ubuntu/project");
  assert.equal(commandCwd("cd", home, home), undefined);
  assert.equal(commandCwd("cd ~", home, home), home);
  assert.equal(commandCwd("cd logs", "/var/log", home), "/var/log/logs");
  assert.equal(commandCwd("cd ../etc", "/var/log", home), "/var/etc");
  assert.equal(commandCwd('cd "my dir"', home, home), "/home/ubuntu/my dir");
  assert.equal(commandCwd("cd app", "", home), "/home/ubuntu/app");
  // home 未知时用登录目录 ~ 作基准并保留 tilde 形式，等 home 到位再展开——
  // 这是服务器不支持 expand-path 时 cd 跟随仍能工作的关键
  assert.equal(commandCwd("cd app", "", undefined), "~/app");
  assert.equal(commandCwd("cd wenku/", "~/logs", undefined), "~/logs/wenku");
  assert.equal(commandCwd("cd ../x", "~/a/b", undefined), "~/a/x");
  assert.equal(commandCwd("cd ..", "~/a", undefined), "~");
  assert.equal(commandCwd("cd ~", "", undefined), "~");
});

test("local cd input refuses compound/variable targets that need remote truth", () => {
  const home = "/home/ubuntu";
  assert.equal(commandCwd("cd /tmp && ls", home, home), undefined);
  assert.equal(commandCwd("cd $HOME", home, home), undefined);
  assert.equal(commandCwd("cd -", home, home), undefined);
  assert.equal(commandCwd("cd /tmp; pwd", home, home), undefined);
  assert.equal(commandCwd(null, home, home), undefined);
  assert.equal(commandCwd("cd logs", "C:\\work", "C:\\Users\\x"), "C:\\work\\logs");
});
