'use strict';
// =====================================================================================
// SOL predikcia – appka na vlastnom serveri, beží nonstop
// Každých pár sekúnd pozrie cenu SOL a BTC a stráži otvorený signál (cieľ, stop, čas).
// Po každej uzavretej sviečke (5 min, 15 min, 1 hod, 4 hod) prepočíta model, zapíše predpoveď
// a neskôr jej výsledok. Raz za 5 dní porovná verzie modelu a zapíše denník patternov.
// Pri signáli LONG/SHORT a pri čase na predaj pošle notifikáciu (ntfy) a stále ukazuje stránku appky.
// Tajné veci (názov kanála ntfy, kľúč k stránke) sú len na serveri v súbore /etc/sol.env.
// =====================================================================================
const NASTAVENIA = {
  intervaly: ['5m', '15m', '1h', '4h'],   // ktoré grafy sa počítajú a učia
  notifikacie: '15m',                      // z ktorého grafu idú signály na mobil
  dopredu: 24,                             // na koľko sviečok dopredu (24 × 15 min = 6 hodín)
  cenaKazdychSekund: 15,                   // ako často pozrieť cenu a strážiť otvorený signál
  casovaZona: 'Europe/Berlin',             // čas v notifikáciách
  rannaSprava: '08:00',                    // tichá správa, že server žije; '' = vypnuté
  ntfyServer: 'https://ntfy.sh',
  claudeModel: 'claude-opus-5-6'           // len ak je v /etc/sol.env ANTHROPIC_API_KEY: Claude posúdi učenie patternu
};
// =====================================================================================

const fs = require('fs'), path = require('path'), http = require('http'), zlib = require('zlib'), crypto = require('crypto');
const SE = require('./engine.js');
const env = process.env;
const THETA = 0.05, FEE = 0.0007, NFETCH = 5000, CYCLE = 5 * 86400000, ROUNDS_MAX = 600;
const IV_MS = SE.INTERVAL_MS;
const IVTXT = { '5m': '5 min', '15m': '15 min', '1h': '1 hod', '4h': '4 hod' };
const SELFTEST = process.argv.indexOf('--selftest') >= 0;
const TOPIC = (env.NTFY_TOPIC || '').trim();
const NTFY = env.NTFY_SERVER || NASTAVENIA.ntfyServer;
const DATA = env.DATA_DIR || path.join(__dirname, 'data');
const PORT = +(env.PORT || 8080);
const KEY = (env.SOL_KEY || '').trim();
const PUBLIC = (env.PUBLIC_URL || '').trim().replace(/\/+$/, '');
const EVERY = 1000 * (+env.CENA_SEKUND || NASTAVENIA.cenaKazdychSekund);
const SHIFT = +env.FAKE_SHIFT || 0;                 // only for tests: moves the clock
const NOW = () => Date.now() + SHIFT;

const LOGS = [];
function log() {
  const s = Array.prototype.map.call(arguments, x => typeof x === 'string' ? x : (x && x.stack) || JSON.stringify(x)).join(' ');
  LOGS.push(new Date(NOW()).toISOString().slice(5, 19).replace('T', ' ') + ' ' + s);
  if (LOGS.length > 400) LOGS.shift();
  console.log(s);
}

function fp(x) { return isFinite(x) ? x.toLocaleString('sk-SK', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : '–'; }
function pc(x, d) { return (x > 0 ? '+' : (x < 0 ? '−' : '')) + Math.abs(x * 100).toLocaleString('sk-SK', { minimumFractionDigits: d == null ? 1 : d, maximumFractionDigits: d == null ? 1 : d }) + ' %'; }
function hm(t) { return new Intl.DateTimeFormat('sk-SK', { timeZone: NASTAVENIA.casovaZona, hour: '2-digit', minute: '2-digit' }).format(new Date(t)); }
function readJson(f, d) { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return d; } }
function sig(x, d) { return isFinite(x) ? Number(Number(x).toPrecision(d)) : null; }
function r3(x) { return isFinite(x) ? Math.round(x * 1000) / 1000 : null; }
function r4(x) { return isFinite(x) ? Math.round(x * 10000) / 10000 : null; }
function plural(n, one, few, many) { return n === 1 ? one : (n >= 2 && n <= 4 ? few : many); }
async function getJSON(u, opt) {
  const ctl = new AbortController(), to = setTimeout(() => ctl.abort(), 20000);
  try {
    const r = await fetch(u, Object.assign({ signal: ctl.signal, headers: { 'User-Agent': 'sol-predikcia-server' } }, opt || {}));
    if (!r.ok) throw new Error('HTTP ' + r.status + ' ' + u.split('?')[0]);
    return await r.json();
  } finally { clearTimeout(to); }
}

// ---- exchanges (the source that worked last time goes first)
const B = (env.BASE_BINANCE || 'https://data-api.binance.vision');
const binance = {
  name: 'Binance', max: 1000,
  page: async (sym, iv, lim, end) => (await getJSON(B + '/api/v3/klines?symbol=' + sym + '&interval=' + iv + '&limit=' + lim + (end ? '&endTime=' + end : '')))
    .map(r => ({ t: +r[0], o: +r[1], h: +r[2], l: +r[3], c: +r[4], v: +r[5], tb: +r[9] }))
};
const CDC_TF = { '5m': 'M5', '15m': 'M15', '1h': 'H1', '4h': 'H4' };
const cryptocom = {
  name: 'Crypto.com', max: 300,
  page: async (sym, iv, lim, end) => {
    const inst = sym.replace('USDT', '_USDT');
    const j = await getJSON((env.BASE_CDC || 'https://api.crypto.com') + '/exchange/v1/public/get-candlestick?instrument_name=' + inst + '&timeframe=' + CDC_TF[iv] + '&count=' + lim + (end ? '&end_ts=' + (end + 1) : ''));
    const d = j && j.result && j.result.data;
    if (!Array.isArray(d)) throw new Error('Crypto.com: zlá odpoveď');
    return d.map(r => ({ t: +r.t, o: +r.o, h: +r.h, l: +r.l, c: +r.c, v: +r.v, tb: NaN })).sort((a, b) => a.t - b.t);
  }
};
const CB_GRAN = { '5m': 300, '15m': 900, '1h': 3600 }, CB_PROD = { SOLUSDT: 'SOL-USD', BTCUSDT: 'BTC-USD' };
const coinbase = {
  name: 'Coinbase', max: 300,
  page: async (sym, iv, lim, end) => {
    const g = CB_GRAN[iv];
    if (!g) throw new Error('Coinbase nemá ' + iv);
    const e = end ? end + 1 : NOW(), s = e - lim * g * 1000;
    const j = await getJSON((env.BASE_CB || 'https://api.exchange.coinbase.com') + '/products/' + CB_PROD[sym] + '/candles?granularity=' + g + '&start=' + new Date(s).toISOString() + '&end=' + new Date(e).toISOString());
    if (!Array.isArray(j)) throw new Error('Coinbase: zlá odpoveď');
    return j.map(r => ({ t: r[0] * 1000, o: +r[3], h: +r[2], l: +r[1], c: +r[4], v: +r[5], tb: NaN })).sort((a, b) => a.t - b.t);
  }
};
const BYBIT_IV = { '5m': '5', '15m': '15', '1h': '60', '4h': '240' };
const bybit = {
  name: 'Bybit', max: 1000,
  page: async (sym, iv, lim, end) => {
    const j = await getJSON((env.BASE_BYBIT || 'https://api.bybit.com') + '/v5/market/kline?category=spot&symbol=' + sym + '&interval=' + BYBIT_IV[iv] + '&limit=' + lim + (end ? '&end=' + end : ''));
    if (!j || !j.result || !Array.isArray(j.result.list)) throw new Error('Bybit: zlá odpoveď');
    return j.result.list.map(r => ({ t: +r[0], o: +r[1], h: +r[2], l: +r[3], c: +r[4], v: +r[5], tb: NaN })).reverse();
  }
};
const SOURCES = [binance, cryptocom, coinbase, bybit];

