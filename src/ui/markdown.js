/**
 * Lightweight, XSS-safe Markdown + KaTeX math renderer tailored for clean chat reading.
 * Handles headings, bold/italic/strike, inline code, fenced code blocks (collapsible when long),
 * lists, blockquotes, horizontal rules, tables, inline & display LaTeX math ($...$, $$...$$,
 * \(...\), \[...\]), clickable web links, clickable file pills (file:///, Codex <path with spaces>,
 * POSIX/Windows paths with :line / #L anchors), AGY conversation:// links, Codex ::created-thread
 * cards, and mentioned-file headers.
 */
import katex from 'katex';
import { classifyLinkTarget, replaceMarkdownLinks, trimBareUrl } from '../links.mjs';

export function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderMath(tex, displayMode = false) {
  const src = String(tex ?? '').trim();
  if (!src) return '';
  try {
    const rendered = katex.renderToString(src, {
      displayMode,
      throwOnError: false,
      strict: 'ignore',
      trust: false,
      output: 'htmlAndMathml',
    });
    return displayMode
      ? `<div class="md-math-block">${rendered}</div>`
      : `<span class="md-math-inline">${rendered}</span>`;
  } catch {
    return displayMode
      ? `<div class="md-math-block"><code>${escapeHtml(src)}</code></div>`
      : `<code class="md-code">${escapeHtml(src)}</code>`;
  }
}

/**
 * Deterministically replace inline `$ ... $` math while preserving literal escaped `\$`
 * and avoiding false positives on currency ranges like `$5 to $10` or `$100 and $200`.
 */
function replaceInlineDollarMath(input, stash) {
  let out = '';
  let i = 0;
  const len = input.length;

  while (i < len) {
    const ch = input[i];

    // Escaped dollar `\$` -> literal `$`
    if (ch === '\\' && i + 1 < len && input[i + 1] === '$') {
      out += stash('$');
      i += 2;
      continue;
    }

    if (ch === '$') {
      // Treat unclosed/literal `$$` as a unit so the second `$` never starts a bogus inline formula
      if (i + 1 < len && input[i + 1] === '$') {
        out += '$$';
        i += 2;
        continue;
      }
      // Skip trailing `$` or whitespace immediately after opening `$`
      if (i + 1 >= len || /[\s\n\u0000]/.test(input[i + 1])) {
        out += ch;
        i++;
        continue;
      }

      // Scan forward on the same line (and without crossing already-stashed slots) for closing `$`
      let j = i + 1;
      let found = -1;
      while (j < len) {
        const cj = input[j];
        if (cj === '\n' || cj === '\u0000') break;
        if (cj === '\\' && j + 1 < len) {
          j += 2;
          continue;
        }
        if (cj === '$') {
          const prevChar = input[j - 1];
          const nextChar = j + 1 < len ? input[j + 1] : '';
          if (j > i + 1 && !/\s/.test(prevChar) && !/[0-9]/.test(nextChar)) {
            found = j;
            break;
          }
        }
        j++;
      }

      if (found > i + 1) {
        const expr = input.slice(i + 1, found);
        out += stash(renderMath(expr, false));
        i = found + 1;
        continue;
      }
    }

    out += ch;
    i++;
  }

  return out;
}

function fileIconSvg(ext) {
  const e = (ext || '').toLowerCase();
  if (e === '.pdf') {
    return '<svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M4 2h5.5L13 5.5V14H4V2z"/><path d="M9.5 2V5.5H13"/><path d="M6 10h4"/></svg>';
  }
  if (['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.bmp'].includes(e)) {
    return '<svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="2" y="3" width="12" height="10" rx="1.5"/><circle cx="6" cy="6.5" r="1"/><path d="M2.5 11.5l3.2-3 2.3 2.2 2-1.8 3.5 3.1"/></svg>';
  }
  if (!e) {
    return '<svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M2 4.5A1.5 1.5 0 0 1 3.5 3h3l1.5 1.5h4.5A1.5 1.5 0 0 1 14 6v6a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 12V4.5z"/></svg>';
  }
  return '<svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M4 2h5.5L13 5.5V14H4V2z"/><path d="M9.5 2V5.5H13"/></svg>';
}

function threadIconSvg() {
  return '<svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 3.5h11v7.5H6.5L3.5 13.5V11H2.5z"/></svg>';
}

