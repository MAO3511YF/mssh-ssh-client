import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import React from "react";
import TestRenderer, { act } from "react-test-renderer";
import { build } from "esbuild";

const storeModule = `
import { useSyncExternalStore } from "react";
const sessionFor = () => globalThis.__filePanelStoreSession;
let state = {
  preferences: { terminalFollowCd: true, rightClick: "menu" },
  workspaces: [{ runtimeId: "session", status: "connected", get session() { return sessionFor(); } }],
  transfers: [],
  beginTransfer: () => "test-transfer",
  finishTransfer: () => {},
  clearTransfers: () => {},
  showToast: () => {}, writeToWorkspace: () => true,
};
const listeners = new Set();
export function useAppStore(selector) {
  return useSyncExternalStore((listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }, () => selector(state), () => selector(state));
}
useAppStore.getState = () => state;
export function setFollowCd(value) {
  state = { ...state, preferences: { ...state.preferences, terminalFollowCd: value } };
  listeners.forEach((listener) => listener());
}
`;

const driverModule = `
const testState = () => globalThis.__filePanelTest || {};
const record = (name, args) => testState().calls?.push([name, ...args]);
export const driver = {
  kind: "mock",
  connectionGeneration: () => testState().generation ?? 1,
  fsHome: async () => "C:\\\\Users\\\\Demo",
  fsDesktop: async () => "D:\\\\",
  fsClearLocalDenial: async (...args) => { record("fsClearLocalDenial", args); },
  fsExists: async () => false,
  fsList: async (path) => testState().localItems || [],
  fsRead: async (...args) => {
    record("fsRead", args);
    if (testState().readDenied) throw new Error("用户取消本地文件访问授权");
    return { path: args[0], contentBase64: "aGVsbG8=", isText: true, size: 5 };
  },
  fsValidateUpload: async () => {},
  fsWrite: async () => 0,
  fsWriteNew: async () => 0,
  fsRename: async (...args) => {
    record("fsRename", args);
    if (!args[2] && testState().renameCollision) throw new Error("重命名目标已存在，默认拒绝覆盖");
  },
  fsRemove: async () => {},
  fsCreate: async () => {},
  sftpCanonicalize: async (_id, value) => value === "~" ? "/home/ubuntu" : value,
  sftpList: async () => testState().remoteItems || [],
  sftpRead: async () => ({ path: "", contentBase64: "", isText: true, size: 0 }),
  sftpReadTransfer: async () => ({ path: "", contentBase64: "", isText: true, size: 0 }),
  sftpWrite: async () => 0,
  sftpWriteNew: async (...args) => { record("sftpWriteNew", args); return 5; },
  sftpRename: async (...args) => {
    record("sftpRename", args);
    if (!args[4] && testState().remoteRenameCollision) throw new Error("重命名目标已存在，默认拒绝覆盖");
  },
  sftpRemove: async (...args) => { record("sftpRemove", args); },
  sftpCreate: async () => {},
  ftpConnectCompanion: async (sshSessionId, protocol) => {
    record("ftpConnectCompanion", [sshSessionId, protocol]);
    return sshSessionId + "::ftp";
  },
  ftpDisconnectCompanion: async (...args) => { record("ftpDisconnectCompanion", args); },
  collectMonitor: async () => null,
  secretSet: async () => {}, secretHas: async () => false, secretRemove: async () => {},
  keyPassphraseSet: async () => {}, keyPassphraseHas: async () => false, keyPassphraseRemove: async () => {},
};
`;

const panelsModule = `
import React from "react";
export const Panel = ({ children }) => React.createElement(React.Fragment, null, children);
export const PanelGroup = Panel;
export const PanelResizeHandle = () => null;
`;

const iconsModule = `
import React from "react";
const Icon = () => null;
export const ArrowLeft = Icon, ArrowRight = Icon, ArrowUpFromLine = Icon, ArrowDownToLine = Icon,
  Check = Icon, ChevronDown = Icon, ChevronLeft = Icon, ChevronRight = Icon,
  Copy = Icon, Crosshair = Icon, File = Icon, FilePlus2 = Icon, Folder = Icon, FolderOpen = Icon,
  Pencil = Icon, RefreshCw = Icon, Trash2 = Icon, X = Icon;
`;

const clipboardModule = `export const clipboardWriteText = async () => {};`;
const modalModule = `export const useModal = () => ({ current: null });`;
const portalModule = `export const createPortal = (children) => children;`;

