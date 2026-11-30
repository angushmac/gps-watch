'use strict';

const $ = id => document.getElementById(id);
const LEVELS = ['GPS GOOD', 'WEAKENING', 'GPS POOR', 'GPS LOST'];

// ---------- settings ----------
const DEFAULTS = {
  warnAcc: 30, poorAcc: 100,
  warnGap: 5, poorGap: 10, lostGap: 20,
  acquire: 60,
  sound: true, speech: true, vibrate: true
};
let cfg = loadCfg();
function loadCfg() {
  try { return Object.assign({}, DEFAULTS, JSON.parse(localStorage.getItem('gpswatch.cfg') || '{}')); }
  catch (e) { return Object.assign({}, DEFAULTS); }
}
function saveCfg() {
  try { localStorage.setItem('gpswatch.cfg', JSON.stringify(cfg)); } catch (e) {}
}

// ---------- state ----------
const S = {
  running: false, watchId: null, startedAt: 0, lastFixAt: 0, last: null,
  samples: [], track: [], fixes: 0, errors: 0, lastErr: null,
  level: 0, lowerSince: 0, lastAlertAt: 0, override: null,
  acquiring: false, reasons: [], gap: 0, wake: null
};
try {
  const saved = JSON.parse(localStorage.getItem('gpswatch.track') || '[]');
  if (Array.isArray(saved)) S.track = saved;
} catch (e) {}

// ---------- helpers ----------
const mean = a => a.reduce((x, y) => x + y, 0) / a.length;
const median = a => { const s = [...a].sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const pad = n => String(n).padStart(2, '0');
const hhmmss = t => { const d = new Date(t); return pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds()); };

function ddm(v, pos, neg, wide) {
  const h = v >= 0 ? pos : neg, a = Math.abs(v), d = Math.floor(a), m = (a - d) * 60;
  return `${h} ${String(d).padStart(wide ? 3 : 2, '0')}°${m.toFixed(3).padStart(6, '0')}'`;
}
function fmtPos(lat, lon) { return `${ddm(lat, 'N', 'S', false)}<br>${ddm(lon, 'E', 'W', true)}`; }

function destPoint(lat, lon, brgDeg, distM) {
  const R = 6371000, d = distM / R, b = brgDeg * Math.PI / 180;
  const p1 = lat * Math.PI / 180, l1 = lon * Math.PI / 180;
  const p2 = Math.asin(Math.sin(p1) * Math.cos(d) + Math.cos(p1) * Math.sin(d) * Math.cos(b));
  const l2 = l1 + Math.atan2(Math.sin(b) * Math.sin(d) * Math.cos(p1), Math.cos(d) - Math.sin(p1) * Math.sin(p2));
  return [p2 * 180 / Math.PI, ((l2 * 180 / Math.PI + 540) % 360) - 180];
}

function log(text) {
  const el = $('log');
  if (el.firstChild && el.firstChild.textContent === 'No events yet') el.innerHTML = '';
  const d = document.createElement('div');
  d.textContent = hhmmss(Date.now()) + '  ' + text;
  el.prepend(d);
  while (el.children.length > 60) el.lastChild.remove();
}

function showMsg(t) { $('msg').textContent = t || ''; }

// ---------- audio / speech / vibration ----------
let actx = null;
function initAudio() {
  try {
    actx = actx || new (window.AudioContext || window.webkitAudioContext)();
    if (actx.state === 'suspended') actx.resume();
  } catch (e) {}
}
function beep(freq, start, dur, type, vol) {
  if (!actx) return;
  type = type || 'square'; vol = vol == null ? 0.35 : vol;
  const o = actx.createOscillator(), g = actx.createGain(), t = actx.currentTime + start;
  o.type = type; o.frequency.value = freq;
  g.gain.setValueAtTime(0, t);
  g.gain.linearRampToValueAtTime(vol, t + 0.01);
  g.gain.setValueAtTime(vol, t + dur - 0.02);
  g.gain.linearRampToValueAtTime(0, t + dur);
  o.connect(g); g.connect(actx.destination);
  o.start(t); o.stop(t + dur + 0.02);
}
function playPattern(l) {
  if (l === 1) { [0, 0.3].forEach(s => beep(660, s, 0.2)); }
  else if (l === 2) { [0, 0.25, 0.5].forEach(s => beep(880, s, 0.18)); }
  else if (l === 3) { for (let i = 0; i < 6; i++) beep(i % 2 ? 660 : 990, i * 0.22, 0.2); }
  else if (l === 'ok') { beep(523, 0, 0.15, 'sine'); beep(784, 0.18, 0.25, 'sine'); }
}
function speak(text, delayMs) {
  if (!('speechSynthesis' in window)) return;
  setTimeout(() => {
    try {
      speechSynthesis.cancel();
      const u = new SpeechSynthesisUtterance(text);
      u.rate = 0.95; u.volume = 1;
      speechSynthesis.speak(u);
    } catch (e) {}
  }, delayMs || 0);
}
function vibrate(p) { if (cfg.vibrate && navigator.vibrate) navigator.vibrate(p); }

