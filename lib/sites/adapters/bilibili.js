'use strict';

/**
 * Bilibili read-only public-first site adapter.
 *
 * Adapted from:
 * - OpenCLI (`clis/bilibili/video.js`, `comments.js`, `user-info.js`,
 *   `subtitle.js`, `hot.js`, `utils.js`, Apache-2.0 License,
 *   https://github.com/jackwener/OpenCLI)
 * - Agent-Reach (`agent_reach/channels/bilibili.py`, MIT License,
 *   Copyright (c) 2025 Agent Eyes)
 *
 * Compliance policy:
 * - Uses official public JSON endpoints first; never hardcodes cookies/tokens.
 * - Never spoofs WBI signatures or bypasses risk-control/CAPTCHAs.
 * - HTTP 412, code -352/-412, or HTML verification pages stop honestly with PLATFORM_BLOCKED.
 * - code -101/-403 or login-gated subtitles stop honestly with NEED_LOGIN (equivalent to AUTH_REQUIRED).
 * - Never echoes raw signed subtitle_url tokens back to callers.
 */

const { ERROR_CODES, makeItem, unixToIso, siteFail } = require('../errors');
const { hostMatches } = require('../urlSafety');

const BILI_API = 'https://api.bilibili.com';
const BILI_BASE_HEADERS = {
  Accept: 'application/json',
  Referer: 'https://www.bilibili.com/',
};
const EXACT_BV_RE = /BV[0-9A-Za-z]{10}/;
const SHORT_CODE_RE = /^[0-9A-Za-z]{4,20}$/;

function canonicalBvid(raw) {
  return String(raw || '').replace(/^bv/i, 'BV');
}

function parseSpaceMid(raw) {
  const input = String(raw || '').trim();
  if (/^\d+$/.test(input)) return input;
  let parsed;
  try {
    parsed = new URL(input.includes('://') ? input : `https://${input}`);
  } catch {
    throw siteFail(ERROR_CODES.BAD_INPUT, 'Provide a numeric Bilibili mid or https://space.bilibili.com/<mid> URL');
  }
  if (!hostMatches(parsed.toString(), 'space.bilibili.com')) {
    throw siteFail(ERROR_CODES.BAD_INPUT, `Unsupported Bilibili user URL: ${input}`);
  }
  const m = parsed.pathname.match(/^\/(\d+)(?:\/|$)/);
  if (!m) {
    throw siteFail(ERROR_CODES.BAD_INPUT, 'Bilibili space URL did not contain a numeric mid');
  }
  return m[1];
}

function parsePageArg(value) {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) {
    throw siteFail(ERROR_CODES.BAD_INPUT, `page must be a positive integer (got ${value})`);
  }
  return n;
}

function httpsUrl(raw) {
  const value = String(raw || '').trim();
  if (!value) return null;
  if (value.startsWith('//')) return `https:${value}`;
  if (value.startsWith('http://')) return `https://${value.slice('http://'.length)}`;
  return value;
}

function isAuthCodeOrMsg(code, message) {
  return code === -101 || code === -403 || code === -111 || /登录|账号|权限|login|forbidden|permission/i.test(String(message || ''));
}

function isRiskCodeOrMsg(code, message) {
  return code === -352 || code === -412 || /风控|验证码|risk|captcha|verify/i.test(String(message || ''));
}

function isRateLimitCodeOrMsg(code, message) {
  return code === -509 || code === -799 || /频繁|too many|rate/i.test(String(message || ''));
}

