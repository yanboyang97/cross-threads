import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  classifyLinkTarget,
  extractThreadLinks,
  getPathBasename,
  getPathDirname,
  getPathExtension,
  localPathToFileUri,
  normalizeLinkFsPath,
  resolveRelativeLinkPath,
} from './links.mjs';

const IMAGE_MIME_BY_EXT = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp',
};

const SAFE_LOCAL_OPEN_EXTS = new Set([
  '.pdf',
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.svg',
  '.bmp',
  '.txt',
  '.md',
  '.markdown',
  '.json',
  '.yaml',
  '.yml',
  '.csv',
  '.tsv',
  '.log',
  '.tex',
  '.bib',
  '.docx',
  '.xlsx',
  '.pptx',
  '.rtf',
  '.epub',
]);

const BLOCKED_BASENAMES = new Set([
  'id_rsa',
  'id_dsa',
  'id_ecdsa',
  'id_ed25519',
  'id_xmss',
  '.netrc',
  '_netrc',
  '.git-credentials',
  '.npmrc',
  '.pypirc',
  'shadow',
  'gshadow',
  'master.passwd',
  'authorized_keys',
  'credentials.json',
  '.env',
  '.env.local',
  '.env.production',
  '.env.development',
]);

const BLOCKED_EXTS = new Set(['.pem', '.p12', '.pfx', '.jks', '.kdbx', '.ppk']);

const MAX_TEXT_SCAN_BYTES = 8 * 1024 * 1024;
const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
const MAX_PDF_BYTES = 50 * 1024 * 1024;

let cachedPyCmd = undefined;

function detectPythonCmd() {
  if (cachedPyCmd !== undefined) return cachedPyCmd;
  const candidates = ['python3', 'python'];
  if (process.platform === 'win32') {
    const home = process.env.USERPROFILE || '';
    const localApp = process.env.LOCALAPPDATA || '';
    candidates.push(
      'py',
      path.join(home, 'miniconda3', 'python.exe'),
      path.join(home, 'anaconda3', 'python.exe'),
      'C:\\ProgramData\\miniconda3\\python.exe',
      'C:\\ProgramData\\anaconda3\\python.exe'
    );
    const pyProgramsDir = path.join(localApp, 'Programs', 'Python');
    try {
      if (fs.existsSync(pyProgramsDir)) {
        for (const ent of fs.readdirSync(pyProgramsDir).sort().reverse()) {
          candidates.push(path.join(pyProgramsDir, ent, 'python.exe'));
        }
      }
    } catch {}
  }
  for (const cmd of candidates) {
    if (!cmd) continue;
    if (cmd.includes('\\') || cmd.includes('/')) {
      if (!fs.existsSync(cmd)) continue;
    }
    try {
      execFileSync(cmd, ['-c', 'import sys; sys.exit(0)'], { stdio: 'ignore', timeout: 2500 });
      cachedPyCmd = cmd;
      return cmd;
    } catch {
      // try next
    }
  }
  cachedPyCmd = '';
  return '';
}

/**
 * Guard against accidentally exposing private keys, credentials, or device files.
 */
export function assertSafeReadablePath(fsPath) {
  const norm = normalizeLinkFsPath(fsPath);
  if (!norm) {
    throw new Error('文件路径为空');
  }
  const slashNorm = norm.replace(/\\/g, '/');
  const lower = slashNorm.toLowerCase();
  const base = getPathBasename(norm).toLowerCase();
  const ext = getPathExtension(norm).toLowerCase();

  if (BLOCKED_BASENAMES.has(base) || BLOCKED_EXTS.has(ext)) {
    throw new Error(`出于安全策略，只读链接访问已屏蔽私钥与凭据类文件: ${base}`);
  }
  if (/\/\.ssh\/(?!config$|known_hosts$|[^/]+\.pub$)[^/]+$/i.test(lower)) {
    throw new Error(`出于安全策略，禁止通过链接工具读取 ~/.ssh 私钥文件: ${base}`);
  }
  if (/\/\.aws\/credentials$/i.test(lower) || /\/\.gnupg\//i.test(lower)) {
    throw new Error(`出于安全策略，禁止通过链接工具读取凭据目录文件: ${base}`);
  }
  if (/^\/dev\//i.test(lower) || /^\/proc\/[^/]+\/environ$/i.test(lower)) {
    throw new Error(`出于安全策略，禁止读取系统特殊设备文件: ${norm}`);
  }
  return norm;
}

