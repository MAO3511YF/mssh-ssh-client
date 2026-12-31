import type { TransferProtocol } from "./types";

export type StandaloneFtpProtocol = "ftp" | "ftps" | "ftps-implicit";
export type ConnectionDialogKind = "ssh" | "ftp" | "local";

export const DEFAULT_FTP_PROTOCOL: StandaloneFtpProtocol = "ftps";

export interface ConnectionDialogChoice {
  kind: ConnectionDialogKind;
  ftpProtocol: StandaloneFtpProtocol;
}

export function isTransferProtocol(value: unknown): value is TransferProtocol {
  return value === "sftp" || value === "ftp" || value === "ftps" || value === "ftps-implicit";
}

export function isStandaloneFtpProtocol(value: unknown): value is StandaloneFtpProtocol {
  return value === "ftp" || value === "ftps" || value === "ftps-implicit";
}

/**
 * 新建连接默认走 SSH（端口 22），连接后直接使用内置文件面板；
 * 只有编辑旧版独立文件连接时才保留原 FTP/FTPS 配置。
 */
export function initialConnectionChoice(
  editing?: { type: string; protocol?: string },
): ConnectionDialogChoice {
  if (!editing) return { kind: "ssh", ftpProtocol: DEFAULT_FTP_PROTOCOL };
  if (editing.type === "local") return { kind: "local", ftpProtocol: DEFAULT_FTP_PROTOCOL };
  if (editing.type === "transfer" && isStandaloneFtpProtocol(editing.protocol)) {
    return { kind: "ftp", ftpProtocol: editing.protocol };
  }
  return { kind: "ssh", ftpProtocol: DEFAULT_FTP_PROTOCOL };
}

export function defaultTransferPort(protocol: TransferProtocol): number {
  if (protocol === "sftp") return 22;
  if (protocol === "ftps-implicit") return 990;
  return 21;
}

export function transferProtocolLabel(protocol: string | undefined, compact = false): string {
  if (protocol === "ftps") return "FTPS";
  if (protocol === "ftps-implicit") return compact ? "FTPS-I" : "FTPS（隐式）";
  if (protocol === "sftp") return "SFTP";
  return "FTP";
}