async function history(src, sym, iv, n) {
  let rows = [], end = null, guard = 0;
  while (rows.length < n && guard++ < 40) {
    const page = await src.page(sym, iv, Math.min(src.max, n), end);
    if (!page.length) break;
    const first = rows.length ? rows[0].t : Infinity;
    const older = page.filter(r => r.t < first);
    if (!older.length) break;
    rows = older.concat(rows);
    end = older[0].t - 1;
    if (page.length < Math.min(src.max, n) * 0.5 && src !== coinbase) break;
  }
  const seen = new Set(), out = [];
  rows.forEach(r => { if (!seen.has(r.t) && r.c > 0) { seen.add(r.t); out.push(r); } });
  out.sort((a, b) => a.t - b.t);
  return out.slice(-n);
}
const KEYS = ['t', 'o', 'h', 'l', 'c', 'v', 'tb'];
function emptyS() { return { t: [], o: [], h: [], l: [], c: [], v: [], tb: [] }; }
// closed candles go into the series, the one still forming is kept apart (it is the live price)
function merge(base, rows, dt) {
  const now = NOW(), map = new Map();
  if (base) base.t.forEach((t, i) => map.set(t, { t, o: base.o[i], h: base.h[i], l: base.l[i], c: base.c[i], v: base.v[i], tb: base.tb[i] }));
  let forming = null;
  rows.forEach(r => {
    if (r.t > now) return;
    if (r.t + dt > now) { forming = { t: r.t, o: r.o, h: r.h, l: r.l, c: r.c, v: r.v }; return; }
    map.set(r.t, r);
  });
  const s = emptyS();
  Array.from(map.keys()).sort((a, b) => a - b).slice(-NFETCH).forEach(t => { const r = map.get(t); KEYS.forEach(k => s[k].push(k === 'tb' && r.tb == null ? NaN : r[k])); });
  return { s, forming };
}
function check(iv, src, sol, btc) {
  const dt = IV_MS[iv];
  if (sol.t.length < 1000 || btc.t.length < 1000) throw new Error(src + ': málo sviečok (' + sol.t.length + ')');
  if (NOW() - sol.t[sol.t.length - 1] > 3 * dt + 120000) throw new Error(src + ': staré dáta');
}
function unpack(c, iv) { // candles saved on disk before a restart
  if (!c || c.iv !== iv || !c.sol || !c.btc || !Array.isArray(c.sol.t) || c.sol.t.length < 1000) return null;
  const f = s => { const o = emptyS(); KEYS.forEach(k => { o[k] = (s[k] || []).map(x => x == null ? NaN : x); }); return o; };
  return { src: c.src, sol: f(c.sol), btc: f(c.btc) };
}
async function loadData(iv, prefer, cached) {
  const errs = [], dt = IV_MS[iv];
  // 1) only the newest candles on top of what the last run saved (same exchange, no gap)
  if (cached) {
    const src = SOURCES.filter(s => s.name === cached.src)[0], lastT = cached.sol.t[cached.sol.t.length - 1];
    const need = Math.ceil((NOW() - lastT) / dt) + 3;
    if (src && need <= src.max) {
      try {
        const [a, b] = await Promise.all([src.page('SOLUSDT', iv, need, null), src.page('BTCUSDT', iv, need, null)]);
        if (!a.length || a[0].t > lastT + dt || !b.length) throw new Error('medzera');
        const A = merge(cached.sol, a, dt), Bm = merge(cached.btc, b, dt);
        check(iv, src.name, A.s, Bm.s);
        return { iv, src: src.name, sol: A.s, btc: Bm.s, forming: { sol: A.forming, btc: Bm.forming }, nowPx: A.forming ? A.forming.c : A.s.c[A.s.c.length - 1], inc: true };
      } catch (e) { log(iv, 'doplnenie nevyšlo, sťahujem celé:', e.message || e); }
    }
  }
  // 2) the whole history (first run, gap, or the exchange changed)
  const list = SOURCES.slice().sort((a, b) => (b.name === prefer) - (a.name === prefer));
  for (const src of list) {
    try {
      const [a, b] = await Promise.all([history(src, 'SOLUSDT', iv, NFETCH + 2), history(src, 'BTCUSDT', iv, NFETCH + 2)]);
      const A = merge(null, a, dt), Bm = merge(null, b, dt);
      check(iv, src.name, A.s, Bm.s);
      return { iv, src: src.name, sol: A.s, btc: Bm.s, forming: { sol: A.forming, btc: Bm.forming }, nowPx: A.forming ? A.forming.c : A.s.c[A.s.c.length - 1], inc: false };
    } catch (e) { errs.push(e.message || String(e)); log(iv, 'zdroj nevyšiel:', e.message || e); }
  }
  throw new Error('Žiadna burza neodpovedala: ' + errs.join(' | '));
}