async function resolveBvid(target, ctx) {
  const raw = String(target || '').trim();
  if (!raw) {
    throw siteFail(ERROR_CODES.BAD_INPUT, 'Target must be a BV ID, bilibili.com video URL, or b23.tv short link');
  }
  const directMatch = raw.match(new RegExp(`^${EXACT_BV_RE.source}$`, 'i'));
  if (directMatch) return canonicalBvid(directMatch[0]);

  if (/^https?:\/\//i.test(raw) || /^(?:www\.|m\.)?bilibili\.com\//i.test(raw) || /^(?:www\.)?b23\.tv\//i.test(raw)) {
    const candidate = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
    const safeUrl = ctx.assertPublicHttpUrl(candidate);
    if (hostMatches(safeUrl, 'bilibili.com')) {
      const m = new URL(safeUrl).pathname.match(new RegExp(`\\/(?:video|bangumi\\/play)\\/(${EXACT_BV_RE.source})`, 'i'));
      if (m) return canonicalBvid(m[1]);
      throw siteFail(ERROR_CODES.BAD_INPUT, 'Bilibili URL did not contain a valid BV ID');
    }
    if (hostMatches(safeUrl, 'b23.tv')) {
      const code = new URL(safeUrl).pathname.replace(/^\/+|\/+$/g, '');
      if (!SHORT_CODE_RE.test(code)) {
        throw siteFail(ERROR_CODES.BAD_INPUT, `Invalid b23.tv short code: ${code}`);
      }
      const res = await ctx.http.fetchPublic(safeUrl, {
        method: 'HEAD',
        returnRedirect: true,
        timeoutMs: ctx.timeoutMs,
        headers: { Referer: 'https://www.bilibili.com/' },
      }).catch(async (err) => {
        if (err?.code === ERROR_CODES.SSRF_BLOCKED || err?.code === ERROR_CODES.TIMEOUT || err?.code === ERROR_CODES.RATE_LIMITED) {
          throw err;
        }
        if (err?.status === 412) {
          throw siteFail(ERROR_CODES.PLATFORM_BLOCKED, 'Bilibili short-link resolver blocked by risk control (HTTP 412)', { status: 412 });
        }
        return ctx.http.fetchPublic(safeUrl, {
          method: 'GET',
          returnRedirect: true,
          timeoutMs: ctx.timeoutMs,
          headers: { Referer: 'https://www.bilibili.com/' },
        });
      });
      const resolvedUrl = res.redirectUrl || res.url || '';
      const resolvedMatch = String(resolvedUrl).match(new RegExp(`(${EXACT_BV_RE.source})`, 'i'));
      if (resolvedMatch) return canonicalBvid(resolvedMatch[1]);
      const blocked = ctx.detectChallengeOrBlock(res.url, res.text, res.status);
      if (blocked) {
        throw siteFail(ERROR_CODES.PLATFORM_BLOCKED, blocked.message, { status: res.status });
      }
      throw siteFail(ERROR_CODES.BAD_INPUT, 'b23.tv short link did not redirect to a BV video URL');
    }
  }

  throw siteFail(ERROR_CODES.BAD_INPUT, 'Target must be a BV ID or a bilibili.com / b23.tv video link');
}

async function fetchBiliApi(apiPath, ctx, { referer = 'https://www.bilibili.com/', label = 'API' } = {}) {
  const url = `${BILI_API}${apiPath}`;
  let res;
  try {
    res = await ctx.http.fetchPublic(url, {
      timeoutMs: ctx.timeoutMs,
      headers: {
        ...BILI_BASE_HEADERS,
        Referer: referer,
      },
    });
  } catch (err) {
    if (err?.status === 412) {
      throw siteFail(
        ERROR_CODES.PLATFORM_BLOCKED,
        `Bilibili ${label} blocked by risk control (HTTP 412); stop and open manually in browser`,
        { status: 412 },
      );
    }
    throw err;
  }

  const blocked = ctx.detectChallengeOrBlock(res.url, res.text, res.status);
  if (blocked) {
    throw siteFail(ERROR_CODES.PLATFORM_BLOCKED, `Bilibili ${label}: ${blocked.message}`, { status: res.status });
  }

  let payload;
  try {
    payload = JSON.parse(res.text);
  } catch {
    const looksHtml = /<(?:!doctype|html|title|script)/i.test(res.text);
    throw siteFail(
      looksHtml ? ERROR_CODES.PLATFORM_BLOCKED : ERROR_CODES.UPSTREAM_BROKEN,
      looksHtml
        ? `Bilibili ${label} returned an HTML verification page instead of JSON`
        : `Bilibili ${label} returned malformed JSON`,
      { status: res.status },
    );
  }

  if (!payload || typeof payload !== 'object' || Array.isArray(payload) || !Object.hasOwn(payload, 'code')) {
    throw siteFail(ERROR_CODES.UPSTREAM_BROKEN, `Bilibili ${label} returned a malformed API envelope`);
  }

  const code = Number(payload.code);
  const message = String(payload.message || payload.msg || 'unknown error');
  if (code !== 0) {
    if (code === -404 || code === 62002 || code === 62004) {
      throw siteFail(ERROR_CODES.NOT_FOUND, `Bilibili ${label} not found (${code}): ${message}`);
    }
    if (isRiskCodeOrMsg(code, message)) {
      throw siteFail(
        ERROR_CODES.PLATFORM_BLOCKED,
        `Bilibili ${label} rejected by risk control (${code}): ${message}`,
      );
    }
    if (isRateLimitCodeOrMsg(code, message)) {
      throw siteFail(
        ERROR_CODES.RATE_LIMITED,
        `Bilibili ${label} rate limited (${code}): ${message}`,
      );
    }
    if (isAuthCodeOrMsg(code, message)) {
      throw siteFail(
        ERROR_CODES.NEED_LOGIN,
        `Bilibili ${label} requires login (${code}): ${message}`,
        { hint: 'AUTH_REQUIRED: Bilibili gated this endpoint behind login. Log in manually in your dedicated browser (--scene chrome) and retry; never hardcode cookies.' },
      );
    }
    throw siteFail(ERROR_CODES.UPSTREAM_BROKEN, `Bilibili ${label} error (${code}): ${message}`);
  }
  return payload.data;
}