function sniffBinary(buffer) {
  const len = Math.min(buffer.length, 4096);
  let suspicious = 0;
  for (let i = 0; i < len; i++) {
    const b = buffer[i];
    if (b === 0) return true;
    if (b < 7 || (b > 14 && b < 32)) suspicious++;
  }
  return len > 0 && suspicious / len > 0.3;
}

const PDF_READ_PY = String.raw`# -*- coding: utf-8 -*-
import base64, json, os, shutil, subprocess, sys, tempfile

pdf_path = sys.argv[1]
page_req = int(sys.argv[2]) if len(sys.argv) > 2 and sys.argv[2].isdigit() else 0
max_chars = int(sys.argv[3]) if len(sys.argv) > 3 and sys.argv[3].isdigit() else 24000
render_image = (sys.argv[4] == "1") if len(sys.argv) > 4 else False

result = {
    "extractor": "none",
    "totalPages": None,
    "page": page_req or 1,
    "content": "",
    "truncated": False,
    "imageBase64": "",
    "imageMime": "image/png",
}

def render_with_pdftoppm(pno):
    ppm = shutil.which("pdftoppm")
    if not ppm:
        return ""
    with tempfile.TemporaryDirectory() as td:
        out_prefix = os.path.join(td, "page")
        try:
            subprocess.check_call(
                [ppm, "-png", "-r", "140", "-f", str(pno), "-l", str(pno), "-singlefile", pdf_path, out_prefix],
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=12
            )
            png_path = out_prefix + ".png"
            if os.path.isfile(png_path) and os.path.getsize(png_path) <= 1800000:
                with open(png_path, "rb") as f:
                    return base64.b64encode(f.read()).decode("ascii")
        except Exception:
            pass
    return ""

# 1. Try PyMuPDF (fitz) — supports both text extraction and crisp page rendering
try:
    import fitz
    doc = fitz.open(pdf_path)
    total = len(doc)
    result["extractor"] = "fitz"
    result["totalPages"] = total
    if total > 0:
        if page_req > 0:
            p_idx = min(max(page_req, 1), total) - 1
            result["page"] = p_idx + 1
            txt = doc[p_idx].get_text("text") or ""
            if len(txt) > max_chars:
                txt = txt[:max_chars]
                result["truncated"] = True
            result["content"] = txt.strip()
        else:
            parts = []
            used = 0
            for idx in range(total):
                pt = (doc[idx].get_text("text") or "").strip()
                header = f"--- Page {idx + 1}/{total} ---\n"
                chunk = header + pt + "\n\n"
                if used + len(chunk) > max_chars:
                    rem = max(0, max_chars - used)
                    if rem > len(header) + 40:
                        parts.append(chunk[:rem])
                    result["truncated"] = True
                    break
                parts.append(chunk)
                used += len(chunk)
            result["content"] = "".join(parts).strip()

        need_img = render_image or (len(result["content"]) < 80)
        if need_img:
            p_idx = min(max(result["page"], 1), total) - 1
            pix = doc[p_idx].get_pixmap(dpi=140)
            png_bytes = pix.tobytes("png")
            if len(png_bytes) <= 1800000:
                result["imageBase64"] = base64.b64encode(png_bytes).decode("ascii")
    doc.close()
    sys.stdout.write(json.dumps(result, ensure_ascii=True))
    sys.exit(0)
except Exception:
    pass

# 2. Try pypdf / PyPDF2
for mod_name in ("pypdf", "PyPDF2"):
    try:
        mod = __import__(mod_name)
        reader = mod.PdfReader(pdf_path)
        total = len(reader.pages)
        result["extractor"] = mod_name
        result["totalPages"] = total
        if total > 0:
            if page_req > 0:
                p_idx = min(max(page_req, 1), total) - 1
                result["page"] = p_idx + 1
                txt = (reader.pages[p_idx].extract_text() or "").strip()
                if len(txt) > max_chars:
                    txt = txt[:max_chars]
                    result["truncated"] = True
                result["content"] = txt
            else:
                parts = []
                used = 0
                for idx in range(total):
                    pt = (reader.pages[idx].extract_text() or "").strip()
                    header = f"--- Page {idx + 1}/{total} ---\n"
                    chunk = header + pt + "\n\n"
                    if used + len(chunk) > max_chars:
                        rem = max(0, max_chars - used)
                        if rem > len(header) + 40:
                            parts.append(chunk[:rem])
                        result["truncated"] = True
                        break
                    parts.append(chunk)
                    used += len(chunk)
                result["content"] = "".join(parts).strip()
            if render_image or len(result["content"]) < 80:
                result["imageBase64"] = render_with_pdftoppm(result["page"])
        sys.stdout.write(json.dumps(result, ensure_ascii=True))
        sys.exit(0)
    except Exception:
        pass

# 3. Try pdfplumber
try:
    import pdfplumber
    with pdfplumber.open(pdf_path) as pdf:
        total = len(pdf.pages)
        result["extractor"] = "pdfplumber"
        result["totalPages"] = total
        if total > 0:
            if page_req > 0:
                p_idx = min(max(page_req, 1), total) - 1
                result["page"] = p_idx + 1
                txt = (pdf.pages[p_idx].extract_text() or "").strip()
                if len(txt) > max_chars:
                    txt = txt[:max_chars]
                    result["truncated"] = True
                result["content"] = txt
            else:
                parts = []
                used = 0
                for idx in range(total):
                    pt = (pdf.pages[idx].extract_text() or "").strip()
                    header = f"--- Page {idx + 1}/{total} ---\n"
                    chunk = header + pt + "\n\n"
                    if used + len(chunk) > max_chars:
                        rem = max(0, max_chars - used)
                        if rem > len(header) + 40:
                            parts.append(chunk[:rem])
                        result["truncated"] = True
                        break
                    parts.append(chunk)
                    used += len(chunk)
                result["content"] = "".join(parts).strip()
            if render_image or len(result["content"]) < 80:
                result["imageBase64"] = render_with_pdftoppm(result["page"])
    sys.stdout.write(json.dumps(result, ensure_ascii=True))
    sys.exit(0)
except Exception:
    pass

# 4. Try pdftotext + pdfinfo + pdftoppm CLIs
p2t = shutil.which("pdftotext")
pinfo = shutil.which("pdfinfo")
if pinfo:
    try:
        info_out = subprocess.check_output([pinfo, pdf_path], stderr=subprocess.DEVNULL, timeout=6).decode("utf-8", "replace")
        for ln in info_out.splitlines():
            if ln.lower().startswith("pages:"):
                result["totalPages"] = int(ln.split(":", 1)[1].strip())
                break
    except Exception:
        pass

if p2t:
    try:
        cmd = [p2t]
        if page_req > 0:
            cmd.extend(["-f", str(page_req), "-l", str(page_req)])
        cmd.extend([pdf_path, "-"])
        out = subprocess.check_output(cmd, stderr=subprocess.DEVNULL, timeout=12).decode("utf-8", "replace").strip()
        result["extractor"] = "pdftotext"
        if len(out) > max_chars:
            out = out[:max_chars]
            result["truncated"] = True
        result["content"] = out
    except Exception:
        pass

if render_image or len(result["content"]) < 80:
    b64 = render_with_pdftoppm(result["page"])
    if b64:
        result["imageBase64"] = b64
        if result["extractor"] == "none":
            result["extractor"] = "pdftoppm"

sys.stdout.write(json.dumps(result, ensure_ascii=True))
`;

