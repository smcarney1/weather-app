/* =====================================================================
   SnowCast — NOAA forecast + SNOTEL snowpack, as an iPhone web app.

   How this file is organized (read top to bottom):
     1. Config + tiny helpers (storage, caching, formatting)
     2. Data layer: NOAA/NWS API, NRCS AWDB (SNOTEL) API, demo data
     3. Snow math (turning raw hourly readings into "24h / 72h / 7d")
     4. Screens: Forecast, Snow, Map, Settings, station detail sheet
     5. App startup + tab navigation

   Python analogy: think of each `async function` as a coroutine you'd
   write with asyncio, and `await` works exactly like it does in Python.
   ===================================================================== */

'use strict';

/* ---------------------------------------------------------------------
   1. CONFIG + HELPERS
   --------------------------------------------------------------------- */

const NWS  = 'https://api.weather.gov';
const AWDB = 'https://wcc.sc.egov.usda.gov/awdbRestApi/services/v1';
const DEMO = new URLSearchParams(location.search).has('demo');
const HOUR = 3600 * 1000;
const DAY  = 24 * HOUR;

// localStorage only stores strings, so we JSON-encode everything
// (like json.dumps / json.loads in Python).
const store = {
  get(key, fallback = null) {
    try {
      const raw = localStorage.getItem(key);
      return raw === null ? fallback : JSON.parse(raw);
    } catch { return fallback; }
  },
  set(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* storage full */ }
  },
  del(key) { localStorage.removeItem(key); },
};

// User settings live in one object so they're easy to save/load.
// Demo mode uses a separate key so fake stations never mix with your real favorites.
const SETTINGS_KEY = DEMO ? 'settings:demo' : 'settings';
const settings = Object.assign({
  favorites: [],        // [{t: "663:CO:SNTL", n: "Niwot", s: "CO", lat, lon, el}]
  proxyUrl: '',         // optional Cloudflare Worker URL (see README)
  manualLoc: null,      // {lat, lon} if user doesn't want GPS
}, store.get(SETTINGS_KEY, {}));
const saveSettings = () => store.set(SETTINGS_KEY, settings);

/** Cache wrapper: return a stored value if younger than ttl, else run fn() and store it.
 *  Like functools.lru_cache, but persistent and time-limited. */
async function cached(key, ttlMs, fn, force = false) {
  const hit = store.get('c:' + key);
  if (!force && hit && Date.now() - hit.at < ttlMs) return hit.v;
  const v = await fn();
  store.set('c:' + key, { at: Date.now(), v });
  return v;
}

/** Escape text from APIs before putting it into HTML (prevents broken markup). */
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const $ = (sel) => document.querySelector(sel);

