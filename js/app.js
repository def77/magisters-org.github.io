import { SPORTS, duelSportFor } from './sports.js';
import { PredictApi, PREDICT_VARIANTS, parsePredictCategory, predictResult } from './predict.js';
import { DuelApi, polyEvents, polyBooks, polyMarket } from './api.js';
import { loadJournal, saveJournal, arbEntry, valueEntry, resultFromMarket, entryPnl, entryClv, journalStats, duelResultLabel, polyResultLabel, toCSV } from './journal.js';
import { parsePolyEvent, parseDuelEvent, duelEventStub, duelScheduleSkip, mergePolyGames } from './markets.js';
import { MATCH_MAX_HOURS, matchGames, comparePair, valueBets, toPolyFrame, isStale, quoteTime, partitionVenueClaims } from './compare.js';
import { PolyStream } from './live.js';
import { calcArb, bookResult } from './calc.js';
import { bookTime, freshBook } from './books.js';
import { verifyQuote, needsVerification } from './verify.js';
import { LineLog } from './movement.js';
import { loadAlerted, shouldAlert, drainAlerts, arbMessage, valueMessage, linkButtons, sendTelegram, findChatId } from './telegram.js';

const DEFAULTS = {
  duelKey: '', predictKey: '', sports: SPORTS.filter(s => s.profile === 'esports' || ['epl', 'ucl', 'nba', 'nhl', 'atp'].includes(s.id)).map(s => s.id), bankroll: 100, minProfit: 0, maxProfit: 8, maxAgeMin: 10,
  extraPolyPct: 0, horizonH: 48, maxDuelEvents: 15,
  duelSec: 180, duelHotSec: 30, hotSum: 1.01, discoveryMin: 10,
  minEV: 3, maxSpread: 0.04, minDepthUsd: 20, kellyFraction: 0.25, valueBank: 1000, lagPP: 3,
  tgToken: '', tgChat: '', tgArbs: true, tgValues: false, tgMinProfit: 0.5, tgMinUsd: 0, tgMinEV: 5,
};
const FIELDS = ['duelKey', 'predictKey', 'bankroll', 'minProfit', 'maxProfit', 'maxAgeMin', 'extraPolyPct', 'horizonH', 'maxDuelEvents', 'duelSec', 'duelHotSec', 'hotSum', 'discoveryMin', 'minEV', 'maxSpread', 'minDepthUsd', 'kellyFraction', 'valueBank', 'lagPP',
  'tgToken', 'tgChat', 'tgArbs', 'tgValues', 'tgMinProfit', 'tgMinUsd', 'tgMinEV'];
const LS = 'duelpoly.settings.v2';
const BOOK_MAX_AGE_MS = 120_000;
const CREDITS_PER_EVENT = 10; // refreshes usually ask for one or two events at a time: 10 each

const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];
let S = { ...DEFAULTS, ...load() };
const state = {
  tracked: new Map(), // poly id -> { sp, dSport, poly, duel, perm, score, dtMin, duelAt, rows, best }
  doubt: [], alone: [], restBooks: new Map(), eventOrder: new Map(),
  live: false, busy: false, discoverAt: 0, tick: null, sources: {}, scanResult: null,
  journal: loadJournal(), journalDirty: false, settling: false,
  spent: 0, liveSince: 0, liveBase: 0, creditsLeft: null, calcId: null, calcEdited: false, seen: new Map(),
};
let api = null, predictApi = null;
const stream = new PolyStream({
  onChange: tokens => { for (const t of state.tracked.values()) if (t.tokens?.some(x => tokens.has(x))) recompute(t); render(); },
  onStatus: s => { $('#wsState').textContent = s === 'on' ? 'Polymarket: онлайн' : 'Polymarket: переподключение…'; $('#wsState').className = 'pill ' + (s === 'on' ? 'ok' : 'warn'); },
});

function load() {
  try {
    const saved = JSON.parse(localStorage.getItem(LS) || '{}');
    if (!saved.widerHorizon && saved.horizonH === 24) saved.horizonH = DEFAULTS.horizonH;
    return { ...saved, widerHorizon: true };
  } catch { return {}; }
}
function save() { try { localStorage.setItem(LS, JSON.stringify(S)); } catch {} }

// The old PolyArb page installed a service worker: remove it so this page is always fresh.
if ('serviceWorker' in navigator) navigator.serviceWorker.getRegistrations().then(rs => rs.forEach(r => r.unregister())).catch(() => {});
if (window.caches) caches.keys().then(ks => ks.forEach(k => caches.delete(k))).catch(() => {});

/* ---------------------------------- form ---------------------------------- */
function fillForm() {
  for (const f of FIELDS) { const el = $('#' + f); if (el.type === 'checkbox') el.checked = !!S[f]; else el.value = S[f]; }
  const box = sp => `<label><input type="checkbox" value="${sp.id}" ${S.sports.includes(sp.id) ? 'checked' : ''}> ${sp.label}</label>`;
  $('#sports').innerHTML = `<div class="group">Киберспорт</div>${SPORTS.filter(s => s.profile === 'esports').map(box).join('')}
    <div class="group">Спорт</div>${SPORTS.filter(s => s.profile !== 'esports').map(box).join('')}`;
  costNote();
}
function readForm() {
  for (const f of FIELDS) {
    const el = $('#' + f);
    S[f] = el.type === 'checkbox' ? el.checked : el.type === 'number' ? (el.value === '' ? DEFAULTS[f] : +el.value) : el.value.trim();
  }
  S.sports = $$('#sports input:checked').map(i => i.value);
  save(); costNote();
}
/** Credits per hour while real-time mode runs, from the current number of pairs. */
function costPerHour() {
  const pairs = [...state.tracked.values()].filter(t => t.duel);
  const hot = pairs.filter(isHot).length, cold = pairs.length - hot;
  const n = pairs.length || S.maxDuelEvents;
  const odds = pairs.length ? (hot * 3600 / S.duelHotSec + cold * 3600 / S.duelSec) : n * 3600 / S.duelSec;
  const lists = S.sports.length * 5 * 60 / S.discoveryMin;
  return Math.round(odds * CREDITS_PER_EVENT + lists);
}
function costNote() {
  const h = costPerHour();
  const plan = m => (m <= 200 ? 'Free' : m <= 250e3 ? 'Starter $9' : m <= 1.5e6 ? 'Pro $29' : m <= 6e6 ? 'Scale $79' : 'больше Scale');
  $('#costNote').innerHTML = `Реал-тайм ≈ <b>${fmtK(h)}</b> кр./час. 4 ч в день — ${fmtK(h * 120)}/мес (${plan(h * 120)}), 24/7 — ${fmtK(h * 720)}/мес (${plan(h * 720)}). Polymarket бесплатно.`;
}
const fmtK = x => (x >= 1e6 ? (x / 1e6).toFixed(1) + ' млн' : x >= 1e3 ? Math.round(x / 1e3) + ' тыс' : String(Math.round(x)));

/* ----------------------------------- log ---------------------------------- */
function log(msg, cls = '') {
  const el = $('#log');
  const line = document.createElement('div');
  line.className = cls;
  line.textContent = `${new Date().toLocaleTimeString()}  ${msg}`;
  el.prepend(line);
  while (el.childNodes.length > 400) el.lastChild.remove();
}
function setStatus(t, cls = '') { const el = $('#status'); el.textContent = t; el.className = 'status ' + cls; }

