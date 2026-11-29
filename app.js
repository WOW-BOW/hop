/* Hop, l'autostop instantané. Auteur : Benoît Hargot. */
(() => {
'use strict';

/* =====================================================================
   1. Configuration, stockage, petits utilitaires
   ===================================================================== */
const CFG = Object.assign({
  brokers: ['wss://broker.emqx.io:8084/mqtt', 'wss://broker.hivemq.com:8884/mqtt', 'wss://test.mosquitto.org:8081/mqtt'],
  photon: 'https://photon.komoot.io',
  osrm: 'https://router.project-osrm.org',
  tiles: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
  hb: 4000,        // battement de position du conducteur (ms)
  alertMs: 30000,  // temps de réponse du conducteur à une demande
  holdMs: 5000     // arrêt simulé à la prise en charge et à la dépose
}, window.HOP_CFG || {});
const VERSION = '1.2.1';
const NATIVE = window.HopNative || null;   // présent dans l'appli Android : notifications, GPS et détection de Maps/Waze

const NS = 'hop' + ((new URLSearchParams(location.search).get('profil') || '').replace(/[^a-z0-9]/gi, '').slice(0, 8)) + '.';
const $ = s => document.querySelector(s);
const rid = n => Array.from(crypto.getRandomValues(new Uint8Array(n)), b => 'abcdefghjkmnpqrstuvwxyz23456789'[b % 31]).join('');
const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* stockage plein ou indisponible */ } }
};
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const logs = [];
function log(msg) { const d = new Date(); logs.unshift(`${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')} ${msg}`); if (logs.length > 60) logs.pop(); }

function nlog(msg) { log(msg); if (window.HopNative) { try { window.HopNative.log(msg); } catch (e) { /* ancienne version de l'appli Android */ } } }

const fmtMin = s => { const m = Math.max(0, Math.round(s / 60)); return m < 1 ? 'moins d\'1 min' : m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')}`; };
const fmtKm = m => { const k = m / 1000; return (k < 10 ? k.toFixed(1).replace('.', ',') : Math.round(k)) + ' km'; };
const fmtEur = v => v <= 0 ? 'Gratuit' : v.toFixed(2).replace('.', ',') + ' €';
const fmtRate = v => v <= 0 ? 'Gratuit' : v.toFixed(2).replace('.', ',') + ' €/km';
const fmtNote = v => v.toFixed(1).replace('.', ',');
const short = label => String(label || '').split(',')[0];
const rtText = r => r && r.n ? `<span class="star">★</span> ${fmtNote(r.avg)}` : '';
const plural = (n, one, many) => `${n} ${n > 1 ? many : one}`;
const town = pl => { if (pl && pl.city) return pl.city; const parts = String(pl && pl.label || '').split(','); return parts[parts.length - 1].replace(/^\s*\d{4,5}\s*/, '').trim() || parts[0]; };

/* =====================================================================
   2. Profil, groupe de test, état de l'appli
   ===================================================================== */
const me = Object.assign({ uid: rid(10), name: '', car: '', plate: '', rt: { d: { sum: 0, n: 0, cond: 0 }, p: { sum: 0, n: 0 } } }, store.get(NS + 'me', {}));
const saveMe = () => store.set(NS + 'me', me);
const rtOf = role => { const r = me.rt[role]; return { avg: r.n ? r.sum / r.n : 0, n: r.n, cond: r.n && role === 'd' ? r.cond / r.n : 0 }; };
const cleanCode = s => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12);
let group = cleanCode((location.hash.match(/g=([A-Za-z0-9]+)/) || [])[1]) || store.get(NS + 'group', '') || 'HOPTEST';   // groupe commun par défaut : un iPhone installé ne garde pas le code du lien
store.set(NS + 'group', group);
const inviteUrl = () => location.origin + location.pathname.replace(/index\.html$/, '') + '#g=' + group;

const S = Object.assign({
  tab: 'drive',
  d: { from: null, to: null, seats: 3, rate: 0.05, maxDet: 10, mode: 'sim10', trip: null },
  p: { from: null, to: null, freeOnly: false, st: 'plan', ride: null, declined: [] }
}, store.get(NS + 's', {}));
let preview = null, previewErr = '';             // itinéraire calculé avant le départ
const forms = { d: {}, p: {} };                  // notes en cours de saisie
const reviews = store.get(NS + 'rev', {});        // avis croisés par trajet
const offers = {};                               // conducteurs visibles : uid -> { o, route, pos, seen, match }
let saveTimer;
function saveS() { clearTimeout(saveTimer); saveTimer = setTimeout(() => { const t = S.d.trip; store.set(NS + 's', { tab: S.tab, d: Object.assign({}, S.d, { trip: t ? Object.assign({}, t, { req: null }) : null }), p: S.p }); }, 300); }
(function restore() {
  const t = S.d.trip;
  if (t && (!t.route || Date.now() - t.lastTick > 3 * 3600e3)) S.d.trip = null;
  if (S.d.trip) S.d.trip.req = null;
  if (S.p.st === 'wait') { S.p.st = 'results'; S.p.ride = null; }
  if (S.p.ride && Date.now() - S.p.ride.at > 6 * 3600e3) { S.p.st = 'plan'; S.p.ride = null; }
  if (!S.p.declined) S.p.declined = [];
})();

/* =====================================================================
   3. Géométrie : distances, polylignes, point le plus proche d'un trajet
   ===================================================================== */
const rad = d => d * Math.PI / 180;
function hav(a, b) {
  const dLat = rad(b[0] - a[0]), dLng = rad(b[1] - a[1]);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a[0])) * Math.cos(rad(b[0])) * Math.sin(dLng / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.sqrt(h));
}
function decodePoly(str) {
  const pts = []; let i = 0, lat = 0, lng = 0;
  while (i < str.length) {
    for (const k of [0, 1]) { let r = 0, sh = 0, b; do { b = str.charCodeAt(i++) - 63; r |= (b & 31) << sh; sh += 5; } while (b >= 32); const d = (r & 1) ? ~(r >> 1) : (r >> 1); if (k === 0) lat += d; else lng += d; }
    pts.push([lat / 1e5, lng / 1e5]);
  }
  return pts;
}
function encodePoly(pts) {
  let out = '', pl = 0, pg = 0;
  const enc = v => { v = v < 0 ? ~(v << 1) : (v << 1); let s = ''; while (v >= 32) { s += String.fromCharCode((32 | (v & 31)) + 63); v >>= 5; } return s + String.fromCharCode(v + 63); };
  pts.forEach(p => { const la = Math.round(p[0] * 1e5), lo = Math.round(p[1] * 1e5); out += enc(la - pl) + enc(lo - pg); pl = la; pg = lo; });
  return out;
}
function simplify(pts, tol) {                    // Douglas-Peucker, renvoie les index gardés
  const n = pts.length; if (n < 3) return pts.map((_, i) => i);
  const c = Math.cos(rad(pts[0][0])), X = pts.map(q => [q[1] * c * 111320, q[0] * 110540]);
  const keep = new Uint8Array(n); keep[0] = keep[n - 1] = 1; const st = [[0, n - 1]];
  while (st.length) {
    const [a, b] = st.pop(), ax = X[a][0], ay = X[a][1], dx = X[b][0] - ax, dy = X[b][1] - ay, L = dx * dx + dy * dy;
    let md = 0, mi = -1;
    for (let i = a + 1; i < b; i++) { let f = L ? ((X[i][0] - ax) * dx + (X[i][1] - ay) * dy) / L : 0; f = Math.max(0, Math.min(1, f)); const d = Math.hypot(X[i][0] - ax - f * dx, X[i][1] - ay - f * dy); if (d > md) { md = d; mi = i; } }
    if (md > tol) { keep[mi] = 1; st.push([a, mi], [mi, b]); }
  }
  const idx = []; for (let i = 0; i < n; i++) if (keep[i]) idx.push(i); return idx;
}
function nearest(route, p, sMin = 0) {           // point du trajet le plus proche de p, après l'instant sMin
  const c = Math.cos(rad(p[0])), X = q => [(q[1] - p[1]) * c * 111320, (q[0] - p[0]) * 110540];
  const pts = route.pts, t = route.t; let best = null;
  for (let i = 0; i < pts.length - 1; i++) {
    if (t[i + 1] < sMin) continue;
    const a = X(pts[i]), b = X(pts[i + 1]), dx = b[0] - a[0], dy = b[1] - a[1], L = dx * dx + dy * dy;
    let f = L ? -(a[0] * dx + a[1] * dy) / L : 0; f = Math.max(0, Math.min(1, f));
    const span = t[i + 1] - t[i];
    if (t[i] + f * span < sMin) f = span ? (sMin - t[i]) / span : 1;
    const d = Math.hypot(a[0] + f * dx, a[1] + f * dy);
    if (!best || d < best.d) best = { d, i, s: t[i] + f * span, pt: [pts[i][0] + f * (pts[i + 1][0] - pts[i][0]), pts[i][1] + f * (pts[i + 1][1] - pts[i][1])] };
  }
  return best;
}
function pointAt(route, s) {                     // position sur le trajet à l'instant s
  const t = route.t, pts = route.pts, n = t.length;
  if (s <= 0) return pts[0]; if (s >= t[n - 1]) return pts[n - 1];
  let lo = 0, hi = n - 1; while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (t[mid] <= s) lo = mid; else hi = mid; }
  const f = (s - t[lo]) / ((t[hi] - t[lo]) || 1);
  return [pts[lo][0] + f * (pts[hi][0] - pts[lo][0]), pts[lo][1] + f * (pts[hi][1] - pts[lo][1])];
}
function distLeft(route, s) {                    // mètres restants à partir de l'instant s
  const t = route.t, n = t.length; if (s >= t[n - 1]) return 0;
  if (!route.cum) { route.cum = [0]; for (let i = 1; i < n; i++) route.cum.push(route.cum[i - 1] + hav(route.pts[i - 1], route.pts[i])); }
  let lo = 0, hi = n - 1; while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (t[mid] <= s) lo = mid; else hi = mid; }
  const f = (s - t[lo]) / ((t[hi] - t[lo]) || 1);
  return route.cum[n - 1] - (route.cum[lo] + f * (route.cum[hi] - route.cum[lo]));
}

/* =====================================================================
   4. Adresses (Photon) et itinéraires (OSRM)
   ===================================================================== */