async function loadPanel(runtimeFile: string) {
  // 每个 runtimeFile 对应独立的 bundle 文件，避免同一进程内不同测试命中 ESM 模块缓存
  const outfile = path.resolve(`src-tauri/target/${path.basename(runtimeFile, ".mjs")}-panel.mjs`);
  const result = await build({
    entryPoints: ["src/components/FileTransferPanel.tsx"],
    bundle: true,
    platform: "node",
    format: "esm",
    outfile,
    write: false,
    external: ["react", "react/jsx-runtime"],
    plugins: [{
      name: "panel-test-stubs",
      setup(build) {
        build.onResolve({ filter: /^\.\.\/(store|drivers|clipboard|useModal)$/ }, (args) => ({ path: args.path, namespace: "stub" }));
        build.onResolve({ filter: /^react-dom$/ }, () => ({ path: "portal", namespace: "stub" }));
        build.onResolve({ filter: /^\.\.\/runtime$/ }, () => ({ path: pathToFileURL(runtimeFile).href, external: true }));
        build.onResolve({ filter: /^\.\/drivers$/ }, () => ({ path: "../drivers", namespace: "stub" }));
        build.onResolve({ filter: /^react-resizable-panels$/ }, () => ({ path: "panels", namespace: "stub" }));
        build.onResolve({ filter: /^lucide-react$/ }, () => ({ path: "icons", namespace: "stub" }));
        build.onLoad({ filter: /.*/, namespace: "stub" }, (args) => {
          const contents = args.path.endsWith("store") ? storeModule
            : args.path.endsWith("drivers") ? driverModule
              : args.path.endsWith("clipboard") ? clipboardModule
                : args.path.endsWith("useModal") ? modalModule
                  : args.path === "portal" ? portalModule
                    : args.path === "icons" ? iconsModule : panelsModule;
          return { contents, loader: "js" };
        });
      },
    }],
  });
  writeFileSync(outfile, result.outputFiles[0].contents);
  const panel = await import(pathToFileURL(outfile).href) as typeof import("../src/components/FileTransferPanel.tsx");
  const runtime = await import(pathToFileURL(path.resolve(`src-tauri/target/runtime-cwd-${process.pid}.mjs`)).href).catch(() => null);
  return { panel, runtime, outfile };
}

async function bundleRuntime(outfile: string) {
  const result = await build({
    entryPoints: ["src/runtime.ts"],
    bundle: true,
    platform: "node",
    format: "esm",
    outfile,
    write: false,
    external: ["react", "react/jsx-runtime"],
    plugins: [{
      name: "runtime-driver-stub",
      setup(build) {
        build.onResolve({ filter: /^\.\/drivers$/ }, () => ({ path: "driver", namespace: "stub" }));
        build.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ contents: driverModule, loader: "js" }));
      },
    }],
  });
  writeFileSync(outfile, result.outputFiles[0].contents);
}

function remotePath(renderer: TestRenderer.ReactTestRenderer): string {
  return renderer.root.findAllByProps({ className: "tf-path-input" })[1].props.value;
}

function nodeText(node: TestRenderer.ReactTestInstance): string {
  return node.children.map((child) => typeof child === "string" ? child : nodeText(child)).join("");
}

function buttonByText(renderer: TestRenderer.ReactTestRenderer, text: string): TestRenderer.ReactTestInstance {
  const button = renderer.root.findAllByType("button").find((node) => nodeText(node).trim() === text);
  assert.ok(button, `missing button ${text}`);
  return button;
}

function rowByText(renderer: TestRenderer.ReactTestRenderer, text: string): TestRenderer.ReactTestInstance {
  const row = renderer.root.findAllByType("button")
    .find((node) => String(node.props.className).includes("tf-row") && nodeText(node).includes(text));
  assert.ok(row, `missing row ${text}`);
  return row;
}

