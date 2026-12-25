'use strict';

/**
 * Zero-dependency HTML article extraction and high-fidelity HTML-to-Markdown
 * conversion optimized for technical blogs, Zhihu, WeChat MP, Juejin, CSDN,
 * CNBlogs, Sspai, and general Chinese/English documentation.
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
  ensp: ' ',
  emsp: ' ',
  thinsp: ' ',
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
  bull: '•',
  rarr: '→',
  larr: '←',
  times: '×',
  divide: '÷',
  minus: '−',
  le: '≤',
  ge: '≥',
  ne: '≠',
};

const CONTENT_CONTAINERS = [
  { source: 'zhihu-article', openRe: /<(?:div|section)\b(?:[^>"']|"[^"]*"|'[^']*')*\bclass\s*=\s*["'][^"']*\bPost-RichTextContainer\b[^"']*["'](?:[^>"']|"[^"]*"|'[^']*')*>/gi, weight: 1.35 },
  { source: 'zhihu-answer', openRe: /<(?:div|section)\b(?:[^>"']|"[^"]*"|'[^']*')*\bclass\s*=\s*["'][^"']*\bRichContent-inner\b[^"']*["'](?:[^>"']|"[^"]*"|'[^']*')*>/gi, weight: 1.3 },
  { source: 'wechat-mp', openRe: /<div\b(?:[^>"']|"[^"]*"|'[^']*')*\bid\s*=\s*["']js_content["'](?:[^>"']|"[^"]*"|'[^']*')*>/gi, weight: 1.35 },
  { source: 'cnblogs', openRe: /<div\b(?:[^>"']|"[^"]*"|'[^']*')*\bid\s*=\s*["']cnblogs_post_body["'](?:[^>"']|"[^"]*"|'[^']*')*>/gi, weight: 1.3 },
  { source: 'csdn', openRe: /<div\b(?:[^>"']|"[^"]*"|'[^']*')*\bid\s*=\s*["'](?:content_views|article_content)["'](?:[^>"']|"[^"]*"|'[^']*')*>/gi, weight: 1.25 },
  { source: 'markdown-body', openRe: /<(?:article|div|section)\b(?:[^>"']|"[^"]*"|'[^']*')*\bclass\s*=\s*["'][^"']*\b(?:markdown-body|article-viewer|article-body|post-content|entry-content|article-content|prose)\b[^"']*["'](?:[^>"']|"[^"]*"|'[^']*')*>/gi, weight: 1.2 },
];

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

function stripTags(html) {
  return String(html || '').replace(/<[^>]+>/g, '');
}

/**
 * Recover real lazy-loaded <img> tags inside <noscript> blocks (common on
 * Zhihu, WeChat MP, and Medium) before dropping non-image <noscript> tags.
 */
const IMG_TAG_RE = /<img\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi;

function rescueNoscriptImages(html) {
  return String(html || '').replace(/<noscript\b[^>]*>([\s\S]*?)<\/noscript>/gi, (_all, inner) => {
    const imgs = String(inner || '').match(IMG_TAG_RE);
    if (!imgs || !imgs.length) return '';
    return imgs.join('\n');
  });
}

/**
 * Extract the inner HTML of every balanced element matching `openTagRe`.
 * Handles arbitrary nested same-tag elements (essential for Zhihu, WeChat MP,
 * CNBlogs, CSDN, and Juejin containers that contain inner <div>/<section> tags).
 */
