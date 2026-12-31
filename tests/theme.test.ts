import assert from "node:assert/strict";
import test from "node:test";

const storage = new Map<string, string>();
const rootVars = new Map<string, string>();
let styleText = "";

Object.assign(globalThis, {
  localStorage: {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  },
  window: { dispatchEvent: () => {} },
  document: {
    documentElement: {
      style: { setProperty: (key: string, value: string) => rootVars.set(key, value) },
    },
    head: { appendChild: () => {} },
    getElementById: (id: string) => (id === "mssh-user-theme-css" ? styleElement : null),
    createElement: () => styleElement,
  },
});

const styleElement = {
  id: "",
  get textContent() { return styleText; },
  set textContent(value: string) { styleText = value; },
};

const theme = await import("../src/theme.ts");

test("arbitrary CSS applies, survives reload and stays while colors are edited", () => {
  const css = `@media (min-width: 900px) {
  .sidebar { border-right: 1px solid color-mix(in srgb, var(--accent) 40%, transparent); }
}
::selection { background: #123456 !important; }
:root { --brand-shape: 12px; }`;
  const vars = { ...theme.themes[2].vars, "--bg": "#010203" };

  theme.applyCustomCssTheme(css, vars, "mint");
  assert.equal(document.getElementById("mssh-user-theme-css"), styleElement);
  assert.equal(styleElement.textContent, css);
  assert.equal(rootVars.get("--bg"), "#010203");

  const reloaded = theme.loadTheme();
  assert.equal(reloaded.id, "custom");
  assert.equal(reloaded.css, css);
  assert.equal(theme.getCustomCss(), css);

  theme.applyTheme(reloaded);
  assert.equal(styleElement.textContent, css);
  assert.equal(theme.loadTheme().css, css);

  theme.applyCustomVars({ ...vars, "--accent": "#00aa88" }, "mint");
  assert.equal(theme.loadTheme().css, css);
  assert.equal(theme.loadTheme().vars["--accent"], "#00aa88");
  assert.equal(theme.getCustomBaseId(), "mint");
});

test("saved themes retain CSS and switching presets clears it", () => {
  const css = ".terminal-surface { letter-spacing: .2px; }";
  const saved = theme.saveTheme("CSS Theme", { "--bg": "#101112" }, "zcode-dark", css);

  theme.applyTheme(saved);
  assert.equal(theme.getCustomCss(), css);
  assert.equal(styleElement.textContent, css);
  assert.equal(theme.loadTheme().id, saved.id);

  theme.applyTheme(theme.themes[0]);
  assert.equal(styleElement.textContent, "");
  assert.equal(theme.getCustomCss(), "");
  assert.equal(theme.loadTheme().css, undefined);

  const restored = theme.allThemes().find((item) => item.id === saved.id)!;
  theme.applyTheme(restored);
  assert.equal(styleElement.textContent, css);
  assert.equal(theme.loadTheme().css, css);
  theme.removeSavedTheme(saved.id);
});

test("clearing CSS removes it from the applied page and from the next launch", () => {
  theme.applyCustomCssTheme(".x { color: red; }", { ...theme.themes[0].vars }, "zcode-light");
  theme.applyCustomCssTheme("", { ...theme.themes[0].vars }, "zcode-light");

  assert.equal(styleElement.textContent, "");
  assert.equal(theme.getCustomCss(), "");
  const reloaded = theme.loadTheme();
  assert.equal(reloaded.id, "custom");
  assert.equal(reloaded.css, undefined);
  theme.applyTheme(reloaded);
  assert.equal(styleElement.textContent, "");
});
