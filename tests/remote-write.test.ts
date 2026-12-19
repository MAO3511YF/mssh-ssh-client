import assert from "node:assert/strict";
import test from "node:test";
import { remoteWriteKey, serializeRemoteFile, serializeRemoteWrite } from "../src/remote-write.ts";

test("writes to the same remote file execute in submission order", async () => {
  const key = remoteWriteKey("session", "/tmp/file");
  const events: string[] = [];
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
  const first = serializeRemoteWrite(key, async () => {
    events.push("first:start");
    await firstGate;
    events.push("first:end");
  });
  const second = serializeRemoteWrite(key, async () => {
    events.push("second");
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(events, ["first:start"]);
  releaseFirst();
  await Promise.all([first, second]);
  assert.deepEqual(events, ["first:start", "first:end", "second"]);
});

test("a failed write does not block the next write", async () => {
  const key = remoteWriteKey("session", "/tmp/recover");
  const first = serializeRemoteWrite(key, async () => { throw new Error("failed"); });
  const second = serializeRemoteWrite(key, async () => "ok");
  await assert.rejects(first, /failed/);
  assert.equal(await second, "ok");
});

test("Windows path keys normalize case and separators", () => {
  assert.equal(remoteWriteKey("s", "C:\\Work\\File"), remoteWriteKey("s", "c:/work/file"));
});

test("reads wait for an in-flight write to the same file", async () => {
  const key = remoteWriteKey("session", "/tmp/shared");
  const events: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const write = serializeRemoteWrite(key, async () => {
    events.push("write");
    await gate;
  });
  const read = serializeRemoteFile(key, async () => {
    events.push("read");
    return "content";
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(events, ["write"]);
  release();
  await write;
  assert.equal(await read, "content");
  assert.deepEqual(events, ["write", "read"]);
});
