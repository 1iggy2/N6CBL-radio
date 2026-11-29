import {
  UPSTREAM_TIMEOUT_MS,
  UPSTREAM_TTL_SECONDS,
  TRACK_STORE_SECONDS,
  backoffMs,
  mergeTrack,
  normalizeEntry,
  planWhere,
  publicPayload,
} from './where-filter.js';

const MAX_POST_BYTES = 32 * 1024;
const MAX_PUBLISH_BYTES = 75 * 1024 * 1024;
const MAX_REQUEST_BYTES = 100 * 1024 * 1024;
const MAX_IMAGE_BYTES = 25 * 1024 * 1024;
const IMAGE_MIME_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/heic', 'image/heif']);
const IMAGE_FILE_PATTERN = /^[a-z0-9][a-z0-9._-]*\.(?:jpe?g|png|webp|gif|heic|heif)$/i;
// Ham utilities moved from /tools/<name>/ to /tools/ham/<name>/ in 2026-07; keep old URLs alive.
const MOVED_HAM_TOOLS = new Set([
  'adif', 'balun', 'cabrillo', 'callsign', 'coax', 'db', 'dipole', 'exam', 'freq',
  'grayline', 'grid', 'match', 'morse', 'qcodes', 'swr', 'tones', 'utc',
]);

// /propagation/ used to fetch these six feeds cross-origin from the browser.
// Every number on the page came from that, with no timeout and a single
// Promise.all, so one unreachable or slow upstream blanked the whole page or
// pinned it on "Loading…" forever. Fetch them here instead: same-origin for the
// client, one request instead of six, per-feed errors reported rather than
// swallowed, and an edge cache in front of SWPC.
const SPACE_WEATHER_FEEDS = {
  flux:   'https://services.swpc.noaa.gov/products/summary/10cm-flux.json',
  kp:     'https://services.swpc.noaa.gov/products/noaa-planetary-k-index.json',
  wind:   'https://services.swpc.noaa.gov/products/summary/solar-wind-speed.json',
  mag:    'https://services.swpc.noaa.gov/products/summary/solar-wind-mag-field.json',
  alerts: 'https://services.swpc.noaa.gov/products/alerts.json',
  weather: 'https://api.open-meteo.com/v1/forecast'
    + '?latitude=33.8622&longitude=-118.3995'
    + '&current=temperature_2m,relative_humidity_2m,wind_speed_10m,wind_direction_10m,wind_gusts_10m,cloud_cover,precipitation,weather_code'
    + '&hourly=temperature_2m,precipitation_probability,precipitation,wind_speed_10m,wind_gusts_10m,cloud_cover,weather_code'
    + '&daily=sunrise,sunset'
    + '&temperature_unit=fahrenheit&wind_speed_unit=mph&precipitation_unit=inch'
    + '&timezone=America%2FLos_Angeles&forecast_days=2',
};
// SWPC publishes 10 cm flux and Kp on a ~3 hour cadence, so a 5 minute edge
// cache costs the operator no freshness and keeps the page off SWPC per view.
const SPACE_WEATHER_TTL = 300;
const SPACE_WEATHER_TIMEOUT_MS = 8000;
// products/alerts.json is the last 30 days of messages — roughly a megabyte.
// The page shows six rows, so trim here rather than shipping all of it.
const SPACE_WEATHER_ALERT_LIMIT = 12;
const SPACE_WEATHER_ALERT_CHARS = 1200;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === '/stats' || url.pathname === '/stats/') {
      return Response.redirect(url.origin + '/log/stats/', 301);
    }

    if (url.pathname === '/tools/night-desk' || url.pathname === '/tools/night-desk/') {
      return Response.redirect(url.origin + '/log/atlas/', 301);
    }

    // /roadmap/ was retired in 2026-08; the design language moved to /design/.
    if (url.pathname === '/roadmap' || url.pathname === '/roadmap/') {
      return Response.redirect(url.origin + '/', 301);
    }

    // /news/ (the ham desk) was retired in 2026-09; the operator does not use it.
    if (url.pathname === '/news' || url.pathname === '/news/') {
      return Response.redirect(url.origin + '/', 301);
    }

    const movedTool = url.pathname.match(/^\/tools\/([a-z]+)\/?$/);
    if (movedTool && MOVED_HAM_TOOLS.has(movedTool[1])) {
      return Response.redirect(url.origin + '/tools/ham/' + movedTool[1] + '/' + url.search, 301);
    }

    if (url.pathname === '/api/blog/publish') {
      if (request.method !== 'POST') {
        return json({ error: 'method not allowed' }, 405, { Allow: 'POST' });
      }
      return publishOwnerUpload(request, env);
    }

    if (url.pathname === '/api/space-weather') {
      return spaceWeather();
    }

    if (url.pathname === '/api/where') {
      if (request.method !== 'GET') {
        return json({ error: 'method not allowed' }, 405, { Allow: 'GET' });
      }
      return wherePosition(env);
    }

    if (url.pathname === '/api/pota-activations') {
      try {
        const resp = await fetch('https://api.pota.app/activation/N6CBL', {
          headers: { 'User-Agent': 'N6CBL.radio/1.0' },
        });
        if (!resp.ok) {
          return json({ error: 'upstream HTTP ' + resp.status }, 502);
        }
        const body = await resp.text();
        return new Response(body, {
          headers: {
            'Content-Type': 'application/json',
            'Cache-Control': 'public, max-age=300',
          },
        });
      } catch (err) {
        return json({ error: err.message }, 502);
      }
    }

    const assetResponse = await env.ASSETS.fetch(request);
    if (assetResponse.status !== 404) return assetResponse;
    return notFoundPage(env, request, assetResponse);
  },
};