function selectPart(videoData, pageNum) {
  const pages = Array.isArray(videoData?.pages) ? videoData.pages : [];
  if (!pages.length) {
    throw siteFail(ERROR_CODES.UPSTREAM_BROKEN, 'Bilibili video metadata did not include pages[]');
  }
  const part = pages.find((p) => Number(p?.page) === pageNum);
  if (!part) {
    throw siteFail(ERROR_CODES.BAD_INPUT, `Part P${pageNum} out of range (video has ${pages.length} part(s))`);
  }
  return part;
}

function mapVideoItem(d, { pageNum = null } = {}) {
  const stat = d?.stat || {};
  const owner = d?.owner || {};
  const rights = d?.rights || {};
  const part = pageNum !== null ? selectPart(d, pageNum) : null;
  const title = part ? (String(part.part || '').trim() || `${d.title || ''} P${pageNum}`) : (d.title || null);
  const cid = part ? (part.cid ?? null) : (d.cid ?? null);
  const durationSec = part && Number(part.duration) > 0 ? Number(part.duration) : (Number(d.duration) || 0);
  const paymentType = rights.pay
    ? 'vip'
    : (rights.ugc_pay || rights.arc_pay)
      ? 'ugc_pay'
      : d.is_upower_exclusive
        ? 'upower'
        : null;
  const payPreview = Boolean(rights.ugc_pay_preview || d.is_upower_preview);
  const subTracks = Array.isArray(d?.subtitle?.list)
    ? d.subtitle.list.map((t) => ({
      lan: t.lan || null,
      lan_doc: t.lan_doc || null,
      author: t.author?.name || null,
      track_type: /^ai-/i.test(String(t.lan || '')) || (Number(t.ai_type) > 0) ? 'ai' : (t.ai_type === 0 ? 'cc' : null),
      has_url: Boolean(String(t.subtitle_url || '').trim()),
    }))
    : [];

  return makeItem({
    title,
    url: d.bvid ? `https://www.bilibili.com/video/${d.bvid}${pageNum ? `?p=${pageNum}` : ''}` : null,
    author: owner.name || null,
    publishedAt: unixToIso(d.pubdate),
    text: d.desc || null,
    raw: {
      source: 'bilibili',
      bvid: d.bvid || null,
      aid: d.aid ?? null,
      cid,
      mid: owner.mid ?? null,
      face: httpsUrl(owner.face),
      category: d.tname_v2 || d.tname || null,
      duration_sec: durationSec,
      parts: Number(d.videos) || (Array.isArray(d.pages) ? d.pages.length : 1),
      ...(pageNum !== null ? { page: pageNum, series_title: d.title || null } : {}),
      thumbnail: httpsUrl(d.pic),
      stat: {
        view: stat.view ?? null,
        danmaku: stat.danmaku ?? null,
        reply: stat.reply ?? null,
        like: stat.like ?? null,
        coin: stat.coin ?? null,
        favorite: stat.favorite ?? null,
        share: stat.share ?? null,
      },
      requires_payment: Boolean(paymentType),
      payment_type: paymentType,
      pay_preview: payPreview,
      redirect_url: d.redirect_url || null,
      ...(subTracks.length ? { subtitle_tracks: subTracks } : {}),
    },
  });
}

