import assert from "node:assert/strict";
import test from "node:test";
import { posixShellPath } from "../src/shell-path.ts";

test("shell paths reject terminal control characters", () => {
  assert.equal(posixShellPath("/tmp/\x15echo PWNED #"), null);
  assert.equal(posixShellPath("/tmp/\x1b]0;title\x07"), null);
  assert.equal(posixShellPath("/tmp/\x9d7;file://evil/tmp\x9c"), null);
  assert.equal(posixShellPath("/tmp/line\nbreak"), null);
});

test("shell paths quote metacharacters and embedded quotes", () => {
  assert.equal(posixShellPath("/tmp/a;echo PWNED"), "'/tmp/a;echo PWNED'");
  assert.equal(posixShellPath("/tmp/it's"), "'/tmp/it'\\''s'");
  assert.equal(posixShellPath("relative dir"), "'./relative dir'");
});