function renderFilePillHtml(info, label, options = {}, labelHtml = null) {
  const lineText = info.startLine
    ? (info.endLine && info.endLine !== info.startLine ? `L${info.startLine}-${info.endLine}` : `L${info.startLine}`)
    : (info.page ? `P${info.page}` : '');
  const lineBadge = lineText ? `<span class="md-line-badge">${escapeHtml(lineText)}</span>` : '';
  const innerLabel = labelHtml != null ? labelHtml : escapeHtml(label);
  if (options.staticExport) {
    const tooltip = `${info.path}${lineText ? ` (${lineText})` : ''}`;
    return (
      `<span class="md-link-pill md-file-pill" title="${escapeHtml(tooltip)}">` +
      `${fileIconSvg(info.ext)}` +
      `<span class="md-pill-label">${innerLabel}</span>` +
      `${lineBadge}</span>`
    );
  }
  const tooltip = `${info.path}${lineText ? ` (${lineText})` : ''} — 点击预览或打开`;
  return (
    `<button type="button" class="md-link-pill md-file-pill" data-link-kind="file"` +
    ` data-link-target="${escapeHtml(info.rawTarget || info.path)}"` +
    ` data-link-path="${escapeHtml(info.path)}"` +
    ` data-link-uri="${escapeHtml(info.fileUri || '')}"` +
    ` data-link-line="${info.startLine || ''}"` +
    ` data-link-end-line="${info.endLine || ''}"` +
    ` data-link-page="${info.page || ''}"` +
    ` title="${escapeHtml(tooltip)}">` +
    `${fileIconSvg(info.ext)}` +
    `<span class="md-pill-label">${innerLabel}</span>` +
    `${lineBadge}</button>`
  );
}

function renderThreadPillHtml(source, threadId, label, options = {}, asCard = false, labelHtml = null) {
  const resolvedTitle =
    typeof options.resolveThreadTitle === 'function' ? options.resolveThreadTitle(source, threadId) : '';
  const isBareId = !label || label === threadId || label.startsWith('子对话 ');
  const displayLabel = isBareId && resolvedTitle ? resolvedTitle : (label || resolvedTitle || threadId.slice(0, 8));
  const useCustomHtml = !isBareId && label && labelHtml != null;
  const innerLabel = useCustomHtml ? labelHtml : escapeHtml(displayLabel);
  const srcName = source === 'codex' ? 'Codex' : 'AGY';
  const tooltip = options.staticExport
    ? `${srcName} 对话: ${displayLabel} (${threadId})`
    : `点击跳转到 ${srcName} 对话: ${displayLabel} (${threadId})`;

  if (asCard) {
    if (options.staticExport) {
      return (
        `<div class="md-thread-card" title="${escapeHtml(tooltip)}">` +
        `<span class="md-thread-card-ico">${threadIconSvg()}</span>` +
        `<span class="md-thread-card-body">` +
        `<span class="md-thread-card-kicker">关联对话 · ${escapeHtml(srcName)}</span>` +
        `<span class="md-thread-card-title">${innerLabel}</span>` +
        `</span></div>`
      );
    }
    return (
      `<button type="button" class="md-thread-card" data-link-kind="thread"` +
      ` data-thread-source="${escapeHtml(source)}"` +
      ` data-thread-id="${escapeHtml(threadId)}"` +
      ` title="${escapeHtml(tooltip)}">` +
      `<span class="md-thread-card-ico">${threadIconSvg()}</span>` +
      `<span class="md-thread-card-body">` +
      `<span class="md-thread-card-kicker">已创建的关联对话 · ${escapeHtml(srcName)}</span>` +
      `<span class="md-thread-card-title">${innerLabel}</span>` +
      `</span>` +
      `<span class="md-thread-card-go">打开 →</span>` +
      `</button>`
    );
  }

  if (options.staticExport) {
    return (
      `<span class="md-link-pill md-thread-pill" title="${escapeHtml(tooltip)}">` +
      `${threadIconSvg()}` +
      `<span class="md-pill-label">${innerLabel}</span>` +
      `</span>`
    );
  }

  return (
    `<button type="button" class="md-link-pill md-thread-pill" data-link-kind="thread"` +
    ` data-thread-source="${escapeHtml(source)}"` +
    ` data-thread-id="${escapeHtml(threadId)}"` +
    ` title="${escapeHtml(tooltip)}">` +
    `${threadIconSvg()}` +
    `<span class="md-pill-label">${innerLabel}</span>` +
    `</button>`
  );
}