function ago(ms) {
  const m = Math.round((Date.now() - ms) / 60000);
  if (m < 1) return 'just now';
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h} h ago`;
  return `${Math.round(h / 24)} days ago`;
}
const fmtIn = (v, digits = 0) => v == null || isNaN(v) ? '—' : `${v.toFixed(digits)}″`;
const fmtDelta = (v, digits = 0) => {
  if (v == null || isNaN(v)) return '—';
  const r = Number(v.toFixed(digits));
  return (r > 0 ? '+' : '') + r.toFixed(digits) + '″';
};
const hourLabel = (iso) => {
  const h = new Date(iso).getHours();
  return (h % 12 || 12) + (h < 12 ? 'a' : 'p');
};

/** Pick an emoji for an NWS "shortForecast" phrase. Order matters: most severe first. */
function wxIcon(text = '', isDay = true) {
  const t = text.toLowerCase();
  if (/thunder/.test(t)) return '⛈️';
  if (/blizzard|heavy snow/.test(t)) return '❄️';
  if (/snow|flurr/.test(t)) return '🌨️';
  if (/sleet|freezing|ice/.test(t)) return '🧊';
  if (/rain|shower|drizzle/.test(t)) return '🌧️';
  if (/fog|haze|smoke/.test(t)) return '🌫️';
  if (/partly|mostly sunny|mostly clear/.test(t)) return isDay ? '⛅' : '☁️';
  if (/cloudy|overcast/.test(t)) return '☁️';
  if (/wind|breezy|blustery/.test(t)) return '💨';
  if (/sunny|clear|fair/.test(t)) return isDay ? '☀️' : '🌙';
  return isDay ? '🌤️' : '🌙';
}

/** NWS buries snow amounts in the long text, e.g.
 *  "New snow accumulation of 2 to 4 inches possible."  → "2 to 4 inches" */
function snowAmount(detailed = '') {
  const m = detailed.match(/snow accumulation of ([^.]*?)(?:\s+possible)?\./i);
  return m ? m[1] : null;
}

/* ---------------------------------------------------------------------
   2. DATA LAYER
   --------------------------------------------------------------------- */

/** fetch() + JSON + timeout. Throws on HTTP errors so callers can catch. */
async function fetchJSON(url, timeoutMs = 20000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    // NOTE: we do NOT set a User-Agent header. Browsers won't allow it, and
    // trying makes NOAA's server reject the request. Safari sends its own UA.
    const res = await fetch(url, { signal: ctrl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

/* ---- NOAA / National Weather Service ----
   Two-step lookup: /points/{lat},{lon} tells us which forecast office and
   2.5 km grid cell covers the spot; that response contains the forecast URLs. */

const round4 = (x) => Number(Number(x).toFixed(4)); // NWS wants ≤ 4 decimals

async function nwsPoint(lat, lon, force) {
  lat = round4(lat); lon = round4(lon);
  // Grid assignments almost never change, so cache for a day.
  return cached(`pt:${lat},${lon}`, DAY, async () => {
    const j = await fetchJSON(`${NWS}/points/${lat},${lon}`);
    const p = j.properties;
    const rl = p.relativeLocation?.properties || {};
    return {
      forecast: p.forecast,
      hourly: p.forecastHourly,
      place: rl.city ? `${rl.city}, ${rl.state}` : `${lat}, ${lon}`,
    };
  }, force);
}

/** Everything the Forecast screen needs, fetched in parallel. */
async function nwsBundle(lat, lon, force = false) {
  if (DEMO) return demoForecast();
  const pt = await nwsPoint(lat, lon, force);
  // Promise.allSettled ≈ asyncio.gather(..., return_exceptions=True)
  const [fc, hr, al] = await Promise.allSettled([
    cached(`fc:${pt.forecast}`, 15 * 60000, () => fetchJSON(pt.forecast), force),
    cached(`hr:${pt.hourly}`, 15 * 60000, () => fetchJSON(pt.hourly), force),
    fetchJSON(`${NWS}/alerts/active?point=${round4(lat)},${round4(lon)}`),
  ]);
  if (fc.status === 'rejected' && hr.status === 'rejected') throw fc.reason;
  return {
    place: pt.place,
    periods: fc.value?.properties?.periods || [],
    hourly: hr.value?.properties?.periods || [],
    alerts: (al.value?.features || []).map((f) => f.properties),
    at: Date.now(),
  };
}

/* ---- NRCS AWDB (SNOTEL) ----
   Stations are identified by a "triplet": "stationId:state:network",
   e.g. "663:CO:SNTL". Elements we use:
     TOBS = observed air temperature (°F)
     SNWD = snow depth (inches)
     WTEQ = snow water equivalent (inches of water in the snowpack)        */

/** Call AWDB directly; if the browser blocks it (CORS), retry through the proxy. */
async function fetchAWDB(path, params) {
  const url = `${AWDB}${path}?${new URLSearchParams(params)}`;
  const proxy = settings.proxyUrl.trim().replace(/\/$/, '');
  const viaProxy = () => fetchJSON(`${proxy}/?url=${encodeURIComponent(url)}`, 30000);

  if (proxy && store.get('awdbNeedsProxy')) return viaProxy();
  try {
    return await fetchJSON(url, 30000);
  } catch (err) {
    // A CORS block shows up as a generic TypeError ("Load failed" in Safari).
    if (proxy) {
      store.set('awdbNeedsProxy', true);
      return viaProxy();
    }
    const e = new Error('SNOTEL_BLOCKED');
    e.cause = err;
    throw e;
  }
}

/** All active SNOTEL stations (~900). Cached for a week — they rarely change. */
async function getStations(force = false) {
  if (DEMO) return demoStations();
  return cached('stations', 7 * DAY, async () => {
    const rows = await fetchAWDB('/stations', { stationTriplets: '*:*:SNTL', activeOnly: 'true' });
    // Keep only what we need, with short keys, so it fits comfortably in storage.
    return rows.map((r) => ({
      t: r.stationTriplet, n: r.name, s: r.stateCode,
      lat: r.latitude, lon: r.longitude, el: r.elevation,
    }));
  }, force);
}

/** AWDB timestamps look like "2026-12-04 13:00" and are in Pacific STANDARD time (UTC-8),
 *  all year, for every station. Convert to a JS timestamp (ms since 1970 UTC). */
function awdbTime(s) {
  const [d, t = '00:00'] = s.split(' ');
  const [y, mo, da] = d.split('-').map(Number);
  const [h, mi] = t.split(':').map(Number);
  return Date.UTC(y, mo - 1, da, h + 8, mi);
}

/** Last 8 days of hourly TOBS/SNWD/WTEQ for a list of station triplets.
 *  Returns { "663:CO:SNTL": { TOBS: [{t, v}], SNWD: [...], WTEQ: [...] }, ... } */
async function getStationData(triplets, force = false) {
  if (DEMO) return demoStationData(triplets);
  if (!triplets.length) return {};
  const ymd = (ms) => new Date(ms).toISOString().slice(0, 10);
  return cached(`data:${triplets.join(',')}`, 20 * 60000, async () => {
    const rows = await fetchAWDB('/data', {
      stationTriplets: triplets.join(','),
      elements: 'TOBS,SNWD,WTEQ',
      duration: 'HOURLY',
      beginDate: ymd(Date.now() - 8 * DAY),
      endDate: ymd(Date.now() + DAY),
    });
    const out = {};
    for (const st of rows) {
      const series = {};
      for (const el of st.data || []) {
        const code = el.stationElement?.elementCode;
        series[code] = (el.values || [])
          .filter((x) => x.value != null)
          .map((x) => ({ t: awdbTime(x.date), v: x.value }));
      }
      out[st.stationTriplet] = series;
    }
    return out;
  }, force);
}

/* ---------------------------------------------------------------------
   3. SNOW MATH
   SNOTEL measures snow DEPTH (ultrasonic sensor) and SWE (snow pillow).
   It does not measure "snowfall" directly. We estimate new snow as the
   change in depth. Caveat: snow settles, so a depth change slightly
   UNDER-counts snowfall, and the sensor jitters by about 1″ hour to hour.
   To smooth the jitter we take the median of readings near each time.
   --------------------------------------------------------------------- */

function median(arr) {
  if (!arr.length) return null;
  const s = [...arr].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/** Median value of points within ±windowH hours of time t (null if none). */
function valueNear(series, t, windowH = 2) {
  const near = series.filter((p) => Math.abs(p.t - t) <= windowH * HOUR).map((p) => p.v);
  return median(near);
}

/** Rolling median over ±2 readings, only for drawing charts (like pandas .rolling(5, center=True).median()). */
function smooth(points, k = 2) {
  return points.map((p, i) => ({
    t: p.t,
    v: median(points.slice(Math.max(0, i - k), i + k + 1).map((q) => q.v)),
  }));
}

function summarize(series = {}) {
  const snwd = (series.SNWD || []).filter((p) => p.v >= 0);
  const wteq = (series.WTEQ || []).filter((p) => p.v >= 0);
  const tobs = (series.TOBS || []).filter((p) => p.v > -60 && p.v < 120); // drop sensor junk
  const lastT = Math.max(snwd.at(-1)?.t || 0, tobs.at(-1)?.t || 0);
  if (!lastT) return null;

  const depthNow = valueNear(snwd, lastT, 2);
  const sweNow = valueNear(wteq, lastT, 2);
  const change = (s, now, hours) => {
    const then = valueNear(s, lastT - hours * HOUR, 2);
    return now == null || then == null ? null : now - then;
  };
  const last24 = tobs.filter((p) => p.t > lastT - DAY).map((p) => p.v);

  return {
    lastT,
    temp: tobs.at(-1)?.v ?? null,
    hi24: last24.length ? Math.max(...last24) : null,
    lo24: last24.length ? Math.min(...last24) : null,
    depth: depthNow,
    d24: change(snwd, depthNow, 24),
    d72: change(snwd, depthNow, 72),
    d7d: change(snwd, depthNow, 168),
    swe: sweNow,
    swe24: change(wteq, sweNow, 24),
    swe7d: change(wteq, sweNow, 168),
    depthSeries: smooth(snwd.filter((p) => p.t > lastT - 7 * DAY)),
    tempSeries: tobs.filter((p) => p.t > lastT - 7 * DAY),
  };
}

/** Tiny SVG line chart. points = [{t, v}] */
function sparkline(points, { h = 46, color = 'var(--accent)', fill = 'rgba(124,196,255,0.15)', labels = false } = {}) {
  if (!points || points.length < 2) return '';
  const w = 340;
  const t0 = points[0].t, t1 = points.at(-1).t;
  let lo = Math.min(...points.map((p) => p.v)), hi = Math.max(...points.map((p) => p.v));
  if (hi - lo < 2) { hi += 1; lo -= 1; }
  const x = (t) => ((t - t0) / (t1 - t0 || 1)) * w;
  const y = (v) => h - 3 - ((v - lo) / (hi - lo)) * (h - 6);
  const line = points.map((p, i) => `${i ? 'L' : 'M'}${x(p.t).toFixed(1)},${y(p.v).toFixed(1)}`).join('');
  const area = `${line}L${w},${h}L0,${h}Z`;
  const lab = labels
    ? `<div class="small muted" style="display:flex;justify-content:space-between"><span>${Math.round(lo)} – ${Math.round(hi)}</span><span>7 days</span></div>`
    : '';
  return `<svg class="spark" style="height:${h}px" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none">
      <path d="${area}" fill="${fill}"/>
      <path d="${line}" fill="none" stroke="${color}" stroke-width="2" vector-effect="non-scaling-stroke"/>
    </svg>${lab}`;
}

/* ---------------------------------------------------------------------
   4. SCREENS
   --------------------------------------------------------------------- */

/* ---- Location ---- */
function getLocation() {
  if (DEMO) return Promise.resolve({ lat: 39.98, lon: -105.13 });
  if (settings.manualLoc) return Promise.resolve(settings.manualLoc);
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) return reject(new Error('NO_GEO'));
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        const loc = { lat: pos.coords.latitude, lon: pos.coords.longitude };
        store.set('lastLoc', loc);
        resolve(loc);
      },
      () => {
        const last = store.get('lastLoc');
        last ? resolve(last) : reject(new Error('NO_GEO'));
      },
      { timeout: 10000, maximumAge: 10 * 60000 },
    );
  });
}

/* ---- Forecast screen ---- */

/** NWS gives 12-hour periods ("Today", "Tonight", ...). Pair them into days. */
function groupDays(periods) {
  const days = [];
  for (const p of periods) {
    if (p.isDaytime || !days.length || days.at(-1).night) {
      days.push(p.isDaytime ? { name: p.name, day: p } : { name: p.name, night: p });
    } else {
      days.at(-1).night = p;
    }
  }
  return days;
}

function forecastHTML(b) {
  const now = b.hourly[0];
  const days = groupDays(b.periods);
  const today = days[0] || {};
  let html = '';

  html += `<div class="card hero">
      <div class="temp">${now ? now.temperature + '°' : '—'}</div>
      <div class="cond">${now ? wxIcon(now.shortForecast, now.isDaytime) + ' ' + esc(now.shortForecast) : ''}</div>
      <div class="hilo">${today.day ? 'H ' + today.day.temperature + '°' : ''}
        ${today.night ? ' · L ' + today.night.temperature + '°' : ''}
        ${now ? ' · Wind ' + esc(now.windDirection + ' ' + now.windSpeed) : ''}</div>
    </div>`;

  for (const a of b.alerts) {
    html += `<div class="alert"><details><summary><b>⚠︎ ${esc(a.event)}</b>
        <div class="small">${esc(a.headline || '')}</div></summary>
        <p>${esc(a.description || '')}</p></details></div>`;
  }

  if (b.hourly.length) {
    html += `<div class="card"><h2>Next 24 hours</h2><div class="hourly">`;
    b.hourly.slice(0, 24).forEach((h, i) => {
      const pop = h.probabilityOfPrecipitation?.value;
      html += `<div class="hour"><div class="h">${i ? hourLabel(h.startTime) : 'Now'}</div>
          <div class="i">${wxIcon(h.shortForecast, h.isDaytime)}</div>
          <div class="t">${h.temperature}°</div>
          <div class="p">${pop >= 20 ? pop + '%' : ''}</div></div>`;
    });
    html += `</div></div>`;
  }

  html += `<div class="card"><h2>7-day forecast</h2>`;
  for (const d of days) {
    const main = d.day || d.night;
    const pops = [d.day, d.night].map((p) => p?.probabilityOfPrecipitation?.value || 0);
    const snow = [d.day, d.night].map((p) => p && snowAmount(p.detailedForecast)).filter(Boolean);
    html += `<div class="day">
        <div class="dname">${esc(d.name.replace(' Night', '').replace('This Afternoon', 'Today'))}</div>
        <div class="dicon">${wxIcon(main.shortForecast, !!d.day)}</div>
        <details><summary>
          <span class="temps">${d.day ? d.day.temperature + '°' : ''}<span class="lo">${d.night ? d.night.temperature + '°' : ''}</span></span>
          <span class="dtext">${esc(main.shortForecast)}</span>
          ${Math.max(...pops) >= 20 ? `<span class="pop"> · ${Math.max(...pops)}%</span>` : ''}
          ${snow.length ? `<div><span class="snowtag">❄︎ ${esc(snow.join(' / '))}</span></div>` : ''}
        </summary>
          ${d.day ? `<p><b>Day:</b> ${esc(d.day.detailedForecast)}</p>` : ''}
          ${d.night ? `<p><b>Night:</b> ${esc(d.night.detailedForecast)}</p>` : ''}
        </details>
      </div>`;
  }
  html += `</div><div class="updated">NOAA / National Weather Service · updated ${ago(b.at)}</div>`;
  return html;
}

async function loadForecast(force = false) {
  const el = $('#tab-forecast');
  const last = store.get('last:forecast');
  if (last && !el.innerHTML) el.innerHTML = forecastHTML(last); // show old data instantly
  if (!el.innerHTML) el.innerHTML = `<div class="empty"><div class="big">☁︎</div>Loading forecast…</div>`;
  try {
    const loc = await getLocation();
    const b = await nwsBundle(loc.lat, loc.lon, force);
    if (!DEMO) store.set('last:forecast', b);
    el.innerHTML = forecastHTML(b);
    setSub('forecast', b.place);
  } catch (err) {
    console.error(err);
    const msg = err.message === 'NO_GEO'
      ? `Location is off. Allow location for this app in Settings → Privacy → Location Services → Safari Websites, or enter coordinates in the Settings tab.`
      : `Couldn't reach NOAA (${esc(err.message)}).${last ? ' Showing the last forecast.' : ''}`;
    el.querySelector('.empty')?.remove(); // drop the "Loading…" placeholder
    el.querySelector('.error')?.remove(); // don't stack duplicate errors
    el.insertAdjacentHTML('afterbegin', `<div class="error">${msg}</div>`);
  }
}