function fireAlert(l) {
  S.lastAlertAt = Date.now();
  const txt = ['', 'GPS signal weakening', 'GPS signal poor. Do not rely on GPS.', 'GPS signal lost'][l];
  if (cfg.sound) playPattern(l);
  vibrate([[], [200, 100, 200], [400, 150, 400, 150, 400], [800, 200, 800, 200, 800]][l]);
  if (cfg.speech) speak(txt, cfg.sound ? 1400 : 0);
}
function fireRecovered() {
  S.lastAlertAt = Date.now();
  if (cfg.sound) playPattern('ok');
  vibrate([150]);
  if (cfg.speech) speak('GPS signal recovered', cfg.sound ? 600 : 0);
}

// ---------- wake lock ----------
async function requestWake() {
  try {
    if ('wakeLock' in navigator) {
      S.wake = await navigator.wakeLock.request('screen');
      S.wake.addEventListener('release', () => { S.wake = null; });
    }
  } catch (e) {}
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && S.running && !S.wake) requestWake();
});

// ---------- geolocation ----------
function start() {
  if (!('geolocation' in navigator)) { showMsg('This browser has no Geolocation support.'); return; }
  showMsg('');
  initAudio();
  requestWake();
  S.running = true;
  S.startedAt = Date.now();
  S.lastFixAt = 0; S.last = null; S.samples = []; S.track = [];
  S.fixes = 0; S.errors = 0; S.lastErr = null;
  S.level = 0; S.lowerSince = 0; S.lastAlertAt = 0;
  try { localStorage.removeItem('gpswatch.track'); } catch (e) {}
  S.watchId = navigator.geolocation.watchPosition(onFix, onErr, {
    enableHighAccuracy: true, maximumAge: 0, timeout: 15000
  });
  log('Monitoring started');
  evaluate();
}

function stop() {
  if (S.watchId != null) navigator.geolocation.clearWatch(S.watchId);
  S.watchId = null; S.running = false; S.level = 0; S.reasons = [];
  if (S.wake) { try { S.wake.release(); } catch (e) {} S.wake = null; }
  saveTrack();
  log('Monitoring stopped');
  evaluate();
}

function onFix(p) {
  const now = Date.now(), c = p.coords;
  S.lastFixAt = now; S.fixes++; S.lastErr = null;
  S.last = {
    lat: c.latitude, lon: c.longitude, acc: c.accuracy, alt: c.altitude,
    spd: c.speed, hdg: c.heading, at: now
  };
  S.samples.push({ t: now, acc: c.accuracy });
  while (S.samples.length && now - S.samples[0].t > 600000) S.samples.shift();
  S.track.push([p.timestamp || now, c.latitude, c.longitude, c.altitude, c.accuracy, c.speed]);
  if (S.track.length > 50000) S.track.shift();
  if (S.fixes % 10 === 0) saveTrack();
  evaluate();
}

function onErr(err) {
  S.errors++; S.lastErr = err;
  if (err.code === 1) {
    showMsg('Location permission denied. Allow location access for this site in your browser settings, then tap Start.');
    stop();
    return;
  }
  evaluate();
}

function saveTrack() {
  try { localStorage.setItem('gpswatch.track', JSON.stringify(S.track)); } catch (e) {}
}

// ---------- signal evaluation ----------
function trend() {
  const now = Date.now();
  const recent = S.samples.filter(s => now - s.t <= 15000).map(s => s.acc);
  const base = S.samples.filter(s => now - s.t > 45000 && now - s.t <= 600000).map(s => s.acc);
  if (recent.length < 3 || base.length < 10) return null;
  const r = mean(recent), b = median(base);
  if (r > b * 1.75 && r - b >= 8) return `Accuracy worsening: about ${Math.round(b)} m to ${Math.round(r)} m`;
  return null;
}