async function fetchVideoDetail(target, pageArg, ctx) {
  const pageNum = parsePageArg(pageArg);
  const bvid = await resolveBvid(target, ctx);
  const data = await fetchBiliApi(`/x/web-interface/view?bvid=${encodeURIComponent(bvid)}`, ctx, {
    referer: `https://www.bilibili.com/video/${bvid}/`,
    label: 'view API',
  });
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw siteFail(ERROR_CODES.UPSTREAM_BROKEN, 'Bilibili view API returned malformed data');
  }
  return {
    backend: 'bilibili-api',
    items: [mapVideoItem(data, { pageNum })],
  };
}

async function fetchUserInfo(target, ctx) {
  const mid = parseSpaceMid(target);
  const data = await fetchBiliApi(`/x/web-interface/card?mid=${encodeURIComponent(mid)}`, ctx, {
    referer: `https://space.bilibili.com/${mid}`,
    label: 'card API',
  });
  const card = data?.card;
  if (!card || typeof card !== 'object' || Array.isArray(card)) {
    throw siteFail(ERROR_CODES.NOT_FOUND, `Bilibili user ${mid} not found`);
  }
  // Best-effort secondary relation stats; tolerate HTTP 412 / malformed secondary endpoint.
  let relation = null;
  try {
    relation = await fetchBiliApi(`/x/relation/stat?vmid=${encodeURIComponent(mid)}`, ctx, {
      referer: `https://space.bilibili.com/${mid}`,
      label: 'relation stat API',
    });
  } catch (err) {
    if (err?.code === ERROR_CODES.NEED_LOGIN || err?.code === ERROR_CODES.RATE_LIMITED) {
      throw err;
    }
    relation = null;
  }
  const fans = relation?.follower ?? card.fans ?? null;
  const following = relation?.following ?? card.friend ?? card.attention ?? null;
  const officialTitle = card.Official?.title || card.official?.title || null;
  return {
    backend: 'bilibili-api',
    items: [
      makeItem({
        title: card.name || `mid:${mid}`,
        url: `https://space.bilibili.com/${mid}`,
        author: card.name || null,
        text: card.sign || null,
        raw: {
          source: 'bilibili',
          mid: String(card.mid || mid),
          fans: Number.isFinite(Number(fans)) ? Number(fans) : null,
          following: Number.isFinite(Number(following)) ? Number(following) : null,
          archive_count: data.archive_count ?? null,
          like_num: data.like_num ?? null,
          level: card.level_info?.current_level ?? null,
          avatar: httpsUrl(card.face),
          official: officialTitle || null,
          vip: Number(card.vip?.status) === 1,
        },
      }),
    ],
  };
}

function mapReplyItem(reply, index) {
  return makeItem({
    title: `Comment #${index + 1} by ${reply.member?.uname || 'anonymous'}`,
    author: reply.member?.uname || null,
    publishedAt: unixToIso(reply.ctime),
    text: String(reply.content?.message || '').trim() || null,
    raw: {
      source: 'bilibili',
      rpid: String(reply.rpid || ''),
      mid: reply.member?.mid ? String(reply.member.mid) : null,
      likes: reply.like ?? 0,
      replies: reply.rcount ?? 0,
      rank: index + 1,
    },
  });
}