test("file panel follows consecutive cd snapshots when enabled", async () => {
  (globalThis as { window?: unknown }).window = { setTimeout, setInterval, clearInterval };
  const storage = new Map<string, string>();
  (globalThis as { localStorage?: unknown }).localStorage = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  };
  const runtimeFile = path.resolve(`src-tauri/target/runtime-cwd-${process.pid}.mjs`);
  await bundleRuntime(runtimeFile);
  const { panel, runtime, outfile } = await loadPanel(runtimeFile);
  let renderer: TestRenderer.ReactTestRenderer | undefined;
  try {
    runtime!.configureRemoteCwd("session", { username: "ubuntu", host: "VM-0-10-ubuntu" });
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(panel.FileTransferPanel, {
        host: "VM-0-10-ubuntu", protocol: "sftp", runtimeId: "session",
      }));
    });
    await act(async () => {
      runtime!.consumeRemoteOutput("session", "ubuntu@VM-0-10-ubuntu:~$ ");
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.equal(remotePath(renderer!), "/home/ubuntu");
    await act(async () => {
      runtime!.noteRemoteCommand("session", "cd wenku/");
      runtime!.consumeRemoteOutput("session", "\r\nubuntu@VM-0-10-ubuntu:~/wenku$ ");
    });
    assert.equal(remotePath(renderer!), "/home/ubuntu/wenku");
    await act(async () => {
      runtime!.noteRemoteCommand("session", "cd LibreTV/");
      runtime!.consumeRemoteOutput("session", "\r\nubuntu@VM-0-10-ubuntu:~/wenku/LibreTV$ ");
    });
    assert.equal(remotePath(renderer!), "/home/ubuntu/wenku/LibreTV");
  } finally {
    if (renderer) await act(async () => renderer!.unmount());
    rmSync(outfile, { force: true });
    rmSync(runtimeFile, { force: true });
  }
});