// ---- learning: the same rules as the app (model versions every 5 days, pattern journal, pattern learning)
function daysTxt(candles, dt) {
  const d = candles * dt / 86400000;
  if (d < 2) { const hh = Math.round(d * 24); return hh + ' ' + plural(hh, 'hodina', 'hodiny', 'hodín'); }
  const dd = Math.round(d); return dd + ' ' + plural(dd, 'deň', 'dni', 'dní');
}
function cfgLabel(c, dt) {
  if (!c) return '–';
  return ({ long: 'Dlhá pamäť (' + daysTxt(c.win, dt) + ')', mid: 'Stredná pamäť (' + daysTxt(c.win, dt) + ')', longRecent: 'Dlhá pamäť, dôraz na posledné dni',
    short: 'Krátka pamäť (' + daysTxt(c.win, dt) + ')', shortRecent: 'Krátka pamäť, najčerstvejšie dáta', noPat: 'Bez patternov',
    careful: 'Opatrnejší, menej sa prispôsobuje' })[c.id] || 'Vlastný variant';
}
function sigOf(c) { return c && c.pat ? ((c.patKeys || []).map(p => p.key + (p.sign < 0 ? '-' : '+')).sort().join(',') + (c.sr ? '|sr' : '')) : 'none'; }
function patList(c) {
  if (!c || !c.pat) return 'bez patternov';
  const a = (c.patKeys || []).map(p => SE.PATTERNS[p.key].name + (p.sign < 0 ? ' (opačne)' : ''));
  if (c.sr) a.push('podpora/odpor');
  return a.join(', ');
}
function initMv(lv, iv, now) {
  let m = lv.mv;
  if (!m || !m.cfg) m = { iv, ver: 1, cfg: SE.DEFAULT_CFG, since: now, next: 0, hist: [{ ver: 1, at: now, kind: 'start' }] };
  if (m.cfg.pat && !m.cfg.patKeys) { m.cfg = SE.normCfg(Object.assign({}, m.cfg, { pat: false })); if (m.cfg.id === 'noPat') m.cfg.id = 'long'; }
  m.iv = iv;
  return (lv.mv = m);
}
function initPlog(lv, iv) {
  let p = lv.plog;
  if (!p || !Array.isArray(p.reports)) p = { iv, next: 0, reports: [], learn: [] };
  if (!Array.isArray(p.learn)) p.learn = [];
  p.iv = iv;
  return (lv.plog = p);
}
function pairedT(a, b, H) { // a better than b -> negative
  const n = Math.min(a.lls.length, b.lls.length);
  let md = 0, sd = 0, i;
  for (i = 0; i < n; i++) md += a.lls[i] - b.lls[i];
  md /= n;
  for (i = 0; i < n; i++) sd += Math.pow(a.lls[i] - b.lls[i] - md, 2);
  sd = Math.sqrt(sd / Math.max(1, n - 1));
  return sd > 0 ? md / (sd / Math.sqrt(Math.max(1, n / H))) : 0;
}
// Score every variant on the newest days the model never trained on; switch only when the best
// one beats the current one clearly (paired test over the same points, overlap counted once per H).
function tune(m, ctx, res, H, dt, now, force) {
  if (!res || res.model.lite) return null;
  if (!force && now < m.next) return null;
  const K = Math.max(150, Math.min(1000, Math.round(CYCLE / dt)));
  const keep = { pat: m.cfg.pat, patKeys: m.cfg.patKeys, sr: m.cfg.sr };
  const list = SE.CANDIDATES.map(c => c.id === m.cfg.id ? m.cfg : SE.normCfg(Object.assign({}, c, keep)));
  if (!list.some(c => c.id === m.cfg.id)) list.unshift(m.cfg);
  const rows = [];
  for (const c of list) {
    let x = null;
    try { x = SE.evalConfig(ctx, c, K, THETA); } catch (e) { x = null; }
    if (!x) { m.next = now + 86400000; m.note = 'Na porovnanie je zatiaľ málo dát, skúsim to znova o deň.'; return { fail: true }; }
    rows.push(x);
  }
  const champ = rows.filter(z => z.cfg.id === m.cfg.id)[0] || rows[0];
  const best = rows.reduce((a, b) => b.ll < a.ll ? b : a);
  let t = 0, gain = 0;
  if (best !== champ) { t = pairedT(best, champ, H); gain = (champ.ll - best.ll) / champ.ll; }
  const promote = best !== champ && champ.ll - best.ll >= 0.0005 && t <= -1;
  const entry = { at: now, kind: 'compare', H, K: best.K, from: best.t1, to: best.t2, champ: champ.cfg.id, best: best.cfg.id, promoted: promote, gain, t,
    rows: rows.map(z => ({ id: z.cfg.id, cfg: z.cfg, ll: z.ll, hit: z.hit, bss: z.bss, sigN: z.sigN, sigHit: z.sigHit })) };
  if (promote) { m.ver++; m.cfg = best.cfg; m.since = now; }
  entry.ver = m.ver;
  m.hist = (m.hist || []).concat([entry]).slice(-12);
  m.next = now + CYCLE; m.note = '';
  return { promote, entry, best, champ };
}
// Every 5 days: how each pattern did in the last 5 days (outcomes already known), stored for good.
function report(p, ctx, res, now) {
  if (!res || !res.pat || now < p.next) return null;
  const toT = res.meta.lastT + res.meta.dt, ev = SE.patternEvidence(ctx, toT - CYCLE);
  const rows = ev.rows.filter(x => x.n5 > 0).map(x => ({ key: x.key, n5: x.n5, k5: x.k5, n: x.n, rate: x.rate, base: x.base, edge: x.edge, verdict: x.verdict }));
  const rep = { at: now, from: toT - CYCLE, to: toT, H: ev.H, p0: ev.p0recent, rows };
  p.reports = p.reports.concat([rep]).slice(-12);
  p.next = now + CYCLE;
  return rep;
}
// Built-in expert rules (the same as in the app when Claude cannot be asked).
function rulePick(ev) {
  const keys = [];
  ev.rows.forEach(x => {
    if (x.n < 15) return;
    const r5 = x.n5 >= 5 ? x.k5 / x.n5 : null;
    if (x.z >= 2 && x.edge >= 0.03 && (r5 == null || r5 >= x.base)) keys.push({ key: x.key, sign: 1, s: x.z });
    else if (x.z <= -2.5 && x.edge <= -0.03 && x.n >= 40 && (r5 == null || r5 <= x.base)) keys.push({ key: x.key, sign: -1, s: -x.z });
  });
  keys.sort((a, b) => b.s - a.s);
  return keys.slice(0, 6).map(k => ({ key: k.key, sign: k.sign }));
}
const LEARN_PROMPT = [
  'You are an experienced quantitative crypto trader and technical analyst. A Solana (SOL/USDT) candle-forecast app asks you',
  'whether chart patterns should be added as inputs to its main direction model so that the NEXT predictions get more accurate.',
  'The main model is a walk-forward validated logistic regression on SOL and BTC momentum, order flow and volume, mixed with a',
  '"coin flip" expert. Patterns are detected causally on closed candles. The data below are the app\'s own measurements.',
  'Think carefully and be conservative:',
  '- Patterns on intraday crypto charts usually have weak, unstable, regime-dependent predictive power; small-sample edges are mostly noise.',
  '- About 18 patterns were tested, so demand strong evidence: n >= 30 preferred (15 is the absolute minimum), a shrunk edge of at least',
  '  0.03 over the base rate, |z| >= 2, and the last-5-day results must not contradict the longer history when last5d.n >= 5.',
  '- Use sign -1 (trade the pattern the opposite way) only with very strong evidence (z <= -2.5 and n >= 40).',
  '- Compare success in trending vs sideways markets with the current regime (er >= 0.35 trending, er <= 0.2 sideways).',
  '- The out-of-sample tests on the newest days are the final arbiter: lower logLoss is better; deltaVsNoPatterns < 0 means the variant',
  '  beat the model without patterns; pairedT <= -1 means the gain is unlikely to be luck. If nothing clearly beats "no patterns",',
  '  recommend adding nothing (use: []). The app re-tests your choice and adopts it only if it really is better.',
  '- At most 6 patterns. Set "sr" (position between support and resistance) to true only if the tests suggest it helps.',
  'Write every text in Slovak for a complete beginner: short plain sentences, no jargon, no financial advice wording.',
  'Answer with ONLY this JSON object and nothing else:',
  '{"use":[{"key":"<pattern key from the data>","sign":1}],"sr":false,',
  ' "summary":"2-4 sentences: what the pattern data shows",',
  ' "advice":"1-2 sentences: what it means for the next prediction",',
  ' "notes":[{"key":"<pattern key>","text":"at most 15 words: why used or rejected"}]}',
  'Give notes for at most 8 of the most relevant patterns.'
].join('\n');
function parseJson(txt) {
  const a = txt.indexOf('{'), b = txt.lastIndexOf('}');
  if (a < 0 || b <= a) return null;
  try { return JSON.parse(txt.slice(a, b + 1)); } catch (e) { return null; }
}
// optional: with an Anthropic API key in /etc/sol.env, Claude weighs the results like in the Claude app
async function askClaude(ev, tests, cur, H, iv) {
  const key = (env.ANTHROPIC_API_KEY || '').trim();
  if (!key) return null;
  const base = tests[0].res;
  const data = {
    interval: iv, horizonCandles: H, horizon: daysTxt(H, IV_MS[iv]), baseRateUp: r3(ev.p0), baseRateUpLast5d: r3(ev.p0recent),
    currentRegime: { er: r3(ev.erNow), type: ev.erNow >= 0.35 ? 'trending' : (ev.erNow <= 0.2 ? 'sideways' : 'mixed') },
    modelNow: { usesPatterns: !!cur.pat, patterns: (cur.patKeys || []).map(p => p.key + (p.sign < 0 ? ' (opposite)' : '')), sr: !!cur.sr },
    patterns: ev.rows.map(x => ({ key: x.key, name: x.name, textbook: x.dir > 0 ? 'up' : 'down', kind: x.kind === 'c' ? 'candle' : 'chart', n: x.n, success: r3(x.rate), baseForDirection: r3(x.base),
      shrunkEdge: r3(x.edge), z: r3(x.z), last5d: { n: x.n5, success: x.n5 ? r3(x.k5 / x.n5) : null }, older: { n: x.nOld, success: x.nOld ? r3(x.kOld / x.nOld) : null },
      trending: { n: x.nTr, success: x.nTr ? r3(x.kTr / x.nTr) : null }, sideways: { n: x.nRg, success: x.nRg ? r3(x.kRg / x.nRg) : null } })),
    outOfSampleTests: tests.map(t => ({ name: t.name, patterns: sigOf(t.cfg), logLoss: r3(t.res.ll * 1000) / 1000, deltaVsNoPatterns: Math.round((t.res.ll - base.ll) * 1e5) / 1e5,
      pairedT: t === tests[0] ? 0 : r3(pairedT(t.res, base, H)), signals: t.res.sigN, signalHitRate: r3(t.res.sigHit) }))
  };
  const j0 = await getJSON(env.ANTHROPIC_URL || 'https://api.anthropic.com/v1/messages', { method: 'POST',
    headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json', 'User-Agent': 'sol-predikcia-server' },
    body: JSON.stringify({ model: NASTAVENIA.claudeModel, max_tokens: 2000, messages: [{ role: 'user', content: LEARN_PROMPT + '\n\nDATA:\n' + JSON.stringify(data) }] }) });
  const txt = (j0 && Array.isArray(j0.content) ? j0.content : []).filter(c => c.type === 'text').map(c => c.text).join('');
  const j = parseJson(txt);
  if (!j) throw new Error('odpoveď sa nedala prečítať');
  const okKeys = {};
  ev.rows.forEach(x => { if (x.n >= 15) okKeys[x.key] = 1; });
  const asked = (Array.isArray(j.use) ? j.use : []).filter(u => u && SE.PATTERNS[u.key] && SE.PATTERNS[u.key].dir);
  const use = asked.filter(u => okKeys[u.key]).slice(0, 6).map(u => ({ key: u.key, sign: u.sign < 0 ? -1 : 1 }));
  const dropped = asked.filter(u => !okKeys[u.key]).map(u => u.key);
  const t = (s, n) => typeof s === 'string' ? s.slice(0, n) : '';
  return { use, dropped, sr: !!j.sr, summary: t(j.summary, 700), advice: t(j.advice, 400),
    notes: (Array.isArray(j.notes) ? j.notes : []).filter(x => x && SE.PATTERNS[x.key]).slice(0, 8).map(x => ({ key: x.key, text: t(x.text, 160) })) };
}
// "Učenie patternu": test pattern sets on the newest days, decide, adopt only if the test confirms it.
async function learn(m, p, ctx, res, H, dt, now, iv) {
  if (!res || res.model.lite) { p.learn = p.learn.concat([{ at: now, fail: 'Plný model ešte nie je pripravený.' }]).slice(-12); return { fail: true }; }
  const toT = res.meta.lastT + res.meta.dt, ev = SE.patternEvidence(ctx, toT - CYCLE);
  const K = Math.max(150, Math.min(1000, Math.round(CYCLE / dt)));
  const cur = SE.normCfg(m.cfg), plain = SE.normCfg(Object.assign({}, cur, { pat: false, patKeys: null, sr: false }));
  const all = ev.rows.filter(x => x.n >= 15).map(x => ({ key: x.key, sign: 1 }));
  const pre = rulePick(ev);
  const tests = [{ name: 'bez patternov', cfg: plain }];
  if (cur.pat) tests.push({ name: 'teraz používané patterny', cfg: cur });
  if (all.length) tests.push({ name: 'všetky patterny (aspoň 15 prípadov)', cfg: SE.normCfg(Object.assign({}, plain, { pat: true, patKeys: all, sr: true })) });
  if (pre.length) tests.push({ name: 'výber podľa pravidiel', cfg: SE.normCfg(Object.assign({}, plain, { pat: true, patKeys: pre, sr: false })) });
  for (const t of tests) {
    try { t.res = SE.evalConfig(ctx, t.cfg, K, THETA); } catch (e) { t.res = null; }
    if (!t.res) { p.learn = p.learn.concat([{ at: now, fail: 'Na test je zatiaľ málo dát.' }]).slice(-12); return { fail: true }; }
  }
  let dec = null, by = 'pravidlá aplikácie', why = '';
  if ((env.ANTHROPIC_API_KEY || '').trim()) {
    try { dec = await askClaude(ev, tests, cur, H, iv); by = 'Claude'; } catch (e) { dec = null; why = 'Clauda sa nepodarilo spýtať (' + String(e.message || e).slice(0, 80) + '), rozhodli pravidlá.'; log(iv, 'Claude:', e.message || e); }
  } else why = 'Na serveri rozhodli zabudované pravidlá appky (Claude sa dá pridať cez API kľúč).';
  if (!dec) {
    dec = { use: pre, sr: false, notes: [], dropped: [],
      summary: pre.length ? 'Pravidlá našli ' + pre.length + ' ' + plural(pre.length, 'pattern', 'patterny', 'patternov') + ' so stálou a dosť silnou výhodou v tvojich dátach.' : 'Žiadny pattern nemá v tvojich dátach dosť silnú a stálu výhodu, aby sa mu oplatilo veriť.',
      advice: pre.length ? 'Ak ich test potvrdí, model ich začne brať do úvahy pri ďalšej predpovedi.' : 'Ďalšia predpoveď sa bude opierať o pohyb SOL a BTC ako doteraz.' };
  }
  // verify the decision on the same newest days and adopt it only if it is really better
  const chosen = SE.normCfg(Object.assign({}, plain, { pat: dec.use.length > 0 || dec.sr, patKeys: dec.use, sr: dec.sr }));
  const hit = tests.filter(t => sigOf(t.cfg) === sigOf(chosen))[0];
  let cres = hit ? hit.res : null;
  if (!cres) { try { cres = SE.evalConfig(ctx, chosen, K, THETA); } catch (e) { cres = null; } }
  const ref = tests.filter(t => sigOf(t.cfg) === sigOf(cur))[0].res;
  const t = cres ? pairedT(cres, ref, H) : 0, gain = cres ? (ref.ll - cres.ll) / ref.ll : 0, same = sigOf(chosen) === sigOf(cur);
  const adopt = !!cres && !same && ((chosen.pat && ref.ll - cres.ll >= 0.0003 && t <= -1) || (!chosen.pat && cres.ll <= ref.ll + 0.0002));
  if (!hit && cres) tests.push({ name: 'návrh (' + by + ')', cfg: chosen, res: cres });
  const entry = { at: now, by, why, H, from: tests[0].res.t1, to: tests[0].res.t2, summary: dec.summary, advice: dec.advice, notes: dec.notes, dropped: dec.dropped || [],
    use: dec.use, sr: dec.sr, same, adopted: adopt, gain, t, ll: cres ? cres.ll : null, refLl: ref.ll,
    tests: tests.map(x => ({ name: x.name, sig: sigOf(x.cfg), ll: x.res.ll, sigN: x.res.sigN, sigHit: x.res.sigHit })) };
  p.learn = p.learn.concat([entry]).slice(-12);
  if (adopt) {
    m.ver++; m.cfg = chosen; m.since = now;
    m.hist = (m.hist || []).concat([{ at: now, kind: 'patlearn', ver: m.ver, use: dec.use, sr: dec.sr }]).slice(-12);
  }
  return { entry, adopt, chosen, cur };
}
function drop(m, now) {
  if (!m.cfg.pat) return false;
  m.ver++; m.cfg = SE.normCfg(Object.assign({}, m.cfg, { pat: false, patKeys: null, sr: false })); m.since = now;
  m.hist = (m.hist || []).concat([{ at: now, kind: 'patoff', ver: m.ver }]).slice(-12);
  return true;
}

