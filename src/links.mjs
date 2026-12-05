/**
 * Zero-dependency, browser + Node compatible link parser, normalizer, and thread link extractor.
 * Recognizes all link styles emitted by Antigravity 2.0 and Codex Desktop across Windows & Linux:
 *  - AGY `file:///...` links (with URL-encoding and `#Lstart-Lend` anchors)
 *  - Codex angle-bracketed paths `[label](<E:/path with spaces/file.pdf>)`
 *  - Codex bare POSIX / Windows paths `[label](/home/user/doc.md:16)` or `[label](E:/a/b.tex)`
 *  - Relative file links `[label](./README.md)` resolved against thread project / base dir
 *  - AGY conversation links `[label](conversation://<id>)` and `thread://<source>/<id>`
 *  - Codex spawned thread directives `::created-thread{threadId="<id>"}`
 *  - Codex mentioned-file headers `## file.md: /abs/path/to/file.md`
 *  - AGY customization links `[label](customization://<name>)`
 *  - Markdown and bare `http://` / `https://` web links
 */

const FILE_EXT_RE = /\.[A-Za-z0-9]{1,10}$/;

export function isWindowsPathString(raw) {
  if (!raw || typeof raw !== 'string') return false;
  const s = raw.trim();
  return (
    /^[a-zA-Z]:[\\/]/.test(s) ||
    /^\/[a-zA-Z]:[\\/]/.test(s) ||
    s.startsWith('\\\\?\\') ||
    s.startsWith('\\\\')
  );
}

export function isPosixAbsPath(raw) {
  if (!raw || typeof raw !== 'string') return false;
  const s = raw.trim();
  return s.startsWith('/') && !s.startsWith('//') && !/^\/[a-zA-Z]:[\\/]/.test(s);
}

export function normalizePosixPath(p) {
  const parts = String(p || '').replace(/\\/g, '/').split('/');
  const out = [];
  const isAbs = String(p || '').startsWith('/');
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (out.length && out[out.length - 1] !== '..') out.pop();
      else if (!isAbs) out.push('..');
    } else {
      out.push(part);
    }
  }
  const joined = (isAbs ? '/' : '') + out.join('/');
  return joined || (isAbs ? '/' : '.');
}