test("rename rejects a collision until the exact destination is confirmed", async () => {
  (globalThis as { window?: unknown }).window = { setTimeout, setInterval, clearInterval };
  (globalThis as { document?: unknown }).document = {
    body: {}, addEventListener() {}, removeEventListener() {}, querySelector: () => null,
  };
  (globalThis as { localStorage?: unknown }).localStorage = {
    getItem: () => null, setItem: () => {}, removeItem: () => {},
  };
  const calls: unknown[][] = [];
  (globalThis as { __filePanelTest?: unknown }).__filePanelTest = {
    calls,
    renameCollision: true,
    localItems: [
      { name: "old.txt", type: "file", path: "D:\\old.txt" },
      { name: "occupied.txt", type: "file", path: "D:\\occupied.txt" },
    ],
  };
  const runtimeFile = path.resolve(`src-tauri/target/runtime-cwd-${process.pid}.mjs`);
  await bundleRuntime(runtimeFile);
  const { panel, runtime, outfile } = await loadPanel(runtimeFile);
  let renderer: TestRenderer.ReactTestRenderer | undefined;
  try {
    runtime!.configureRemoteCwd("session", { username: "ubuntu", host: "VM-0-10-ubuntu" });
    runtime!.consumeRemoteOutput("session", "ubuntu@VM-0-10-ubuntu:/home/ubuntu$ ");
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(panel.FileTransferPanel, {
        host: "VM-0-10-ubuntu", protocol: "sftp", runtimeId: "session",
      }));
    });
    await act(async () => { rowByText(renderer!, "old.txt").props.onClick(); });
    await act(async () => {
      rowByText(renderer!, "old.txt").props.onContextMenu({
        preventDefault() {}, stopPropagation() {}, clientX: 10, clientY: 10,
      });
    });
    await act(async () => { buttonByText(renderer!, "重命名").props.onClick(); });
    const input = renderer!.root.findAllByType("input").find((node) => node.props.value === "old.txt");
    assert.ok(input);
    await act(async () => {
      input.props.onChange({ target: { value: "occupied.txt" } });
    });
    await act(async () => {
      input.props.onBlur();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.equal(renderer!.root.findAllByProps({ role: "dialog" }).length, 1);
    assert.deepEqual(calls.filter(([name]) => name === "fsRename"), [
      ["fsRename", "D:\\old.txt", "D:\\occupied.txt", false],
    ]);
    await act(async () => {
      buttonByText(renderer!, "确认覆盖并重命名").props.onClick();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.deepEqual(calls.filter(([name]) => name === "fsRename"), [
      ["fsRename", "D:\\old.txt", "D:\\occupied.txt", false],
      ["fsRename", "D:\\old.txt", "D:\\occupied.txt", true],
    ]);
  } finally {
    if (renderer) await act(async () => renderer!.unmount());
    delete (globalThis as { __filePanelTest?: unknown }).__filePanelTest;
    rmSync(outfile, { force: true });
    rmSync(runtimeFile, { force: true });
  }
});

test("remote rename confirmation is bound to the generation that opened it", async () => {
  (globalThis as { window?: unknown }).window = { setTimeout, setInterval, clearInterval };
  (globalThis as { document?: unknown }).document = {
    body: {}, addEventListener() {}, removeEventListener() {}, querySelector: () => null,
  };
  (globalThis as { localStorage?: unknown }).localStorage = {
    getItem: () => null, setItem: () => {}, removeItem: () => {},
  };
  const calls: unknown[][] = [];
  const state = {
    calls,
    generation: 1,
    remoteRenameCollision: true,
    remoteItems: [
      { name: "old.txt", type: "file", path: "/home/ubuntu/old.txt" },
      { name: "occupied.txt", type: "file", path: "/home/ubuntu/occupied.txt" },
    ],
  };
  (globalThis as { __filePanelTest?: unknown }).__filePanelTest = state;
  const runtimeFile = path.resolve(`src-tauri/target/runtime-cwd-${process.pid}.mjs`);
  await bundleRuntime(runtimeFile);
  const { panel, runtime, outfile } = await loadPanel(runtimeFile);
  let renderer: TestRenderer.ReactTestRenderer | undefined;
  try {
    runtime!.configureRemoteCwd("session", { username: "ubuntu", host: "VM-0-10-ubuntu" });
    runtime!.consumeRemoteOutput("session", "ubuntu@VM-0-10-ubuntu:/home/ubuntu$ ");
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(panel.FileTransferPanel, {
        host: "VM-0-10-ubuntu", protocol: "sftp", runtimeId: "session",
      }));
    });
    await act(async () => {
      rowByText(renderer!, "old.txt").props.onContextMenu({
        preventDefault() {}, stopPropagation() {}, clientX: 10, clientY: 10,
      });
    });
    await act(async () => { buttonByText(renderer!, "重命名").props.onClick(); });
    const input = renderer!.root.findAllByType("input").find((node) => node.props.value === "old.txt");
    assert.ok(input);
    await act(async () => { input.props.onChange({ target: { value: "occupied.txt" } }); });
    await act(async () => {
      input.props.onBlur();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.deepEqual(calls.filter(([name]) => name === "sftpRename"), [
      ["sftpRename", "session", "/home/ubuntu/old.txt", "/home/ubuntu/occupied.txt", 1, false],
    ]);
    state.generation = 2;
    await act(async () => {
      buttonByText(renderer!, "确认覆盖并重命名").props.onClick();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.equal(calls.filter(([name]) => name === "sftpRename").length, 1);
  } finally {
    if (renderer) await act(async () => renderer!.unmount());
    delete (globalThis as { __filePanelTest?: unknown }).__filePanelTest;
    rmSync(outfile, { force: true });
    rmSync(runtimeFile, { force: true });
  }
});

test("remote delete confirmation is cancelled after a reconnect", async () => {
  (globalThis as { window?: unknown }).window = { setTimeout, setInterval, clearInterval };
  (globalThis as { document?: unknown }).document = {
    body: {}, addEventListener() {}, removeEventListener() {}, querySelector: () => null,
  };
  (globalThis as { localStorage?: unknown }).localStorage = {
    getItem: () => null, setItem: () => {}, removeItem: () => {},
  };
  const calls: unknown[][] = [];
  const state = {
    calls,
    generation: 1,
    remoteItems: [{ name: "remote.txt", type: "file", path: "/home/ubuntu/remote.txt" }],
  };
  (globalThis as { __filePanelTest?: unknown }).__filePanelTest = state;
  const runtimeFile = path.resolve(`src-tauri/target/runtime-cwd-${process.pid}.mjs`);
  await bundleRuntime(runtimeFile);
  const { panel, runtime, outfile } = await loadPanel(runtimeFile);
  let renderer: TestRenderer.ReactTestRenderer | undefined;
  try {
    runtime!.configureRemoteCwd("session", { username: "ubuntu", host: "VM-0-10-ubuntu" });
    runtime!.consumeRemoteOutput("session", "ubuntu@VM-0-10-ubuntu:/home/ubuntu$ ");
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(panel.FileTransferPanel, {
        host: "VM-0-10-ubuntu", protocol: "sftp", runtimeId: "session",
      }));
    });
    await act(async () => {
      rowByText(renderer!, "remote.txt").props.onContextMenu({
        preventDefault() {}, stopPropagation() {}, clientX: 10, clientY: 10,
      });
    });
    await act(async () => { buttonByText(renderer!, "删除").props.onClick(); });
    assert.equal(renderer!.root.findAllByProps({ role: "dialog" }).length, 1);
    state.generation = 2;
    await act(async () => {
      buttonByText(renderer!, "删除").props.onClick();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.equal(calls.filter(([name]) => name === "sftpRemove").length, 0);
  } finally {
    if (renderer) await act(async () => renderer!.unmount());
    delete (globalThis as { __filePanelTest?: unknown }).__filePanelTest;
    rmSync(outfile, { force: true });
    rmSync(runtimeFile, { force: true });
  }
});

test("cancelled upload read is retried only after clearing that exact binding", async () => {
  (globalThis as { window?: unknown }).window = { setTimeout, setInterval, clearInterval };
  (globalThis as { localStorage?: unknown }).localStorage = {
    getItem: () => null, setItem: () => {}, removeItem: () => {},
  };
  const state = {
    calls: [] as unknown[][],
    readDenied: true,
    localItems: [{ name: "deploy.sh", type: "file", path: "D:\\deploy.sh" }],
  };
  (globalThis as { __filePanelTest?: unknown }).__filePanelTest = state;
  const runtimeFile = path.resolve(`src-tauri/target/runtime-cwd-${process.pid}.mjs`);
  await bundleRuntime(runtimeFile);
  const { panel, runtime, outfile } = await loadPanel(runtimeFile);
  let renderer: TestRenderer.ReactTestRenderer | undefined;
  try {
    runtime!.configureRemoteCwd("session", { username: "ubuntu", host: "VM-0-10-ubuntu" });
    runtime!.consumeRemoteOutput("session", "ubuntu@VM-0-10-ubuntu:/home/ubuntu$ ");
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(panel.FileTransferPanel, {
        host: "VM-0-10-ubuntu", protocol: "sftp", runtimeId: "session",
      }));
    });
    await act(async () => { rowByText(renderer!, "deploy.sh").props.onClick(); });
    await act(async () => {
      const upload = renderer!.root.findAllByType("button")
        .find((node) => node.props["aria-label"] === "上传 deploy.sh");
      assert.ok(upload, "missing row quick upload button");
      upload.props.onClick({ stopPropagation() {} });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.equal(state.calls.filter(([name]) => name === "fsRead").length, 1);
    assert.equal(state.calls.filter(([name]) => name === "fsClearLocalDenial").length, 0);
    state.readDenied = false;
    await act(async () => {
      buttonByText(renderer!, "重试授权").props.onClick();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const clearIndex = state.calls.findIndex(([name]) => name === "fsClearLocalDenial");
    const reads = state.calls.map(([name], index) => ({ name, index })).filter(({ name }) => name === "fsRead");
    assert.deepEqual(state.calls[clearIndex], ["fsClearLocalDenial", "D:\\deploy.sh", "读取"]);
    assert.equal(reads.length, 2);
    assert.ok(clearIndex < reads[1].index);
  } finally {
    if (renderer) await act(async () => renderer!.unmount());
    delete (globalThis as { __filePanelTest?: unknown }).__filePanelTest;
    rmSync(outfile, { force: true });
    rmSync(runtimeFile, { force: true });
  }
});

test("file panel restores saved remote directory and supports back/forward history", async () => {
  (globalThis as { window?: unknown }).window = { setTimeout, setInterval, clearInterval };
  const storage = new Map<string, string>([["mssh.remoteCwd.VM-0-10-ubuntu", "/home/ubuntu/wenku"]]);
  (globalThis as { localStorage?: unknown }).localStorage = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  };
  const runtimeFile = path.resolve(`src-tauri/target/runtime-cwd-history-${process.pid}.mjs`);
  await bundleRuntime(runtimeFile);
  const { panel, runtime, outfile } = await loadPanel(runtimeFile);
  let renderer: TestRenderer.ReactTestRenderer | undefined;
  try {
    runtime!.configureRemoteCwd("session", { username: "ubuntu", host: "VM-0-10-ubuntu" });
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(panel.FileTransferPanel, {
        host: "VM-0-10-ubuntu", protocol: "sftp", runtimeId: "session",
      }));
    });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    assert.equal(remotePath(renderer!), "/home/ubuntu/wenku", "应恢复上次所在远端目录");

    const byTitle = (title: string) => renderer!.root.findAllByType("button").filter((n) => n.props.title === title);
    await act(async () => { byTitle("返回上级")[1].props.onClick(); });
    assert.equal(remotePath(renderer!), "/home/ubuntu");
    assert.equal(byTitle("后退")[1].props.disabled, false);
    await act(async () => { byTitle("后退")[1].props.onClick(); });
    assert.equal(remotePath(renderer!), "/home/ubuntu/wenku");
    assert.equal(byTitle("前进")[1].props.disabled, false);
    await act(async () => { byTitle("前进")[1].props.onClick(); });
    assert.equal(remotePath(renderer!), "/home/ubuntu");
  } finally {
    if (renderer) await act(async () => renderer!.unmount());
    rmSync(outfile, { force: true });
    rmSync(runtimeFile, { force: true });
  }
});