// Browser navigations never reach this Worker (compat date ≥ 2025-04-01), so
// unknown paths are served by assets `not_found_handling: "404-page"` from
// /404.html. Non-navigation fetches (curl, fetch()) still land here; without
// this fallback they used to get HTTP 404 with an empty body.
async function notFoundPage(env, request, assetResponse) {
  const notFound = await env.ASSETS.fetch(new URL('/404.html', request.url));
  if (!notFound.ok) return assetResponse;
  return new Response(notFound.body, {
    status: 404,
    statusText: 'Not Found',
    headers: { 'Content-Type': 'text/html; charset=utf-8' },
  });
}

// Collect every propagation feed into one response. A feed that fails becomes
// { ok: false, error } instead of taking the response down with it, so the page
// can render what did arrive and name what did not.
async function spaceWeather() {
  const names = Object.keys(SPACE_WEATHER_FEEDS);
  const results = await Promise.all(names.map((name) => fetchFeed(SPACE_WEATHER_FEEDS[name])));

  const feeds = {};
  names.forEach((name, i) => {
    const result = results[i];
    feeds[name] = result.ok && name === 'alerts'
      ? { ok: true, data: trimSpaceWeatherAlerts(result.data) }
      : result;
  });

  const live = names.filter((name) => feeds[name].ok).length;
  return json(
    {
      generated: new Date().toISOString(),
      feeds_total: names.length,
      feeds_live: live,
      feeds,
    },
    live ? 200 : 502,
    { 'Cache-Control': `public, max-age=${SPACE_WEATHER_TTL}` },
  );
}

