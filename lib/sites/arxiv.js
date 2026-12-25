'use strict';

/**
 * Shared arXiv Atom API parser and query helpers.
 *
 * Adapted from OpenCLI (`clis/arxiv/utils.js`, Apache-2.0 License,
 * https://github.com/jackwener/OpenCLI).
 *
 * Zero external dependencies — parses official `export.arxiv.org/api/query`
 * Atom XML responses cleanly for both `docs/arxiv` and `intel`.
 */

const { decodeHtmlEntities } = require('./html');
const { ERROR_CODES, makeItem, siteFail } = require('./errors');

const ARXIV_API_BASE = 'https://export.arxiv.org/api/query';
const ARXIV_CATEGORY_RE = /^[a-z]+(?:-[a-z]+)*(?:\.[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*)?$/;
const ARXIV_ID_RE = /^(?:\d{4}\.\d{4,5}|[a-z][\w.-]*\/\d{7})(?:v[1-9]\d*)?$/i;
const DAY_MS = 86400000;

function extractTag(xml, tag) {
  const escaped = tag.replace(':', '\\:');
  const m = String(xml || '').match(new RegExp(`<${escaped}\\b[^>]*>([\\s\\S]*?)<\\/${escaped}>`, 'i'));
  return m ? m[1].trim() : '';
}

function extractAllTags(xml, tag) {
  const escaped = tag.replace(':', '\\:');
  const re = new RegExp(`<${escaped}\\b[^>]*>([\\s\\S]*?)<\\/${escaped}>`, 'gi');
  const out = [];
  let m;
  while ((m = re.exec(String(xml || ''))) !== null) {
    out.push(m[1].trim());
  }
  return out;
}

function extractAttr(xml, tag, attr) {
  const escaped = tag.replace(':', '\\:');
  const m = String(xml || '').match(new RegExp(`<${escaped}\\b[^>]*?\\b${attr}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i'));
  return m ? decodeHtmlEntities(m[1] ?? m[2] ?? '').trim() : '';
}

function extractAllAttrs(xml, tag, attr) {
  const escaped = tag.replace(':', '\\:');
  const re = new RegExp(`<${escaped}\\b[^>]*?\\b${attr}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'gi');
  const out = [];
  let m;
  while ((m = re.exec(String(xml || ''))) !== null) {
    const val = decodeHtmlEntities(m[1] ?? m[2] ?? '').trim();
    if (val) out.push(val);
  }
  return out;
}

function collapseWs(text) {
  return decodeHtmlEntities(String(text || '').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1'))
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeArxivCategory(value) {
  const cat = String(value || '').trim();
  if (!ARXIV_CATEGORY_RE.test(cat)) {
    throw siteFail(
      ERROR_CODES.BAD_INPUT,
      `Invalid arXiv category "${value}". Examples: cs.AI, cs.CL, cs.LG, cs.RO, eess.SY`,
    );
  }
  return cat;
}

function parseArxivCategories(raw) {
  if (!raw) return [];
  const list = Array.isArray(raw) ? raw : String(raw).split(',');
  return [...new Set(list.map((c) => c.trim()).filter(Boolean).map(normalizeArxivCategory))];
}

function normalizeArxivId(value) {
  const id = String(value || '').trim().replace(/V(\d+)$/, 'v$1');
  if (!ARXIV_ID_RE.test(id)) {
    throw siteFail(
      ERROR_CODES.BAD_INPUT,
      `Invalid arXiv ID "${value}". Examples: 1706.03762, 2401.01234v2, cs/0701001`,
    );
  }
  return id;
}

function toArxivStamp(ms, endOfDay) {
  const day = new Date(ms).toISOString().slice(0, 10).replace(/-/g, '');
  return `${day}${endOfDay ? '2359' : '0000'}`;
}

function buildSubmittedDateRange(days, nowMs = Date.now()) {
  const n = Number(days);
  if (!Number.isInteger(n) || n <= 0 || n > 365) {
    throw siteFail(ERROR_CODES.BAD_INPUT, `days must be an integer between 1 and 365 (got ${days})`);
  }
  const todayMs = Date.parse(`${new Date(nowMs).toISOString().slice(0, 10)}T00:00:00Z`);
  const fromMs = todayMs - (n - 1) * DAY_MS;
  const fromDate = new Date(fromMs).toISOString().slice(0, 10);
  const toDate = new Date(todayMs).toISOString().slice(0, 10);
  return {
    fromDate,
    toDate,
    rangeClause: `submittedDate:[${toArxivStamp(fromMs, false)} TO ${toArxivStamp(todayMs, true)}]`,
  };
}

function buildSearchQuery({ query = '', categories = [], days = null, nowMs = Date.now() } = {}) {
  const clauses = [];
  const cleanQuery = String(query || '').trim();
  if (cleanQuery) {
    clauses.push(`all:${cleanQuery}`);
  }
  const cats = parseArxivCategories(categories);
  if (cats.length === 1) {
    clauses.push(`cat:${cats[0]}`);
  } else if (cats.length > 1) {
    clauses.push(`(${cats.map((c) => `cat:${c}`).join(' OR ')})`);
  }
  let dateWindow = null;
  if (days !== null && days !== undefined && days !== '') {
    dateWindow = buildSubmittedDateRange(days, nowMs);
    clauses.push(dateWindow.rangeClause);
  }
  if (!clauses.length) {
    throw siteFail(ERROR_CODES.BAD_INPUT, 'Provide either a search query or at least one arXiv category');
  }
  return {
    searchQuery: clauses.join(' AND '),
    categories: cats,
    dateWindow,
  };
}

function parseTotalResults(xml) {
  const m = String(xml || '').match(/<opensearch:totalResults[^>]*>(\d+)<\/opensearch:totalResults>/i);
  return m ? Number(m[1]) : null;
}

function parseArxivEntries(xml, { limit = 25 } = {}) {
  const text = String(xml || '').trim();
  if (!text || !/<feed\b/i.test(text)) {
    throw siteFail(ERROR_CODES.UPSTREAM_BROKEN, 'arXiv response is not a valid Atom feed');
  }
  const capped = Math.max(1, Math.min(100, Number(limit) || 25));
  const entryBlocks = text.match(/<entry\b[^>]*>[\s\S]*?<\/entry>/gi) || [];
  const entries = [];
  for (const block of entryBlocks) {
    if (entries.length >= capped) break;
    const rawId = collapseWs(extractTag(block, 'id'));
    const idMatch = rawId.match(/^https?:\/\/arxiv\.org\/abs\/([^?#]+)$/i);
    const versionedId = idMatch ? idMatch[1] : null;
    const arxivId = versionedId && ARXIV_ID_RE.test(versionedId)
      ? versionedId.replace(/v\d+$/i, '')
      : null;

    const title = collapseWs(extractTag(block, 'title'));
    const authors = extractAllTags(block, 'name').map(collapseWs).filter(Boolean);
    const summary = collapseWs(extractTag(block, 'summary'));
    const published = collapseWs(extractTag(block, 'published')) || null;
    const updated = collapseWs(extractTag(block, 'updated')) || null;
    const primaryCategory = extractAttr(block, 'arxiv:primary_category', 'term') || null;
    const categories = [...new Set(extractAllAttrs(block, 'category', 'term'))];
    const comment = collapseWs(extractTag(block, 'arxiv:comment')) || null;
    const absUrl = arxivId ? `https://arxiv.org/abs/${arxivId}` : (rawId || null);
    const pdfUrl = versionedId && ARXIV_ID_RE.test(versionedId)
      ? `https://arxiv.org/pdf/${versionedId}`
      : null;

    entries.push({
      id: arxivId,
      versioned_id: versionedId,
      title: title || null,
      authors,
      abstract: summary || null,
      published,
      published_date: published ? published.slice(0, 10) : null,
      updated,
      updated_date: updated ? updated.slice(0, 10) : null,
      primary_category: primaryCategory,
      categories,
      comment,
      url: absUrl,
      pdf_url: pdfUrl,
    });
  }
  return {
    totalResults: parseTotalResults(text),
    entries,
  };
}

function arxivEntryToItem(entry, extraRaw = {}) {
  return makeItem({
    title: entry.title,
    url: entry.url,
    author: entry.authors.length ? entry.authors.join(', ') : null,
    publishedAt: entry.published || entry.updated || null,
    text: entry.abstract || null,
    raw: {
      source: 'arxiv',
      arxiv_id: entry.id,
      versioned_id: entry.versioned_id,
      authors: entry.authors,
      primary_category: entry.primary_category,
      categories: entry.categories,
      updated: entry.updated,
      pdf_url: entry.pdf_url,
      comment: entry.comment,
      ...extraRaw,
    },
  });
}

module.exports = {
  ARXIV_API_BASE,
  ARXIV_CATEGORY_RE,
  ARXIV_ID_RE,
  normalizeArxivCategory,
  parseArxivCategories,
  normalizeArxivId,
  buildSubmittedDateRange,
  buildSearchQuery,
  parseTotalResults,
  parseArxivEntries,
  arxivEntryToItem,
};