test("SSH file panel keeps listing files after switching to FTPS and FTP", async () => {
  (globalThis as { window?: unknown }).window = {
    setTimeout, setInterval, clearInterval, innerWidth: 1280, innerHeight: 800,
  };
  (globalThis as { document?: unknown }).document = {
    body: {}, addEventListener() {}, removeEventListener() {}, querySelector: () => null,
  };
  (globalThis as { localStorage?: unknown }).localStorage = {
    getItem: () => null, setItem: () => {}, removeItem: () => {},
  };
  const state = {
    calls: [] as unknown[][],
    generation: 1,
    remoteItems: [
      { name: "remote.txt", type: "file", path: "/home/ubuntu/remote.txt" },
    ],
  };
  (globalThis as { __filePanelTest?: unknown }).__filePanelTest = state;
  (globalThis as { __filePanelStoreSession?: unknown }).__filePanelStoreSession = {
    type: "ssh", host: "VM-0-10-ubuntu", port: 22, username: "ubuntu",
  };
  const runtimeFile = path.resolve(`src-tauri/target/runtime-cwd-${process.pid}.mjs`);
  await bundleRuntime(runtimeFile);
  const { panel, runtime, outfile } = await loadPanel(runtimeFile);
  let renderer: TestRenderer.ReactTestRenderer | undefined;
  const wait = () => new Promise((resolve) => setTimeout(resolve, 0));
  try {
    runtime!.configureRemoteCwd("session", { username: "ubuntu", host: "VM-0-10-ubuntu" });
    runtime!.consumeRemoteOutput("session", "ubuntu@VM-0-10-ubuntu:/home/ubuntu$ ");
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(panel.FileTransferPanel, {
        host: "VM-0-10-ubuntu", protocol: "sftp", runtimeId: "session",
      }));
      await wait();
      await wait();
    });
    rowByText(renderer!, "remote.txt");

    const switchProtocol = async (label: string) => {
      const trigger = renderer!.root.findAllByType("button")
        .find((node) => String(node.props.className).includes("tf-proto-trigger"));
      assert.ok(trigger);
      await act(async () => {
        trigger.props.onClick({
          stopPropagation() {},
          currentTarget: { getBoundingClientRect: () => ({ left: 0, bottom: 0 }) },
        });
      });
      const option = renderer!.root.findAllByType("button")
        .find((node) => {
          if (!String(node.props.className).includes("tf-proto-option")) return false;
          const text = nodeText(node);
          return label === "FTP" ? text.startsWith("FTP明文") : text.startsWith(label);
        });
      assert.ok(option, `missing protocol option ${label}`);
      await act(async () => {
        option.props.onClick();
        await wait();
        await wait();
      });
      assert.equal(nodeText(renderer!.root.findAllByType("button")
        .find((node) => String(node.props.className).includes("tf-proto-trigger"))).trim(), label);
      rowByText(renderer!, "remote.txt");
    };

    await switchProtocol("FTPS");
    assert.ok(state.calls.some(([name, , proto]) => name === "ftpConnectCompanion" && proto === "ftps"));
    await switchProtocol("FTP");
    assert.ok(state.calls.some(([name, , proto]) => name === "ftpConnectCompanion" && proto === "ftp"));
    await switchProtocol("SFTP");
  } finally {
    if (renderer) await act(async () => renderer!.unmount());
    delete (globalThis as { __filePanelTest?: unknown }).__filePanelTest;
    delete (globalThis as { __filePanelStoreSession?: unknown }).__filePanelStoreSession;
    rmSync(outfile, { force: true });
    rmSync(runtimeFile, { force: true });
  }
});