/* ---- Snow screen ---- */

function stationCardHTML(st, s, compact = false) {
  if (s && compact) {
    // Used inside the detail sheet, where the name is already the sheet title.
    return stationCardHTML(st, s).replace(/<div><div class="name">[\s\S]*?<\/div>\s*<div class="elev">[\s\S]*?<\/div><\/div>/,
      '<div class="muted small">Now</div>');
  }
  if (!s) {
    return `<div class="card station" data-t="${esc(st.t)}">
        <div class="top"><div><div class="name">${esc(st.n)}</div>
        <div class="elev">${st.el ? st.el.toLocaleString() + ' ft · ' : ''}${esc(st.s)}</div></div></div>
        <div class="small muted" style="margin-top:8px">No recent data.</div></div>`;
  }
  const cls = (v) => (v > 0.5 ? 'up' : 'down');
  return `<div class="card station" data-t="${esc(st.t)}">
      <div class="top">
        <div><div class="name">${esc(st.n)}</div>
          <div class="elev">${st.el ? st.el.toLocaleString() + ' ft · ' : ''}${esc(st.s)}</div></div>
        <div class="temp-now">${s.temp != null ? Math.round(s.temp) + '°' : '—'}</div>
      </div>
      <div class="stats">
        <div class="stat"><div class="v">${fmtIn(s.depth)}</div><div class="l">Depth</div></div>
        <div class="stat"><div class="v ${cls(s.d24)}">${fmtDelta(s.d24)}</div><div class="l">24 hr</div></div>
        <div class="stat"><div class="v ${cls(s.d72)}">${fmtDelta(s.d72)}</div><div class="l">72 hr</div></div>
        <div class="stat"><div class="v ${cls(s.d7d)}">${fmtDelta(s.d7d)}</div><div class="l">7 day</div></div>
      </div>
      ${sparkline(s.depthSeries)}
      <div class="updated">SWE ${fmtIn(s.swe, 1)} (${fmtDelta(s.swe24, 1)} 24h)
        · 24h range ${s.lo24 != null ? Math.round(s.lo24) + '–' + Math.round(s.hi24) + '°' : '—'}
        · reported ${ago(s.lastT)}</div>
    </div>`;
}

