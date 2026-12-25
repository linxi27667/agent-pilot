'use strict';

/**
 * URL SSRF safety guards, domain matching, and anti-bot/challenge detection.
 *
 * Security validation rules adapted from Agent-Reach (`agent_reach/utils/url.py`
 * and `agent_reach/channels/web.py`, MIT License, Copyright (c) 2025 Agent Eyes).
 *
 * Compliance policy: challenge/CAPTCHA/block pages are detected honestly and
 * surfaced as PLATFORM_BLOCKED — this module never attempts to bypass them.
 */

const net = require('node:net');
const { ERROR_CODES, siteFail } = require('./errors');

const BLOCKED_HOSTS = new Set([
  'home.arpa',
  'instance-data',
  'internal',
  'ip6-localhost',
  'ip6-loopback',
  'lan',
  'local',
  'localdomain',
  'localhost',
  'metadata.google.internal',
  'metadata',
]);

const BLOCKED_SUFFIXES = [
  '.home.arpa',
  '.internal',
  '.lan',
  '.local',
  '.localdomain',
  '.localhost',
];

function parseLegacyIpv4(host) {
  // Handle dotted-quad, octal, hex, or integer IPv4 literals (e.g. 2130706433, 0x7f000001, 127.1).
  if (!/^[0-9a-fx.]+$/i.test(host)) return null;
  const parts = host.split('.');
  if (parts.length > 4 || parts.some((p) => !p.length)) return null;
  const nums = [];
  for (const part of parts) {
    let n;
    if (/^0x[0-9a-f]+$/i.test(part)) n = parseInt(part, 16);
    else if (/^0[0-7]+$/.test(part)) n = parseInt(part, 8);
    else if (/^\d+$/.test(part)) n = parseInt(part, 10);
    else return null;
    if (!Number.isFinite(n) || n < 0) return null;
    nums.push(n);
  }
  let value;
  if (nums.length === 1) {
    if (nums[0] > 0xffffffff) return null;
    value = nums[0];
  } else if (nums.length === 2) {
    if (nums[0] > 0xff || nums[1] > 0xffffff) return null;
    value = (nums[0] * 0x1000000) + nums[1];
  } else if (nums.length === 3) {
    if (nums[0] > 0xff || nums[1] > 0xff || nums[2] > 0xffff) return null;
    value = (nums[0] * 0x1000000) + (nums[1] * 0x10000) + nums[2];
  } else {
    if (nums.some((n) => n > 0xff)) return null;
    value = (nums[0] * 0x1000000) + (nums[1] * 0x10000) + (nums[2] * 0x100) + nums[3];
  }
  return [
    (value >>> 24) & 0xff,
    (value >>> 16) & 0xff,
    (value >>> 8) & 0xff,
    value & 0xff,
  ];
}

function isNonPublicIpv4Octets(octets) {
  const [a, b, c] = octets;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  if (a === 169 && b === 254) return true; // Link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 192 && b === 168) return true;
  if (a === 198 && (b === 18 || b === 19)) return true; // Benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // Multicast & reserved
  return false;
}

function isNonPublicIpv6(rawHost) {
  const addr = rawHost.toLowerCase().replace(/^\[|\]$/g, '');
  if (addr === '::' || addr === '::1') return true;
  // IPv4-mapped IPv6 (::ffff:127.0.0.1 or ::ffff:7f00:1)
  const v4MappedDotted = addr.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
  if (v4MappedDotted) {
    const octets = parseLegacyIpv4(v4MappedDotted[1]);
    return octets ? isNonPublicIpv4Octets(octets) : true;
  }
  const v4MappedHex = addr.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
  if (v4MappedHex) {
    const hi = parseInt(v4MappedHex[1], 16);
    const lo = parseInt(v4MappedHex[2], 16);
    return isNonPublicIpv4Octets([(hi >>> 8) & 0xff, hi & 0xff, (lo >>> 8) & 0xff, lo & 0xff]);
  }
  // fc00::/7 (ULA), fe80::/10 (link-local), ff00::/8 (multicast), 2001:db8::/32 (docs)
  const firstGroupMatch = addr.match(/^([0-9a-f]{1,4}):/i);
  if (firstGroupMatch) {
    const first = parseInt(firstGroupMatch[1], 16);
    if ((first & 0xfe00) === 0xfc00) return true;
    if ((first & 0xffc0) === 0xfe80) return true;
    if ((first & 0xff00) === 0xff00) return true;
    if (first === 0x2001 && /^2001:0?db8:/i.test(addr)) return true;
  }
  return false;
}

function isNonPublicIpLiteral(host) {
  const stripped = String(host || '').toLowerCase().replace(/^\[|\]$/g, '');
  const ipKind = net.isIP(stripped);
  if (ipKind === 4) {
    return isNonPublicIpv4Octets(stripped.split('.').map(Number));
  }
  if (ipKind === 6) {
    return isNonPublicIpv6(stripped);
  }
  const legacyV4 = parseLegacyIpv4(stripped);
  if (legacyV4) return isNonPublicIpv4Octets(legacyV4);
  return null; // Not an IP literal.
}

