(function () {
  'use strict';
  var SE = window.SolEngine;
  var NFETCH = 5000, POLL_MS = 15000, FEE = 0.0007, THETA = 0.05;
  var MANUAL = 'https://claude.ai/artifact/Ccsx8D677kpmtZb4Ld1x4P';
  var IVTXT = { '5m': '5 min', '15m': '15 min', '1h': '1 hod', '4h': '4 hod' };

  var state = {
    interval: '15m', H: 24, src: null, srcName: '', demo: false, inClaude: false, failMsg: '',
    sol: null, btc: null, forming: { sol: null, btc: null }, res: null, bt: null, plan: null,
    busy: false, err: null, lastTick: 0, steps: [], hover: null, seq: 0, skip: [], mode: 'browser', roundList: [],
    mvs: {}, ctx: null, tuning: null, plogs: {}, learning: null, showPat: false,
    dec: null, pos: null, posK: null, posLoaded: false, trades: [], prevSide: null, alertKey: null,
    gh: null, ghFallback: false, ghFile: 0, ghPolled: 0, ghLiveTry: 0, srvStat: null, srvDiagTxt: '', srvGot: 0, srvBusy: '', srvSrc: null
  };
  var IN_CLAUDE = !!(window.claude && typeof window.claude.use === 'function');
  // page link and phone-app flag, reported in the diagnostics
  var ART_URL = 'https://claude.ai/artifact/Anygy256N1qm7YM8GVmmTu';
  var UA = navigator.userAgent || '', IS_ANDROID = /Android/i.test(UA);
  var MOBILE_APP = /Claude\/[\d.]+/.test(UA) && /iPhone|iPad|iPod|Android/i.test(UA);

  // ---------------------------------------------------------------- helpers
  var $ = function (s) { return document.querySelector(s); };
  var NF = {};
  function nf(d) { return NF[d] || (NF[d] = new Intl.NumberFormat('sk-SK', { minimumFractionDigits: d, maximumFractionDigits: d })); }
  function pd(x) { var a = Math.abs(x); return a >= 1000 ? 0 : a >= 10 ? 2 : a >= 1 ? 3 : 4; }
  function fp(x) { return isFinite(x) ? nf(pd(x)).format(x) : '–'; }
  function pc(x, d, sign) {
    if (!isFinite(x)) return '–';
    var s = nf(d == null ? 1 : d).format(x * 100);
    if (sign !== false && x > 0) s = '+' + s;
    return s.replace('-', '−') + ' %';
  }
  function num(x, d) { return isFinite(x) ? nf(d).format(x).replace('-', '−') : '–'; }
  function cls(x) { return x > 0 ? 'pos' : x < 0 ? 'neg' : ''; }
  function p2(n) { return (n < 10 ? '0' : '') + n; }
  function hm(t) { var d = new Date(t); return p2(d.getHours()) + ':' + p2(d.getMinutes()); }
  function dhm(t) { var d = new Date(t); return d.getDate() + '.' + (d.getMonth() + 1) + '. ' + hm(t); }
  function esc(s) { return String(s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }
  function dtMs() { return SE.INTERVAL_MS[state.interval]; }
  function plural(n, one, few, many) { return n === 1 ? one : (n >= 2 && n <= 4 ? few : many); }
  function forTime(H) { // "za 6 hodín"
    var mins = H * dtMs() / 60000;
    if (mins < 60) return 'za ' + mins + ' ' + plural(mins, 'minútu', 'minúty', 'minút');
    var h = mins / 60;
    if (h < 24) return 'za ' + h + ' ' + plural(h, 'hodinu', 'hodiny', 'hodín');
    var d = h / 24;
    return 'za ' + d + ' ' + plural(d, 'deň', 'dni', 'dní');
  }
  function spanTime(H) { return forTime(H).slice(3); }
  function wait(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  function frame() { return new Promise(function (r) { requestAnimationFrame(function () { setTimeout(r, 0); }); }); }
  function lsGet(k, d) { try { var v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch (e) { return d; } }
  function lsSet(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* no storage */ } }
  function step(txt, ok) { state.steps.push({ txt: txt, ok: ok !== false }); }

  function getJSON(url, ms) {
    var ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var to = setTimeout(function () { if (ctl) ctl.abort(); }, ms || 12000);
    return fetch(url, { cache: 'no-store', signal: ctl ? ctl.signal : undefined }).then(function (r) {
      clearTimeout(to);
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    }, function (e) { clearTimeout(to); throw e; });
  }

  // ---------------------------------------------------------------- data sources
  // Each source returns candles oldest-first: {t,o,h,l,c,v,tb}; tb = taker-buy volume or NaN.
  function binanceSrc(name, host, proxy) {
    return {
      name: name, max: 1000,
      url: function (sym, iv, lim, end) {
        var q = 'symbol=' + sym + '&interval=' + iv + '&limit=' + lim + (end ? '&endTime=' + end : '');
        return proxy ? 'api/spot/klines?' + q : host + '/api/v3/klines?' + q;
      },
      parse: function (j) { return j.map(function (r) { return { t: +r[0], o: +r[1], h: +r[2], l: +r[3], c: +r[4], v: +r[5], tb: +r[9] }; }); },
      page: function (sym, iv, lim, end) { var self = this; return getJSON(self.url(sym, iv, lim, end)).then(function (j) { return self.parse(j); }); }
    };
  }
  var BYBIT_IV = { '5m': '5', '15m': '15', '1h': '60', '4h': '240' };
  var bybitSrc = {
    name: 'Bybit', max: 1000,
    page: function (sym, iv, lim, end) {
      var u = 'https://api.bybit.com/v5/market/kline?category=spot&symbol=' + sym + '&interval=' + BYBIT_IV[iv] + '&limit=' + lim + (end ? '&end=' + end : '');
      return getJSON(u).then(function (j) {
        if (!j || !j.result || !Array.isArray(j.result.list)) throw new Error('Bybit: zlá odpoveď');
        return j.result.list.map(function (r) { return { t: +r[0], o: +r[1], h: +r[2], l: +r[3], c: +r[4], v: +r[5], tb: NaN }; }).reverse();
      });
    }
  };
  var CB_GRAN = { '5m': 300, '15m': 900, '1h': 3600, '4h': 3600 };
  var CB_PROD = { SOLUSDT: 'SOL-USD', BTCUSDT: 'BTC-USD' };
  var coinbaseSrc = {
    name: 'Coinbase', max: 300,
    page: function (sym, iv, lim, end) {
      var g = CB_GRAN[iv], e = end ? end + 1 : Date.now(), s = e - lim * g * 1000;
      var u = 'https://api.exchange.coinbase.com/products/' + CB_PROD[sym] + '/candles?granularity=' + g + '&start=' + new Date(s).toISOString() + '&end=' + new Date(e).toISOString();
      return getJSON(u).then(function (j) {
        if (!Array.isArray(j)) throw new Error('Coinbase: zlá odpoveď');
        return j.map(function (r) { return { t: r[0] * 1000, o: +r[3], h: +r[2], l: +r[1], c: +r[4], v: +r[5], tb: NaN }; }).sort(function (a, b) { return a.t - b.t; });
      });
    }
  };
  var DIRECT = [binanceSrc('Binance', 'https://data-api.binance.vision'), binanceSrc('Binance', 'https://api.binance.com'), bybitSrc, coinbaseSrc];

  function aggregate4h(rows) { // Coinbase has no 4h candles: build them from 1h, aligned to UTC 00/04/08…
    var out = [], cur = null;
    rows.forEach(function (r) {
      var b = Math.floor(r.t / 14400000) * 14400000;
      if (!cur || cur.t !== b) { cur = { t: b, o: r.o, h: r.h, l: r.l, c: r.c, v: r.v, tb: NaN }; out.push(cur); }
      else { cur.h = Math.max(cur.h, r.h); cur.l = Math.min(cur.l, r.l); cur.c = r.c; cur.v += r.v; }
    });
    return out;
  }

  async function history(src, sym, iv, total) {
    var cb = src === coinbaseSrc, need = cb ? Math.min(total, 3000) * (iv === '4h' ? 4 : 1) : total;
    var fetchIv = cb && iv === '4h' ? '1h' : iv, rows = [], end = null, guard = 0;
    while (rows.length < need && guard++ < 40) {
      var lim = Math.min(src.max, need - rows.length);
      var part = await src.page(sym, fetchIv, lim, end);
      part = part.filter(function (r) { return !rows.length || r.t < rows[0].t; });
      if (!part.length) break;
      rows = part.concat(rows);
      end = rows[0].t - 1;
      if (part.length < lim * 0.5) break;
      if (cb) await wait(120);
    }
    return cb && iv === '4h' ? aggregate4h(rows) : rows;
  }

  function toSeries(rows) {
    var dt = dtMs(), s = { t: [], o: [], h: [], l: [], c: [], v: [], tb: [] }, seen = new Set(), forming = null, now = Date.now();
    rows.sort(function (a, b) { return a.t - b.t; }).forEach(function (r) {
      if (seen.has(r.t) || !(r.c > 0)) return;
      seen.add(r.t);
      if (r.t + dt > now + 1000) { forming = r; return; }
      ['t', 'o', 'h', 'l', 'c', 'v', 'tb'].forEach(function (k) { s[k].push(r[k]); });
    });
    return { s: s, forming: forming };
  }

  async function pickSource() {
    if (isSrv()) {
      if (!state.srvSrc) state.srvSrc = binanceSrc('Server · ' + ((state.gh.learn.src || {})[state.interval] || 'burza'), '');
      if (state.skip.indexOf(state.srvSrc) < 0) {
        try { var t0 = await state.srvSrc.page('SOLUSDT', state.interval, 2, null); if (t0.length && t0[t0.length - 1].c > 0) return state.srvSrc; } catch (e) { /* the server has no candles: ask the exchanges directly */ }
      }
    } else if (!state.gh) {
      try {
        var j = await getJSON('api/health', 2500);
        if (j && j.app === 'sol-forecast') return binanceSrc(j.demo ? 'Lokálny server (demo)' : 'Binance (lokálny server)', '', true);
      } catch (e) { /* not our server */ }
    }
    for (var i = 0; i < DIRECT.length; i++) {
      if (state.skip.indexOf(DIRECT[i]) >= 0) continue;
      try {
        var t = await DIRECT[i].page('SOLUSDT', state.interval, 2, null);
        if (t.length && t[t.length - 1].c > 0) return DIRECT[i];
      } catch (e) { /* blocked or offline: next */ }
    }
    return null;
  }


  // ---------------------------------------------------------------- memory: db inside Claude, localStorage elsewhere
  var store = { db: null, chain: {} };
  function mcpWait(p, ms) {
    return withTimeout(p, ms).catch(function (e) {
      if (e instanceof Error && e.message === 'timeout') throw { code: 'timeout', message: 'Crypto.com neodpovedal do ' + Math.round(ms / 1000) + ' s', retryable: true };
      throw e;
    });
  }
  function withTimeout(p, ms) { return Promise.race([p, new Promise(function (_, rej) { setTimeout(function () { rej(new Error('timeout')); }, ms); })]); }
  async function memGet(key) {
    if (store.db) {
      try { var snap = await withTimeout(store.db.doc('mem/' + key).get(), 10000); return snap && snap.exists ? JSON.parse(JSON.stringify(snap.data())) : null; } catch (e) { /* fall back */ }
    }
    return lsGet('solp.mem.' + key, null);
  }
  function memPut(key, data) { // one write at a time per document
    var prev = store.chain[key] || Promise.resolve();
    store.chain[key] = prev.then(async function () {
      if (store.db) { try { await store.db.doc('mem/' + key).set(data); return; } catch (e) { /* fall back */ } }
      lsSet('solp.mem.' + key, data);
    });
    return store.chain[key];
  }
  async function loadRounds() {
    if (state.gh) { state.roundList = ghRounds(); return; }
    var m = await memGet('rounds');
    state.roundList = m && Array.isArray(m.list) ? m.list.slice() : lsGet('solp.rounds', []);
  }
  function saveRounds() { if (!state.gh) memPut('rounds', { list: state.roundList.slice(-400) }); }

  // ---------------------------------------------------------------- GitHub: the app also runs there every ~5 minutes
  // The page on GitHub Pages reads what the GitHub run learned (model versions, pattern journal, forecast log, signals)
  // and keeps computing live in the browser while it is open.
  function ghRounds() {
    var out = [], iv = state.gh ? state.gh.learn.iv : {};
    Object.keys(iv || {}).forEach(function (k) { (iv[k].rounds || []).forEach(function (x) { out.push(x); }); });
    return out;
  }
  function ghApply(j, s) {
    var first = !state.gh;
    state.gh = { learn: j, st: s || {}, at: j.at || 0, got: Date.now() };
    Object.keys(j.iv || {}).forEach(function (k) {
      var lv = j.iv[k];
      if (lv.mv && lv.mv.cfg) state.mvs[k] = lv.mv;
      if (lv.plog && Array.isArray(lv.plog.reports)) { if (!Array.isArray(lv.plog.learn)) lv.plog.learn = []; state.plogs[k] = lv.plog; }
    });
    state.roundList = ghRounds();
    return first;
  }
  async function ghBoot() {
    var j = null, s = null;
    try { j = await getJSON('data/learn.json?t=' + Date.now(), 8000); } catch (e) { j = null; }
    if (!j || j.v !== 8 || !j.iv) return;
    try { s = await getJSON('data/state.json?t=' + Date.now(), 8000); } catch (e) { s = null; }
    ghApply(j, s);
    if (isSrv()) { step('Server · učenie a signály z ' + dhm(j.at)); srvPing(); setInterval(ghRefresh, 15000); return; }
    step('GitHub · učenie a signály z behu ' + dhm(j.at));
    setInterval(ghRefresh, 120000);
  }
  // ---- own server: the page is served by the program that runs nonstop, so its buttons work right here
  function isSrv() { return !!(state.gh && state.gh.learn && state.gh.learn.srv); }
  function W(srv, gh) { return isSrv() ? srv : gh; }
  async function srvPing() {
    try { state.srvStat = await getJSON('api/stav?t=' + Date.now(), 8000); state.srvGot = Date.now(); } catch (e) { /* the card shows how old the last answer is */ }
    renderGh(); renderNotice();
    fetch('api/diag', { credentials: 'same-origin', cache: 'no-store' }).then(function (r) { return r.ok ? r.text() : ''; }).then(function (t) { if (t) state.srvDiagTxt = t; }, function () { /* next ping */ });
    return state.srvStat;
  }
  async function srvAct(a) {
    if (state.srvBusy) return;
    state.srvBusy = a; renderGh(); if (state.res) { renderVersions(); renderPatterns(); }
    var r = null;
    try {
      var q = await fetch('api/akcia', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ a: a, iv: state.interval }), credentials: 'same-origin' });
      r = await q.json();
    } catch (e) { r = { ok: false, title: 'Server neodpovedal', message: 'Skús to o chvíľu znova.' }; }
    state.srvBusy = '';
    srvToast(r.ok ? 'ok' : 'bad', String(r.title || ''), String(r.message || ''));
    await ghRefresh(true);
    renderGh(); if (state.res) { renderVersions(); renderPatterns(); }
  }
  function srvToast(kind, title, text) {
    var el = document.getElementById('toast');
    if (!el) return;
    el.className = 'toast ' + (kind === 'ok' ? 'good' : 'bad'); el.innerHTML = '<b>' + esc(title) + '</b><span>' + esc(text) + '</span>'; el.hidden = false;
    clearTimeout(srvToast.t); srvToast.t = setTimeout(function () { el.hidden = true; }, 12000);
  }
  // the text is fetched ahead of the tap: iPhone lets a page copy only straight inside the tap itself
  function srvDiag() {
    var t = state.srvDiagTxt, out = document.getElementById('srv-diag');
    function done() { srvToast('ok', 'Skopírované', 'Vlož to Claudovi do chatu.'); }
    function show() {
      if (!out) return;
      out.textContent = t; out.style.display = 'block';
      try { var rg = document.createRange(); rg.selectNodeContents(out); var se = window.getSelection(); se.removeAllRanges(); se.addRange(rg); } catch (e) { /* the text is there to select by hand */ }
      srvToast('ok', 'Text je označený', 'Podrž na ňom prst, ťukni Kopírovať a pošli ho Claudovi.');
    }
    if (!t) { srvPing(); srvToast('bad', 'Ešte sa načítava', 'Skús to o chvíľu znova.'); return; }
    if (window.isSecureContext && navigator.clipboard && navigator.clipboard.writeText) { navigator.clipboard.writeText(t).then(done, show); return; }
    var ta = document.createElement('textarea'), ok = false;
    ta.value = t; ta.style.cssText = 'position:fixed;left:0;top:0;width:1px;height:1px;opacity:0;font-size:16px'; document.body.appendChild(ta);
    try { ta.focus({ preventScroll: true }); ta.setSelectionRange(0, t.length); ok = document.execCommand('copy'); } catch (e) { ok = false; }
    ta.remove();
    if (ok) done(); else show();
  }
  function srvBtn(a, id, label, pri) {
    var r = state.res, dis = state.srvBusy || !r || (a !== 'test' && r.model.lite);
    return '<button type="button" class="btn' + (pri ? ' pri' : '') + '" id="' + id + '"' + (dis ? ' disabled' : '') + '>' + (state.srvBusy === a ? 'Pracujem…' : esc(label)) + '</button>';
  }
  function srvBind(id, a) { var b = document.getElementById(id); if (b) b.addEventListener('click', function () { srvAct(a); }); }
  async function ghRefresh(force) {
    if (!state.gh || document.hidden) return;
    var j = null, s = null;
    if (isSrv()) { var z = await srvPing(); if (!z || !z.ready || (force !== true && (z.at || 0) <= state.gh.at)) return; }
    try { j = await getJSON('data/learn.json?t=' + Date.now(), 8000); } catch (e) { return; }
    if (!j || j.v !== 8 || !j.iv || (j.at || 0) <= state.gh.at) return;
    try { s = await getJSON('data/state.json?t=' + Date.now(), 8000); } catch (e) { s = state.gh.st; }
    var iv = state.interval, before = state.mvs[iv] ? JSON.stringify(state.mvs[iv].cfg) : '';
    ghApply(j, s);
    var after = state.mvs[iv] ? JSON.stringify(state.mvs[iv].cfg) : '';
    if (state.res && !state.busy && before !== after) { step(W('Server', 'GitHub') + ' zmenil model · prepočet'); setBusy(true); compute(); }
    else if (state.res) render();
    else renderGh();
  }
  // candles the GitHub run saved: used when the page cannot reach any exchange itself
  async function ghCandles() {
    var c = null;
    try { c = await getJSON('data/c-' + state.interval + '.json?t=' + Date.now(), 20000); } catch (e) { c = null; }
    if (!c || !c.sol || !Array.isArray(c.sol.t) || c.sol.t.length < 40 || c.iv !== state.interval) return false;
    var f = function (s) { var o = {}; ['t', 'o', 'h', 'l', 'c', 'v', 'tb'].forEach(function (k) { o[k] = (s[k] || []).map(function (x) { return x == null ? NaN : x; }); }); return o; };
    state.sol = f(c.sol); state.btc = f(c.btc);
    state.forming = { sol: c.forming && c.forming.sol || null, btc: c.forming && c.forming.btc || null };
    state.ghFile = c.at || 0; state.ghPolled = Date.now(); state.srcName = W('Server', 'GitHub') + ' · ' + c.src; state.lastTick = c.at || Date.now();
    step('$ ' + W('Server', 'GitHub') + ' · ' + c.src + ' ' + state.interval + ' · ' + c.sol.t.length + ' sviečok · uložené ' + hm(c.at));
    return true;
  }
  async function ghPoll() {
    var now = Date.now();
    if (now - state.ghLiveTry > 300000) { // the exchanges may answer again: then go live
      state.ghLiveTry = now;
      var src = null;
      try { src = await pickSource(); } catch (e) { src = null; }
      if (src) { state.src = src; state.ghFallback = false; step('burza znova odpovedá · naživo'); loadAll(); return; }
    }
    if (now - state.ghPolled < 60000) return;
    state.ghPolled = now;
    var c = null;
    try { c = await getJSON('data/c-' + state.interval + '.json?t=' + now, 20000); } catch (e) { return; }
    if (!c || !c.sol || c.iv !== state.interval || (c.at || 0) <= state.ghFile) return;
    var lt = state.sol.t[state.sol.t.length - 1], nt = c.sol.t[c.sol.t.length - 1];
    if (nt !== lt) { await ghCandles(); step('nová sviečka ' + W('zo servera', 'z GitHubu') + ' · prepočet'); setBusy(true); await compute(); }
    else { state.ghFile = c.at; state.forming = { sol: c.forming && c.forming.sol || null, btc: c.forming && c.forming.btc || null }; state.lastTick = c.at; renderBar(); drawChart(); renderGh(); }
  }
  function ghActionsUrl() {
    var r = state.gh && state.gh.learn.repo;
    return r ? 'https://github.com/' + r + '/actions/workflows/sol.yml' : 'https://github.com';
  }
  function ghRunBtn(label) { return '<a class="btn pri" href="' + ghActionsUrl() + '" target="_blank" rel="noopener">' + esc(label) + '</a>'; }
  function ghHowTo(what) {
    return '<p class="sub" style="margin:6px 0">Na GitHube ťukni <b>Run workflow</b>, v poli <b>Čo urobiť</b> vyber „' + esc(what) + '“, v poli <b>Časový úsek</b> „' + esc(IVTXT[state.interval]) + '“ a potvrď <b>Run workflow</b>. Výsledok sa tu ukáže o pár minút a príde aj notifikácia.</p>';
  }

  // candles kept by the app itself (Crypto.com hands out only the latest ~50 per call)
  var MEM_MAX = 3000;
  function memKey(sym) { return 'c-' + state.interval + '-' + sym; }
  function memEmpty() { return { t: [], o: [], h: [], l: [], c: [], v: [] }; }
  function sig(x, d) { return isFinite(x) ? Number(Number(x).toPrecision(d)) : 0; }
  function mergeRows(m, rows) {
    if (!rows.length) return 0;
    var map = new Map(), added = 0, i;
    for (i = 0; i < m.t.length; i++) map.set(m.t[i], [m.o[i], m.h[i], m.l[i], m.c[i], m.v[i]]);
    rows.forEach(function (r) { if (!map.has(r.t)) added++; map.set(r.t, [sig(r.o, 8), sig(r.h, 8), sig(r.l, 8), sig(r.c, 8), sig(r.v, 6)]); });
    var ts = Array.from(map.keys()).sort(function (a, b) { return a - b; }).slice(-MEM_MAX), out = memEmpty();
    ts.forEach(function (t) { var x = map.get(t); out.t.push(t); out.o.push(x[0]); out.h.push(x[1]); out.l.push(x[2]); out.c.push(x[3]); out.v.push(x[4]); });
    Object.keys(out).forEach(function (k) { m[k] = out[k]; });
    return added;
  }
  // All saved candles are used. Where the app was closed for a while there is a gap; earlier segments are
  // rescaled so the price runs on without a jump there, so the gap is simply not learned from.
  function seriesFromMem() {
    var dt = dtMs(), a = cdc.mem.SOLUSDT, b = cdc.mem.BTCUSDT, ib = new Map(), i;
    for (i = 0; i < b.t.length; i++) ib.set(b.t[i], i);
    var ts = [], ia = [], ibx = [];
    for (i = 0; i < a.t.length; i++) { var j = ib.get(a.t[i]); if (j !== undefined) { ts.push(a.t[i]); ia.push(i); ibx.push(j); } }
    var gaps = [];
    for (i = 1; i < ts.length; i++) if (ts[i] - ts[i - 1] !== dt) gaps.push(ts[i]);
    function build(m, idx) {
      var n = idx.length, f = new Float64Array(n), k = 1, q;
      for (q = n - 1; q >= 0; q--) {
        f[q] = k;
        if (q > 0 && ts[q] - ts[q - 1] !== dt) { var pc0 = m.c[idx[q - 1]], o1 = m.o[idx[q]]; if (pc0 > 0 && o1 > 0) k *= o1 / pc0; }
      }
      var o = { t: [], o: [], h: [], l: [], c: [], v: [], tb: [] };
      for (q = 0; q < n; q++) { var x = idx[q]; o.t.push(ts[q]); o.o.push(m.o[x] * f[q]); o.h.push(m.h[x] * f[q]); o.l.push(m.l[x] * f[q]); o.c.push(m.c[x] * f[q]); o.v.push(m.v[x]); o.tb.push(NaN); }
      return o;
    }
    return { sol: build(a, ia), btc: build(b, ibx), gaps: gaps };
  }

  // tolerant reader for whatever shape the connector returns: [{o,h,l,c,v,t}], [[t,o,h,l,c,v]], nested in data/result
  function numv(v) { var n = typeof v === 'string' ? parseFloat(v) : v; return typeof n === 'number' && isFinite(n) ? n : NaN; }
  function tval(v) {
    if (typeof v === 'number') return v < 1e11 ? v * 1000 : v;
    if (typeof v === 'string') { if (/^\d+(\.\d+)?$/.test(v)) { var n = +v; return n < 1e11 ? n * 1000 : n; } var d = Date.parse(v); return isFinite(d) ? d : NaN; }
    return NaN;
  }
  function candleObj(o) {
    function g(ks) { for (var i = 0; i < ks.length; i++) if (o[ks[i]] !== undefined && o[ks[i]] !== null) return o[ks[i]]; }
    var t = tval(g(['t', 'ts', 'time', 'timestamp', 'open_time', 'openTime', 'start', 'startTime', 'start_time', 'date']));
    var O = numv(g(['o', 'open'])), Hh = numv(g(['h', 'high'])), Lw = numv(g(['l', 'low'])), C = numv(g(['c', 'close'])), V = numv(g(['v', 'volume', 'vol', 'qty']));
    if (!(t > 0 && O > 0 && Hh > 0 && Lw > 0 && C > 0)) return null;
    return { t: t, o: O, h: Hh, l: Lw, c: C, v: isFinite(V) ? V : 0, tb: NaN };
  }
  function candleArr(a) {
    if (a.length < 5) return null;
    var t = tval(a[0]), O = numv(a[1]), Hh = numv(a[2]), Lw = numv(a[3]), C = numv(a[4]);
    if (!(t > 0 && O > 0 && Hh > 0 && Lw > 0 && C > 0)) return null;
    return { t: t, o: O, h: Hh, l: Lw, c: C, v: numv(a[5]) || 0, tb: NaN };
  }
  function parseCandles(p) {
    if (typeof p === 'string') {
      try { p = JSON.parse(p); } catch (e) { var m = p.match(/[\[{][\s\S]*[\]}]/); if (!m) return []; try { p = JSON.parse(m[0]); } catch (e2) { return []; } }
    }
    var best = [];
    (function walk(x, depth) {
      if (!x || typeof x !== 'object' || depth > 7) return;
      if (Array.isArray(x)) {
        if (x.length && x[0] && typeof x[0] === 'object') {
          var c = (Array.isArray(x[0]) ? x.map(candleArr) : x.map(candleObj)).filter(Boolean);
          if (c.length > best.length) best = c;
        }
        x.forEach(function (y) { walk(y, depth + 1); });
      } else Object.keys(x).forEach(function (k) { walk(x[k], depth + 1); });
    })(p, 0);
    var seen = new Set();
    return best.filter(function (r) { if (seen.has(r.t)) return false; seen.add(r.t); return true; }).sort(function (a, b) { return a.t - b.t; });
  }

  var CDC = 'Crypto.com', CDC_TOOLS = ['get_candlestick', 'Get_candlestick'];
  var CDC_INST = [{ SOLUSDT: 'SOL_USDT', BTCUSDT: 'BTC_USDT' }, { SOLUSDT: 'SOL_USD', BTCUSDT: 'BTC_USD' }];
  var CDC_TF = { '5m': ['5m', 'M5'], '15m': ['15m', 'M15'], '1h': ['1h', 'H1'], '4h': ['4h', 'H4'] };
  var cdc = {
    mcp: null, tool: null, instKey: 'instrument_name', tfKey: 'timeframe', countKey: null, countMax: 50, endKey: null, endSec: false,
    tfEnum: null, instSet: 0, tfAlt: 0, schemaDone: false, status: 'init', err: null, liveErr: null, retried: false,
    unsub: [], timer: null, mem: { SOLUSDT: null, BTCUSDT: null }, backfill: null
  };
  function cdcTf(iv) {
    var opts = CDC_TF[iv];
    if (cdc.tfEnum) for (var i = 0; i < opts.length; i++) if (cdc.tfEnum.indexOf(opts[i]) >= 0) return opts[i];
    return opts[cdc.tfAlt] || opts[0];
  }
  function cdcInput(sym, iv, extra) {
    var o = {};
    o[cdc.instKey] = CDC_INST[cdc.instSet][sym];
    o[cdc.tfKey] = cdcTf(iv);
    if (cdc.countKey) o[cdc.countKey] = cdc.countMax;
    if (extra) Object.keys(extra).forEach(function (k) { o[k] = extra[k]; });
    return o;
  }
  // errors that only say "no tool by this name" – a different spelling may still work
  function nameErr(e) {
    var c = e && e.code;
    return c === 'not_in_manifest' || c === 'tool_not_found' || c === 'unknown_tool' || (c === 'tool_error' && /unknown tool|not found|no such tool/i.test(String(e.message || '')));
  }
  async function cdcCall(sym, iv, extra) {
    var names = cdc.tool ? [cdc.tool] : CDC_TOOLS, errs = [];
    for (var i = 0; i < names.length; i++) {
      try {
        var res = await mcpWait(cdc.mcp.callTool(CDC, names[i], cdcInput(sym, iv, extra), { cache: false }), 30000);
        cdc.tool = names[i]; cdc.errs = null;
        return parseCandles(res && res.payload !== undefined ? res.payload : res);
      } catch (e) {
        errs.push({ tool: names[i], code: e && e.code, message: e && String(e.message || '').slice(0, 200) });
        cdc.errs = errs;
        // until one spelling has worked, try the other spelling unless the error is about access, not the name
        var fatal = e && ['timeout', 'server_not_connected', 'needs_reauth', 'approval_required', 'consent_required', 'blocked_by_policy', 'not_granted', 'capability_disabled', 'capability_removed', 'selection_required', 'user_changed'].indexOf(e.code) >= 0;
        if (!fatal && !cdc.tool && i < names.length - 1) { errs[errs.length - 1].e = e; continue; }
        // report the real reason, not "no such name" from the second spelling
        if (nameErr(e)) for (var k = 0; k < errs.length; k++) if (errs[k].e && !nameErr(errs[k].e)) throw errs[k].e;
        throw e;
      }
    }
  }
  async function cdcFetch(sym, iv, extra) {
    for (var attempt = 0; attempt < 3; attempt++) {
      try {
        var rows = await cdcCall(sym, iv, extra);
        if (rows.length) return rows;
        throw { code: 'empty', message: 'Crypto.com vrátil odpoveď bez sviečok' };
      } catch (e) {
        if (!(e && (e.code === 'tool_error' || e.code === 'empty'))) throw e;
        if (attempt === 0 && !cdc.tfEnum) { cdc.tfAlt = 1; continue; }
        if (attempt <= 1 && cdc.instSet === 0) { cdc.instSet = 1; cdc.tfAlt = 0; continue; }
        throw e;
      }
    }
  }
  async function cdcSchema() {
    cdc.schemaDone = true;
    try {
      var d = await mcpWait(cdc.mcp.describeTool(CDC, cdc.tool || CDC_TOOLS[0]), 15000);
      var props = (d && d.inputSchema && d.inputSchema.properties) || {}, keys = Object.keys(props);
      var find = function (re) { for (var i = 0; i < keys.length; i++) if (re.test(keys[i])) return keys[i]; return null; };
      cdc.instKey = find(/instrument|symbol|pair/i) || cdc.instKey;
      cdc.tfKey = find(/time.?frame|interval|resolution|period|granularity/i) || cdc.tfKey;
      cdc.countKey = find(/^(count|limit|size)$/i);
      if (cdc.countKey) { var mx = props[cdc.countKey].maximum; cdc.countMax = isFinite(mx) ? Math.min(mx, 1000) : 50; }
      cdc.endKey = find(/^end|before|until|^to$/i);
      if (cdc.endKey) { var ds = String(props[cdc.endKey].description || ''); cdc.endSec = /second/i.test(ds) && !/milli|ms\b/i.test(ds); }
      var en = props[cdc.tfKey] && props[cdc.tfKey].enum;
      if (Array.isArray(en)) cdc.tfEnum = en;
      step('schéma Crypto.com: ' + [cdc.instKey, cdc.tfKey, cdc.countKey, cdc.endKey].filter(Boolean).join(', '));
    } catch (e) { /* no schema available: keep defaults */ }
  }
  function ingest(sym, rows) {
    var dt = dtMs(), now = Date.now(), closed = [], forming = null;
    rows.forEach(function (r) { if (r.t + dt > now + 1000) forming = r; else closed.push(r); });
    var added = mergeRows(cdc.mem[sym], closed);
    if (forming || closed.length) state.forming[sym === 'SOLUSDT' ? 'sol' : 'btc'] = forming;
    return added;
  }
  function saveMem() {
    ['SOLUSDT', 'BTCUSDT'].forEach(function (sym) {
      var m = cdc.mem[sym];
      if (m && m.t.length) memPut(memKey(sym), { t: m.t, o: m.o, h: m.h, l: m.l, c: m.c, v: m.v, iv: state.interval });
    });
  }
  async function computeFromMem() {
    var x = seriesFromMem();
    state.sol = x.sol; state.btc = x.btc; state.gaps = x.gaps;
    if (cdc.status === 'live') state.lastTick = Date.now();
    if (state.sol.t.length < 40 || state.btc.t.length < 40) {
      state.res = null; state.err = { message: 'Zbieram prvé sviečky z Crypto.com (' + state.sol.t.length + ' / 40)…' };
      setBusy(false); render(); return;
    }
    await compute();
  }
  async function cdcBackfill(seq) {
    var target = 1200;
    try {
      for (var si = 0; si < 2; si++) {
        var sym = si ? 'BTCUSDT' : 'SOLUSDT', m = cdc.mem[sym], guard = 0;
        while (cdc.endKey && m.t.length && m.t.length < target && guard++ < 40) {
          if (seq !== state.seq) return;
          var oldest = m.t[0], extra = {};
          extra[cdc.endKey] = cdc.endSec ? Math.floor((oldest - 1) / 1000) : oldest - 1;
          var older = (await cdcCall(sym, state.interval, extra)).filter(function (r) { return r.t < oldest; });
          if (!older.length) { if (guard === 1) cdc.endKey = null; break; }
          mergeRows(m, older);
          cdc.backfill = { sym: sym, n: m.t.length, target: target }; renderLearn();
        }
      }
      if (cdc.mem.SOLUSDT.t.length > 60) step('história doplnená cez Crypto.com · ' + cdc.mem.SOLUSDT.t.length + ' sviečok');
    } catch (e) { cdc.endKey = null; }
    cdc.backfill = null;
  }
  function stopWatch() {
    cdc.unsub.forEach(function (u) { try { u(); } catch (e) { /* already gone */ } });
    cdc.unsub = [];
    if (cdc.timer) { clearInterval(cdc.timer); cdc.timer = null; }
  }
  function startWatch() {
    stopWatch();
    var useTimer = typeof cdc.mcp.watchTool !== 'function';
    if (!useTimer) ['SOLUSDT', 'BTCUSDT'].forEach(function (sym) {
      try {
        cdc.unsub.push(cdc.mcp.watchTool(CDC, cdc.tool, cdcInput(sym, state.interval), function (ev) {
          if (ev.type === 'data') onLive(sym, parseCandles(ev.result && ev.result.payload !== undefined ? ev.result.payload : ev.result));
          else onLiveError(ev.error);
        }, { refetchInterval: 30000 }));
      } catch (e) { useTimer = true; }
    });
    if (useTimer) { stopWatch(); cdc.timer = setInterval(cdcPoll, 30000); }
  }
  async function cdcPoll() {
    if (state.busy || cdc.status !== 'live') return;
    try { onLive('SOLUSDT', await cdcCall('SOLUSDT', state.interval)); onLive('BTCUSDT', await cdcCall('BTCUSDT', state.interval)); }
    catch (e) { onLiveError(e); }
  }
  var liveTimer = null;
  function onLive(sym, rows) {
    if (!rows.length || !cdc.mem[sym]) return;
    var added = ingest(sym, rows);
    state.lastTick = Date.now(); cdc.liveErr = null;
    if (added) {
      clearTimeout(liveTimer);
      liveTimer = setTimeout(function () { saveMem(); step('nová sviečka · model sa učí a prepočítava'); computeFromMem(); }, 1500);
    } else { renderBar(); drawChart(); }
  }
  function onLiveError(e) {
    var c = e && e.code;
    if (c === 'bad_request' && !cdc.timer) { stopWatch(); cdc.timer = setInterval(cdcPoll, 30000); return; }
    if (c === 'needs_reauth' || c === 'server_not_connected' || c === 'not_in_manifest' || c === 'blocked_by_policy' || c === 'approval_required') { stopWatch(); cdcError(e); return; }
    cdc.liveErr = e; renderBar();
  }
  function cdcError(e) {
    var c = e && e.code;
    cdc.err = e; cdc.errAt = Date.now();
    if (cdc.mcp && typeof cdc.mcp.listTools === 'function') cdc.mcp.listTools(CDC).then(function (lt) { cdc.listed = lt; }, function (le) { cdc.listed = { error: le && (le.code || le.message) }; });
    cdc.status = (c === 'server_not_connected' || c === 'server_not_found' || c === 'selection_required') ? 'connect'
      : (c === 'approval_required' || c === 'consent_required' || c === 'not_in_manifest') ? 'approve'
      : c === 'needs_reauth' ? 'reauth'
      : (c === 'not_granted' || c === 'capability_disabled' || c === 'capability_removed') ? 'nomcp'
      : c === 'blocked_by_policy' ? 'blocked' : 'down';
    // transient trouble: keep trying once a minute while the page is open (the learning must not stall)
    // "not connected" can also be a passing fault on Claude's side, so keep trying that too
    var wait = cdc.status === 'down' ? Math.max(60000, (e && e.retryAfterMs) || 0) : cdc.status === 'connect' ? 120000 : 0;
    if (wait) { if (cdc.retryTimer) clearTimeout(cdc.retryTimer); cdc.retryTimer = setTimeout(function () { cdc.retryTimer = null; if (!document.hidden) cdcLoad(); }, wait); }
    setBusy(false);
    if (cdc.mem.SOLUSDT && cdc.mem.SOLUSDT.t.length >= 40) { state.demo = false; state.srcName = 'Crypto.com (uložené)'; computeFromMem(); }
    else fallbackDemo();
  }
  function fallbackDemo() {
    state.demo = true; state.srcName = 'ukážka';
    var d = SE.genSynthetic({ n: NFETCH, interval: state.interval, seed: 20261107, endTime: Date.now() });
    state.sol = d.sol; state.btc = d.btc; state.forming = { sol: null, btc: null };
    step('ukážkové sviečky (vymyslené), kým nejde Crypto.com');
    compute();
  }
  async function loadMem() {
    for (var si = 0; si < 2; si++) {
      var sym = si ? 'BTCUSDT' : 'SOLUSDT';
      if (!cdc.mem[sym] || cdc.mem[sym].iv !== state.interval) {
        var saved = await memGet(memKey(sym)), m = memEmpty();
        if (saved && Array.isArray(saved.t)) Object.keys(m).forEach(function (k) { m[k] = Array.isArray(saved[k]) ? saved[k].slice() : []; });
        m.iv = state.interval; cdc.mem[sym] = m;
      }
    }
  }
  async function cdcLoad() {
    var seq = ++state.seq;
    stopWatch(); setBusy(true); state.steps = [];
    if (cdc.retryTimer) { clearTimeout(cdc.retryTimer); cdc.retryTimer = null; }
    try {
      await loadMem();
      if (cdc.mem.SOLUSDT.t.length) step('pamäť: ' + cdc.mem.SOLUSDT.t.length + ' uložených sviečok ' + state.interval);
      var a = await cdcFetch('SOLUSDT', state.interval);
      var b = await cdcFetch('BTCUSDT', state.interval);
      if (seq !== state.seq) return;
      if (!cdc.schemaDone) await cdcSchema();
      cdc.status = 'live'; cdc.err = null; cdc.retried = false; cdc.lastOk = Date.now(); state.demo = false; state.srcName = 'Crypto.com';
      ingest('SOLUSDT', a); ingest('BTCUSDT', b);
      step('$ Crypto.com ' + cdc.tool + ' SOL ' + state.interval + ' · ' + a.length + ' sviečok');
      step('$ Crypto.com ' + cdc.tool + ' BTC ' + state.interval + ' · ' + b.length + ' sviečok');
      if (cdc.endKey) await cdcBackfill(seq);
      saveMem();
      await computeFromMem();
      startWatch();
    } catch (e) { cdcError(e); }
  }
  async function claudeBoot() {
    state.mode = 'claude'; state.srcName = 'Crypto.com'; cdc.status = 'init'; render();
    var mcp = null, db = null;
    try { mcp = await window.claude.use('mcp'); } catch (e) { mcp = null; }
    try { db = await window.claude.use('db'); } catch (e) { db = null; }
    store.db = db || null;
    await loadRounds();
    if (!mcp) {
      cdc.status = 'nomcp'; cdc.err = { code: 'mcp_null', message: 'claude.use("mcp") vrátil null' }; cdc.errAt = Date.now();
      await loadMem();
      if (cdc.mem.SOLUSDT.t.length >= 40) { state.demo = false; state.srcName = 'Crypto.com (uložené)'; computeFromMem(); } else fallbackDemo();
      return;
    }
    cdc.mcp = mcp;
    cdcLoad();
  }

  async function loadAll() {
    if (state.mode === 'claude') return cdcLoad();
    var seq = ++state.seq;
    setBusy(true);
    state.steps = [];
    try {
      if (!state.src && !state.demo && !state.ghFallback) {
        state.src = await pickSource();
        state.ghLiveTry = Date.now();
        if (!state.src) {
          if (state.gh) state.ghFallback = true;
          else {
            state.demo = true;
            state.inClaude = !!(window.claude && typeof window.claude.use === 'function') || /claude/i.test(location.hostname + ' ' + document.referrer);
          }
        }
      }
      if (state.ghFallback && !state.src) {
        if (!(await ghCandles())) {
          state.ghFallback = false; state.demo = true;
          var dd = SE.genSynthetic({ n: NFETCH, interval: state.interval, seed: 20261107, endTime: Date.now() });
          state.sol = dd.sol; state.btc = dd.btc; state.forming = { sol: null, btc: null }; state.srcName = 'ukážka';
          step('ukážkové sviečky (vymyslené): burza ani ' + W('server', 'GitHub') + ' teraz neodpovedajú');
        }
        if (seq !== state.seq) return;
      } else if (state.demo) {
        var d = SE.genSynthetic({ n: NFETCH, interval: state.interval, seed: 20261107, endTime: Date.now() });
        state.sol = d.sol; state.btc = d.btc; state.forming = { sol: null, btc: null }; state.srcName = 'ukážka';
        step('ukážkové sviečky (vymyslené) · ' + NFETCH + ' ks');
      } else {
        var both = await Promise.all([history(state.src, 'SOLUSDT', state.interval, NFETCH), history(state.src, 'BTCUSDT', state.interval, NFETCH)]);
        if (seq !== state.seq) return;
        var a = toSeries(both[0]), b = toSeries(both[1]);
        state.sol = a.s; state.btc = b.s; state.forming = { sol: a.forming, btc: b.forming };
        state.srcName = state.src.name; state.lastTick = Date.now();
        step('$ GET ' + state.src.name + ' SOLUSDT ' + state.interval + ' · ' + a.s.t.length + ' sviečok');
        step('$ GET ' + state.src.name + ' BTCUSDT ' + state.interval + ' · ' + b.s.t.length + ' sviečok');
      }
      await compute();
    } catch (e) {
      state.err = e; state.failMsg = e.message || String(e);
      // a source that answered the probe but failed on history: try the next one once
      if (state.src && !state.demo && state.skip.length < DIRECT.length) { state.skip.push(state.src); state.src = null; return loadAll(); }
      setBusy(false); render();
    }
  }

  async function compute() {
    await frame();
    try {
      var lastT = state.sol.t[state.sol.t.length - 1], mv = await loadMv();
      state.ctx = SE.prepare(state.sol, state.btc, { interval: state.interval, H: state.H });
      state.res = SE.run(null, null, { ctx: state.ctx, cfg: mv.cfg, M: 400, seed: Math.floor(lastT / 1000) % 2147483647 });
      if (state.mode === 'claude' && (state.gaps || []).length) rawHist(state.res);
      state.dec = SE.decide(state.res, { theta: THETA, fee: FEE });
      state.bt = state.dec.bt;
      state.err = null;
      recordRound();
    } catch (e) { state.err = e; state.res = null; state.ctx = null; }
    setBusy(false);
    if (state.res) { await loadPlog(); await loadPos(); }
    render();
    maybeReport();
    maybeTune(false);
  }

  function rawHist(r) {
    var a = cdc.mem.SOLUSDT, b = cdc.mem.BTCUSDT, ia = new Map(), ib = new Map(), i, hs = r.hist;
    if (!a || !b) return;
    for (i = 0; i < a.t.length; i++) ia.set(a.t[i], i);
    for (i = 0; i < b.t.length; i++) ib.set(b.t[i], i);
    for (i = 0; i < hs.t.length; i++) {
      var x = ia.get(hs.t[i]), y = ib.get(hs.t[i]);
      if (x !== undefined) { hs.o[i] = a.o[x]; hs.h[i] = a.h[x]; hs.l[i] = a.l[x]; hs.c[i] = a.c[x]; }
      if (y !== undefined) hs.bc[i] = b.c[y];
    }
  }
  function rawSol() { return state.mode === 'claude' && cdc.mem.SOLUSDT && cdc.mem.SOLUSDT.t.length ? cdc.mem.SOLUSDT : state.sol; }
  async function poll() {
    if (state.mode === 'claude' || state.demo || state.busy || !state.sol) return;
    if (state.ghFallback && !state.src) { try { await ghPoll(); } catch (e) { /* next tick */ } return; }
    if (!state.src) return;
    try {
      var both = await Promise.all([state.src.page('SOLUSDT', state.interval, 3, null), state.src.page('BTCUSDT', state.interval, 3, null)]);
      var a = toSeries(both[0]), b = toSeries(both[1]), dt = dtMs();
      state.forming = { sol: a.forming || state.forming.sol, btc: b.forming || state.forming.btc };
      var add = 0, gap = false;
      [[state.sol, a.s], [state.btc, b.s]].forEach(function (pr) {
        var dst = pr[0], src = pr[1];
        for (var i = 0; i < src.t.length; i++) {
          var lt = dst.t[dst.t.length - 1];
          if (src.t[i] > lt) {
            if (src.t[i] > lt + dt) gap = true;
            Object.keys(dst).forEach(function (k) { dst[k].push(src[k][i]); });
            add++;
          }
        }
        var extra = dst.t.length - NFETCH;
        if (extra > 0) Object.keys(dst).forEach(function (k) { dst[k].splice(0, extra); });
      });
      state.lastTick = Date.now();
      if (gap) { loadAll(); return; }
      if (add) { step('nová sviečka · prepočet'); await compute(); }
      else { renderBar(); drawChart(); }
    } catch (e) { /* keep last data, try again next tick */ }
  }

  // ---------------------------------------------------------------- live rounds (stored in this browser)
  function recordRound() {
    if (state.demo || !state.res || state.gh) return;   // on GitHub the run there writes every forecast down
    var r = state.res, H = state.H, list = state.roundList;
    var id = state.interval + '|' + H + '|' + r.meta.lastT;
    if (list.some(function (x) { return x.id === id; })) return;
    list.push({ id: id, iv: state.interval, H: H, t0: r.meta.lastT, c0: r.meta.lastClose, p: r.signal.pUp, q10: r.fc.bands.p10[H - 1], q90: r.fc.bands.p90[H - 1] });
    while (list.length > 400) list.shift();
    saveRounds();
  }
  function rounds() {
    if (state.demo || !state.sol) return null;
    var dt = dtMs(), idx = new Map(), raw = rawSol();
    raw.t.forEach(function (t, i) { idx.set(t, i); });
    var list = state.roundList.filter(function (x) { return x.iv === state.interval && x.H === state.H; });
    var out = { n: 0, dir: 0, band: 0, last: [] };
    list.forEach(function (x) {
      var i = idx.get(x.t0 + x.H * dt), res = null;
      if (i !== undefined) {
        var c = raw.c[i];
        res = { dir: (c > x.c0) === (x.p > 0.5), band: c >= x.q10 && c <= x.q90 };
        out.n++; if (res.dir) out.dir++; if (res.band) out.band++;
      }
      out.last.push(res);
    });
    out.last = out.last.slice(-5);
    return out;
  }

  // ---------------------------------------------------------------- the answer
  function verdict() { return state.dec ? state.dec.v : SE.verdict(state.res.wf, state.bt); }
  // how old the newest candle is when prices are not coming in live (0 = fresh)
  function staleAge() {
    var r = state.res;
    if (!r || state.demo || (state.mode === 'claude' && cdc.status === 'live')) return 0;
    var age = Date.now() - (r.meta.lastT + r.meta.dt);
    return age > (state.ghFallback ? Math.max(2 * r.meta.dt, 1500000) : 2 * r.meta.dt) ? age : 0;
  }
  // the decision itself lives in the engine (SE.decide), the phone notifier uses the same one
  function signal() {
    var d = state.dec || SE.decide(state.res, { theta: THETA, fee: FEE }), stale = staleAge() > 0;
    return { p: d.p, raw: d.raw, side: stale ? 'wait' : d.side, gated: d.gated && !stale, bars: stale ? 0 : d.bars, v: d.v, stale: stale };
  }
  function levels(side) {
    var d = state.dec || SE.decide(state.res, { theta: THETA, fee: FEE });
    return { sl: d.sl, tp: d.tp, plan: side === 'short' ? d.plans.short : d.plans.long, both: d.plans };
  }
  function curPrice() {
    var f = state.forming.sol;
    return f ? f.c : state.res.meta.lastClose;
  }

  function renderAnswer() {
    var el = $('#answer'), r = state.res;
    if (!r) { el.innerHTML = '<div class="loading">' + (state.err ? 'Výpočet sa nepodaril: ' + esc(state.err.message || state.err) : 'Sťahujem sviečky SOL a BTC a počítam…') + '</div>'; return; }
    var sg = signal(), s = r.signal, H = state.H, cur = curPrice(), c0 = r.meta.lastClose, when = forTime(H);
    var med = c0 * (1 + s.median), lo = c0 * (1 + s.p10), hi = c0 * (1 + s.p90);
    var word = { long: 'LONG', short: 'SHORT', wait: 'ČAKAŤ' }[sg.side];
    var icon = { long: '▲', short: '▼', wait: '●' }[sg.side];
    var confTxt = ['žiadna', 'veľmi nízka', 'nízka', 'stredná', 'vyššia', 'vysoká'][sg.bars];
    var bars = [6, 9, 12, 15, 18].map(function (h, i) { return '<i style="height:' + h + 'px" class="' + (i < sg.bars ? 'on' : '') + '"></i>'; }).join('');
    var say, lv, odds = '', note;
    if (sg.side === 'wait') {
      if (sg.stale) say = 'Ceny teraz nechodia naživo. Posledná uložená sviečka sa zavrela <b>' + dhm(r.meta.lastT + r.meta.dt) + '</b>, to je už ' + dur(staleAge()) + '. Preto smer teraz neukazujem a čísla nižšie rátajú od vtedy, nie od teraz.';
      else if (sg.gated) say = 'Čísla by naznačovali ' + (sg.raw === 'long' ? 'rast' : 'pokles') + ' (šanca rastu <b>' + pc(sg.p, 0, false) + '</b>), ale v teste na histórii to nefungovalo lepšie ako hod mincou. Preto <b>ČAKAŤ</b>.';
      else if (!r.wf) say = 'Appka sa ešte učí: má <b>' + num(r.meta.n, 0) + ' z ' + num(SE.minFull(H), 0) + '</b> sviečok potrebných na test smeru. Kým ich nazbiera, ukazuje len, <b>kam až</b> sa cena pravdepodobne pohne.';
      else say = 'Teraz sa to nedá povedať: šanca rastu <b>' + pc(sg.p, 0, false) + '</b>, poklesu ' + pc(1 - sg.p, 0, false) + '. To je skoro hod mincou.';
      if (!sg.stale) say += ' ' + when.charAt(0).toUpperCase() + when.slice(1) + ' bude cena s 80 % pravdepodobnosťou medzi <b>' + fp(lo) + '</b> a <b>' + fp(hi) + '</b> USD.';
      lv = '<div><span class="k">Dolná hranica</span><span class="v neg">' + fp(lo) + '</span><span class="s">' + pc(lo / cur - 1) + '</span></div>' +
        '<div><span class="k">' + (sg.stale ? 'Posledná cena' : 'Teraz') + '</span><span class="v">' + fp(cur) + '</span><span class="s">USD</span></div>' +
        '<div><span class="k">Horná hranica</span><span class="v pos">' + fp(hi) + '</span><span class="s">' + pc(hi / cur - 1) + '</span></div>';
      note = sg.stale ? (state.gh ? 'Podľa starých cien neobchoduj. Keď prídu nové ceny z burzy alebo ' + W('zo servera', 'z GitHubu') + ', appka sa sama dorovná.' : 'Podľa starých cien neobchoduj. Keď sa Crypto.com znova ozve, appka sa sama dorovná a pokračuje v učení.') : 'Neotváraj obchod len podľa tejto stránky. Keď sa objaví LONG alebo SHORT, ukážem aj stop-loss a cieľ.';
    } else {
      var L = levels(sg.side), dir = sg.side === 'long' ? 1 : -1, P = L.plan;
      say = 'Model čaká skôr <b>' + (dir > 0 ? 'rast' : 'pokles') + '</b>: šanca ' + (dir > 0 ? 'rastu' : 'poklesu') + ' <b>' + pc(dir > 0 ? sg.p : 1 - sg.p, 0, false) + '</b>. ' +
        when.charAt(0).toUpperCase() + when.slice(1) + ' najskôr okolo <b>' + fp(med) + ' USD</b> (' + pc(s.median) + '), s 80 % pravdepodobnosťou medzi ' + fp(lo) + ' a ' + fp(hi) + '.';
      lv = '<div><span class="k">Vstup (teraz)</span><span class="v">' + fp(cur) + '</span><span class="s">USD</span></div>' +
        '<div><span class="k">Stop-loss</span><span class="v neg">' + fp(cur * (1 - dir * L.sl)) + '</span><span class="s">' + pc(-dir * L.sl) + '</span></div>' +
        '<div><span class="k">Cieľ</span><span class="v pos">' + fp(cur * (1 + dir * L.tp)) + '</span><span class="s">' + pc(dir * L.tp) + '</span></div>';
      odds = '<div class="odds"><div class="split"><span style="width:' + (100 * P.pTP) + '%;background:var(--up)"></span><span style="width:' + (100 * P.pSL) + '%;background:var(--down)"></span><span style="width:' + (100 * P.pTime) + '%;background:var(--line-2)"></span></div>' +
        '<div class="txt">Najprv príde cieľ <b>' + pc(P.pTP, 0, false) + '</b> · najprv stop <b>' + pc(P.pSL, 0, false) + '</b> · ani jedno do ' + spanTime(H) + ' ' + pc(P.pTime, 0, false) + ' · zisk : riziko ' + num(L.tp / L.sl, 1) + ' : 1</div></div>';
      var tEnd = Date.now() + H * dtMs(), tt = function (k) { return isFinite(k) ? ' (zvyčajne do ' + minutesTxt(k * dtMs()) + ')' : ''; };
      odds += '<div class="hold"><div class="hd2"><span>Kedy predať</span><span>' + IVTXT[state.interval] + ' · ' + spanTime(H) + '</span></div>' +
        '<p>Drž najdlhšie do <b>' + hm(tEnd) + '</b>. ' + (dir > 0 ? 'Predaj' : 'Uzavri') + ' skôr, keď cena ' + (dir > 0 ? 'stúpne' : 'klesne') + ' na cieľ <b>' + fp(cur * (1 + dir * L.tp)) + '</b>' + tt(P.tTP) + ', alebo keď ' + (dir > 0 ? 'klesne' : 'stúpne') + ' na stop <b>' + fp(cur * (1 - dir * L.sl)) + '</b>' + tt(P.tSL) + '.</p>' +
        '<p>Ak do ' + hm(tEnd) + ' nepríde ani jedno, ' + (dir > 0 ? 'predaj' : 'uzavri') + ' za aktuálnu cenu: predpoveď potom už neplatí.</p>' +
        (state.pos || state.demo || sg.stale ? '' : '<p><button type="button" class="btn pri" id="pos-open">Otvoril som ' + word + ' za ' + fp(cur) + '</button></p>') + '</div>';
      note = (sg.v.k === 'weak' ? 'Pozor: výhoda modelu bola v teste malá a môže byť náhoda. ' : '') + 'Odhad výsledku na obchod po poplatkoch: ' + pc(P.ev, 2) + '. Model sa často mýli, riskuj len malú časť peňazí.';
    }
    el.innerHTML = '<div class="ans">' +
      '<div class="ans-top"><div class="pill ' + sg.side + '"><span aria-hidden="true">' + icon + '</span>' + word + '</div>' +
      '<div class="conf"><span class="k">Istota</span><div class="bars" aria-hidden="true">' + bars + '</div><span class="v">' + confTxt + '</span></div></div>' +
      '<p class="say">' + say + '</p>' +
      '<div class="lv">' + lv + '</div>' + odds + patAdvice() +
      '<p class="small">' + esc(note) + ' Predpoveď od sviečky ' + hm(r.meta.lastT + r.meta.dt) + ', aktualizuje sa sama. <button type="button" class="linkbtn" id="snd">' + (lsGet('solp.sound', true) === false ? 'Zvuk upozornení: vypnutý' : 'Zvuk upozornení: zapnutý') + '</button></p>' +
      '</div>';
    var po = document.getElementById('pos-open');
    if (po) po.addEventListener('click', openPos);
    document.getElementById('snd').addEventListener('click', function () { lsSet('solp.sound', lsGet('solp.sound', true) === false); unlockAudio(); renderAnswer(); });
  }

  // ---------------------------------------------------------------- my position: when to hold, when to sell
  function minutesTxt(ms) {
    var m = Math.max(0, Math.round(ms / 60000)), h = Math.floor(m / 60);
    m -= h * 60;
    return h ? h + ' h' + (m ? ' ' + m + ' min' : '') : m + ' min';
  }
  async function loadPos() {
    if (state.posLoaded) return;
    state.posLoaded = true;
    var p = state.demo ? null : await memGet('position'), t = state.demo ? null : await memGet('trades');
    state.pos = p && p.side ? p : null;
    state.trades = t && Array.isArray(t.list) ? t.list : [];
  }
  function savePos() { if (!state.demo) memPut('position', state.pos || { side: null }); }
  function openPos() {
    var r = state.res, sg = signal();
    if (!r || sg.side === 'wait' || state.demo) return;
    var d = state.dec, dir = sg.side === 'long' ? 1 : -1, px = curPrice(), now = Date.now();
    state.pos = { side: sg.side, entry: px, t0: now, sl: d.sl, tp: d.tp, slPx: px * (1 - dir * d.sl), tpPx: px * (1 + dir * d.tp),
      tEnd: now + state.H * dtMs(), iv: state.interval, H: state.H, p: sg.p, bars: sg.bars };
    state.posK = 'hold';
    savePos(); render();
  }
  function setEntry(v) {
    var p = state.pos, dir = p && p.side === 'short' ? -1 : 1;
    if (!p || !(v > 0)) return;
    p.entry = v; p.slPx = v * (1 - dir * p.sl); p.tpPx = v * (1 + dir * p.tp);
    savePos(); render();
  }
  function closePos(cancel) {
    var p = state.pos;
    if (!p) return;
    if (!cancel) {
      var px = curPrice(), dir = p.side === 'short' ? -1 : 1, st = posStatus();
      state.trades = state.trades.concat([{ side: p.side, entry: p.entry, exit: px, t0: p.t0, t1: Date.now(), ret: dir * (px / p.entry - 1) - 2 * FEE, why: st ? st.k : '' }]).slice(-30);
      if (!state.demo) memPut('trades', { list: state.trades });
    }
    state.pos = null; state.posK = null;
    savePos(); render();
  }
  function posStatus() {
    var p = state.pos, r = state.res;
    if (!p || !r) return null;
    var raw = rawSol(), f = state.forming.sol, sg = signal();
    return SE.positionStatus(p, raw, Date.now(), f ? f.c : curPrice(), sg.stale ? null : sg.side);
  }
  var POSWORD = {
    hold: function () { return 'DRŽAŤ'; },
    tp: function (p) { return p.side === 'short' ? 'UZAVRIEŤ' : 'PREDAŤ'; },
    sl: function (p) { return p.side === 'short' ? 'UZAVRIEŤ' : 'PREDAŤ'; },
    time: function (p) { return p.side === 'short' ? 'UZAVRIEŤ' : 'PREDAŤ'; },
    flip: function (p) { return p.side === 'short' ? 'ZVÁŽ UZAVRETIE' : 'ZVÁŽ PREDAJ'; }
  };
  function renderPosition() {
    var el = $('#c-pos'), p = state.pos, h = '';
    if (!p || !state.res) {
      var tr = tradesHtml();
      el.hidden = !tr; el.innerHTML = tr ? '<div class="hd"><span>Moje obchody</span></div><div class="bd">' + tr + '</div>' : '';
      return;
    }
    var st = posStatus(), dir = p.side === 'short' ? -1 : 1, cur = curPrice(), net = st.ret - 2 * FEE, sideW = p.side === 'short' ? 'SHORT' : 'LONG';
    var why = { hold: 'ešte nie je čas ani cena na výstup', tp: 'cena dosiahla cieľ, zober zisk', sl: 'cena padla na stop-loss, obmedz stratu',
      time: 'čas predpovede vypršal, predpoveď už neplatí', flip: 'model teraz ukazuje opačný smer (' + (p.side === 'short' ? 'LONG' : 'SHORT') + ')' }[st.k];
    var cls2 = st.k === 'hold' ? 'hold' : (st.k === 'tp' ? 'good' : (st.k === 'sl' ? 'bad' : 'warn'));
    el.hidden = false;
    h += '<div class="hd"><span>Moja pozícia · ' + sideW + '</span><span class="tag">od ' + hm(p.t0) + '</span></div><div class="bd posbox">';
    h += '<div class="pos-top"><div class="pstat ' + cls2 + '">' + POSWORD[st.k](p) + '</div><p class="say">' + esc(why.charAt(0).toUpperCase() + why.slice(1)) + '.</p></div>';
    h += '<div class="lv"><div><span class="k">Vstup</span><span class="v">' + fp(p.entry) + '</span><span class="s">' + hm(p.t0) + '</span></div>' +
      '<div><span class="k">Teraz</span><span class="v">' + fp(cur) + '</span><span class="s ' + cls(st.ret) + '">' + pc(st.ret) + '</span></div>' +
      '<div><span class="k">Po poplatkoch</span><span class="v ' + cls(net) + '">' + pc(net) + '</span><span class="s">' + pc(2 * FEE, 2, false) + ' poplatky</span></div></div>';
    if (st.k === 'hold') {
      h += '<p class="plan">Drž najdlhšie do <b>' + hm(p.tEnd) + '</b> (zostáva ' + minutesTxt(st.left) + '). ' + (dir > 0 ? 'Predaj' : 'Uzavri') + ' skôr, ak cena ' + (dir > 0 ? 'stúpne' : 'klesne') + ' na cieľ <b>' + fp(p.tpPx) + '</b> (' + pc(dir * p.tp) + ') alebo ' + (dir > 0 ? 'klesne' : 'stúpne') + ' na stop <b>' + fp(p.slPx) + '</b> (' + pc(-dir * p.sl) + ').</p>';
      if (st.beHint) h += '<p class="plan"><b>Tip:</b> cena už prešla väčšinu cesty k cieľu. Môžeš si posunúť stop-loss na vstupnú cenu ' + fp(p.entry) + ', potom obchod nemôže skončiť stratou.</p>';
    } else h += '<p class="plan">Cieľ ' + fp(p.tpPx) + ' · stop ' + fp(p.slPx) + ' · koniec ' + hm(p.tEnd) + '. Keď pozíciu uzavrieš, ťukni „Pozíciu som uzavrel“.</p>';
    h += '<div class="acts2"><button type="button" class="btn pri" id="pos-close">Pozíciu som uzavrel</button><button type="button" class="btn" id="pos-cancel">Zrušiť</button></div>';
    h += '<label class="ent">Skutočná vstupná cena <input id="pos-entry" type="number" inputmode="decimal" step="0.01" value="' + p.entry.toFixed(2) + '"><button type="button" class="btn" id="pos-save">Uložiť</button></label>';
    h += '<p class="sub">Appka stráži stop, cieľ aj čas, kým je otvorená, a ozve sa zvukom. Notifikácie na mobil pri zavretej appke posiela ' + W('server', 'GitHub') + ' + ntfy.</p>' + tradesHtml() + '</div>';
    el.innerHTML = h;
    $('#pos-close').addEventListener('click', function () { closePos(false); });
    $('#pos-cancel').addEventListener('click', function () { closePos(true); });
    $('#pos-save').addEventListener('click', function () { setEntry(parseFloat(String($('#pos-entry').value).replace(',', '.'))); });
  }
  // ---------------------------------------------------------------- GitHub card: runs there, the signal sent to the phone
  var WHYTXT = { tp: 'cieľ', sl: 'stop-loss', time: 'čas vypršal', flip: 'model sa otočil' };
  function renderGh() {
    var el = document.getElementById('c-gh');
    if (!el) return;
    if (!state.gh) { el.hidden = true; return; }
    var g = state.gh, L = g.learn, st = g.st || {}, a = st.active, now = Date.now(), h = '', every = L.every || 5;
    var nextIn = L.at ? L.at + every * 60000 - now : 0, sv = isSrv(), z = state.srvStat || {};
    el.hidden = false;
    if (sv) {
      var ago = z.tick ? Math.max(0, Math.round((z.now - z.tick + now - state.srvGot) / 1000)) : null;
      h += '<div class="hd"><span>Server · beží nonstop</span><span class="tag">' + (ago == null ? '' : 'cena pred ' + (ago < 100 ? ago + ' s' : dur(ago * 1000))) + '</span></div><div class="bd">';
      h += '<div class="rowl"><span>Cenu kontroluje</span><span>každých ' + (z.every || L.srv.every || 15) + ' sekúnd</span></div>';
      h += '<div class="rowl"><span>Model prepočítaný</span><span>' + (L.at ? dhm(L.at) : '–') + '</span></div>';
      h += '<div class="rowl"><span>Beží bez prestávky</span><span>' + (z.start ? dur(Math.max(60000, z.now - z.start)) + ' (od ' + dhm(z.start) + ')' : '–') + '</span></div>';
      if (z.rev && z.rev.id) h += '<div class="rowl"><span>Posledná úprava</span><span>' + esc(z.rev.msg || '') + ' · ' + esc(z.rev.id) + '</span></div>';
    } else {
    h += '<div class="hd"><span>GitHub · beží stále, každých ~' + every + ' min</span><span class="tag">' + (L.at ? 'beh ' + hm(L.at) : '') + '</span></div><div class="bd">';
    h += '<div class="rowl"><span>Posledný beh</span><span>' + (L.at ? dhm(L.at) + ' · pred ' + dur(Math.max(60000, now - L.at)) : '–') + '</span></div>';
    h += '<div class="rowl"><span>Ďalší beh</span><span>' + (nextIn > 60000 ? 'asi o ' + dur(nextIn) : 'každú chvíľu (GitHub niekedy mešká)') + '</span></div>';
    }
    h += '<div class="rowl"><span>Zdroj cien</span><span>' + esc((L.src && L.src[L.notif || '15m']) || '–') + (L.errs && Object.keys(L.errs).length ? ' · <span class="neg">chyba pri ' + Object.keys(L.errs).map(function (k) { return IVTXT[k] || k; }).join(', ') + '</span>' : '') + '</span></div>';
    if (sv) { if (z.fail && z.fail.n) h += '<p class="sub neg" style="margin:6px 0">Burzy teraz neodpovedajú, server to skúša ďalej sám.</p>'; }
    else if (st.fail && st.fail.n) h += '<p class="sub neg" style="margin:6px 0">GitHub sa pri posledných ' + st.fail.n + ' behoch nevedel dostať k cenám. Skúša to ďalej sám.</p>';
    h += '<div class="sub" style="margin:12px 0 4px">Signál poslaný na mobil (' + (IVTXT[(a && a.iv) || L.notif || '15m']) + ')</div>';
    if (a) {
      var dir = a.side === 'short' ? -1 : 1, cur = null, stt = null;
      if (state.res && state.interval === (a.iv || '15m')) {
        cur = curPrice();
        try { stt = SE.positionStatus(a, rawSol(), now, cur, signal().stale ? null : signal().side); } catch (e) { stt = null; }
      }
      h += '<div class="rowl"><span><b class="' + (dir > 0 ? 'pos' : 'neg') + '">' + (dir > 0 ? 'LONG' : 'SHORT') + '</b> od ' + dhm(a.t0) + ' za ' + fp(a.entry) + '</span><span>' + (cur ? 'teraz ' + fp(cur) + ' <span class="' + cls(dir * (cur / a.entry - 1)) + '">' + pc(dir * (cur / a.entry - 1)) + '</span>' : '') + '</span></div>';
      h += '<div class="rowl"><span>Cieľ · stop</span><span><span class="pos">' + fp(a.tpPx) + '</span> · <span class="neg">' + fp(a.slPx) + '</span></span></div>';
      h += '<div class="rowl"><span>Drž najdlhšie do</span><span>' + hm(a.tEnd) + (a.tEnd > now ? ' · zostáva ' + minutesTxt(a.tEnd - now) : ' · vypršal') + '</span></div>';
      if (stt) h += '<p class="say" style="margin:6px 0"><b>' + POSWORD[stt.k](a) + '</b>' + (stt.k === 'hold' ? ': ešte nie je čas ani cena na výstup.' : ': ' + WHYTXT[stt.k] + '. ' + W('Server', 'GitHub') + ' pošle aj notifikáciu.') + '</p>';
      if (!state.pos) h += '<div class="acts2"><button type="button" class="btn pri" id="gh-pos">Otvoril som tento obchod</button></div>';
    } else h += '<p class="sub" style="margin:4px 0">Teraz nie je otvorený žiadny signál. Keď model ukáže LONG alebo SHORT, príde notifikácia a signál sa ukáže tu.</p>';
    var hs = (st.history || []).slice().reverse();
    if (hs.length) {
      var wins = hs.filter(function (x) { return x.ret > 0; }).length, sum = hs.reduce(function (s0, x) { return s0 + x.ret - 2 * FEE; }, 0);
      h += '<div class="sub" style="margin:12px 0 2px">Uzavreté signály · ' + hs.length + ' · v pluse ' + wins + ' · spolu <span class="' + cls(sum) + '">' + pc(sum, 2) + '</span> po poplatkoch</div>';
      hs.slice(0, 5).forEach(function (x) {
        h += '<div class="rowl"><span>' + dhm(x.t0) + ' ' + (x.side === 'short' ? 'SHORT' : 'LONG') + ' ' + fp(x.entry) + ' → ' + fp(x.exit) + ' · ' + (WHYTXT[x.why] || x.why) + '</span><span class="' + cls(x.ret) + '">' + pc(x.ret, 2) + '</span></div>';
      });
    }
    if (sv) h += '<p class="sub" style="margin-top:8px">Server beží aj vtedy, keď je táto stránka zatvorená. Po každej sviečke (5 min, 15 min, 1 hod, 4 hod) prepočíta model, zapíše predpoveď a neskôr jej výsledok, raz za 5 dní porovná verzie a zapíše denník patternov. Otvorený signál stráži každých ' + (z.every || 15) + ' sekúnd.</p>' +
      '<div class="acts2">' + srvBtn('test', 'srv-test', 'Poslať skúšobnú správu') + '<button type="button" class="btn" id="srv-copy">Kopírovať diagnostiku</button><a class="btn" href="data/learn.json" download="sol-ucenie.json">Stiahnuť zálohu učenia</a></div><pre id="srv-diag" class="small" style="display:none;white-space:pre-wrap;word-break:break-all;margin:8px 0 0;max-height:220px;overflow:auto"></pre></div>';
    else {
    h += '<p class="sub" style="margin-top:8px">GitHub každých asi ' + every + ' minút doplní nové sviečky pre 5 min, 15 min, 1 hod aj 4 hod, prepočíta model, zapíše predpovede, raz za 5 dní porovná verzie a zapíše denník patternov. Ceny na tejto stránke idú naživo, kým je otvorená.</p>';
    h += '<p style="margin-top:6px">' + ghRunBtn('Otvoriť GitHub Actions') + '</p></div>';
    }
    var dg0 = document.getElementById('srv-diag'), keepDiag = dg0 && dg0.style.display === 'block' ? dg0.textContent : '';
    el.innerHTML = h;
    if (sv) {
      srvBind('srv-test', 'test');
      document.getElementById('srv-copy').addEventListener('click', srvDiag);
      if (keepDiag) { var dg1 = document.getElementById('srv-diag'); dg1.textContent = keepDiag; dg1.style.display = 'block'; }
    }
    var b = document.getElementById('gh-pos');
    if (b) b.addEventListener('click', function () {
      state.pos = { side: a.side, entry: a.entry, t0: a.t0, sl: a.sl, tp: a.tp, slPx: a.slPx, tpPx: a.tpPx, tEnd: a.tEnd, iv: a.iv || '15m', H: a.H || 24, p: a.p, bars: a.bars };
      state.posK = 'hold'; savePos(); render();
    });
  }
  function tradesHtml() {
    var t = state.trades || [];
    if (!t.length) return '';
    var wins = t.filter(function (x) { return x.ret > 0; }).length, sum = t.reduce(function (a, x) { return a + x.ret; }, 0);
    return '<div class="trades"><div class="sub" style="margin:6px 0 2px"><b>Moje obchody</b> · ' + t.length + ' · úspešné ' + wins + ' · spolu <span class="' + cls(sum) + '">' + pc(sum, 2) + '</span> po poplatkoch</div>' +
      t.slice(-4).reverse().map(function (x) {
        return '<div class="rowl"><span>' + dhm(x.t0) + ' ' + (x.side === 'short' ? 'SHORT' : 'LONG') + ' ' + fp(x.entry) + ' → ' + fp(x.exit) + '</span><span class="' + cls(x.ret) + '">' + pc(x.ret, 2) + '</span></div>';
      }).join('') + '</div>';
  }

  // ---------------------------------------------------------------- alerts inside the open page
  var audioCtx = null;
  function unlockAudio() {
    try {
      if (!audioCtx) { var AC = window.AudioContext || window.webkitAudioContext; if (AC) audioCtx = new AC(); }
      if (audioCtx && audioCtx.state === 'suspended') audioCtx.resume();
    } catch (e) { audioCtx = null; }
  }
  function beep(up) {
    if (!audioCtx || lsGet('solp.sound', true) === false) return;
    try {
      var t = audioCtx.currentTime;
      [0, 0.22].forEach(function (d, i) {
        var o = audioCtx.createOscillator(), g = audioCtx.createGain();
        o.type = 'sine'; o.frequency.value = (up ? [660, 880] : [880, 560])[i];
        g.gain.setValueAtTime(0.0001, t + d); g.gain.exponentialRampToValueAtTime(0.25, t + d + 0.02); g.gain.exponentialRampToValueAtTime(0.0001, t + d + 0.18);
        o.connect(g); g.connect(audioCtx.destination); o.start(t + d); o.stop(t + d + 0.2);
      });
    } catch (e) { }
  }
  var titleBase = document.title, titleTimer = null;
  function alertUser(kind, title, text) {
    beep(kind !== 'bad');
    try { if (navigator.vibrate) navigator.vibrate([200, 100, 200]); } catch (e) { }
    var el = document.getElementById('toast');
    if (el) {
      el.className = 'toast ' + kind; el.innerHTML = '<b>' + esc(title) + '</b><span>' + esc(text) + '</span>'; el.hidden = false;
      clearTimeout(el._t); el._t = setTimeout(function () { el.hidden = true; }, 15000);
    }
    clearInterval(titleTimer);
    var on = false, n = 0;
    titleTimer = setInterval(function () { on = !on; document.title = on ? '● ' + title : titleBase; if (++n > 40) { clearInterval(titleTimer); document.title = titleBase; } }, 900);
  }
  // A new LONG / SHORT, or the open position should be closed: tell the user once per change.
  function checkAlerts() {
    if (!state.res || state.demo) return;
    var sg = signal(), key = state.interval + ':' + state.H;
    if (state.alertKey === key && state.prevSide != null && sg.side !== state.prevSide && sg.side !== 'wait') {
      var d = state.dec, dir = sg.side === 'long' ? 1 : -1, px = curPrice();
      alertUser(dir > 0 ? 'good' : 'bad', 'SOL: ' + (dir > 0 ? 'LONG' : 'SHORT'), 'Cieľ ' + fp(px * (1 + dir * d.tp)) + ' · stop ' + fp(px * (1 - dir * d.sl)) + ' · drž najdlhšie do ' + hm(Date.now() + state.H * dtMs()));
    }
    state.alertKey = key; state.prevSide = sg.side;
    if (state.pos) {
      var st = posStatus();
      if (st && st.k !== 'hold' && st.k !== state.posK) {
        var w = POSWORD[st.k](state.pos);
        alertUser(st.k === 'tp' ? 'good' : (st.k === 'sl' ? 'bad' : 'warn'), 'SOL: ' + w, { tp: 'cieľ dosiahnutý', sl: 'stop-loss', time: 'čas vypršal', flip: 'model sa otočil' }[st.k]);
      }
      state.posK = st ? st.k : null;
    }
  }

  // ---------------------------------------------------------------- model versions (compared every 5 days)
  var CYCLE = 5 * 86400000;
  function daysTxt(candles) {
    var d = candles * dtMs() / 86400000;
    if (d < 2) { var hh = Math.round(d * 24); return hh + ' ' + plural(hh, 'hodina', 'hodiny', 'hodín'); }
    var dd = Math.round(d); return dd + ' ' + plural(dd, 'deň', 'dni', 'dní');
  }
  function cfgLabel(c) {
    if (!c) return '–';
    return ({
      long: 'Dlhá pamäť (' + daysTxt(c.win) + ')',
      mid: 'Stredná pamäť (' + daysTxt(c.win) + ')',
      longRecent: 'Dlhá pamäť, dôraz na posledné dni',
      short: 'Krátka pamäť (' + daysTxt(c.win) + ')',
      shortRecent: 'Krátka pamäť, najčerstvejšie dáta',
      noPat: 'Bez patternov',
      careful: 'Opatrnejší, menej sa prispôsobuje'
    })[c.id] || 'Vlastný variant';
  }
  function dateTxt(t) { var d = new Date(t); return d.getDate() + '.' + (d.getMonth() + 1) + '.'; }
  async function loadMv() {
    var iv = state.interval;
    if (state.mvs[iv]) return state.mvs[iv];
    var m = state.demo ? null : await memGet('model-' + iv);
    if (!m || !m.cfg) m = { iv: iv, ver: 1, cfg: SE.DEFAULT_CFG, since: Date.now(), next: 0, hist: [{ ver: 1, at: Date.now(), kind: 'start' }] };
    // v5 put all patterns into the model on its own; from v6 only an approved pattern set may be there
    if (m.cfg.pat && !m.cfg.patKeys) { m.cfg = SE.normCfg(Object.assign({}, m.cfg, { pat: false })); if (m.cfg.id === 'noPat') m.cfg.id = 'long'; saveMv(m); }
    state.mvs[iv] = m;
    return m;
  }
  function saveMv(m) { if (!state.demo && !state.gh) memPut('model-' + m.iv, m); }
  // Score every variant on the newest days the model never trained on; switch only when the best
  // one beats the current one clearly (paired test over the same points, overlap counted once per H).
  async function maybeTune(force) {
    var iv = state.interval, m = state.mvs[iv], r = state.res, ctx = state.ctx, H = state.H;
    if (state.tuning || !m || !r || !ctx || state.demo || r.model.lite || state.gh) return;   // on GitHub the run there compares
    if (!force && (Date.now() < m.next || (state.mode === 'claude' && cdc.status !== 'live'))) return;
    var K = Math.max(150, Math.min(1000, Math.round(CYCLE / dtMs())));
    var keep = { pat: m.cfg.pat, patKeys: m.cfg.patKeys, sr: m.cfg.sr };
    var list = SE.CANDIDATES.map(function (c) { return c.id === m.cfg.id ? m.cfg : SE.normCfg(Object.assign({}, c, keep)); });
    if (!list.some(function (c) { return c.id === m.cfg.id; })) list.unshift(m.cfg);
    state.tuning = { iv: iv, done: 0, total: list.length };
    renderVersions();
    var rows = [], q;
    for (q = 0; q < list.length; q++) {
      await frame();
      if (state.interval !== iv || state.ctx !== ctx) { state.tuning = null; renderVersions(); return; }
      var x = null;
      try { x = SE.evalConfig(ctx, list[q], K, THETA); } catch (e) { x = null; }
      if (!x) { state.tuning = null; m.next = Date.now() + 86400000; m.note = 'Na porovnanie je zatiaľ málo dát, skúsim to znova o deň.'; saveMv(m); renderVersions(); return; }
      rows.push(x); state.tuning.done = q + 1; renderVersions();
    }
    var champ = rows.filter(function (z) { return z.cfg.id === m.cfg.id; })[0] || rows[0];
    var best = rows.reduce(function (a, b) { return b.ll < a.ll ? b : a; });
    var t = 0, gain = 0;
    if (best !== champ) {
      var n = best.lls.length, md = 0, sd = 0, i;
      for (i = 0; i < n; i++) md += best.lls[i] - champ.lls[i];
      md /= n;
      for (i = 0; i < n; i++) sd += Math.pow(best.lls[i] - champ.lls[i] - md, 2);
      sd = Math.sqrt(sd / Math.max(1, n - 1));
      t = sd > 0 ? md / (sd / Math.sqrt(Math.max(1, n / H))) : 0;
      gain = (champ.ll - best.ll) / champ.ll;
    }
    var promote = best !== champ && champ.ll - best.ll >= 0.0005 && t <= -1;
    var now = Date.now();
    var entry = { at: now, kind: 'compare', H: H, K: best.K, from: best.t1, to: best.t2, champ: champ.cfg.id, best: best.cfg.id, promoted: promote, gain: gain, t: t,
      rows: rows.map(function (z) { return { id: z.cfg.id, cfg: z.cfg, ll: z.ll, hit: z.hit, bss: z.bss, sigN: z.sigN, sigHit: z.sigHit }; }) };
    if (promote) { m.ver++; m.cfg = best.cfg; m.since = now; }
    entry.ver = m.ver;
    m.hist = (m.hist || []).concat([entry]).slice(-12);
    m.next = now + CYCLE; m.note = '';
    saveMv(m);
    state.tuning = null;
    step('porovnanie variantov: ' + (promote ? 'prepnuté na ' + cfgLabel(best.cfg) : 'ostáva ' + cfgLabel(champ.cfg)));
    if (promote) { setBusy(true); compute(); } else { renderVersions(); renderLog(); }
  }
  function renderVersions() {
    var el = document.querySelector('#c-ver .bd'), tag = $('#ver-tag');
    if (!el) return;
    var m = state.mvs[state.interval], r = state.res, h = '';
    if (state.demo || !m) { tag.textContent = state.demo ? 'ukážka' : ''; el.innerHTML = '<p class="sub">Verzie modelu sa vedú len pri skutočných cenách.</p>'; return; }
    tag.innerHTML = '<span style="color:var(--cy)">v' + m.ver + '</span> · od ' + dateTxt(m.since);
    h += '<div class="rowl"><span>Aktuálny výpočet</span><span>' + esc(cfgLabel(m.cfg)) + '</span></div>';
    h += '<div class="rowl"><span>Patterny v modeli</span><span>' + esc(patList(m.cfg)) + '</span></div>';
    if (state.tuning) {
      h += '<div class="rowl"><span>Porovnanie variantov</span><span>prebieha ' + state.tuning.done + ' / ' + state.tuning.total + '</span></div>';
      h += '<div class="prog" aria-hidden="true"><span style="width:' + (100 * state.tuning.done / state.tuning.total).toFixed(0) + '%"></span></div>';
    } else if (r && r.model.lite) h += '<div class="rowl"><span>Ďalšie porovnanie</span><span>keď bude plný model</span></div>';
    else h += '<div class="rowl"><span>Ďalšie porovnanie</span><span>' + (m.next > Date.now() ? dateTxt(m.next) + ' · o ' + dur(m.next - Date.now()).replace(/^1 hodina$/, '1 hodinu') : 'teraz') + '</span></div>';
    if (m.note) h += '<p class="sub" style="margin-top:6px">' + esc(m.note) + '</p>';
    var comps = (m.hist || []).filter(function (x) { return x.kind === 'compare'; }), last = comps[comps.length - 1];
    var pls = (m.hist || []).filter(function (x) { return x.kind === 'patlearn' || x.kind === 'patoff'; });
    if (pls.length) { var pz = pls[pls.length - 1]; h += '<div class="rowl"><span>Učenie patternu</span><span>' + dhm(pz.at) + ' · v' + pz.ver + ' · ' + (pz.kind === 'patoff' ? 'patterny vypnuté' : esc(patList({ pat: true, patKeys: pz.use, sr: pz.sr }))) + '</span></div>'; }
    if (last) {
      var champ = last.rows.filter(function (z) { return z.id === last.champ; })[0], useId = last.promoted ? last.best : last.champ;
      var rows = last.rows.slice().sort(function (a, b) { return a.ll - b.ll; });
      h += '<div class="sub" style="margin:12px 0 4px">Posledné porovnanie ' + dhm(last.at) + ' · test na úseku ' + dhm(last.from) + ' – ' + dhm(last.to) + ', ktorý model pri učení nevidel</div>';
      h += '<table class="ptab"><thead><tr><th>Variant</th><th class="r">signály</th><th class="r">oproti</th></tr></thead><tbody>';
      rows.forEach(function (z) {
        var rel = champ ? (champ.ll - z.ll) / champ.ll : 0;
        h += '<tr' + (z.id === useId ? ' class="cur"' : '') + '><td>' + esc(cfgLabel(z.cfg)) + (z.id === useId ? ' ◆' : '') + '</td><td class="r">' + (z.sigN ? pc(z.sigHit, 0, false) + ' z ' + z.sigN : 'žiadne') + '</td><td class="r">' + (z.id === last.champ ? '–' : (Math.abs(rel) < 0.00005 ? '0,00 %' : '<span class="' + cls(rel) + '">' + pc(rel, 2) + '</span>')) + '</td></tr>';
      });
      h += '</tbody></table>';
      var bestRow = last.rows.filter(function (z) { return z.id === last.best; })[0];
      h += '<p class="sub" style="margin-top:6px">' + (last.promoted ? 'Prepnuté na „' + esc(cfgLabel(bestRow.cfg)) + '“: bol lepší o ' + pc(last.gain, 2, false) + ' a rozdiel nevyzerá ako náhoda.' :
        (last.best === last.champ ? 'Aktuálny výpočet bol najlepší, ostáva.' : 'Ostáva „' + esc(cfgLabel(champ.cfg)) + '“: iný variant bol lepší len o kúsok, to môže byť náhoda.')) +
        ' <b>Signály</b> = koľkokrát by variant v teste ukázal LONG alebo SHORT a koľko z nich vyšlo. <b>Oproti</b> = o koľko menšiu (+) alebo väčšiu (−) chybu mal v pravdepodobnostiach ako aktuálny výpočet.</p>';
    }
    if (comps.length > 1) {
      h += '<div class="sub" style="margin:10px 0 2px">História</div>';
      comps.slice(0, -1).slice(-4).reverse().forEach(function (x) {
        var b = x.rows.filter(function (z) { return z.id === x.best; })[0];
        h += '<div class="rowl"><span>' + dhm(x.at) + '</span><span>v' + x.ver + ' · ' + (x.promoted ? 'prepnuté na ' + esc(cfgLabel(b.cfg)) : 'bez zmeny') + '</span></div>';
      });
    }
    h += '<p class="sub" style="margin-top:8px">Model sa učí z každej novej sviečky. Každých 5 dní navyše vyskúša ' + SE.CANDIDATES.length + ' variantov výpočtu (dĺžka pamäte, dôraz na čerstvé dáta, opatrnosť) na posledných dňoch a prepne na iný, len keď je presvedčivo lepší. Patterny tu nemení, tie pridáva len učenie patternu.</p>';
    if (isSrv()) h += '<p style="margin-top:8px">' + srvBtn('porovnat', 'srv-tune', 'Porovnať teraz') + '</p>';
    else if (state.gh) {
      h += '<p class="sub" style="margin-top:6px">Porovnanie robí GitHub sám, aj keď je táto stránka zatvorená. Ak ho chceš hneď, spusti ho na GitHube.</p>' + ghHowTo('porovnať verzie teraz') + '<p>' + ghRunBtn('Porovnať teraz na GitHube') + '</p>';
    } else h += '<p style="margin-top:8px"><button type="button" class="btn" id="tune-now"' + (state.tuning || !r || r.model.lite ? ' disabled' : '') + '>Porovnať teraz</button></p>';
    el.innerHTML = h;
    var b2 = document.getElementById('tune-now');
    if (b2) b2.addEventListener('click', function () { maybeTune(true); });
    srvBind('srv-tune', 'porovnat');
  }

  // ---------------------------------------------------------------- pattern journal (every 5 days) and pattern learning
  async function loadPlog() {
    var iv = state.interval;
    if (state.plogs[iv]) return state.plogs[iv];
    var p = state.demo ? null : await memGet('patlog-' + iv);
    if (!p || !Array.isArray(p.reports)) p = { iv: iv, next: 0, reports: [], learn: [] };
    if (!Array.isArray(p.learn)) p.learn = [];
    state.plogs[iv] = p;
    return p;
  }
  function savePlog(p) { if (!state.demo && !state.gh) memPut('patlog-' + p.iv, p); }
  function sigOf(c) { return c && c.pat ? ((c.patKeys || []).map(function (p) { return p.key + (p.sign < 0 ? '-' : '+'); }).sort().join(',') + (c.sr ? '|sr' : '')) : 'none'; }
  function patList(c) {
    if (!c || !c.pat) return 'bez patternov';
    var a = (c.patKeys || []).map(function (p) { return (SE.PATTERNS[p.key].dir * p.sign > 0 ? '▲ ' : '▼ ') + SE.PATTERNS[p.key].name + (p.sign < 0 ? ' (opačne)' : ''); });
    if (c.sr) a.push('podpora/odpor');
    return a.join(', ');
  }
  // Every 5 days: how each pattern did in the last 5 days (outcomes already known), stored for good.
  async function maybeReport() {
    var r = state.res, ctx = state.ctx;
    if (!r || !ctx || state.demo || !r.pat || state.gh) return;   // on GitHub the run there writes the journal
    var p = await loadPlog();
    if (Date.now() < p.next || p.iv !== state.interval) return;
    var toT = r.meta.lastT + r.meta.dt, ev = SE.patternEvidence(ctx, toT - CYCLE);
    var rows = ev.rows.filter(function (x) { return x.n5 > 0; }).map(function (x) {
      return { key: x.key, n5: x.n5, k5: x.k5, n: x.n, rate: x.rate, base: x.base, edge: x.edge, verdict: x.verdict };
    });
    p.reports = p.reports.concat([{ at: Date.now(), from: toT - CYCLE, to: toT, H: ev.H, p0: ev.p0recent, rows: rows }]).slice(-12);
    p.next = Date.now() + CYCLE;
    savePlog(p);
    step('denník patternov: zapísané hodnotenie za 5 dní');
    renderPatterns();
  }
  // Built-in expert rules (used when Claude cannot be asked, and as a pre-selection for the tests).
  function rulePick(ev) {
    var keys = [];
    ev.rows.forEach(function (x) {
      if (x.n < 15) return;
      var r5 = x.n5 >= 5 ? x.k5 / x.n5 : null;
      if (x.z >= 2 && x.edge >= 0.03 && (r5 == null || r5 >= x.base)) keys.push({ key: x.key, sign: 1, s: x.z });
      else if (x.z <= -2.5 && x.edge <= -0.03 && x.n >= 40 && (r5 == null || r5 <= x.base)) keys.push({ key: x.key, sign: -1, s: -x.z });
    });
    keys.sort(function (a, b) { return b.s - a.s; });
    return keys.slice(0, 6).map(function (k) { return { key: k.key, sign: k.sign }; });
  }
  function pairedT(a, b, H) { // a better than b -> negative
    var n = Math.min(a.lls.length, b.lls.length), md = 0, sd = 0, i;
    for (i = 0; i < n; i++) md += a.lls[i] - b.lls[i];
    md /= n;
    for (i = 0; i < n; i++) sd += Math.pow(a.lls[i] - b.lls[i] - md, 2);
    sd = Math.sqrt(sd / Math.max(1, n - 1));
    return sd > 0 ? md / (sd / Math.sqrt(Math.max(1, n / H))) : 0;
  }
  function r3(x) { return isFinite(x) ? Math.round(x * 1000) / 1000 : null; }
  var LEARN_PROMPT = [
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
    var a = txt.indexOf('{'), b = txt.lastIndexOf('}');
    if (a < 0 || b <= a) return null;
    try { return JSON.parse(txt.slice(a, b + 1)); } catch (e) { return null; }
  }
  async function askClaude(ev, tests, curCfg) {
    var smp = null;
    try { smp = await withTimeout(window.claude.use('sample'), 12000); } catch (e) { smp = null; }
    if (!smp) throw { code: 'unavailable', message: 'Claude sa tu nedá spýtať' };
    var H = state.H, base = tests[0].res;
    var data = {
      interval: state.interval, horizonCandles: H, horizon: spanTime(H), baseRateUp: r3(ev.p0), baseRateUpLast5d: r3(ev.p0recent),
      currentRegime: { er: r3(ev.erNow), type: ev.erNow >= 0.35 ? 'trending' : (ev.erNow <= 0.2 ? 'sideways' : 'mixed') },
      modelNow: { usesPatterns: !!curCfg.pat, patterns: (curCfg.patKeys || []).map(function (p) { return p.key + (p.sign < 0 ? ' (opposite)' : ''); }), sr: !!curCfg.sr },
      patterns: ev.rows.map(function (x) {
        return { key: x.key, name: x.name, textbook: x.dir > 0 ? 'up' : 'down', kind: x.kind === 'c' ? 'candle' : 'chart', n: x.n, success: r3(x.rate), baseForDirection: r3(x.base),
          shrunkEdge: r3(x.edge), z: r3(x.z), last5d: { n: x.n5, success: x.n5 ? r3(x.k5 / x.n5) : null }, older: { n: x.nOld, success: x.nOld ? r3(x.kOld / x.nOld) : null },
          trending: { n: x.nTr, success: x.nTr ? r3(x.kTr / x.nTr) : null }, sideways: { n: x.nRg, success: x.nRg ? r3(x.kRg / x.nRg) : null } };
      }),
      outOfSampleTests: tests.map(function (t) {
        return { name: t.name, patterns: sigOf(t.cfg), logLoss: r3(t.res.ll * 1000) / 1000, deltaVsNoPatterns: Math.round((t.res.ll - base.ll) * 1e5) / 1e5,
          pairedT: t === tests[0] ? 0 : r3(pairedT(t.res, base, H)), signals: t.res.sigN, signalHitRate: r3(t.res.sigHit) };
      })
    };
    var out = await smp(LEARN_PROMPT + '\n\nDATA:\n' + JSON.stringify(data), {
      modelTier: 'complex',
      onText: function (x) { if (state.learning) { state.learning.chars = (x.text || '').length; renderLearnBox(); } }
    });
    var j = parseJson(out && out.text || '');
    if (!j) throw { code: 'bad_answer', message: 'odpoveď sa nedala prečítať' };
    var okKeys = {};
    ev.rows.forEach(function (x) { if (x.n >= 15) okKeys[x.key] = 1; });
    var asked = (Array.isArray(j.use) ? j.use : []).filter(function (u) { return u && SE.PATTERNS[u.key] && SE.PATTERNS[u.key].dir; });
    var use = asked.filter(function (u) { return okKeys[u.key]; }).slice(0, 6).map(function (u) { return { key: u.key, sign: u.sign < 0 ? -1 : 1 }; });
    var dropped = asked.filter(function (u) { return !okKeys[u.key]; }).map(function (u) { return u.key; });
    function txt(s, n) { return typeof s === 'string' ? s.slice(0, n) : ''; }
    return { use: use, dropped: dropped, sr: !!j.sr, summary: txt(j.summary, 700), advice: txt(j.advice, 400),
      notes: (Array.isArray(j.notes) ? j.notes : []).filter(function (x) { return x && SE.PATTERNS[x.key]; }).slice(0, 8).map(function (x) { return { key: x.key, text: txt(x.text, 160) }; }) };
  }
  async function learnPatterns() {
    var r = state.res, ctx = state.ctx, iv = state.interval, H = state.H, m = state.mvs[iv];
    if (state.learning || !r || !ctx || !m || r.model.lite || state.demo) return;
    var p = await loadPlog();
    state.learning = { step: 'Zbieram dáta patternov za posledných 5 dní…' }; renderLearnBox();
    await frame();
    var toT = r.meta.lastT + r.meta.dt, ev = SE.patternEvidence(ctx, toT - CYCLE);
    var K = Math.max(150, Math.min(1000, Math.round(CYCLE / dtMs())));
    var cur = SE.normCfg(m.cfg), plain = SE.normCfg(Object.assign({}, cur, { pat: false, patKeys: null, sr: false }));
    var all = ev.rows.filter(function (x) { return x.n >= 15; }).map(function (x) { return { key: x.key, sign: 1 }; });
    var pre = rulePick(ev);
    var tests = [{ name: 'bez patternov', cfg: plain }];
    if (cur.pat) tests.push({ name: 'teraz používané patterny', cfg: cur });
    if (all.length) tests.push({ name: 'všetky patterny (aspoň 15 prípadov)', cfg: SE.normCfg(Object.assign({}, plain, { pat: true, patKeys: all, sr: true })) });
    if (pre.length) tests.push({ name: 'výber podľa pravidiel', cfg: SE.normCfg(Object.assign({}, plain, { pat: true, patKeys: pre, sr: false })) });
    for (var q = 0; q < tests.length; q++) {
      state.learning.step = 'Test ' + (q + 1) + ' / ' + tests.length + ': ' + tests[q].name + '…'; renderLearnBox();
      await frame();
      if (state.ctx !== ctx) { state.learning = null; renderLearnBox(); return; }
      try { tests[q].res = SE.evalConfig(ctx, tests[q].cfg, K, THETA); } catch (e) { tests[q].res = null; }
      if (!tests[q].res) { state.learning = null; p.learn = p.learn.concat([{ at: Date.now(), fail: 'Na test je zatiaľ málo dát.' }]).slice(-12); savePlog(p); renderLearnBox(); return; }
    }
    var dec = null, by = 'pravidlá aplikácie', why = '';
    if (IN_CLAUDE) {
      state.learning.step = 'Claude posudzuje výsledky…'; renderLearnBox();
      try { dec = await askClaude(ev, tests, cur); by = 'Claude'; } catch (e) { dec = null; why = e && e.code === 'not_granted' ? 'Claude nedostal povolenie, rozhodli pravidlá.' : (e && e.code === 'rate_limited' ? 'Claude je teraz vyťažený, rozhodli pravidlá.' : 'Claude sa nepodarilo spýtať, rozhodli pravidlá.'); }
    }
    if (!dec) {
      dec = { use: pre, sr: false, notes: [],
        summary: pre.length ? 'Pravidlá našli ' + pre.length + ' ' + plural(pre.length, 'pattern', 'patterny', 'patternov') + ' so stálou a dosť silnou výhodou v tvojich dátach.' : 'Žiadny pattern nemá v tvojich dátach dosť silnú a stálu výhodu, aby sa mu oplatilo veriť.',
        advice: pre.length ? 'Ak ich test potvrdí, model ich začne brať do úvahy pri ďalšej predpovedi.' : 'Ďalšia predpoveď sa bude opierať o pohyb SOL a BTC ako doteraz.' };
    }
    // verify the decision on the same newest days and adopt it only if it is really better
    state.learning.step = 'Overujem rozhodnutie…'; renderLearnBox();
    await frame();
    var chosen = SE.normCfg(Object.assign({}, plain, { pat: dec.use.length > 0 || dec.sr, patKeys: dec.use, sr: dec.sr }));
    var hit = tests.filter(function (t) { return sigOf(t.cfg) === sigOf(chosen); })[0], cres = hit ? hit.res : null;
    if (!cres) { try { cres = SE.evalConfig(ctx, chosen, K, THETA); } catch (e) { cres = null; } }
    var ref = tests.filter(function (t) { return sigOf(t.cfg) === sigOf(cur); })[0].res;
    var t = cres ? pairedT(cres, ref, H) : 0, gain = cres ? (ref.ll - cres.ll) / ref.ll : 0, same = sigOf(chosen) === sigOf(cur);
    var adopt = !!cres && !same && ((chosen.pat && ref.ll - cres.ll >= 0.0003 && t <= -1) || (!chosen.pat && cres.ll <= ref.ll + 0.0002));
    if (!hit && cres) tests.push({ name: 'návrh (' + by + ')', cfg: chosen, res: cres });
    var entry = { at: Date.now(), by: by, why: why, H: H, from: tests[0].res.t1, to: tests[0].res.t2, summary: dec.summary, advice: dec.advice, notes: dec.notes, dropped: dec.dropped || [],
      use: dec.use, sr: dec.sr, same: same, adopted: adopt, gain: gain, t: t, ll: cres ? cres.ll : null, refLl: ref.ll,
      tests: tests.map(function (x) { return { name: x.name, sig: sigOf(x.cfg), ll: x.res.ll, sigN: x.res.sigN, sigHit: x.res.sigHit }; }) };
    p.learn = p.learn.concat([entry]).slice(-12);
    savePlog(p);
    state.learning = null;
    if (adopt) {
      m.ver++; m.cfg = chosen; m.since = Date.now();
      m.hist = (m.hist || []).concat([{ at: Date.now(), kind: 'patlearn', ver: m.ver, use: dec.use, sr: dec.sr }]).slice(-12);
      saveMv(m);
      step('učenie patternu: model teraz používa ' + patList(chosen));
      setBusy(true); compute();
    } else { step('učenie patternu: model ostáva ' + patList(cur)); renderPatterns(); renderVersions(); renderLog(); }
  }
  function dropPatterns() {
    var m = state.mvs[state.interval];
    if (!m || !m.cfg.pat || state.busy) return;
    m.ver++; m.cfg = SE.normCfg(Object.assign({}, m.cfg, { pat: false, patKeys: null, sr: false })); m.since = Date.now();
    m.hist = (m.hist || []).concat([{ at: Date.now(), kind: 'patoff', ver: m.ver }]).slice(-12);
    saveMv(m); step('patterny vypnuté v modeli'); setBusy(true); compute();
  }
  function renderLearnBox() {
    var el = document.getElementById('learn-box');
    if (!el) return;
    var r = state.res, p = state.plogs[state.interval], m = state.mvs[state.interval], h = '';
    var L = p && p.learn.length ? p.learn[p.learn.length - 1] : null;
    h += '<div class="lrn-hd"><span>Učenie patternu</span>' + (m ? '<span class="sub">model teraz: ' + esc(patList(m.cfg)) + '</span>' : '') + '</div>';
    if (state.learning) {
      h += '<p class="sub" style="margin:6px 0"><span class="spin" aria-hidden="true"></span>' + esc(state.learning.step) + (state.learning.chars ? ' (' + state.learning.chars + ' znakov)' : '') + '</p>';
    } else if (L && L.fail) {
      h += '<p class="sub" style="margin:6px 0">' + dhm(L.at) + ' · ' + esc(L.fail) + '</p>';
    } else if (L) {
      h += '<p class="sub" style="margin:6px 0 4px">' + dhm(L.at) + ' · posúdil ' + esc(L.by) + (L.why ? ' · ' + esc(L.why) : '') + '</p>';
      if (L.summary) h += '<p>' + esc(L.summary) + '</p>';
      if (L.advice) h += '<p><b>Pre ďalšiu predpoveď:</b> ' + esc(L.advice) + '</p>';
      var choice = L.use.length || L.sr ? patList({ pat: true, patKeys: L.use, sr: L.sr }) : 'žiadne patterny';
      var res = L.same ? 'Nič sa nemení, model už presne toto používa.' :
        (L.adopted ? (L.use.length || L.sr ? 'Test na posledných dňoch to potvrdil (chyba menšia o ' + pc(L.gain, 2, false) + '), model ich odteraz používa.' : 'Model ich už nepoužíva, bez nich bol aspoň taký dobrý.') :
        (L.ll == null ? 'Návrh sa nepodarilo otestovať, model ostáva bez zmeny.' : 'Test na posledných dňoch to nepotvrdil (' + (L.gain >= 0 ? 'lepšie len o ' + pc(L.gain, 2, false) + ', to môže byť náhoda' : 'horšie o ' + pc(-L.gain, 2, false)) + '), model ostáva bez zmeny.'));
      h += '<p><b>Návrh:</b> ' + esc(choice) + '. ' + res + '</p>';
      if (L.dropped && L.dropped.length) h += '<p class="sub">' + esc(L.by) + ' navrhol aj ' + L.dropped.map(function (k) { return esc(SE.PATTERNS[k].name); }).join(', ') + ', ale ' + (L.dropped.length > 1 ? 'majú' : 'má') + ' menej ako 15 prípadov, preto ' + (L.dropped.length > 1 ? 'ich' : 'ho') + ' appka zatiaľ nepridá.</p>';
      if (L.tests && L.tests.length) {
        var b0 = L.tests[0].ll;
        h += '<table class="ptab" style="margin-top:4px"><thead><tr><th>Test na posledných dňoch</th><th class="r">signály</th><th class="r">oproti</th></tr></thead><tbody>';
        L.tests.forEach(function (x, i) {
          var rel = (b0 - x.ll) / b0;
          h += '<tr><td>' + esc(x.name) + '</td><td class="r">' + (x.sigN ? pc(x.sigHit, 0, false) + ' z ' + x.sigN : 'žiadne') + '</td><td class="r">' + (i === 0 ? '–' : (Math.abs(rel) < 0.00005 ? '0,00 %' : '<span class="' + cls(rel) + '">' + pc(rel, 2) + '</span>')) + '</td></tr>';
        });
        h += '</tbody></table>';
      }
      if (L.notes && L.notes.length) h += '<div class="notes">' + L.notes.map(function (x) { return '<div><b>' + esc(SE.PATTERNS[x.key].name) + ':</b> ' + esc(x.text) + '</div>'; }).join('') + '</div>';
    } else h += '<p class="sub" style="margin:6px 0">' + (state.gh && !isSrv() ? 'Učenie patternu beží na GitHube: vezme' : 'Po kliknutí appka vezme') + ' dáta patternov aj z posledných 5 dní a otestuje, či by s nimi hlavný model predpovedal lepšie' +
      (IN_CLAUDE ? '. Výsledky posúdi Claude' : (state.gh ? (state.gh.learn.claude ? '. Výsledky posúdi Claude cez API kľúč' : '. Výsledky posúdia pravidlá appky') : '')) + '. Do modelu ich pridá, len ak test potvrdí zlepšenie.</p>';
    if (isSrv()) {
      h += '<div class="acts2">' + srvBtn('ucenie', 'srv-learn', 'Učenie patternu', true) + (m && m.cfg.pat ? srvBtn('vypnut', 'srv-off', 'Vypnúť patterny v modeli') : '') + '</div>';
      if (r && r.model.lite) h += '<p class="sub">Dostupné, keď bude plný model.</p>';
      el.innerHTML = h;
      srvBind('srv-learn', 'ucenie'); srvBind('srv-off', 'vypnut');
      return;
    }
    if (state.gh) {
      h += ghHowTo('učenie patternu') + '<div class="acts2">' + ghRunBtn('Učenie patternu na GitHube') + '</div>';
      if (m && m.cfg.pat) h += '<p class="sub">Vypnúť patterny v modeli: rovnako, len v poli <b>Čo urobiť</b> vyber „vypnúť patterny“.</p>';
      el.innerHTML = h;
      return;
    }
    var dis = state.learning || !r || r.model.lite || state.demo;
    h += '<div class="acts2"><button type="button" class="btn pri" id="learn-btn"' + (dis ? ' disabled' : '') + '>Učenie patternu</button>' +
      (m && m.cfg.pat ? '<button type="button" class="btn" id="pat-off">Vypnúť patterny v modeli</button>' : '') + '</div>';
    if (r && r.model.lite) h += '<p class="sub">Dostupné, keď bude plný model.</p>';
    el.innerHTML = h;
    var b = document.getElementById('learn-btn'); if (b) b.addEventListener('click', learnPatterns);
    var o = document.getElementById('pat-off'); if (o) o.addEventListener('click', dropPatterns);
  }

  // ---------------------------------------------------------------- patterns
  function patName(e) { return SE.PATTERNS[e.key].name + (e.sub ? ' (' + e.sub + ')' : ''); }
  var PV = { works: 'v tvojich dátach funguje', weak: 'slabé, môže byť náhoda', few: 'málo prípadov', reverse: 'tu skôr naopak', info: 'bez smeru' };
  function patAdvice() {
    var r = state.res, P = r.pat, H = state.H;
    if (!P) return '';
    var A = P.advice, st = P.stats.st, hd = '<div class="hd2"><span>Rada podľa patternu</span><span>' + IVTXT[state.interval] + ' · ' + spanTime(H) + '</span></div>', b = '';
    if (staleAge()) b += '<p><b>Pozor:</b> číta sa zo starých sviečok, kým ceny nechodia naživo.</p>';
    if (A.lead) {
      var e = A.lead, d = SE.PATTERNS[e.key], s = st[e.key], up = e.dir > 0, ago = r.meta.n - 1 - e.i;
      b += '<div class="nm"><span class="' + (up ? 'pos' : 'neg') + '">' + (up ? '▲' : '▼') + '</span> ' + esc(patName(e)) + '<span class="pv ' + s.verdict + '">' + PV[s.verdict] + '</span></div>';
      b += '<p>' + esc(d.txt.charAt(0).toUpperCase() + d.txt.slice(1)) + (ago ? ', pred ' + ago + ' ' + plural(ago, 'sviečkou', 'sviečkami', 'sviečkami') : ', na poslednej sviečke') + '. Podľa učebnice skôr <b>' + (up ? 'rast' : 'pokles') + '</b>.</p>';
      if (s.n >= 10) b += '<p>V tvojich dátach po ňom cena o ' + spanTime(H) + ' ' + (up ? 'stúpla' : 'klesla') + ' v <b>' + pc(s.rate, 0, false) + '</b> z ' + s.n + ' prípadov. Bez patternu ' + (up ? 'stúpne' : 'klesne') + ' v ' + pc(s.base, 0, false) + '.</p>';
      else b += '<p>V nazbieraných dátach je ho zatiaľ len ' + s.n + '×, či tu funguje, sa ešte nedá zmerať.</p>';
      var lv = [];
      if (isFinite(e.target)) lv.push((up ? e.target <= r.meta.lastClose : e.target >= r.meta.lastClose) ? 'Cieľ podľa patternu <b>' + fp(e.target) + '</b> cena už dosiahla' : 'Cieľ podľa patternu <b>' + fp(e.target) + '</b> (' + pc(e.target / r.meta.lastClose - 1, 1) + ')');
      if (isFinite(e.stop)) lv.push((lv.length ? 'neplatí' : 'Neplatí') + ', ak cena ' + (up ? 'klesne pod' : 'stúpne nad') + ' <b>' + fp(e.stop) + '</b>');
      if (lv.length) b += '<p>' + lv.join(' · ') + '.</p>';
      if (A.active.length > 1) b += '<p>Ďalšie: ' + A.active.slice(1).map(function (x) { return (x.dir > 0 ? '▲ ' : '▼ ') + esc(patName(x)); }).join(', ') + '.</p>';
      var adv = s.verdict === 'works' ? 'v minulosti tu fungoval, ber ho ako signál ' + (up ? 'nahor' : 'nadol') + ' a over ho s hlavnou predpoveďou vyššie.' :
        s.verdict === 'reverse' ? 'po tomto patterne tu cena chodila skôr opačne, nespoliehaj sa naň.' :
        'ber ho len ako doplnok, sám o sebe na obchod nestačí.';
      b += '<p class="rada"><b>Rada:</b> ' + adv + ' Spolu podľa patternov šanca rastu <b>' + pc(A.p, 0, false) + '</b> (bežne ' + pc(A.p0, 0, false) + ').</p>';
    } else {
      b += '<div class="nm">Teraz žiadny výrazný pattern</div>';
      if (A.prev) b += '<p>Posledný: ' + (A.prev.dir > 0 ? '▲ ' : '▼ ') + esc(patName(A.prev)) + ' pred ' + A.ago + ' ' + plural(A.ago, 'sviečkou', 'sviečkami', 'sviečkami') + '.</p>';
      var sr = [];
      if (A.sup) sr.push('podpora <b>' + fp(A.sup) + '</b> (' + pc(A.sup / r.meta.lastClose - 1, 1) + ')');
      if (A.res) sr.push('odpor <b>' + fp(A.res) + '</b> (' + pc(A.res / r.meta.lastClose - 1, 1) + ')');
      if (sr.length) b += '<p>Najbližšia ' + sr.join(', ') + '.</p>';
      b += '<p class="rada"><b>Rada:</b> ' + (sr.length ? 'sleduj, či cena prerazí odpor alebo podporu. Kým sa pattern neukáže, nie je čo čítať.' : 'graf je zatiaľ bez čitateľného tvaru.') + '</p>';
    }
    return '<div class="padv">' + hd + b + '</div>';
  }
  function renderPatterns() {
    var el = document.querySelector('#c-pat .bd'), tag = $('#pat-tag'), r = state.res;
    if (!el || !r || !r.pat) return;
    var P = r.pat, st = P.stats.st, H = state.H, h = '', pl = state.plogs[state.interval];
    tag.textContent = num(P.ev.length, 0) + ' v histórii';
    h += '<p class="sub" style="margin:2px 0 8px">Patterny appka len číta a sleduje, ako vychádzajú. Hlavná predpoveď ich použije, až keď to schváli učenie patternu nižšie.</p>';
    // journal: newest 5-day report, then the learning box right next to it
    var rep = pl && pl.reports.length ? pl.reports[pl.reports.length - 1] : null;
    h += '<div class="sub" style="margin:4px 0 4px"><b>Hodnotenie za posledných 5 dní</b>' + (rep ? ' · zapísané ' + dhm(rep.at) : '') + '</div>';
    if (rep) {
      var tot = 0, ok = 0;
      rep.rows.forEach(function (x) { tot += x.n5; ok += x.k5; });
      h += '<p class="sub" style="margin-bottom:4px">' + dhm(rep.from) + ' – ' + dhm(rep.to) + ' · ' + tot + ' ' + plural(tot, 'vyhodnotený pattern', 'vyhodnotené patterny', 'vyhodnotených patternov') + ', smerom patternu išla cena v ' + (tot ? pc(ok / tot, 0, false) : '–') + ' prípadov (o ' + spanTime(rep.H) + ').</p>';
      if (rep.rows.length) {
        h += '<table class="ptab"><thead><tr><th>Pattern</th><th class="r">5 dní</th><th class="r">celkovo</th><th class="r">bežne</th></tr></thead><tbody>';
        rep.rows.slice().sort(function (a, b) { return b.n5 - a.n5; }).forEach(function (x) {
          var d = SE.PATTERNS[x.key], r5 = x.k5 / x.n5;
          h += '<tr><td><span class="' + (d.dir > 0 ? 'pos' : 'neg') + '">' + (d.dir > 0 ? '▲' : '▼') + '</span> ' + esc(d.name) + '</td><td class="r ' + (r5 > x.base ? 'pos' : (r5 < x.base ? 'neg' : '')) + '">' + x.k5 + ' z ' + x.n5 + '</td><td class="r">' + pc(x.rate, 0, false) + ' z ' + x.n + '</td><td class="r">' + pc(x.base, 0, false) + '</td></tr>';
        });
        h += '</tbody></table>';
      }
      if (pl.reports.length > 1) h += '<p class="sub" style="margin-top:4px">Staršie zápisy: ' + pl.reports.slice(0, -1).slice(-4).reverse().map(function (x) {
        var t2 = 0, k2 = 0; x.rows.forEach(function (y) { t2 += y.n5; k2 += y.k5; });
        return dateTxt(x.at) + ' ' + (t2 ? pc(k2 / t2, 0, false) + ' z ' + t2 : '–');
      }).join(' · ') + '</p>';
      h += '<p class="sub" style="margin-top:4px">„5 dní“ = koľko z patternov za posledných 5 dní vyšlo, „celkovo“ = za celú históriu. Ďalší zápis: ' + (pl.next > Date.now() ? dateTxt(pl.next) : 'pri najbližšom prepočte') + '</p>';
    } else h += '<p class="sub">Prvý zápis sa urobí pri najbližšom prepočte.</p>';
    h += '<div id="learn-box" class="lrn"></div>';
    // all history
    var keys = Object.keys(st).filter(function (k) { return st[k].n > 0 && SE.PATTERNS[k].dir; }).sort(function (a, b) { return st[b].n - st[a].n; });
    h += '<div class="sub" style="margin:14px 0 6px"><b>Celá história</b> · <b>vyšlo</b> = ako často išla cena o ' + spanTime(H) + ' smerom patternu, <b>bežne</b> = ako často tým smerom išla aj bez neho</div>';
    if (keys.length) {
      h += '<table class="ptab"><thead><tr><th>Pattern</th><th class="r">prípady</th><th class="r">vyšlo</th><th class="r">bežne</th></tr></thead><tbody>';
      keys.forEach(function (k) {
        var s2 = st[k], d = SE.PATTERNS[k], few = s2.verdict === 'few';
        h += '<tr' + (few ? ' class="few"' : '') + '><td><span class="' + (d.dir > 0 ? 'pos' : 'neg') + '">' + (d.dir > 0 ? '▲' : '▼') + '</span> ' + esc(d.name) + (s2.verdict === 'works' || s2.verdict === 'reverse' ? '<span class="pv ' + s2.verdict + '">' + PV[s2.verdict] + '</span>' : '') + '</td>' +
          '<td class="r">' + s2.n + '</td><td class="r ' + (few ? '' : (s2.rate > s2.base ? 'pos' : (s2.rate < s2.base ? 'neg' : ''))) + '">' + pc(s2.rate, 0, false) + '</td><td class="r">' + pc(s2.base, 0, false) + '</td></tr>';
      });
      h += '</tbody></table>';
      if (keys.some(function (k) { return st[k].verdict === 'few'; })) h += '<p class="sub" style="margin-top:4px">Sivé riadky majú menej ako 10 prípadov, tie sa ešte nedajú posúdiť.</p>';
    } else h += '<p class="sub">Zatiaľ žiadny vyhodnotený pattern.</p>';
    var recent = P.ev.filter(function (e) { return e.dir; }).slice(-6).reverse();
    if (recent.length) {
      h += '<div class="sub" style="margin:12px 0 2px"><b>Posledné patterny na grafe</b></div>';
      recent.forEach(function (e) {
        var ok2 = e.out == null ? null : (e.dir > 0 ? e.out > 0 : e.out < 0);
        h += '<div class="rowl"><span>' + dhm(e.t) + ' <span class="' + (e.dir > 0 ? 'pos' : 'neg') + '">' + (e.dir > 0 ? '▲' : '▼') + '</span> ' + esc(patName(e)) + '</span><span>' +
          (ok2 == null ? '<span style="color:var(--cy)">čaká</span>' : (ok2 ? '<span class="pos">✓ ' : '<span class="neg">× ') + pc(Math.exp(e.out) - 1, 1) + '</span>') + '</span></div>';
      });
    }
    el.innerHTML = h;
    renderLearnBox();
  }

  // ---------------------------------------------------------------- chart
  var COL = {};
  function colors() {
    var cs = getComputedStyle(document.documentElement);
    ['bg', 'panel', 'line', 'line-2', 'ink', 'ink-2', 'ink-3', 'cy', 'up', 'down', 'warn'].forEach(function (k) { COL[k] = cs.getPropertyValue('--' + k).trim(); });
  }
  function rgba(hex, a) {
    var n = parseInt(hex.replace('#', ''), 16);
    return 'rgba(' + ((n >> 16) & 255) + ',' + ((n >> 8) & 255) + ',' + (n & 255) + ',' + a + ')';
  }
  function ticks(min, max, cnt) {
    var st0 = (max - min) / cnt, mag = Math.pow(10, Math.floor(Math.log10(st0))), e = st0 / mag;
    var stp = (e >= 7.5 ? 10 : e >= 3.5 ? 5 : e >= 1.5 ? 2 : 1) * mag, out = [];
    for (var v = Math.ceil(min / stp) * stp; v <= max + stp * 1e-9; v += stp) out.push(v);
    return out;
  }
  var LY = null;
  function drawChart() {
    var r = state.res, cv = $('#chart'), wrap = $('#cwrap');
    if (!r) return;
    var W = wrap.clientWidth, Hc = wrap.clientHeight, dpr = window.devicePixelRatio || 1;
    cv.width = Math.round(W * dpr); cv.height = Math.round(Hc * dpr);
    var ctx = cv.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, Hc);
    var H = r.meta.H, padL = 6, padR = 62, padT = 30, padB = 22, pw = W - padL - padR, ph = Hc - padT - padB;
    var nH = Math.max(24, Math.min(r.hist.c.length, Math.floor(pw / (W < 640 ? 4.6 : 7)) - H));
    var slots = nH + H, sw = pw / slots, h0 = r.hist.c.length - nH, hi = r.hist, b = r.fc.bands, i;
    var lo = Infinity, top = -Infinity, f = state.forming.sol;
    for (i = h0; i < hi.c.length; i++) { lo = Math.min(lo, hi.l[i]); top = Math.max(top, hi.h[i]); }
    for (i = 0; i < H; i++) { lo = Math.min(lo, b.p5[i]); top = Math.max(top, b.p95[i]); }
    if (f) { lo = Math.min(lo, f.l); top = Math.max(top, f.h); }
    var PA = r.pat && r.pat.advice, lead = PA && PA.lead, span0 = top - lo;
    if (lead && state.showPat) [lead.target, lead.stop].forEach(function (v) { if (isFinite(v) && v > lo - span0 * 0.6 && v < top + span0 * 0.6) { lo = Math.min(lo, v); top = Math.max(top, v); } });
    var pad = (top - lo) * 0.06; lo -= pad; top += pad;
    var X = function (k) { return padL + (k + 0.5) * sw; }, Y = function (v) { return padT + (top - v) / (top - lo) * ph; };
    LY = { padL: padL, pw: pw, ph: ph, padT: padT, sw: sw, nH: nH, H: H, h0: h0, W: W, X: X };
    var font = getComputedStyle(document.body).fontFamily;
    ctx.font = '10.5px ' + font;

    // grid + axis
    ctx.textBaseline = 'middle'; ctx.textAlign = 'left';
    ticks(lo, top, 5).forEach(function (v) {
      var y = Math.round(Y(v)) + 0.5;
      ctx.strokeStyle = rgba(COL.line, 1); ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(padL + pw, y); ctx.stroke();
      ctx.fillStyle = COL['ink-3']; ctx.fillText(fp(v), padL + pw + 8, y);
    });
    ctx.textAlign = 'center'; ctx.textBaseline = 'alphabetic';
    var day = r.meta.dt >= 3600000, every = Math.max(1, Math.ceil((day ? 74 : 52) / sw));
    for (i = 0; i < slots; i += every) {
      var tt = i < nH ? hi.t[h0 + i] : r.fc.t[i - nH], dd = new Date(tt);
      ctx.fillText(day ? dd.getDate() + '.' + (dd.getMonth() + 1) + '. ' + p2(dd.getHours()) + 'h' : hm(tt), X(i), Hc - 6);
    }

    // the NOW beam (after the reference: a vertical glow where history ends)
    var xN = padL + nH * sw, c0 = r.meta.lastClose, x0 = X(nH - 1);
    var g = ctx.createLinearGradient(xN, 0, padL + pw, 0);
    g.addColorStop(0, rgba(COL.cy, 0.10)); g.addColorStop(1, rgba(COL.cy, 0.02));
    ctx.fillStyle = g; ctx.fillRect(xN, padT, padL + pw - xN, ph);
    var beam = ctx.createLinearGradient(xN - 14, 0, xN + 14, 0);
    beam.addColorStop(0, rgba(COL.cy, 0)); beam.addColorStop(0.5, rgba(COL.cy, 0.28)); beam.addColorStop(1, rgba(COL.cy, 0));
    ctx.fillStyle = beam; ctx.fillRect(xN - 14, padT, 28, ph);
    ctx.strokeStyle = rgba(COL.cy, 0.8); ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(Math.round(xN) + 0.5, padT); ctx.lineTo(Math.round(xN) + 0.5, padT + ph); ctx.stroke();
    ctx.font = '10px ' + font;
    var nowTxt = staleAge() ? 'POSLEDNÉ DÁTA' : 'TERAZ', tw = ctx.measureText(nowTxt).width + 12;
    ctx.fillStyle = COL.bg; ctx.strokeStyle = rgba(COL.cy, 0.8);
    ctx.fillRect(xN - tw / 2, padT - 20, tw, 16); ctx.strokeRect(xN - tw / 2 + 0.5, padT - 19.5, tw - 1, 15);
    ctx.fillStyle = COL.ink; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText(nowTxt, xN, padT - 12);
    ctx.font = '10.5px ' + font;

    // forecast bands, sample paths, typical path as ghost candles, glowing median
    function band(a, z, al) {
      ctx.beginPath(); ctx.moveTo(x0, Y(c0));
      for (var q = 0; q < H; q++) ctx.lineTo(X(nH + q), Y(z[q]));
      for (q = H - 1; q >= 0; q--) ctx.lineTo(X(nH + q), Y(a[q]));
      ctx.closePath(); ctx.fillStyle = rgba(COL.cy, al); ctx.fill();
    }
    band(b.p10, b.p90, 0.11); band(b.p25, b.p75, 0.17);
    r.fc.samples.slice(0, 22).forEach(function (pth) {
      ctx.beginPath(); ctx.moveTo(x0, Y(c0));
      for (var q = 0; q < H; q++) ctx.lineTo(X(nH + q), Y(pth[q]));
      ctx.strokeStyle = rgba(COL.cy, 0.10); ctx.lineWidth = 1; ctx.stroke();
    });
    var rep = r.fc.rep, cw = Math.max(1.5, Math.min(9, sw * 0.64));
    for (i = 0; i < H; i++) {
      var xc = X(nH + i), yT = Y(Math.max(rep.o[i], rep.c[i])), yB = Y(Math.min(rep.o[i], rep.c[i]));
      ctx.strokeStyle = rgba(COL.cy, 0.65); ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(Math.round(xc) + 0.5, Y(rep.h[i])); ctx.lineTo(Math.round(xc) + 0.5, Y(rep.l[i])); ctx.stroke();
      ctx.fillStyle = rep.c[i] >= rep.o[i] ? rgba(COL.cy, 0.12) : rgba(COL.cy, 0.45);
      ctx.fillRect(xc - cw / 2, yT, cw, Math.max(1, yB - yT));
      ctx.strokeRect(xc - cw / 2 + 0.5, yT + 0.5, Math.max(0, cw - 1), Math.max(0, yB - yT - 1));
    }
    ctx.save(); ctx.shadowColor = rgba(COL.cy, 0.9); ctx.shadowBlur = 10;
    ctx.beginPath(); ctx.moveTo(x0, Y(c0));
    for (i = 0; i < H; i++) ctx.lineTo(X(nH + i), Y(b.p50[i]));
    ctx.strokeStyle = COL.cy; ctx.lineWidth = 2; ctx.stroke(); ctx.restore();
    // glow disc where the candles enter the model
    var rg = ctx.createRadialGradient(xN, Y(c0), 1, xN, Y(c0), 22);
    rg.addColorStop(0, rgba(COL.cy, 0.75)); rg.addColorStop(0.35, rgba(COL.cy, 0.25)); rg.addColorStop(1, rgba(COL.cy, 0));
    ctx.fillStyle = rg; ctx.beginPath(); ctx.ellipse(xN, Y(c0), 22, 13, 0, 0, Math.PI * 2); ctx.fill();

    // history candles
    for (i = 0; i < nH; i++) candle(ctx, X(i), cw, hi.o[h0 + i], hi.h[h0 + i], hi.l[h0 + i], hi.c[h0 + i], Y, 1);
    if (f) candle(ctx, X(nH), cw, f.o, f.h, f.l, f.c, Y, 0.75);

    // patterns: markers where they completed, lines of the newest one with its target and stop, support and resistance
    if (r.pat && state.showPat) {
      var slot = new Map();
      for (i = 0; i < nH; i++) slot.set(hi.t[h0 + i], i);
      var xt = function (t) { var kk = slot.get(t); return kk === undefined ? (t < hi.t[h0] ? X(0) : null) : X(kk); };
      ctx.save(); ctx.font = '9px ' + font; ctx.lineWidth = 1;
      [[PA && PA.sup, COL.up, 'podpora'], [PA && PA.res, COL.down, 'odpor']].forEach(function (z) {
        if (!z[0] || z[0] < lo || z[0] > top) return;
        var yy = Math.round(Y(z[0])) + 0.5;
        ctx.setLineDash([5, 4]); ctx.strokeStyle = rgba(z[1], 0.45);
        ctx.beginPath(); ctx.moveTo(padL, yy); ctx.lineTo(xN, yy); ctx.stroke(); ctx.setLineDash([]);
        var lw = ctx.measureText(z[2]).width + 6;
        ctx.fillStyle = rgba(COL.bg, 0.75); ctx.fillRect(padL, yy - 13, lw, 11);
        ctx.fillStyle = rgba(z[1], 0.9); ctx.textAlign = 'left'; ctx.textBaseline = 'bottom'; ctx.fillText(z[2], padL + 3, yy - 2);
      });
      if (lead) {
        ctx.setLineDash([4, 3]); ctx.strokeStyle = rgba(COL.warn, 0.9); ctx.lineWidth = 1.2;
        (lead.lines || []).forEach(function (ln) {
          var x1 = xt(ln.t1), x2 = xt(ln.t2);
          if (x1 == null || x2 == null) return;
          ctx.beginPath(); ctx.moveTo(x1, Y(ln.p1)); ctx.lineTo(x2, Y(ln.p2)); ctx.stroke();
        });
        var xe = xt(lead.t), lc = lead.dir > 0 ? COL.up : COL.down;
        [[lead.target, lc, 'cieľ'], [lead.stop, COL['ink-2'], 'stop']].forEach(function (z) {
          if (!isFinite(z[0]) || z[0] < lo || z[0] > top || xe == null) return;
          var yy = Math.round(Y(z[0])) + 0.5;
          ctx.setLineDash([2, 3]); ctx.strokeStyle = rgba(z[1], 0.85); ctx.lineWidth = 1;
          ctx.beginPath(); ctx.moveTo(xe, yy); ctx.lineTo(padL + pw, yy); ctx.stroke(); ctx.setLineDash([]);
          var tx = z[2] + ' ' + fp(z[0]), tw2 = ctx.measureText(tx).width + 6;
          ctx.fillStyle = rgba(COL.bg, 0.8); ctx.fillRect(padL + pw - tw2 - 1, yy - 13, tw2, 11);
          ctx.fillStyle = z[1]; ctx.textAlign = 'right'; ctx.textBaseline = 'bottom'; ctx.fillText(tx, padL + pw - 3, yy - 2);
        });
        ctx.setLineDash([]);
      }
      var stack = {};
      r.pat.ev.forEach(function (e) {
        var kk = slot.get(e.t);
        if (kk === undefined) return;
        var n0 = stack[kk] = (stack[kk] || 0) + 1, xs = X(kk), up = e.dir > 0, col = up ? COL.up : COL.down;
        if (!e.dir) {
          ctx.fillStyle = rgba(COL['ink-2'], 0.8); ctx.beginPath(); ctx.arc(xs, Y(hi.h[h0 + kk]) - 4 - (n0 - 1) * 9, 1.6, 0, 7); ctx.fill();
          return;
        }
        var big = e.kind === 'g', sz = big ? 4.2 : 3, y0 = up ? Y(hi.l[h0 + kk]) + 4 + (n0 - 1) * 10 : Y(hi.h[h0 + kk]) - 4 - (n0 - 1) * 10;
        tri(ctx, xs, y0, up, col, sz);
        if (big || e === lead) {
          ctx.fillStyle = col; ctx.textAlign = 'center'; ctx.textBaseline = up ? 'top' : 'bottom';
          ctx.fillText(SE.PATTERNS[e.key].short, xs, up ? y0 + sz * 1.6 + 1 : y0 - sz * 1.6 - 1);
        }
      });
      ctx.restore();
    }

    // price tags
    var cur = f ? f.c : c0, yl = Math.round(Y(cur)) + 0.5;
    ctx.setLineDash([2, 3]); ctx.strokeStyle = rgba(COL.ink, 0.4);
    ctx.beginPath(); ctx.moveTo(padL, yl); ctx.lineTo(padL + pw, yl); ctx.stroke(); ctx.setLineDash([]);
    tag(ctx, fp(cur), padL + pw + 2, yl, COL.ink, COL.bg, padR);
    var ym = Y(b.p50[H - 1]);
    if (Math.abs(ym - yl) > 17) tag(ctx, fp(b.p50[H - 1]), padL + pw + 2, ym, COL.cy, COL.bg, padR);

    (state.gaps || []).forEach(function (gt) {
      for (var gi = 1; gi < nH; gi++) if (hi.t[h0 + gi] === gt) {
        var xg = Math.round(padL + gi * sw) + 0.5;
        ctx.save(); ctx.setLineDash([2, 4]); ctx.strokeStyle = rgba(COL['ink-3'], 0.9);
        ctx.beginPath(); ctx.moveTo(xg, padT); ctx.lineTo(xg, padT + ph); ctx.stroke(); ctx.restore();
        ctx.fillStyle = COL['ink-3']; ctx.textAlign = 'center'; ctx.textBaseline = 'alphabetic'; ctx.fillText('medzera', xg, padT + ph - 4);
      }
    });
    if (state.demo) {
      ctx.save(); ctx.font = '600 ' + Math.round(Math.min(64, W / 7)) + 'px ' + font; ctx.fillStyle = rgba(COL.ink, 0.06);
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText('UKÁŽKA', padL + pw / 2, padT + ph / 2); ctx.restore();
    }
    if (state.hover != null) {
      var xh = Math.round(X(state.hover)) + 0.5;
      ctx.strokeStyle = rgba(COL.ink, 0.35); ctx.beginPath(); ctx.moveTo(xh, padT); ctx.lineTo(xh, padT + ph); ctx.stroke();
    }
  }
  function tri(ctx, x, y, up, col, s) {
    ctx.fillStyle = col; ctx.beginPath();
    if (up) { ctx.moveTo(x, y); ctx.lineTo(x - s, y + s * 1.6); ctx.lineTo(x + s, y + s * 1.6); }
    else { ctx.moveTo(x, y); ctx.lineTo(x - s, y - s * 1.6); ctx.lineTo(x + s, y - s * 1.6); }
    ctx.closePath(); ctx.fill();
  }
  function candle(ctx, xc, cw, o, h, l, c, Y, al) {
    var col = c >= o ? COL.up : COL.down;
    ctx.globalAlpha = al; ctx.strokeStyle = col; ctx.fillStyle = col; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(Math.round(xc) + 0.5, Y(h)); ctx.lineTo(Math.round(xc) + 0.5, Y(l)); ctx.stroke();
    var yT = Y(Math.max(o, c)), yB = Y(Math.min(o, c));
    ctx.fillRect(xc - cw / 2, yT, cw, Math.max(1, yB - yT));
    ctx.globalAlpha = 1;
  }
  function tag(ctx, txt, x, y, bg, fg, padR) {
    var w = Math.min(ctx.measureText(txt).width + 10, padR - 4);
    ctx.fillStyle = bg; ctx.fillRect(x, y - 9, w, 18);
    ctx.fillStyle = fg; ctx.textAlign = 'left'; ctx.textBaseline = 'middle'; ctx.fillText(txt, x + 5, y + 0.5);
  }
  function onHover(ev) {
    if (!LY || !state.res) return;
    var rect = $('#chart').getBoundingClientRect(), x = ev.clientX - rect.left, L = LY;
    var k = Math.floor((x - L.padL) / L.sw);
    if (k < 0 || k >= L.nH + L.H || x > L.padL + L.pw) { hideTip(); return; }
    state.hover = k; drawChart();
    var r = state.res, h;
    if (k < L.nH) {
      var i = L.h0 + k, o = r.hist.o[i], c = r.hist.c[i];
      h = '<b>' + dhm(r.hist.t[i]) + '</b><br>otvorenie ' + fp(o) + '<br>max ' + fp(r.hist.h[i]) + ' · min ' + fp(r.hist.l[i]) + '<br>zatvorenie ' + fp(c) + ' <span class="' + cls(c / o - 1) + '">' + pc(c / o - 1, 2) + '</span>';
      if (r.pat) r.pat.ev.forEach(function (e) { if (e.t === r.hist.t[i]) h += '<br><span class="' + (e.dir > 0 ? 'pos' : (e.dir < 0 ? 'neg' : '')) + '">' + (e.dir > 0 ? '▲ ' : (e.dir < 0 ? '▼ ' : '● ')) + esc(patName(e)) + '</span>'; });
    } else {
      var q = k - L.nH, b = r.fc.bands, c0 = r.meta.lastClose;
      h = '<b>predpoveď +' + (q + 1) + ' · ' + dhm(r.fc.t[q]) + '</b><br>najskôr ' + fp(b.p50[q]) + ' <span class="' + cls(b.p50[q] / c0 - 1) + '">' + pc(b.p50[q] / c0 - 1, 2) + '</span><br>80 % pásmo ' + fp(b.p10[q]) + ' – ' + fp(b.p90[q]) + '<br>šanca nad ' + fp(c0) + ': ' + pc(r.fc.pUpStep[q], 0, false);
    }
    var tip = $('#tip');
    tip.innerHTML = h; tip.style.display = 'block';
    var tw = tip.offsetWidth, left = L.X(k) + 12;
    if (left + tw > L.W - 4) left = L.X(k) - tw - 12;
    tip.style.left = Math.max(4, left) + 'px';
  }
  function hideTip() { $('#tip').style.display = 'none'; if (state.hover != null) { state.hover = null; drawChart(); } }

  // ---------------------------------------------------------------- tiles and cards
  function renderChartHead() {
    var r = state.res;
    $('#chart-hd').innerHTML = '<span class="chip cy">PREDIKCIA · ' + state.H + ' sviečok · ' + spanTime(state.H) + '</span>' +
      '<span class="chip">sviečky → model → ' + (r ? r.meta.M : 400) + ' ciest</span>' + (state.demo ? '<span class="chip">UKÁŽKA</span>' : '') +
      '<button type="button" class="chip btnchip" id="show-pat" aria-pressed="' + state.showPat + '">' + (state.showPat ? 'Hide pattern' : 'Show pattern') + '</button>';
    $('#legend').innerHTML = '<span><i style="background:var(--up)"></i>rast</span><span><i style="background:var(--down)"></i>pokles</span>' +
      '<span><i style="background:var(--cy);height:2px"></i>najpravdepodobnejšia cesta</span>' +
      '<span><i style="background:color-mix(in srgb,var(--cy) 30%,transparent)"></i>pásmo 50 %</span>' +
      '<span><i style="background:color-mix(in srgb,var(--cy) 14%,transparent)"></i>pásmo 80 %</span>' +
      '<span><i style="background:transparent;border:1px solid var(--cy)"></i>typické sviečky predpovede</span>' +
      (state.showPat ? '<span><b class="pos" style="margin-right:4px">▲</b><b class="neg" style="margin-right:6px">▼</b>pattern (rast / pokles)</span>' +
      '<span><i style="background:transparent;border-top:1px dashed var(--warn);height:0;width:14px"></i>čiary patternu, cieľ a stop</span>' : '');
  }
  function renderTiles() {
    var r = state.res, s = r.signal, b = r.fc.bands, H = state.H, c0 = r.meta.lastClose;
    $('#t-next').innerHTML = '<div class="t"><span>Ďalších ' + H + ' · medián</span></div>' +
      '<div class="big ' + cls(s.median) + '">' + fp(b.p50[H - 1]) + '</div>' +
      '<div class="row"><span>zmena</span><span class="' + cls(s.median) + '">' + pc(s.median, 2) + '</span></div>' +
      '<div class="row"><span>p90 horná</span><span>' + fp(b.p90[H - 1]) + '</span></div>' +
      '<div class="row"><span>p10 dolná</span><span>' + fp(b.p10[H - 1]) + '</span></div>' +
      '<div class="row"><span>rozpätie</span><span>' + pc(b.p90[H - 1] / b.p10[H - 1] - 1, 1, false) + '</span></div>' +
      '<div class="ex">Najpravdepodobnejšia cena o ' + spanTime(H) + '. 8 z 10 ciest skončí medzi p10 a p90.</div>';
    var M = r.meta.M, up = s.upPaths, dots = '';
    for (var i = 0; i < M; i++) dots += '<i style="background:' + (i < up ? 'var(--up)' : 'var(--down)') + ';opacity:' + (i < up ? 0.85 : 0.75) + '"></i>';
    $('#t-paths').innerHTML = '<div class="t"><span>Cesty · ' + M + '</span></div>' +
      '<div class="row"><span class="pos">▲ hore ' + up + '</span><span class="neg">▼ dole ' + (M - up) + '</span></div>' +
      '<div class="dotgrid" aria-hidden="true">' + dots + '</div>' +
      '<div class="ex">Každá bodka je jedna simulovaná budúcnosť. Zelené skončia vyššie ako teraz.</div>';
    var wf = r.wf, bt = state.bt, v = verdict(), rd = rounds(), boxes = '';
    var last = rd ? rd.last : [];
    for (var k = 0; k < 5; k++) {
      var x = last[k];
      boxes += x === undefined ? '<span>R' + (k + 1) + '</span>' : (x === null ? '<span class="run">R' + (k + 1) + ' …</span>' : '<span class="' + (x.dir ? 'hit' : 'miss') + '">R' + (k + 1) + (x.dir ? ' ✓' : ' ×') + '</span>');
    }
    $('#t-acc').innerHTML = '<div class="t"><span>Presnosť · test</span><span>' + (rd && rd.n ? 'live ' + rd.dir + '/' + rd.n : 'live') + '</span></div>' +
      (wf ? '<div class="big">' + Math.round(100 * wf.hit) + '<span class="sub"> / 100 smer</span></div>' +
        '<div class="row"><span>v pásme 80 %</span><span>' + Math.round(100 * wf.cov80) + ' / 100</span></div>' +
        '<div class="row"><span>signály L/S</span><span>' + (bt && bt.sigN ? Math.round(100 * bt.sigHit) + ' / 100 ±' + Math.round(100 * bt.sigCI) : 'žiadne') + '</span></div>'
        : '<div class="big">–</div><div class="ex">Málo histórie na test.</div>') +
      '<span class="verdict ' + v.k + '">' + v.txt + '</span>' +
      '<div class="rounds">' + boxes + '</div>' +
      '<div class="ex">Test na histórii, ktorú model nevidel. 50 / 100 = hod mincou. R1–R5 = posledné predpovede ' + (state.gh ? W('zapísané na serveri', 'zapísané na GitHube') : 'v tomto prehliadači') + '.</div>';
    var g = r.regime, vr = g.volRatio, risk = vr < 0.75 ? 'nízke' : vr > 1.3 ? 'vysoké' : 'stredné';
    var trend = g.erS >= 0.35 ? 'TREND ' + (g.dirS > 0 ? '↑' : '↓') : (g.erS <= 0.15 ? 'BOČNÝ' : 'ZMIEŠANÝ');
    $('#t-reg').innerHTML = '<div class="t"><span>Režim · z ' + M + ' ciest</span></div>' +
      '<div class="big">' + trend + '</div>' +
      '<div class="row"><span>rovnaký smer</span><span>' + pc(g.agree, 0, false) + '</span></div>' +
      '<div class="row"><span>rozptyl → riziko</span><span>' + risk + '</span></div>' +
      '<div class="row"><span>pohyb za 48 sviečok</span><span class="' + cls(g.retS48) + '">' + pc(g.retS48, 1) + '</span></div>' +
      '<div class="ex">Bočný = cena sa točí v pásme. Trend = ide jedným smerom. Vysoké riziko = väčšie výkyvy, dávaj menšie pozície.</div>';
  }
  function renderBtc() {
    var r = state.res, g = r.regime, sc = r.scen, f = state.forming.btc;
    var bnow = f ? f.c : r.meta.btcClose;
    var tie = g.corr >= 0.7 ? 'silno' : g.corr >= 0.4 ? 'stredne' : 'slabo';
    var lead = g.leadBS - g.leadSB > 0.02 && g.leadBS > 0.02 ? 'BTC sa zvyčajne pohne o sviečku skôr' : 'nikto výrazne nepredbieha';
    $('#btc-tag').textContent = 'BTC ' + fp(bnow);
    function line(lab, s) { return '<div><span class="lab">' + lab + ' <span class="' + cls(s.btc) + '">' + pc(s.btc, 1) + '</span></span><span class="' + cls(s.sol) + '">SOL ' + pc(s.sol, 1) + '</span><span class="sub">rast ' + pc(s.pUp, 0, false) + '</span></div>'; }
    document.querySelector('#c-btc .bd').innerHTML =
      '<div class="rowl"><span>BTC za 48 sviečok</span><span class="' + cls(g.retB48) + '">' + pc(g.retB48, 2) + '</span></div>' +
      '<div class="rowl"><span>SOL sa hýbe ako BTC</span><span>× ' + num(g.beta, 2) + '</span></div>' +
      '<div class="rowl"><span>Spolu sa hýbu</span><span>' + tie + ' (' + num(g.corr, 2) + ')</span></div>' +
      '<div class="rowl"><span>Kto je prvý</span><span>' + lead + '</span></div>' +
      '<div class="sub" style="margin-top:10px">Čo robí SOL v cestách, keď BTC ' + spanTime(state.H) + ':</div>' +
      '<div class="scen">' + line('BTC padá', sc[0]) + line('BTC stojí', sc[2]) + line('BTC rastie', sc[4]) + '</div>' +
      '<p class="sub" style="margin-top:8px">× ' + num(g.beta, 2) + ' znamená: keď BTC klesne o 1 %, SOL v priemere o ' + num(g.beta, 2) + ' %.</p>';
  }
  function renderModel() {
    var r = state.res, m = r.model;
    $('#model-tag').innerHTML = '<span class="pos">● načítaný</span>';
    var rows = [
      ['model', 'SOL-Stat · GARCH + BTC'],
      ['zdroj', esc(state.srcName) + (state.demo ? '' : state.mode === 'claude' ? ' · konektor v Claude' : (state.ghFallback ? ' · uložené posledným behom' : (isSrv() ? '' : ' · verejné API · bez účtu')))],
      ['história', num(r.meta.n, 0) + ' sviečok'],
      ['tréning', m.lite ? 'málo dát' : num(m.trainRows, 0) + ' sviečok'],
      ['variant', state.mvs[state.interval] ? 'v' + state.mvs[state.interval].ver + ' · ' + esc(cfgLabel(m.cfg)) : esc(cfgLabel(m.cfg))],
      ['patterny', r.pat ? num(r.pat.ev.length, 0) + ' v histórii' : '–'],
      ['horizont', state.H + ' sviečok'],
      ['cesty', r.meta.M + ''],
      ['test', r.wf ? num(r.wf.n, 0) + ' bodov' : '–'],
      ['beží', 'v tvojom prehliadači · ' + r.meta.ms + ' ms' + (state.gh ? W(' · na serveri nonstop', ' · na GitHube každých ~' + (state.gh.learn.every || 5) + ' min') : '')]
    ];
    document.querySelector('#c-model .bd').innerHTML = rows.map(function (x) { return '<div class="rowl"><span>' + x[0] + '</span><span>' + x[1] + '</span></div>'; }).join('');
  }
  function renderLog() {
    var r = state.res, el = $('#log'), lines = state.steps.map(function (s) { return s; });
    if (r) r.log.forEach(function (l) { lines.push({ txt: l.msg, ok: l.ok }); });
    $('#log-tag').innerHTML = '<span class="who">◆ SOL-Stat</span> · ' + (state.lastTick ? 'tick ' + hm(state.lastTick) : 'ukážka');
    el.innerHTML = lines.map(function (l, i) { return '<div class="ln"><span class="n">' + p2(i + 1) + '</span><span>' + esc(l.txt) + '</span><span class="' + (l.ok ? 'ok' : 'n') + '">' + (l.ok ? 'ok' : '·') + '</span></div>'; }).join('');
  }
  function renderBar() {
    var meta = $('#meta'), live = $('#live'), last = $('#last');
    meta.textContent = 'SOLUSDT · ' + IVTXT[state.interval] + (state.srcName ? ' · ' + state.srcName : '');
    var claudeLive = state.mode !== 'claude' || cdc.status === 'live';
    if (state.demo) { live.className = 'live off'; live.textContent = 'ukážka'; }
    else if (state.res && state.ghFallback) { live.className = 'live off'; live.textContent = W('server ', 'GitHub ') + hm(state.ghFile || Date.now()); }
    else if (state.res && claudeLive) { live.className = cdc.liveErr ? 'live off' : 'live'; live.textContent = cdc.liveErr ? 'live · výpadok' : 'live'; }
    else { live.className = 'live off'; live.textContent = state.busy ? 'načítavam' : 'offline'; }
    if (!state.sol || !state.sol.c.length) { last.innerHTML = ''; return; }
    var rs = rawSol(), n = rs.c.length, f = state.forming.sol, cur = f ? f.c : rs.c[n - 1], ref = null, j;
    for (j = n - 1; j >= 0; j--) if (rs.t[j] <= rs.t[n - 1] - 86400000 + dtMs()) { ref = rs.c[j]; break; }
    last.innerHTML = 'posledná<b>' + fp(cur) + '</b>' + (ref ? ' <span class="' + cls(cur / ref - 1) + '">' + pc(cur / ref - 1, 1) + '</span>' : '');
  }
  function lastSaved() {
    var m = cdc.mem.SOLUSDT;
    return m && m.t.length ? m.t[m.t.length - 1] + dtMs() : null;
  }
  function diagText() {
    var m = cdc.mem, e = cdc.err || {};
    return JSON.stringify({
      app: 'SOL Predikcia v4.3', at: new Date().toISOString(), ua: navigator.userAgent, mobileApp: MOBILE_APP, mode: state.mode, status: cdc.status,
      error: { code: e.code, message: e.message, retryable: e.retryable, server: e.server }, errorAt: cdc.errAt ? new Date(cdc.errAt).toISOString() : null,
      lastOk: cdc.lastOk ? new Date(cdc.lastOk).toISOString() : null, tool: cdc.tool, keys: [cdc.instKey, cdc.tfKey, cdc.countKey, cdc.endKey],
      tries: (cdc.errs || []).map(function (x) { return { tool: x.tool, code: x.code, message: x.message }; }),
      listed: cdc.listed || null, interval: state.interval,
      memory: { sol: m.SOLUSDT ? m.SOLUSDT.t.length : 0, btc: m.BTCUSDT ? m.BTCUSDT.t.length : 0, lastCandle: lastSaved() ? new Date(lastSaved()).toISOString() : null, gaps: (state.gaps || []).length }
    }, null, 1);
  }
  function renderNotice() {
    var el = $('#notice'), h = '', acts = '';
    if (state.mode === 'claude') {
      var st = cdc.status, e = cdc.err || {}, ls = lastSaved();
      var code = e.code ? '<div class="small">Kód: <b>' + esc(e.code) + '</b>' + (e.message ? ' · ' + esc(String(e.message).slice(0, 160)) : '') + '</div>' : '';
      var saved = !state.demo ? ' Ukazujem uložené sviečky' + (ls ? ' (posledná ' + dhm(ls) + ')' : '') + ', nazbierané učenie sa nestratilo.' : ' Zatiaľ vidíš ukážku na vymyslených cenách.';
      if (st === 'connect') { h = '<b>Claude hlási, že Crypto.com nie je pripojený.</b> Býva to dočasný výpadok, skúšam to sám každé 2 minúty, kým je stránka otvorená. Ak to trvá dlho, odpoj a znova pripoj konektor v claude.ai → Customize → Connectors → Crypto.com a stránku obnov.' + saved; acts = '<button type="button" class="btn pri" id="cdc-retry">Skúsiť znova</button>'; }
      else if (st === 'approve') { h = '<b>Stránka nemá povolenie čítať Crypto.com.</b> Ťukni Povoliť a v okne od Claude to povoľ. Ak sa okno neukáže, obnov celú stránku. V Customize → Connectors → Crypto.com nesmie byť nástroj get_candlestick nastavený na „Needs approval“ ani „Blocked“, také nástroje stránka použiť nemôže.' + saved; acts = '<button type="button" class="btn pri" id="cdc-retry">Povoliť Crypto.com</button>'; }
      else if (st === 'reauth') { h = '<b>Konektor Crypto.com treba pripojiť znova</b> v claude.ai → Customize → Connectors.' + saved; acts = '<button type="button" class="btn pri" id="cdc-retry">Skúsiť znova</button>'; }
      else if (st === 'blocked') { h = '<b>Crypto.com je v tvojej organizácii zablokovaný.</b>' + saved; }
      else if (st === 'nomcp') { h = '<b>Tu stránka nemá prístup ku konektorom.</b> Obnov ju, prípadne ju otvor na claude.ai v prehliadači alebo na počítači.' + saved; acts = '<button type="button" class="btn pri" id="cdc-retry">Skúsiť znova</button>'; }
      else if (st === 'down') { h = '<b>Crypto.com teraz neodpovedá.</b> Skúšam to sám každú minútu, kým je stránka otvorená.' + saved; acts = '<button type="button" class="btn pri" id="cdc-retry">Skúsiť hneď</button>'; }
      if (h) { h += code; acts += '<button type="button" class="btn" id="diag">Kopírovať diagnostiku</button><a class="btn" href="' + MANUAL + '" target="_blank" rel="noopener">Návod</a>'; }
    } else if (state.demo) {
      h = '<b>Nepodarilo sa načítať ceny z burzy</b> (Binance, Bybit ani Coinbase)' + (state.gh ? W(' ani zo servera', ' ani z GitHubu') : '') + '. Skontroluj internet a skús znova. Zatiaľ vidíš ukážku na vymyslených cenách.';
      acts = '<a class="btn pri" href="' + MANUAL + '" target="_blank" rel="noopener">Otvoriť návod</a><button type="button" class="btn" id="retry">Skúsiť znova</button>';
    } else if (isSrv()) {
      var quiet = state.srvGot ? Date.now() - state.srvGot : 0, zt = state.srvStat || {}, stale = zt.tick ? zt.now - zt.tick : 0;
      if (quiet > 90000) h = '<b>Server sa už ' + dur(quiet) + ' neozval.</b> Skontroluj internet v mobile. Ak to trvá dlhšie, pozri krok „Keď niečo nejde“ v návode.';
      else if (stale > 300000) h = '<b>Server beží, ale ceny z búrz sú staré ' + dur(stale) + '.</b> Skúša to ďalej sám, podľa starých cien neobchoduj.';
    } else if (state.gh && state.gh.at && Date.now() - state.gh.at > 45 * 60000) {
      h = '<b>GitHub appku už ' + dur(Date.now() - state.gh.at) + ' nespustil.</b> Kým je stránka otvorená, počíta naživo, ale notifikácie a učenie pri zatvorenej stránke teraz stoja. Na GitHube pozri, či posledný beh nehlási chybu (červený krížik).';
      acts = ghRunBtn('Otvoriť GitHub Actions');
    }
    el.innerHTML = h ? '<div class="notice"><div>' + h + '</div><div class="acts">' + acts + '</div><pre id="diag-out" class="small" style="display:none;white-space:pre-wrap;word-break:break-all;margin:0;max-height:200px;overflow:auto"></pre></div>' : '';
    var rt = document.getElementById('retry');
    if (rt) rt.addEventListener('click', function () { state.demo = false; state.ghFallback = false; state.src = null; state.skip = []; loadAll(); });
    var cr = document.getElementById('cdc-retry');
    if (cr) cr.addEventListener('click', function () { cdc.retried = false; if (cdc.status === 'nomcp') { location.reload(); return; } cdcLoad(); });
    var dg = document.getElementById('diag');
    if (dg) dg.addEventListener('click', function () {
      var txt = diagText(), out = document.getElementById('diag-out');
      var done = function (ok) { dg.textContent = ok ? 'Skopírované – vlož to Claudovi' : 'Označ a skopíruj text nižšie'; out.textContent = txt; out.style.display = ok ? 'none' : 'block'; };
      try { navigator.clipboard.writeText(txt).then(function () { done(true); }, function () { done(false); }); } catch (x) { done(false); }
    });
  }
  function dur(ms) {
    var h = ms / 3600000;
    if (h < 1) return Math.max(1, Math.round(ms / 60000)) + ' min';
    if (h < 36) { var hh = Math.round(h); return hh + ' ' + plural(hh, 'hodina', 'hodiny', 'hodín'); }
    var d = Math.round(h / 24); return d + ' ' + plural(d, 'deň', 'dni', 'dní');
  }
  function renderLearn() {
    var el = document.querySelector('#c-learn .bd'), tag = $('#learn-tag');
    if (!el) return;
    var r = state.res, need = SE.minFull(state.H), have = state.sol ? state.sol.t.length : 0, h = '', dt = dtMs();
    tag.innerHTML = state.demo ? 'ukážka' : (r && r.wf ? '<span class="pos">● učí sa po každej sviečke</span>' : '<span style="color:var(--cy)">● zbiera históriu</span>');
    if (state.mode === 'claude' && !state.demo) {
      var pct = Math.min(1, have / need);
      h += '<div class="rowl"><span>Pamäť ' + IVTXT[state.interval] + '</span><span>' + (have >= need ? num(have, 0) + ' sviečok · plný model' : num(have, 0) + ' / ' + num(need, 0) + ' sviečok') + '</span></div>';
      h += '<div class="prog" aria-hidden="true"><span style="width:' + (100 * pct).toFixed(1) + '%"></span></div>';
      if (cdc.backfill) h += '<p class="sub">Dopĺňam históriu z Crypto.com: ' + num(cdc.backfill.n, 0) + ' sviečok…</p>';
      else if (have < need) h += '<p class="sub">Crypto.com dáva naraz len posledných asi 50 sviečok, preto si appka históriu skladá sama a ukladá ju. Každé otvorenie doplní posledných ' + dur(48 * dt) + '. Keď stránku otvoríš aspoň raz za ' + dur(48 * dt) + ', plný model bude asi o ' + dur((need - have) * dt) + '. Dlhšia prestávka urobí medzeru, ktorú appka preklene, takže nazbierané učenie sa nestratí.</p>';
      if ((state.gaps || []).length) h += '<div class="rowl"><span>Medzery v histórii</span><span>' + state.gaps.length + ' · preklenuté</span></div>';
    } else if (!state.demo) {
      h += '<div class="rowl"><span>Pamäť</span><span>' + num(have, 0) + ' sviečok z ' + esc(state.srcName) + '</span></div>';
    }
    if (r) h += '<div class="rowl"><span>Posledné učenie</span><span>po sviečke ' + hm(r.meta.lastT + r.meta.dt) + ' · ' + r.meta.ms + ' ms</span></div>';
    var lvg = state.gh && state.gh.learn.iv[state.interval];
    if (state.gh) {
      h += '<div class="rowl"><span>' + W('Na serveri', 'Na GitHube') + '</span><span>' + (isSrv() ? 'beží nonstop · ' + num(state.gh.learn.runs || 0, 0) + ' prepočtov' : (state.gh.at ? 'posledný beh ' + hm(state.gh.at) + ' · pred ' + dur(Math.max(60000, Date.now() - state.gh.at)) : 'zatiaľ nebežal')) + '</span></div>';
      var gs = lvg && lvg.stats;
      if (gs && state.H === (state.gh.learn.H || 24)) h += '<div class="rowl"><span>Záznam predpovedí</span><span>' + (gs.n ? gs.n + ' vyhodnotených od ' + dateTxt(gs.since) + ' · smer ' + pc(gs.dir / gs.n, 0, false) + ' · v pásme ' + pc(gs.band / gs.n, 0, false) + (gs.sigN ? ' · signály ' + pc(gs.sigHit / gs.sigN, 0, false) + ' z ' + gs.sigN : '') : 'prvé vyhodnotenie o ' + spanTime(state.H)) + '</span></div>';
      else h += '<div class="rowl"><span>Záznam predpovedí</span><span>' + W('Server', 'GitHub') + ' ho vedie pre ' + (state.gh.learn.H || 24) + ' sviečok dopredu</span></div>';
    } else {
      var rd = rounds();
      if (rd) h += '<div class="rowl"><span>Živý záznam</span><span>' + (rd.n ? rd.n + ' vyhodnotených · smer ' + pc(rd.dir / rd.n, 0, false) + ' · v pásme ' + pc(rd.band / rd.n, 0, false) : 'prvé vyhodnotenie o ' + spanTime(state.H)) + '</span></div>';
    }
    if (r && r.model.experts) {
      h += '<div class="sub" style="margin:10px 0 4px">Komu model teraz verí (podiel na predpovedi)</div>';
      r.model.experts.forEach(function (x) {
        h += '<div class="trust"><span class="nm">' + esc(x.name) + '</span><span class="tr"><span style="width:' + (100 * x.weight).toFixed(1) + '%"></span></span><span class="pc">' + Math.round(100 * x.weight) + ' %</span></div>';
      });
    }
    h += '<p class="sub" style="margin-top:8px">Po každej uzavretej sviečke sa model pretrénuje na najnovších dátach a presunie dôveru k modelom, ktoré v poslednom čase trafovali lepšie. Keď nefunguje nič, vyhráva „Náhoda 50 %“ a appka ukáže ČAKAŤ. Šírka pásma sa sama dolaďuje podľa minulých chýb, každých 5 dní appka porovná varianty výpočtu (karta Verzie modelu) a zapíše hodnotenie patternov (karta Patterny).' +
      (state.gh ? W(' Na serveri to všetko beží nonstop, aj keď je táto stránka zatvorená, a každú predpoveď si zapíše a neskôr vyhodnotí.', ' Na GitHube to všetko beží aj vtedy, keď je táto stránka zatvorená, každých asi 5 minút, a každú predpoveď si zapíše a neskôr vyhodnotí.') : '') + '</p>';
    el.innerHTML = h;
  }
  function setBusy(b) { state.busy = b; $('#refresh').disabled = b; renderBar(); }

  function render() {
    renderBar(); renderNotice(); renderChartHead();
    document.querySelectorAll('#seg-iv button').forEach(function (x) { x.setAttribute('aria-pressed', String(x.dataset.iv === state.interval)); });
    document.querySelectorAll('#seg-h button').forEach(function (x) { x.setAttribute('aria-pressed', String(+x.dataset.h === state.H)); });
    renderAnswer(); renderGh();
    if (!state.res) return;
    renderPosition(); drawChart(); renderTiles(); renderPatterns(); renderLearn(); renderVersions(); renderBtc(); renderModel(); renderLog();
    checkAlerts();
  }

  // ---------------------------------------------------------------- start
  function bind() {
    $('#seg-iv').addEventListener('click', function (e) {
      var b = e.target.closest('button'); if (!b || b.dataset.iv === state.interval || state.busy) return;
      state.interval = b.dataset.iv; lsSet('solp.prefs', { iv: state.interval, H: state.H }); state.res = null; state.forming = { sol: null, btc: null }; render(); loadAll();
    });
    $('#seg-h').addEventListener('click', function (e) {
      var b = e.target.closest('button'); if (!b || +b.dataset.h === state.H || state.busy) return;
      state.H = +b.dataset.h; lsSet('solp.prefs', { iv: state.interval, H: state.H }); setBusy(true); compute();
    });
    $('#refresh').addEventListener('click', function () { if (!state.busy) { if (state.gh) ghRefresh(); loadAll(); } });
    document.addEventListener('pointerdown', unlockAudio, { passive: true });
    document.addEventListener('touchend', unlockAudio, { passive: true });
    setInterval(function () { if (state.pos && state.res && !document.hidden) { renderPosition(); checkAlerts(); } }, 30000);
    $('#chart-hd').addEventListener('click', function (e) {
      if (!e.target.closest('#show-pat')) return;
      state.showPat = !state.showPat; lsSet('solp.showPat', state.showPat);
      renderChartHead(); drawChart();
    });
    var cv = $('#chart');
    cv.addEventListener('pointermove', onHover);
    cv.addEventListener('pointerdown', onHover);
    cv.addEventListener('pointerleave', hideTip);
    if (typeof ResizeObserver !== 'undefined') new ResizeObserver(function () { drawChart(); }).observe($('#cwrap'));
    else window.addEventListener('resize', drawChart);
    setInterval(poll, POLL_MS);
    document.addEventListener('visibilitychange', function () {
      if (document.hidden) return;
      if (state.mode === 'claude') { if (cdc.status !== 'live' && cdc.status !== 'init' && !state.busy && cdc.mcp) cdcLoad(); }
      else { poll(); if (state.gh) ghRefresh(); }
    });
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(function () { drawChart(); });
  }
  var pr = lsGet('solp.prefs', {});
  if (SE.INTERVAL_MS[pr.iv]) state.interval = pr.iv;
  if ([12, 24, 48].indexOf(pr.H) >= 0) state.H = pr.H;
  state.showPat = lsGet('solp.showPat', false) === true;
  colors(); bind(); render();
  if (IN_CLAUDE) claudeBoot();
  else ghBoot().catch(function () { /* not on GitHub */ }).then(function () {
    if (state.gh) { var hg = document.getElementById(W('help-srv', 'help-gh')); if (hg) hg.hidden = false; renderGh(); }
    return loadRounds();
  }).then(loadAll);
})();