async function loadSnow(force = false) {
  const el = $('#tab-snow');
  const favs = settings.favorites;
  if (!favs.length) {
    el.innerHTML = `<div class="empty"><div class="big">❄︎</div>
        <p>No favorite SNOTEL stations yet.</p>
        <p class="small">Open the map, tap a station, then tap <b>★ Add to favorites</b>.</p>
        <button class="btn" onclick="showTab('map')">Open map</button></div>`;
    setSub('snow', '');
    return;
  }
  const lastAll = store.get('last:snow') || {};
  const render = (data) => {
    el.innerHTML = favs.map((st) => stationCardHTML(st, summarize(data[st.t]))).join('')
      + `<div class="updated">SNOTEL data: USDA NRCS. Depth changes estimate new snow and run slightly low because snow settles.</div>`;
  };
  if (!el.innerHTML || el.querySelector('.empty')) render(lastAll);
  try {
    const data = await getStationData(favs.map((f) => f.t), force);
    if (!DEMO) store.set('last:snow', data);
    render(data);
    setSub('snow', `${favs.length} station${favs.length > 1 ? 's' : ''}`);
  } catch (err) {
    console.error(err);
    el.querySelector('.error')?.remove();
    el.insertAdjacentHTML('afterbegin', snotelErrorHTML(err));
  }
}

