'use strict';

const http = require('http');
const https = require('https');
const httpModule = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const net = require('net');
const account = require('./account.config');

const PORT = Number(process.env.PORT || 3000);
const E621_BASE = process.env.E621_BASE_URL || 'https://e621.net';
const USER_AGENT = process.env.E621_USER_AGENT || 'E621PostBrowser/1.1 (by e621-post-browser)';
const STATIC_ROOT = path.join(__dirname, 'public');
const E621_AUTH_HEADER = account.username && account.apiKey
  ? `Basic ${Buffer.from(`${account.username}:${account.apiKey}`).toString('base64')}`
  : '';

// Keep the UI list synchronized with e621-supported order metatags. "default" is
// an application-only option and deliberately does not become an API tag.
const ORDER_VALUES = [
  'favcount', 'rating', 'random', 'hot',
  'general_tags', 'general_tags_asc',
  'artist_tags', 'artist_tags_asc',
  'contributor_tags', 'contributor_tags_asc',
  'copyright_tags', 'copyright_tags_asc',
  'character_tags', 'character_tags_asc',
  'species_tags', 'species_tags_asc',
  'invalid_tags', 'invalid_tags_asc',
  'meta_tags', 'meta_tags_asc',
  'lore_tags', 'lore_tags_asc',
  'id', 'id_desc', 'score', 'score_asc', 'md5', 'md5_asc',
  'favcount_asc', 'note', 'note_asc', 'mpixels', 'mpixels_asc',
  'filesize', 'filesize_asc', 'tagcount', 'tagcount_asc',
  'change', 'change_asc', 'duration', 'duration_asc',
  'created', 'created_asc', 'updated', 'updated_asc',
  'comment', 'comment_asc', 'comment_bumped', 'comment_bumped_asc',
  'deleted', 'deleted_asc', 'flagged', 'flagged_asc',
  'comment_count', 'comment_count_asc', 'portrait', 'landscape'
];

const sessions = new Set();
const apiLastRequest = new Map();
const apiRequestQueues = new Map();
const tagSuggestionInflight = new Map();
const tagValidationInflight = new Map();
const cache = new Map();
const CACHE_TTL_MS = 30_000;
const CACHE_MAX = 80;
const POST_PAGE_SIZE = 5;

// Render sits behind a reverse proxy. Locally, the default is deliberately false
// so a client cannot spoof X-Forwarded-For against a directly exposed Node server.
const TRUST_PROXY = process.env.TRUST_PROXY === 'true' || process.env.RENDER === 'true';
const TRUST_PROXY_HOPS = Math.max(1, Number(process.env.TRUST_PROXY_HOPS || 1));

function normalizeIp(value) {
  let ip = String(value || '').trim();
  if (!ip) return 'unknown';
  if (ip.startsWith('::ffff:')) ip = ip.slice(7);
  if (ip.startsWith('[') && ip.includes(']')) ip = ip.slice(1, ip.indexOf(']'));
  // Some proxies append a source port; strip it for IPv4 only.
  if (net.isIP(ip) === 0 && /^\d{1,3}(?:\.\d{1,3}){3}:\d+$/.test(ip)) ip = ip.replace(/:\d+$/, '');
  return ip;
}

function getClientIp(req) {
  const socketIp = normalizeIp(req.socket.remoteAddress || 'unknown');
  if (!TRUST_PROXY) return socketIp;

  const forwarded = String(req.headers['x-forwarded-for'] || '')
    .split(',')
    .map(part => normalizeIp(part))
    .filter(ip => ip !== 'unknown');

  if (forwarded.length) {
    // With one trusted reverse proxy, the right-most XFF entry is the client.
    // With N trusted hops, walk N-1 entries from the right.
    const index = Math.max(0, forwarded.length - TRUST_PROXY_HOPS);
    return forwarded[index] || socketIp;
  }

  const realIp = normalizeIp(req.headers['x-real-ip'] || '');
  return realIp !== 'unknown' ? realIp : socketIp;
}

function log(message) {
  process.stdout.write(`${message}\n`);
}

function safeJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  });
  res.end(body);
}

function sendText(res, status, body, contentType = 'text/plain; charset=utf-8') {
  res.writeHead(status, {'Content-Type': contentType, 'X-Content-Type-Options': 'nosniff'});
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    let size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > 16 * 1024) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      body += chunk.toString('utf8');
    });
    req.on('end', () => resolve(body));
    req.on('error', reject);
  });
}

function parseBody(raw) {
  try {
    return JSON.parse(raw || '{}');
  } catch (_) {
    return {};
  }
}

