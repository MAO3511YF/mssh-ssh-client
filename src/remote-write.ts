const queues = new Map<string, Promise<void>>();

export function remoteWriteKey(sessionId: string, path: string): string {
  if (/^[A-Za-z]:[\\/]/.test(path)) return `${sessionId}\0${path.replace(/\//g, "\\").toLowerCase()}`;
  return `${sessionId}\0${path}`;
}

export function serializeRemoteFile<T>(key: string, operation: () => Promise<T>): Promise<T> {
  return serializeRemoteWrite(key, operation);
}

export function serializeRemoteWrite<T>(key: string, operation: () => Promise<T>): Promise<T> {
  const previous = queues.get(key) ?? Promise.resolve();
  const result = previous.catch(() => {}).then(operation);
  const tail = result.then(() => {}, () => {});
  queues.set(key, tail);
  void tail.then(() => {
    if (queues.get(key) === tail) queues.delete(key);
  });
  return result;
}