function snotelErrorHTML(err) {
  if (err.message === 'SNOTEL_BLOCKED') {
    return `<div class="error">The SNOTEL server didn't allow a direct connection from this app
      (browser security, called CORS). Set up the free proxy in the README, then paste its URL in
      <b>Settings → SNOTEL proxy</b>.</div>`;
  }
  return `<div class="error">Couldn't load SNOTEL data (${esc(err.message)}).</div>`;
}

/* ---- Station detail sheet ---- */

async function openStation(triplet) {
  const st = settings.favorites.find((f) => f.t === triplet)
    || (await getStations().catch(() => [])).find((s) => s.t === triplet);
  if (!st) return;
  const isFav = settings.favorites.some((f) => f.t === st.t);
  const siteNum = st.t.split(':')[0];
  openSheet(`
    <h3>${esc(st.n)}</h3>
    <div class="muted small">${st.el ? st.el.toLocaleString() + ' ft · ' : ''}${esc(st.s)} · SNOTEL ${esc(siteNum)}</div>
    <div id="st-now" style="margin-top:12px"><div class="muted">Loading station data…</div></div>
    <div class="card" id="st-fc"><h2>Mountain forecast at this station</h2><div class="muted small">Loading NOAA forecast…</div></div>
    <div class="row">
      <button class="btn ${isFav ? 'secondary' : ''}" id="fav-toggle">${isFav ? 'Remove favorite' : '★ Add to favorites'}</button>
      <a class="btn secondary" style="text-align:center;text-decoration:none"
         href="https://wcc.sc.egov.usda.gov/nwcc/site?sitenum=${encodeURIComponent(siteNum)}" target="_blank">NRCS page</a>
    </div>`);
  $('#fav-toggle').onclick = () => { toggleFavorite(st); closeSheet(); };

  // Station readings
  getStationData([st.t]).then((data) => {
    const s = summarize(data[st.t]);
    $('#st-now').innerHTML = s ? `
      ${stationCardHTML(st, s, true)}
      <div class="card"><h2>Snow depth · 7 days</h2>${sparkline(s.depthSeries, { h: 90, labels: true })}</div>
      <div class="card"><h2>Air temperature · 7 days (°F)</h2>${sparkline(s.tempSeries, { h: 70, color: 'var(--warm)', fill: 'rgba(255,184,107,0.12)', labels: true })}</div>`
      : `<div class="card muted">No recent data from this station.</div>`;
  }).catch((err) => { $('#st-now').innerHTML = snotelErrorHTML(err); });

  // NOAA point forecast for the station's exact coordinates — often very different from town!
  nwsBundle(st.lat, st.lon).then((b) => {
    const rows = b.periods.slice(0, 6).map((p) => {
      const snow = snowAmount(p.detailedForecast);
      return `<div class="day"><div class="dname">${esc(p.name)}</div>
          <div class="dicon">${wxIcon(p.shortForecast, p.isDaytime)}</div>
          <div><span class="temps">${p.temperature}°</span><span class="dtext">${esc(p.shortForecast)}</span>
          ${snow ? `<div><span class="snowtag">❄︎ ${esc(snow)}</span></div>` : ''}</div></div>`;
    }).join('');
    $('#st-fc').innerHTML = `<h2>Mountain forecast at this station</h2>${rows}`;
  }).catch((err) => {
    $('#st-fc').innerHTML = `<h2>Mountain forecast</h2><div class="small muted">Unavailable (${esc(err.message)})</div>`;
  });
}

