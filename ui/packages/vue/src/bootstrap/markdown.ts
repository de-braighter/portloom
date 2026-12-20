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

function formatInline(raw: string): string {
  let out = escapeHtml(raw);
  out = out.replace(/`([^`]+)`/g, '<code class="px-1 rounded bg-body-tertiary">$1</code>');
  out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  out = out.replace(/\*([^*]+)\*/g, '<em>$1</em>');
  out = out.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_m, label: string, url: string) => {
    const decodedUrl = url.replace(/&amp;/g, '&');
    if (!isSafeHref(decodedUrl)) {
      return label;
    }
    const target = decodedUrl.startsWith('http')
      ? ' target="_blank" rel="noopener noreferrer"'
      : '';
    return `<a href="${escapeHtml(decodedUrl)}"${target}>${label}</a>`;
  });
  return out;
}

/**
 * Minimal, XSS-safe Markdown-to-HTML renderer (escapes all raw HTML before formatting).
 */
export function renderSafeMarkdown(markdown: string | undefined): string {
  if (!markdown) {
    return '';
  }
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const html: string[] = [];
  let inList = false;

  const closeList = (): void => {
    if (inList) {
      html.push('</ul>');
      inList = false;
    }
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) {
      closeList();
      continue;
    }
    if (/^---+$/.test(line)) {
      closeList();
      html.push('<hr class="my-3 opacity-25" />');
      continue;
    }
    if (line.startsWith('### ')) {
      closeList();
      html.push(`<h5 class="mt-3 mb-2 fw-semibold">${formatInline(line.slice(4))}</h5>`);
      continue;
    }
    if (line.startsWith('## ')) {
      closeList();
      html.push(`<h4 class="mt-4 mb-2 fw-semibold">${formatInline(line.slice(3))}</h4>`);
      continue;
    }
    if (line.startsWith('# ')) {
      closeList();
      html.push(`<h3 class="mt-3 mb-2 fw-bold">${formatInline(line.slice(2))}</h3>`);
      continue;
    }
    if (line.startsWith('> ')) {
      closeList();
      html.push(
        `<blockquote class="border-start border-3 ps-3 text-body-secondary my-2">${formatInline(line.slice(2))}</blockquote>`,
      );
      continue;
    }
    if (/^[-*]\s+/.test(line)) {
      if (!inList) {
        html.push('<ul class="mb-2 ps-3">');
        inList = true;
      }
      html.push(`<li class="mb-1">${formatInline(line.replace(/^[-*]\s+/, ''))}</li>`);
      continue;
    }
    closeList();
    html.push(`<p class="mb-2">${formatInline(line)}</p>`);
  }
  closeList();
  return html.join('\n');
}

export interface FaqEntry {
  question: string;
  answerHtml: string;
}

/**
 * Splits Markdown `## Question` sections into native HTML5 `<details>/<summary>` entries.
 */
export function parseFaqMarkdown(markdown: string | undefined): FaqEntry[] {
  if (!markdown) {
    return [];
  }
  const sections = markdown.replace(/\r\n/g, '\n').split(/\n(?=##\s+)/);
  const entries: FaqEntry[] = [];
  for (const section of sections) {
    const trimmed = section.trim();
    if (!trimmed.startsWith('## ')) {
      continue;
    }
    const newlineIdx = trimmed.indexOf('\n');
    if (newlineIdx === -1) {
      continue;
    }
    const question = trimmed.slice(3, newlineIdx).trim();
    const body = trimmed.slice(newlineIdx + 1).trim();
    entries.push({
      question,
      answerHtml: renderSafeMarkdown(body),
    });
  }
  return entries;
}