function renderWebLinkHtml(url, label, labelHtml = null) {
  const innerLabel = labelHtml != null ? labelHtml : escapeHtml(label);
  return (
    `<a class="md-link" href="${escapeHtml(url)}" data-link-kind="web" data-external-url="${escapeHtml(url)}"` +
    ` target="_blank" rel="noopener noreferrer" title="${escapeHtml(url)}">` +
    `${innerLabel}<span class="md-ext-arrow" aria-hidden="true">↗</span></a>`
  );
}

function renderInline(raw, options = {}) {
  // Strip raw NUL bytes so user text can never forge internal slot placeholders
  let text = String(raw ?? '').replace(/\u0000/g, '');
  const slots = [];
  const slotPlain = [];
  const stash = (html, plain = '') => {
    const idx = slots.length;
    slots.push(html);
    slotPlain.push(plain);
    return `\u0000SLOT${idx}\u0000`;
  };

  // Resolve any previously stashed slots (e.g. inline code inside a link label) cleanly:
  // plain text for attributes/tooltips, escaped+restored HTML for visible label bodies.
  const expandPlainSlots = (s) =>
    String(s ?? '').replace(/\u0000SLOT(\d+)\u0000/g, (_, idx) => slotPlain[Number(idx)] ?? '');
  const expandHtmlSlots = (s) => {
    const parts = String(s ?? '').split(/(\u0000SLOT\d+\u0000)/g);
    let out = '';
    for (const part of parts) {
      const m = part.match(/^\u0000SLOT(\d+)\u0000$/);
      if (m) out += slots[Number(m[1])] ?? '';
      else out += escapeHtml(part);
    }
    return out;
  };

  // 1. Inline code spans first so nothing inside backticks is interpreted
  text = text.replace(/`([^`\n]+)`/g, (_, code) => stash(`<code class="md-code">${escapeHtml(code)}</code>`, code));

  // 2. Codex spawned thread directives `::created-thread{threadId="..."}`
  text = text.replace(/::created-thread\{([^}\n]+)\}/g, (whole, attrs) => {
    const idMatch = attrs.match(/\bthreadId\s*=\s*"([^"]+)"/);
    if (!idMatch) return whole;
    const titleMatch = attrs.match(/\btitle\s*=\s*"([^"]+)"/);
    const rawTitle = titleMatch ? titleMatch[1] : '';
    const plainTitle = expandPlainSlots(rawTitle);
    const htmlTitle = expandHtmlSlots(rawTitle);
    return stash(renderThreadPillHtml('codex', idMatch[1], plainTitle, options, true, htmlTitle), plainTitle);
  });

  // 3. Codex inline annotation markers `:codex-annotation{index="N" id="..."}`
  text = text.replace(/:codex-annotation\{([^}\n]+)\}/g, (_, attrs) => {
    const idxMatch = attrs.match(/\bindex\s*=\s*"?(\d+)"?/);
    const n = idxMatch ? idxMatch[1] : '•';
    return stash(`<span class="md-anno-badge" title="批注 #${escapeHtml(n)}">#${escapeHtml(n)}</span>`, `#${n}`);
  });

  // 4. Markdown links: linear-time ReDoS-proof scanner
  text = replaceMarkdownLinks(
    text,
    (_, label, angleTarget, plainTarget) => {
      const rawTarget = expandPlainSlots(angleTarget || plainTarget || '');
      const labelPlain = expandPlainSlots(label);
      const labelHtml = expandHtmlSlots(label);
      const info = classifyLinkTarget(rawTarget, options);
      if (!info) return stash(labelHtml, labelPlain);
      if (info.kind === 'file') return stash(renderFilePillHtml(info, labelPlain, options, labelHtml), labelPlain);
      if (info.kind === 'thread') {
        return stash(renderThreadPillHtml(info.source, info.threadId, labelPlain, options, false, labelHtml), labelPlain);
      }
      if (info.kind === 'web') return stash(renderWebLinkHtml(info.url, labelPlain, labelHtml), labelPlain);
      if (info.kind === 'customization') {
        if (options.staticExport) {
          return stash(
            `<span class="md-link-pill md-custom-pill" title="${escapeHtml(info.rawTarget)}">` +
            `<span class="md-pill-label">${labelHtml}</span></span>`,
            labelPlain
          );
        }
        return stash(
          `<button type="button" class="md-link-pill md-custom-pill" data-link-kind="copy"` +
          ` data-copy-text="${escapeHtml(info.rawTarget)}" title="点击复制 ${escapeHtml(info.rawTarget)}">` +
          `<span class="md-pill-label">${labelHtml}</span></button>`,
          labelPlain
        );
      }
      return stash(labelHtml, labelPlain);
    }
  );

  // 5. Bare http(s) URLs in remaining prose
  text = text.replace(/https?:\/\/[^\s<>"'`\u0000]+/gi, (match) => {
    const url = trimBareUrl(match);
    const suffix = match.slice(url.length);
    if (url.length <= 8) return match;
    return stash(renderWebLinkHtml(url, url)) + suffix;
  });

  // 6. LaTeX math (stashed BEFORE HTML escaping & bold/italic so `_` and `*` inside math stay intact!)
  // 6a. Display math inline (`$$...$$` and `\[...\]`)
  text = text.replace(/\$\$([^$\u0000][\s\S]*?)\$\$/g, (_, expr) => stash(renderMath(expr, true)));
  text = text.replace(/\\\[([^\u0000]+?)\\\]/g, (_, expr) => stash(renderMath(expr, true)));
  // 6b. Inline `\(...\)` math (Codex style)
  text = text.replace(/\\\(([^\u0000]+?)\\\)/g, (_, expr) => stash(renderMath(expr, false)));
  // 6c. Inline `$ ... $` math (AGY / Markdown style)
  text = replaceInlineDollarMath(text, stash);

  // 7. Escape ALL remaining raw prose for guaranteed XSS safety
  text = escapeHtml(text);

  // 8. Bold, italic, strikethrough
  text = text.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  text = text.replace(/__([^_]+)__/g, '<strong>$1</strong>');
  text = text.replace(/(^|[\s(（【])\*([^*\n]+)\*(?=[\s.,;:!?。，；：！？)）】]|$)/g, '$1<em>$2</em>');
  text = text.replace(/~~([^~]+)~~/g, '<del>$1</del>');

  // 9. Restore stashed HTML slots
  text = text.replace(/\u0000SLOT(\d+)\u0000/g, (_, i) => slots[Number(i)] || '');
  return text;
}

