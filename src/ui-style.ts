export type UiStyleId = "classic";

export interface UiStyleOption {
  id: UiStyleId;
  name: string;
  tagline: string;
  description: string;
}

export const UI_STYLES: UiStyleOption[] = [
  {
    id: "classic",
    name: "经典紧凑",
    tagline: "当前唯一风格",
    description: "紧凑布局与柔和外轮廓，各区域无缝贴合、分隔线严格对齐。",
  },
];

// 固定为经典紧凑风格：旧版本保存的 soft / float / glass 选择不再生效。
const UI_STYLE_KEY = "mssh.ui.style.v2";
const VALID_IDS = new Set<UiStyleId>(UI_STYLES.map((style) => style.id));

export const DEFAULT_UI_STYLE: UiStyleId = "classic";

export function loadUiStyle(): UiStyleId {
  return DEFAULT_UI_STYLE;
}

export function applyUiStyle(id: UiStyleId) {
  const next: UiStyleId = VALID_IDS.has(id) ? id : DEFAULT_UI_STYLE;
  document.documentElement.dataset.uiStyle = next;
  try {
    localStorage.setItem(UI_STYLE_KEY, next);
  } catch {
    // localStorage may be unavailable in hardened previews.
  }
  return next;
}
