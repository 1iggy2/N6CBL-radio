import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  backoffMs,
  haversineMeters,
  isWithheld,
  mergeTrack,
  normalizeEntry,
  parseCalls,
  parseGeofence,
  planWhere,
  publicPayload,
  shouldFetch,
  UPSTREAM_TTL_MS,
} from '../where-filter.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NOW = 1_700_000_000 * 1000;
// Synthetic. Not a place, and not the operator's geofence — that lives in
// Worker secrets and is never written down in this repo.
const FENCE = { lat: 12.34567, lon: 98.76543, radiusM: 1000 };

function destination(lat, lon, distanceM, bearingDeg) {
  const R = 6371000;
  const delta = distanceM / R;
  const theta = (bearingDeg * Math.PI) / 180;
  const phi1 = (lat * Math.PI) / 180;
  const lambda1 = (lon * Math.PI) / 180;
  const phi2 = Math.asin(
    Math.sin(phi1) * Math.cos(delta) + Math.cos(phi1) * Math.sin(delta) * Math.cos(theta),
  );
  const lambda2 = lambda1 + Math.atan2(
    Math.sin(theta) * Math.sin(delta) * Math.cos(phi1),
    Math.cos(delta) - Math.sin(phi1) * Math.sin(phi2),
  );
  return { lat: (phi2 * 180) / Math.PI, lon: (lambda2 * 180) / Math.PI };
}

function entry(lat, lng, extra = {}) {
  return normalizeEntry({
    name: extra.call || 'N6CBL-7',
    lat: String(lat),
    lng: String(lng),
    time: String(extra.time || 1_700_000_000),
    lasttime: String(extra.lasttime || extra.time || 1_700_000_000),
    comment: extra.comment,
    course: extra.course,
    speed: extra.speed,
    altitude: extra.altitude,
    path: extra.path,
  });
}

test('parseCalls defaults to the handheld and accepts extra SSIDs', () => {
  assert.deepEqual(parseCalls(undefined), ['N6CBL-7']);
  assert.deepEqual(parseCalls(''), ['N6CBL-7']);
  assert.deepEqual(parseCalls('n6cbl-7, n6cbl-9'), ['N6CBL-7', 'N6CBL-9']);
  assert.deepEqual(parseCalls('not a call, N6CBL-9'), ['N6CBL-9']);
  assert.deepEqual(parseCalls('!!!'), ['N6CBL-7']);
});

test('parseGeofence fails closed unless lat and lon are set', () => {
  assert.equal(parseGeofence({}), null);
  assert.equal(parseGeofence({ HOME_LAT: '12.5' }), null);
  assert.equal(parseGeofence({ HOME_LAT: 'nope', HOME_LON: '98.5' }), null);
  assert.equal(parseGeofence({ HOME_LAT: '12.5', HOME_LON: '98.5', HOME_RADIUS_M: '0' }), null);
  assert.equal(parseGeofence({ HOME_LAT: '12.5', HOME_LON: '98.5', HOME_RADIUS_M: 'wide' }), null);
  const fence = parseGeofence({ HOME_LAT: '12.5', HOME_LON: '98.5' });
  assert.deepEqual(fence, { lat: 12.5, lon: 98.5, radiusM: 1000 });
  const wider = parseGeofence({ HOME_LAT: '12.5', HOME_LON: '98.5', HOME_RADIUS_M: '1500' });
  assert.equal(wider.radiusM, 1500);
});

test('the geofence boundary is closed: on the circle is withheld', () => {
  const inside = destination(FENCE.lat, FENCE.lon, FENCE.radiusM - 1, 90);
  const edge = destination(FENCE.lat, FENCE.lon, FENCE.radiusM, 0);
  const outside = destination(FENCE.lat, FENCE.lon, FENCE.radiusM + 50, 180);
  assert.equal(isWithheld(inside.lat, inside.lon, FENCE), true);
  assert.ok(haversineMeters(edge.lat, edge.lon, FENCE.lat, FENCE.lon) <= FENCE.radiusM + 0.05);
  assert.equal(isWithheld(edge.lat, edge.lon, FENCE), true);
  assert.equal(isWithheld(outside.lat, outside.lon, FENCE), false);
  assert.equal(isWithheld(outside.lat, outside.lon, null), true);
});

test('a home fix is dropped even when it is the only fix, and the payload does not contain it', () => {
  const home = entry(FENCE.lat, FENCE.lon, { comment: 'at the apartment' });
  const awayPoint = destination(FENCE.lat, FENCE.lon, 2500, 45);
  const away = entry(awayPoint.lat, awayPoint.lon, { comment: 'park' });
  const track = mergeTrack([home], [away], FENCE, NOW);
  assert.equal(track.length, 1);
  assert.equal(track[0].comment, 'park');
  const payload = publicPayload({
    calls: ['N6CBL-7'],
    track,
    nowMs: NOW,
    upstreamOk: true,
  });
  assert.equal(payload.status, 'live');
  assert.equal(payload.stations.length, 1);
  const encoded = JSON.stringify(payload);
  assert.equal(encoded.includes(String(FENCE.lat)), false);
  assert.equal(encoded.includes(String(FENCE.lon)), false);
  assert.equal(encoded.includes('apartment'), false);
  assert.equal(encoded.includes('apikey'), false);
});

test('with no geofence every stored fix is dropped', () => {
  const away = entry(46.06, -83.79);
  assert.deepEqual(mergeTrack([away], [away], null, NOW), []);
  const payload = publicPayload({
    calls: ['N6CBL-7'],
    track: [],
    nowMs: NOW,
    upstreamOk: false,
    reason: 'unconfigured',
  });
  assert.equal(payload.status, 'empty');
  assert.equal(payload.reason, 'unconfigured');
  assert.deepEqual(payload.stations, []);
  assert.deepEqual(payload.track, []);
});

