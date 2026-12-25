'use strict';

/**
 * Zero-dependency HTML article extraction and HTML-to-Markdown conversion.
 *
 * Extraction heuristics and in-page extraction strategy inspired by OpenCLI
 * (`src/browser/article-extract.ts` and `clis/web/read.js`, Apache-2.0 License,
 * https://github.com/jackwener/OpenCLI).
 *
 * Intentionally avoids external runtime deps (no jsdom/readability/turndown)
 * so agent-pilot keeps its minimal dependency footprint (`ws` only).
 */

const NAMED_ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '–',
  mdash: '—',
  hellip: '…',
  copy: '©',
  reg: '®',
  laquo: '«',
  raquo: '»',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  middot: '·',
};

function decodeHtmlEntities(input) {
  return String(input || '').replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, entity) => {
    const low = entity.toLowerCase();
    if (low.startsWith('#x')) {
      const code = parseInt(low.slice(2), 16);
      return Number.isFinite(code) ? safeFromCodePoint(code, match) : match;
    }
    if (low.startsWith('#')) {
      const code = parseInt(low.slice(1), 10);
      return Number.isFinite(code) ? safeFromCodePoint(code, match) : match;
    }
    return Object.hasOwn(NAMED_ENTITIES, low) ? NAMED_ENTITIES[low] : match;
  });
}

function safeFromCodePoint(code, fallback) {
  try {
    return String.fromCodePoint(code);
  } catch {
    return fallback;
  }
}

