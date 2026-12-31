import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";

test("private key passphrase is encrypted through the driver and never persisted", async () => {
  const storage = new Map<string, string>();
  const calls: unknown[][] = [];
  const connected: import("../src/types.ts").SessionConfig[] = [];
  const globals = globalThis as unknown as Record<string, unknown>;
  globals.__msshSecretCalls = calls;
  globals.__msshConnected = connected;
  globals.localStorage = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  };
  globals.window = {
    dispatchEvent: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
  };

  const bundled = await build({
    entryPoints: ["src/store.ts"],
    bundle: true,
    platform: "node",
    format: "esm",
    write: false,
    plugins: [{
      name: "secret-driver-stub",
      setup(build) {
        build.onResolve({ filter: /^\.\/drivers$/ }, () => ({ path: "driver", namespace: "stub" }));
        build.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
          contents: `
            const calls = globalThis.__msshSecretCalls;
            const record = (name) => async (...args) => { calls.push([name, ...args]); };
            export const driver = {
              kind: "mock",
              secretSet: record("password-set"),
              secretHas: async () => false,
              secretRemove: record("password-remove"),
              keyPassphraseSet: record("passphrase-set"),
              keyPassphraseHas: async () => false,
              keyPassphraseRemove: record("passphrase-remove"),
              connect: async (config) => { globalThis.__msshConnected.push(config); },
              disconnect: async () => {},
              sftpCanonicalize: async (_id, path) => path,
              connectionGeneration: () => 1,
            };
          `,
          loader: "js",
        }));
      },
    }],
  });
  const javascript = Buffer.from(bundled.outputFiles[0].contents).toString("utf8");
  const { useAppStore } = await import(
    `data:text/javascript;base64,${Buffer.from(javascript).toString("base64")}`
  ) as typeof import("../src/store.ts");
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
  const config = {
    id: "s-key",
    type: "ssh" as const,
    name: "Protected key",
    directory: "work",
    host: "example.test",
    port: 22,
    username: "deploy",
    authMethod: "privateKey" as const,
    privateKeyPath: "~/.ssh/id_ed25519",
    keyPassphrase: "correct horse battery staple",
    color: "#3b6ef5",
    createdAt: 1,
  };

  useAppStore.getState().upsertSession(config);
  await tick();

  assert.ok(calls.some((call) => call[0] === "passphrase-set"
    && call[1] === config.id
    && call[2] === config.keyPassphrase
    && call[3] === config.host));
  assert.equal(calls.some((call) => call[0] === "password-set"), false);
  for (const value of storage.values()) {
    assert.equal(value.includes(config.keyPassphrase), false);
    assert.equal(value.includes("keyPassphrase"), false);
  }
  assert.equal(("keyPassphrase" in useAppStore.getState().sessions[0]), false);

  calls.length = 0;
  useAppStore.getState().upsertSession({ ...config, keyPassphrase: "" });
  await tick();
  assert.equal(calls.some((call) => call[0] === "passphrase-set" || call[0] === "passphrase-remove"), false,
    "leaving a saved passphrase blank must keep it");

  useAppStore.getState().openWorkspace(config);
  await tick();
  await tick();
  assert.ok(calls.some((call) => call[0] === "passphrase-set"));
  assert.equal(useAppStore.getState().workspaces[0].session.keyPassphrase, undefined);
  assert.equal(connected[0].keyPassphrase, undefined);
  for (const value of storage.values()) assert.equal(value.includes(config.keyPassphrase), false);

  calls.length = 0;
  useAppStore.getState().upsertSession({ ...config, authMethod: "password", password: "login-secret", keyPassphrase: undefined });
  await tick();
  assert.ok(calls.some((call) => call[0] === "passphrase-remove" && call[1] === config.id));
  assert.ok(calls.some((call) => call[0] === "password-set"));

  calls.length = 0;
  useAppStore.getState().deleteSession(config.id);
  await tick();
  assert.ok(calls.some((call) => call[0] === "passphrase-remove" && call[1] === config.id));
  assert.ok(calls.some((call) => call[0] === "password-remove" && call[1] === config.id));
});
