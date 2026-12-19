export function posixShellPath(path: string): string | null {
  if (/[\x00-\x1f\x7f-\x9f]/.test(path)) return null;
  const quote = (value: string) => `'${value.replace(/'/g, "'\\''")}'`;
  if (path === "~") return "~";
  if (path.startsWith("~/")) return `~/${quote(path.slice(2))}`;
  if (path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path)) return quote(path);
  return quote(`./${path.replace(/^\.\//, "")}`);
}
