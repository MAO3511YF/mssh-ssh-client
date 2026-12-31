import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";
import { MockDriver } from "../src/drivers/mock.ts";

/** Load self-contained helpers from TSX without pulling React/the app runtime into Node. */
async function loadFunctions(file: string, names: string[], extraFile?: string) {
  const source = readFileSync(new URL(file, import.meta.url), "utf8");
  const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const declarations = parsed.statements.filter((statement) =>
    ts.isFunctionDeclaration(statement) && statement.name && names.includes(statement.name.text));
  assert.equal(declarations.length, names.length, `missing helper in ${file}`);
  let snippet = declarations.map((statement) => {
    const text = statement.getText(parsed);
    return text.startsWith("export ") ? text : `export ${text}`;
  }).join("\n");
  if (extraFile) {
    const extraSource = readFileSync(new URL(extraFile, import.meta.url), "utf8");
    const extra = ts.createSourceFile(extraFile, extraSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const helpers = extra.statements.filter((statement) =>
      ts.isFunctionDeclaration(statement) && statement.name?.text === "posixShellPath");
    assert.equal(helpers.length, 1);
    snippet = `${helpers[0].getText(extra)}\n${snippet}`;
  }
  const javascript = ts.transpileModule(snippet, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  }).outputText;
  return import(`data:text/javascript;base64,${Buffer.from(javascript).toString("base64")}`) as Promise<Record<string, (...args: any[]) => any>>;
}

test("local path normalizer strips Windows verbatim prefix", async () => {
  const { normalizeLocalPath } = await loadFunctions("../src/components/FileTransferPanel.tsx", ["normalizeLocalPath"]);
  assert.equal(normalizeLocalPath(String.raw`\\?\D:\Desktop\data_analysis\FDYY`), String.raw`D:\Desktop\data_analysis\FDYY`);
  assert.equal(normalizeLocalPath(String.raw`\\?\UNC\server\share`), String.raw`\\server\share`);
  assert.equal(normalizeLocalPath("D:/Desktop/a"), String.raw`D:\Desktop\a`);
  assert.equal(normalizeLocalPath("c:"), "c:\\");
});

test("upload childName preserves exact basenames and rejects edge spaces", async () => {
  const { childName } = await loadFunctions("../src/components/FileTransferPanel.tsx", ["childName"]);
  assert.equal(childName("dir/a b.txt"), "a b.txt");
  assert.equal(childName(" leading.txt"), "");
  assert.equal(childName("trailing.txt "), "");
  assert.equal(childName("..\\escape.txt"), "");
  assert.equal(childName("line\nbreak.txt"), "");
  assert.equal(childName("."), "");
});

test("Windows local child names reject ADS and devices without restricting POSIX remote names", async () => {
  const { childName } = await loadFunctions("../src/components/FileTransferPanel.tsx", ["childName", "isSafeWindowsChildName", "isWindowsLocalPath"]);
  assert.equal(childName("report:2026.txt", "C:\\Downloads"), "");
  assert.equal(childName("NUL.txt", "C:\\Downloads"), "");
  assert.equal(childName("COM1.log", "C:\\Downloads"), "");
  assert.equal(childName("unsafe?.txt", "C:\\Downloads"), "");
  assert.equal(childName("trailing.", "C:\\Downloads"), "");
  assert.equal(childName("report:2026.txt", "/srv/files"), "report:2026.txt");
  assert.equal(childName("NUL.txt"), "NUL.txt");
});

test("remote locate fails closed for unknown and cmd.exe shells", async () => {
  const { remoteLocateCommand } = await loadFunctions(
    "../src/components/FileTransferPanel.tsx",
    ["remoteLocateCommand"],
    "../src/shell-path.ts",
  );
  assert.deepEqual(remoteLocateCommand("posix", "/tmp/it's"), { command: "cd '/tmp/it'\\''s'" });
  assert.deepEqual(remoteLocateCommand("powershell", "C:\\it's"), {
    command: "Set-Location -LiteralPath 'C:\\it''s'",
  });
  for (const shell of [undefined, "unknown", "cmd.exe"]) {
    const result = remoteLocateCommand(shell, "/tmp/file");
    assert.ok("error" in result);
    assert.equal("command" in result, false);
  }
  assert.ok("error" in remoteLocateCommand("posix", "/tmp/\x1b]0;title"));
});