async function getJson(url, ms = 12000, signal) {
  const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), ms);
  if (signal) signal.addEventListener('abort', () => ctl.abort());
  try { const r = await fetch(url, { signal: ctl.signal }); if (!r.ok) throw new Error('HTTP ' + r.status); return await r.json(); }
  finally { clearTimeout(timer); }
}
function plabel(p) {
  const road = [p.street || (p.type === 'street' ? p.name : ''), p.housenumber].filter(Boolean).join(' ');
  const cityName = p.city || p.town || p.village || '';
  const place = p.name && p.name !== p.street && p.type !== 'street' && p.name !== cityName ? p.name : '';
  const city = cityName ? [p.postcode, cityName].filter(Boolean).join(' ') : '';
  const parts = []; [place, road, city].forEach(x => { if (x && !parts.includes(x)) parts.push(x); });
  if (parts.length === 1 && p.country && p.country !== 'Belgique' && p.country !== 'België / Belgique / Belgien') parts.push(p.country);
  return parts.join(', ') || p.country || 'Lieu sans nom';
}
function biasCenter() { if (gps.pos) return gps.pos; if (M.map) { const c = M.map.getCenter(); return [c.lat, c.lng]; } return [50.64, 4.67]; }
async function geocode(q, signal) {
  const c = biasCenter();
  const j = await getJson(`${CFG.photon}/api/?q=${encodeURIComponent(q)}&limit=6&lang=fr&lat=${c[0].toFixed(4)}&lon=${c[1].toFixed(4)}`, 9000, signal);
  const seen = new Set();
  return (j.features || []).map(f => ({ lat: f.geometry.coordinates[1], lng: f.geometry.coordinates[0], label: plabel(f.properties), city: f.properties.city || f.properties.town || f.properties.village || f.properties.name || '' })).filter(x => !seen.has(x.label) && seen.add(x.label));
}
async function reverse(lat, lng) {
  try { const j = await getJson(`${CFG.photon}/reverse?lat=${lat.toFixed(6)}&lon=${lng.toFixed(6)}&lang=fr`, 8000); const f = j.features && j.features[0]; if (f) return plabel(f.properties); } catch (e) { /* on garde les coordonnées */ }
  return `${lat.toFixed(5)}, ${lng.toFixed(5)}`;
}
let osrmChain = Promise.resolve();
function osrm(path) {                            // une requête à la fois, espacée : le serveur public est limité
  const run = () => getJson(`${CFG.osrm}/route/v1/driving/${path}`, 15000);
  const p = osrmChain.then(run, run); osrmChain = p.then(() => sleep(300), () => sleep(300)); return p;
}
const coordStr = pts => pts.map(p => `${(+p[1]).toFixed(6)},${(+p[0]).toFixed(6)}`).join(';');
async function osrmRoute(points) {               // itinéraire complet avec le temps de passage à chaque point
  const j = await osrm(`${coordStr(points)}?overview=false&steps=true&geometries=polyline`);
  if (j.code !== 'Ok' || !j.routes || !j.routes[0]) throw new Error('Itinéraire introuvable');
  const r = j.routes[0], pts = [], t = [], legEnd = []; let T = 0;
  r.legs.forEach(leg => {
    leg.steps.forEach(st => {
      const g = decodePoly(st.geometry); if (!g.length) return;
      const ds = [0]; for (let i = 1; i < g.length; i++) ds.push(ds[i - 1] + hav(g[i - 1], g[i]));
      const D = ds[ds.length - 1];
      g.forEach((p, i) => { if (i === 0 && pts.length) return; pts.push(p); t.push(T + (D > 0 ? st.duration * ds[i] / D : 0)); });
      T += st.duration;
    });
    legEnd.push(pts.length - 1);
  });
  if (pts.length < 2) throw new Error('Itinéraire trop court');
  return { pts, t, legEnd, dist: r.distance, dur: t[t.length - 1], legs: r.legs.map(l => ({ dist: l.distance, dur: l.duration })) };
}
async function osrmLegs(points) {                // durées seulement, pour évaluer un détour
  const j = await osrm(`${coordStr(points)}?overview=false&steps=false`);
  if (j.code !== 'Ok' || !j.routes || !j.routes[0]) throw new Error('Itinéraire introuvable');
  const r = j.routes[0]; return { dur: r.duration, dist: r.distance, legs: r.legs.map(l => ({ dist: l.distance, dur: l.duration })) };
}

/* Lien ou texte partagé depuis Google Maps, Waze ou une autre appli */
function asCoords(s) { const m = String(s).match(/^\s*(-?\d{1,2}\.\d+)\s*,\s*(-?\d{1,3}\.\d+)\s*$/); return m ? { lat: +m[1], lng: +m[2] } : null; }
function parseShared(text) {
  const res = {}, urls = String(text).match(/https?:\/\/[^\s]+/g) || []; let rest = String(text), view = null;
  urls.forEach(u => { rest = rest.replace(u, ' '); });
  for (const u of urls) {
    let d; try { d = decodeURIComponent(u); } catch (e) { d = u; }
    const m = d.match(/[?&](?:ll|destination|daddr|q|query)=(-?\d{1,2}\.\d+),\s*(-?\d{1,3}\.\d+)/) || d.match(/!3d(-?\d{1,2}\.\d+)!4d(-?\d{1,3}\.\d+)/);
    if (m) res.to = { lat: +m[1], lng: +m[2] };
    const v = d.match(/@(-?\d{1,2}\.\d+),(-?\d{1,3}\.\d+)/); if (v) view = { lat: +v[1], lng: +v[2] };
    const dir = d.match(/\/maps\/dir\/([^?]+)/);
    if (dir) { const segs = dir[1].split('/').filter(s => s && s[0] !== '@' && !s.startsWith('data=')).map(s => s.replace(/\+/g, ' ')); if (segs.length >= 2) { res.fromText = segs[0]; res.toText = segs[segs.length - 1]; } else if (segs.length === 1) res.toText = segs[0]; }
    const place = d.match(/\/maps\/place\/([^/@?]+)/); if (place && !res.toText) res.toText = place[1].replace(/\+/g, ' ');
    const qt = d.match(/[?&](?:destination|daddr|q|query)=([^&]+)/); if (qt && !res.to && !res.toText) res.toText = qt[1].replace(/\+/g, ' ');
    if (/maps\.app\.goo\.gl|goo\.gl\/maps|waze\.com\/ul\/h/.test(d)) res.shortLink = true;
  }
  rest = rest.replace(/[ \t]+/g, ' ').trim();
  if (rest && !res.toText) {
    const m = rest.replace(/\n/g, ' ').match(/^(?:itin[ée]raire\s+)?(?:de|from)\s+(.+?)\s+(?:à|vers|to)\s+(.+?)(?:\s+(?:via|par)\b.*)?$/i);
    if (m) { res.fromText = m[1]; res.toText = m[2].replace(/[.\s]+$/, ''); } else res.toText = rest.split('\n')[0].slice(0, 140);
  }
  if (res.fromText && /^(ma position|votre position|your location|my location)$/i.test(res.fromText.trim())) delete res.fromText;
  for (const k of ['to', 'from']) { const c = res[k + 'Text'] && asCoords(res[k + 'Text']); if (c) { res[k] = c; delete res[k + 'Text']; } }
  if (!res.to && !res.toText && view) res.to = view;
  return res;
}
async function resolvePlace(coords, text) {
  if (coords) return { lat: coords.lat, lng: coords.lng, label: await reverse(coords.lat, coords.lng) };
  if (text) { const r = await geocode(text); if (r[0]) return r[0]; }
  return null;
}
async function handleShared(text) {
  const r = parseShared(text), side = S.tab === 'ride' ? S.p : S.d;
  if (S.d.trip || S.p.st !== 'plan') { toast('Termine d\'abord ton trajet en cours pour utiliser un lieu partagé.'); return; }
  try {
    const to = await resolvePlace(r.to, r.toText), from = await resolvePlace(r.from, r.fromText);
    if (to) side.to = to; if (from) side.from = from;
    if (to) toast(`Destination reçue : ${to.label}. Vérifie puis lance.`);
    else toast(r.shortLink ? 'Lien reçu, mais il ne contient pas l\'adresse en clair. Tape la destination ici.' : 'Je n\'ai pas trouvé d\'adresse dans ce partage. Tape la destination ici.');
  } catch (e) { toast('Adresse partagée illisible pour l\'instant. Tape la destination ici.'); }
  saveS(); render(); updatePreview();
}

/* Arrivée depuis le pop-up affiché quand Google Maps ou Waze démarre un itinéraire */
let pendingNav = null, navAsk = null, modalKind = '', navTk = 0;
function navBusy() { const t = S.d.trip; return !!(t && (!t.fin || t.toRate.length)) || S.p.st !== 'plan'; }
async function fromNav(role, text, nav) {
  if (!me.name) { pendingNav = [role, text, nav]; return; }
  if (navBusy()) { toast('Tu as déjà un trajet en cours dans Hop.'); return; }
  if (role !== 'drive' && role !== 'ride') {        // on pose la question : conducteur ou passager ?
    navAsk = { text, nav }; modalKind = 'ask';
    nlog('Choix conducteur ou passager affiché' + (text ? ' pour ' + text : ''));
    $('#modal').innerHTML = `<div class="signrow" style="margin:0 0 6px"><span class="kraft small">${esc(text ? short(text) : 'Où ?')}</span><p>Itinéraire lancé dans ton appli de navigation</p></div>
      <h2>Tu publies ce trajet sur Hop ?</h2>
      <p class="sub">${text ? 'Vers ' + esc(text) + ', depuis ta position.' : 'Depuis ta position. Tu préciseras la destination juste après.'}</p>
      <button class="btn big" id="askDrive" data-act="askRole" data-v="drive">Je conduis : publier mon trajet</button>
      <button class="btn big light" data-act="askRole" data-v="ride" style="margin-top:10px">Je suis passager : chercher une voiture</button>
      <button class="btn light big" data-act="closeModal" style="margin-top:10px">Pas cette fois</button>`;
    $('#modal').hidden = false; $('#scrim').hidden = false;
    const b = $('#askDrive'); if (b) b.focus();
    if (nav) gpsStart();
    return;
  }
  await applyNav(role, text, nav, !!nav);
}
async function applyNav(role, text, nav, auto) {
  const tk = ++navTk;                                // une seule publication automatique à la fois
  S.d.trip = null; S.tab = role === 'ride' ? 'ride' : 'drive';
  const side = S.tab === 'ride' ? S.p : S.d;
  if (nav) { S.d.mode = 'gps'; side.to = null; side.from = null; }
  saveS(); render();
  if (nav) { toast('Je récupère ta position…'); const p = await gpsOnce(); if (p) { side.from = { lat: p[0], lng: p[1], label: await reverse(p[0], p[1]) }; saveS(); render(); } }
  if (text) await handleShared(text);
  if (!side.to) {
    toast(text ? 'Je n\'ai pas trouvé cette destination. Tape-la ici.' : 'Indique ta destination : je n\'ai pas pu la lire dans Maps.');
    updatePreview(); const i = document.getElementById(S.tab === 'ride' ? 'in_p.to' : 'in_d.to'); if (i) i.focus(); return;
  }
  if (!side.from) { toast('Position introuvable. Indique ton départ, puis lance.'); return; }
  if (!auto) return;
  if (tk !== navTk) return;
  if (S.tab === 'ride') { pSearch(); nlog('Recherche lancée vers ' + side.to.label); return; }
  for (let i = 0; i < 60 && !preview && !previewErr && tk === navTk && !S.d.trip; i++) await sleep(400);
  if (!preview || tk !== navTk || S.d.trip || S.tab !== 'drive') return;
  await dStart(); nlog('Trajet publié vers ' + S.d.trip.to.label);
  toast(`Trajet publié vers ${short(S.d.trip.to.label)}. Bonne route.`);
  if (NATIVE) setTimeout(() => { try { NATIVE.back(); } catch (e) { /* rien */ } }, 2600);   // on rend l'écran à Maps ou Waze
}
window.hopFromNative = (role, text, nav) => { fromNav(role || 'ask', text || '', !!nav); };

/* =====================================================================
   5. Temps réel : relais MQTT, messages chiffrés avec le code de groupe
   ===================================================================== */