test('a fix older than 12 hours is not a current position', () => {
  const stale = entry(46.06, -83.79, { time: 1_700_000_000 - 13 * 3600 });
  const track = mergeTrack([], [stale], FENCE, NOW);
  assert.equal(track.length, 0);
  const payload = publicPayload({
    calls: ['N6CBL-7'],
    track: mergeTrack([], [entry(46.06, -83.79, { time: 1_700_000_000 - 13 * 3600 })], { lat: 0, lon: 0, radiusM: 1000 }, NOW),
    nowMs: NOW,
    upstreamOk: true,
  });
  assert.equal(payload.status, 'empty');
  assert.equal(payload.reason, 'no-beacon');
});

test('stationary jitter updates the same point instead of growing a trail', () => {
  const first = entry(46.06, -83.79, { time: 1_700_000_000 - 600, comment: 'old' });
  const nudged = destination(46.06, -83.79, 10, 90);
  const second = entry(nudged.lat, nudged.lon, { time: 1_700_000_000, comment: 'new' });
  const track = mergeTrack([first], [second], FENCE, NOW);
  assert.equal(track.length, 1);
  assert.equal(track[0].comment, 'new');
  assert.equal(track[0].lasttime, 1_700_000_000);
  assert.equal(track[0].lat, first.lat);
});

test('movement beyond the stationary threshold is kept, per callsign', () => {
  const start = entry(46.06, -83.79, { time: 1_700_000_000 - 600 });
  const moved = destination(46.06, -83.79, 200, 90);
  const next = entry(moved.lat, moved.lon, { time: 1_700_000_000 });
  const other = entry(40.1, -105.1, { call: 'N6CBL-9', time: 1_700_000_000 - 60 });
  const track = mergeTrack([start], [next, other], FENCE, NOW);
  assert.equal(track.length, 3);
  const payload = publicPayload({
    calls: ['N6CBL-7', 'N6CBL-9'],
    track,
    nowMs: NOW,
    upstreamOk: true,
  });
  assert.equal(payload.stations[0].call, 'N6CBL-7');
  assert.equal(payload.stations[1].call, 'N6CBL-9');
});

test('a cached home fix is removed when the fence is applied again', () => {
  const home = entry(FENCE.lat, FENCE.lon);
  const away = entry(46.06, -83.79);
  const track = mergeTrack([home, away], [], FENCE, NOW);
  assert.deepEqual(track.map((point) => point.lat), [away.lat]);
});

test('normalizeEntry rejects garbage and keeps a metric speed', () => {
  assert.equal(normalizeEntry(null), null);
  assert.equal(normalizeEntry({ name: 'N6CBL-7', lat: 'nope', lng: '1', time: '1700000000' }), null);
  const point = entry(46.062237, -83.79174, { course: 181.2, speed: 12.44, altitude: 180, path: 'WIDE1-1' });
  assert.equal(point.lat, 46.06224);
  assert.equal(point.course, 181);
  assert.equal(point.speed, 12.4);
  assert.equal(point.altitude, 180);
  assert.equal(point.path, 'WIDE1-1');
});

test('planWhere suppresses when the key or the geofence is missing, and never returns the key', () => {
  const env = { APRSFI_API_KEY: 'super-secret-key', HOME_LAT: '12.5', HOME_LON: '98.5', APRS_CALLS: 'N6CBL-7' };
  const ready = planWhere(env, null, NOW);
  assert.equal(ready.action, 'fetch');
  assert.equal(JSON.stringify(ready).includes('super-secret-key'), false);
  assert.equal(planWhere({ HOME_LAT: '12.5', HOME_LON: '98.5' }, null, NOW).action, 'suppress');
  assert.equal(planWhere({ APRSFI_API_KEY: '   ' }, null, NOW).action, 'suppress');
  assert.equal(planWhere({ APRSFI_API_KEY: 'k', HOME_LAT: '12.5' }, null, NOW).action, 'suppress');
});

test('upstream is not fetched again inside the cache window or a backoff', () => {
  assert.equal(shouldFetch(null, NOW), true);
  assert.equal(shouldFetch({ fetchedAt: NOW - 60_000, nextFetchAt: 0 }, NOW), false);
  assert.equal(shouldFetch({ fetchedAt: NOW - UPSTREAM_TTL_MS - 1, nextFetchAt: 0 }, NOW), true);
  assert.equal(shouldFetch({ fetchedAt: 0, nextFetchAt: NOW + 60_000 }, NOW), false);
  assert.equal(backoffMs(1), 5 * 60 * 1000);
  assert.equal(backoffMs(2), 10 * 60 * 1000);
  assert.equal(backoffMs(8), 30 * 60 * 1000);
});

test('the repo copies of the where path do not contain an API key or a geofence center', () => {
  const files = [
    'worker.js',
    'where-filter.js',
    'where/where.js',
    'where/index.html',
    'wrangler.jsonc',
    'README.md',
  ];
  const src = files.map((file) => fs.readFileSync(path.join(ROOT, file), 'utf8')).join('\n');
  assert.equal(/apikey=[A-Za-z0-9]/.test(src), false);
  assert.equal(/HOME_LAT\s*[:=]\s*['"]?-?\d/.test(src), false);
  assert.equal(/HOME_LON\s*[:=]\s*['"]?-?\d/.test(src), false);
  assert.equal(src.includes('super-secret'), false);
});
