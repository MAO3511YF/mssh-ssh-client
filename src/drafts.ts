import type { EditorFile } from "./types";

/**
 * 切换草稿目录时合并两份草稿：
 * - 当前内存中的草稿优先（同一 id 以最新编辑内容为准）
 * - 目标目录里已有的其它草稿继续保留
 * 这样切到已有草稿的目录（例如恢复默认目录）不会把当前草稿丢掉。
 */
export function mergeDraftFiles(current: EditorFile[], incoming: EditorFile[]): EditorFile[] {
  const byId = new Map<string, EditorFile>();
  for (const file of current) byId.set(file.id, file);
  for (const file of incoming) {
    if (!byId.has(file.id)) byId.set(file.id, file);
  }
  return [...byId.values()];
}
