/*
 * Pure filtering for /where/. No I/O, no secrets in the return values that
 * the page sees.
 *
 * aprs.fi's documented API (https://aprs.fi/page/api) has a location query
 * and nothing else — "if a function is not listed here, it is not there" —
 * so the latest fix is all the upstream will give. A short trail is the
 * fixes this worker has already fetched for a visitor, kept in the edge
 * cache. That is not a background archive: nothing polls aprs.fi on a timer.
 *
 * Privacy: a fix at or inside the home geofence is dropped here, before a
 * payload is built. If the geofence is missing or invalid, every fix is
 * dropped. The geofence center is never copied into the payload.
 */

export const DEFAULT_CALLS = ['N6CBL-7'];
export const DEFAULT_RADIUS_M = 1000;
export const RECENT_MS = 12 * 60 * 60 * 1000;
export const TRACK_MAX_POINTS = 48;
export const UPSTREAM_TTL_MS = 180 * 1000;
export const UPSTREAM_TTL_SECONDS = 180;
export const TRACK_STORE_SECONDS = 12 * 60 * 60;
export const STATIONARY_M = 30;
export const FAIL_BASE_MS = 5 * 60 * 1000;
export const FAIL_MAX_MS = 30 * 60 * 1000;
export const UPSTREAM_TIMEOUT_MS = 8000;

const CALL_RE = /^[A-Z0-9]{1,6}(?:-\d{1,2})?$/;
const MAX_CALLS = 20;

