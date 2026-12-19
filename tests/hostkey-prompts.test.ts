import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";

async function loadStore() {
  const storage = new Map<string, string>();
  (globalThis as { window?: unknown }).window = { dispatchEvent: () => {} };
  (globalThis as { localStorage?: unknown }).localStorage = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  };
  const bundled = await build({
    entryPoints: ["src/store.ts"],
    bundle: true,
    platform: "node",
    format: "esm",
    write: false,
  });
  const javascript = Buffer.from(bundled.outputFiles[0].contents).toString("utf8");
  return import(`data:text/javascript;base64,${Buffer.from(javascript).toString("base64")}`) as Promise<
    typeof import("../src/store.ts")
  >;
}

const prompt = (id: string, runtimeId: string) => ({
  id,
  runtimeId,
  name: "服务器",
  host: "example.com",
  port: 22,
  fingerprint: "SHA256:test",
  kind: "new" as const,
});

test("host key prompts queue up and advance on confirm", async () => {
  const { useAppStore } = await loadStore();
  const state = useAppStore.getState();
  assert.equal(state.hostKeyPrompt, null);

  state.presentHostKeyPrompt(prompt("p1", "w1"));
  // 同一请求重复送达不会重复入队
  state.presentHostKeyPrompt(prompt("p1", "w1"));
  state.presentHostKeyPrompt(prompt("p2", "w2"));
  state.presentHostKeyPrompt(prompt("p3", "w3"));
  assert.equal(useAppStore.getState().hostKeyPrompt?.id, "p1");
  assert.deepEqual(useAppStore.getState().hostKeyQueue.map((p) => p.id), ["p2", "p3"]);

  useAppStore.getState().confirmHostKey("p1");
  assert.equal(useAppStore.getState().hostKeyPrompt?.id, "p2");
  assert.deepEqual(useAppStore.getState().hostKeyQueue.map((p) => p.id), ["p3"]);

  useAppStore.getState().dismissHostKey();
  assert.equal(useAppStore.getState().hostKeyPrompt?.id, "p3");
  assert.deepEqual(useAppStore.getState().hostKeyQueue, []);

  useAppStore.getState().dismissHostKey();
  assert.equal(useAppStore.getState().hostKeyPrompt, null);
});

test("stale or dismissed host key prompts can be removed without touching others", async () => {
  const { useAppStore } = await loadStore();
  const state = useAppStore.getState();
  state.presentHostKeyPrompt(prompt("p1", "w1"));
  state.presentHostKeyPrompt(prompt("p2", "w2"));
  state.presentHostKeyPrompt(prompt("p3", "w3"));

  // 后端撤销排队中的请求（如连接被关闭）
  useAppStore.getState().removeHostKeyPrompt("p2");
  assert.deepEqual(useAppStore.getState().hostKeyQueue.map((p) => p.id), ["p3"]);

  // 后端撤销当前显示的请求（超时 / 握手取消）→ 自动显示下一个
  useAppStore.getState().removeHostKeyPrompt("p1");
  assert.equal(useAppStore.getState().hostKeyPrompt?.id, "p3");

  // 非当前 id 的点击不会误推进
  useAppStore.getState().confirmHostKey("p1");
  assert.equal(useAppStore.getState().hostKeyPrompt?.id, "p3");

  useAppStore.getState().removeHostKeyPrompt("unknown");
  assert.equal(useAppStore.getState().hostKeyPrompt?.id, "p3");
});