function findBalancedElements(html, openTagRe) {
  const src = String(html || '');
  const results = [];
  openTagRe.lastIndex = 0;
  let m;
  while ((m = openTagRe.exec(src)) !== null) {
    const startIdx = m.index;
    const tagMatch = m[0].match(/^<([a-z0-9]+)/i);
    if (!tagMatch) continue;
    const tagName = tagMatch[1].toLowerCase();
    const innerStart = startIdx + m[0].length;
    const tokenRe = new RegExp(`<(\\/?)${tagName}\\b(?:[^>"']|"[^"]*"|'[^']*')*>`, 'gi');
    tokenRe.lastIndex = innerStart;
    let depth = 1;
    let tok;
    let innerEnd = -1;
    let endIdx = -1;
    while ((tok = tokenRe.exec(src)) !== null) {
      if (tok[0].endsWith('/>')) continue;
      if (tok[1] === '/') {
        depth -= 1;
        if (depth === 0) {
          innerEnd = tok.index;
          endIdx = tok.index + tok[0].length;
          break;
        }
      } else {
        depth += 1;
      }
    }
    if (innerEnd !== -1) {
      results.push({ start: startIdx, end: endIdx, inner: src.slice(innerStart, innerEnd) });
      // Advance openTagRe carefully so nested matching elements are still considered only if needed.
      openTagRe.lastIndex = Math.max(innerStart, openTagRe.lastIndex);
    }
  }
  return results;
}

function stripBalancedTagByClass(html, classPattern) {
  const src = String(html || '');
  const openRe = new RegExp(`<(div|span|ul|ol|button|section)\\b(?:[^>"']|"[^"]*"|'[^']*')*\\bclass\\s*=\\s*["'][^"']*(?:${classPattern})[^"']*["'](?:[^>"']|"[^"]*"|'[^']*')*>`, 'gi');
  const spans = findBalancedElements(src, openRe);
  if (!spans.length) return src;
  // Merge overlapping spans and slice out cleanly.
  spans.sort((a, b) => a.start - b.start);
  const merged = [spans[0]];
  for (let i = 1; i < spans.length; i++) {
    const prev = merged[merged.length - 1];
    if (spans[i].start <= prev.end) {
      prev.end = Math.max(prev.end, spans[i].end);
    } else {
      merged.push(spans[i]);
    }
  }
  let out = '';
  let cursor = 0;
  for (const sp of merged) {
    out += src.slice(cursor, sp.start);
    cursor = sp.end;
  }
  return out + src.slice(cursor);
}

function stripNoiseBlocks(html) {
  const rescued = rescueNoscriptImages(html);
  const cleaned = rescued
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|svg|canvas|template|iframe)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<(nav|header|footer|aside)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<button\b[^>]*>[\s\S]*?<\/button>/gi, '');
  return stripBalancedTagByClass(
    cleaned,
    '\\b(?:code-block-extension-header|hljs-ln-numbers|pre-numbering|copy-code-btn|toolbar-item|RichContent-actions|ContentItem-actions|Post-SideActions|Reward|related-posts|comment-list|cookie-banner|advertisement)\\b',
  );
}

