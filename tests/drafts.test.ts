import assert from "node:assert/strict";
import test from "node:test";
import { mergeDraftFiles } from "../src/drafts.ts";

test("switching draft directory keeps current drafts when target already has drafts", () => {
  const current = [
    { id: "f-1", name: "script.sh", language: "Shell", content: "echo current" },
    { id: "f-2", name: "app.py", language: "Python", content: "print('current')" },
  ];
  const incoming = [
    { id: "f-1", name: "script.sh", language: "Shell", content: "echo stale" },
    { id: "f-old", name: "old.txt", language: "纯文本", content: "old" },
  ];
  const merged = mergeDraftFiles(current, incoming);
  assert.deepEqual(merged.map((f) => f.id), ["f-1", "f-2", "f-old"]);
  // 同 id 以当前编辑中的内容为准，不被目标目录的旧版本覆盖
  assert.equal(merged.find((f) => f.id === "f-1")?.content, "echo current");
  assert.equal(merged.find((f) => f.id === "f-2")?.content, "print('current')");
  assert.equal(merged.find((f) => f.id === "f-old")?.content, "old");
});

test("switching draft directory with empty target keeps all current drafts", () => {
  const current = [{ id: "f-1", name: "a.txt", language: "纯文本", content: "a" }];
  assert.deepEqual(mergeDraftFiles(current, []), current);
});

test("switching draft directory deduplicates repeated ids inside target", () => {
  const merged = mergeDraftFiles(
    [],
    [
      { id: "f-1", name: "a.txt", language: "纯文本", content: "first" },
      { id: "f-1", name: "a.txt", language: "纯文本", content: "second" },
    ],
  );
  assert.equal(merged.length, 1);
  assert.equal(merged[0].content, "first");
});