const te = new TextEncoder(), td = new TextDecoder();
const Net = { clients: [], key: null, prefix: '', seen: new Set() };
const b64 = u8 => { let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return btoa(s); };
const unb64 = str => { const s = atob(str), u = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i); return u; };
async function deriveKeys(code) {
  const base = await crypto.subtle.importKey('raw', te.encode('hop:' + code), 'PBKDF2', false, ['deriveKey']);
  Net.key = await crypto.subtle.deriveKey({ name: 'PBKDF2', salt: te.encode('hop-v1-sel'), iterations: 60000, hash: 'SHA-256' }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', te.encode('hop-salon:' + code)));
  Net.prefix = 'hop1/' + Array.from(h.slice(0, 10), b => b.toString(16).padStart(2, '0')).join('');
}
async function enc(obj) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, Net.key, te.encode(JSON.stringify(obj))));
  const out = new Uint8Array(12 + ct.length); out.set(iv); out.set(ct, 12); return b64(out);
}
async function dec(str) { const raw = unb64(str); return JSON.parse(td.decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: raw.slice(0, 12) }, Net.key, raw.slice(12)))); }
const netUp = () => Net.clients.filter(c => c._up).length;
function netStatus() {
  const n = netUp(), e = $('#net'); if (!e) return;
  e.className = 'net ' + (n ? 'ok' : 'ko'); liveSet('net', n ? `En ligne, ${group}` : 'Hors ligne');
}
async function netStart() {
  await deriveKeys(group);
  CFG.brokers.forEach((url, i) => {
    let c;
    try { c = mqtt.connect(url, { clientId: `hop_${me.uid}_${i}_${rid(3)}`, keepalive: 30, reconnectPeriod: 4000, connectTimeout: 10000, clean: true }); }
    catch (e) { log(`Relais ${i + 1} : ${e.message}`); return; }
    c.on('connect', () => {
      c._up = true; log(`Relais ${i + 1} connecté`); netStatus();
      c.subscribe([`${Net.prefix}/drv/+`, `${Net.prefix}/pos/+`, `${Net.prefix}/usr/${me.uid}`], { qos: 1 });
      onNetUp();
    });
    c.on('close', () => { if (c._up) log(`Relais ${i + 1} déconnecté`); c._up = false; netStatus(); });
    c.on('error', e => { log(`Relais ${i + 1} : ${e && e.message || 'erreur'}`); });
    c.on('message', (topic, payload) => { onRaw(topic, payload); });
    Net.clients.push(c);
  });
}
async function pub(sfx, obj, opt = {}) {
  const body = obj == null ? '' : await enc(obj);
  Net.clients.forEach(c => { if (c._up || opt.qos) { try { c.publish(`${Net.prefix}/${sfx}`, body, { qos: opt.qos || 0, retain: !!opt.retain }); } catch (e) { /* relais indisponible */ } } });
}
const send = (uid, obj) => pub(`usr/${uid}`, Object.assign({ m: rid(8), from: me.uid }, obj), { qos: 1 });
async function onRaw(topic, payload) {
  const parts = topic.split('/'), kind = parts[2], id = parts[3], txt = td.decode(payload);
  if (!txt) { if (kind === 'drv' && offers[id]) { delete offers[id]; onOffersChanged(); } return; }
  let o; try { o = await dec(txt); } catch (e) { return; }      // autre groupe ou message abîmé
  if (kind === 'drv') onOffer(id, o);
  else if (kind === 'pos') onPos(id, o);
  else if (kind === 'usr') { if (o.m) { if (Net.seen.has(o.m)) return; Net.seen.add(o.m); if (Net.seen.size > 800) Net.seen.clear(); } onMsg(o); }
}
function onOffer(uid, o) {
  if (uid === me.uid || !o || !o.poly || Date.now() - o.ts > 6 * 3600e3) return;   // on ignore les vieux trajets restés sur le relais
  const f = offers[uid]; if (f && f.o.ts >= o.ts) return;
  const pts = decodePoly(o.poly);
  offers[uid] = { o, route: { pts, t: o.t, dur: o.t[o.t.length - 1] }, pos: f && f.pos && f.pos.rv === o.rv ? f.pos : null, seen: f ? f.seen : 0, match: null, matchAt: 0 };
  onOffersChanged();
}
function onPos(uid, p) {
  if (uid === me.uid) return; const f = offers[uid]; if (!f) return;
  if (p.st === 'off') { delete offers[uid]; onOffersChanged(); return; }
  if (f.pos && p.ts <= f.pos.ts) return;
  f.pos = p; f.seen = Date.now();
}
const isLive = f => !!(f && f.pos && f.pos.rv === f.o.rv && Date.now() - f.seen < 15000);
function onNetUp() {
  const t = S.d.trip;
  if (t && !t.fin) { dPublishOffer(); dBeat(); } else pub(`drv/${me.uid}`, null, { retain: true });
}
function onMsg(o) {
  if (o.type === 'req') dOnRequest(o);
  else if (o.type === 'cancel') dOnCancel(o);
  else if (o.type === 'ride') pOnRide(o);
  else if (o.type === 'review') onReview(o);
}

/* =====================================================================
   6. Position : GPS réel ou simulation
   ===================================================================== */
const gps = { pos: null, acc: 0, watch: null, err: '' };
function gpsStart() {
  if (gps.watch != null || !navigator.geolocation) return;
  gps.watch = navigator.geolocation.watchPosition(p => {
    const first = !gps.pos; gps.pos = [p.coords.latitude, p.coords.longitude]; gps.acc = p.coords.accuracy; gps.err = '';
    if (first && M.map && view() === 'plan' && !preview) M.map.setView(gps.pos, 13);
    dOnGps(); drawMap();
  }, e => { gps.err = e.message || 'refusé'; log('GPS : ' + gps.err); }, { enableHighAccuracy: true, maximumAge: 3000, timeout: 20000 });
}
window.hopNativePos = (lat, lng, acc) => {     // position envoyée par l'appli Android, même en arrière-plan
  const first = !gps.pos; gps.pos = [lat, lng]; gps.acc = acc; gps.err = '';
  if (first && M.map && view() === 'plan' && !preview) M.map.setView(gps.pos, 13);
  dOnGps();
};
let nativeTripOn = null;
function nativeSync() {
  if (!NATIVE) return;
  const on = !!(S.d.trip && !S.d.trip.fin) || ['results', 'wait', 'matched', 'onboard'].includes(S.p.st);
  if (on !== nativeTripOn) { nativeTripOn = on; try { NATIVE.trip(on); } catch (e) { /* rien */ } }
}
function nativeStatus() { try { return JSON.parse(NATIVE.status()); } catch (e) { return {}; } }
async function gpsOnce() {
  gpsStart(); for (let i = 0; i < 24 && !gps.pos && !gps.err; i++) await sleep(500);
  return gps.pos;
}
let wake = null;
async function wakeOn() { try { if ('wakeLock' in navigator && document.visibilityState === 'visible') wake = await navigator.wakeLock.request('screen'); } catch (e) { /* non géré */ } }
function wakeOff() { try { if (wake) wake.release(); } catch (e) { /* rien */ } wake = null; }
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && (S.d.trip && !S.d.trip.fin || S.p.st !== 'plan')) wakeOn(); });

let AC;
function chime(ok) {
  try {
    AC = AC || new (window.AudioContext || window.webkitAudioContext)(); if (AC.state === 'suspended') AC.resume();
    const t0 = AC.currentTime;
    (ok ? [660, 990] : [880, 1175, 880, 1175]).forEach((f, i) => {
      const o = AC.createOscillator(), g = AC.createGain(); o.type = 'sine'; o.frequency.value = f;
      g.gain.setValueAtTime(0.0001, t0 + i * 0.17); g.gain.exponentialRampToValueAtTime(0.3, t0 + i * 0.17 + 0.02); g.gain.exponentialRampToValueAtTime(0.0001, t0 + i * 0.17 + 0.16);
      o.connect(g).connect(AC.destination); o.start(t0 + i * 0.17); o.stop(t0 + i * 0.17 + 0.18);
    });
  } catch (e) { /* pas de son */ }
}
const buzz = pat => { try { if (navigator.vibrate) navigator.vibrate(pat); } catch (e) { /* rien */ } };
async function notify(title, body) {
  if (NATIVE) { try { NATIVE.notify(title, body); } catch (e) { /* rien */ } return; }
  try {
    if (!('Notification' in window) || Notification.permission !== 'granted' || document.visibilityState === 'visible') return;
    const reg = await navigator.serviceWorker.getRegistration(); if (reg) reg.showNotification(title, { body, tag: 'hop', icon: 'icons/icon-192.png', vibrate: [300, 150, 300], requireInteraction: true });
  } catch (e) { /* notifications indisponibles */ }
}

/* =====================================================================
   7. Conducteur
   ===================================================================== */
