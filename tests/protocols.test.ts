import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_FTP_PROTOCOL,
  defaultTransferPort,
  initialConnectionChoice,
  isStandaloneFtpProtocol,
  isTransferProtocol,
  transferProtocolLabel,
} from "../src/protocols.ts";

test("transfer protocols include plain FTP, explicit FTPS and implicit FTPS", () => {
  assert.equal(isTransferProtocol("sftp"), true);
  assert.equal(isTransferProtocol("ftp"), true);
  assert.equal(isTransferProtocol("ftps"), true);
  assert.equal(isTransferProtocol("ftps-implicit"), true);
  assert.equal(isTransferProtocol("ftp+ssh"), false);

  assert.equal(isStandaloneFtpProtocol("ftp"), true);
  assert.equal(isStandaloneFtpProtocol("ftps"), true);
  assert.equal(isStandaloneFtpProtocol("ftps-implicit"), true);
  assert.equal(isStandaloneFtpProtocol("sftp"), false);
});

test("transfer protocol defaults and labels distinguish FTPS modes", () => {
  assert.equal(defaultTransferPort("sftp"), 22);
  assert.equal(defaultTransferPort("ftp"), 21);
  assert.equal(defaultTransferPort("ftps"), 21);
  assert.equal(defaultTransferPort("ftps-implicit"), 990);

  assert.equal(transferProtocolLabel("ftp"), "FTP");
  assert.equal(transferProtocolLabel("ftps"), "FTPS");
  assert.equal(transferProtocolLabel("ftps-implicit"), "FTPS（隐式）");
  assert.equal(transferProtocolLabel("ftps-implicit", true), "FTPS-I");
});

test("new connections default to SSH while legacy transfer edits keep the original protocol", () => {
  assert.equal(DEFAULT_FTP_PROTOCOL, "ftps");
  assert.deepEqual(initialConnectionChoice(), { kind: "ssh", ftpProtocol: "ftps" });
  assert.deepEqual(
    initialConnectionChoice({ type: "transfer", protocol: "ftp" }),
    { kind: "ftp", ftpProtocol: "ftp" },
  );
  assert.deepEqual(
    initialConnectionChoice({ type: "transfer", protocol: "ftps-implicit" }),
    { kind: "ftp", ftpProtocol: "ftps-implicit" },
  );
  assert.equal(initialConnectionChoice({ type: "ssh", protocol: "sftp" }).kind, "ssh");
  assert.equal(initialConnectionChoice({ type: "local" }).kind, "local");
});