function normalizeSearchQuery({rating, order, tags}) {
  const allowedRatings = new Set(['safe', 'questionable', 'explicit', 'any']);
  const selectedRating = allowedRatings.has(String(rating || '').toLowerCase())
    ? String(rating).toLowerCase()
    : 'safe';

  const requestedOrder = String(order || '').toLowerCase();
  const selectedOrder = requestedOrder === 'default'
    ? 'default'
    : ORDER_VALUES.includes(requestedOrder)
      ? requestedOrder
      : 'favcount';

  const tokens = String(tags || '').trim().split(/\s+/).filter(Boolean);
  const cleaned = tokens.filter(token => {
    const lower = token.toLowerCase();
    // Rating/order dropdowns are authoritative. Remove only rating/order tokens;
    // preserve all other native e621 syntax supplied by the user.
    if (/^rating:(safe|questionable|explicit|any|s|q|e)$/i.test(lower)) return false;
    if (/^order:[^\s]+$/i.test(lower)) return false;
    return true;
  });

  const prefix = [];
  if (selectedRating !== 'any') prefix.push(`rating:${selectedRating}`);
  if (selectedOrder !== 'default') prefix.push(`order:${selectedOrder}`);
  return [...prefix, ...cleaned].join(' ').trim();
}

function extractPostId(input) {
  const value = String(input || '').trim();
  if (/^\d+$/.test(value)) return Number(value);
  const match = value.match(/^(?:https?:\/\/)?(?:www\.)?e621\.net\/posts\/(\d+)(?:[/?#].*)?$/i);
  return match ? Number(match[1]) : null;
}

function cacheGet(key) {
  const hit = cache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.time > CACHE_TTL_MS) {
    cache.delete(key);
    return null;
  }
  return hit.value;
}

function cacheSet(key, value) {
  cache.set(key, {time: Date.now(), value});
  while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
}

function httpsGetJson(targetUrl, minIntervalMs = 1000) {
  // All upstream requests originate from this server's egress IP, regardless
  // of which browser initiated them, so enforce one shared request queue.
  // The interval between two requests respects both the previous request's
  // spacing and the current request's spacing; a faster caller cannot shorten
  // the delay required by the preceding request.
  const queueKey = 'e621';
  const previous = apiRequestQueues.get(queueKey) || Promise.resolve();
  const requestPromise = previous.catch(() => {}).then(() => new Promise((resolve, reject) => {
    const now = Date.now();
    const last = apiLastRequest.get(queueKey);
    const requiredInterval = last
      ? Math.max(minIntervalMs, last.minIntervalMs)
      : minIntervalMs;
    const delay = last ? Math.max(0, requiredInterval - (now - last.time)) : 0;

    setTimeout(() => {
      apiLastRequest.set(queueKey, {time: Date.now(), minIntervalMs});
      const urlObject = new URL(targetUrl);
      const transport = urlObject.protocol === 'http:' ? httpModule : https;
      const request = transport.get(urlObject, {
        headers: {
          'User-Agent': USER_AGENT,
          'Accept': 'application/json',
          ...(E621_AUTH_HEADER ? {'Authorization': E621_AUTH_HEADER} : {})
        },
        timeout: 15_000
      }, response => {
        let raw = '';
        response.setEncoding('utf8');
        response.on('data', chunk => raw += chunk);
        response.on('end', () => {
          const status = response.statusCode || 0;
          let parsed = null;
          try { parsed = JSON.parse(raw); } catch (_) {}
          if (status >= 200 && status < 300 && parsed !== null) {
            resolve(parsed);
            return;
          }
          const err = new Error(`e621 returned HTTP ${status}`);
          err.status = status;
          err.payload = parsed;
          reject(err);
        });
      });
      request.on('timeout', () => request.destroy(new Error('e621 request timed out')));
      request.on('error', reject);
    }, delay);
  }));

  // Queue all upstream calls so requests from different browser clients cannot
  // bypass the rate limit imposed on this server's shared egress IP.
  apiRequestQueues.set(queueKey, requestPromise.then(() => undefined, () => undefined));
  return requestPromise;
}

async function fetchExactTag(tag) {
  const name = String(tag || '').trim();
  const normalized = name.toLowerCase();
  const key = `tag-exact:${normalized}`;
  const cached = cacheGet(key);
  if (cached) return cached;
  if (tagValidationInflight.has(key)) return tagValidationInflight.get(key);

  const lookup = (async () => {
    // search[name] is the exact-name filter. Avoid retrieving several
    // name_matches rows and searching them locally for a single exact tag.
    const params = new URLSearchParams({
      'search[name]': name,
      limit: '1'
    });
    const data = await httpsGetJson(`${E621_BASE}/tags.json?${params.toString()}`, 600);
    const rows = Array.isArray(data) ? data : [];
    const exact = rows.find(row => String(row?.name || '').toLowerCase() === normalized) || null;

    // Active aliases are also accepted by e621 searches even though their old
    // names may no longer be present as current tag records. Only make this
    // second lookup when an exact current tag is absent or in the invalid category.
    let activeAlias = false;
    if (!exact || Number(exact.category) === 6) {
      const aliasParams = new URLSearchParams({
        'search[antecedent_name]': name,
        'search[status]': 'active',
        limit: '5'
      });
      const aliasData = await httpsGetJson(`${E621_BASE}/tag_aliases.json?${aliasParams.toString()}`, 600);
      const aliases = Array.isArray(aliasData) ? aliasData : [];
      activeAlias = aliases.some(alias =>
        String(alias?.antecedent_name || '').toLowerCase() === normalized && alias?.status === 'active'
      );
    }

    const result = {
      exists: Boolean((exact && Number(exact.category) !== 6) || activeAlias),
      invalid: Boolean(exact && Number(exact.category) === 6 && !activeAlias),
      name: exact?.name || name
    };
    cacheSet(key, result);
    return result;
  })();

  tagValidationInflight.set(key, lookup);
  try {
    return await lookup;
  } finally {
    if (tagValidationInflight.get(key) === lookup) tagValidationInflight.delete(key);
  }
}

async function findInvalidTag(tags) {
  const candidates = String(tags || '').trim().split(/\s+/).filter(Boolean)
    .map(token => token.replace(/^[-~]+/, ''))
    .filter(token => token && !token.includes(':'));

  for (const tag of candidates) {
    const result = await fetchExactTag(tag);
    if (!result.exists || result.invalid) return tag;
  }
  return null;
}

async function getTagSuggestions(tag) {
  const normalized = String(tag || '').trim().toLowerCase();
  if (!normalized) return [];
  const key = `tag-suggestions:${normalized}`;
  const cached = cacheGet(key);
  if (cached) return cached.suggestions || [];
  if (tagSuggestionInflight.has(key)) return tagSuggestionInflight.get(key);

  const lookup = (async () => {
    const prefixParams = new URLSearchParams({
      'search[name_matches]': `${normalized}*`,
      'search[order]': 'count',
      limit: '8'
    });
    const prefixData = await httpsGetJson(`${E621_BASE}/tags.json?${prefixParams.toString()}`, 600);
    const prefixRows = Array.isArray(prefixData) ? prefixData : [];
    let rows = prefixRows.filter(row => Number(row?.category) !== 6);

    // Prefix matching handles ordinary partial input. When it cannot fill the
    // menu, e621's fuzzy matcher supplies verified spelling alternatives.
    if (rows.length < 8) {
      const fuzzyParams = new URLSearchParams({
        'search[fuzzy_name_matches]': normalized,
        'search[order]': 'similarity',
        limit: '8'
      });
      try {
        const fuzzyData = await httpsGetJson(`${E621_BASE}/tags.json?${fuzzyParams.toString()}`, 600);
        const fuzzyRows = Array.isArray(fuzzyData) ? fuzzyData : [];
        rows = rows.concat(fuzzyRows.filter(row => Number(row?.category) !== 6));
      } catch (_) {
        // Preserve usable prefix results if fuzzy search is temporarily unavailable.
      }
    }

    const seen = new Set();
    const suggestions = rows.map(row => String(row?.name || '').trim()).filter(name => {
        const suggestionKey = name.toLowerCase();
        if (!name || suggestionKey === normalized || seen.has(suggestionKey)) return false;
        seen.add(suggestionKey);
        return true;
      }).slice(0, 8);

    cacheSet(key, {suggestions});
    return suggestions;
  })();

  tagSuggestionInflight.set(key, lookup);
  try {
    return await lookup;
  } finally {
    if (tagSuggestionInflight.get(key) === lookup) tagSuggestionInflight.delete(key);
  }
}

// Converts the current e621 files structure into the internal media structure
// consumed by the existing frontend. Posts without "files" are already legacy
// shaped, so they pass through unchanged.
function normalizeE621Post(post) {
  if (!post || typeof post !== 'object' || !post.files || typeof post.files !== 'object') {
    return post;
  }

  const files = post.files;
  const meta = files.meta || {};
  const original = files.original || {};
  const preview = files.preview || {};
  const sample = files.sample || {};
  const video = files.video || {};

  return {
    ...post,
    file: {
      ext: meta.ext || '',
      size: meta.size,
      md5: meta.md5,
      width: original.width || sample.width || preview.width || 0,
      height: original.height || sample.height || preview.height || 0,
      url: original.url || null
    },
    preview: {
      width: preview.width || 0,
      height: preview.height || 0,
      url: preview.jpg || preview.webp || null
    },
    sample: {
      has: meta.has_sample ?? Boolean(post.has?.sample),
      width: sample.width || 0,
      height: sample.height || 0,
      url: sample.jpg || sample.webp || null,
      alternates: {
        variants: video.variants || {},
        samples: video.samples || {}
      }
    }
  };
}

function withSecurityHeaders(res) {
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
}

function serveStatic(req, res) {
  let requested = decodeURIComponent(new URL(req.url, `http://${req.headers.host || 'localhost'}`).pathname);
  // Browsers request this path automatically; no favicon is shipped with the
  // application, so return an intentional empty response instead of a 404.
  if (requested === '/favicon.ico') {
    res.writeHead(204, {'Cache-Control': 'public, max-age=86400'});
    res.end();
    return;
  }
  if (requested === '/') requested = '/index.html';
  const safePath = path.normalize(requested).replace(/^([.][.][/\\])+/, '');
  const filePath = path.join(STATIC_ROOT, safePath);
  if (!filePath.startsWith(STATIC_ROOT)) return sendText(res, 403, 'Forbidden');
  fs.readFile(filePath, (err, data) => {
    if (err) {
      if (requested !== '/index.html') return sendText(res, 404, 'Not found');
      return sendText(res, 500, 'Application shell missing');
    }
    const ext = path.extname(filePath).toLowerCase();
    const types = {
      '.html':'text/html; charset=utf-8',
      '.js':'text/javascript; charset=utf-8',
      '.css':'text/css; charset=utf-8',
      '.json':'application/json; charset=utf-8',
      '.svg':'image/svg+xml'
    };
    res.writeHead(200, {
      'Content-Type': types[ext] || 'application/octet-stream',
      'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=300',
      'X-Content-Type-Options': 'nosniff'
    });
    res.end(data);
  });
}

async function handleApi(req, res) {
  withSecurityHeaders(res);
  const ip = getClientIp(req);

  if (req.method === 'POST' && req.url === '/api/session/start') {
    const body = parseBody(await readBody(req).catch(() => '{}'));
    const sessionId = String(body.sessionId || crypto.randomUUID());
    if (!sessions.has(sessionId)) {
      sessions.add(sessionId);
      log(`New user: ${ip}`);
    }
    return safeJson(res, 200, {ok: true, sessionId});
  }

  if (req.method === 'POST' && req.url === '/api/session/leave') {
    const body = parseBody(await readBody(req).catch(() => '{}'));
    if (body.sessionId && sessions.has(String(body.sessionId))) {
      sessions.delete(String(body.sessionId));
      log(`User left: ${ip}`);
    }
    return safeJson(res, 200, {ok: true});
  }

  if (req.method === 'POST' && req.url === '/api/log') {
    const body = parseBody(await readBody(req).catch(() => '{}'));
    const action = body.action;
    const tags = String(body.tags || 'none').trim() || 'none';
    const rawPostId = String(body.postId ?? '').trim();
    const postId = /^\d+$/.test(rawPostId) && Number.isSafeInteger(Number(rawPostId)) && Number(rawPostId) > 0
      ? rawPostId
      : 'unknown';
    if (action === 'load') log(`[${ip}] button 'Load Tags' pressed, tags requested: ${tags}`);
    else if (action === 'next') log(`[${ip}] button 'Next' pressed, post ID: ${postId}, tags in use: ${tags}`);
    else if (action === 'previous') log(`[${ip}] button 'Previous' pressed, post ID: ${postId}, tags in use: ${tags}`);
    else if (action === 'error' && ['endOfTags', 'tagNotFound'].includes(body.errorType)) {
      log(`[ERROR] user ${ip} raised '${body.errorType}'`);
    }
    else if (action === 'warning') {
      const message = String(body.message || '').replace(/[\r\n]/g, ' ').trim().slice(0, 512);
      if (message) log(`[WARN] user ${ip} caused '${message}'`);
    }
    return safeJson(res, 200, {ok: true});
  }

  if (req.method !== 'GET') return safeJson(res, 405, {error: 'Method not allowed'});

  const parsedUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

  if (parsedUrl.pathname === '/api/orders') {
    return safeJson(res, 200, {orders: ['default', ...ORDER_VALUES]});
  }

  if (parsedUrl.pathname === '/api/query') {
    const query = normalizeSearchQuery({
      rating: parsedUrl.searchParams.get('rating') || 'safe',
      order: parsedUrl.searchParams.get('order') || 'favcount',
      tags: parsedUrl.searchParams.get('tags') || ''
    });
    return safeJson(res, 200, {query});
  }

  if (parsedUrl.pathname === '/api/posts') {
    const input = parsedUrl.searchParams.get('input') || '';
    const rating = parsedUrl.searchParams.get('rating') || 'safe';
    const order = parsedUrl.searchParams.get('order') || 'favcount';
    const page = Math.max(1, Number(parsedUrl.searchParams.get('page') || 1));
    const limit = Math.min(POST_PAGE_SIZE, Math.max(1, Number(parsedUrl.searchParams.get('limit') || POST_PAGE_SIZE)));
    const directId = extractPostId(input);

    try {
      if (directId !== null) {
        const key = `post:${directId}`;
        const cached = cacheGet(key);
        if (cached) return safeJson(res, 200, {mode: 'post', posts: [cached], query: String(directId)});
        const params = new URLSearchParams({mode: 'extended'});
        const data = await httpsGetJson(`${E621_BASE}/posts/${directId}.json?${params.toString()}`, 1000);
        const rawPost = data && typeof data === 'object' ? (data.post || data) : null;
        if (!rawPost || typeof rawPost !== 'object' || !rawPost.id) {
          return safeJson(res, 404, {error: 'Post not found'});
        }
        const post = normalizeE621Post(rawPost);
        cacheSet(key, post);
        return safeJson(res, 200, {mode: 'post', posts: [post], query: String(directId)});
      }

      const query = normalizeSearchQuery({rating, order, tags: input});
      const cacheKey = `search:${query}|page:${page}|limit:${limit}`;
      const cached = cacheGet(cacheKey);
      if (cached) return safeJson(res, 200, cached);

      // Extended mode retains categorized tags; normalize the modern files object
      // to the small internal shape used by the existing frontend.
      const params = new URLSearchParams({
        tags: query,
        limit: String(limit),
        page: String(page),
        mode: 'extended'
      });
      const data = await httpsGetJson(`${E621_BASE}/posts.json?${params.toString()}`, 1000);
      const rows = Array.isArray(data) ? data : Array.isArray(data?.posts) ? data.posts : [];
      const posts = rows.map(normalizeE621Post);
      const payload = {mode: 'search', posts, query};

      if (!posts.length) {
        const invalidTag = await findInvalidTag(input).catch(() => null);
        if (invalidTag) {
          const suggestions = await getTagSuggestions(invalidTag).catch(() => []);
          payload.invalidTag = invalidTag;
          payload.suggestions = suggestions;
        }
      }

      cacheSet(cacheKey, payload);
      return safeJson(res, 200, payload);
    } catch (err) {
      return safeJson(res, err.status === 404 ? 404 : 502, {
        error: 'e621 API request failed',
        detail: err.message
      });
    }
  }

  if (parsedUrl.pathname === '/api/tag-suggestions') {
    const tag = String(parsedUrl.searchParams.get('tag') || '').trim();
    const validate = parsedUrl.searchParams.get('validate') === 'true';
    if (!tag) return safeJson(res, 200, {suggestions: [], ...(validate ? {valid: null} : {})});
    try {
      if (validate) {
        const exact = await fetchExactTag(tag);
        const valid = exact.exists && !exact.invalid;
        return safeJson(res, 200, {
          valid,
          suggestions: valid ? [] : await getTagSuggestions(tag)
        });
      }
      return safeJson(res, 200, {suggestions: await getTagSuggestions(tag)});
    } catch (_) {
      return safeJson(res, 200, {suggestions: [], ...(validate ? {valid: null} : {})});
    }
  }

  return safeJson(res, 404, {error: 'Not found'});
}

const server = http.createServer(async (req, res) => {
  try {
    if (req.url.startsWith('/api/')) {
      await handleApi(req, res);
      return;
    }
    withSecurityHeaders(res);
    serveStatic(req, res);
  } catch (err) {
    log(`[ERROR] server request failed: ${err.message}`);
    if (!res.headersSent) safeJson(res, 500, {error: 'Internal server error'});
    else res.end();
  }
});

server.listen(PORT, '0.0.0.0', () => {
  log(`e621 Post Browser listening on port ${PORT}`);
  log(`Using e621 User-Agent: ${USER_AGENT}`);
  log(`Trusted proxy IP detection: ${TRUST_PROXY ? `enabled (${TRUST_PROXY_HOPS} hop${TRUST_PROXY_HOPS === 1 ? '' : 's'})` : 'disabled'}`);
});
