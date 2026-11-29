/*
 * /where/ — draw the filtered beacon the worker already published.
 * This file never sees the API key or the home geofence. If /api/where is
 * empty, the page stays on "No recent beacon".
 */
(function () {
  'use strict';

  var TILE = 256;
  var MIN_ZOOM = 3;
  var MAX_ZOOM = 16;
  var FIT_ZOOM = 14;
  var summaryEl = document.getElementById('where-summary');
  var statusEl = document.getElementById('where-status');
  var factsEl = document.getElementById('where-facts');
  var factsBody = document.getElementById('where-facts-body');
  var noteEl = document.getElementById('where-note');
  var mapEl = document.getElementById('where-map');
  var tilesEl = document.getElementById('where-tiles');
  var overlayEl = document.getElementById('where-overlay');
  var emptyEl = document.getElementById('where-empty');
  var trailEl = document.getElementById('where-trail');
  var trailBody = document.getElementById('where-trail-body');
  var trailMeta = document.getElementById('where-trail-meta');
  var zoomEl = document.getElementById('where-zoom');
  var controlsEl = document.getElementById('where-controls');
  var SVGNS = 'http://www.w3.org/2000/svg';

  var state = { lat: 0, lon: 0, zoom: FIT_ZOOM, userMoved: false };
  var points = [];
  var haveFix = false;
  var refreshMs = 180000;
  var timer = 0;
  var dragging = null;

  function project(lat, lon, zoom) {
    var n = Math.pow(2, zoom);
    var x = ((lon + 180) / 360) * n * TILE;
    var clamped = Math.max(-85, Math.min(85, lat));
    var rad = clamped * Math.PI / 180;
    var y = (1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2 * n * TILE;
    return { x: x, y: y };
  }

  function unproject(x, y, zoom) {
    var n = Math.pow(2, zoom);
    var lon = (x / (n * TILE)) * 360 - 180;
    var lat = Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / (n * TILE)))) * 180 / Math.PI;
    return { lat: lat, lon: lon };
  }

  function formatPacific(unixSeconds) {
    var date = new Date(unixSeconds * 1000);
    var day = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Los_Angeles',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(date);
    var clock = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'America/Los_Angeles',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).format(date);
    var zone = 'PT';
    var parts = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Los_Angeles',
      timeZoneName: 'short',
    }).formatToParts(date);
    for (var i = 0; i < parts.length; i++) {
      if (parts[i].type === 'timeZoneName' && parts[i].value) zone = parts[i].value;
    }
    return day + ' ' + clock + ' ' + zone;
  }

  function ageLabel(unixSeconds) {
    var minutes = Math.round((Date.now() - unixSeconds * 1000) / 60000);
    if (minutes <= 0) return 'just now';
    if (minutes < 60) return minutes + ' min ago';
    var hours = Math.floor(minutes / 60);
    var rest = minutes % 60;
    return hours + ' h ' + rest + ' min ago';
  }

  function maidenhead(lat, lon) {
    var x = lon + 180;
    var y = lat + 90;
    var field = String.fromCharCode(65 + Math.floor(x / 20)) + String.fromCharCode(65 + Math.floor(y / 10));
    x %= 20;
    y %= 10;
    var square = String(Math.floor(x / 2)) + String(Math.floor(y));
    x %= 2;
    y %= 1;
    var sub = String.fromCharCode(97 + Math.floor(x * 12)) + String.fromCharCode(97 + Math.floor(y * 24));
    return field + square + sub;
  }

  function formatLat(lat) {
    return Math.abs(lat).toFixed(5) + '° ' + (lat >= 0 ? 'N' : 'S');
  }

  function formatLon(lon) {
    return Math.abs(lon).toFixed(5) + '° ' + (lon >= 0 ? 'E' : 'W');
  }

  function speedLabel(kmh) {
    if (kmh == null || !isFinite(kmh)) return '';
    var mph = kmh * 0.621371;
    return Math.round(mph) + ' mph (' + (Math.round(kmh * 10) / 10) + ' km/h)';
  }

  function altLabel(meters) {
    if (meters == null || !isFinite(meters)) return '';
    return Math.round(meters) + ' m (' + Math.round(meters * 3.28084) + ' ft)';
  }

  function clearChildren(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function addFact(label, value) {
    if (value == null || value === '') return;
    var row = document.createElement('tr');
    var th = document.createElement('th');
    th.scope = 'row';
    th.textContent = label;
    var td = document.createElement('td');
    td.textContent = value;
    row.appendChild(th);
    row.appendChild(td);
    factsBody.appendChild(row);
  }

  function showEmpty(tag) {
    haveFix = false;
    points = [];
    summaryEl.textContent = 'No recent beacon';
    summaryEl.classList.add('is-empty');
    statusEl.textContent = tag || 'no beacon';
    statusEl.classList.remove('live');
    factsEl.hidden = true;
    clearChildren(factsBody);
    mapEl.hidden = true;
    emptyEl.hidden = false;
    if (controlsEl) controlsEl.hidden = true;
    trailEl.hidden = true;
    clearChildren(trailBody);
    if (trailMeta) trailMeta.textContent = '0 points';
    clearChildren(tilesEl);
    clearChildren(overlayEl);
    if (zoomEl) zoomEl.textContent = '';
  }

  function setNote(calls, recentHours) {
    var tracked = calls && calls.length ? calls.join(', ') : 'N6CBL-7';
    var hours = recentHours || 12;
    noteEl.textContent = '';
    noteEl.appendChild(document.createTextNode(
      'Tracked ' + tracked + '. N6CBL-7 is the TH-D75A handheld. '
      + 'A fix older than ' + hours + ' h is not shown. '
      + 'Fixes inside the home geofence are dropped before this page is drawn, and that area is not published. '
      + 'Data: '
    ));
    var link = document.createElement('a');
    link.href = 'https://aprs.fi/';
    link.rel = 'noopener';
    link.target = '_blank';
    link.textContent = 'aprs.fi';
    noteEl.appendChild(link);
    noteEl.appendChild(document.createTextNode('.'));
  }

  function renderFacts(station) {
    clearChildren(factsBody);
    var move = [];
    if (station.course != null) move.push(station.course + '°');
    var speed = speedLabel(station.speed);
    if (speed) move.push(speed);
    addFact('Callsign', station.call);
    addFact('Heard', formatPacific(station.lasttime) + ' · ' + ageLabel(station.lasttime));
    addFact('Grid', maidenhead(station.lat, station.lng));
    addFact('Latitude', formatLat(station.lat));
    addFact('Longitude', formatLon(station.lng));
    addFact('Course / speed', move.join(' · '));
    addFact('Altitude', altLabel(station.altitude));
    addFact('Comment', station.comment || '');
    addFact('Path', station.path || '');
    factsEl.hidden = false;
  }

  function renderTrail(track) {
    clearChildren(trailBody);
    var rows = track.slice().sort(function (a, b) {
      return b.lasttime - a.lasttime || a.call.localeCompare(b.call);
    });
    if (rows.length < 2) {
      trailEl.hidden = true;
      if (trailMeta) trailMeta.textContent = rows.length + ' point';
      return;
    }
    rows.forEach(function (point) {
      var tr = document.createElement('tr');
      [formatPacific(point.lasttime), point.call, maidenhead(point.lat, point.lng),
        formatLat(point.lat) + ', ' + formatLon(point.lng),
        speedLabel(point.speed) || '—'].forEach(function (text, index) {
        var td = document.createElement('td');
        td.textContent = text;
        if (index === 0) td.className = 'where-time';
        tr.appendChild(td);
      });
      trailBody.appendChild(tr);
    });
    trailEl.hidden = false;
    if (trailMeta) trailMeta.textContent = rows.length + ' points';
  }

  function fit(force) {
    if (!points.length || (state.userMoved && !force)) return;
    var width = mapEl.clientWidth || 320;
    var height = mapEl.clientHeight || 260;
    if (points.length === 1) {
      state.zoom = FIT_ZOOM;
      state.lat = points[0].lat;
      state.lon = points[0].lng;
      return;
    }
    var minLat = 90;
    var maxLat = -90;
    var minLon = 180;
    var maxLon = -180;
    points.forEach(function (point) {
      minLat = Math.min(minLat, point.lat);
      maxLat = Math.max(maxLat, point.lat);
      minLon = Math.min(minLon, point.lng);
      maxLon = Math.max(maxLon, point.lng);
    });
    var zoom = MIN_ZOOM;
    var pad = 36;
    for (var z = FIT_ZOOM; z >= MIN_ZOOM; z--) {
      var nw = project(maxLat, minLon, z);
      var se = project(minLat, maxLon, z);
      zoom = z;
      if (Math.abs(se.x - nw.x) <= width - pad * 2 && Math.abs(se.y - nw.y) <= height - pad * 2) break;
    }
    state.zoom = zoom;
    state.lat = (minLat + maxLat) / 2;
    state.lon = (minLon + maxLon) / 2;
  }

  function renderMap() {
    if (mapEl.hidden || !points.length) return;
    var width = mapEl.clientWidth;
    var height = mapEl.clientHeight;
    if (width < 2 || height < 2) return;
    var center = project(state.lat, state.lon, state.zoom);
    var left = center.x - width / 2;
    var top = center.y - height / 2;
    var x0 = Math.floor(left / TILE);
    var x1 = Math.floor((left + width) / TILE);
    var y0 = Math.floor(top / TILE);
    var y1 = Math.floor((top + height) / TILE);
    var maxIndex = Math.pow(2, state.zoom);
    var needed = {};
    var fragment = document.createDocumentFragment();
    for (var tx = x0; tx <= x1; tx++) {
      for (var ty = y0; ty <= y1; ty++) {
        if (ty < 0 || ty >= maxIndex) continue;
        var wrapped = ((tx % maxIndex) + maxIndex) % maxIndex;
        var key = state.zoom + '/' + wrapped + '/' + ty;
        needed[key] = true;
        var img = tilesEl.querySelector('img[data-key="' + key + '"]');
        if (!img) {
          img = document.createElement('img');
          img.dataset.key = key;
          img.alt = '';
          img.width = TILE;
          img.height = TILE;
          img.decoding = 'async';
          img.src = 'https://tile.openstreetmap.org/' + key + '.png';
          fragment.appendChild(img);
        }
        img.style.left = (tx * TILE - left) + 'px';
        img.style.top = (ty * TILE - top) + 'px';
      }
    }
    tilesEl.appendChild(fragment);
    Array.prototype.forEach.call(tilesEl.querySelectorAll('img'), function (img) {
      if (!needed[img.dataset.key]) img.remove();
    });

    clearChildren(overlayEl);
    overlayEl.setAttribute('viewBox', '0 0 ' + width + ' ' + height);
    var byCall = {};
    points.forEach(function (point) {
      (byCall[point.call] || (byCall[point.call] = [])).push(point);
    });
    Object.keys(byCall).forEach(function (call) {
      var list = byCall[call].slice().sort(function (a, b) { return a.time - b.time; });
      if (list.length > 1) {
        var line = document.createElementNS(SVGNS, 'polyline');
        line.setAttribute('fill', 'none');
        line.setAttribute('stroke', '#c8401a');
        line.setAttribute('stroke-width', '2');
        line.setAttribute('points', list.map(function (point) {
          var p = project(point.lat, point.lng, state.zoom);
          return (p.x - left) + ',' + (p.y - top);
        }).join(' '));
        overlayEl.appendChild(line);
      }
      list.forEach(function (point, index) {
        var p = project(point.lat, point.lng, state.zoom);
        var latest = index === list.length - 1;
        var mark = document.createElementNS(SVGNS, 'rect');
        var size = latest ? 10 : 5;
        mark.setAttribute('x', String(p.x - left - size / 2));
        mark.setAttribute('y', String(p.y - top - size / 2));
        mark.setAttribute('width', String(size));
        mark.setAttribute('height', String(size));
        mark.setAttribute('fill', latest ? '#0a0a0a' : '#c8401a');
        if (latest) mark.setAttribute('stroke', '#c8401a');
        overlayEl.appendChild(mark);
      });
    });
    mapEl.setAttribute('aria-label',
      'Map of ' + points[points.length - 1].call + ' at ' + formatPacific(points[points.length - 1].lasttime));
    if (zoomEl) zoomEl.textContent = 'zoom ' + state.zoom;
  }

  function showLive(payload) {
    var stations = payload.stations || [];
    var track = (payload.track || []).filter(function (point) {
      return point && isFinite(point.lat) && isFinite(point.lng);
    });
    if (!stations.length || !track.length) {
      showEmpty('no beacon');
      return;
    }
    haveFix = true;
    points = track.slice().sort(function (a, b) { return a.time - b.time; });
    var newest = stations[0];
    var also = stations.slice(1).map(function (station) { return station.call; });
    summaryEl.classList.remove('is-empty');
    summaryEl.textContent = newest.call
      + ' · ' + formatPacific(newest.lasttime)
      + ' · ' + ageLabel(newest.lasttime)
      + (also.length ? ' · also ' + also.join(', ') : '');
    var cached = payload.upstream && payload.upstream !== 'ok';
    statusEl.textContent = cached ? 'cached' : 'live';
    statusEl.classList.toggle('live', !cached);
    renderFacts(newest);
    renderTrail(track);
    mapEl.hidden = false;
    emptyEl.hidden = true;
    if (controlsEl) controlsEl.hidden = false;
    window.requestAnimationFrame(function () {
      fit(false);
      renderMap();
    });
  }

  function applyPayload(payload) {
    if (!payload || typeof payload !== 'object') {
      showEmpty('feed unreachable');
      return;
    }
    if (payload.cache_seconds) refreshMs = Math.max(60, payload.cache_seconds) * 1000;
    setNote(payload.calls, payload.recent_hours);
    if (payload.status === 'live') showLive(payload);
    else if (haveFix && payload.reason === 'upstream') statusEl.textContent = 'feed unreachable';
    else showEmpty(payload.reason === 'upstream' ? 'feed unreachable' : 'no beacon');
  }

  function schedule() {
    window.clearTimeout(timer);
    if (document.visibilityState === 'hidden') return;
    timer = window.setTimeout(load, refreshMs);
  }

  function load() {
    window.clearTimeout(timer);
    if (document.visibilityState === 'hidden') return;
    statusEl.textContent = haveFix ? statusEl.textContent : 'requesting';
    fetch('/api/where', { cache: 'no-store' })
      .then(function (response) {
        if (!response.ok) throw new Error('HTTP ' + response.status);
        return response.json();
      })
      .then(applyPayload)
      .catch(function () {
        if (haveFix) statusEl.textContent = 'feed unreachable';
        else showEmpty('feed unreachable');
      })
      .then(schedule);
  }

  function zoomBy(delta) {
    if (mapEl.hidden) return;
    state.userMoved = true;
    state.zoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, state.zoom + delta));
    renderMap();
  }

  document.getElementById('where-zin').addEventListener('click', function () { zoomBy(1); });
  document.getElementById('where-zout').addEventListener('click', function () { zoomBy(-1); });
  document.getElementById('where-fit').addEventListener('click', function () {
    state.userMoved = false;
    fit(true);
    renderMap();
  });

  mapEl.addEventListener('pointerdown', function (event) {
    if (mapEl.hidden) return;
    dragging = { id: event.pointerId, x: event.clientX, y: event.clientY, lat: state.lat, lon: state.lon };
    mapEl.setPointerCapture(event.pointerId);
  });
  mapEl.addEventListener('pointermove', function (event) {
    if (!dragging || dragging.id !== event.pointerId) return;
    var origin = project(dragging.lat, dragging.lon, state.zoom);
    var next = unproject(origin.x - (event.clientX - dragging.x), origin.y - (event.clientY - dragging.y), state.zoom);
    state.lat = Math.max(-85, Math.min(85, next.lat));
    state.lon = next.lon;
    state.userMoved = true;
    renderMap();
  });
  function endDrag(event) {
    if (!dragging || (event && dragging.id !== event.pointerId)) return;
    dragging = null;
  }
  mapEl.addEventListener('pointerup', endDrag);
  mapEl.addEventListener('pointercancel', endDrag);
  mapEl.addEventListener('wheel', function (event) {
    if (mapEl.hidden) return;
    event.preventDefault();
    zoomBy(event.deltaY < 0 ? 1 : -1);
  }, { passive: false });

  window.addEventListener('resize', renderMap);
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'visible') load();
    else window.clearTimeout(timer);
  });

  load();
}());