function openSheet(html) {
  $('#sheet-body').innerHTML = html;
  $('#sheet-backdrop').hidden = false;
  $('#sheet').scrollTop = 0;
  requestAnimationFrame(() => $('#sheet').classList.add('open'));
}
function closeSheet() {
  $('#sheet').classList.remove('open');
  $('#sheet-backdrop').hidden = true;
}

function toggleFavorite(st) {
  const i = settings.favorites.findIndex((f) => f.t === st.t);
  if (i >= 0) settings.favorites.splice(i, 1);
  else settings.favorites.push({ t: st.t, n: st.n, s: st.s, lat: st.lat, lon: st.lon, el: st.el });
  saveSettings();
  refreshMarkers();
  $('#tab-snow').innerHTML = '';
  if (currentTab === 'snow') loadSnow();
  if (currentTab === 'settings') loadSettings();
}

/* ---- Map screen (Leaflet) ---- */

let map = null;
let markerLayer = null;
let allStations = [];

async function loadMap(force = false) {
  if (!map) {
    // preferCanvas draws ~900 markers on one canvas instead of 900 DOM nodes: much faster on a phone.
    map = L.map('map', { preferCanvas: true, zoomControl: false }).setView([40.0, -106.5], 7);
    const topo = L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Topo_Map/MapServer/tile/{z}/{y}/{x}',
      { maxZoom: 18, attribution: 'Tiles © Esri' }).addTo(map);
    const imagery = L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
      { maxZoom: 18, attribution: 'Imagery © Esri' });
    L.control.layers({ Topo: topo, Imagery: imagery }, null, { position: 'topright' }).addTo(map);
    markerLayer = L.layerGroup().addTo(map);

    const btn = L.DomUtil.create('button', 'map-locate', $('#map'));
    btn.textContent = '⌖';
    btn.onclick = (e) => {
      e.stopPropagation();
      getLocation().then((l) => map.setView([l.lat, l.lon], 9)).catch(() => alert('Location unavailable'));
    };
    getLocation().then((l) => map.setView([l.lat, l.lon], 8)).catch(() => {});
  }
  setTimeout(() => map.invalidateSize(), 50); // Leaflet must re-measure after the tab becomes visible
  try {
    allStations = await getStations(force);
    refreshMarkers();
    setSub('map', `${allStations.length} SNOTEL stations`);
  } catch (err) {
    console.error(err);
    $('#map').insertAdjacentHTML('afterbegin',
      `<div style="position:absolute;z-index:950;left:10px;right:10px;top:10px">${snotelErrorHTML(err)}</div>`);
  }
}

function refreshMarkers() {
  if (!markerLayer) return;
  markerLayer.clearLayers();
  const favSet = new Set(settings.favorites.map((f) => f.t));
  for (const st of allStations) {
    const fav = favSet.has(st.t);
    const m = L.circleMarker([st.lat, st.lon], {
      radius: fav ? 9 : 6, weight: fav ? 2 : 1,
      color: fav ? '#5a4200' : '#0b1220',
      fillColor: fav ? '#ffd166' : '#7cc4ff', fillOpacity: 0.95,
    });
    m.bindPopup(() => `<b>${esc(st.n)}</b><br>
        <span class="muted">${st.el ? st.el.toLocaleString() + ' ft · ' : ''}${esc(st.s)}</span><br>
        <div class="row" style="margin-top:8px">
          <button class="btn small-btn" data-act="fav" data-t="${esc(st.t)}">${fav ? 'Remove' : '★ Add'}</button>
          <button class="btn small-btn secondary" data-act="open" data-t="${esc(st.t)}">Conditions</button>
        </div>`);
    m.addTo(markerLayer);
  }
}

// One click handler for popup buttons (event delegation — buttons are created on the fly).
document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-act]');
  if (!b) return;
  const st = allStations.find((s) => s.t === b.dataset.t);
  if (!st) return;
  map.closePopup();
  if (b.dataset.act === 'fav') toggleFavorite(st);
  if (b.dataset.act === 'open') openStation(st.t);
});

/* ---- Settings screen ---- */

