import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";

test("runtime accepts an explicit chrooted non-root home of /", async () => {
  (globalThis as { window?: unknown }).window = {};
  const bundled = await build({
    entryPoints: ["src/runtime.ts"],
    bundle: true,
    platform: "node",
    format: "esm",
    write: false,
    plugins: [{
      name: "chroot-home-stub",
      setup(build) {
        build.onResolve({ filter: /^\.\/drivers$/ }, () => ({ path: "driver", namespace: "stub" }));
        build.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
          contents: 'export const driver = { sftpCanonicalize: async (_id, path) => path === "~" ? "/" : path };',
          loader: "js",
        }));
      },
    }],
  });
  const javascript = Buffer.from(bundled.outputFiles[0].contents).toString("utf8");
  const runtime = await import(`data:text/javascript;base64,${Buffer.from(javascript).toString("base64")}`) as typeof import("../src/runtime.ts");
  const id = "runtime-chroot-home";
  runtime.configureRemoteCwd(id, { username: "deploy", host: "chrooted" });
  runtime.consumeRemoteOutput(id, "deploy@chrooted:~$ ");
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(runtime.remoteCwdSnapshot(id).path, "/");
  runtime.clearRemoteCwd(id);
});

test("runtime publishes consecutive relative cd snapshots", async () => {
  (globalThis as { window?: unknown }).window = {};
  const bundled = await build({
    entryPoints: ["src/runtime.ts"],
    bundle: true,
    platform: "node",
    format: "esm",
    write: false,
  });
  const javascript = Buffer.from(bundled.outputFiles[0].contents).toString("utf8");
  const runtime = await import(`data:text/javascript;base64,${Buffer.from(javascript).toString("base64")}`) as typeof import("../src/runtime.ts");
  const id = "runtime-consecutive-cd";
  runtime.configureRemoteCwd(id, { username: "ubuntu", host: "VM-0-10-ubuntu" });
  let notifications = 0;
  const unsubscribe = runtime.subscribeRemoteCwd(id, () => { notifications += 1; });

  runtime.consumeRemoteOutput(id, "ubuntu@VM-0-10-ubuntu:~$ ");
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(runtime.remoteCwdSnapshot(id).path, "/home/deploy");

  runtime.noteRemoteCommand(id, "cd wenku/");
  runtime.consumeRemoteOutput(id, "\r\nubuntu@VM-0-10-ubuntu:~/wenku$ ");
  assert.equal(runtime.remoteCwdSnapshot(id).path, "/home/deploy/wenku");

  runtime.noteRemoteCommand(id, "cd LibreTV/");
  runtime.consumeRemoteOutput(id, "\r\nubuntu@VM-0-10-ubuntu:~/wenku/LibreTV$ ");
  assert.equal(runtime.remoteCwdSnapshot(id).path, "/home/deploy/wenku/LibreTV");
  assert.equal(notifications, 3);

  runtime.clearRemoteCwd(id);
  assert.equal(runtime.remoteCwdSnapshot(id).path, "");
  assert.equal(notifications, 4);
  unsubscribe();
});

test("runtime follows only server-confirmed directories for custom prompts", async () => {
  (globalThis as { window?: unknown }).window = {};
  const bundled = await build({
    entryPoints: ["src/runtime.ts"],
    bundle: true,
    platform: "node",
    format: "esm",
    write: false,
  });
  const javascript = Buffer.from(bundled.outputFiles[0].contents).toString("utf8");
  const runtime = await import(`data:text/javascript;base64,${Buffer.from(javascript).toString("base64")}`) as typeof import("../src/runtime.ts");
  const id = "runtime-immediate-cd";
  runtime.configureRemoteCwd(id, { username: "ubuntu", host: "VM-0-10-ubuntu" });
  let notified = "";
  const unsubscribe = runtime.onRemoteCd(id, (path) => { notified = path; });

  // 本地键入只登记待确认命令，不乐观跳转。
  runtime.noteRemoteCommand(id, "cd /var/log");
  assert.equal(runtime.remoteCwdSnapshot(id).path, "");
  assert.equal(notified, "");

  // shell integration 在自定义提示符前直接上报真实 $PWD，不需要解析提示符。
  runtime.consumeRemoteOutput(id, "\x1b]6973;MSSH_CWD;/var/log\x07my-prompt> ");
  assert.equal(runtime.remoteCwdSnapshot(id).path, "/var/log");
  assert.equal(notified, "/var/log");

  runtime.noteRemoteCommand(id, "cd nginx");
  assert.equal(runtime.remoteCwdSnapshot(id).path, "/var/log");
  runtime.consumeRemoteOutput(id, "\x1b]6973;MSSH_CWD;/var/log/nginx\x07my-prompt> ");
  assert.equal(runtime.remoteCwdSnapshot(id).path, "/var/log/nginx");
  assert.equal(notified, "/var/log/nginx");

  // 失败命令由服务端再次报告原目录，不能误跳到参数路径。
  runtime.noteRemoteCommand(id, "cd $HOME");
  runtime.consumeRemoteOutput(id, "\x1b]6973;MSSH_CWD;/var/log/nginx\x07my-prompt> ");
  assert.equal(runtime.remoteCwdSnapshot(id).path, "/var/log/nginx");

  runtime.clearRemoteCwd(id);
  unsubscribe();
});

