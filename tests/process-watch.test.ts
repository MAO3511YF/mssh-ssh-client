import assert from "node:assert/strict";
import { test } from "node:test";
import { parsePidInput } from "../src/process-watch.ts";

test("PID 输入接受纯数字并在有效范围内", () => {
  assert.equal(parsePidInput("1"), 1);
  assert.equal(parsePidInput(" 2481 "), 2481);
  assert.equal(parsePidInput("4294967295"), 4294967295);
});

test("PID 输入拒绝空值、非数字、负数与溢出值", () => {
  for (const raw of ["", "  ", "abc", "12a", "-1", "+1", "1.5", "1 2", "0", "4294967296"]) {
    assert.equal(parsePidInput(raw), null, `不应接受: ${raw}`);
  }
});
