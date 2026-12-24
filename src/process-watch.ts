/** 进程监控的 PID 输入校验：只接受 1 - 4294967295 的纯十进制数字。 */
export function parsePidInput(raw: string): number | null {
  const value = raw.trim();
  if (!/^\d+$/.test(value)) return null;
  const pid = Number(value);
  if (!Number.isSafeInteger(pid) || pid < 1 || pid > 4294967295) return null;
  return pid;
}