// ---- forecast log: every prediction is written down and scored once its time has passed
function recordRound(lv, iv, H, res, dec) {
  const id = iv + '|' + H + '|' + res.meta.lastT;
  lv.rounds = lv.rounds || [];
  if (lv.rounds.some(x => x.id === id)) return false;
  lv.rounds.push({ id, iv, H, t0: res.meta.lastT, c0: sig(res.meta.lastClose, 8), p: r4(res.signal.pUp), q10: sig(res.fc.bands.p10[H - 1], 7), q90: sig(res.fc.bands.p90[H - 1], 7), s: dec.side });
  while (lv.rounds.length > ROUNDS_MAX) lv.rounds.shift();
  return true;
}
function scoreRounds(lv, sol, dt, now) {
  const idx = new Map();
  sol.t.forEach((t, i) => idx.set(t, i));
  const st = lv.stats || (lv.stats = { n: 0, dir: 0, band: 0, sigN: 0, sigHit: 0, since: now });
  for (const x of lv.rounds || []) {
    if (x.ok !== undefined) continue;
    const i = idx.get(x.t0 + x.H * dt);
    if (i === undefined) continue;
    const c = sol.c[i];
    x.ok = (c > x.c0) === (x.p > 0.5) ? 1 : 0;
    x.b = c >= x.q10 && c <= x.q90 ? 1 : 0;
    st.n++; st.dir += x.ok; st.band += x.b;
    if (x.s === 'long' || x.s === 'short') { x.sg = (x.s === 'long') === (c > x.c0) ? 1 : 0; st.sigN++; st.sigHit += x.sg; }
  }
}