async function fetchComments(args, ctx) {
  const limit = Math.max(1, Math.min(50, Number(args.limit) || 20));
  const parent = args.parent !== undefined && args.parent !== null && args.parent !== '' ? Number(args.parent) : null;
  if (parent !== null && (!Number.isInteger(parent) || parent <= 0)) {
    throw siteFail(ERROR_CODES.BAD_INPUT, 'parent must be a positive integer comment rpid');
  }
  const top = Boolean(args.top);
  if (top && parent !== null) {
    throw siteFail(ERROR_CODES.BAD_INPUT, 'top and parent cannot be used together');
  }
  const bvid = await resolveBvid(args.target, ctx);
  const view = await fetchBiliApi(`/x/web-interface/view?bvid=${encodeURIComponent(bvid)}`, ctx, {
    referer: `https://www.bilibili.com/video/${bvid}/`,
    label: 'view API',
  });
  const aid = view?.aid;
  if (!aid) {
    throw siteFail(ERROR_CODES.UPSTREAM_BROKEN, `Cannot resolve aid for ${bvid}`);
  }
  const endpoint = parent !== null
    ? `/x/v2/reply/reply?oid=${encodeURIComponent(aid)}&type=1&root=${encodeURIComponent(parent)}&pn=1&ps=${limit}`
    : `/x/v2/reply?oid=${encodeURIComponent(aid)}&type=1&sort=2&pn=1&ps=${top ? 5 : limit}`;
  const data = await fetchBiliApi(endpoint, ctx, {
    referer: `https://www.bilibili.com/video/${bvid}/`,
    label: parent !== null ? 'reply thread API' : 'reply API',
  });
  let list;
  if (top) {
    list = Array.isArray(data?.upper?.top)
      ? data.upper.top
      : (data?.upper?.top ? [data.upper.top] : (Array.isArray(data?.top_replies) ? data.top_replies : []));
  } else {
    list = Array.isArray(data?.replies) ? data.replies : [];
  }
  return {
    backend: 'bilibili-api',
    items: list.slice(0, limit).map((r, i) => mapReplyItem(r, i)),
    meta: {
      bvid,
      aid,
      total_count: data?.page?.count ?? list.length,
      mode: top ? 'pinned' : (parent !== null ? 'thread' : 'hot'),
    },
  };
}

function cueTime(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value.trim())) return Number(value);
  return NaN;
}