/* ------------------------------- discovery -------------------------------- */
/** Find games on both sites. Costs 5 credits per discipline (+2 for the sports list twice a day). */
async function discover() {
  const active = SPORTS.filter(sp => S.sports.includes(sp.id));
  const duelSports = await api.sports();
  state.sources.duel = { status: 'ok', at: Date.now() };
  const horizon = Date.now() + S.horizonH * 3600e3;
  const found = new Map(), doubt = [], alone = [];
  let predictCategories = [];
  if (predictApi) {
    const variants = active.map(s => PREDICT_VARIANTS[s.id]).filter(Boolean);
    try {
      predictCategories = await predictApi.categories(variants);
      state.sources.predict = { status: variants.length ? 'ok' : 'idle', at: Date.now() };
    } catch (e) { state.sources.predict = { status: 'error' }; log(e.message, 'warn'); }
  }
  let polyAvailable = 0, polyErrors = 0;
  const duelLists = new Map(); // one Duel events list per Duel sport (several football leagues share it)
  for (const sp of active) {
    let dSport = duelSportFor(duelSports, sp);
    let poly = [], received = 0;
    try {
      const events = await polyEvents(sp.series);
      received = events.length;
      poly = mergePolyGames(events.map(e => parsePolyEvent(e, sp)).filter(g => !g.skip && g.markets.size && g.start <= horizon));
      polyAvailable++;
    } catch (e) { polyErrors++; log(`Polymarket ${sp.label}: ${e.message}`, 'error'); }
    const predict = [...new Map(predictCategories.map(c => parsePredictCategory(c, sp))
      .filter(g => g && g.start <= horizon).map(g => [g.id, g])).values()];
    log(`${sp.label} · Polymarket: получено ${received}, подходят ${poly.length} · Predict.fun: подходят ${predict.length}`);
    if (!poly.length && !predict.length) continue;
    if (!dSport) { log(`${sp.label} · категория DuelAPI не найдена`, 'warn'); alone.push(...poly, ...predict); continue; }
    let evs, stubs;
    const alternatives = duelSports.filter(s => s.key !== dSport.key && s.events > 0 && sp.duel.test(s.title || ''));
    for (const candidate of [dSport, ...alternatives]) {
      if (!duelLists.has(candidate.key)) duelLists.set(candidate.key, await api.events(candidate.key));
      evs = duelLists.get(candidate.key);
      const now = Date.now(), eligible = [], rejected = new Map();
      for (const event of evs) {
        const stub = duelEventStub(event, now);
        if (stub) eligible.push(stub);
        else {
          const reason = duelScheduleSkip(event, now);
          rejected.set(reason, (rejected.get(reason) || 0) + 1);
        }
      }
      stubs = eligible.filter(e => e.start <= horizon + MATCH_MAX_HOURS * 3600e3);
      dSport = candidate;
      log(`${sp.label} · DuelAPI [${candidate.key}]: в расписании ${evs.length}, прошли фильтры ${eligible.length}, в окне поиска ${stubs.length}`);
      if (rejected.size) log(`${sp.label} · отсеяно: ${[...rejected].map(([reason, count]) => `${reason} — ${count}`).join(', ')}`);
      if (stubs.length) break;
    }
    state.eventOrder.set(dSport.key, evs.map(e => String(e.id)));
    for (const events of [poly, predict]) {
      if (!events.length) continue;
      const { pairs, doubt: d, unmatched } = matchGames(events, stubs);
      doubt.push(...d); alone.push(...unmatched);
      for (const match of pairs) found.set(match.poly.id, { ...match, sp, dSport: dSport.key });
      log(`${venue(events[0])} ${sp.label} · DuelAPI: получено ${evs.length}, подходят ${stubs.length} · пар ${pairs.length}, под вопросом ${d.length}, без пары ${unmatched.length}`);
    }
  }
  state.sources.poly = { status: polyErrors ? (polyAvailable ? 'partial' : 'error') : polyAvailable ? 'ok' : 'idle', at: Date.now() };
  const { accepted, conflicts } = partitionVenueClaims(found.values());
  for (const p of conflicts) doubt.push({ ...p, why: 'на один матч Duel претендуют события из нескольких серий площадки' });
  // keep the nearest pairs within the limit; retain history for known events
  // esports first (the main focus), then by start time
  const chosen = accepted.sort((a, b) => (a.sp.profile !== 'esports') - (b.sp.profile !== 'esports') || a.poly.start - b.poly.start);
  const ids = [...new Set(chosen.map(p => JSON.stringify([p.dSport, p.duel.id])))];
  const allowed = new Set(ids.slice(0, Math.max(1, S.maxDuelEvents | 0)));
  const keep = chosen.filter(p => allowed.has(JSON.stringify([p.dSport, p.duel.id])));
  if (chosen.length > keep.length) log(`Пар ${chosen.length}, слежу за ближайшими ${keep.length} (настройка «Не больше матчей Duel»)`, 'warn');
  const next = new Map();
  for (const p of keep) {
    const old = state.tracked.get(p.poly.id);
    const sameEvent = old && old.dSport === p.dSport && old.duelStubId === p.duel.id;
    next.set(p.poly.id, { ...p, log: sameEvent ? old.log : new LineLog(), duelTitle: p.duel.title, duel: null, duelAt: 0, duelStubId: p.duel.id, rows: [] });
  }
  for (const p of chosen.filter(p => !allowed.has(JSON.stringify([p.dSport, p.duel.id])))) next.set(p.poly.id, { ...p, log: new LineLog(), duelTitle: p.duel.title, duelStubId: p.duel.id, duel: null, rows: [], skipped: true });
  state.tracked = next; state.doubt = doubt; state.alone = alone; state.discoverAt = Date.now();
}

/* ------------------------------- Duel odds -------------------------------- */
// refreshed more often: close to an arb, or a Duel price above Polymarket's fair line
const isHot = t => (t.best != null && t.best < S.hotSum) || (t.values || []).some(v => v.value);
function due(t, now) {
  if (t.skipped) return false;
  if (!t.duelAt) return true;
  return now - t.duelAt >= (isHot(t) ? S.duelHotSec : S.duelSec) * 1000;
}
/** Fetch Duel odds for pairs that are due (all of them when `all`). */
async function refreshDuel(all = false) {
  const now = Date.now();
  const list = [...state.tracked.values()].filter(t => all ? !t.skipped : due(t, now));
  const bySport = new Map();
  for (const t of list) bySport.set(t.dSport, [...(bySport.get(t.dSport) || []), t]);
  for (const [sport, ts] of bySport) {
    const full = await api.oddsFor(sport, ts.map(t => t.duelStubId), state.eventOrder.get(sport) || []);
    const byId = new Map(full.filter(Boolean).map(e => [String(e.id), e]));
    for (const t of ts) {
      const raw = byId.get(t.duelStubId);
      const d = raw && parseDuelEvent(raw, Date.now(), t.sp.profile);
      t.duelAt = Date.now(); state.duelTickAt = t.duelAt;
      if (raw) state.sources.duel = { status: 'ok', at: t.duelAt };
      if (!d || d.skip) { t.duel = null; t.duelSkip = d?.skip || 'нет коэффициентов'; continue; }
      const freshPair = matchGames([t.poly], [d]).pairs[0];
      if (!freshPair) { t.duel = null; t.duelSkip = 'изменились данные матча Duel'; continue; }
      t.duel = d; t.perm = freshPair.perm; t.duelSkip = null;
      for (const m of d.markets.values()) { const pm = toPolyFrame(m, t.perm); t.log.duelPrices(pm.key, pm.outs.map(o => o.price), t.duelAt); }
    }
    state.spent = api.spent;
  }
  if (list.length) watchTokens();
  return list.length;
}

/** Subscribe to the Polymarket tokens of every market both sites have. */
function watchTokens() {
  const tokens = [];
  for (const t of state.tracked.values()) {
    if (!t.duel) { t.tokens = []; continue; }
    const duelKeys = new Set([...t.duel.markets.values()].map(m => toPolyFrame(m, t.perm).key));
    t.tokens = [...t.poly.markets.values()].filter(m => duelKeys.has(m.key)).flatMap(m => m.outs.map(o => o.token));
    if (t.poly.src !== 'predict') tokens.push(...t.tokens);
  }
  if (state.live) stream.watch(tokens);
  return tokens;
}

function booksFor(t, now) {
  const books = new Map();
  for (const token of t.tokens || []) {
    const b = bookOf(token, now);
    if (b) books.set(token, b);
  }
  return books;
}
function recompute(t) {
  if (!t.duel) { t.rows = []; t.values = []; t.best = null; return; }
  if (Math.min(t.poly.start, t.duel.start) <= Date.now()) { t.rows = []; t.values = []; t.best = null; t.started = true; return; }
  const now = Date.now();
  const pair = { poly: t.poly, duel: t.duel, perm: t.perm, score: t.score }, books = booksFor(t, now);
  t.rows = comparePair(pair, books, { ...S, settlementRisk: t.sp.risk }, now);
  t.values = t.poly.src === 'predict' ? [] : valueBets(pair, books, S, now);
  // line movement: remember Polymarket's fair line, then compare with when Duel last moved
  const opt = { minMove: S.lagPP / 100 };
  for (const v of t.values) if (v.fair && v.i === 0) t.log.fairP(v.market.key, v.fair.p[0], now);
  for (const v of t.values) v.move = t.log.signal(v.market.key, v.i, now, opt);
  for (const r of t.rows) r.move = t.log.signal(r.market.key, 1 - r.pi, now, opt);
  // closing line for journal entries of this game: the last Duel price and fair line before the start
  for (const e of state.journal) {
    if (entryPnl(e) != null || e.polyKey !== t.poly.id || now >= e.start) continue;
    const dm = [...t.duel.markets.values()].map(m => toPolyFrame(m, t.perm)).find(m => m.key === e.marketKey);
    const leg = dm?.outs[e.duelIdx];
    const odds = leg && !isStale(leg.updated ?? t.duel.updated, S.maxAgeMin, now) ? leg.price : null;
    const v = t.values.find(x => x.market.key === e.marketKey && x.i === e.duelIdx && x.fair && !x.problems.length);
    if (odds) { e.close = { odds, fairP: v ? v.p : e.close?.fairP ?? null, at: now }; state.journalDirty = true; }
  }
  const clean = t.rows.filter(r => !r.problems.length);
  t.best = clean.length ? Math.min(...clean.map(r => r.sum)) : null;
}

/* ---------------------------------- scan ---------------------------------- */
function needKey() {
  readForm();
  if (predictApi?.key !== S.predictKey) predictApi = S.predictKey ? new PredictApi(S.predictKey) : null;
  if (S.duelKey) { api = api && api.key === S.duelKey ? api : new DuelApi(S.duelKey, { log }); return true; }
  setStatus('Нужен ключ DuelAPI', 'error'); log('Вставьте ключ DuelAPI: кнопка «Панель» справа вверху', 'warn'); toggleSide(true); return false;
}

async function refreshBooks(verifyPredict = false) {
  const tokens = watchTokens();
  const tracked = [...state.tracked.values()].filter(t => t.poly.src === 'predict' && t.tokens?.length);
  const results = await Promise.allSettled([polyBooks(tokens), refreshPredictBooks(tracked, verifyPredict)]);
  const books = new Map();
  for (const [i, result] of results.entries()) {
    const source = i === 0 ? 'poly' : 'predict';
    if (result.status === 'fulfilled') {
      for (const [token, book] of result.value) books.set(token, book);
      if (result.value.size && (state.sources[source]?.status !== 'partial' || source === 'predict')) {
        state.sources[source] = { status: 'ok', at: Date.now() };
      }
    } else {
      state.sources[source] = { status: 'error' };
      log(result.reason.message, 'warn');
    }
  }
  state.restBooks = books;
  state.restRefreshAt = Date.now();
}