// ---- one timeframe: compute, learn, write down
async function processIv(iv, data, L, now, A, U, events) {
  const H = NASTAVENIA.dopredu, dt = IV_MS[iv];
  const lv = L.iv[iv] || (L.iv[iv] = {});
  const m = initMv(lv, iv, now), p = initPlog(lv, iv);
  const lastT = data.sol.t[data.sol.t.length - 1], seed = Math.floor(lastT / 1000) % 2147483647;
  const ctx = SE.prepare(data.sol, data.btc, { interval: iv, H });
  const run = () => SE.run(null, null, { ctx, cfg: m.cfg, M: 400, seed });
  let res = run(), key = false;
  if (report(p, ctx, res, now)) { key = true; log(iv, 'denník patternov: zapísané hodnotenie za 5 dní'); }
  const force = A === 'porovnat' && U === iv;
  const tn = tune(m, ctx, res, H, dt, now, force);
  if (tn) key = true;
  if (tn && !tn.fail) {
    log(iv, 'porovnanie verzií:', tn.promote ? 'prepnuté na ' + tn.best.cfg.id : 'ostáva ' + tn.champ.cfg.id);
    if (tn.promote) {
      res = run();
      events.push({ title: 'SOL predikcia: model sa zlepšil (' + IVTXT[iv] + ')', message: 'Porovnanie verzií: prepnuté na „' + cfgLabel(tn.best.cfg, dt) + '“ (v' + m.ver + '). V teste na posledných dňoch mal o ' + pc(tn.entry.gain, 2).replace('+', '') + ' menšiu chybu.', priority: 2, tags: ['brain'] });
    } else if (force) events.push({ title: 'SOL predikcia: porovnanie verzií (' + IVTXT[iv] + ')', message: tn.best === tn.champ ? 'Aktuálny výpočet bol najlepší, ostáva.' : 'Ostáva „' + cfgLabel(tn.champ.cfg, dt) + '“. Iný variant bol lepší len o kúsok, to môže byť náhoda.', priority: 2, tags: ['brain'] });
  } else if (force) events.push({ title: 'SOL predikcia: porovnanie verzií (' + IVTXT[iv] + ')', message: res.model.lite ? 'Plný model ešte nie je pripravený.' : 'Na porovnanie je zatiaľ málo dát.', priority: 2, tags: ['brain'] });
  if (A === 'ucenie' && U === iv) {
    key = true;
    const r = await learn(m, p, ctx, res, H, dt, now, iv);
    if (r.fail) events.push({ title: 'SOL predikcia: učenie patternu (' + IVTXT[iv] + ')', message: p.learn[p.learn.length - 1].fail, priority: 3, tags: ['brain'] });
    else {
      const e = r.entry;
      const txt = e.same ? 'Nič sa nemení, model už presne toto používa (' + patList(r.cur) + ').' :
        (r.adopt ? (r.chosen.pat ? 'Test na posledných dňoch to potvrdil (chyba menšia o ' + pc(e.gain, 2).replace('+', '') + '). Model odteraz používa: ' + patList(r.chosen) + '.' : 'Model ich už nepoužíva, bez nich bol aspoň taký dobrý.') :
          'Test na posledných dňoch to nepotvrdil, model ostáva bez zmeny (' + patList(r.cur) + ').');
      events.push({ title: 'SOL predikcia: učenie patternu (' + IVTXT[iv] + ')', message: (e.by === 'Claude' ? 'Posúdil Claude. ' : '') + e.summary + ' ' + txt, priority: 3, tags: ['brain'] });
      if (r.adopt) res = run();
    }
  }
  if (A === 'vypnut' && U === iv) {
    key = true;
    const did = drop(m, now);
    if (did) res = run();
    events.push({ title: 'SOL predikcia: patterny (' + IVTXT[iv] + ')', message: did ? 'Patterny sú v modeli vypnuté (v' + m.ver + ').' : 'Model patterny nepoužíval, nič sa nemení.', priority: 2, tags: ['brain'] });
  }
  const dec = SE.decide(res, { theta: THETA, fee: FEE });
  recordRound(lv, iv, H, res, dec);
  scoreRounds(lv, data.sol, dt, now);
  lv.last = { at: now, t: lastT, p: r4(dec.p), side: dec.side, px: sig(data.nowPx, 8), lite: !!res.model.lite, n: res.meta.n, ver: m.ver };
  log(iv, data.src + (data.inc ? ' (doplnené)' : ' (celé)'), '· sviečok', res.meta.n, '· šanca rastu', (100 * dec.p).toFixed(1) + ' %', '· signál', dec.side, '· model v' + m.ver, m.cfg.id + (m.cfg.pat ? '+patterny' : ''));
  return { res, dec, key };
}


// ---- notifications
function pageUrl() { return PUBLIC ? PUBLIC + '/' + (KEY ? '?k=' + KEY : '') : ''; }
async function ntfy(msg) {
  if (!TOPIC) { log('NTFY_TOPIC nie je nastavený, notifikácia by bola:', msg.title); return false; }
  const url = pageUrl(), body = JSON.stringify(Object.assign({ topic: TOPIC }, url ? { click: url } : {}, msg));
  for (let i = 0; i < 4; i++) {
    const ctl = new AbortController(), to = setTimeout(() => ctl.abort(), 15000);
    try {
      const r = await fetch(NTFY, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, signal: ctl.signal });
      log('ntfy', r.status, msg.title);
      if (r.ok) return true;
      if (r.status >= 400 && r.status < 500 && r.status !== 429) return false;
    } catch (e) { log('ntfy chyba:', e.message || e); } finally { clearTimeout(to); }
    await new Promise(z => setTimeout(z, 4000 * (i + 1)));
  }
  return false;
}
function send(list) { list.reduce((p, m) => p.then(() => ntfy(m)), Promise.resolve()).catch(e => log('ntfy chyba:', e.message || e)); }

// ---- signal: the way out (target, stop, time, the model turned) and the way in (new LONG / SHORT)
function exitMsg(st, candles, now, px, side, dt, msgs) {
  const a = st.active;
  if (!a) return false;
  const s = SE.positionStatus(a, candles, now, px, side);
  if (s.k === 'hold') return false;
  const close = a.side === 'short' ? 'UZAVRIEŤ SHORT' : 'PREDAŤ';
  const why = { tp: 'cieľ ' + fp(a.tpPx) + ' dosiahnutý', sl: 'stop-loss ' + fp(a.slPx), time: 'čas vypršal (' + hm(a.tEnd) + ')', flip: 'model sa otočil na ' + String(side || '').toUpperCase() }[s.k];
  msgs.push({ title: 'SOL: ' + close + ' – ' + why, message: 'Signál ' + a.side.toUpperCase() + ' od ' + hm(a.t0) + ' za ' + fp(a.entry) + '. Teraz ' + fp(px) + ' (' + pc(s.ret) + '). Ak máš pozíciu otvorenú, je čas ju uzavrieť.',
    priority: s.k === 'sl' ? 5 : 4, tags: [s.k === 'tp' ? 'white_check_mark' : (s.k === 'sl' ? 'warning' : 'hourglass')] });
  st.history = (st.history || []).concat([{ side: a.side, t0: a.t0, entry: a.entry, t1: now, exit: px, why: s.k, ret: s.ret }]).slice(-50);
  st.active = null;
  st.cooldownUntil = now + dt;   // a fresh signal of the same side waits for the next candle
  return true;
}
function entryMsg(st, d, px, now, iv, msgs) {
  const H = NASTAVENIA.dopredu, dt = IV_MS[iv];
  if (d.side === 'wait' || st.active || (st.cooldownUntil && now < st.cooldownUntil && st.lastSide === d.side)) return false;
  const dir = d.side === 'long' ? 1 : -1, tpPx = px * (1 + dir * d.tp), slPx = px * (1 - dir * d.sl), tEnd = now + H * dt;
  const istota = ['', 'veľmi nízka', 'nízka', 'stredná', 'vyššia', 'vysoká'][d.bars] || '';
  msgs.push({ title: 'SOL: ' + d.side.toUpperCase() + ' za ' + fp(px), message: 'Cieľ ' + fp(tpPx) + ' (' + pc(dir * d.tp) + ') · stop ' + fp(slPx) + ' (' + pc(-dir * d.sl) + ') · drž najdlhšie do ' + hm(tEnd) +
    '. Šanca ' + (dir > 0 ? 'rastu ' : 'poklesu ') + Math.round(100 * (dir > 0 ? d.p : 1 - d.p)) + ' %, istota ' + istota + '. Over v appke pred obchodom.',
    priority: 4, tags: [dir > 0 ? 'chart_with_upwards_trend' : 'chart_with_downwards_trend'] });
  st.active = { side: d.side, entry: px, t0: now, tp: d.tp, sl: d.sl, tpPx, slPx, tEnd, iv, H, p: r4(d.p), bars: d.bars };
  return true;
}

// ---- state: everything the server knows, saved to disk after every change (survives a restart)
const S = { L: null, st: null, data: {}, side: {}, nextTry: {}, px: null, rows5: null, pxNext: 0, pxFail: 0, pxSrc: '', start: NOW(), ready: false, bootErr: '', chain: Promise.resolve(), full: {}, rev: { id: '', msg: '' }, beat: NOW(), stop: false };
function file(n) { return path.join(DATA, n); }
function saveJson(n, o) { // whole file or nothing: a crash in the middle never leaves a broken file
  const f = file(n), tmp = f + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(o));
  try { if (fs.existsSync(f)) fs.copyFileSync(f, f + '.bak'); } catch (e) { /* the copy is only a spare */ }
  fs.renameSync(tmp, f);
}
function save() {
  try { saveJson('learn.json', S.L); saveJson('state.json', S.st); } catch (e) { log('CHYBA zápisu:', e.message || e); }
}
function saveCandles(iv) { try { fs.writeFileSync(file('c-' + iv + '.json.tmp'), JSON.stringify(pack(S.data[iv]))); fs.renameSync(file('c-' + iv + '.json.tmp'), file('c-' + iv + '.json')); } catch (e) { log('CHYBA zápisu sviečok:', e.message || e); } }
function pack(data) {
  const f = s => ({ t: s.t, o: s.o.map(x => sig(x, 8)), h: s.h.map(x => sig(x, 8)), l: s.l.map(x => sig(x, 8)), c: s.c.map(x => sig(x, 8)), v: s.v.map(x => sig(x, 6)), tb: s.tb.map(x => sig(x, 6)) });
  return { iv: data.iv, src: data.src, at: NOW(), sol: f(data.sol), btc: f(data.btc), forming: data.forming };
}
function load() {
  fs.mkdirSync(DATA, { recursive: true });
  S.L = readJson(file('learn.json'), null) || readJson(file('learn.json.bak'), null);
  S.st = readJson(file('state.json'), null) || readJson(file('state.json.bak'), null) || {};
  if (!S.L || !S.L.iv) { S.L = readJson(path.join(__dirname, 'seed.json'), null) || {}; if (S.L.iv) log('začínam s učením preneseným z appky v Claude'); }
  if (!S.L.iv) S.L.iv = {};
  S.L.src = S.L.src || {}; S.L.errs = {};
  const rv = readJson(path.join(__dirname, 'REV.json'), {});
  S.rev = { id: String(rv.id || '').slice(0, 7), msg: String(rv.msg || '').slice(0, 200), at: rv.at || 0 };
}
function backup() { // one copy a day, two weeks back
  const d = new Date(NOW()).toISOString().slice(0, 10), dir = file('zaloha');
  try {
    if (fs.existsSync(path.join(dir, d))) return;
    fs.mkdirSync(path.join(dir, d), { recursive: true });
    ['learn.json', 'state.json'].forEach(n => { if (fs.existsSync(file(n))) fs.copyFileSync(file(n), path.join(dir, d, n)); });
    fs.readdirSync(dir).sort().slice(0, -14).forEach(x => fs.rmSync(path.join(dir, x), { recursive: true, force: true }));
    log('záloha učenia uložená');
  } catch (e) { log('záloha nevyšla:', e.message || e); }
}
function enqueue(fn) { // one job at a time: a candle, an action from the page, the next candle…
  const p = S.chain.then(fn, fn);
  S.chain = p.catch(e => log('CHYBA:', e && e.stack || e));
  return p;
}