function loadSettings() {
  const el = $('#tab-settings');
  const favRows = settings.favorites.map((f, i) => `
      <div class="fav-row"><span>${esc(f.n)} <span class="muted small">${esc(f.s)}</span></span>
        <span>${i ? `<button class="btn small-btn secondary" data-up="${i}">↑</button>` : ''}
        <button class="btn small-btn secondary" data-rm="${i}">✕</button></span></div>`).join('')
    || '<div class="muted small">None yet — add them from the Map tab.</div>';
  const ml = settings.manualLoc;
  el.innerHTML = `
    <div class="card"><h2>Favorite stations</h2>${favRows}</div>
    <div class="card"><h2>Forecast location</h2>
      <p class="small muted">${ml ? `Using fixed location ${ml.lat}, ${ml.lon}.` : 'Using your GPS location.'}</p>
      <div class="row">
        <label class="field" style="flex:1">Latitude<input id="lat" inputmode="decimal" value="${ml?.lat ?? ''}"></label>
        <label class="field" style="flex:1">Longitude<input id="lon" inputmode="decimal" value="${ml?.lon ?? ''}"></label>
      </div>
      <div class="row"><button class="btn" id="save-loc">Use these</button>
        <button class="btn secondary" id="use-gps">Use GPS</button></div>
    </div>
    <div class="card"><h2>SNOTEL proxy (optional)</h2>
      <p class="small muted">Only needed if the Snow tab says the connection was blocked. See README for the 5-minute free setup.</p>
      <label class="field">Proxy URL<input id="proxy" placeholder="https://snowcast-proxy.yourname.workers.dev" value="${esc(settings.proxyUrl)}" autocapitalize="off" autocorrect="off"></label>
      <button class="btn" id="save-proxy">Save</button>
    </div>
    <div class="card"><h2>Data</h2>
      <button class="btn secondary" id="clear-cache">Clear cached data</button>
      <p class="small muted">Forecasts: NOAA National Weather Service (api.weather.gov).<br>
      Snowpack: USDA NRCS SNOTEL via the AWDB REST API. Hourly readings, usually 1–2 h behind.<br>
      ${DEMO ? '<a href="./" style="color:var(--accent)">Exit demo mode</a>' : '<a href="?demo" style="color:var(--accent)">Try demo mode</a>'}</p>
    </div>`;

  el.querySelectorAll('[data-rm]').forEach((b) => b.onclick = () => {
    settings.favorites.splice(+b.dataset.rm, 1); saveSettings(); refreshMarkers();
    $('#tab-snow').innerHTML = ''; loadSettings();
  });
  el.querySelectorAll('[data-up]').forEach((b) => b.onclick = () => {
    const i = +b.dataset.up; const f = settings.favorites;
    [f[i - 1], f[i]] = [f[i], f[i - 1]]; // swap, same as Python's a, b = b, a
    saveSettings(); $('#tab-snow').innerHTML = ''; loadSettings();
  });
  $('#save-loc').onclick = () => {
    const lat = parseFloat($('#lat').value), lon = parseFloat($('#lon').value);
    if (isNaN(lat) || isNaN(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return alert('Enter a valid latitude and longitude, e.g. 39.98 and -105.13');
    settings.manualLoc = { lat, lon }; saveSettings(); $('#tab-forecast').innerHTML = ''; loadSettings();
  };
  $('#use-gps').onclick = () => { settings.manualLoc = null; saveSettings(); $('#tab-forecast').innerHTML = ''; loadSettings(); };
  $('#save-proxy').onclick = () => {
    settings.proxyUrl = $('#proxy').value.trim(); saveSettings();
    store.del('awdbNeedsProxy'); alert('Saved. Pull fresh data with ⟳ on the Snow tab.');
  };
  $('#clear-cache').onclick = () => {
    Object.keys(localStorage).filter((k) => k.startsWith('c:') || k.startsWith('last:'))
      .forEach((k) => localStorage.removeItem(k));
    alert('Cache cleared.');
  };
}

/* ---------------------------------------------------------------------
   DEMO DATA (open the app with ?demo to see it without network access)
   --------------------------------------------------------------------- */

function demoForecast() {
  const names = ['Today', 'Tonight', 'Sunday', 'Sunday Night', 'Monday', 'Monday Night', 'Tuesday', 'Tuesday Night',
    'Wednesday', 'Wednesday Night', 'Thursday', 'Thursday Night', 'Friday', 'Friday Night'];
  const shorts = ['Mostly Sunny', 'Partly Cloudy', 'Chance Snow Showers', 'Snow', 'Snow Showers Likely', 'Mostly Cloudy',
    'Sunny', 'Clear', 'Partly Sunny', 'Mostly Clear', 'Breezy', 'Partly Cloudy', 'Sunny', 'Mostly Clear'];
  const periods = names.map((n, i) => ({
    name: n, isDaytime: i % 2 === 0, temperature: i % 2 ? 18 + i : 38 - (i === 4 ? 10 : 0) + i,
    shortForecast: shorts[i], probabilityOfPrecipitation: { value: /snow/i.test(shorts[i]) ? 40 + i * 5 : 0 },
    detailedForecast: `${shorts[i]}, with a ${i % 2 ? 'low' : 'high'} near ${i % 2 ? 18 + i : 38 + i}.` +
      (i === 3 ? ' New snow accumulation of 3 to 5 inches possible.' : '') +
      (i === 4 ? ' New snow accumulation of 1 to 2 inches possible.' : ''),
  }));
  const start = new Date(); start.setMinutes(0, 0, 0);
  const hourly = Array.from({ length: 24 }, (_, i) => {
    const t = new Date(start.getTime() + i * HOUR); const hr = t.getHours();
    return { startTime: t.toISOString(), isDaytime: hr >= 7 && hr < 17,
      temperature: Math.round(30 + 9 * Math.sin(((hr - 9) / 24) * 2 * Math.PI)),
      shortForecast: i > 14 ? 'Chance Snow Showers' : 'Partly Cloudy',
      probabilityOfPrecipitation: { value: i > 14 ? 30 + i : 0 }, windDirection: 'W', windSpeed: '10 mph' };
  });
  return { place: 'Demo Town, CO', periods, hourly, at: Date.now(),
    alerts: [{ event: 'Winter Weather Advisory', headline: 'Demo advisory for mountains above 9000 ft',
      description: 'This is sample text to show how NWS alerts appear.' }] };
}
function demoStations() {
  return [
    { t: 'DEMO1:CO:SNTL', n: 'Demo Ridge', s: 'CO', lat: 40.04, lon: -105.55, el: 9910 },
    { t: 'DEMO2:CO:SNTL', n: 'Demo Pass', s: 'CO', lat: 39.80, lon: -105.78, el: 11300 },
    { t: 'DEMO3:CO:SNTL', n: 'Demo Basin', s: 'CO', lat: 39.50, lon: -106.15, el: 10500 },
    { t: 'DEMO4:WY:SNTL', n: 'Demo Lake', s: 'WY', lat: 41.35, lon: -106.40, el: 10200 },
  ];
}
function demoStationData(triplets) {
  const out = {};
  const end = Math.floor(Date.now() / HOUR) * HOUR - HOUR;
  triplets.forEach((t, k) => {
    const SNWD = [], WTEQ = [], TOBS = [];
    for (let h = 8 * 24; h >= 0; h--) {
      const time = end - h * HOUR;
      const storm = h < 40 ? Math.min(40 - h, 18) * (0.4 + k * 0.15) : 0;   // a storm in the last ~2 days
      SNWD.push({ t: time, v: Math.round(28 + k * 9 - h * 0.03 + storm + (Math.random() - 0.5) * 1.2) });
      WTEQ.push({ t: time, v: +(7.1 + k * 2 + storm * 0.08).toFixed(1) });
      TOBS.push({ t: time, v: +(20 + 10 * Math.sin(((time / HOUR - 15) / 24) * 2 * Math.PI) - k * 3).toFixed(1) });
    }
    out[t] = { SNWD, WTEQ, TOBS };
  });
  return out;
}

/* ---------------------------------------------------------------------
   5. STARTUP + NAVIGATION
   --------------------------------------------------------------------- */

const TITLES = { forecast: 'Forecast', snow: 'Snowpack', map: 'Stations', settings: 'Settings' };
const LOADERS = { forecast: loadForecast, snow: loadSnow, map: loadMap, settings: loadSettings };
const subs = {};
let currentTab = 'forecast';

function setSub(tab, text) {
  subs[tab] = text;
  if (tab === currentTab) $('#screen-sub').textContent = text;
}

function showTab(name) {
  currentTab = name;
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.id === 'tab-' + name));
  document.querySelectorAll('.tabbar button').forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
  $('#screen-title').textContent = TITLES[name];
  $('#screen-sub').textContent = subs[name] || '';
  $('#refresh-btn').style.visibility = name === 'settings' ? 'hidden' : 'visible';
  LOADERS[name]();
}
window.showTab = showTab; // so inline onclick="" handlers can reach it

