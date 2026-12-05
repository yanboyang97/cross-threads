import { execFile, execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  classifyLinkTarget,
  extractThreadLinks,
  getPathBasename,
  getPathDirname,
  getPathExtension,
  isPosixAbsPath,
  isWindowsPathString,
  localPathToFileUri,
  normalizeLinkFsPath,
  resolveRelativeLinkPath,
} from './links.mjs';
import { isPathInside, pathKey } from './paths.mjs';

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
  'id_ed25519_sk',
  'id_ecdsa_sk',
  '.netrc',
  '_netrc',
  '.git-credentials',
  '.npmrc',
  '.yarnrc.yml',
  '.pypirc',
  '.pgpass',
  '.my.cnf',
  '.envrc',
  '.vault-token',
  '.s3cfg',
  '.boto',
  'shadow',
  'gshadow',
  'master.passwd',
  'authorized_keys',
  'credentials.json',
  'credentials.db',
  'adc.json',
  'application_default_credentials.json',
  'auth.json',
  'cookies.sqlite',
  'logins.json',
  'key4.db',
  'cert9.db',
  'signons.sqlite',
  'login data',
  '.bash_history',
  '.zsh_history',
  '.python_history',
  '.node_repl_history',
  'consolehost_history.txt',
  '.env',
  '.env.local',
  '.env.production',
  '.env.development',
]);

const SAFE_ENV_BASENAMES = new Set([
  '.env.example',
  '.env.sample',
  '.env.template',
  '.env.dist',
  '.env.schema',
]);

const BLOCKED_EXTS = new Set([
  '.pem',
  '.key',
  '.p12',
  '.pfx',
  '.jks',
  '.keystore',
  '.kdbx',
  '.ppk',
  '.ovpn',
  '.pkcs12',
  '.tfstate',
  '.tfvars',
]);

const SENSITIVE_SHORT_NAME_RE =
  /^(?:ssh|aws|gnupg|kube|azure|codex|env|envrc|netrc|npmrc|pypirc|pgpass|shadow|id_rsa|id_dsa|id_ecd|id_ed2|auth|creden|applic|git-cr|vault-|cookie|logins|key4)~\d+(?:\.[a-z0-9_]{1,3})?$/i;

const SENSITIVE_ROOT_SEGMENTS = new Set([
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
  '.docker',
  '.azure',
  '.codex',
  '.git',
]);

const MAX_TEXT_SCAN_BYTES = 8 * 1024 * 1024;
const MAX_STREAM_TEXT_SCAN_BYTES = 128 * 1024 * 1024;
const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
const MAX_PDF_BYTES = 50 * 1024 * 1024;

let cachedPyCmd = undefined;
let cachedPyFailAt = 0;

function defaultRealpathSync(p) {
  // On Windows, `realpathSync.native` calls GetFinalPathNameByHandle and expands 8.3 short names (e.g. `SSH~1` -> `.ssh`)
  if (process.platform === 'win32' && typeof fs.realpathSync.native === 'function') {
    return fs.realpathSync.native(p);
  }
  return fs.realpathSync(p);
}

function detectPythonCmd() {
  if (cachedPyCmd) return cachedPyCmd;
  if (cachedPyCmd === '' && Date.now() - cachedPyFailAt < 60000) return '';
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
  cachedPyFailAt = Date.now();
  return '';
}

function expandLeadingTilde(rawPath, homeDir = '') {
  const s = String(rawPath || '').trim();
  const home = homeDir || os.homedir();
  if (s === '~') return home;
  if (s.startsWith('~/') || s.startsWith('~\\')) {
    return path.join(home, s.slice(2));
  }
  return s;
}

/**
 * Guard against accidentally exposing private keys, credentials, NTFS ADS/8.3 bypasses, or device files.
 */