function evaluate() {
  const now = Date.now();
  let lvl = 0, reasons = [], acquiring = false, testing = false;

  if (S.override && now < S.override.until) {
    testing = true; lvl = S.override.level; reasons = ['TEST: simulated condition'];
  } else {
    S.override = null;
    if (!S.running) {
      S.level = 0; S.reasons = []; S.acquiring = false; render(); return;
    }
    const ref = S.lastFixAt || S.startedAt;
    const gap = (now - ref) / 1000;
    S.gap = gap;
    if (!S.lastFixAt && gap < cfg.acquire) {
      acquiring = true;
    } else {
      if (gap >= cfg.lostGap) { lvl = 3; reasons.push(`No GPS fix for ${Math.round(gap)} s`); }
      else if (gap >= cfg.poorGap) { lvl = 2; reasons.push(`No GPS fix for ${Math.round(gap)} s`); }
      else if (gap >= cfg.warnGap) { lvl = 1; reasons.push(`No GPS update for ${Math.round(gap)} s`); }

      const acc = S.last ? S.last.acc : null;
      if (acc != null && gap < cfg.lostGap) {
        if (acc >= cfg.poorAcc) { lvl = Math.max(lvl, 2); reasons.push(`Accuracy poor: ±${Math.round(acc)} m`); }
        else if (acc >= cfg.warnAcc) { lvl = Math.max(lvl, 1); reasons.push(`Accuracy reduced: ±${Math.round(acc)} m`); }
        const tr = trend();
        if (tr) { lvl = Math.max(lvl, 1); reasons.push(tr); }
      }
      if (S.lastErr && gap >= cfg.warnGap) {
        reasons.push('Receiver: ' + (S.lastErr.code === 3 ? 'timed out waiting for position' : 'position unavailable'));
      }
    }
  }

  // hysteresis: hold the higher warning for 5 s after conditions improve
  if (!testing && lvl < S.level) {
    if (!S.lowerSince) S.lowerSince = now;
    if (now - S.lowerSince < 5000) { lvl = S.level; reasons = ['Signal recovering… holding warning']; }
    else S.lowerSince = 0;
  } else {
    S.lowerSince = 0;
  }

  const prev = S.level;
  S.level = lvl; S.acquiring = acquiring; S.reasons = reasons;

  if (lvl > prev) { fireAlert(lvl); log(`${LEVELS[lvl]}: ${reasons.join('; ')}`); }
  else if (lvl === 0 && prev > 0) { fireRecovered(); log('GPS signal recovered'); }
  else if (lvl < prev) { log(`Improved to ${LEVELS[lvl]}`); }
  else if (lvl >= 1) {
    const every = lvl === 3 ? 6000 : lvl === 2 ? 12000 : 30000;
    if (now - S.lastAlertAt >= every) fireAlert(lvl);
  }
  render();
}

// ---------- rendering ----------
function render() {
  const st = $('status');
  st.className = '';
  if (!S.running && !S.override) {
    $('sBig').textContent = 'READY';
    $('sSub').textContent = S.track.length ? 'Stopped. Previous track can be exported.' : 'Tap Start to begin monitoring';
  } else if (S.acquiring) {
    st.classList.add('acq');
    $('sBig').textContent = 'ACQUIRING';
    $('sSub').textContent = 'Waiting for first GPS fix…';
  } else {
    st.classList.add('lv' + S.level);
    $('sBig').textContent = LEVELS[S.level];
    $('sSub').textContent = S.level === 0 ? 'Signal steady' : S.reasons.join(' · ');
  }

  const l = S.last, now = Date.now();
  $('vAcc').textContent = l ? Math.round(l.acc) : '–';
  $('vAge').textContent = S.lastFixAt ? Math.round((now - S.lastFixAt) / 1000) : '–';
  $('vSpd').textContent = l && l.spd != null ? (l.spd * 1.94384).toFixed(0) : '–';
  $('vHdg').textContent = l && l.hdg != null && !isNaN(l.hdg) ? String(Math.round(l.hdg)).padStart(3, '0') : '–';
  $('vAlt').textContent = l && l.alt != null ? Math.round(l.alt * 3.28084) : '–';
  $('vCnt').textContent = S.fixes;
  $('vErr').textContent = S.errors;
  $('pos').innerHTML = l ? `${fmtPos(l.lat, l.lon)}<br><span class="note">fix at ${hhmmss(l.at)}</span>` : '–';

  // dead reckoning when signal is poor/lost
  const dr = $('dr');
  if (S.running && S.level >= 2 && l && l.spd != null && l.spd > 2 && l.hdg != null && !isNaN(l.hdg)) {
    const dt = (now - l.at) / 1000, dist = l.spd * dt;
    const [la, lo] = destPoint(l.lat, l.lon, l.hdg, dist);
    dr.style.display = 'block';
    $('drPos').innerHTML = fmtPos(la, lo);
    $('drNote').textContent =
      `Estimate only: assumes ${Math.round(l.spd * 1.94384)} kt on ${String(Math.round(l.hdg)).padStart(3, '0')}°T held for ${Math.round(dt)} s ` +
      `(${(dist / 1852).toFixed(1)} nm since last fix). Ignores wind changes and turns.`;
  } else {
    dr.style.display = 'none';
  }

  $('btnStart').style.display = S.running ? 'none' : '';
  $('btnStop').style.display = S.running ? '' : 'none';
  $('btnGpx').disabled = S.track.length === 0;
  drawChart();
}