function assertPublicHttpUrl(rawUrl, { allowPrivate = false } = {}) {
  let candidate = String(rawUrl || '').trim();
  if (!candidate || candidate.includes('\\') || /[\x00-\x1f\x7f\s]/.test(candidate)) {
    throw siteFail(ERROR_CODES.SSRF_BLOCKED, 'Only clean public http(s) URLs are allowed');
  }
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(candidate)) {
    candidate = `https://${candidate}`;
  }
  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    throw siteFail(ERROR_CODES.SSRF_BLOCKED, 'Malformed URL');
  }
  const protocol = parsed.protocol.toLowerCase();
  if (protocol !== 'http:' && protocol !== 'https:') {
    throw siteFail(ERROR_CODES.SSRF_BLOCKED, `Unsupported URL protocol: ${protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw siteFail(ERROR_CODES.SSRF_BLOCKED, 'URLs with embedded credentials are not allowed');
  }
  const host = parsed.hostname.toLowerCase().replace(/\.+$/, '');
  if (!host || host.includes('%')) {
    throw siteFail(ERROR_CODES.SSRF_BLOCKED, 'URL host is missing or contains forbidden characters');
  }
  if (!allowPrivate) {
    if (BLOCKED_HOSTS.has(host) || BLOCKED_SUFFIXES.some((suffix) => host.endsWith(suffix))) {
      throw siteFail(ERROR_CODES.SSRF_BLOCKED, `Blocked local/internal host: ${host}`);
    }
    const ipNonPublic = isNonPublicIpLiteral(host);
    if (ipNonPublic === true) {
      throw siteFail(ERROR_CODES.SSRF_BLOCKED, `Blocked non-public IP address: ${host}`);
    }
    if (ipNonPublic === null && !host.includes('.')) {
      throw siteFail(ERROR_CODES.SSRF_BLOCKED, `Blocked single-label host: ${host}`);
    }
  }
  return parsed.toString();
}

function domainMatches(host, ...domains) {
  const normalized = String(host || '').toLowerCase().replace(/^\.+|\.+$/g, '');
  if (!normalized) return false;
  return domains.some((d) => {
    const allowed = String(d || '').toLowerCase().replace(/^\.+|\.+$/g, '');
    if (!allowed) return false;
    return normalized === allowed || normalized.endsWith(`.${allowed}`);
  });
}

function hostMatches(rawUrl, ...domains) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || ''));
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  if (parsed.username || parsed.password) return false;
  const host = parsed.hostname.toLowerCase().replace(/\.+$/, '');
  return domainMatches(host, ...domains);
}

const ANTIBOT_PATTERNS = [
  { name: 'cloudflare-challenge', test: (s) => s.includes('title: just a moment') || s.includes('<title>just a moment') || s.includes('performing security verification') || (s.includes('attention required! | cloudflare') && (s.includes('ray id') || s.includes('/cdn-cgi/challenge-platform/'))) },
  { name: 'captcha-gate', test: (s) => s.includes('requiring captcha') || s.includes('verify you are human') || s.includes('cf-chl-bypass') },
  { name: 'reddit-block', hosts: ['reddit.com', 'redd.it'], test: (s) => s.includes("you've been blocked by network security") || s.includes('you’ve been blocked by network security') || s.includes('whoa there, pardner!') },
  { name: 'bilibili-risk-control', hosts: ['bilibili.com', 'b23.tv'], test: (s) => s.includes('<title>验证码_哔哩哔哩') || (s.includes('bili-risk-control') && s.includes('验证码')) || /"code"\s*:\s*-(?:352|412)\b/.test(s) },
  { name: 'zhihu-security-verification', hosts: ['zhihu.com'], test: (s) => s.includes('<title>安全验证 - 知乎') || s.includes('zhihu.com/account/unhuman') || /"code"\s*:\s*40362\b/.test(s) || (s.includes('zse-ck') && s.includes('安全验证')) || s.includes('系统检测到您的网络环境存在异常') },
  { name: 'wechat-verify-gate', hosts: ['weixin.qq.com'], test: (s) => s.includes('环境异常') && (s.includes('完成验证') || s.includes('去验证')) && s.length < 16000 },
];

function detectChallengeOrBlock(url, bodyText, status = 200) {
  const sample = String(bodyText || '').slice(0, 16384).toLowerCase();
  if (!sample) return null;
  for (const pat of ANTIBOT_PATTERNS) {
    if (pat.hosts && !hostMatches(url, ...pat.hosts)) {
      continue;
    }
    if (pat.test(sample)) {
      return {
        kind: pat.name,
        status,
        message: `Target returned an anti-bot or security verification page (${pat.name})`,
      };
    }
  }
  return null;
}

function detectAuthWall(url, bodyText, status = 200) {
  if (status === 401) {
    return { kind: 'http-401', status, message: 'Authentication required (HTTP 401)' };
  }
  const sample = String(bodyText || '').slice(0, 16384).toLowerCase();
  if (!sample) return null;
  if (hostMatches(url, 'zhihu.com')) {
    const hasLoginTitle = /<title[^>]*>[^<]*登录[^<]*知乎/.test(sample);
    const hasLoginApi = /"code"\s*:\s*100\b/.test(sample) && sample.includes('登录');
    const isShortWall = sample.includes('请登录后查看') && !sample.includes('<article') && !sample.includes('richcontent-inner');
    if (hasLoginTitle || hasLoginApi || isShortWall) {
      return {
        kind: 'zhihu-login-wall',
        status,
        message: 'Zhihu requires an authenticated session to read this content (AUTH_REQUIRED)',
      };
    }
  }
  return null;
}

module.exports = {
  assertPublicHttpUrl,
  isNonPublicIpLiteral,
  domainMatches,
  hostMatches,
  detectChallengeOrBlock,
  detectAuthWall,
};