export function assertSafeReadablePath(fsPath) {
  if (typeof fsPath === 'string' && fsPath.includes('\0')) {
    throw new Error('出于安全策略，文件路径不能包含空字节');
  }
  const norm = normalizeLinkFsPath(fsPath);
  if (!norm) {
    throw new Error('文件路径为空');
  }

  // Block NTFS Alternate Data Streams (e.g. `C:\proj\.env::$DATA`, `server.pem:stream`)
  if (/::\$[A-Za-z0-9_]+$/i.test(norm)) {
    throw new Error(`出于安全策略，禁止访问 NTFS 备用数据流路径: ${norm}`);
  }
  if (isWindowsPathString(norm)) {
    const afterRoot = norm.replace(/^\\\\\?\\(?:UNC\\)?/i, '').replace(/^[A-Za-z]:/, '');
    if (afterRoot.includes(':')) {
      throw new Error(`出于安全策略，Windows 路径禁止包含备用数据流冒号: ${norm}`);
    }
  }

  const slashNorm = norm.replace(/\\/g, '/');
  const lower = slashNorm.toLowerCase();
  const rawBase = getPathBasename(norm).toLowerCase();
  // Strip trailing dots/spaces (Windows filename normalization quirk, e.g. `.env.`)
  const base = rawBase.replace(/[. ]+$/, '') || rawBase;
  const ext = getPathExtension(base).toLowerCase();

  // Block sensitive 8.3 short-name bypasses on Windows-style paths (e.g. `SSH~1`, `ENV~1`, `CODEX~1`)
  if (isWindowsPathString(norm)) {
    const segs = slashNorm.split('/').filter(Boolean);
    for (const seg of segs) {
      if (SENSITIVE_SHORT_NAME_RE.test(seg)) {
        throw new Error(`出于安全策略，禁止使用敏感目录/文件的 Windows 短路径名访问: ${seg}`);
      }
    }
  }

  if (BLOCKED_BASENAMES.has(base) || BLOCKED_EXTS.has(ext) || base.endsWith('.tfstate.backup')) {
    throw new Error(`出于安全策略，只读链接访问已屏蔽私钥与凭据类文件: ${base}`);
  }
  if (/^id_(?:rsa|dsa|ecdsa|ed25519|xmss)(?:[._-]|$)/i.test(base) && !base.endsWith('.pub')) {
    throw new Error(`出于安全策略，只读链接访问已屏蔽私钥文件: ${base}`);
  }
  if ((base === '.env' || base.startsWith('.env.')) && !SAFE_ENV_BASENAMES.has(base)) {
    throw new Error(`出于安全策略，只读链接访问已屏蔽环境变量凭据文件: ${base}`);
  }
  if (/\/\.ssh(?:\/|$)/i.test(lower) && !/\/\.ssh\/[^/]+\.pub$/i.test(lower)) {
    throw new Error(`出于安全策略，禁止通过链接工具读取 ~/.ssh 目录或私钥配置: ${base || '.ssh'}`);
  }
  if (
    /\/\.aws(?:\/|$)/i.test(lower) ||
    /\/\.gnupg(?:\/|$)/i.test(lower) ||
    /\/\.kube(?:\/|$)/i.test(lower) ||
    /\/\.azure(?:\/|$)/i.test(lower) ||
    /\/\.git\/config$/i.test(lower) ||
    /\/\.cargo\/credentials(?:\.toml)?$/i.test(lower) ||
    /\/\.config\/gcloud(?:\/|$)/i.test(lower) ||
    /\/\.config\/gh\/hosts\.yml$/i.test(lower) ||
    /\/\.docker\/config\.json$/i.test(lower) ||
    /\/\.codex\/auth\.json$/i.test(lower) ||
    /\/\.gemini\/(?:oauth_creds|google_accounts|[^/]*credentials[^/]*|[^/]*token[^/]*)\.json$/i.test(lower) ||
    /\/appdata\/roaming\/(?:gcloud|github cli)(?:\/|$)/i.test(lower) ||
    /\/appdata\/roaming\/mozilla\/firefox\/profiles\/[^/]+\/(?:logins\.json|key4\.db|cert9\.db|cookies\.sqlite)$/i.test(lower) ||
    /\/appdata\/local\/(?:google\/chrome|microsoft\/edge|brave-browser)\/user data(?:\/|$)/i.test(lower)
  ) {
    throw new Error(`出于安全策略，禁止通过链接工具读取凭据目录文件: ${base}`);
  }
  if (/^\/dev(?:\/|$)/i.test(lower) || /^\/proc\/.*\/(?:environ|cmdline|mem|maps|fd(?:\/|$))/i.test(lower)) {
    throw new Error(`出于安全策略，禁止读取系统特殊设备或进程敏感文件: ${norm}`);
  }
  return norm;
}

/**
 * Validate whether a directory path is safe to include as an allowed read root
 * (rejects filesystem roots, home directory itself/ancestors, and sensitive system/credential dirs).
 */