document.querySelectorAll('.tabbar button').forEach((b) => b.onclick = () => showTab(b.dataset.tab));
$('#sheet-backdrop').onclick = closeSheet;
document.addEventListener('click', (e) => {
  const card = e.target.closest('#tab-snow .station');
  if (card) openStation(card.dataset.t);
});
$('#refresh-btn').onclick = async () => {
  const btn = $('#refresh-btn');
  btn.classList.add('spinning');
  try { await LOADERS[currentTab](true); } finally { btn.classList.remove('spinning'); }
};

// When you return to the app after a while, refresh the visible screen.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && currentTab !== 'settings') LOADERS[currentTab]();
});

if (DEMO) {
  $('#demo-banner').hidden = false;
  if (!store.get(SETTINGS_KEY)) { settings.favorites = demoStations().slice(0, 3); saveSettings(); }
}

// The service worker caches the app's own files so it opens instantly, even offline.
if ('serviceWorker' in navigator && location.protocol === 'https:') {
  navigator.serviceWorker.register('sw.js').catch((e) => console.warn('SW failed', e));
}

// Open on the Snow tab if you have favorites (it's the reason you made the app!), else Forecast.
showTab(new URLSearchParams(location.search).get('tab') || (settings.favorites.length ? 'snow' : 'forecast'));
