/** Pure POSIX remote path, permission, and byte-formatting helpers for SFTP UI. */

export interface BreadcrumbSegment {
  label: string;
  path: string;
}

/** Normalizes a POSIX remote path by collapsing repeated slashes, '.', and '..' segments. */
export function normalizeRemotePath(raw: string): string {
  const stack: string[] = [];
  for (const segment of raw.split('/')) {
    if (!segment || segment === '.') {
      continue;
    }
    if (segment === '..') {
      stack.pop();
      continue;
    }
    stack.push(segment);
  }
  return stack.length === 0 ? '/' : `/${stack.join('/')}`;
}

/** Returns true when a remote entry name is non-empty, not '.' or '..', and contains no '/'. */
export function isValidRemoteEntryName(name: string): boolean {
  return name.length > 0 && name !== '.' && name !== '..' && !name.includes('/');
}

/** Joins a remote directory path and child entry name using normalized POSIX separators. */
export function joinRemotePath(dir: string, name: string): string {
  const base = normalizeRemotePath(dir);
  if (!name) {
    return base;
  }
  return normalizeRemotePath(`${base === '/' ? '' : base}/${name}`);
}

/** Returns the parent directory of a normalized POSIX remote path. */
export function parentRemoteDir(path: string): string {
  const normalized = normalizeRemotePath(path);
  const idx = normalized.lastIndexOf('/');
  if (idx <= 0) {
    return '/';
  }
  return normalized.slice(0, idx);
}

/** Splits a remote path into normalized clickable breadcrumb segments preserving UTF-8 and spaces. */
export function buildBreadcrumbs(remotePath: string): BreadcrumbSegment[] {
  const normalized = normalizeRemotePath(remotePath);
  const segments: BreadcrumbSegment[] = [{ label: '/', path: '/' }];
  if (normalized === '/') {
    return segments;
  }
  const parts = normalized.slice(1).split('/');
  let cumulative = '';
  for (const part of parts) {
    cumulative += `/${part}`;
    segments.push({ label: part, path: cumulative });
  }
  return segments;
}

/** Extracts the terminal filename from a local POSIX or Windows file path. */
export function extractFileName(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/');
  const idx = normalized.lastIndexOf('/');
  return idx >= 0 ? normalized.slice(idx + 1) : normalized;
}

/** Formats a byte count into human-readable units. */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) {
    return '0 B';
  }
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let unitIdx = 0;
  while (value >= 1024 && unitIdx < units.length - 1) {
    value /= 1024;
    unitIdx += 1;
  }
  return `${value >= 10 ? value.toFixed(0) : value.toFixed(1)} ${units[unitIdx]}`;
}

/** Formats Unix permission bits as a 4-digit zero-padded octal string (e.g. 0755). */
export function formatOctalMode(permissions: number): string {
  return (permissions & 0o7777).toString(8).padStart(4, '0');
}

/** Formats Unix permission bits as an rwxr-xr-x symbolic mode string. */
export function formatSymbolicPermissions(permissions: number): string {
  const mode = permissions & 0o7777;
  const userExec =
    mode & 0o4000 ? (mode & 0o100 ? 's' : 'S') : mode & 0o100 ? 'x' : '-';
  const groupExec =
    mode & 0o2000 ? (mode & 0o010 ? 's' : 'S') : mode & 0o010 ? 'x' : '-';
  const otherExec =
    mode & 0o1000 ? (mode & 0o001 ? 't' : 'T') : mode & 0o001 ? 'x' : '-';

  return [
    mode & 0o400 ? 'r' : '-',
    mode & 0o200 ? 'w' : '-',
    userExec,
    mode & 0o040 ? 'r' : '-',
    mode & 0o020 ? 'w' : '-',
    groupExec,
    mode & 0o004 ? 'r' : '-',
    mode & 0o002 ? 'w' : '-',
    otherExec,
  ].join('');
}

/** Validates and parses a 3- or 4-digit octal chmod string (000..=7777). */
export function parseOctalMode(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^[0-7]{3,4}$/.test(trimmed)) {
    return null;
  }
  const parsed = Number.parseInt(trimmed, 8);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 0o7777) {
    return null;
  }
  return parsed;
}

/** Formats a Unix epoch seconds timestamp using the active locale. */
export function formatModifiedTimestamp(unixSeconds: number | null): string {
  if (unixSeconds === null || !Number.isFinite(unixSeconds)) {
    return '—';
  }
  return new Date(unixSeconds * 1000).toLocaleString();
}

/** Detects host key mismatch errors from either error kind or formatted message. */
export function isHostKeyMismatchMessage(message: string): boolean {
  const lower = message.toLowerCase();
  return lower.includes('host_key_mismatch') || lower.includes('host key mismatch');
}
