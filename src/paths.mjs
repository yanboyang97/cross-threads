import os from 'node:os';
import path from 'node:path';

export function getHomeDir() {
  return os.homedir();
}

export function isWindowsPathLike(raw) {
  if (!raw || typeof raw !== 'string') return false;
  const s = raw.trim();
  return (
    /^[a-zA-Z]:[\\/]/.test(s) ||
    /^\/[a-zA-Z]:[\\/]/.test(s) ||
    s.startsWith('\\\\?\\') ||
    s.startsWith('\\\\') ||
    /^[a-zA-Z]:$/.test(s)
  );
}

/**
 * Decode a file:/// URI (supports both Windows `file:///d%3A/projects/My%20App`
 * and Linux POSIX `file:///home/alice/projects/demo-app`) cleanly on any host OS.
 */
export function uriToLocalPath(uri) {
  if (!uri || typeof uri !== 'string') return '';
  let s = uri.trim();
  if (!s.toLowerCase().startsWith('file://')) {
    // Ignore non-file URI schemes such as vscode-remote://, ssh://, http(s)://
    if (/^[a-zA-Z][a-zA-Z0-9+.-]+:\/\//.test(s)) return '';
    return normalizeFsPath(s);
  }
  try {
    const parsed = new URL(s);
    let p = decodeURIComponent(parsed.pathname || '');
    if (parsed.hostname && parsed.hostname.toLowerCase() !== 'localhost') {
      return normalizeFsPath('\\\\' + parsed.hostname + p.replace(/\//g, '\\'));
    }
    if (/^\/[a-zA-Z]:/.test(p)) {
      p = p.slice(1);
    }
    return normalizeFsPath(p);
  } catch {
    s = s.replace(/^file:\/+/i, '/');
    try { s = decodeURIComponent(s); } catch {}
    if (/^\/[a-zA-Z]:/.test(s)) s = s.slice(1);
    return normalizeFsPath(s);
  }
}

/**
 * Normalize both Windows paths (stripping `\\?\`, uppercasing drive, using `\`)
 * and Linux POSIX paths (preserving `/` and case even when running on Windows).
 */
export function normalizeFsPath(raw) {
  if (!raw || typeof raw !== 'string') return '';
  let s = raw.trim();
  if (!s) return '';

  if (s.startsWith('\\\\?\\UNC\\')) {
    s = '\\\\' + s.slice(8);
  } else if (s.startsWith('\\\\?\\')) {
    s = s.slice(4);
  }
  if (/^\/[a-zA-Z]:[\\/]/.test(s)) {
    s = s.slice(1);
  }

  if (isWindowsPathLike(s)) {
    s = s.replace(/\//g, '\\');
    if (/^[a-zA-Z]:$/.test(s)) {
      return s[0].toUpperCase() + ':\\';
    }
    s = path.win32.normalize(s);
    s = s.replace(/\\{2,}/g, (m, offset) => (offset === 0 ? '\\\\' : '\\'));
    if (/^[a-z]:/.test(s)) {
      s = s[0].toUpperCase() + s.slice(1);
    }
    if (s.length > 3 && s.endsWith('\\')) {
      s = s.replace(/\\+$/, '');
    }
    if (/^[A-Z]:$/.test(s)) {
      s += '\\';
    }
    return s;
  }

  // POSIX path (e.g. /home/alice/projects/demo-app)
  if (s.startsWith('/')) {
    s = path.posix.normalize(s.replace(/\\/g, '/'));
    if (s.length > 1 && s.endsWith('/')) {
      s = s.replace(/\/+$/, '');
    }
    return s;
  }

  // Fallback relative/other
  return process.platform === 'win32' ? s.replace(/\//g, '\\') : path.normalize(s);
}

/**
 * Canonical comparison key for filesystem paths:
 * case-insensitive for Windows paths, case-sensitive for POSIX paths.
 */
export function pathKey(raw) {
  const norm = normalizeFsPath(raw);
  if (!norm) return '';
  if (isWindowsPathLike(norm)) {
    return norm.toLowerCase();
  }
  return norm;
}

/**
 * Check whether childPath is equal to or inside rootPath.
 */
export function isPathInside(childPath, rootPath) {
  const c = pathKey(childPath);
  const r = pathKey(rootPath);
  if (!c || !r) return false;
  if (c === r) return true;
  const sep = isWindowsPathLike(r) ? '\\' : '/';
  const prefix = r.endsWith(sep) ? r : r + sep;
  return c.startsWith(prefix);
}

/**
 * Detect Codex auto-generated quick-chat working directories under
 * `Documents/Codex/YYYY-MM-DD/<slug>` so they group cleanly into General.
 */
export function isCodexQuickChatPath(normPath) {
  if (!normPath) return true;
  const key = pathKey(normPath).toLowerCase();
  return /[\\/]documents[\\/]codex[\\/]\d{4}-\d{2}-\d{2}([\\/]|$)/i.test(key);
}

function normalizeEpochNumber(n) {
  if (!Number.isFinite(n) || n <= 0) return 0;
  if (n >= 1e17) return Math.round(n / 1e6); // nanoseconds -> ms
  if (n >= 1e14) return Math.round(n / 1e3); // microseconds -> ms
  if (n < 1e12) return Math.round(n * 1000); // seconds -> ms
  return Math.round(n); // milliseconds
}

/**
 * Parse various timestamp representations (Unix sec/ms/us/ns, ISO string, SQLite UTC datetime,
 * Go time.Time string) into epoch milliseconds.
 */
export function safeTimeMs(val) {
  if (val == null || val === '') return 0;
  if (typeof val === 'bigint') {
    return normalizeEpochNumber(Number(val));
  }
  if (typeof val === 'number') {
    return normalizeEpochNumber(val);
  }
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!trimmed) return 0;
    if (/^\d+(\.\d+)?$/.test(trimmed)) {
      return normalizeEpochNumber(Number(trimmed));
    }
    // Match ISO / SQLite UTC datetime / Go time.Time (`2026-11-30 10:00:00.123456789 +0000 UTC`)
    const m = trimmed.match(
      /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(?:\.(\d+))?(?:\s*(Z|[+-]\d{2}:?\d{2}))?(?:\s+[A-Za-z0-9_/+.-]+)*(?:\s+m=[+-]?\d+(?:\.\d+)?)?$/i
    );
    if (m) {
      const datePart = m[1];
      const timePart = m[2];
      const frac = m[3] ? '.' + m[3].slice(0, 3).padEnd(3, '0') : '';
      let tz = m[4] ? m[4].toUpperCase() : 'Z';
      if (/^[+-]\d{4}$/.test(tz)) {
        tz = `${tz.slice(0, 3)}:${tz.slice(3)}`;
      }
      const ms = Date.parse(`${datePart}T${timePart}${frac}${tz}`);
      return Number.isFinite(ms) ? ms : 0;
    }
    let iso = trimmed.replace(' ', 'T');
    iso = iso.replace(/(\.\d{3})\d+/, '$1');
    const ms = Date.parse(iso);
    return Number.isFinite(ms) ? ms : 0;
  }
  return 0;
}

export function basenamePretty(normPath) {
  if (!normPath) return '';
  const cleaned = normPath.replace(/[\\/]+$/, '');
  const parts = cleaned.split(/[\\/]/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : normPath;
}