const modeK = m => m === 'sim30' ? 30 : m === 'sim10' ? 10 : 1;
let previewKey = '', previewBusy = false;
async function updatePreview() {
  const d = S.d; if (S.d.trip) return;
  if (!d.from || !d.to) { preview = null; previewErr = ''; previewKey = ''; paintSummary(); drawMap(); return; }
  const key = [d.from.lat, d.from.lng, d.to.lat, d.to.lng].join(); if (key === previewKey && preview) return;
  previewKey = key; preview = null; previewErr = ''; previewBusy = true; paintSummary();
  try { const r = await osrmRoute([[d.from.lat, d.from.lng], [d.to.lat, d.to.lng]]); if (previewKey === key) preview = r; }
  catch (e) { if (previewKey === key) previewErr = 'Itinéraire impossible à calculer pour l\'instant. Vérifie les adresses ou réessaie.'; log('Itinéraire : ' + e.message); }
  if (previewKey === key) { previewBusy = false; paintSummary(); drawMap(); fitMap(); }
}
function paintSummary() {
  const e = $('#dSum'); if (!e) return; const btn = $('#dGo');
  if (preview) { e.className = 'summary'; e.innerHTML = `${fmtMin(preview.dur)}, ${fmtKm(preview.dist)}<small>Itinéraire routier réel entre tes deux adresses</small>`; }
  else if (previewErr) { e.className = 'summary err'; e.textContent = previewErr; }
  else if (previewBusy) { e.className = 'summary'; e.textContent = 'Calcul de l\'itinéraire…'; }
  else { e.className = 'summary'; e.innerHTML = 'Choisis un départ et une destination<small>Tape l\'adresse puis touche une proposition</small>'; }
  if (btn) btn.disabled = !preview;
}
async function dStart() {
  if (!preview) return;
  const d = S.d, k = modeK(d.mode);
  const t = S.d.trip = { id: rid(6), from: d.from, to: d.to, route: preview, rv: 1, s: 0, sim: d.mode !== 'gps', k, open: true, seats: d.seats, rate: d.rate, maxDet: d.maxDet,
    pos: preview.pts[0], lastTick: Date.now(), ride: null, req: null, done: [], toRate: [], earned: 0, kmShared: 0, off: 0, fin: false };
  preview = null; previewKey = '';
  if (!t.sim) { gpsStart(); if (!navigator.geolocation) { t.sim = true; t.k = 1; toast('GPS indisponible : ta position est estimée d\'après l\'heure de départ.'); } }
  try { if ('Notification' in window && Notification.permission === 'default') Notification.requestPermission(); } catch (e) { /* rien */ }
  wakeOn(); log(`Trajet publié vers ${t.to.label}`);
  dPublishOffer(); dBeat(); saveS(); render(); fitMap();
}
function dPublishOffer() {
  const t = S.d.trip; if (!t || t.fin) return;
  let tol = 20, idx = simplify(t.route.pts, tol);
  while (idx.length > 350 && tol < 400) { tol *= 2; idx = simplify(t.route.pts, tol); }   // message léger, même pour un long trajet
  pub(`drv/${me.uid}`, { v: 1, uid: me.uid, name: me.name, car: me.car, plate: me.plate, rt: rtOf('d'), seats: t.seats, rate: t.rate, maxDet: t.maxDet,
    to: t.to.label, dest: [t.to.lat, t.to.lng], poly: encodePoly(idx.map(i => t.route.pts[i])), t: idx.map(i => Math.round(t.route.t[i])), rv: t.rv, k: t.k, ts: Date.now() }, { retain: true });
  t.offerAt = Date.now();
}
function dBeat() {
  const t = S.d.trip; if (!t || t.fin) return; const r = t.ride;
  pub(`pos/${me.uid}`, { rv: t.rv, s: Math.round(t.s), p: [+t.pos[0].toFixed(5), +t.pos[1].toFixed(5)], ts: Date.now(), k: t.k, seats: t.seats,
    st: t.open && !r && !t.req && t.seats > 0 ? 'open' : 'busy',
    ride: r ? { id: r.id, st: r.st, pk: Math.max(0, Math.round(t.route.t[r.pi] - t.s)), dp: Math.max(0, Math.round(t.route.t[r.qi] - t.s)) } : null });
  t.beatAt = Date.now();
}
function dTick() {
  const t = S.d.trip; if (!t || t.fin) return;
  const now = Date.now(), dt = Math.min(3600, (now - t.lastTick) / 1000); t.lastTick = now;
  const r = t.ride, R = t.route;
  if (t.sim) {
    const limit = r ? (r.st === 'toPickup' ? R.t[r.pi] : R.t[r.qi]) : R.dur;
    t.s = Math.min(limit, t.s + dt * t.k); t.pos = pointAt(R, t.s);
    if (r && t.s >= limit - 0.01) {              // arrêt simulé, puis montée ou dépose automatique
      if (!r.hold) r.hold = now + CFG.holdMs; else if (now >= r.hold) { r.hold = 0; if (r.st === 'toPickup') dOnboard(); else dDrop(); }
    } else if (!r && t.s >= R.dur - 0.01) { dFinish(); return; }
  }
  if (now - (t.beatAt || 0) >= CFG.hb) dBeat();
  if (now - (t.offerAt || 0) >= 20000) dPublishOffer();
  if (now - (t.saveAt || 0) >= 5000) { t.saveAt = now; saveS(); }
}
function dOnGps() {                              // GPS réel : on recale la progression sur l'itinéraire
  const t = S.d.trip; if (!t || t.fin || t.sim || !gps.pos) return;
  const n = nearest(t.route, gps.pos, Math.max(0, t.s - 20)); t.pos = gps.pos;
  if (n && n.d < 400) { t.s = Math.max(t.s, n.s); t.off = 0; }
  else if (++t.off >= 5 && !t.rerouting) dReroute('hors itinéraire');
}
async function dReroute(why) {
  const t = S.d.trip; if (!t || t.fin || t.rerouting) return; t.rerouting = true;
  try {
    const r = t.ride, stops = [t.pos];
    if (r && r.st === 'toPickup') stops.push([r.O.lat, r.O.lng]);
    if (r) stops.push([r.Q.lat, r.Q.lng]);
    stops.push([t.to.lat, t.to.lng]);
    const R = await osrmRoute(stops);
    t.route = R; t.rv++; t.s = 0; t.off = 0;
    if (r) { const k = r.st === 'toPickup' ? 0 : -1; r.pi = k === 0 ? R.legEnd[0] : 0; r.qi = R.legEnd[k + 1]; }
    log('Itinéraire recalculé (' + why + ')'); dPublishOffer(); dBeat(); drawMap(true);
  } catch (e) { log('Recalcul impossible : ' + e.message); }
  t.rerouting = false;
}
let alertTimer, alertChimes;
function dOnRequest(q) {
  const t = S.d.trip;
  if (!t || t.fin || !t.open || t.ride || t.req || t.seats < 1) { send(q.from, { type: 'ride', id: q.id, st: 'declined' }); return; }
  t.req = q; log(`Demande de ${q.pax.name}`);
  $('#alert').innerHTML = `<div class="signrow" style="margin:0"><span class="kraft small">${esc(town(q.D))}</span><p>Un pouce levé sur ta route</p></div>
    <h2>${esc(q.pax.name)} voudrait monter</h2>
    <p class="sub">Prise en charge : ${esc(q.O.label)}, dans ${fmtMin(q.eta)}.<br>${q.full ? `Dépose : ${esc(q.Q.label)}.` : `Dépose sur ta route, près de ${esc(q.Q.label)}.`}</p>
    <div class="who"><div class="avatar pax">${esc(q.pax.name[0] || '?')}</div><div class="nm">${esc(q.pax.name)} ${rtText(q.pax.rt)}<small>${q.pax.rt && q.pax.rt.n ? plural(q.pax.rt.n, 'trajet', 'trajets') + ' comme passager' : 'Premier trajet sur Hop'}</small></div></div>
    <div class="facts"><div><b>${q.det < 60 ? 'Aucun détour' : '+' + fmtMin(q.det)}</b><span>sur ton trajet</span></div><div><b>${fmtEur(q.price)}</b><span>${q.price > 0 ? 'participation, ' + fmtKm(q.km * 1000) : fmtKm(q.km * 1000) + ' ensemble'}</span></div></div>
    <div class="countdown"><i style="animation-duration:${CFG.alertMs}ms"></i></div>
    <div class="actions"><button class="btn warn" data-act="dDecline">Refuser</button><button class="btn" data-act="dAccept">Accepter</button></div>`;
  $('#alert').hidden = false; $('#scrim').hidden = false;
  chime(false); buzz([300, 150, 300, 150, 300]); notify('Hop : un autostoppeur sur ta route', `${q.pax.name} voudrait monter : ${short(q.O.label)}`);
  clearInterval(alertChimes); let n = 0; alertChimes = setInterval(() => { if (++n > 3 || !t.req) clearInterval(alertChimes); else { chime(false); buzz([300, 150, 300]); } }, 3500);
  clearTimeout(alertTimer); alertTimer = setTimeout(() => { if (t.req === q) dDecline('expired'); }, CFG.alertMs);
  dBeat(); drawMap(); fitMap();
}
function closeAlert() { clearTimeout(alertTimer); clearInterval(alertChimes); $('#alert').hidden = true; $('#scrim').hidden = !$('#modal').hidden ? false : true; }
function dDecline(why) {
  const t = S.d.trip, q = t && t.req; if (!q) return; t.req = null; closeAlert();
  send(q.from, { type: 'ride', id: q.id, st: why === 'expired' ? 'expired' : 'declined' });
  log(why === 'expired' ? 'Demande expirée sans réponse' : 'Demande refusée'); dBeat(); render(); drawMap();
}
async function dAccept() {
  const t = S.d.trip, q = t && t.req; if (!q) return; closeAlert();
  let R;
  try { R = await osrmRoute([t.pos, [q.O.lat, q.O.lng], [q.Q.lat, q.Q.lng], [t.to.lat, t.to.lng]]); }
  catch (e) { t.req = null; send(q.from, { type: 'ride', id: q.id, st: 'declined' }); toast('Impossible de calculer le détour pour l\'instant. La demande est annulée.'); dBeat(); render(); return; }
  t.route = R; t.rv++; t.s = 0; t.off = 0; t.req = null; t.seats--;
  t.ride = { id: q.id, pax: q.pax, paxUid: q.from, O: q.O, Q: q.Q, D: q.D, full: q.full, km: q.km, price: q.price, st: 'toPickup', pi: R.legEnd[0], qi: R.legEnd[1], code: String(1000 + Math.floor(Math.random() * 9000)), hold: 0 };
  send(q.from, { type: 'ride', id: q.id, st: 'accepted', code: t.ride.code, car: me.car, plate: me.plate, name: me.name });
  log(`Demande acceptée : prise en charge de ${q.pax.name}`); chime(true);
  dPublishOffer(); dBeat(); saveS(); render(); drawMap(true); fitMap();
}
function dOnboard() {
  const t = S.d.trip, r = t && t.ride; if (!r || r.st !== 'toPickup') return;
  r.st = 'onboard'; r.hold = 0; if (t.sim) t.s = Math.max(t.s, t.route.t[r.pi]);
  send(r.paxUid, { type: 'ride', id: r.id, st: 'onboard' }); log(`${r.pax.name} est à bord`);
  dBeat(); saveS(); render(); drawMap();
}
function dDrop() {
  const t = S.d.trip, r = t && t.ride; if (!r || r.st !== 'onboard') return;
  r.st = 'done'; t.ride = null; t.seats++; t.done.push(r); t.toRate.push(r); t.earned += r.price; t.kmShared += r.km;
  reviews[r.id] = Object.assign(reviews[r.id] || {}, { role: 'd' }); store.set(NS + 'rev', reviews);
  send(r.paxUid, { type: 'ride', id: r.id, st: 'dropped' }); log(`Dépose de ${r.pax.name}`);
  toast(`Dépose faite. Tu noteras ${r.pax.name} une fois à l'arrêt.`);
  dPublishOffer(); dBeat(); saveS(); render(); drawMap();
}
function dCancelRide() {
  const t = S.d.trip, r = t && t.ride; if (!r) return;
  send(r.paxUid, { type: 'ride', id: r.id, st: 'cancelled' }); t.ride = null; t.seats++; log('Prise en charge annulée');
  dReroute('annulation'); dBeat(); saveS(); render(); drawMap();
}
function dOnCancel(o) {
  const t = S.d.trip; if (!t) return;
  if (t.req && t.req.id === o.id) { const n = t.req.pax.name; t.req = null; closeAlert(); toast(`${n} a annulé sa demande.`); dBeat(); render(); drawMap(); }
  else if (t.ride && t.ride.id === o.id && t.ride.st === 'toPickup') { const n = t.ride.pax.name; t.ride = null; t.seats++; toast(`${n} a annulé. Tu reprends ta route.`); dReroute('annulation'); dBeat(); saveS(); render(); drawMap(); }
}
function dFinish() {
  const t = S.d.trip; if (!t || t.fin) return;
  if (t.ride) { toast('Dépose ou annule d\'abord ton passager.'); return; }
  if (t.req) dDecline('declined');
  t.fin = true; pub(`drv/${me.uid}`, null, { retain: true }); pub(`pos/${me.uid}`, { st: 'off', ts: Date.now(), rv: t.rv });
  wakeOff(); log('Trajet terminé'); forms.d = {}; saveS(); render(); drawMap();
}

/* =====================================================================
   8. Passager : recherche et appariement
   Un conducteur convient si passer prendre le passager à son adresse
   puis le déposer rallonge son trajet de moins que son détour maximum.
   Si la destination est hors de sa route, on propose une dépose sur sa
   route quand elle fait gagner au moins la moitié du chemin.
   ===================================================================== */