async function fetchSubtitle(args, ctx) {
  const pageNum = parsePageArg(args.page);
  const wantLang = String(args.lang || '').trim().toLowerCase();
  const includeCues = Boolean(args.includeCues);
  const bvid = await resolveBvid(args.target, ctx);
  const view = await fetchBiliApi(`/x/web-interface/view?bvid=${encodeURIComponent(bvid)}`, ctx, {
    referer: `https://www.bilibili.com/video/${bvid}/`,
    label: 'view API',
  });
  const part = pageNum !== null
    ? selectPart(view, pageNum)
    : (Array.isArray(view?.pages) ? view.pages.find((p) => String(p?.cid) === String(view?.cid)) : null);
  const cid = pageNum !== null ? part.cid : view?.cid;
  if (!cid) {
    throw siteFail(ERROR_CODES.UPSTREAM_BROKEN, `Cannot resolve cid for ${bvid}`);
  }
  const player = await fetchBiliApi(`/x/player/v2?bvid=${encodeURIComponent(bvid)}&cid=${encodeURIComponent(cid)}`, ctx, {
    referer: `https://www.bilibili.com/video/${bvid}/`,
    label: 'player API',
  });
  const needLoginSubtitle = player?.need_login_subtitle === true;
  const rawSubs = player?.subtitle?.subtitles;
  if (!Array.isArray(rawSubs)) {
    throw siteFail(ERROR_CODES.UPSTREAM_BROKEN, 'Bilibili player API did not return subtitle.subtitles[]');
  }
  if (!rawSubs.length) {
    if (needLoginSubtitle) {
      throw siteFail(
        ERROR_CODES.NEED_LOGIN,
        `Bilibili subtitles for ${bvid} require login`,
        { hint: 'AUTH_REQUIRED: Bilibili hides subtitles behind login for this video. Log in manually in your dedicated browser (--scene chrome); never hardcode cookies.' },
      );
    }
    throw siteFail(ERROR_CODES.NOT_FOUND, `No subtitles found for ${bvid}`);
  }

  const tracks = rawSubs.map((t) => {
    const lan = String(t?.lan || '').trim();
    const rawUrl = String(t?.subtitle_url || '').trim();
    const aiType = t?.ai_type;
    const trackType = /^ai-/i.test(lan) || (typeof aiType === 'number' && aiType > 0)
      ? 'ai'
      : (aiType === 0 ? 'cc' : null);
    return {
      lan,
      lan_doc: t?.lan_doc || null,
      track_type: trackType,
      has_url: Boolean(rawUrl),
      _url: rawUrl,
    };
  });

  const selected = wantLang
    ? tracks.find((t) => t.lan.toLowerCase() === wantLang)
    : tracks[0];
  if (!selected) {
    throw siteFail(ERROR_CODES.NOT_FOUND, `Requested subtitle language "${args.lang}" not available (available: ${tracks.map((t) => t.lan).join(', ')})`);
  }

  const safeTracks = tracks.map(({ _url, ...pub }) => pub);
  if (!includeCues) {
    return {
      backend: 'bilibili-api',
      items: [
        makeItem({
          title: `${view.title || bvid} [subtitles]`,
          url: `https://www.bilibili.com/video/${bvid}${pageNum ? `?p=${pageNum}` : ''}`,
          author: view.owner?.name || null,
          publishedAt: unixToIso(view.pubdate),
          text: `Available tracks: ${safeTracks.map((t) => `${t.lan} (${t.track_type || 'unknown'}, url=${t.has_url ? 'yes' : 'login-required'})`).join(', ')}`,
          raw: {
            source: 'bilibili',
            bvid,
            cid,
            page: pageNum || 1,
            need_login_subtitle: needLoginSubtitle,
            selected_language: selected.lan,
            tracks: safeTracks,
          },
        }),
      ],
    };
  }

  if (!selected._url) {
    throw siteFail(
      ERROR_CODES.NEED_LOGIN,
      `Bilibili subtitle URL for "${selected.lan}" is empty (login required or risk-gated)`,
      { hint: 'AUTH_REQUIRED: Bilibili returned an empty subtitle_url. Log in manually in your dedicated browser (--scene chrome) and retry.' },
    );
  }
  const normalizedUrl = ctx.assertPublicHttpUrl(selected._url.startsWith('//') ? `https:${selected._url}` : selected._url);
  if (!normalizedUrl.startsWith('https://')) {
    throw siteFail(ERROR_CODES.SSRF_BLOCKED, 'Subtitle URL must use HTTPS');
  }
  const cueRes = await ctx.http.fetchJson(normalizedUrl, { timeoutMs: ctx.timeoutMs });
  const body = Array.isArray(cueRes.data) ? cueRes.data : cueRes.data?.body;
  if (!Array.isArray(body) || !body.length) {
    throw siteFail(ERROR_CODES.NOT_FOUND, `Subtitle file for ${bvid} (${selected.lan}) contained no cues`);
  }
  const durationSec = Number(part?.duration) > 0 ? Number(part.duration) : (Number(view?.duration) || 0);
  const drift = Math.max(10, durationSec * 0.05);
  const cues = body.map((c, idx) => {
    const from = cueTime(c?.from);
    const to = cueTime(c?.to);
    if (!Number.isFinite(from) || !Number.isFinite(to) || from < 0 || to < from) {
      throw siteFail(ERROR_CODES.UPSTREAM_BROKEN, 'Subtitle cue had invalid from/to timestamps');
    }
    if (durationSec > 0 && to > durationSec + drift) {
      throw siteFail(ERROR_CODES.UPSTREAM_BROKEN, `Subtitle cue end (${to}s) exceeded video duration (${durationSec}s)`);
    }
    return {
      index: idx + 1,
      from: Number(from.toFixed(2)),
      to: Number(to.toFixed(2)),
      content: String(c?.content ?? ''),
    };
  });

  return {
    backend: 'bilibili-api',
    items: [
      makeItem({
        title: `${view.title || bvid} [${selected.lan}]`,
        url: `https://www.bilibili.com/video/${bvid}${pageNum ? `?p=${pageNum}` : ''}`,
        author: view.owner?.name || null,
        publishedAt: unixToIso(view.pubdate),
        text: cues.map((c) => c.content).join('\n'),
        raw: {
          source: 'bilibili',
          bvid,
          cid,
          page: pageNum || 1,
          language: selected.lan,
          track_type: selected.track_type,
          cue_count: cues.length,
          tracks: safeTracks,
          cues,
        },
      }),
    ],
  };
}

