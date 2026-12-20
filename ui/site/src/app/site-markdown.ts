function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function isSafeHref(href: string): boolean {
  const trimmed = href.trim();
  return (
    trimmed.startsWith('https://') ||
    trimmed.startsWith('http://') ||
    trimmed.startsWith('/') ||
    trimmed.startsWith('#') ||
    trimmed.startsWith('mailto:')
  );
}

function slugifyHeading(text: string): string {
  return text
    .toLowerCase()
    .replace(/[`*_~]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
}

function formatInline(raw: string): string {
  const parts: string[] = [];
  let cursor = 0;
  const codePattern = /`([^`]+)`/g;
  let match: RegExpExecArray | null;

  const formatPlain = (segment: string): string => {
    let out = escapeHtml(segment);
    out = out.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_m, label: string, url: string) => {
      const decodedUrl = url.replace(/&amp;/g, '&');
      if (!isSafeHref(decodedUrl)) {
        return label;
      }
      const external = decodedUrl.startsWith('http');
      const attrs = external
        ? ' target="_blank" rel="noopener noreferrer"'
        : decodedUrl.startsWith('/')
          ? ` data-pl-doc-link="${escapeHtml(decodedUrl)}"`
          : '';
      return `<a href="${escapeHtml(decodedUrl)}"${attrs}>${label}</a>`;
    });
    out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    out = out.replace(/(^|[^*])\*([^*]+)\*/g, '$1<em>$2</em>');
    return out;
  };

  while ((match = codePattern.exec(raw)) !== null) {
    if (match.index > cursor) {
      parts.push(formatPlain(raw.slice(cursor, match.index)));
    }
    parts.push(`<code class="pl-site-inline-code">${escapeHtml(match[1] ?? '')}</code>`);
    cursor = match.index + match[0].length;
  }
  if (cursor < raw.length) {
    parts.push(formatPlain(raw.slice(cursor)));
  }
  return parts.join('');
}

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  const cells: string[] = [];
  let current = '';
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (ch === '\\' && trimmed[i + 1] === '|') {
      current += '|';
      i += 1;
    } else if (ch === '|') {
      cells.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  cells.push(current.trim());
  return cells;
}

function isTableSeparator(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes('|')) return false;
  const cells = splitTableRow(trimmed);
  return cells.length > 0 && cells.every((c) => /^:?-{2,}:?$/.test(c));
}

const ALERT_META: Record<string, { label: string; cls: string }> = {
  NOTE: { label: 'Note', cls: 'alert-info' },
  TIP: { label: 'Tip', cls: 'alert-info' },
  IMPORTANT: { label: 'Important', cls: 'pl-site-callout-important' },
  WARNING: { label: 'Warning', cls: 'alert-warning' },
};

/**
 * Enhanced XSS-safe Markdown-to-HTML renderer supporting fenced code blocks with copy buttons,
 * GFM tables, GitHub-style alerts, heading anchors, lists, and blockquotes.
 */
export function renderRichMarkdown(markdown: string | undefined): string {
  if (!markdown) {
    return '';
  }
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const html: string[] = [];
  const usedIds = new Map<string, number>();

  const uniqueId = (rawHeading: string): string => {
    const base = slugifyHeading(rawHeading) || 'section';
    const count = usedIds.get(base) ?? 0;
    usedIds.set(base, count + 1);
    return count === 0 ? base : `${base}-${count}`;
  };

  let i = 0;
  let codeBlockCounter = 0;

  while (i < lines.length) {
    const rawLine = lines[i] ?? '';
    const trimmed = rawLine.trim();

    if (!trimmed) {
      i += 1;
      continue;
    }

    // Fenced code blocks
    const fenceMatch = /^```([a-zA-Z0-9_-]*)/.exec(trimmed);
    if (fenceMatch) {
      const lang = fenceMatch[1] || 'text';
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !(lines[i] ?? '').trim().startsWith('```')) {
        codeLines.push(lines[i] ?? '');
        i += 1;
      }
      i += 1; // skip closing fence
      codeBlockCounter += 1;
      const blockId = `code-block-${codeBlockCounter}`;
      const escapedCode = escapeHtml(codeLines.join('\n'));
      html.push(
        `<div class="pl-site-codewrap my-3">` +
          `<div class="pl-site-codebar">` +
            `<span class="pl-site-codelang">${escapeHtml(lang)}</span>` +
            `<button type="button" class="btn btn-sm btn-outline-secondary py-0 px-2 pl-site-copy-btn" data-copy-target="${blockId}" aria-label="Copy ${escapeHtml(lang)} code snippet">Copy</button>` +
          `</div>` +
          `<pre class="pl-site-pre mb-0"><code id="${blockId}" class="language-${escapeHtml(lang)}">${escapedCode}</code></pre>` +
        `</div>`,
      );
      continue;
    }

    // Horizontal rule
    if (/^---+$/.test(trimmed)) {
      html.push('<hr class="pl-site-hr my-4" />');
      i += 1;
      continue;
    }

    // Headings
    const headingMatch = /^(#{1,4})\s+(.+)$/.exec(trimmed);
    if (headingMatch) {
      const level = headingMatch[1]!.length;
      const content = headingMatch[2]!;
      const tag = level === 1 ? 'h2' : level === 2 ? 'h2' : level === 3 ? 'h3' : 'h4';
      const cls =
        level <= 2
          ? 'pl-site-h2 mt-5 mb-3 fw-bold'
          : level === 3
            ? 'pl-site-h3 mt-4 mb-2 fw-semibold'
            : 'pl-site-h4 mt-3 mb-2 fw-semibold';
      const id = uniqueId(content);
      html.push(`<${tag} id="${id}" class="${cls}">${formatInline(content)}</${tag}>`);
      i += 1;
      continue;
    }

    // GFM Tables
    if (trimmed.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1] ?? '')) {
      const headers = splitTableRow(trimmed);
      i += 2; // skip header & separator
      const rows: string[][] = [];
      while (i < lines.length && (lines[i] ?? '').trim().includes('|') && (lines[i] ?? '').trim() !== '') {
        rows.push(splitTableRow(lines[i] ?? ''));
        i += 1;
      }
      const thead = headers.map((h) => `<th scope="col">${formatInline(h)}</th>`).join('');
      const tbody = rows
        .map(
          (row) =>
            `<tr>${headers
              .map((_, colIdx) => `<td>${formatInline(row[colIdx] ?? '')}</td>`)
              .join('')}</tr>`,
        )
        .join('');
      html.push(
        `<div class="table-responsive pl-site-tablewrap my-3">` +
          `<table class="table table-hover align-middle mb-0">` +
            `<thead><tr>${thead}</tr></thead>` +
            `<tbody>${tbody}</tbody>` +
          `</table>` +
        `</div>`,
      );
      continue;
    }

    // Blockquotes & GitHub Alerts
    if (trimmed.startsWith('>')) {
      const quoteLines: string[] = [];
      while (i < lines.length && (lines[i] ?? '').trim().startsWith('>')) {
        quoteLines.push((lines[i] ?? '').trim().replace(/^>\s?/, ''));
        i += 1;
      }
      const firstLine = quoteLines[0] ?? '';
      const alertMatch = /^\[!(NOTE|TIP|IMPORTANT|WARNING)\]\s*$/.exec(firstLine);
      if (alertMatch) {
        const meta = ALERT_META[alertMatch[1]!] ?? ALERT_META.NOTE!;
        const body = quoteLines.slice(1).join(' ').trim();
        html.push(
          `<div class="alert ${meta.cls} my-3 rounded-3" role="note">` +
            `<div class="fw-semibold small text-uppercase mb-1">${meta.label}</div>` +
            `<div>${formatInline(body)}</div>` +
          `</div>`,
        );
      } else {
        html.push(
          `<blockquote class="pl-site-blockquote my-3">${quoteLines.map((l) => `<p class="mb-1">${formatInline(l)}</p>`).join('')}</blockquote>`,
        );
      }
      continue;
    }

    // Unordered list
    if (/^[-*]\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^[-*]\s+/.test((lines[i] ?? '').trim())) {
        items.push((lines[i] ?? '').trim().replace(/^[-*]\s+/, ''));
        i += 1;
      }
      html.push(
        `<ul class="pl-site-list my-3">${items.map((it) => `<li>${formatInline(it)}</li>`).join('')}</ul>`,
      );
      continue;
    }

    // Ordered list
    if (/^\d+\.\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^\d+\.\s+/.test((lines[i] ?? '').trim())) {
        items.push((lines[i] ?? '').trim().replace(/^\d+\.\s+/, ''));
        i += 1;
      }
      html.push(
        `<ol class="pl-site-list my-3">${items.map((it) => `<li>${formatInline(it)}</li>`).join('')}</ol>`,
      );
      continue;
    }

    // Paragraph (coalesce contiguous non-empty text lines)
    const paraLines: string[] = [];
    while (i < lines.length) {
      const cur = (lines[i] ?? '').trim();
      if (
        !cur ||
        cur.startsWith('#') ||
        cur.startsWith('>') ||
        cur.startsWith('```') ||
        /^---+$/.test(cur) ||
        /^[-*]\s+/.test(cur) ||
        /^\d+\.\s+/.test(cur) ||
        (cur.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1] ?? ''))
      ) {
        break;
      }
      paraLines.push(cur);
      i += 1;
    }
    html.push(`<p class="pl-site-paragraph mb-3">${formatInline(paraLines.join(' '))}</p>`);
  }

  return html.join('\n');
}