function extractLocalPdf(filePath, { page = 0, maxChars = 24000, renderImage = false } = {}) {
  const py = detectPythonCmd();
  if (py) {
    try {
      const stdout = execFileSync(
        py,
        ['-c', PDF_READ_PY, filePath, String(page || 0), String(maxChars), renderImage ? '1' : '0'],
        { encoding: 'utf8', timeout: 15000, maxBuffer: 16 * 1024 * 1024 }
      );
      if (stdout && stdout.trim()) {
        return JSON.parse(stdout.trim());
      }
    } catch {
      // fall through
    }
  }

  // Fallback directly to pdftotext if python unavailable
  try {
    const cliArgs = [];
    if (page > 0) cliArgs.push('-f', String(page), '-l', String(page));
    cliArgs.push(filePath, '-');
    let out = execFileSync('pdftotext', cliArgs, { encoding: 'utf8', timeout: 12000, maxBuffer: 16 * 1024 * 1024 }).trim();
    let truncated = false;
    if (out.length > maxChars) {
      out = out.slice(0, maxChars);
      truncated = true;
    }
    return {
      extractor: 'pdftotext',
      totalPages: null,
      page: page || 1,
      content: out,
      truncated,
      imageBase64: '',
      imageMime: 'image/png',
    };
  } catch {
    return {
      extractor: 'none',
      totalPages: null,
      page: page || 1,
      content: '',
      truncated: false,
      imageBase64: '',
      imageMime: 'image/png',
    };
  }
}