function stripNoiseBlocks(html) {
  return String(html || '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|noscript|svg|canvas|template|iframe)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<(nav|header|footer|aside)\b[^>]*>[\s\S]*?<\/\1>/gi, '');
}

function extractMetaContent(html, attrName, attrValue) {
  const re = new RegExp(`<meta\\b[^>]*${attrName}\\s*=\\s*["']${attrValue}["'][^>]*>`, 'i');
  const m = String(html || '').match(re);
  if (!m) return null;
  const contentMatch = m[0].match(/content\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
  if (!contentMatch) return null;
  return decodeHtmlEntities(contentMatch[1] ?? contentMatch[2] ?? contentMatch[3] ?? '').trim() || null;
}

function extractMetadata(html) {
  const src = String(html || '');
  const titleMatch = src.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  const h1Match = src.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i);
  const ogTitle = extractMetaContent(src, 'property', 'og:title');
  const rawTitle = ogTitle
    || (titleMatch ? decodeHtmlEntities(stripTags(titleMatch[1])).trim() : '')
    || (h1Match ? decodeHtmlEntities(stripTags(h1Match[1])).trim() : '');
  const author = extractMetaContent(src, 'name', 'author')
    || extractMetaContent(src, 'property', 'article:author')
    || extractMetaContent(src, 'name', 'twitter:creator');
  const publishedAt = extractMetaContent(src, 'property', 'article:published_time')
    || extractMetaContent(src, 'name', 'date')
    || extractMetaContent(src, 'name', 'publishdate')
    || (() => {
      const t = src.match(/<time\b[^>]*datetime\s*=\s*["']([^"']+)["']/i);
      return t ? t[1].trim() : null;
    })();
  const description = extractMetaContent(src, 'name', 'description')
    || extractMetaContent(src, 'property', 'og:description');
  return {
    title: rawTitle || null,
    author: author || null,
    published_at: publishedAt || null,
    description: description || null,
  };
}

function stripTags(html) {
  return String(html || '').replace(/<[^>]+>/g, '');
}

function extractMainHtml(rawHtml) {
  const src = String(rawHtml || '');
  const bodyMatch = src.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i);
  const working = stripNoiseBlocks(bodyMatch ? bodyMatch[1] : src);

  // Priority chain mirroring OpenCLI web/read heuristics: article -> main -> role="main" -> content block.
  const candidates = [];
  const articleRe = /<article\b[^>]*>([\s\S]*?)<\/article>/gi;
  let m;
  while ((m = articleRe.exec(working)) !== null) {
    candidates.push({ source: 'article', html: m[1], score: stripTags(m[1]).replace(/\s+/g, ' ').trim().length * 1.25 });
  }
  const mainRe = /<main\b[^>]*>([\s\S]*?)<\/main>/gi;
  while ((m = mainRe.exec(working)) !== null) {
    candidates.push({ source: 'main', html: m[1], score: stripTags(m[1]).replace(/\s+/g, ' ').trim().length * 1.1 });
  }
  const roleMainRe = /<(?:div|section)\b[^>]*role\s*=\s*["']main["'][^>]*>([\s\S]*?)<\/(?:div|section)>/gi;
  while ((m = roleMainRe.exec(working)) !== null) {
    candidates.push({ source: 'role-main', html: m[1], score: stripTags(m[1]).replace(/\s+/g, ' ').trim().length });
  }

  candidates.sort((a, b) => b.score - a.score);
  if (candidates.length && candidates[0].score >= 80) {
    return { source: candidates[0].source, html: candidates[0].html };
  }
  return { source: 'body', html: working };
}

function absolutizeUrl(href, baseUrl) {
  const value = String(href || '').trim();
  if (!value || value.startsWith('#') || /^javascript:/i.test(value) || /^data:/i.test(value)) return '';
  if (!baseUrl) return value;
  try {
    return new URL(value, baseUrl).toString();
  } catch {
    return value;
  }
}

function htmlToMarkdown(fragmentHtml, { baseUrl } = {}) {
  let s = stripNoiseBlocks(fragmentHtml);

  // Preserve fenced code blocks before stripping other whitespace/tags.
  const codeBlocks = [];
  s = s.replace(/<pre\b[^>]*>\s*(?:<code\b([^>]*)>)?([\s\S]*?)(?:<\/code>)?\s*<\/pre>/gi, (_all, codeAttrs = '', body = '') => {
    const langMatch = String(codeAttrs).match(/language-([a-z0-9_+-]+)/i);
    const lang = langMatch ? langMatch[1] : '';
    const decoded = decodeHtmlEntities(stripTags(body)).replace(/\r\n/g, '\n').replace(/\n+$/, '');
    const token = `\u0000CODEBLOCK_${codeBlocks.length}\u0000`;
    codeBlocks.push(`\n\n\`\`\`${lang}\n${decoded}\n\`\`\`\n\n`);
    return token;
  });

  // Inline code.
  s = s.replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, (_all, inner) => {
    const clean = decodeHtmlEntities(stripTags(inner)).replace(/\s+/g, ' ').trim();
    return clean ? `\`${clean}\`` : '';
  });

  // Headings h1..h6.
  s = s.replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_all, level, inner) => {
    const text = decodeHtmlEntities(stripTags(inner)).replace(/\s+/g, ' ').trim();
    return text ? `\n\n${'#'.repeat(Number(level))} ${text}\n\n` : '';
  });

  // Links.
  s = s.replace(/<a\b[^>]*href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))[^>]*>([\s\S]*?)<\/a>/gi, (_all, h1, h2, h3, inner) => {
    const href = absolutizeUrl(decodeHtmlEntities(h1 ?? h2 ?? h3 ?? ''), baseUrl);
    const label = decodeHtmlEntities(stripTags(inner)).replace(/\s+/g, ' ').trim();
    if (!label) return href ? `<${href}>` : '';
    if (!href) return label;
    return `[${label}](${href})`;
  });

  // Images.
  s = s.replace(/<img\b[^>]*>/gi, (tag) => {
    const srcM = tag.match(/(?:data-src|src)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
    const altM = tag.match(/alt\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
    const src = absolutizeUrl(decodeHtmlEntities(srcM ? (srcM[1] ?? srcM[2] ?? srcM[3] ?? '') : ''), baseUrl);
    const alt = decodeHtmlEntities(altM ? (altM[1] ?? altM[2] ?? altM[3] ?? '') : '').trim();
    return src ? `![${alt}](${src})` : '';
  });

  // Strong & emphasis.
  s = s.replace(/<(strong|b)\b[^>]*>([\s\S]*?)<\/\1>/gi, (_all, _t, inner) => {
    const t = inner.trim();
    return t ? `**${t}**` : '';
  });
  s = s.replace(/<(em|i)\b[^>]*>([\s\S]*?)<\/\1>/gi, (_all, _t, inner) => {
    const t = inner.trim();
    return t ? `*${t}*` : '';
  });

  // Blockquotes.
  s = s.replace(/<blockquote\b[^>]*>([\s\S]*?)<\/blockquote>/gi, (_all, inner) => {
    const clean = decodeHtmlEntities(stripTags(inner.replace(/<br\s*\/?>/gi, '\n'))).trim();
    if (!clean) return '';
    return '\n\n' + clean.split(/\r?\n/).map((line) => `> ${line.trim()}`).join('\n') + '\n\n';
  });

  // List items.
  s = s.replace(/<li\b[^>]*>([\s\S]*?)<\/li>/gi, (_all, inner) => {
    const text = decodeHtmlEntities(stripTags(inner)).replace(/\s+/g, ' ').trim();
    return text ? `\n- ${text}` : '';
  });

  // Simple table rows.
  s = s.replace(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi, (_all, row) => {
    const cells = [];
    const cellRe = /<(th|td)\b[^>]*>([\s\S]*?)<\/\1>/gi;
    let cm;
    while ((cm = cellRe.exec(row)) !== null) {
      cells.push(decodeHtmlEntities(stripTags(cm[2])).replace(/\s+/g, ' ').trim());
    }
    return cells.length ? `\n| ${cells.join(' | ')} |` : '';
  });

  // Line breaks & blocks.
  s = s.replace(/<br\s*\/?>/gi, '\n');
  s = s.replace(/<\/(p|div|section|article|tr|ul|ol|table|figure|figcaption)>/gi, '\n\n');

  // Remove remaining HTML tags and decode entities.
  s = decodeHtmlEntities(stripTags(s));

  // Restore code blocks.
  s = s.replace(/\u0000CODEBLOCK_(\d+)\u0000/g, (_all, idx) => codeBlocks[Number(idx)] || '');

  // Normalize whitespace and blank lines.
  return s
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function extractArticleFromHtml(rawHtml, { url } = {}) {
  const meta = extractMetadata(rawHtml);
  const picked = extractMainHtml(rawHtml);
  const markdown = htmlToMarkdown(picked.html, { baseUrl: url });
  return {
    title: meta.title,
    author: meta.author,
    published_at: meta.published_at,
    description: meta.description,
    source: picked.source,
    markdown,
    html: picked.html,
  };
}

/**
 * Build a self-contained read-only expression for CDP `evalChecked` / `page.evaluate`.
 * Mirrors OpenCLI's in-page extraction heuristics without mutating the live DOM.
 */
function buildPageExtractExpression({ maxHtmlChars = 500000 } = {}) {
  const cap = Math.max(10000, Math.min(2000000, Number(maxHtmlChars) || 500000));
  return `(() => {
    const ct = String(document.contentType || '');
    const url = String(location.href || '');
    const meta = (attr, val) => {
      const el = document.querySelector('meta[' + attr + '="' + val + '"]');
      return el ? String(el.getAttribute('content') || '').trim() : '';
    };
    const title = meta('property', 'og:title') || String(document.title || '').trim() || (document.querySelector('h1')?.textContent || '').trim();
    const author = meta('name', 'author') || meta('property', 'article:author') || meta('name', 'twitter:creator');
    const publishedAt = meta('property', 'article:published_time') || meta('name', 'date') || (document.querySelector('time[datetime]')?.getAttribute('datetime') || '');
    if (ct && ct !== 'text/html' && ct !== 'application/xhtml+xml') {
      const text = document.body ? String(document.body.textContent || '') : '';
      return { url, title, author, publishedAt, source: 'raw-text', html: '', text: text.slice(0, ${cap}) };
    }
    const candidates = ['article', 'main', '[role="main"]', '#main-content', '#content', '.content'];
    let picked = null;
    let source = 'body';
    for (const sel of candidates) {
      const els = Array.from(document.querySelectorAll(sel));
      if (!els.length) continue;
      els.sort((a, b) => (b.textContent || '').length - (a.textContent || '').length);
      if (((els[0].textContent || '').trim()).length >= 80) {
        picked = els[0];
        source = sel;
        break;
      }
    }
    const root = (picked || document.body || document.documentElement).cloneNode(true);
    root.querySelectorAll?.('script,style,noscript,nav,header,footer,aside,.cookie-banner,.advertisement').forEach((n) => n.remove());
    return {
      url,
      title,
      author,
      publishedAt,
      source,
      html: String(root.innerHTML || '').slice(0, ${cap}),
      text: String(root.innerText || root.textContent || '').trim().slice(0, ${cap}),
    };
  })()`;
}

module.exports = {
  decodeHtmlEntities,
  stripTags,
  extractMetadata,
  extractMainHtml,
  htmlToMarkdown,
  extractArticleFromHtml,
  buildPageExtractExpression,
};