async function refreshPredictBooks(tracked, verify) {
  if (!tracked.length || !predictApi || predictApi.key !== S.predictKey) return new Map();
  let active;
  if (verify) {
    const variants = [...new Set(tracked.map(t => PREDICT_VARIANTS[t.sp.id]))];
    const categories = await predictApi.categories(variants);
    active = new Map(categories.map(c => ['predict:' + c.slug, c]));
  }
  const legs = [];
  for (const t of tracked) {
    let game = t.poly;
    if (active) {
      const current = active.get(game.id);
      game = current && parsePredictCategory(current, t.sp);
      if (!game || +game.start !== +t.poly.start || game.teams.some((name, i) => name !== t.poly.teams[i])) continue;
    }
    for (const market of game.markets.values()) {
      const old = t.poly.markets.get(market.key);
      if (old && market.outs.every((o, i) => t.tokens.includes(o.token) && o.decimalPrecision === old.outs[i].decimalPrecision
          && o.feeUnknown === old.outs[i].feeUnknown && o.fee?.rate === old.outs[i].fee?.rate)) legs.push(...market.outs);
    }
  }
  return predictApi.books(legs);
}

/** One full pass: find games, load Duel odds, load order books. */
async function fullScan() {
  if (state.busy || !needKey()) return;
  state.busy = true; state.scanResult = null; $('#scanBtn').disabled = true; setStatus('Сканирую…', 'busy');
  render();
  try {
    await discover();
    await refreshDuel(true);
    await refreshBooks();
    state.spent = api.spent;
    state.tracked.forEach(recompute);
    const arbs = allRows().filter(isArb).length;
    state.scanResult = 'done';
    const fixtures = new Set(), quoted = new Set(), limited = new Set();
    for (const t of state.tracked.values()) {
      const id = JSON.stringify([t.dSport, t.duelStubId]);
      fixtures.add(id);
      if (t.duel) quoted.add(id);
      if (t.skipped) limited.add(id);
    }
    log(`Матчи Duel: сопоставлено ${fixtures.size}, коэффициенты загружены у ${quoted.size}, вне лимита ${limited.size}. Вилок ${arbs}. Потрачено за сессию ~${state.spent} кр.`, arbs ? 'ok' : '');
    setStatus(`${state.live ? 'Реал-тайм' : 'Обновлено'} ${new Date().toLocaleTimeString()} · вилок ${arbs}`, 'ok');
    updateCredits();
  } catch (e) {
    state.scanResult = 'error';
    state.sources.duel = { status: 'error' };
    log(e.message, 'error'); setStatus('Ошибка — см. «Лог»', 'error');
    if (e.status === 402 || e.status === 401 || e.status === 403) stopLive();
  } finally {
    state.busy = false; $('#scanBtn').disabled = false; render();
  }
}

async function updateCredits() {
  try { const a = await api.account(); state.creditsLeft = a.credits?.remaining ?? null; } catch {}
  renderCredits();
}

/* -------------------------------- real time -------------------------------- */
async function liveTick() {
  if (!state.live || state.busy) return;
  try {
    if (Date.now() - state.discoverAt > S.discoveryMin * 60e3) { await fullScan(); return; }
    state.busy = true;
    const n = await refreshDuel(false);
    if (Date.now() - (state.restRefreshAt || 0) >= 30_000) await refreshBooks(true);
    if (n) {
      if (Date.now() - (state.accountAt || 0) > 60e3) { state.accountAt = Date.now(); updateCredits(); } // /account is free
    }
  } catch (e) {
    state.sources.duel = { status: 'error' };
    log(e.message, 'error');
    if (e.status === 402 || e.status === 401 || e.status === 403) stopLive();
  } finally { state.busy = false; state.tracked.forEach(recompute); render(); }
}
async function startLive() {
  if (!needKey()) return;
  const generation = state.liveGeneration = (state.liveGeneration || 0) + 1;
  state.live = true; state.liveSince = Date.now(); state.liveBase = api.spent;
  $('#liveBtn').textContent = 'Реал-тайм: вкл'; $('#liveBtn').classList.add('on');
  $('#wsState').hidden = false;
  await fullScan();
  if (!state.live || state.liveGeneration !== generation) return;
  watchTokens();
  clearInterval(state.tick); state.tick = setInterval(liveTick, 5000);
  state.creditTimer = setInterval(updateCredits, 3 * 60e3);
  log('Реал-тайм включён: Polymarket — WebSocket, Predict.fun — REST каждые 30 с, Duel — по расписанию', 'ok');
}
function stopLive() {
  state.live = false; clearInterval(state.tick); clearInterval(state.creditTimer); stream.stop();
  $('#liveBtn').textContent = 'Реал-тайм: выкл'; $('#liveBtn').classList.remove('on'); $('#wsState').hidden = true;
  log('Реал-тайм выключен');
}

/* --------------------------------- render --------------------------------- */
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const usd = x => '$' + (Math.abs(x) >= 100 && Number.isInteger(x) ? x.toFixed(0) : x.toFixed(2));
const when = d => d.toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
const hm = ms => new Date(ms).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
const ago = ms => { const s = Math.round((Date.now() - ms) / 1000); return s < 60 ? `${s} с` : s < 5400 ? `${Math.round(s / 60)} мин` : `${Math.round(s / 3600)} ч`; };
const quoteAge = r => {
  const ts = quoteTime(r.duelLeg.updated ?? r.duel.updated);
  return Number.isFinite(ts) && ts <= Date.now() ? `${ago(ts)} назад` : 'без отметки времени';
};
const signedUsd = x => (x >= 0 ? '+' : '−') + usd(Math.abs(x));
const allRows = () => [...state.tracked.values()].flatMap(t => t.rows.map(r => ({ ...r, t })));
const allValues = () => [...state.tracked.values()].flatMap(t => (t.values || []).map(v => ({ ...v, t })));
const isArb = r => r.arb && r.profitPct >= S.minProfit;
const venue = game => game?.src === 'predict' ? 'Predict.fun' : 'Polymarket';
const tournament = r => r.poly.tournament || r.duel?.tournament || '';
const gameCell = r => `<div class="ev-title">${esc(r.poly.title)}</div>
  <div class="sub">${esc([venue(r.poly), r.t?.sp?.label, tournament(r)].filter(Boolean).join(' · '))} · ${when(r.poly.start)}</div>${r.t?.sp?.risk ? `<span class="tag warn" title="${esc(r.t.sp.risk)}">риск: снятие игрока</span>` : ''}`;
const openBtns = r => `<div class="go"><a class="btn-pm" href="${esc(r.poly.url)}" target="_blank" rel="noopener">${venue(r.poly)} ↗</a><a class="btn-duel" href="${esc(r.duel.url)}" target="duel" rel="noopener">Duel ↗</a></div>`;
/** Compact action buttons of a table row: open both sites, then row-specific ones. */
const acts = (r, extra = '') => `<div class="acts"><a class="pm" href="${esc(r.poly.url)}" target="polymarket" rel="noopener" title="Открыть на ${venue(r.poly)}">${r.poly.src === 'predict' ? 'PF' : 'P'}</a><a class="du" href="${esc(r.duel.url)}" target="duel" rel="noopener" title="Открыть на Duel">D</a>${extra}</div>`;
const hideBtn = id => `<button class="hide-row" data-id="${esc(id)}" title="Скрыть">✕</button>`;
const timeCell = id => { const s = state.seen.get(id); return s ? `<div class="time">${hm(s)}</div><div class="sub">${ago(s)}</div>` : ''; };
/** Duel line movement seen this session, and whether Duel lags behind Polymarket. */
const moveNote = m => {
  if (!m) return '';
  const parts = [];
  if (m.changed) parts.push(`кэф менялся: ${m.changed.from} → ${m.changed.to} в ${new Date(m.changed.at).toLocaleTimeString().slice(0, 5)}`);
  if (m.lags) parts.push(`<span class="tag warn" title="Справедливая вероятность этой стороны по Polymarket изменилась, а Duel кэф не трогал">Duel отстаёт: Polymarket ${m.delta > 0 ? '+' : ''}${(m.delta * 100).toFixed(1)} п.п. за ${ago(m.since)}</span>`);
  return parts.length ? `<div class="sub">${parts.join(' · ')}</div>` : '';
};
const copy = (val, text) => `<span class="copy" data-copy="${val}" title="Скопировать">${text}</span>`;

// toolbar state: sort, search, hidden rows (remembered in this browser)
const HIDDEN_LS = 'duelpoly.hidden.v1';
state.hidden = (() => { try { return new Set(JSON.parse(localStorage.getItem(HIDDEN_LS) || '[]')); } catch { return new Set(); } })();
const saveHidden = () => { try { localStorage.setItem(HIDDEN_LS, JSON.stringify([...state.hidden].slice(-500))); } catch {} };
state.sort = 'profit'; state.q = ''; state.selId = null;
const matchQ = r => !state.q || `${r.poly.title} ${tournament(r)} ${r.label} ${r.t?.sp?.label || ''} ${r.duel?.title || ''}`.toLowerCase().includes(state.q);
const byTime = (a, b) => (state.seen.get(b.id) || 0) - (state.seen.get(a.id) || 0);

function renderCredits() {
  const hours = state.live ? (Date.now() - state.liveSince) / 3600e3 : 0;
  const rate = hours > 0.05 ? (api.spent - state.liveBase) / hours : null;
  $('#credits').innerHTML = [
    state.creditsLeft != null ? `кредитов: <b>${state.creditsLeft.toLocaleString('ru-RU')}</b>` : '',
    state.spent ? `за сессию: ${state.spent}` : '',
    rate != null ? `темп: ${fmtK(rate)}/ч` : '',
  ].filter(Boolean).join(' · ');
  costNote();
}