/**
 * Resolve any link target (`file:///...`, `<E:/...>`, `/path:line`, `#L...`, relative path)
 * into a concrete filesystem path and optional line anchor.
 */
export function resolveTargetFilePath(rawTarget, { baseDir = '' } = {}) {
  const classified = classifyLinkTarget(rawTarget, { baseDir });
  if (classified && classified.kind === 'file') {
    let resolved = classified.path;
    if (classified.isRelative && baseDir) {
      resolved = resolveRelativeLinkPath(classified.path, baseDir);
    }
    return {
      path: normalizeLinkFsPath(resolved),
      startLine: classified.startLine,
      endLine: classified.endLine,
    };
  }

  // Direct raw filesystem path fallback
  const stripped = String(rawTarget || '').trim().replace(/^<|>$/g, '');
  const resolved = baseDir && !path.isAbsolute(stripped)
    ? resolveRelativeLinkPath(stripped, baseDir)
    : normalizeLinkFsPath(stripped);
  return { path: resolved, startLine: null, endLine: null };
}

/**
 * Strictly read-only local file/directory/PDF/image reader.
 */
export function readLocalLinkedFile(params = {}) {
  const resolvedInfo = resolveTargetFilePath(params.target || params.path || '', {
    baseDir: params.baseDir || '',
  });
  const safePath = assertSafeReadablePath(resolvedInfo.path);

  if (!fs.existsSync(safePath)) {
    throw new Error(`文件或目录不存在: ${safePath}`);
  }

  const stat = fs.statSync(safePath);
  const ext = getPathExtension(safePath);
  const basename = getPathBasename(safePath);
  const maxChars = Math.min(Math.max(Number(params.maxChars) || 24000, 1000), 100000);

  // 1. Directory listing
  if (stat.isDirectory()) {
    const rawEntries = fs.readdirSync(safePath, { withFileTypes: true });
    const entries = rawEntries
      .map((ent) => {
        const full = normalizeLinkFsPath(path.join(safePath, ent.name));
        let size = 0;
        let isDir = ent.isDirectory();
        if (!isDir) {
          try {
            const st = fs.statSync(full);
            size = st.size;
            isDir = st.isDirectory();
          } catch {}
        }
        return {
          name: ent.name,
          kind: isDir ? 'dir' : 'file',
          size,
          path: full,
          ext: isDir ? '' : getPathExtension(ent.name),
        };
      })
      .sort((a, b) => {
        if (a.kind !== b.kind) return a.kind === 'dir' ? -1 : 1;
        return a.name.localeCompare(b.name);
      });

    const maxEntries = 200;
    return {
      ok: true,
      hostId: 'local',
      hostLabel: '本机',
      kind: 'directory',
      path: safePath,
      dirPath: safePath,
      fileUri: localPathToFileUri(safePath),
      basename,
      ext: '',
      mimeType: 'inode/directory',
      size: 0,
      mtimeMs: stat.mtimeMs || 0,
      entries: entries.slice(0, maxEntries),
      totalEntries: entries.length,
      truncated: entries.length > maxEntries,
    };
  }

  if (!stat.isFile()) {
    throw new Error(`目标不是常规文件或目录: ${safePath}`);
  }

  const dirPath = getPathDirname(safePath);
  const fileUri = localPathToFileUri(safePath);

  // 2. Image files
  if (IMAGE_MIME_BY_EXT[ext]) {
    const mimeType = IMAGE_MIME_BY_EXT[ext];
    let imageBase64 = '';
    let imageDataUrl = '';
    let imageSkippedReason = '';
    if (stat.size <= MAX_IMAGE_BYTES) {
      const buf = fs.readFileSync(safePath);
      imageBase64 = buf.toString('base64');
      imageDataUrl = `data:${mimeType};base64,${imageBase64}`;
    } else {
      imageSkippedReason = 'too_large';
    }
    return {
      ok: true,
      hostId: 'local',
      hostLabel: '本机',
      kind: 'image',
      path: safePath,
      dirPath,
      fileUri,
      basename,
      ext,
      mimeType,
      size: stat.size,
      mtimeMs: stat.mtimeMs || 0,
      imageBase64,
      imageDataUrl,
      imageSkippedReason,
    };
  }

  // 3. PDF files
  if (ext === '.pdf') {
    const page = Number(params.page) || 0;
    const renderImage = Boolean(params.renderImage);
    let pdfData = {
      extractor: 'none',
      totalPages: null,
      page: page || 1,
      content: '',
      truncated: false,
      imageBase64: '',
      imageMime: 'image/png',
    };
    if (stat.size <= MAX_PDF_BYTES) {
      pdfData = extractLocalPdf(safePath, { page, maxChars, renderImage });
    }
    return {
      ok: true,
      hostId: 'local',
      hostLabel: '本机',
      kind: 'pdf',
      path: safePath,
      dirPath,
      fileUri,
      basename,
      ext,
      mimeType: 'application/pdf',
      size: stat.size,
      mtimeMs: stat.mtimeMs || 0,
      page: pdfData.page || 1,
      totalPages: pdfData.totalPages ?? null,
      extractor: pdfData.extractor || 'none',
      content: pdfData.content || '',
      truncated: Boolean(pdfData.truncated),
      imageBase64: pdfData.imageBase64 || '',
      imageDataUrl: pdfData.imageBase64 ? `data:${pdfData.imageMime || 'image/png'};base64,${pdfData.imageBase64}` : '',
    };
  }

  // 4. Sniff binary vs text using bounded read
  const probeLen = Math.min(stat.size, 4096);
  const probeBuf = Buffer.alloc(probeLen);
  if (probeLen > 0) {
    const fd = fs.openSync(safePath, 'r');
    try {
      fs.readSync(fd, probeBuf, 0, probeLen, 0);
    } finally {
      fs.closeSync(fd);
    }
  }

  if (sniffBinary(probeBuf)) {
    return {
      ok: true,
      hostId: 'local',
      hostLabel: '本机',
      kind: 'binary',
      path: safePath,
      dirPath,
      fileUri,
      basename,
      ext,
      mimeType: 'application/octet-stream',
      size: stat.size,
      mtimeMs: stat.mtimeMs || 0,
    };
  }

  // 5. Text / Markdown / Code file (bounded read)
  let rawText = '';
  let fileByteTruncated = false;
  if (stat.size <= MAX_TEXT_SCAN_BYTES) {
    rawText = fs.readFileSync(safePath, 'utf8');
  } else {
    const buf = Buffer.alloc(MAX_TEXT_SCAN_BYTES);
    const fd = fs.openSync(safePath, 'r');
    try {
      const readBytes = fs.readSync(fd, buf, 0, MAX_TEXT_SCAN_BYTES, 0);
      rawText = buf.subarray(0, readBytes).toString('utf8');
      fileByteTruncated = true;
    } finally {
      fs.closeSync(fd);
    }
  }

  const allLines = rawText.replace(/\r\n/g, '\n').split('\n');
  const totalLines = allLines.length;

  const anchorStart = resolvedInfo.startLine;
  const anchorEnd = resolvedInfo.endLine;
  const reqStart = Number(params.startLine) || 0;
  const reqEnd = Number(params.endLine) || 0;

  let startLine = reqStart || 1;
  let endLine = reqEnd || totalLines;

  // When jumped via an anchor line (`#L120-L150` or `:5`) without explicit startLine,
  // center a readable window around the anchor if it sits deep in a long file.
  if (!reqStart && anchorStart) {
    if (anchorStart > 120) {
      startLine = Math.max(1, anchorStart - 25);
    } else {
      startLine = 1;
    }
  }
  startLine = Math.min(Math.max(1, startLine), Math.max(1, totalLines));
  endLine = Math.min(Math.max(startLine, endLine), Math.max(1, totalLines));

  const outLines = [];
  let usedChars = 0;
  let actualEnd = startLine - 1;
  let truncated = fileByteTruncated;

  for (let ln = startLine; ln <= endLine; ln++) {
    const lineText = allLines[ln - 1] ?? '';
    const addLen = lineText.length + 1;
    if (outLines.length > 0 && usedChars + addLen > maxChars) {
      truncated = true;
      break;
    }
    if (outLines.length === 0 && lineText.length > maxChars) {
      outLines.push(lineText.slice(0, maxChars));
      actualEnd = ln;
      truncated = true;
      break;
    }
    outLines.push(lineText);
    usedChars += addLen;
    actualEnd = ln;
  }

  if (actualEnd < totalLines) truncated = true;

  const content = outLines.join('\n');
  const isMarkdown = ext === '.md' || ext === '.markdown' || ext === '.mdx';
  const links = isMarkdown
    ? extractThreadLinks([{ index: 0, text: content }], { projectPath: dirPath, threadCwd: dirPath, hostId: 'local', hostLabel: '本机' })
    : { files: [], threads: [], urls: [] };

  return {
    ok: true,
    hostId: 'local',
    hostLabel: '本机',
    kind: isMarkdown ? 'markdown' : 'text',
    path: safePath,
    dirPath,
    fileUri,
    basename,
    ext,
    mimeType: isMarkdown ? 'text/markdown' : 'text/plain',
    size: stat.size,
    mtimeMs: stat.mtimeMs || 0,
    content,
    totalLines,
    startLine,
    endLine: Math.max(startLine, actualEnd),
    highlightStartLine: anchorStart || (reqStart || null),
    highlightEndLine: anchorEnd || anchorStart || (reqEnd || reqStart || null),
    truncated,
    nextStartLine: actualEnd < totalLines ? actualEnd + 1 : null,
    links,
  };
}