// ---- live price: every few seconds, also builds the candle that is still forming on every chart
function liveCandle(iv, k) {
  const d = S.data[iv], dt = IV_MS[iv], d5 = S.data['5m'], rows = S.rows5 && S.rows5[k];
  if (!d || !rows || !rows.length) return;
  const start = Math.floor(rows[rows.length - 1].t / dt) * dt, m = new Map(), s5 = d5 && d5[k];
  if (s5) for (let i = s5.t.length - 1; i >= 0 && s5.t[i] >= start; i--) m.set(s5.t[i], { t: s5.t[i], o: s5.o[i], h: s5.h[i], l: s5.l[i], c: s5.c[i], v: s5.v[i] });
  rows.forEach(r => { if (r.t >= start) m.set(r.t, r); });
  const a = Array.from(m.values()).sort((x, y) => x.t - y.t);
  if (!a.length) return;
  const f = d.forming[k], full = a[0].t === start && a.length === (a[a.length - 1].t - start) / 300000 + 1, keep = f && f.t === start ? f : null;
  d.forming[k] = { t: start, o: keep ? keep.o : a[0].o, h: Math.max.apply(null, a.map(x => x.h).concat(keep ? [keep.h] : [])), l: Math.min.apply(null, a.map(x => x.l).concat(keep ? [keep.l] : [])),
    c: a[a.length - 1].c, v: full || !keep ? a.reduce((z, x) => z + x.v, 0) : keep.v };
  if (k === 'sol') d.nowPx = a[a.length - 1].c;
}
function trackCandles(t0) { // 5-minute candles since the signal, the newest one included
  const o = { t: [], h: [], l: [] }, d = S.data['5m'], last = d ? d.sol.t[d.sol.t.length - 1] : 0;
  if (d) d.sol.t.forEach((t, i) => { if (t >= t0) { o.t.push(t); o.h.push(d.sol.h[i]); o.l.push(d.sol.l[i]); } });
  (S.rows5 && S.rows5.sol || []).forEach(r => { if (r.t > last && r.t >= t0) { o.t.push(r.t); o.h.push(r.h); o.l.push(r.l); } });
  return o;
}
async function tickPrice() {
  const first = S.pxSrc || S.L.src['5m'] || 'Binance', list = SOURCES.slice().sort((a, b) => (b.name === first) - (a.name === first));
  let err = '';
  for (const src of (S.pxFail >= 2 ? list : list.slice(0, 1))) {
    try {
      const r = await Promise.all([src.page('SOLUSDT', '5m', 3, null), src.page('BTCUSDT', '5m', 3, null)]);
      const x = r[0][r[0].length - 1], y = r[1][r[1].length - 1];
      if (!x || !y || !(x.c > 0) || !(y.c > 0)) throw new Error(src.name + ': prázdna odpoveď');
      if (NOW() - x.t > 900000) throw new Error(src.name + ': stará cena');
      S.rows5 = { sol: r[0], btc: r[1] }; S.px = { sol: x.c, btc: y.c, at: NOW(), src: src.name };
      S.pxSrc = src.name; S.pxFail = 0;
      NASTAVENIA.intervaly.forEach(iv => { liveCandle(iv, 'sol'); liveCandle(iv, 'btc'); });
      break;
    } catch (e) { err = e.message || String(e); }
  }
  const msgs = [], ok = !err || (S.px && NOW() - S.px.at < EVERY);
  if (!ok) { S.pxFail++; if (S.pxFail <= 3 || S.pxFail % 40 === 0) log('cena sa nenačítala (' + S.pxFail + '×):', err); }
  if (failWatch(S.st, ok, NOW(), msgs, err)) save();
  if (ok && S.st.active && S.ready) {
    const a = S.st.active;
    if (exitMsg(S.st, trackCandles(a.t0), NOW(), S.px.sol, S.side[a.iv], IV_MS[a.iv], msgs)) { S.L.at = NOW(); save(); log('signál uzavretý:', S.st.history[S.st.history.length - 1].why); }
  }
  if (msgs.length) send(msgs);
}
// tell the phone once when no exchange answers for 15 minutes, and once when it works again
function failWatch(st, ok, now, msgs, err) {
  const f = st.fail || { n: 0 };
  if (ok) {
    if (!f.n) return false;
    if (f.told) msgs.push({ title: 'SOL server: ceny znova idú', message: 'Výpadok skončil, appka pokračuje v učení aj v signáloch.', priority: 2, tags: ['white_check_mark'] });
    st.fail = { n: 0 };
    return !!f.told;
  }
  f.n = (f.n || 0) + 1; if (!f.since) f.since = now;
  st.fail = f;
  if (now - f.since >= 900000 && !f.told) {
    f.told = now;
    msgs.push({ title: 'SOL server: nedarí sa načítať ceny', message: 'Už ' + Math.round((now - f.since) / 60000) + ' minút neodpovedá žiadna burza, preto teraz nechodia ani signály. Skúšam to ďalej sám. Chyba: ' + String(err || '').slice(0, 160), priority: 3, tags: ['warning'] });
    return true;
  }
  return false;
}

// ---- a candle closed (or the page asked for something): new data, model, learning, signal
async function refresh(iv, A) {
  const dt = IV_MS[iv], NI = NASTAVENIA.notifikacie, old = S.data[iv] || unpack(readJson(file('c-' + iv + '.json'), null), iv);
  const had = S.data[iv] ? S.data[iv].sol.t[S.data[iv].sol.t.length - 1] : 0, wasFull = S.full[iv];
  let data;
  try { data = await loadData(iv, S.L.src[iv], wasFull ? null : old); } catch (e) {
    S.L.errs[iv] = String(e && e.message || e).slice(0, 300); S.nextTry[iv] = NOW() + 60000;
    log(iv, 'CHYBA:', S.L.errs[iv]);
    return { ok: false, title: 'Ceny sa nedajú načítať', message: S.L.errs[iv] };
  }
  const lastT = data.sol.t[data.sol.t.length - 1], now = NOW();
  if (lastT === had && !A && !wasFull) { S.nextTry[iv] = now + 4000; return { ok: true, same: true }; }   // the exchange has not closed the candle yet
  const f = data.forming.sol;   // a closed candle is final only when the exchange already shows the next one
  if (S.data[iv] && !A && now - lastT - dt < 20000 && !(f && f.t === lastT + dt)) { S.nextTry[iv] = now + 2500; return { ok: true, same: true }; }
  delete S.L.errs[iv]; delete S.full[iv];
  S.L.src[iv] = data.src; S.data[iv] = data; S.nextTry[iv] = 0;
  const events = [], msgs = [], out = await processIv(iv, data, S.L, now, A || '', iv, events);
  let dec = out.dec;
  if (env.SIM_SIDE && iv === NI) dec = Object.assign({}, dec, { side: env.SIM_SIDE, raw: env.SIM_SIDE, bars: 3 });   // only for tests
  S.side[iv] = dec.side;
  if (iv === NI) {
    const px = S.px && now - S.px.at < 60000 ? S.px.sol : data.nowPx;
    if (S.st.active) exitMsg(S.st, trackCandles(S.st.active.t0), now, px, dec.side, dt, msgs);
    entryMsg(S.st, dec, px, now, iv, msgs);
    S.st.lastSide = dec.side; S.st.src = data.src;
  }
  S.L.v = 8; S.L.at = NOW(); S.L.runs = (S.L.runs || 0) + 1; S.L.H = NASTAVENIA.dopredu; S.L.intervaly = NASTAVENIA.intervaly; S.L.notif = NI; S.L.claude = !!(env.ANTHROPIC_API_KEY || '').trim();
  S.st.at = S.L.at;
  save(); saveCandles(iv);
  if (S.ready) send(msgs.concat(events)); else S.boot = (S.boot || []).concat(msgs, events);
  const e0 = events[0];
  return { ok: true, title: e0 ? e0.title : 'Hotovo', message: e0 ? e0.message : 'Model je prepočítaný.', sent: events.length };
}
function due(iv, now) {
  const d = S.data[iv], dt = IV_MS[iv];
  if (now < (S.nextTry[iv] || 0)) return false;
  if (!d || S.full[iv]) return true;
  const want = Math.floor((now - 1500) / dt) * dt - dt;   // open time of the newest candle that must be closed by now
  return want > d.sol.t[d.sol.t.length - 1];
}