function drawChart() {
  const cv = $('chart'), dpr = window.devicePixelRatio || 1;
  const w = cv.clientWidth, h = cv.clientHeight;
  if (!w || !h) return;
  if (cv.width !== Math.round(w * dpr)) { cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr); }
  const g = cv.getContext('2d');
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, w, h);
  const now = Date.now(), span = 300000;
  const pts = S.samples.filter(s => now - s.t <= span);
  const maxY = Math.max(cfg.poorAcc * 1.25, ...pts.map(p => p.acc));
  const X = t => w - ((now - t) / span) * w;
  const Y = a => h - 4 - (Math.min(a, maxY) / maxY) * (h - 8);

  // gap shading
  if (S.running && S.lastFixAt && (now - S.lastFixAt) / 1000 >= cfg.warnGap) {
    g.fillStyle = 'rgba(214,40,40,.25)';
    g.fillRect(X(S.lastFixAt), 0, w - X(S.lastFixAt), h);
  }
  // thresholds
  g.setLineDash([4, 4]); g.lineWidth = 1;
  [[cfg.warnAcc, '#e6a100'], [cfg.poorAcc, '#e8590c']].forEach(([v, c]) => {
    g.strokeStyle = c; g.beginPath(); g.moveTo(0, Y(v)); g.lineTo(w, Y(v)); g.stroke();
  });
  g.setLineDash([]);
  // line
  if (pts.length) {
    g.strokeStyle = '#6aa9ff'; g.lineWidth = 2; g.beginPath();
    pts.forEach((p, i) => { const x = X(p.t), y = Y(p.acc); i ? g.lineTo(x, y) : g.moveTo(x, y); });
    g.stroke();
  }
}

// ---------- GPX export ----------
function exportGPX() {
  if (!S.track.length) return;
  const pts = S.track.map(t => {
    const ele = t[3] != null ? `<ele>${t[3].toFixed(1)}</ele>` : '';
    return `<trkpt lat="${t[1]}" lon="${t[2]}">${ele}<time>${new Date(t[0]).toISOString()}</time></trkpt>`;
  }).join('\n');
  const gpx = `<?xml version="1.0" encoding="UTF-8"?>\n<gpx version="1.1" creator="GPS Watch" xmlns="http://www.topografix.com/GPX/1/1">\n<trk><name>Flight ${new Date(S.track[0][0]).toISOString()}</name><trkseg>\n${pts}\n</trkseg></trk>\n</gpx>`;
  const url = URL.createObjectURL(new Blob([gpx], { type: 'application/gpx+xml' }));
  const a = document.createElement('a');
  a.href = url; a.download = 'flight-' + new Date(S.track[0][0]).toISOString().slice(0, 16).replace(/[:T]/g, '-') + '.gpx';
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

// ---------- test mode ----------
function runTest() {
  initAudio();
  log('Alert test started');
  [1, 2, 3].forEach((lv, i) => setTimeout(() => {
    S.override = { level: lv, until: Date.now() + 3500 };
    evaluate();
  }, i * 4000));
  setTimeout(() => { S.override = null; evaluate(); }, 3 * 4000 + 100);
}

// ---------- wiring ----------
document.querySelectorAll('[data-k]').forEach(el => {
  const k = el.dataset.k;
  if (el.type === 'checkbox') el.checked = !!cfg[k]; else el.value = cfg[k];
  el.addEventListener('change', () => {
    cfg[k] = el.type === 'checkbox' ? el.checked : (parseFloat(el.value) || DEFAULTS[k]);
    saveCfg();
  });
});
$('btnStart').addEventListener('click', start);
$('btnStop').addEventListener('click', () => { if (confirm('Stop GPS monitoring?')) stop(); });
$('btnTest').addEventListener('click', runTest);
$('btnGpx').addEventListener('click', exportGPX);

function netState() {
  const n = $('net');
  n.textContent = navigator.onLine ? 'online' : 'offline (OK)';
}
window.addEventListener('online', netState);
window.addEventListener('offline', netState);
netState();

setInterval(evaluate, 1000);
window.addEventListener('resize', drawChart);
render();

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  });
}