export function normalizeLinkFsPath(raw) {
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

  if (isWindowsPathString(s)) {
    s = s.replace(/\//g, '\\');
    s = s.replace(/\\{2,}/g, (m, offset) => (offset === 0 ? '\\\\' : '\\'));
    if (/^[a-z]:/.test(s)) {
      s = s[0].toUpperCase() + s.slice(1);
    }
    // Resolve `.` and `..` segments safely on Windows paths
    const driveMatch = s.match(/^([A-Z]:\\)(.*)$/);
    if (driveMatch) {
      const segs = driveMatch[2].split('\\');
      const stack = [];
      for (const seg of segs) {
        if (!seg || seg === '.') continue;
        if (seg === '..') {
          if (stack.length) stack.pop();
        } else {
          stack.push(seg);
        }
      }
      return driveMatch[1] + stack.join('\\');
    }
    if (s.length > 3 && s.endsWith('\\')) s = s.replace(/\\+$/, '');
    return s;
  }

  if (s.startsWith('/')) {
    return normalizePosixPath(s);
  }

  return s;
}

export function decodeFileUriToPath(uri) {
  if (!uri || typeof uri !== 'string') return '';
  let s = uri.trim();
  if (!/^file:\/\//i.test(s)) return normalizeLinkFsPath(s);

  // Strip fragment / query if still attached
  s = s.replace(/[?#].*$/, '');

  try {
    const parsed = new URL(s);
    let p = decodeURIComponent(parsed.pathname || '');
    if (parsed.hostname && parsed.hostname !== 'localhost') {
      // UNC path file://server/share/path
      return normalizeLinkFsPath('\\\\' + parsed.hostname + p.replace(/\//g, '\\'));
    }
    if (/^\/[a-zA-Z]:/.test(p)) p = p.slice(1);
    return normalizeLinkFsPath(p);
  } catch {
    let p = s.replace(/^file:\/+/i, '/');
    try { p = decodeURIComponent(p); } catch {}
    if (/^\/[a-zA-Z]:/.test(p)) p = p.slice(1);
    return normalizeLinkFsPath(p);
  }
}

export function localPathToFileUri(fsPath) {
  const norm = normalizeLinkFsPath(fsPath);
  if (!norm) return '';
  if (isWindowsPathString(norm)) {
    if (norm.startsWith('\\\\')) {
      const rest = norm.slice(2).split('\\').map((seg) => encodeURIComponent(seg)).join('/');
      return `file://${rest}`;
    }
    const parts = norm.split('\\');
    const drive = parts[0]; // e.g. C:
    const rest = parts.slice(1).filter((seg) => seg.length > 0).map((seg) => encodeURIComponent(seg)).join('/');
    return `file:///${drive}/${rest}`;
  }
  const parts = norm.split('/').map((seg) => encodeURIComponent(seg)).join('/');
  return `file://${parts.startsWith('/') ? '' : '/'}${parts}`;
}

export function getPathBasename(fsPath) {
  if (!fsPath) return '';
  const cleaned = String(fsPath).replace(/[\\/]+$/, '');
  const parts = cleaned.split(/[\\/]/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : fsPath;
}

export function getPathDirname(fsPath) {
  const norm = normalizeLinkFsPath(fsPath);
  if (!norm) return '';
  if (isWindowsPathString(norm)) {
    const idx = norm.lastIndexOf('\\');
    if (idx <= 2) return norm.slice(0, 3);
    return norm.slice(0, idx);
  }
  const idx = norm.lastIndexOf('/');
  if (idx <= 0) return '/';
  return norm.slice(0, idx);
}

export function getPathExtension(fsPath) {
  const base = getPathBasename(fsPath);
  const dot = base.lastIndexOf('.');
  if (dot <= 0 || dot === base.length - 1) return '';
  return base.slice(dot).toLowerCase();
}

export function resolveRelativeLinkPath(relPath, baseDir) {
  if (!relPath) return '';
  if (isWindowsPathString(relPath) || isPosixAbsPath(relPath)) {
    return normalizeLinkFsPath(relPath);
  }
  if (!baseDir) return relPath;
  const normBase = normalizeLinkFsPath(baseDir);
  if (isWindowsPathString(normBase)) {
    const joined = normBase.replace(/\\+$/, '') + '\\' + relPath.replace(/\//g, '\\');
    return normalizeLinkFsPath(joined);
  }
  const joined = normBase.replace(/\/+$/, '') + '/' + relPath.replace(/\\/g, '/');
  return normalizeLinkFsPath(joined);
}

/**
 * Linear-time, ReDoS-proof scanner for Markdown links `[label](<target>)` and `[label](target "optional title")`.
 * Supports balanced nested parentheses in URLs/paths and avoids catastrophic regex backtracking on
 * unclosed links, link titles, or paths containing unescaped spaces.
 */
export function replaceMarkdownLinks(input, replacer) {
  const text = String(input ?? '');
  const len = text.length;
  if (!len || !text.includes('](')) return text;

  const MAX_TARGET_LEN = 2048;
  let out = '';
  let lastEmit = 0;
  let i = 0;

  while (i < len) {
    const openBr = text.indexOf('[', i);
    if (openBr < 0) break;

    // Scan for matching `]` on the same line (non-empty label, ignoring nested `[` by restarting at inner `[`)
    let j = openBr + 1;
    let closeBr = -1;
    while (j < len) {
      const ch = text[j];
      if (ch === '\n' || ch === '[') break;
      if (ch === '\\' && j + 1 < len && text[j + 1] !== '\n') {
        j += 2;
        continue;
      }
      if (ch === ']') {
        closeBr = j;
        break;
      }
      j++;
    }

    if (closeBr <= openBr + 1 || closeBr + 1 >= len || text[closeBr + 1] !== '(') {
      i = openBr + 1;
      continue;
    }

    const label = text.slice(openBr + 1, closeBr);
    const targetStart = closeBr + 2;
    let endParen = -1;
    let angleTarget = '';
    let plainTarget = '';

    if (targetStart < len && text[targetStart] === '<') {
      // Angle-bracketed target: `(<path with spaces>)` or `(<path> "title")`
      let k = targetStart + 1;
      const limit = Math.min(len, targetStart + MAX_TARGET_LEN);
      let closeAngle = -1;
      while (k < limit) {
        const ch = text[k];
        if (ch === '\n' || ch === '<') break;
        if (ch === '>') {
          closeAngle = k;
          break;
        }
        k++;
      }
      if (closeAngle > targetStart + 1) {
        let after = closeAngle + 1;
        while (after < len && (text[after] === ' ' || text[after] === '\t')) after++;
        if (after < len && text[after] === ')') {
          angleTarget = text.slice(targetStart + 1, closeAngle);
          endParen = after;
        } else if (after < len && (text[after] === '"' || text[after] === "'")) {
          const quote = text[after];
          let tIdx = after + 1;
          const tLimit = Math.min(len, after + 512);
          while (tIdx < tLimit && text[tIdx] !== '\n') {
            if (text[tIdx] === '\\' && tIdx + 1 < tLimit) { tIdx += 2; continue; }
            if (text[tIdx] === quote) { tIdx++; break; }
            tIdx++;
          }
          if (tIdx > after + 1 && text[tIdx - 1] === quote) {
            while (tIdx < len && (text[tIdx] === ' ' || text[tIdx] === '\t')) tIdx++;
            if (tIdx < len && text[tIdx] === ')') {
              angleTarget = text.slice(targetStart + 1, closeAngle);
              endParen = tIdx;
            }
          }
        }
      }
    } else {
      // Plain target with balanced nested parentheses and optional CommonMark title (`"..."` / `'...'`)
      let k = targetStart;
      const limit = Math.min(len, targetStart + MAX_TARGET_LEN);
      let parenDepth = 0;
      let targetEnd = -1;
      while (k < limit) {
        const ch = text[k];
        if (ch === '\n' || ch === '<' || ch === '>') break;
        if (ch === ' ' || ch === '\t') {
          if (parenDepth === 0 && k > targetStart) {
            targetEnd = k;
          }
          break;
        }
        if (ch === '(') {
          parenDepth++;
          if (parenDepth > 16) break;
        } else if (ch === ')') {
          if (parenDepth === 0) {
            if (k > targetStart) {
              plainTarget = text.slice(targetStart, k);
              endParen = k;
            }
            break;
          }
          parenDepth--;
        }
        k++;
      }

      // If stopped at space with balanced parens, allow optional quoted title before `)`
      if (endParen < 0 && targetEnd > targetStart) {
        let after = targetEnd;
        while (after < len && (text[after] === ' ' || text[after] === '\t')) after++;
        if (after < len && text[after] === ')') {
          plainTarget = text.slice(targetStart, targetEnd);
          endParen = after;
        } else if (after < len && (text[after] === '"' || text[after] === "'")) {
          const quote = text[after];
          let tIdx = after + 1;
          const tLimit = Math.min(len, after + 512);
          while (tIdx < tLimit && text[tIdx] !== '\n') {
            if (text[tIdx] === '\\' && tIdx + 1 < tLimit) { tIdx += 2; continue; }
            if (text[tIdx] === quote) { tIdx++; break; }
            tIdx++;
          }
          if (tIdx > after + 1 && text[tIdx - 1] === quote) {
            while (tIdx < len && (text[tIdx] === ' ' || text[tIdx] === '\t')) tIdx++;
            if (tIdx < len && text[tIdx] === ')') {
              plainTarget = text.slice(targetStart, targetEnd);
              endParen = tIdx;
            }
          }
        }
      }
    }

    if (endParen >= 0) {
      const fullMatch = text.slice(openBr, endParen + 1);
      const replaced = replacer(fullMatch, label, angleTarget, plainTarget);
      out += text.slice(lastEmit, openBr) + replaced;
      lastEmit = endParen + 1;
      i = endParen + 1;
    } else {
      i = openBr + 1;
    }
  }

  if (lastEmit === 0) return text;
  return out + text.slice(lastEmit);
}

/**
 * Strip optional `#L25-L48`, `#L25`, `#page=3`, `#heading`, `:25-48`, `:25:10`, or `:25` anchors from a file target.
 */
export function splitPathAndLineAnchor(raw) {
  let s = String(raw || '').trim();
  let startLine = null;
  let endLine = null;
  let column = null;
  let page = null;

  // 1. `#L25-L48` or `#L25-48` or `#L25`
  const hashMatch = s.match(/#L(\d+)(?:-L?(\d+))?$/i);
  if (hashMatch) {
    startLine = Number(hashMatch[1]);
    endLine = hashMatch[2] ? Number(hashMatch[2]) : startLine;
    s = s.slice(0, hashMatch.index);
    return { target: s, startLine, endLine, column, page };
  }

  // 1b. `#page=N` PDF anchor
  const pageMatch = s.match(/#page=(\d+)(?:&[^#]*)?$/i);
  if (pageMatch) {
    page = Number(pageMatch[1]);
    s = s.slice(0, pageMatch.index);
    return { target: s, startLine, endLine, column, page };
  }

  // 1c. Strip non-line hash fragment on file:// URIs or after a file extension (e.g. `docs/guide.md#setup`)
  if (/^file:\/\//i.test(s)) {
    s = s.replace(/#[^#]*$/, '');
  } else {
    const extHashMatch = s.match(/(\.[A-Za-z0-9]{1,10})#[^#\\/]+$/);
    if (extHashMatch) {
      s = s.slice(0, extHashMatch.index + extHashMatch[1].length);
    }
  }

  // 2. `:25:10`, `:25-48`, or `:25` at end (avoiding Windows drive letter like `C:`)
  const colonMatch = s.match(/:(\d+)(?::(\d+)|-(\d+))?$/);
  if (colonMatch && colonMatch.index > 2) {
    startLine = Number(colonMatch[1]);
    if (colonMatch[3]) {
      endLine = Number(colonMatch[3]);
    } else {
      endLine = startLine;
      if (colonMatch[2]) column = Number(colonMatch[2]);
    }
    s = s.slice(0, colonMatch.index);
  }

  return { target: s, startLine, endLine, column, page };
}

/**
 * Classify a single link target string into a structured descriptor:
 *   - { kind: 'web', url }
 *   - { kind: 'thread', source, threadId, rawTarget }
 *   - { kind: 'customization', name, rawTarget }
 *   - { kind: 'file', path, fileUri, startLine, endLine, column, isRelative, ext, basename, rawTarget }
 *   - null if unsupported/non-actionable (e.g. `#section`, `javascript:`, `mailto:`)
 */
export function classifyLinkTarget(rawTarget, context = {}) {
  if (!rawTarget || typeof rawTarget !== 'string') return null;
  let trimmed = rawTarget.trim();
  if (!trimmed) return null;

  // Strip surrounding angle brackets if caller passed `<...>` directly
  if (trimmed.startsWith('<') && trimmed.endsWith('>') && trimmed.length > 2) {
    trimmed = trimmed.slice(1, -1).trim();
  }

  // Block dangerous schemes unconditionally
  if (/^(?:javascript|vbscript|data):/i.test(trimmed)) return null;

  // 1. Web http(s) URLs
  if (/^https?:\/\//i.test(trimmed)) {
    return {
      kind: 'web',
      url: trimmed,
      rawTarget: trimmed,
    };
  }

  // 2. AGY conversation:// links
  const convMatch = trimmed.match(/^conversation:\/\/([A-Za-z0-9._-]+)$/i);
  if (convMatch) {
    return {
      kind: 'thread',
      source: 'agy',
      threadId: convMatch[1],
      rawTarget: trimmed,
    };
  }

  // 3. Cross Threads thread://<source>/<id> links
  const threadUriMatch = trimmed.match(/^thread:\/\/(agy|codex)\/([A-Za-z0-9._-]+)$/i);
  if (threadUriMatch) {
    return {
      kind: 'thread',
      source: threadUriMatch[1].toLowerCase(),
      threadId: threadUriMatch[2],
      rawTarget: trimmed,
    };
  }

  // 4. AGY customization:// links
  const custMatch = trimmed.match(/^customization:\/\/(.+)$/i);
  if (custMatch) {
    return {
      kind: 'customization',
      name: custMatch[1].trim(),
      rawTarget: trimmed,
    };
  }

  // Skip pure hash anchors, mailto, tel, or unknown URI schemes (but NOT Windows drives like `C:/`)
  if (trimmed.startsWith('#') || trimmed.startsWith('//')) return null;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]{1,}:/.test(trimmed) && !/^file:\/\//i.test(trimmed)) {
    return null;
  }

  // 5. File targets: file:///, Windows absolute, POSIX absolute, tilde home path, or relative file paths
  const { target: withoutLine, startLine, endLine, column, page } = splitPathAndLineAnchor(trimmed);
  if (!withoutLine) return null;

  let resolvedPath = '';
  let isRelative = false;

  if (/^file:\/\//i.test(withoutLine)) {
    resolvedPath = decodeFileUriToPath(withoutLine);
  } else if (withoutLine === '~' || withoutLine.startsWith('~/') || withoutLine.startsWith('~\\')) {
    resolvedPath = withoutLine.replace(/\\/g, '/');
  } else if (isWindowsPathString(withoutLine) || isPosixAbsPath(withoutLine)) {
    resolvedPath = normalizeLinkFsPath(withoutLine);
  } else if (
    withoutLine.startsWith('./') ||
    withoutLine.startsWith('../') ||
    withoutLine.includes('/') ||
    withoutLine.includes('\\') ||
    FILE_EXT_RE.test(withoutLine)
  ) {
    isRelative = true;
    const baseDir = context.baseDir || context.threadCwd || context.projectPath || '';
    resolvedPath = baseDir ? resolveRelativeLinkPath(withoutLine, baseDir) : withoutLine;
  } else {
    return null;
  }

  if (!resolvedPath) return null;

  const isTildePath = resolvedPath === '~' || resolvedPath.startsWith('~/');
  return {
    kind: 'file',
    path: resolvedPath,
    fileUri: (isRelative || isTildePath) && !isWindowsPathString(resolvedPath) && !isPosixAbsPath(resolvedPath)
      ? ''
      : localPathToFileUri(resolvedPath),
    startLine,
    endLine,
    column,
    page,
    isRelative,
    ext: getPathExtension(resolvedPath),
    basename: getPathBasename(resolvedPath),
    rawTarget: trimmed,
  };
}

/**
 * Trim trailing punctuation from bare URLs in prose while preserving balanced `(...)`.
 */
export function trimBareUrl(rawUrl) {
  let url = String(rawUrl || '');
  while (url.length > 8) {
    const last = url[url.length - 1];
    if (/[.,;:!?。，；：！？、》」』】）\]'"`]/.test(last)) {
      url = url.slice(0, -1);
      continue;
    }
    if (last === ')') {
      const opens = (url.match(/\(/g) || []).length;
      const closes = (url.match(/\)/g) || []).length;
      if (closes > opens) {
        url = url.slice(0, -1);
        continue;
      }
    }
    break;
  }
  return url;
}

/**
 * Strip fenced code blocks and inline code spans before scanning prose for links
 * so code examples don't pollute extracted thread links.
 */
function stripCodeForLinkScan(text) {
  if (!text || typeof text !== 'string') return '';
  let s = text.replace(/\r\n/g, '\n');
  // Remove fenced code blocks
  s = s.replace(/^[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?^[ \t]*\1[ \t]*$/gm, '');
  // Remove inline code spans
  s = s.replace(/`[^`\n]+`/g, '');
  return s;
}

/**
 * Extract all deduplicated actionable links (files, linked conversations, web URLs)
 * from an array of conversation turns.
 */
export function extractThreadLinks(turns, threadMeta = {}) {
  const context = {
    projectPath: threadMeta.projectPath || '',
    threadCwd: threadMeta.threadCwd || threadMeta.projectPath || '',
  };
  const hostId = threadMeta.hostId || 'local';
  const hostLabel = threadMeta.hostLabel || '';

  const fileMap = new Map();
  const threadMap = new Map();
  const urlMap = new Map();

  const addFile = (info, label, turnIndex) => {
    if (!info || !info.path) return;
    const key = (isWindowsPathString(info.path) ? info.path.toLowerCase() : info.path) +
      (info.startLine ? `:${info.startLine}-${info.endLine || info.startLine}` : '');
    let entry = fileMap.get(key);
    if (!entry) {
      entry = {
        label: (label || info.basename || info.path).trim(),
        path: info.path,
        fileUri: info.fileUri || '',
        startLine: info.startLine,
        endLine: info.endLine,
        ext: info.ext,
        basename: info.basename,
        isRelative: info.isRelative,
        turnIndices: [],
      };
      fileMap.set(key, entry);
    }
    if (turnIndex != null && !entry.turnIndices.includes(turnIndex)) {
      entry.turnIndices.push(turnIndex);
    }
  };

  const addThread = (source, threadId, label, turnIndex) => {
    if (!threadId) return;
    const src = source || threadMeta.source || 'agy';
    const key = `${src}:${threadId}`;
    let entry = threadMap.get(key);
    if (!entry) {
      const uid = hostId && hostId !== 'local'
        ? `ssh:${hostId}:${src}:${threadId}`
        : `${src}:${threadId}`;
      entry = {
        label: (label || `${src === 'codex' ? 'Codex' : 'AGY'} ${threadId.slice(0, 8)}`).trim(),
        source: src,
        threadId,
        uid,
        hostId,
        hostLabel,
        turnIndices: [],
      };
      threadMap.set(key, entry);
    }
    if (turnIndex != null && !entry.turnIndices.includes(turnIndex)) {
      entry.turnIndices.push(turnIndex);
    }
  };

  const addUrl = (url, label, turnIndex) => {
    if (!url) return;
    let entry = urlMap.get(url);
    if (!entry) {
      entry = {
        label: (label || url).trim(),
        url,
        turnIndices: [],
      };
      urlMap.set(url, entry);
    }
    if (turnIndex != null && !entry.turnIndices.includes(turnIndex)) {
      entry.turnIndices.push(turnIndex);
    }
  };

  for (const turn of turns || []) {
    const cleaned = stripCodeForLinkScan(turn?.text || '');
    if (!cleaned) continue;
    const ti = typeof turn.index === 'number' ? turn.index : null;

    // 1. Codex `::created-thread{threadId="..."}` directives
    for (const m of cleaned.matchAll(/::created-thread\{([^}\n]+)\}/g)) {
      const attrs = m[1];
      const idMatch = attrs.match(/\bthreadId\s*=\s*"([^"]+)"/);
      if (idMatch) {
        const titleMatch = attrs.match(/\btitle\s*=\s*"([^"]+)"/);
        addThread('codex', idMatch[1], titleMatch ? titleMatch[1] : `子对话 ${idMatch[1].slice(0, 8)}`, ti);
      }
    }

    // 2. Codex `# Files mentioned by the user:` heading lines: `## NAME: /abs/path`
    for (const m of cleaned.matchAll(/^##\s+([^:\n]+?):\s*((?:[a-zA-Z]:[\\/]|\/)[^\r\n]+)$/gm)) {
      const info = classifyLinkTarget(m[2].trim(), context);
      if (info && info.kind === 'file') {
        addFile(info, m[1].trim(), ti);
      }
    }

    // 3. Markdown links (linear-time scanner: angle-bracketed, balanced-paren, optional title)
    const strippedForBareUrls = replaceMarkdownLinks(
      cleaned,
      (_, label, angleTarget, plainTarget) => {
        const rawTarget = angleTarget || plainTarget || '';
        const info = classifyLinkTarget(rawTarget, context);
        if (info) {
          if (info.kind === 'file') addFile(info, label, ti);
          else if (info.kind === 'thread') addThread(info.source, info.threadId, label, ti);
          else if (info.kind === 'web') addUrl(info.url, label, ti);
        }
        return ' ';
      }
    );

    // 4. Bare http(s) URLs in remaining prose
    for (const m of strippedForBareUrls.matchAll(/https?:\/\/[^\s<>"'`]+/gi)) {
      const url = trimBareUrl(m[0]);
      if (url.length > 8) addUrl(url, url, ti);
    }
  }

  return {
    files: Array.from(fileMap.values()),
    threads: Array.from(threadMap.values()),
    urls: Array.from(urlMap.values()),
  };
}

/**
 * Format extracted thread links into a concise, agent-actionable markdown footer
 * so models reading a thread citation know exact `read_linked_file` / `read_thread` calls.
 */
export function formatThreadLinksSection(links, threadMeta = {}, options = {}) {
  if (!links) return '';
  const files = links.files || [];
  const threads = links.threads || [];
  const urls = links.urls || [];
  if (!files.length && !threads.length && !urls.length) return '';

  const maxFiles = options.maxFiles || 25;
  const maxThreads = options.maxThreads || 15;
  const maxUrls = options.maxUrls || 15;

  const isRemote = Boolean(threadMeta.hostId && threadMeta.hostId !== 'local');
  const hostArg = isRemote ? `host="${threadMeta.hostLabel || threadMeta.hostId}", ` : '';
  const threadUid = threadMeta.uid || (threadMeta.source && threadMeta.id ? `${threadMeta.source}:${threadMeta.id}` : '');

  const lines = [
    '--- 附带链接与可追踪引用 ---',
    `> Agent 如需顺着访问下方附带文件（含本机跨目录、PDF/图片或远端 SSH 文件），请直接调用 \`cross_threads\` 的 \`read_linked_file(${hostArg}target="<路径>"${threadUid ? `, threadId="${threadUid}"` : ''})\`；如需继续追踪关联对话，请调用 \`read_thread(${hostArg}id="<会话ID>")\`。`,
  ];

  if (threads.length) {
    lines.push('**关联/衍生对话：**');
    for (const t of threads.slice(0, maxThreads)) {
      lines.push(`- ${t.label} → \`read_thread(${hostArg}source="${t.source}", id="${t.threadId}")\` (ID: \`${t.uid}\`)`);
    }
    if (threads.length > maxThreads) {
      lines.push(`- ...(其余 ${threads.length - maxThreads} 条关联对话已省略)`);
    }
  }

  if (files.length) {
    lines.push('**附带文件/目录：**');
    for (const f of files.slice(0, maxFiles)) {
      const lineSuffix = f.startLine
        ? (f.endLine && f.endLine !== f.startLine ? ` (L${f.startLine}-L${f.endLine})` : ` (L${f.startLine})`)
        : '';
      lines.push(`- ${f.label}${lineSuffix}: \`${f.path}\``);
    }
    if (files.length > maxFiles) {
      lines.push(`- ...(其余 ${files.length - maxFiles} 个附带文件已省略)`);
    }
  }

  if (urls.length) {
    lines.push('**外部网页链接：**');
    for (const u of urls.slice(0, maxUrls)) {
      const lbl = u.label && u.label !== u.url ? `${u.label}: ` : '';
      lines.push(`- ${lbl}${u.url}`);
    }
    if (urls.length > maxUrls) {
      lines.push(`- ...(其余 ${urls.length - maxUrls} 条外部链接已省略)`);
    }
  }

  return lines.join('\n');
}