const emptyRow = (cols, text) => `<tr><td colspan="${cols}" class="empty">${text}</td></tr>`;
const rowCls = (id, now, extra = '') => `pick ${extra} ${now - state.seen.get(id) < 15000 ? 'fresh' : ''} ${state.selId === id ? 'sel' : ''}`;

function renderSourceStatus() {
  const sources = [
    ['duel', 'Duel', !!S.duelKey],
    ['poly', 'Polymarket', true],
    ['predict', 'Predict.fun', !!S.predictKey],
  ];
  $('#sourceStatus').innerHTML = sources.map(([id, name, enabled]) => {
    const info = state.sources[id];
    let status = '', caption = 'ожидает скана';
    if (!enabled) caption = id === 'duel' ? 'нужен ключ' : 'выключен';
    else if (info?.status === 'error') { status = 'warn'; caption = 'ошибка запроса'; }
    else if (info?.status === 'partial') { status = 'warn'; caption = 'часть данных недоступна'; }
    else if (info?.status === 'ok') { status = 'ok'; caption = ago(info.at) + ' назад'; }
    return '<span class="pill ' + status + '">' + name + ' · ' + caption + '</span>';
  }).join('');
}

function render() {
  const rows = allRows();
  const now = Date.now();
  const arbsAll = rows.filter(isArb);
  for (const r of arbsAll) if (!state.seen.has(r.id)) state.seen.set(r.id, now);
  const valuesAll = allValues().filter(v => v.value);
  for (const v of valuesAll) if (!state.seen.has(v.id)) state.seen.set(v.id, now);
  const sortArbs = { time: byTime, percent: (a, b) => b.profitPct - a.profitPct, profit: (a, b) => b.profitUsd - a.profitUsd };
  const arbs = arbsAll.filter(r => !state.hidden.has(r.id) && matchQ(r)).sort(sortArbs[state.sort]);
  renderSourceStatus();
  const values = valuesAll.filter(v => !state.hidden.has(v.id) && matchQ(v)).sort(state.sort === 'time' ? byTime : (a, b) => b.ev - a.ev);
  const nHidden = [...arbsAll, ...valuesAll].filter(r => state.hidden.has(r.id)).length;
  $('#hiddenBtn').hidden = !nHidden; $('#hiddenBtn').textContent = `Скрыто: ${nHidden} · показать`;
  $('#nArbs').textContent = arbs.length;
  $('#nValues').textContent = values.length;
  if (state.live && !state.busy) setStatus(`Вилок ${arbs.length} · валуек ${values.length}${state.duelTickAt ? ` · Duel ${new Date(state.duelTickAt).toLocaleTimeString('ru-RU')}` : ''}`, 'ok');
  $('#nAll').textContent = rows.length;
  $('#nGames').textContent = state.tracked.size;
  const nothing = !S.duelKey ? 'Добавьте API-ключ Duel в «Панели», затем запустите скан.'
    : state.busy && !state.scanResult ? 'Обновляю события, коэффициенты и стаканы…'
      : state.scanResult === 'error' ? 'Скан не завершён. Подробности во вкладке «Лог».'
        : state.scanResult === 'done' ? 'Скан завершён. Подходящих вилок нет.'
          : 'Нажмите «Обновить» или включите реал-тайм.';

  $('#arbBody').innerHTML = arbs.length ? arbs.map(r => `<tr class="${rowCls(r.id, now)}" data-pick="${esc(r.id)}">
      <td>${timeCell(r.id)}</td>
      <td><span class="profit ${r.suspicious ? 'sus' : ''}">${signedUsd(r.profitUsd)} · +${r.profitPct.toFixed(2)}%</span><div class="sub">${usd(r.spent)} из ${usd(S.bankroll)} банка</div>${r.suspicious ? '<span class="tag warn">проверь руками</span>' : ''}</td>
      <td>${gameCell(r)}</td>
      <td><div class="sub">${esc(r.label)}</div>
        <div class="legline"><span class="chip poly">${venue(r.poly)}</span><span class="side-name">${esc(r.pSide)}</span><span class="odd">${r.averagePrice.toFixed(3)} ср.</span>
          <span class="sub">${r.poly.src === 'predict' ? 'в заявку ' : 'купить '}${copy(r.grossShares.toFixed(2), `${r.grossShares.toFixed(2)} акц.`)} ≈ ${copy(r.polyUsd.toFixed(2), usd(r.polyUsd))}${r.poly.src === 'predict' ? ` · чистыми ${r.polyShares.toFixed(2)}` : ''}</span>${r.belowMin ? `<span class="tag warn">мин. ${r.belowMin} акций</span>` : ''}</div>
        <div class="legline"><span class="chip duel">Duel</span><span class="side-name">${esc(r.duelLeg.label)}</span><span class="odd">${r.duelLeg.price}</span>
          <span class="sub">ставка ${copy(r.duelStake.toFixed(2), usd(r.duelStake))} · кэф ${quoteAge(r)}${isHot(r.t) && state.live ? ` · обновляю раз в ${S.duelHotSec} с` : ''}</span></div>${moveNote(r.move)}</td>
      <td>${r.maxBank != null ? `<b>${usd(r.maxBank)}</b><div class="sub">${r.maxShares.toFixed(0)} акций</div>${r.bankTooBig ? '<span class="tag warn">банк больше стакана</span>' : ''}` : '—'}
        <div class="sub">${bookAgeLabel(r, now)}</div></td>
      <td>${acts(r, `<button class="calc-open" data-id="${esc(r.id)}" title="Калькулятор">▦</button><button class="j-arb" data-id="${esc(r.id)}" title="В журнал (суммы для банка из настроек)">＋</button>${hideBtn(r.id)}`)}</td>
    </tr>`).join('') : emptyRow(6, rows.length ? (nHidden && arbsAll.length ? 'Все вилки скрыты.' : state.q ? 'Ничего не найдено.' : 'Вилок нет. Ближайшие к вилке — во вкладке «Сравнения».') : nothing);

  $('#valueBody').innerHTML = values.length ? values.map(v => {
    const d = v.duelLeg, f = v.fair, top = f.quote[v.i];
    const mv = d.move ? `<span class="${d.move < 0 ? 'neg' : 'pos'}">${d.move > 0 ? '▲' : '▼'} с ${d.open}</span>` : 'не двигалась';
    return `<tr class="${rowCls(v.id, now)}" data-pick="${esc(v.id)}">
      <td>${timeCell(v.id)}</td>
      <td><span class="profit">+${v.evPct.toFixed(1)}%</span><div class="sub">EV</div></td>
      <td>${gameCell(v)}</td>
      <td><div class="sub">${esc(v.label)}</div>
        <div class="legline"><span class="chip duel">Duel</span><span class="side-name">${esc(d.label)}</span><span class="odd">${d.price}</span><span class="sub">линия ${mv} · кэф ${ago(v.t.duelAt)} назад</span></div>
        <div class="legline"><span class="chip poly">Справедливо</span><span>${(v.p * 100).toFixed(1)}%</span><span class="odd">${v.fairOdds.toFixed(2)}</span><span class="sub">${esc(v.side)}: ${top.bid.toFixed(3)} / ${top.ask.toFixed(3)}, спред ${f.spread.toFixed(3)}</span></div>${moveNote(v.move)}</td>
      <td>${copy(v.stake.toFixed(2), `<b>${usd(v.stake)}</b>`)}<div class="sub">${(S.kellyFraction * 100).toFixed(0)}% Келли от ${usd(S.valueBank)}</div></td>
      <td>${acts(v, `<button class="j-val" data-id="${esc(v.id)}" title="В журнал">＋</button>${hideBtn(v.id)}`)}</td>
    </tr>`;
  }).join('') : emptyRow(6, rows.length ? (state.q ? 'Ничего не найдено.' : `Валуек от ${S.minEV}% нет.`) : nothing);

  const lossOnly = $('#lossOnly').checked;
  const all = rows.filter(r => matchQ(r) && (!lossOnly || r.sum > 1)).sort((a, b) => a.sum - b.sum);
  const comparisonPct = value => new Intl.NumberFormat('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2,
    signDisplay: 'exceptZero', style: 'percent' }).format(1 / value - 1);
  $('#allBody').innerHTML = all.length ? all.map(r => `<tr class="${r.problems.length ? 'off' : ''}">
      <td><b class="${r.sum > 1 ? 'neg' : r.arb ? 'sum-good' : ''}">${r.polyLeg.feeUnknown ? '—' : comparisonPct(r.sum)}</b>
        <div class="sub">до комиссий ${comparisonPct(r.polyLeg.price + r.qDuel)}</div>
        <div class="sub">сумма ${r.sum.toFixed(4)}</div></td>
      <td>${gameCell(r)}</td>
      <td><div class="sub">${esc(r.label)}</div>
        <div class="legline"><span class="chip poly">${venue(r.poly)}</span>${esc(r.pSide)} <span class="odd">${r.polyLeg.price.toFixed(3)}</span></div>
        <div class="legline"><span class="chip duel">Duel</span>${esc(r.duelLeg.label)} <span class="odd">${r.duelLeg.price}</span></div></td>
      <td class="sub">${esc(r.problems.join(', ') || (r.arb ? `по стакану +${r.profitPct.toFixed(2)}%` : r.sum > 1 ? 'котировки дают минус' : 'в пределах порога без подтверждённой вилки'))}${moveNote(r.move)}</td>
      <td>${acts(r)}</td>
    </tr>`).join('') : emptyRow(5, rows.length ? 'Нет сравнений по выбранному фильтру.' : 'Нет цен по общим рынкам. Проверьте вкладку «Матчи».');

  const tracked = [...state.tracked.values()].sort((a, b) => a.poly.start - b.poly.start);
  $('#pairBody').innerHTML = tracked.length ? tracked.map(t => `<tr>
      <td>${when(t.poly.start)}</td><td><a href="${esc(t.poly.url)}" target="polymarket" rel="noopener">${esc(t.poly.title)}</a></td>
      <td>${t.duel ? `<a href="${esc(t.duel.url)}" target="duel" rel="noopener">${esc(t.duel.title)}</a>` : esc(t.duelTitle)}${t.perm[0] === 1 ? ' <span class="sub">(команды в обратном порядке)</span>' : ''}</td>
      <td>${t.skipped ? '<span class="sub">вне лимита</span>' : t.duel ? `${new Set(t.rows.map(r => r.market.key)).size} · лучшая сумма ${t.best != null ? t.best.toFixed(3) : '—'}${isHot(t) ? ' <span class="tag good">близко</span>' : ''}` : `<span class="sub">${esc(t.duelSkip || 'ещё не загружено')}</span>`}</td></tr>`).join('') : emptyRow(4, '—');
  $('#doubtBody').innerHTML = state.doubt.length ? state.doubt.map(d => `<tr>
      <td>${when(d.poly.start)}</td><td>${esc(d.poly.title)}</td><td>${esc(d.duel.title)} <span class="sub">${when(d.duel.start)}</span></td><td class="sub">${esc(d.why)}</td></tr>`).join('') : emptyRow(4, '—');
  $('#aloneBody').innerHTML = state.alone.length ? [...state.alone].sort((a, b) => a.start - b.start).map(g => `<tr>
      <td>${when(g.start)}</td><td><a href="${esc(g.url)}" target="polymarket" rel="noopener">${esc(g.title)}</a></td></tr>`).join('') : emptyRow(2, '—');
  renderCalc();
  renderCoupon();
  renderCredits();
  notify(arbsAll, valuesAll);
  if (state.journalDirty) { state.journalDirty = false; saveJournal(state.journal); }
  renderJournal();
}

