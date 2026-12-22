/**
 * 剪贴板统一封装。
 *
 * Tauri 环境读写都走官方 clipboard-manager 插件；
 * 不会触发 WebView2 的「tauri.localhost 想要查看剪贴板」权限弹窗，也不需要额外确认；
 * 浏览器预览（mock 模式）回退到 navigator.clipboard。
 */
import { invoke } from "@tauri-apps/api/core";
import { isTauri } from "./windowControl";

async function nativeClipboard() {
  const { writeText } = await import("@tauri-apps/plugin-clipboard-manager");
  return { writeText };
}

export async function clipboardReadText(): Promise<string> {
  if (isTauri()) return invoke<string>("clipboard_read_text");
  return navigator.clipboard.readText();
}

export async function clipboardWriteText(text: string): Promise<void> {
  if (isTauri()) {
    const { writeText } = await nativeClipboard();
    return writeText(text);
  }
  return navigator.clipboard.writeText(text);
}
