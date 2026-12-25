'use strict';

/**
 * Zero-dependency RSS 2.0, Atom 1.0, and JSON Feed 1.1 parser.
 * Produces normalized agent-pilot site items without external XML dependencies.
 */

const { decodeHtmlEntities, htmlToMarkdown } = require('./html');
const { ERROR_CODES, makeItem, siteFail } = require('./errors');

function unwrapCdata(raw) {
  return String(raw || '').replace(/^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/, '$1');
}

function cleanXmlText(raw) {
  return decodeHtmlEntities(unwrapCdata(raw)).trim();
}

function firstTagContent(block, tagNames) {
  for (const tag of tagNames) {
    const escaped = tag.replace(':', '\\:');
    const re = new RegExp(`<${escaped}\\b[^>]*>([\\s\\S]*?)<\\/${escaped}>`, 'i');
    const m = block.match(re);
    if (m) {
      const value = cleanXmlText(m[1]);
      if (value) return value;
    }
  }
  return null;
}

function extractAtomLink(block) {
  const links = block.match(/<link\b[^>]*\/?>/gi) || [];
  let fallback = null;
  for (const tag of links) {
    const hrefM = tag.match(/\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
    if (!hrefM) continue;
    const href = decodeHtmlEntities(hrefM[1] ?? hrefM[2] ?? '').trim();
    if (!href) continue;
    const relM = tag.match(/\brel\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
    const rel = relM ? (relM[1] ?? relM[2] ?? '').toLowerCase() : 'alternate';
    if (rel === 'alternate') return href;
    if (!fallback) fallback = href;
  }
  return fallback;
}

function parseJsonFeed(text, limit) {
  let obj;
  try {
    obj = JSON.parse(text);
  } catch (err) {
    throw siteFail(ERROR_CODES.UPSTREAM_BROKEN, `Invalid JSON Feed: ${err?.message || err}`);
  }
  const items = Array.isArray(obj?.items) ? obj.items : [];
  return {
    format: 'json-feed',
    feedTitle: obj?.title || null,
    feedUrl: obj?.home_page_url || obj?.feed_url || null,
    items: items.slice(0, limit).map((entry) => {
      const rawBody = entry.content_text || (entry.content_html ? htmlToMarkdown(entry.content_html) : '') || entry.summary || '';
      const author = (Array.isArray(entry.authors) && entry.authors[0]?.name)
        || entry.author?.name
        || null;
      return makeItem({
        title: entry.title || null,
        url: entry.url || entry.external_url || null,
        author,
        publishedAt: entry.date_published || entry.date_modified || null,
        text: rawBody || null,
        raw: { id: entry.id || null, tags: Array.isArray(entry.tags) ? entry.tags : [] },
      });
    }),
  };
}

function parseRss2(xml, limit) {
  const channelMatch = xml.match(/<channel\b[^>]*>([\s\S]*?)<\/channel>/i);
  const scope = channelMatch ? channelMatch[1] : xml;
  const headerSlice = scope.split(/<item\b/i)[0] || '';
  const feedTitle = firstTagContent(headerSlice, ['title']);
  const feedUrl = firstTagContent(headerSlice, ['link']);

  const itemBlocks = scope.match(/<item\b[^>]*>[\s\S]*?<\/item>/gi) || [];
  const items = itemBlocks.slice(0, limit).map((block) => {
    const title = firstTagContent(block, ['title']);
    const url = firstTagContent(block, ['link', 'guid']);
    const author = firstTagContent(block, ['dc:creator', 'author']);
    const publishedAt = firstTagContent(block, ['pubDate', 'dc:date', 'published']);
    const rawDesc = firstTagContent(block, ['content:encoded', 'description']);
    const text = rawDesc && /<[a-z][\s\S]*>/i.test(rawDesc) ? htmlToMarkdown(rawDesc) : rawDesc;
    const guid = firstTagContent(block, ['guid']);
    return makeItem({
      title,
      url,
      author,
      publishedAt,
      text,
      raw: { guid },
    });
  });

  return { format: 'rss2', feedTitle, feedUrl, items };
}

function parseAtom(xml, limit) {
  const headerSlice = xml.split(/<entry\b/i)[0] || '';
  const feedTitle = firstTagContent(headerSlice, ['title']);
  const feedUrl = extractAtomLink(headerSlice);

  const entryBlocks = xml.match(/<entry\b[^>]*>[\s\S]*?<\/entry>/gi) || [];
  const items = entryBlocks.slice(0, limit).map((block) => {
    const title = firstTagContent(block, ['title']);
    const url = extractAtomLink(block) || firstTagContent(block, ['id']);
    const authorBlock = block.match(/<author\b[^>]*>([\s\S]*?)<\/author>/i);
    const author = authorBlock ? firstTagContent(authorBlock[1], ['name']) : null;
    const publishedAt = firstTagContent(block, ['published', 'updated']);
    const rawBody = firstTagContent(block, ['content', 'summary']);
    const text = rawBody && /<[a-z][\s\S]*>/i.test(rawBody) ? htmlToMarkdown(rawBody) : rawBody;
    const id = firstTagContent(block, ['id']);
    return makeItem({
      title,
      url,
      author,
      publishedAt,
      text,
      raw: { id },
    });
  });

  return { format: 'atom', feedTitle, feedUrl, items };
}

function parseFeed(rawBody, { limit = 20 } = {}) {
  const text = String(rawBody || '').trim();
  const capped = Math.max(1, Math.min(100, Number(limit) || 20));
  if (!text) {
    throw siteFail(ERROR_CODES.UPSTREAM_BROKEN, 'Feed response was empty');
  }
  if (text.startsWith('{')) {
    return parseJsonFeed(text, capped);
  }
  if (/<feed\b/i.test(text) && /<entry\b/i.test(text)) {
    return parseAtom(text, capped);
  }
  if (/<rss\b/i.test(text) || /<channel\b/i.test(text) || /<item\b/i.test(text)) {
    return parseRss2(text, capped);
  }
  if (/<feed\b/i.test(text)) {
    return parseAtom(text, capped);
  }
  throw siteFail(ERROR_CODES.UPSTREAM_BROKEN, 'Response is not a recognized RSS, Atom, or JSON Feed document');
}

module.exports = {
  parseFeed,
  parseRss2,
  parseAtom,
  parseJsonFeed,
};