/* --------------------------------- coupon --------------------------------- */
// The picked arb / value bet: both legs, the Polymarket order book of our side, and amounts.
function findPick(id) {
  const r = findRow(id);
  if (r) return { kind: 'arb', r };
  const v = allValues().find(x => x.id === id);
  return v ? { kind: 'value', r: v } : null;
}
function bookOf(token, now = Date.now()) {
  const b = state.live ? stream.books.get(token) : null;
  const rb = state.restBooks.get(token);
  const src = token.startsWith('predict:') ? 'predict' : 'poly';
  const restFresh = freshBook(rb, src, now, BOOK_MAX_AGE_MS);
  if (freshBook(b, src, now, BOOK_MAX_AGE_MS) && (!restFresh || b.sourceAt > rb.sourceAt
      || (b.sourceAt === rb.sourceAt && b.receivedAt >= rb.receivedAt))) {
    return { asks: b.askLevels(), bids: b.bidLevels(), live: true, receivedAt: b.receivedAt, sourceAt: b.sourceAt, minSize: b.minSize };
  }
  return restFresh ? rb : null;
}
const capacity = (spent, bank, profit) => `Доступно ${usd(spent)} из ${usd(bank)} · расчётная прибыль ${signedUsd(profit)}`;
function bookAgeLabel(row, now) {
  const time = bookTime(bookOf(row.polyLeg.token, now), row.poly.src);
  return Number.isFinite(time) ? 'стакан ' + ago(time) + ' назад' : 'стакан устарел';
}
function checkRow(row, t) {
  return verifyQuote(row, { duel: api, predict: predictApi, sport: t.dSport, maxBookAge: BOOK_MAX_AGE_MS,
    settings: { ...S, settlementRisk: t.sp.risk } });
}
async function checkCoupon() {
  const id = state.selId;
  const r = findRow(id) || state.cpLast;
  const t = r && state.tracked.get(r.poly.id);
  if (state.busy || !t || r.id !== id || t.duelStubId !== r.duel.id) return;
  state.busy = true;
  state.cpCheck = { id, status: 'checking' };
  renderCoupon();
  const token = r.polyLeg.token;
  try {
    const result = await checkRow(r, t);
    state.cpCheck = { id, status: result.status };
    if (result.pair) {
      Object.assign(t, result.pair, { duelAt: Date.now() });
    } else {
      t.duel = null;
    }
    if (result.book) state.restBooks.set(token, result.book);
    else { state.restBooks.delete(token); stream.books.delete(token); }
    if (state.selId === id) { state.cpEdited = false; state.cpManual = false; }
  } catch (error) {
    state.cpCheck = { id, status: 'unavailable' };
    state.restBooks.delete(token); stream.books.delete(token);
    log(error.message, 'warn');
  } finally {
    state.busy = false; state.spent = api.spent;
    watchTokens(); recompute(t); render();
  }
}
const COUPON_EMPTY = '<p class="sub">Нажмите на строку вилки или валуйки — здесь появятся обе ставки и стакан биржи.</p>';
function selectPick(id) {
  state.selId = state.selId === id && innerWidth > 760 ? null : id;
  $('#coupon').classList.toggle('open', !!state.selId);
  render();
}
function renderCoupon() {
  const box = $('#couponBody');
  if (!state.selId) { if (state.cpFor) { state.cpFor = null; box.innerHTML = COUPON_EMPTY; } return; }
  const pick = findPick(state.selId);
  const checked = state.cpCheck?.id === state.selId ? state.cpCheck.status : null;
  if (!pick) {
    state.cpRes = null;
    if (state.cpFor === state.selId) {
      $('#cpState').textContent = checked === 'checking' ? 'Проверяю…' : checked === 'unavailable' ? 'Свежие данные недоступны' : 'Вилка исчезла';
      for (const id of ['cpLegs', 'cpLadder', 'cpOut', 'cpBookHead']) $('#' + id).textContent = '';
      $('#cpJournal').disabled = true;
      if ($('#cpCheck')) $('#cpCheck').disabled = state.busy;
    }
    return;
  }
  const { kind, r } = pick;
  state.cpLast = r;
  if (state.cpFor !== state.selId) {
    state.cpFor = state.selId; state.cpEdited = false; state.cpManual = false;
    const jBtn = kind === 'arb' ? `<button class="accent" id="cpJournal">В журнал</button>` : `<button class="accent wide" id="cpJournal">В журнал</button>`;
    box.innerHTML = `
      <div class="sub">${esc([venue(r.poly), r.t?.sp?.label, tournament(r)].filter(Boolean).join(' · '))} · ${when(r.poly.start)}</div>
      <div class="cp-title">${esc(r.poly.title)}</div>
      <div class="sub">${kind === 'arb' ? 'Вилка' : 'Валуйка'} · ${esc(r.label)}</div>
      ${kind === 'arb' ? '<button class="accent cp-check" id="cpCheck">Проверить сейчас</button>' : ''}
      <div id="cpState" aria-live="polite"></div>
      <div id="cpLegs" class="cp-legs"></div>
      <div id="cpBookHead" class="sub"></div>
      <table class="ladder"><thead><tr><th>Цена</th><th>КФ</th><th>$</th></tr></thead><tbody id="cpLadder"></tbody></table>
      ${kind === 'arb' ? '<label>Расчёт <select id="kSource"><option value="book">По стакану</option><option value="manual">Что, если</option></select></label>' : ''}
      <div class="cp-in">${kind === 'arb'
        ? '<label>Цена акции<input id="kPrice" type="number" step="0.001" min="0" max="1"></label><label>Сумма на площадке, $<input id="kUsd" type="number" min="0.01" step="0.01"></label>'
        : '<label>Кэф Duel<input id="kOdds" type="number" step="0.01" min="1"></label><label>Ставка, $<input id="kUsd" type="number" min="1" step="1"></label>'}</div>
      <div id="cpOut" class="cp-out"></div>
      <div class="cp-go"><a class="btn-pm" href="${esc(r.poly.url)}" target="_blank" rel="noopener">${venue(r.poly)} ↗</a><a class="btn-duel" href="${esc(r.duel.url)}" target="duel" rel="noopener">Duel ↗</a>
        ${kind === 'arb' ? `<button class="calc-open" data-id="${esc(r.id)}">▦ Калькулятор</button>` : ''}${jBtn}</div>`;
  }
  if (kind === 'arb') {
    $('#kSource').value = state.cpManual ? 'manual' : 'book';
    $('#kPrice').readOnly = !state.cpManual;
    $('#cpCheck').disabled = state.busy;
    $('#cpState').textContent = checked === 'checking' ? 'Проверяю…' : r.arb ? capacity(r.spent, S.bankroll, r.profitUsd)
      : checked === 'unavailable' ? 'Свежие данные недоступны' : 'Вилка исчезла';
  } else $('#cpState').textContent = r.value ? '' : 'Сейчас не валуйка';
  $('#cpJournal').disabled = false;
  if (!state.cpEdited) {
    if (kind === 'arb') { $('#kPrice').value = state.cpManual ? r.polyLeg.price : r.averagePrice ?? r.polyLeg.price; $('#kUsd').value = r.polyUsd?.toFixed(2) ?? ''; }
    else { $('#kOdds').value = r.duelLeg.price; $('#kUsd').value = Math.max(1, Math.round(r.stake)); }
  }
  const token = kind === 'arb' ? r.polyLeg.token : r.market.outs[r.i].token;
  const polySide = kind === 'arb' ? r.pSide : r.side;
  $('#cpLegs').innerHTML = kind === 'arb'
    ? `<div class="cp-leg"><span class="chip poly">${venue(r.poly)}</span> <span class="side-name">${esc(r.pSide)}</span><span class="odd">${r.polyLeg.price.toFixed(3)}</span><div class="sub">кф с комиссией ${(1 / r.qPoly).toFixed(3)}</div></div>
       <div class="cp-leg"><span class="chip duel">Duel</span> <span class="side-name">${esc(r.duelLeg.label)}</span><span class="odd">${r.duelLeg.price}</span><div class="sub">кэф ${quoteAge(r)}</div></div>`
    : `<div class="cp-leg"><span class="chip duel">Duel</span> <span class="side-name">${esc(r.duelLeg.label)}</span><span class="odd">${r.duelLeg.price}</span><div class="sub">EV +${r.evPct.toFixed(1)}% · кэф получен ${ago(r.t.duelAt)} назад</div></div>
       <div class="cp-leg"><span class="chip poly">Справедливо</span> <span class="side-name">${esc(r.side)}</span><span class="odd">${r.fairOdds.toFixed(2)}</span><div class="sub">вероятность ${(r.p * 100).toFixed(1)}% по середине стакана</div></div>`;
  const book = bookOf(token);
  $('#cpBookHead').textContent = book ? `Стакан ${venue(r.poly)} · ${polySide} · получен ${ago(book.receivedAt)} назад · ${book.sourceAt ? 'обновлён биржей ' + ago(book.sourceAt) + ' назад' : 'время биржи неизвестно'}` : 'Свежий стакан недоступен';
  if (book && (book.asks.length || book.bids.length)) {
    const asks = book.asks.slice(0, 6).reverse(), bids = book.bids.slice(0, 6);
    const max = Math.max(...[...asks, ...bids].map(l => l.price * l.size), 1);
    const line = (l, cls) => `<tr class="${cls}" style="--w:${(l.price * l.size / max * 100).toFixed(0)}%"><td>${l.price.toFixed(3)}</td><td>${(1 / l.price).toFixed(2)}</td><td>${(l.price * l.size).toFixed(0)}</td></tr>`;
    const a0 = book.asks[0]?.price, b0 = book.bids[0]?.price;
    $('#cpLadder').innerHTML = asks.map(l => line(l, 'ask')).join('')
      + `<tr class="mid"><td colspan="3">${a0 != null && b0 != null ? `спред ${(a0 - b0).toFixed(3)} · середина ${((a0 + b0) / 2).toFixed(3)}` : 'ASK сверху · BID снизу'}</td></tr>`
      + bids.map(l => line(l, 'bid')).join('');
  } else $('#cpLadder').innerHTML = '<tr class="mid"><td colspan="3">Стакан ещё не загружен</td></tr>';
  fillCouponOut(kind, r);
}
function fillCouponOut(kind, r) {
  const out = $('#cpOut');
  if (kind === 'arb') {
    const amount = +$('#kUsd').value;
    const res = state.cpRes = state.cpManual
      ? calcArb({ price: +$('#kPrice').value, fee: r.polyLeg.fee, extraPct: S.extraPolyPct, odds: r.duelLeg.price, mode: 'poly', amount })
      : state.cpEdited ? calculateBook(r, amount, 'poly', 0) : bookResult(r);
    if (!state.cpManual && res) $('#kPrice').value = Number(res.price.toFixed(5));
    $('#cpJournal').disabled = !res;
    out.innerHTML = res ? `${r.poly.src === 'predict' ? `<span>Акций в заявке</span><span>${res.grossShares.toFixed(2)}</span>` : ''}<span>${r.poly.src === 'predict' ? 'Акций после комиссии' : 'Контрактов'}</span><span>${copy(res.shares.toFixed(2), `<b>${res.shares.toFixed(2)}</b>`)}</span>
      <span>Ставка Duel</span><span>${copy(res.duelStake.toFixed(2), `<b>${usd(res.duelStake)}</b>`)} @${r.duelLeg.price}</span>
      <span>Комиссия ${venue(r.poly)}</span><span>${usd(res.feeUsd)}</span>
      <span>Итого</span><span><b>${usd(res.total)}</b></span>
      <span>${state.cpManual ? 'Прибыль по введённой цене' : 'Прибыль по стакану'}</span><span class="${res.worst >= 0 ? 'pos' : 'neg'}"><b>${signedUsd(res.worst)} (${res.worstPct.toFixed(2)}%)</b></span>` : '<span>Нет доступного расчёта</span><span></span>';
  } else {
    const odds = +$('#kOdds').value, stake = +$('#kUsd').value;
    state.cpRes = odds > 1 && stake > 0 ? { odds, stake } : null;
    out.innerHTML = state.cpRes ? `<span>Выигрыш при заходе</span><span class="pos"><b>+${usd(stake * (odds - 1))}</b></span>
      <span>EV на дистанции</span><span class="${r.p * odds - 1 >= 0 ? 'pos' : 'neg'}"><b>${signedUsd(stake * (r.p * odds - 1))}</b> (${((r.p * odds - 1) * 100).toFixed(1)}%)</span>
      <span>Келли</span><span>${usd(r.stake)}</span>` : '<span>Проверьте кэф и ставку</span><span></span>';
  }
}