const paxMax = () => S.p.freeOnly ? 0 : 0.1;
function eligible(f) { return isLive(f) && f.pos.st === 'open' && f.pos.seats > 0 && f.o.rate <= paxMax() + 1e-9 && !S.p.declined.includes(f.o.uid); }
async function evalOffer(uid) {
  const f = offers[uid]; if (!f || f.busy || !S.p.from || !S.p.to) return; f.busy = true;
  const O = S.p.from, D = S.p.to, o = f.o, pos = f.pos, key = [O.lat, O.lng, D.lat, D.lng].join();
  let m = null;
  try {
    const thr = 300 + o.maxDet * 500, nO = nearest(f.route, [O.lat, O.lng], pos.s);
    if (nO && nO.d <= thr) {
      const nD = nearest(f.route, [D.lat, D.lng], nO.s), od = hav([O.lat, O.lng], [D.lat, D.lng]), cands = [];
      if (nD && nD.d <= thr) cands.push({ Q: { lat: D.lat, lng: D.lng, label: D.label }, full: true, rest: 0 });
      if (nD && nD.s > nO.s + 60 && nD.d <= 0.5 * od && nD.d > thr) cands.push({ Q: { lat: nD.pt[0], lng: nD.pt[1], label: '' }, full: false, rest: nD.d });
      const remaining = f.route.dur - pos.s;
      for (const c of cands) {
        let r; try { r = await osrmLegs([pos.p, [O.lat, O.lng], [c.Q.lat, c.Q.lng], o.dest]); } catch (e) { continue; }
        const det = r.dur - remaining;
        if (det <= o.maxDet * 60 + 30) { m = { key, rv: o.rv, Q: c.Q, full: c.full, rest: c.rest, det: Math.max(0, det), sPick: pos.s + r.legs[0].dur, rideDur: r.legs[1].dur, km: r.legs[1].dist / 1000, price: Math.round(r.legs[1].dist / 1000 * o.rate * 10) / 10 }; break; }
      }
    }
  } finally { f.busy = false; }
  if (offers[uid] === f) { f.match = m; f.matchAt = Date.now(); f.matchKey = key; f.matchRv = o.rv; paintOffers(); }
}
function pTick() {
  if (S.p.st !== 'results' || !S.p.from || !S.p.to) return;
  const now = Date.now(), key = [S.p.from.lat, S.p.from.lng, S.p.to.lat, S.p.to.lng].join();
  Object.keys(offers).forEach(uid => {
    const f = offers[uid]; if (!eligible(f) || f.busy) return;
    const stale = f.matchKey !== key || f.matchRv !== f.o.rv || now - f.matchAt > (f.match ? 45000 : 20000) || (f.match && f.match.sPick - f.pos.s < -30);
    if (stale) evalOffer(uid);
  });
  paintOffers();
}
function currentOffers() {
  const key = S.p.from && S.p.to ? [S.p.from.lat, S.p.from.lng, S.p.to.lat, S.p.to.lng].join() : '';
  return Object.values(offers).filter(f => eligible(f) && f.match && f.match.key === key && f.match.rv === f.o.rv).map(f => ({ f, m: f.match, eta: Math.max(0, f.match.sPick - f.pos.s) })).sort((a, b) => a.eta - b.eta);
}
function pSearch() {
  if (!S.p.from || !S.p.to) return;
  S.p.st = 'results'; S.p.declined = []; S.p.ride = null;
  Object.values(offers).forEach(f => { f.match = null; f.matchAt = 0; f.matchKey = ''; });
  wakeOn(); log(`Pouce levé : ${S.p.from.label} vers ${S.p.to.label}`); saveS(); render(); fitMap(); pTick();
}
let waitTimer;
async function pAsk(uid) {
  const f = offers[uid], m = f && f.match; if (!m || !eligible(f)) { toast('Cette voiture vient de passer. La liste est à jour.'); paintOffers(); return; }
  const id = rid(8), Q = Object.assign({}, m.Q);
  S.p.ride = { id, drv: uid, name: f.o.name, car: f.o.car, plate: f.o.plate, rt: f.o.rt, O: S.p.from, Q, D: S.p.to, full: m.full, km: m.km, price: m.price, rest: m.rest, at: Date.now() };
  S.p.st = 'wait'; render();
  if (!m.full) Q.label = await reverse(Q.lat, Q.lng);
  if (S.p.st !== 'wait' || S.p.ride.id !== id) return;
  send(uid, { type: 'req', id, pax: { uid: me.uid, name: me.name, rt: rtOf('p') }, O: S.p.from, D: S.p.to, Q, full: m.full, km: m.km, price: m.price, det: m.det, eta: Math.max(0, m.sPick - f.pos.s) });
  log(`Demande envoyée à ${f.o.name}`); saveS(); render();
  clearTimeout(waitTimer); waitTimer = setTimeout(() => { if (S.p.st === 'wait' && S.p.ride && S.p.ride.id === id) pRideEnd('expired'); }, CFG.alertMs + 12000);
}
function pRideEnd(why) {
  const r = S.p.ride; if (!r) return; clearTimeout(waitTimer);
  if (why !== 'cancel') S.p.declined.push(r.drv);
  S.p.ride = null; S.p.st = 'results';
  toast(why === 'cancel' ? 'Demande annulée.' : why === 'cancelled' ? `${r.name} a dû annuler. Voici les autres voitures.` : why === 'expired' ? `${r.name} n'a pas répondu. Voici les autres voitures.` : `${r.name} ne peut pas te prendre cette fois. Voici les autres voitures.`);
  log('Demande terminée : ' + why); saveS(); render(); fitMap();
}
function pCancel() {
  const r = S.p.ride; if (!r) return; send(r.drv, { type: 'cancel', id: r.id }); pRideEnd('cancel');
}
function pOnRide(o) {
  const r = S.p.ride; if (!r || r.id !== o.id) return;
  if (o.st === 'accepted') { clearTimeout(waitTimer); Object.assign(r, { code: o.code, car: o.car || r.car, plate: o.plate || r.plate }); S.p.st = 'matched'; chime(true); buzz([200, 100, 200]); notify('Hop : c\'est confirmé', `${r.name} te prend à ${short(r.O.label)}`); log(`${r.name} a accepté`); }
  else if (o.st === 'onboard') { S.p.st = 'onboard'; log('À bord'); }
  else if (o.st === 'dropped') { S.p.st = 'rate'; forms.p = {}; reviews[r.id] = Object.assign(reviews[r.id] || {}, { role: 'p' }); store.set(NS + 'rev', reviews); wakeOff(); log('Arrivée'); }
  else { pRideEnd(o.st); return; }
  saveS(); render(); fitMap();
}

/* Avis croisés : chacun note, les deux avis ne comptent qu'une fois les deux donnés */
function submitReview(id, peer, form) {
  reviews[id] = Object.assign(reviews[id] || {}, { mine: form }); send(peer, { type: 'review', id, form }); applyReview(id);
}
function onReview(o) { reviews[o.id] = Object.assign(reviews[o.id] || {}, { theirs: o.form }); applyReview(o.id); render(); }
function applyReview(id) {
  const v = reviews[id];
  if (v && v.mine && v.theirs && !v.applied && v.role) {
    v.applied = true; const n = +v.theirs.note || 0;
    if (v.role === 'd') { me.rt.d.sum += n; me.rt.d.n++; me.rt.d.cond += +v.theirs.conduite || n; } else { me.rt.p.sum += n; me.rt.p.n++; }
    saveMe(); log('Avis croisés publiés');
  }
  store.set(NS + 'rev', reviews);
}

/* =====================================================================
   9. Carte
   ===================================================================== */
const M = { map: null, route: null, routeRef: null, mk: {} };
function mapInit() {
  M.map = L.map('map', { zoomControl: false, attributionControl: true }).setView([50.64, 4.67], 9);
  L.tileLayer(CFG.tiles, { maxZoom: 19, attribution: '&copy; contributeurs <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>' }).addTo(M.map);
  M.map.attributionControl.setPrefix(false);
}
const icon = (cls, txt, size) => L.divIcon({ className: '', html: `<div class="mk ${cls}" style="width:${size}px;height:${size}px">${esc(txt)}</div>`, iconSize: [size, size], iconAnchor: [size / 2, size / 2] });
function drawMap(force) {
  if (!M.map) return; const used = new Set(), v = view(), t = S.d.trip;
  const mark = (id, ll, cls, txt, size = 28, z = 0) => {
    if (!ll) return; used.add(id); let m = M.mk[id]; const k = cls + txt + size;
    if (!m) { m = M.mk[id] = L.marker(ll, { icon: icon(cls, txt, size), interactive: false, keyboard: false, zIndexOffset: z }).addTo(M.map); m._k = k; }
    else { m.setLatLng(ll); if (m._k !== k) { m.setIcon(icon(cls, txt, size)); m._k = k; } }
  };
  let routePts = null;
  if (t && !t.fin) {
    routePts = t.route.pts; mark('car', t.pos, 'car', me.name[0] || 'H', 34, 900);
    const r = t.ride || (t.req ? { O: t.req.O, Q: t.req.Q, pax: t.req.pax, st: 'toPickup' } : null);
    if (r) { if (r.st === 'toPickup') mark('O', [r.O.lat, r.O.lng], 'pax', r.pax.name[0] || '?', 30, 800); mark('Q', [r.Q.lat, r.Q.lng], 'flag', '⚑', 28, 700); }
    else mark('Q', [t.to.lat, t.to.lng], 'flag', '⚑', 28, 700);
  } else if (v === 'plan' && S.tab === 'drive') {
    if (preview) routePts = preview.pts;
    if (S.d.from) mark('O', [S.d.from.lat, S.d.from.lng], 'car', me.name[0] || 'H', 30, 800);
    if (S.d.to) mark('Q', [S.d.to.lat, S.d.to.lng], 'flag', '⚑', 28, 700);
  } else if (v.startsWith('p-') || (v === 'plan' && S.tab === 'ride')) {
    const r = S.p.ride, f = r && offers[r.drv];
    if (S.p.from && S.p.st !== 'onboard' && S.p.st !== 'rate' && S.p.st !== 'thanks') mark('O', [S.p.from.lat, S.p.from.lng], 'pax', me.name[0] || '?', 30, 800);
    const q = r ? r.Q : S.p.to; if (q) mark('Q', [q.lat, q.lng], 'flag', '⚑', 28, 700);
    if (f && ['matched', 'onboard', 'wait'].includes(S.p.st)) routePts = f.route.pts;
  }
  Object.keys(offers).forEach(uid => { const f = offers[uid]; if (!isLive(f)) return; const mine = S.p.ride && S.p.ride.drv === uid; mark('o_' + uid, f.pos.p, mine ? 'car' : 'other', f.o.name[0] || '?', mine ? 34 : 24, mine ? 900 : 100); });
  if (gps.pos && !(t && !t.fin && !t.sim)) mark('gps', gps.pos, 'me', '', 16, 50);
  Object.keys(M.mk).forEach(id => { if (!used.has(id)) { M.mk[id].remove(); delete M.mk[id]; } });
  if (routePts !== M.routeRef || force) {
    if (M.route) { M.route.remove(); M.route = null; }
    if (routePts) M.route = L.polyline(routePts, { color: '#0A7A4C', weight: 6, opacity: 0.85, interactive: false }).addTo(M.map);
    M.routeRef = routePts;
  }
}
function fitMap() {
  if (!M.map) return; drawMap();
  const pts = []; if (M.routeRef) { const b = L.latLngBounds(M.routeRef); pts.push(b.getSouthWest(), b.getNorthEast()); }
  Object.keys(M.mk).forEach(id => { if (id === 'O' || id === 'Q' || id === 'car' || (S.p.ride && id === 'o_' + S.p.ride.drv)) pts.push(M.mk[id].getLatLng()); });
  if (!pts.length) { if (gps.pos) M.map.setView(gps.pos, 13); return; }
  const wide = innerWidth >= 900, sh = $('#sheet').getBoundingClientRect();
  M.map.fitBounds(L.latLngBounds(pts), { paddingTopLeft: wide ? [460, 90] : [36, 86], paddingBottomRight: wide ? [50, 50] : [36, Math.min(sh.height, innerHeight * 0.72) + 24], maxZoom: 16 });
}

