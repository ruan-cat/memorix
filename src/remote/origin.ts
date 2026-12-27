/** Normalize only explicit Git origins. Never derive an account from the local working tree. */
export function normalizeRemoteOrigin(remote: string): string | null {
  if (typeof remote !== 'string' || remote.length > 1024 || remote.trim() !== remote) return null;
  const match = /^(?:https:\/\/([a-z0-9.-]+)(?::443)?\/|ssh:\/\/git@([a-z0-9.-]+)(?::22)?\/|git@([a-z0-9.-]+):)([a-z0-9_.-]+(?:\/[a-z0-9_.-]+)+)$/i.exec(remote);
  if (!match) return null;
  const host = (match[1] ?? match[2] ?? match[3]).toLowerCase();
  const labels = host.split('.');
  if (host.length > 253 || labels.length < 2 || labels.some(label =>
    !label || label.length > 63 || label.startsWith('-') || label.endsWith('-'))) return null;
  const path = match[4].replace(/\.git$/, '');
  if (!validRepositoryPath(path) || path.endsWith('.git')) return null;
  return 'https://' + host + '/' + path;
}

export function validRepositoryPath(value: string): boolean {
  return typeof value === 'string' && value.length <= 1024 && value.includes('/') &&
    value.split('/').every(part => part !== '.' && part !== '..' && /^[a-zA-Z0-9_.-]+$/.test(part));
}