function renderCodeBlock(lang, codeLines, options = {}) {
  const code = codeLines.join('\n');
  const escaped = escapeHtml(code);
  const langLabel = escapeHtml((lang || 'text').trim());
  const lineCount = codeLines.length;
  const isLong = lineCount > 18;

  if (options.staticExport) {
    return `<div class="md-pre-wrap">
    <div class="md-pre-head">
      <span class="md-pre-lang">${langLabel}</span>
      <span class="md-pre-meta">${lineCount} 行</span>
    </div>
    <pre class="md-pre"><code>${escaped}</code></pre>
  </div>`;
  }

  if (isLong) {
    return `<details class="md-pre-wrap md-pre-collapsible">
      <summary class="md-pre-head">
        <span class="md-pre-lang">${langLabel}</span>
        <span class="md-pre-meta">共 ${lineCount} 行 · 点击展开代码</span>
      </summary>
      <pre class="md-pre"><code>${escaped}</code></pre>
    </details>`;
  }

  return `<div class="md-pre-wrap">
    <div class="md-pre-head">
      <span class="md-pre-lang">${langLabel}</span>
      <button type="button" class="md-copy-code" data-code="${escapeHtml(code)}">复制</button>
    </div>
    <pre class="md-pre"><code>${escaped}</code></pre>
  </div>`;
}

/**
 * Split a Markdown table row while ignoring `|` inside inline code, `$...$`, or `\(...\)`.
 */
function splitTableRow(line) {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|')) s = s.slice(0, -1);

  const cells = [];
  let cur = '';
  let inCode = false;
  let inDollar = false;
  let inParenMath = false;

  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '\\' && i + 1 < s.length) {
      const nxt = s[i + 1];
      if (!inCode && nxt === '(') inParenMath = true;
      else if (!inCode && nxt === ')') inParenMath = false;
      cur += ch + nxt;
      i++;
      continue;
    }
    if (ch === '`') {
      inCode = !inCode;
      cur += ch;
      continue;
    }
    if (!inCode && ch === '$' && s[i + 1] !== '$') {
      inDollar = !inDollar;
      cur += ch;
      continue;
    }
    if (ch === '|' && !inCode && !inDollar && !inParenMath) {
      cells.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  cells.push(cur.trim());
  return cells;
}

function isTableSeparator(line) {
  const trimmed = line.trim();
  if (!trimmed.includes('|')) return false;
  const cells = splitTableRow(trimmed);
  return cells.length > 0 && cells.every((c) => /^:?-{2,}:?$/.test(c));
}