function getAttr(tagHtml, ...names) {
  const tag = String(tagHtml || '');
  for (const name of names) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`(?<![\\w-])${escaped}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i');
    const m = tag.match(re);
    if (m) {
      const val = decodeHtmlEntities(m[1] ?? m[2] ?? m[3] ?? '').trim();
      if (val) return val;
    }
  }
  return '';
}

function extractMetaContent(html, attrName, attrValue) {
  const re = new RegExp(`<meta\\b[^>]*${attrName}\\s*=\\s*["']${attrValue}["'][^>]*>`, 'i');
  const m = String(html || '').match(re);
  if (!m) return null;
  const val = getAttr(m[0], 'content');
  return val || null;
}

function extractMetadata(html) {
  const src = String(html || '');
  const titleMatch = src.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  const h1Match = src.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i);
  const ogTitle = extractMetaContent(src, 'property', 'og:title');
  const wechatTitle = (() => {
    const m = src.match(/<h1\b[^>]*id\s*=\s*["']activity-name["'][^>]*>([\s\S]*?)<\/h1>/i);
    return m ? decodeHtmlEntities(stripTags(m[1])).replace(/\s+/g, ' ').trim() : '';
  })();
  const zhihuTitle = (() => {
    const m = src.match(/<h1\b[^>]*class\s*=\s*["'][^"']*\b(?:Post-Title|QuestionHeader-title)\b[^"']*["'][^>]*>([\s\S]*?)<\/h1>/i);
    return m ? decodeHtmlEntities(stripTags(m[1])).replace(/\s+/g, ' ').trim() : '';
  })();
  const rawTitle = ogTitle
    || wechatTitle
    || zhihuTitle
    || (titleMatch ? decodeHtmlEntities(stripTags(titleMatch[1])).replace(/\s+/g, ' ').trim() : '')
    || (h1Match ? decodeHtmlEntities(stripTags(h1Match[1])).replace(/\s+/g, ' ').trim() : '');
  const wechatAuthor = (() => {
    const m = src.match(/<a\b[^>]*id\s*=\s*["']js_name["'][^>]*>([\s\S]*?)<\/a>/i);
    return m ? decodeHtmlEntities(stripTags(m[1])).replace(/\s+/g, ' ').trim() : null;
  })();
  const author = extractMetaContent(src, 'name', 'author')
    || extractMetaContent(src, 'property', 'article:author')
    || extractMetaContent(src, 'name', 'twitter:creator')
    || wechatAuthor;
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

function scoreContentBlock(html, weight = 1) {
  const plain = stripTags(html).replace(/\s+/g, ' ').trim();
  const len = plain.length;
  if (len === 0) return 0;
  // Slightly boost CJK prose density (Chinese articles encode more info per char than English).
  const cjkCount = (plain.match(/[\u4e00-\u9fff]/g) || []).length;
  const effectiveLen = len + cjkCount * 0.6;
  const linkTextLen = [...String(html || '').matchAll(/<a\b[^>]*>([\s\S]*?)<\/a>/gi)]
    .reduce((acc, m) => acc + stripTags(m[1]).replace(/\s+/g, ' ').trim().length, 0);
  const linkRatio = Math.min(0.85, linkTextLen / Math.max(1, len));
  return effectiveLen * weight * (1 - linkRatio * 0.65);
}

function extractMainHtml(rawHtml) {
  const src = String(rawHtml || '');
  const bodyMatch = src.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i);
  const working = stripNoiseBlocks(bodyMatch ? bodyMatch[1] : src);

  const candidates = [];
  const pushBalanced = (source, openRe, weight) => {
    for (const el of findBalancedElements(working, openRe)) {
      candidates.push({ source, html: el.inner, score: scoreContentBlock(el.inner, weight) });
    }
  };

  pushBalanced('article', /<article\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi, 1.25);
  pushBalanced('main', /<main\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi, 1.1);
  pushBalanced('role-main', /<(?:div|section)\b(?:[^>"']|"[^"]*"|'[^']*')*\brole\s*=\s*["']main["'](?:[^>"']|"[^"]*"|'[^']*')*>/gi, 1.0);
  for (const spec of CONTENT_CONTAINERS) {
    pushBalanced(spec.source, spec.openRe, spec.weight);
  }

  candidates.sort((a, b) => b.score - a.score);
  if (candidates.length && candidates[0].score >= 60) {
    return { source: candidates[0].source, html: candidates[0].html };
  }
  return { source: 'body', html: working };
}

function unwrapRedirectLink(href) {
  const value = String(href || '').trim();
  if (!value) return '';
  try {
    const parsed = new URL(value.startsWith('//') ? `https:${value}` : value);
    const host = parsed.hostname.toLowerCase();
    if (host === 'link.zhihu.com' || host === 'link.juejin.cn' || host === 'link.csdn.net') {
      const target = parsed.searchParams.get('target');
      if (target && /^https?:\/\//i.test(target)) {
        return target;
      }
    }
  } catch {
    return value;
  }
  return value;
}

function absolutizeUrl(href, baseUrl) {
  const value = String(href || '').trim();
  if (!value || value.startsWith('#') || /^javascript:/i.test(value) || /^data:/i.test(value)) return '';
  let resolved = value;
  if (value.startsWith('//')) {
    const proto = baseUrl && /^http:/i.test(baseUrl) ? 'http:' : 'https:';
    resolved = `${proto}${value}`;
  } else if (baseUrl) {
    try {
      resolved = new URL(value, baseUrl).toString();
    } catch {
      resolved = value;
    }
  }
  return unwrapRedirectLink(resolved);
}

function detectCodeLanguage(preAttrs = '', codeAttrs = '') {
  const combined = `${codeAttrs} ${preAttrs}`;
  const dataLang = combined.match(/\bdata-(?:lang|language)\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/i);
  if (dataLang) {
    const raw = (dataLang[1] ?? dataLang[2] ?? dataLang[3] ?? '').trim().toLowerCase();
    if (/^[a-z0-9_+#.-]+$/.test(raw)) return raw;
  }
  const classLang = combined.match(/(?:language|lang|highlight-source|brush)\s*[-:]\s*([a-z0-9_+#.-]+)/i);
  if (classLang) return classLang[1].toLowerCase();
  return '';
}

function buildCodeFence(body) {
  const runs = String(body || '').match(/`{3,}/g) || [];
  const maxLen = runs.reduce((m, r) => Math.max(m, r.length), 2);
  return '`'.repeat(Math.max(3, maxLen + 1));
}

function pickImageSource(imgTag) {
  // Prefer lazy-load attributes used by Zhihu, WeChat MP, Juejin, and CSDN before placeholder src.
  const srcset = getAttr(imgTag, 'data-srcset');
  const firstSrcset = srcset ? srcset.split(',')[0].trim().split(/\s+/)[0] : '';
  const candidates = [
    getAttr(imgTag, 'data-actualsrc'),
    getAttr(imgTag, 'data-original'),
    getAttr(imgTag, 'data-src'),
    getAttr(imgTag, 'data-lazy-src'),
    firstSrcset,
    getAttr(imgTag, 'src'),
  ];
  for (const c of candidates) {
    if (c && !/^data:/i.test(c) && !/^javascript:/i.test(c)) {
      return c;
    }
  }
  return '';
}

function formatImageTag(imgTag, { baseUrl, fallbackAlt = '' } = {}) {
  const rawSrc = pickImageSource(imgTag);
  const src = absolutizeUrl(rawSrc, baseUrl);
  if (!src) return '';
  const alt = (getAttr(imgTag, 'alt') || fallbackAlt || '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\[/g, '\\[')
    .replace(/\]/g, '\\]')
    .trim();
  const title = getAttr(imgTag, 'title').replace(/"/g, '\\"').trim();
  return title ? `![${alt}](${src} "${title}")` : `![${alt}](${src})`;
}

function convertInlineFragment(html, baseUrl) {
  let inner = String(html || '');
  inner = inner.replace(/<br\s*\/?>/gi, ' ');
  inner = inner.replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, (_a, c) => {
    const clean = decodeHtmlEntities(stripTags(c)).replace(/\s+/g, ' ').trim();
    return clean ? `\`${clean}\`` : '';
  });
  inner = inner.replace(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi, (_a, attrs, labelHtml) => {
    const href = absolutizeUrl(getAttr(attrs, 'href'), baseUrl);
    const label = decodeHtmlEntities(stripTags(labelHtml)).replace(/\s+/g, ' ').trim();
    if (!label) return href ? `<${href}>` : '';
    if (!href) return label;
    return `[${label}](${href})`;
  });
  inner = inner.replace(IMG_TAG_RE, (tag) => formatImageTag(tag, { baseUrl }));
  inner = inner.replace(/<(strong|b)\b[^>]*>([\s\S]*?)<\/\1>/gi, (_a, _t, b) => {
    const clean = b.trim();
    return clean ? `**${clean}**` : '';
  });
  inner = inner.replace(/<(em|i)\b[^>]*>([\s\S]*?)<\/\1>/gi, (_a, _t, b) => {
    const clean = b.trim();
    return clean ? `*${clean}*` : '';
  });
  inner = inner.replace(/<(del|s)\b[^>]*>([\s\S]*?)<\/\1>/gi, (_a, _t, b) => {
    const clean = b.trim();
    return clean ? `~~${clean}~~` : '';
  });
  return decodeHtmlEntities(stripTags(inner)).replace(/\s+/g, ' ').trim();
}

function convertTableToGfm(tableHtml, baseUrl) {
  const rows = [];
  const trRe = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi;
  let trMatch;
  while ((trMatch = trRe.exec(tableHtml)) !== null) {
    const cells = [];
    let isHeaderRow = false;
    const cellRe = /<(th|td)\b[^>]*>([\s\S]*?)<\/\1>/gi;
    let cellMatch;
    while ((cellMatch = cellRe.exec(trMatch[1])) !== null) {
      if (cellMatch[1].toLowerCase() === 'th') isHeaderRow = true;
      const cellText = convertInlineFragment(
        cellMatch[2].replace(/<br\s*\/?>/gi, ' / '),
        baseUrl,
      ).replace(/\|/g, '\\|');
      cells.push(cellText);
    }
    if (cells.length) rows.push({ isHeaderRow, cells });
  }
  if (!rows.length) return '';
  const colCount = rows.reduce((max, r) => Math.max(max, r.cells.length), 0);
  const padRow = (cells) => {
    const padded = cells.slice();
    while (padded.length < colCount) padded.push('');
    return `| ${padded.join(' | ')} |`;
  };
  const sep = `| ${Array(colCount).fill('---').join(' | ')} |`;
  const lines = [padRow(rows[0].cells), sep];
  for (let i = 1; i < rows.length; i++) {
    lines.push(padRow(rows[i].cells));
  }
  return `\n\n${lines.join('\n')}\n\n`;
}

function convertLists(html, baseUrl) {
  // Handle inner lists before outer lists (bottom-up regex passes).
  let s = String(html || '');
  const listRe = /<(ul|ol)\b[^>]*>((?:(?!<(?:ul|ol)\b)[\s\S])*?)<\/\1>/gi;
  let guard = 0;
  while (guard++ < 12 && /<(ul|ol)\b/i.test(s)) {
    const next = s.replace(listRe, (_all, tag, inner) => {
      const ordered = tag.toLowerCase() === 'ol';
      const items = [];
      let idx = 1;
      const liRe = /<li\b[^>]*>([\s\S]*?)<\/li>/gi;
      let m;
      while ((m = liRe.exec(inner)) !== null) {
        const marker = ordered ? `${idx++}.` : '-';
        const body = convertInlineFragment(m[1], baseUrl).replace(/\n/g, '\n  ');
        if (body) items.push(`${marker} ${body}`);
      }
      return items.length ? `\n\n${items.join('\n')}\n\n` : '';
    });
    if (next === s) break;
    s = next;
  }
  // Fallback for orphaned <li> without surrounding <ul>/<ol>.
  s = s.replace(/<li\b[^>]*>([\s\S]*?)<\/li>/gi, (_all, inner) => {
    const text = convertInlineFragment(inner, baseUrl);
    return text ? `\n- ${text}` : '';
  });
  return s;
}

function htmlToMarkdown(fragmentHtml, { baseUrl } = {}) {
  let s = stripNoiseBlocks(fragmentHtml);

  // Preserve fenced code blocks before stripping other whitespace/tags.
  const codeBlocks = [];
  s = s.replace(/<pre\b([^>]*)>\s*(?:<code\b([^>]*)>)?([\s\S]*?)(?:<\/code>)?\s*<\/pre>/gi, (_all, preAttrs = '', codeAttrs = '', body = '') => {
    const lang = detectCodeLanguage(preAttrs, codeAttrs);
    // Strip embedded line-number spans/divs inside <pre> (e.g. Prism / highlight.js).
    const strippedBody = String(body)
      .replace(/<(?:span|div)\b[^>]*class\s*=\s*["'][^"']*\b(?:hljs-ln-n|line-number|ln-num)\b[^"']*["'][^>]*>[\s\S]*?<\/(?:span|div)>/gi, '')
      .replace(/<br\s*\/?>/gi, '\n');
    const decoded = decodeHtmlEntities(stripTags(strippedBody)).replace(/\r\n/g, '\n').replace(/\n+$/, '');
    const fence = buildCodeFence(decoded);
    const token = `\u0000CODEBLOCK_${codeBlocks.length}\u0000`;
    codeBlocks.push(`\n\n${fence}${lang}\n${decoded}\n${fence}\n\n`);
    return token;
  });

  // Preserve Markdown tables via placeholder tokens so inline rules don't corrupt pipes/separators.
  const tables = [];
  s = s.replace(/<table\b[^>]*>([\s\S]*?)<\/table>/gi, (tableHtml) => {
    const md = convertTableToGfm(tableHtml, baseUrl);
    if (!md) return '';
    const token = `\u0000TABLE_${tables.length}\u0000`;
    tables.push(md);
    return token;
  });

  // Figures with optional figcaption -> use caption as alt fallback if img alt is empty.
  s = s.replace(/<figure\b[^>]*>([\s\S]*?)<\/figure>/gi, (_all, inner) => {
    const capMatch = inner.match(/<figcaption\b[^>]*>([\s\S]*?)<\/figcaption>/i);
    const caption = capMatch ? decodeHtmlEntities(stripTags(capMatch[1])).replace(/\s+/g, ' ').trim() : '';
    const imgMatch = inner.match(/<img\b(?:[^>"']|"[^"]*"|'[^']*')*>/i);
    if (!imgMatch) {
      return caption ? `\n\n*${caption}*\n\n` : '';
    }
    const imgMd = formatImageTag(imgMatch[0], { baseUrl, fallbackAlt: caption });
    if (!imgMd) return '';
    const hasOwnAlt = Boolean(getAttr(imgMatch[0], 'alt'));
    return hasOwnAlt && caption ? `\n\n${imgMd}\n*${caption}*\n\n` : `\n\n${imgMd}\n\n`;
  });

  // Headings h1..h6 (strip trailing anchor glyphs like # / ¶ from docs sites).
  s = s.replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_all, level, inner) => {
    const withoutAnchors = String(inner || '').replace(/<a\b[^>]*class\s*=\s*["'][^"']*\b(?:headerlink|anchor|header-anchor)\b[^"']*["'][^>]*>[\s\S]*?<\/a>/gi, '');
    const text = decodeHtmlEntities(stripTags(withoutAnchors)).replace(/\s+/g, ' ').replace(/\s*[#¶]+$/, '').trim();
    return text ? `\n\n${'#'.repeat(Number(level))} ${text}\n\n` : '';
  });

  // Horizontal rules.
  s = s.replace(/<hr\b[^>]*\/?>/gi, '\n\n---\n\n');

  // Blockquotes.
  s = s.replace(/<blockquote\b[^>]*>([\s\S]*?)<\/blockquote>/gi, (_all, inner) => {
    const clean = decodeHtmlEntities(stripTags(inner.replace(/<br\s*\/?>/gi, '\n').replace(/<\/p>/gi, '\n'))).trim();
    if (!clean) return '';
    return '\n\n' + clean.split(/\r?\n/).map((line) => `> ${line.trim()}`).join('\n') + '\n\n';
  });

  // Ordered and unordered lists.
  s = convertLists(s, baseUrl);

  // Inline code.
  s = s.replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, (_all, inner) => {
    const clean = decodeHtmlEntities(stripTags(inner)).replace(/\s+/g, ' ').trim();
    if (!clean) return '';
    const delim = clean.includes('`') ? '``' : '`';
    return `${delim}${clean}${delim}`;
  });

  // Links (unwrapping Zhihu / Juejin / CSDN redirect wrappers).
  s = s.replace(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi, (_all, attrs, inner) => {
    const href = absolutizeUrl(getAttr(attrs, 'href'), baseUrl);
    const label = decodeHtmlEntities(stripTags(inner)).replace(/\s+/g, ' ').trim();
    if (!label) return href ? `<${href}>` : '';
    if (!href) return label;
    return `[${label}](${href})`;
  });

  // Remaining images.
  s = s.replace(IMG_TAG_RE, (tag) => formatImageTag(tag, { baseUrl }));

  // Strong, emphasis, strikethrough.
  s = s.replace(/<(strong|b)\b[^>]*>([\s\S]*?)<\/\1>/gi, (_all, _t, inner) => {
    const t = inner.trim();
    return t ? `**${t}**` : '';
  });
  s = s.replace(/<(em|i)\b[^>]*>([\s\S]*?)<\/\1>/gi, (_all, _t, inner) => {
    const t = inner.trim();
    return t ? `*${t}*` : '';
  });
  s = s.replace(/<(del|s)\b[^>]*>([\s\S]*?)<\/\1>/gi, (_all, _t, inner) => {
    const t = inner.trim();
    return t ? `~~${t}~~` : '';
  });

  // Line breaks & blocks.
  s = s.replace(/<br\s*\/?>/gi, '\n');
  s = s.replace(/<\/(p|div|section|article|tr|ul|ol|table|figure|figcaption)>/gi, '\n\n');

  // Remove remaining HTML tags and decode entities.
  s = decodeHtmlEntities(stripTags(s));

  // Restore tables & code blocks.
  s = s.replace(/\u0000TABLE_(\d+)\u0000/g, (_all, idx) => tables[Number(idx)] || '');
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
 * Mirrors OpenCLI's in-page extraction heuristics plus Chinese tech-blog selectors
 * and lazy-image attribute normalization without mutating the live DOM.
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
    const title = meta('property', 'og:title')
      || (document.querySelector('#activity-name, .Post-Title, .QuestionHeader-title')?.textContent || '').trim()
      || String(document.title || '').trim()
      || (document.querySelector('h1')?.textContent || '').trim();
    const author = meta('name', 'author')
      || meta('property', 'article:author')
      || meta('name', 'twitter:creator')
      || (document.querySelector('#js_name')?.textContent || '').trim();
    const publishedAt = meta('property', 'article:published_time')
      || meta('name', 'date')
      || (document.querySelector('time[datetime]')?.getAttribute('datetime') || '');
    if (ct && ct !== 'text/html' && ct !== 'application/xhtml+xml') {
      const text = document.body ? String(document.body.textContent || '') : '';
      return { url, title, author, publishedAt, source: 'raw-text', html: '', text: text.slice(0, ${cap}) };
    }
    const candidates = [
      '.Post-RichTextContainer',
      '.RichContent-inner',
      '#js_content',
      '#cnblogs_post_body',
      '#content_views',
      '#article_content',
      'article',
      '.markdown-body',
      '.article-viewer',
      '.article-body',
      'main',
      '[role="main"]',
      '#main-content',
      '#content',
      '.post-content',
      '.entry-content',
      '.content',
    ];
    let picked = null;
    let source = 'body';
    for (const sel of candidates) {
      const els = Array.from(document.querySelectorAll(sel));
      if (!els.length) continue;
      els.sort((a, b) => (b.textContent || '').length - (a.textContent || '').length);
      if (((els[0].textContent || '').trim()).length >= 60) {
        picked = els[0];
        source = sel;
        break;
      }
    }
    const root = (picked || document.body || document.documentElement).cloneNode(true);
    root.querySelectorAll?.('script,style,nav,header,footer,aside,button,.cookie-banner,.advertisement,.code-block-extension-header,.hljs-ln-numbers,.pre-numbering,.copy-code-btn,.RichContent-actions,.ContentItem-actions,.related-posts,.comment-list').forEach((n) => n.remove());
    root.querySelectorAll?.('img').forEach((img) => {
      const real = img.getAttribute('data-actualsrc')
        || img.getAttribute('data-original')
        || img.getAttribute('data-src')
        || img.getAttribute('data-lazy-src');
      if (real && !/^data:/i.test(real)) img.setAttribute('src', real);
    });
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
  unwrapRedirectLink,
  extractMetadata,
  extractMainHtml,
  htmlToMarkdown,
  extractArticleFromHtml,
  buildPageExtractExpression,
};