async function fetchFeed(url) {
  try {
    const resp = await fetch(url, {
      headers: {
        'User-Agent': 'N6CBL.radio/1.0 (+https://n6cbl.radio/propagation/)',
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(SPACE_WEATHER_TIMEOUT_MS),
      cf: { cacheTtl: SPACE_WEATHER_TTL, cacheEverything: true },
    });
    if (!resp.ok) return { ok: false, error: `upstream HTTP ${resp.status}` };
    return { ok: true, data: await resp.json() };
  } catch (err) {
    if (err && err.name === 'TimeoutError') {
      return { ok: false, error: `upstream timeout after ${SPACE_WEATHER_TIMEOUT_MS} ms` };
    }
    return { ok: false, error: (err && err.message) || 'upstream unreachable' };
  }
}

// SWPC issue timestamps are "YYYY-MM-DD HH:MM:SS.sss" UTC, which sort
// lexicographically, so sort explicitly rather than trusting the file order.
// The other SWPC products renamed their keys under us, so read the timestamp
// and product id through aliases: filtering on one exact spelling would drop
// every alert silently and read on the page as a quiet sun.
function alertStamp(alert) {
  return String((alert && (alert.issue_datetime || alert.issue_time || alert.time_tag)) || '');
}

function trimSpaceWeatherAlerts(data) {
  if (!Array.isArray(data)) return [];
  return data
    .filter((alert) => alert && typeof alert === 'object' && alertStamp(alert))
    .sort((a, b) => alertStamp(b).localeCompare(alertStamp(a)))
    .slice(0, SPACE_WEATHER_ALERT_LIMIT)
    .map((alert) => ({
      issue_datetime: alertStamp(alert),
      product_id: alert.product_id || alert.product || '',
      message: String(alert.message || '').slice(0, SPACE_WEATHER_ALERT_CHARS),
    }));
}

// Portable APRS for /where/. The browser only ever sees this JSON.
// aprs.fi terms (https://aprs.fi/page/api): credit and link back, identify
// this site in the User-Agent, fetch only when a visitor asks, cache the
// result, back off when the upstream fails. There is no scheduled poll.
// The API key stays in the Worker secret APRSFI_API_KEY. The upstream URL
// carries that key, so this fetch is not put in the edge cache — only the
// filtered track is. HOME_LAT / HOME_LON / HOME_RADIUS_M are secrets too.
// Missing key or missing geofence publishes no positions.
const WHERE_CACHE_URL = 'https://cache.internal/n6cbl-where-track';

async function wherePosition(env) {
  const now = Date.now();
  const stored = await readWhereStore();
  const plan = planWhere(env, stored, now);

  if (plan.action === 'suppress') {
    const missingKey = !(env && typeof env.APRSFI_API_KEY === 'string' && env.APRSFI_API_KEY.trim());
    console.log(missingKey ? 'where: APRSFI_API_KEY unset' : 'where: home geofence unset or invalid');
    return whereJson(publicPayload({
      calls: plan.calls,
      track: [],
      nowMs: now,
      upstreamOk: false,
      reason: 'unconfigured',
    }));
  }

  let record = stored || { points: [], fetchedAt: 0, nextFetchAt: 0, failCount: 0, upstreamOk: true };
  let incoming = [];
  if (plan.action === 'fetch') {
    const result = await fetchAprs(plan.calls, env.APRSFI_API_KEY.trim());
    if (result.ok) {
      incoming = result.points;
      record = {
        points: record.points,
        fetchedAt: now,
        nextFetchAt: 0,
        failCount: 0,
        upstreamOk: true,
      };
    } else {
      const failCount = (record.failCount || 0) + 1;
      console.log('where: ' + result.error);
      record = {
        points: record.points,
        fetchedAt: record.fetchedAt || 0,
        nextFetchAt: now + backoffMs(failCount),
        failCount,
        upstreamOk: false,
      };
    }
  }

  const points = mergeTrack(record.points, incoming, plan.fence, now);
  record.points = points;
  await writeWhereStore(record);

  return whereJson(publicPayload({
    calls: plan.calls,
    track: points,
    nowMs: now,
    upstreamOk: record.upstreamOk !== false,
    reason: 'no-beacon',
  }));
}

function whereJson(payload) {
  return json(payload, 200, {
    'Cache-Control': `public, max-age=${UPSTREAM_TTL_SECONDS}`,
  });
}

async function readWhereStore() {
  try {
    const hit = await caches.default.match(new Request(WHERE_CACHE_URL));
    if (!hit) return null;
    const data = await hit.json();
    if (!data || !Array.isArray(data.points)) return null;
    return data;
  } catch (err) {
    console.log('where: cache read failed');
    return null;
  }
}

async function writeWhereStore(record) {
  try {
    const response = new Response(JSON.stringify(record), {
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': `public, max-age=${TRACK_STORE_SECONDS}`,
      },
    });
    await caches.default.put(new Request(WHERE_CACHE_URL), response);
  } catch (err) {
    console.log('where: cache write failed');
  }
}