module.exports = {
  site: 'bilibili',
  title: 'Bilibili',
  description: 'Read-only Bilibili adapter (video detail, UP card, comments, subtitle metadata/cues, hot) using public APIs first; stops honestly on risk control or login gates.',
  strategy: 'public',
  domains: ['bilibili.com', 'b23.tv'],
  routePriority: 20,
  sourceAttribution: 'Adapted from OpenCLI (Apache-2.0) & Agent-Reach (MIT)',
  canHandle(url) {
    if (hostMatches(url, 'space.bilibili.com')) {
      return /^\/\d+(?:\/|$)/.test(new URL(url).pathname);
    }
    if (hostMatches(url, 'b23.tv')) {
      return SHORT_CODE_RE.test(new URL(url).pathname.replace(/^\/+|\/+$/g, ''));
    }
    if (hostMatches(url, 'bilibili.com')) {
      return new RegExp(`\\/(?:video|bangumi\\/play)\\/${EXACT_BV_RE.source}`, 'i').test(new URL(url).pathname);
    }
    return false;
  },
  async handleUrl(url, ctx) {
    if (hostMatches(url, 'space.bilibili.com')) {
      return { ...(await fetchUserInfo(url, ctx)), command: 'user' };
    }
    const parsed = new URL(url);
    const pageParam = parsed.searchParams.get('p');
    return { ...(await fetchVideoDetail(url, pageParam || undefined, ctx)), command: 'video' };
  },
  commands: [
    {
      name: 'video',
      description: 'Read Bilibili video metadata (supports BV ID, video URL, b23.tv short link, and --page)',
      access: 'read',
      strategy: 'public',
      args: [
        { name: 'target', type: 'string', required: true, help: 'BV ID, bilibili.com/video/BV..., or b23.tv short link' },
        { name: 'page', type: 'int', required: false, help: 'Optional 1-based part number for multi-P videos' },
      ],
      columns: ['title', 'url', 'author', 'published_at'],
      example: 'node cli/agent.cjs site run bilibili video --target BV1xx411c7mD',
      run: (args, ctx) => fetchVideoDetail(args.target, args.page, ctx),
    },
    {
      name: 'user',
      description: 'Read Bilibili UP creator public card (fans, following, level, bio, archive count)',
      access: 'read',
      strategy: 'public',
      args: [
        { name: 'target', type: 'string', required: true, help: 'Numeric mid or https://space.bilibili.com/<mid>' },
      ],
      columns: ['title', 'url', 'author', 'text'],
      example: 'node cli/agent.cjs site run bilibili user --target 946974',
      run: (args, ctx) => fetchUserInfo(args.target, ctx),
    },
    {
      name: 'comments',
      description: 'Read public Bilibili video comments (hot, pinned via --top, or replies via --parent <rpid>)',
      access: 'read',
      strategy: 'public',
      args: [
        { name: 'target', type: 'string', required: true, help: 'BV ID or video URL' },
        { name: 'parent', type: 'int', required: false, help: 'Optional comment rpid to fetch nested replies' },
        { name: 'top', type: 'boolean', default: false, help: 'Return pinned comment only' },
        { name: 'limit', type: 'int', default: 20, help: 'Max comments (1-50)' },
      ],
      columns: ['title', 'author', 'published_at', 'text'],
      run: (args, ctx) => fetchComments(args, ctx),
    },
    {
      name: 'subtitle',
      description: 'Inspect subtitle track metadata (and optional cues via --includeCues) without leaking signed URLs',
      access: 'read',
      strategy: 'public',
      args: [
        { name: 'target', type: 'string', required: true, help: 'BV ID or video URL' },
        { name: 'page', type: 'int', required: false, help: 'Optional 1-based part number' },
        { name: 'lang', type: 'string', required: false, help: 'Preferred language code (e.g. zh-CN, ai-zh, en-US)' },
        { name: 'includeCues', type: 'boolean', default: false, help: 'Fetch timestamped cues when a public HTTPS subtitle URL is present' },
      ],
      columns: ['title', 'url', 'author', 'text'],
      run: (args, ctx) => fetchSubtitle(args, ctx),
    },
    {
      name: 'hot',
      description: 'Read Bilibili trending/popular videos',
      access: 'read',
      strategy: 'public',
      args: [
        { name: 'limit', type: 'int', default: 10, help: 'Max videos (1-50)' },
      ],
      columns: ['title', 'url', 'author', 'published_at'],
      async run(args, ctx) {
        const capped = Math.max(1, Math.min(50, Number(args.limit) || 10));
        const data = await fetchBiliApi(`/x/web-interface/popular?ps=${capped}&pn=1`, ctx, {
          label: 'popular API',
        });
        const list = Array.isArray(data?.list) ? data.list : [];
        return {
          backend: 'bilibili-api',
          items: list.slice(0, capped).map((v) => mapVideoItem(v)),
        };
      },
    },
  ],
};