function matchClosedDollarMath(lines, startIdx) {
  const line = lines[startIdx];
  const singleDollarBlock = line.match(/^\s*\$\$\s*(.+?)\s*\$\$\s*$/);
  if (singleDollarBlock && !singleDollarBlock[1].includes('$$')) {
    return { tex: singleDollarBlock[1], nextIdx: startIdx + 1 };
  }
  const openDollarBlock = line.match(/^\s*\$\$\s*(.*)$/);
  if (openDollarBlock && !openDollarBlock[1].includes('$$')) {
    for (let k = startIdx + 1; k < lines.length; k++) {
      if (/\$\$\s*$/.test(lines[k])) {
        const mathLines = [];
        if (openDollarBlock[1].trim()) mathLines.push(openDollarBlock[1]);
        for (let m = startIdx + 1; m < k; m++) mathLines.push(lines[m]);
        const tail = lines[k].replace(/\s*\$\$\s*$/, '');
        if (tail.trim()) mathLines.push(tail);
        return { tex: mathLines.join('\n'), nextIdx: k + 1 };
      }
    }
  }
  return null;
}

function matchClosedBracketMath(lines, startIdx) {
  const line = lines[startIdx];
  const singleBracketBlock = line.match(/^\s*\\\[\s*(.+?)\s*\\\]\s*$/);
  if (singleBracketBlock && !singleBracketBlock[1].includes('\\]')) {
    return { tex: singleBracketBlock[1], nextIdx: startIdx + 1 };
  }
  const openBracketBlock = line.match(/^\s*\\\[\s*(.*)$/);
  if (openBracketBlock && !openBracketBlock[1].includes('\\]')) {
    for (let k = startIdx + 1; k < lines.length; k++) {
      if (/\\\]\s*$/.test(lines[k])) {
        const mathLines = [];
        if (openBracketBlock[1].trim()) mathLines.push(openBracketBlock[1]);
        for (let m = startIdx + 1; m < k; m++) mathLines.push(lines[m]);
        const tail = lines[k].replace(/\s*\\\]\s*$/, '');
        if (tail.trim()) mathLines.push(tail);
        return { tex: mathLines.join('\n'), nextIdx: k + 1 };
      }
    }
  }
  return null;
}

function isHorizontalRuleLine(line) {
  return /^\s*([-*_])\s*\1\s*\1[\s\-*_]*$/.test(line);
}

