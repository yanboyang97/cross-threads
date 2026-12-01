/**
 * Lightweight, zero-dependency, XSS-safe Markdown renderer tailored for clean chat reading.
 * Handles headings, bold/italic/strike, inline code, fenced code blocks (collapsible when long),
 * lists, blockquotes, horizontal rules, tables, web links, and file:/// pills.
 */

export function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderInline(raw) {
  let text = escapeHtml(raw);

  // Extract inline code spans first so markdown inside backticks isn't transformed
  const codeSlots = [];
  text = text.replace(/`([^`\n]+)`/g, (_, code) => {
    const idx = codeSlots.length;
    codeSlots.push(`<code class="md-code">${code}</code>`);
    return `\u0000CODE${idx}\u0000`;
  });

  // Links: [label](url)
  text = text.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, label, url) => {
    const cleanUrl = url.replace(/&amp;/g, '&');
    if (/^file:\/\//i.test(cleanUrl)) {
      const prettyPath = decodeURIComponent(cleanUrl.replace(/^file:\/\/\/?/i, ''));
      return `<span class="md-file-pill" title="${escapeHtml(prettyPath)}"><svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M4 2h5.5L13 5.5V14H4V2z"/><path d="M9.5 2V5.5H13"/></svg>${label}</span>`;
    }
    if (/^https?:\/\//i.test(cleanUrl)) {
      return `<a class="md-link" href="${escapeHtml(cleanUrl)}" data-external-url="${escapeHtml(cleanUrl)}" target="_blank" rel="noopener noreferrer">${label}</a>`;
    }
    return label;
  });

  // Bold, italic, strikethrough
  text = text.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  text = text.replace(/__([^_]+)__/g, '<strong>$1</strong>');
  text = text.replace(/(^|[\s(（【])\*([^*\n]+)\*(?=[\s.,;:!?。，；：！？)）】]|$)/g, '$1<em>$2</em>');
  text = text.replace(/~~([^~]+)~~/g, '<del>$1</del>');

  // Restore inline code slots
  text = text.replace(/\u0000CODE(\d+)\u0000/g, (_, i) => codeSlots[Number(i)] || '');
  return text;
}

function renderCodeBlock(lang, codeLines) {
  const code = codeLines.join('\n');
  const escaped = escapeHtml(code);
  const langLabel = escapeHtml((lang || 'text').trim());
  const lineCount = codeLines.length;
  const isLong = lineCount > 18;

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

function splitTableRow(line) {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|')) s = s.slice(0, -1);
  return s.split('|').map((c) => c.trim());
}

function isTableSeparator(line) {
  const trimmed = line.trim();
  if (!trimmed.includes('|')) return false;
  const cells = splitTableRow(trimmed);
  return cells.length > 0 && cells.every((c) => /^:?-{2,}:?$/.test(c));
}

export function renderMarkdown(raw) {
  if (!raw || typeof raw !== 'string') return '';
  const lines = raw.replace(/\r\n/g, '\n').split('\n');
  const html = [];
  let i = 0;

  while (i < lines.length) {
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
      html.push(renderCodeBlock(lang, codeLines));
      continue;
    }

    // Horizontal rule
    if (/^\s*([-*_])\s*\1\s*\1[\s\-*_]*$/.test(line)) {
      html.push('<hr class="md-hr" />');
      i++;
      continue;
    }

    // Heading
    const headingMatch = line.match(/^\s*(#{1,4})\s+(.+)$/);
    if (headingMatch) {
      const level = headingMatch[1].length;
      html.push(`<h${level} class="md-h md-h${level}">${renderInline(headingMatch[2].trim())}</h${level}>`);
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
      const thead = `<thead><tr>${headers.map((h) => `<th>${renderInline(h)}</th>`).join('')}</tr></thead>`;
      const tbody = `<tbody>${rows.map((r) => `<tr>${headers.map((_, idx) => `<td>${renderInline(r[idx] || '')}</td>`).join('')}</tr>`).join('')}</tbody>`;
      html.push(`<div class="md-table-wrap"><table class="md-table">${thead}${tbody}</table></div>`);
      continue;
    }

    // Blockquote
    if (/^\s*>\s?/.test(line)) {
      const qLines = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        qLines.push(lines[i].replace(/^\s*>\s?/, ''));
        i++;
      }
      html.push(`<blockquote class="md-quote">${renderMarkdown(qLines.join('\n'))}</blockquote>`);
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
        items.push(`<li>${renderInline(itemText).replace(/\n/g, '<br/>')}</li>`);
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
        items.push(`<li>${renderInline(itemText).replace(/\n/g, '<br/>')}</li>`);
      }
      html.push(`<ol class="md-list md-ol">${items.join('')}</ol>`);
      continue;
    }

    // Paragraph (collect consecutive plain lines)
    const paraLines = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^\s*(#{1,4}\s+|[-*+]\s+|\d+\.\s+|>\s?|(`{3,}|~{3,})|([-*_])\s*\4\s*\4)/.test(lines[i])
    ) {
      if (lines[i].includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) break;
      paraLines.push(lines[i]);
      i++;
    }
    html.push(`<p class="md-p">${renderInline(paraLines.join('\n')).replace(/\n/g, '<br/>')}</p>`);
  }

  return html.join('\n');
}
