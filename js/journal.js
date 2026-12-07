// Polymarket supplies the token redemption value. Duel settlement is recorded from the bet slip.
const LS = 'duelpoly.journal.v1';
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

export function loadJournal() {
  try {
    const saved = JSON.parse(localStorage.getItem(LS) || '[]');
    return Array.isArray(saved) ? saved.map(migrateEntry) : [];
  } catch { return []; }
}

export function migrateEntry(entry) {
  if (Object.hasOwn(entry, 'duelResult')) return entry;
  const { result, manual, ...e } = entry;
  e.polyResult = null;
  e.duelResult = null;
  e.polyManual = false;
  if (manual && e.kind === 'value' && ['won', 'lost', 'void'].includes(result)) {
    e.duelResult = result;
  } else if (manual && e.kind === 'arb') {
    const legs = {
      poly: [1, 'lost'], duel: [0, 'won'], 'duel-void-poly-won': [1, 'void'],
      'duel-void-poly-lost': [0, 'void'], void: ['refund', 'void'],
    };
    if (Object.hasOwn(legs, result)) {
      [e.polyResult, e.duelResult] = legs[result];
      e.polyManual = true;
    }
  }
  return e;
}
export function saveJournal(list) { try { localStorage.setItem(LS, JSON.stringify(list)); } catch {} }

/** From an arb row (compare.js) and the stakes actually used. */
export function arbEntry(r, { shares, polyUsd, duelStake, price, odds } = {}) {
  return {
    id: uid(), ts: Date.now(), kind: 'arb', title: r.poly.title, start: +r.poly.start, sport: r.poly.sport, label: r.label,
    polyUrl: r.poly.url, duelUrl: r.duel.url, venue: r.poly.src, outcomeIndex: r.polyLeg.outcomeIndex, marketId: r.polyLeg.marketId, token: r.polyLeg.token, tokenIsDuelSide: false,
    polyKey: r.poly.id, marketKey: r.market.key, duelIdx: 1 - r.pi,
    poly: { side: r.pSide, price: price ?? r.averagePrice ?? r.polyLeg.price, shares: shares ?? r.polyShares, usd: polyUsd ?? r.polyUsd },
    duel: { side: r.dSide, label: r.duelLeg.label, odds: odds ?? r.duelLeg.price, stake: duelStake ?? r.duelStake },
    open: { fairP: null }, close: null, polyResult: null, duelResult: null, polyManual: false,
  };
}

/** From a value row (compare.js valueBets). */
export function valueEntry(v, { stake, odds } = {}) {
  return {
    id: uid(), ts: Date.now(), kind: 'value', title: v.poly.title, start: +v.poly.start, sport: v.poly.sport, label: v.label,
    polyUrl: v.poly.url, duelUrl: v.duel.url, marketId: v.market.outs[v.i].marketId, token: v.market.outs[v.i].token, tokenIsDuelSide: true,
    polyKey: v.poly.id, marketKey: v.market.key, duelIdx: v.i,
    poly: null, duel: { side: v.side, label: v.duelLeg.label, odds: odds ?? v.duelLeg.price, stake: stake ?? v.stake },
    open: { fairP: v.p }, close: null, polyResult: null, duelResult: null, polyManual: false,
  };
}

/** USD redeemed per token, after Gamma confirms final resolution. */
export function resultFromMarket(e, m) {
  if (!m?.closed || m.umaResolutionStatus !== 'resolved') return null;
  const parse = v => Array.isArray(v) ? v : JSON.parse(v || '[]');
  try {
    const tokens = parse(m.clobTokenIds), prices = parse(m.outcomePrices);
    if (!Array.isArray(tokens) || !Array.isArray(prices) || tokens.length !== 2 || prices.length !== 2) return null;
    if (tokens[0] === tokens[1]) return null;
    const values = prices.map(p => typeof p === 'number' || typeof p === 'string' && p.trim() ? +p : NaN);
    if (!values.every(p => [0, 0.5, 1].includes(p))) return null;
    const i = tokens.indexOf(e.token);
    return i >= 0 && values[0] + values[1] === 1 ? values[i] : null;
  } catch { return null; }
}

export function entryPnl(e) {
  let duelReturn;
  switch (e.duelResult) {
    case 'won': duelReturn = e.duel.stake * e.duel.odds; break;
    case 'lost': duelReturn = 0; break;
    case 'void': duelReturn = e.duel.stake; break;
    default: return null;
  }
  const duelPnl = duelReturn - e.duel.stake;
  if (e.kind === 'value') return duelPnl;
  if (e.polyResult === 'refund') return duelPnl;
  if (typeof e.polyResult !== 'number' || !(e.polyResult >= 0 && e.polyResult <= 1)) return null;
  return duelPnl + e.poly.shares * e.polyResult - e.poly.usd;
}
export const entryTurnover = e => (e.poly ? e.poly.usd : 0) + e.duel.stake;

/**
 * Closing line value: how much better the price taken was than the fair line at the start
 * (Polymarket's fair probability of the Duel side). +5% = the bet was worth 5% more than at close.
 */
export function entryClv(e) {
  const p = e.close?.fairP;
  if (!(p > 0 && p < 1)) return null;
  return (e.duel.odds * p - 1) * 100;
}

export function journalStats(list) {
  const part = kind => {
    const items = list.filter(e => e.kind === kind);
    const settled = items.filter(e => entryPnl(e) != null);
    const pnl = settled.reduce((a, e) => a + entryPnl(e), 0);
    const turnover = settled.reduce((a, e) => a + entryTurnover(e), 0);
    const clv = items.map(entryClv).filter(x => x != null);
    return {
      count: items.length, open: items.length - settled.length, settled: settled.length, pnl, turnover,
      roi: turnover ? pnl / turnover * 100 : null, clv: clv.length ? clv.reduce((a, b) => a + b, 0) / clv.length : null,
    };
  };
  return { arb: part('arb'), value: part('value') };
}

export const duelResultLabel = r => ({ won: 'выигрыш', lost: 'проигрыш', void: 'возврат' })[r] ?? 'ожидает подтверждения';
export const polyResultLabel = r => {
  if (r === 'refund') return 'возврат';
  return typeof r === 'number' ? `${r} $ за акцию` : 'ожидает';
};

export function toCSV(list) {
  const head = ['дата', 'тип', 'матч', 'начало', 'рынок', 'Polymarket сторона', 'Polymarket цена', 'акций', 'Polymarket $', 'Duel сторона', 'Duel кэф', 'Duel ставка', 'Polymarket результат токена', 'Duel результат ставки', 'прибыль', 'CLV %'];
  const q = v => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const rows = list.map(e => [
    new Date(e.ts).toISOString(), e.kind === 'arb' ? 'вилка' : 'валуйка', e.title, new Date(e.start).toISOString(), e.label,
    e.poly?.side, e.poly?.price, e.poly?.shares?.toFixed(2), e.poly?.usd?.toFixed(2), e.duel.label, e.duel.odds, e.duel.stake.toFixed(2),
    polyResultLabel(e.polyResult), duelResultLabel(e.duelResult), entryPnl(e)?.toFixed(2), entryClv(e)?.toFixed(2),
  ].map(q).join(','));
  return [head.map(q).join(','), ...rows].join('\n');
}