function matchHeadingLine(line) {
  const m = line.match(/^\s*(#{1,4})\s+(.+)$/);
  if (!m || !m[2].trim()) return null;
  return m;
}

function startsHandledBlock(lines, idx) {
  const line = lines[idx];
  if (!line || !line.trim()) return false;
  if (/^\s*(`{3,}|~{3,})\s*([^\s`~]*)/.test(line)) return true;
  if (matchClosedDollarMath(lines, idx) || matchClosedBracketMath(lines, idx)) return true;
  if (isHorizontalRuleLine(line)) return true;
  if (matchHeadingLine(line)) return true;
  if (line.includes('|') && idx + 1 < lines.length && isTableSeparator(lines[idx + 1])) return true;
  if (/^\s*>\s?/.test(line)) return true;
  if (/^\s*[-*+]\s+/.test(line)) return true;
  if (/^\s*\d+\.\s+/.test(line)) return true;
  return false;
}

export function renderMarkdown(raw, options = {}) {
  if (!raw || typeof raw !== 'string') return '';
  const lines = raw.replace(/\r\n/g, '\n').split('\n');
  const html = [];
  let i = 0;

  while (i < lines.length) {
    const startI = i;
    const line = lines[i];

    // Blank line
    if (!line.trim()) {
      i++;
      continue;
    }

    // Fenced code block ```
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})\s*([^\s`~]*)/);
    if (fenceMatch) {
      const fence = fenceMatch[1][0];
      const fenceLen = fenceMatch[1].length;
      const lang = fenceMatch[2] || '';
      const codeLines = [];
      i++;
      while (i < lines.length) {
        if (new RegExp(`^\\s*${fence}{${fenceLen},}\\s*$`).test(lines[i])) {
          i++;
          break;
        }
        codeLines.push(lines[i]);
        i++;
      }
      html.push(renderCodeBlock(lang, codeLines, options));
      continue;
    }

    // Display math block: $$ ... $$ (single-line or multi-line, only when properly closed)
    const dollarMath = matchClosedDollarMath(lines, i);
    if (dollarMath) {
      html.push(renderMath(dollarMath.tex, true));
      i = dollarMath.nextIdx;
      continue;
    }

    // Display math block: \[ ... \] (single-line or multi-line, only when properly closed)
    const bracketMath = matchClosedBracketMath(lines, i);
    if (bracketMath) {
      html.push(renderMath(bracketMath.tex, true));
      i = bracketMath.nextIdx;
      continue;
    }

    // Horizontal rule
    if (isHorizontalRuleLine(line)) {
      html.push('<hr class="md-hr" />');
      i++;
      continue;
    }

    // Heading (with special handling for Codex `## filename: /abs/path` attached file headers)
    const headingMatch = matchHeadingLine(line);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const headingBody = headingMatch[2].trim();
      const mentionedFile = headingBody.match(/^([^:\n]+?):\s*((?:[a-zA-Z]:[\\/]|\/)[^\r\n]+)$/);
      if (level === 2 && mentionedFile) {
        const info = classifyLinkTarget(mentionedFile[2].trim(), options);
        if (info && info.kind === 'file') {
          html.push(`<div class="md-mentioned-file">${renderFilePillHtml(info, mentionedFile[1].trim(), options)}</div>`);
          i++;
          continue;
        }
      }
      html.push(`<h${level} class="md-h md-h${level}">${renderInline(headingBody, options)}</h${level}>`);
      i++;
      continue;
    }

    // Table
    if (line.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const headers = splitTableRow(line);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) {
        rows.push(splitTableRow(lines[i]));
        i++;
      }
      const thead = `<thead><tr>${headers.map((h) => `<th>${renderInline(h, options)}</th>`).join('')}</tr></thead>`;
      const tbody = `<tbody>${rows.map((r) => `<tr>${headers.map((_, idx) => `<td>${renderInline(r[idx] || '', options)}</td>`).join('')}</tr>`).join('')}</tbody>`;
      html.push(`<div class="md-table-wrap"><table class="md-table">${thead}${tbody}</table></div>`);
      continue;
    }

    // Blockquote (cap recursion depth to prevent stack overflow on pathological `>>>>...` inputs)
    if (/^\s*>\s?/.test(line)) {
      const qLines = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        qLines.push(lines[i].replace(/^\s*>\s?/, ''));
        i++;
      }
      const depth = Number(options._quoteDepth) || 0;
      if (depth >= 20) {
        const flat = qLines.map((l) => renderInline(l, options)).join('<br/>');
        html.push(`<blockquote class="md-quote"><p class="md-p">${flat}</p></blockquote>`);
      } else {
        html.push(
          `<blockquote class="md-quote">${renderMarkdown(qLines.join('\n'), { ...options, _quoteDepth: depth + 1 })}</blockquote>`
        );
      }
      continue;
    }

    // Unordered list
    if (/^\s*[-*+]\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        let itemText = lines[i].replace(/^\s*[-*+]\s+/, '');
        i++;
        while (i < lines.length && /^\s{2,}\S/.test(lines[i]) && !/^\s*([-*+]|\d+\.)\s+/.test(lines[i])) {
          itemText += '\n' + lines[i].trim();
          i++;
        }
        items.push(`<li>${renderInline(itemText, options).replace(/\n/g, '<br/>')}</li>`);
      }
      html.push(`<ul class="md-list">${items.join('')}</ul>`);
      continue;
    }

    // Ordered list
    if (/^\s*\d+\.\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        let itemText = lines[i].replace(/^\s*\d+\.\s+/, '');
        i++;
        while (i < lines.length && /^\s{2,}\S/.test(lines[i]) && !/^\s*([-*+]|\d+\.)\s+/.test(lines[i])) {
          itemText += '\n' + lines[i].trim();
          i++;
        }
        items.push(`<li>${renderInline(itemText, options).replace(/\n/g, '<br/>')}</li>`);
      }
      html.push(`<ol class="md-list md-ol">${items.join('')}</ol>`);
      continue;
    }

    // Paragraph (always consume at least the current line so the outer loop strictly advances)
    const paraLines = [lines[i]];
    i++;
    while (i < lines.length && lines[i].trim() && !startsHandledBlock(lines, i)) {
      paraLines.push(lines[i]);
      i++;
    }
    html.push(`<p class="md-p">${renderInline(paraLines.join('\n'), options).replace(/\n/g, '<br/>')}</p>`);

    if (i <= startI) {
      i = startI + 1;
    }
  }

  return html.join('\n');
}