/* ------------------------------- calculator ------------------------------- */
function findRow(id) { return allRows().find(r => r.id === id); }
function calculateBook(r, amount, mode, roundDuel) {
  const now = Date.now();
  if (!r || !Number.isFinite(amount) || amount <= 0 || Math.min(r.poly.start, r.duel.start) <= now) return null;
  const rows = comparePair(r.t, booksFor(r.t, now), { ...S, bankroll: amount, budgetMode: mode,
    roundDuel, settlementRisk: r.t.sp.risk }, now);
  return bookResult(rows.find(row => row.id === r.id));
}
function openCalc(id) {
  const r = findRow(id); if (!r) return;
  state.calcId = id; state.calcEdited = false;
  $('#cSource').value = 'book';
  $('#calc').hidden = false; $('#calcBtn').classList.add('on');
  $('#cMode').value = 'bank'; $('#cAmount').value = S.bankroll; $('#cRound').value = '0';
  $('#cPrice').value = r.polyLeg.price; $('#cOdds').value = r.duelLeg.price;
  if (!$('#tab-arbs').classList.contains('hidden') || innerWidth <= 760) $('#calc').scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  renderCalc();
}
function renderCalc() {
  if ($('#calc').hidden) return;
  const r = state.calcId && findRow(state.calcId);
  const base = r || state.calcLast;
  $('#cEmpty').hidden = !!base; $('#cBody').hidden = !base;
  if (!base) { $('#cTitle').textContent = ''; return; }
  const manual = $('#cSource').value === 'manual';
  $('#cPrice').readOnly = $('#cOdds').readOnly = !manual;
  if (r && !state.calcEdited) { $('#cPrice').value = r.polyLeg.price; $('#cOdds').value = r.duelLeg.price; }
  state.calcLast = base;
  $('#cTitle').textContent = `${base.poly.title} — ${base.label}`;
  $('#cPolyVenue').textContent = venue(base.poly);
  $('#cPolySide').textContent = base.pSide; $('#cDuelSide').textContent = base.duelLeg.label;
  $('#cSides').innerHTML = !r ? '<span class="tag warn">матч пропал из сканера</span>' : !r.arb ? '<span class="tag warn">сейчас не вилка</span>' : '';
  $('#cGo').innerHTML = openBtns(base);
  const odds = +$('#cOdds').value;
  const mode = $('#cMode').value, amount = +$('#cAmount').value, roundDuel = +$('#cRound').value;
  let res = null;
  if (manual) res = calcArb({
    price: +$('#cPrice').value, fee: base.polyLeg.fee, extraPct: S.extraPolyPct, odds,
    mode, amount, roundDuel,
  });
  else {
    res = calculateBook(r, amount, mode, roundDuel);
    if (res) $('#cPrice').value = Number(res.price.toFixed(5));
  }
  state.calcRes = res;
  $('#cJournal').disabled = !res;
  const win = x => `если зайдёт: <b class="${x >= 0 ? 'pos' : 'neg'}">${signedUsd(x)}</b>`;
  $('#cPolyOut').innerHTML = res ? `купить ${copy(res.shares.toFixed(2), `<b>${res.shares.toFixed(2)}</b> акций`)} ${base.poly.src === 'predict' ? `после комиссии (${res.grossShares.toFixed(2)} в заявке)` : ''} за ${copy(res.polyUsd.toFixed(2), `<b>${usd(res.polyUsd)}</b>`)} <span class="sub">(комиссия ${usd(res.feeUsd)})</span> · ${win(res.winPoly)}` : '';
  $('#cDuelOut').innerHTML = res ? `поставить ${copy(res.duelStake.toFixed(2), `<b>${usd(res.duelStake)}</b>`)} по ${odds.toFixed(2)} · ${win(res.winDuel)}` : '';
  $('#cOut').textContent = manual
    ? res ? `Что, если · итого ${usd(res.total)} · прибыль ${signedUsd(res.worst)} (${res.worstPct.toFixed(2)}%)` : 'Проверьте сумму, цену и кэф'
    : res ? (mode === 'bank' ? capacity(res.total, amount, res.worst) : `По стакану · итого ${usd(res.total)} · прибыль ${signedUsd(res.worst)}`)
      : 'Нет доступной вилки для выбранной суммы';
}

