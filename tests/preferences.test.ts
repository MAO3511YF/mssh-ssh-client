import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";

test("persisted and renderer-supplied numeric preferences are clamped to Settings bounds", async () => {
  const storage = new Map<string, string>([
    ["mssh.v2.preferences", JSON.stringify({
      terminalScrollback: -5,
      terminalFontSize: 12.3,
      editorFontSize: 1,
      editorTabSize: 3,
      brandFontSize: 999,
      brandSpacing: -99,
    })],
  ]);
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
  const { useAppStore } = await import(`data:text/javascript;base64,${Buffer.from(javascript).toString("base64")}`) as typeof import("../src/store.ts");
  const preferences = useAppStore.getState().preferences;
  assert.equal(preferences.terminalScrollback, 100);
  assert.equal(preferences.terminalFontSize, 12.5);
  assert.equal(preferences.editorFontSize, 10);
  assert.equal(preferences.editorTabSize, 2);
  assert.equal(preferences.brandFontSize, 40);
  assert.equal(preferences.brandSpacing, -2);

  useAppStore.getState().setPreference("terminalScrollback", 999_999);
  useAppStore.getState().setPreference("editorTabSize", 3 as 2);
  assert.equal(useAppStore.getState().preferences.terminalScrollback, 20_000);
  assert.equal(useAppStore.getState().preferences.editorTabSize, 2);
});
