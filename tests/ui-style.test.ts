import assert from "node:assert/strict";
import test from "node:test";

const storage = new Map<string, string>();
Object.assign(globalThis, {
  localStorage: {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
  },
  document: { documentElement: { dataset: {} as Record<string, string> } },
});

const styles = await import("../src/ui-style.ts");

test("interface style is fixed to the classic layout and ignores old style selections", () => {
  storage.clear();
  storage.set("mssh.ui.style.v2", "soft");
  assert.equal(styles.loadUiStyle(), "classic");
  assert.equal(styles.UI_STYLES[0].id, "classic");
  assert.equal(styles.UI_STYLES.length, 1);
  assert.equal(styles.applyUiStyle("classic"), "classic");
  assert.equal(document.documentElement.dataset.uiStyle, "classic");
  assert.equal(storage.get("mssh.ui.style.v2"), "classic");
});

test("invalid persisted or requested interface styles fall back safely", () => {
  storage.clear();
  storage.set("mssh.ui.style.v2", "glass");
  assert.equal(styles.loadUiStyle(), "classic");
  assert.equal(styles.applyUiStyle("unknown" as never), "classic");
  assert.equal(document.documentElement.dataset.uiStyle, "classic");
});