/* -------------------------------- Telegram -------------------------------- */
const alerted = loadAlerted();
const tgQueue = new Map();
const verifyRetry = new Map();
let tgBusy = false, tgRetryAt = 0;
function notify(arbs, values) {
  if (state.busy || !S.tgToken || !S.tgChat) return;
  const now = Date.now();
  if (now < tgRetryAt) return;
  for (const [id, until] of verifyRetry) if (now >= until) verifyRetry.delete(id);
  const enqueue = (rows, kind, field, minimum, options) => {
    for (const row of rows) {
      if (row[field] >= minimum && !verifyRetry.has(row.id) && shouldAlert(alerted, row.id, row[field], now, options) && !tgQueue.has(row.id)) {
        tgQueue.set(row.id, { id: row.id, polyId: row.poly.id, kind, options });
      }
    }
  };
  if (S.tgArbs) enqueue(arbs.filter(r => r.profitUsd >= S.tgMinUsd), 'arb', 'profitPct', S.tgMinProfit);
  if (S.tgValues) enqueue(values, 'value', 'evPct', S.tgMinEV, { stepPct: 2 });
  if (tgQueue.size) drainTelegram();
}

async function currentAlert(request) {
  const t = state.tracked.get(request.polyId), now = Date.now();
  if (state.busy || !S.tgToken || !S.tgChat || !t?.duel || Math.min(t.poly.start, t.duel.start) <= now) return null;
  const pair = { poly: t.poly, duel: t.duel, perm: t.perm, score: t.score };
  const books = booksFor(t, now), sportLabel = t.sp.label;
  if (request.kind === 'arb' && S.tgArbs) {
    let row = comparePair(pair, books, { ...S, settlementRisk: t.sp.risk }, now).find(r => r.id === request.id);
    if (!row?.arb || row.profitPct < S.tgMinProfit || row.profitUsd < S.tgMinUsd) return null;
    if (needsVerification(row, books.get(row.polyLeg.token), now, BOOK_MAX_AGE_MS)) {
      verifyRetry.set(row.id, now + 30_000);
      let result;
      try { result = await checkRow(row, t); }
      catch (error) { log(`Проверка вилки: ${error.message}`, 'warn'); return null; }
      if (result.status !== 'ready' || state.tracked.get(request.polyId) !== t || !S.tgArbs || !S.tgToken || !S.tgChat) return null;
      row = result.row;
      if (row.profitPct < Math.max(S.tgMinProfit, S.minProfit) || row.profitUsd < S.tgMinUsd) return null;
    }
    return {
      pct: row.profitPct, text: arbMessage(row, { bankroll: row.spent, sportLabel }),
      buttons: linkButtons(row.poly.url, row.duel.url),
    };
  }
  if (request.kind === 'value' && S.tgValues) {
    const row = valueBets(pair, books, S, now).find(r => r.id === request.id);
    if (!row?.value || row.evPct < S.tgMinEV) return null;
    return {
      pct: row.evPct,
      text: valueMessage({ ...row, risk: t.sp.risk }, { valueBank: S.valueBank, kellyFraction: S.kellyFraction, sportLabel }),
      buttons: linkButtons(row.poly.url, row.duel.url),
    };
  }
  return null;
}

async function drainTelegram() {
  if (tgBusy) return;
  tgBusy = true;
  try {
    await drainAlerts(tgQueue, alerted, {
      lookup: currentAlert,
      send: ({ text, buttons }) => sendTelegram(S.tgToken, S.tgChat, text, buttons),
      pause: () => new Promise(resolve => setTimeout(resolve, 1100)),
    });
  } catch (error) {
    log(error.message, 'error');
    tgRetryAt = Date.now() + Math.max(60, error.retryAfter || 0) * 1000;
  } finally { tgBusy = false; }
}

/* --------------------------------- journal -------------------------------- */
function journalAdd(e) {
  state.journal.unshift(e);
  const t = state.tracked.get(e.polyKey);
  if (t) recompute(t); // fills the closing line right away; later scans keep it current until the start
  saveJournal(state.journal); renderJournal();
  log(`В журнал: ${e.kind === 'arb' ? 'вилка' : 'валуйка'} — ${e.title}, ${e.label}`, 'ok');
}
/** Refresh token payouts independently of Duel settlement. */
async function settleJournal(force = false) {
  if (state.settling) return;
  state.settling = true;
  let n = 0;
  try {
    for (const e of state.journal) {
      if (!e.marketId || e.polyManual || (!force && e.polyResult != null)) continue;
      if (!force && Date.now() < e.start + 30 * 60e3) continue;
      try {
        const r = e.venue === 'predict'
          ? (predictApi ? predictResult(e, await predictApi.market(e.marketId)) : null)
          : resultFromMarket(e, await polyMarket(e.marketId));
        if (r != null && !e.polyManual && r !== e.polyResult && state.journal.includes(e)) { e.polyResult = r; n++; }
      } catch (err) { log(`Журнал: ${e.title} — ${err.message}`, 'warn'); }
    }
  } finally { state.settling = false; }
  if (n) { saveJournal(state.journal); log(`Журнал: обновлено выплат — ${n}`, 'ok'); }
  renderJournal();
  return n;
}
const pct = x => (x == null ? '—' : `${x >= 0 ? '+' : ''}${x.toFixed(1)}%`);
function renderJournal() {
  const list = state.journal;
  $('#nJournal').textContent = list.filter(e => entryPnl(e) == null).length || list.length;
  const st = journalStats(list);
  const card = (name, s) => `<div class="jcard"><div class="sub">${name}</div><b class="${s.pnl >= 0 ? 'pos' : 'neg'}">${s.pnl >= 0 ? '+' : ''}${usd(s.pnl)}</b>
      <div class="sub">ставок ${s.count} · ждут ${s.open} · ROI ${pct(s.roi)}${s.clv != null ? ` · CLV ${pct(s.clv)}` : ''}</div></div>`;
  $('#jSummary').innerHTML = card('Вилки', st.arb) + card('Валуйки', st.value);

  $('#journalBody').innerHTML = list.length ? list.map(e => {
    const pnl = entryPnl(e), clv = entryClv(e);
    return `<tr>
      <td>${when(new Date(e.ts))}<div class="sub">${e.kind === 'arb' ? 'вилка' : 'валуйка'}</div></td>
      <td>${esc(e.title)}<div class="sub">${when(new Date(e.start))}</div><div class="go"><a class="btn-pm" href="${esc(e.polyUrl)}" target="polymarket" rel="noopener">${e.venue === 'predict' ? 'Predict.fun' : 'Polymarket'} ↗</a><a class="btn-duel" href="${esc(e.duelUrl)}" target="duel" rel="noopener">Duel ↗</a></div></td>
      <td>${esc(e.label)}</td>
      <td>${e.poly ? `<span class="tag poly">PM</span>${esc(e.poly.side)} ${e.poly.price.toFixed(3)} · ${e.poly.shares.toFixed(1)} акций · ${usd(e.poly.usd)}<br>` : ''}
          <span class="tag duel">Duel</span>${esc(e.duel.label)} @${e.duel.odds} · ${usd(e.duel.stake)}
          ${e.close ? `<div class="sub">закрытие Duel @${e.close.odds}${e.close.fairP ? `, справедливо ${(1 / e.close.fairP).toFixed(2)}` : ''}</div>` : ''}</td>
      <td>
        <div class="sub">${e.venue === 'predict' ? 'Predict.fun' : 'Polymarket'}${e.kind === 'value' ? ' (справочно)' : ''} · ${polyResultLabel(e.polyResult)}</div>
        ${e.kind === 'arb' ? `<select class="j-poly" aria-label="Выплата за акцию" data-id="${e.id}">${['', '0', '0.5', '1', 'refund'].map(r => `<option value="${r}" ${(e.polyManual ? String(e.polyResult) : '') === r ? 'selected' : ''}>${r ? polyResultLabel(r === 'refund' ? r : +r) : 'С биржи'}</option>`).join('')}</select>` : ''}
        <select class="j-res" aria-label="Результат ставки Duel" data-id="${e.id}">${['', 'won', 'lost', 'void'].map(r => `<option value="${r}" ${(e.duelResult || '') === r ? 'selected' : ''}>Duel · ${duelResultLabel(r)}</option>`).join('')}</select>
      </td>
      <td class="${pnl == null ? '' : pnl >= 0 ? 'pos' : 'neg'}"><b>${pnl == null ? '—' : (pnl >= 0 ? '+' : '') + usd(pnl)}</b>${clv != null ? `<div class="sub">CLV ${pct(clv)}</div>` : ''}</td>
      <td><button class="small j-del" data-id="${e.id}" title="Удалить запись">✕</button></td>
    </tr>`;
  }).join('') : '<tr><td colspan="7" class="empty">Пусто. Кнопка «В журнал» — у вилки, валуйки и в калькуляторе.</td></tr>';
}