function numberOrNull(value) {
  if (value == null) return null;
  if (typeof value === 'string' && value.trim() === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function unixOrNull(value) {
  const n = numberOrNull(value);
  if (n == null || n < 1e9 || n > 4e9) return null;
  return Math.round(n);
}

function stringField(value) {
  if (value == null) return '';
  return String(value).replace(/\s+/g, ' ').trim();
}

function roundCoord(n) {
  return Math.round(n * 1e5) / 1e5;
}

export function parseCalls(raw) {
  const source = raw == null || String(raw).trim() === ''
    ? DEFAULT_CALLS.join(',')
    : String(raw);
  const out = [];
  for (const part of source.split(',')) {
    const call = part.trim().toUpperCase();
    if (!CALL_RE.test(call) || out.includes(call)) continue;
    out.push(call);
    if (out.length === MAX_CALLS) break;
  }
  return out.length ? out : DEFAULT_CALLS.slice();
}

/*
 * HOME_LAT and HOME_LON are required. HOME_RADIUS_M defaults to 1 km.
 * Anything incomplete, non-numeric, or out of range returns null, and the
 * caller must then publish no positions.
 */
export function parseGeofence(env) {
  const lat = numberOrNull(env && env.HOME_LAT);
  const lon = numberOrNull(env && env.HOME_LON);
  if (lat == null || lon == null) return null;
  if (lat < -90 || lat > 90 || lon < -180 || lon > 180) return null;
  const radiusRaw = env && env.HOME_RADIUS_M;
  const radiusUnset = radiusRaw == null || String(radiusRaw).trim() === '';
  const radiusM = radiusUnset ? DEFAULT_RADIUS_M : numberOrNull(radiusRaw);
  if (radiusM == null || radiusM <= 0 || radiusM > 100000) return null;
  return { lat, lon, radiusM };
}

export function haversineMeters(lat1, lon1, lat2, lon2) {
  const R = 6371000;
  const p1 = (lat1 * Math.PI) / 180;
  const p2 = (lat2 * Math.PI) / 180;
  const dphi = ((lat2 - lat1) * Math.PI) / 180;
  const dl = ((lon2 - lon1) * Math.PI) / 180;
  const a = Math.sin(dphi / 2) ** 2
    + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}

export function isWithheld(lat, lon, fence) {
  if (!fence) return true;
  return haversineMeters(lat, lon, fence.lat, fence.lon) <= fence.radiusM;
}

export function normalizeEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const lat = numberOrNull(entry.lat);
  const lng = numberOrNull(entry.lng != null ? entry.lng : entry.lon);
  const call = String(entry.name || entry.call || '').trim().toUpperCase();
  const time = unixOrNull(entry.time);
  const lasttime = unixOrNull(entry.lasttime) || time;
  if (lat == null || lng == null || lat < -90 || lat > 90 || lng < -180 || lng > 180) return null;
  if (!CALL_RE.test(call) || time == null || lasttime == null) return null;
  const point = {
    call,
    lat: roundCoord(lat),
    lng: roundCoord(lng),
    time,
    lasttime: Math.max(time, lasttime),
  };
  const comment = stringField(entry.comment);
  if (comment) point.comment = comment.slice(0, 200);
  const path = stringField(entry.path);
  if (path) point.path = path.slice(0, 120);
  const course = numberOrNull(entry.course);
  if (course != null && course >= 0 && course <= 360) point.course = Math.round(course);
  const speed = numberOrNull(entry.speed);
  if (speed != null && speed >= 0 && speed < 2000) point.speed = Math.round(speed * 10) / 10;
  const altitude = numberOrNull(entry.altitude);
  if (altitude != null && altitude > -500 && altitude < 20000) point.altitude = Math.round(altitude);
  return point;
}

function outsideFence(points, fence) {
  if (!fence) return [];
  const kept = [];
  for (const point of points) {
    if (!point || typeof point.lat !== 'number' || typeof point.lng !== 'number') continue;
    if (isWithheld(point.lat, point.lng, fence)) continue;
    kept.push(point);
  }
  return kept;
}

export function mergeTrack(previous, incoming, fence, nowMs) {
  const recent = (point) => nowMs - point.lasttime * 1000 <= RECENT_MS;
  const prior = outsideFence(Array.isArray(previous) ? previous : [], fence).filter(recent);
  const fresh = outsideFence(Array.isArray(incoming) ? incoming : [], fence)
    .filter(recent)
    .sort((a, b) => a.time - b.time || a.call.localeCompare(b.call));
  const byCall = new Map();
  for (const point of prior) {
    const list = byCall.get(point.call) || [];
    list.push(point);
    byCall.set(point.call, list);
  }
  for (const point of fresh) {
    const list = byCall.get(point.call) || [];
    const last = list[list.length - 1];
    if (last && haversineMeters(last.lat, last.lng, point.lat, point.lng) <= STATIONARY_M) {
      list[list.length - 1] = {
        ...last,
        lasttime: Math.max(last.lasttime, point.lasttime),
        comment: point.comment || last.comment,
        path: point.path || last.path,
        course: point.course != null ? point.course : last.course,
        speed: point.speed != null ? point.speed : last.speed,
        altitude: point.altitude != null ? point.altitude : last.altitude,
      };
    } else if (!last || point.time >= last.time) {
      list.push(point);
    }
    byCall.set(point.call, list.slice(-TRACK_MAX_POINTS));
  }
  const merged = [];
  for (const list of byCall.values()) merged.push(...list);
  merged.sort((a, b) => a.time - b.time || a.call.localeCompare(b.call));
  return merged;
}

export function recentStations(track, nowMs) {
  const latest = new Map();
  for (const point of track) {
    if (nowMs - point.lasttime * 1000 > RECENT_MS) continue;
    const prev = latest.get(point.call);
    if (!prev || point.lasttime >= prev.lasttime) latest.set(point.call, point);
  }
  return [...latest.values()].sort((a, b) => b.lasttime - a.lasttime || a.call.localeCompare(b.call));
}

/*
 * `stored` is the edge-cache record, or null. A missing record fetches.
 * A backoff window (nextFetchAt) blocks the fetch even when fetchedAt is 0,
 * so a dead upstream is not retried on every page view.
 */
export function shouldFetch(stored, nowMs) {
  if (!stored) return true;
  if (stored.nextFetchAt && nowMs < stored.nextFetchAt) return false;
  if (!stored.fetchedAt) return true;
  return nowMs >= stored.fetchedAt + UPSTREAM_TTL_MS;
}

export function backoffMs(failCount) {
  if (failCount < 1) return 0;
  return Math.min(FAIL_MAX_MS, FAIL_BASE_MS * 2 ** (failCount - 1));
}

/*
 * action 'suppress' means publish nothing: missing key, or missing/invalid
 * geofence. The API key is never part of this object.
 */
export function planWhere(env, stored, nowMs) {
  const calls = parseCalls(env && env.APRS_CALLS);
  const fence = parseGeofence(env);
  const key = env && typeof env.APRSFI_API_KEY === 'string' ? env.APRSFI_API_KEY.trim() : '';
  if (!key || !fence) return { action: 'suppress', calls };
  return {
    action: shouldFetch(stored, nowMs) ? 'fetch' : 'cache',
    calls,
    fence,
  };
}

export function publicPayload({ calls, track, nowMs, upstreamOk, reason }) {
  const points = Array.isArray(track) ? track : [];
  const stations = recentStations(points, nowMs);
  const visible = new Set(stations.map((station) => station.call));
  const trail = points.filter((point) => visible.has(point.call));
  const status = stations.length ? 'live' : 'empty';
  let publicReason = null;
  if (status === 'empty') publicReason = reason || (upstreamOk ? 'no-beacon' : 'upstream');
  return {
    ok: true,
    status,
    reason: publicReason,
    generated: new Date(nowMs).toISOString(),
    upstream: upstreamOk ? 'ok' : 'unavailable',
    recent_hours: RECENT_MS / 3600000,
    cache_seconds: UPSTREAM_TTL_SECONDS,
    calls,
    stations,
    track: trail,
    source: 'https://aprs.fi/',
  };
}