export function isSafeAllowedReadRoot(dirPath, { homeDir = '', allowGeminiBrain = true } = {}) {
  const expanded = expandLeadingTilde(dirPath, homeDir);
  const norm = normalizeLinkFsPath(expanded);
  if (!norm) return false;
  const slash = norm.replace(/\\/g, '/').replace(/\/+$/, '') || '/';
  const lower = slash.toLowerCase();

  // Reject filesystem / drive roots
  if (lower === '/' || /^[a-z]:$/i.test(lower)) return false;

  // Reject OS system directories
  if (
    /^\/(?:etc|dev|proc|sys|boot|root)(?:\/|$)/.test(lower) ||
    /^[a-z]:\/windows(?:\/|$)/.test(lower)
  ) {
    return false;
  }

  // Reject home directory itself or any ancestor of home directory (e.g. /home, C:\Users, or symlinked home on macOS)
  const homeNorm = normalizeLinkFsPath(homeDir || os.homedir());
  if (homeNorm) {
    const homeCandidates = [homeNorm];
    try {
      const realHome = normalizeLinkFsPath(fs.realpathSync(homeNorm));
      if (realHome && pathKey(realHome) !== pathKey(homeNorm)) {
        homeCandidates.push(realHome);
      }
    } catch {
      // ignore if synthetic homeDir does not exist yet
    }
    for (const h of homeCandidates) {
      if (pathKey(norm) === pathKey(h) || isPathInside(h, norm)) {
        return false;
      }
    }
  }

  const segs = lower.split('/').filter(Boolean);
  for (const seg of segs) {
    if (SENSITIVE_ROOT_SEGMENTS.has(seg)) return false;
  }

  // Never auto-allow ~/.gemini root (contains auth/config); allow only ~/.gemini/antigravity/brain (or scratch)
  const geminiIdx = segs.indexOf('.gemini');
  if (geminiIdx >= 0) {
    if (!allowGeminiBrain) return false;
    const sub1 = segs[geminiIdx + 1] || '';
    const sub2 = segs[geminiIdx + 2] || '';
    const isBrainOrScratch = sub1 === 'antigravity' && (sub2 === 'brain' || sub2 === 'scratch');
    if (!isBrainOrScratch) return false;
  }

  return true;
}

function resolveRealAllowedRoots(allowedRoots = [], homeDir = '', realpathFn = defaultRealpathSync) {
  const realRoots = [];
  const lexicalRoots = [];
  const seenReal = new Set();
  const seenLex = new Set();
  for (const raw of allowedRoots) {
    if (!raw || typeof raw !== 'string') continue;
    const expanded = expandLeadingTilde(raw, homeDir);
    if (!isSafeAllowedReadRoot(expanded, { homeDir, allowGeminiBrain: true })) continue;
    const normLex = normalizeLinkFsPath(expanded);
    const lexKey = pathKey(normLex);
    if (lexKey && !seenLex.has(lexKey)) {
      seenLex.add(lexKey);
      lexicalRoots.push(normLex);
    }
    let resolved;
    try {
      resolved = normalizeLinkFsPath(realpathFn(expanded));
    } catch {
      continue;
    }
    if (!isSafeAllowedReadRoot(resolved, { homeDir, allowGeminiBrain: true })) continue;
    const k = pathKey(resolved);
    if (k && !seenReal.has(k)) {
      seenReal.add(k);
      realRoots.push(resolved);
    }
  }
  return { realRoots, lexicalRoots };
}

function isUncPath(p) {
  return typeof p === 'string' && (p.startsWith('\\\\') || p.startsWith('//'));
}