/* ---------------------------------- wire ---------------------------------- */
$$('.tab').forEach(b => b.addEventListener('click', () => {
  $$('.tab').forEach(x => x.classList.toggle('active', x === b));
  $$('.panel').forEach(p => p.classList.toggle('hidden', p.id !== 'tab-' + b.dataset.tab));
}));
document.addEventListener('change', e => { if (e.target.closest('.side')) { readForm(); state.tracked.forEach(recompute); render(); } });
document.addEventListener('click', e => {
  const c = e.target.closest('[data-copy]');
  const pk = e.target.closest('tr[data-pick]');
  if (pk && !e.target.closest('a, button, select, input, .copy')) selectPick(pk.dataset.pick);
  const hr = e.target.closest('.hide-row');
  if (hr) { state.hidden.add(hr.dataset.id); saveHidden(); if (state.selId === hr.dataset.id) { state.selId = null; $('#coupon').classList.remove('open'); } render(); }
  if (c) { navigator.clipboard?.writeText(c.dataset.copy); c.classList.add('copied'); setTimeout(() => c.classList.remove('copied'), 800); }
  const o = e.target.closest('.calc-open');
  if (o) openCalc(o.dataset.id);
  const ja = e.target.closest('.j-arb');
  if (ja) { const r = findRow(ja.dataset.id); if (r?.arb) journalAdd(arbEntry(r)); }
  const jv = e.target.closest('.j-val');
  if (jv) {
    const v = [...state.tracked.values()].flatMap(t => t.values || []).find(x => x.id === jv.dataset.id);
    if (v) journalAdd(valueEntry(v));
  }
  const jd = e.target.closest('.j-del');
  if (jd && confirm('Удалить запись из журнала?')) { state.journal = state.journal.filter(x => x.id !== jd.dataset.id); saveJournal(state.journal); renderJournal(); }
});
document.addEventListener('change', e => {
  const s = e.target.closest('.j-res, .j-poly');
  if (!s) return;
  const entry = state.journal.find(x => x.id === s.dataset.id);
  if (!entry) return;
  const isPoly = s.classList.contains('j-poly');
  if (isPoly) {
    entry.polyManual = s.value !== '';
    entry.polyResult = s.value === 'refund' ? 'refund' : s.value === '' ? null : +s.value;
  } else {
    entry.duelResult = s.value || null;
  }
  saveJournal(state.journal); renderJournal();
  if (isPoly && !entry.polyManual) settleJournal(true);
});
$('#couponBody').addEventListener('input', e => {
  if (!e.target.matches('input')) return;
  const pick = state.selId && findPick(state.selId);
  if (pick) { state.cpEdited = true; fillCouponOut(pick.kind, pick.r); }
});
$('#couponBody').addEventListener('change', e => {
  if (e.target.id !== 'kSource') return;
  state.cpManual = e.target.value === 'manual'; state.cpEdited = false;
  renderCoupon();
});
$('#couponBody').addEventListener('click', e => {
  if (e.target.closest('#cpCheck')) return checkCoupon();
  if (!e.target.closest('#cpJournal')) return;
  const pick = state.selId && findPick(state.selId), res = state.cpRes;
  if (!pick) return;
  if (pick.kind === 'arb') {
    if (res) journalAdd(arbEntry(pick.r, { shares: res.shares, polyUsd: res.polyUsd, duelStake: res.duelStake, price: res.price ?? +$('#kPrice').value }));
  }
  else journalAdd(res ? valueEntry(pick.r, { stake: res.stake, odds: res.odds }) : valueEntry(pick.r));
});
$('#couponClose').addEventListener('click', () => { state.selId = null; $('#coupon').classList.remove('open'); render(); });
$('#calcBtn').addEventListener('click', () => {
  const open = $('#calc').hidden;
  $('#calc').hidden = !open; $('#calcBtn').classList.toggle('on', open);
  renderCalc();
});
$$('#sortBy button').forEach(b => b.addEventListener('click', () => {
  state.sort = b.dataset.sort;
  $$('#sortBy button').forEach(x => x.classList.toggle('on', x === b));
  render();
}));
$('#search').addEventListener('input', e => { state.q = e.target.value.trim().toLowerCase(); render(); });
$('#lossOnly').addEventListener('change', render);
$('#hiddenBtn').addEventListener('click', () => { state.hidden.clear(); saveHidden(); render(); });
$('#themeBtn').addEventListener('click', () => {
  const t = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  document.documentElement.dataset.theme = t;
  try { localStorage.setItem('duelpoly.theme', t); } catch {}
});
$('#cJournal').addEventListener('click', () => {
  const base = state.calcLast, res = state.calcRes;
  if (!base || !res) return;
  journalAdd(arbEntry(base, { shares: res.shares, polyUsd: res.polyUsd, duelStake: res.duelStake, price: res.price ?? +$('#cPrice').value, odds: +$('#cOdds').value }));
});
$('#jSettle').addEventListener('click', async () => { const n = await settleJournal(true); log(n ? `Журнал: обновлено выплат — ${n}` : 'Журнал: новых результатов нет'); });
$('#jCsv').addEventListener('click', () => {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob(['\ufeff' + toCSV(state.journal)], { type: 'text/csv;charset=utf-8' }));
  a.download = `journal-${new Date().toISOString().slice(0, 10)}.csv`; a.click();
});
$('#scanBtn').addEventListener('click', fullScan);
$('#duelLookup').addEventListener('submit', async e => {
  e.preventDefault();
  const input = $('#duelLookupId').value.trim(), out = $('#duelLookupResult');
  let id = /^\d{1,24}$/.test(input) ? input : null;
  let discipline;
  if (!id) {
    try {
      const url = new URL(input);
      if (url.origin === 'https://duel.com') {
        const path = url.searchParams.get('bt-path') || '';
        id = path.match(/-(\d{1,24})\/?$/)?.[1];
        discipline = path.split('/').filter(Boolean)[0]?.replace(/[-_]/g, ' ');
      }
    } catch { /* Invalid URL is reported below. */ }
  }
  if (!id) { out.textContent = 'Введите ссылку duel.com или числовой ID матча.'; return; }
  if (!needKey()) { out.textContent = 'В настройках нужен ключ DuelAPI.'; return; }
  const button = e.currentTarget.querySelector('button');
  button.disabled = true;
  out.textContent = 'Запрашиваю запись DuelAPI…';
  try {
    const data = await api.event(id).catch(error => {
      if ([404, 410].includes(error.status)) return [];
      throw error;
    });
    const event = (Array.isArray(data) ? data : [data]).find(item => String(item?.id) === id);
    const describe = row => `${row.home_team || '—'} — ${row.away_team || '—'} · начало ${row.commence_time ?? '—'} · статус ${row.status ?? '—'} · live ${row.live ?? '—'} · ${duelScheduleSkip(row, Date.now()) || 'прошёл прематчевый фильтр'}`;
    const detail = event ? describe(event) : 'прямой запрос не вернул запись';
    out.textContent = detail;
    const normalize = name => String(name || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    const hint = normalize(discipline);
    if (!hint && !event?.sport_key) return;
    const sports = await api.sports();
    const keys = new Set(sports.filter(s => s.key === event?.sport_key || (hint &&
      [s.key, s.title].some(name => normalize(name) === hint))).map(s => s.key));
    if (!keys.size) { out.textContent += ' · категория расписания не найдена'; return; }
    const checks = await Promise.allSettled([...keys].map(async key => {
      const list = await api.events(key);
      const row = list.find(item => String(item?.id) === id);
      return `расписание ${key}: ${row ? describe(row) : 'ID отсутствует, событий ' + list.length}`;
    }));
    out.textContent = [detail, ...checks.map(check => check.status === 'fulfilled' ? check.value : 'запрос расписания завершился ошибкой')].join(' · ');
  } catch (error) {
    out.textContent = [404, 410].includes(error.status) ? 'Запись недоступна через DuelAPI.' : `Запрос не выполнен${error.status ? ' (' + error.status + ')' : ''}.`;
  } finally {
    state.spent = api.spent;
    renderCredits();
    button.disabled = false;
  }
});
$('#tgTest').addEventListener('click', async () => {
  readForm();
  if (!S.tgToken || !S.tgChat) return log('Telegram: вставьте токен бота и chat id', 'warn');
  try {
    await sendTelegram(S.tgToken, S.tgChat, '✅ Уведомления сканера подключены.');
    tgRetryAt = 0;
    log('Telegram: тестовое сообщение отправлено', 'ok');
  } catch (e) { log(e.message, 'error'); }
});
$('#tgFind').addEventListener('click', async () => {
  readForm();
  if (!S.tgToken) return log('Telegram: сначала вставьте токен бота', 'warn');
  try {
    const id = await findChatId(S.tgToken);
    if (!id) return log('Telegram: напишите боту любое сообщение и нажмите ещё раз', 'warn');
    $('#tgChat').value = id; readForm(); log(`Telegram: chat id ${id} сохранён`, 'ok');
  } catch (e) { log(e.message + ' — впишите chat id вручную (например, через @userinfobot)', 'error'); }
});
// settings slide in from the right
const toggleSide = open => { $('.side').classList.toggle('open', open); $('#shade').hidden = !open; };
$('#sideBtn').addEventListener('click', () => toggleSide(!$('.side').classList.contains('open')));
$('#sideClose').addEventListener('click', () => toggleSide(false));
$('#shade').addEventListener('click', () => toggleSide(false));
document.addEventListener('keydown', e => { if (e.key === 'Escape') toggleSide(false); });
$('#liveBtn').addEventListener('click', () => (state.live ? stopLive() : startLive()));
$('#calcClose').addEventListener('click', () => { $('#calc').hidden = true; $('#calcBtn').classList.remove('on'); });
['#cPrice', '#cOdds'].forEach(s => $(s).addEventListener('input', () => { state.calcEdited = true; renderCalc(); }));
['#cMode', '#cAmount', '#cRound'].forEach(s => $(s).addEventListener('input', renderCalc));
$('#cSource').addEventListener('change', () => { state.calcEdited = false; renderCalc(); });
$('#cReset').addEventListener('click', () => { $('#cSource').value = 'book'; state.calcEdited = false; renderCalc(); });
setInterval(() => {
  if (!state.tracked.size || state.busy) return;
  if (!state.live) state.tracked.forEach(recompute);
  render();
}, 15000); // expire previous scans and refresh timestamps
setInterval(() => settleJournal(), 10 * 60e3);
fillForm();
render();
settleJournal();