/* =====================================================================
   10. Écrans
   ===================================================================== */
function view() {
  if (!me.name) return 'welcome';
  const t = S.d.trip; if (t) return t.fin ? (t.toRate.length ? 'd-rate' : 'd-done') : 'd-drive';
  if (S.p.st !== 'plan') return 'p-' + S.p.st;
  return 'plan';
}
function liveSet(key, txt) { document.querySelectorAll(`[data-live="${key}"]`).forEach(e => { if (e.textContent !== txt) e.textContent = txt; }); }
let toastTimer;
function toast(msg) { const t = $('#toast'); t.textContent = msg; t.hidden = false; clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, 5000); }
const addr = (f, label, place, ph) => `<div class="addr${place ? ' ok' : ''}" data-f="${f}"><label for="in_${f}">${label}</label><div class="inp">
  <input id="in_${f}" type="text" inputmode="text" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="${ph}" value="${esc(place ? place.label : '')}">
  <button class="here" data-act="here" data-v="${f}" aria-label="Utiliser ma position" title="Utiliser ma position"><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3.2"/><path d="M12 2v4M12 18v4M2 12h4M18 12h4"/></svg></button></div><ul class="sug"></ul></div>`;
const seg = (act, opts, cur) => `<div class="seg">${opts.map(([v, l]) => `<button data-act="${act}" data-v="${v}" aria-pressed="${String(cur) === String(v)}">${l}</button>`).join('')}</div>`;
const starsRow = (form, crit, label) => `<div class="rate"><span>${label}</span><div class="stars" role="group" aria-label="${label}">${[1, 2, 3, 4, 5].map(v => `<button data-act="star" data-form="${form}" data-crit="${crit}" data-v="${v}" aria-label="${v} sur 5">★</button>`).join('')}</div></div>`;
const paxCard = p => `<div class="who"><div class="avatar pax">${esc(p.name[0] || '?')}</div><div class="nm">${esc(p.name)} ${rtText(p.rt)}<small>${p.rt && p.rt.n ? plural(p.rt.n, 'trajet', 'trajets') + ' comme passager' : 'Premier trajet sur Hop'}</small></div></div>`;
const drvCard = (name, rt, car) => `<div class="who"><div class="avatar">${esc(name[0] || '?')}</div><div class="nm">${esc(name)} ${rtText(rt)}<small>${rt && rt.n ? `${plural(rt.n, 'trajet', 'trajets')}, conduite ${fmtNote(rt.cond || rt.avg)}` : 'Premier trajet comme conducteur'}${car ? ', ' + esc(car) : ''}</small></div></div>`;