function uncSharePrefix(p) {
  const m = String(p || '').replace(/\//g, '\\').match(/^(\\\\[^\\]+\\[^\\]+)/);
  return m ? m[1].toLowerCase() : '';
}

function assertLexicalPathWithinAllowedRoots(candidatePath, realRoots, lexicalRoots) {
  const combined = [...realRoots, ...lexicalRoots];
  if (isUncPath(candidatePath)) {
    const share = uncSharePrefix(candidatePath);
    const shareAllowed = share && combined.some((r) => isUncPath(r) && uncSharePrefix(r) === share);
    if (!shareAllowed) {
      throw new Error(
        `出于安全策略，模型禁止访问未在白名单内的网络共享 (UNC) 路径: ${candidatePath}`
      );
    }
  }
  if (!combined.length || !combined.some((root) => isPathInside(candidatePath, root))) {
    throw new Error(
      `出于安全策略，模型仅允许读取当前主机获准目录（已索引项目目录、Artifact 目录或已配置白名单目录）内的文件；目标真实路径不在允许范围内: ${candidatePath}。如需开放此目录，请在 Cross Threads 侧边栏「🌐 远端主机管理」中添加允许读取目录白名单。`
    );
  }
}

function assertRealPathWithinAllowedRoots(realPath, realRoots) {
  if (!realRoots.length || !realRoots.some((root) => isPathInside(realPath, root))) {
    throw new Error(
      `出于安全策略，模型仅允许读取当前主机获准目录（已索引项目目录、Artifact 目录或已配置白名单目录）内的文件；目标真实路径不在允许范围内: ${realPath}。如需开放此目录，请在 Cross Threads 侧边栏「🌐 远端主机管理」中添加允许读取目录白名单。`
    );
  }
}

function detectTextBomEncoding(buffer) {
  if (!buffer || buffer.length < 2) return null;
  if (buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) {
    return { encoding: 'utf8', bomBytes: 3 };
  }
  if (buffer[0] === 0xff && buffer[1] === 0xfe && !(buffer.length >= 4 && buffer[2] === 0x00 && buffer[3] === 0x00)) {
    return { encoding: 'utf16le', bomBytes: 2 };
  }
  if (buffer[0] === 0xfe && buffer[1] === 0xff) {
    return { encoding: 'utf16be', bomBytes: 2 };
  }
  return null;
}

function decodeTextBuffer(buf, bomInfo) {
  if (!buf || !buf.length) return '';
  if (!bomInfo) {
    const text = buf.toString('utf8');
    return text.startsWith('\uFEFF') ? text.slice(1) : text;
  }
  const sliced = buf.subarray(bomInfo.bomBytes);
  if (bomInfo.encoding === 'utf8') {
    return sliced.toString('utf8');
  }
  if (bomInfo.encoding === 'utf16le') {
    return sliced.toString('utf16le');
  }
  if (bomInfo.encoding === 'utf16be') {
    const evenLen = sliced.length - (sliced.length % 2);
    const swapped = Buffer.allocUnsafe(evenLen);
    for (let i = 0; i < evenLen; i += 2) {
      swapped[i] = sliced[i + 1];
      swapped[i + 1] = sliced[i];
    }
    return swapped.toString('utf16le');
  }
  return sliced.toString('utf8');
}

function sniffBinary(buffer) {
  if (detectTextBomEncoding(buffer)) return false;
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

def run_bounded(cmd, timeout_sec):
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    try:
        out, _ = proc.communicate(timeout=timeout_sec)
        return proc.returncode, out
    except subprocess.TimeoutExpired:
        try:
            proc.kill()
        except Exception:
            pass
        try:
            proc.communicate(timeout=2)
        except Exception:
            pass
        raise

def render_with_pdftoppm(pno):
    ppm = shutil.which("pdftoppm")
    if not ppm:
        return ""
    with tempfile.TemporaryDirectory() as td:
        out_prefix = os.path.join(td, "page")
        try:
            rc, _ = run_bounded(
                [ppm, "-png", "-r", "140", "-f", str(pno), "-l", str(pno), "-singlefile", pdf_path, out_prefix],
                12
            )
            if rc != 0:
                return ""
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
        rc, info_raw = run_bounded([pinfo, pdf_path], 6)
        if rc == 0:
            info_out = info_raw.decode("utf-8", "replace")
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
        rc, out_raw = run_bounded(cmd, 12)
        if rc == 0:
            out = out_raw.decode("utf-8", "replace").strip()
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

function killProcessTree(pid) {
  if (!pid) return;
  if (process.platform === 'win32') {
    try {
      const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      killer.on('error', () => {});
      killer.unref();
    } catch {}
  } else {
    try { process.kill(pid, 'SIGKILL'); } catch {}
  }
}

function execFileWithKillAsync(cmd, args, { timeoutMs = 15000, maxBuffer = 16 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(
      cmd,
      args,
      { encoding: 'utf8', maxBuffer, windowsHide: true },
      (err, stdout) => {
        clearTimeout(timer);
        if (err) reject(err);
        else resolve(stdout);
      }
    );
    const timer = setTimeout(() => {
      killProcessTree(child.pid);
      try { child.kill('SIGKILL'); } catch {}
      reject(new Error(`${cmd} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
  });
}

async function detectPythonCmdAsync() {
  if (cachedPyCmd) return cachedPyCmd;
  if (cachedPyCmd === '' && Date.now() - cachedPyFailAt < 60000) return '';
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
      await execFileWithKillAsync(cmd, ['-c', 'import sys; sys.exit(0)'], { timeoutMs: 2500, maxBuffer: 65536 });
      cachedPyCmd = cmd;
      return cmd;
    } catch {
      // try next
    }
  }
  cachedPyCmd = '';
  cachedPyFailAt = Date.now();
  return '';
}

async function extractLocalPdfAsync(filePath, { page = 0, maxChars = 24000, renderImage = false } = {}) {
  const py = await detectPythonCmdAsync();
  if (py) {
    try {
      const stdout = await execFileWithKillAsync(
        py,
        ['-c', PDF_READ_PY, filePath, String(page || 0), String(maxChars), renderImage ? '1' : '0'],
        { timeoutMs: 15000, maxBuffer: 16 * 1024 * 1024 }
      );
      if (stdout && stdout.trim()) {
        return JSON.parse(stdout.trim());
      }
    } catch {
      // fall through
    }
  }
  try {
    const cliArgs = [];
    if (page > 0) cliArgs.push('-f', String(page), '-l', String(page));
    cliArgs.push(filePath, '-');
    let out = (await execFileWithKillAsync('pdftotext', cliArgs, { timeoutMs: 12000, maxBuffer: 16 * 1024 * 1024 })).trim();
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
 * Resolve any link target (`file:///...`, `<E:/...>`, `/path:line`, `#L...`, `#page=N`, relative path)
 * into a concrete filesystem path and optional line/page anchor.
 */
export function resolveTargetFilePath(rawTarget, { baseDir = '', homeDir = '', expandTilde = true } = {}) {
  const trimmedRaw = String(rawTarget || '').trim();
  const expandedRaw = expandTilde ? expandLeadingTilde(trimmedRaw, homeDir) : trimmedRaw;
  const classified = classifyLinkTarget(expandedRaw, { baseDir });
  if (classified && classified.kind === 'file') {
    let resolved = classified.path;
    if (classified.isRelative && baseDir) {
      resolved = resolveRelativeLinkPath(classified.path, baseDir);
    }
    const finalPath = !expandTilde && (resolved === '~' || resolved.startsWith('~/'))
      ? resolved
      : normalizeLinkFsPath(resolved);
    return {
      path: finalPath,
      startLine: classified.startLine,
      endLine: classified.endLine,
      page: classified.page || null,
    };
  }

  // Direct raw filesystem path fallback
  const stripped = String(expandedRaw || '').trim().replace(/^<|>$/g, '');
  if (!expandTilde && (stripped === '~' || stripped.startsWith('~/') || stripped.startsWith('~\\'))) {
    return { path: stripped.replace(/\\/g, '/'), startLine: null, endLine: null, page: null };
  }
  const isAbs = isWindowsPathString(stripped) || isPosixAbsPath(stripped);
  const resolved = baseDir && !isAbs
    ? resolveRelativeLinkPath(stripped, baseDir)
    : normalizeLinkFsPath(stripped);
  return { path: resolved, startLine: null, endLine: null, page: null };
}

/**
 * Stream lines from a large text file (>8 MB) without loading the whole file into memory,
 * so `startLine` beyond the initial 8 MB window remains reachable cleanly.
 */
function readLargeTextWindow(safePath, fileSize, bomInfo, { startLine, reqEnd, maxChars }) {
  const fd = fs.openSync(safePath, 'r');
  const CHUNK_SIZE = 256 * 1024;
  const chunkBuf = Buffer.allocUnsafe(CHUNK_SIZE);
  const outLines = [];
  let usedChars = 0;
  let actualEnd = startLine - 1;
  let cutByCharLimit = false;
  let fileByteTruncated = false;

  const isUtf16 = bomInfo && (bomInfo.encoding === 'utf16le' || bomInfo.encoding === 'utf16be');
  const startOffset = bomInfo ? bomInfo.bomBytes : 0;
  let offset = startOffset;
  let bytesScanned = startOffset;
  let lineNo = 0;
  let carry = '';
  let leftoverByte = null;

  const consumeLine = (lineRaw) => {
    lineNo++;
    const lineText = lineRaw.endsWith('\r') ? lineRaw.slice(0, -1) : lineRaw;
    if (lineNo < startLine) return;
    if (reqEnd > 0 && lineNo > reqEnd) return;
    if (cutByCharLimit) return;
    const addLen = lineText.length + 1;
    if (outLines.length > 0 && usedChars + addLen > maxChars) {
      cutByCharLimit = true;
      return;
    }
    if (outLines.length === 0 && lineText.length > maxChars) {
      outLines.push(lineText.slice(0, maxChars));
      actualEnd = lineNo;
      cutByCharLimit = true;
      return;
    }
    outLines.push(lineText);
    usedChars += addLen;
    actualEnd = lineNo;
  };

  try {
    while (offset < fileSize) {
      if (bytesScanned >= MAX_STREAM_TEXT_SCAN_BYTES) {
        fileByteTruncated = true;
        break;
      }
      const toRead = Math.min(CHUNK_SIZE, fileSize - offset, MAX_STREAM_TEXT_SCAN_BYTES - bytesScanned);
      const n = fs.readSync(fd, chunkBuf, 0, toRead, offset);
      if (n <= 0) break;
      offset += n;
      bytesScanned += n;

      let slice = chunkBuf.subarray(0, n);
      if (isUtf16) {
        if (leftoverByte !== null) {
          slice = Buffer.concat([Buffer.from([leftoverByte]), slice]);
          leftoverByte = null;
        }
        if (slice.length % 2 === 1) {
          leftoverByte = slice[slice.length - 1];
          slice = slice.subarray(0, slice.length - 1);
        }
        if (bomInfo.encoding === 'utf16be') {
          const swapped = Buffer.allocUnsafe(slice.length);
          for (let i = 0; i < slice.length; i += 2) {
            swapped[i] = slice[i + 1];
            swapped[i + 1] = slice[i];
          }
          carry += swapped.toString('utf16le');
        } else {
          carry += slice.toString('utf16le');
        }
      } else {
        carry += slice.toString('utf8');
      }

      let nlIdx;
      let pos = 0;
      while ((nlIdx = carry.indexOf('\n', pos)) >= 0) {
        consumeLine(carry.slice(pos, nlIdx));
        pos = nlIdx + 1;
      }
      carry = carry.slice(pos);

      // Once we have filled the requested window and counted past it, stop early if file is huge
      if ((cutByCharLimit || (reqEnd > 0 && lineNo >= reqEnd)) && bytesScanned >= MAX_TEXT_SCAN_BYTES) {
        fileByteTruncated = offset < fileSize;
        break;
      }
    }
    if (!fileByteTruncated && (carry.length > 0 || lineNo === 0)) {
      consumeLine(carry);
    }
  } finally {
    fs.closeSync(fd);
  }

  return {
    outLines,
    totalLines: lineNo,
    actualEnd,
    cutByCharLimit,
    fileByteTruncated,
  };
}

function prepareLocalLinkedFileAccess(params = {}) {
  const homeDir = params.homeDir || '';
  const resolvedInfo = resolveTargetFilePath(params.target || params.path || '', {
    baseDir: params.baseDir || '',
    homeDir,
  });
  const candidatePath = assertSafeReadablePath(resolvedInfo.path);
  const realpathFn = typeof params._realpathSync === 'function' ? params._realpathSync : defaultRealpathSync;
  const enforceAllowedRoots = Boolean(params.enforceAllowedRoots);
  const { realRoots: realAllowedRoots, lexicalRoots } = enforceAllowedRoots
    ? resolveRealAllowedRoots(params.allowedRoots || [], homeDir, realpathFn)
    : { realRoots: [], lexicalRoots: [] };

  // Pre-check lexical path & UNC BEFORE any filesystem access (prevents SMB/NTLM leak & existence oracle)
  if (enforceAllowedRoots) {
    assertLexicalPathWithinAllowedRoots(candidatePath, realAllowedRoots, lexicalRoots);
  }

  if (!fs.existsSync(candidatePath)) {
    throw new Error(`文件或目录不存在: ${candidatePath}`);
  }

  // Resolve symlinks / junctions / 8.3 short names BEFORE reading and re-run all safety & allowlist checks
  const safePath = assertSafeReadablePath(realpathFn(candidatePath));
  if (enforceAllowedRoots) {
    assertRealPathWithinAllowedRoots(safePath, realAllowedRoots);
  }

  const stat = fs.statSync(safePath);
  const ext = getPathExtension(safePath);
  const basename = getPathBasename(safePath);
  const maxChars = Math.min(Math.max(Number(params.maxChars) || 24000, 1000), 100000);
  return {
    resolvedInfo,
    realpathFn,
    enforceAllowedRoots,
    realAllowedRoots,
    safePath,
    stat,
    ext,
    basename,
    maxChars,
  };
}

function finishLocalNonPdfRead(ctx, params) {
  const { resolvedInfo, realpathFn, enforceAllowedRoots, realAllowedRoots, safePath, stat, ext, basename, maxChars } = ctx;

  // 1. Directory listing (bounded via opendirSync so giant dirs like node_modules don't stall)
  if (stat.isDirectory()) {
    const MAX_SCAN = 1000;
    const maxEntries = 200;
    const entries = [];
    let reachedScanCap = false;
    const dir = fs.opendirSync(safePath);
    try {
      let ent;
      while ((ent = dir.readSync()) !== null) {
        if (entries.length >= MAX_SCAN) {
          reachedScanCap = true;
          break;
        }
        const full = normalizeLinkFsPath(path.join(safePath, ent.name));
        let entReal = full;
        try {
          entReal = normalizeLinkFsPath(realpathFn(full));
          assertSafeReadablePath(entReal);
          if (enforceAllowedRoots && !realAllowedRoots.some((root) => isPathInside(entReal, root))) {
            continue;
          }
        } catch {
          // Hide entries that fail safety or escape allowed roots via symlink
          continue;
        }
        let size = 0;
        let isDir = ent.isDirectory();
        if (!isDir) {
          try {
            const st = fs.statSync(entReal);
            size = st.size;
            isDir = st.isDirectory();
          } catch {}
        }
        entries.push({
          name: ent.name,
          kind: isDir ? 'dir' : 'file',
          size,
          path: full,
          ext: isDir ? '' : getPathExtension(ent.name),
        });
      }
    } finally {
      try { dir.closeSync(); } catch {}
    }

    entries.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === 'dir' ? -1 : 1;
      return a.name.localeCompare(b.name);
    });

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
      truncated: reachedScanCap || entries.length > maxEntries,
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

  // 4. Sniff binary vs text using bounded read (with UTF-8/UTF-16 BOM awareness)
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
  const bomInfo = detectTextBomEncoding(probeBuf);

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

  // 5. Text / Markdown / Code file
  const anchorStart = resolvedInfo.startLine;
  const anchorEnd = resolvedInfo.endLine;
  const reqStart = Number(params.startLine) || 0;
  const reqEnd = Number(params.endLine) || 0;

  let startLine = reqStart || 1;
  if (!reqStart && anchorStart) {
    startLine = anchorStart > 120 ? Math.max(1, anchorStart - 25) : 1;
  }

  let outLines = [];
  let totalLines = 0;
  let actualEnd = startLine - 1;
  let cutByCharLimit = false;
  let fileByteTruncated = false;

  if (stat.size <= MAX_TEXT_SCAN_BYTES) {
    const rawBuf = fs.readFileSync(safePath);
    const rawText = decodeTextBuffer(rawBuf, bomInfo);
    const allLines = rawText.replace(/\r\n/g, '\n').split('\n');
    totalLines = allLines.length;
    startLine = Math.min(Math.max(1, startLine), Math.max(1, totalLines));
    const targetEnd = Math.min(Math.max(startLine, reqEnd || totalLines), Math.max(1, totalLines));
    let usedChars = 0;
    actualEnd = startLine - 1;
    for (let ln = startLine; ln <= targetEnd; ln++) {
      const lineText = allLines[ln - 1] ?? '';
      const addLen = lineText.length + 1;
      if (outLines.length > 0 && usedChars + addLen > maxChars) {
        cutByCharLimit = true;
        break;
      }
      if (outLines.length === 0 && lineText.length > maxChars) {
        outLines.push(lineText.slice(0, maxChars));
        actualEnd = ln;
        cutByCharLimit = true;
        break;
      }
      outLines.push(lineText);
      usedChars += addLen;
      actualEnd = ln;
    }
  } else {
    const streamed = readLargeTextWindow(safePath, stat.size, bomInfo, { startLine, reqEnd, maxChars });
    outLines = streamed.outLines;
    totalLines = streamed.totalLines;
    actualEnd = streamed.actualEnd;
    cutByCharLimit = streamed.cutByCharLimit;
    fileByteTruncated = streamed.fileByteTruncated;
    if (outLines.length === 0 && startLine > totalLines) {
      throw new Error(
        `请求的起始行 L${startLine} 超出了${fileByteTruncated ? '已扫描窗口' : '文件总行数'} (L${totalLines})`
      );
    }
  }

  const hasMoreLines = actualEnd < totalLines || fileByteTruncated;
  const truncated = cutByCharLimit || fileByteTruncated || (!reqEnd && actualEnd < totalLines);
  const nextStartLine = truncated && hasMoreLines ? actualEnd + 1 : null;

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
    nextStartLine,
    links,
  };
}

function buildPdfResult(ctx, pdfData) {
  const { safePath, stat, ext, basename } = ctx;
  const dirPath = getPathDirname(safePath);
  const fileUri = localPathToFileUri(safePath);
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

/**
 * Strictly read-only local file/directory/PDF/image reader (synchronous API).
 */
export function readLocalLinkedFile(params = {}) {
  const ctx = prepareLocalLinkedFileAccess(params);
  if (ctx.stat.isFile() && ctx.ext === '.pdf') {
    const page = Number(params.page) || ctx.resolvedInfo.page || 0;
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
    if (ctx.stat.size <= MAX_PDF_BYTES) {
      pdfData = extractLocalPdf(ctx.safePath, { page, maxChars: ctx.maxChars, renderImage });
    }
    return buildPdfResult(ctx, pdfData);
  }
  return finishLocalNonPdfRead(ctx, params);
}

/**
 * Non-blocking variant of `readLocalLinkedFile` (uses async subprocess PDF extraction so the MCP event loop stays responsive).
 */
export async function readLocalLinkedFileAsync(params = {}) {
  const ctx = prepareLocalLinkedFileAccess(params);
  if (ctx.stat.isFile() && ctx.ext === '.pdf') {
    const page = Number(params.page) || ctx.resolvedInfo.page || 0;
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
    if (ctx.stat.size <= MAX_PDF_BYTES) {
      pdfData = await extractLocalPdfAsync(ctx.safePath, { page, maxChars: ctx.maxChars, renderImage });
    }
    return buildPdfResult(ctx, pdfData);
  }
  return finishLocalNonPdfRead(ctx, params);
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
    args: [`"${clean}"`],
    options: {
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
      windowsVerbatimArguments: true,
    },
  };
}

function findExecutableOnPath(cmd) {
  if (!cmd) return '';
  if (cmd.includes('/') || cmd.includes('\\')) {
    return fs.existsSync(cmd) ? cmd : '';
  }
  const pathEnv = process.env.PATH || process.env.Path || '';
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      const full = path.join(dir, cmd.toLowerCase().endsWith(ext) ? cmd : cmd + ext);
      try {
        if (fs.existsSync(full) && fs.statSync(full).isFile()) return full;
      } catch {}
    }
  }
  return '';
}

function buildOpenInvocation({ mode, target }, options = {}) {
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
    let spec;
    if (process.platform === 'win32') {
      spec = buildWindowsOpenSpec('url', href, false);
    } else if (process.platform === 'darwin') {
      spec = { command: 'open', args: [href], options: { detached: true, stdio: 'ignore' } };
    } else {
      spec = { command: 'xdg-open', args: [href], options: { detached: true, stdio: 'ignore' } };
    }
    return { spec, result: { ok: true, mode: 'url', target: href } };
  }

  const baseDir = options.baseDir || '';
  const resolvedInfo = resolveTargetFilePath(raw, { baseDir });
  const candidatePath = assertSafeReadablePath(resolvedInfo.path);
  if (!isWindowsPathString(candidatePath) && !isPosixAbsPath(candidatePath)) {
    throw new Error(`出于安全策略，打开本地文件需要绝对路径（或提供项目目录）: ${candidatePath}`);
  }
  if (!fs.existsSync(candidatePath)) {
    throw new Error(`本地路径不存在: ${candidatePath}`);
  }
  const safePath = assertSafeReadablePath(defaultRealpathSync(candidatePath));
  const st = fs.statSync(safePath);

  if (m === 'reveal' || (m === 'open' && st.isDirectory())) {
    let spec;
    if (process.platform === 'win32') {
      spec = buildWindowsOpenSpec('reveal', safePath, st.isDirectory());
    } else if (process.platform === 'darwin') {
      const args = st.isDirectory() ? [safePath] : ['-R', safePath];
      spec = { command: 'open', args, options: { detached: true, stdio: 'ignore' } };
    } else {
      const targetDir = st.isDirectory() ? safePath : path.dirname(safePath);
      spec = { command: 'xdg-open', args: [targetDir], options: { detached: true, stdio: 'ignore' } };
    }
    return { spec, result: { ok: true, mode: 'reveal', target: safePath } };
  }

  if (m === 'open') {
    const ext = getPathExtension(safePath);
    const isAllowedExportHtml = Boolean(options.allowHtml) && (ext === '.html' || ext === '.htm');
    if (!SAFE_LOCAL_OPEN_EXTS.has(ext) && !isAllowedExportHtml) {
      throw new Error(`出于安全策略，不支持直接调用系统程序打开 ${ext || '无扩展名'} 类型文件，请使用内置预览或「显示位置」。`);
    }
    let spec;
    if (process.platform === 'win32') {
      spec = buildWindowsOpenSpec('open', safePath, false);
    } else if (process.platform === 'darwin') {
      spec = { command: 'open', args: [safePath], options: { detached: true, stdio: 'ignore' } };
    } else {
      spec = { command: 'xdg-open', args: [safePath], options: { detached: true, stdio: 'ignore' } };
    }
    return { spec, result: { ok: true, mode: 'open', target: safePath } };
  }

  throw new Error(`不支持的打开模式: ${m}`);
}

/**
 * Safely spawn a detached OS opener without ever emitting an unhandled `'error'` event
 * that could crash the MCP server process.
 */
export function spawnDetachedSafe(spec) {
  const spawnFn = typeof spec._spawn === 'function' ? spec._spawn : spawn;
  if (process.platform !== 'win32' && !spec._spawn && !findExecutableOnPath(spec.command)) {
    throw new Error(`当前环境未找到 ${spec.command}（可能为无头/远程服务器），无法调用系统桌面程序打开`);
  }
  const child = spawnFn(spec.command, spec.args, spec.options);
  child.on('error', () => {
    // Prevent uncaught 'error' event crash on ENOENT / EACCES
  });
  if (typeof child.unref === 'function') {
    child.unref();
  }
  return child;
}

export function spawnDetachedCheckedAsync(spec) {
  return new Promise((resolve, reject) => {
    const spawnFn = typeof spec._spawn === 'function' ? spec._spawn : spawn;
    if (process.platform !== 'win32' && !spec._spawn && !findExecutableOnPath(spec.command)) {
      reject(new Error(`当前环境未找到 ${spec.command}（可能为无头/远程服务器），无法调用系统桌面程序打开`));
      return;
    }
    let settled = false;
    let child;
    try {
      child = spawnFn(spec.command, spec.args, spec.options);
    } catch (err) {
      reject(new Error(`无法启动 ${spec.command}: ${err?.message || err}`));
      return;
    }
    child.once('error', (err) => {
      if (settled) return;
      settled = true;
      reject(new Error(`无法启动 ${spec.command}: ${err?.message || err}`));
    });
    child.once('spawn', () => {
      if (settled) return;
      settled = true;
      if (typeof child.unref === 'function') child.unref();
      resolve();
    });
  });
}

/**
 * Safely open a validated external http(s) URL, reveal a local path in Explorer/Finder,
 * or open a safe non-executable local document (PDF/image/text) on explicit UI user action.
 * Strictly app-only (never exposed to models).
 */
export function openLocalTarget({ mode, target }, options = {}) {
  const { spec, result } = buildOpenInvocation({ mode, target }, options);
  if (typeof options._spawn === 'function') spec._spawn = options._spawn;
  spawnDetachedSafe(spec);
  return result;
}

export async function openLocalTargetAsync({ mode, target }, options = {}) {
  const { spec, result } = buildOpenInvocation({ mode, target }, options);
  if (typeof options._spawn === 'function') spec._spawn = options._spawn;
  await spawnDetachedCheckedAsync(spec);
  return result;
}