test("editor UTF-8 decode preserves a BOM", async () => {
  // 编辑器改为只读预览后不再需要 textToB64（写回逻辑已移除），
  // 只保留并验证读取端的 BOM 解码行为。
  const { b64ToText } = await loadFunctions(
    "../src/components/EditorDialog.tsx",
    ["b64ToText"],
  );
  const original = Uint8Array.from([0xef, 0xbb, 0xbf, 0x41]);
  const text = b64ToText(Buffer.from(original).toString("base64"));
  assert.equal(text, "\uFEFFA");
});

test("local authorization denials are recognized without treating other errors as consent", async () => {
  const { isLocalAccessDenied } = await loadFunctions("../src/components/FileTransferPanel.tsx", ["isLocalAccessDenied"]);
  assert.equal(isLocalAccessDenied("用户取消本地文件访问授权"), true);
  assert.equal(isLocalAccessDenied("用户已取消该路径的本地文件访问授权"), true);
  assert.equal(isLocalAccessDenied("读取本地目录失败: Access denied"), false);
});

test("remote directory load retries a transient first failure", async () => {
  const { loadRemoteWithRetry } = await loadFunctions("../src/components/FileTransferPanel.tsx", ["loadRemoteWithRetry"]);
  let calls = 0;
  const value = await loadRemoteWithRetry(async () => {
    calls += 1;
    if (calls === 1) throw new Error("SFTP startup race");
    return ["ready"];
  }, () => true, 3, async () => {});
  assert.deepEqual(value, ["ready"]);
  assert.equal(calls, 2);
});

test("remote directory retry stops when a newer navigation supersedes it", async () => {
  const { loadRemoteWithRetry } = await loadFunctions("../src/components/FileTransferPanel.tsx", ["loadRemoteWithRetry"]);
  let calls = 0;
  let current = true;
  const value = await loadRemoteWithRetry(async () => {
    calls += 1;
    current = false;
    throw new Error("stale");
  }, () => current, 3, async () => {});
  assert.equal(value, undefined);
  assert.equal(calls, 1);
});

test("hidden files are filtered by default and restored when enabled", async () => {
  const { filterHiddenNamedItems } = await loadFunctions("../src/components/FileTransferPanel.tsx", ["filterHiddenNamedItems"]);
  const items = [{ name: ".agents" }, { name: "LibreTV" }, { name: ".env" }, { name: "report.pdf" }];
  assert.deepEqual(filterHiddenNamedItems(items, false).map((item) => item.name), ["LibreTV", "report.pdf"]);
  assert.deepEqual(filterHiddenNamedItems(items, true), items);
});

test("mock create-new writes reject a second write to the same path", async () => {
  const mock = new MockDriver();
  await mock.fsWriteNew("C:\\Demo\\file.txt", "Zmlyc3Q=");
  assert.equal(await mock.fsExists("C:\\Demo\\file.txt"), true);
  await assert.rejects(() => mock.fsWriteNew("C:\\Demo\\file.txt", "c2Vjb25k"), /已存在/);
  await mock.sftpWriteNew("session", "/home/deploy/new.txt", "Zmlyc3Q=");
  await assert.rejects(() => mock.sftpWriteNew("session", "/home/deploy/new.txt", "c2Vjb25k"), /已存在/);
});

test("directory transfer summaries count nested folders and report partial failures", async () => {
  const { directorySuccessText, directoryFailureText, transferErrorText } = await loadFunctions(
    "../src/components/FileTransferPanel.tsx",
    ["directorySuccessText", "directoryFailureText", "transferErrorText"],
  );
  assert.equal(
    directorySuccessText("下载", { files: 5, dirs: 3, bytes: 100, failed: [] }),
    "已下载 5 个文件、2 个子目录",
  );
  assert.equal(
    directoryFailureText("上传", {
      files: 4,
      dirs: 2,
      bytes: 80,
      failed: ["超过 64 MB：文件过大", "旧文件：远端文件已存在", "坏名字：名称不合法"],
    }),
    "已上传 4 个文件、1 个子目录，但有 3 项失败：超过 64 MB：文件过大；旧文件：远端文件已存在 等 3 项",
  );
  assert.equal(
    directoryFailureText("下载", { files: 0, dirs: 1, bytes: 0, failed: [] }, new Error("本地已存在同名文件或目录")),
    "本地已存在同名文件或目录",
  );
  assert.equal(transferErrorText("会话已重连，传输已取消"), "会话已重连，传输已取消");
});