function render() {
  const v = view(), b = $('#body'); let h = '';
  if (v === 'welcome') {
    h = `<h2>Bienvenue sur Hop</h2><p class="sub">Tu roules, quelqu'un lève le pouce sur ta route, vous vous trouvez en quelques secondes.</p>
      <label class="field"><span>Ton prénom</span><input id="fName" type="text" autocomplete="given-name" maxlength="24" placeholder="Prénom"></label>
      <p class="err" id="wErr"></p><button class="btn big" data-act="welcome">C'est parti</button>
      <p class="note" style="margin-top:12px">Version de test : tu vois les personnes qui utilisent le même code de groupe que toi (${esc(group)}).</p>`;
  } else if (v === 'plan') {
    h = `<div class="tabs"><button data-act="tab" data-v="drive" aria-pressed="${S.tab === 'drive'}">Je conduis</button><button data-act="tab" data-v="ride" aria-pressed="${S.tab === 'ride'}">Je cherche un trajet</button></div>`;
    if (S.tab === 'drive') h += `${addr('d.from', 'Départ', S.d.from, 'Adresse exacte de départ')}${addr('d.to', 'Destination', S.d.to, 'Adresse exacte d\'arrivée')}
      <div id="dSum" class="summary"></div>
      <div class="box">
        <div class="row"><span>Places libres</span><div class="stepper"><button data-act="dSeats" data-v="-1" aria-label="Une place de moins">−</button><b>${S.d.seats}</b><button data-act="dSeats" data-v="1" aria-label="Une place de plus">+</button></div></div>
        <div class="row col"><span>Participation demandée</span>${seg('dRate', [[0, 'Gratuit'], [0.05, '0,05 €/km'], [0.1, '0,10 €/km']], S.d.rate)}</div>
        <div class="row col"><span>Détour accepté</span>${seg('dDet', [[5, '5 min'], [10, '10 min'], [15, '15 min']], S.d.maxDet)}</div>
        <div class="row col"><span>Ma position pendant le trajet</span>${seg('dMode', [['gps', 'GPS réel'], ['sim10', 'Simulée ×10'], ['sim30', 'Simulée ×30']], S.d.mode)}</div>
        <div class="two"><label class="field"><span>Ma voiture</span><input data-me="car" type="text" maxlength="30" placeholder="Modèle, couleur" value="${esc(me.car)}"></label><label class="field"><span>Plaque</span><input data-me="plate" type="text" maxlength="12" placeholder="1-ABC-234" value="${esc(me.plate)}"></label></div>
      </div>
      <button class="btn big" id="dGo" data-act="dStart" disabled>Publier mon trajet et démarrer</button>
      <p class="note" style="margin-top:12px">Depuis Google Maps : « Partager » un lieu ou un itinéraire vers Hop remplit la destination. Tu peux aussi coller un lien Google Maps dans le champ.</p>`;
    else h += `${addr('p.from', 'Je suis à', S.p.from, 'Adresse exacte de départ')}${addr('p.to', 'Je vais à', S.p.to, 'Adresse exacte d\'arrivée')}
      <div class="row col"><span>Ma participation</span>${seg('pFree', [[1, 'Gratuit uniquement'], [0, 'Jusqu\'à 0,10 €/km']], S.p.freeOnly ? 1 : 0)}</div>
      <button class="btn big" data-act="pSearch" ${S.p.from && S.p.to ? '' : 'disabled'} style="margin-top:6px">Lever le pouce</button>`;
    h += `<button class="btn light big" data-act="invite" style="margin-top:10px">Inviter un ami à tester</button>`;
    if (NATIVE && !nativeStatus().reader) h = `<div class="statusline yel" style="margin-bottom:12px"><div><b>Dernier réglage : la détection de Maps</b>Sans lui, Hop ne peut pas s'ouvrir tout seul quand tu touches « Démarrer » dans Google Maps.<br><button class="btn" data-act="profile" style="margin-top:8px">Régler maintenant</button></div></div>` + h;
  } else if (v === 'd-drive') {
    const t = S.d.trip, r = t.ride; let st;
    if (!r) st = t.open ? `<div class="statusline"><i class="pulse"></i><div><b>${t.seats} ${t.seats > 1 ? 'sièges ouverts' : 'siège ouvert'}</b>Les autostoppeurs sur ta route te voient passer. ${NATIVE ? 'Tu peux retourner dans Maps ou Waze : Hop te prévient par une notification.' : 'Garde Hop à l\'écran : l\'alerte arrive ici.'}</div></div>`
      : `<div class="statusline grey"><div><b>Sièges fermés</b>Personne ne te voit. Tu roules comme d'habitude.</div></div>`;
    else if (r.st === 'toPickup') st = `<div class="statusline yel"><div><b>${esc(r.pax.name)} dans <span data-live="d-pick"></span></b>${esc(r.O.label)}<br>Code à vérifier : <b style="display:inline;font-size:16px">${r.code}</b></div></div>${paxCard(r.pax)}
      <div class="actions"><button class="btn" data-act="dOnboard">${esc(r.pax.name)} est à bord</button><button class="btn warn" data-act="dCancelRide" style="flex:0 0 auto">Annuler</button></div>`;
    else st = `<div class="statusline"><div><b>${esc(r.pax.name)} est à bord</b>Dépose dans <span data-live="d-drop"></span> : ${esc(r.Q.label)}. ${r.price > 0 ? 'Participation : ' + fmtEur(r.price) + '.' : 'Trajet offert.'}</div></div>
      <div class="actions"><button class="btn" data-act="dDrop">Dépose faite</button></div>`;
    const stops = r ? (r.st === 'toPickup' ? [r.O, r.Q] : [r.Q]) : [], next = stops[0] || t.to;
    const gm = `https://www.google.com/maps/dir/?api=1&destination=${t.to.lat},${t.to.lng}${stops.length ? '&waypoints=' + encodeURIComponent(stops.map(x => x.lat + ',' + x.lng).join('|')) : ''}&travelmode=driving&dir_action=navigate`;
    const wz = `https://waze.com/ul?ll=${next.lat}%2C${next.lng}&navigate=yes`;
    h = `${t.sim && t.k > 1 ? `<span class="simtag">Position simulée, vitesse ×${t.k}</span>` : ''}
      <div class="roadsign"><span class="dest">${esc(town(t.to))}</span><span class="eta"><b data-live="d-eta"></b><span data-live="d-rem"></span></span></div>
      ${st}
      <p class="note" style="margin-bottom:6px">Guidage ${r ? 'avec les arrêts' : 'vers ta destination'} :</p>
      <div class="actions"><a class="btn light" href="${gm}" target="_blank" rel="noopener">Google Maps</a><a class="btn light" href="${wz}" target="_blank" rel="noopener">Waze</a></div>
      <div class="row"><span>Ouvert aux autostoppeurs</span><button class="switch" role="switch" aria-checked="${t.open}" data-act="dOpen" aria-label="Ouvert aux autostoppeurs"></button></div>
      <button class="btn warn big" data-act="dFinish">Terminer le trajet</button>`;
  } else if (v === 'd-rate') {
    const r = S.d.trip.toRate[0];
    h = `<h2>Comment était ${esc(r.pax.name)} ?</h2><p class="sub">Vos deux avis comptent en même temps : personne ne note par vengeance.</p>${paxCard(r.pax)}
      ${starsRow('d', 'note', 'Note globale')}${starsRow('d', 'ponctu', 'À l\'heure au rendez-vous')}${starsRow('d', 'respect', 'Respect du véhicule')}${starsRow('d', 'convi', 'Convivialité')}
      <p class="err" id="rErr"></p><button class="btn big" data-act="dReview">Publier mon avis</button>`;
  } else if (v === 'd-done') {
    const t = S.d.trip, n = t.done.length, rt = rtOf('d');
    h = `<h2>Trajet terminé</h2><p class="sub">${n ? `Tu as partagé ${fmtKm(t.kmShared * 1000)} de route avec ${n} ${n > 1 ? 'personnes' : 'personne'}.` : 'Personne à prendre cette fois.'}</p>
      <div class="facts"><div><b>${n}</b><span>${n > 1 ? 'autostoppeurs pris' : 'autostoppeur pris'}</span></div><div><b>${t.earned > 0 ? fmtEur(t.earned) : '0 €'}</b><span>de participation convenue</span></div>
      <div><b>${(t.kmShared * 0.12).toFixed(1).replace('.', ',')} kg</b><span>de CO₂ évités (estimation)</span></div><div><b>${rt.n ? '★ ' + fmtNote(rt.avg) : 'Nouveau'}</b><span>${rt.n} avis comme conducteur</span></div></div>
      <button class="btn big" data-act="dNew">Préparer un nouveau trajet</button>`;
  } else if (v === 'p-results') {
    h = `<div class="signrow"><span class="kraft">${esc(town(S.p.to))}</span><p>${esc(short(S.p.to.label))}<br>depuis ${esc(short(S.p.from.label))}<br><button class="btn light" data-act="pBack" style="padding:6px 10px 4px;margin-top:6px;font-size:14px">Modifier</button></p></div>
      <div id="offers"></div>
      <div class="empty" id="noOffer"><b>Aucune voiture Hop ne passe par ici pour l'instant.</b><br>Garde le pouce levé : la liste se met à jour toute seule dès qu'un conducteur approche.</div>`;
  } else if (v.startsWith('p-')) {
    const r = S.p.ride, who = drvCard(r.name, r.rt, v === 'p-matched' ? '' : r.car), fo = offers[r.drv], simTag = fo && fo.o.k > 1 ? `<span class="simtag">Conducteur en simulation, vitesse ×${fo.o.k}</span>` : '';
    if (v === 'p-wait') h = `<div class="statusline"><i class="pulse"></i><div><b>Demande envoyée à ${esc(r.name)}</b>Une alerte s'affiche sur son écran. Réponse en quelques secondes.</div></div>${who}<button class="btn light big" data-act="pCancel">Annuler ma demande</button>`;
    else if (v === 'p-matched') h = `${simTag}<div class="statusline"><div><b>${esc(r.name)} te prend dans <span data-live="p-pick"></span></b>Rendez-vous : ${esc(r.O.label)}</div></div>${who}
      <div class="facts"><div><b>${esc(r.car || 'Voiture')}</b><span>${r.plate ? 'plaque ' + esc(r.plate) : 'plaque non renseignée'}</span></div><div><b class="code">${esc(r.code)}</b><span>code à donner en montant</span></div>
      <div><b>${fmtEur(r.price)}</b><span>${r.price > 0 ? 'participation convenue' : 'trajet offert'}</span></div><div><b>${fmtKm(r.km * 1000)}</b><span>ensemble</span></div></div>
      ${r.full ? '' : `<div class="partial">${esc(r.name)} te dépose près de ${esc(r.Q.label)}, à ${fmtKm(r.rest)} de ta destination. Tu pourras y relever le pouce.</div>`}
      <div class="actions"><button class="btn light" data-act="pShare">Partager mon trajet</button><button class="btn warn" data-act="pCancel">Annuler</button></div>`;
    else if (v === 'p-onboard') h = `${simTag}<div class="statusline"><i class="pulse"></i><div><b>En route avec ${esc(r.name)}</b>Arrivée dans <span data-live="p-drop"></span> : ${esc(r.Q.label)}</div></div>${who}
      <div class="actions"><button class="btn light" data-act="pShare">Partager mon trajet</button></div>`;
    else if (v === 'p-rate') h = `<h2>Arrivée. Comment était ${esc(r.name)} ?</h2><p class="sub">Ton avis ne compte qu'une fois que ${esc(r.name)} a aussi donné le sien.</p>
      ${starsRow('p', 'note', 'Note globale')}${starsRow('p', 'conduite', 'Conduite sûre')}${starsRow('p', 'ponctu', 'Ponctualité')}${starsRow('p', 'convi', 'Convivialité')}${starsRow('p', 'vehic', 'Confort du véhicule')}
      <p class="err" id="rErr"></p><button class="btn big" data-act="pReview">Publier mon avis</button>`;
    else { const rv = reviews[r.id] || {}, rt = rtOf('p');
      h = `<h2>Merci, ${esc(me.name)}.</h2><p class="sub">${rv.applied ? `Avis publiés des deux côtés. ${esc(r.name)} t'a donné ${rv.theirs.note} sur 5 : tu es à ${fmtNote(rt.avg)} sur ${rt.n} ${rt.n > 1 ? 'trajets' : 'trajet'}.` : `Ton avis sera pris en compte quand ${esc(r.name)} aura noté le trajet de son côté, une fois à l'arrêt.`}</p>
      <div class="facts"><div><b>${fmtKm(r.km * 1000)}</b><span>parcourus ensemble</span></div><div><b>${fmtEur(r.price)}</b><span>${r.price > 0 ? 'participation convenue' : 'trajet offert'}</span></div></div>
      <button class="btn big" data-act="pNew">Lever le pouce à nouveau</button>`; }
  }
  b.innerHTML = h; $('#sheet').classList.remove('low');
  if (v === 'plan' && S.tab === 'drive') paintSummary();
  if (v === 'p-results') paintOffers();
  if (v === 'd-rate') syncStars('d'); if (v === 'p-rate') syncStars('p');
  tickUI(); drawMap(); nativeSync();
}
function syncStars(form) { document.querySelectorAll(`#body .stars button[data-form="${form}"]`).forEach(b => b.classList.toggle('on', +b.dataset.v <= (forms[form][b.dataset.crit] || 0))); }
function offerHTML(x) {
  const o = x.f.o, m = x.m;
  return `${o.k > 1 ? `<span class="simtag">Simulation, vitesse ×${o.k}</span>` : ''}${drvCard(o.name, o.rt, o.car)}
    <div class="facts"><div><b class="o-eta"></b><span>à ton adresse de départ</span></div><div><b>${fmtMin(m.rideDur)}</b><span>de trajet ensemble</span></div>
    <div><b>${fmtEur(m.price)}</b><span>${m.price > 0 ? 'participation, ' + fmtKm(m.km * 1000) : fmtKm(m.km * 1000) + ' offerts'}</span></div><div><b>${m.det < 60 ? 'Sur sa route' : '+' + fmtMin(m.det)}</b><span>${x.f.pos.seats} ${x.f.pos.seats > 1 ? 'places libres' : 'place libre'}</span></div></div>
    ${m.full ? '' : `<div class="partial">Va vers ${esc(short(o.to))} : dépose sur sa route, à ${fmtKm(m.rest)} de ta destination.</div>`}
    <button class="btn big" data-act="pAsk" data-v="${esc(o.uid)}">Demander une place à ${esc(o.name)}</button>`;
}
function paintOffers() {
  const box = $('#offers'); if (!box) return; const list = currentOffers(), seen = new Set();
  list.forEach((x, i) => {
    const uid = x.f.o.uid, sig = `${x.m.full}|${x.m.price}|${x.f.pos.seats}|${Math.round(x.m.det / 60)}|${x.m.rv}`; seen.add(uid);
    let row = box.querySelector(`[data-uid="${uid}"]`);
    if (!row) { row = document.createElement('article'); row.className = 'offer'; row.dataset.uid = uid; box.append(row); }
    if (row.dataset.sig !== sig) { row.dataset.sig = sig; row.innerHTML = offerHTML(x); }
    row.style.order = i; const e = row.querySelector('.o-eta'), txt = x.eta < 60 ? 'Maintenant' : 'Dans ' + fmtMin(x.eta); if (e.textContent !== txt) e.textContent = txt;
  });
  box.querySelectorAll('[data-uid]').forEach(row => { if (!seen.has(row.dataset.uid)) row.remove(); });
  const none = $('#noOffer'); if (none) none.hidden = list.length > 0;
}
function onOffersChanged() { if (S.p.st === 'results') pTick(); drawMap(); }
function tickUI() {
  const t = S.d.trip;
  if (t && !t.fin) {
    const rem = t.route.dur - t.s; liveSet('d-eta', fmtMin(rem)); liveSet('d-rem', fmtKm(distLeft(t.route, t.s)));
    if (t.ride) { liveSet('d-pick', fmtMin(t.route.t[t.ride.pi] - t.s)); liveSet('d-drop', fmtMin(t.route.t[t.ride.qi] - t.s)); }
  }
  const r = S.p.ride, f = r && offers[r.drv];
  if (f && f.pos && f.pos.ride && f.pos.ride.id === r.id) { liveSet('p-pick', fmtMin(f.pos.ride.pk)); liveSet('p-drop', fmtMin(f.pos.ride.dp)); }
  else if (r) { liveSet('p-pick', 'quelques minutes'); liveSet('p-drop', 'quelques minutes'); }
}