async function fetchAprs(calls, apiKey) {
  const url = new URL('https://api.aprs.fi/api/get');
  url.searchParams.set('name', calls.join(','));
  url.searchParams.set('what', 'loc');
  url.searchParams.set('apikey', apiKey);
  url.searchParams.set('format', 'json');
  try {
    const resp = await fetch(url, {
      headers: {
        'User-Agent': 'N6CBL.radio/1.0 (+https://n6cbl.radio/where/)',
        Accept: 'application/json',
      },
      redirect: 'manual',
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
    if (!resp.ok) return { ok: false, error: `upstream HTTP ${resp.status}` };
    let data;
    try {
      data = await resp.json();
    } catch (err) {
      return { ok: false, error: 'upstream not json' };
    }
    if (!data || data.result !== 'ok') {
      logAprsFailure(data && data.description);
      return { ok: false, error: 'upstream rejected the query' };
    }
    const entries = Array.isArray(data.entries) ? data.entries : [];
    const points = [];
    for (const entry of entries) {
      const point = normalizeEntry(entry);
      if (point) points.push(point);
    }
    return { ok: true, points };
  } catch (err) {
    if (err && err.name === 'TimeoutError') return { ok: false, error: 'upstream timeout' };
    return { ok: false, error: 'upstream unreachable' };
  }
}

function logAprsFailure(description) {
  const text = String(description || '');
  if (/auth/i.test(text)) console.log('where: aprs.fi authentication failed');
  else if (/limit|quota|rate/i.test(text)) console.log('where: aprs.fi rate limit');
  else console.log('where: aprs.fi query failed');
}

async function publishOwnerUpload(request, env) {
  const payloadResult = await readPublisherPayload(request, env);
  if (payloadResult.response) return payloadResult.response;

  return publishBlogPostPayload(payloadResult.payload, env);
}

async function publishBlogPost(request, env) {
  const payloadResult = await readPublisherPayload(request, env);
  if (payloadResult.response) return payloadResult.response;
  return publishBlogPostPayload(payloadResult.payload, env);
}

async function publishBlogPostPayload(payload, env) {
  const photoUploads = normalizePhotoUploads(payload);
  const post = normalizePost(payload, photoUploads, new Date());
  const problems = validatePost(post, photoUploads);
  if (problems.length) return json({ error: problems.join('; ') }, 400);

  const branch = env.GITHUB_BRANCH || 'main';
  const postPath = `content/blog/${post.date}-${post.slug}.json`;
  const postContent = JSON.stringify(post, null, 2) + '\n';

  const exists = await githubFetch(contentsEndpoint(env, postPath) + `?ref=${encodeURIComponent(branch)}`, env);
  if (exists.status === 200) {
    return json({ error: `${postPath} already exists` }, 409);
  }
  if (exists.status !== 404) {
    return json({ error: `GitHub lookup failed with HTTP ${exists.status}` }, 502);
  }

  const imagePaths = photoUploads.map((photo) => `images/blog/${post.date}-${post.slug}/${photo.fileName}`);
  const duplicatePath = firstDuplicate(imagePaths);
  if (duplicatePath) return json({ error: `duplicate image path ${duplicatePath}` }, 400);

  for (const imagePath of imagePaths) {
    const imageExists = await githubFetch(contentsEndpoint(env, imagePath) + `?ref=${encodeURIComponent(branch)}`, env);
    if (imageExists.status === 200) return json({ error: `${imagePath} already exists` }, 409);
    if (imageExists.status !== 404) {
      return json({ error: `GitHub lookup failed for ${imagePath} with HTTP ${imageExists.status}` }, 502);
    }
  }

  const commitResult = await commitFiles(env, branch, `Add ${post.title} blog post`, [
    { path: postPath, content: toBase64(postContent), encoding: 'base64' },
    ...photoUploads.map((photo) => ({
      path: `images/blog/${post.date}-${post.slug}/${photo.fileName}`,
      content: photo.contentBase64,
      encoding: 'base64',
    })),
  ]);

  if (commitResult.error) return json({ error: commitResult.error }, commitResult.status || 502);

  return json({
    status: 'committed',
    filePath: postPath,
    imagePaths,
    commitSha: commitResult.sha,
    commitUrl: commitResult.htmlUrl,
    postUrl: `/blog/#post-${post.date}-${post.slug}`,
  }, 201);
}

async function readPublisherPayload(request, env) {
  const authProblem = authorizePublisher(request, env);
  if (authProblem) return { response: json({ error: authProblem }, 403) };

  if (!env.GITHUB_TOKEN || !env.GITHUB_REPO) {
    return { response: json({ error: 'GITHUB_TOKEN and GITHUB_REPO are required' }, 500) };
  }

  const length = Number(request.headers.get('content-length') || 0);
  if (length > MAX_REQUEST_BYTES) return { response: json({ error: 'payload too large' }, 413) };

  try {
    return { payload: await request.json() };
  } catch (err) {
    return { response: json({ error: 'invalid JSON payload' }, 400) };
  }
}

function normalizePost(payload, photoUploads, publishedAtDate) {
  const date = stringValue(payload.date);
  const slug = slugify(stringValue(payload.slug || payload.title));
  return {
    date,
    publishedAt: publishedAtDate.toISOString(),
    title: stringValue(payload.title),
    slug,
    type: stringValue(payload.type || 'FIELD REPORT').toUpperCase(),
    tags: Array.isArray(payload.tags) ? payload.tags.map(stringValue).filter(Boolean) : [],
    context: stringValue(payload.context),
    body: Array.isArray(payload.body) ? payload.body.map(stringValue).filter(Boolean) : [],
    photos: photoUploads.map((photo) => ({
      src: `/images/blog/${date}-${slug}/${photo.fileName}`,
      alt: photo.alt,
      caption: photo.caption,
      width: photo.width,
      height: photo.height,
    })),
  };
}

function normalizePhotoUploads(payload) {
  if (!Array.isArray(payload.photos)) return [];
  return payload.photos.map((photo) => ({
    fileName: fileNameValue(photo.fileName || photo.name),
    mimeType: stringValue(photo.mimeType || photo.type).toLowerCase(),
    size: Number(photo.size || 0),
    width: Number(photo.width || 0) || undefined,
    height: Number(photo.height || 0) || undefined,
    alt: stringValue(photo.alt || photo.caption || photo.fileName || photo.name),
    caption: stringValue(photo.caption || photo.alt || photo.fileName || photo.name),
    contentBase64: compactBase64(photo.contentBase64 || photo.data || ''),
  })).filter((photo) => photo.fileName || photo.contentBase64 || photo.caption);
}

function validatePost(post, photoUploads) {
  const problems = [];
  if (!/^\d{4}-\d{2}-\d{2}$/.test(post.date)) problems.push('date must be YYYY-MM-DD');
  if (!post.title) problems.push('title is required');
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(post.slug)) problems.push('slug must be lowercase hyphenated text');
  if (!post.context) problems.push('context is required');
  if (!post.body.length) problems.push('body is required');
  if (JSON.stringify(post).length > MAX_POST_BYTES) problems.push('post metadata is too large');

  let imageBytes = 0;
  photoUploads.forEach((photo, index) => {
    const label = `photo ${index + 1}`;
    if (!photo.fileName) problems.push(`${label} file name is required`);
    if (!IMAGE_FILE_PATTERN.test(photo.fileName)) problems.push(`${label} needs a safe image filename`);
    if (!isAllowedImage(photo)) problems.push(`${label} must be JPEG, PNG, WebP, GIF, HEIC, or HEIF`);
    if (!photo.contentBase64 || !isBase64(photo.contentBase64)) problems.push(`${label} has invalid image data`);
    if (!photo.caption) problems.push(`${label} caption is required`);
    if (!photo.alt) problems.push(`${label} alt text is required`);
    const actualBytes = photo.size || base64Bytes(photo.contentBase64);
    if (actualBytes > MAX_IMAGE_BYTES) problems.push(`${label} exceeds 25 MB`);
    imageBytes += actualBytes;
  });
  if (imageBytes > MAX_PUBLISH_BYTES - MAX_POST_BYTES) problems.push('combined image payload exceeds 75 MB');
  return problems;
}

async function commitFiles(env, branch, message, files) {
  const encodedBranch = encodeURIComponent(branch);
  const readRefEndpoint = `https://api.github.com/repos/${env.GITHUB_REPO}/git/ref/heads/${encodedBranch}`;
  const updateRefEndpoint = `https://api.github.com/repos/${env.GITHUB_REPO}/git/refs/heads/${encodedBranch}`;
  const refResponse = await githubFetch(readRefEndpoint, env);
  const ref = await refResponse.json().catch(() => ({}));
  if (!refResponse.ok) {
    return githubFailure('GitHub branch lookup failed', refResponse, ref, { branch });
  }

  const commitResponse = await githubFetch(ref.object.url, env);
  const parentCommit = await commitResponse.json().catch(() => ({}));
  if (!commitResponse.ok) {
    return githubFailure('GitHub parent commit lookup failed', commitResponse, parentCommit, { branch });
  }

  const tree = [];
  for (const file of files) {
    const blobResponse = await githubFetch(`https://api.github.com/repos/${env.GITHUB_REPO}/git/blobs`, env, {
      method: 'POST',
      body: JSON.stringify({ content: file.content, encoding: file.encoding || 'base64' }),
    });
    const blob = await blobResponse.json().catch(() => ({}));
    if (!blobResponse.ok) {
      return githubFailure('GitHub blob create failed', blobResponse, blob, { path: file.path });
    }
    tree.push({ path: file.path, mode: '100644', type: 'blob', sha: blob.sha });
  }

  const treeResponse = await githubFetch(`https://api.github.com/repos/${env.GITHUB_REPO}/git/trees`, env, {
    method: 'POST',
    body: JSON.stringify({ base_tree: parentCommit.tree.sha, tree }),
  });
  const newTree = await treeResponse.json().catch(() => ({}));
  if (!treeResponse.ok) {
    return githubFailure('GitHub tree create failed', treeResponse, newTree, { fileCount: files.length });
  }

  const newCommitResponse = await githubFetch(`https://api.github.com/repos/${env.GITHUB_REPO}/git/commits`, env, {
    method: 'POST',
    body: JSON.stringify({
      message,
      tree: newTree.sha,
      parents: [ref.object.sha],
      committer: env.GITHUB_COMMITTER_NAME && env.GITHUB_COMMITTER_EMAIL ? {
        name: env.GITHUB_COMMITTER_NAME,
        email: env.GITHUB_COMMITTER_EMAIL,
      } : undefined,
    }),
  });
  const newCommit = await newCommitResponse.json().catch(() => ({}));
  if (!newCommitResponse.ok) {
    return githubFailure('GitHub commit create failed', newCommitResponse, newCommit, { fileCount: files.length });
  }

  const updateResponse = await githubFetch(updateRefEndpoint, env, {
    method: 'PATCH',
    body: JSON.stringify({ sha: newCommit.sha }),
  });
  const update = await updateResponse.json().catch(() => ({}));
  if (!updateResponse.ok) {
    return githubFailure('GitHub branch update failed', updateResponse, update, { branch });
  }

  return { sha: newCommit.sha, htmlUrl: newCommit.html_url };
}

function githubFailure(action, response, body, context = {}) {
  const message = stringValue(body.message) || response.statusText || 'GitHub request failed';
  const contextText = Object.entries(context)
    .filter(([, value]) => value !== undefined && value !== '')
    .map(([key, value]) => `${key}=${value}`)
    .join(', ');
  const hint = response.status === 404
    ? '; confirm GITHUB_REPO points at the repository and GITHUB_TOKEN can access it with contents write permission'
    : '';
  return {
    error: `${action}${contextText ? ` (${contextText})` : ''}: ${message} (HTTP ${response.status})${hint}`,
    status: 502,
  };
}

function isAllowedImage(photo) {
  return IMAGE_MIME_TYPES.has(photo.mimeType) || IMAGE_FILE_PATTERN.test(photo.fileName);
}

function contentsEndpoint(env, filePath) {
  const apiPath = encodeURIComponent(filePath).replace(/%2F/g, '/');
  return `https://api.github.com/repos/${env.GITHUB_REPO}/contents/${apiPath}`;
}

function authorizePublisher(request, env) {
  const identity = getAccessEmail(request);
  if (!identity) return 'Cloudflare Access identity is required';

  const allowedEmails = emailList(env.ALLOWED_EMAILS || env.ALLOWED_EMAIL);
  if (allowedEmails.length && !allowedEmails.includes(identity.toLowerCase())) {
    return 'Cloudflare Access identity is not authorized';
  }

  return '';
}

function getAccessEmail(request) {
  return request.headers.get('Cf-Access-Authenticated-User-Email')
    || request.headers.get('cf-access-authenticated-user-email')
    || '';
}

function emailList(value) {
  return String(value || '')
    .split(',')
    .map((email) => email.trim().toLowerCase())
    .filter(Boolean);
}

function githubFetch(url, env, init = {}) {
  return fetch(url, {
    ...init,
    headers: {
      'Accept': 'application/vnd.github+json',
      'Authorization': `Bearer ${env.GITHUB_TOKEN}`,
      'Content-Type': 'application/json',
      'User-Agent': 'N6CBL.radio publisher',
      'X-GitHub-Api-Version': '2022-11-28',
      ...(init.headers || {}),
    },
  });
}

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json',
      ...extraHeaders,
    },
  });
}

function stringValue(value) {
  return String(value || '').trim();
}

function fileNameValue(value) {
  return stringValue(value)
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .replace(/^\.+/, '');
}

function compactBase64(value) {
  return stringValue(value).replace(/^data:[^;]+;base64,/, '').replace(/\s/g, '');
}

function isBase64(value) {
  return /^[A-Za-z0-9+/]+={0,2}$/.test(value) && value.length % 4 === 0;
}

function base64Bytes(value) {
  const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0;
  return Math.floor(value.length * 3 / 4) - padding;
}

function firstDuplicate(values) {
  const seen = new Set();
  for (const value of values) {
    if (seen.has(value)) return value;
    seen.add(value);
  }
  return '';
}

function slugify(text) {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'untitled';
}

function toBase64(text) {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}