/**
 * Format a unified linked-file response into clean, structured markdown text for MCP agents.
 */
export function formatLinkedFileForAgent(data) {
  if (!data) return '未读取到文件内容。';
  const isRemote = Boolean(data.hostId && data.hostId !== 'local');
  const hostTag = isRemote ? `${data.hostLabel || data.hostId} (SSH)` : '本机 (Local)';
  const hostArg = isRemote ? `host="${data.hostLabel || data.hostId}", ` : '';
  const sizeKb = data.size ? `${(data.size / 1024).toFixed(1)} KB` : '0 B';

  const header = [
    `[跨对话附带文件 | ${hostTag}]`,
    `路径: ${data.path}`,
    `类型: ${data.kind}${data.size ? ` · 大小: ${sizeKb}` : ''}`,
  ];

  if (data.kind === 'directory') {
    header.push(`目录项: 共 ${data.totalEntries} 项${data.truncated ? `（仅展示前 ${data.entries.length} 项）` : ''}`, '');
    for (const ent of data.entries || []) {
      const tag = ent.kind === 'dir' ? '[DIR]' : '[FILE]';
      const sz = ent.kind === 'file' && ent.size ? ` (${(ent.size / 1024).toFixed(1)} KB)` : '';
      header.push(`- ${tag} ${ent.name}${sz} — \`${ent.path}\``);
    }
    return header.join('\n');
  }

  if (data.kind === 'image') {
    header.push(`MIME: ${data.mimeType}`);
    if (data.imageBase64) {
      header.push('已随结果附带图片数据，可直接查看。');
    } else {
      header.push(`图片体积较大 (${sizeKb})，未内联传输原图。`);
    }
    return header.join('\n');
  }

  if (data.kind === 'pdf') {
    header.push(
      `PDF 页数: ${data.totalPages ?? '未知'} · 当前页: ${data.page || 1} · 提取引擎: ${data.extractor || 'none'}`
    );
    if (data.content) {
      header.push('', data.content);
      if (data.truncated) {
        header.push(
          `\n...(PDF 内容已达字符上限，可指定 page 参数逐页读取，例如 \`read_linked_file(${hostArg}target="${data.path}", page=${(data.page || 1) + 1})\`)`
        );
      }
    } else if (data.imageBase64) {
      header.push('', '(该 PDF 页面几乎无可选文本，已自动渲染页面图像随结果附带。)');
    } else {
      const localHint = !isRemote
        ? `；该文件位于本机，若宿主自带 \`read_file\` 支持 PDF，也可直接以路径 \`${data.path}\` 读取原 PDF`
        : '';
      header.push('', `(当前环境未检测到可用的 PDF 文本提取工具，如 pdftotext / pypdf / PyMuPDF，仅返回文件元信息${localHint}。)`);
    }
    return header.join('\n');
  }

  if (data.kind === 'binary') {
    header.push('', '(该目标为二进制文件，跳过纯文本输出。)');
    return header.join('\n');
  }

  // Text / Markdown
  header.push(`行范围: L${data.startLine}-L${data.endLine} / 共 ${data.totalLines} 行`);
  if (data.highlightStartLine) {
    header.push(
      `链接定位行: L${data.highlightStartLine}${data.highlightEndLine && data.highlightEndLine !== data.highlightStartLine ? `-L${data.highlightEndLine}` : ''}`
    );
  }
  header.push('');

  const lines = String(data.content || '').split('\n');
  const numbered = lines.map((line, i) => `${data.startLine + i}: ${line}`).join('\n');
  header.push(numbered);

  if (data.truncated && data.nextStartLine) {
    header.push(
      `\n...(已截断，继续阅读请调用 \`read_linked_file(${hostArg}target="${data.path}", startLine=${data.nextStartLine})\`)`
    );
  }

  if (data.links && ((data.links.files || []).length > 0 || (data.links.urls || []).length > 0)) {
    header.push('', '--- 该文档内附带的子链接 ---');
    for (const f of (data.links.files || []).slice(0, 15)) {
      header.push(`- [文件] ${f.label}: \`${f.path}\``);
    }
    for (const u of (data.links.urls || []).slice(0, 10)) {
      header.push(`- [网页] ${u.url}`);
    }
  }

  return header.join('\n');
}