test("runtime follows relative cd even when the server cannot expand ~", async () => {
  (globalThis as { window?: unknown }).window = {};
  const bundled = await build({
    entryPoints: ["src/runtime.ts"],
    bundle: true,
    platform: "node",
    format: "esm",
    write: false,
    plugins: [{
      name: "no-expand-path",
      setup(build) {
        build.onResolve({ filter: /^\.\/drivers$/ }, () => ({ path: "driver", namespace: "stub" }));
        // expand-path 不可用：sftpCanonicalize("~") 抛错，运行时必须按 POSIX 约定兜底
        build.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
          contents: 'export const driver = { sftpCanonicalize: async () => { throw new Error("expand-path unsupported"); }, connectionGeneration: () => 1 };',
          loader: "js",
        }));
      },
    }],
  });
  const javascript = Buffer.from(bundled.outputFiles[0].contents).toString("utf8");
  const runtime = await import(`data:text/javascript;base64,${Buffer.from(javascript).toString("base64")}`) as typeof import("../src/runtime.ts");
  const id = "runtime-no-expand-path";
  runtime.configureRemoteCwd(id, { username: "ubuntu", host: "VM-0-10-ubuntu" });
  let notified = "";
  runtime.onRemoteCd(id, (path) => { notified = path; });

  // 首提示符 ~ + 相对 cd：home 未知也不能丢掉跟随
  runtime.consumeRemoteOutput(id, "ubuntu@VM-0-10-ubuntu:~$ ");
  runtime.noteRemoteCommand(id, "cd wenku/");
  runtime.consumeRemoteOutput(id, "\r\nubuntu@VM-0-10-ubuntu:~/wenku$ ");
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(runtime.remoteCwdSnapshot(id).path, "/home/ubuntu/wenku");
  assert.equal(notified, "/home/ubuntu/wenku");

  // 绝对路径 cd 不受影响
  runtime.noteRemoteCommand(id, "cd /tmp");
  assert.equal(runtime.remoteCwdSnapshot(id).path, "/home/ubuntu/wenku");
  runtime.consumeRemoteOutput(id, "\x1b]6973;MSSH_CWD;/tmp\x07ubuntu@VM-0-10-ubuntu:/tmp$ ");
  assert.equal(runtime.remoteCwdSnapshot(id).path, "/tmp");

  runtime.clearRemoteCwd(id);
});

test("runtime follows the tail prompt after an unknown command line (tab/history/paste)", async () => {
  (globalThis as { window?: unknown }).window = {};
  const bundled = await build({
    entryPoints: ["src/runtime.ts"],
    bundle: true,
    platform: "node",
    format: "esm",
    write: false,
    plugins: [{
      name: "unknown-line-driver",
      setup(build) {
        build.onResolve({ filter: /^\.\/drivers$/ }, () => ({ path: "driver", namespace: "stub" }));
        build.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
          contents: 'export const driver = { sftpCanonicalize: async (_id, p) => p === "~" ? "/home/ubuntu" : p, connectionGeneration: () => 1 };',
          loader: "js",
        }));
      },
    }],
  });
  const javascript = Buffer.from(bundled.outputFiles[0].contents).toString("utf8");
  const runtime = await import(`data:text/javascript;base64,${Buffer.from(javascript).toString("base64")}`) as typeof import("../src/runtime.ts");
  const id = "runtime-unknown-line";
  runtime.configureRemoteCwd(id, { username: "ubuntu", host: "VM-0-10-ubuntu" });
  runtime.consumeRemoteOutput(id, "ubuntu@VM-0-10-ubuntu:~$ ");
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(runtime.remoteCwdSnapshot(id).path, "/home/ubuntu");
  // Tab 补全 / 历史回放 / 粘贴：命令行文本未知（null），只能靠输出末尾的提示符跟随
  runtime.noteRemoteCommand(id, null);
  runtime.consumeRemoteOutput(id, "\r\nubuntu@VM-0-10-ubuntu:~/wenku$ ");
  assert.equal(runtime.remoteCwdSnapshot(id).path, "/home/ubuntu/wenku");
  runtime.clearRemoteCwd(id);
});