/* Champs d'adresse : suggestions au fil de la frappe */
const places = { get(f) { const [a, b] = f.split('.'); return S[a][b]; }, set(f, v) { const [a, b] = f.split('.'); S[a][b] = v; } };
let sugTimer, sugCtl, sugList = [];
function onAddrInput(inp) {
  const box = inp.closest('.addr'), f = box.dataset.f, q = inp.value.trim(), ul = box.querySelector('.sug');
  if (places.get(f)) { places.set(f, null); box.classList.remove('ok'); if (f.startsWith('d.')) updatePreview(); else { const b = document.querySelector('[data-act="pSearch"]'); if (b) b.disabled = true; } saveS(); }
  clearTimeout(sugTimer); if (sugCtl) sugCtl.abort();
  if (q.length < 3) { ul.innerHTML = ''; return; }
  if (/^https?:\/\//i.test(q) || asCoords(q)) { sugTimer = setTimeout(async () => { const r = parseShared(q); const pl = await resolvePlace(r.to || asCoords(q), r.toText).catch(() => null); if (pl) pickPlace(f, pl); else toast('Je n\'ai pas trouvé d\'adresse dans ce lien.'); }, 200); return; }
  sugTimer = setTimeout(async () => {
    sugCtl = new AbortController();
    try { sugList = await geocode(q, sugCtl.signal); ul.innerHTML = sugList.length ? sugList.map((s, i) => `<li data-act="sug" data-v="${i}" data-f="${f}">${esc(s.label)}</li>`).join('') : '<li style="color:var(--muted);cursor:default">Aucune adresse trouvée</li>'; }
    catch (e) { if (e.name !== 'AbortError') ul.innerHTML = '<li style="color:var(--muted);cursor:default">Recherche d\'adresses indisponible, réessaie</li>'; }
  }, 280);
}
function pickPlace(f, pl) { places.set(f, pl); saveS(); render(); if (f.startsWith('d.')) updatePreview(); else { drawMap(); fitMap(); } }

/* =====================================================================
   11. Actions de l'utilisateur
   ===================================================================== */
function readForm(form) { const f = forms[form]; if (!f.note) { const e = $('#rErr'); if (e) e.textContent = 'Choisis au moins la note globale.'; return null; } return Object.assign({}, f); }
const A = {
  welcome() { const n = $('#fName').value.trim(); if (n.length < 2) { $('#wErr').textContent = 'Indique ton prénom pour que les autres te reconnaissent.'; return; } me.name = n; saveMe(); gpsStart(); render(); if (pendingNav) { const a = pendingNav; pendingNav = null; fromNav(a[0], a[1], a[2]); } },
  tab(v) { navTk++; S.tab = v; saveS(); render(); if (v === 'drive') updatePreview(); fitMap(); },
  grip() { $('#sheet').classList.toggle('low'); },
  recenter() { fitMap(); },
  async here(f) { toast('Recherche de ta position…'); const p = await gpsOnce(); if (!p) { toast('Position indisponible. Autorise la localisation pour Hop, ou tape l\'adresse.'); return; } pickPlace(f, { lat: p[0], lng: p[1], label: await reverse(p[0], p[1]) }); $('#toast').hidden = true; },
  sug(i, ds) { const pl = sugList[+i]; if (pl) pickPlace(ds.f, pl); },
  dSeats(v) { S.d.seats = Math.min(6, Math.max(1, S.d.seats + +v)); saveS(); render(); },
  dRate(v) { S.d.rate = +v; saveS(); render(); },
  dDet(v) { S.d.maxDet = +v; saveS(); render(); },
  dMode(v) { S.d.mode = v; saveS(); render(); },
  dStart() { navTk++; dStart(); },
  dOpen() { const t = S.d.trip; t.open = !t.open; dBeat(); saveS(); render(); },
  dAccept() { dAccept(); }, dDecline() { dDecline('declined'); },
  dOnboard() { dOnboard(); }, dDrop() { dDrop(); }, dCancelRide() { dCancelRide(); }, dFinish() { dFinish(); },
  dReview() { const f = readForm('d'); if (!f) return; const r = S.d.trip.toRate.shift(); forms.d = {}; submitReview(r.id, r.paxUid, f); saveS(); render(); },
  dNew() { const t = S.d.trip; S.d.from = t.to; S.d.to = t.from; S.d.trip = null; saveS(); render(); updatePreview(); },
  pFree(v) { S.p.freeOnly = v === '1'; saveS(); render(); },
  pSearch() { pSearch(); },
  pBack() { S.p.st = 'plan'; S.p.ride = null; wakeOff(); saveS(); render(); fitMap(); },
  pAsk(uid) { pAsk(uid); }, pCancel() { pCancel(); },
  pShare() { const r = S.p.ride; shareText(`Je suis en covoiturage Hop avec ${r.name}${r.car ? ' (' + r.car + (r.plate ? ', plaque ' + r.plate : '') + ')' : ''}, de ${r.O.label} à ${r.Q.label}.`); },
  pReview() { const f = readForm('p'); if (!f) return; const r = S.p.ride; S.p.st = 'thanks'; submitReview(r.id, r.drv, f); saveS(); render(); },
  pNew() { const r = S.p.ride; if (r && !r.full) S.p.from = r.Q; S.p.ride = null; S.p.st = 'plan'; S.tab = 'ride'; saveS(); render(); fitMap(); },
  star(v, ds) { forms[ds.form][ds.crit] = +v; syncStars(ds.form); },
  invite() { shareText(`Teste Hop avec moi, l'autostop instantané. Ouvre ce lien puis choisis « Installer » ou « Sur l'écran d'accueil » : ${inviteUrl()}`); },
  profile() {
    modalKind = 'profile';
    const d = rtOf('d'), p = rtOf('p');
    $('#modal').innerHTML = `<h2 style="margin-top:0">Mon profil</h2>
      <label class="field"><span>Prénom</span><input data-me="name" type="text" maxlength="24" value="${esc(me.name)}"></label>
      <div class="facts"><div><b>${d.n ? '★ ' + fmtNote(d.avg) : 'Nouveau'}</b><span>${d.n} avis comme conducteur</span></div><div><b>${p.n ? '★ ' + fmtNote(p.avg) : 'Nouveau'}</b><span>${p.n} avis comme passager</span></div></div>
      <label class="field"><span>Code de groupe (les personnes avec le même code se voient)</span><input id="fGroup" type="text" maxlength="12" autocapitalize="characters" value="${esc(group)}"></label>
      <div class="actions"><button class="btn light" data-act="groupSave">Changer de groupe</button><button class="btn" data-act="invite">Inviter un ami</button></div>
      ${NATIVE ? (() => { const st = nativeStatus(), ok = v => v ? '<span class="badge">Activé</span>' : '<span class="badge grey">À faire</span>'; return `<div class="box"><p style="font-weight:800;margin-bottom:10px">Détection de Google Maps et Waze</p>
        <div class="row"><span><b>1. Débloquer Hop dans Android</b></span>${st.restricted === false || st.reader || st.listener ? '<span class="badge">Fait</span>' : '<span class="badge grey">À faire</span>'}</div>
        <p class="note">Touche le bouton, puis les trois points en haut à droite de l'écran qui s'ouvre, puis « Autoriser les paramètres restreints ». Si les trois points n'apparaissent pas, fais d'abord l'étape 2 : Android affichera un refus, puis reviens ici.</p>
        <button class="btn light big" data-act="nativeOpen" data-v="app" style="margin-bottom:14px">Ouvrir les infos de l'appli Hop</button>
        <div class="row"><span><b>2. Lecture de l'écran de Maps</b> (indispensable)</span>${ok(st.reader)}</div>
        <p class="note">Dans « Applications téléchargées », touche « Hop », active l'interrupteur, puis « Autoriser ». C'est ce qui lit ta destination et ouvre Hop quand tu touches « Démarrer ».</p>
        <button class="btn${st.reader ? ' light' : ''} big" data-act="nativeOpen" data-v="reader" style="margin-bottom:14px">Ouvrir la lecture de l'écran</button>
        <div class="row"><span><b>3. Accès aux notifications</b> (conseillé, utile pour Waze)</span>${ok(st.listener)}</div>
        <button class="btn light big" data-act="nativeOpen" data-v="listener" style="margin-bottom:14px">Ouvrir l'accès aux notifications</button>
        <div class="actions"><button class="btn light" data-act="nativeTest">Voir le pop-up</button><button class="btn light" data-act="nativeShareLog">Envoyer le journal</button></div>
        <p class="note">Version Android ${esc(st.version || '?')}.</p>
        <div class="logbox">${esc(st.log || 'Journal Android vide')}</div></div>`; })() : `<p class="note">Installer Hop : sur Android, menu de Chrome puis « Installer l'application ». Sur iPhone, bouton Partager de Safari puis « Sur l'écran d'accueil ».</p>`}
      <p class="note">Relais temps réel connectés : ${netUp()} sur ${Net.clients.length}. Version ${VERSION}.</p>
      <div class="logbox">${esc(logs.join('\n') || 'Journal vide')}</div>
      <button class="btn light big" data-act="closeModal" style="margin-top:12px">Fermer</button>`;
    $('#modal').hidden = false; $('#scrim').hidden = false;
  },
  nativeOpen(v) { try { NATIVE.open(v); } catch (e) { /* rien */ } },
  nativeShareLog() { const st = nativeStatus(); try { NATIVE.share('Journal Hop Android ' + (st.version || '') + '\n' + (st.log || 'vide')); } catch (e) { /* rien */ } },
  askRole(v) { const a = navAsk; navAsk = null; modalKind = ''; $('#modal').hidden = true; $('#scrim').hidden = $('#alert').hidden; if (a) applyNav(v, a.text, a.nav, true); },
  nativeTest() { try { NATIVE.testPrompt(); } catch (e) { /* rien */ } A.closeModal(); },
  closeModal() { modalKind = ''; navAsk = null; $('#modal').hidden = true; $('#scrim').hidden = $('#alert').hidden; render(); },
  groupSave() { const c = cleanCode($('#fGroup').value); if (c.length < 4) { toast('Le code doit contenir au moins 4 lettres ou chiffres.'); return; } if (S.d.trip && !S.d.trip.fin) { toast('Termine d\'abord ton trajet en cours.'); return; } store.set(NS + 'group', c); history.replaceState(null, '', location.pathname); location.reload(); }
};
async function shareText(text) {
  if (NATIVE) { try { NATIVE.share(text); return; } catch (e) { /* on tente la suite */ } }
  try { if (navigator.share) { await navigator.share({ text }); return; } } catch (e) { if (e && e.name === 'AbortError') return; }
  try { await navigator.clipboard.writeText(text); toast('Texte copié. Colle-le dans un message.'); } catch (e) { toast(text); }
}
document.addEventListener('click', e => {
  const b = e.target.closest('[data-act]'); if (!b || b.disabled) return;
  const fn = A[b.dataset.act]; if (fn) fn(b.dataset.v, b.dataset, b);
});
document.addEventListener('input', e => {
  const t = e.target;
  if (t.closest && t.closest('.addr')) onAddrInput(t);
  else if (t.dataset && t.dataset.me) { me[t.dataset.me] = t.value.trim(); saveMe(); }
});
document.addEventListener('keydown', e => {
  if (e.key !== 'Enter') return; const t = e.target;
  if (t.id === 'fName') A.welcome();
  else if (t.closest && t.closest('.addr')) { const li = t.closest('.addr').querySelector('.sug li[data-act]'); if (li) li.click(); }
});
document.addEventListener('focusin', e => { if (e.target.closest && e.target.closest('.addr')) $('#sheet').classList.remove('low'); });
const refreshNative = () => { if (NATIVE && document.visibilityState === 'visible') { if (!$('#modal').hidden) { if (modalKind === 'profile') A.profile(); } else if (view() === 'plan') render(); } };
document.addEventListener('visibilitychange', refreshNative); window.addEventListener('focus', refreshNative);
$('#scrim').addEventListener('click', () => { if (!$('#modal').hidden && $('#alert').hidden && modalKind !== 'ask') A.closeModal(); });

/* =====================================================================
   12. Démarrage
   ===================================================================== */
async function init() {
  mapInit(); render(); netStatus();
  if ('serviceWorker' in navigator && location.protocol !== 'file:') navigator.serviceWorker.register('sw.js').catch(() => {});
  try { if (navigator.permissions) { const st = await navigator.permissions.query({ name: 'geolocation' }); if (st.state === 'granted') gpsStart(); } } catch (e) { /* on demandera au besoin */ }
  if (!crypto.subtle) { toast('Cette page doit être ouverte en https pour fonctionner.'); return; }
  try { await netStart(); } catch (e) { log('Temps réel : ' + e.message); }
  const sp = new URLSearchParams(location.search), shared = [sp.get('title'), sp.get('text'), sp.get('url')].filter(Boolean).join('\n');
  const role = sp.get('role'), nav = sp.get('nav');
  if (role || nav) { history.replaceState(null, '', location.pathname + location.hash); fromNav(role || 'ask', shared, !!nav); }
  else if (shared) { history.replaceState(null, '', location.pathname + location.hash); if (me.name) handleShared(shared); }
  if (S.d.trip && !S.d.trip.fin) { wakeOn(); if (!S.d.trip.sim) gpsStart(); }
  if (view() === 'plan' && S.tab === 'drive') updatePreview();
  fitMap();
  setInterval(() => { dTick(); pTick(); tickUI(); drawMap(); }, 1000);
  window.addEventListener('resize', () => { if (M.map) M.map.invalidateSize(); });
}
window.__hop = { S, me, offers, A, Net, CFG, parseShared, nearest, logs, get preview() { return preview; }, view };
init();
})();