// ---- daily things: quiet good-morning message, backup, one full download a day
function local(t) {
  const p = {}; new Intl.DateTimeFormat('en-GB', { timeZone: NASTAVENIA.casovaZona, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(t)).forEach(x => { p[x.type] = x.value; });
  return { d: p.year + '-' + p.month + '-' + p.day, hm: p.hour + ':' + p.minute };
}
function daily() {
  const n = local(NOW()), st = S.st;
  if (n.hm >= '03:10' && st.zaloha !== n.d) { st.zaloha = n.d; backup(); NASTAVENIA.intervaly.forEach(iv => { S.full[iv] = true; }); save(); }
  const r = NASTAVENIA.rannaSprava;
  if (r && n.hm >= r && n.hm < '12:00' && st.rano !== n.d) {
    const first = !st.rano; st.rano = n.d; save();
    if (!first) send([{ title: 'SOL server beží ✓', message: summary(), priority: 2, tags: ['sunrise'] }]);
  }
}
function summary() {
  const NI = NASTAVENIA.notifikacie, d = S.data['15m'], l = S.L.iv[NI] && S.L.iv[NI].last, px = S.px ? S.px.sol : d && d.nowPx, c = d && d.sol.c;
  const day = c && c.length > 96 ? px / c[c.length - 96] - 1 : NaN, wk = (S.st.history || []).filter(x => x.t1 > NOW() - 7 * 86400000);
  return 'Cena ' + fp(px) + (isFinite(day) ? ' (za 24 h ' + pc(day) + ')' : '') + '. Model na ' + IVTXT[NI] + ': ' + (l ? (l.side === 'wait' ? 'ČAKAŤ' : l.side.toUpperCase()) + ', šanca rastu ' + Math.round(100 * l.p) + ' %' : '–') +
    '. Za 7 dní uzavreté signály: ' + wk.length + (S.st.active ? '. Otvorený signál ' + S.st.active.side.toUpperCase() + ' za ' + fp(S.st.active.entry) : '') + '.';
}

// ---- the heartbeat: once a second look what is due
let stepping = false;
async function step() {
  if (stepping || S.stop) return;
  stepping = true; S.beat = NOW();
  try {
    const now = NOW();
    if (now >= S.pxNext) { S.pxNext = now + EVERY; await tickPrice(); }
    for (const iv of NASTAVENIA.intervaly) if (due(iv, NOW())) await enqueue(() => refresh(iv));
    daily();
  } catch (e) { log('CHYBA:', e && e.stack || e); }
  stepping = false;
}
async function boot() {
  load();
  log('štart', S.rev.id ? 'verzia ' + S.rev.id : '', '· grafy', NASTAVENIA.intervaly.join(', '));
  await tickPrice();
  for (let tries = 0; !S.stop; tries++) {
    let ok = true; S.beat = NOW();
    for (const iv of NASTAVENIA.intervaly) if (!S.data[iv]) { const r = await enqueue(() => refresh(iv)); if (!r.ok) { ok = false; S.bootErr = r.message; } }
    if (S.data[NASTAVENIA.notifikacie] && (ok || tries >= 3)) break;
    if (tries === 4) send([{ title: 'SOL server: nedarí sa načítať ceny', message: 'Server beží, ale žiadna burza zatiaľ neodpovedá: ' + String(S.bootErr).slice(0, 160) + '. Skúšam to ďalej sám.', priority: 3, tags: ['warning'] }]);
    await new Promise(z => setTimeout(z, 20000));
  }
  S.ready = true; S.bootErr = '';
  if (!S.st.zaloha) S.st.zaloha = local(NOW()).d;   // everything is fresh right now, the first backup is tomorrow
  const msgs = [];
  if (!S.st.hello) { S.st.hello = NOW(); msgs.push({ title: 'SOL server beží ✓', message: 'Ťukni sem a otvorí sa appka. Potom ju cez Zdieľať pridaj na plochu. ' + summary(), priority: 4, tags: ['tada'] }); }
  else if (S.rev.id && S.st.rev && S.st.rev !== S.rev.id) msgs.push({ title: 'SOL appka: nová úprava beží ✓', message: S.rev.msg || 'Server si stiahol novú verziu a pokračuje v učení.', priority: 2, tags: ['arrows_counterclockwise'] });
  S.st.rev = S.rev.id; save();
  send(msgs.concat(S.boot || [])); S.boot = null;
  setInterval(step, 1000);
  log('hotovo, bežím nonstop');
}

// ---- the page of the app
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8', '.png': 'image/png', '.webmanifest': 'application/manifest+json' };
function keyOk(k) { if (!KEY) return true; const a = Buffer.from(String(k || '')), b = Buffer.from(KEY); return a.length === b.length && crypto.timingSafeEqual(a, b); }
function reply(req, res, code, body, type, extra) {
  let b = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  const h = Object.assign({ 'Content-Type': type || TYPES['.json'], 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex, nofollow' }, extra || {});
  if (b.length > 1500 && /\bgzip\b/.test(req.headers['accept-encoding'] || '') && !/image/.test(h['Content-Type'])) { b = zlib.gzipSync(b, { level: 5 }); h['Content-Encoding'] = 'gzip'; }
  h['Content-Length'] = b.length;
  res.writeHead(code, h); res.end(req.method === 'HEAD' ? undefined : b);
}
function plainPage(title, text, reload) {
  return '<!doctype html><html lang="sk"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' + (reload ? '<meta http-equiv="refresh" content="6">' : '') + '<title>SOL predikcia</title>' +
    '<style>body{font:17px/1.5 system-ui,sans-serif;background:#0b1020;color:#e5e7eb;padding:32px 20px;max-width:560px;margin:auto}h1{font-size:24px}</style></head><body><h1>' + title + '</h1><p>' + text + '</p></body></html>';
}
function stav() {
  const mem = process.memoryUsage().rss;
  return { srv: true, ready: S.ready, at: S.L ? S.L.at || 0 : 0, tick: S.px ? S.px.at : 0, now: NOW(), px: S.px, start: S.start, rev: S.rev, src: S.L ? S.L.src : {}, errs: S.L ? S.L.errs : {}, active: S.st ? S.st.active || null : null, fail: S.st ? S.st.fail || null : null, mem: Math.round(mem / 1048576), every: EVERY / 1000 };
}
function klines(q) { // the page reads the very same candles as the model on the server
  const d = S.data[q.get('interval')], k = /^SOL/.test(q.get('symbol') || '') ? 'sol' : 'btc', lim = Math.min(1000, Math.max(1, +q.get('limit') || 500)), end = +q.get('endTime') || Infinity;
  if (!d) return null;
  const s = d[k], dt = IV_MS[q.get('interval')], f = d.forming[k], rows = [], n = s.t.length, last = s.t[n - 1];
  if (f && f.t === last + dt && f.t <= end) rows.push([f.t, String(f.o), String(f.h), String(f.l), String(f.c), String(f.v), f.t + dt - 1, '0', 0, 'NaN', '0', '0']);
  for (let i = n - 1; i >= 0 && rows.length < lim; i--) if (s.t[i] <= end) rows.push([s.t[i], String(s.o[i]), String(s.h[i]), String(s.l[i]), String(s.c[i]), String(s.v[i]), s.t[i] + dt - 1, '0', 0, String(s.tb[i]), '0', '0']);
  return rows.reverse();
}
function diag() {
  const s = stav(), hide = x => { let t = String(x); if (KEY) t = t.split(KEY).join('***'); if (TOPIC) t = t.split(TOPIC).join('***'); return t; };
  return hide(['SOL server · diagnostika ' + new Date(NOW()).toISOString(), 'verzia ' + (S.rev.id || '?') + ' · beží ' + Math.round((NOW() - S.start) / 60000) + ' min · pamäť ' + s.mem + ' MB · node ' + process.version,
    'cena ' + JSON.stringify(S.px), 'zdroje ' + JSON.stringify(s.src) + ' · chyby ' + JSON.stringify(s.errs) + ' · výpadok ' + JSON.stringify(s.fail),
    'grafy ' + NASTAVENIA.intervaly.map(iv => { const l = S.L.iv[iv] && S.L.iv[iv].last; return iv + ': ' + (l ? l.side + ' ' + l.p + ' v' + l.ver + ' ' + new Date(l.t).toISOString().slice(5, 16) + ' n' + l.n : '–'); }).join(' | '),
    '--- posledné záznamy'].concat(LOGS.slice(-60)).join('\n'));
}
const ACTIONS = { ucenie: 1, vypnut: 1, porovnat: 1, prepocet: 1, test: 1 };
async function action(b) {
  const a = String(b && b.a || ''), iv = NASTAVENIA.intervaly.indexOf(b && b.iv) >= 0 ? b.iv : NASTAVENIA.notifikacie;
  if (!ACTIONS[a]) return { ok: false, title: 'Neznáma akcia', message: '' };
  if (!S.ready) return { ok: false, title: 'Server ešte štartuje', message: 'Skús to o minútu.' };
  if (a === 'test') { const ok = await ntfy({ title: 'SOL server: skúšobná správa ✓', message: summary(), priority: 3, tags: ['bell'] }); return ok ? { ok: true, title: 'Skúšobná správa odišla', message: 'O chvíľu ti príde do appky ntfy.' } : { ok: false, title: 'Správa neodišla', message: 'Server sa nedostal k ntfy alebo nemá nastavený kanál.' }; }
  log('akcia zo stránky:', a, iv);
  return enqueue(() => refresh(iv, a));
}
function serve(req, res) {
  let u; try { u = new URL(req.url, 'http://x'); } catch (e) { return reply(req, res, 400, 'zlá adresa', 'text/plain'); }
  const p = u.pathname, ck = /(?:^|;\s*)solk=([^;]+)/.exec(req.headers.cookie || ''), k = u.searchParams.get('k'), ok = keyOk(k) || keyOk(ck && ck[1]) || keyOk(req.headers['x-sol-key']);
  if (p === '/zdravie') { const alive = NOW() - S.beat < 300000; return reply(req, res, alive ? 200 : 503, (alive ? (S.ready ? 'ok ' : 'start ') : 'stoji ') + S.rev.id, 'text/plain'); }   // read by update.sh
  if (!ok) return reply(req, res, 403, plainPage('Sem patrí tajný odkaz', 'Otvor appku <b>ntfy</b> v mobile a ťukni na správu od servera. Tým sa otvorí tvoja appka.'), TYPES['.html']);
  const ex = k && KEY ? { 'Set-Cookie': 'solk=' + KEY + '; Path=/; Max-Age=31536000; HttpOnly; SameSite=Lax' } : {};
  if (req.method === 'POST' && p === '/api/akcia') {
    const o = req.headers.origin; if (o && o.replace(/^https?:\/\//, '') !== req.headers.host) return reply(req, res, 403, { ok: false, title: 'Zlý pôvod', message: '' });
    let s = ''; req.on('data', c => { s += c; if (s.length > 2000) req.destroy(); });
    req.on('end', () => { let b = {}; try { b = JSON.parse(s || '{}'); } catch (e) { b = {}; } action(b).then(r => reply(req, res, 200, r), e => { log('CHYBA akcie:', e && e.stack || e); reply(req, res, 200, { ok: false, title: 'Nepodarilo sa', message: String(e && e.message || e).slice(0, 200) }); }); });
    return;
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') return reply(req, res, 405, 'nie', 'text/plain');
  if (p === '/api/stav') return reply(req, res, 200, stav());
  if (p === '/api/diag') return reply(req, res, 200, diag(), 'text/plain; charset=utf-8');
  if (p === '/api/v3/klines') { const r = klines(u.searchParams); return r ? reply(req, res, 200, r) : reply(req, res, 404, []); }
  if (p === '/data/learn.json') return S.ready ? reply(req, res, 200, Object.assign({}, S.L, { srv: { start: S.start, rev: S.rev, every: EVERY / 1000 } })) : reply(req, res, 503, {});
  if (p === '/data/state.json') return reply(req, res, 200, S.st || {});
  const m = /^\/data\/c-(5m|15m|1h|4h)\.json$/.exec(p); if (m) return S.data[m[1]] ? reply(req, res, 200, pack(S.data[m[1]])) : reply(req, res, 404, {});
  if (p === '/manifest.webmanifest') return reply(req, res, 200, { name: 'SOL predikcia', short_name: 'SOL predikcia', start_url: './' + (KEY ? '?k=' + KEY : ''), display: 'standalone', background_color: '#0b1020', theme_color: '#0b1020', icons: [{ src: 'icon.png', sizes: '180x180', type: 'image/png' }] }, TYPES['.webmanifest']);
  const f = { '/': 'index.html', '/index.html': 'index.html', '/app.js': 'app.js', '/engine.js': 'engine.js', '/icon.png': 'icon.png', '/apple-touch-icon.png': 'icon.png' }[p];
  if (!f) return reply(req, res, 404, 'nič tu nie je', 'text/plain');
  if (f === 'index.html' && !S.ready) return reply(req, res, 200, plainPage('Server štartuje…', 'Sťahujem sviečky a počítam model. Stránka sa sama obnoví.' + (S.bootErr ? ' Burzy zatiaľ neodpovedajú, skúšam to ďalej.' : ''), true), TYPES['.html'], ex);
  let b; try { b = fs.readFileSync(path.join(__dirname, f)); } catch (e) { return reply(req, res, 404, 'chýba ' + f, 'text/plain'); }
  if (f === 'index.html') b = b.toString('utf8').replace('href="manifest.webmanifest"', 'href="manifest.webmanifest' + (KEY ? '?k=' + KEY : '') + '"').replace(/(src=")(engine|app)\.js"/g, '$1$2.js?v=' + (S.rev.id || S.start) + '"');
  return reply(req, res, 200, b, TYPES[path.extname(f)], ex);
}

// ---- self-test before an update goes live: the engine computes, the page and its scripts are whole
function selftest() {
  const d = SE.genSynthetic({ n: 1500, interval: '15m', seed: 5, endTime: Date.UTC(2026, 10, 20) }), ctx = SE.prepare(d.sol, d.btc, { interval: '15m', H: 24 });
  const res = SE.run(null, null, { ctx, cfg: SE.DEFAULT_CFG, M: 200, seed: 1 }), dec = SE.decide(res, { theta: THETA, fee: FEE });
  if (!(dec.p > 0 && dec.p < 1) || !(res.fc.bands.p90[23] > res.fc.bands.p10[23])) throw new Error('model počíta nezmysly');
  const h = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8'), a = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
  if (!/id="answer"/.test(h) || !/src="app\.js"/.test(h) || !/src="engine\.js"/.test(h)) throw new Error('index.html nie je celý');
  new Function(a);
  console.log('selftest ok · p', dec.p.toFixed(3));
}

if (SELFTEST) { try { selftest(); } catch (e) { console.error('selftest CHYBA:', e && e.stack || e); process.exit(1); } } else {
  process.on('unhandledRejection', e => log('CHYBA (nezachytená):', e && e.stack || e));
  process.on('uncaughtException', e => { log('CHYBA, reštartujem sa:', e && e.stack || e); if (S.L) save(); process.exit(1); });
  ['SIGTERM', 'SIGINT'].forEach(s => process.on(s, () => { S.stop = true; if (S.L && S.L.at) save(); process.exit(0); }));
  if (!KEY) log('POZOR: SOL_KEY nie je nastavený, stránku uvidí každý, kto pozná adresu');
  http.createServer((q, r) => { try { serve(q, r); } catch (e) { log('CHYBA stránky:', e && e.stack || e); try { reply(q, r, 500, 'chyba', 'text/plain'); } catch (x) { /* already answered */ } } }).listen(PORT, () => log('stránka počúva na porte', PORT));
  boot().catch(e => { log('CHYBA štartu:', e && e.stack || e); process.exit(1); });
}
