import assert from "node:assert/strict";
import test from "node:test";
import { MockDriver } from "../src/drivers/mock.ts";
import type { SshEventHandlers } from "../src/types.ts";

test("mock disconnect during connect suppresses late connected events", async () => {
  const driver = new MockDriver();
  const events: string[] = [];
  const handlers: SshEventHandlers = {
    onData: () => events.push("data"),
    onStatus: (_id, status) => events.push(status),
    onClosed: () => events.push("closed"),
  };
  const pending = driver.connect({
    id: "mock-race",
    type: "ssh",
    name: "race",
    host: "mock",
    port: 22,
    username: "deploy",
    directory: "default",
    authMethod: "none",
    createdAt: 0,
  }, handlers);
  await driver.disconnect("mock-race");
  await pending;
  assert.deepEqual(events, ["connecting", "closed"]);
});