/**
 * Build Windows spawn arguments/options for opening URLs, revealing files in Explorer,
 * or opening documents with their default viewer.
 * IMPORTANT: Never set `windowsHide: true` for GUI apps like `explorer.exe` —
 * Windows `SW_HIDE` creates invisible (`Visible=False`) Explorer windows.
 */
export function buildWindowsOpenSpec(mode, target, isDirectory = false) {
  const clean = String(target || '').replace(/"/g, '');
  if (mode === 'url') {
    return {
      command: 'rundll32.exe',
      args: ['url.dll,FileProtocolHandler', clean],
      options: { detached: true, stdio: 'ignore', windowsHide: false },
    };
  }
  if (mode === 'reveal') {
    return {
      command: 'explorer.exe',
      args: isDirectory ? [`"${clean}"`] : [`/select,"${clean}"`],
      options: {
        detached: true,
        stdio: 'ignore',
        windowsHide: false,
        windowsVerbatimArguments: true,
      },
    };
  }
  return {
    command: 'explorer.exe',
    args: [clean],
    options: { detached: true, stdio: 'ignore', windowsHide: false },
  };
}

/**
 * Safely open a validated external http(s) URL, reveal a local path in Explorer/Finder,
 * or open a safe non-executable local document (PDF/image/text) on explicit UI user action.
 * Strictly app-only (never exposed to models).
 */
export function openLocalTarget({ mode, target }, options = {}) {
  const m = String(mode || '').trim();
  const raw = String(target || '').trim();
  if (!raw) throw new Error('目标不能为空');

  if (m === 'url') {
    let parsed;
    try {
      parsed = new URL(raw);
    } catch {
      throw new Error('无效的 URL');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('仅允许打开 http/https 链接');
    }
    const href = parsed.href;
    if (process.platform === 'win32') {
      const spec = buildWindowsOpenSpec('url', href, false);
      spawn(spec.command, spec.args, spec.options).unref();
    } else if (process.platform === 'darwin') {
      spawn('open', [href], { detached: true, stdio: 'ignore' }).unref();
    } else {
      spawn('xdg-open', [href], { detached: true, stdio: 'ignore' }).unref();
    }
    return { ok: true, mode: 'url', target: href };
  }

  const resolvedInfo = resolveTargetFilePath(raw);
  const safePath = assertSafeReadablePath(resolvedInfo.path);
  if (!fs.existsSync(safePath)) {
    throw new Error(`本地路径不存在: ${safePath}`);
  }
  const st = fs.statSync(safePath);

  if (m === 'reveal') {
    if (process.platform === 'win32') {
      const spec = buildWindowsOpenSpec('reveal', safePath, st.isDirectory());
      spawn(spec.command, spec.args, spec.options).unref();
    } else if (process.platform === 'darwin') {
      const args = st.isDirectory() ? [safePath] : ['-R', safePath];
      spawn('open', args, { detached: true, stdio: 'ignore' }).unref();
    } else {
      const targetDir = st.isDirectory() ? safePath : path.dirname(safePath);
      spawn('xdg-open', [targetDir], { detached: true, stdio: 'ignore' }).unref();
    }
    return { ok: true, mode: 'reveal', target: safePath };
  }

  if (m === 'open') {
    if (st.isDirectory()) {
      return openLocalTarget({ mode: 'reveal', target: safePath }, options);
    }
    const ext = getPathExtension(safePath);
    const isAllowedExportHtml = Boolean(options.allowHtml) && (ext === '.html' || ext === '.htm');
    if (!SAFE_LOCAL_OPEN_EXTS.has(ext) && !isAllowedExportHtml) {
      throw new Error(`出于安全策略，不支持直接调用系统程序打开 ${ext || '无扩展名'} 类型文件，请使用内置预览或「显示位置」。`);
    }
    if (process.platform === 'win32') {
      const spec = buildWindowsOpenSpec('open', safePath, false);
      spawn(spec.command, spec.args, spec.options).unref();
    } else if (process.platform === 'darwin') {
      spawn('open', [safePath], { detached: true, stdio: 'ignore' }).unref();
    } else {
      spawn('xdg-open', [safePath], { detached: true, stdio: 'ignore' }).unref();
    }
    return { ok: true, mode: 'open', target: safePath };
  }

  throw new Error(`不支持的打开模式: ${m}`);
}
